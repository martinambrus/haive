import { isUtf8 } from 'node:buffer';
import { gitRun } from '../../../repo/git-exec.js';
import { readGitBlobs } from '../../../repo/git-blobs.js';
import { STORED_OBJECTS_GIT_ENV } from '../../../repo/stored-objects.js';
import {
  compileSecretMaskPolicy,
  secretMaskPolicy,
  type SecretMaskPolicy,
} from '../../../queues/cli-exec/secret-mask-policy.js';
import { sanitizeSimilarSites } from './_similar-sites.js';
import { isTestEvidencePath } from './_test-paths.js';
import type { TestImage } from './_fix-test-edits.js';
import { scanCheckFile, TAMPER_PASS_FLAGS, type TamperPass } from './_check-tamper.js';

export const TAMPER_SCAN_FILES = 1000;
export const TAMPER_SCAN_BYTES = 16 * 1024 * 1024;
export const TAMPER_SCAN_DEADLINE_MS = 20_000;
export const TAMPER_GIT_TIMEOUT_MS = 10_000;

/** Git enumerates both rename endpoints (--no-renames) and committed DAG changes; P6's held
 * descriptor image supplies the working bytes, including untracked files. No raw path-based IO.
 * Unknown/withheld/oversize inputs disclose holes; no failed read attests a clean scan. */
export async function scanCheckTamper(
  workspace: string | null,
  forkPoint: string | null | undefined,
  image: TestImage,
  policy?: SecretMaskPolicy,
  limits: {
    files?: number;
    bytes?: number;
    flags?: number;
    gitTimeoutMs?: number;
    deadlineMs?: number;
  } = {},
): Promise<
  Pick<TamperPass, 'state' | 'flags' | 'omitted' | 'unavailable' | 'forkPoint' | 'reason'>
> {
  const result: Pick<
    TamperPass,
    'state' | 'flags' | 'omitted' | 'unavailable' | 'forkPoint' | 'reason'
  > = {
    state: 'unknown',
    flags: [],
    omitted: 0,
    unavailable: 0,
  };
  const deadlineMs = limits.deadlineMs ?? TAMPER_SCAN_DEADLINE_MS;
  const deadline = performance.now() + Math.max(0, deadlineMs);
  const remaining = () => Math.max(0, Math.ceil(deadline - performance.now()));
  const unknown = (reason: string) => ({ ...result, state: 'unknown' as const, flags: [], reason });
  const timedOut = () => unknown(`Scan deadline exceeded (${deadlineMs} ms).`);
  if (!remaining()) return timedOut();
  if (
    !workspace ||
    !forkPoint ||
    !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(forkPoint) ||
    image.state !== 'captured'
  )
    return result;
  result.forkPoint = forkPoint;
  const run = (args: string[]) =>
    gitRun(workspace, ['--no-optional-locks', ...args], STORED_OBJECTS_GIT_ENV, {
      timeout: Math.max(1, Math.min(remaining(), limits.gitTimeoutMs ?? TAMPER_GIT_TIMEOUT_MS)),
      maxBuffer: TAMPER_SCAN_BYTES,
    });
  const changed = await run(['diff', '--name-status', '-z', '--no-renames', forkPoint, '--']);
  if (!remaining()) return timedOut();
  const untracked = await run(['ls-files', '--others', '--exclude-standard', '-z']);
  if (!remaining()) return timedOut();
  if (changed.code !== 0 || untracked.code !== 0)
    return unknown('Git change enumeration unavailable.');
  const changedPaths: string[] = [];
  const deleted = new Set<string>();
  const entries = changed.stdout.split('\0');
  for (let i = 0; i + 1 < entries.length; i += 2) {
    const path = entries[i + 1]!;
    changedPaths.push(path);
    if (entries[i] === 'D') deleted.add(path);
  }
  const paths = [
    ...new Set(
      [...changedPaths, ...untracked.stdout.split('\0')].filter((p) => p && isTestEvidencePath(p)),
    ),
  ].sort();
  const cap = Math.max(0, limits.files ?? TAMPER_SCAN_FILES);
  result.unavailable = Math.max(0, paths.length - cap);
  const safe = paths.slice(0, cap).filter((p) => {
    const valid =
      p.length <= 500 &&
      !p.includes('\\') &&
      sanitizeSimilarSites([{ path: p, reason: '' }])[0]?.path === p;
    if (!valid) result.unavailable!++;
    return valid;
  });
  if (!safe.length) return { ...result, state: 'scanned' };
  const listing = await run([
    'ls-tree',
    '-r',
    '-z',
    '-l',
    forkPoint,
    '--',
    ...safe.map((p) => `:(literal)${p}`),
  ]);
  if (!remaining()) return timedOut();
  if (listing.code !== 0) return unknown('Git fork tree unavailable.');
  const wanted = new Set(safe);
  const base = new Map<string, { oid: string; size: number; mode: string }>();
  for (const row of listing.stdout.split('\0')) {
    const m = /^(\d{6}) blob ([a-f0-9]{40}|[a-f0-9]{64}) +(\d+)\t([^\0]+)$/.exec(row);
    if (m && wanted.has(m[4]!)) base.set(m[4]!, { mode: m[1]!, oid: m[2]!, size: Number(m[3]) });
  }
  const after = new Map(image.files?.map((f) => [f.path, f]));
  const denied = compileSecretMaskPolicy(policy ?? secretMaskPolicy({}));
  let bytes = Math.max(0, limits.bytes ?? TAMPER_SCAN_BYTES);
  const maxFlags = Math.max(0, limits.flags ?? TAMPER_PASS_FLAGS);
  const emit = (flags: ReturnType<typeof scanCheckFile>) => {
    for (const flag of flags) {
      if (result.flags.length < maxFlags) result.flags.push(flag);
      else result.omitted++;
    }
  };
  const readable: string[] = [];
  for (const path of safe) {
    if (!remaining()) return timedOut();
    const a = base.get(path),
      b = after.get(path);
    if (
      (!b && !deleted.has(path)) ||
      denied(path) ||
      (a && !['100644', '100755'].includes(a.mode)) ||
      (b && b.base64 === undefined) ||
      (a?.size ?? 0) + (b?.size ?? 0) > bytes
    ) {
      result.unavailable!++;
      // Git already proves the path changed. Deletion/config identity evidence needs no
      // secret or unavailable bytes; marker and declaration evidence still stays unknown.
      emit(
        scanCheckFile(path, a ? '' : null, deleted.has(path) ? null : 'unavailable').filter(
          (f) => f.class === 'deleted-test' || f.class === 'check-definition',
        ),
      );
      continue;
    }
    bytes -= (a?.size ?? 0) + (b?.size ?? 0);
    readable.push(path);
  }
  let blobs: Map<string, Buffer>;
  try {
    blobs = await readGitBlobs(
      workspace,
      readable.flatMap((p) => (base.has(p) ? [base.get(p)!] : [])),
      limits.bytes ?? TAMPER_SCAN_BYTES,
      { timeout: Math.max(1, remaining()), env: STORED_OBJECTS_GIT_ENV },
    );
  } catch {
    return remaining() ? unknown('Git blob batch unavailable.') : timedOut();
  }
  if (!remaining()) return timedOut();
  for (const path of readable) {
    if (!remaining()) return timedOut();
    const a = base.get(path),
      b = after.get(path);
    const old = a ? blobs.get(a.oid) : null;
    const next = b ? Buffer.from(b.base64!, 'base64') : null;
    if (
      (a && !old) ||
      (old && (!isUtf8(old) || old.includes(0))) ||
      (next && (!isUtf8(next) || next.includes(0)))
    ) {
      result.unavailable!++;
      // Identity evidence survives unreadable bytes just as it does withheld inputs.
      emit(
        scanCheckFile(path, a ? '' : null, deleted.has(path) ? null : 'unavailable').filter(
          (f) => f.class === 'deleted-test' || f.class === 'check-definition',
        ),
      );
      continue;
    }
    emit(scanCheckFile(path, old?.toString() ?? null, next?.toString() ?? null));
  }
  return remaining() ? { ...result, state: 'scanned' } : timedOut();
}

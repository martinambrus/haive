import { parseDiffHunks } from '@haive/shared/step/review';
import type {
  ScanDiffInput,
  ScanTreeDiffInput,
  ScanTreeChange,
  ScanLineDiffInput,
  ScanLineDiff,
} from '@haive/shared/step';
import { SHA } from './scan-git-fetch.js';
import { ScanGitRefusalError, type ScanGitWorkspace } from './scan-git-workspace.js';

export const SCAN_DIFF_LIMITS = {
  maxEntries: 50_000,
  maxBytes: 16 * 1024 * 1024,
  timeoutMs: 300_000,
  maxPaths: 100,
  maxFileBytes: 1024 * 1024,
  maxTotalBytes: 16 * 1024 * 1024,
};
function limit(value: number | undefined, ceiling: number): number {
  if (value === undefined) return ceiling;
  if (!Number.isSafeInteger(value) || value <= 0 || value > ceiling)
    throw new ScanGitRefusalError('Scan diff refused invalid bound');
  return value;
}
function reader(workspace: ScanGitWorkspace, input: ScanDiffInput) {
  if (!SHA.test(input.base) || !SHA.test(input.target))
    throw new ScanGitRefusalError('Scan diff refused invalid commit SHA');
  const timeoutMs = limit(input.timeoutMs, SCAN_DIFF_LIMITS.timeoutMs);
  const deadline = Date.now() + timeoutMs;
  const check = () => {
    if (Date.now() >= deadline)
      throw new ScanGitRefusalError(`Scan diff exceeded time bound ${timeoutMs} ms`);
  };
  const run = async (args: string[], maxBytes: number, attributeSource?: string) => {
    check();
    const result = await workspace.run(args, {
      maxBuffer: maxBytes,
      timeout: Math.max(1, deadline - Date.now()),
      input: Buffer.alloc(0),
      signal: AbortSignal.timeout(Math.max(1, deadline - Date.now())),
      attributeSource,
    });
    check();
    if (result.code === 124 || result.noExit === 'ABORT_ERR')
      throw new ScanGitRefusalError(`Scan diff exceeded time bound ${timeoutMs} ms`);
    if (result.noExit === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') return null;
    if (result.code !== 0)
      throw new ScanGitRefusalError('Scan diff refused missing or invalid objects');
    return result.stdout;
  };
  const verify = async (writeAttributeSource = false) => {
    // The runner closes stdin. Git hashes the empty tree in the scratch store's object format.
    const empty = (
      await run(
        ['hash-object', '-t', 'tree', ...(writeAttributeSource ? ['-w'] : []), '--stdin'],
        128,
      )
    )?.trim();
    if (!empty || !SHA.test(empty)) throw new ScanGitRefusalError('Scan diff refused empty tree');
    const requireCommit = async (oid: string) => {
      const type = await run(['cat-file', '-t', oid], 128);
      if (type?.trim() !== 'commit')
        throw new ScanGitRefusalError(
          'Scan diff requires commit objects except for an empty-tree base',
        );
    };
    if (input.base !== empty) await requireCommit(input.base);
    await requireCommit(input.target);
    return empty;
  };
  return { run, verify, check };
}
const common = [
  'diff',
  '--no-renames',
  '--no-ext-diff',
  '--no-textconv',
  '--ignore-submodules=none',
];
export async function readScanTreeDiff(
  workspace: ScanGitWorkspace,
  input: ScanTreeDiffInput,
): Promise<ScanTreeChange[]> {
  const maxEntries = limit(input.maxEntries, SCAN_DIFF_LIMITS.maxEntries);
  const maxBytes = limit(input.maxBytes, SCAN_DIFF_LIMITS.maxBytes);
  const r = reader(workspace, input);
  await r.verify();
  const text = await r.run(
    [...common, '--name-status', '-z', input.base, input.target, '--'],
    maxBytes,
  );
  if (text === null)
    throw new ScanGitRefusalError(`Scan tree diff exceeded byte bound ${maxBytes}`);
  const fields = text.split('\0');
  if (fields.pop() !== '') throw new ScanGitRefusalError('Scan tree diff refused malformed output');
  const changes: ScanTreeChange[] = [];
  for (let i = 0; i < fields.length; i += 2) {
    if (changes.length >= maxEntries)
      throw new ScanGitRefusalError(`Scan tree diff exceeded entry bound ${maxEntries}`);
    const status = ({ A: 'added', M: 'modified', D: 'deleted', T: 'type-changed' } as const)[
      fields[i] as 'A'
    ];
    const path = fields[i + 1];
    if (!status || !path || path.includes('\ufffd'))
      throw new ScanGitRefusalError('Scan tree diff refused malformed path/status');
    changes.push({ path, status });
  }
  r.check();
  return changes;
}
export async function readScanLineDiff(
  workspace: ScanGitWorkspace,
  input: ScanLineDiffInput,
): Promise<ScanLineDiff[]> {
  const maxPaths = limit(input.maxPaths, SCAN_DIFF_LIMITS.maxPaths);
  const maxFileBytes = limit(input.maxFileBytes, SCAN_DIFF_LIMITS.maxFileBytes);
  const maxTotalBytes = limit(input.maxTotalBytes, SCAN_DIFF_LIMITS.maxTotalBytes);
  if (!Array.isArray(input.paths))
    throw new ScanGitRefusalError('Scan line diff refused invalid paths');
  if (input.paths.length > maxPaths)
    throw new ScanGitRefusalError(`Scan line diff exceeded path bound ${maxPaths}`);
  for (const p of input.paths)
    if (
      typeof p !== 'string' ||
      !p ||
      p.includes('\0') ||
      p.includes('\\') ||
      p.split('/').some((x) => !x || x === '.' || x === '..' || x.toLowerCase() === '.git')
    )
      throw new ScanGitRefusalError('Scan line diff refused invalid path');
  const r = reader(workspace, input);
  const attributeSource = await r.verify(true);
  const output: ScanLineDiff[] = [];
  let bytes = 0;
  for (const path of input.paths) {
    const kinds: string[] = [];
    for (const oid of [input.base, input.target]) {
      // Tree entries prove presence without requiring a gitlink's foreign commit object.
      const entry = await r.run(
        ['ls-tree', '-z', oid, '--', `:(literal)${path}`],
        Buffer.byteLength(path) + 256,
      );
      if (entry === '') {
        kinds.push('');
        continue;
      }
      const match =
        /^(100644|100755|120000|040000|160000) (blob|tree|commit) ([0-9a-f]{40}|[0-9a-f]{64})\t([^\0]+)\0$/.exec(
          entry ?? '',
        );
      if (!match || match[4] !== path)
        throw new ScanGitRefusalError('Scan diff refused missing or invalid objects');
      const kind = match[2]!;
      // Even unchanged blobs must exist: an empty patch cannot prove their availability.
      if (kind === 'blob' && (await r.run(['cat-file', '-t', match[3]!], 128))?.trim() !== 'blob')
        throw new ScanGitRefusalError('Scan diff refused missing or invalid objects');
      kinds.push(kind);
    }
    if (kinds.includes('tree')) {
      output.push({ path, status: 'not-a-file' });
      continue;
    }
    if (kinds.every((kind) => !kind)) {
      output.push({ path, status: 'absent-in-both' });
      continue;
    }
    const diff = await r.run(
      [
        '-c',
        'core.quotePath=false',
        ...common,
        '--unified=0',
        input.base,
        input.target,
        '--',
        `:(literal)${path}`,
      ],
      Math.min(maxFileBytes, maxTotalBytes - bytes) + 1,
      attributeSource,
    );
    if (diff === null || Buffer.byteLength(diff) > Math.min(maxFileBytes, maxTotalBytes - bytes)) {
      if (maxTotalBytes - bytes < maxFileBytes)
        throw new ScanGitRefusalError(`Scan line diff exceeded total_bytes bound ${maxTotalBytes}`);
      bytes += maxFileBytes + 1;
      if (bytes > maxTotalBytes)
        throw new ScanGitRefusalError(`Scan line diff exceeded total_bytes bound ${maxTotalBytes}`);
      output.push({ path, status: 'too-large', bound: 'file_bytes', limit: maxFileBytes });
      continue;
    }
    bytes += Buffer.byteLength(diff);
    const hunks = [...parseDiffHunks(diff).values()].flatMap((f) => f.hunks);
    const reversed = diff.replace(/^@@ -(\d+(?:,\d+)?) \+(\d+(?:,\d+)?) @@/gm, '@@ -$2 +$1 @@');
    const removed =
      input.base === attributeSource
        ? []
        : [...parseDiffHunks(reversed).values()].flatMap((f) => f.hunks);
    const numstat = await r.run(
      [...common, '--numstat', '-z', input.base, input.target, '--', `:(literal)${path}`],
      4096,
      attributeSource,
    );
    if (numstat === null) throw new ScanGitRefusalError('Scan line diff refused oversized numstat');
    output.push({
      path,
      status: 'ready',
      diff,
      binary: numstat.startsWith('-\t-\t'),
      hunks,
      removed,
    });
  }
  r.check();
  return output;
}

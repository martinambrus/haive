import type { FileHandle } from 'node:fs/promises';
import path from 'node:path';
import {
  ensureDirNoFollow,
  lstatNoFollow,
  openDirNoFollow,
  readdirNoFollow,
  readTextNoFollow,
  writeFileNoFollow,
} from '@haive/shared/fs-safe';
import { taskScratchSubpath, withTaskScratchWorkspace } from './scratch-workspace.js';
import { gitRun, type GitRunIo, type GitRunResult } from './git-exec.js';
import { STORED_OBJECTS_GIT_ENV } from './stored-objects.js';

/** Fixed, secret-free workspace refusals that fetch may preserve verbatim. */
export class ScanGitRefusalError extends Error {}

export interface ScanGitWorkspaceOptions {
  userId: string;
  taskId: string;
  /** The managed checkout, or the person's clone for a read-only folder import. */
  repositoryRoot: string;
}
export interface ScanGitWorkspace {
  /** Worker-internal argv only. The handle expires when its enclosing callback returns. */
  run(
    args: readonly string[],
    options?: Pick<
      GitRunIo,
      'signal' | 'timeout' | 'maxBuffer' | 'input' | 'encoding' | 'allowFileTransport'
    > & {
      /** Trusted host credential-helper environment; routing/config overrides are refused. */
      env?: NodeJS.ProcessEnv;
      /** Apply remote pins without accepting caller environment overrides. */
      guardedRemote?: boolean;
      /** Worker-only raw diff read: attributes come from the empty tree. */
      attributeSource?: string;
    },
  ): Promise<GitRunResult>;
}

export const SCAN_OBJECT_ENTRY_LIMIT = 100_000;

/** Inspect names only, through held directories; never consult the source config. */
export async function scanObjectFormat(
  repositoryRoot: string,
  maxEntries = SCAN_OBJECT_ENTRY_LIMIT,
) {
  const objects = await openDirNoFollow(repositoryRoot, '.git/objects');
  try {
    const anchor = `/proc/self/fd/${objects.fd}`;
    let remaining = maxEntries;
    const list = async (rel: string) => {
      const entries =
        (await readdirNoFollow(anchor, rel, {
          strict: true,
          maxEntries: remaining,
        })) ?? [];
      remaining -= entries.length;
      return entries;
    };
    let width: number | undefined;
    const observe = (length: number) => {
      if (width !== undefined && width !== length)
        throw new ScanGitRefusalError('Scan git refused mixed object-name widths');
      width = length;
    };
    for (const entry of await list('')) {
      if (entry.name === 'pack') {
        for (const pack of await list('pack')) {
          const match = /^pack-([0-9a-f]{40}|[0-9a-f]{64})\.(?:pack|idx)$/.exec(pack.name);
          if (pack.isFile() && match) observe(match[1]!.length);
        }
      } else if (entry.isDirectory() && /^[0-9a-f]{2}$/.test(entry.name)) {
        for (const loose of await list(entry.name)) {
          if (loose.isFile() && /^(?:[0-9a-f]{38}|[0-9a-f]{62})$/.test(loose.name))
            observe(2 + loose.name.length);
        }
      }
    }
    // With no named objects there are no borrowed bytes to misinterpret. Later opens
    // detect newly added objects and refuse an incompatible existing scratch config.
    return width === 64 ? 'sha256' : 'sha1';
  } finally {
    await objects.close();
  }
}

/** Git unquotes alternates lines beginning with a double quote. */
export function quoteAlternatePath(value: string): string {
  if (!/["\\\x00-\x1f\x7f]/.test(value)) return value;
  let quoted = '"';
  for (const byte of Buffer.from(value)) {
    if (byte === 0x22 || byte === 0x5c) quoted += `\\${String.fromCharCode(byte)}`;
    else if (byte < 0x20 || byte >= 0x7f) quoted += `\\${byte.toString(8).padStart(3, '0')}`;
    else quoted += String.fromCharCode(byte);
  }
  return `${quoted}"`;
}

/** A scan borrows objects, never source config, refs, shallow boundaries or worktree bytes.
 * Hold the existing scratch section through every child exit so cleanup cannot remove its cwd.
 * Source objects are read by name under the hardened host Git threat model.
 * Sandbox-owned repo-less task scratch is refused: both task directory and store must
 * belong to the worker uid and forbid group/other writes before every run.
 * The callback holds the non-reentrant per-task section: it must not call ensure, cleanup,
 * or the snapshot issuer for this same task (including another scan callback). */
export async function withScanGitWorkspace<T>(
  options: ScanGitWorkspaceOptions,
  use: (workspace: ScanGitWorkspace) => Promise<T>,
): Promise<T> {
  const { userId, taskId, repositoryRoot } = options;
  return withTaskScratchWorkspace(userId, taskId, async () => {
    const sourceObjects = path.resolve(repositoryRoot, '.git/objects');
    let scratch: FileHandle | undefined;
    let store: FileHandle | undefined;
    const pending = new Set<Promise<unknown>>();
    let active = true;
    const checkSource = async () => {
      for (const rel of ['.git', '.git/objects', '.git/objects/pack', '.git/objects/info']) {
        const entry = await lstatNoFollow(repositoryRoot, rel, { strict: true });
        if (
          (!entry && (rel === '.git' || rel === '.git/objects')) ||
          (entry && entry.kind !== 'directory')
        )
          throw new ScanGitRefusalError(`Scan git refused source ${rel}`);
      }
      for (const name of ['alternates', 'http-alternates']) {
        if (await lstatNoFollow(repositoryRoot, `.git/objects/info/${name}`, { strict: true }))
          throw new ScanGitRefusalError(`Scan git refused source objects/info/${name}`);
      }
    };
    try {
      await checkSource();
      const format = await scanObjectFormat(repositoryRoot);
      const storage = process.env.REPO_STORAGE_ROOT ?? '/var/lib/haive/repos';
      const rel = taskScratchSubpath(userId, taskId);
      // An explicit mode, so the private check below never depends on the process umask.
      await ensureDirNoFollow(storage, rel, { mode: 0o755 });
      scratch = await openDirNoFollow(storage, rel);
      const anchor = `/proc/self/fd/${scratch.fd}`;
      const uid = process.getuid!();
      const gid = process.getgid!();
      const owner = { uid, gid };
      // Refuse sandbox-owned scratch before writing any Git metadata.
      const checkStore = async (includeStore = true) => {
        for (const name of includeStore ? [rel, `${rel}/scan.git`] : [rel]) {
          const entry = await lstatNoFollow(storage, name, { strict: true });
          if (
            entry?.kind !== 'directory' ||
            entry.stats.uid !== uid ||
            (entry.stats.mode & 0o022) !== 0
          )
            throw new ScanGitRefusalError(
              'Scan git refused non-private scratch directory or scan.git',
            );
        }
      };
      await checkStore(false);
      await ensureDirNoFollow(anchor, 'scan.git', { mode: 0o700, owner });
      store = await openDirNoFollow(anchor, 'scan.git');
      const info = await store.stat();
      if (info.uid !== uid || info.gid !== gid || (info.mode & 0o7777) !== 0o700)
        throw new ScanGitRefusalError('Scan git refused non-private scan.git');
      const gitAnchor = `/proc/self/fd/${store.fd}`;
      for (const dir of ['objects/info', 'objects/pack', 'refs/heads', 'refs/tags'])
        await ensureDirNoFollow(gitAnchor, dir, { mode: 0o700, owner });
      const config =
        format === 'sha256'
          ? '[core]\n\trepositoryformatversion = 1\n\tbare = true\n[extensions]\n\tobjectFormat = sha256\n'
          : '[core]\n\trepositoryformatversion = 0\n\tbare = true\n';
      const existing = await readTextNoFollow(gitAnchor, 'config', {
        strict: true,
        maxBytes: 4096,
      });
      // Refuse rather than reinterpret retained refs or locally written scratch objects.
      if (existing !== null && existing !== config)
        throw new ScanGitRefusalError('Scan git refused scratch config/object format mismatch');
      await writeFileNoFollow(gitAnchor, 'config', config, { fileMode: 0o600, owner });
      if (!(await lstatNoFollow(gitAnchor, 'HEAD', { strict: true })))
        await writeFileNoFollow(gitAnchor, 'HEAD', 'ref: refs/heads/scan\n', {
          mode: 'create-exclusive',
          fileMode: 0o600,
          owner,
        });
      await writeFileNoFollow(
        gitAnchor,
        'objects/info/alternates',
        `${quoteAlternatePath(sourceObjects)}\n`,
        {
          fileMode: 0o600,
          owner,
        },
      );
      // Remove ambient Git routing and command config as well as disabling system/global config.
      const cleanEnv = () =>
        Object.fromEntries([
          ...Object.keys(process.env)
            .filter((key) => key.startsWith('GIT_'))
            .map((key) => [key, undefined]),
          ...Object.entries({
            ...STORED_OBJECTS_GIT_ENV,
            GIT_CONFIG_NOSYSTEM: '1',
            GIT_CONFIG_GLOBAL: '/dev/null',
            GIT_NO_LAZY_FETCH: '1',
          }),
        ]);
      return await use({
        run(args, io = {}) {
          if (!active)
            return Promise.reject(new ScanGitRefusalError('Scan git workspace is closed'));
          const run = (async () => {
            await checkSource();
            await checkStore();
            const { env: credentialEnv, guardedRemote, attributeSource, ...runIo } = io;
            if (
              attributeSource !== undefined &&
              !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(attributeSource)
            )
              throw new ScanGitRefusalError('Scan git refused attribute source');
            // Scratch metadata is host-owned. Refuse an unexpected high-priority attributes
            // file rather than allowing it to override the empty-tree pin.
            if (
              attributeSource &&
              (await lstatNoFollow(gitAnchor, 'info/attributes', { strict: true }))
            )
              throw new ScanGitRefusalError('Scan git refused scratch attributes');
            const allowed =
              /^GIT_(?:HAIVE_(?:USER|PASS|HOST|PROTOCOL)|ALLOW_PROTOCOL|TERMINAL_PROMPT)$/;
            if (
              (guardedRemote !== undefined && typeof guardedRemote !== 'boolean') ||
              Object.entries(credentialEnv ?? {}).some(
                ([key, value]) =>
                  !allowed.test(key) ||
                  (key === 'GIT_ALLOW_PROTOCOL' && value !== 'http:https:ssh'),
              )
            )
              throw new ScanGitRefusalError('Scan git refused environment override');
            return gitRun(
              gitAnchor,
              [
                '--git-dir=.',
                '--bare',
                '-c',
                'safe.directory=*',
                '-c',
                'core.commitGraph=false',
                '-c',
                'core.multiPackIndex=false',
                ...args,
              ],
              {
                ...cleanEnv(),
                ...credentialEnv,
                ...(attributeSource ? { GIT_ATTR_SOURCE: attributeSource } : {}),
              },
              {
                ...runIo,
                guardedRemote: guardedRemote ? {} : undefined,
                maxBuffer: io.maxBuffer ?? 1024 * 1024,
                signal: io.signal ?? AbortSignal.timeout(300_000),
              },
            );
          })();
          pending.add(run);
          void run.then(
            () => pending.delete(run),
            () => pending.delete(run),
          );
          return run;
        },
      });
    } finally {
      active = false;
      // Also fence a caller that started a command without awaiting it.
      await Promise.allSettled(pending);
      await Promise.all([store?.close(), scratch?.close()]);
    }
  });
}

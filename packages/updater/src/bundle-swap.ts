import {
  RELEASE_BUNDLE_FILES,
  RELEASE_SCRIPT_FILES,
  type ReleaseManifest,
} from '@haive/shared/release';
import { safeErrorMessage } from '@haive/shared/logger';
import {
  bundleHash,
  bundleSwapFiles,
  classifyBundleHashes,
  inspectScripts,
  type ScriptName,
} from './bundle.js';
import type { ComposeContext } from './docker.js';
import { inDirectories, inInstall } from './install-files.js';

const RECORD = '.haive-bundle.json';
const NAMES = [...RELEASE_BUNDLE_FILES, RECORD] as const;
export type BundleState = {
  from: Record<string, string | null>;
  to: Record<string, string | null>;
  backupDir: string;
  overlay: 'docker-compose.gpu.yml' | 'docker-compose.vulkan.yml' | null;
  /** Managed helper scripts only (replaced or already current); absent when there is none. */
  scripts?: {
    from: Partial<Record<ScriptName, string>>;
    to: Partial<Record<ScriptName, string>>;
  };
};

const HASH = /^sha256:[0-9a-f]{64}$/;
const managedScripts = (state: BundleState): ScriptName[] =>
  RELEASE_SCRIPT_FILES.filter((name) => state.scripts?.to[name]);

function recordBytes(
  version: string,
  to: BundleState['to'],
  scripts: BundleState['scripts'],
): Buffer {
  const files = Object.fromEntries(
    RELEASE_BUNDLE_FILES.filter((name) => to[name]).map((name) => [name, to[name]]),
  );
  // Without managed scripts the bytes must match what an updater without script support wrote.
  const record = {
    version,
    files,
    ...(scripts
      ? {
          scripts: Object.fromEntries(
            RELEASE_SCRIPT_FILES.filter((name) => scripts.to[name]).map((name) => [
              name,
              scripts.to[name],
            ]),
          ),
        }
      : {}),
  };
  return Buffer.from(JSON.stringify(record) + '\n');
}

/** A malformed present journal entry is an error, never permission to skip restoration. */
export function readBundleState(value: unknown): BundleState | undefined {
  if (value === undefined) return undefined;
  const invalid = (): never => {
    throw new Error('invalid journal bundle metadata');
  };
  if (!value || typeof value !== 'object' || Array.isArray(value)) return invalid();
  const state = value as BundleState;
  if (
    typeof state.backupDir !== 'string' ||
    !/^\.haive-upgrade\/[A-Za-z0-9_-]+\/previous$/.test(state.backupDir) ||
    ![null, 'docker-compose.gpu.yml', 'docker-compose.vulkan.yml'].includes(state.overlay)
  )
    return invalid();
  for (const files of [state.from, state.to]) {
    if (
      !files ||
      typeof files !== 'object' ||
      Array.isArray(files) ||
      Object.keys(files).length !== NAMES.length
    )
      return invalid();
    for (const name of NAMES) {
      const hash = files[name];
      if (hash !== null && (typeof hash !== 'string' || !HASH.test(hash))) return invalid();
    }
  }
  if (state.scripts !== undefined) {
    const { from, to } = state.scripts ?? {};
    if (!from || !to || typeof from !== 'object' || typeof to !== 'object') return invalid();
    const names = Object.keys(to);
    if (!names.length || Object.keys(from).length !== names.length) return invalid();
    for (const name of names) {
      if (!(RELEASE_SCRIPT_FILES as readonly string[]).includes(name)) return invalid();
      for (const hash of [from[name as ScriptName], to[name as ScriptName]])
        if (typeof hash !== 'string' || !HASH.test(hash)) return invalid();
    }
  }
  return state;
}

const selectedFiles = (files: BundleState['from']): string[] => [
  'docker-compose.yml',
  'docker-compose.run.yml',
  ...(files['docker-compose.gpu.yml']
    ? ['docker-compose.gpu.yml']
    : files['docker-compose.vulkan.yml']
      ? ['docker-compose.vulkan.yml']
      : []),
];

/** Copy all installed allowlisted files, including local edits and an absent record marker.
 * Caller journals this result before any swap or maintenance hold can start. */
export async function backupBundle(
  compose: ComposeContext,
  runId: string,
  target: ReleaseManifest,
  replaceModified = false,
): Promise<BundleState> {
  const backupDir = `.haive-upgrade/${runId}/previous`;
  // Validate before using the run id as a directory component.
  if (!/^\.haive-upgrade\/[A-Za-z0-9_-]+\/previous$/.test(backupDir))
    throw new Error('invalid bundle run id');
  return inInstall(compose.dir, async (root) => {
    const from: BundleState['from'] = {};
    const to: BundleState['to'] = {};
    const installed = new Map<string, string | undefined>();
    let record: string | undefined;
    const scripts: NonNullable<BundleState['scripts']> = { from: {}, to: {} };
    await inDirectories(root, backupDir.split('/'), true, async (backup) => {
      for (const name of NAMES) {
        const current = await root.read(name);
        from[name] = current ? bundleHash(current.bytes) : null;
        installed.set(name, from[name] ?? undefined);
        to[name] = null;
        if (current) await backup.atomic(name, current.bytes, current.owner);
        if (name === RECORD) record = current?.bytes.toString('utf8');
      }
      let { kind } = classifyBundleHashes(target.bundle!, installed, record);
      const release = target.bundle!.scripts;
      for (const { name, verdict, file } of release
        ? await inspectScripts(root, release, record)
        : []) {
        if (!file || (verdict === 'modified' && !replaceModified)) continue;
        // A replaced edit exists only in this backup, so pruning must keep it.
        if (verdict === 'modified') kind = 'modified';
        await backup.atomic(name, file.bytes, file.owner);
        scripts.from[name] = bundleHash(file.bytes);
        scripts.to[name] = release!.files[name];
      }
      await backup.atomic('.haive-backup-kind', Buffer.from(`${kind}\n`));
    });
    for (const name of bundleSwapFiles(installed))
      to[name] = target.bundle!.files[name] ?? from[name] ?? null;
    const managed = Object.keys(scripts.to).length ? scripts : undefined;
    to[RECORD] = bundleHash(recordBytes(target.version, to, managed));
    const overlay = selectedFiles(from)[2] as BundleState['overlay'] | undefined;
    return {
      from,
      to,
      backupDir,
      overlay: overlay ?? null,
      ...(managed ? { scripts: managed } : {}),
    };
  });
}

/** Hash checks make both swap and restore repeatable after any individual rename. */
export async function swapBundle(
  compose: ComposeContext,
  state: BundleState,
  version: string,
): Promise<void> {
  await inInstall(compose.dir, async (root) => {
    const payload = new Map<string, Buffer>();
    await inDirectories(root, ['.haive-upgrade', 'pending', 'new'], false, async (staged) => {
      await inDirectories(root, state.backupDir.split('/'), false, async (backup) => {
        for (const name of RELEASE_BUNDLE_FILES) {
          if (!state.to[name]) continue;
          // An omitted installed overlay stays usable by the generated helper. Its verified
          // source is the backup, while every changed file must come from the staged release.
          const file =
            state.to[name] === state.from[name] ? await backup.read(name) : await staged.read(name);
          if (!file || bundleHash(file.bytes) !== state.to[name])
            throw new Error(`staged bundle hash mismatch: ${name}`);
          payload.set(name, file.bytes);
        }
        for (const name of managedScripts(state)) {
          const { from, to } = state.scripts!;
          const file = to[name] === from[name] ? await backup.read(name) : await staged.read(name);
          if (!file || bundleHash(file.bytes) !== to[name])
            throw new Error(`staged bundle hash mismatch: ${name}`);
          payload.set(name, file.bytes);
        }
      });
    });
    payload.set(RECORD, recordBytes(version, state.to, state.scripts));
    if (bundleHash(payload.get(RECORD)!) !== state.to[RECORD])
      throw new Error('bundle record hash mismatch');
    const to: Record<string, string | null | undefined> = { ...state.to, ...state.scripts?.to };
    // The record goes last, after every file it lists.
    for (const name of [...RELEASE_BUNDLE_FILES, ...managedScripts(state), RECORD]) {
      const current = await root.read(name);
      if ((current ? bundleHash(current.bytes) : null) === to[name]) continue;
      if (!to[name]) await root.remove(name);
      else
        await root.atomic(
          name,
          payload.get(name)!,
          name === RECORD ? { ...(current?.owner ?? root.owner), mode: 0o644 } : undefined,
        );
    }
  });
  compose.files = selectedFiles(state.to);
}

export class BundleBackupError extends Error {
  constructor(
    public readonly backupDir: string,
    cause: unknown,
  ) {
    super(`bundle backup unavailable at ${backupDir}: ${safeErrorMessage(cause)}`, { cause });
  }
}

export async function restoreBundle(compose: ComposeContext, state: BundleState): Promise<void> {
  await inInstall(compose.dir, async (root) => {
    const from: Record<string, string | null | undefined> = {
      ...state.from,
      ...state.scripts?.from,
    };
    const needed: string[] = [];
    for (const name of [...NAMES, ...managedScripts(state)]) {
      const current = await root.read(name);
      if ((current ? bundleHash(current.bytes) : null) !== from[name]) needed.push(name);
    }
    const saved = new Map<string, NonNullable<Awaited<ReturnType<typeof root.read>>>>();
    // Only open the backup when old bytes are needed. Validate all of those before any write.
    if (needed.some((name) => from[name])) {
      try {
        await inDirectories(root, state.backupDir.split('/'), false, async (backup) => {
          for (const name of needed) {
            if (!from[name]) continue;
            const file = await backup.read(name);
            if (!file || bundleHash(file.bytes) !== from[name])
              throw new Error(`backup bundle hash mismatch: ${name}`);
            saved.set(name, file);
          }
        });
      } catch (error) {
        throw new BundleBackupError(state.backupDir, error);
      }
    }
    for (const name of needed) {
      const file = saved.get(name);
      if (file) await root.atomic(name, file.bytes, file.owner);
      else await root.remove(name);
    }
  });
  compose.files = selectedFiles(state.from);
}

/** Only called after done: prune known backups; edits and unclassified backups need manual deletion. */
export async function pruneBundles(
  compose: ComposeContext,
  state: BundleState,
  log: (event: string, fields: Record<string, unknown>) => void = () => {},
): Promise<void> {
  const runId = state.backupDir.split('/')[1]!;
  await inInstall(compose.dir, (root) =>
    inDirectories(root, ['.haive-upgrade'], false, async (upgrades) => {
      for (const name of await upgrades.names()) {
        if (name === runId) continue;
        const prunable =
          name === 'pending' ||
          (await inDirectories(upgrades, [name, 'previous'], false, async (backup) => {
            const kind = (await backup.read('.haive-backup-kind'))?.bytes.toString('utf8');
            return kind === 'pristine\n' || kind === 'legacy-known\n';
          }).catch((error: unknown) => {
            // A run directory without a backup has no operator edits to retain.
            if ((error as NodeJS.ErrnoException).code === 'ENOENT') return true;
            throw error;
          }));
        if (prunable) await upgrades.removeTree(name);
        else
          log('bundle-backup-retained', {
            backupDir: `.haive-upgrade/${name}/previous`,
            reason: 'may contain operator edits; delete manually when no longer needed',
          });
      }
      await inDirectories(upgrades, [runId], false, async (run) => {
        for (const name of await run.names()) if (name !== 'previous') await run.removeTree(name);
      });
      log('bundle-backup-retained', {
        backupDir: state.backupDir,
        reason: 'newest backup; delete manually when no longer needed',
      });
    }),
  );
}

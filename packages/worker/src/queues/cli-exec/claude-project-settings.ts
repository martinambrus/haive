import { posix } from 'node:path';
import { eq } from 'drizzle-orm';
import { schema, type Database } from '@haive/database';
import {
  configService,
  CONFIG_KEYS,
  buildClaudeSettingsJson,
  RTK_SETTINGS_FILES,
} from '@haive/shared';
import { isPathContainmentError, lstatNoFollow } from '@haive/shared/fs-safe';
import type { DockerVolumeMount } from '../../sandbox/docker-runner.js';
import type { SandboxExtraFile } from '../../sandbox/sandbox-runner.js';
import { splitRepoSubpath, workspaceAnchor } from '../../repo/worktree-paths.js';
import {
  resolveInvocationWorkerRoot,
  WORKER_REPO_STORAGE_ROOT,
} from '../../repo/worktree-git-boundary.js';
import type { CliCommandSpec } from '../../cli-adapters/types.js';
import { safeErrorDetails } from '@haive/shared/logger';
import { log } from './_shared.js';
import { imageRunsRtkHook } from '../../sandbox/task-auth-volume.js';
import { SANDBOX_CORE_IMAGE } from '../../sandbox/image-composer.js';

/** The repository's project settings file, named once by the RTK template table. */
const PROJECT_SETTINGS_REL = RTK_SETTINGS_FILES.find(
  (file) => file.templateId === 'rtk.claude-settings',
)!.diskPath;

/** Outside both the repository and auth mounts. SandboxExtraFile mounts it read-only. */
export const CLAUDE_OWNED_SETTINGS_PATH = '/haive/claude-policy/settings.json';

export class ClaudeProjectSettingsError extends Error {
  readonly code = 'CLAUDE_PROJECT_SETTINGS_FAILED';
  constructor(
    readonly kind:
      'link' | 'outside mount' | 'lookup failure' | 'non-regular settings entry' = 'lookup failure',
    cause?: unknown,
  ) {
    super(
      `Claude project settings protection refused dispatch: ${kind}. Repair the workspace and Retry, ` +
        'or ask an administrator to disable "Claude project settings protection" ' +
        '(CLAUDE_PROJECT_SETTINGS_PROTECTION) to run without this protection.',
      // Preserve class/code, never a path, query parameter or credential from the cause's text.
      cause === undefined ? undefined : { cause: safeErrorDetails(cause) },
    );
    this.name = 'ClaudeProjectSettingsError';
  }
}

/** Older queued specs predate the explicit adapter declaration. All five builders already
 * supplied the bundled-skills env; the command fallback also covers legacy plain specs. */
export function isClaudeFamilySpec(spec: CliCommandSpec): boolean {
  return (
    spec.claudeFamily === true ||
    posix.basename(spec.command) === 'claude' ||
    (spec.outputFormat === 'claude-stream-json' &&
      spec.args.includes('--dangerously-skip-permissions') &&
      Object.hasOwn(spec.env, 'CLAUDE_CODE_DISABLE_BUNDLED_SKILLS'))
  );
}

/** Last-spawn policy, shared by managed calls (including rebuilt sub-agents) and direct
 * plugin commands. With the switch off, argv is the original array and no file is added.
 * The DB is lazy so repository-free probes and the kill switch require no policy lookup. */
export async function protectClaudeProjectSettings(
  database: () => Database,
  taskId: string | null,
  repoMount: DockerVolumeMount | null,
  cwd: string,
  claudeFamily: boolean,
  args: string[],
  sandboxImage: string | null = null,
): Promise<{ args: string[]; files: SandboxExtraFile[] }> {
  const unchanged = { args, files: [] };
  if (!claudeFamily || !repoMount) return unchanged;
  try {
    if (!(await configService.getBoolean(CONFIG_KEYS.CLAUDE_PROJECT_SETTINGS_PROTECTION, true)))
      return unchanged;
    if (!taskId) throw new ClaudeProjectSettingsError();
    const db = database();
    const task = await db.query.tasks.findFirst({
      where: eq(schema.tasks.id, taskId),
      columns: { userId: true, repositoryId: true },
    });
    if (!task) throw new ClaudeProjectSettingsError();
    let rtkEnabled = false;
    let storagePath: string | null = null;
    if (task.repositoryId) {
      const repo = await db.query.repositories.findFirst({
        where: eq(schema.repositories.id, task.repositoryId),
        columns: { rtkEnabled: true, storagePath: true, localPath: true },
      });
      if (!repo || typeof repo.rtkEnabled !== 'boolean') throw new ClaudeProjectSettingsError();
      rtkEnabled = repo.rtkEnabled;
      storagePath = repo.storagePath ?? repo.localPath;
    }
    const target = posix.normalize(repoMount.target);
    const cwdRel = posix.relative(target, cwd);
    if (!posix.isAbsolute(cwd) || cwdRel === '..' || cwdRel.startsWith('../'))
      throw new ClaudeProjectSettingsError('outside mount');
    const workerRoot = task.repositoryId
      ? resolveInvocationWorkerRoot({
          repoMountSubpath: repoMount.subpath,
          storagePath,
          userId: task.userId,
          repositoryId: task.repositoryId,
        })
      : repoMount.source;
    const root = repoMount.subpath
      ? splitRepoSubpath(WORKER_REPO_STORAGE_ROOT, repoMount.subpath)
      : (() => {
          const { anchor, prefix } = workspaceAnchor(workerRoot);
          return { anchor, rel: prefix };
        })();
    // A missing root is not evidence that the mounted repository has no settings.
    const rootEntry = await lstatNoFollow(root.anchor, root.rel, { strict: true });
    if (rootEntry?.kind !== 'directory')
      throw new ClaudeProjectSettingsError(
        'lookup failure',
        Object.assign(new Error('Repository root unavailable'), {
          code: rootEntry ? 'ENOTDIR' : 'ENOENT',
        }),
      );
    const rel = posix.join(root.rel, cwdRel, PROJECT_SETTINGS_REL);
    // Strict: only ENOENT/ENOTDIR are absence. A linked parent throws; a linked
    // leaf is returned as such. Neither may be treated as an absent settings file.
    const entry = await lstatNoFollow(root.anchor, rel, { strict: true });
    if (entry && entry.kind !== 'file')
      throw new ClaudeProjectSettingsError(
        entry.kind === 'symlink' ? 'link' : 'non-regular settings entry',
      );
    // These are the file-writing native tools listed by 2.1.332, plus legacy MultiEdit.
    // Path-scoped denies in --disallowedTools are not enforced in bypass mode; file denies are.
    const deny = ['Write', 'Edit', 'MultiEdit', 'NotebookEdit'].flatMap((tool) =>
      ['settings.json', 'settings.local.json'].flatMap((file) =>
        [
          `.claude/${file}`,
          `./.claude/${file}`,
          `**/.claude/${file}`,
          `./**/.claude/${file}`,
          `/${posix.join(cwd, '.claude', file)}`,
          `//**/.claude/${file}`,
        ].map((path) => `${tool}(${path})`),
      ),
    );
    const settings = {
      ...(rtkEnabled &&
      (await imageRunsRtkHook(
        sandboxImage ?? process.env.SANDBOX_IMAGE ?? SANDBOX_CORE_IMAGE,
        'claude',
      ))
        ? JSON.parse(buildClaudeSettingsJson())
        : {}),
      permissions: { deny },
    };
    return {
      args: [
        ...args,
        '--setting-sources',
        'user,project',
        '--settings',
        CLAUDE_OWNED_SETTINGS_PATH,
      ],
      files: [
        {
          containerPath: CLAUDE_OWNED_SETTINGS_PATH,
          content: `${JSON.stringify(settings, null, 2)}\n`,
        },
        ...(entry ? [{ containerPath: posix.join(cwd, PROJECT_SETTINGS_REL), content: '' }] : []),
      ],
    };
  } catch (cause) {
    const error =
      cause instanceof ClaudeProjectSettingsError
        ? cause
        : new ClaudeProjectSettingsError(
            isPathContainmentError(cause, 'link') ? 'link' : 'lookup failure',
            cause,
          );
    log.warn(
      { taskId, kind: error.kind, cause: error.cause },
      'Claude project settings protection refused dispatch',
    );
    throw error;
  }
}

import { posix } from 'node:path';
import type { Database } from '@haive/database';
import { configService, CONFIG_KEYS, RTK_SETTINGS_FILES } from '@haive/shared';
import { isPathContainmentError, lstatNoFollow, readdirNoFollow } from '@haive/shared/fs-safe';
import { safeErrorDetails } from '@haive/shared/logger';
import { TOOLING_LIMITS, type ToolingLimits } from '@haive/shared/project-tooling';
import { emitToolingPolicy, replayProjectTooling } from './project-tooling.js';
import type { GrokHookView } from './grok-hook-view.js';
import { grokWorktreeMarker, overlapsMount, type InvocationGitBoundary } from './gitfile-mask.js';
import type { CliCommandSpec } from '../../cli-adapters/types.js';
import type { DockerVolumeMount } from '../../sandbox/docker-runner.js';
import type { SandboxExtraFile } from '../../sandbox/sandbox-runner.js';
import {
  logRefusedDispatch,
  probeProjectSettings,
  projectSettingsRemedy,
  type ProjectSettingsPolicy,
  type ProjectSettingsRefusal,
} from './project-settings.js';

/** Claude's project settings file, named once by the RTK template table. */
const CLAUDE_SETTINGS_REL = RTK_SETTINGS_FILES.find(
  (file) => file.templateId === 'rtk.claude-settings',
)!.diskPath;

const SOURCES = [
  '.grok/config.toml',
  '.grok/lsp.json',
  '.mcp.json',
  '.cursor/mcp.json',
  '.cursor/hooks.json',
  '.codex/hooks.json',
  CLAUDE_SETTINGS_REL,
  '.claude/settings.local.json',
];

export class GrokProjectSettingsError extends Error {
  readonly code = 'GROK_PROJECT_SETTINGS_FAILED';
  constructor(
    readonly kind: ProjectSettingsRefusal | 'hook view preparation failure' = 'lookup failure',
    cause?: unknown,
    policy?: ProjectSettingsPolicy,
  ) {
    super(
      policy === 'benchmark-managed'
        ? `Grok benchmark project settings protection refused dispatch: ${kind}. ` +
            'The benchmark repository must be repaired before retrying.'
        : kind === 'hook view preparation failure'
          ? `Grok project settings protection refused dispatch: ${kind}. ` +
            'Ask an administrator to check free space and write permissions on the worker wrappers volume, then Retry.'
          : `Grok project settings protection refused dispatch: ${kind}. ${projectSettingsRemedy(kind)}, ` +
            'or ask an administrator to disable "Grok project settings protection" ' +
            '(GROK_PROJECT_SETTINGS_PROTECTION) to run without this protection.',
      cause === undefined ? undefined : { cause: safeErrorDetails(cause) },
    );
    this.name = 'GrokProjectSettingsError';
  }
}

/** Older queued custom executables share Claude's output parser but use Grok's wire flag. */
export function isGrokFamilySpec(spec: CliCommandSpec): boolean {
  return (
    spec.grokFamily === true ||
    posix.basename(spec.command) === 'grok' ||
    (spec.outputFormat === 'claude-stream-json' &&
      spec.args.includes('streaming-messages-json') &&
      Object.hasOwn(spec.env, 'GROK_FOLDER_TRUST'))
  );
}

type GrokLaunch = {
  /** Direct plugin installs and legacy specs only participate in masking. */
  replay?: boolean;
  boundary: InvocationGitBoundary;
  files: SandboxExtraFile[];
  mounts: DockerVolumeMount[];
};

export async function protectGrokProjectSettings(
  database: () => Database,
  taskId: string | null,
  repoMount: DockerVolumeMount | null,
  cwd: string,
  grokFamily: boolean,
  invocationId: string | null = null,
  policy?: ProjectSettingsPolicy,
  overrides: Partial<Pick<ToolingLimits, 'cwdDepth' | 'entries' | 'hooks'>> = {},
  launch?: GrokLaunch,
): Promise<{
  files: SandboxExtraFile[];
  mounts: DockerVolumeMount[];
  replaced?: SandboxExtraFile;
  view?: GrokHookView;
}> {
  const mounts: DockerVolumeMount[] = [];
  if (!grokFamily || !repoMount) return { files: [], mounts };
  const refuse = (kind?: ProjectSettingsRefusal, cause?: unknown) =>
    new GrokProjectSettingsError(kind, cause, policy);
  try {
    if (
      policy !== 'benchmark-managed' &&
      !(await configService.getBoolean(CONFIG_KEYS.GROK_PROJECT_SETTINGS_PROTECTION, true))
    ) {
      const marker =
        launch &&
        (await grokWorktreeMarker(repoMount, launch.boundary, launch.files, launch.mounts));
      return marker ?? { files: [], mounts };
    }

    const limits = { ...TOOLING_LIMITS, ...overrides };
    const probe = await probeProjectSettings(
      database,
      taskId,
      repoMount,
      cwd,
      async ({ anchor, rel }, cwdRel) => {
        const depth = cwdRel ? cwdRel.split('/').length : 0;
        if (depth > limits.cwdDepth || /[,"\r\n]/.test(cwd)) throw refuse();
        const paths: string[] = [];
        let remaining = limits.entries;
        let hooks = 0;
        // A visible .git lets Grok discover sources above cwd. Stop at this mount's root,
        // even when the worker sees a larger checkout around the mounted worktree.
        for (let i = 0; i <= depth; i++) {
          const prefix = '../'.repeat(i);
          const directory = posix.join(rel, cwdRel, prefix);
          for (const source of SOURCES) paths.push(prefix + source);
          const entries = await readdirNoFollow(anchor, posix.join(directory, '.grok/hooks'), {
            strict: true,
            strictNames: true,
            maxEntries: remaining,
          });
          remaining -= entries?.length ?? 0;
          for (const entry of entries ?? []) {
            if (!entry.name.endsWith('.json')) continue;
            // Docker's --mount uses comma-separated fields. Never admit a second field
            // from a repository-controlled destination.
            if (++hooks > limits.hooks || /[,"\r\n]/.test(entry.name)) throw refuse();
            paths.push(prefix + '.grok/hooks/' + entry.name);
          }
          const plugins = await lstatNoFollow(anchor, posix.join(directory, '.grok/plugins'), {
            strict: true,
          });
          if (!plugins) continue;
          if (plugins.kind !== 'directory')
            throw refuse(plugins.kind === 'symlink' ? 'link' : 'non-regular settings entry');
          mounts.push({
            source: '',
            target: posix.join(cwd, prefix, '.grok/plugins'),
            tmpfs: true,
            readOnly: true,
          });
        }
        return paths;
      },
      refuse,
      policy,
    );
    const files = probe.files.map(({ containerPath }) => ({
      containerPath,
      content: containerPath.endsWith('.toml') ? '' : '{}\n',
    }));
    const baseline = { files, mounts };
    if (
      launch?.replay === undefined ||
      !taskId ||
      !probe.task?.repositoryId ||
      probe.cwdRel !== '.'
    )
      return baseline;

    const { userId, repositoryId } = probe.task;
    const { anchor, rel } = probe.root;
    const target = posix.join(cwd, '.grok/hooks');
    const isHookMask = (file: SandboxExtraFile) => file.containerPath.startsWith(target + '/');
    const hookMasks = files.filter(isHookMask);
    // A competing file may be a secret mask. Never drop it to make a directory mount fit.
    if (!hookMasks.length) return baseline;
    // Snapshots use a scratch subpath and local imports have none. Both still need a masked policy event.
    const eligible =
      !repoMount.readOnly &&
      repoMount.subpath === posix.join(userId, repositoryId, rel) &&
      policy !== 'benchmark-managed' &&
      launch.replay &&
      !launch.files.some((f) => overlapsMount(f.containerPath, target)) &&
      !launch.mounts.some((m) => m !== repoMount && overlapsMount(m.target, target));

    const { boundary } = launch;
    const marker = eligible
      ? await grokWorktreeMarker(repoMount, boundary, launch.files, launch.mounts)
      : null;
    const rootCheckout =
      boundary.kind === 'repository' &&
      rel === '' &&
      boundary.gitData.mounts.some(
        (m) => m.readOnly && m.target === posix.join(cwd, '.git') && launch.mounts.includes(m),
      );

    const projection = await replayProjectTooling(
      database,
      taskId,
      { ...probe, files: hookMasks },
      'grok',
      undefined,
      { invocationId, snapshot: !eligible || (!marker && !rootCheckout) },
    );
    if (!projection) return baseline;
    return {
      mounts: [...mounts, ...(marker?.mounts ?? [])],
      files: [...files.filter((file) => !isHookMask(file)), ...(marker?.files ?? [])],
      replaced: marker?.replaced,
      view: {
        anchor,
        rel: posix.join(rel, '.grok/hooks'),
        target,
        record: (applied) =>
          emitToolingPolicy(
            database,
            taskId,
            applied
              ? projection.payload
              : { ...projection.payload, state: 'unavailable', reason: 'internal' },
          ),
        files: projection.files.map(({ path, hooks }) => ({
          containerPath: posix.join(cwd, path),
          content: JSON.stringify({ hooks }) + '\n',
        })),
      },
    };
  } catch (cause) {
    const error =
      cause instanceof GrokProjectSettingsError
        ? cause
        : refuse(isPathContainmentError(cause, 'link') ? 'link' : 'lookup failure', cause);
    logRefusedDispatch('Grok', { taskId, invocationId, kind: error.kind, cause: error.cause });
    throw error;
  }
}

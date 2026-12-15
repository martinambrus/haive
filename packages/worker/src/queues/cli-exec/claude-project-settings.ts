import { posix } from 'node:path';
import type { Database } from '@haive/database';
import {
  configService,
  CONFIG_KEYS,
  buildClaudeSettingsJson,
  RTK_SETTINGS_FILES,
} from '@haive/shared';
import { isPathContainmentError } from '@haive/shared/fs-safe';
import type { DockerVolumeMount } from '../../sandbox/docker-runner.js';
import type { SandboxExtraFile } from '../../sandbox/sandbox-runner.js';
import { probeProjectSettings } from './project-settings.js';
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
    const { rtkEnabled, files } = await probeProjectSettings(
      database,
      taskId,
      repoMount,
      cwd,
      [PROJECT_SETTINGS_REL],
      (kind, cause) => new ClaudeProjectSettingsError(kind, cause),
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
        ...files,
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

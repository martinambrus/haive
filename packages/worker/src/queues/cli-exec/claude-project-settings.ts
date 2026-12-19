import { managedClaudeSettingsDenies } from '@haive/shared/project-tooling';
import { replayProjectTooling } from './project-tooling.js';
import { posix } from 'node:path';
import type { Database } from '@haive/database';
import {
  configService,
  CONFIG_KEYS,
  buildClaudeSettingsJson,
  RTK_SETTINGS_FILES,
} from '@haive/shared';
import { isPathContainmentError } from '@haive/shared/fs-safe';
import { defaultDockerRunner } from '../../sandbox/docker-runner.js';
import type { DockerRunner, DockerVolumeMount } from '../../sandbox/docker-runner.js';
import type { SandboxExtraFile } from '../../sandbox/sandbox-runner.js';
import { probeProjectSettings, type ProjectSettingsPolicy } from './project-settings.js';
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
    policy?: ProjectSettingsPolicy,
  ) {
    super(
      policy === 'benchmark-managed'
        ? `Claude benchmark project settings protection refused dispatch: ${kind}. ` +
            'The benchmark repository must be repaired before retrying.'
        : `Claude project settings protection refused dispatch: ${kind}. Repair the workspace and Retry, ` +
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
  consent: {
    finalEnv?: Record<string, string>;
    invocationId?: string | null;
    snapshot?: boolean;
    projectSettingsPolicy?: ProjectSettingsPolicy;
  } = {},
  runner?: DockerRunner,
): Promise<{ args: string[]; files: SandboxExtraFile[]; image?: string }> {
  const unchanged = { args, files: [] };
  if (!claudeFamily || !repoMount) return unchanged;
  try {
    const benchmark = consent.projectSettingsPolicy === 'benchmark-managed';
    if (
      !benchmark &&
      !(await configService.getBoolean(CONFIG_KEYS.CLAUDE_PROJECT_SETTINGS_PROTECTION, true))
    )
      return unchanged;
    const probe = await probeProjectSettings(
      database,
      taskId,
      repoMount,
      cwd,
      [PROJECT_SETTINGS_REL],
      (kind, cause) => new ClaudeProjectSettingsError(kind, cause, consent.projectSettingsPolicy),
      consent.projectSettingsPolicy,
    );
    const { rtkEnabled, files } = probe;
    // These are the file-writing native tools listed by 2.1.332, plus legacy MultiEdit.
    // Path-scoped denies in --disallowedTools are not enforced in bypass mode; file denies are.
    const deny = managedClaudeSettingsDenies(cwd);
    const managed = {
      ...(rtkEnabled &&
      (await (runner
        ? imageRunsRtkHook(
            sandboxImage ?? process.env.SANDBOX_IMAGE ?? SANDBOX_CORE_IMAGE,
            'claude',
            runner,
          )
        : imageRunsRtkHook(
            sandboxImage ?? process.env.SANDBOX_IMAGE ?? SANDBOX_CORE_IMAGE,
            'claude',
          )))
        ? JSON.parse(buildClaudeSettingsJson())
        : {}),
      permissions: { deny },
    };
    let pinnedImage: string | undefined;
    const settings = benchmark
      ? managed
      : await replayProjectTooling(database, taskId, probe, 'claude', managed, {
          ...consent,
          imageEnv: async () => {
            const inspected = await (runner ?? defaultDockerRunner).inspect(
              sandboxImage ?? process.env.SANDBOX_IMAGE ?? SANDBOX_CORE_IMAGE,
            );
            if (
              !inspected.exists ||
              !inspected.imageId ||
              !/^sha256:[a-f0-9]{64}$/.test(inspected.imageId) ||
              !inspected.environmentNames
            )
              throw new Error('Image environment unavailable');
            pinnedImage = inspected.imageId;
            return Object.fromEntries(inspected.environmentNames.map((n) => [n, '']));
          },
        });
    return {
      ...(settings !== managed && pinnedImage ? { image: pinnedImage } : {}),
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
          ...(settings !== managed ? { private: true } : {}),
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
            consent.projectSettingsPolicy,
          );
    log.warn(
      { taskId, kind: error.kind, cause: error.cause },
      'Claude project settings protection refused dispatch',
    );
    throw error;
  }
}

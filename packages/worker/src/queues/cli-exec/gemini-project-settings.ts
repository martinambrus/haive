import { replayProjectTooling } from './project-tooling.js';
import { posix } from 'node:path';
import type { Database } from '@haive/database';
import { configService, CONFIG_KEYS, RTK_SETTINGS_FILES } from '@haive/shared';
import { isPathContainmentError } from '@haive/shared/fs-safe';
import { safeErrorDetails } from '@haive/shared/logger';
import type { CliCommandSpec } from '../../cli-adapters/types.js';
import { defaultDockerRunner } from '../../sandbox/docker-runner.js';
import type { DockerRunner, DockerVolumeMount } from '../../sandbox/docker-runner.js';
import type { SandboxExtraFile } from '../../sandbox/sandbox-runner.js';
import { SANDBOX_CORE_IMAGE } from '../../sandbox/image-composer.js';
import { imageRunsRtkHook } from '../../sandbox/task-auth-volume.js';
import {
  prepareGeminiSettings,
  GeminiSettingsPreparationError,
} from '../../sandbox/gemini-settings.js';
import {
  logRefusedDispatch,
  probeProjectSettings,
  projectSettingsRemedy,
  type ProjectSettingsRefusal,
  type ProjectSettingsPolicy,
} from './project-settings.js';

/** The repository's Gemini project settings file, named once by the RTK template table. */
const PROJECT_SETTINGS_REL = RTK_SETTINGS_FILES.find(
  (file) => file.templateId === 'rtk.gemini-settings',
)!.diskPath;

export const GEMINI_OWNED_SETTINGS_PATH = '/haive/gemini-policy/settings.json';
export class GeminiProjectSettingsError extends Error {
  readonly code = 'GEMINI_PROJECT_SETTINGS_FAILED';
  constructor(
    readonly kind: ProjectSettingsRefusal = 'lookup failure',
    cause?: unknown,
    policy?: ProjectSettingsPolicy,
  ) {
    super(
      policy === 'benchmark-managed'
        ? `Gemini benchmark project settings protection refused dispatch: ${kind}. ` +
            'The benchmark repository must be repaired before retrying.'
        : `Gemini project settings protection refused dispatch: ${kind}. ${projectSettingsRemedy(kind)}, ` +
            'or ask an administrator to disable "Gemini project settings protection" ' +
            '(GEMINI_PROJECT_SETTINGS_PROTECTION) to run without this protection.',
      cause === undefined ? undefined : { cause: safeErrorDetails(cause) },
    );
    this.name = 'GeminiProjectSettingsError';
  }
}

export async function protectGeminiProjectSettings(
  database: () => Database,
  taskId: string | null,
  repoMount: DockerVolumeMount | null,
  cwd: string,
  spec: CliCommandSpec,
  image: string | null,
  authMounts: DockerVolumeMount[],
  invocationId: string | null = null,
  consent: {
    finalEnv?: Record<string, string>;
    snapshot?: boolean;
    projectSettingsPolicy?: ProjectSettingsPolicy;
    signal?: AbortSignal;
  } = {},
  runner?: DockerRunner,
): Promise<{
  env: Record<string, string>;
  files: SandboxExtraFile[];
  image?: string;
  privateEnvNames?: string[];
}> {
  const unchanged = { env: spec.env, files: [] };
  if (
    !repoMount ||
    !(
      spec.geminiFamily === true ||
      spec.outputFormat === 'gemini-json' ||
      posix.basename(spec.command) === 'gemini'
    )
  )
    return unchanged;
  try {
    const benchmark = consent.projectSettingsPolicy === 'benchmark-managed';
    if (
      !benchmark &&
      !(await configService.getBoolean(CONFIG_KEYS.GEMINI_PROJECT_SETTINGS_PROTECTION, true))
    )
      return unchanged;
    const parentEnvPaths = posix
      .relative(posix.normalize(repoMount.target), cwd)
      .split('/')
      .filter(Boolean)
      .map((_, index) => posix.join('../'.repeat(index + 1), '.gemini/.env'));
    const probe = await probeProjectSettings(
      database,
      taskId,
      repoMount,
      cwd,
      [PROJECT_SETTINGS_REL, '.gemini/.env', ...parentEnvPaths],
      (kind, cause) => new GeminiProjectSettingsError(kind, cause, consent.projectSettingsPolicy),
      consent.projectSettingsPolicy,
    );
    const executionImage = image ?? process.env.SANDBOX_IMAGE ?? SANDBOX_CORE_IMAGE;
    let pinnedImage: string | undefined;
    const managed: Awaited<ReturnType<typeof replayProjectTooling>> = {};
    const projected = benchmark
      ? managed
      : await replayProjectTooling(database, taskId, probe, 'gemini', managed, {
          ...consent,
          finalEnv: consent.finalEnv ?? spec.env,
          invocationId,
          imageEnv: async () => {
            const inspected = await (runner ?? defaultDockerRunner).inspect(executionImage);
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
    let content: string;
    try {
      const rtk =
        probe.rtkEnabled &&
        (await (runner
          ? imageRunsRtkHook(pinnedImage ?? executionImage, 'gemini', runner)
          : imageRunsRtkHook(pinnedImage ?? executionImage, 'gemini')));
      const args = [
        pinnedImage ?? executionImage,
        spec.env.GEMINI_CLI_SYSTEM_SETTINGS_PATH,
        authMounts,
        rtk,
      ] as const;
      content = await prepareGeminiSettings(...args, runner, consent.signal);
    } catch (cause) {
      consent.signal?.throwIfAborted();
      throw new GeminiSettingsPreparationError(cause);
    }
    return {
      ...(projected !== managed && pinnedImage ? { image: pinnedImage } : {}),
      ...(projected.env ? { privateEnvNames: Object.keys(projected.env) } : {}),
      env: {
        ...spec.env,
        ...projected.env,
        GEMINI_CLI_SYSTEM_SETTINGS_PATH: GEMINI_OWNED_SETTINGS_PATH,
      },
      files: [
        { containerPath: GEMINI_OWNED_SETTINGS_PATH, content, rootOwned: true },
        ...probe.files.map((file) =>
          file.containerPath === posix.join(cwd, PROJECT_SETTINGS_REL)
            ? {
                ...file,
                content: projected.hooks
                  ? JSON.stringify({ hooks: projected.hooks }) + '\n'
                  : '{}\n',
                ...(projected.hooks ? { private: true } : {}),
              }
            : file,
        ),
      ],
    };
  } catch (cause) {
    // A stopped run is not a refusal.
    if (consent.signal?.aborted && cause === consent.signal.reason) throw cause;
    const error =
      cause instanceof GeminiProjectSettingsError || cause instanceof GeminiSettingsPreparationError
        ? cause
        : new GeminiProjectSettingsError(
            isPathContainmentError(cause, 'link') ? 'link' : 'lookup failure',
            cause,
            consent.projectSettingsPolicy,
          );
    logRefusedDispatch('Gemini', {
      taskId,
      invocationId,
      kind: error.kind,
      cause: error.cause,
    });
    throw error;
  }
}

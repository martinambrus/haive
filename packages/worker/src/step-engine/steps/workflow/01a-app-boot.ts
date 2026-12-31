import { safeErrorDetails } from '@haive/shared/logger';
import { redactCredentialText } from '@haive/shared/credential-scan';
import { lstatNoFollow, readTextNoFollow } from '@haive/shared/fs-safe';
import { workspaceAnchor } from '../../../repo/worktree-paths.js';
import type { FormSchema } from '@haive/shared';
import type { StepContext, StepDefinition } from '../../step-definition.js';
import { RetryableParseError, TaskCancelledError } from '../../step-definition.js';
import { loadPreviousStepOutput } from '../onboarding/_helpers.js';
import { getTaskEnvTemplate } from '../env-replicate/_shared.js';
import { usesAppRunner } from './_app-runner-tool.js';
import { resolveDdevWorkspace } from './_task-meta.js';
import { parseJsonLoose } from '../_fenced-json.js';
import {
  appRunnerHandleForTask,
  ensureAppRunnerStarted,
  installInRunner,
  launchAppInRunner,
  withAppRunnerTurn,
} from '../../../sandbox/app-runner.js';
import {
  appLaunchFailure,
  bootCommandDetails,
  scrubAppOutput,
  scrubBootOutput,
} from '../../../sandbox/boot-failure.js';
import {
  deferRuntimeRefusal,
  RuntimeAdmissionDeferredError,
} from '../../../sandbox/runtime-wait.js';
import { RuntimeSlotAbortedError } from '../../../sandbox/runtime-admission.js';

const HOST_EXEC_DISABLED =
  'Host execution is disabled: Haive runs a project only inside a container. Build an environment template for this repository so the app can run in its app-runner.';

const DOCKER_COMPOSE_NOT_BOOTABLE =
  'Docker Compose projects cannot be booted: Haive runs a project only inside its app-runner (one process) or DDEV.';

type ContainerTool = 'ddev' | 'docker-compose' | 'docker' | 'none';

const hostExecReason = (containerTool: ContainerTool): string =>
  containerTool === 'docker-compose' ? DOCKER_COMPOSE_NOT_BOOTABLE : HOST_EXEC_DISABLED;
type PackageManager = 'pnpm' | 'npm' | 'yarn' | 'bun' | 'none';

/** Framework entrypoints we can map to a deterministic run command without an
 *  LLM. Keyed off files present in the workspace. */
interface FrameworkFiles {
  artisan: boolean; // Laravel
  managePy: boolean; // Django
  rails: boolean; // Rails (bin/rails or config.ru)
  goMod: boolean; // Go
  phpPublicIndex: boolean; // plain PHP front controller
  phpRootIndex: boolean; // plain PHP, front controller at the repository root
  composerJson: boolean;
}

interface AppBootDetect {
  workspacePath: string;
  containerTool: ContainerTool;
  hasDevScript: boolean;
  devScriptName: string | null;
  packageManager: PackageManager;
  suggestedBootCommand: string;
  suggestedInstallCommand: string;
  suggestedPort: number;
  /** Run the app inside its per-task app-runner container (non-DDEV
   *  single-process path): requires a ready env image + a resolvable repo
   *  subpath. Gives port/network isolation per task. */
  containerized: boolean;
  envImageTag: string | null;
  repoSubpath: string | null;
  skip: boolean;
  skipReason: string | null;
}

interface AppBootApply {
  booted: boolean;
  skipped: boolean;
  bootCommand: string | null;
  appUrl: string | null;
  healthCheckPassed: boolean;
  output: string;
  /** Set on the containerized path (non-DDEV app-runner). */
  containerized?: boolean;
  runtimeContainer?: string | null;
  port?: number | null;
  installCommand?: string;
}

interface RunRecipe {
  installCommand: string;
  runCommand: string;
  port: number;
}

/** A marker FILE in the workspace, walked rather than joined.
 *
 *  The workspace is a WORKTREE — under `.haive/`, which the sandbox mounts read-write — so it is
 *  SPLIT rather than used as the anchor, exactly as `readPackageScripts` does below. `kind === 'file'`
 *  is what every caller here means: all of these markers are files, and the `pathExists` this
 *  replaced was `stat`-based, so it followed a link AND read a dangling one as absent. */
async function hasWorkspaceFile(workspace: string, rel: string): Promise<boolean> {
  const { anchor, prefix } = workspaceAnchor(workspace);
  return (await lstatNoFollow(anchor, `${prefix}${rel}`))?.kind === 'file';
}

export async function detectPackageManager(workspace: string): Promise<PackageManager> {
  if (await hasWorkspaceFile(workspace, 'pnpm-lock.yaml')) return 'pnpm';
  if (await hasWorkspaceFile(workspace, 'bun.lockb')) return 'bun';
  if (await hasWorkspaceFile(workspace, 'bun.lock')) return 'bun';
  if (await hasWorkspaceFile(workspace, 'yarn.lock')) return 'yarn';
  if (await hasWorkspaceFile(workspace, 'package-lock.json')) return 'npm';
  if (await hasWorkspaceFile(workspace, 'npm-shrinkwrap.json')) return 'npm';
  return 'none';
}

async function readPackageScripts(workspace: string): Promise<Record<string, string>> {
  // The workspace is a WORKTREE, which sits under `.haive/` and so is never the anchor. One lenient
  // read replaces the probe AND the read: `null` covers absent, unreadable and refused alike, which
  // is what the `pathExists` + `catch` pair already folded together.
  const { anchor, prefix } = workspaceAnchor(workspace);
  const raw = await readTextNoFollow(anchor, `${prefix}package.json`);
  if (raw === null) return {};
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (parsed?.scripts && typeof parsed.scripts === 'object') {
      return parsed.scripts as Record<string, string>;
    }
    return {};
  } catch {
    return {};
  }
}

function pickDevScript(scripts: Record<string, string>): string | null {
  const candidates = ['dev', 'start:dev', 'serve', 'start'];
  for (const name of candidates) {
    if (typeof scripts[name] === 'string' && scripts[name].length > 0) return name;
  }
  return null;
}

async function detectFrameworkFiles(workspace: string): Promise<FrameworkFiles> {
  const [artisan, managePy, binRails, configRu, goMod, phpPublicIndex, phpRootIndex, composerJson] =
    await Promise.all([
      hasWorkspaceFile(workspace, 'artisan'),
      hasWorkspaceFile(workspace, 'manage.py'),
      hasWorkspaceFile(workspace, 'bin/rails'),
      hasWorkspaceFile(workspace, 'config.ru'),
      hasWorkspaceFile(workspace, 'go.mod'),
      hasWorkspaceFile(workspace, 'public/index.php'),
      hasWorkspaceFile(workspace, 'index.php'),
      hasWorkspaceFile(workspace, 'composer.json'),
    ]);
  return {
    artisan,
    managePy,
    rails: binRails || configRu,
    goMod,
    phpPublicIndex,
    phpRootIndex,
    composerJson,
  };
}

function buildSuggestedCommand(
  pm: PackageManager,
  devScript: string | null,
  fw: FrameworkFiles,
  port: number,
): string {
  if (devScript && pm !== 'none') return `${pm} run ${devScript}`;
  // Deterministic framework fallbacks (bind 0.0.0.0 so the in-container
  // browser reaches it on localhost regardless of the framework default).
  if (fw.artisan) return `php artisan serve --host=0.0.0.0 --port=${port}`;
  if (fw.managePy) return `python3 manage.py runserver 0.0.0.0:${port}`;
  if (fw.rails) return `bundle exec rails server -b 0.0.0.0 -p ${port}`;
  if (fw.phpPublicIndex) return `php -S 0.0.0.0:${port} -t public`;
  if (fw.goMod) return 'go run .';
  if (fw.phpRootIndex) return `php -S 0.0.0.0:${port}`;
  return '';
}

export function buildInstallCommand(
  pm: PackageManager,
  fw: FrameworkFiles,
  hasPackageJson: boolean,
): string {
  if (hasPackageJson && pm !== 'none') return `${pm} install`;
  if (fw.artisan || fw.phpPublicIndex) return 'composer install';
  if (fw.managePy) return 'pip install --break-system-packages -r requirements.txt';
  if (fw.rails) return 'bundle install';
  if (fw.goMod) return 'go mod download';
  if (fw.phpRootIndex && fw.composerJson) return 'composer install';
  return '';
}

/** Best-effort port guess: an explicit flag in the dev script wins, else a
 *  framework default. Only a hint — the form lets the user correct it. */
function guessPort(
  containerTool: ContainerTool,
  devScript: string | null,
  scripts: Record<string, string>,
  fw: FrameworkFiles,
): number {
  if (usesAppRunner(containerTool) && devScript && scripts[devScript]) {
    const s = scripts[devScript];
    const m = s.match(/(?:--port[=\s]+|(?:^|\s)-p[=\s]+|PORT[=\s]+)(\d{2,5})/);
    if (m?.[1]) return Number(m[1]);
    if (/\bvite\b/.test(s)) return 5173;
    if (/\bnuxt\b/.test(s)) return 3000;
    if (/\bastro\b/.test(s)) return 4321;
  }
  if (fw.managePy || fw.artisan || fw.phpPublicIndex) return 8000;
  if (fw.rails) return 3000;
  if (fw.goMod) return 8080;
  if (fw.phpRootIndex) return 8000;
  return 3000;
}

function parseRunRecipe(raw: unknown): RunRecipe | null {
  if (!raw) return null;
  let obj: unknown = raw;
  if (typeof raw === 'string') {
    obj = parseJsonLoose(raw);
  }
  if (typeof obj !== 'object' || obj === null) return null;
  const o = obj as Record<string, unknown>;
  const runCommand = typeof o.runCommand === 'string' ? o.runCommand.trim() : '';
  if (!runCommand) return null;
  const port = Number(o.port);
  return {
    installCommand: typeof o.installCommand === 'string' ? o.installCommand.trim() : '',
    runCommand,
    port: Number.isFinite(port) && port > 0 ? port : 3000,
  };
}

export const appBootStep: StepDefinition<AppBootDetect, AppBootApply> = {
  // Not 'if-serving': this step WRITES the boot row classifyRuntime reads, so it
  // classifies as 'none' right up until it has already booted the runner.
  needsRuntime: 'app',
  metadata: {
    id: '01a-app-boot',
    workflowType: 'workflow',
    index: 1.5,
    title: 'App boot',
    description: 'Starts the application services in the sandbox.',
    requiresCli: false,
  },

  async shouldRun(ctx: StepContext): Promise<boolean> {
    const envTemplate = await getTaskEnvTemplate(ctx.db, ctx.taskId);
    if (!envTemplate || envTemplate.status !== 'ready') return false;
    const deps = envTemplate.declaredDeps as Record<string, unknown> | null;
    if (!deps) return false;
    const containerTool = (deps.containerTool as string) ?? 'none';
    // DDEV is owned by the dedicated nested-Docker env step (01c-ddev-env).
    if (containerTool === 'ddev') return false;
    if (!usesAppRunner(containerTool)) return true;
    // Run when the app is actually runnable — a dev script, a recognized
    // framework entrypoint, or (for a browser-testing project with a built env
    // image) so the LLM/form can determine how to run it in the app-runner. A
    // project with none of these has nothing to boot, so the step skips.
    const scripts = await readPackageScripts(ctx.workspacePath);
    if (pickDevScript(scripts) !== null) return true;
    const fw = await detectFrameworkFiles(ctx.workspacePath);
    if (fw.artisan || fw.managePy || fw.rails || fw.goMod || fw.phpPublicIndex) return true;
    return !!deps.browserTesting && !!envTemplate.imageTag;
  },

  async detect(ctx: StepContext): Promise<AppBootDetect> {
    const prev = await loadPreviousStepOutput(ctx.db, ctx.taskId, '01-worktree-setup');
    const worktreeOutput = prev?.output as { worktreePath?: string } | null;
    const workspace = worktreeOutput?.worktreePath ?? ctx.workspacePath;

    const envTemplate = await getTaskEnvTemplate(ctx.db, ctx.taskId);
    const deps = (envTemplate?.declaredDeps as Record<string, unknown>) ?? {};
    const containerTool = (deps.containerTool as ContainerTool) ?? 'none';
    const envImageTag = envTemplate?.status === 'ready' ? (envTemplate.imageTag ?? null) : null;

    const scripts = await readPackageScripts(workspace);
    const devScript = pickDevScript(scripts);
    const pm = await detectPackageManager(workspace);
    const fw = await detectFrameworkFiles(workspace);
    const hasPackageJson = await hasWorkspaceFile(workspace, 'package.json');
    const suggestedPort = guessPort(containerTool, devScript, scripts, fw);
    const suggestedInstallCommand = buildInstallCommand(pm, fw, hasPackageJson);

    // A single-process project needs both the task's ready image and its workspace.
    const ws = usesAppRunner(containerTool)
      ? await resolveDdevWorkspace(ctx.db, ctx.taskId, ctx.repoPath)
      : null;
    const repoSubpath = ws?.repoSubpath ?? null;
    const containerized = !!envImageTag && !!repoSubpath;

    const suggestedBootCommand = containerized
      ? buildSuggestedCommand(pm, devScript, fw, suggestedPort)
      : '';
    const skip = !containerized;
    const skipReason =
      usesAppRunner(containerTool) && envImageTag && !repoSubpath
        ? 'The app-runner cannot find this task’s repository. Check the repository and retry App boot.'
        : hostExecReason(containerTool);

    return {
      workspacePath: workspace,
      containerTool,
      hasDevScript: devScript !== null,
      devScriptName: devScript,
      packageManager: pm,
      suggestedBootCommand,
      suggestedInstallCommand,
      suggestedPort,
      containerized,
      envImageTag,
      repoSubpath,
      skip,
      skipReason: skip ? skipReason : null,
    };
  },

  // LLM "how to run" detection — only fires for a containerized project where no
  // deterministic run command was found (rare). Runs before the form so the form
  // can pre-fill the detected command/port. Skipped otherwise (the common path
  // stays LLM-free).
  llm: {
    requiredCapabilities: ['tool_use'],
    timeoutMs: 5 * 60 * 1000,
    preForm: true,
    skipIf: ({ detected }) => {
      const d = detected as AppBootDetect;
      return !d.containerized || !!d.suggestedBootCommand;
    },
    buildPrompt: ({ detected }) => {
      const d = detected as AppBootDetect;
      return [
        'Determine how to RUN this application as a long-running development/web',
        'server inside a Linux container, so it can be browser-tested. Inspect the',
        'repository: package.json scripts, framework config, Procfile, Makefile, and',
        'language manifests.',
        '',
        `Detected package manager: ${d.packageManager}.`,
        '',
        'Emit ONE JSON object inside a ```json fenced code block with EXACTLY this shape:',
        '{ "installCommand": "<deps install command, or empty>", "runCommand": "<command that STARTS the dev/web server and keeps running>", "port": <the port it listens on> }',
        '',
        'Rules: runCommand must launch a long-running server (NOT a build-and-exit',
        'command). Prefer binding 0.0.0.0 when the framework supports it. If you',
        'cannot determine a run command, set runCommand to an empty string.',
      ].join('\n');
    },
    bypassStub: ({ detected }) => {
      const d = detected as AppBootDetect;
      return {
        installCommand: d.suggestedInstallCommand,
        runCommand: d.suggestedBootCommand,
        port: d.suggestedPort,
      };
    },
    retry: { maxAttempts: 3, retryOn: (e) => e instanceof RetryableParseError },
    // Form-aware: re-roll before the boot form when the agent emitted output but no
    // usable run recipe parsed — so the form's prefilled command isn't silently the
    // deterministic guess on a transient bad turn.
    shouldRetryPreForm: (raw) =>
      (typeof raw === 'string' ? raw.trim() !== '' : raw != null) && parseRunRecipe(raw) === null,
  },

  form(_ctx, detected, llmOutput): FormSchema | null {
    if (detected.skip) return null;
    const recipe = parseRunRecipe(llmOutput);
    const bootDefault = recipe?.runCommand || detected.suggestedBootCommand;
    const installDefault = recipe?.installCommand || detected.suggestedInstallCommand;
    const portDefault = recipe?.port ?? detected.suggestedPort;

    const fields: FormSchema['fields'] = [
      {
        type: 'text',
        id: 'bootCommand',
        label: detected.containerized
          ? 'Run command (starts the app in its container)'
          : 'Boot command',
        default: bootDefault,
      },
    ];
    if (detected.containerized) {
      fields.push(
        {
          type: 'text',
          id: 'installCommand',
          label: 'Install dependencies command (run before the app starts; leave empty to skip)',
          default: installDefault,
        },
        {
          type: 'number',
          id: 'port',
          label: 'App port (inside the container)',
          default: portDefault,
        },
        {
          type: 'checkbox',
          id: 'keepRunning',
          label: 'Keep the app running for browser testing',
          default: true,
        },
      );
    } else {
      fields.push({
        type: 'checkbox',
        id: 'runHealthCheck',
        label: 'Run health check after boot',
        default: true,
      });
    }

    return {
      title: 'App boot',
      description: [
        `Container tool: ${detected.containerTool}`,
        `Package manager: ${detected.packageManager}`,
        detected.hasDevScript ? `Dev script: ${detected.devScriptName}` : null,
        detected.containerized
          ? 'Runs in this task’s isolated app-runner container (built from your env image), so concurrent tasks on the same repo never collide on ports.'
          : null,
      ]
        .filter(Boolean)
        .join('\n'),
      fields,
      submitLabel: detected.containerized ? 'Launch app in container' : 'Boot application',
    };
  },

  async apply(ctx, args): Promise<AppBootApply> {
    const detected = args.detected;
    if (detected.skip) {
      return {
        booted: false,
        skipped: true,
        bootCommand: null,
        appUrl: null,
        healthCheckPassed: false,
        output: detected.skipReason ?? 'skipped',
      };
    }

    const values = args.formValues as {
      bootCommand?: string;
      installCommand?: string;
      port?: number | string;
      keepRunning?: boolean;
      runHealthCheck?: boolean;
    };
    const recipe = parseRunRecipe(args.llmOutput);
    const bootCommand = (
      values.bootCommand ||
      recipe?.runCommand ||
      detected.suggestedBootCommand
    ).trim();
    if (!bootCommand) {
      return {
        booted: false,
        skipped: true,
        bootCommand: null,
        appUrl: null,
        healthCheckPassed: false,
        output: 'No boot command specified',
      };
    }

    // --- Containerized path: launch inside the per-task app-runner. ----------
    if (detected.containerized && detected.envImageTag && detected.repoSubpath) {
      const port = Number(values.port ?? recipe?.port ?? detected.suggestedPort) || 3000;
      const installCommand = (
        values.installCommand ??
        recipe?.installCommand ??
        detected.suggestedInstallCommand
      ).trim();
      const keepRunning = values.keepRunning !== false;
      const appUrl = `http://localhost:${port}`;

      // Don't start the runner when the user opted out of keeping the app up.
      if (!keepRunning) {
        return {
          booted: false,
          skipped: false,
          bootCommand,
          appUrl,
          healthCheckPassed: false,
          containerized: true,
          runtimeContainer: null,
          port,
          output: 'Run recipe recorded; app not launched (keep-running unchecked).',
        };
      }

      // Only a refusal while acquiring the runner can defer this step.
      // Replaying the install or launch after an error could run it twice.
      try {
        ctx.logger.info(
          {
            bootCommand: redactCredentialText(bootCommand),
            port,
            repoSubpath: scrubBootOutput(detected.repoSubpath),
          },
          'launching app in per-task app-runner',
        );
        await ctx.emitProgress('Starting the app-runner container…');
        const handle = await ensureAppRunnerStarted(
          ctx.taskId,
          detected.repoSubpath,
          detected.envImageTag,
          port,
          { signal: ctx.signal, onProgress: (line) => void ctx.emitProgress?.(line) },
        ).catch(deferRuntimeRefusal);

        let installOut = '';
        // One turn for both, so no replacement of the runner comes between install and launch.
        const { healthy, logTail } = await withAppRunnerTurn(handle.container, async () => {
          // Neither the wait for a turn nor the install takes the signal: a Stop is read after both.
          ctx.throwIfCancelled();
          if (installCommand) {
            await ctx.emitProgress('Installing dependencies…');
            const ins = await installInRunner(handle, installCommand);
            installOut = scrubAppOutput(ins.output).slice(-1500);
            if (ins.exitCode !== 0) {
              ctx.logger.warn(
                { installCommand: redactCredentialText(installCommand), exitCode: ins.exitCode },
                'dependency install failed',
              );
            }
          }

          await ctx.emitProgress('Launching the app…');
          ctx.throwIfCancelled();
          return launchAppInRunner(handle, bootCommand, port);
        });
        ctx.logger.info(
          { healthy, appUrl, container: handle.container },
          'app-runner launch complete',
        );

        return {
          booted: healthy,
          skipped: false,
          bootCommand,
          appUrl,
          healthCheckPassed: healthy,
          containerized: true,
          runtimeContainer: handle.container,
          port,
          installCommand,
          output: [installOut && `install:\n${installOut}`, `app log:\n${scrubAppOutput(logTail)}`]
            .filter(Boolean)
            .join('\n\n'),
        };
      } catch (err) {
        if (err instanceof RuntimeSlotAbortedError) throw new TaskCancelledError();
        if (err instanceof TaskCancelledError || err instanceof RuntimeAdmissionDeferredError)
          throw err;
        const { projectDir, container } = appRunnerHandleForTask(ctx.taskId, detected.repoSubpath);
        const message = appLaunchFailure(err, projectDir);
        ctx.logger.warn(
          { taskId: ctx.taskId, container, ...safeErrorDetails(err), ...bootCommandDetails(err) },
          'app-runner launch failed',
        );
        return {
          booted: false,
          skipped: false,
          bootCommand,
          appUrl,
          healthCheckPassed: false,
          containerized: true,
          runtimeContainer: null,
          port,
          output: `app-runner launch failed: ${message}`.slice(0, 2000),
        };
      }
    }

    // --- Legacy host path (docker-compose, or none without an env image). ----
    ctx.logger.warn(
      { bootCommand: redactCredentialText(bootCommand) },
      'app boot refused: host execution is disabled',
    );
    return {
      booted: false,
      skipped: false,
      bootCommand,
      appUrl: null,
      healthCheckPassed: false,
      output: hostExecReason(detected.containerTool),
    };
  },
};

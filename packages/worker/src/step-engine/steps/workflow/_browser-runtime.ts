import { lstatNoFollow, readTextNoFollow } from '@haive/shared/fs-safe';
import { workspaceAnchor } from '../../../repo/worktree-paths.js';
import type { StepContext } from '../../step-definition.js';
import { runtimeToolsForTemplate } from '../../../sandbox/mcp-surface.js';
import { loadPreviousStepOutput } from '../onboarding/_helpers.js';
import { getTaskEnvTemplate } from '../env-replicate/_shared.js';
import { loadAppBootOutput, resolveDdevWorkspace } from './_task-meta.js';
import { ddevUrlFromConfigText } from '../_ddev-config.js';
import { AppDidNotAnswerError, ensureAppServing, type ServingRuntime } from './_app-runtime.js';
import { startBrowserDesktop as startAppBrowserDesktop } from '../../../sandbox/app-runner.js';
import {
  ddevPrimaryUrl,
  runnerHandleForTask,
  startBrowserDesktop,
} from '../../../sandbox/ddev-runner.js';

/** Per-task browser-test runtime resolved WITHOUT bringing anything up: whether
 *  browser testing is available, whether the app runs in the per-task DDEV runner
 *  or the non-DDEV app-runner, and its URL. Shared by 08a-browser-setup (which
 *  offers the method options) and 08a-browser-verify (which brings the browser up
 *  and tests). The bring-up + spec/changed-files live in 08a, not here. */
export interface BrowserRuntimeInfo {
  browserTesting: boolean;
  available: boolean;
  skipReason: string | null;
  /** App runs in the per-task DDEV runner (headless check runs inside it). */
  ddevMode: boolean;
  /** App runs in the per-task non-DDEV app-runner (also hosts the headed desktop). */
  appRunnerMode: boolean;
  appUrl: string | null;
  appBooted: boolean;
  /** env-replicate image tag, needed to (re)start the app-runner. */
  envImageTag: string | null;
  repoSubpath: string | null;
  /** DDEV worktree path (where `.ddev` lives), for collecting changed files; null
   *  on the non-DDEV path (08a falls back to ctx.workspacePath). */
  workspace: string | null;
}

type BrowserContext = Pick<StepContext, 'db' | 'taskId'>;

/** Missing setup (including paths without 08a) still permits manual verification.
 *  Only an explicit Skip rules out both the agent desktop and Gate 2's browser. */
export async function browserChoice(ctx: BrowserContext) {
  const envTemplate = await getTaskEnvTemplate(ctx.db, ctx.taskId);
  const tools = runtimeToolsForTemplate(envTemplate);
  const setup = tools.browserTesting
    ? await loadPreviousStepOutput(ctx.db, ctx.taskId, '08a-browser-setup')
    : null;
  const output = setup?.output as { mode?: string; appUrl?: string | null } | null;
  const skipBrowser = output?.mode === 'skip';
  return {
    envTemplate,
    setup,
    output,
    browserTesting: tools.browserTesting && !skipBrowser,
  };
}

/** A later ddev_restart acquires its own slot if it needs to boot a runner. */
export async function agentRuntimeForAdmission(ctx: BrowserContext, browserPass = true) {
  return browserPass && (await browserChoice(ctx)).browserTesting ? 'if-serving' : null;
}

/** Only the browser choice changes the saved prompt instruction. Admission
 *  controls whether this pass can bring up the browser. */
export async function prepareAgentBrowser(ctx: StepContext, detected: { browserTesting: boolean }) {
  detected.browserTesting &&= (await browserChoice(ctx)).browserTesting;
  return detected.browserTesting && ctx.runtimeAdmitted !== false;
}

// The tester and fixer need the runner's desktop even when the app is broken.
// Only return a serving runtime when navigation and login can actually run.
export async function ensureAgentDesktop(
  ctx: StepContext,
  onAcquisitionError?: (err: unknown) => never,
) {
  let runtime: ServingRuntime;
  try {
    runtime = await ensureAppServing(ctx, onAcquisitionError);
  } catch (err) {
    if (!(err instanceof AppDidNotAnswerError)) throw err;
    await startAppBrowserDesktop(err.handle);
    return null;
  }
  if (runtime.mode === 'ddev') await startBrowserDesktop(runtime.handle);
  else if (runtime.mode === 'app-runner') await startAppBrowserDesktop(runtime.handle);
  return runtime;
}

export interface BrowserSetupUrls {
  offered: string | null;
  selected: string | null;
}

export function browserSetupUrls(
  setup: { detect: unknown; output: unknown } | null,
): BrowserSetupUrls | null {
  if (!setup) return null;
  return {
    offered: (setup.detect as BrowserRuntimeInfo | null)?.appUrl ?? null,
    selected: (setup.output as { appUrl?: string } | null)?.appUrl?.trim() || null,
  };
}

/** The page 08a recorded, at the address the runner serves it on now. The DDEV router's port
 *  can move with the browser access setting, and the app runner's browser uses its internal port.
 *  The address offered at setup moves, as does DDEV's portless localhost placeholder. */
export function liveAppUrl(
  mode: 'ddev' | 'app-runner',
  live: string | null,
  recorded: string | null | undefined,
  setup: BrowserSetupUrls | null,
): string | null {
  if (!live) return recorded || null;
  if (!recorded) return live;
  // The setup field is free text: a bare path names a page on the live app. Joined as text, and
  // never for `//`, which a URL parser reads as another host.
  const barePath = (value: string) => value.startsWith('/') && !value.startsWith('//');
  if (barePath(recorded)) {
    try {
      return new URL(`${new URL(live).origin}${recorded}`).href;
    } catch {
      return live;
    }
  }
  try {
    const then = new URL(recorded);
    const now = new URL(live);
    // Without setup nobody could type an address. Otherwise check the original
    // answer too: 08a may already have followed the router to an intermediate port.
    if (setup) {
      const offered = setup.offered ? new URL(setup.offered).origin : null;
      const atRouter = (url: URL) =>
        url.origin === offered ||
        (mode === 'ddev'
          ? url.hostname === 'localhost' && url.port === ''
          : !offered && url.origin === 'http://localhost');
      // A typed bare path is on the router by definition, so the page it resolved to moves too.
      const selectedAtRouter = (sel: string) => barePath(sel) || atRouter(new URL(sel));
      if (!atRouter(then) && !(setup.selected && selectedAtRouter(setup.selected))) return recorded;
    }
    const page = `${then.pathname}${then.search}${then.hash}`;
    // Joined to the origin as text: a path starting `//` resolved as a reference names another host.
    return page === '/' ? live : new URL(`${now.origin}${page}`).href;
  } catch {
    return live;
  }
}

/** The project's `.ddev/config.yaml`, split for the anchored walk. The workspace is a WORKTREE —
 *  under `.haive/`, which the sandbox mounts read-write — so it is never the anchor itself. Same
 *  split `01c-ddev-env`, `07c-ddev-reconcile` and `classifyRuntime` make for this same file. */
function ddevConfigRef(workspace: string): { anchor: string; rel: string } {
  const { anchor, prefix } = workspaceAnchor(workspace);
  return { anchor, rel: `${prefix}.ddev/config.yaml` };
}

// As at Gate 2, only an explicit skip opts out. Earlier rounds and paths
// without a browser setup step can still use the shared desktop.
export async function browserTestingSkipped(ctx: StepContext): Promise<boolean> {
  const setup = await loadPreviousStepOutput(ctx.db, ctx.taskId, '08a-browser-setup');
  return (setup?.output as { mode?: string } | null)?.mode === 'skip';
}

export async function resolveBrowserRuntime(ctx: StepContext): Promise<BrowserRuntimeInfo> {
  const envTemplate = await getTaskEnvTemplate(ctx.db, ctx.taskId);
  const deps = (envTemplate?.declaredDeps as Record<string, unknown>) ?? {};
  const browserTesting = !!deps.browserTesting;
  const base: BrowserRuntimeInfo = {
    browserTesting,
    available: false,
    skipReason: null,
    ddevMode: false,
    appRunnerMode: false,
    appUrl: null,
    appBooted: false,
    envImageTag: null,
    repoSubpath: null,
    workspace: null,
  };

  if (!browserTesting) {
    return { ...base, skipReason: 'Browser testing not enabled in environment template' };
  }

  // DDEV path: the runner targets the worktree (where `.ddev` lives). Prefer the
  // live primary_url; else derive https://<name>.ddev.site from the booted config
  // so callers get a real URL, never the meaningless http://localhost.
  const ws = await resolveDdevWorkspace(ctx.db, ctx.taskId, ctx.repoPath);
  // The probe and the fallback read collapse into one: the config is only needed when there is no
  // live URL, and "no readable config" is the same answer the probe gave. A linked config no longer
  // selects the ddev branch, matching 01c, 07c and classifyRuntime.
  const cfgRef = ws ? ddevConfigRef(ws.workspace) : null;
  const configured = cfgRef
    ? (await lstatNoFollow(cfgRef.anchor, cfgRef.rel))?.kind === 'file'
    : false;
  if (ws && cfgRef && configured) {
    const liveUrl = await ddevPrimaryUrl(runnerHandleForTask(ctx.taskId, ws.repoSubpath));
    const cfgText = liveUrl ? null : await readTextNoFollow(cfgRef.anchor, cfgRef.rel);
    const url = liveUrl ?? (cfgText ? ddevUrlFromConfigText(cfgText) : null);
    return {
      browserTesting: true,
      available: true,
      skipReason: null,
      ddevMode: true,
      appRunnerMode: false,
      appUrl: url,
      appBooted: liveUrl !== null,
      envImageTag: null,
      repoSubpath: ws.repoSubpath,
      workspace: ws.workspace,
    };
  }

  // Legacy / non-DDEV path: rely on 01a-app-boot. A non-DDEV app may run in its
  // per-task app-runner container, which hosts the headed-browser desktop when the
  // env image was built with browser testing.
  const boot = await loadAppBootOutput(ctx.db, ctx.taskId);
  const appBooted = boot !== null && boot.booted && !boot.skipped;
  if (!appBooted) {
    return { ...base, skipReason: 'Application was not booted (app-boot step skipped or failed)' };
  }
  const appRunnerMode = boot?.containerized === true && !!boot.runtimeContainer;
  const appRunnerWs = appRunnerMode
    ? await resolveDdevWorkspace(ctx.db, ctx.taskId, ctx.repoPath)
    : null;
  return {
    browserTesting: true,
    available: true,
    skipReason: null,
    ddevMode: false,
    appRunnerMode,
    appUrl: boot?.appUrl ?? null,
    appBooted: true,
    envImageTag: appRunnerMode ? (envTemplate?.imageTag ?? null) : null,
    repoSubpath: appRunnerWs?.repoSubpath ?? null,
    workspace: appRunnerWs?.workspace ?? null,
  };
}

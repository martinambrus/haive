import type { FormSchema } from '@haive/shared';
import type { StepContext, StepDefinition } from '../../step-definition.js';
import { loadPreviousStepOutput } from '../onboarding/_helpers.js';
import { buildBrowserModeOptions } from './_browser-modes.js';
import { resolveBrowserRuntime, type BrowserRuntimeInfo } from './_browser-runtime.js';

/** Browser-test method chosen here. Only 'mcp' runs 08a-browser-verify (the automated agent
 *  test). 'interactive': a person verifies hands-on in the live (in-app VNC) browser at Gate 2.
 *  'direct': the same, in their OWN browser via a published URL. 'skip': no browser testing
 *  (Gate 2 hides the live browser too). */
export interface BrowserSetupApply {
  mode: 'mcp' | 'interactive' | 'direct' | 'skip';
  appUrl: string | null;
  skipped: boolean;
}

interface BrowserSetupDetect extends BrowserRuntimeInfo {
  lastAppUrl?: string;
  lastMode?: string;
}

// What the page field offers when the runtime address is unknown.
const PLACEHOLDER_APP_URL = 'http://localhost';

export function rememberedAppUrl(
  submitted: unknown,
  offered: unknown,
  current: string | null,
): string | null {
  if (typeof submitted !== 'string' || !submitted.trim()) return null;
  // An untouched placeholder is not a page anyone chose; a runtime address known by now wins.
  if (typeof offered !== 'string' && submitted.trim() === PLACEHOLDER_APP_URL) return null;
  if (typeof offered !== 'string' || !current) return submitted;
  const page = URL.parse(submitted);
  const runner = URL.parse(current);
  if (!page || !runner || runner.origin === 'null' || page.origin === 'null') return submitted;
  if (page.origin !== URL.parse(offered)?.origin || page.origin === runner.origin) return submitted;

  // Assign the path directly so a leading // cannot change the host.
  runner.pathname = page.pathname;
  runner.search = page.search;
  runner.hash = page.hash;
  return runner.href;
}

// Setup-only step: pick the browser-test method BEFORE the test step brings the
// live browser up, so the configuration form never sits next to the VNC panel.
// The actual test + the headed-browser gate live in 08a-browser-verify.
export const browserSetupStep: StepDefinition<BrowserSetupDetect, BrowserSetupApply> = {
  metadata: {
    id: '08a-browser-setup',
    workflowType: 'workflow',
    index: 8.45,
    title: 'Phase 5a: Browser test method',
    description:
      'Choose how to verify the running app in a browser; the next step brings the browser up.',
    requiresCli: false,
  },

  async shouldRun(ctx: StepContext): Promise<boolean> {
    const rt = await resolveBrowserRuntime(ctx);
    return rt.available;
  },

  async detect(ctx: StepContext): Promise<BrowserSetupDetect> {
    const runtime = await resolveBrowserRuntime(ctx);
    const round = ctx.round ?? 0;
    if (round <= 0) return runtime;

    // The current round already has a row when detect runs.
    let previous;
    try {
      previous = await loadPreviousStepOutput(ctx.db, ctx.taskId, '08a-browser-setup', round - 1);
    } catch (err) {
      ctx.logger.warn(
        { err, round },
        'could not read previous browser setup, using runtime defaults',
      );
      return runtime;
    }
    if (previous?.status !== 'done') return runtime;
    const output = previous.output as Partial<BrowserSetupApply> | null;
    const offered = (previous.detect as BrowserRuntimeInfo | null)?.appUrl;
    const lastAppUrl = rememberedAppUrl(output?.appUrl, offered, runtime.appUrl);
    if (!lastAppUrl) return runtime;
    return { ...runtime, lastAppUrl, lastMode: output?.mode };
  },

  form(_ctx, detected): FormSchema | null {
    if (!detected.available) return null;
    const hasRuntime = detected.ddevMode || detected.appRunnerMode;
    const options = buildBrowserModeOptions(detected);
    const lastMode = options.find((option) => option.value === detected.lastMode)?.value;
    return {
      title: 'Browser test method',
      description: [
        `App URL: ${detected.appUrl ?? '(unknown)'}`,
        hasRuntime
          ? 'Pick how to verify the app: Automated runs an agent that tests it in the browser now; Manual brings the live browser up at Gate 2 for you to drive; Skip does no browser testing (no live browser at Gate 2 either).'
          : 'No runtime is available to browser-test against, so only Skip is offered.',
      ].join('\n'),
      fields: [
        {
          type: 'radio' as const,
          id: 'mode',
          label: 'Testing method',
          options,
          default: lastMode ?? (hasRuntime ? 'mcp' : 'skip'),
          required: true,
        },
        {
          type: 'text' as const,
          id: 'appUrl',
          label: 'Application URL to validate',
          default: detected.lastAppUrl ?? detected.appUrl ?? PLACEHOLDER_APP_URL,
        },
      ],
      submitLabel: 'Continue',
    };
  },

  async apply(ctx, args): Promise<BrowserSetupApply> {
    const v = args.formValues as { mode?: string; appUrl?: string };
    const mode: BrowserSetupApply['mode'] =
      v.mode === 'interactive'
        ? 'interactive'
        : v.mode === 'direct'
          ? 'direct'
          : v.mode === 'skip'
            ? 'skip'
            : 'mcp';
    ctx.logger.info({ mode }, 'browser test method chosen');
    return {
      mode,
      appUrl: (v.appUrl ?? '').trim() || args.detected.appUrl,
      skipped: mode === 'skip',
    };
  },
};

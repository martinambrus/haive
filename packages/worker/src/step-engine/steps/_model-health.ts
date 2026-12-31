import { and, eq, isNull } from 'drizzle-orm';
import { schema } from '@haive/database';
import { configService, CONFIG_KEYS, type ModelIdentity } from '@haive/shared';
import { safeErrorDetails } from '@haive/shared/logger';
import { withToolOutput } from '../../tool-output-error.js';
import type { StepContext, StepDefinition } from '../step-definition.js';
import { extractFencedJson } from './_fenced-json.js';
import {
  currentCodexAppServerVerdict,
  loadCodexAppServerVerdicts,
} from '../../cli-adapters/codex-app-server-verdict.js';

// Model-health canary (00-model-health). A tiny first step that makes ONE cheap CLI
// call and verifies the configured model can do the bare minimum every later step
// relies on: emit valid JSON inside a ```json fence and follow a trivial instruction.
// A dead/chat-only model (e.g. answers "How can I help you today?") or a non-
// instruction-following one fails here LOUDLY — with its raw output shown — instead
// of every downstream step silently degrading to a deterministic stub. Runs for all
// providers; disabled globally via CONFIG_KEYS.MODEL_HEALTH_CHECK_ENABLED.

/** Stable token the model must echo back. No randomness needed: the probe is
 *  strictly easier than any real step (the answer is shown in the prompt), so a
 *  usable model always passes and a model that fails cannot run the workflow. */
const CANARY_TOKEN = 'HAIVE_CANARY_OK';

const PROMPT = [
  'You are a connectivity and capability probe for an automated workflow. Do NOT greet,',
  'explain, apologise, or ask questions.',
  'Reply with EXACTLY one JSON object inside a ```json fenced code block, and nothing else:',
  '```json',
  `{"status":"ok","echo":"${CANARY_TOKEN}"}`,
  '```',
].join('\n');

/** The output a healthy model returns; reused as the test-bypass stub so
 *  HAIVE_TEST_BYPASS_LLM smoke runs exercise the full step without a real CLI. */
const HEALTHY_OUTPUT = `\`\`\`json\n{"status":"ok","echo":"${CANARY_TOKEN}"}\n\`\`\``;

/** Trim to the last 800 chars so the failure message shows what the model actually
 *  said without dumping a huge transcript. */
function tail(raw: string): string {
  const t = raw.trim();
  return t.length > 800 ? `…${t.slice(-800)}` : t;
}

// The owner needs the reply, including any excerpt quoted by the JSON parser.
// Keep it out of structured logs even when another error wraps this one.
class CanaryValidationError extends Error {
  readonly code = 'canary_validation_failed';

  constructor(message: string) {
    super(message);
    withToolOutput(this);
  }
}

/**
 * Throw when the raw model output is not the expected health-check sentinel.
 * Distinguishes the failure modes (empty / no fenced JSON / unparseable JSON /
 * instruction ignored) and embeds the raw output so the user can see the problem
 * (e.g. a chat greeting). Lenient on cosmetics — case-insensitive status, echo as
 * a substring, surrounding prose tolerated — so a capable model never false-fails.
 * Deliberately NOT jsonrepair-tolerant: emitting clean JSON for this trivial case
 * is the minimum bar, so a malformed payload is a real failure.
 */
export function validateCanary(raw: unknown): void {
  if (raw === null || raw === undefined || (typeof raw === 'string' && raw.trim() === '')) {
    throw new CanaryValidationError(
      'Model health check failed: the model returned an empty response. It cannot run this ' +
        'workflow — pick a more capable model or provider.',
    );
  }

  let parsed: unknown;
  if (typeof raw === 'string') {
    const body = extractFencedJson(raw);
    if (!body) {
      throw new CanaryValidationError(
        'Model health check failed: the model did not return a JSON object in a ```json fenced ' +
          'block — it likely ignored the instructions (e.g. replied conversationally). It cannot ' +
          `run this workflow.\n\nModel output:\n${tail(raw)}`,
      );
    }
    try {
      parsed = JSON.parse(body);
    } catch (err) {
      throw new CanaryValidationError(
        'Model health check failed: the model emitted a fenced block but its JSON did not parse ' +
          `(${(err as Error).message}). It cannot reliably run this workflow.\n\nModel output:\n${tail(raw)}`,
      );
    }
  } else {
    parsed = raw;
  }

  const obj = parsed as Record<string, unknown> | null;
  const statusOk = typeof obj?.status === 'string' && obj.status.trim().toLowerCase() === 'ok';
  const echoOk = typeof obj?.echo === 'string' && obj.echo.includes(CANARY_TOKEN);
  if (!statusOk || !echoOk) {
    const shown = typeof raw === 'string' ? raw : JSON.stringify(raw);
    throw new CanaryValidationError(
      'Model health check failed: the model returned JSON but did not follow the instruction to ' +
        'echo the health-check token, so it is not reliably instruction-following. It may not ' +
        `complete this workflow correctly.\n\nModel output:\n${tail(shown)}`,
    );
  }
}

interface CanaryResult {
  modelIdentity: ModelIdentity | null;
  summary?: string;
}

/** Record which model actually answered the canary, and decide whether that is a
 *  problem. Runs after validateCanary, on the invocation the canary just made — so
 *  the identity costs no extra call, no extra tokens and no extra latency.
 *
 *  The task row is the durable home for this, NOT the step's `output`: a Retry
 *  cascade nulls step output (_step-reset) while "which model ran this task" has to
 *  survive, exactly as for worktree_path and commit_sha.
 *
 *  Best-effort by construction. A model that passed the canary is usable, and a
 *  bookkeeping failure must not undo that verdict — so a read/write fault is logged
 *  and swallowed. That also means strict mode cannot fail on a fault: it fires only
 *  on a PROVEN mismatch ('differs'), never on absent evidence ('unknown'), which is
 *  the permanent state for codex and amp. */
async function recordModelIdentity(
  ctx: StepContext,
  invocationId: string | null,
): Promise<CanaryResult> {
  if (!invocationId) return { modelIdentity: null };
  try {
    // A CLI switch can leave several runs on this step. Hold the run that supplied
    // the reply through the task write so a concurrent supersede cannot split them.
    const invocation = await ctx.db.transaction(async (tx) => {
      const runs = schema.cliInvocations;
      const [run] = await tx
        .select({ modelIdentity: runs.modelIdentity, cliProviderId: runs.cliProviderId })
        .from(runs)
        .where(
          and(
            eq(runs.id, invocationId),
            eq(runs.taskStepId, ctx.taskStepId),
            isNull(runs.supersededAt),
          ),
        )
        .for('share');
      if (!run) return null;
      // A null identity clears the previous CLI's answer on the task too.
      await tx
        .update(schema.tasks)
        .set({ modelIdentity: run.modelIdentity, updatedAt: new Date() })
        .where(eq(schema.tasks.id, ctx.taskId));
      return run;
    });
    if (!invocation) return { modelIdentity: null };

    const { modelIdentity, cliProviderId } = invocation;
    const transportNote = await codexAppServerNote(ctx, cliProviderId);
    const verdictLine = !modelIdentity?.served
      ? 'Health check passed. The CLI did not report which model answered.'
      : modelIdentity.match === 'differs'
        ? `Model mismatch: configured ${modelIdentity.requested ?? 'unknown'}, but ${modelIdentity.served} answered.`
        : `Healthy — running ${modelIdentity.served}.`;
    await ctx.emitProgress(transportNote ? `${verdictLine} ${transportNote}` : verdictLine);
    // Completion clears progress, and there is no model badge without a served name.
    return modelIdentity?.served ? { modelIdentity } : { modelIdentity, summary: verdictLine };
  } catch (err) {
    ctx.logger.warn(
      { ...safeErrorDetails(err), invocationId },
      'model identity capture failed; canary result stands',
    );
    return { modelIdentity: null };
  }
}

/** Use the canary's provider because a step-level choice can override the task default.
 *  A transport lookup failure must not fail a model that passed. */
async function codexAppServerNote(
  ctx: StepContext,
  cliProviderId: string | null,
): Promise<string | null> {
  if (!cliProviderId) return null;
  try {
    const provider = await ctx.db.query.cliProviders.findFirst({
      where: eq(schema.cliProviders.id, cliProviderId),
      columns: { id: true, name: true, cliVersion: true },
    });
    if (!provider || provider.name !== 'codex') return null;
    const verdict = currentCodexAppServerVerdict(
      await loadCodexAppServerVerdicts(ctx.db, ctx.taskId),
      provider,
    );
    if (!verdict) return null;
    return verdict.status === 'supported'
      ? 'codex app-server verified: steering available.'
      : `codex app-server unavailable (${verdict.stage ?? 'unknown stage'}): using codex exec.`;
  } catch (err) {
    ctx.logger.warn(
      { ...safeErrorDetails(err), cliProviderId },
      'codex app-server verdict read failed; canary result stands',
    );
    return null;
  }
}

/** Build the canary step for a given pipeline (`workflowType`). One definition is
 *  registered per pipeline (onboarding + workflow) because StepDefinition carries a
 *  single workflowType. */
export function makeModelHealthStep(
  workflowType: string,
): StepDefinition<null, CanaryResult & { ok: true }> {
  return {
    metadata: {
      // Globally-unique per pipeline: the registry keys steps by id alone and one
      // shared singleton holds both pipelines, so onboarding and workflow each need
      // their own id (they are otherwise identical).
      id: `00-model-health-${workflowType}`,
      workflowType,
      index: 0,
      title: 'Model health check',
      description:
        'Checks that the selected model follows instructions and returns valid JSON before the workflow relies on it. ' +
        'Continue sends a short request. If the check fails, the task stops and shows the error. ' +
        'The check also records which model answered when the provider reports it.',
      requiresCli: true,
      requiredCapabilities: [],
    },

    async shouldRun(ctx: StepContext): Promise<boolean> {
      // No model configured for the task → nothing to health-check; skip and let any
      // downstream step that genuinely needs a CLI fail on its own terms.
      if (!ctx.cliProviderId) return false;
      try {
        return await configService.getBoolean(CONFIG_KEYS.MODEL_HEALTH_CHECK_ENABLED, true);
      } catch {
        // Config store unavailable → run the safety check by default.
        return true;
      }
    },

    llm: {
      requiredCapabilities: [],
      timeoutMs: 2 * 60 * 1000,
      skipAgentRules: true,
      buildPrompt: () => PROMPT,
      bypassStub: () => HEALTHY_OUTPUT,
    },

    async apply(ctx, args) {
      validateCanary(args.llmOutput ?? null);
      const result = await recordModelIdentity(ctx, args.llmInvocationId ?? null);
      const { modelIdentity } = result;

      // Opt-in hard stop. Default off because a mismatch is not inherently wrong —
      // claude-code legitimately resolves an alias to a dated snapshot — so failing
      // by default would break ordinary runs. On for users who need a provider
      // pinned exactly, where a silent upstream swap (measured: glm-5.2[1m] asked,
      // glm-5.3 served) should stop the task rather than quietly change the model
      // doing the work.
      if (modelIdentity?.match === 'differs') {
        let strict = false;
        try {
          strict = await configService.getBoolean(CONFIG_KEYS.MODEL_IDENTITY_STRICT, false);
        } catch {
          // Config store unavailable: fall back to the permissive default rather than
          // failing a model that just proved itself usable.
          strict = false;
        }
        if (strict) {
          throw new Error(
            `Model mismatch: this provider is configured for ${modelIdentity.requested ?? 'unknown'}, ` +
              `but ${modelIdentity.served ?? 'unknown'} answered. Strict model identity is enabled, ` +
              'so the task was stopped rather than run on a different model. Update the provider to ' +
              'the model actually being served, or disable strict model identity in admin settings.',
          );
        }
      }
      return { ok: true, ...result };
    },
  };
}

import type {
  ExecutionPredicateDeclaration,
  FixConsumer,
} from '../modularity/execution-contract.js';
import type { RolePortDeclarations } from '../step-engine/role-port-declarations.js';
import type { CommittedSnapshotOmission, CommittedSnapshotRef } from '../committed-snapshot.js';
export {
  DAG_NO_CHANGE_MARKER,
  DAG_BLOCKED_BY_MARKER,
  dagBlockerReason,
  DAG_FINAL_FAILURE_MARKER,
  DAG_DISPATCH_REFUSED_MARKER,
  PROVIDER_CONTENT_FILTER_HEADLINE,
  issueNoChange,
  issueBlocked,
  issueFinalFailure,
  issueDispatchRefused,
  classifyDagIssue,
} from './dag-outcomes.js';
export type { DagIssueState, DagIssueReason } from './dag-outcomes.js';
export type { CommittedSnapshotRef } from '../committed-snapshot.js';
import type { StepOutputContractRef, LegacyStepRoleId } from '../step-engine/output-contracts.js';
import type { Database, DbTx } from '@haive/database';
import type { logger } from '../logger/index.js';
import type { FormSchema } from '../schemas/form.js';
import type { FormValues, StepCapability, StepMetadata } from '../step-engine/types.js';
import type { TaskStatus } from '../types/index.js';
import type { PlanNodeRecord, PlanEdgeRecord } from '../plan/read.js';

export type { FormSchema, FormField, LeafFormField } from '../schemas/form.js';
export type {
  FormValues,
  StepCapability,
  StepMetadata,
  CliRoleDescriptor,
} from '../step-engine/types.js';
export type { TaskStatus } from '../types/index.js';
export type { ComposableStepEntry } from '../modularity/contracts.js';

export type {
  StepOutputContractRef,
  LegacyStepRoleId,
  LegacyStepRoleId as StepRoleId,
  CodeReviewOutput,
  CodeAuditOutput,
} from '../step-engine/output-contracts.js';

/** Immutable plan read carried by an owned dispatch into its sandbox. */
export interface ChatPlanRead {
  nodes: PlanNodeRecord[];
  edges: PlanEdgeRecord[];
}

type Logger = ReturnType<typeof logger.child>;

export interface StepContext {
  taskId: string;
  taskStepId: string;
  userId: string;
  repoPath: string;
  workspacePath: string;
  sandboxWorkdir: string;
  /** The task's own CLI, else the default provider; null only when the user has neither. */
  cliProviderId: string | null;
  /** Round this step row belongs to (0 = original pass). Bumped by BOTH loops — the fix
   *  loop (loop_back) and the revise loop's forward fork (a human gate-1 spec reject) — so
   *  `round > 0` does NOT mean "fix re-run". A pinned fix consumer branches into fix mode
   *  with host.loadFixLoopDiagnosis(), which is non-null only when a request is recorded
   *  for this round. */
  round: number;
  /** False when this advance took no runtime slot. A conditional step must then skip
   *  bring-up even if saved detection or a later read says otherwise. */
  runtimeAdmitted?: boolean;
  /** The task epoch this pass runs under; unset where no pass is fenced on one. */
  epoch?: number | null;
  /** Explicit rerun identity, captured from the step row; recovery preserves it. */
  rerunGeneration?: number;
  db: Database;
  logger: Logger;
  signal: AbortSignal;
  /** Task-bound worker capabilities. Production contexts always supply this. */
  host?: StepHostServices;
  /** Update the step's status_message column (shown in UI during running state). */
  emitProgress(message: string): Promise<void>;
  /** Throws TaskCancelledError when the task has been cancelled. Call inside long loops. */
  throwIfCancelled(): void;
}

export class TaskCancelledError extends Error {
  constructor(message = 'task cancelled') {
    super(message);
    this.name = 'TaskCancelledError';
  }
}

/** This pass no longer owns its step: a Retry, a Skip, a Stop, a cancel or a recovery took it.
 *  The runner ends such a pass without writing; let it escape. */
export class StepSupersededError extends Error {
  constructor(taskStepId: string) {
    super(`task step ${taskStepId} was reset, skipped or stopped while this pass ran`);
    this.name = 'StepSupersededError';
  }
}

/** A failure that carries Haive's own advice apart from the problem: the fix loop hands the
 *  advice to the fixer as guidance, outside the fence its diagnosis sits in. */
export class AdvisedStepError extends Error {
  readonly diagnosis: string;
  readonly advice: string;
  constructor(message: string, diagnosis: string, advice: string) {
    super(message);
    this.name = 'AdvisedStepError';
    this.diagnosis = diagnosis;
    this.advice = advice;
  }
}

/** Mandatory prompt input cannot be packed whole. Optional LLM phases degrade
 * to no proposal, just as they do when no provider can dispatch. */
export class PromptBudgetExceededError extends Error {}

/** `llm.prepare` found an invocation owned by another advance. The host verifies
 * a live singleton invocation for this step and leaves the winner untouched.
 * Without one this is a failure, never an indefinite park. Import this canonical
 * constructor from @haive/shared/step; other hooks do not handle this signal. */
export class StepPrepareParkError extends Error {
  constructor(message = "another advance owns this step's live invocation") {
    super(message);
    this.name = 'StepPrepareParkError';
  }
}

/** From prepare or prepareWorkspace on an opted-in held pre-form continuation,
 * yield this pass when current pause admission refuses dispatch. The host rechecks
 * pause; if Resume wins the race, prepare may run once more, or prepareWorkspace
 * may run on a fresh pass after a one-second deferral (once per checkpoint).
 * A repeat without pause or a signal without a hold fails. Only this pass's unqueued
 * reservation is released, under run -> step -> task fencing. History is retained. */
export class StepPrepareDeferredError extends Error {
  constructor(message = 'pre-form continuation dispatch is paused') {
    super(message);
    this.name = 'StepPrepareDeferredError';
  }
}

/** From an opted-in pre-form prepareWorkspace, refuse this fresh, not-yet-enqueued
 * dispatch and return to deterministic detection/form preparation. The host releases
 * only this pass's inserted invocation under ownership fencing, preserves accounting,
 * and requires an actual decision form. Carries no payload. Import the canonical
 * constructor from @haive/shared/step and leave that peer unbundled. */
export class StepPrepareFormError extends Error {
  constructor() {
    super('pre-form dispatch requires a decision form');
    this.name = 'StepPrepareFormError';
  }
}

export interface LlmBuildArgs {
  detected: unknown;
  formValues: FormValues;
  /** Loop pass index (0 = first). Lets skipIf/buildPrompt vary by iteration — e.g.
   *  09_5 skips the bulk llm call at iteration 0 (parallel agentMining does the bulk)
   *  but runs it for sequential gap-fill at iteration > 0. Optional; callers that
   *  don't track iterations omit it. */
  iteration?: number;
  /** The text `{{integration:<id>.account}}` renders for each integration requirement id of the
   *  step; set only on the dispatch of a step that declares integrations. */
  integrationAccounts?: Readonly<Record<string, string>>;
}

export interface LlmInvocationSpec {
  /** Host-declared persona assignments for this pass, before any untrusted prompt additions.
   * Judging ids resolve only from the fork point. A loop can assign different seats per pass. */
  personaIds?: (args: LlmBuildArgs) => string[];
  requiredCapabilities: StepCapability[];
  buildPrompt: (args: LlmBuildArgs) => string;
  /** Optional plain-text run label, computed host-side at each fresh dispatch with
   * the same arguments as buildPrompt, after prepare. The host removes controls,
   * trims and caps it at 256 Unicode characters for agent_title. Null, empty or
   * throwing callbacks leave the run untitled; failures are logged without payloads.
   * Existing loop role/pass titles take precedence. Choose display-safe metadata:
   * include no secrets or user content beyond what the step deliberately exposes. */
  runTitle?: (args: LlmBuildArgs) => string | null;
  /** Repack optional context after all dispatch additions have been measured. */
  promptBudget?: {
    maxChars: number;
    outputReserveChars: number;
    buildPrompt: (args: LlmBuildArgs, maxChars: number) => string;
  };
  /** Immutable plan read, carried only by this owned dispatch into its sandbox. */
  planSnapshot?: (args: LlmBuildArgs) => ChatPlanRead | undefined;
  parseOutput?: (raw: string, parsed: unknown) => unknown;
  /** When true, LLM runs after detect but before the form is generated.
   *  The form() function receives the parsed llmOutput as its third argument. */
  preForm?: boolean;
  /** Default off. Allow a follow-up prepare returning false, or StepPrepareFormError
   * from prepareWorkspace, to refresh detection and completePreForm with null output
   * and invocation id, then park an actual decision form without another dispatch.
   * Requires singleton preForm, detect, form and completePreForm; excludes needsRuntime,
   * loop, mining, DAG and merge execution. Validated before any host mutation.
   * The durable continuation hold preserves pause/Resume and crash recovery. Opting in
   * also routes ordinary completePreForm follow-ups through that checkpoint: it clears
   * detect_output, form/answers and statusMessage, keeps the task running, and strictly
   * consumes the exact completed invocation under ownership fences. Persist partial
   * results outside detect_output. While a decision form is outstanding, prepare MUST
   * return false, including submitted-form re-entry before host validation. */
  allowPreFormDecisionFallback?: true;
  /** When true, a failed or un-dispatchable LLM invocation does NOT fail the
   *  step — the runner degrades to `llmOutput = null` so downstream phases fall
   *  back to defaults. Use for a best-effort enrichment (e.g. a gate-1 config
   *  recommendation) that must never block the step. */
  optional?: boolean;
  /** Optional predicate to skip the LLM call entirely when its output isn't
   *  needed (e.g. selector phase when persona count <= dispatch cap, so all
   *  personas would be picked anyway). When skipped, llmOutput is undefined
   *  in downstream phases. */
  skipIf?: (args: LlmBuildArgs) => boolean;
  /** Sandbox timeout for the CLI invocation in milliseconds.
   *  Defaults to 2 minutes; tool_use steps that browse the repo need more. */
  timeoutMs?: number;
  /** The worktree, relative to the repository root, this step's agent is mounted at instead of the
   *  task's own tree. Carried on the dispatch and the job alike, so the prompt and the mount agree. */
  worktreeRel?: (args: LlmBuildArgs) => string | undefined;
  /** The data-not-instructions lines Retry with AI's repair agent gets when it runs in `worktreeRel`:
   *  the guards this step's own agent gets for the files its pass names. */
  repairGuard?: (args: LlmBuildArgs) => readonly string[];
  /** Best-effort preference: run this LLM phase with NO built-in tools
   *  so the model answers from the prompt alone instead of browsing the repo. For
   *  enrichment/classification steps (e.g. 01-env-detect) whose full input is
   *  already embedded in the prompt — a high-effort model otherwise crawls the
   *  workspace and blows the timeout. Unsupported adapters keep their tools;
   *  the selected provider is never excluded for lacking this optimization. */
  disableTools?: boolean;
  /** Narrow the MCP surface this invocation is given. Unset = the full surface
   *  (rag, plus chrome-devtools when the repo does browser testing, ddev-control
   *  on a DDEV task, and the user's own servers from `.claude/mcp_settings.json`).
   *
   *  `'rag_only'` cuts it to rag_search alone — the same surface knowledge-mining
   *  already gets. For a report-only step that cannot act on a browser or a
   *  container, those servers are tool definitions the model pays for and can
   *  never usefully call. Note this drops the USER's servers too, so do not set it
   *  on a step where a user-provided tool could plausibly help.
   *
   *  Unlike `disableTools` (which removes the CLI's own built-in file tools) this
   *  only touches MCP; the step can still read the repo.
   *
   *  `'none'` wires NO servers. For a step that ALSO sets `disableTools` — its whole
   *  input is in the prompt — a surface is tool definitions the model pays for and
   *  cannot use: `01-env-detect` is step index 1 while `10-rag-populate` is index 14,
   *  so its `rag_search` had no index to search. On api.meta.ai that pair was fatal
   *  rather than merely wasteful — MEASURED, with `ENABLE_TOOL_SEARCH` set the binary
   *  defers the MCP tools while `--tools ''` removes the built-in `tool_search` that
   *  resolves them, and the endpoint answers
   *  `400 Deferred tools require tools.tool_search`. */
  toolProfile?: 'rag_only' | 'none';
  /** Opt this step's invocations OUT of per-call agent isolation.
   *
   *  `'*'` means "this dispatch needs the whole agent pool visible", so the exec-side mask is not
   *  applied and no persona body is pasted. The only value PR 1 needs; pools naming specific
   *  agents are out of scope. Read by `agentIsolationApplies` via `DispatchRequest.agentPool`,
   *  passed by `resolveLlmPhase`.
   *
   *  A step needs this only when hiding the definitions would shrink what it is FOR — the worked
   *  example is `07_7-secret-sweep`, which sweeps committed secrets across the whole tree and would
   *  otherwise silently stop covering ~45 committed agent files. A step that merely reads them is
   *  already handled: the prompt path scan leaves any invocation whose prompt names an agent
   *  directory unisolated, with nothing to declare. */
  agentPool?: '*';
  /** A prompt step the task type marked as judging the change: the dispatcher reads its template
   *  personas from the commit the task started from and fails the step when one cannot be used. */
  judgesChange?: true;
  /** Leave this step's invocations without the provider's agent rules block. For a prompt that
   *  carries its whole task and whose reply is parsed as it is, where standing rules about how to
   *  code and report are cost and noise: `01-env-detect` and the model health canary. */
  skipAgentRules?: true;
  /** Test-only synthetic LLM output used when HAIVE_TEST_BYPASS_LLM=1.
   *  Steps whose apply() throws on null llmOutput must define this so smoke
   *  tests can exercise the full pipeline without a real CLI provider. */
  bypassStub?: (args: LlmBuildArgs) => unknown;
  /** Optional async side-effect run right before each CLI dispatch (after the
   *  form, with ctx). Use for environment setup the invocation depends on —
   *  e.g. 08a starts the runner's headed-browser desktop so the chrome-devtools
   *  MCP can connect to it. Idempotent; awaited each dispatch (incl. loop
   *  passes). Skipped under HAIVE_TEST_BYPASS_LLM. The runner persists `detected`
   *  right after it, so anything the hook writes onto it lands in detect_output:
   *  never put a secret there. */
  // Return false when refreshed input makes this invocation unnecessary; apply
  // still runs with null llmOutput. Other preparation hooks return void.
  // Throw StepPrepareParkError to yield to a live singleton invocation owned by
  // another advance. The host checks it exists; without one the step fails.
  // StepPrepareDeferredError is handled only on an opted-in held pre-form continuation.
  prepare?: (args: LlmBuildArgs & { ctx: StepContext }) => Promise<void | false>;
  /** Like `prepare`, but run only once THIS job has WON the dispatch — after the
   *  cli_invocations insert the live-per-step unique index backs, before the job is
   *  enqueued. Use for anything DESTRUCTIVE or exclusive: `08`/`09_2` empty the shared
   *  `.haive/kb-draft/` here, and a job that loses the insert must never have touched it.
   *  `prepare` cannot carry that work — it runs before the prompt is built (08a resolves
   *  the app login there and buildPrompt renders it), so it is a check-before-act and two
   *  concurrent advances can both pass its guard. A throw releases the reservation and
   *  then fails the step, except StepPrepareDeferredError on an opted-in held
   *  pre-form continuation: the host rechecks pause and defers. If Resume wins
   *  the race, it defers one second and prepares a fresh pass, once per checkpoint.
   *  StepPrepareFormError requires allowPreFormDecisionFallback and refuses only this
   *  fresh unqueued reservation, retaining its charge and requiring a real form. */
  prepareWorkspace?: (
    args: LlmBuildArgs & { ctx: StepContext; invocationId?: string; repair?: true },
  ) => Promise<void>;
  /** Retry the LLM phase when apply() throws — for steps whose output is a strict
   *  JSON contract a flaky model intermittently misses (emits prose, an empty turn,
   *  or unparseable JSON). On an apply throw the runner re-enqueues a FRESH cli
   *  invocation (the prior one is marked consumed) up to `maxAttempts` TOTAL attempts,
   *  then lets the error fail the step. `retryOn` decides which thrown errors are
   *  retryable (default: all); it does not filter truncation retries, which never reach
   *  apply(). Ignored for steps that also declare loop?. An opted-in retry refused
   *  by StepPrepareFormError checkpoints and parks its decision form instead of
   *  failing with the original apply error. */
  retry?: {
    maxAttempts: number;
    retryOn?: (err: unknown) => boolean;
  };
  /** preForm-only: re-roll the llm invocation when its output is unusable and the
   *  retry budget remains, BEFORE the form renders — so a form that surfaces the
   *  parse failure (a manual-topics / candidate-selection / recipe-prefill form) is
   *  only shown after retries are spent. Returns true when the current output
   *  warrants a re-roll. Requires llm.retry (for the maxAttempts budget) and
   *  llm.preForm; ignored under HAIVE_TEST_BYPASS_LLM. */
  shouldRetryPreForm?: (llmOutput: unknown) => boolean;
  /** Finish a pre-form report before presenting it and optionally request another
   * targeted invocation. Default follow-ups keep detect_output and may checkpoint partial
   * results there (as 07_7-secret-sweep does); only opted-in follow-ups use the A1
   * checkpoint. Persist partial results in the module's durable store: Retry,
   * rerunPreForm and opted-in decision-fallback follow-ups clear detect_output. Bound
   * retries and make invocation processing idempotent across recovery/submitted forms.
   * A continuation clears the previous form and answers. With allowPreFormDecisionFallback
   * it also clears statusMessage (including this hook's message), keeps the task running,
   * and strictly consumes the exact completed id under the A1 checkpoint's fences. */
  completePreForm?: (args: {
    ctx: StepContext;
    detected: unknown;
    llmOutput: unknown;
    llmInvocationId: string | null;
  }) => Promise<{
    llmOutput: unknown;
    continueRequested: boolean;
    statusMessage?: string;
  }>;
}

export interface AgentMiningDispatch {
  /** Host-issued committed views, never fields parsed from agent output. The host validates
   * owner, pinned objects and inventory before reservation and execution; mounts are read-only.
   * No core step offers a pin by default. Disable new consumers before rollback and retain a
   * capable worker for every queued or resumable pinned generation; older workers ignore pins. */
  snapshotRef?: CommittedSnapshotRef | null;
  baseSnapshotRef?: CommittedSnapshotRef | null;
  agentId: string;
  agentTitle: string | null;
  prompt: string;
  /** Which SEAT in the fan-out this agent occupies, for per-seat CLI selection.
   *
   *  Resolved as the `role` in `resolvePreferredCli`, against the same
   *  `user_step_cli_role_preferences` rows the loop roles use, and enumerated per step
   *  in `STEP_MINING_SEATS` (@haive/shared), or a module manifest's `miningSeats`,
   *  so the UI can offer a picker.
   *
   *  Distinct from `agentId`, which is often content-derived and unbounded — 08c's
   *  refuters are one agent PER FINDING, so the stable seat there is the refutation
   *  lens, not the agent. Steps whose agents have no stable identity (per-repo
   *  personas, per-skill or per-draft ids) leave this unset.
   *
   *  Unset means `'default'`, which resolves exactly as the whole fan-out did before
   *  per-seat selection existed: the step's own preference, then the task provider. */
  roleKey?: string;
  /** Override `agentMining.requiredCapabilities` for THIS agent.
   *
   *  The spec's list is static, which is right for a capability the step always
   *  needs. It cannot express one that depends on the task's own inputs: the plan
   *  builder needs `vision` when a wireframe was attached and must not demand it
   *  otherwise, or every build without an image would refuse a blind model for no
   *  reason. Unset keeps the spec's list, so existing steps are unchanged. */
  capabilities?: StepCapability[];
  /** Order providers whose model is known to reject images LAST, without excluding
   *  any. For an input that has BOTH a visual and a textual form — a PDF beside its
   *  extracted text — seeing it is better and not seeing it is still workable, so
   *  the hard `vision` capability would refuse a provider that can do the job. */
  preferVision?: boolean;
  /** The repository personas this agent RUNS AS, for `tool_usage.agents.assigned`. Set only
   *  where the prompt carries no `agentDefinitionGuidance` marker to read the assignment
   *  from — 03's roster, whose prompt names the persona by title — and never inferred from
   *  `agentId`, which is content-derived on most steps (`plan-expand-<node>`, `refute-<key>`).
   *  Unioned with the marker ids at dispatch. */
  personaIds?: string[];
}

/** A provider-level failure that will NOT recover within this task run, so
 *  retrying or escalating (DAG advisor/replanner, merge-fix loop) only burns
 *  more doomed CLI calls. The right reaction is to fail the task fast; the user
 *  retries (existing Retry resumes the failed step) once the provider is back.
 *  - rate_limit: 429 / quota / weekly-or-monthly usage limit exhausted.
 *  - auth:       persistent 401/403 — credentials invalid/expired, re-auth needed.
 *  - server_error: provider 5xx / overloaded / service unavailable.
 *  - content_filter: the provider refused THIS prompt. Not an outage: it fails one
 *    agent rather than the task, and the same prompt is refused again. */
export type ProviderFatalClass = 'rate_limit' | 'auth' | 'server_error' | 'content_filter';

export interface AgentMiningResult {
  agentId: string;
  agentTitle: string | null;
  /** The cli_invocation this agent ran as, so apply() can attribute what it produced to
   *  the model that produced it (review_findings.cli_invocation_id). Copied straight off
   *  the mining row, which already stores it.
   *
   *  Optional rather than required so the six test files that build this shape by hand stay
   *  valid — package tsconfigs exclude `*.test.ts`, so a required field would break them
   *  invisibly rather than at typecheck. Production has exactly one producer (the results
   *  map in step-runner) and it always sets it. */
  invocationId?: string | null;
  status: 'done' | 'failed';
  output: unknown;
  rawOutput: string | null;
  errorMessage: string | null;
  /** The provider failure that ended a failed run, null for any other ending. `content_filter`
   *  means the provider REFUSED the prompt: compare this, never the wording of `errorMessage`.
   *  An outage (the other classes) fails the step at the barrier before apply() sees a fresh
   *  result, so a fan-out step normally meets only `content_filter`.
   *
   *  Optional so that results built by hand stay valid. */
  providerFatalClass?: ProviderFatalClass | null;
}

export interface AgentMiningSelectArgs {
  ctx: StepContext;
  detected: unknown;
  formValues: FormValues;
  llmOutput: unknown;
}

export interface AgentMiningSpec {
  /** Stable persona assignments for recovered/reserved seats whose original dispatch object
   * is gone. Determined by the step and structured seat id, never by a stored prompt. */
  personaIds?: (agentId: string) => string[];
  /** Picks the agents to dispatch and builds each agent's prompt. Runs once
   *  per step run, after the selector llm output is available. Return [] to
   *  skip mining entirely (apply runs with empty agentMiningResults). */
  selectAgents(args: AgentMiningSelectArgs): Promise<AgentMiningDispatch[]>;
  requiredCapabilities: StepCapability[];
  /** Narrow the MCP surface every agent in this fan-out is given, with the same
   *  meaning as `LlmInvocationSpec.toolProfile` above: `'rag_only'` cuts it to
   *  rag_search, unset keeps the full surface.
   *
   *  Declare it — do not rely on the fan-out being narrowed for you. It used to be
   *  forced for every `kind: 'agent_mining'` invocation, which silently applied a
   *  knowledge-mining decision to the review and QA fan-outs that reuse the same
   *  machinery. 08d-adversarial-qa is handed a live app URL for runtime attacks and
   *  could not reach it; 08c-code-review wanted the narrow surface and got it by
   *  accident rather than by saying so. */
  toolProfile?: 'rag_only' | 'none';
  /** Sandbox timeout per agent invocation. Defaults to step-runner default. */
  timeoutMs?: number;
  /** Opt in to the soft timeout: shortly before the hard SIGKILL, steer the agent to
   *  stop investigating and emit only what it has verified. For reviewers, whose
   *  partial findings beat losing the whole run. NOT for an agent that writes code or
   *  files — ending one early would look like success. Steerable adapters only. */
  softTimeout?: boolean;
  /** Re-roll INDIVIDUAL agents, up to `maxAttempts` TOTAL invocations per agent.
   *
   *  `retryOnInvocationFailure` handles a terminal CLI failure before apply() runs;
   *  use it for transient transport errors and return false for persistent provider
   *  failures such as auth or quota. `MiningRetryError` handles output that apply()
   *  could not use — for example, a reviewer that emitted prose instead of its JSON
   *  contract. Both paths preserve the other agents' completed rows. Budget is
   *  tracked on task_step_agent_minings.attempts. Once no named agent has budget
   *  left, apply() is called with isFinalMiningAttempt=true and must degrade rather
   *  than throw. Ignored for steps that also declare loop?. */
  retry?: {
    maxAttempts: number;
    /** Return true to re-run this failed CLI invocation before apply() sees it.
     *  Called only for terminal mining rows that still have retry budget. */
    retryOnInvocationFailure?: (result: AgentMiningResult) => boolean;
  };
}

/** Per-coder context the DAG executor passes to a step's coder-prompt builder. */
export interface DagCoderContext {
  /** Original user request, independent of planner-authored issues and specifications. */
  taskBrief?: string;
  issueKey: string;
  title: string;
  description: string;
  /** The approved spec as this coder should see it: its section index plus a pointer to
   *  the copy in the coder's own worktree, or the whole document when the admin picked
   *  'full'. Empty when the run has no spec. Distinct from `specSections`, which names
   *  WHICH sections this issue owns — the view tells the coder where to read them. */
  spec: string;
  /** True when `spec` is the section index rather than the whole document, so the prompt
   *  can tell the coder to go read its own sections from the on-disk artifact. */
  specCondensed: boolean;
  specSections: string[];
  acceptanceCriteria: string[];
  provides: string;
  /** The coder's cwd inside the sandbox (its own git worktree). */
  sandboxWorktreePath: string;
  /** What the project plan says stands on the components this task touches,
   *  pre-rendered. A property of the TASK, not of the issue, so the executor
   *  builds it once per dispatch pass and every coder in the level gets the same
   *  one. Empty string when the repo has no plan. */
  planImpact: string;
  /** Files later claimants already changed, pre-rendered once per dispatch pass. */
  claimChanges?: string;
}

/** Declared by the DAG-executor step. The runner drives the persisted DAG one
 *  dependency level per ADVANCE_STEP re-entry (resolveDagPhase): create N
 *  worktrees, fan out one coder per issue (bounded by the cli-exec queue), wait
 *  for the level (a waiting_cli barrier), merge, checkpoint, advance. The step
 *  only supplies the coder prompt + capabilities; the orchestration lives in the
 *  runner so it has the dispatcher + provider list. */
export interface DagExecuteSpec {
  /** Final issue failures may be recorded while independent work continues. Under this
   *  opt-in, required provider, environment and merge faults halt. Defaults to fail-step,
   *  preserving the existing review-loop and replanner failure/escalation paths.
   *  The runner adds dagOutcomes counts to apply output only under this opt-in. */
  failurePolicy?: 'fail-step' | 'record-and-continue';
  /** Before the first coder dispatch of each level, after dependency blocking and
   *  before worktree creation, return a reason to decline remaining work or null to
   *  proceed. Runs only with pending work and no durable first-dispatch stamp;
   *  killed/truncated redispatches and later claim batches never probe again.
   *  Requires record-and-continue. Throws are step faults.
   *  Reasons are path-scrubbed and bounded by the host. Replay uses persisted outcomes.
   *  Explicit user Retry including this executor row reopens its dispatch-refused
   *  levels and evaluates this hook afresh. */
  refuseBeforeDispatch?(
    ctx: StepContext,
    level: { level: number; issueKeys: readonly string[] },
  ): Promise<string | null>;
  requiredCapabilities: StepCapability[];
  /** Build one coder's prompt. `upstreamDebt` is a pre-formatted block of notes
   *  from completed lower-level issues (empty string when none). */
  buildCoderPrompt(issue: DagCoderContext, upstreamDebt: string): string;
  /** Sandbox timeout per coder invocation. Defaults to the step-runner default. */
  timeoutMs?: number;
}

/** Declared by a step that finishes by merging a feature branch into its base with
 *  an LLM-driven conflict-resolution loop (resolveMergePhase). Like dagExecute the
 *  orchestration (git + agent dispatch + the persisted state machine) lives in the
 *  runner; the step supplies only the per-conflict fix prompt + capabilities and the
 *  predicate that decides whether the chosen form action is a merge. The runner runs
 *  this AFTER the form (it needs the merge action + push choice) and BEFORE apply
 *  (which still removes the worktree). Mutually exclusive with dagExecute.
 *  See packages/worker/src/step-engine/merge-resolver.ts. */
export interface MergeResolveSpec {
  requiredCapabilities: StepCapability[];
  /** Build the conflict-resolution agent's prompt. `guidance` is the user's
   *  free-text answer to a prior clarification (empty string when none). */
  buildFixPrompt(args: {
    baseBranch: string;
    featureBranch: string;
    /** Git labels the incoming side with this commit when the merge opened by ID. */
    incomingSha?: string;
    conflictFiles: string[];
    guidance: string;
  }): string;
  /** Build the form shown when the agent is uncertain and needs the user to decide
   *  how to resolve the conflict. The user's answer is fed back into buildFixPrompt's
   *  `guidance` on the next attempt. */
  buildClarificationForm(args: {
    baseBranch: string;
    featureBranch: string;
    /** Git labels the incoming side with this commit when the merge opened by ID. */
    incomingSha?: string;
    conflictFiles: string[];
    uncertainty: string;
  }): FormSchema;
  /** True when the submitted form values selected the merge path (so the phase
   *  runs). A non-merge action makes resolveMergePhase a no-op pass-through. */
  selectedMerge(formValues: FormValues, detected: { baseBranch?: string | null }): boolean;
  /** Whether this step's merge MAY be collapsed into one commit on the base branch
   *  (the resolver still honours the form's opt-out checkbox on top of this).
   *
   *  Load-bearing, not defensive: only 12-worktree-cleanup merges a feature branch the
   *  task itself authored. 00a-sync-base and onboarding/13-onboarding-push share this
   *  resolver to integrate `origin/<base>`, and collapsing THAT rewrites upstream
   *  history into a local commit, after which the push is rejected. They omit the flag,
   *  so an absent form field can never opt them in. */
  squashable?: boolean;
  /** 12 only: puts the branch's Haive files back before its merge opens; returns warning notes. */
  putBackBeforeMerge?(args: {
    ctx: StepContext;
    worktreePath: string | null;
    featureBranch: string;
    baseBranch: string;
  }): Promise<string[]>;
  /** Sandbox timeout per fix-agent invocation. Defaults to 30 minutes. */
  timeoutMs?: number;
}

export interface StepApplyArgs<TDetect = unknown> {
  detected: TDetect;
  formValues: FormValues;
  /** Set by the runner only when it filled the form itself (task pre-answer, prior-task values,
   *  zero fields, step defaults); a person's submit never carries it. */
  autoSubmitted?: true;
  llmOutput?: unknown;
  /** The cli_invocation `llmOutput` came from, for steps that record review findings and
   *  need to attribute them durably. Undefined on the bypass-stub path and on steps whose
   *  output came from a fan-out instead — those attribute per agent via
   *  `agentMiningResults[].invocationId`. */
  llmInvocationId?: string | null;
  agentMiningResults?: AgentMiningResult[];
  /** The subset of `agentMiningResults` no previous apply() pass has folded —
   *  rows whose mining row is still unconsumed (consumed_at is stamped right
   *  before a MiningWaveError dispatches the next wave, and cleared on a
   *  re-roll). A step whose fold is NOT idempotent across re-entry (temp-ref
   *  creation — the plan builder) folds THESE and uses `agentMiningResults`
   *  only for read-only history. Identical to `agentMiningResults` on the
   *  first pass and for every step that never throws MiningWaveError, so
   *  existing steps can ignore it. */
  newAgentMiningResults?: AgentMiningResult[];
  /** Zero-based index of the current loop pass. 0 = first pass; equals the
   *  count of entries already in `previousIterations`. Always 0 for steps
   *  that don't declare a loop hook. */
  iteration: number;
  /** Outputs of every prior loop pass for this step, oldest first. Empty
   *  on the first pass and on non-loop steps. Includes both the LLM
   *  payload and the apply output of each preceding pass so the new pass
   *  can amend the spec / decide convergence. */
  previousIterations: StepLoopPassRecord[];
  /** True when this is the LAST llm.retry attempt (or the step has no retry): a
   *  generator should DEGRADE (return its stub/fallback) rather than throw a
   *  RetryableParseError. False on earlier attempts so a parse failure re-rolls.
   *  Undefined for callers that don't set it (treated as final). */
  isFinalLlmAttempt?: boolean;
  /** True when no mining agent has re-roll budget left (or the step has no
   *  agentMining.retry): apply() must DEGRADE rather than throw MiningRetryError.
   *  Undefined for callers that don't set it (treated as final). */
  isFinalMiningAttempt?: boolean;
  /** True when a MiningWaveError dispatched nothing (every named agent already had a
   *  row, or no provider was available): apply() must proceed WITHOUT the second wave's
   *  results rather than ask for it again. Undefined on the first apply of a wave. */
  miningWaveExhausted?: boolean;
}

/** Throw from apply() on an unrecoverable LLM parse failure to trigger llm.retry
 *  (re-roll a fresh invocation). Generators throw this only while
 *  args.isFinalLlmAttempt is false; on the final attempt they degrade instead. */
export class RetryableParseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RetryableParseError';
  }
}

/** Throw from apply() of an agentMining step when specific agents produced output it
 *  could not use, to re-roll just those agents. Deliberately NOT a RetryableParseError:
 *  the llm-retry arm defaults `retryOn` to "every error", so a step declaring both specs
 *  would re-enqueue its llm invocation for a mining failure. Thrown only while
 *  args.isFinalMiningAttempt is false; on the final attempt apply() degrades instead. */
export class MiningRetryError extends Error {
  readonly agentIds: string[];
  constructor(agentIds: string[], message?: string) {
    super(message ?? `agent output unusable, re-roll: ${agentIds.join(', ')}`);
    this.name = 'MiningRetryError';
    this.agentIds = agentIds;
  }
}

/**
 * Throw from apply() of an agentMining step to dispatch a SECOND wave of agents whose
 * prompts depend on what the first wave found — a refuter per blocking review finding,
 * say. The runner enqueues them as fresh rows, parks the step, and calls apply() again
 * once they finish, with the whole set (first wave + second) in `agentMiningResults`.
 *
 * The step engine offers no other way to do this. `selectAgents` runs before the first
 * dispatch, so it cannot see any findings; `loop` re-enters only the LLM phase, never
 * the mining fan-out; and resolveAgentMiningPhase short-circuits the moment any mining
 * row exists.
 *
 * apply() decides whether to throw by looking for the second wave's agents in
 * `agentMiningResults` — it must NOT throw once they are present, or the step never
 * settles. `args.miningWaveExhausted` covers the case where the runner could dispatch
 * none of them. Distinct from MiningRetryError, which re-rolls agents that already ran.
 */
export class MiningWaveError extends Error {
  declare readonly dispatches: AgentMiningDispatch[];
  constructor(dispatches: AgentMiningDispatch[], message?: string) {
    super(message ?? `second mining wave requested: ${dispatches.length} agent(s)`);
    this.name = 'MiningWaveError';
    // Not enumerable: the log serializer copies every enumerable property of an error, and these
    // hold whole prompts, sealed persona markers and their nonce included.
    Object.defineProperty(this, 'dispatches', { value: dispatches });
  }
}

/**
 * By default, `ReopenStepFormError` refreshes detection and parks another form. With
 * `rerunPreForm: true`, a step may request further work covered by its recorded approval. The host
 * checkpoints the continuation, consumes only the completed invocation supplied to that apply pass,
 * discards the old form and answer, and re-enters detect and the normal pre-form pipeline before
 * deciding whether another form is needed. The option requires detect, form, and `llm.preForm`, and
 * is incompatible with `newAttempt`, `needsRuntime`, a step loop, mining, DAG execution, or merge
 * resolution. It preserves the physical step, round, generation, accepted results, and spend history. The step must
 * derive continuation authority and a finite work bound from durable state. New decisions must still
 * park; this option does not approve future proposals or guarantee a new invocation when refreshed
 * preparation returns false.
 */
export class ReopenStepFormError extends Error {
  /** True when `message` is written for the user: the refreshed form then shows it as a note.
   *  At most 2,000 characters are shown. With rerunPreForm the checkpoint retains
   *  the text through dispatch/recovery for its eventual non-null form only.
   *  Plan steps reopen with internal control text, which stays out of the form. */
  readonly notice: boolean;
  /** Re-offer refused answers as defaults through the existing reuse reconciliation and
   * default overlay. Human-only fields reset; the refreshed form still needs a new submit. */
  readonly reuseFormValues: boolean;
  /** Start a new durable batch after consuming the previous attempt's agent results.
   *  A generation bump is only safe for steps whose attempt identity is journal-backed,
   *  currently 08e. */
  readonly newAttempt: boolean;
  /** Re-enter detect and the normal pre-form pipeline under recorded approval.
   * Requires detect, form and llm.preForm; excludes newAttempt, needsRuntime, loop,
   * mining, DAG and merge resolution. Preserves step/round/generation and spend. The step
   * derives authority and a finite work bound from durable state. New decisions
   * still park; prepare returning false need not create an invocation or form. */
  readonly rerunPreForm: boolean;
  constructor(
    message = 'step has another decision to present',
    opts?: {
      notice?: boolean;
      newAttempt?: boolean;
      rerunPreForm?: boolean;
      reuseFormValues?: boolean;
    },
  ) {
    super(message);
    this.name = 'ReopenStepFormError';
    this.notice = opts?.notice === true;
    this.reuseFormValues = opts?.reuseFormValues === true;
    this.newAttempt = opts?.newAttempt === true;
    this.rerunPreForm = opts?.rerunPreForm === true;
  }
}

export interface StepLoopPassRecord {
  iteration: number;
  llmOutput: unknown;
  applyOutput: unknown;
  continueRequested: boolean;
}

export interface StepLoopShouldContinueArgs<TApply = unknown> {
  ctx: StepContext;
  applyOutput: TApply;
  llmOutput: unknown;
  iteration: number;
  previousIterations: StepLoopPassRecord[];
}

export interface StepLoopSpec<TApply = unknown> {
  /** Hard cap on loop passes for the step. Per-task overrides via
   *  tasks.step_loop_limits[stepId] win when present. */
  maxIterations: number;
  /** Returns true when another LLM pass should be attempted. Called after
   *  each apply phase. The runner enforces maxIterations regardless of
   *  what this returns. */
  shouldContinue(args: StepLoopShouldContinueArgs<TApply>): boolean | Promise<boolean>;
  /** Optional. Build the prompt for iteration > 0. Receives previous
   *  iteration outputs so the next pass can amend rather than restart.
   *  Falls back to llm.buildPrompt when omitted (the standard buildPrompt
   *  also has access to previousIterations via the apply args path). */
  buildIterationPrompt?(args: {
    detected: unknown;
    formValues: FormValues;
    iteration: number;
    previousIterations: StepLoopPassRecord[];
    /** Consecutive output-truncation failures for the CURRENT iteration (0
     *  normally). When > 0 a same-iteration re-dispatch is underway after the
     *  model hit its output cap, so the builder should request a SMALLER response
     *  (fewer/shorter items) to fit. The runner re-routes iteration-0 retries
     *  through this builder too, when iterationPromptCoversFirstPass is set. */
    truncationRetries?: number;
  }): string;
  /** True when buildIterationPrompt also renders a sound iteration-0 prompt; only then does a
   *  truncation retry of the first pass use it rather than llm.buildPrompt. */
  iterationPromptCoversFirstPass?: boolean;
  /** Optional. Returns the CLI role to use for the given iteration so the runner
   *  resolves a per-role provider (e.g. spec-quality: even iterations review,
   *  odd iterations correct). Null/omitted uses the step's single 'default'
   *  provider. Must match a role id in `metadata.cliRoles`. */
  resolveRole?(iteration: number): string | null;
  /** Optional. Names what THIS pass is doing, for the terminal header
   *  (cli_invocations.agent_title). For a loop whose passes differ in job but not
   *  in provider, so `metadata.cliRoles` — whose PRESENCE marks a multi-CLI loop
   *  and whose LENGTH is read as passesPerRound by api/web — would be the wrong
   *  thing to declare. A role label from `cliRoles` wins where both exist. */
  passLabel?(iteration: number): string | null;
  /** Number of LLM passes that make up one user-facing "round" for budgeting and
   *  display — e.g. spec-quality runs 2 passes per round (review + correct). The
   *  form budget (maxIterations) and the UI counter are expressed in ROUNDS; the
   *  runner multiplies by this to get the actual pass cap. Default 1. */
  passesPerRound?: number;
}

export interface StepDefinition<TDetect = unknown, TApply = unknown> {
  readonly providesRoles?: readonly NonNullable<RolePortDeclarations['providesRoles']>[number][];
  readonly consumesRoles?: readonly NonNullable<RolePortDeclarations['consumesRoles']>[number][];
  readonly metadata: StepMetadata;
  /** Automatic attachment context for this step's LLM and mining dispatches.
   * Defaults to 'notice'. 'none' skips the notice, attachment listing and the
   * dispatch's archive expansion when the step supplies its own bounded input.
   * Does not remove sandbox mounts, change independent DAG dispatches or rewrite
   * legacy mining prompts replayed verbatim. */
  readonly attachmentContext?: 'notice' | 'none';
  /** Exact immutable host output contract; the host supplies its validator. */
  readonly outputContract?: StepOutputContractRef;
  /** Declares role capability only. Replacement admission remains a separate host decision. */
  readonly replaces?: readonly LegacyStepRoleId[];
  /** Executable promise to consume the host fix protocol at this exact version.
   * Declaring it grants no output replacement authority. P6 admits no custom target. */
  readonly fixConsumer?: FixConsumer;
  /** Trusted callbacks keyed by module-local id. Each argsSchema must be the exact
   * object declared by the module’s schema-only ./execution-predicates export.
   * Admission validates schemas without evaluating callbacks. */
  readonly guardPredicates?: Readonly<
    Record<
      string,
      ExecutionPredicateDeclaration & {
        evaluate(ctx: StepContext, args: Record<string, unknown>): Promise<boolean>;
      }
    >
  >;
  /** May edit deliverable code or tests, including through a fixer. Its successful/skip
   * hand-off compares validation snapshots when after 07b and before the commit gate.
   * Prompt steps with the file_write capability opt in.
   * File-writing knowledge/skill steps deliberately do not opt in. */
  readonly editsCodeOrTests?: boolean;
  /** Keep validated answers sparse when apply distinguishes submitted fields from defaults.
   * The step supplies defaults for omitted fields; saved answers retain that distinction. */
  readonly preserveOmittedFormFields?: boolean;
  /** Form keys no task pre-answer or prior-task reuse may supply;
   * only a person's own submit sets them. */
  readonly humanOnlyFormFields?: readonly string[];
  /** When this step parks on a form (waiting_form), set the TASK status to this instead
   *  of the default 'waiting_user'. Used by 13-pr-wait to surface a task waiting for its
   *  PR to merge as 'waiting_pr'. Only takes effect when the step actually parks. */
  readonly parkTaskStatus?: TaskStatus;
  /** This step brings up the task's per-task runtime (DDEV / app-runner). The orchestrator
   *  gates it on the machine-aware runtime pool BEFORE running it: when the pool is full and
   *  the task holds no runner yet, the step is parked (re-driven when a slot frees) instead of
   *  overcommitting a new runner.
   *
   *  `'ddev'` / `'app'`: the step boots that runtime itself (ensureDdevStarted /
   *  ensureAppRunnerStarted), so it is gated unconditionally.
   *
   *  `'if-serving'`: the runtime comes from ensureAppServing, which boots NOTHING when
   *  classifyRuntime reports `'none'` (no .ddev/config.yaml, no 01a-app-boot row). The gate
   *  resolves that same classification and skips admission for a task that will never spawn a
   *  runner — over-declaring is only safe for a task that HAS a runner; a task that will never
   *  have one would otherwise park behind a pool it does not use. A step that creates the
   *  runtime for the FIRST time cannot use this: 01a-app-boot classifies as `'none'` right up
   *  until it writes its own boot row. */
  readonly needsRuntime?: 'ddev' | 'app' | 'if-serving';
  /** Refine 'if-serving' before admission. Return null for no boot, 'if-serving' for
   *  ordinary classification, or the kind a step-specific recovery can start. */
  runtimeForAdmission?(
    ctx: Pick<StepContext, 'db' | 'taskId' | 'repoPath' | 'round'>,
    hasDetection: boolean,
  ): Promise<'ddev' | 'app' | 'if-serving' | null>;
  shouldRun?(ctx: StepContext): Promise<boolean> | boolean;
  detect?(ctx: StepContext): Promise<TDetect>;
  form?(ctx: StepContext, detected: TDetect, llmOutput?: unknown): FormSchema | null;
  /** A saved or redelivered answer may predate a new submit limit. Return a
   * recovered detection, or null. The runner atomically checkpoints it and re-parks
   * for editing unless formValues preserves an already submitted replacement;
   * that replacement continues through normal validation and apply. The supplied
   * context uses the checkpoint transaction so durable originals commit with it.
   * API submission validation still governs every new answer. */
  recoverLegacyFormValues?(
    detected: TDetect,
    values: FormValues,
    ctx: StepContext,
  ):
    | { detected: TDetect; formValues?: FormValues }
    | null
    | Promise<{ detected: TDetect; formValues?: FormValues } | null>;
  /** Optional async side-effect run AFTER the preForm llm phase and BEFORE the
   *  (synchronous) form() is built — the seam where a step writes an artifact the
   *  form's web viewer points at (e.g. 11-phase-8-learning's knowledge-diff JSON,
   *  which depends on the agent's KB edits that only exist post-llm). Awaited once,
   *  only when the form is first built; receives the parsed preForm llmOutput.
   *  No-op for steps that don't declare it. */
  prepareForm?(ctx: StepContext, detected: TDetect, llmOutput?: unknown): Promise<void>;
  /** For steps with `metadata.reuseLastCompletedFormValues` or a reopen with `reuseFormValues`. The runner replays
   *  a prior completed task's answers verbatim, so they can be STALE against the repo
   *  as it stands today. This hook gets a last look at those answers, alongside this
   *  task's fresh `detect()` output, and returns the set to auto-submit. Called before
   *  validation. Only refresh a value the prior task can no longer speak for — an
   *  answer the user actually chose must survive. */
  reconcileReusedFormValues?(
    ctx: StepContext,
    detected: TDetect,
    reused: FormValues,
  ): Promise<FormValues> | FormValues;
  llm?: LlmInvocationSpec;
  agentMining?: AgentMiningSpec;
  /** Re-run the LLM phase up to N times until shouldContinue is false.
   *  Each pass produces its own cli_invocations row so the inline terminal
   *  shows the full progression. Without a loop hook the step runs apply
   *  once and finalizes. Mutually compatible with agentMining? — agent
   *  mining still runs once at the start of each pass. */
  loop?: StepLoopSpec<TApply>;
  /** Marks this step as the DAG executor. The runner drives the persisted DAG
   *  (resolveDagPhase) after the form/llm phases and before apply — parking the
   *  step in waiting_cli per level until every level checkpoints, then apply
   *  finalizes. See packages/worker/src/step-engine/dag-executor.ts. */
  dagExecute?: DagExecuteSpec;
  /** Marks this step as the merge-resolver. The runner drives an LLM conflict-
   *  resolution loop (resolveMergePhase) after the form/llm phases and before apply,
   *  interleaving waiting_cli (fix agent) and waiting_form (user clarification) until
   *  the merge commits or halts. Mutually exclusive with dagExecute. */
  mergeResolve?: MergeResolveSpec;
  /** Fix-loop: when this step's apply output indicates a BLOCKING defect, the runner
   *  returns `loop_back` instead of `done`, re-entering at the implementation step for
   *  a new round (the whole post-implementation chain re-runs). `evaluate` inspects the
   *  apply output and returns the diagnosis to hand the implementation agent, or null
   *  (or blocking=false) when the step passed. `guidance` is Haive's own text, never an agent
   *  value: 07 renders it outside the fence the diagnosis sits in. */
  fixLoop?: {
    evaluate(
      applyOutput: TApply,
    ): { blocking: boolean; diagnosis: string; guidance?: string } | null;
  };
  /** Deterministic steps (e.g. 07c-ddev-reconcile) that THROW on a fixable failure set
   *  this so the runner routes the thrown error into the fix loop (diagnosis = error
   *  message) instead of failing the task outright.
   *
   *  A predicate narrows that to the failures the implementation agent can actually fix.
   *  07c needs it: a broken `.ddev/web-build/Dockerfile` is the agent's own work and should
   *  loop back, while a host-level failure (an unsatisfiable `ddev_version_constraint`, a
   *  reaped runner) must keep the hard-fail path — looping the implementer on those burns
   *  a round and changes nothing. A step whose every failure is fixable can still pass
   *  `true`. Note for path filtering: ANY value here (including a predicate) makes the step
   *  a loop emitter, so it needs a PATH_REQUIRED_TARGETS entry or boot fails. */
  fixLoopOnError?: boolean | ((errorMessage: string) => boolean);
  /** Review-gate revise loop: when this step's apply output asks to revise an EARLIER
   *  step, the runner returns `revise` (reset the target + its downstream and re-enter
   *  the target — the same round for a self-revise, a new round otherwise) instead of
   *  `done`. Unlike fixLoop this is human-gated — the review form re-parks every cycle —
   *  so there is no cap. `evaluate` returns the target step id to revise, or null to
   *  finalize the step normally. Used by 03c-business-requirements-review (reject →
   *  re-mine 03b). */
  reviseLoop?: {
    evaluate(
      applyOutput: TApply,
    ): { targetStepId: string; continuation?: InsightReviseContinuation } | null;
  };
  /** Human-gated restart-from-implementation: when this step's apply output requests a
   *  restart (e.g. the gate-2 developer reject after browser verification), the runner
   *  returns `loop_back` UNCAPPED and suppression-immune — re-enters the implementation
   *  step at round+1 with `diagnosis` as the fix request and re-runs the whole
   *  post-implementation chain as new round rows. Unlike fixLoop the human is the bound:
   *  no max_fix_rounds cap and no stand-down on a prior Accept. `evaluate` returns the
   *  diagnosis to hand the implementer, or null to finalize the step normally. `unfencedLegacy`
   *  says a stored output predates the step fencing its agent text, so the request is not
   *  marked as a person's words. */
  restartLoop?: {
    evaluate(applyOutput: TApply): { diagnosis: string; unfencedLegacy?: boolean } | null;
  };
  /** Reshape what the step-summary recap prompt receives, to drop agent text the recap must
   *  never carry. A null `rawOutput` leaves the agent's reply out of the prompt entirely. */
  summaryInputs?(
    applyOutput: TApply,
    rawOutput: string,
  ): { output: unknown; rawOutput: string | null };
  apply(ctx: StepContext, args: StepApplyArgs<TDetect>): Promise<TApply>;
}

export type {
  ImplementationFileSet,
  ChangedLineNotes,
  FileCoverage,
  Insight,
  InsightSourceRef,
  InsightLoadOptions,
  LoadedInsight,
  InsightLoadResult,
  InsightSummary,
} from './review-types.js';

/** The existing previous-step projection, bounded to the calling round. */
export interface PreviousStepOutput {
  detect: unknown;
  output: unknown;
  iterations: unknown[];
}
export interface ReviewDiffOptions {
  worktreePath: string;
  maxBytes: number;
  /** Include full post-change text after the diff when it fits the same byte budget. */
  includeFileContents?: boolean;
}
export type ReviewDiff =
  | {
      status: 'ready';
      /** True when evidence was withheld or capture coverage is incomplete. */
      partial: boolean;
      content: string;
      bytes: number;
      diffHash: string;
      scope: import('./review-types.js').ImplementationFileSet;
    }
  | {
      status: 'too-large' | 'unavailable';
      partial: true;
      reason: string;
      scope: import('./review-types.js').ImplementationFileSet;
    };
/** A repeat of the same failing check across consecutive fix rounds. `report` is cleaned and
 *  capped and unfenced when machine-sourced: fence it when the prompt is built. A `personMarked`
 *  one already fences the machine text it embeds: insert it as it is, never wrap it again. */
export interface FixLoopRepeat {
  sourceStepId: string;
  round: number;
  previousRound: number;
  report: string;
  personMarked: boolean;
}

/** The fix request recorded for the calling step row's round. `diagnosis` is cleaned and capped
 *  and unfenced when machine-sourced: fence it when the prompt is built (detect output is
 *  persisted and replayed). When `humanSourced && marked` it is the developer's own words and
 *  already fences the machine text it embeds: insert it as it is, never wrap it again.
 *  `guidance` is Haive text, never fence it. `prior` and `honored` are finished blocks rendered
 *  at read time, machine entries already fenced, Haive lines and a person's words outside:
 *  insert verbatim, never fence again (`honored` is worded for a reviewing step). */
export interface FixLoopRead {
  round: number;
  diagnosis: string;
  humanSourced: boolean;
  marked: boolean;
  guidance: string;
  prior: string;
  repeat: FixLoopRepeat | null;
  honored: string;
}

/** A committed symlink or submodule, which the snapshot leaves out of its tree and `tracked`. */
export type SnapshotOmission = CommittedSnapshotOmission;
export interface HeadSnapshot {
  /** `ref.commitOid` is the scanned commit; pass `ref` as `snapshotRef`. */
  ref: CommittedSnapshotRef;
  /** Every committed path, sorted. */
  tracked: readonly string[];
  omissions: readonly SnapshotOmission[];
  /** Uncommitted paths in the bound tree that also occur in `tracked`, including deletions.
   *  Staged additions absent from the snapshot and untracked paths are excluded before the
   *  collector's 100-file cap. No fork point is read; a failed status sets `scanError`.
   *  Status is read immediately after HEAD, before materialization; the two reads are not atomic. */
  changed: { files: string[]; truncated: boolean; scanError: string | null };
}
export type SnapshotFile =
  | { status: 'ready'; data: Uint8Array }
  | { status: 'too-large'; bytes: number; maxBytes: number }
  | { status: 'not-tracked' };

export interface ScanRef {
  kind: 'branch' | 'tag';
  name: string;
}
export interface ScanSourceRef extends ScanRef {
  oid: string;
}
export interface ScanResolvedRef extends ScanSourceRef {
  /** The direct oid can name a tag object. This oid always names its peeled commit. */
  commit: string;
}
export type ScanMergeOperand = ScanRef | string;
export type ScanMergeTip = ScanResolvedRef | { kind: 'sha'; oid: string; commit: string };
export interface ScanMergeBase {
  /** Tips follow caller order. A SHA is its own direct oid and commit. */
  tips: [ScanMergeTip, ScanMergeTip];
  base: string;
  depth: number;
}
export interface ScanFirstParent {
  commit: string;
  parent: string | null;
  root: boolean;
  merge: boolean;
  depth: number;
}
export interface ScanAncestry {
  ancestor: string;
  descendant: string;
  isAncestor: boolean;
  depth: number;
}
export type ScanGitRead<T> = { ok: true; value: T } | { ok: false; reason: string };

export interface ScanSourceRefs {
  refs: ScanSourceRef[];
  /** Listed entries rejected by Haive ref-name validation. */
  skipped: number;
}

export interface ScanDiffInput {
  /** A commit oid or the repository's empty-tree oid for a root diff. The target must be a commit. */
  base: string;
  target: string;
  timeoutMs?: number;
}
export interface ScanTreeDiffInput extends ScanDiffInput {
  maxEntries?: number;
  maxBytes?: number;
}
export interface ScanTreeChange {
  path: string;
  status: 'added' | 'modified' | 'deleted' | 'type-changed';
}
export interface ScanLineDiffInput extends ScanDiffInput {
  paths: readonly string[];
  maxPaths?: number;
  maxFileBytes?: number;
  maxTotalBytes?: number;
}
export type ScanLineDiff =
  | { path: string; status: 'not-a-file' | 'absent-in-both' }
  | { path: string; status: 'too-large'; bound: 'file_bytes'; limit: number }
  | {
      path: string;
      status: 'ready';
      diff: string;
      binary: boolean;
      hunks: { start: number; count: number }[];
      removed: { start: number; count: number }[];
    };
export interface ScanSnapshot {
  ref: CommittedSnapshotRef;
  tracked: readonly string[];
  omissions: readonly SnapshotOmission[];
}

export interface DagIssueMergeReceipt {
  issueKey: string;
  mergeStatus: string | null;
  mergeCommit: string | null;
}

export interface StepHostServices {
  /** Latest DAG plan of the captured task; historical/unlanded receipts remain null. */
  readDagIssueMerges(): Promise<DagIssueMergeReceipt[]>;
  /** Complete changed paths for M^1..M, with scan tree-diff bounds and whole-read refusals. */
  readDagIssueMergeTreeDiff(
    input: Omit<ScanTreeDiffInput, 'base' | 'target'> & { issueKey: string },
  ): Promise<ScanGitRead<ScanTreeChange[]>>;
  /** Derives M^1..M from this task's issue receipt; uses scan line-diff bounds/refusals. */
  readDagIssueMergeLineDiff(
    input: Omit<ScanLineDiffInput, 'base' | 'target'> & { issueKey: string },
  ): Promise<ScanGitRead<ScanLineDiff[]>>;
  /** Call after isAncestor, resolveSourceRef, resolveMergeBase or readFirstParent has brought
   * the commit into this task's scan store. HEAD refs keep the original reader.
   * Throws the same SNAPSHOT_INVALID refusals as issueHeadSnapshot. */
  issueScanSnapshot(commitOid: string): Promise<ScanSnapshot>;
  /** Complete plain-path changes, rename detection disabled. Named bound refusals, no partial list. */
  readScanTreeDiff(input: ScanTreeDiffInput): Promise<ScanGitRead<ScanTreeChange[]>>;
  /** Raw bounded patches and uncapped +/- hunks. Per-path not-a-file, absent-in-both and
   * too-large statuses are explicit; aggregate overflow refuses. Absence means no tree entry
   * on either side. Gitlinks retain patches without local commits, and missing blobs refuse. */
  readScanLineDiff(input: ScanLineDiffInput): Promise<ScanGitRead<ScanLineDiff[]>>;
  /** Task-bound source reads. Refusals leave ref picker fields available for free text. */
  listSourceRefs(): Promise<ScanGitRead<ScanSourceRefs>>;
  resolveSourceTip(branch: string): Promise<ScanGitRead<ScanSourceRef>>;
  /** Fetch a branch or tag at depth one. A tag that does not peel to a commit is refused. */
  resolveSourceRef(ref: ScanRef): Promise<ScanGitRead<ScanResolvedRef>>;
  /** One bounded fetch pins both tips and Git's single merge-base choice together.
   * Each full commit SHA must be reachable from a named operand or a supporting ref. */
  resolveMergeBase(
    operands: readonly [ScanMergeOperand, ScanMergeOperand],
    refs?: readonly ScanRef[],
  ): Promise<ScanGitRead<ScanMergeBase>>;
  /** The commit must be reachable through the named refs. A null parent means a natural
   * root (diff against the empty tree). Otherwise the first parent is available in scratch. */
  readFirstParent(commit: string, refs: readonly ScanRef[]): Promise<ScanGitRead<ScanFirstParent>>;
  /** Named refs supply bounded history; oids are immutable operands, never re-resolved names. */
  isAncestor(
    ancestor: string,
    descendant: string,
    refs: readonly ScanRef[],
  ): Promise<ScanGitRead<ScanAncestry>>;

  /** Task-bound, no arguments. Null unless a fix request is recorded for this row's round.
   *  Only the task's pinned fix consumer may call it. Read it in detect. */
  loadFixLoopDiagnosis(): Promise<FixLoopRead | null>;
  /** Task-wide historical inventory; no worktree required. Picks are selections, not repairs. */
  loadUnactedInsights(
    options?: import('./review-types.js').InsightLoadOptions,
  ): Promise<import('./review-types.js').InsightLoadResult>;
  loadRoleOutput(input: string): Promise<ModuleRoleRead>;
  loadPreviousStepOutput(stepId: string): Promise<PreviousStepOutput | null>;
  collectImplementationFiles(
    worktreePath: string,
  ): Promise<import('./review-types.js').ImplementationFileSet>;
  readReviewDiff(options: ReviewDiffOptions): Promise<ReviewDiff>;
  /** For a module's own write: call it in the transaction that writes, before the first write,
   * then write through the same `tx`. It locks the task's repository (KEY SHARE), the step row,
   * then the task row, until `tx` ends, so a Retry, Skip, Stop, cancel or recovery takeover either
   * lands first, and this throws StepSupersededError, or waits for the commit. Let that error
   * escape. Call it from detect onwards, not shouldRun. Take any advisory lock the write needs (a
   * plan patch's `lockPlanPatch`) before calling it, and no run, step or task row lock. Commit a
   * write to the module's own database inside the same callback, after this call. While `tx` is
   * open, an awaited write through `ctx.db` to this task or step (emitProgress included) never
   * returns, so keep such writes, CLI, network, file and git work out of it. */
  assertStepOwnership(tx: DbTx): Promise<void>;
  /** Snapshot of the HEAD of the task's tree. Each call writes a new copy: issue once, store
   *  `ref` and never the path list. */
  issueHeadSnapshot(): Promise<HeadSnapshot>;
  /** Reads one file of a snapshot issued for this task. */
  readSnapshotFile(input: {
    ref: CommittedSnapshotRef;
    path: string;
    maxBytes: number;
  }): Promise<SnapshotFile>;
}

/** Durable return to verification after an insight editor; round is the fresh check round. */
export interface InsightReviseContinuation {
  version: 1;
  kind: 'insight_revise';
  batchId: string;
  sourceStepRow: string;
  generation: number;
  round: number;
  mode?: 'gate3';
  stage?: 'apply' | 'checks';
}

/** Host views omit raw storage, iterations and legacy projections. Mixed spec assignments
 * retain operator authority; agent attachments arrive fenced by the host. */
export type ModuleRoleRead = {
  role: string;
  contract: { id: string; version: number };
  producer: {
    rowId: string | null;
    stepId: string;
    round: number | null;
    status: string | null;
  } | null;
} & (
  | { state: 'absent' | 'unselected' | 'not-ready' }
  | { state: 'invalid'; issuePaths: readonly string[] }
  | {
      state: 'ready';
      data: { adapter: 'spec'; assignment: string; agentContext: string } | Record<string, unknown>;
    }
);

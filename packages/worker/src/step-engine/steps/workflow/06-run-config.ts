import { pinnedTaskStepIds } from '@haive/shared/modularity';
import { and, desc, eq, isNotNull } from 'drizzle-orm';
import { schema, type Database } from '@haive/database';
import { autoActOnInsightsField, INSIGHT_AUTO_ACTION_AVAILABLE } from '@haive/shared/schemas';
import type { FormField, FormSchema, ExecutionPath, VerifyCommands } from '@haive/shared';
import { CONFIG_KEYS, configService, extractFormDefaults } from '@haive/shared';
import type { StepContext, StepDefinition } from '../../step-definition.js';
import { readSpecStages } from './_spec-artifact.js';
import { legacyRoleOutput } from '../../read-role.js';
import { hasDdevConfig, loadDeclaredVerifyCommands, resolveDdevWorkspace } from './_task-meta.js';
import { codeBlock } from './_plan-ops.js';
import { parseConfigRecommendation, markRecommended } from './_gate1-recommendation.js';
import { buildBrowserModeOptions } from './_browser-modes.js';
import { getTaskEnvTemplate } from '../env-replicate/_shared.js';
import { keepForPath } from '../../../orchestrator/execution-paths.js';
import {
  ALL_REVIEW_DIMENSION_IDS,
  REVIEW_DIMENSIONS,
  normalizeReviewDimensionIds,
} from '@haive/shared/review';
import { resolveTaskReviewDimensions } from '../../review-dimension-context.js';

// Run configuration — split out of 06-gate-1-spec-approval so the spec approve/reject
// decision stays uncluttered (a reject revises back to 04 and never reaches this step).
// The built-in workflow runs it after spec approval, before 06a-db-migrate (the first consumer of the
// pre-answers it writes). Waits for the user unless the type supplies a 06 preset,
// which auto-submits it. Records the front-loaded answers for the hands-free stretch to
// Gate 2 into tasks.pre_answers + the task run-config columns.

interface RunConfigDetect {
  /** Only this switch is remembered; old detect payloads resolve false. */
  autoActOnInsightsDefault?: boolean;
  /** Downstream answers mapped back to form fields; absent on older detect payloads. */
  preAnswerDefaults?: Record<string, unknown>;
  /** Approved spec body (markdown), used only to ground the recommendation LLM. */
  specBody: string;
  /** Whether the workspace has a .ddev config — gates the mcp/interactive
   *  browser-verification options (same probe 08a uses at its own detect). */
  ddevMode: boolean;
  /** Non-DDEV containerized runtime (env-replicate app-runner with browser testing) —
   *  also offers mcp/interactive. Best-effort here; 08a re-checks authoritatively. */
  appRunnerMode: boolean;
  /** Current task-level adversarial-QA column, used as the form default so an API-set
   *  value survives into the picker. */
  taskAdversarialQaLevel: string | null;
  /** Current task-level max-fix-rounds (the fix-loop cap), used as the form default. */
  taskMaxFixRounds: number;
  /** Whether 08a-browser-verify runs under this task's execution path. When false
   *  (e.g. plan_tasklist) the browser-verification options are dead UI and omitted —
   *  gate-2's live browser is independent (gated on the env browserTesting flag). */
  runsBrowserVerify: boolean;
  /** Whether 08d-adversarial-qa runs under this path. When false the QA-level control
   *  still shows (08c-code-review reads the level for its extra review lenses) but is
   *  relabelled to "Code review depth" — only the lenses apply, not the Phase 7 agents. */
  runsAdversarialQa: boolean;
  /** Whether the global direct-database-access feature is on AND this task has a DDEV
   *  runtime, so the form can offer the per-task db-port opt-in (DDEV-only feature). */
  dbExposeAvailable: boolean;
  /** Current task-level expose_db_port column, the checkbox default so an API-set or
   *  prior value survives into the form. */
  taskExposeDbPort: boolean;
  /** Review dimensions to tick in the form: the task's own choice when it has one,
   *  otherwise the repository policy, otherwise all of them. So the accordion opens
   *  showing what would happen if the user changed nothing. */
  reviewDimensionIds: string[];
  /** The repository's declared verify commands, shown read-only. Absent when it declares none, and
   *  on a payload persisted before the field existed. */
  verifyCommands?: VerifyCommands;
}

/** Front-loaded run answers for the hands-free stretch to Gate 2 (browser/MCP mode,
 *  test action, verify slots, sprint mode). Recorded in the step output and written to
 *  tasks.pre_answers. */
interface RunConfig {
  autoActOnInsights: boolean;
  adversarialQaLevel: string;
  simplifyCode: boolean;
  sprintDecision: string;
  sprintAutoResolveConflicts: boolean;
  sprintReviewEnabled: boolean;
  verifyRunTest: boolean;
  verifyRunLint: boolean;
  verifyRunTypecheck: boolean;
  browserMode: string;
  testAction: string;
  testRunTests: boolean;
  exposeDbPort: boolean;
  /** Fix-loop cap: automatic fix rounds before the loop escalates to the user. */
  maxFixRounds: number;
  /** Review dimensions the reviewers score against for this task. */
  reviewDimensions: string[];
}

/** What the form chose, falling back to the policy detect resolved.
 *
 *  The field is deliberately NOT `required`. In validateFormValues an ABSENT value
 *  is the one that flag rejects, and absent is exactly the legitimate case — a
 *  hand-written pre-answer or any programmatic submitter that does not care about
 *  dimensions means "leave the policy alone", which is also what `defaultFor`
 *  returns for a multi-select. Marking it required failed that case and guarded
 *  nothing, because an explicitly EMPTY array counts as present and skips the
 *  check entirely. (MEASURED: it broke the workflow smoke, whose canned
 *  06-run-config payload predates this field.)
 *
 *  So both degenerate inputs resolve the same way: an omitted field and a
 *  submitted-but-empty set both mean the repository policy, never "score
 *  nothing". A stored empty set would make every reviewer skip every dimension
 *  while still reporting a clean run — the outcome gate 2's disclosure exists to
 *  prevent — and it is not what anyone means by unticking the last box.
 */
function resolveSubmittedDimensions(raw: unknown, detected: string[] | undefined): string[] {
  const policy = detected ?? [...ALL_REVIEW_DIMENSION_IDS];
  if (!Array.isArray(raw)) return policy;
  const chosen = normalizeReviewDimensionIds(raw);
  return chosen.length > 0 ? chosen : policy;
}

function declaredVerifyNote(declared: VerifyCommands | undefined): FormField[] {
  if (!declared) return [];
  const lines = (['test', 'lint', 'typecheck'] as const).flatMap((slot) => {
    const value = declared[slot];
    return value === undefined ? [] : [`${slot}: ${value === null ? '(turned off)' : value}`];
  });
  if (lines.length === 0) return [];
  return [
    {
      type: 'note',
      id: 'declaredVerifyCommands',
      label: 'Verify commands declared for this repository',
      body: `Verify runs these in place of what it would detect; change them on the repository's Tooling page. Slots not listed are detected.\n\n${codeBlock(lines.join('\n'))}`,
      variant: 'info',
    },
  ];
}

// The source field for each downstream answer. Fixed defaults have no source field.
const ANSWER_FIELDS: Record<string, Record<string, keyof RunConfig>> = {
  '06b-sprint-planning': {
    decision: 'sprintDecision',
    autoResolveConflicts: 'sprintAutoResolveConflicts',
    reviewEnabled: 'sprintReviewEnabled',
  },
  '08-phase-5-verify': {
    runTest: 'verifyRunTest',
    runLint: 'verifyRunLint',
    runTypecheck: 'verifyRunTypecheck',
  },
  // Setup last: the form's default for a shared source comes from the LAST entry below, and
  // 08a-browser-setup saves the person's own choice there (T1010), which 08a-browser-verify
  // then follows. Verify last would offer a stale mode that an untouched Save writes back.
  '08a-browser-verify': { mode: 'browserMode' },
  '08a-browser-setup': { mode: 'browserMode' },
  '08b-test-management': { action: 'testAction', runTests: 'testRunTests' },
};

/** The run-config form's defaults, read back from the task's saved answers. */
export function preAnswerDefaults(
  preAnswers: Record<string, Record<string, unknown> | undefined> | null | undefined,
): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(ANSWER_FIELDS).flatMap(([stepId, fields]) =>
      Object.entries(fields).flatMap(([key, source]) => {
        const value = preAnswers?.[stepId]?.[key];
        return value === undefined ? [] : [[source, value]];
      }),
    ),
  );
}

/** The latest completed task is the default source, even when its value is absent/legacy. */
export async function loadLastCompletedAutoActOnInsights(
  db: Database,
  scope: { userId: string; repositoryId: string | null; type: string },
): Promise<boolean> {
  if (!scope.repositoryId) return false;
  const [prior] = await db
    .select({ autoActOnInsights: schema.tasks.autoActOnInsights })
    .from(schema.tasks)
    .where(
      and(
        eq(schema.tasks.userId, scope.userId),
        eq(schema.tasks.repositoryId, scope.repositoryId),
        eq(schema.tasks.type, scope.type),
        eq(schema.tasks.status, 'completed'),
        isNotNull(schema.tasks.completedAt),
      ),
    )
    .orderBy(desc(schema.tasks.completedAt), desc(schema.tasks.createdAt), desc(schema.tasks.id))
    .limit(1);
  return prior?.autoActOnInsights === true;
}

function resolveAutoActOnInsights(
  answers: Record<string, unknown>,
  preset: Record<string, unknown> | undefined,
  remembered: unknown,
): boolean {
  if (Object.hasOwn(answers, 'autoActOnInsights')) {
    if (answers.autoActOnInsights !== true) return false;
    // Auto-submission carries the type preset as an answer too. Until execution
    // ships, only that explicit preset can authorize true; a manual API save is false.
    return (
      INSIGHT_AUTO_ACTION_AVAILABLE ||
      (preset != null &&
        Object.hasOwn(preset, 'autoActOnInsights') &&
        preset.autoActOnInsights === true)
    );
  }
  if (preset && Object.hasOwn(preset, 'autoActOnInsights'))
    return preset.autoActOnInsights === true;
  return INSIGHT_AUTO_ACTION_AVAILABLE && remembered === true;
}

export const runConfigStep: StepDefinition<RunConfigDetect, RunConfig> = {
  preserveOmittedFormFields: true,
  metadata: {
    id: '06-run-config',
    workflowType: 'workflow',
    index: 6.05,
    title: 'Run configuration',
    description:
      'Configure the implementation and verification run (adversarial QA, code simplification, sprint mode, verify/browser/test options) applied hands-free from here until Gate 2. Uses the specification when available.',
    requiresCli: false,
  },

  async detect(ctx: StepContext): Promise<RunConfigDetect> {
    // Same spec precedence as gate-1: post-checkpoint (05a) → 05 amended → 04 draft.
    const stages = await readSpecStages(ctx);
    const planOutput = legacyRoleOutput(stages.draft);
    const qualityOutput = legacyRoleOutput(stages.checked);
    const resolvedOutput = legacyRoleOutput(stages.resolved);
    const specBody =
      resolvedOutput.spec ?? qualityOutput.spec ?? planOutput.spec ?? planOutput.summary ?? '';

    // ddev probe mirrors 08a's detect. Determines whether the mcp/interactive browser
    // options are offered.
    const ws = await resolveDdevWorkspace(ctx.db, ctx.taskId, ctx.repoPath);
    const ddevMode = await hasDdevConfig(ws);
    // Best-effort app-runner detection: a ready env image with browser testing means 08a
    // will run mcp/interactive INSIDE the app-runner. 08a is authoritative.
    let appRunnerMode = false;
    if (!ddevMode) {
      const envTemplate = await getTaskEnvTemplate(ctx.db, ctx.taskId);
      const deps = (envTemplate?.declaredDeps as Record<string, unknown> | null) ?? null;
      appRunnerMode = Boolean(
        envTemplate?.status === 'ready' && deps?.browserTesting && envTemplate.imageTag,
      );
    }
    const taskRow = await ctx.db.query.tasks.findFirst({
      where: eq(schema.tasks.id, ctx.taskId),
      columns: {
        repositoryId: true,
        type: true,
        adversarialQaLevel: true,
        maxFixRounds: true,
        executionPath: true,
        exposeDbPort: true,
        preAnswers: true,
        runListSnapshot: true,
        derivedRunPlan: true,
      },
    });
    // A null execution_path means triage didn't filter the run (full_workflow): every step runs.
    const execPath = (taskRow?.executionPath ?? 'full_workflow') as ExecutionPath;
    const dbAvailable = await configService.getBoolean(CONFIG_KEYS.DB_DIRECT_ACCESS, true);
    const verifyCommands = await loadDeclaredVerifyCommands(ctx.db, ctx.taskId, ctx.logger);

    return {
      autoActOnInsightsDefault: resolveAutoActOnInsights(
        {},
        taskRow?.preAnswers?.['06-run-config'],
        taskRow?.repositoryId && taskRow.type
          ? await loadLastCompletedAutoActOnInsights(ctx.db, {
              userId: ctx.userId,
              repositoryId: taskRow.repositoryId,
              type: taskRow.type,
            })
          : false,
      ),
      preAnswerDefaults: preAnswerDefaults(taskRow?.preAnswers),
      specBody,
      ddevMode,
      appRunnerMode,
      taskAdversarialQaLevel: taskRow?.adversarialQaLevel ?? null,
      taskMaxFixRounds: taskRow?.maxFixRounds ?? 5,
      runsBrowserVerify:
        taskRow?.derivedRunPlan != null
          ? pinnedTaskStepIds(taskRow)!.includes('08a-browser-verify')
          : keepForPath('08a-browser-verify', execPath),
      runsAdversarialQa:
        taskRow?.derivedRunPlan != null
          ? pinnedTaskStepIds(taskRow)!.includes('08d-adversarial-qa')
          : keepForPath('08d-adversarial-qa', execPath),
      dbExposeAvailable: dbAvailable && ddevMode,
      taskExposeDbPort: taskRow?.exposeDbPort ?? false,
      reviewDimensionIds: (await resolveTaskReviewDimensions(ctx.db, ctx.taskId)).enabled.map(
        (d) => d.id,
      ),
      ...(verifyCommands && Object.values(verifyCommands).some((v) => v !== undefined)
        ? { verifyCommands }
        : {}),
    };
  },

  // Best-effort recommendation: read the approved spec and suggest the QA level +
  // browser mode. optional:true so a failed/absent provider never blocks the step
  // (form() degrades to static defaults). Runs before the form so form() can mark
  // the recommended option.
  llm: {
    requiredCapabilities: ['tool_use'],
    optional: true,
    preForm: true,
    timeoutMs: 5 * 60 * 1000,
    skipIf: (args) => (args.detected as RunConfigDetect).specBody.trim().length === 0,
    buildPrompt: (args) => {
      const d = args.detected as RunConfigDetect;
      const browserChoices =
        (d.ddevMode || d.appRunnerMode) && d.runsBrowserVerify
          ? 'mcp | interactive | skip'
          : 'skip';
      return [
        'Recommend the most appropriate post-implementation verification settings for the coding',
        'task described by the specification below. You are ONLY recommending — do not implement.',
        '',
        'Choose:',
        '1. adversarialQaLevel — how much adversarial QA (independent agents attacking the change):',
        '   - "none": trivial / very low risk (docs, copy, a config tweak).',
        '   - "poc": small, localized change.',
        '   - "standard": a typical feature touching app logic, data, or user-facing flows.',
        '   - "enterprise": security/auth/permissions, money or data integrity, or broad blast radius.',
        `2. browserMode — how to verify in a browser (available: ${browserChoices}):`,
        '   - "mcp": UI/frontend change worth automated agent testing in a real browser.',
        '   - "interactive": a UI change you want to verify by hand in the live browser at Gate 2.',
        '   - "skip": no runnable UI (library/CLI/backend), or no browser testing wanted.',
        '   NEVER pick a value outside the available list above.',
        '',
        '=== Specification ===',
        d.specBody.slice(0, 12000) || '(none)',
        '',
        'Emit ONE JSON object inside a ```json fenced code block with EXACTLY this shape:',
        '{ "adversarialQaLevel": "none|poc|standard|enterprise", "browserMode": "<one available>", "rationale": "<one short line>" }',
      ].join('\n');
    },
    bypassStub: () => ({
      adversarialQaLevel: 'standard',
      browserMode: 'skip',
      rationale: 'bypass stub',
    }),
  },

  form(_ctx, detected, llmOutput): FormSchema {
    // detect_output is persisted: a task whose detect ran before this field existed
    // replays without it, and must show every dimension ticked rather than none.
    const reviewDimensionIds = detected.reviewDimensionIds ?? [...ALL_REVIEW_DIMENSION_IDS];
    // Best-effort LLM recommendation (null when the recommend phase was skipped,
    // failed, or returned garbage). Mark the recommended option + use it as the
    // default; otherwise keep the static defaults.
    const rec = parseConfigRecommendation(llmOutput);
    // When 08d-adversarial-qa is filtered out of this path (e.g. plan_tasklist) the level
    // still drives 08c-code-review's extra lenses, so keep the control but describe it by
    // that effect rather than the Phase-7 agent counts that won't run.
    const qa = markRecommended(
      detected.runsAdversarialQa
        ? [
            { value: 'none', label: 'Skip adversarial QA' },
            { value: 'poc', label: 'POC — 2 agents (quick)' },
            { value: 'standard', label: 'Standard — 4 agents' },
            { value: 'enterprise', label: 'Enterprise — 6 agents' },
          ]
        : [
            { value: 'none', label: 'Basic — no extra review lens' },
            { value: 'poc', label: 'POC — no extra review lens' },
            { value: 'standard', label: 'Standard — adds an operational review lens' },
            {
              value: 'enterprise',
              label:
                'Enterprise — adds operational, performance, simplicity and test-quality lenses',
            },
          ],
      rec.adversarialQaLevel,
      detected.taskAdversarialQaLevel ?? 'none',
    );
    // Browser verification (08a) filtered out of this path → omit its fields entirely.
    const browser = detected.runsBrowserVerify
      ? markRecommended(
          buildBrowserModeOptions({
            ddevMode: detected.ddevMode,
            appRunnerMode: detected.appRunnerMode,
          }),
          rec.browserMode,
          detected.ddevMode || detected.appRunnerMode ? 'mcp' : 'skip',
        )
      : null;
    const form: FormSchema = {
      title: 'Run configuration',
      description:
        'Set how the implementation and verification steps run — these answers let them run hands-free until Gate 2 (developer verification). Sensible defaults are pre-filled (with an AI recommendation where available); adjust as needed.',
      fields: [
        {
          type: 'select',
          id: 'adversarialQaLevel',
          label: detected.runsAdversarialQa ? 'Adversarial QA (Phase 7)' : 'Code review depth',
          description: detected.runsAdversarialQa
            ? '2/4/6 adversarial agents attack the implementation before Gate 2. Also sets code-review depth: Standard adds an operational review lens, Enterprise adds a performance lens.'
            : 'Sets the code-review depth for this run (the Phase 7 adversarial agents are skipped on this path): Standard adds an operational review lens, Enterprise adds a performance lens.',
          options: qa.options,
          default: qa.default,
        },
        // Collapsed by default: the ticked-everything case is the one almost every
        // run wants, and 14 checkboxes open by default would bury the controls
        // above. Opening it shows exactly what is already in force.
        {
          type: 'accordion',
          id: 'reviewDimensionsSection',
          label: 'Review dimensions',
          description:
            'Which dimensions the reviewers score this change against. Narrowing them here applies to the implementation validation and code review steps only — discovery and the spec writer already ran, and follow the repository setting on its tooling page.',
          items: [
            {
              // Count rendered by the form, not written in here: this schema is
              // stored, so a baked count would keep stating the build-time
              // selection while the user ticks the boxes below it.
              title: 'Dimensions scored',
              titleCountFieldId: 'reviewDimensions',
              description:
                'A dimension left unticked is not reviewed at all — Gate 2 says so, because no findings against it is not the same as passing it.',
              fields: [
                {
                  type: 'multi-select',
                  id: 'reviewDimensions',
                  label: 'Score these dimensions',
                  options: REVIEW_DIMENSIONS.map((d) => ({
                    value: d.id,
                    label: d.label,
                    description: d.criteria.join(' '),
                  })),
                  defaults: reviewDimensionIds,
                },
              ],
            },
          ],
        },
        {
          type: 'checkbox',
          id: 'simplifyCode',
          label: 'AI code simplification pass after implementation (Phase 3.5)',
          default: true,
        },
        {
          type: 'radio',
          id: 'sprintDecision',
          label: 'Implementation mode',
          options: [
            {
              value: 'proceed',
              label: 'Follow the sprint plan (parallel DAG when planned)',
            },
            {
              value: 'use_single_agent',
              label: 'Always use a single implementation agent',
            },
          ],
          default: 'proceed',
        },
        {
          type: 'checkbox',
          id: 'sprintAutoResolveConflicts',
          label: 'Auto-resolve merge conflicts with AI (DAG mode)',
          default: true,
        },
        {
          type: 'checkbox',
          id: 'sprintReviewEnabled',
          label: 'AI-review each issue before merge (DAG mode)',
          default: true,
        },
        ...declaredVerifyNote(detected.verifyCommands),
        {
          type: 'checkbox',
          id: 'verifyRunTest',
          label: 'Verify: run tests',
          default: true,
        },
        {
          type: 'checkbox',
          id: 'verifyRunLint',
          label: 'Verify: run lint',
          default: true,
        },
        {
          type: 'checkbox',
          id: 'verifyRunTypecheck',
          label: 'Verify: run typecheck',
          default: true,
        },
        ...(browser
          ? [
              {
                type: 'radio' as const,
                id: 'browserMode',
                label: 'Browser verification',
                options: browser.options,
                default: browser.default,
              },
            ]
          : []),
        // Direct database access — an INDEPENDENT opt-in (not tied to the browser mode):
        // exposes this task's DDEV database on a loopback host port so a local DB client
        // can connect while developing. DDEV-only + global-flag-gated via dbExposeAvailable.
        ...(detected.dbExposeAvailable
          ? [
              {
                type: 'checkbox' as const,
                id: 'exposeDbPort',
                label: 'Expose the database port to my machine',
                description:
                  'Publishes this project’s DDEV database on a loopback port (127.0.0.1) so you can connect a local DB client (mysql/psql/DataGrip) while developing. Off by default; independent of the browser option.',
                default: detected.taskExposeDbPort,
              },
            ]
          : []),
        {
          type: 'radio',
          id: 'testAction',
          label: 'Test management',
          options: [
            {
              value: 'manage',
              label: 'Find, update, write & delete tests as needed for this change',
            },
            { value: 'skip', label: 'No test changes needed' },
          ],
          default: 'manage',
        },
        {
          type: 'checkbox',
          id: 'testRunTests',
          label: 'Run the related tests after test changes',
          default: true,
        },
        {
          type: 'select',
          id: 'maxFixRounds',
          label: 'Max automatic fix rounds',
          description:
            'When a downstream step (validate, verify, browser, review, QA, DDEV) finds a blocking defect, the implementation re-runs in fix mode. After this many rounds without resolving, the task pauses for you to decide.',
          options: [
            { value: '3', label: '3 rounds' },
            { value: '5', label: '5 rounds' },
            { value: '10', label: '10 rounds' },
          ],
          default: String(detected.taskMaxFixRounds),
        },
      ],
      submitLabel: 'Save run configuration',
    };
    // A Save submits every displayed default. Show downstream presets so an
    // untouched control cannot silently replace them, but keep unavailable choices out.
    form.fields = form.fields.map((field): FormField => {
      const value = detected.preAnswerDefaults?.[field.id];
      if (field.type === 'checkbox' && typeof value === 'boolean') {
        return { ...field, default: value };
      }
      if (
        (field.type === 'radio' || field.type === 'select') &&
        typeof value === 'string' &&
        field.options.some((option) => option.value === value)
      ) {
        return { ...field, default: value };
      }
      return field;
    });
    form.fields.push(autoActOnInsightsField(detected.autoActOnInsightsDefault));
    return form;
  },

  async apply(ctx, args): Promise<RunConfig> {
    const submitted = args.formValues as Record<string, unknown>;
    const task = await ctx.db.query.tasks.findFirst({
      where: eq(schema.tasks.id, ctx.taskId),
      columns: { preAnswers: true },
    });
    // The runner keeps this step's answers sparse so omitted fields cannot masquerade
    // as submitted overrides. Resolve the same dynamic defaults as its form for workflows.
    const defaults = extractFormDefaults(
      runConfigStep.form!(ctx, args.detected, args.llmOutput) as FormSchema,
    );
    const values = { ...defaults, ...submitted };
    const str = (v: unknown, fallback: string): string => (typeof v === 'string' ? v : fallback);
    const bool = (v: unknown, fallback: boolean): boolean =>
      typeof v === 'boolean' ? v : fallback;
    const num = (v: unknown, fallback: number): number => {
      const n = Number(v);
      return Number.isFinite(n) && n >= 1 && n <= 50 ? Math.floor(n) : fallback;
    };
    const runConfig: RunConfig = {
      autoActOnInsights: resolveAutoActOnInsights(
        submitted,
        task?.preAnswers?.['06-run-config'],
        args.detected.autoActOnInsightsDefault,
      ),
      adversarialQaLevel: str(values.adversarialQaLevel, 'none'),
      simplifyCode: bool(values.simplifyCode, true),
      sprintDecision: str(values.sprintDecision, 'proceed'),
      sprintAutoResolveConflicts: bool(values.sprintAutoResolveConflicts, true),
      sprintReviewEnabled: bool(values.sprintReviewEnabled, true),
      verifyRunTest: bool(values.verifyRunTest, true),
      verifyRunLint: bool(values.verifyRunLint, true),
      verifyRunTypecheck: bool(values.verifyRunTypecheck, true),
      browserMode: str(values.browserMode, 'skip'),
      testAction: str(values.testAction, 'manage'),
      testRunTests: bool(values.testRunTests, true),
      exposeDbPort: bool(values.exposeDbPort, false),
      maxFixRounds: num(values.maxFixRounds, 5),
      reviewDimensions: resolveSubmittedDimensions(
        values.reviewDimensions,
        (args.detected as RunConfigDetect).reviewDimensionIds,
      ),
    };

    // Map run-config answers to the downstream steps' exact field ids. The runner
    // auto-submits these in auto-continue mode and pre-fills the forms otherwise.
    // 06a/07 get fixed empty entries so their optional-only forms auto-pass (detect-time
    // defaults win). Insight choices remain a person's decision, even under auto-continue.
    const preAnswers: Record<string, Record<string, unknown>> = {
      '06a-db-migrate': {},
      '07-phase-2-implement': {},
    };
    for (const [stepId, fields] of Object.entries(ANSWER_FIELDS)) {
      preAnswers[stepId] = Object.fromEntries(
        Object.entries(fields).map(([key, source]) => [key, runConfig[source]]),
      );
    }

    // Creation copied the type presets through normalizeStepFormValues. Browser setup
    // also saves its choices here. Submitted fields win, while defaults only fill gaps.
    // Empty 06a/07 entries must not erase migration or implementation guidance.
    const mergedPreAnswers = { ...task?.preAnswers };
    for (const [stepId, answers] of Object.entries(preAnswers)) {
      const merged = { ...mergedPreAnswers[stepId] };
      for (const [key, value] of Object.entries(answers)) {
        const source = ANSWER_FIELDS[stepId]?.[key];
        if (!Object.hasOwn(merged, key) || (source && Object.hasOwn(submitted, source))) {
          merged[key] = value;
        }
      }
      mergedPreAnswers[stepId] = merged;
    }

    await ctx.db
      .update(schema.tasks)
      .set({
        simplifyCode: runConfig.simplifyCode,
        autoActOnInsights: runConfig.autoActOnInsights,
        adversarialQaLevel:
          runConfig.adversarialQaLevel !== 'none' ? runConfig.adversarialQaLevel : null,
        maxFixRounds: runConfig.maxFixRounds,
        exposeDbPort: runConfig.exposeDbPort,
        reviewDimensions: runConfig.reviewDimensions,
        preAnswers: mergedPreAnswers,
        updatedAt: new Date(),
      })
      .where(eq(schema.tasks.id, ctx.taskId));
    ctx.logger.info({ runConfig }, 'run configuration recorded for the hands-free stretch');

    return runConfig;
  },
};

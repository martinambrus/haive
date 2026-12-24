import { loadRoleTaskPin } from '../../role-task-pin.js';
import { and, desc, eq, ilike, inArray, sql } from 'drizzle-orm';
import { schema } from '@haive/database';
import type { StepGuidanceCause } from '@haive/database';
import type { FormSchema } from '@haive/shared';
import type { StepContext, StepDefinition } from '../../step-definition.js';
import { isStepGuidanceEnabled } from '../../guidance-context.js';
import {
  classifyGuidanceRecurrence,
  guidanceRecurrenceRecorded,
  recordGuidanceRecurrence,
  type GuidanceOutcome,
} from '../../guidance-events.js';
import { loadRepoStackAnchors } from '../_repo-stack.js';
import { sanitizeGlobalArticle } from '../_global-kb-promote.js';
import {
  guidanceTargetStep,
  parsePromptDefects,
  type PromptDefect,
  type GuidanceTaskPin,
} from './_prompt-defect.js';

// Prompt-defect triage (plan lexical-jingling-dawn.md §2). Structurally a copy of
// 08e-insights-triage: scan this run's raw agent outputs for a markdown block the
// agents were invited to append, and let the user decide what to do with it. No CLI
// call of its own — everything it needs was already said during the run.
//
// The APPROVER IS THE HUMAN AT THIS FORM. There is deliberately no auto-generated
// "improved prompt" and no synthetic validation scenario: judging a rewritten prompt
// against a scenario the same model invented is intrinsic self-correction on a
// training set of size one, which degrades accuracy and costs more than the task it
// aims to improve. Nothing reaches a prompt without an explicit selection here.

/** Longest guidance string stored. Also applied at parse time; re-applied here
 *  because the global path rewrites the text (name scrubbing) after parsing. */
const MAX_GUIDANCE_CHARS = 400;

/** What this run can do with a candidate.
 *
 *  `new` is the only one the user decides: nothing is on record for it (or the only
 *  record is an archived item they turned off, which a fresh recurrence is worth
 *  re-asking about).
 *
 *  `active` is a defect that is ALREADY steering this step's prompt. It is not put to
 *  the user, and that is deliberate rather than a simplification: a multi-select whose
 *  UNCHECKED state deactivates existing guidance would wipe an approved set the moment
 *  anyone skipped the form -- and an auto-continued run submits exactly that empty
 *  default. The off-switch for an active item is the explicit Deactivate action on the
 *  repo tooling page, where it says what it does. Here the recurrence is only RECORDED,
 *  as a `guidance.recurred` event with the item's counter: a re-raise of an item that was in
 *  this task's prompt moves `re_raised_after_injection`, anything else bumps `occurrences`.
 *
 *  `display_only` is `task_description_defect`: it blames the USER's task text, which
 *  03b-business-requirements / 05-phase-0b5-spec-quality own. Shown so the signal is
 *  not lost, never stored -- appending a complaint about one task's wording to every
 *  later task's prompt is not a lesson about the step. */
export type GuidanceDisposition = 'new' | 'active' | 'display_only';

export interface GuidanceCandidate extends PromptDefect {
  /** The step whose prompt this would be appended to. */
  targetStep: string;
  /** Independent observations already on record for this fingerprint (0 = new).
   *  Repeated observation, NOT evidence that any guidance helped. */
  seen: number;
  disposition: GuidanceDisposition;
}

/** What the form shows for one active candidate. Display only: apply recomputes from the database. */
interface ActiveView {
  outcome: GuidanceOutcome;
  injectedTasks: number;
  reRaised: number;
}

interface GuidanceDetect {
  candidates: GuidanceCandidate[];
  /** Per active candidate, by fingerprint. Absent on detect output saved before it existed. */
  activeViews?: Record<string, ActiveView>;
  /** Source repo's project name, used to genericize a global item. */
  projectName: string | null;
  /** Stack facets stamped on a global item so it only reaches compatible repos. */
  stackFacets: Record<string, string[]>;
}

interface GuidanceApply {
  found: number;
  kept: number;
  globalKept: number;
  rejected: number;
  /** Already-active items this run observed again (recorded, not re-decided). */
  recurred: number;
  /** Stored rows recorded as re-raised after they were in this task's prompt. */
  reRaisedAfterInjection: number;
  /** Stored rows whose prompt carried them but whose injection record failed: no counter moved. */
  injectionUnrecorded: number;
  /** Stored rows recorded as seen again without having been in the prompt before the report. */
  observedNotInjected: number;
  /** Fingerprints written as `active`, for the step summary. */
  activated: string[];
}

/** Parse every CLI invocation this task made, from the four capture steps.
 *  Same query shape as 08e's collectInsights — the block rides on output that was
 *  already produced and stored, so this costs one SELECT and no tokens. */
async function collectDefects(ctx: StepContext, task: GuidanceTaskPin): Promise<PromptDefect[]> {
  const rows = await ctx.db
    .select({ stepId: schema.taskSteps.stepId, raw: schema.cliInvocations.rawOutput })
    .from(schema.cliInvocations)
    .innerJoin(schema.taskSteps, eq(schema.cliInvocations.taskStepId, schema.taskSteps.id))
    .where(
      and(
        eq(schema.cliInvocations.taskId, ctx.taskId),
        // Only a coarse marker filter: the case-insensitive parser still owns validity.
        ilike(schema.cliInvocations.rawOutput, '%PROMPT-DEFECT%'),
      ),
    );
  return parsePromptDefects(
    rows.map((r) => ({ stepId: r.stepId, raw: r.raw ?? '' })),
    task,
  );
}

interface ReportRef {
  invocationId: string;
  stepId: string;
  createdAt: Date;
}

/** The NEWEST invocation of this task whose output reports each fingerprint. Reads marker-bearing
 *  invocations, superseded ones included, exactly as `collectDefects` does. */
async function collectReports(
  ctx: StepContext,
  task: GuidanceTaskPin,
): Promise<Map<string, ReportRef>> {
  const rows = await ctx.db
    .select({
      id: schema.cliInvocations.id,
      createdAt: schema.cliInvocations.createdAt,
      stepId: schema.taskSteps.stepId,
      raw: schema.cliInvocations.rawOutput,
    })
    .from(schema.cliInvocations)
    .innerJoin(schema.taskSteps, eq(schema.cliInvocations.taskStepId, schema.taskSteps.id))
    .where(
      and(
        eq(schema.cliInvocations.taskId, ctx.taskId),
        // Only a coarse marker filter: the case-insensitive parser still owns validity.
        ilike(schema.cliInvocations.rawOutput, '%PROMPT-DEFECT%'),
      ),
    )
    // Order in SQL: JS Dates truncate microseconds and can choose an older report.
    .orderBy(desc(schema.cliInvocations.createdAt), desc(schema.cliInvocations.id));
  const newest = new Map<string, ReportRef>();
  for (const r of rows) {
    for (const d of parsePromptDefects([{ stepId: r.stepId, raw: r.raw ?? '' }], task)) {
      if (!newest.has(d.fingerprint))
        newest.set(d.fingerprint, { invocationId: r.id, stepId: r.stepId, createdAt: r.createdAt });
    }
  }
  return newest;
}

/** Active stored rows of one fingerprint this repo can see, in the order injection would show
 *  them (the repo's own first), so `[0]` is the row a task would have been shown. */
async function loadActiveRows(ctx: StepContext, repositoryId: string | null, fingerprint: string) {
  return ctx.db
    .select({
      id: schema.stepGuidance.id,
      stepId: schema.stepGuidance.stepId,
      injectedTasks: schema.stepGuidance.injectedTasks,
      reRaisedAfterInjection: schema.stepGuidance.reRaisedAfterInjection,
    })
    .from(schema.stepGuidance)
    .where(
      and(
        eq(schema.stepGuidance.fingerprint, fingerprint),
        eq(schema.stepGuidance.status, 'active'),
        sql`${schema.stepGuidance.sourceTaskId} IS DISTINCT FROM ${ctx.taskId}::uuid`,
        repositoryId
          ? sql`(${schema.stepGuidance.repositoryId} = ${repositoryId} OR ${schema.stepGuidance.repositoryId} IS NULL)`
          : sql`${schema.stepGuidance.repositoryId} IS NULL`,
      ),
    )
    .orderBy(
      desc(eq(schema.stepGuidance.scope, 'repo')),
      desc(schema.stepGuidance.occurrences),
      desc(schema.stepGuidance.updatedAt),
      schema.stepGuidance.id,
    );
}

async function buildActiveViews(
  ctx: StepContext,
  task: GuidanceTaskPin,
  repositoryId: string | null,
  candidates: GuidanceCandidate[],
): Promise<Record<string, ActiveView>> {
  const active = candidates.filter((c) => c.disposition === 'active');
  const views: Record<string, ActiveView> = {};
  if (active.length === 0) return views;
  const reports = await collectReports(ctx, task);
  for (const c of active) {
    const shown = (await loadActiveRows(ctx, repositoryId, c.fingerprint))[0];
    if (!shown) continue;
    const { outcome } = await classifyGuidanceRecurrence(
      ctx.db,
      ctx.taskId,
      shown.id,
      reports.get(c.fingerprint)?.invocationId ?? null,
    );
    // The re-raise this run is about to record is counted already, so the line reads the same
    // before apply and after it.
    const pending =
      outcome === 're_raised_after_injection' &&
      !(await guidanceRecurrenceRecorded(ctx.db, ctx.taskId, shown.id));
    views[c.fingerprint] = {
      outcome,
      injectedTasks: shown.injectedTasks,
      reRaised: shown.reRaisedAfterInjection + (pending ? 1 : 0),
    };
  }
  return views;
}

/** Existing rows for these fingerprints, restricted to the scopes this repo can see:
 *  its own repo-scoped rows and every global row. A row from ANOTHER repo must not
 *  suppress or inflate this repo's candidate. */
async function loadExisting(ctx: StepContext, repositoryId: string | null, fingerprints: string[]) {
  if (fingerprints.length === 0) return [];
  return ctx.db
    .select({
      fingerprint: schema.stepGuidance.fingerprint,
      status: schema.stepGuidance.status,
      occurrences: schema.stepGuidance.occurrences,
      independent: sql<boolean>`${schema.stepGuidance.sourceTaskId} IS DISTINCT FROM ${ctx.taskId}::uuid`,
      repositoryId: schema.stepGuidance.repositoryId,
    })
    .from(schema.stepGuidance)
    .where(
      and(
        inArray(schema.stepGuidance.fingerprint, fingerprints),
        repositoryId
          ? sql`(${schema.stepGuidance.repositoryId} = ${repositoryId} OR ${schema.stepGuidance.repositoryId} IS NULL)`
          : sql`${schema.stepGuidance.repositoryId} IS NULL`,
      ),
    );
}

async function loadRepositoryId(ctx: StepContext): Promise<string | null> {
  const task = await ctx.db.query.tasks.findFirst({
    where: eq(schema.tasks.id, ctx.taskId),
    columns: { repositoryId: true },
  });
  return task?.repositoryId ?? null;
}

/** One stored row as the candidate filter needs to see it. */
export interface ExistingGuidanceRow {
  fingerprint: string;
  status: string;
  occurrences: number;
}

/** Turn parsed defects into triage candidates: drop anything already declined, place
 *  each on its target step, and annotate how often it has been seen. Pure, so the
 *  tombstone rule is testable without a database.
 *
 *  A tombstone is FINAL. The user saw this exact complaint and declined it; re-offering
 *  it would make every later run on this repo re-litigate a settled decision, which is
 *  the failure mode that makes a triage form get ignored. */
export function filterCandidates(
  defects: PromptDefect[],
  existing: ExistingGuidanceRow[],
  task: GuidanceTaskPin,
): GuidanceCandidate[] {
  const out: GuidanceCandidate[] = [];
  for (const d of defects) {
    const rows = existing.filter((r) => r.fingerprint === d.fingerprint);
    if (rows.some((r) => r.status === 'rejected')) continue;
    const targetStep = guidanceTargetStep(d.sourceStep, task);
    if (!targetStep) continue;
    const disposition: GuidanceDisposition =
      d.cause === 'task_description_defect'
        ? 'display_only'
        : rows.some((r) => r.status === 'active')
          ? 'active'
          : 'new';
    out.push({
      ...d,
      targetStep,
      seen: Math.max(0, ...rows.map((r) => r.occurrences)),
      disposition,
    });
  }
  return out;
}

/** Candidates for this task: parsed, tombstone-filtered, occurrence-annotated. */
async function buildCandidates(ctx: StepContext): Promise<GuidanceCandidate[]> {
  const task = await loadRoleTaskPin(ctx.db, ctx.taskId);
  const defects = await collectDefects(ctx, task);
  if (defects.length === 0) return [];
  const repositoryId = await loadRepositoryId(ctx);
  const existing = await loadExisting(
    ctx,
    repositoryId,
    defects.map((d) => d.fingerprint),
  );
  // An item this task just approved is not a new observation when 11e is retried.
  // Retain own rows for tombstones/disposition, but require an independent active row.
  return filterCandidates(defects, existing, task).filter(
    (c) =>
      c.disposition !== 'active' ||
      existing.some(
        (r) => r.fingerprint === c.fingerprint && r.status === 'active' && r.independent,
      ),
  );
}

const CAUSE_LABEL: Record<StepGuidanceCause, string> = {
  prompt_ambiguity: 'ambiguous instruction',
  missing_context: 'missing context',
  task_description_defect: 'task description (not offered)',
};

// `satisfies` keeps detect/form/shouldRun non-optional for callers that drive the step directly.
export const promptGuidanceStep = {
  metadata: {
    id: '11e-prompt-guidance',
    workflowType: 'workflow',
    // 11.5 (the plan's number) belongs to 11b-kb-commit; 11.4/11.7 are 11d/11c. 11.8
    // puts triage at the end of the learning phase, before the 11a push gate (12).
    index: 11.8,
    title: 'Prompt guidance triage',
    description:
      'Instruction defects agents named during this run; you pick which become permanent step guidance.',
    requiresCli: false,
    cliRoles: undefined,
  },

  async shouldRun(ctx: StepContext): Promise<boolean> {
    // The switch first: a disabled install must not pay for the scan, and a repo that
    // opted out must never be shown a form whose approvals would never be injected.
    if (!(await isStepGuidanceEnabled(ctx.db, ctx.taskId))) return false;
    // A candidate the USER decides, or an active one whose recurrence apply records. A run
    // with only active candidates gets an auto-submitted info form, so it never parks;
    // task-description complaints alone still have nothing to record or ask.
    return (await buildCandidates(ctx)).some(
      (c) => c.disposition === 'new' || c.disposition === 'active',
    );
  },

  async detect(ctx: StepContext): Promise<GuidanceDetect> {
    const repositoryId = await loadRepositoryId(ctx);
    const stack = repositoryId ? await loadRepoStackAnchors(ctx.db, repositoryId) : null;
    // Stack IDENTITY only (framework + major + language). Deliberately not the full
    // project facet set: `packages` lists every detected dependency and would pin a
    // wording lesson to a dependency list it has nothing to do with, and a datastore
    // major has no bearing on how an instruction reads. An unconstrained dimension is
    // universal under facetsMatchProject, which is the intended default here.
    const stackFacets: Record<string, string[]> = {};
    if (stack?.anchors.framework) stackFacets.framework = [stack.anchors.framework];
    if (stack?.anchors.frameworkMajor) {
      stackFacets.frameworkMajor = [stack.anchors.frameworkMajor];
    }
    if (stack?.language) stackFacets.language = [stack.language];
    const candidates = await buildCandidates(ctx);
    const activeViews = candidates.some((c) => c.disposition === 'active')
      ? await buildActiveViews(
          ctx,
          await loadRoleTaskPin(ctx.db, ctx.taskId),
          repositoryId,
          candidates,
        )
      : {};
    return {
      candidates,
      activeViews,
      projectName: stack?.projectName ?? null,
      stackFacets,
    };
  },

  form(_ctx, detected): FormSchema {
    const activeLine = (c: GuidanceCandidate): string => {
      const v = detected.activeViews?.[c.fingerprint];
      if (!v) return `  - ${c.guidance}`;
      const outcome =
        v.outcome === 're_raised_after_injection'
          ? 're-raised after it was in this task’s prompt'
          : v.outcome === 'injection_unrecorded'
            ? 'seen again, but whether it was in this task’s prompt was not recorded'
            : 'seen again, but it was not in this task’s prompt before the report';
      const tasks = `${v.injectedTasks} ${v.injectedTasks === 1 ? 'task' : 'tasks'}`;
      const counts =
        v.injectedTasks === 0 && v.reRaised === 0
          ? ''
          : `; applied in ${tasks}, re-raised in ${v.reRaised} of them`;
      return `  - ${c.guidance} (${outcome}${counts})`;
    };
    const offerable = detected.candidates.filter((c) => c.disposition === 'new');
    const active = detected.candidates.filter((c) => c.disposition === 'active');
    const display = detected.candidates.filter((c) => c.disposition === 'display_only');
    const option = (c: GuidanceCandidate) => ({
      value: c.id,
      label: `${c.guidance}${c.seen > 0 ? ` (seen ${c.seen}x before)` : ''}`,
      description: [`${CAUSE_LABEL[c.cause]} — reported by ${c.sourceStep}`, c.evidence]
        .filter(Boolean)
        .join(' · '),
      group: c.targetStep,
    });
    if (offerable.length === 0) {
      // Nothing for the user to decide: auto-submit so the recurrence is recorded without a pause.
      return {
        title: 'Prompt guidance triage',
        description: 'Existing guidance recurred; there is nothing to decide.',
        infoSections: [
          {
            title: 'Guidance recurrence',
            defaultOpen: true,
            body: [
              `${active.length} item(s) recurred that are ALREADY applied to this step; nothing to ` +
                'decide, and their recurrence will be recorded. A re-raise count means the problem ' +
                'recurred, not that the guidance works. Turn one off on the repository tooling page:\n' +
                active.map(activeLine).join('\n'),
              display.length > 0
                ? `\n${display.length} further item(s) blame the task description rather than Haive’s prompt; ` +
                  'they are listed below for information only and are not stored:\n' +
                  display.map((c) => `  - ${c.guidance}`).join('\n')
                : '',
            ]
              .filter(Boolean)
              .join('\n'),
          },
        ],
        fields: [],
        submitLabel: 'Continue',
        autoSubmit: true,
      };
    }
    return {
      title: 'Prompt guidance triage',
      description: [
        `Agents named ${offerable.length} instruction defect(s) during this run — cases where the`,
        'wording they were given, not the code, caused a round to be sent back.',
        'Anything you keep is APPENDED to that step’s prompt on future runs; anything you leave',
        'unchecked is remembered as declined and never offered again.',
        'Nothing here has been shown to improve results — a repeat count means the problem',
        'recurred, not that the guidance works.',
        active.length > 0
          ? `\n${active.length} item(s) recurred that are ALREADY applied to this step; nothing to ` +
            'decide, and their repeat count will be recorded. Turn one off on the repository ' +
            'tooling page:\n' +
            active.map(activeLine).join('\n')
          : '',
        display.length > 0
          ? `\n${display.length} further item(s) blame the task description rather than Haive’s prompt; ` +
            'they are listed below for information only and are not stored:\n' +
            display.map((c) => `  - ${c.guidance}`).join('\n')
          : '',
      ]
        .filter(Boolean)
        .join('\n'),
      fields: [
        {
          type: 'multi-select',
          id: 'keep',
          label: 'Keep as guidance for this repository',
          options: offerable.map(option),
          defaults: [],
        },
        {
          type: 'multi-select',
          id: 'global',
          label: 'Also apply to every repository on this stack',
          description:
            'A subset of the above. The project name is scrubbed from the text, but a global item ' +
            'still carries wording authored about this repo — pick only what is genuinely general.',
          options: offerable.map(option),
          defaults: [],
        },
      ],
      submitLabel: 'Save guidance',
    };
  },

  async apply(ctx, args): Promise<GuidanceApply> {
    const d = args.detected;
    const values = args.formValues as { keep?: string[]; global?: string[] };
    const keep = new Set(Array.isArray(values.keep) ? values.keep : []);
    const globalIds = new Set(Array.isArray(values.global) ? values.global : []);
    const repositoryId = await loadRepositoryId(ctx);

    const activated: string[] = [];
    let kept = 0;
    let globalKept = 0;
    let rejected = 0;
    let recurred = 0;
    let reRaisedAfterInjection = 0;
    let injectionUnrecorded = 0;
    let observedNotInjected = 0;
    const reports = d.candidates.some((c) => c.disposition === 'active')
      ? await collectReports(ctx, await loadRoleTaskPin(ctx.db, ctx.taskId))
      : new Map<string, ReportRef>();

    for (const c of d.candidates) {
      // Display-only class: the task text is 03b/05's business, not this table's.
      if (c.disposition === 'display_only') continue;

      // Already steering this step. Record the recurrence per stored row and move on -- the user
      // was not asked about it, so neither a keep nor a tombstone can be read from the form. The
      // outcome is recomputed from the database, never read from the cached detect output; the
      // counts take the outcome the record holds, which on a retry is the one first recorded.
      if (c.disposition === 'active') {
        const report = reports.get(c.fingerprint);
        const rows = (await loadActiveRows(ctx, repositoryId, c.fingerprint)).sort((a, b) =>
          a.id < b.id ? -1 : a.id > b.id ? 1 : 0,
        );
        for (const row of rows) {
          const classification = await classifyGuidanceRecurrence(
            ctx.db,
            ctx.taskId,
            row.id,
            report?.invocationId ?? null,
          );
          const outcome = await recordGuidanceRecurrence(ctx.db, {
            taskId: ctx.taskId,
            taskStepId: ctx.taskStepId,
            item: { id: row.id, stepId: row.stepId },
            classification,
            reportedBy: report?.stepId ?? c.sourceStep,
            attempt: { round: ctx.round ?? 0, generation: ctx.rerunGeneration ?? 0 },
          });
          if (outcome === 're_raised_after_injection') reRaisedAfterInjection += 1;
          else if (outcome === 'injection_unrecorded') injectionUnrecorded += 1;
          else observedNotInjected += 1;
        }
        recurred += 1;
        continue;
      }

      // A `global` tick implies keeping the item — the second multi-select is a
      // subset of the first, and a user who ticked only the global box plainly meant
      // to keep it. Treating that as "declined" would write a tombstone for something
      // they just asked for.
      const wantGlobal = globalIds.has(c.id);
      const wantKeep = keep.has(c.id) || wantGlobal;

      if (!wantKeep) {
        // Tombstone. Recorded at repo scope (or global when the task has no repo) so a
        // later run on THIS repo never re-offers it; another repo may still be asked.
        await ctx.db
          .insert(schema.stepGuidance)
          .values({
            stepId: c.targetStep,
            scope: repositoryId ? 'repo' : 'global',
            repositoryId,
            facets: {},
            cause: c.cause,
            guidance: c.guidance,
            status: 'rejected',
            fingerprint: c.fingerprint,
            occurrences: 1,
            sourceTaskId: ctx.taskId,
            sourceStepId: c.sourceStep,
          })
          .onConflictDoNothing();
        rejected += 1;
        continue;
      }

      const scope = wantGlobal ? ('global' as const) : ('repo' as const);
      // Global text is genericized with the same pure scrubber promoted KB articles
      // use — it drops the project name and its package scope for an obvious
      // rename-me placeholder. Mitigation, not elimination: the real control is that
      // a human ticked this box for this line.
      const guidance = wantGlobal
        ? sanitizeGlobalArticle({
            title: 'guidance',
            body: c.guidance,
            projectName: d.projectName,
            facets: d.stackFacets,
          })
            .body.trim()
            .slice(0, MAX_GUIDANCE_CHARS)
        : c.guidance;
      if (!guidance) continue;

      await ctx.db
        .insert(schema.stepGuidance)
        .values({
          stepId: c.targetStep,
          scope,
          repositoryId: wantGlobal ? null : repositoryId,
          facets: wantGlobal ? d.stackFacets : {},
          cause: c.cause,
          guidance,
          status: 'active',
          fingerprint: c.fingerprint,
          occurrences: 1,
          sourceTaskId: ctx.taskId,
          sourceStepId: c.sourceStep,
        })
        .onConflictDoUpdate({
          target: wantGlobal
            ? [schema.stepGuidance.stepId, schema.stepGuidance.fingerprint]
            : [
                schema.stepGuidance.stepId,
                schema.stepGuidance.repositoryId,
                schema.stepGuidance.fingerprint,
              ],
          // Both unique indexes are PARTIAL, so the conflict target has to name the same
          // predicate or Postgres cannot pick the index (42P10).
          targetWhere: wantGlobal
            ? sql`${schema.stepGuidance.repositoryId} IS NULL`
            : sql`${schema.stepGuidance.repositoryId} IS NOT NULL`,
          set: {
            occurrences: sql`${schema.stepGuidance.occurrences} + 1`,
            // An item the user archived by hand and then re-approved here is active
            // again — the second approval is the newer statement.
            status: 'active',
            updatedAt: new Date(),
          },
        });
      activated.push(c.fingerprint);
      kept += 1;
      if (wantGlobal) globalKept += 1;
    }

    ctx.logger.info(
      {
        found: d.candidates.length,
        kept,
        globalKept,
        rejected,
        recurred,
        reRaisedAfterInjection,
        injectionUnrecorded,
        observedNotInjected,
      },
      'prompt guidance triage complete',
    );
    return {
      found: d.candidates.length,
      kept,
      globalKept,
      rejected,
      recurred,
      reRaisedAfterInjection,
      injectionUnrecorded,
      observedNotInjected,
      activated,
    };
  },
} satisfies StepDefinition<GuidanceDetect, GuidanceApply>;

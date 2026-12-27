import { neutralisePersonaMarkers } from '@haive/shared/step/prompts';
import { and, desc, eq, or } from 'drizzle-orm';
import type { Database } from '@haive/database';
import { schema } from '@haive/database';
import { CONFIG_KEYS, configService, logger } from '@haive/shared';
import { resolveTaskFacets } from '@haive/shared/global-kb';
import { omissionCount } from './omission-count.js';
import {
  recordGuidanceInjection,
  recordGuidanceInjectionMiss,
  type GuidanceDispatch,
} from './guidance-events.js';
import { loadHistoricalFixTargetStepId } from './fix-consumer.js';
import { facetsMatchProject } from './steps/_global-kb-digest.js';

const log = logger.child({ module: 'guidance-context' });

/** Marker opening the appended block. A literal delimiter, not a parsed contract —
 *  nothing reads it back; it exists so a human reading a recorded prompt can tell
 *  learned guidance from the step's own text. */
const GUIDANCE_MARKER = '## Learned guidance for this step';

/** Items appended to one prompt. Deliberately small: this is a nudge list a model
 *  reads before starting, not a knowledge base — past a handful the marginal item
 *  dilutes the ones that matter and the block starts competing with the spec. */
const MAX_ITEMS = 5;

/** Hard ceiling on the block. Enforced on top of MAX_ITEMS because item LENGTH is
 *  user-approved free text: five 400-char items would otherwise be 2 KB of prompt
 *  on every dispatch of that step, forever. */
const MAX_CHARS = 1500;

/** Rows scanned before facet filtering. Global items are filtered in JS (see below),
 *  so the fetch has to be bounded by something; ordered as the block is, this
 *  repository's own first, so what an overflowing corpus drops is the least-observed. */
const SCAN_LIMIT = 100;

/** Haive's note ABOUT the block, appended as its last line.
 *
 *  No `- ` bullet, for the reason the ledger gives: every bullet in this block is one whole
 *  lesson, and wearing the entry marker would make that false. It names what SURVIVES rather
 *  than what went, because the order is the selection rule — repo-scoped first, then by
 *  occurrences and recency — so "the ones you are not seeing rank below these" is the useful
 *  half. `atLeast` is for a FETCH that filled `SCAN_LIMIT`: the count is then a floor on what this
 *  block dropped, not the size of the corpus. Keyed on the fetched rows and NOT on the eligible
 *  ones, because facet matching happens after the limit — 100 rows of which 6 survive it is still
 *  a saturated scan, and claiming an exact count there would be this function's own defect in
 *  miniature. A saturated scan speaks even when it dropped nothing it
 *  read, since the rows past the limit were never read; null means there is nothing to say. */
export function guidanceOmissionNotice(omitted: number, atLeast: boolean): string | null {
  const count = omissionCount(omitted, atLeast);
  if (count === null) return null;
  const plural = omitted === 1 ? '' : 's';
  return `(${count} more approved lesson${plural} not shown — the repository's own and the most-observed are kept)`;
}

/** The gate's answer plus the repository it resolved, so a caller that needs both does
 *  not repeat the task lookup. `repositoryId` is null for a task with no repository and
 *  is meaningless when `enabled` is false. */
interface GuidanceGate {
  enabled: boolean;
  repositoryId: string | null;
}

/** Is learned step guidance active for this task — globally AND for its repository?
 *
 *  One gate for all three halves of the feature (capture, triage, injection) so they
 *  cannot disagree: a repo that opted out must not be asked for defects it will never
 *  be shown, nor shown a triage form whose approvals would never be injected.
 *
 *  Best-effort like every other reader on the dispatch path: a config or DB failure
 *  answers false, which is the pre-feature behaviour. */
async function resolveGate(db: Database, taskId: string): Promise<GuidanceGate> {
  const off: GuidanceGate = { enabled: false, repositoryId: null };
  try {
    if (!(await configService.getBoolean(CONFIG_KEYS.STEP_GUIDANCE_ENABLED, false))) return off;
    const task = await db.query.tasks.findFirst({
      where: eq(schema.tasks.id, taskId),
      columns: { repositoryId: true },
    });
    // A task with no repository has nothing to scope guidance to and mounts no repo
    // tree; there is no per-repo switch to consult, so the global one decides.
    if (!task?.repositoryId) return { enabled: true, repositoryId: null };
    const repo = await db.query.repositories.findFirst({
      where: eq(schema.repositories.id, task.repositoryId),
      columns: { stepGuidanceEnabled: true },
    });
    return { enabled: repo?.stepGuidanceEnabled ?? false, repositoryId: task.repositoryId };
  } catch (err) {
    log.warn({ err, taskId }, 'step-guidance gate unreadable; treating as disabled');
    return off;
  }
}

export async function isStepGuidanceEnabled(db: Database, taskId: string): Promise<boolean> {
  return (await resolveGate(db, taskId)).enabled;
}

/**
 * One per prompt. The dispatcher needs the augmented prompt to choose a provider, so capture
 * the shown set here and record it with the resolved provider before inserting the invocation.
 */
export interface PendingGuidance extends GuidanceDispatch {
  record?: (cli: string | null) => Promise<void>;
}

// A built prompt counts even if planning throws. On scope exit flush only a still-pending
// record, without guessing a CLI from the preference. Normal dispatch consumes it first.
export function pendingGuidance(dispatch: GuidanceDispatch): PendingGuidance & AsyncDisposable {
  return {
    ...dispatch,
    async [Symbol.asyncDispose]() {
      await this.record?.(null);
    },
  };
}

/** Append this task's approved guidance for `stepId` to a built prompt.
 *
 *  APPEND ONLY, by design. A DB row must never replace buildPrompt output:
 *  `adaptPromptForCliCapabilities` (dispatcher.ts) runs over the built prompt doing
 *  exact-string swaps on canonical retrieval fragments and resolving
 *  `[[HAIVE_AGENT_DEFINITION:...]]` markers, so an overridden prompt would silently
 *  hand codex/gemini LSP-referencing text and agent-file paths they cannot use.
 *  Appending also makes the rollback exact — with the switch off, every prompt is
 *  byte-identical to a pre-feature run.
 *
 *  Shaped like terseness-context.ts, and best-effort for the same reason: guidance
 *  is an optional nudge, so a config blip, an unmigrated database, or a transient
 *  query failure returns the input string UNCHANGED rather than failing the step.
 *
 *  COVERAGE: called with the executing step's id from the step-runner's `llm` dispatch (including
 *  a pinned module fix target on its normal and fix passes) and from each agent-mining fan-out
 *  agent. DAG coder prompts go through `augmentDagCoderPromptWithLearnedGuidance`, which keys on
 *  the task's fix target.
 *
 *  When items are shown, `pending.record` writes the injection independently of the prompt. */
export async function augmentPromptWithLearnedGuidance(
  db: Database,
  taskId: string,
  stepId: string,
  prompt: string,
  pending?: PendingGuidance,
  resolvedGate?: GuidanceGate,
): Promise<string> {
  try {
    const gate = resolvedGate ?? (await resolveGate(db, taskId));
    if (!gate.enabled) return prompt;

    // Scoped and ordered here rather than after the limit, or another repository's lessons and
    // higher-ranked global ones could fill the scan and leave this repository's own unread.
    const scopes = gate.repositoryId
      ? or(
          eq(schema.stepGuidance.scope, 'global'),
          and(
            eq(schema.stepGuidance.scope, 'repo'),
            eq(schema.stepGuidance.repositoryId, gate.repositoryId),
          ),
        )
      : eq(schema.stepGuidance.scope, 'global');
    const rows = await db
      .select({
        id: schema.stepGuidance.id,
        scope: schema.stepGuidance.scope,
        repositoryId: schema.stepGuidance.repositoryId,
        facets: schema.stepGuidance.facets,
        guidance: schema.stepGuidance.guidance,
      })
      .from(schema.stepGuidance)
      .where(
        and(
          eq(schema.stepGuidance.stepId, stepId),
          eq(schema.stepGuidance.status, 'active'),
          scopes,
        ),
      )
      .orderBy(
        desc(eq(schema.stepGuidance.scope, 'repo')),
        desc(schema.stepGuidance.occurrences),
        desc(schema.stepGuidance.updatedAt),
      )
      .limit(SCAN_LIMIT);
    if (rows.length === 0) return prompt;

    const repoRows = rows.filter(
      (r) => r.scope === 'repo' && !!gate.repositoryId && r.repositoryId === gate.repositoryId,
    );
    const globalCandidates = rows.filter((r) => r.scope === 'global');

    // Facet matching is an in-JS filter over the bounded fetch above, exactly as the
    // global-KB digest does it — and via the SAME predicate, so guidance scoping
    // cannot drift from what retrieval scopes on. facetsMatchProject treats a
    // dimension an item does not constrain as universal, so an item stored with no
    // facets applies to every stack; that is the global KB's rule, not an accident.
    let globalRows: typeof globalCandidates = [];
    if (globalCandidates.length > 0) {
      const projectFacets = await resolveTaskFacets(db, taskId);
      globalRows = globalCandidates.filter((r) => facetsMatchProject(r.facets, projectFacets));
    }

    // Repo-scoped first: it was approved about THIS codebase, so when the char cap
    // truncates, the item that survives is the more specific one.
    const eligible = [...repoRows, ...globalRows];
    const lines: string[] = [];
    const shownIds: string[] = [];
    let used = 0;
    for (const r of eligible.slice(0, MAX_ITEMS)) {
      const line = `- ${r.guidance}`;
      if (used + line.length + 1 > MAX_CHARS) break;
      lines.push(line);
      shownIds.push(r.id);
      used += line.length + 1;
    }

    // Both caps used to drop in silence, so a sixth approved lesson — or one that pushed the
    // block past MAX_CHARS — was simply absent and the list read as complete. That is the one
    // thing AGENTS.md forbids of a bounded block: a truncated fact reads as a whole one. Stated
    // the way the task ledger and `loadPriorFixContext` state theirs, and LOGGED as well, so a
    // corpus that keeps overflowing is visible without reading a prompt.
    const omitted = eligible.length - lines.length;
    const scanSaturated = rows.length >= SCAN_LIMIT;
    const notice = guidanceOmissionNotice(omitted, scanSaturated);
    if (notice) {
      log.info(
        { taskId, stepId, omitted, shown: lines.length, scanSaturated },
        'learned guidance incomplete; items not shown',
      );
    }
    // Nothing shown leaves no list an agent could take for the whole one, so the prompt stays as built.
    if (lines.length === 0) return prompt;

    const augmented =
      prompt +
      '\n\n' +
      GUIDANCE_MARKER +
      '\n' +
      'Lessons a human approved after earlier runs of this step went wrong. Follow them.\n' +
      neutralisePersonaMarkers(lines.join('\n')) +
      (notice ? `\n${notice}` : '');

    if (pending) {
      const { taskStepId, round, rerunGeneration } = pending;
      const dispatch = { taskStepId, round, rerunGeneration };
      const omittedIds = eligible.slice(lines.length).map((r) => r.id);
      // Use a separate try/catch because a measurement must never change the prompt or fail a dispatch.
      pending.record = async (cli) => {
        delete pending.record;
        try {
          await recordGuidanceInjection(db, {
            taskId,
            stepId,
            dispatch,
            cli,
            shown: shownIds,
            omitted: omittedIds,
          });
        } catch (err) {
          log.warn(
            { err, taskId, stepId },
            'learned guidance injection record failed; prompt unchanged',
          );
          // The prompt carried the items, so leave a durable miss for 11e; its own failure only logs.
          try {
            await recordGuidanceInjectionMiss(db, { taskId, stepId, dispatch, shown: shownIds });
          } catch (missErr) {
            log.warn(
              { err: missErr, taskId, stepId },
              'learned guidance injection miss record failed',
            );
          }
        }
      };
    }
    return augmented;
  } catch (err) {
    log.warn({ err, taskId, stepId }, 'learned guidance lookup failed; prompt left unchanged');
    return prompt;
  }
}

/** Learned guidance for a DAG coder prompt. Lessons are approved against the task's fix target
 *  (07 owns the fix rounds; `06c-dag-execute` only builds round 0), so that is the key, not the
 *  DAG step's own id. The gate is read first: a disabled task makes no fix-target read. */
export async function augmentDagCoderPromptWithLearnedGuidance(
  db: Database,
  taskId: string,
  prompt: string,
  pending: PendingGuidance,
): Promise<string> {
  try {
    const gate = await resolveGate(db, taskId);
    if (!gate.enabled) return prompt;
    const stepId = await loadHistoricalFixTargetStepId(db, taskId);
    return await augmentPromptWithLearnedGuidance(db, taskId, stepId, prompt, pending, gate);
  } catch (err) {
    log.warn({ err, taskId }, 'learned guidance lookup failed; DAG coder prompt left unchanged');
    return prompt;
  }
}

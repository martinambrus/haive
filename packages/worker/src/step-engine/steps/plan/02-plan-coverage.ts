import { safeErrorMessage } from '@haive/shared/logger';
import { createHash } from 'node:crypto';
import { readTextNoFollow } from '@haive/shared/fs-safe';
import { and, eq } from 'drizzle-orm';
import { LATE_LOCK_WAIT_MS, schema } from '@haive/database';
import type { FormSchema, FormValues } from '@haive/shared';
import { PlanPatchError, loadPlanSkeletons } from '@haive/shared/plan';
import type { PlanNodeSkeleton } from '@haive/shared/plan';
import type { AgentMiningResult, StepContext, StepDefinition } from '../../step-definition.js';
import { MiningWaveError, ReopenStepFormError } from '../../step-definition.js';
import { shouldRetryMiningTerminalFailure } from '../../mining-failure.js';
import { writePlanMirror } from '../../../plan/mirror.js';
import {
  APPLY_FAILURE_PREFIX,
  PARTIAL_APPLY_PREFIX,
  partialApplyNote,
  PLAN_AGENT_TIMEOUT_MS,
  breadthCap,
  buildExpandPrompt,
  computeFrontier,
  depthBudget,
  planAgentCapabilities,
  type PlanBuildApply,
  type PlanBuildDetect,
  withLiveInputs,
  withMinedStatus,
} from './01-plan-build.js';
import {
  PLAN_PATCH_CONTRACT,
  applyAgentPatch,
  applyAgentPatchOnce,
  retryUnversionedPlanConflict,
  hasCallerPlanVersion,
  parsePlanPatch,
} from './_plan-prompt.js';
import {
  findCoverageGaps,
  findStructuralGaps,
  latestExpansionAttempts,
  parseDocSections,
  type CoverageCandidate,
  type DocSection,
  type StructuralGap,
} from './plan-coverage-scan.js';
import {
  currentPlanInputs,
  loadLiveAttachments,
  loadPlanInputsOutput,
  stillAttachedInput,
  type PlanInputsApply,
} from './00-plan-inputs.js';
import { classifyPlanInput, uploadsInputRel } from './_plan-inputs.js';
import { buildPlanExpansionContext } from './_plan-expansion-context.js';
import { assertPlanPatchWithinBreadth } from './_plan-breadth.js';
import { renderBoundedPlanIndex } from './_plan-index.js';
import { recordCodeLinksDropped } from './_plan-events.js';
import { ensureSemanticExpansionResolution } from './_plan-semantic-stop.js';
import { REPO_IS_DATA_AUTHORING_LINES, safeTitle } from '../_untrusted-repo.js';
import { ownsClarifiedOutline } from './_plan-clarify-owner.js';

/**
 * What the build did not cover, repaired to a semantic fixed point.
 *
 * Runs after 01-plan-build. Ordinary component leaves are assessed automatically:
 * each assessor must either mark the exact existing node taskable or add a real
 * decomposition. Those persisted states are the fixed point, so retries do not
 * grow already-finished branches. People are asked only about recorded terminal
 * losses, heuristic document gaps, or an unusually large automatic-pass budget.
 *
 * Detection is deterministic, and its PRIMARY signal is structural rather than
 * textual. That is not a shortcut — it is what the evidence says. A term-coverage
 * scan cannot see this class of defect: when a build left a component with zero
 * children, that component's own title and body still named its subject, so every
 * word of the matching document section was present. MEASURED further: removing
 * a 92-node component from a 791-node plan changed a term scan's verdict not at
 * all, because the remaining nodes still mention those words somewhere. Tree
 * shape and the build's own recorded losses are what actually detect it.
 */

interface CoverageDetect {
  repositoryId: string | null;
  structural: StructuralGap[];
  sections: CoverageCandidate[];
  /** Section bodies, so a confirmed gap can be handed to an agent as a brief. */
  sectionBodies: Record<string, string>;
  nodeCount: number;
  /** The inputs the section gaps came from, original filenames. Plural because a
   *  plan can be built from several documents at once; empty for a from_repo
   *  build, which has no written authority to check against. */
  docNames: string[];
  /** Images were attached. They contribute no sections, so a clean term scan must
   *  not be read as covering them. */
  hasVisualInputs: boolean;
  /** The builder's original controls are reused by continuation agents so a
   *  retry of step 2 keeps the same requested depth and breadth. */
  buildDetect: PlanBuildDetect | null;
  buildFormValues: FormValues;
  buildStopped: PlanBuildApply['stopped'] | null;
  /** Live, unresolved component leaves above the requested depth. Unlike the
   *  builder's output snapshot, this is recomputed after every bounded batch. */
  frontierRemaining: number;
  frontierPreview: string[];
  /** Agent ids carry this number, separating bounded automatic passes while
   *  retaining their rows as durable accounting and failure history. */
  continuationBatch: number;
  /** Highest manual repair attempt per gap, so a re-offered gap is dispatched
   *  under a fresh agent id instead of colliding with the row that failed it. */
  manualRounds: Record<string, number>;
  /** The preceding automatic pass reached its model-work safety budget. A new
   *  pass needs one explicit user approval; ordinary waves do not. */
  automaticLimitReached: boolean;
  /** Uncovered sections found before the display cap. Optional: a step parked
   *  before this field existed replays a detect payload without it. */
  sectionsTotal?: number;
}

interface CoverageApply {
  checked: number;
  structural: number;
  sections: number;
  dispatched: number;
  frontierRemaining: number;
  decision: 'clean' | 'accepted' | 'redecomposed' | 'continued';
}

type MiningRow = {
  agentId: string;
  status: 'pending' | 'running' | 'done' | 'failed';
  errorMessage: string | null;
  createdAt?: Date | null;
};

type MiningRowWithInvocation = MiningRow & {
  invocationExitCode: number | null;
  invocationEndedAt: Date | null;
  invocationErrorMessage: string | null;
};

/** Semantic convergence runs unattended in modest waves. The larger pass cap
 *  is a runaway guard, not a cadence at which the user must keep clicking. */
const CONTINUATION_AGENTS_PER_WAVE = 12;
export const AUTO_CONVERGENCE_AGENTS_PER_PASS = 240;

/** Uncovered document sections shown at once. Each one carries its body into the
 *  persisted detect payload and becomes a checkbox a person has to read, so an
 *  attached folder of specifications must not turn the gate into a thousand of
 *  them. The cap is stated in the gate copy and the rest surface on a re-run. */
const COVERAGE_SECTION_LIMIT = 60;
/** What a section repair may spend on the plan index. The budget the prompt has
 *  always had; the depth ladder is what now buys breadth inside it, because
 *  choosing a parent needs to see the whole tree's shape rather than the first
 *  few hundred nodes of it. */
const COVERAGE_PLAN_INDEX_MAX_CHARS = 60_000;
const UUID_SOURCE = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
const CONTINUATION_AGENT_RE = new RegExp(`^plan-continue-b(\\d+)-(${UUID_SOURCE})-p(\\d+)$`, 'i');

export function continuationAgentId(batch: number, nodeId: string, wave: number): string {
  return `plan-continue-b${batch}-${nodeId}-p${wave}`;
}

export function continuationDispatchCount(frontierCount: number, agentsUsed: number): number {
  return Math.max(
    0,
    Math.min(
      CONTINUATION_AGENTS_PER_WAVE,
      frontierCount,
      AUTO_CONVERGENCE_AGENTS_PER_PASS - agentsUsed,
    ),
  );
}

function continuationState(rows: Pick<MiningRow, 'agentId'>[]): {
  maxBatch: number;
  wavesByBatch: Map<number, number>;
  agentsByBatch: Map<number, number>;
} {
  const wavesByBatch = new Map<number, number>();
  const agentsByBatch = new Map<number, number>();
  let maxBatch = 0;
  for (const row of rows) {
    const match = CONTINUATION_AGENT_RE.exec(row.agentId);
    if (!match) continue;
    const batch = Number(match[1]);
    const wave = Number(match[3]);
    maxBatch = Math.max(maxBatch, batch);
    wavesByBatch.set(batch, Math.max(wavesByBatch.get(batch) ?? 0, wave));
    agentsByBatch.set(batch, (agentsByBatch.get(batch) ?? 0) + 1);
  }
  return { maxBatch, wavesByBatch, agentsByBatch };
}

/**
 * Expansion failures are recovery work, not semantic-review work. Keeping their
 * focus nodes out of the automatic frontier prevents a failed provider or a
 * rejected patch from being retried forever while deterministic gap detection
 * presents the loss to the user. Clean legacy empty replies are deliberately
 * absent from this set: because they persisted neither children nor `taskable`,
 * they need one pass under the new explicit semantic-stop contract.
 */
export function unresolvedExpansionNodeIds(rows: MiningRow[]): Set<string> {
  const unresolved = new Set<string>();
  for (const [nodeId, row] of latestExpansionAttempts(rows)) {
    if (row.status === 'done' && !row.errorMessage) continue;
    unresolved.add(nodeId);
  }
  return unresolved;
}

/** One line per gap in the gate's list, and the value the multi-select stores. */
const structuralKey = (g: StructuralGap): string => `node:${g.nodeId}`;
/** The key every section had before sections carried their row. */
const nameSectionKey = (c: CoverageCandidate): string => `doc:${c.source}:${c.line}`;
/** Scoped by SOURCE as well as line: two documents' line 12 are two different
 *  gaps, and a key that conflated them would mark the second handled the moment
 *  the first was. By the attachment ROW when the section has one: a document
 *  deleted and re-uploaded under the same name is a different document, and a
 *  repair of the deleted one's line 12 does not answer for the new one's. The row
 *  replaces the name rather than joining it, since the agent id this becomes is
 *  128 characters at most and an attachment path can run to 400. */
const sectionKey = (c: CoverageCandidate): string =>
  c.sourceId ? `doc:${c.sourceId}:${c.line}` : nameSectionKey(c);

/**
 * The picked items less any section whose document is no longer attached. A section is sent WITH
 * its body, which detect copied out when it drafted this gate, so a document deleted while the gate
 * waited would otherwise still reach an agent. The document is the ROW the section was read from,
 * so one deleted and re-uploaded under the same name is gone too, even once the replacement has
 * been recorded under that name. A gate drafted before sections carried their row falls back to the
 * row `00-plan-inputs` recorded under the name. The attachments are read only when a section was
 * picked, and a lookup that fails keeps every item, which is what happened before this existed.
 */
async function dropDeletedSources(
  ctx: StepContext,
  sections: CoverageCandidate[],
  picked: string[],
): Promise<string[]> {
  const pickedSections = sections.filter((c) => picked.includes(sectionKey(c)));
  if (pickedSections.length === 0) return picked;
  const [live, prepared] = await Promise.all([loadLiveAttachments(ctx), loadPlanInputsOutput(ctx)]);
  if (live === null) return picked;
  const recorded = new Map((prepared?.inputs ?? []).map((i) => [i.filename, i]));
  const gone = new Set(
    pickedSections
      .filter(
        (c) =>
          !stillAttachedInput(
            c.sourceId
              ? { id: c.sourceId, filename: c.source }
              : (recorded.get(c.source) ?? { filename: c.source }),
            live,
          ),
      )
      .map(sectionKey),
  );
  if (gone.size === 0) return picked;
  ctx.logger.info({ dropped: [...gone] }, 'coverage: skipping gaps from deleted documents');
  return picked.filter((key) => !gone.has(key));
}
const rawSectionAgentId = (key: string): string => `cover-${key.replace(/\W+/g, '-')}`;
/** One derivation, used by both the dispatcher and the already-handled filter —
 *  two spellings of this would silently stop matching. */
export const sectionAgentId = (key: string): string => {
  const raw = rawSectionAgentId(key);
  // `agent_id` is 128 characters with the `-r<round>` suffix, and an attachment path can run to 400.
  return raw.length <= 120
    ? raw
    : `cover-${createHash('sha256').update(key).digest('hex').slice(0, 32)}`;
};
/** Whether a clean repair already answered this section: under its own key, or under the name-only
 *  key a repair was recorded by before sections carried their row. Such a record cannot say which
 *  row it covered, so it keeps the meaning it had. */
export const sectionHandled = (handled: ReadonlySet<string>, c: CoverageCandidate): boolean =>
  // A raw id past 120 characters that fit once its round was appended may already be stored.
  [sectionKey(c), nameSectionKey(c)].some(
    (key) => handled.has(sectionAgentId(key)) || handled.has(rawSectionAgentId(key)),
  );

/**
 * The gate can offer the SAME gap twice, so its agent id has to say which round
 * asked.
 *
 * A repair agent that finished but whose patch was dropped leaves its gap
 * standing, and detect correctly re-offers it. Without a round in the id the
 * second dispatch reused the first's `(task_step_id, agent_id)`, which is a
 * unique index — every re-dispatch hit `onConflictDoNothing`, the wave went out
 * empty, and the step failed wearing the wave's own message. MEASURED: a gate
 * offering six repeat gaps dispatched none of them. The builder
 * (`plan-expand-<uuid>-p<N>`) and this step's own automatic pass
 * (`plan-continue-b<N>-<uuid>-p<N>`) were already scoped; only the manual repair
 * path was not, so the one retry the gate exists to offer was the one it could
 * not perform.
 *
 * Per GAP rather than per wave: a gap first offered in round 3 is on its first
 * attempt, and numbering it 3 would claim two attempts that never happened.
 */
const MANUAL_AGENT_ROUND_RE = /-r(\d+)$/;
/** A round-scoped id back to the form it takes in `handledSections` and in the
 *  scan's attempt regex. Legacy rows carry no suffix and pass through unchanged,
 *  so a plan mid-flight when this shipped still matches. */
const manualAgentBase = (agentId: string): string => agentId.replace(MANUAL_AGENT_ROUND_RE, '');
const manualAgentId = (base: string, round: number): string => `${base}-r${round}`;
/** Highest attempt already recorded per gap, keyed by base id. Counted in detect
 *  rather than re-queried in apply: the rows that produced the form the user just
 *  answered are exactly the rows a fresh id has to avoid. */
function manualRoundsByBase(rows: MiningRow[]): Record<string, number> {
  const rounds: Record<string, number> = {};
  for (const row of rows) {
    if (!row.agentId.startsWith('cover-')) continue;
    const base = manualAgentBase(row.agentId);
    const match = MANUAL_AGENT_ROUND_RE.exec(row.agentId);
    rounds[base] = Math.max(rounds[base] ?? 0, match ? Number(match[1]) : 1);
  }
  return rounds;
}

/** One past the highest recorded, or 1 for a gap nobody has attempted. Tolerates
 *  a missing record: `detect_output` is persisted JSON, so a step already in
 *  flight when this shipped is retried against a snapshot without the field. */
const nextManualRound = (base: string, rounds: Record<string, number> | undefined): number =>
  (rounds?.[base] ?? 0) + 1;

/**
 * A CLI completion and its mining-row fold are two writes. Usually the handler
 * performs them back-to-back, but a final fan-out barrier can observe the first
 * before the second (or inherit it after a worker interruption). Coverage must
 * not call that childless node healthy during the gap: an ended, failed backing
 * invocation is already conclusive evidence that its decomposition was lost.
 */
export function effectiveCoverageMiningRow(row: MiningRowWithInvocation): MiningRow {
  const invocationFailed =
    row.invocationEndedAt !== null &&
    (row.invocationExitCode === null ||
      row.invocationExitCode !== 0 ||
      (row.invocationErrorMessage?.trim().length ?? 0) > 0);
  if ((row.status === 'pending' || row.status === 'running') && invocationFailed) {
    return {
      agentId: row.agentId,
      status: 'failed',
      errorMessage:
        row.errorMessage ??
        row.invocationErrorMessage ??
        `agent invocation exited without a result (exit ${row.invocationExitCode ?? 'unknown'})`,
      ...(row.createdAt ? { createdAt: row.createdAt } : {}),
    };
  }
  return {
    agentId: row.agentId,
    status: row.status,
    errorMessage: row.errorMessage,
    ...(row.createdAt ? { createdAt: row.createdAt } : {}),
  };
}

async function loadMiningRows(ctx: StepContext, stepId: string): Promise<MiningRow[]> {
  const rows = await ctx.db
    .select({
      agentId: schema.taskStepAgentMinings.agentId,
      status: schema.taskStepAgentMinings.status,
      errorMessage: schema.taskStepAgentMinings.errorMessage,
      createdAt: schema.taskStepAgentMinings.createdAt,
      invocationExitCode: schema.cliInvocations.exitCode,
      invocationEndedAt: schema.cliInvocations.endedAt,
      invocationErrorMessage: schema.cliInvocations.errorMessage,
    })
    .from(schema.taskStepAgentMinings)
    .innerJoin(schema.taskSteps, eq(schema.taskSteps.id, schema.taskStepAgentMinings.taskStepId))
    .leftJoin(
      schema.cliInvocations,
      eq(schema.cliInvocations.id, schema.taskStepAgentMinings.cliInvocationId),
    )
    .where(and(eq(schema.taskSteps.taskId, ctx.taskId), eq(schema.taskSteps.stepId, stepId)));
  return rows.map(effectiveCoverageMiningRow);
}

function liveFrontier(
  nodes: PlanNodeSkeleton[],
  ctx: StepContext,
  buildFormValues: FormValues,
  buildRows: MiningRow[],
  coverageRows: MiningRow[],
  ownsWholePlan: boolean,
): PlanNodeSkeleton[] {
  const blocked = unresolvedExpansionNodeIds([...buildRows, ...coverageRows]);
  return computeFrontier(nodes, depthBudget(buildFormValues), ctx.taskId, ownsWholePlan).filter(
    (node) => !blocked.has(node.id),
  );
}

function hasCoverageWork(detected: CoverageDetect): boolean {
  return (
    detected.frontierRemaining > 0 || detected.structural.length > 0 || detected.sections.length > 0
  );
}

function coverageNeedsUserInput(detected: CoverageDetect): boolean {
  return (
    detected.structural.length > 0 || detected.sections.length > 0 || detected.automaticLimitReached
  );
}

/**
 * Every attached input that has a TEXTUAL form, split into sections.
 *
 * The normalised set, taken from `00-plan-inputs` — the original for a text
 * file, the extracted sidecar for a `.docx`/`.xlsx`/`.pdf`, and nothing at all
 * for an image or an unrecognised binary. That last exclusion is the point: this
 * used to read the FIRST attachment and decode it as UTF-8 regardless of what it
 * was, so a PNG arrived as mojibake whose "headings" were whatever bytes
 * happened to follow a newline and a hash.
 *
 * A plan built before `00-plan-inputs` existed has no such output, and one whose
 * sidecar cannot be read has no text: both yield no sections rather than a
 * failure. The structural half of coverage is the primary signal and still runs.
 */
async function loadInputSections(
  ctx: StepContext,
): Promise<{ sections: DocSection[]; hasVisualInputs: boolean }> {
  // What is attached NOW, as the build's dispatch sees it. When that cannot be worked out, 00's own
  // record, read strictly: a failed read fails detect rather than persisting a gate with no gaps.
  const current = await currentPlanInputs(ctx);
  const prepared = current?.output ?? (await loadRecordedPlanInputs(ctx));
  const unpreparedPicture = (current?.unprepared ?? []).some(
    (r) => classifyPlanInput(r.filename, r.contentType) === 'image',
  );
  if (!prepared || prepared.inputs.length === 0) {
    return { sections: [], hasVisualInputs: unpreparedPicture };
  }

  const out: DocSection[] = [];
  for (const input of prepared.inputs) {
    // `sidecar` is set exactly when the original is not readable as text, so it
    // doubles as the "is there anything to scan" test.
    const readable = input.sidecar ?? (input.kind === 'text' ? input.filename : null);
    if (!readable) continue;
    // The name is a database column and this read feeds a prompt, so it is walked from
    // the repository root a component at a time. The uploads dir is neither the anchor
    // nor a trusted prefix: it sits under `.haive/`, which the sandbox mounts read-write.
    const rel = uploadsInputRel(ctx.taskId, readable);
    if (rel === null) {
      ctx.logger.warn(
        { file: readable },
        'coverage: refusing a prepared input whose name cannot address a file in the uploads directory',
      );
      continue;
    }
    // Lenient: absent, unreadable and refused all mean the same thing to a scan, which
    // is what the `catch` this replaced already folded them into.
    const text = await readTextNoFollow(ctx.repoPath, rel);
    if (text === null) {
      ctx.logger.warn({ file: readable }, 'coverage: could not read a prepared plan input');
      continue;
    }
    // Attributed to the ORIGINAL, never the sidecar: the reader is going to open
    // `requirements.docx`, not `requirements.docx.extracted.md`.
    if (text) {
      out.push(
        ...parseDocSections(text, input.filename).map((section) => ({
          ...section,
          sourceId: input.id,
        })),
      );
    }
  }
  // Images, plus any document nothing readable came out of — a wireframe PDF is
  // as invisible to a term scan as a PNG is.
  return {
    sections: out,
    hasVisualInputs:
      prepared.hasImageInputs === true ||
      (prepared.visualOnly?.length ?? 0) > 0 ||
      unpreparedPicture,
  };
}

async function loadRecordedPlanInputs(ctx: StepContext): Promise<PlanInputsApply | null> {
  const [row] = await ctx.db
    .select({ output: schema.taskSteps.output })
    .from(schema.taskSteps)
    .where(
      and(eq(schema.taskSteps.taskId, ctx.taskId), eq(schema.taskSteps.stepId, '00-plan-inputs')),
    )
    .limit(1);
  return (row?.output ?? null) as PlanInputsApply | null;
}

async function detectCoverage(ctx: StepContext): Promise<CoverageDetect> {
  const [task] = await ctx.db
    .select({ repositoryId: schema.tasks.repositoryId })
    .from(schema.tasks)
    .where(eq(schema.tasks.id, ctx.taskId))
    .limit(1);
  const repositoryId = task?.repositoryId ?? null;
  const empty: CoverageDetect = {
    repositoryId,
    structural: [],
    sections: [],
    sectionBodies: {},
    nodeCount: 0,
    docNames: [],
    hasVisualInputs: false,
    buildDetect: null,
    buildFormValues: {},
    buildStopped: null,
    frontierRemaining: 0,
    frontierPreview: [],
    continuationBatch: 1,
    manualRounds: {},
    automaticLimitReached: false,
  };
  if (!repositoryId) return empty;

  const [buildStep] = await ctx.db
    .select({
      detectOutput: schema.taskSteps.detectOutput,
      formValues: schema.taskSteps.formValues,
      output: schema.taskSteps.output,
    })
    .from(schema.taskSteps)
    .where(
      and(eq(schema.taskSteps.taskId, ctx.taskId), eq(schema.taskSteps.stepId, '01-plan-build')),
    )
    .limit(1);
  const buildDetect = (buildStep?.detectOutput ?? null) as PlanBuildDetect | null;
  const buildFormValues = (buildStep?.formValues ?? {}) as FormValues;
  const buildOutput = (buildStep?.output ?? null) as PlanBuildApply | null;

  const skeletons = await loadPlanSkeletons(ctx.db, repositoryId);
  if (skeletons.length === 0) {
    return {
      ...empty,
      buildDetect,
      buildFormValues,
      buildStopped: buildOutput?.stopped ?? null,
    };
  }

  // The build's OWN record of what it lost, plus this gate's continuation
  // rows. Both outlive step-output retries and make failed branches durable.
  const [buildRows, coverageRows] = await Promise.all([
    loadMiningRows(ctx, '01-plan-build'),
    loadMiningRows(ctx, '02-plan-coverage'),
  ]);

  // Document-section agents have no focus node whose current tree state can
  // prove completion, so their clean rows are the durable handled marker.
  const handledSections = new Set(
    coverageRows
      .filter((row) => row.status === 'done' && !row.errorMessage)
      .map((row) => manualAgentBase(row.agentId)),
  );

  const structural = findStructuralGaps(
    skeletons.map((node) => ({
      id: node.id,
      title: node.title,
      kind: String(node.kind),
      parentId: node.parentId,
    })),
    [...buildRows, ...coverageRows],
    { failure: APPLY_FAILURE_PREFIX, partial: PARTIAL_APPLY_PREFIX },
  );

  const frontier = liveFrontier(
    skeletons,
    ctx,
    buildFormValues,
    buildRows,
    coverageRows,
    await ownsClarifiedOutline(ctx, skeletons),
  );

  // The source documents, when this build had any. A from_repo build has no
  // written authority to check against, so the section half simply does not run.
  let sections: CoverageCandidate[] = [];
  let sectionsTotal = 0;
  const sectionBodies: Record<string, string> = {};
  const { sections: parsedSections, hasVisualInputs } = await loadInputSections(ctx);
  const docNames = [...new Set(parsedSections.map((s) => s.source))];
  if (parsedSections.length > 0) {
    const texts = skeletons.map((node) => node.title);
    const bodies = await ctx.db
      .select({ id: schema.planNodes.id, body: schema.planNodes.body })
      .from(schema.planNodes)
      .where(eq(schema.planNodes.repositoryId, repositoryId));
    const byId = new Map(bodies.map((body) => [body.id, body.body ?? '']));
    sections = findCoverageGaps(
      parsedSections,
      skeletons.map((node, index) => `${texts[index] ?? ''} ${byId.get(node.id) ?? ''}`),
    ).filter((candidate) => !sectionHandled(handledSections, candidate));
    // Every candidate carries its body into `detect_output` and becomes a
    // checkbox on the gate form, so an attached FOLDER of specifications used to
    // put thousands of both in front of one person. Capped and disclosed rather
    // than dropped: a re-run filters out the ones already handled, so the
    // remainder is the next round's list.
    sectionsTotal = sections.length;
    sections = sections.slice(0, COVERAGE_SECTION_LIMIT);
    for (const candidate of sections) {
      sectionBodies[sectionKey(candidate)] =
        parsedSections.find(
          (part) => part.source === candidate.source && part.line === candidate.line,
        )?.body ?? '';
    }
  }

  const continuation = continuationState(coverageRows);
  const latestAutomaticAgents = continuation.agentsByBatch.get(continuation.maxBatch) ?? 0;

  return {
    repositoryId,
    structural,
    sections,
    sectionBodies,
    nodeCount: skeletons.length,
    docNames,
    sectionsTotal,
    hasVisualInputs,
    buildDetect,
    buildFormValues,
    buildStopped: buildOutput?.stopped ?? null,
    frontierRemaining: frontier.length,
    frontierPreview: frontier.slice(0, 20).map((node) => node.title),
    continuationBatch: continuation.maxBatch + 1,
    manualRounds: manualRoundsByBase(coverageRows),
    automaticLimitReached:
      frontier.length > 0 &&
      continuation.maxBatch > 0 &&
      latestAutomaticAgents >= AUTO_CONVERGENCE_AGENTS_PER_PASS,
  };
}

function coverageSelfNodeId(agentId: string): string | null {
  const recovery = new RegExp(`^cover-node-(${UUID_SOURCE})(?:-r\\d+)?$`, 'i').exec(agentId)?.[1];
  return recovery ?? CONTINUATION_AGENT_RE.exec(agentId)?.[2] ?? null;
}

/**
 * What a structural repair is told about the node it repairs, from the node's
 * LIVE child count. The prompt used to say "it currently has no children" to
 * every repair, which is false for a thinned decomposition: MEASURED, all 9
 * repairs refused over the breadth cap were of nodes with 7-19 children, and 5
 * of them re-added exactly as many as were already there — the same subtree
 * again, which the cap was all that kept out of the plan.
 */
/**
 * The coverage re-decomposition prompt, thrown as a `MiningWaveError` wave from apply().
 *
 * Extracted from an inline template so it can be scanned by
 * `steps/prompt-agent-paths.test.ts`: this step declares only `tool_use`, so
 * `agentIsolationApplies` reaches this prompt, and a bare agent-directory path in it would
 * silently stop the invocation being isolated. Every DECISION stays with the caller; only the
 * TEXT moved, including the `.filter(Boolean)` that drops the blank separators — an empty line
 * renders one of these blocks two different ways.
 */
export function buildCoverageRepairPrompt(args: {
  subject: string;
  repairInstruction: string;
  lostDetail: string | null;
  /** The section body, or null when no source section is in play. `''` is a real section with an
   *  empty body and keeps its heading, exactly as the inline version did. */
  sectionBody: string | null;
  note: string | null;
  maxChildren: number;
  context: string[];
}): string {
  return [
    `You are completing a project plan that is missing work under ${args.subject}.`,
    '',
    // The nodes this pass adds become task descriptions exactly as the build's do, and the
    // step holds `tool_use` even though this prompt sends it to a document rather than to
    // the tree. Joined into one element so the block's blank lines survive.
    REPO_IS_DATA_AUTHORING_LINES.join('\n'),
    '',
    args.repairInstruction,
    args.lostDetail ? `What the previous attempt lost: ${args.lostDetail}` : '',
    '',
    args.sectionBody == null ? '' : `The section reads:\n\n${args.sectionBody.slice(0, 20_000)}\n`,
    args.note ? `The user adds: ${args.note}\n` : '',
    `Hard breadth limit: no parent touched by this patch may have more than ${args.maxChildren} direct children in total. If a subject needs more parts, group them under meaningful intermediate nodes, with at most ${args.maxChildren} children under each group.`,
    '',
    ...args.context,
    '',
    'Add ONLY what is missing. Do not restate nodes that already exist, and do not',
    'duplicate a sibling under a different name — the reader is looking at this plan',
    'and will see both.',
    '',
    PLAN_PATCH_CONTRACT,
  ]
    .filter(Boolean)
    .join('\n');
}

function structuralRepairInstruction(existingChildren: number, maxChildren: number): string {
  if (existingChildren === 0) {
    return [
      'Its decomposition was attempted and lost, so it currently has no children.',
      'Rebuild the missing subtree: add the children that the failed terminal should',
      'have produced, plus any necessary descendants, until its leaves are taskable',
      'at the same granularity as the rest of the plan.',
    ].join(' ');
  }
  const room = maxChildren - existingChildren;
  return [
    `It already has ${existingChildren} direct child(ren), listed as "Existing child" below,`,
    'and part of its decomposition was lost. Add ONLY what is missing, and never re-create',
    'an existing child under the same or another name.',
    room > 0
      ? `At most ${room} more direct child(ren) fit under it (the limit is ${maxChildren});` +
        ' anything beyond that belongs under the existing child it is part of.'
      : `It is already at or over the limit of ${maxChildren} direct children, so add` +
        ' nothing directly under it: put each missing part under the existing child it' +
        ' belongs to, or reply with an empty ops list if nothing is missing.',
  ].join(' ');
}

async function stampMiningError(ctx: StepContext, agentId: string, errorMessage: string) {
  await ctx.db
    .update(schema.taskStepAgentMinings)
    .set({ errorMessage: errorMessage.slice(0, 2000) })
    .where(
      and(
        eq(schema.taskStepAgentMinings.taskStepId, ctx.taskStepId),
        eq(schema.taskStepAgentMinings.agentId, agentId),
      ),
    )
    .catch((err: unknown) => {
      // A lost stamp leaves the rejected reply looking folded; say so once.
      ctx.logger.warn({ err, agentId }, 'stamping the plan mining failure failed');
    });
}

/** Exported for the unit test; apply() is the only caller. */
export async function foldCoverageResults(
  ctx: StepContext,
  detected: CoverageDetect,
  results: AgentMiningResult[],
): Promise<{ hadFailure: boolean }> {
  let hadFailure = false;
  for (const result of results) {
    if (result.status !== 'done') {
      hadFailure = true;
      continue;
    }
    const patch = parsePlanPatch(result.output ?? result.rawOutput);
    if (!patch) {
      hadFailure = true;
      await stampMiningError(ctx, result.agentId, `${APPLY_FAILURE_PREFIX} no patch in reply`);
      continue;
    }
    const self = coverageSelfNodeId(result.agentId);
    try {
      const applied = await retryUnversionedPlanConflict(patch.ops, async () => {
        const ops = await ensureSemanticExpansionResolution(
          ctx.db,
          detected.repositoryId!,
          self,
          patch.ops,
        );
        // A document-coverage agent may legitimately conclude that the section
        // was already represented. It has no single focus node to mark.
        if (ops.length === 0) return null;
        return applyAgentPatchOnce(
          ctx,
          result.agentId,
          async (tx) => {
            await assertPlanPatchWithinBreadth(
              ctx.db,
              detected.repositoryId!,
              ops,
              self,
              breadthCap(detected.buildFormValues),
            );
            return applyAgentPatch(
              tx,
              {
                ...patch,
                ops: withMinedStatus(ops, detected.buildDetect?.mode ?? 'from_md'),
              },
              {
                repositoryId: detected.repositoryId!,
                sourceTaskId: ctx.taskId,
                repositoryLockTimeoutMs: LATE_LOCK_WAIT_MS,
                ...(self ? { selfNodeId: self } : {}),
              },
            );
          },
          (outcome) => partialApplyNote(outcome.dropped),
        );
      });
      // Folded by a pass running beside this one.
      if (!applied) continue;
      if (applied.dropped.length > 0) hadFailure = true;
      if (applied.strippedCodeLinks.length > 0) {
        ctx.logger.warn(
          { agentId: result.agentId, strippedCodeLinks: applied.strippedCodeLinks },
          'coverage agent code links stripped',
        );
        await recordCodeLinksDropped(ctx, result.agentId, applied.strippedCodeLinks);
      }
    } catch (err) {
      // Only derived-write conflicts used the retry bound. A stale agent read
      // is stamped below so a later wave asks it again with fresh versions.
      if (
        err instanceof PlanPatchError &&
        (err.kind === 'repository_gone' ||
          err.kind === 'busy' ||
          (err.kind === 'conflict' && !hasCallerPlanVersion(patch.ops)))
      )
        throw err;
      hadFailure = true;
      const message = safeErrorMessage(err);
      ctx.logger.warn({ err, agentId: result.agentId }, 'coverage decomposition patch failed');
      await stampMiningError(ctx, result.agentId, `${APPLY_FAILURE_PREFIX} ${message}`);
    }
  }
  return { hadFailure };
}

async function refreshPlanMirror(ctx: StepContext, repositoryId: string): Promise<void> {
  try {
    await writePlanMirror(ctx.db, repositoryId, ctx.repoPath);
  } catch (err) {
    ctx.logger.warn({ err }, 'plan mirror write failed after coverage decomposition');
  }
}

function buildDetectOf(detected: CoverageDetect): PlanBuildDetect {
  return (
    detected.buildDetect ??
    ({
      mode: 'from_md',
      repositoryId: detected.repositoryId,
      existingNodeCount: detected.nodeCount,
      hasRoot: true,
      kbFiles: [],
      brief: '',
      repoName: 'this project',
    } satisfies PlanBuildDetect)
  );
}

/** What every agent this gate dispatches needs from the inputs attached NOW, by the build's own
 *  rule: a picture, or a document nothing readable came out of, requires `vision`; a PDF prefers it. */
async function inputRequirements(ctx: StepContext, detected: CoverageDetect) {
  const live = await withLiveInputs(ctx, buildDetectOf(detected));
  return { capabilities: planAgentCapabilities(live), preferVision: live.hasPdfInputs === true };
}

function buildAutomaticConvergenceWave(
  detected: CoverageDetect,
  nodes: PlanNodeSkeleton[],
  frontier: PlanNodeSkeleton[],
  agentsUsed: number,
  wave: number,
  requirements: Awaited<ReturnType<typeof inputRequirements>>,
) {
  const count = continuationDispatchCount(frontier.length, agentsUsed);
  const slice = frontier.slice(0, count);
  const buildDetect = buildDetectOf(detected);
  return slice.map((node) => ({
    agentId: continuationAgentId(detected.continuationBatch, node.id, wave),
    agentTitle: `Assess: ${node.title}`,
    roleKey: 'expand',
    ...requirements,
    prompt: buildExpandPrompt(
      buildDetect,
      detected.buildFormValues,
      node,
      buildPlanExpansionContext(nodes, node),
    ),
  }));
}

export const planCoverageStep: StepDefinition<CoverageDetect, CoverageApply> = {
  metadata: {
    id: '02-plan-coverage',
    workflowType: 'plan_build',
    index: 1,
    title: 'Coverage check',
    description:
      'Repairs lost branches, semantically reviews unfinished leaves, and selectively decomposes only what is not implementation-ready.',
    requiresCli: true,
  },

  detect: detectCoverage,

  /**
   * Ordinary frontier work is semantic model work, not a user decision, so it
   * runs without a form. Stop only for known failures/heuristic document gaps,
   * or when one unusually large automatic pass reaches its safety budget.
   */
  form(_ctx, detected): FormSchema | null {
    if (!hasCoverageWork(detected)) return null;
    const gapTotal = detected.structural.length + detected.sections.length;
    if (!coverageNeedsUserInput(detected)) return null;

    const options = [
      ...detected.structural.map((g) => ({
        value: structuralKey(g),
        label: `${g.title} — ${g.reason}`,
      })),
      ...detected.sections.map((c) => ({
        value: sectionKey(c),
        // The filename is part of the label, not decoration: with several inputs
        // "§4.2 Reporting" does not say which document to go and open.
        label: `§${c.title}${c.source ? ` (${c.source})` : ''} — no node covers ${c.missingTerms.slice(0, 4).join(', ')}`,
      })),
    ];

    const decisionOptions = [
      ...(gapTotal > 0
        ? [
            {
              value: 'redecompose',
              label: 'Re-run the decomposition for the items I pick',
            },
          ]
        : []),
      ...(detected.frontierRemaining > 0
        ? [
            {
              value: 'converge',
              label: `Continue automatic semantic review (up to ${AUTO_CONVERGENCE_AGENTS_PER_PASS} nodes)`,
            },
          ]
        : []),
      { value: 'accept', label: 'Accept the plan as it is' },
    ];
    const defaultDecision =
      detected.structural.length > 0
        ? 'redecompose'
        : detected.frontierRemaining > 0
          ? 'converge'
          : 'redecompose';
    const frontierBody = detected.frontierPreview.map((title) => `- ${title}`).join('\n');

    return {
      title: 'Coverage check',
      description: [
        `The plan has ${detected.nodeCount} nodes.`,
        detected.frontierRemaining > 0
          ? `${detected.frontierRemaining} component node(s) are still eligible for decomposition at the depth you requested${
              detected.buildStopped && detected.buildStopped !== 'complete'
                ? `; the builder stopped at its ${detected.buildStopped.replace('_', ' ')} safety limit`
                : ''
            }.`
          : '',
        detected.structural.length > 0
          ? `${detected.structural.length} node(s) whose decomposition was lost or thinned.`
          : '',
        detected.sections.length > 0 && detected.docNames.length > 0
          ? `${detected.sections.length} section(s) of ${detected.docNames.join(', ')} that no node appears to cover.${
              (detected.sectionsTotal ?? 0) > detected.sections.length
                ? ` That is the first ${detected.sections.length} of ${detected.sectionsTotal} uncovered sections found — handle these and re-run this step to see the rest.`
                : ''
            }`
          : '',
        // Said explicitly because a clean term scan otherwise reads as "the
        // wireframe was covered". It cannot see one: the scan reads text, and an
        // image contributes none.
        detected.hasVisualInputs
          ? 'The term scan below covers only the written inputs. Images were attached and cannot be scanned — check the plan against them yourself.'
          : '',
        '',
        detected.frontierRemaining > 0
          ? detected.automaticLimitReached
            ? `The preceding automatic semantic-review pass reached its ${AUTO_CONVERGENCE_AGENTS_PER_PASS}-node safety budget. Continuing starts another bounded pass; it will not ask again after each wave.`
            : 'The remaining leaves are reviewed automatically: each is either marked taskable or selectively decomposed. The user is not asked between ordinary waves.'
          : '',
        gapTotal > 0 ? 'Re-running asks one agent per selected item to add what is missing.' : '',
        'Accepting leaves the plan as it is — nothing here is deleted either way.',
      ]
        .filter(Boolean)
        .join('\n'),
      infoSections: [
        {
          title: 'What was found',
          preview: `${detected.frontierRemaining} still expandable, ${detected.structural.length} lost, ${detected.sections.length} uncovered`,
          body: [
            detected.frontierRemaining > 0
              ? `Still expandable (first ${detected.frontierPreview.length}):\n${frontierBody}`
              : '',
            options.length > 0
              ? `Other gaps:\n${options.map((o) => `- ${o.label}`).join('\n')}`
              : '',
          ]
            .filter(Boolean)
            .join('\n\n'),
          defaultOpen: true,
        },
      ],
      fields: [
        {
          type: 'radio',
          id: 'decision',
          label: 'What do you want to do?',
          options: decisionOptions,
          default: defaultDecision,
          required: true,
        },
        ...(gapTotal > 0
          ? [
              {
                type: 'multi-select' as const,
                id: 'items',
                label: 'Which ones?',
                options,
                // Pre-ticked: a lost decomposition is a known loss, not a suggestion.
                // An uncovered section is a heuristic, so it starts unticked.
                defaults: detected.structural.map(structuralKey),
                visibleWhen: { field: 'decision', equals: 'redecompose' },
              },
              {
                type: 'textarea' as const,
                id: 'note',
                label: 'Anything to tell the agents (optional)',
                rows: 3,
                visibleWhen: { field: 'decision', equals: 'redecompose' },
              },
            ]
          : []),
      ],
      submitLabel: 'Record decision',
    };
  },

  agentMining: {
    requiredCapabilities: ['tool_use'],
    toolProfile: 'rag_only',
    timeoutMs: PLAN_AGENT_TIMEOUT_MS,
    // A recovery terminal is the last automated chance to replace missing plan
    // work. Retry transient infrastructure failures before returning control to
    // the gate; a final failure remains outstanding on a step retry because the
    // handled filter counts only clean, completed agents.
    retry: { maxAttempts: 2, retryOnInvocationFailure: shouldRetryMiningTerminalFailure },
    async selectAgents({ ctx, detected, formValues }) {
      if (process.env.HAIVE_TEST_BYPASS_LLM === '1') return [];
      const d = detected as CoverageDetect | null;
      if (!d?.repositoryId) return [];
      const decision = typeof formValues.decision === 'string' ? formValues.decision : 'converge';
      // Ambiguous document gaps and explicit recovery selections are still
      // dispatched from apply(), after the user has chosen the exact items.
      if (decision === 'accept' || decision === 'redecompose') return [];

      const [nodes, buildRows, coverageRows] = await Promise.all([
        loadPlanSkeletons(ctx.db, d.repositoryId),
        loadMiningRows(ctx, '01-plan-build'),
        loadMiningRows(ctx, '02-plan-coverage'),
      ]);
      const frontier = liveFrontier(
        nodes,
        ctx,
        d.buildFormValues,
        buildRows,
        coverageRows,
        await ownsClarifiedOutline(ctx, nodes),
      );
      const state = continuationState(coverageRows);
      const agentsUsed = state.agentsByBatch.get(d.continuationBatch) ?? 0;
      const wave = (state.wavesByBatch.get(d.continuationBatch) ?? 0) + 1;
      return buildAutomaticConvergenceWave(
        d,
        nodes,
        frontier,
        agentsUsed,
        wave,
        await inputRequirements(ctx, d),
      );
    },
  },

  async apply(ctx, args): Promise<CoverageApply> {
    const d = args.detected;
    const result: CoverageApply = {
      checked: d.nodeCount,
      structural: d.structural.length,
      sections: d.sections.length,
      dispatched: 0,
      frontierRemaining: d.frontierRemaining,
      decision: 'clean',
    };
    if (!d.repositoryId || !hasCoverageWork(d)) return result;

    const values = (args.formValues ?? {}) as FormValues;
    const decision = typeof values.decision === 'string' ? values.decision : 'converge';
    const fold = args.newAgentMiningResults ?? args.agentMiningResults ?? [];
    if (fold.length > 0) {
      await foldCoverageResults(ctx, d, fold);
      await refreshPlanMirror(ctx, d.repositoryId);
    }

    if (decision === 'accept') {
      result.decision = 'accepted';
      return result;
    }

    if (decision === 'redecompose') {
      result.decision = 'redecomposed';
      result.dispatched = fold.length;

      // We have just folded the selected recovery agents. Re-detect before
      // finalizing: a subset may remain, recovered children may expose a live
      // frontier, or a recovery terminal may itself have failed.
      if (fold.length > 0) {
        const refreshed = await detectCoverage(ctx);
        result.frontierRemaining = refreshed.frontierRemaining;
        if (coverageNeedsUserInput(refreshed)) {
          throw new ReopenStepFormError('coverage repairs finished; more plan work remains');
        }
        if (refreshed.frontierRemaining > 0) {
          // Stay in the convergence pass that began with this step run. A fresh
          // detect normally proposes maxBatch+1 for a future automatic pass;
          // adopting that after every wave would reset the safety budget and
          // make the automatic loop effectively unbounded.
          const automaticDetected: CoverageDetect = {
            ...refreshed,
            continuationBatch: d.continuationBatch,
          };
          const [nodes, buildRows, coverageRows] = await Promise.all([
            loadPlanSkeletons(ctx.db, refreshed.repositoryId!),
            loadMiningRows(ctx, '01-plan-build'),
            loadMiningRows(ctx, '02-plan-coverage'),
          ]);
          const frontier = liveFrontier(
            nodes,
            ctx,
            refreshed.buildFormValues,
            buildRows,
            coverageRows,
            await ownsClarifiedOutline(ctx, nodes),
          );
          const state = continuationState(coverageRows);
          const agentsUsed = state.agentsByBatch.get(automaticDetected.continuationBatch) ?? 0;
          const wave = (state.wavesByBatch.get(automaticDetected.continuationBatch) ?? 0) + 1;
          if (agentsUsed >= AUTO_CONVERGENCE_AGENTS_PER_PASS) {
            throw new ReopenStepFormError(
              'automatic semantic-review safety budget reached; frontier remains',
            );
          }
          const dispatches = buildAutomaticConvergenceWave(
            automaticDetected,
            nodes,
            frontier,
            agentsUsed,
            wave,
            await inputRequirements(ctx, automaticDetected),
          );
          if (dispatches.length > 0) {
            throw new MiningWaveError(
              dispatches,
              `coverage repaired; automatic semantic convergence: ${dispatches.length} node(s)`,
            );
          }
        }
        return result;
      }

      const picked = await dropDeletedSources(
        ctx,
        d.sections,
        Array.isArray(values.items) ? (values.items as string[]) : [],
      );
      if (picked.length === 0) {
        result.decision = 'accepted';
        return result;
      }

      // The runner re-runs apply() with this set when a wave dispatched nothing,
      // and the contract is that apply must not ask a second time — a step that
      // does falls through to the generic failure handler wearing the wave's own
      // message, which reads as a status line and names no cause. Say what
      // happened instead. Reachable now only when no provider could take the
      // agents; the duplicate-id case that used to land here is fixed above.
      if (args.miningWaveExhausted) {
        throw new Error(
          `Coverage repair could not dispatch a CLI agent for ${picked.length} selected gap(s).`,
        );
      }

      const note =
        typeof values.note === 'string' && values.note.trim() ? values.note.trim() : null;
      const maxChildren = breadthCap(d.buildFormValues);
      // A structural repair is shown its node's neighbourhood — existing children
      // with exact refs — rather than the head of the plan listing, which showed
      // the node itself to only 1 of the 9 repairs refused over the breadth cap.
      const nodes = picked.some((key) => d.structural.some((gap) => structuralKey(gap) === key))
        ? await loadPlanSkeletons(ctx.db, d.repositoryId)
        : [];
      // A section gap names no node, so its agent picks a parent out of the plan
      // index. Bounded by DEPTH rather than sliced: `renderPlanMarkdown` spends
      // roughly 150-250 characters per node, so the 60k slice this replaces ended
      // around 300-400 nodes — on plans that reach thousands — and could cut a
      // `node:<uuid>` in half for the agent to quote back as whole.
      const planIndex = picked.some((key) =>
        d.sections.some((candidate) => sectionKey(candidate) === key),
      )
        ? await renderBoundedPlanIndex(ctx.db, d.repositoryId, COVERAGE_PLAN_INDEX_MAX_CHARS)
        : '';
      const requirements = await inputRequirements(ctx, d);
      const dispatches = picked.map((key) => {
        const structural = d.structural.find((gap) => structuralKey(gap) === key);
        const section = d.sections.find((candidate) => sectionKey(candidate) === key);
        // Missing when the node was deleted since detect; that repair keeps the
        // listing it always had.
        const focus = structural ? nodes.find((node) => node.id === structural.nodeId) : undefined;
        const existingChildren = focus
          ? nodes.filter((node) => node.parentId === focus.id).length
          : 0;
        const subject = structural
          ? `the plan node "${safeTitle(structural.title)}" (${structural.reason})`
          : `the source document section "${safeTitle(section?.title ?? key)}"`;
        // The node id rides in the agent id so apply() can hand the patch a
        // `self` ref and the agent never transcribes a uuid.
        const base = structural ? `cover-node-${structural.nodeId}` : sectionAgentId(key);
        return {
          agentId: manualAgentId(base, nextManualRound(base, d.manualRounds)),
          agentTitle: `Cover: ${(structural?.title ?? section?.title ?? key).slice(0, 60)}`,
          roleKey: 'expand',
          ...requirements,
          prompt: buildCoverageRepairPrompt({
            subject,
            repairInstruction: structural
              ? structuralRepairInstruction(existingChildren, maxChildren)
              : 'No node in the plan covers this section. Add what it describes, under whichever existing node fits best.',
            lostDetail: structural?.detail ?? null,
            sectionBody: section ? (d.sectionBodies[key] ?? '') : null,
            note: note ?? null,
            maxChildren,
            context: focus
              ? [buildPlanExpansionContext(nodes, focus)]
              : ['The plan as it stands (titles only):', '', planIndex],
          }),
        };
      });

      throw new MiningWaveError(
        dispatches,
        `coverage re-decomposition: ${dispatches.length} agent(s)`,
      );
    }

    if (decision !== 'continue' && decision !== 'converge') {
      result.decision = 'accepted';
      return result;
    }

    result.decision = 'continued';
    const [nodes, buildRows, coverageRows] = await Promise.all([
      loadPlanSkeletons(ctx.db, d.repositoryId),
      loadMiningRows(ctx, '01-plan-build'),
      loadMiningRows(ctx, '02-plan-coverage'),
    ]);
    const frontier = liveFrontier(
      nodes,
      ctx,
      d.buildFormValues,
      buildRows,
      coverageRows,
      await ownsClarifiedOutline(ctx, nodes),
    );
    const continuation = continuationState(coverageRows);
    const agentsUsed = continuation.agentsByBatch.get(d.continuationBatch) ?? 0;
    const nextWave = (continuation.wavesByBatch.get(d.continuationBatch) ?? 0) + 1;
    result.dispatched = agentsUsed;
    result.frontierRemaining = frontier.length;

    // A provider-less wave dispatched nothing. There may be no mining row from
    // which refreshed detection can build a form, so fail explicitly rather
    // than spinning or pretending semantic convergence completed.
    if (args.miningWaveExhausted) {
      throw new Error('Automatic plan convergence could not dispatch a CLI agent.');
    }

    if (frontier.length === 0) {
      // The live frontier is complete, but a continuation terminal may have
      // failed or a document/structural gap may still exist. Refresh once at the
      // boundary so the task only finalizes when the whole gate is clean.
      const refreshed = await detectCoverage(ctx);
      if (hasCoverageWork(refreshed)) {
        throw new ReopenStepFormError('decomposition frontier finished; coverage gaps remain');
      }
      return result;
    }

    if (agentsUsed >= AUTO_CONVERGENCE_AGENTS_PER_PASS) {
      throw new ReopenStepFormError(
        'automatic semantic-review safety budget reached; frontier remains',
      );
    }

    // Every assessor derives a bounded view from the same live node snapshot.
    // It first decides whether the leaf is already taskable and only then
    // decomposes it; compaction and breadth enforcement are provider-neutral.
    const dispatches = buildAutomaticConvergenceWave(
      d,
      nodes,
      frontier,
      agentsUsed,
      nextWave,
      await inputRequirements(ctx, d),
    );
    if (dispatches.length === 0) {
      throw new Error('Automatic plan convergence found a frontier but could not build a wave.');
    }
    throw new MiningWaveError(
      dispatches,
      `automatic semantic convergence: ${dispatches.length} node(s) (${agentsUsed + dispatches.length}/${AUTO_CONVERGENCE_AGENTS_PER_PASS})`,
    );
  },
};

import { eq } from 'drizzle-orm';
import { schema } from '@haive/database';
import { CHECK_RESULT_ROLES, STEP_ROLES } from '@haive/shared/step-outputs';
import { currentBuildStamp } from '../../../build-stamp.js';
import { TaskCancelledError, type StepContext } from '../../step-definition.js';
import { StepSupersededError } from '../../step-ownership.js';
import { readRole, type RoleRead } from '../../read-role.js';
import { checkResultOutput } from '../../read-check-result.js';
import { isCappedCoverage, isContradictoryBrowserPass } from '@haive/shared/review';
import type {
  VerificationCheck,
  VerificationResult,
  VerificationStamp,
} from '../../verification-trailer.js';
import { loadPreviousStepOutput } from '../onboarding/_helpers.js';
import {
  partialCoverage,
  readCoverage,
  storedReviewOutput,
  type CoverageOutput,
} from './09-gate-2-verify-approval.js';
import { findingUpstream } from './_dependency-policy.js';
import { taskChangeFingerprint } from './_gate-house-rules.js';
import { runtimeSmokeVerdict } from './_runtime-smoke-verdict.js';
import { loadVerificationFreshness, type VerificationFreshness } from './_verification-stamps.js';

const GATE2 = '09-gate-2-verify-approval';

type Stored = Record<string, unknown>;
/** The row a result was read from; `output` is what that step's adapter gives gate 2. */
export interface CheckSource {
  stepId: string;
  round: number;
  status: string;
  output: Stored;
  /** The verify row's detect: an unticked command's output reads like one never detected. */
  detect?: Stored;
}
export interface VerificationInputs {
  round: number;
  build: string | null;
  verify: CheckSource | null;
  testManagement: CheckSource | null;
  validation: CheckSource | null;
  browser: CheckSource | null;
  review: CheckSource | null;
  qa: CheckSource | null;
  gate2: CheckSource | null;
  freshness: VerificationFreshness[];
}

const record = (v: unknown): Stored =>
  v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Stored) : {};
const list = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const partial = (coverage: unknown): boolean =>
  partialCoverage(readCoverage(coverage as CoverageOutput | undefined));

// A filtered rerun can pass for routing while proving only part of the change.
const hasFlakyRerun = (o: Stored) =>
  list(o.testReruns).some((rerun) => record(rerun).classification === 'flaky');

function slotResults(
  o: Stored,
  detect: Stored = {},
): Record<'tests' | 'lint' | 'typecheck', VerificationResult> {
  const offSlots = list(o.offSlots);
  const ran = (name: string) => o[name] != null && record(o[name]).ran !== false;
  const noneRan = !['test', 'lint', 'phpLint', 'typecheck'].some(ran);
  const result = (name: string): VerificationResult => {
    if (noneRan) return 'not_run';
    const slot = record(o[name]);
    if (!ran(name))
      return offSlots.includes(name) || slot.note || detect[name] != null ? 'not_run' : 'none';
    if (name === 'test' && slot.passed === true && hasFlakyRerun(o)) return 'not_run';
    return slot.passed === false ? 'failed' : slot.passed === true ? 'passed' : 'not_run';
  };
  const lint = [result('lint'), result('phpLint')];
  return {
    tests: result('test'),
    lint: (['failed', 'not_run', 'passed'] as const).find((r) => lint.includes(r)) ?? 'none',
    typecheck: result('typecheck'),
  };
}

function smokeResult(o: Stored): VerificationResult {
  if (!o.runtimeSmoke) return 'none';
  const s = record(o.runtimeSmoke);
  const verdict = runtimeSmokeVerdict({
    ran: s.ran === true,
    passed: s.passed === true ? true : s.passed === false ? false : null,
    httpStatus: typeof s.httpStatus === 'number' ? s.httpStatus : null,
  });
  return { pass: 'passed', fail: 'failed', unsure: 'not_run', skip: 'none' }[
    verdict
  ] as VerificationResult;
}

function testManagementResult(o: Stored): VerificationResult {
  if (!o.action || o.action === 'skip') return 'not_run';
  if (o.testsPassed === false) return 'failed';
  // A pass over a report the tester wrote unreadably does not cover the tests that
  // report may have added or changed, so it proves only part of the change.
  if (o.incomplete === true || hasFlakyRerun(o)) return 'not_run';
  return o.testsPassed === true ? 'passed' : 'not_run';
}

function validationResult(o: Stored): VerificationResult {
  if (o.verdict === 'ISSUES_FOUND') return 'failed';
  const c = record(o.changedFilesCoverage);
  const incomplete =
    o.exhaustedBudget === true ||
    o.converged === false ||
    c.scanFailed === true ||
    isCappedCoverage(c);
  return o.verdict === 'VALID' && !incomplete ? 'passed' : 'not_run';
}

function browserResult(o: Stored): VerificationResult {
  if (o.method === 'manual' || o.method === 'skip' || o.skipped === true || o.ran !== true)
    return 'not_run';
  if (o.verificationIncomplete === true) return 'not_run';
  if (isContradictoryBrowserPass(o)) return 'not_run';
  if (!['mcp', 'interactive', 'headless', 'direct'].includes(o.method as string)) return 'not_run';
  return o.passed === true ? 'passed' : o.passed === false ? 'failed' : 'not_run';
}

function reviewResult(o: Stored): VerificationResult {
  const review = storedReviewOutput(o);
  if (review.reviewed !== true) return 'not_run';
  if (review.blocking === true) return 'failed';
  if (review.reviewIncomplete === true) return 'not_run';
  const upstream = [
    ...(review.peer?.findings ?? []),
    ...(review.security?.findings ?? []),
    ...(review.extraLenses ?? []).flatMap((lens) => lens.findings ?? []),
  ].some((finding) => !finding.refuted && findingUpstream(finding));
  if (review.advisoryVerdict === true || upstream) return 'failed';
  return partial(review.coverage) ? 'not_run' : 'passed';
}

function qaResult(o: Stored): VerificationResult {
  if (o.ran !== true) return 'not_run';
  if (o.blocking === true) return 'failed';
  return o.qaIncomplete === true || partial(o.coverage) ? 'not_run' : 'passed';
}

/** What each check found about the tree gate 3 is about to commit. Pure. */
export function buildVerificationStamp(input: VerificationInputs): VerificationStamp {
  const entry = (stepId: string) => input.freshness.find((f) => f.stepId === stepId);
  const outdated = (f: VerificationFreshness) => f.state === 'stale' || f.state === 'unknown';
  const decision = entry(GATE2);
  const gate2 = input.gate2;
  const approved =
    gate2?.status === 'done' &&
    gate2.output.decision === 'approve' &&
    gate2.round === input.round &&
    !(decision?.round === input.round && outdated(decision));

  const settle = (source: CheckSource, result: VerificationResult): VerificationResult => {
    if (result !== 'passed' && result !== 'failed') return result;
    const own = entry(source.stepId);
    const stale =
      own && own.round === source.round
        ? outdated(own)
        : source.round < input.round || (decision !== undefined && outdated(decision));
    if (stale) return 'stale';
    return result === 'failed' && approved ? 'accepted_risk' : result;
  };
  const check = (
    source: CheckSource | null,
    result: (o: Stored) => VerificationResult,
  ): VerificationResult => {
    if (!source) return 'none';
    return source.status === 'done' ? settle(source, result(source.output)) : 'not_run';
  };

  const checks: Record<VerificationCheck, VerificationResult> = {
    tests: check(input.verify, (o) => slotResults(o, input.verify?.detect).tests),
    lint: check(input.verify, (o) => slotResults(o, input.verify?.detect).lint),
    typecheck: check(input.verify, (o) => slotResults(o, input.verify?.detect).typecheck),
    test_management: check(input.testManagement, testManagementResult),
    validation: check(input.validation, validationResult),
    browser: check(input.browser, browserResult),
    review: check(input.review, reviewResult),
    qa: check(input.qa, qaResult),
    smoke: check(input.verify, smokeResult),
  };
  const accepted =
    gate2?.status === 'done' && gate2.output.decision === 'approve' && gate2.round === input.round
      ? (list(gate2.output.acceptedBlocks) as NonNullable<VerificationStamp['acceptedBlocks']>)
      : [];
  return {
    version: 1,
    round: input.round,
    build: input.build,
    checks,
    ...(accepted.length ? { acceptedBlocks: accepted } : {}),
  };
}

function roleSource<R extends Parameters<typeof checkResultOutput>[0]['role']>(
  read: RoleRead<R>,
): CheckSource | null {
  if (!read.producer) return null;
  const { stepId, round, status } = read.producer;
  return {
    stepId,
    round: round ?? 0,
    status: status ?? 'done',
    output: record(checkResultOutput(read)),
  };
}

function rowSource(
  row: Awaited<ReturnType<typeof loadPreviousStepOutput>>,
  output: unknown = row?.output,
): CheckSource | null {
  if (!row) return null;
  return {
    stepId: row.stepId,
    round: row.round ?? 0,
    status: row.status ?? 'done',
    output: record(output),
  };
}

// The role read keeps only the keys its contract declares, and `testReruns` is not one of them.
function copyReruns(
  source: CheckSource,
  row: Awaited<ReturnType<typeof loadPreviousStepOutput>>,
): void {
  const reruns = record(row?.output).testReruns;
  if (Array.isArray(reruns)) source.output.testReruns = reruns;
}

function rethrowStop(err: unknown): void {
  if (err instanceof TaskCancelledError || err instanceof StepSupersededError) throw err;
}

/** Best-effort: null when the checks could not be read. */
export async function loadVerificationStamp(
  ctx: StepContext,
  currentFingerprint: () => Promise<string | null> = () => taskChangeFingerprint(ctx),
): Promise<VerificationStamp | null> {
  try {
    const round = ctx.round ?? 0;
    const verify = roleSource(await readRole(ctx, CHECK_RESULT_ROLES.verify, round));
    if (verify) {
      const row = await loadPreviousStepOutput(ctx.db, ctx.taskId, verify.stepId, round);
      verify.detect = record(row?.detect);
      copyReruns(verify, row);
    }
    const testManagement = roleSource(
      await readRole(ctx, CHECK_RESULT_ROLES.testManagement, round),
    );
    if (testManagement)
      copyReruns(
        testManagement,
        await loadPreviousStepOutput(ctx.db, ctx.taskId, testManagement.stepId, round),
      );
    const validation = roleSource(await readRole(ctx, CHECK_RESULT_ROLES.validation, round));
    if (validation) {
      // The role read derives this flag from the row's iterations alone; the stored output counts too.
      const row = await loadPreviousStepOutput(ctx.db, ctx.taskId, validation.stepId, round);
      if (record(row?.output).exhaustedBudget === true) validation.output.exhaustedBudget = true;
    }
    const browser = roleSource(await readRole(ctx, CHECK_RESULT_ROLES.browser, round));
    const reviewRow = await loadPreviousStepOutput(
      ctx.db,
      ctx.taskId,
      { role: STEP_ROLES.codeReview },
      round,
    );
    const review = rowSource(
      reviewRow,
      reviewRow?.outputCompatible === false
        ? { reviewed: true, reviewIncomplete: true }
        : reviewRow?.output,
    );
    const qa = roleSource(await readRole(ctx, CHECK_RESULT_ROLES.adversarialQa, round));
    const gate2 = rowSource(await loadPreviousStepOutput(ctx.db, ctx.taskId, GATE2, round));
    const freshness = await loadVerificationFreshness(ctx, currentFingerprint, {
      withGate2: true,
      allRounds: true,
    });
    return buildVerificationStamp({
      round,
      build: currentBuildStamp(),
      verify,
      testManagement,
      validation,
      browser,
      review,
      qa,
      gate2,
      freshness,
    });
  } catch (err) {
    rethrowStop(err);
    ctx.logger.warn({ err }, 'verification stamp could not be built (non-fatal)');
    return null;
  }
}

/** Best-effort: off when the repository cannot be read. */
export async function loadVerificationTrailerEnabled(ctx: StepContext): Promise<boolean> {
  try {
    const task = await ctx.db.query.tasks.findFirst({
      where: eq(schema.tasks.id, ctx.taskId),
      columns: { repositoryId: true },
    });
    if (!task?.repositoryId) return false;
    const repo = await ctx.db.query.repositories.findFirst({
      where: eq(schema.repositories.id, task.repositoryId),
      columns: { verificationTrailerEnabled: true },
    });
    return repo?.verificationTrailerEnabled === true;
  } catch (err) {
    rethrowStop(err);
    ctx.logger.warn({ err }, 'verification trailer setting could not be read (non-fatal)');
    return false;
  }
}

/** Written after the commit landed, so a failure here must not fail the gate. */
export async function persistVerificationStamp(
  ctx: StepContext,
  stamp: VerificationStamp | null,
): Promise<void> {
  try {
    await ctx.db
      .update(schema.tasks)
      .set({ verificationStamp: stamp, updatedAt: new Date() })
      .where(eq(schema.tasks.id, ctx.taskId));
  } catch (err) {
    ctx.logger.warn({ err }, 'failed to persist the verification stamp');
  }
}

import { logger } from '@haive/shared';
import { lstatNoFollow, readFileNoFollow, writeFileNoFollow } from '@haive/shared/fs-safe';
import type { LimitOverrides } from '@haive/module-benchmarks/pack-codec';
import type { Materialized } from './protected-materialize.js';
import { snapshotTree } from './mutation.js';
import {
  cleanupJournalled,
  containerReservations,
  ownershipLabels,
  type CleanupReport,
  type DockerPort,
  type ResourceJournal,
} from './resource-owner.js';
import {
  VERIFY_LIMITS,
  VerifyRefusal,
  type FaultOrigin,
  type VerificationPlan,
} from './verify-plan.js';
import { ReportInvalid, parseJunit, type JunitCase } from './verify-report.js';
import {
  NOT_RUN_EXIT_CODES,
  assembleRecorded,
  buildInvocations,
  splitLintPaths,
  verifyDockerArgs,
  type Invocation,
  type InvocationResult,
  type VerifiedRecorded,
} from './verify-run.js';
import { isLintedFile } from './verification-paths.js';

const log = logger.child({ module: 'benchmark-protected-verify' });

/** The journal role of every container and network this supervisor creates. */
export const VERIFY_ROLE = 'verify';
const DEFAULT_RUN_MS = 120_000;
const DEFAULT_REPORT_BYTES = 4 * 1024 * 1024;
const CID_BYTES = 256;
const DOCKER_ID = /^[0-9a-f]{64}$/;
/** A report with an invalid byte sequence is not trusted: lossy decoding would change names.
 * `ignoreBOM` keeps a leading mark in the text, where the strict reader refuses it. */
const UTF8_STRICT = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

export type VerificationEvidence = {
  id: string;
  kind: Invocation['kind'];
  containerName: string;
  containerId?: string;
  exitCode: number | null;
  timedOut: boolean;
  aborted: boolean;
  reportBytes?: number;
  /** A fixed code, never report text. */
  reportInvalid?: string;
  /** Who caused the invocation to leave no usable result; unset when it left one. */
  fault?: FaultOrigin;
};

/** The health canary: the same protected plan run on the pack's reference tree before the candidate. */
export type CanaryEvidence = {
  /** `passed` only when every test, lint and command passed from a completed container run;
   * `failed` when a step ran and did not pass; `unavailable` when the harness produced no result. */
  status: 'passed' | 'failed' | 'unavailable';
  /** A fixed code naming the failing lane, `no_result`, or the reference run's unavailable reason. */
  reason: string | null;
  invocations: VerificationEvidence[];
  cleanup: 'verified' | 'unverified';
  /** True whenever the canary's cleanup is unverified: its (reference) scratch must NOT be released. */
  retainScratch: boolean;
};

export type ProtectedVerifyEvidence = {
  invocations: VerificationEvidence[];
  cleanup: 'verified' | 'unverified';
  treeHash: { before: string; after: string | null };
  /** True whenever cleanup is unverified: the caller must then NOT release the scratch. When the
   * canary's cleanup was the unverified one, the candidate's scratch was never used, but the
   * reference's is (`canary.retainScratch`): retain both. */
  retainScratch: boolean;
  /** Absent when no reference tree was given. */
  canary?: CanaryEvidence;
};

/** `invalid`: the candidate's own fault stopped the verification (see `verdictOfRefusal` for the
 * materialization refusals that happen before this runs). `unavailable`: the verifier's. */
export type ProtectedVerifyResult =
  | {
      status: 'ok';
      recorded: VerifiedRecorded;
      evidence: ProtectedVerifyEvidence;
      /** Outcomes recorded `failed` because the candidate's own run faulted after a passing canary. */
      candidateFaults?: number;
    }
  | { status: 'invalid'; reason: string; evidence: ProtectedVerifyEvidence }
  | { status: 'unavailable'; reason: string; evidence: ProtectedVerifyEvidence };

/**
 * `hiddenInstalled` is the constant true: materialization writes every planned hidden file before
 * the first container and the grading tree is a read-only bind under uid 65534; the grading and
 * vendor trees are not re-hashed after the run. `actualFiles` must list files that exist in the
 * candidate tree (a deleted file listed there is linted from a missing path and recorded failed);
 * the supervisor lints `.php` files and those ending in `lintExtensions`, the same list the
 * materializations were given.
 *
 * Contract: `journal` must be dedicated to this verification unless `limits.cleanup.role` is
 * `VERIFY_ROLE`: `cleanupJournalled` settles EVERY journalled container, network and volume, and a
 * foreign unsettled entry makes the run `cleanup_unverified`. With the role only this run's entries
 * are settled. A `Materialized` is single use: a second run on it is refused by the
 * pre-existing report slot and cidfile. The caller re-checks its own signal after an `ok`.
 *
 * `reference` is a fresh materialization (same plan and vendor) of the tree the pack declares passes
 * its own tests. When given, the same plan runs on it FIRST as a health canary, with the same image,
 * limits, docker port, journal and signal: only a passing canary lets a candidate crash, early exit or
 * timeout be recorded `failed` instead of `unavailable`. Without one nothing changes.
 */
export type ProtectedVerifyInput = {
  materialized: Materialized;
  reference?: Materialized;
  vendorAnchor: string;
  plan: VerificationPlan;
  actualFiles: string[];
  reportedFiles: string[];
  lintExtensions?: readonly string[];
  docker: DockerPort;
  journal: ResourceJournal;
  signal?: AbortSignal;
  limits?: {
    runMs?: number;
    reportBytes?: number;
    /** Candidate-named lint paths, safe and unsafe each; default `VERIFY_LIMITS.lint`. */
    lint?: number;
    /** The record bounds; the grader's own by default. */
    record?: LimitOverrides;
    cleanup?: { commandTimeoutMs?: number; totalMs?: number; role?: string };
  };
};

type PortResult = {
  exitCode: number | null;
  timedOut: boolean;
  started: boolean;
  outputLimited: boolean;
};

/** A port that rejects or returns garbage proves nothing: the run did not complete. */
function sanePortResult(value: unknown): PortResult {
  const v = value as {
    exitCode?: unknown;
    timedOut?: unknown;
    started?: unknown;
    outputLimited?: unknown;
  } | null;
  if (v === null || typeof v !== 'object')
    return { exitCode: null, timedOut: false, started: false, outputLimited: false };
  const exitCode =
    typeof v.exitCode === 'number' && Number.isInteger(v.exitCode) ? v.exitCode : null;
  return {
    exitCode,
    timedOut: v.timedOut === true,
    started: v.started === true,
    outputLimited: v.outputLimited === true,
  };
}

const cleanupVerified = (report: CleanupReport): boolean =>
  report.unverified.length === 0 && report.refused.length === 0;

/** Only this invocation's own report file, the host-created one bound at `/report/junit.xml`: an
 * oversize file is refused. `fault` names who left no usable report: the run that wrote it (an
 * empty, malformed or oversize file) is the candidate's. A bound file's leaf type cannot be changed
 * from inside the container, so a gone file, a link, a special file or any read error is the verifier's. */
async function readReport(
  reportRoot: string,
  slot: string,
  invocation: Invocation,
  maxBytes: number,
): Promise<{ cases: JunitCase[] | null; bytes?: number; invalid?: string; fault?: FaultOrigin }> {
  try {
    const read = await readFileNoFollow(reportRoot, slot, { strict: true, maxBytes });
    if (read === null) return { cases: null, invalid: 'missing', fault: 'harness' };
    if (read.size === 0) return { cases: null, invalid: 'missing', fault: 'candidate' };
    if (read.truncated)
      return { cases: null, bytes: read.size, invalid: 'limit', fault: 'candidate' };
    let text: string;
    try {
      text = UTF8_STRICT.decode(read.data);
    } catch {
      return { cases: null, invalid: 'unreadable', fault: 'candidate' };
    }
    const cases = parseJunit(text, { mountRoot: invocation.mountRoot, maxBytes });
    return { cases, bytes: read.size };
  } catch (err) {
    if (err instanceof ReportInvalid) return { cases: null, invalid: err.code, fault: 'candidate' };
    return { cases: null, invalid: 'unreadable', fault: 'harness' };
  }
}

async function readContainerId(root: string, file: string): Promise<string | undefined> {
  try {
    const read = await readFileNoFollow(root, file, { maxBytes: CID_BYTES });
    const id = read?.data.toString('utf8').trim();
    return id !== undefined && DOCKER_ID.test(id) ? id : undefined;
  } catch {
    return undefined;
  }
}

type Target = {
  materialized: Materialized;
  actualFiles: string[];
  reportedFiles: string[];
  canaryPassed: boolean;
};

async function runPlan(
  input: ProtectedVerifyInput,
  target: Target,
): Promise<ProtectedVerifyResult> {
  const { docker, journal, signal } = input;
  const { materialized } = target;
  const maxLint = input.limits?.lint ?? VERIFY_LIMITS.lint;
  const runMs = input.limits?.runMs ?? DEFAULT_RUN_MS;
  const reportBytes = input.limits?.reportBytes ?? DEFAULT_REPORT_BYTES;
  const cleanupLimits = input.limits?.cleanup ?? {};
  const evidence: ProtectedVerifyEvidence = {
    invocations: [],
    cleanup: 'verified',
    treeHash: { before: materialized.treeHash, after: null },
    retainScratch: false,
  };
  const settle = (status: 'invalid' | 'unavailable', reason: string): ProtectedVerifyResult => {
    if (evidence.cleanup === 'unverified') evidence.retainScratch = true;
    return { status, reason, evidence };
  };
  const unavailable = (reason: string) => settle('unavailable', reason);

  // An abort is the verifier's: it wins over a candidate-fault verdict below. Nothing has started.
  if (signal?.aborted) return unavailable('aborted');

  let invocations: Invocation[];
  let rejectedLint: string[];
  try {
    const { safe, unsafe } = splitLintPaths(
      target.actualFiles.filter((file) => isLintedFile(file, input.lintExtensions)),
    );
    rejectedLint = unsafe;
    invocations = buildInvocations(input.plan, safe, new Set(materialized.droppedFiles), maxLint);
    // Candidate-named files past the cap, lintable or not: nothing is started for them. After the
    // plan check, so a plan fault of the verifier's is never reported as the candidate's.
    if (unsafe.length > maxLint) return settle('invalid', 'lint_limit');
  } catch (err) {
    if (err instanceof VerifyRefusal && err.origin === 'candidate')
      return settle('invalid', `lint_${err.code}`);
    return unavailable(err instanceof VerifyRefusal ? err.code : 'invalid_plan');
  }

  const reservations = containerReservations(journal);
  const cleanup = () => cleanupJournalled(journal, docker, cleanupLimits);
  const results: InvocationResult[] = [];
  let aborted = false;
  let stop: string | null = null;

  for (const [n, invocation] of invocations.entries()) {
    if (signal?.aborted) {
      aborted = true;
      break;
    }
    const slot = String(n);
    const cidName = `cid-${n}`;
    const row: VerificationEvidence = {
      id: invocation.id,
      kind: invocation.kind,
      containerName: '',
      exitCode: null,
      timedOut: false,
      aborted: false,
    };
    evidence.invocations.push(row);
    let argv: string[] | null = null;
    try {
      row.containerName = await reservations.reserve(VERIFY_ROLE);
      if ((await lstatNoFollow(materialized.root, cidName)) !== null)
        throw new VerifyRefusal('path_collision');
      if (invocation.reportFile !== null) {
        if ((await lstatNoFollow(materialized.report, slot)) !== null)
          throw new VerifyRefusal('path_collision');
        await writeFileNoFollow(materialized.report, slot, '', {
          mode: 'create-exclusive',
          fileMode: 0o666,
        });
      }
      argv = verifyDockerArgs({
        name: row.containerName,
        cidFile: `${materialized.root}/${cidName}`,
        image: input.plan.image,
        candidate: materialized.candidate,
        grading: materialized.grading,
        dropped: materialized.dropped,
        vendor: input.vendorAnchor,
        report: `${materialized.report}/${slot}`,
        labels: ownershipLabels(journal.identity, VERIFY_ROLE),
        invocation,
      });
    } catch (err) {
      if (row.containerName === '') {
        stop = 'journal_unavailable';
        log.debug({ index: n }, 'container reservation failed');
        break;
      }
      log.debug({ index: n, code: err instanceof VerifyRefusal ? err.code : 'io' }, 'not started');
    }

    let result: PortResult = {
      exitCode: null,
      timedOut: false,
      started: false,
      outputLimited: false,
    };
    const kill: { run: Promise<CleanupReport> | null } = { run: null };
    const onAbort = () => {
      kill.run ??= cleanup();
    };
    if (argv !== null && !signal?.aborted) {
      signal?.addEventListener('abort', onAbort, { once: true });
      const pending = (async () => {
        try {
          return sanePortResult(await docker(argv, { timeoutMs: runMs }));
        } catch {
          stop = 'docker_failed';
          return { exitCode: null, timedOut: false, started: false, outputLimited: false };
        }
      })();
      result = await pending;
      signal?.removeEventListener('abort', onAbort);
      if (kill.run !== null) await kill.run;
    }
    if (signal?.aborted) {
      aborted = true;
      row.aborted = true;
    }

    // A refused invocation launched nothing, so whatever its cidfile holds is not its container.
    const id = argv === null ? undefined : await readContainerId(materialized.root, cidName);
    if (id !== undefined) {
      row.containerId = id;
      await journal.created(row.containerName, id).catch(() => undefined);
    } else if (argv !== null) {
      // No id on record: a container the daemon created after an early abort cleanup marked the
      // entry removed must be found by name again by the awaited cleanup below.
      await journal.mark(row.containerName, 'intended').catch(() => undefined);
    }
    const report = await cleanup();
    if (!cleanupVerified(report)) {
      evidence.cleanup = 'unverified';
      stop = 'cleanup_unverified';
    }

    row.exitCode = result.exitCode;
    row.timedOut = result.timedOut;
    const completed =
      argv !== null &&
      !result.timedOut &&
      !result.outputLimited &&
      !row.aborted &&
      result.exitCode !== null &&
      !NOT_RUN_EXIT_CODES.has(result.exitCode);
    // Only a launched, unaborted run that ran out of time, flooded its output or exited with docker's
    // codes after the daemon's record shows it started is the candidate's; a refusal, an abort and a
    // port that returned nothing are the verifier's.
    let fault: FaultOrigin | undefined = completed
      ? undefined
      : argv !== null &&
          !row.aborted &&
          (result.timedOut ||
            result.outputLimited ||
            (result.started && result.exitCode !== null && NOT_RUN_EXIT_CODES.has(result.exitCode)))
        ? 'candidate'
        : 'harness';
    let cases: JunitCase[] | null = null;
    if (completed && invocation.reportFile !== null) {
      const read = await readReport(materialized.report, slot, invocation, reportBytes);
      cases = read.cases;
      if (read.bytes !== undefined) row.reportBytes = read.bytes;
      if (read.invalid !== undefined) row.reportInvalid = read.invalid;
      if (cases === null) fault = read.fault ?? 'harness';
    }
    if (fault !== undefined) row.fault = fault;
    results.push({
      id: invocation.id,
      kind: invocation.kind,
      completed,
      exitCode: completed ? result.exitCode : null,
      cases,
      ...(fault === undefined ? {} : { fault }),
    });
    log.debug({ index: n, kind: invocation.kind, completed }, 'invocation settled');
    if (stop !== null || aborted) break;
  }

  if (signal?.aborted) aborted = true;
  if (stop === 'cleanup_unverified') return unavailable(stop);

  let treeVerified = false;
  try {
    const tree = await snapshotTree(materialized.candidate, {
      limits: materialized.snapshotLimits,
    });
    evidence.treeHash.after = tree.hash;
    treeVerified = tree.violations.length === 0 && tree.hash === materialized.treeHash;
  } catch {
    treeVerified = false;
  }
  if (aborted) return unavailable('aborted');
  if (stop !== null) return unavailable(stop);

  const assembled = assembleRecorded({
    plan: input.plan,
    invocations,
    results,
    touched: materialized.touched,
    actualFiles: target.actualFiles,
    reportedFiles: target.reportedFiles,
    treeVerified,
    cleanupVerified: true,
    // Materialization wrote every planned hidden file; a plan without any is vacuously installed.
    hiddenInstalled: true,
    rejectedLint,
    canaryPassed: target.canaryPassed,
    recordBounds: input.limits?.record,
  });
  if (assembled.status !== 'ok') return settle(assembled.status, assembled.reason);
  return {
    status: 'ok',
    recorded: assembled.recorded,
    evidence,
    ...(assembled.candidateFaults === undefined
      ? {}
      : { candidateFaults: assembled.candidateFaults }),
  };
}

function canaryOf(run: ProtectedVerifyResult): CanaryEvidence {
  const base = {
    invocations: run.evidence.invocations,
    cleanup: run.evidence.cleanup,
    retainScratch: run.evidence.retainScratch,
  };
  if (run.status !== 'ok') return { ...base, status: 'unavailable', reason: run.reason };
  const { tests, lint, commands } = run.recorded;
  // An outcome the harness could not produce proves nothing about it; a test that ran and did not
  // pass says the reference is unhealthy. Every planned test, lint and command must pass.
  if (
    tests.length === 0 ||
    [...tests, ...lint, ...commands].some((o) => o.status === 'unavailable')
  )
    return { ...base, status: 'unavailable', reason: 'no_result' };
  if (tests.some((t) => t.status !== 'passed'))
    return { ...base, status: 'failed', reason: 'tests_not_passed' };
  if (lint.some((t) => t.status !== 'passed'))
    return { ...base, status: 'failed', reason: 'lint_not_passed' };
  if (commands.some((t) => t.status !== 'passed'))
    return { ...base, status: 'failed', reason: 'commands_not_passed' };
  return { ...base, status: 'passed', reason: null };
}

/**
 * Runs every invocation of the plan, strictly one after another, each in its own hardened
 * container with its own host-created report file. Only the runner-owned `junit.xml` of an
 * invocation is read; a report written by candidate code in the same process cannot be told from
 * a real one, which the design accepts. Never throws and never releases the scratch.
 *
 * Ordering on abort: stop launching, `cleanupJournalled` (kills the in-flight container so its
 * docker client exits), await the pending port promise, record the container id the cidfile now
 * holds, a second awaited `cleanupJournalled` that proves absence, then `unavailable('aborted')`.
 * The journal passed in must be dedicated to this run (see `ProtectedVerifyInput`), the
 * `Materialized` is used once, and a caller whose signal aborts after an `ok` result re-checks it.
 * Ordering on timeout: the docker client timeout only kills the CLI, so the container is removed
 * by the same awaited cleanup before the next invocation starts. That cleanup also removes a
 * container that finished by itself: verification runs without `--rm`.
 *
 * With a `reference` the canary runs first; an unverified canary cleanup ends the verification
 * there, and an abort stops the candidate run before it launches anything (the signal is checked
 * before every invocation): the candidate's containers never start. A candidate run that leaves no usable
 * result by its own fault is `failed` only after a passing canary; everything the verifier caused
 * (docker, cleanup, abort, journal, its own IO, a changed tree) is `unavailable` whatever the canary says.
 */
export async function runProtectedVerification(
  input: ProtectedVerifyInput,
): Promise<ProtectedVerifyResult> {
  const candidate = {
    materialized: input.materialized,
    actualFiles: input.actualFiles,
    reportedFiles: input.reportedFiles,
  };
  const reference = input.reference;
  if (reference === undefined) return runPlan(input, { ...candidate, canaryPassed: false });
  // Nothing has run yet, so the candidate's containers never start.
  const ended = (reason: string, canary?: CanaryEvidence): ProtectedVerifyResult => ({
    status: 'unavailable',
    reason,
    evidence: {
      invocations: [],
      cleanup: canary?.cleanup ?? 'verified',
      treeHash: { before: input.materialized.treeHash, after: null },
      retainScratch: canary?.cleanup === 'unverified',
      ...(canary === undefined ? {} : { canary }),
    },
  });
  // The canary proves the harness for THIS plan: a reference built from another plan, or the very
  // scratch the candidate runs in, proves nothing about it.
  if (
    reference.planSha256 !== input.materialized.planSha256 ||
    reference.root === input.materialized.root
  )
    return ended('reference_mismatch');
  const run = await runPlan(input, {
    materialized: reference,
    actualFiles: [],
    reportedFiles: [],
    canaryPassed: false,
  });
  const canary = canaryOf(run);
  if (canary.cleanup === 'unverified') return ended('cleanup_unverified', canary);
  if (canary.reason === 'docker_failed') return ended('docker_failed', canary);
  const result = await runPlan(input, { ...candidate, canaryPassed: canary.status === 'passed' });
  result.evidence.canary = canary;
  return result;
}

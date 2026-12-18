import { logger } from '@haive/shared';
import {
  chmodNoFollow,
  ensureDirNoFollow,
  lstatNoFollow,
  readFileNoFollow,
} from '@haive/shared/fs-safe';
import type { RecordedResult } from '@haive/module-benchmarks/graders';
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
import { VerifyRefusal, type VerificationPlan } from './verify-plan.js';
import { ReportInvalid, parseJunit, type JunitCase } from './verify-report.js';
import {
  NOT_RUN_EXIT_CODES,
  assembleRecorded,
  buildInvocations,
  splitLintPaths,
  verifyDockerArgs,
  type Invocation,
  type InvocationResult,
} from './verify-run.js';

const log = logger.child({ module: 'benchmark-protected-verify' });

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
};

export type ProtectedVerifyEvidence = {
  invocations: VerificationEvidence[];
  cleanup: 'verified' | 'unverified';
  treeHash: { before: string; after: string | null };
  /** True whenever cleanup is unverified: the caller must then NOT release the scratch. */
  retainScratch: boolean;
};

export type ProtectedVerifyResult =
  | {
      status: 'ok';
      recorded: Omit<RecordedResult, 'changedFiles'>;
      evidence: ProtectedVerifyEvidence;
    }
  | { status: 'unavailable'; reason: string; evidence: ProtectedVerifyEvidence };

/**
 * `hiddenInstalled` is the constant true: materialization writes every planned hidden file before
 * the first container and the grading tree is a read-only bind under uid 65534; the grading and
 * vendor trees are not re-hashed after the run. `actualFiles` must list files that exist in the
 * candidate tree (a deleted file listed there is linted from a missing path and recorded failed);
 * the supervisor lints `.php` files only, so a key whose lint extensions differ needs them
 * plumbed through (not built).
 *
 * Contract: `journal` must be dedicated to this verification, because `cleanupJournalled` settles
 * EVERY journalled container, network and volume and a foreign unsettled entry makes the run
 * `cleanup_unverified`. A `Materialized` is single use: a second run on it is refused by the
 * pre-existing report slot and cidfile. The caller re-checks its own signal after an `ok`.
 */
export type ProtectedVerifyInput = {
  materialized: Materialized;
  vendorAnchor: string;
  plan: VerificationPlan;
  actualFiles: string[];
  reportedFiles: string[];
  docker: DockerPort;
  journal: ResourceJournal;
  signal?: AbortSignal;
  limits?: {
    runMs?: number;
    reportBytes?: number;
    cleanup?: { commandTimeoutMs?: number; totalMs?: number };
  };
};

type PortResult = { exitCode: number | null; timedOut: boolean };

/** A port that rejects or returns garbage proves nothing: the run did not complete. */
function sanePortResult(value: unknown): PortResult {
  const v = value as { exitCode?: unknown; timedOut?: unknown } | null;
  if (v === null || typeof v !== 'object') return { exitCode: null, timedOut: false };
  const exitCode =
    typeof v.exitCode === 'number' && Number.isInteger(v.exitCode) ? v.exitCode : null;
  return { exitCode, timedOut: v.timedOut === true };
}

const cleanupVerified = (report: CleanupReport): boolean =>
  report.unverified.length === 0 && report.refused.length === 0;

/** Only this invocation's own `junit.xml`: a link, a non-regular file or an oversize file is refused. */
async function readReport(
  reportRoot: string,
  slot: string,
  invocation: Invocation,
  maxBytes: number,
): Promise<{ cases: JunitCase[] | null; bytes?: number; invalid?: string }> {
  try {
    const read = await readFileNoFollow(reportRoot, `${slot}/junit.xml`, {
      strict: true,
      maxBytes,
    });
    if (read === null) return { cases: null, invalid: 'missing' };
    if (read.truncated) return { cases: null, bytes: read.size, invalid: 'limit' };
    const cases = parseJunit(UTF8_STRICT.decode(read.data), {
      mountRoot: invocation.mountRoot,
      maxBytes,
    });
    return { cases, bytes: read.size };
  } catch (err) {
    return { cases: null, invalid: err instanceof ReportInvalid ? err.code : 'unreadable' };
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

/**
 * Runs every invocation of the plan, strictly one after another, each in its own hardened
 * container with its own fresh report directory. Only the runner-owned `junit.xml` of an
 * invocation is read; a report written by candidate code in the same process cannot be told from
 * a real one, which the design accepts. Never throws and never releases the scratch.
 *
 * Ordering on abort: stop launching, `cleanupJournalled` (kills the in-flight container so its
 * docker client exits), await the pending port promise, record the container id the cidfile now
 * holds, a second awaited `cleanupJournalled` that proves absence, then `unavailable('aborted')`.
 * The journal passed in must be dedicated to this run (see `ProtectedVerifyInput`), the
 * `Materialized` is used once, and a caller whose signal aborts after an `ok` result re-checks it.
 * Ordering on timeout: the docker client timeout only kills the CLI, so the container is removed
 * by the same awaited cleanup before the next invocation starts.
 */
export async function runProtectedVerification(
  input: ProtectedVerifyInput,
): Promise<ProtectedVerifyResult> {
  const { materialized, docker, journal, signal } = input;
  const runMs = input.limits?.runMs ?? DEFAULT_RUN_MS;
  const reportBytes = input.limits?.reportBytes ?? DEFAULT_REPORT_BYTES;
  const cleanupLimits = input.limits?.cleanup ?? {};
  const evidence: ProtectedVerifyEvidence = {
    invocations: [],
    cleanup: 'verified',
    treeHash: { before: materialized.treeHash, after: null },
    retainScratch: false,
  };
  const unavailable = (reason: string): ProtectedVerifyResult => {
    if (evidence.cleanup === 'unverified') evidence.retainScratch = true;
    return { status: 'unavailable', reason, evidence };
  };

  let invocations: Invocation[];
  let rejectedLint: string[];
  try {
    const { safe, unsafe } = splitLintPaths(
      input.actualFiles.filter((file) => file.endsWith('.php')),
    );
    rejectedLint = unsafe;
    invocations = buildInvocations(input.plan, safe, new Set(materialized.droppedFiles));
  } catch (err) {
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
      row.containerName = await reservations.reserve('verify');
      if ((await lstatNoFollow(materialized.root, cidName)) !== null)
        throw new VerifyRefusal('path_collision');
      if (invocation.reportFile !== null) {
        if ((await lstatNoFollow(materialized.report, slot)) !== null)
          throw new VerifyRefusal('path_collision');
        await ensureDirNoFollow(materialized.report, slot, { mode: 0o777 });
        await chmodNoFollow(materialized.report, slot, 0o777);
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
        labels: ownershipLabels(journal.identity, 'verify'),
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

    let result: PortResult = { exitCode: null, timedOut: false };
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
          return { exitCode: null, timedOut: false };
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
      !row.aborted &&
      result.exitCode !== null &&
      !NOT_RUN_EXIT_CODES.has(result.exitCode);
    let cases: JunitCase[] | null = null;
    if (completed && invocation.reportFile !== null) {
      const read = await readReport(materialized.report, slot, invocation, reportBytes);
      cases = read.cases;
      if (read.bytes !== undefined) row.reportBytes = read.bytes;
      if (read.invalid !== undefined) row.reportInvalid = read.invalid;
    }
    results.push({
      id: invocation.id,
      kind: invocation.kind,
      completed,
      exitCode: completed ? result.exitCode : null,
      cases,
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
  if (stop !== null) return unavailable(stop);
  if (aborted) return unavailable('aborted');

  const assembled = assembleRecorded({
    plan: input.plan,
    invocations,
    results,
    touched: materialized.touched,
    actualFiles: input.actualFiles,
    reportedFiles: input.reportedFiles,
    treeVerified,
    cleanupVerified: true,
    // Materialization wrote every planned hidden file; a plan without any is vacuously installed.
    hiddenInstalled: true,
    rejectedLint,
  });
  if (assembled.status === 'unavailable') return unavailable(assembled.reason);
  return { status: 'ok', recorded: assembled.recorded, evidence };
}

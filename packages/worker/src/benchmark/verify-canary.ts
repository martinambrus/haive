import { randomBytes, randomUUID } from 'node:crypto';
import path from 'node:path';
import type { Pack } from '@haive/module-benchmarks/contracts';
import { readGradingKey, type GradingKey } from '@haive/module-benchmarks/graders';
import { canonicalJson } from '@haive/module-benchmarks/pack-codec';
import {
  ensureDirNoFollow,
  fileIdentity,
  lstatNoFollow,
  openDirNoFollow,
  removeNoFollow,
  writeFileNoFollow,
} from '@haive/shared/fs-safe';
import { installId } from '@haive/shared/naming';
import { AuthoringRefusal, newPathParts } from './authoring-shared.js';
import { imagePresent, vendorMatches } from './contestant-composition.js';
import { productionDockerPort } from './docker-context.js';
import { assertJudgeEvidence } from './judge-evidence-authoring.js';
import { changedFiles, readTreeBlobs, snapshotTree, underViolation } from './mutation.js';
import { restoreBaseFromPack } from './pack-restore.js';
import { materializeVerification, type Materialized } from './protected-materialize.js';
import {
  VERIFY_ROLE,
  runProtectedVerification,
  type ProtectedVerifyResult,
  type VerificationEvidence,
} from './protected-verify.js';
import {
  BENCHMARK_LABEL,
  ResourceJournal,
  resolveIdentity,
  type DockerPort,
} from './resource-owner.js';
import type { ReplayDeps } from './replay.js';
import { loadVerificationSource, VerificationSourceRefusal } from './verification-source.js';

export interface VerifyCanaryInput {
  /** The validated pack; never modified. */
  pack: Pack;
  unitId: string;
  /** Absolute path of the vendor tree the plan pins. */
  vendorDir: string;
  /** Absolute path of a file to create exclusively (0600) with the per-case detail; never printed. */
  detailFile?: string;
  /** `detailFile` must lie outside it. */
  repoRoot: string;
  /** Parent of the private scratch directory every restored and materialized tree lives in. */
  scratchRoot: string;
  /** Default: the production docker port. */
  docker?: () => Promise<DockerPort>;
  /** Default: `restoreBaseFromPack`. */
  restoreBase?: ReplayDeps['restoreBase'];
  /** Read for the live install id and the docker selection; default `process.env`. */
  env?: Readonly<Record<string, string | undefined>>;
  /** Default: aborted by SIGINT and SIGTERM for the span of the run. */
  signal?: AbortSignal;
}

export type LaneCounts = { expected: number; passed: number; failed: number };

/** Codes and counts only; never a case id, plan, overlay, hidden or key text. */
export interface CanaryReport {
  /**
   * True iff the canary passed, the untouched base failed at least one expected test (a base that
   * never ran, or whose tests were unavailable, proves nothing) and cleanup was verified.
   */
  ok: boolean;
  canary: {
    status: 'passed' | 'failed' | 'unavailable';
    reason: string | null;
    invocations: number;
    faulted: number;
  };
  /** The untouched base, the candidate of the verification. */
  candidate: {
    status: 'ok' | 'invalid' | 'unavailable';
    reason: string | null;
    /** Every expected test passed: the plan cannot tell the base from the reference. */
    passesAll: boolean;
    tests: LaneCounts;
    lint: LaneCounts;
    commands: LaneCounts;
  };
  cleanup: 'verified' | 'unverified';
  /** Set only when cleanup is unverified: the scratch directory left in place. */
  retained?: string;
}

type Outcome = { id: string; status: string };

const rowOf = (e: VerificationEvidence) => ({
  id: e.id,
  kind: e.kind,
  exitCode: e.exitCode,
  timedOut: e.timedOut,
  aborted: e.aborted,
  ...(e.reportInvalid === undefined ? {} : { reportInvalid: e.reportInvalid }),
  ...(e.fault === undefined ? {} : { fault: e.fault }),
});

const lane = (expected: number, outcomes: readonly Outcome[]): LaneCounts => ({
  expected,
  passed: outcomes.filter((o) => o.status === 'passed').length,
  failed: outcomes.filter((o) => o.status === 'failed').length,
});

/** Aborts on SIGINT and SIGTERM until `dispose` is called. */
function signalAbort(): { signal: AbortSignal; dispose(): void } {
  const controller = new AbortController();
  const abort = () => controller.abort();
  process.on('SIGINT', abort);
  process.on('SIGTERM', abort);
  return {
    signal: controller.signal,
    dispose: () => {
      process.off('SIGINT', abort);
      process.off('SIGTERM', abort);
    },
  };
}

export async function runVerifyCanary(input: VerifyCanaryInput): Promise<CanaryReport> {
  const env = input.env ?? process.env;
  const detail = input.detailFile
    ? await newPathParts(input.detailFile, input.repoRoot, {
        inside: 'detail_inside_repo',
        unusable: 'detail_unusable',
      })
    : null;
  if (detail && (await lstatNoFollow(detail.parent, detail.name)) !== null)
    throw new AuthoringRefusal('detail_unusable');

  const root = await newPathParts(input.scratchRoot, input.repoRoot, {
    inside: 'scratch_inside_repo',
    unusable: 'scratch_unusable',
  });
  const rootInfo = await lstatNoFollow(root.parent, root.name).catch(() => null);
  if (rootInfo?.kind !== 'directory') throw new AuthoringRefusal('scratch_unusable');

  let source: ReturnType<typeof loadVerificationSource>;
  try {
    source = loadVerificationSource(input.pack);
  } catch (err) {
    if (err instanceof VerificationSourceRefusal) throw new AuthoringRefusal(err.code, err.detail);
    throw err;
  }
  const fixture = input.pack.manifest.inputs.fixtures.find((f) => f.unitId === input.unitId);
  if (!fixture) throw new AuthoringRefusal('unit_unknown');
  if (fixture.applyMode !== 'isolated-once') throw new AuthoringRefusal('unit_not_isolated');
  if (source.reference === null) throw new AuthoringRefusal('reference_absent');
  let key: GradingKey;
  try {
    key = readGradingKey(input.pack);
  } catch {
    throw new AuthoringRefusal('pack_invalid');
  }

  let live: string;
  try {
    live = installId(env);
  } catch {
    throw new AuthoringRefusal('install_invalid');
  }
  let docker: DockerPort;
  try {
    docker = await (input.docker ?? (() => productionDockerPort({ env })))();
  } catch {
    throw new AuthoringRefusal('docker_unavailable');
  }
  if (!(await imagePresent(docker, source.image))) throw new AuthoringRefusal('image_absent');
  if (!(await vendorMatches(input.vendorDir, source.plan.vendor.treeSha256)))
    throw new AuthoringRefusal('vendor_mismatch');

  // A killed canary leaves stopped containers and no journal outlives it. One invocation lasts
  // minutes, so a stopped one older than an hour is no live run's.
  await docker([
    'container',
    'prune',
    '--force',
    '--filter',
    `label=${BENCHMARK_LABEL.owner}=verify-canary`,
    '--filter',
    `label=${BENCHMARK_LABEL.role}=${VERIFY_ROLE}`,
    '--filter',
    'until=1h',
  ]).catch(() => undefined);

  const name = `.verify-canary-${randomBytes(8).toString('hex')}`;
  try {
    await ensureDirNoFollow(input.scratchRoot, name, { mode: 0o700 });
  } catch {
    throw new AuthoringRefusal('scratch_unusable');
  }
  const scratchParent = path.join(input.scratchRoot, name);
  const held: { release(): Promise<void> }[] = [];
  const abort = input.signal ? null : signalAbort();
  const restoreBase = input.restoreBase ?? restoreBaseFromPack;
  let retain = false;
  let result: ProtectedVerifyResult;
  try {
    const base = await restoreBase(input.pack, input.unitId, scratchParent);
    held.push(base);
    const candidate: Materialized = await materializeVerification({
      candidateAnchor: base.anchor,
      vendorAnchor: input.vendorDir,
      plan: source.plan,
      scratchParent,
    });
    held.push(candidate);
    const restore = await restoreBase(input.pack, input.unitId, scratchParent);
    held.push(restore);
    for (const [rel, text] of Object.entries(source.reference.overlay))
      await writeFileNoFollow(restore.anchor, rel, text, { createParents: true });
    const reference = await materializeVerification({
      candidateAnchor: restore.anchor,
      vendorAnchor: input.vendorDir,
      plan: source.plan,
      scratchParent,
    });
    held.push(reference);
    // After both materializations, so a tree past the snapshot limits keeps its named refusal.
    const before = await snapshotTree(base.anchor);
    const changed = changedFiles(before, await snapshotTree(restore.anchor));
    const blobs = await readTreeBlobs(restore.anchor, changed);
    const beforeByPath = new Map(before.files.map((f) => [f.path, f]));
    const originals = await readTreeBlobs(
      base.anchor,
      changed.flatMap((f) => beforeByPath.get(f.path) ?? []),
    );
    assertJudgeEvidence(
      key,
      input.unitId,
      changed.map((f) => {
        const file = { path: f.path, bytes: blobs.get(f.sha256)! };
        if (underViolation(before, f.path)) return file;
        const original = beforeByPath.get(f.path);
        return { ...file, base: original ? originals.get(original.sha256)! : null };
      }),
    );

    const journal = new ResourceJournal(
      resolveIdentity(
        { owner: 'verify-canary', experiment: randomUUID(), observation: randomUUID() },
        live,
      ),
    );
    result = await runProtectedVerification({
      materialized: candidate,
      reference,
      vendorAnchor: input.vendorDir,
      plan: source.plan,
      actualFiles: [],
      reportedFiles: [],
      docker,
      journal,
      signal: input.signal ?? abort!.signal,
    });
    retain = result.evidence.retainScratch || result.evidence.canary?.retainScratch === true;
  } finally {
    abort?.dispose();
    // A scratch whose cleanup is unverified may still be mounted by a container: it stays.
    if (!retain) {
      for (const item of held) await item.release().catch(() => undefined);
      const dir = await openDirNoFollow(input.scratchRoot, name).catch(() => null);
      if (dir) {
        try {
          await removeNoFollow(input.scratchRoot, name, {
            recursive: true,
            expectedDirectory: await fileIdentity(dir),
          });
        } catch {
          // The directory stays; the report says nothing more than that cleanup ran.
        } finally {
          await dir.close();
        }
      }
    }
  }

  const evidenceCanary = result.evidence.canary;
  const canary: CanaryReport['canary'] = evidenceCanary
    ? {
        status: evidenceCanary.status,
        reason: evidenceCanary.reason,
        invocations: evidenceCanary.invocations.length,
        faulted: evidenceCanary.invocations.filter((i) => i.fault !== undefined).length,
      }
    : {
        status: 'unavailable',
        reason: result.status === 'ok' ? null : result.reason,
        invocations: 0,
        faulted: 0,
      };
  const recorded: { tests: Outcome[]; lint: Outcome[]; commands: Outcome[] } =
    result.status === 'ok' ? result.recorded : { tests: [], lint: [], commands: [] };
  const expectedTests = source.plan.suites.reduce((n, suite) => n + suite.expect.length, 0);
  const tests = lane(expectedTests, recorded.tests);
  const passesAll = tests.passed === tests.expected;
  const cleanup: CanaryReport['cleanup'] =
    result.evidence.cleanup === 'verified' && (evidenceCanary?.cleanup ?? 'verified') === 'verified'
      ? 'verified'
      : 'unverified';
  const report: CanaryReport = {
    ok: false,
    canary,
    candidate: {
      status: result.status,
      reason: result.status === 'ok' ? null : result.reason,
      passesAll,
      tests,
      lint: lane(source.plan.lint.length, recorded.lint),
      commands: lane(source.plan.commands.length, recorded.commands),
    },
    cleanup,
    ...(retain ? { retained: scratchParent } : {}),
  };
  // The counts of a lane exist only for a completed verdict, so `failed` is never read off a run that did not finish.
  report.ok = canary.status === 'passed' && tests.failed > 0 && cleanup === 'verified';

  if (detail) {
    const text = canonicalJson({
      canary: {
        status: canary.status,
        reason: canary.reason,
        invocations: (evidenceCanary?.invocations ?? []).map(rowOf),
      },
      candidate: {
        status: result.status,
        reason: report.candidate.reason,
        tests: recorded.tests.map(({ id, status }) => ({ id, status })),
        lint: recorded.lint.map(({ id, status }) => ({ id, status })),
        commands: recorded.commands.map(({ id, status }) => ({ id, status })),
        invocations: result.evidence.invocations.map(rowOf),
      },
    });
    try {
      await writeFileNoFollow(detail.parent, detail.name, text, {
        mode: 'create-exclusive',
        fileMode: 0o600,
      });
    } catch {
      throw new AuthoringRefusal('detail_unusable');
    }
  }
  return report;
}

import type { Grade, Pack, PackManifest, SecretLocation } from '@haive/module-benchmarks/contracts';
import { gradeInputSchema } from '@haive/module-benchmarks/contracts';
import {
  gradeCandidate,
  readGradingKey,
  toGradeDto,
  type GraderOptions,
} from '@haive/module-benchmarks/graders';
import type { FamilyMap, JudgeOptions } from '@haive/module-benchmarks/judge';
import {
  assertSafeData,
  canonicalJson,
  readPackDirectory,
  SecretRefusal,
  sha256,
} from '@haive/module-benchmarks/pack-codec';
import type { BenchmarkStore } from '@haive/module-benchmarks/store';
import { ArtifactRefusal, type ArtifactStore } from './artifacts.js';
import {
  createJudgedGrade,
  judgedReplayAction,
  type JudgedCode,
  type JudgedOutcome,
  type JudgedRowsPort,
} from './grade.js';
import type { JudgingPolicy } from './judging-policy.js';
import { assertReplayHead, headIdentity, readReplayHead, type ReplayHead } from './replay-head.js';
import {
  applyMutationManifest,
  MutationRefusal,
  snapshotTree,
  validateMutationManifest,
  type BlobReader,
} from './mutation.js';
import { openRunBundle, RUN_MEMBER } from './run-bundle.js';
import { parseVerifierEvidence } from './verifier-evidence.js';
import { loadVerificationSource, VerificationSourceRefusal } from './verification-source.js';
import { readdirNoFollow } from '@haive/shared/fs-safe';
import { snapshotCli } from './snapshot-cli.js';

export type ReplayRefusalCode =
  | JudgedCode
  | 'grade_head_ambiguous'
  | 'grade_head_changed'
  | 'judging_policy_missing'
  | 'judging_policy_invalid'
  | 'judge_store_unavailable'
  | 'run_missing'
  | 'run_not_finalized'
  | 'artifact_missing'
  | 'artifact_corrupt'
  | 'artifact_incomplete'
  | 'pack_mismatch'
  | 'tree_mismatch'
  | 'key_missing'
  | 'apply_unavailable'
  | 'restore_unavailable'
  | 'apply_build_mismatch'
  | 'identity_conflict'
  | 'grader_version_mismatch'
  | 'secret_refused'
  /** The replay key carries another verification plan than the one the run was verified under. */
  | 'verifier_plan_drift';

/** The code is the contract; the message is fixed display copy and never carries stored bytes. */
export class ReplayRefusal extends Error {
  constructor(
    readonly code: ReplayRefusalCode,
    readonly judged?: JudgedOutcome,
    readonly secretRefusal?: SecretLocation,
  ) {
    super(`Replay refused: ${code}`);
    this.name = 'ReplayRefusal';
  }
}

export type ReplayFixture = PackManifest['inputs']['fixtures'][number];

export interface ReplayGradeInput {
  pack: Pack;
  unitId: string;
  output: unknown;
  recorded: unknown;
  graderVersion: string;
  /** The head grade's own evidence cap, so a later default does not move a stored score. */
  graderOptions?: GraderOptions;
}

export interface ReplayGraded {
  grade: Grade;
  identity: string;
  /** The grade completes a pending one of the same key: it supersedes the head even under the run's own key. */
  supersedesPending?: boolean;
}

export interface ReplayDeps {
  headSnapshot?: { head: ReplayHead | null };
  store: Pick<BenchmarkStore, 'getRun' | 'getPack' | 'getGrade' | 'listGrades' | 'appendGrade'>;
  artifacts: Pick<ArtifactStore, 'getBundle' | 'putBundle' | 'packLocation'>;
  loadPack?: (location: { anchor: string; rel: string }) => Promise<Pack>;
  /** A fresh private copy of the pack's base tree; `release` removes it. */
  restoreBase: (
    pack: Pack,
    unitId: string,
    scratchParent: string,
  ) => Promise<{
    anchor: string;
    /** The directory name directly under `scratchParent` that holds the tree. */
    directory?: string;
    release(): Promise<void>;
  }>;
  parseAnswer: (fixture: ReplayFixture, answer: string) => unknown;
  grade?: (input: ReplayGradeInput) => ReplayGraded | Promise<ReplayGraded>;
  apply?: {
    build: string;
    run(input: { anchor: string; unitId: string; answer: Buffer }): Promise<{ output: Buffer }>;
  };
  scratchParent: string;
  builds: { apply: string | null; parser: string; grader: string };
}

/** What a replay does when the key's verification plan is not the run's: refuse, or grade the stored record anyway. */
export type PlanDriftMode = 'refuse' | 'regrade';

/** Recorded on a grade made against a plan other than the one that verified the run; the key's hash is null when it has no readable plan. */
export type PlanDrift = {
  mode: 'regrade';
  runPlanSha256: string;
  keyPlanSha256: string | null;
};

export interface ReplayRequest {
  runId: string;
  graderVersion: string;
  keyHash?: string;
  planDrift?: PlanDriftMode;
}

export interface ReplayResult {
  status: 'appended' | 'unchanged' | 'historical';
  keyHash: string;
  headIdentity: string | null;
  gradeIdentity: string;
  grade: Grade;
  trees: { base: string; pre: string; post: string | null } | null;
  artifactRef: string | null;
  planDrift?: PlanDrift;
}

/** Default grade port: the pure S5a graders only; a pending grade stays pending, no judge runs. */
export const defaultGrade = (input: ReplayGradeInput): ReplayGraded => {
  const candidate = gradeCandidate(
    readGradingKey(input.pack),
    input.unitId,
    input.output,
    input.recorded ?? undefined,
    input.graderOptions,
  );
  return { grade: toGradeDto(candidate), identity: candidate.identity };
};

const refuseArtifact = (err: unknown): never => {
  if (err instanceof ReplayRefusal) throw err;
  if (err instanceof ArtifactRefusal)
    throw new ReplayRefusal(err.code === 'missing' ? 'artifact_missing' : 'artifact_corrupt');
  throw err;
};

const isStoreError = (err: unknown, code: string): boolean =>
  err instanceof Error &&
  err.name === 'BenchmarkStoreError' &&
  (err as { code?: unknown }).code === code;

const keyPlanSha256 = (pack: Pack): string | null => {
  try {
    return loadVerificationSource(pack).planSha256;
  } catch (err) {
    if (err instanceof VerificationSourceRefusal) return null;
    throw err;
  }
};

export async function replayRun(deps: ReplayDeps, req: ReplayRequest): Promise<ReplayResult> {
  const run = await deps.store.getRun(req.runId);
  if (!run) throw new ReplayRefusal('run_missing');
  if (run.outcome === null || run.result === null) throw new ReplayRefusal('run_not_finalized');
  const result = run.result;
  if (result.artifactRef === null) throw new ReplayRefusal('artifact_missing');
  const { head } = await readReplayHead(deps.store, run.id, req.graderVersion);
  if (deps.headSnapshot && headIdentity(head) !== headIdentity(deps.headSnapshot.head))
    throw new ReplayRefusal('grade_head_changed');
  const keyHash = req.keyHash ?? head?.keyHash ?? run.keyHash;

  let view: ReturnType<typeof openRunBundle>;
  try {
    const bundle = await deps.artifacts.getBundle(result.artifactRef);
    if (bundle.manifest.subject.kind !== 'run' || bundle.manifest.subject.id !== run.id)
      throw new ReplayRefusal('artifact_corrupt');
    view = openRunBundle(bundle);
  } catch (err) {
    return refuseArtifact(err);
  }

  const row = await deps.store.getPack(run.packId, run.inputHash, keyHash);
  if (!row) throw new ReplayRefusal('key_missing');
  let pack: Pack;
  const location = deps.artifacts.packLocation(row.artifactRef);
  try {
    const load = deps.loadPack ?? ((l) => readPackDirectory(l.anchor, l.rel));
    pack = await load(location);
  } catch (err) {
    if (err instanceof ArtifactRefusal) return refuseArtifact(err);
    // The pack reader names an absent directory by message only; the held-descriptor listing
    // answers structurally (null when the directory is not there).
    if ((await readdirNoFollow(location.anchor, location.rel)) === null)
      throw new ReplayRefusal('artifact_missing');
    throw new ReplayRefusal('artifact_corrupt');
  }
  if (canonicalJson(pack.manifest) !== canonicalJson(row.manifest))
    throw new ReplayRefusal('pack_mismatch');
  const unitId = run.snapshot.unitId;
  const fixture = pack.manifest.inputs.fixtures.find((f) => f.unitId === unitId);
  if (!fixture) throw new ReplayRefusal('pack_mismatch');

  let answer: Buffer | null;
  let manifestBytes: Buffer | null;
  let verifierBytes: Buffer | null;
  let evidenceBytes: Buffer | null;
  try {
    answer = await view.answer();
    manifestBytes = await view.mutationManifest();
    verifierBytes = await view.verifier();
    evidenceBytes = await view.verifierEvidence();
  } catch (err) {
    return refuseArtifact(err);
  }
  if (answer === null) throw new ReplayRefusal('artifact_missing');
  // A truncated capture is not a grading input: grading it would grade the truncation.
  for (const name of [
    RUN_MEMBER.answer,
    RUN_MEMBER.mutationManifest,
    RUN_MEMBER.verifier,
    RUN_MEMBER.verifierEvidence,
  ])
    if (view.isComplete(name) === false) throw new ReplayRefusal('artifact_incomplete');
  let recorded: unknown = null;
  if (verifierBytes !== null) {
    try {
      recorded = JSON.parse(verifierBytes.toString('utf8'));
    } catch {
      throw new ReplayRefusal('artifact_corrupt');
    }
  }
  let planDrift: PlanDrift | null = null;
  // Evidence is optional (older bundles have none). One that is present must describe exactly this
  // verifier member, and a candidate fault graded `failed` needs the passing canary that justifies it.
  if (evidenceBytes !== null) {
    const evidence = parseVerifierEvidence(evidenceBytes);
    if (
      evidence === null ||
      evidence.recordSha256 !== (verifierBytes === null ? null : sha256(verifierBytes)) ||
      (evidence.candidateFaults > 0 && evidence.canary.status !== 'passed')
    )
      throw new ReplayRefusal('artifact_corrupt');
    if (evidence.planSha256 !== undefined) {
      const keyPlan = keyPlanSha256(pack);
      if (keyPlan !== evidence.planSha256) {
        if (req.planDrift !== 'regrade') throw new ReplayRefusal('verifier_plan_drift');
        planDrift = {
          mode: 'regrade',
          runPlanSha256: evidence.planSha256,
          keyPlanSha256: keyPlan,
        };
      }
    }
  }

  let gradedText = answer;
  let trees: ReplayResult['trees'] = null;
  if (fixture.applyMode === 'isolated-once') {
    if (manifestBytes === null) {
      if (result.preApplyHash !== null || result.postApplyHash !== null)
        throw new ReplayRefusal('artifact_missing');
    } else {
      if (result.postApplyHash !== null && !deps.apply)
        throw new ReplayRefusal('apply_unavailable');
      // The identity and the stored record name `builds.apply`; the port that runs must be it.
      if (result.postApplyHash !== null && deps.apply!.build !== deps.builds.apply)
        throw new ReplayRefusal('apply_build_mismatch');
      const scratch = await deps.restoreBase(pack, unitId, deps.scratchParent);
      let thrown: { err: unknown } | null = null;
      try {
        let manifest;
        try {
          manifest = validateMutationManifest(JSON.parse(manifestBytes.toString('utf8')));
        } catch {
          throw new ReplayRefusal('artifact_corrupt');
        }
        const base = await snapshotTree(scratch.anchor);
        if (base.violations.length || base.hash !== manifest.baseTreeHash)
          throw new ReplayRefusal('tree_mismatch');
        let blobFailure: ArtifactRefusal | null = null;
        const blobs: BlobReader = {
          get: async (sha) => {
            try {
              const data = await view.blob(sha);
              if (data === null) throw new ArtifactRefusal('missing');
              return data;
            } catch (err) {
              if (err instanceof ArtifactRefusal) blobFailure = err;
              throw err;
            }
          },
        };
        let pre;
        try {
          pre = await applyMutationManifest(scratch.anchor, manifest, blobs);
        } catch (err) {
          if (blobFailure) return refuseArtifact(blobFailure);
          if (err instanceof MutationRefusal) {
            if (err.code === 'base_mismatch' || err.code === 'result_mismatch')
              throw new ReplayRefusal('tree_mismatch');
            if (err.code === 'blob_missing') throw new ReplayRefusal('artifact_missing');
            throw new ReplayRefusal('artifact_corrupt');
          }
          throw err;
        }
        if (pre.hash !== result.preApplyHash) throw new ReplayRefusal('tree_mismatch');
        let post: string | null = null;
        if (result.postApplyHash !== null) {
          const applied = await deps.apply!.run({ anchor: scratch.anchor, unitId, answer });
          const after = await snapshotTree(scratch.anchor);
          if (after.violations.length || after.hash !== result.postApplyHash)
            throw new ReplayRefusal('tree_mismatch');
          post = after.hash;
          gradedText = applied.output;
        }
        trees = { base: base.hash, pre: pre.hash, post };
      } catch (err) {
        thrown = { err };
        throw err;
      } finally {
        // A release failure never replaces the error that is already in flight.
        try {
          await scratch.release();
        } catch (releaseErr) {
          if (!thrown) throw releaseErr;
        }
      }
    }
  }

  const headGrade = head
    ? await deps.store.getGrade(run.id, head.graderVersion, head.keyHash, head.replayIdentity)
    : null;
  const headLimits = headGrade?.breakdown.coverage?.limits as
    { maxExcerptChars?: unknown } | undefined;
  const cap = headLimits?.maxExcerptChars;
  const graded = await (deps.grade ?? defaultGrade)({
    pack,
    unitId,
    output: deps.parseAnswer(fixture, gradedText.toString('utf8')),
    recorded,
    graderVersion: req.graderVersion,
    ...(typeof cap === 'number' ? { graderOptions: { maxExcerptChars: cap } } : {}),
  });
  // The grade port stamps the grader's own version; a request for another one cannot be honoured.
  if (graded.grade.graderVersion !== req.graderVersion)
    throw new ReplayRefusal('grader_version_mismatch');
  const grade: Grade =
    planDrift === null
      ? graded.grade
      : { ...graded.grade, coverage: { ...(graded.grade.coverage ?? {}), planDrift } };
  const replayIdentity = sha256(
    canonicalJson({
      schemaVersion: 1,
      gradeIdentity: graded.identity,
      answerSha256: sha256(answer),
      mutationManifestSha256: manifestBytes === null ? null : sha256(manifestBytes),
      preApplyHash: result.preApplyHash,
      postApplyHash: result.postApplyHash,
      applyBuild: deps.builds.apply,
      parserBuild: deps.builds.parser,
      graderBuild: deps.builds.grader,
      verifierSha256: verifierBytes === null ? null : sha256(verifierBytes),
      // Only when the member exists, so a bundle without one keeps the identity it always had.
      ...(evidenceBytes === null ? {} : { verifierEvidenceSha256: sha256(evidenceBytes) }),
      graderVersion: req.graderVersion,
      keyHash,
      ...(planDrift === null ? {} : { planDrift }),
    }),
  );
  const gradeJson = canonicalJson(grade);

  const supersedes = head ? { runId: run.id, ...head } : null;

  const settle = async (): Promise<ReplayResult | null> => {
    const existing = await deps.store.getGrade(run.id, req.graderVersion, keyHash, replayIdentity);
    if (!existing) return null;
    if (canonicalJson(existing.breakdown) !== gradeJson)
      throw new ReplayRefusal('identity_conflict');
    await assertReplayHead(deps.store, run.id, req.graderVersion, head);
    return {
      status:
        head?.replayIdentity === replayIdentity && head.keyHash === keyHash
          ? 'unchanged'
          : 'historical',
      keyHash,
      headIdentity: head?.replayIdentity ?? null,
      gradeIdentity: replayIdentity,
      grade,
      trees,
      artifactRef: existing.artifactRef,
      ...(planDrift === null ? {} : { planDrift }),
    };
  };
  const already = await settle();
  if (already) return already;

  let artifactRef: string;
  const replayDoc = {
    schemaVersion: 1,
    gradeIdentity: graded.identity,
    replayIdentity,
    answerSha256: sha256(answer),
    mutationManifestSha256: manifestBytes === null ? null : sha256(manifestBytes),
    preApplyHash: result.preApplyHash,
    postApplyHash: result.postApplyHash,
    trees,
    builds: deps.builds,
    ...(evidenceBytes === null ? {} : { verifierEvidenceSha256: sha256(evidenceBytes) }),
    graderVersion: req.graderVersion,
    keyHash,
    ...(planDrift === null ? {} : { planDrift }),
  };
  const input = {
    runId: run.id,
    graderVersion: req.graderVersion,
    keyHash,
    replayIdentity,
    grade,
    applyBuild: deps.builds.apply,
    graderBuild: deps.builds.grader,
    supersedes,
    artifactRef: null as string | null,
  };
  try {
    assertSafeData(input);
    assertSafeData(replayDoc);
  } catch (err) {
    throw new ReplayRefusal(
      'secret_refused',
      undefined,
      err instanceof SecretRefusal ? err.secretRefusal : undefined,
    );
  }
  try {
    artifactRef = await deps.artifacts.putBundle({ kind: 'grade', id: run.id }, [
      {
        name: 'replay',
        bytes: Buffer.from(canonicalJson(replayDoc)),
        mediaType: 'application/json',
        complete: true,
      },
      {
        name: 'grade',
        bytes: Buffer.from(gradeJson),
        mediaType: 'application/json',
        complete: true,
      },
    ]);
  } catch (err) {
    if (err instanceof ArtifactRefusal && err.code === 'secret')
      throw new ReplayRefusal('secret_refused', undefined, err.secretRefusal);
    return refuseArtifact(err);
  }
  input.artifactRef = artifactRef;
  gradeInputSchema.parse(input);
  await assertReplayHead(deps.store, run.id, req.graderVersion, head);
  try {
    await deps.store.appendGrade(input, { expectedHead: head });
  } catch (err) {
    if (isStoreError(err, 'grade_head_changed')) throw new ReplayRefusal('grade_head_changed');
    if (!isStoreError(err, 'grade_exists')) throw err;
    const raced = await settle();
    if (!raced) throw err;
    return raced;
  }
  return {
    status: 'appended',
    keyHash,
    headIdentity: replayIdentity,
    gradeIdentity: replayIdentity,
    grade,
    trees,
    artifactRef,
    ...(planDrift === null ? {} : { planDrift }),
  };
}

export type JudgedReplayDeps = Omit<ReplayDeps, 'grade'> & {
  judged: {
    rows: JudgedRowsPort;
    map?: FamilyMap;
    judgeOptions?: JudgeOptions;
    policy?: JudgingPolicy;
    contextBindingHash?: string;
    requireCombined?: boolean;
  };
};
export type JudgedReplayRequest = ReplayRequest & {
  judge?: {
    observationIds: readonly [string, string];
    calibrationExperimentId?: string;
    calibrationSource?: import('@haive/module-benchmarks/contracts').CalibrationSource;
  };
};
export type JudgedReplayResult = ReplayResult & { judged: JudgedOutcome };

/** Replay with a judged grade: reads stored judge rows, never calls a model, a port that executes or a resolver. */
export async function replayJudgedRun(
  deps: JudgedReplayDeps,
  req: JudgedReplayRequest,
): Promise<JudgedReplayResult> {
  const run = await deps.store.getRun(req.runId);
  const port = createJudgedGrade({
    rows: deps.judged.rows,
    run: {
      id: req.runId,
      servedModel: run?.result?.servedModel ?? null,
      cli: snapshotCli(run?.snapshot.providerSnapshot),
      ...(run?.slotId ? { slotId: run.slotId } : {}),
    },
    ...(req.judge ? { judge: req.judge } : {}),
    ...(deps.judged.map ? { map: deps.judged.map } : {}),
    ...(deps.judged.judgeOptions ? { judgeOptions: deps.judged.judgeOptions } : {}),
    ...(deps.judged.policy ? { policy: deps.judged.policy } : {}),
    ...(deps.judged.contextBindingHash
      ? { contextBindingHash: deps.judged.contextBindingHash }
      : {}),
  });
  const result = await replayRun(
    {
      ...deps,
      grade: async (input) => {
        const graded = await port.grade(input);
        const outcome = port.outcome();
        if (deps.judged.requireCombined && judgedReplayAction(outcome) !== 'complete')
          throw new ReplayRefusal(outcome.code!, outcome);
        return graded;
      },
    },
    req,
  );
  return { ...result, judged: port.outcome() };
}

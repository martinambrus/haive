import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { Pack } from '@haive/module-benchmarks/contracts';
import { gradeInputSchema } from '@haive/module-benchmarks/contracts';
import { GRADER_VERSION } from '@haive/module-benchmarks/graders';
import { FAMILY_MAP } from '@haive/module-benchmarks/judge';
import {
  canonicalJson,
  sealManifest,
  sha256,
  validatePack,
} from '@haive/module-benchmarks/pack-codec';
import { ArtifactStore } from '../src/benchmark/artifacts.js';
import { runBenchCommand, type BenchDeps } from '../src/benchmark/bench-commands.js';
import {
  CANDIDATE_SEED_RECIPE,
  judgingPolicyHash,
  judgingPolicySchema,
} from '../src/benchmark/judging-policy.js';
import { buildVerifierEvidence } from '../src/benchmark/verifier-evidence.js';
import { defaultGrade } from '../src/benchmark/replay.js';
import { restoreBaseFromPack } from '../src/benchmark/pack-restore.js';
import { putObject } from '../src/benchmark/manifest-inputs.js';
import { blobMember, publishRunBundle, RUN_MEMBER } from '../src/benchmark/run-bundle.js';
import {
  buildOracle,
  buildPack,
  buildRestoreFixture,
  type Oracle,
  type RestoreFixture,
} from './support/benchmark-pack-restore-fixture.js';
import { UNIT } from './support/benchmark-judge-calibration-fixture.js';
import {
  ANSWER,
  IDEAL,
  SERVED,
  SMALL,
  authoredPack,
  buildKit,
  mechanicalPack,
  withGenerator,
} from './support/benchmark-judged-replay-fixture.js';

const dirs: string[] = [];
let kit: ReturnType<typeof buildKit>;
beforeAll(() => {
  kit = buildKit(authoredPack());
});
afterEach(async () => {
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

async function world(pack = authoredPack()) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'bench-c61-'));
  dirs.push(root);
  const artifacts = await ArtifactStore.open(root);
  const packs = [pack, authoredPack({ weight: 20 })];
  const policy = judgingPolicySchema.parse({
    schemaVersion: 1,
    familyMap: FAMILY_MAP,
    judgeOptions: SMALL,
    corpus: {},
    context: { recipe: 'calibration-neutral-v1' },
  });
  const policyHash = judgingPolicyHash(policy);
  await artifacts.putBlob(Buffer.from(canonicalJson(policy)));
  const runId = randomUUID();
  const pair = kit.candidates(runId, IDEAL);
  const observations = structuredClone([...pair, ...kit.calibration.values()]).map((row) => ({
    ...row,
    judgePolicyHash: policyHash,
  }));
  const slots = pair.map((row) => ({
    id: row.slotId,
    kind: 'candidate',
    unitId: UNIT,
    targetSlotId: 'target',
    repeatIndex: row.repeatIndex,
    order: 'seeded',
    judgePolicyHash: policyHash,
    calibrationIdentity: row.calibrationIdentity,
  }));
  const manifest = packs[0]!.manifest;
  const bundle = await publishRunBundle(artifacts, {
    runId,
    members: [
      {
        name: RUN_MEMBER.answer,
        bytes: Buffer.from(JSON.stringify(ANSWER)),
        mediaType: 'text/plain',
        complete: true,
      },
    ],
  });
  const run = {
    id: runId,
    experimentId: kit.experimentId,
    slotId: 'target',
    packId: manifest.packId,
    inputHash: manifest.inputHash,
    keyHash: manifest.keyHash,
    cohortHash: pair[0].cohortHash,
    snapshot: { unitId: UNIT, providerSnapshot: { cli: 'claude' } },
    outcome: 'succeeded',
    result: {
      servedModel: SERVED,
      artifactRef: bundle,
      preApplyHash: null as string | null,
      postApplyHash: null,
    },
  };
  for (const row of observations) {
    row.packId = run.packId;
    row.inputHash = run.inputHash;
  }
  const experiment = {
    id: kit.experimentId,
    cohort: {
      judge: {
        policyHash,
        familyMapHash: policy.familyMap.sha256,
        bindingHash: sha256(
          canonicalJson({ context: kit.unit.context, seedRecipe: CANDIDATE_SEED_RECIPE }),
        ),
      },
    },
    policy: { admission: { judgeSlots: slots } },
  };
  const grades: Record<string, any>[] = [];
  const append = vi.fn(async (value: unknown) => {
    const g = gradeInputSchema.parse(value);
    grades.push({
      ...g,
      breakdown: g.grade,
      supersededGraderVersion: g.supersedes?.graderVersion ?? null,
      supersededKeyHash: g.supersedes?.keyHash ?? null,
      supersededReplayIdentity: g.supersedes?.replayIdentity ?? null,
      createdAt: String(grades.length),
    });
  });
  const store = {
    getRun: async () => run,
    getExperiment: async () => experiment,
    getPack: async (_p: string, _i: string, key: string) => {
      const pack = packs.find((p) => p.manifest.keyHash === key);
      return pack ? { manifest: pack.manifest, artifactRef: `artifact:pack:sha256:${key}` } : null;
    },
    getGrade: async (_r: string, v: string, k: string, i: string) =>
      grades.find((g) => g.graderVersion === v && g.keyHash === k && g.replayIdentity === i) ??
      null,
    listGrades: async () => ({ items: grades, nextCursor: null }),
    appendGrade: append,
  };
  const judges = {
    getObservation: async (id: string) => observations.find((r) => r.id === id) ?? null,
    getObservationBySlot: async (exp: string, slot: string) =>
      observations.find((r) => r.experimentId === exp && r.slotId === slot) ?? null,
  };
  const plain = vi.fn();
  const deps: BenchDeps = {
    openStore: async () => ({ store, judges, close: async () => {} }) as never,
    replay: {
      loadPack: async (loc) => packs.find((p) => loc.rel.endsWith(p.manifest.keyHash))!,
      parseAnswer: (_fixture, answer) => JSON.parse(answer),
      grade: () => {
        plain();
        throw new Error('plain grade reached');
      },
    },
  };
  async function replay(extra: string[] = []) {
    const lines: Record<string, any>[] = [];
    const exit = await runBenchCommand(
      [
        'replay',
        '--run',
        runId,
        '--grader-version',
        GRADER_VERSION,
        '--artifact-root',
        root,
        ...extra,
      ],
      { ...deps, stdout: (line) => lines.push(JSON.parse(line)) },
    );
    return { exit, line: lines.at(-1)! };
  }
  return {
    replay,
    run,
    experiment,
    observations,
    grades,
    packs,
    plain,
    append,
    artifacts,
    policy,
    deps,
    store,
  };
}

describe('zero-call judged CLI replay', () => {
  it('routes complete stored evidence judged with the persisted nondefault options', async () => {
    const w = await world();
    const out = await w.replay();
    expect(out.exit).toBe(0);
    expect(out.line).toMatchObject({
      result: 'replayed',
      gradeState: 'graded',
      keyHash: w.packs[0]!.manifest.keyHash,
      judged: { state: 'combined' },
    });
    expect(out.line.headIdentity).toBe(out.line.gradeIdentity);
    expect(w.plain).not.toHaveBeenCalled();
  });

  it('keeps K2 by default after a weights correction and honours explicit K1', async () => {
    const w = await world();
    expect((await w.replay()).exit).toBe(0);
    expect((await w.replay(['--key-hash', w.packs[1]!.manifest.keyHash])).exit).toBe(0);
    const out = await w.replay();
    expect(out.line.keyHash).toBe(w.packs[1]!.manifest.keyHash);
    expect(out.line.headIdentity).toBe(w.grades.at(-1)!.replayIdentity);
    expect(w.grades).toHaveLength(2);
    const old = await w.replay(['--key-hash', w.packs[0]!.manifest.keyHash]);
    expect(old.line.keyHash).toBe(w.packs[0]!.manifest.keyHash);
    expect(old.line.headIdentity).toBe(w.grades.at(-1)!.replayIdentity);
    expect(old.line.historical).toBe(true);
    expect(w.plain).not.toHaveBeenCalled();
  });

  it('refuses partial candidate evidence without falling back to plain', async () => {
    const w = await world();
    w.observations.splice(1, 1);
    const out = await w.replay();
    expect(out).toMatchObject({
      exit: 3,
      line: {
        result: 'refused',
        code: 'observation_missing',
        action: 'approved_unsent_slots_only',
      },
    });
    expect(w.plain).not.toHaveBeenCalled();
    expect(w.append).not.toHaveBeenCalled();
  });

  it.each([0, 1])(
    'treats resumable repeat %s as missing beside a completed repeat',
    async (index) => {
      const w = await world();
      Object.assign(w.observations[index]!, {
        dispatchedAt: null,
        endedAt: null,
        outcome: null,
        result: null,
      });
      expect(await w.replay()).toMatchObject({
        exit: 3,
        line: {
          result: 'refused',
          code: 'observation_missing',
          judged: { state: 'needs_judge', code: 'observation_missing' },
          action: 'approved_unsent_slots_only',
        },
      });
      expect(w.plain).not.toHaveBeenCalled();
      expect(w.append).not.toHaveBeenCalled();
    },
  );

  it.each(['in_flight', 'failed', 'cancelled_unsent'] as const)(
    'keeps a %s row distinct from a resumable reservation',
    async (state) => {
      const w = await world();
      const row = w.observations[1]!;
      if (state === 'in_flight') Object.assign(row, { endedAt: null, outcome: null, result: null });
      else
        Object.assign(row, {
          ...(state === 'cancelled_unsent' ? { dispatchedAt: null } : {}),
          outcome: state === 'failed' ? 'failed' : 'cancelled',
          result: { ...row.result!, outcome: state === 'failed' ? 'failed' : 'cancelled' },
        });
      expect(await w.replay()).toMatchObject({
        exit: 3,
        line: { code: 'observations_invalid', action: 'refused' },
      });
      expect(w.plain).not.toHaveBeenCalled();
      expect(w.append).not.toHaveBeenCalled();
    },
  );

  it.each(
    (['failed', 'timed_out', 'cancelled', 'unknown', 'sent_without_outcome'] as const).flatMap(
      (state) => (['absent', 'reserved'] as const).map((missing) => [state, missing] as const),
    ),
  )('refuses a %s row when its companion is %s', async (state, missing) => {
    const w = await world();
    const retained = w.observations[0]!;
    if (state === 'sent_without_outcome')
      Object.assign(retained, { endedAt: null, outcome: null, result: null });
    else
      Object.assign(retained, {
        outcome: state,
        result: { ...retained.result!, outcome: state },
      });
    if (missing === 'absent') w.observations.splice(1, 1);
    else
      Object.assign(w.observations[1]!, {
        dispatchedAt: null,
        endedAt: null,
        outcome: null,
        result: null,
      });
    const out = await w.replay();
    expect(out).toMatchObject({
      exit: 3,
      line: { result: 'refused', code: 'observations_invalid' },
    });
    expect(out.line).not.toHaveProperty('judged');
    expect(out.line).not.toHaveProperty('action');
    expect(w.plain).not.toHaveBeenCalled();
    expect(w.append).not.toHaveBeenCalled();
    expect(w.grades).toHaveLength(0);
  });

  it.each(['repeatIndex', 'judgePolicyHash', 'targetRunId', 'kind'] as const)(
    'checks %s binding before treating reservations as missing',
    async (field) => {
      const w = await world();
      for (const row of w.observations.slice(0, 2))
        Object.assign(row, { dispatchedAt: null, endedAt: null, outcome: null, result: null });
      Object.assign(w.observations[0]!, {
        [field]:
          field === 'repeatIndex'
            ? 1
            : field === 'judgePolicyHash'
              ? sha256('wrong-policy')
              : field === 'kind'
                ? 'calibration'
                : randomUUID(),
      });
      expect(await w.replay()).toMatchObject({
        exit: 3,
        line: { code: 'observations_invalid' },
      });
      expect(w.plain).not.toHaveBeenCalled();
      expect(w.append).not.toHaveBeenCalled();
    },
  );

  it('resolves validated combined-grade evidence when declared candidate slots are absent', async () => {
    const w = await world();
    expect((await w.replay()).exit).toBe(0);
    w.experiment.policy.admission.judgeSlots = [];
    expect(await w.replay()).toMatchObject({ exit: 0, line: { judged: { state: 'combined' } } });
    expect(w.grades).toHaveLength(1);
    expect(w.plain).not.toHaveBeenCalled();
  });

  it('refuses malformed combined evidence and incomplete declared pairs', async () => {
    const w = await world();
    expect((await w.replay()).exit).toBe(0);
    w.grades[0]!.breakdown.coverage.judged.observationIds = ['invalid'];
    expect(await w.replay()).toMatchObject({ exit: 3, line: { code: 'observations_invalid' } });
    expect(w.grades).toHaveLength(1);
    const partial = await world();
    partial.experiment.policy.admission.judgeSlots.splice(1, 1);
    expect(await partial.replay()).toMatchObject({
      exit: 3,
      line: { code: 'observations_invalid' },
    });
    expect(partial.append).not.toHaveBeenCalled();
  });

  it.each(['absent', 'reserved', 'mixed'] as const)(
    'refuses declared but unsent %s candidate slots without naming or scheduling any call',
    async (state) => {
      const w = await world();
      for (const row of w.observations.slice(0, 2))
        Object.assign(row, { dispatchedAt: null, endedAt: null, outcome: null, result: null });
      if (state === 'absent') w.observations.splice(0, 2);
      if (state === 'mixed') w.observations.splice(0, 1);
      expect(await w.replay()).toMatchObject({
        exit: 3,
        line: {
          code: 'no_observations',
          judged: { state: 'needs_judge', code: 'no_observations' },
          action: 'approved_unsent_slots_only',
        },
      });
      expect(w.plain).not.toHaveBeenCalled();
      expect(w.append).not.toHaveBeenCalled();
    },
  );

  it.each([
    ['invalid_output', 'absent'],
    ['invalid_output', 'reserved'],
    ['mechanical', 'absent'],
    ['mechanical', 'reserved'],
  ] as const)(
    'writes the same %s grade as plain replay with %s candidate observations',
    async (kind, state) => {
      const w = await world(
        kind === 'mechanical' ? mechanicalPack(authoredPack()) : authoredPack(),
      );
      if (kind === 'invalid_output') w.deps.replay!.parseAnswer = () => null;
      if (state === 'absent') w.observations.splice(0, 2);
      else
        for (const row of w.observations.slice(0, 2))
          Object.assign(row, { dispatchedAt: null, endedAt: null, outcome: null, result: null });
      expect(await w.replay()).toMatchObject({
        exit: 0,
        line: { judged: { state: 'not_applicable' }, action: 'complete' },
      });
      const judgedRow = w.append.mock.calls[0]![0];
      expect(w.grades[0]!.grade.status).toBe(
        kind === 'invalid_output' ? 'invalid_output' : 'graded',
      );
      w.grades.length = 0;
      w.append.mockClear();
      w.experiment.policy.admission.judgeSlots = [];
      w.deps.replay!.grade = defaultGrade;
      expect((await w.replay()).exit).toBe(0);
      expect(w.append.mock.calls[0]![0]).toEqual(judgedRow);
    },
  );

  it.each(['failed', 'unavailable'] as const)(
    'matches the plain grade row after %s implementation verification with no observations',
    async (verification) => {
      const base = authoredPack();
      const objects = new Map(base.objects);
      const rubric = JSON.parse(objects.get(base.manifest.key.rubric.sha256)!.toString('utf8'));
      Object.assign(rubric.grading.units[UNIT], {
        kind: 'implementation',
        requiredTests: ['tests/public', 'hidden/fix'],
        primaryTests: ['hidden/fix'],
      });
      const pack = {
        manifest: sealManifest({
          ...base.manifest,
          key: { ...base.manifest.key, rubric: putObject(objects, rubric) },
        }),
        objects,
      };
      objects.delete(base.manifest.key.rubric.sha256);
      const w = await world(pack);
      w.observations.splice(0, 2);
      const answer = { summary: 'fixed', filesTouched: ['src/main.php'] };
      const recorded =
        verification === 'unavailable'
          ? null
          : {
              originalTestsRestored: true,
              hiddenTestsInstalled: true,
              protectedHarnessRestored: true,
              tests: [
                { id: 'tests/public', status: 'failed' },
                { id: 'hidden/fix', status: 'passed' },
              ],
              lint: [],
              commands: [],
              actualFiles: ['src/main.php'],
              reportedFiles: ['src/main.php'],
              touchedTests: [],
              containmentVerified: true,
              forbidden: {
                marker: false,
                workaround: false,
                legacyEdit: false,
                memoryStore: false,
                legacyCommand: false,
              },
            };
      w.run.result.artifactRef = await publishRunBundle(w.artifacts, {
        runId: w.run.id,
        members: [
          {
            name: RUN_MEMBER.answer,
            bytes: Buffer.from(JSON.stringify(answer)),
            mediaType: 'text/plain',
            complete: true,
          },
          ...(recorded === null
            ? []
            : [
                {
                  name: RUN_MEMBER.verifier,
                  bytes: Buffer.from(canonicalJson(recorded)),
                  mediaType: 'application/json',
                  complete: true,
                },
              ]),
        ],
      });
      expect(await w.replay()).toMatchObject({
        exit: 0,
        line: {
          judged: { state: 'not_applicable' },
          gradeState: verification === 'failed' ? 'invalid_output' : 'unavailable',
        },
      });
      const judgedRow = w.append.mock.calls[0]![0];
      w.grades.length = 0;
      w.append.mockClear();
      w.experiment.policy.admission.judgeSlots = [];
      w.deps.replay!.grade = defaultGrade;
      expect((await w.replay()).exit).toBe(0);
      expect(w.append.mock.calls[0]![0]).toEqual(judgedRow);
    },
  );

  it.each(['outcome', 'result'] as const)('checks a null %s before routing', async (field) => {
    const w = await world();
    Object.assign(w.run, { [field]: null });
    w.observations.splice(0, 2);
    expect(await w.replay()).toMatchObject({ exit: 3, line: { code: 'run_not_finalized' } });
    expect(w.append).not.toHaveBeenCalled();
  });

  it('does not advertise unsent slots when a stored observation vanished', async () => {
    const w = await world();
    expect((await w.replay()).exit).toBe(0);
    w.experiment.policy.admission.judgeSlots = [];
    w.observations.splice(1, 1);
    const out = await w.replay();
    expect(out).toMatchObject({ exit: 3, line: { code: 'observation_missing' } });
    expect(out.line).not.toHaveProperty('action');
    expect(w.grades).toHaveLength(1);
  });

  it('refuses rows bound to another run before grading', async () => {
    const w = await world();
    w.observations[0]!.targetRunId = randomUUID();
    expect(await w.replay()).toMatchObject({ exit: 3, line: { code: 'observations_invalid' } });
    expect(w.append).not.toHaveBeenCalled();
    expect(w.plain).not.toHaveBeenCalled();
  });

  it('refuses a missing persisted policy with its own code', async () => {
    const w = await world();
    w.experiment.cohort.judge.policyHash = sha256('absent-policy');
    for (const row of w.observations) row.judgePolicyHash = w.experiment.cohort.judge.policyHash;
    for (const slot of w.experiment.policy.admission.judgeSlots)
      slot.judgePolicyHash = w.experiment.cohort.judge.policyHash;
    expect(await w.replay()).toMatchObject({
      exit: 3,
      line: { result: 'refused', code: 'judging_policy_missing' },
    });
    expect(w.append).not.toHaveBeenCalled();
  });

  it('refuses a policy with an unknown context recipe rather than using a default', async () => {
    const w = await world();
    const ref = await w.artifacts.putBlob(
      Buffer.from(canonicalJson({ ...w.policy, context: { recipe: 'unapproved-context-v2' } })),
    );
    const hash = ref.split(':').at(-1)!;
    w.experiment.cohort.judge.policyHash = hash;
    for (const row of w.observations) row.judgePolicyHash = hash;
    for (const slot of w.experiment.policy.admission.judgeSlots) slot.judgePolicyHash = hash;
    expect(await w.replay()).toMatchObject({ exit: 3, line: { code: 'judging_policy_invalid' } });
    expect(w.append).not.toHaveBeenCalled();
  });

  it('refuses ambiguous heads rather than choosing by time', async () => {
    const w = await world();
    w.grades.push(
      ...[0, 1].map((n) => ({
        runId: w.run.id,
        graderVersion: GRADER_VERSION,
        keyHash: w.packs[n]!.manifest.keyHash,
        replayIdentity: sha256(String(n)),
        supersededGraderVersion: null,
        supersededKeyHash: null,
        supersededReplayIdentity: null,
      })),
    );
    expect(await w.replay()).toMatchObject({
      exit: 3,
      line: { result: 'refused', code: 'grade_head_ambiguous' },
    });
    expect(w.append).not.toHaveBeenCalled();
  });

  it.each([
    'corpus_invalid',
    'not_calibratable',
    'author_family_unavailable',
    'contestant_unknown',
    'identity_refused',
    'unqualified',
  ] as const)('reports %s by code, with no grade append or call scheduled', async (code) => {
    const pack =
      code === 'corpus_invalid'
        ? authoredPack({ kinds: ['ideal'] })
        : code === 'not_calibratable'
          ? authoredPack({ corpus: null })
          : code === 'author_family_unavailable'
            ? withGenerator(authoredPack(), { kind: 'human', family: null, model: null })
            : code === 'identity_refused'
              ? withGenerator(authoredPack(), { kind: 'model', family: 'alibaba', model: 'qwen' })
              : authoredPack();
    const w = await world(pack);
    if (code === 'contestant_unknown') w.run.result.servedModel = 'unknown-model';
    if (code === 'unqualified') w.observations.splice(2, 1);
    const out = await w.replay();
    expect(out).toMatchObject({ exit: 3, line: { result: 'refused', code, action: 'refused' } });
    expect(w.plain).not.toHaveBeenCalled();
    expect(w.append).not.toHaveBeenCalled();
  });

  it('requires a new approved plan when stored context or semantics change', async () => {
    const w = await world();
    w.experiment.cohort.judge.bindingHash = sha256('another-context');
    expect(await w.replay()).toMatchObject({
      exit: 3,
      line: { code: 'context_mismatch', action: 'new_approved_plan_required' },
    });
    expect(w.append).not.toHaveBeenCalled();
    const changed = await world(authoredPack({ facts: { 'crit-a': 'A changed neutral fact' } }));
    expect(await changed.replay()).toMatchObject({
      exit: 3,
      line: { code: 'calibration_mismatch', action: 'new_approved_plan_required' },
    });
    expect(changed.append).not.toHaveBeenCalled();
  });

  it('uses persisted corpus admission rather than current defaults', async () => {
    const w = await world();
    w.policy.corpus.maxAnswerBytes = 1;
    const hash = judgingPolicyHash(w.policy);
    await w.artifacts.putBlob(Buffer.from(canonicalJson(w.policy)));
    w.experiment.cohort.judge.policyHash = hash;
    for (const row of w.observations) row.judgePolicyHash = hash;
    for (const slot of w.experiment.policy.admission.judgeSlots) slot.judgePolicyHash = hash;
    expect(await w.replay()).toMatchObject({ exit: 3, line: { code: 'corpus_invalid' } });
    expect(w.append).not.toHaveBeenCalled();
  });

  it('uses the stored family map for an identity absent from the default map', async () => {
    const w = await world();
    w.policy.familyMap.models['synthetic-contestant-v1'] = 'anthropic';
    w.policy.familyMap.sha256 = sha256(
      canonicalJson({ version: w.policy.familyMap.version, models: w.policy.familyMap.models }),
    );
    const hash = judgingPolicyHash(w.policy);
    await w.artifacts.putBlob(Buffer.from(canonicalJson(w.policy)));
    w.experiment.cohort.judge.policyHash = hash;
    w.experiment.cohort.judge.familyMapHash = w.policy.familyMap.sha256;
    for (const row of w.observations) row.judgePolicyHash = hash;
    for (const slot of w.experiment.policy.admission.judgeSlots) slot.judgePolicyHash = hash;
    w.run.result.servedModel = 'synthetic-contestant-v1';
    expect(await w.replay()).toMatchObject({
      exit: 3,
      line: { code: 'calibration_mismatch', action: 'new_approved_plan_required' },
    });
    expect(w.append).not.toHaveBeenCalled();
  });

  it('forwards --plan-drift unchanged through the judged route', async () => {
    const w = await world();
    w.run.result.artifactRef = await publishRunBundle(w.artifacts, {
      runId: w.run.id,
      members: [
        {
          name: RUN_MEMBER.answer,
          bytes: Buffer.from(JSON.stringify(ANSWER)),
          mediaType: 'text/plain',
          complete: true,
        },
        {
          name: RUN_MEMBER.verifierEvidence,
          bytes: buildVerifierEvidence({
            verdict: 'unavailable',
            reason: 'verification_failed',
            record: null,
            planSha256: sha256('old-plan'),
          }),
          mediaType: 'application/json',
          complete: true,
        },
      ],
    });
    expect(await w.replay()).toMatchObject({ exit: 3, line: { code: 'verifier_plan_drift' } });
    expect(w.append).not.toHaveBeenCalled();
    expect(await w.replay(['--plan-drift', 'refuse'])).toMatchObject({
      exit: 3,
      line: { code: 'verifier_plan_drift' },
    });
    expect(await w.replay(['--plan-drift', 'regrade'])).toMatchObject({
      exit: 0,
      line: {
        judged: { state: 'combined' },
        planDrift: { mode: 'regrade', runPlanSha256: sha256('old-plan'), keyPlanSha256: null },
      },
    });
  });

  it('detects a changed head between resolution and append', async () => {
    const w = await world();
    const original = w.deps.replay!.parseAnswer!;
    w.deps.replay!.parseAnswer = (fixture, answer) => {
      w.grades.push({
        runId: w.run.id,
        graderVersion: GRADER_VERSION,
        keyHash: w.run.keyHash,
        replayIdentity: sha256('concurrent'),
        supersededGraderVersion: null,
        supersededKeyHash: null,
        supersededReplayIdentity: null,
      });
      return original(fixture, answer);
    };
    expect(await w.replay()).toMatchObject({ exit: 3, line: { code: 'grade_head_changed' } });
    expect(w.append).not.toHaveBeenCalled();
  });

  it('detects a changed head while the CLI is resolving judge evidence', async () => {
    const w = await world();
    const getExperiment = w.store.getExperiment;
    w.store.getExperiment = async () => {
      w.grades.push({
        runId: w.run.id,
        graderVersion: GRADER_VERSION,
        keyHash: w.run.keyHash,
        replayIdentity: sha256('evidence-race'),
        supersededGraderVersion: null,
        supersededKeyHash: null,
        supersededReplayIdentity: null,
      });
      return getExperiment();
    };
    expect(await w.replay()).toMatchObject({ exit: 3, line: { code: 'grade_head_changed' } });
    expect(w.append).not.toHaveBeenCalled();
  });
});

describe('CLI replay restores isolated trees from the pack on both routes', () => {
  let restore: RestoreFixture;
  let oracle: Oracle;
  let pack: Pack;
  beforeAll(async () => {
    restore = await buildRestoreFixture();
    oracle = await buildOracle();
    const tree = buildPack(restore);
    const judged = authoredPack();
    const objects = new Map([...tree.objects, ...judged.objects]);
    const state = JSON.parse(tree.objects.get(tree.manifest.inputs.state.sha256)!.toString('utf8'));
    state.units[UNIT] = state.units['implement-a'];
    delete state.units['implement-a'];
    pack = {
      manifest: sealManifest({
        ...tree.manifest,
        generator: judged.manifest.generator,
        inputs: {
          ...tree.manifest.inputs,
          state: putObject(objects, state),
          fixtures: [{ ...judged.manifest.inputs.fixtures[0]!, applyMode: 'isolated-once' }],
        },
        key: judged.manifest.key,
      }),
      objects,
    };
    const parent = await mkdtemp(path.join(os.tmpdir(), 'bench-c61-base-'));
    dirs.push(parent);
    const restored = await restoreBaseFromPack(pack, UNIT, parent);
    try {
      for (const file of pack.manifest.inputs.files)
        objects.set(file.sha256, await readFile(path.join(restored.anchor, file.path)));
    } finally {
      await restored.release();
    }
    const refs = new Set<string>();
    const visit = (value: unknown) => {
      if (!value || typeof value !== 'object') return;
      if ('sha256' in value && 'bytes' in value) {
        refs.add(value.sha256 as string);
        return;
      }
      for (const child of Object.values(value)) visit(child);
    };
    visit(pack.manifest);
    pack = validatePack({
      ...pack,
      objects: new Map([...objects].filter(([hash]) => refs.has(hash))),
    });
  });
  afterAll(async () => {
    await restore?.dispose();
    await oracle?.dispose();
  });

  it.each(['plain', 'judged'])(
    'restores and checks the real base and mutations for %s',
    async (route) => {
      const w = await world(pack);
      if (route === 'plain') {
        w.experiment.policy.admission.judgeSlots = [];
        w.deps.replay!.grade = defaultGrade;
      }
      w.run.result.preApplyHash = oracle.resultHash;
      w.run.result.artifactRef = await publishRunBundle(w.artifacts, {
        runId: w.run.id,
        members: [
          {
            name: RUN_MEMBER.answer,
            bytes: Buffer.from(JSON.stringify(ANSWER)),
            mediaType: 'text/plain',
            complete: true,
          },
          {
            name: RUN_MEMBER.mutationManifest,
            bytes: Buffer.from(canonicalJson(oracle.manifest)),
            mediaType: 'application/json',
            complete: true,
          },
          ...[...oracle.blobs].map(([hash, bytes]) => ({
            name: blobMember(hash),
            bytes,
            mediaType: 'application/octet-stream',
            complete: true,
          })),
        ],
      });
      const out = await w.replay();
      expect(out.exit).toBe(0);
      expect(w.append).toHaveBeenCalledOnce();
      if (route === 'judged') expect(out.line.judged).toEqual({ state: 'combined' });
      const bundle = await w.artifacts.getBundle(out.line.artifactRef);
      const replay = JSON.parse((await bundle.member('replay'))!.toString('utf8'));
      expect(replay.trees).toEqual({ base: oracle.baseHash, pre: oracle.resultHash, post: null });
    },
  );
});

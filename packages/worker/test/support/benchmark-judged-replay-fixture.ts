import { randomUUID } from 'node:crypto';
import { EXECUTION_PATHS } from '@haive/shared/schemas';
import type { Pack } from '@haive/module-benchmarks/contracts';
import {
  GRADER_VERSION,
  gradeCandidate,
  readGradingKey,
  type CandidateGrade,
  type GradingKey,
} from '@haive/module-benchmarks/graders';
import {
  FAMILY_MAP,
  JUDGE_PROTOCOL_VERSION,
  buildJudgePrompt,
  calibrationSlotId,
  calibrationUnit,
  planCalibrationUnit,
  qualificationKey,
  readControlCorpus,
  unitDigest,
  type CalibrationUnit,
  type JudgeConfigIdentity,
} from '@haive/module-benchmarks/judge';
import { canonicalJson, sealManifest, sha256 } from '@haive/module-benchmarks/pack-codec';
import type { JudgeObservationRow } from '@haive/module-benchmarks/store';
import { UNIT, calibrationPack, type PackOptions } from './benchmark-judge-calibration-fixture.js';

export type Verdict = 'established' | 'not_established' | 'unclear';
export const SERVED = 'claude-opus-5-5';
export const SMALL = { maxContextChars: 512, maxExcerptChars: 2048 };
export const IDENTITY = {
  contestant: { servedModel: SERVED, family: 'anthropic' as const },
  packAuthorFamily: 'openai' as const,
  runLabels: [],
};
export const ANSWER = {
  recommended: EXECUTION_PATHS[0],
  rationale: 'ident_crit_a and ident_crit_b and ident_crit_c and ident_crit_d present',
  confidence: 'high',
};
export const IDEAL: Record<string, Verdict> = {
  'crit-a': 'established',
  'crit-b': 'established',
  'crit-c': 'established',
  'crit-d': 'not_established',
};
const h = (s: string) => sha256(s);

export const judgeConfig = (o: Partial<JudgeConfigIdentity> = {}): JudgeConfigIdentity => ({
  servedModel: 'qwen3.5:0.8b',
  requestedModel: 'qwen3.5:0.8b',
  cli: 'ollama-claude',
  adapter: 'zai-clone',
  cliVersion: '1.0.0',
  imageIdentity: 'image-1',
  build: 'build-1',
  effort: 'low',
  effortSource: 'step',
  configSha256: h('config'),
  toolsPolicySha256: h('tools'),
  familyMapVersion: FAMILY_MAP.version,
  familyMapSha256: FAMILY_MAP.sha256,
  ...o,
});

/** The calibration fixture pack, authored by a model of the openai family (a human author has no family). */
export function authoredPack(o: PackOptions = {}): Pack {
  const pack = calibrationPack(o);
  const generator = { kind: 'model', family: 'openai', model: 'gpt-5' };
  return {
    manifest: sealManifest({ ...pack.manifest, generator } as never),
    objects: pack.objects,
  };
}

/** The pack with another generator record, resealed. */
export function withGenerator(pack: Pack, generator: unknown): Pack {
  return {
    manifest: sealManifest({ ...pack.manifest, generator } as never),
    objects: pack.objects,
  };
}

/** The same pack with every criterion structural only: its unit grades final without a judge. */
export function mechanicalPack(pack: Pack): Pack {
  const objects = new Map(pack.objects as Map<string, Buffer>);
  const ref = pack.manifest.key.rubric;
  const rubric = JSON.parse(objects.get(ref.sha256)!.toString('utf8'));
  for (const c of rubric.grading.units[UNIT].criteria) {
    c.structural = { kind: 'anchors', paths: [], identifiers: c.judged.grounding.identifiers };
    c.penalty = false;
    delete c.judged;
  }
  const bytes = Buffer.from(canonicalJson(rubric));
  objects.delete(ref.sha256);
  objects.set(sha256(bytes), bytes);
  const manifest = {
    ...pack.manifest,
    key: { ...pack.manifest.key, rubric: { sha256: sha256(bytes), bytes: bytes.length } },
  };
  return { manifest: sealManifest(manifest as never), objects };
}

/** The same pack with every criterion's grounding identifiers extended: a semantic key change. */
export function groundingVariant(pack: Pack): Pack {
  const objects = new Map(pack.objects as Map<string, Buffer>);
  const ref = pack.manifest.key.rubric;
  const rubric = JSON.parse(objects.get(ref.sha256)!.toString('utf8'));
  for (const c of rubric.grading.units[UNIT].criteria)
    c.judged.grounding.identifiers = [...c.judged.grounding.identifiers, 'other_ident'];
  const bytes = Buffer.from(canonicalJson(rubric));
  objects.delete(ref.sha256);
  objects.set(sha256(bytes), bytes);
  const manifest = {
    ...pack.manifest,
    key: { ...pack.manifest.key, rubric: { sha256: sha256(bytes), bytes: bytes.length } },
  };
  return { manifest: sealManifest(manifest as never), objects };
}

type RowSpec = {
  kind: 'calibration' | 'candidate';
  experimentId: string;
  slotId: string;
  targetRunId: string | null;
  controlId: string | null;
  repeatIndex: 0 | 1;
  factOrder: 'seeded' | 'reversed';
  calibrationIdentity: string;
  finalPromptSha256: string;
  mappingSha256: string;
  seed: string;
  permutation: { criterionId: string; requestId: string }[];
  verdicts: Record<string, Verdict>;
  config: JudgeConfigIdentity;
};

function makeRow(s: RowSpec): JudgeObservationRow {
  const { servedModel: _servedModel, ...dispatch } = s.config;
  return {
    id: randomUUID(),
    experimentId: s.experimentId,
    slotId: s.slotId,
    kind: s.kind,
    targetRunId: s.targetRunId,
    unitId: UNIT,
    packId: 'synthetic-v1',
    inputHash: h('input'),
    keyHash: h('key'),
    cohortHash: h('cohort'),
    controlId: s.controlId,
    repeatIndex: s.repeatIndex,
    factOrder: s.factOrder,
    judgePolicyHash: h('policy'),
    calibrationIdentity: s.calibrationIdentity,
    request: {
      schemaVersion: 1,
      protocolVersion: JUDGE_PROTOCOL_VERSION,
      rubricVersion: GRADER_VERSION,
      excerptVersion: 'excerpt-1',
      sourcePromptSha256: h('source'),
      finalPromptSha256: s.finalPromptSha256,
      factsSha256: h('facts'),
      groundingSha256: h('grounding'),
      mappingSha256: s.mappingSha256,
      seed: s.seed,
      permutation: structuredClone(s.permutation),
      excerpts: s.permutation.map((p) => ({
        criterionId: p.criterionId,
        sourceSha256: h(`s-${p.criterionId}`),
        excerptSha256: h(`e-${p.criterionId}`),
        spans: [
          {
            field: '$.excerpt',
            sourceSha256: h(`s-${p.criterionId}`),
            originalChars: 1,
            originalBytes: 1,
            sourceStartByte: 0,
            sourceEndByte: 1,
            excerptStartByte: 0,
            excerptEndByte: 1,
          },
        ],
      })),
      artifactRef: 'artifact:request-1',
      dispatch,
    },
    outcome: 'completed',
    result: {
      outcome: 'completed',
      startedAt: '2026-12-18T10:00:00.000Z',
      endedAt: '2026-12-18T10:00:05.000Z',
      durationMs: 5000,
      rawResponse: { artifactRef: 'artifact:raw-1', sha256: h('raw') },
      votes: s.permutation.map((p) => ({
        criterionId: p.requestId,
        verdict: s.verdicts[p.criterionId]!,
      })),
      exclusions: [],
      identity: {
        servedModel: s.config.servedModel,
        family: 'alibaba',
        familyMapVersion: FAMILY_MAP.version,
        familyMapSha256: FAMILY_MAP.sha256,
        cli: s.config.cli,
        adapter: s.config.adapter,
        promptSha256: s.finalPromptSha256,
        rubricVersion: GRADER_VERSION,
        repeatIndex: s.repeatIndex,
      },
      billedModel: null,
      observedModels: [s.config.servedModel],
      effortDecision: null,
      tools: null,
      usage: null,
      cost: null,
      admissionUsage: { tokens: null, usd: null },
    },
    createdAt: '2026-12-18T09:59:00.000Z',
    dispatchedAt: '2026-12-18T10:00:00.000Z',
    endedAt: '2026-12-18T10:00:05.000Z',
  };
}

/** The same rows later in time: nothing but the clock moved. */
export function retimed(row: JudgeObservationRow): JudgeObservationRow {
  const copy = structuredClone(row);
  copy.createdAt = '2026-12-19T09:59:00.000Z';
  copy.dispatchedAt = '2026-12-19T10:00:00.000Z';
  copy.endedAt = '2026-12-19T10:00:09.000Z';
  copy.result!.startedAt = '2026-12-19T10:00:00.000Z';
  copy.result!.endedAt = '2026-12-19T10:00:09.000Z';
  copy.result!.durationMs = 9000;
  return copy;
}

export interface JudgedKit {
  key: GradingKey;
  unit: CalibrationUnit;
  pending: CandidateGrade;
  qualificationKey: string;
  experimentId: string;
  /** The 14 calibration rows by their slot id, as `calibrationSlotId` names them. */
  calibration: Map<string, JudgeObservationRow>;
  /** Two seeded candidate rows (repeat 0 and 1) of `runId` voting `a` and `b`. */
  candidates(
    runId: string,
    a: Record<string, Verdict>,
    b?: Record<string, Verdict>,
    seed?: string,
  ): [JudgeObservationRow, JudgeObservationRow];
}

/** Built once per pack, answer and judge configuration; the rows are fresh per `candidates` call. */
export function buildKit(
  pack: Pack,
  answer: unknown = ANSWER,
  config: JudgeConfigIdentity = judgeConfig(),
): JudgedKit {
  const key = readGradingKey(pack);
  const unit = calibrationUnit(readControlCorpus(pack)!, UNIT);
  const qkey = qualificationKey({
    config,
    digest: unitDigest(key, UNIT, unit, { judgeOptions: SMALL }),
  });
  const plan = planCalibrationUnit({
    key,
    unitId: UNIT,
    unit,
    identityEvidence: IDENTITY,
    judgeOptions: SMALL,
  });
  const experimentId = randomUUID();
  const calibration = new Map<string, JudgeObservationRow>();
  for (const req of plan.evidence.requests) {
    const slotId = calibrationSlotId(qkey, req.controlId, req.order);
    calibration.set(
      slotId,
      makeRow({
        kind: 'calibration',
        experimentId,
        slotId,
        targetRunId: null,
        controlId: req.controlId,
        repeatIndex: 0,
        factOrder: req.order,
        calibrationIdentity: qkey,
        finalPromptSha256: req.finalPromptSha256,
        mappingSha256: h('mapping'),
        seed: req.seed,
        permutation: req.permutation,
        verdicts: req.expected,
        config,
      }),
    );
  }
  const pending = gradeCandidate(key, UNIT, answer, undefined);
  return {
    key,
    unit,
    pending,
    qualificationKey: qkey,
    experimentId,
    calibration,
    candidates(runId, a, b = a, seed = 'seed-1') {
      const built = buildJudgePrompt(
        {
          context: unit.context,
          items: pending.judgeItems,
          seed,
          identityEvidence: IDENTITY,
        },
        SMALL,
      );
      const make = (repeatIndex: 0 | 1, verdicts: Record<string, Verdict>) =>
        makeRow({
          kind: 'candidate',
          experimentId,
          slotId: `candidate-${runId}-${repeatIndex}`,
          targetRunId: runId,
          controlId: null,
          repeatIndex,
          factOrder: 'seeded',
          calibrationIdentity: qkey,
          finalPromptSha256: built.promptSha256,
          mappingSha256: built.mappingSha256,
          seed,
          permutation: built.permutation,
          verdicts,
          config,
        });
      return [make(0, a), make(1, b)];
    },
  };
}

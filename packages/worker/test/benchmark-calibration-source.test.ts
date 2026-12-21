import { randomUUID } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import * as judge from '@haive/module-benchmarks/judge';
import { canonicalJson, sealManifest, sha256 } from '@haive/module-benchmarks/pack-codec';
import {
  calibrationEvidenceDigest,
  validateCalibrationSource,
} from '@haive/module-benchmarks/calibration-source';
import { sourceFixture } from './support/benchmark-calibration-source-fixture.js';

function fixture() {
  const f = sourceFixture();
  f.source.evidenceDigest = calibrationEvidenceDigest(f.rows);
  return f;
}
const check = (f: ReturnType<typeof fixture>) => validateCalibrationSource(f);
const refused = (f: ReturnType<typeof fixture>, code: string) =>
  expect(check(f)).toMatchObject({ ok: false, code });

describe('pinned calibration source', () => {
  it('qualifies the complete synthetic set from an open source experiment', () => {
    const f = fixture();
    expect(check(f)).toMatchObject({
      ok: true,
      observationIds: f.source.observationIds,
      evidenceDigest: f.source.evidenceDigest,
    });
  });
  it.each([
    'packId',
    'inputHash',
    'keyHash',
    'unitId',
    'qualificationKey',
    'judgePolicyHash',
    'bindingHash',
    'familyMapVersion',
    'familyMapHash',
    'judgeConfigHash',
  ] as const)('refuses scope drift: %s', (field) => {
    const f = fixture();
    f.source.scope[field] =
      field.endsWith('Id') || field === 'familyMapVersion' ? 'different' : sha256('different');
    refused(f, 'scope_mismatch');
  });
  it.each([
    'packId',
    'inputHash',
    'keyHash',
    'unitId',
    'judgePolicyHash',
    'calibrationIdentity',
    'cohortHash',
  ] as const)('refuses row identity drift: %s', (field) => {
    const f = fixture();
    f.rows[0]![field] = sha256('different');
    refused(f, 'row_scope_mismatch');
  });
  it.each([
    'requestedModel',
    'servedModel',
    'cli',
    'adapter',
    'cliVersion',
    'imageIdentity',
    'build',
    'effort',
    'effortSource',
    'configSha256',
    'toolsPolicySha256',
    'egressHash',
  ] as const)('refuses judge identity drift: %s', (field) => {
    const f = fixture();
    const c = f.target.config as Record<string, unknown>;
    c[field] =
      field === 'effort' ? 'high' : field === 'effortSource' ? 'provider' : sha256('different');
    refused(f, field === 'servedModel' ? 'family_ineligible' : 'scope_mismatch');
  });
  it.each(['transport', 'images', 'limits', 'caps', 'tmpfsBytes'] as const)(
    'refuses execution projection drift: %s',
    (field) => {
      const f = fixture();
      if (field === 'transport') f.target.execution.transport = 'claude-code' as never;
      if (field === 'images') f.target.execution.images.helper = 'sha256:' + sha256('different');
      if (field === 'limits') f.target.execution.limits.timeoutMs++;
      if (field === 'caps') f.target.execution.caps.memoryMb++;
      if (field === 'tmpfsBytes') f.target.execution.tmpfsBytes++;
      refused(f, 'execution_mismatch');
    },
  );
  it.each([
    'missing',
    'duplicate',
    'mixed-experiment',
    'cancelled',
    'unknown',
    'excluded',
    'wrong-vector',
    'incomplete',
    'undispatched',
    'wrong-slot',
    'extra-control',
    'reordered',
  ] as const)('refuses %s observations', (which) => {
    const f = fixture();
    const r = f.rows[0]!;
    const code = {
      missing: 'control_set_incomplete',
      duplicate: 'control_set_duplicate',
      'mixed-experiment': 'row_scope_mismatch',
      cancelled: 'observation_unclean',
      unknown: 'observation_unclean',
      excluded: 'observation_unclean',
      'wrong-vector': 'qualification_failed',
      incomplete: 'observation_unfinalized',
      undispatched: 'observation_undispatched',
      'wrong-slot': 'control_set_mismatch',
      'extra-control': 'control_set_mismatch',
      reordered: 'observation_order_mismatch',
    }[which];
    if (which === 'missing') f.rows.pop();
    if (which === 'duplicate') f.rows[1] = structuredClone(r);
    if (which === 'mixed-experiment') r.experimentId = randomUUID();
    if (which === 'cancelled' || which === 'unknown') r.outcome = r.result!.outcome = which;
    if (which === 'excluded') r.result!.exclusions.push('truncated');
    if (which === 'wrong-vector') r.result!.votes![0]!.verdict = 'unclear';
    if (which === 'incomplete') {
      r.outcome = null;
      r.result = null;
      r.endedAt = null;
    }
    if (which === 'undispatched') r.dispatchedAt = null;
    if (which === 'wrong-slot') r.slotId = 'another';
    if (which === 'extra-control') {
      r.controlId = 'another';
      r.slotId = 'another';
    }
    if (which === 'reordered') f.rows.reverse();
    // Re-pin invalid evidence: qualification/completeness must still refuse it.
    if (which !== 'missing' && which !== 'duplicate' && which !== 'reordered')
      f.source.evidenceDigest = calibrationEvidenceDigest(f.rows);
    refused(f, code);
  });
  it.each(['contestant', 'author', 'amp', 'mixed', 'map'])(
    'enforces current family eligibility: %s',
    (which) => {
      const f = fixture();
      if (which === 'contestant')
        f.target.eligibility.contestant = {
          servedModel: f.target.config.servedModel,
          cli: 'claude',
          observedModels: [f.target.config.servedModel],
        };
      if (which === 'author') f.target.eligibility.packAuthorFamily = 'alibaba' as never;
      if (which === 'amp') f.target.eligibility.contestant.cli = 'amp';
      if (which === 'mixed') f.target.eligibility.contestant.observedModels.push('unknown');
      if (which === 'map') f.target.map = { ...f.target.map, models: {} };
      refused(f, 'family_ineligible');
    },
  );
  function changeCorpus(f: ReturnType<typeof fixture>, edit: (tests: any) => void) {
    const ref = f.target.pack.manifest.key.tests;
    const tests = JSON.parse(f.target.pack.objects.get(ref.sha256)!.toString());
    edit(tests);
    const bytes = Buffer.from(canonicalJson(tests));
    const next = { sha256: sha256(bytes), bytes: bytes.length };
    f.target.pack.objects.delete(ref.sha256);
    f.target.pack.objects.set(next.sha256, bytes);
    f.target.pack.manifest = sealManifest({
      ...f.target.pack.manifest,
      key: { ...f.target.pack.manifest.key, tests: next },
    });
    // Repin full-key provenance so the independent qualification identity must refuse.
    const keyHash = f.target.pack.manifest.keyHash;
    f.source.scope.keyHash = f.source.provenance.keyHash = f.experiment.keyHash = keyHash;
    for (const row of f.rows) row.keyHash = keyHash;
    f.source.evidenceDigest = calibrationEvidenceDigest(f.rows);
  }
  it('refuses context drift independently of full-key provenance', () => {
    const f = fixture();
    changeCorpus(f, (tests) => {
      tests.controls.calibration.units[f.target.unitId].context = 'Different neutral context';
    });
    refused(f, 'scope_mismatch');
  });
  it('returns a named refusal for a syntactically valid but unusable control corpus', () => {
    const f = fixture();
    changeCorpus(f, (tests) => {
      const empty = tests.controls.calibration.units[f.target.unitId].controls.find(
        (c: any) => c.kind === 'empty',
      );
      empty.expected['crit-a'] = 'established';
    });
    refused(f, 'corpus_control_shape_invalid');
  });
  it('requires source execution evidence, complete declared slots, and source cohort identities', () => {
    const a = fixture();
    delete (a.experiment.policy as any).judgeExecution;
    refused(a, 'execution_missing');
    const b = fixture();
    b.experiment.policy.admission.judgeSlots.pop();
    refused(b, 'control_set_mismatch');
    const c = fixture();
    c.experiment.cohort.judge.bindingHash = sha256('drift');
    refused(c, 'experiment_scope_mismatch');
  });
  it('pins result/request identities and artifact hashes, independent of input row ordering', () => {
    const f = fixture();
    expect(calibrationEvidenceDigest([...f.rows].reverse())).toBe(f.source.evidenceDigest);
    for (const mutate of [
      (r: (typeof f.rows)[0]) => {
        r.request.finalPromptSha256 = sha256('prompt');
      },
      (r: (typeof f.rows)[0]) => {
        r.result!.rawResponse!.sha256 = sha256('reply');
      },
      (r: (typeof f.rows)[0]) => {
        r.result!.identity!.servedModel = 'other';
      },
      (r: (typeof f.rows)[0]) => {
        r.request.artifactRef = 'artifact:different-request';
      },
    ]) {
      const rows = structuredClone(f.rows);
      mutate(rows[0]!);
      expect(calibrationEvidenceDigest(rows)).not.toBe(f.source.evidenceDigest);
    }
    f.source.evidenceDigest = sha256('unapproved');
    refused(f, 'evidence_mismatch');
  });
  it('ignores additive row columns, timestamps, excerpt spans and result telemetry in the digest', () => {
    const f = fixture();
    const rows = structuredClone(f.rows);
    Object.assign(rows[0]!, {
      futureColumn: 'additive',
      createdAt: '2027-01-01T00:00:00.000Z',
      dispatchedAt: '2027-01-01T00:00:01.000Z',
      endedAt: '2027-01-01T00:00:02.000Z',
    });
    rows[0]!.request.excerpts[0]!.spans[0]!.sourceStartByte++;
    rows[0]!.result!.endedAt = '2027-01-01T00:00:02.000Z';
    rows[0]!.result!.durationMs = 42;
    expect(calibrationEvidenceDigest(rows)).toBe(f.source.evidenceDigest);
  });
  it.each([
    'id',
    'slotId',
    'controlId',
    'factOrder',
    'calibrationIdentity',
    'judgePolicyHash',
    'dispatch',
    'outcome',
    'responseArtifact',
    'responseHash',
    'resultIdentity',
  ])('pins projected digest constituent: %s', (field) => {
    const f = fixture();
    const r = f.rows[0]!;
    if (field === 'dispatch') r.request.dispatch.build = 'another-build';
    else if (field === 'outcome') r.result!.outcome = 'failed';
    else if (field === 'responseArtifact')
      r.result!.rawResponse!.artifactRef = 'artifact:another-response';
    else if (field === 'responseHash') r.result!.rawResponse!.sha256 = sha256('another-response');
    else if (field === 'resultIdentity') r.result!.identity!.servedModel = 'another-model';
    else Object.assign(r, { [field]: field === 'factOrder' ? 'seeded' : 'different' });
    expect(calibrationEvidenceDigest(f.rows)).not.toBe(f.source.evidenceDigest);
  });
  it.each(['assertJudgeEligible', 'readControlCorpus', 'qualify'] as const)(
    'propagates a TypeError from %s',
    (method) => {
      const f = fixture();
      const fault = new TypeError('injected programming fault');
      const spy = vi.spyOn(judge, method).mockImplementation(() => {
        throw fault;
      });
      try {
        expect(() => check(f)).toThrow(fault);
      } finally {
        spy.mockRestore();
      }
    },
  );
  it.each([
    [new judge.CalibrationCorpusError('corpus_malformed'), 'corpus_corpus_malformed'],
    [new judge.CalibrationGateInputError('config_invalid'), 'gate_config_invalid'],
    [new judge.CalibrationGateInputError('plan_invalid'), 'gate_plan_invalid'],
  ] as const)('preserves the typed refusal code %s', (error, code) => {
    const f = fixture();
    const spy = vi.spyOn(judge, 'qualify').mockImplementation(() => {
      throw error;
    });
    try {
      refused(f, code);
    } finally {
      spy.mockRestore();
    }
  });
  it('passes caller corpus options through, including a tighter answer bound', () => {
    const f = fixture();
    Object.assign(f.target, { corpusOptions: { maxAnswerBytes: 1 } });
    refused(f, 'corpus_corpus_malformed');
    Object.assign(f.target, { corpusOptions: { maxAnswerBytes: 128 * 1024 } });
    expect(check(f).ok).toBe(true);
  });
  it('refuses a source experiment whose stored execution differs from the declaration', () => {
    const f = fixture();
    f.experiment.policy.judgeExecution.tmpfsBytes++;
    refused(f, 'execution_mismatch');
  });
  it.each(['source_invalid', 'target_invalid', 'row_invalid'] as const)(
    'names invalid inputs: %s',
    (code) => {
      const f = fixture();
      if (code === 'source_invalid') f.source.schemaVersion = 2 as never;
      if (code === 'target_invalid') f.target.config.servedModel = '';
      if (code === 'row_invalid') f.rows[0]!.request.finalPromptSha256 = 'bad';
      refused(f, code);
    },
  );
});

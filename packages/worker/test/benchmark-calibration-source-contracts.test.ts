import postgres from 'postgres';
import { rethrowAdmissionError } from '../../../modules/benchmarks/dist/store-errors.js';
import { describe, expect, it } from 'vitest';
import * as contracts from '@haive/module-benchmarks/contracts';
import { canonicalJson } from '@haive/module-benchmarks/pack-codec';
import { buildPlan } from '../src/benchmark/bench-plan.js';
import { makeInput, makePack } from './support/benchmark-bench-support.js';
import { sourceFixture } from './support/benchmark-calibration-source-fixture.js';
import { BASE_CONTROL_KINDS, VARIANT_CONTROL_KINDS } from '@haive/module-benchmarks/judge';
import { CALIBRATION_READ_LIMITS } from '../../../modules/benchmarks/dist/judge-store.js';
import { loadMigrations } from '@haive/module-benchmarks/ensure-schema';
import { storePolicy } from './support/benchmark-judge-fixture.js';

describe('calibration source contract', () => {
  it('preserves legacy policy bytes without inserting optional defaults', () => {
    for (const p of [
      storePolicy(),
      (() => {
        const { admission: _a, ...p } = storePolicy();
        return p;
      })(),
    ]) {
      expect(canonicalJson(contracts.experimentPolicySchema.parse(p))).toBe(canonicalJson(p));
      expect(Object.hasOwn(contracts.experimentPolicySchema.parse(p), 'calibrationSource')).toBe(
        false,
      );
    }
  });
  it('keeps the approved legacy plan hash byte-identical', () => {
    const pack = makePack();
    const built = buildPlan(pack.manifest, makeInput(pack));
    expect(built.planHash).toBe('f4a22e7cd42caabeaaab1a77fff1768eaeab7a3a9fa2c6c0f8ad9d1bae18a992');
    expect(contracts.experimentInputSchema.parse(built.experimentInput)).toEqual(
      built.experimentInput,
    );
  });
  it('stores the strict optional versioned declaration and execution evidence', () => {
    const { source } = sourceFixture();
    const policy = {
      ...storePolicy([]),
      calibrationSource: source,
      judgeExecution: source.execution,
    };
    expect(contracts.experimentPolicySchema.parse(policy)).toEqual(policy);
    expect(contracts.calibrationSourceSchema.parse(source)).toEqual(source);
  });
  it.each([
    'version',
    'uuid',
    'duplicate',
    'extra',
    'scope-extra',
    'execution-extra',
    'digest',
    'provenance',
  ])('refuses malformed %s declarations', (which) => {
    const { source } = sourceFixture();
    const value = structuredClone(source) as any;
    if (which === 'version') value.schemaVersion = 2;
    if (which === 'uuid') value.experimentId = 'bad';
    if (which === 'duplicate') value.observationIds[1] = value.observationIds[0];
    if (which === 'extra') value.passed = true;
    if (which === 'scope-extra') value.scope.context = 'body';
    if (which === 'execution-extra') value.execution.credentialRef = 'ref:unwanted';
    if (which === 'digest') value.evidenceDigest = 'bad';
    if (which === 'provenance') delete value.provenance;
    expect(contracts.calibrationSourceSchema.safeParse(value).success).toBe(false);
  });
  it('refuses fresh calibration slots and mismatched candidate bindings on a reuse policy', () => {
    const { source, experiment } = sourceFixture();
    expect(
      contracts.experimentPolicySchema.safeParse({
        ...experiment.policy,
        calibrationSource: source,
      }).success,
    ).toBe(false);
    const policy = {
      ...storePolicy([]),
      admission: {
        ...storePolicy([]).admission,
        judgeSlots: [
          {
            ...experiment.policy.admission.judgeSlots[0]!,
            kind: 'candidate',
            targetSlotId: 'contestant-1',
            controlId: null,
          },
        ],
      },
    };
    policy.admission.judgeSlots[0]!.calibrationIdentity = 'e'.repeat(64);
    expect(
      contracts.experimentPolicySchema.safeParse({ ...policy, calibrationSource: source }).success,
    ).toBe(false);
  });
  it.each(['experimentId', 'observationId'])('refuses uppercase %s UUIDs', (field) => {
    const { source } = sourceFixture();
    if (field === 'experimentId') source.experimentId = 'ABCDEFAB-1234-4234-8234-ABCDEFABCDEF';
    else source.observationIds[0] = 'ABCDEFAB-1234-4234-8234-ABCDEFABCDEF';
    expect(contracts.calibrationSourceSchema.safeParse(source).success).toBe(false);
  });
  it('ties an optional stored execution projection to the reuse declaration', () => {
    const { source } = sourceFixture();
    const policy = {
      ...storePolicy([]),
      calibrationSource: source,
      judgeExecution: structuredClone(source.execution),
    };
    policy.judgeExecution.tmpfsBytes++;
    expect(contracts.experimentPolicySchema.safeParse(policy).success).toBe(false);
    const { judgeExecution: _e, ...withoutExecution } = policy;
    expect(contracts.experimentPolicySchema.safeParse(withoutExecution).success).toBe(true);
  });
  it('accepts a reuse policy with a matching candidate slot', () => {
    const { source, experiment } = sourceFixture();
    const candidate = {
      ...experiment.policy.admission.judgeSlots[0]!,
      id: 'candidate-reuse',
      kind: 'candidate' as const,
      repeatIndex: 0 as const,
      order: 'seeded' as const,
      targetSlotId: 'contestant-1',
      controlId: null,
    };
    const policy = {
      ...storePolicy([candidate]),
      calibrationSource: source,
      judgeExecution: source.execution,
    };
    policy.cells[0]!.snapshot = { ...policy.cells[0]!.snapshot, unitId: source.scope.unitId };
    expect(contracts.experimentPolicySchema.parse(policy)).toEqual(policy);
  });
  it('bounds declarations, SQL and reads by the control kinds times two orders', async () => {
    const ceiling = (BASE_CONTROL_KINDS.length + VARIANT_CONTROL_KINDS.length) * 2;
    const { source } = sourceFixture();
    source.observationIds = Array.from(
      { length: ceiling + 1 },
      (_, i) => `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`,
    );
    expect(contracts.calibrationSourceSchema.safeParse(source).success).toBe(false);
    source.observationIds.pop();
    expect(contracts.calibrationSourceSchema.safeParse(source).success).toBe(true);
    expect(CALIBRATION_READ_LIMITS.maxRows).toBe(ceiling);
    const sql = (await loadMigrations()).find((m) => m.version === '0003')!.sql;
    expect(sql).toContain(`NOT BETWEEN 1 AND ${ceiling}`);
  });

  it('maps PB006 separately from judge binding errors and rethrows unknown faults', () => {
    const error = new postgres.PostgresError({
      code: 'PB006',
      message: 'synthetic refusal',
    } as never);
    expect(() => rethrowAdmissionError(error)).toThrowError(
      expect.objectContaining({ code: 'calibration_source_invalid' }),
    );
    const binding = new postgres.PostgresError({
      code: 'PB004',
      message: 'synthetic refusal',
    } as never);
    expect(() => rethrowAdmissionError(binding)).toThrowError(
      expect.objectContaining({ code: 'judge_binding_mismatch' }),
    );
    const fault = new TypeError('synthetic fault');
    expect(() => rethrowAdmissionError(fault)).toThrow(fault);
  });
});

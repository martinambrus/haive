import { describe, expect, it } from 'vitest';
import * as contracts from '@haive/module-benchmarks/contracts';
import { canonicalJson } from '@haive/module-benchmarks/pack-codec';
import { buildPlan } from '../src/benchmark/bench-plan.js';
import { makeInput, makePack } from './support/benchmark-bench-support.js';
import { sourceFixture } from './support/benchmark-calibration-source-fixture.js';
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
});

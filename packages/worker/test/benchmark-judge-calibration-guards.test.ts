import { describe, expect, it } from 'vitest';
import { sha256 } from '@haive/module-benchmarks/pack-codec';
import {
  checkQualification,
  declareCalibrationSlots,
  planJudgeCalibration,
  qualifyJudgeCalibration,
  type CalibrationTarget,
} from '../src/benchmark/judge-calibration.js';
import { ambiguousJudgeSlots } from '../src/benchmark/judge-admission.js';
import { CONTESTANT, familyMap, judgeProfile } from './support/benchmark-judge-evidence-fixture.js';
import { judgeExperimentPolicy } from './support/benchmark-judge-admission-fixture.js';
import { UNIT, calibrationPack } from './support/benchmark-judge-calibration-fixture.js';

const PACK = calibrationPack();
const target = (over: Partial<CalibrationTarget> = {}): CalibrationTarget => ({
  pack: PACK,
  unitId: UNIT,
  profile: judgeProfile(),
  eligibility: {
    contestant: { servedModel: CONTESTANT, cli: 'claude', observedModels: [CONTESTANT] },
    packAuthorFamily: 'openai',
  },
  map: familyMap,
  ...over,
});
const plan = (over: Partial<CalibrationTarget> = {}) => {
  const r = planJudgeCalibration(target(over));
  if (!r.ok) throw new Error(`plan refused: ${r.code}`);
  return r.plan;
};
const caller = { judgePolicyHash: sha256('policy'), envelope: { tokens: 100, usd: 1 } };

describe('calibration run guards', () => {
  it('two judge configurations calibrate the same unit in one experiment without ambiguity', () => {
    const a = plan();
    const b = plan({ profile: judgeProfile({ effort: 'medium' }) });
    expect(b.key).not.toBe(a.key);
    const slots = [...declareCalibrationSlots(a, caller), ...declareCalibrationSlots(b, caller)];
    expect(new Set(slots.map((s) => s.id)).size).toBe(slots.length);
    expect(ambiguousJudgeSlots(judgeExperimentPolicy(slots as never))).toEqual([]);
    // The same configuration declared twice is still one position twice.
    const again = declareCalibrationSlots(a, caller).map((s) => ({ ...s, id: `${s.id}-again` }));
    const doubled = [...declareCalibrationSlots(a, caller), ...again];
    expect(ambiguousJudgeSlots(judgeExperimentPolicy(doubled as never))).toHaveLength(
      doubled.length,
    );
  });

  it('a caller option that is invalid is thrown, not reported as a refused prompt', () => {
    expect(() => planJudgeCalibration(target({ corpusOptions: { maxUnits: 0 } }))).toThrow(
      RangeError,
    );
  });

  it('rows the gate cannot read answer not qualified instead of throwing', async () => {
    const junk = [{ junk: 1 }] as never;
    expect(qualifyJudgeCalibration(target(), junk)).toMatchObject({
      qualified: false,
      reason: 'gate_input_invalid',
      detail: 'observations_invalid',
    });
    const store = { getObservationBySlot: async () => ({ junk: 1 }) as never };
    expect(await checkQualification(store, { experimentId: 'e', target: target() })).toMatchObject({
      qualified: false,
      reason: 'gate_input_invalid',
    });
  });
});

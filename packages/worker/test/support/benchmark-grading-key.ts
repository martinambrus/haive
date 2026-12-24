import type { Pack } from '@haive/module-benchmarks/contracts';
import type { Criterion } from '@haive/module-benchmarks/graders';
import { getObject, putObject } from '../../src/benchmark/manifest-inputs.js';
import {
  CAL_UNIT,
  calPack,
  implementationCalPack,
  reseal,
} from './benchmark-calibration-authoring.js';

export interface UnitKeyOverride {
  /** Default: true for `implement-a`, false (a triage unit) for any other unit. */
  implementation?: boolean;
  /** The unit's ideal `result.actualFiles`; implementation units only. */
  actualFiles?: string[];
  criteria?: (defaults: Criterion[]) => Criterion[];
}

/** A grading key `readGradingKey` reads for every fixture of `base`; the rest of the key tests stays. */
export function withGradingKey(base: Pack, overrides: Record<string, UnitKeyOverride> = {}): Pack {
  const read = (pack: Pack) => ({
    rubric: getObject(pack.objects, pack.manifest.key.rubric) as Record<string, any>,
    tests: getObject(pack.objects, pack.manifest.key.tests) as Record<string, any>,
  });
  const triage = read(calPack());
  const implementation = read(implementationCalPack().pack);
  const units: Record<string, unknown> = {};
  const coverage: Record<string, unknown> = {};
  for (const { unitId } of base.manifest.inputs.fixtures) {
    const override = overrides[unitId] ?? {};
    const from = (override.implementation ?? unitId === 'implement-a') ? implementation : triage;
    const unit = structuredClone(from.rubric.grading.units[CAL_UNIT]);
    if (override.criteria) unit.criteria = override.criteria(unit.criteria);
    const control = structuredClone(from.tests.controls.coverage[CAL_UNIT]);
    if (override.actualFiles) control.ideal.result.actualFiles = override.actualFiles;
    units[unitId] = unit;
    coverage[unitId] = control;
  }
  const objects = new Map(base.objects);
  const tests = read(base).tests;
  const testsRef = putObject(objects, {
    ...tests,
    controls: { ...tests.controls, coverage },
  });
  const rubric = putObject(objects, {
    grading: { ...triage.rubric.grading, units },
  });
  return reseal({
    objects,
    manifest: { ...base.manifest, key: { ...base.manifest.key, tests: testsRef, rubric } },
  });
}

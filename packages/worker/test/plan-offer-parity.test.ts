import { expect, it } from 'vitest';
import { canonicalJson, sha256 } from '@haive/module-benchmarks/pack-codec';
import { buildPlanExpansionOffer } from '../src/step-engine/steps/plan/01-plan-build.js';
import { planOfferGolden, planOfferInput } from './support/plan-offer-golden.js';

it.each(planOfferGolden)(
  'matches the pre-extraction inline offer: $mode pdf=$pdf wave=$wave',
  ({ mode, pdf, wave, hash }) => {
    const { live, formValues, nodes, node } = planOfferInput(mode, pdf, wave);
    expect(
      sha256(canonicalJson(buildPlanExpansionOffer(live, formValues, nodes, node, wave))),
    ).toBe(hash);
  },
);

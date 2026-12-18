import { afterAll, describe, expect, it } from 'vitest';
import { experimentPolicySchema } from '@haive/module-benchmarks/contracts';
import { buildJudgePrompt } from '@haive/module-benchmarks/judge';
import { runJudgeObservation } from '../src/benchmark/judge-admission.js';
import { CONTESTANT } from './support/benchmark-judge-evidence-fixture.js';
import {
  SLOTS,
  familyMap,
  judgeBuilt,
  judgeItems,
  judgeWorld,
  removeArtifactDirs,
} from './support/benchmark-judge-admission-fixture.js';
import { judgeSlot, storePolicy } from './support/benchmark-judge-fixture.js';

afterAll(removeArtifactDirs);

const reversed = buildJudgePrompt(
  {
    context: 'synthetic context',
    seed: 'seed-1',
    order: 'reversed',
    identityEvidence: {
      contestant: { servedModel: CONTESTANT, family: 'anthropic' },
      packAuthorFamily: 'openai',
      runLabels: [],
    },
    items: judgeItems(),
  },
  {},
  familyMap,
);
// judgeSlot() types `order` as the literal 'seeded'; the policy schema accepts both.
const policyWith = (order: 'seeded' | 'reversed') =>
  experimentPolicySchema.parse(
    storePolicy([
      { ...judgeSlot(SLOTS.c0, 'candidate'), order },
      judgeSlot(SLOTS.cal, 'calibration'),
    ] as never),
  );

describe('judge admission guards', () => {
  it('refuses a candidate slot declared in the reversed order before anything is reserved or sent', async () => {
    const w = await judgeWorld(reversed, { policy: policyWith('reversed') });
    const r = await runJudgeObservation(w.deps, w.input({ slotId: SLOTS.c0 }));
    expect(r).toMatchObject({ status: 'refused', code: 'slot_order_unsupported' });
    expect(w.store.rows.size).toBe(0);
    expect(w.port.preflightCalls).toBe(0);
    expect(w.port.executeCalls).toBe(0);
  });

  it('still admits a calibration slot declared in the reversed order', async () => {
    const policy = experimentPolicySchema.parse(
      storePolicy([
        judgeSlot(SLOTS.c0, 'candidate'),
        { ...judgeSlot(SLOTS.cal, 'calibration'), order: 'reversed' as const },
      ] as never),
    );
    const w = await judgeWorld(reversed, { policy });
    const r = await runJudgeObservation(w.deps, w.input({ slotId: SLOTS.cal }));
    expect(r.status).toBe('finalized');
    expect(w.port.executeCalls).toBe(1);
  });

  it('refuses items a canonical JSON cannot encode as unbound, never throws', async () => {
    const w = await judgeWorld(judgeBuilt(), { policy: policyWith('seeded') });
    const input = w.input({ slotId: SLOTS.c0 });
    const items = input.items.map((it, i) =>
      i === 0 ? { ...it, unavailableReason: undefined } : it,
    );
    const r = await runJudgeObservation(w.deps, { ...input, items });
    expect(r).toMatchObject({ status: 'refused', code: 'request_unbound', detail: 'items' });
    expect(w.store.rows.size).toBe(0);
  });

  it('rethrows a programming fault raised while comparing items, it is not a refusal', async () => {
    const w = await judgeWorld(judgeBuilt(), { policy: policyWith('seeded') });
    const input = w.input({ slotId: SLOTS.c0 });
    // Sorting the items by criterion reads a member of a null: a caller bug, not an unbound request.
    const items = [null, null] as never;
    await expect(runJudgeObservation(w.deps, { ...input, items })).rejects.toThrow(TypeError);
    expect(w.store.rows.size).toBe(0);
  });
});

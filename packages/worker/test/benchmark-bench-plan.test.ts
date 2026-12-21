import { describe, expect, it } from 'vitest';
import { experimentInputSchema } from '@haive/module-benchmarks/contracts';
import { GRADER_VERSION } from '@haive/module-benchmarks/graders';
import { canonicalJson, sha256 } from '@haive/module-benchmarks/pack-codec';
import { BENCH_COMMANDS } from '../src/benchmark/bench-names.js';
import { buildPlan, PlanRefusal } from '../src/benchmark/bench-plan.js';
import { allowlistIdentity, egressProfile } from '../src/benchmark/egress-profile.js';
import { isExportable } from '../src/benchmark/cohort.js';
import { makeCohort, makeInput, makePack } from './support/benchmark-bench-support.js';

const pack = makePack();
const refusal = (fn: () => unknown): string | null => {
  try {
    fn();
  } catch (error) {
    return error instanceof PlanRefusal ? error.code : 'other';
  }
  return null;
};

describe('bench plan', () => {
  it('keeps the approved legacy canonical hash', () => {
    expect(buildPlan(pack.manifest, makeInput(pack)).planHash).toBe(
      'f4a22e7cd42caabeaaab1a77fff1768eaeab7a3a9fa2c6c0f8ad9d1bae18a992',
    );
  });

  it('lists the sixteen commands', () => {
    expect([...BENCH_COMMANDS]).toEqual([
      'validate',
      'cohort',
      'composition',
      'dry-plan',
      'run',
      'status',
      'report',
      'recover',
      'replay',
      'credential',
      'runtime-pins',
      'vendor-hash',
      'key-verification',
      'key-plan-refs',
      'key-calibration',
      'verify-canary',
    ]);
  });

  it.each([2, 4] as const)('refuses admission call caps below the %i slots', (k) => {
    const admission = (calls: number) => ({
      ...makeInput(pack).admission,
      aggregate: { calls, tokens: 100_000, usd: 10 },
    });
    expect(
      refusal(() => buildPlan(pack.manifest, makeInput(pack, { k, admission: admission(k - 1) }))),
    ).toBe('invalid_plan');
    expect(
      refusal(() => buildPlan(pack.manifest, makeInput(pack, { k, admission: admission(k) }))),
    ).toBeNull();
  });

  it('builds ONE cell for the cohort unit and distinct deterministic slots for k=2 and k=4', () => {
    const two = buildPlan(pack.manifest, makeInput(pack));
    expect(two.plan.cells.map((c) => c.id)).toEqual(['triage-a']);
    expect(two.plan.slots).toHaveLength(2);
    expect(new Set(two.plan.slots.map((s) => s.id)).size).toBe(2);
    expect(two.plan.slots.every((s) => s.phase === 'primary')).toBe(true);
    expect(two.plan.slots.map((s) => s.runIndex)).toEqual([0, 1]);

    const four = buildPlan(pack.manifest, makeInput(pack, { k: 4 }));
    expect(four.plan.slots).toHaveLength(4);
    expect(new Set(four.plan.slots.map((s) => s.id)).size).toBe(4);
    expect(four.plan.slots.map((s) => s.runIndex)).toEqual([0, 1, 2, 3]);
    expect(four.plan.slots.filter((s) => s.phase === 'extra').map((s) => s.runIndex)).toEqual([
      2, 3,
    ]);
    // the first two slots of a cell do not depend on k
    for (const slot of two.plan.slots) expect(four.plan.slots).toContainEqual(slot);
  });

  it('defaults the unit to the cohort unit and accepts exactly that unit', () => {
    const base = buildPlan(pack.manifest, makeInput(pack)).planHash;
    expect(buildPlan(pack.manifest, makeInput(pack, { units: ['triage-a'] })).planHash).toBe(base);
  });

  it('refuses a unit list that is not exactly the cohort unit, and the removed all form', () => {
    for (const units of [
      ['triage-b'],
      ['triage-a', 'triage-b'],
      ['triage-a', 'triage-a'],
      ['nope'],
    ])
      expect(refusal(() => buildPlan(pack.manifest, makeInput(pack, { units })))).toBe(
        'cohort_mismatch',
      );
    expect(refusal(() => buildPlan(pack.manifest, makeInput(pack, { units: 'all' })))).toBe(
      'invalid_input',
    );
  });

  it('refuses a cohort whose unit is not in the manifest', () => {
    const cohort = makeCohort(pack) as { fixture: { unitId: string } };
    cohort.fixture.unitId = 'ghost';
    expect(refusal(() => buildPlan(pack.manifest, makeInput(pack, { cohort })))).toBe(
      'unit_unknown',
    );
  });

  it('binds the cohort to the manifest fixture of its unit', () => {
    type Mutable = {
      fixture: Record<string, unknown>;
      portable: Record<string, unknown>;
    };
    const edits: Record<string, (c: Mutable) => void> = {
      stepId: (c) => void (c.fixture.stepId = '00-other'),
      shape: (c) => void Object.assign(c.fixture, { shape: 'mining', agentId: 'a', seat: 's' }),
      agentId: (c) => void (c.fixture.agentId = 'agent-x'),
      seat: (c) => void (c.fixture.seat = 'seat-x'),
      fixtureHash: (c) => void (c.fixture.fixtureHash = sha256('other')),
      sourcePromptHash: (c) => void (c.portable.sourcePromptHash = sha256('other')),
      finalPromptHash: (c) => void (c.portable.finalPromptHash = sha256('other')),
    };
    for (const [name, edit] of Object.entries(edits)) {
      const cohort = makeCohort(pack) as unknown as Mutable;
      edit(cohort);
      expect(
        refusal(() => buildPlan(pack.manifest, makeInput(pack, { cohort }))),
        name,
      ).toBe('cohort_mismatch');
    }
  });

  it('snapshots the manifest fixture and the cohort build', () => {
    const { plan } = buildPlan(pack.manifest, makeInput(pack));
    const f = pack.manifest.inputs.fixtures[0]!;
    const snap = plan.cells[0]!.snapshot;
    expect(snap.sourcePromptHash).toBe(f.sourcePrompt.sha256);
    expect(snap.finalPromptHash).toBe(f.finalPrompt.sha256);
    expect(snap.sourceHash).toBe(f.stepSourceHash);
    expect(snap.fixtureHash).toBe(sha256(canonicalJson(f)));
    expect(snap.fixtureId).toBe(f.unitId);
    expect(snap.build).toBe(plan.cohort.producer.build);
  });

  it('is deterministic and the experiment input carries the plan hash and grader version', () => {
    const a = buildPlan(pack.manifest, makeInput(pack));
    const b = buildPlan(pack.manifest, makeInput(pack));
    expect(canonicalJson(a)).toBe(canonicalJson(b));
    expect(a.planHash).toBe(sha256(canonicalJson(a.plan)));
    expect(experimentInputSchema.safeParse(a.experimentInput).success).toBe(true);
    expect(a.experimentInput.policy.admission?.planHash).toBe(a.planHash);
    expect(a.experimentInput.policy.graderVersion).toBe(GRADER_VERSION);
  });

  it('changes the hash when any input field changes', () => {
    const base = buildPlan(pack.manifest, makeInput(pack)).planHash;
    const edits: Record<string, unknown>[] = [
      { providerRef: 'acct-2' },
      { requestedModel: 'claude-opus-5' },
      { effort: 'low' },
      { effortSource: 'provider' },
      { cliVersion: '2.2.0' },
      { imageIdentity: 'sha256:x' },
      { providerSnapshot: { name: 'other' } },
      { k: 4 },
      { limits: { maxCalls: 9, wallMs: 60_000 } },
      { limits: { maxCalls: 8, wallMs: 60_001 } },
      {
        admission: {
          ...makeInput(pack).admission,
          aggregate: { calls: 8, tokens: 99_999, usd: 10 },
        },
      },
      { admission: { ...makeInput(pack).admission, judge: { calls: 1, tokens: 1, usd: 1 } } },
      {
        admission: { ...makeInput(pack).admission, contestantEnvelope: { tokens: 5001, usd: 1 } },
      },
      { cohort: makeCohort(pack, `commit:${'b'.repeat(40)}`) },
    ];
    for (const edit of edits) {
      const hash = buildPlan(pack.manifest, makeInput(pack, edit)).planHash;
      expect(hash, JSON.stringify(Object.keys(edit))).not.toBe(base);
    }
  });

  it('refuses a finite cap without a contestant envelope', () => {
    for (const envelope of [
      { tokens: null, usd: 1 },
      { tokens: 5000, usd: null },
    ])
      expect(
        refusal(() =>
          buildPlan(
            pack.manifest,
            makeInput(pack, {
              admission: { ...makeInput(pack).admission, contestantEnvelope: envelope },
            }),
          ),
        ),
      ).toBe('envelope_required');
  });

  it('refuses a null cap unless it is acknowledged by name', () => {
    const open = (allowUnbounded?: string[]) =>
      makeInput(pack, {
        admission: {
          aggregate: { calls: 8, tokens: null, usd: null },
          judge: { calls: 0, tokens: null, usd: null },
          contestantEnvelope: { tokens: null, usd: null },
          ...(allowUnbounded ? { allowUnbounded } : {}),
        },
      });
    expect(refusal(() => buildPlan(pack.manifest, open()))).toBe('unbounded_unacknowledged');
    expect(refusal(() => buildPlan(pack.manifest, open(['tokens'])))).toBe(
      'unbounded_unacknowledged',
    );
    expect(refusal(() => buildPlan(pack.manifest, open(['tokens', 'usd'])))).toBeNull();
  });

  it('refuses a foreign cohort and malformed input', () => {
    const other = makePack((m) => void (m.packId = 'other-v1'));
    expect(
      refusal(() => buildPlan(pack.manifest, makeInput(pack, { cohort: makeCohort(other) }))),
    ).toBe('cohort_mismatch');
    expect(refusal(() => buildPlan(pack.manifest, { ...makeInput(pack), extra: 1 }))).toBe(
      'invalid_input',
    );
    expect(refusal(() => buildPlan(pack.manifest, makeInput(pack, { k: 3 })))).toBe(
      'invalid_input',
    );
    expect(
      refusal(() => buildPlan(pack.manifest, makeInput(pack, { cohort: { schemaVersion: 1 } }))),
    ).toBe('invalid_input');
    expect(
      refusal(() =>
        buildPlan(pack.manifest, makeInput(pack, { limits: { maxCalls: 1, wallMs: 1000 } })),
      ),
    ).toBe('invalid_plan');
  });

  it('exportable follows isExportable', () => {
    const attested = buildPlan(pack.manifest, makeInput(pack)).plan.cohort;
    expect(isExportable(attested)).toBe(true);
    const local = buildPlan(
      pack.manifest,
      makeInput(pack, { cohort: makeCohort(pack, 'tree:abc') }),
    ).plan.cohort;
    expect(isExportable(local)).toBe(false);
  });

  it('changes the plan hash with the egress transport and is stable for the same one', () => {
    const image = `sha256:${'a'.repeat(64)}`;
    const planFor = (transport: 'claude-code' | 'ollama-claude') => {
      const cohort = makeCohort(pack);
      cohort.transport.egressHash = allowlistIdentity(egressProfile(transport), image).hash;
      return buildPlan(pack.manifest, makeInput(pack, { cohort })).planHash;
    };
    expect(planFor('claude-code')).toBe(planFor('claude-code'));
    expect(planFor('claude-code')).not.toBe(planFor('ollama-claude'));
  });
});

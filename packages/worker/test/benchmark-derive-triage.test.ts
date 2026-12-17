import { describe, expect, it, vi } from 'vitest';
import { canonicalJson } from '@haive/module-benchmarks/pack-codec';
import { schema } from '@haive/database';
import { deriveUnitSeeds, createSeedReader } from '../src/benchmark/seed-reader.js';
import { decodeAuthoring } from '../src/benchmark/authored-inputs.js';
import { assertBenchmarkUnit } from '../src/benchmark/capabilities.js';
import { deriveTriage } from '../src/benchmark/derive/triage.js';
import { detectContext, type DerivationInput } from '../src/benchmark/derive/types.js';
import { triageStep } from '../src/step-engine/steps/workflow/00-triage.js';
import { authoredPacket } from './support/benchmark-authoring.js';

function input(): DerivationInput {
  const p = authoredPacket();
  const authored = decodeAuthoring(p.authoring, p);
  return {
    authored,
    unitId: 'triage-a',
    seeds: deriveUnitSeeds(authored, 'triage-a'),
    repositoryAnchor: '/scratch',
    tree: { files: [], directories: [], hash: '0'.repeat(64) },
    commit: 'a'.repeat(40),
  };
}

describe('triage derivation', () => {
  it('runs the real detect and freezes a hand-checked detect, upstream and plan', async () => {
    const i = input();
    const derived = await deriveTriage(i);
    expect(derived.detect).toEqual({
      title: 'Task A',
      description: 'Requested behavior A.',
      heuristicPath: expect.stringMatching(/^(full_workflow|quick_bugfix|plan_tasklist)$/),
      heuristicReason: expect.any(String),
      repositoryId: i.seeds.task.repositoryId,
      pinnedPath: null,
      fromPlanChat: false,
    });
    expect(Object.hasOwn(derived.detect, 'pinnedBroadAudit')).toBe(false);
    expect(derived.form).toEqual(i.authored.units['triage-a'].form);
    expect(derived.plan).toEqual({ nodes: [], targetId: null, expectedVersion: null });
    expect(derived.hostPathBindings).toEqual([]);
    expect(derived.preparationReads).toEqual([]);
    assertBenchmarkUnit(
      { stepId: '00-triage', shape: 'llm', agentId: null, seat: null },
      derived.detect,
    );
  });
  it('upstream carries exactly the allowlisted task projection', async () => {
    const i = input();
    const { upstream } = await deriveTriage(i);
    const t = i.seeds.task;
    expect(upstream).toEqual({
      task: {
        title: t.title,
        description: t.description,
        metadata: t.metadata,
        repositoryId: t.repositoryId,
        derivedRunPlan: null,
        executionPath: null,
        broadAudit: false,
      },
    });
  });
  it('is byte-identical across two runs', async () => {
    const a = await deriveTriage(input());
    const b = await deriveTriage(input());
    expect(canonicalJson(a)).toBe(canonicalJson(b));
  });
  it('poisons when detect issues a second query', async () => {
    const i = input();
    const reader = await createSeedReader(i.seeds);
    const ctx = detectContext(i.seeds, i.repositoryAnchor, reader.db);
    await triageStep.detect!(ctx);
    await reader.db
      .select()
      .from(schema.tasks)
      .catch(() => undefined);
    expect(() => reader.assertComplete()).toThrow('poisoned');
  });
  it('builds a detect context that cannot start runtime work', async () => {
    const i = input();
    const reader = await createSeedReader(i.seeds);
    const ctx = detectContext(i.seeds, i.repositoryAnchor, reader.db);
    await expect(ctx.emitProgress({} as never)).rejects.toThrow();
    expect(ctx.taskId).toBe(i.seeds.identity.taskId);
    expect(ctx.signal.aborted).toBe(false);
  });
  it('refuses a derivation when detect never issued the registered task read', async () => {
    const { detect } = await deriveTriage(input());
    const spy = vi.spyOn(triageStep, 'detect').mockResolvedValue(detect as never);
    try {
      await expect(deriveTriage(input())).rejects.toThrow(
        'Missing required production projections',
      );
    } finally {
      spy.mockRestore();
    }
  });
  it('refuses a derivation whose production code swallowed an unknown query', async () => {
    const real = triageStep.detect!.bind(triageStep);
    const spy = vi.spyOn(triageStep, 'detect').mockImplementation(async (ctx) => {
      const out = await real(ctx);
      await ctx.db
        .select()
        .from(schema.tasks)
        .catch(() => undefined);
      return out;
    });
    try {
      await expect(deriveTriage(input())).rejects.toThrow('poisoned');
    } finally {
      spy.mockRestore();
    }
  });
});

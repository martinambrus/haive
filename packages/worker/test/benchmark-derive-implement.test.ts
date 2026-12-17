import { describe, expect, it, vi } from 'vitest';
import { drizzle } from 'drizzle-orm/pg-proxy';
import { schema, type Database } from '@haive/database';
import { CONFIG_KEYS } from '@haive/shared';
import { canonicalJson } from '@haive/module-benchmarks/pack-codec';
import { deriveUnitSeeds, createSeedReader } from '../src/benchmark/seed-reader.js';
import { decodeAuthoring } from '../src/benchmark/authored-inputs.js';
import { frozenDatabase } from '../src/benchmark/manifest-inputs.js';
import { withFrozenConfig } from '../src/benchmark/frozen-config.js';
import { deriveImplement } from '../src/benchmark/derive/implement.js';
import { detectContext, type DerivationInput } from '../src/benchmark/derive/types.js';
import { phase2ImplementStep } from '../src/step-engine/steps/workflow/07-phase-2-implement.js';
import { readRole } from '../src/step-engine/read-role.js';
import { getTaskEnvTemplate } from '../src/step-engine/steps/env-replicate/_shared.js';
import { loadPlanImpactContext } from '../src/step-engine/steps/workflow/_plan-impact.js';
import {
  readPlanImpactTask,
  readPlanNodeLinks,
  readRoleTaskColumns,
  readTaskEnvTemplateId,
} from '../src/step-engine/steps/workflow/_task-reads.js';
import { authoredPacket } from './support/benchmark-authoring.js';

const ANCHOR = '/scratch/host-repo';
const SPEC = '# Goal\nDo the requested thing.\n\n## Notes\nKeep it small.';

function input(
  unitId: 'implement-a' | 'implement-b' = 'implement-a',
  authoredUnit: Record<string, unknown> = {},
): DerivationInput {
  const p = authoredPacket();
  const authored = decodeAuthoring(p.authoring, p);
  Object.assign(authored.units[unitId], authoredUnit);
  return {
    authored,
    unitId,
    seeds: deriveUnitSeeds(authored, unitId),
    repositoryAnchor: ANCHOR,
    tree: { files: [], directories: [], hash: '0'.repeat(64) },
    commit: 'a'.repeat(40),
  };
}
const approved = (body: string, extra: Record<string, unknown> = {}) => ({
  spec: { stage: 'approved', body },
  summary: 'Adds the thing',
  feedback: 'Approved as written',
  ...extra,
});
const wire = {
  sandboxWorkspacePath: '/haive/workdir',
  fixContext: null,
  fixIsHuman: false,
  fixMarked: false,
  fixGuidance: '',
  sameCheckRepeat: null,
  priorFixContext: '',
  round: 0,
  planImpact: '',
  browserTesting: false,
};

describe('implement derivation', () => {
  it('freezes a hand-checked detect for a no-spec unit', async () => {
    const derived = await deriveImplement(input('implement-b'));
    const brief = '# Task B\n\nRequested behavior B.';
    expect(derived.detect).toEqual({
      ...wire,
      taskBrief: brief,
      specSummary: 'Task B',
      spec: brief,
      specView: brief,
      gateFeedback: '',
    });
    expect(derived.form).toEqual({});
    expect(derived.plan).toEqual({ nodes: [], targetId: null, expectedVersion: null });
    expect(derived.hostPathBindings).toEqual([]);
    expect(derived.preparationReads).toEqual(['task-repository', 'implementation-checks']);
  });
  it('takes spec, summary and feedback from the 04 and 06 rows for an approved spec', async () => {
    const derived = await deriveImplement(
      input('implement-a', approved(SPEC, { form: { instructions: 'Be terse' } })),
    );
    expect(derived.detect).toEqual({
      ...wire,
      taskBrief: '# Task A\n\nRequested behavior A.',
      specSummary: 'Adds the thing',
      spec: SPEC,
      specView: SPEC,
      gateFeedback: 'Approved as written',
    });
    expect(derived.form).toEqual({ instructions: 'Be terse' });
  });
  it('refuses an authored summary without an approved spec', async () => {
    await expect(deriveImplement(input('implement-a', { summary: 'orphan' }))).rejects.toThrow(
      'Implement summary needs an approved spec',
    );
  });
  it('refuses a spec section over 8 body lines before reading anything', async () => {
    const long = `# Goal\n${Array.from({ length: 9 }, (_, i) => `line ${i}`).join('\n')}`;
    await expect(deriveImplement(input('implement-a', approved(long)))).rejects.toThrow(
      'Implement spec section too long for the benchmark cohort (limit 8 body lines)',
    );
    const edge = `# Goal\n${Array.from({ length: 8 }, (_, i) => `line ${i}`).join('\n')}`;
    await expect(deriveImplement(input('implement-a', approved(edge)))).resolves.toBeDefined();
  });
  it('is byte-identical across two runs', async () => {
    const a = await deriveImplement(input('implement-a', approved(SPEC)));
    const b = await deriveImplement(input('implement-a', approved(SPEC)));
    expect(canonicalJson(a)).toBe(canonicalJson(b));
  });
  it('keeps the host path out of upstream and equals the allowlisted projection', async () => {
    const i = input('implement-a', approved(SPEC));
    const { upstream, detect } = await deriveImplement(i);
    expect(JSON.stringify([upstream, detect])).not.toContain(ANCHOR);
    const t = i.seeds.task;
    expect(upstream).toEqual({
      worktreeSetup: { sandboxWorktreePath: '/haive/workdir', baseBranch: i.commit },
      specStage: {
        stage: 'approved',
        step: '04-phase-0b-pre-planning',
        spec: SPEC,
        summary: 'Adds the thing',
      },
      approval: { feedback: 'Approved as written' },
      taskMeta: { title: t.title, description: t.description, metadata: t.metadata },
      envTemplate: null,
      planImpact: '',
      fixHistory: { diagnosis: null, sameCheckRepeat: null, priorFixContext: '' },
      config: { [CONFIG_KEYS.SPEC_VIEW_MODE]: 'toc', [CONFIG_KEYS.PLAN_CANVAS_ENABLED]: 'true' },
    });
  });
  it('replays its preparation reads through the real prepare with nothing left over', async () => {
    const i = input('implement-a', approved(SPEC));
    const derived = await deriveImplement(i);
    const reader = await createSeedReader(i.seeds);
    const replay = frozenDatabase(reader.registeredReads(derived.preparationReads));
    const ctx = detectContext(i.seeds, i.repositoryAnchor, replay.db);
    await phase2ImplementStep.llm!.prepare!({
      ctx,
      detected: structuredClone(derived.detect),
      formValues: derived.form,
    } as never);
    replay.assertComplete();
  });
});

describe('implement derivation controls', () => {
  const detectOnly = async () => {
    const i = input('implement-a', approved(SPEC));
    const reader = await createSeedReader(i.seeds);
    return { i, reader };
  };
  it('poisons when an unregistered production read happens in detect', async () => {
    const { i, reader } = await detectOnly();
    await expect(
      phase2ImplementStep.detect!(detectContext(i.seeds, ANCHOR, reader.db)),
    ).rejects.toThrow();
    expect(() => reader.assertComplete()).toThrow('poisoned');
  });
  it('fails the derivation when a read swallowed by plan impact is unregistered', async () => {
    const i = input('implement-a', approved(SPEC));
    const reader = await createSeedReader(i.seeds);
    await expect(
      withFrozenConfig({ [CONFIG_KEYS.PLAN_CANVAS_ENABLED]: 'true' }, () =>
        loadPlanImpactContext(detectContext(i.seeds, ANCHOR, reader.db) as never),
      ),
    ).resolves.toBeNull();
    expect(() => reader.assertComplete()).toThrow('poisoned');
  });
  it('refuses a derivation whose production code swallowed an unknown query', async () => {
    const real = phase2ImplementStep.detect!.bind(phase2ImplementStep);
    const spy = vi.spyOn(phase2ImplementStep, 'detect').mockImplementation(async (ctx) => {
      const out = await real(ctx);
      await ctx.db
        .select()
        .from(schema.tasks)
        .catch(() => undefined);
      return out;
    });
    try {
      await expect(deriveImplement(input())).rejects.toThrow('poisoned');
    } finally {
      spy.mockRestore();
    }
  });
  it('refuses a derivation that registered a read detect never issued', async () => {
    const detect = (await deriveImplement(input())).detect;
    const spy = vi.spyOn(phase2ImplementStep, 'detect').mockResolvedValue(detect as never);
    try {
      await expect(deriveImplement(input())).rejects.toThrow();
    } finally {
      spy.mockRestore();
    }
  });
  it('fails when a swallowed config read asks for an unfrozen key', async () => {
    await expect(
      withFrozenConfig({ [CONFIG_KEYS.PLAN_CANVAS_ENABLED]: 'true' }, async () => {
        const { configService } = await import('@haive/shared');
        await configService.get(CONFIG_KEYS.SPEC_VIEW_MODE).catch(() => undefined);
      }),
    ).rejects.toThrow('unexpected key');
  });
});

describe('extracted production reads keep their SQL byte-for-byte', () => {
  const id = '00000000-0000-4000-8000-0000000000aa';
  const record = () => {
    const log: [string, unknown[], string][] = [];
    const db = drizzle(
      async (sql, params, method) => {
        log.push([sql, params, method]);
        const repo = /^select "repository_id" from "tasks" where/.test(sql);
        return { rows: repo ? [['00000000-0000-4000-8000-000000000001']] : [] };
      },
      { schema },
    ) as unknown as Database;
    return { log, db };
  };
  // Recorded from the unchanged inline production code (g-impl/sql-before.json).
  const ENV = [
    'select "env_template_id" from "tasks" "tasks" where "tasks"."id" = $1 limit $2',
    [id, 1],
    'all',
  ];
  const ROLE = [
    'select "data_edge_plan", "execution_path", "run_list_snapshot" from "tasks" "tasks" where "tasks"."id" = $1 limit $2',
    [id, 1],
    'all',
  ];
  const IMPACT = [
    'select "repository_id" from "tasks" where "tasks"."id" = $1 limit $2',
    [id, 1],
    'all',
  ];
  const LINKS = [
    'select "plan_node_tasks"."node_id", "plan_nodes"."title" from "plan_node_tasks" inner join "plan_nodes" on "plan_nodes"."id" = "plan_node_tasks"."node_id" where "plan_node_tasks"."task_id" = $1',
    [id],
    'all',
  ];
  it('issues the recorded SQL from the helpers and from their production callers', async () => {
    for (const [expected, helper, caller] of [
      [
        ENV,
        (db: Database) => readTaskEnvTemplateId(db, id),
        (db: Database) => getTaskEnvTemplate(db, id),
      ],
      [
        ROLE,
        (db: Database) => readRoleTaskColumns(db, id),
        (db: Database) => readRole({ taskId: id, round: 0, db } as never, 'draft'),
      ],
      [IMPACT, (db: Database) => readPlanImpactTask(db, id), null],
      [LINKS, (db: Database) => readPlanNodeLinks(db, id), null],
    ] as const) {
      const direct = record();
      await helper(direct.db);
      expect(direct.log[0]).toEqual(expected);
      if (caller) {
        const via = record();
        await caller(via.db);
        expect(via.log[0]).toEqual(expected);
      }
    }
    const impact = record();
    const ctx = { taskId: id, db: impact.db, logger: { warn() {} } } as never;
    await withFrozenConfig({ [CONFIG_KEYS.PLAN_CANVAS_ENABLED]: 'true' }, () =>
      loadPlanImpactContext(ctx),
    );
    expect(impact.log[0]).toEqual(IMPACT);
    expect(impact.log.at(-1)).toEqual(LINKS);
  });
});

import type { Redis } from 'ioredis';
import { describe, expect, it } from 'vitest';
import { schema } from '@haive/database';
import { CLI_ROLE_ID_MAX_LENGTH } from '@haive/shared';
import {
  MODULE_ID_MAX_LENGTH,
  MODULES_LOADED_WORKER_KEY,
  parseStepId,
  STEP_ID_MAX_LENGTH,
} from '@haive/shared/modularity';
import {
  publishWorkerBootReport,
  registerModuleSteps,
  type ModuleTaskTypeOutcome,
  type WorkerModuleEntry,
} from '../src/modules/loader.js';
import { StepRegistry } from '../src/step-engine/registry.js';
import type { StepDefinition } from '../src/step-engine/step-definition.js';

function step(id: string): StepDefinition {
  return { metadata: { id, workflowType: 'x', title: id } } as unknown as StepDefinition;
}

const seed = (stepIds: string[] | null, over: Record<string, unknown> = {}) => ({
  slug: 'weekly',
  displayName: 'Weekly report',
  runListStrategy: 'static',
  stepIds,
  selectable: true,
  requiresRepository: false,
  ...over,
});

function entryFor(taskTypes: unknown[], localSteps: string[] = ['report']): WorkerModuleEntry {
  return {
    packageName: '@haive/module-fx',
    manifest: { id: 'fx', name: 'Fixture', version: '1.0.0', schemaVersion: 1, taskTypes },
    steps: localSteps.map(step),
  };
}

const load = (entry: WorkerModuleEntry) => registerModuleSteps(new StepRegistry(), [entry]);

describe('module step ids at registration', () => {
  it.each(['_x', '-x'])('refuses %s before it enters the registry', (localId) => {
    const registry = new StepRegistry();
    expect(() => registerModuleSteps(registry, [entryFor([], [localId])])).toThrow(
      `Module fx step "${localId}" is not a valid local step id`,
    );
    expect(registry.all()).toEqual([]);
  });

  it('round-trips a digit-leading id with internal punctuation', () => {
    const [loaded] = load(entryFor([], ['1_x-y']));
    expect(parseStepId(loaded!.stepIds[0]!)).toEqual({
      kind: 'module',
      moduleId: 'fx',
      localId: '1_x-y',
    });
  });

  it.each(['x', 'm'.repeat(MODULE_ID_MAX_LENGTH)])(
    'counts the namespace of %s against the storage limit',
    (id) => {
      expect(schema.taskSteps.stepId.getSQLType()).toBe(`varchar(${STEP_ID_MAX_LENGTH})`);
      const prefix = `module.${id}.`;
      const localId = 'a'.repeat(STEP_ID_MAX_LENGTH - prefix.length);
      const entry = {
        packageName: `@haive/module-${id}`,
        manifest: { id, name: 'Fixture', version: '1', schemaVersion: 1 },
      };
      expect(load({ ...entry, steps: [step(localId)] })[0]!.stepIds).toEqual([prefix + localId]);
      const registry = new StepRegistry();
      expect(() =>
        registerModuleSteps(registry, [{ ...entry, steps: [step(localId + 'a')] }]),
      ).toThrow(`Module ${id} step "${localId}a" is not a valid local step id`);
      // The refusal names the limit, since the id itself is well formed.
      expect(() =>
        registerModuleSteps(new StepRegistry(), [{ ...entry, steps: [step(localId + 'a')] }]),
      ).toThrow(`at most ${STEP_ID_MAX_LENGTH} characters`);
      expect(registry.all()).toEqual([]);
    },
  );
});

describe('module CLI role ids at registration', () => {
  it.each([33, 64])('refuses a %i-character role before registering the step', (length) => {
    const roleId = 'r'.repeat(length);
    const entry = entryFor([]);
    entry.steps = [
      {
        ...step('report'),
        metadata: {
          ...step('report').metadata,
          cliRoles: [
            { id: 'reviewer', label: 'Reviewer' },
            { id: roleId, label: 'Long role' },
          ],
        },
      },
    ];
    const registry = new StepRegistry();
    expect(() => registerModuleSteps(registry, [entry])).toThrow(
      `Module fx step "report" cliRoles id "${roleId}" must be at most 32 characters`,
    );
    expect(registry.all()).toEqual([]);
  });

  it('accepts a role at the storage limit without changing its id', () => {
    expect(CLI_ROLE_ID_MAX_LENGTH).toBe(32);
    expect(schema.userStepCliRolePreferences.role.getSQLType()).toBe(
      `varchar(${CLI_ROLE_ID_MAX_LENGTH})`,
    );
    expect(schema.taskStepCliChoices.role.getSQLType()).toBe(`varchar(${CLI_ROLE_ID_MAX_LENGTH})`);
    const roleId = 'r'.repeat(32);
    const entry = entryFor([]);
    entry.steps = [
      {
        ...step('report'),
        metadata: {
          ...step('report').metadata,
          cliRoles: [{ id: roleId, label: 'Boundary role' }],
        },
      },
    ];
    const registry = new StepRegistry();
    registerModuleSteps(registry, [entry]);
    expect(registry.require('module.fx.report').metadata.cliRoles).toEqual([
      { id: roleId, label: 'Boundary role' },
    ]);
  });
});

describe('module task type seeds at load', () => {
  it('fails the boot naming the module, the task type and the step when a seed names an own step the module did not register', () => {
    expect(() => load(entryFor([seed(['module.fx.report', 'module.fx.missing'])]))).toThrow(
      'Module fx task type "weekly" step "module.fx.missing" is not one of its steps',
    );
  });

  it('names the first of several seeds that is wrong', () => {
    expect(() =>
      load(entryFor([seed(['module.fx.report']), seed(['module.fx.gone'], { slug: 'daily' })])),
    ).toThrow(/Module fx task type "daily" step "module.fx.gone" is not one of its steps/);
  });

  it('loads a seed whose own steps are all registered, and keeps it on the manifest', () => {
    const [loaded] = load(
      entryFor([seed(['module.fx.report', 'module.fx.send'])], ['report', 'send']),
    );
    expect(loaded!.manifest.taskTypes?.map((t) => t.slug)).toEqual(['weekly']);
    expect(loaded!.stepIds).toEqual(['module.fx.report', 'module.fx.send']);
  });

  it('does not check a core id at boot: a renamed core step is not a crash', () => {
    const [loaded] = load(
      entryFor([seed(['01-env-detect', 'no-such-core-step', 'module.fx.report'])]),
    );
    expect(loaded!.manifest.taskTypes).toHaveLength(1);
  });

  it('loads a module that declares no task types', () => {
    const [loaded] = load({
      ...entryFor([]),
      manifest: { id: 'fx', name: 'F', version: '1', schemaVersion: 1 },
    });
    expect(loaded!.manifest.taskTypes).toBeUndefined();
  });

  it('refuses a seed the manifest forbids, naming the module and the slug', () => {
    expect(() => load(entryFor([seed(null, { runListStrategy: 'workflow_paths' })]))).toThrow(
      /Invalid manifest in module @haive\/module-fx: taskTypes\.0: task type "weekly"/,
    );
    expect(() => load(entryFor([seed(['module.gx.report'])]))).toThrow(
      /Invalid manifest in module @haive\/module-fx: .*"weekly".*module\.gx\.report/,
    );
    expect(() => load(entryFor([seed(['custom.mine.step'])]))).toThrow(
      /Invalid manifest in module @haive\/module-fx: .*"weekly".*custom\.mine\.step/,
    );
  });
});

describe('the worker boot report', () => {
  async function published(taskTypes: Record<string, ModuleTaskTypeOutcome>) {
    const writes: [string, string][] = [];
    const redis = {
      set: async (key: string, value: string) => void writes.push([key, value]),
    } as unknown as Redis;
    const loaded = registerModuleSteps(new StepRegistry(), [
      entryFor([seed(['module.fx.report'])]),
      {
        packageName: '@haive/module-gx',
        manifest: { id: 'gx', name: 'G', version: '1', schemaVersion: 1 },
      },
    ]);
    await publishWorkerBootReport(redis, loaded, { fx: 'none', gx: 'none' }, taskTypes);
    expect(writes).toHaveLength(1);
    expect(writes[0]![0]).toBe(MODULES_LOADED_WORKER_KEY);
    return JSON.parse(writes[0]![1]) as {
      modules: { id: string; taskTypes: unknown }[];
    };
  }

  it("carries each module's seeded slugs and the slugs it could not take", async () => {
    const report = await published({
      fx: { seeded: ['fx__weekly'], conflicts: [{ slug: 'fx__daily', heldBy: 'admin' }] },
    });
    expect(report.modules.map((m) => m.id)).toEqual(['fx', 'gx']);
    expect(report.modules[0]!.taskTypes).toEqual({
      seeded: ['fx__weekly'],
      conflicts: [{ slug: 'fx__daily', heldBy: 'admin' }],
    });
  });

  it('carries the seeds the checks refused, with each problem', async () => {
    const invalid = [
      { slug: 'fx__bad', issues: [{ kind: 'unknown-step' as const, index: 0, stepId: 'gone' }] },
    ];
    const report = await published({ fx: { seeded: [], conflicts: [], invalid } });
    expect(report.modules[0]!.taskTypes).toEqual({ seeded: [], conflicts: [], invalid });
  });

  it('gives a module the seed said nothing about empty lists', async () => {
    const report = await published({ fx: { seeded: ['fx__weekly'], conflicts: [] } });
    expect(report.modules[1]!.taskTypes).toEqual({ seeded: [], conflicts: [] });
  });
});

describe('module mining seats at load', () => {
  const seats = [{ id: 'security', label: 'Security' }];
  function miningEntry(localId = 'analyze', mining = true): WorkerModuleEntry {
    return {
      packageName: '@haive/module-fx',
      manifest: {
        id: 'fx',
        name: 'F',
        version: '1',
        schemaVersion: 1,
        miningSeats: { analyze: seats },
      },
      steps: [{ ...step(localId), ...(mining ? { agentMining: {} } : {}) } as StepDefinition],
    };
  }
  it('retains the declaration and namespaces its exported mining step', () => {
    const [loaded] = load(miningEntry());
    expect(loaded).toMatchObject({
      stepIds: ['module.fx.analyze'],
      manifest: { miningSeats: { analyze: seats } },
    });
  });
  it('refuses a seat declaration for an unexported step', () => {
    expect(() => load(miningEntry('other'))).toThrow(/Module fx.*analyze.*not one of its steps/);
  });
  it('refuses seats for an exported step without mining', () => {
    expect(() => load(miningEntry('analyze', false))).toThrow(/Module fx.*analyze.*agentMining/);
  });
  it('refuses a seat id that is also one of the step cliRoles ids', () => {
    const entry = miningEntry();
    const [def] = entry.steps!;
    entry.steps = [
      {
        ...def,
        metadata: { ...def!.metadata, cliRoles: [{ id: 'security', label: 'Security' }] },
      } as StepDefinition,
    ];
    expect(() => load(entry)).toThrow(/Module fx.*analyze.*reuses cliRoles id "security"/);
  });
  it.each(['08c-code-review', 'module.gx.analyze', 'module.fx.analyze'])(
    'cannot claim a core or namespaced step %s',
    (id) => {
      const entry = miningEntry();
      entry.manifest = {
        id: 'fx',
        name: 'F',
        version: '1',
        schemaVersion: 1,
        miningSeats: { [id]: seats },
      };
      expect(() => load(entry)).toThrow();
    },
  );
});

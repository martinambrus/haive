import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { schema } from '@haive/database';
import { createFakeDb } from '@haive/database/testing';
import { normalizeContent, sha256Hex } from '@haive/shared';
import type { StepContext } from '../src/step-engine/step-definition.js';
import { upgradeRollbackStep } from '../src/step-engine/steps/onboarding-upgrade/04-upgrade-rollback.js';
import { expandManifestFor, REFERENCE_CONTEXT } from '../src/step-engine/template-manifest.js';
import { recordWritten } from './support/upgrade-apply-record.js';
import { rowSnapshot } from './support/upgrade-plan-grid.js';

const USER = '00000000-0000-4000-8000-0000000000a1';
const REPO = '00000000-0000-4000-8000-0000000000b1';
const TASK = '00000000-0000-4000-8000-0000000000c1';
const UPGRADE_TASK = '00000000-0000-4000-8000-0000000000c2';
const ONBOARDING_TASK = '00000000-0000-4000-8000-0000000000c3';
const PRIOR_ROW = '00000000-0000-4000-8000-0000000000d1';
const REMOVED = '.claude/agents/gone.md';
const CREATED = '.claude/agents/new.md';
const KEPT = '.claude/agents/old.md';
const hashOf = (text: string) => sha256Hex(normalizeContent(text));

const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((d) => rm(d, { recursive: true, force: true })));
});

/** The context a rollback puts back, with the RTK value given, or none at all for `undefined`. */
const context = (rtkEnabled: boolean | undefined): Record<string, unknown> => {
  const { rtkEnabled: _own, ...rest } = REFERENCE_CONTEXT as unknown as Record<string, unknown>;
  return rtkEnabled === undefined ? rest : { ...rest, rtkEnabled };
};
/** What the repository holds before the rollback, from the upgrade's render: no case restores it. */
const UPGRADED = { ...context(true), framework: 'laravel' };

/** What the plan of the upgrade being undone stored. `null` is no plan stored at all, and a plan
 *  that names nothing is one stored before the question was recorded. */
type Plan = { rtkFollowsLive?: boolean } | null;

function database(plan: Plan, repository: Record<string, unknown> = {}) {
  const fake = createFakeDb({
    tasks: schema.tasks,
    taskEvents: schema.taskEvents,
    repositories: schema.repositories,
    onboardingArtifacts: schema.onboardingArtifacts,
    cliProviders: schema.cliProviders,
    projectStateSync: schema.projectStateSync,
    projectStateOutbox: schema.projectStateOutbox,
    taskSteps: schema.taskSteps,
    projectStateConflicts: schema.projectStateConflicts,
    customBundles: schema.customBundles,
    customBundleItems: schema.customBundleItems,
  });
  fake.insert(schema.repositories, {
    status: 'ready',
    id: REPO,
    userId: USER,
    name: 'acme',
    source: 'blank',
    renderContext: { ...UPGRADED, rtkChoiceRecorded: true },
    ...repository,
  });
  if (plan !== null) {
    fake.insert(schema.taskSteps, {
      taskId: UPGRADE_TASK,
      stepId: '01-upgrade-plan',
      stepIndex: 1,
      round: 0,
      title: 'Plan upgrade',
      status: 'done',
      output: { repositoryId: REPO, entries: [], ...plan },
    });
  }
  fake.insert(schema.tasks, {
    id: TASK,
    userId: USER,
    repositoryId: REPO,
    type: 'onboarding_upgrade',
    status: 'running',
    title: 'rollback',
  });
  return fake;
}

async function root() {
  const dir = await mkdtemp(join(tmpdir(), 'upgrade-rollback-rtk-choice-'));
  dirs.push(dir);
  return dir;
}

function stepContext(fake: ReturnType<typeof database>, repoPath: string): StepContext {
  const noop = () => undefined;
  return {
    db: fake.db,
    repoPath,
    taskId: TASK,
    userId: USER,
    logger: { info: noop, warn: noop, error: noop, debug: noop },
  } as unknown as StepContext;
}

/** An upgrade that removed a file the rollback puts back from a prior row, which carries the context
 *  the rollback restores. */
async function viaRestoredSnapshot(
  restoredRtk: boolean | undefined,
  plan: Plan,
  repository: Record<string, unknown> = {},
  snapshot: Record<string, unknown> = context(restoredRtk),
) {
  const repoPath = await root();
  const fake = database(plan, repository);
  const detected = {
    repositoryId: REPO,
    rolledBackFromTaskId: UPGRADE_TASK,
    targets: [
      {
        diskPath: REMOVED,
        templateId: 'agent.gone',
        templateKind: 'agent',
        templateSchemaVersion: 1,
        priorArtifactId: PRIOR_ROW,
        upgradeArtifactId: null,
        removed: true,
        priorTemplateContentHash: hashOf('GONE\n'),
        priorWrittenHash: hashOf('GONE\n'),
        priorWrittenContent: 'GONE\n',
        priorFormValuesSnapshot: snapshot,
      },
    ],
    newArtifactsToUndo: [],
    warnings: [],
  };
  const out = await recordWritten(
    upgradeRollbackStep.apply(stepContext(fake, repoPath), { detected } as never),
  );
  return { fake, out, restored: context(restoredRtk) };
}

/** An upgrade that only created a file: nothing is restored from a prior row, so the context is the
 *  one the rows still live carry. */
async function viaLiveRows(
  liveRtk: boolean | undefined,
  plan: Plan,
  more: {
    repository?: Record<string, unknown>;
    rows?: Record<string, unknown>[];
    maintainedClaude?: boolean;
  } = {},
) {
  const repoPath = await root();
  await mkdir(join(repoPath, '.claude/agents'), { recursive: true });
  await writeFile(join(repoPath, CREATED), 'HAIVE\n', 'utf8');
  const fake = database(plan, more.repository);
  const row = (over: Record<string, unknown>) =>
    fake.insert(schema.onboardingArtifacts, {
      userId: USER,
      repositoryId: REPO,
      templateKind: 'agent',
      templateSchemaVersion: 1,
      templateContentHash: hashOf('HAIVE\n'),
      writtenHash: hashOf('HAIVE\n'),
      ...over,
    });
  const upgradeRow = row({
    taskId: UPGRADE_TASK,
    diskPath: CREATED,
    templateId: 'agent.new',
    source: 'upgrade',
    formValuesSnapshot: more.maintainedClaude
      ? { ...UPGRADED, enabledCliProviders: rowSnapshot('newer-unrecorded').enabledCliProviders }
      : UPGRADED,
    generatedAt: new Date('2026-02-01T00:00:00Z'),
  });
  row({
    taskId: ONBOARDING_TASK,
    diskPath: KEPT,
    templateId: 'agent.old',
    source: 'onboarding',
    formValuesSnapshot: context(liveRtk),
    generatedAt: new Date('2026-01-01T00:00:00Z'),
  });
  for (const over of more.rows ?? []) row(over);
  const detected = {
    repositoryId: REPO,
    rolledBackFromTaskId: UPGRADE_TASK,
    targets: [],
    newArtifactsToUndo: [
      {
        diskPath: CREATED,
        templateKind: 'agent',
        upgradeArtifactId: upgradeRow.id as string,
        writtenHash: hashOf('HAIVE\n'),
      },
    ],
    warnings: [],
  };
  const out = await recordWritten(
    upgradeRollbackStep.apply(stepContext(fake, repoPath), { detected } as never),
  );
  return { fake, out, restored: context(liveRtk) };
}

const paths = [
  ['restores a prior row’s context', viaRestoredSnapshot],
  ['takes the context the rows still live carry', viaLiveRows],
] as const;

describe.each(paths)('the RTK choice of a rollback that %s', (_name, run) => {
  /** The column after the rollback, once it is certain the restored context was recorded at all. */
  const recordedAs = async (held: boolean | undefined, plan: Plan): Promise<unknown> => {
    const { fake, out, restored } = await run(held, plan);
    expect(out.recordWrite, out.warnings.join('\n')).toBe('written');
    expect(fake.rows(schema.projectStateSync)).toHaveLength(1);
    const column = fake.rows(schema.repositories)[0]!.renderContext;
    expect(column).toMatchObject(restored);
    return column;
  };

  it('is recorded when the plan of the upgrade found a choice and the context holds a value', async () => {
    const column = await recordedAs(false, { rtkFollowsLive: true });

    expect(column).toEqual({
      ...context(false),
      cliTargets: [],
      legacyAgentFallback: true,
      rtkChoiceRecorded: true,
    });
  });

  it('is not, when the plan found none, though the context holds a value', async () => {
    const column = await recordedAs(false, { rtkFollowsLive: false });

    expect(column).toEqual({
      ...context(false),
      cliTargets: [],
      legacyAgentFallback: true,
      rtkChoiceRecorded: false,
    });
  });

  it('is not, when the plan was stored before it recorded the question', async () => {
    const column = await recordedAs(true, {});

    expect(column).toEqual({
      ...context(true),
      cliTargets: [],
      legacyAgentFallback: true,
      rtkChoiceRecorded: false,
    });
  });

  it('is not, when the upgrade has no plan stored', async () => {
    const column = await recordedAs(true, null);

    expect(column).toEqual({
      ...context(true),
      cliTargets: [],
      legacyAgentFallback: true,
      rtkChoiceRecorded: false,
    });
  });

  it('is not, when the plan found a choice but the context holds no value', async () => {
    const column = await recordedAs(undefined, { rtkFollowsLive: true });

    expect(column).toEqual({
      ...context(undefined),
      cliTargets: [],
      legacyAgentFallback: true,
      rtkChoiceRecorded: false,
    });
  });
});

describe('a rollback on an install where a person switched RTK', () => {
  const settingsOfBase = (fake: ReturnType<typeof database>) =>
    (fake.rows(schema.projectStateSync)[0]!.baseSnapshot as { settings: Record<string, unknown> })
      .settings;

  it('stores no recorded choice in the column, and the record still carries the switch', async () => {
    const { fake, out } = await viaRestoredSnapshot(
      false,
      { rtkFollowsLive: false },
      { rtkEnabled: true, rtkChoiceMadeAt: new Date(1000) },
    );

    expect(out.recordWrite, out.warnings.join('\n')).toBe('written');
    expect(fake.rows(schema.repositories)[0]!.renderContext).toEqual({
      ...context(false),
      cliTargets: [],
      legacyAgentFallback: true,
      rtkChoiceRecorded: false,
    });
    expect(settingsOfBase(fake)).toEqual({ 'rtk-enabled': true });
  });

  it('leaves the switch out of the record while nobody made it', async () => {
    const { fake, out } = await viaRestoredSnapshot(
      false,
      { rtkFollowsLive: false },
      { rtkEnabled: true },
    );

    expect(out.recordWrite, out.warnings.join('\n')).toBe('written');
    expect(settingsOfBase(fake)).toEqual({});
  });
});

describe('a rollback whose plan followed the live RTK switch, though nobody stamped it', () => {
  const snapshotWith = (rtkEnabled: boolean) => ({
    ...rowSnapshot('newer-unrecorded'),
    rtkEnabled,
  });
  const idsOf = (rtkEnabled: boolean) =>
    expandManifestFor(
      snapshotWith(rtkEnabled) as unknown as Parameters<typeof expandManifestFor>[0],
    ).map((r) => r.templateId);
  const rtkOnly = idsOf(true).filter((id) => !idsOf(false).includes(id));
  const heldAfter = async (restored: boolean, plan: Plan, live: boolean) => {
    const { fake, out } = await viaRestoredSnapshot(
      restored,
      plan,
      {
        rtkEnabled: live,
        renderContext: { ...UPGRADED, cliTargets: ['claude-code'], rtkChoiceRecorded: true },
      },
      snapshotWith(restored),
    );
    expect(out.recordWrite, out.warnings.join('\n')).toBe('written');
    return fake.rows(schema.repositories)[0]!.applicableTemplateIds as string[];
  };

  it('expands without the RTK-only templates when restored on and live off', async () => {
    expect(rtkOnly).not.toEqual([]);
    const held = await heldAfter(true, { rtkFollowsLive: true }, false);

    expect(held.filter((id) => rtkOnly.includes(id))).toEqual([]);
  });

  it('expands with every RTK-only template when restored off and live on', async () => {
    expect(await heldAfter(false, { rtkFollowsLive: true }, true)).toEqual(
      expect.arrayContaining(rtkOnly),
    );
  });

  it('keeps the restored context’s own value when the plan found no choice', async () => {
    expect(await heldAfter(true, { rtkFollowsLive: false }, false)).toEqual(
      expect.arrayContaining(rtkOnly),
    );
  });
});

describe('a rollback that takes the live rows’ context beside an older row that recorded RTK', () => {
  const newerRow = {
    taskId: ONBOARDING_TASK,
    diskPath: '.claude/agents/newer.md',
    templateId: 'agent.newer',
    source: 'onboarding',
    formValuesSnapshot: rowSnapshot('newer-unrecorded'),
    generatedAt: new Date('2026-01-15T00:00:00Z'),
  };
  const ids = (rtkEnabled: boolean) =>
    expandManifestFor({
      ...rowSnapshot('newer-unrecorded'),
      rtkEnabled,
    } as unknown as Parameters<typeof expandManifestFor>[0]).map((r) => r.templateId);
  const rtkOnly = ids(true).filter((id) => !ids(false).includes(id));

  it('records the newest once a person switched RTK, and expands it with the switch', async () => {
    expect(rtkOnly).not.toEqual([]);
    const { fake, out } = await viaLiveRows(
      false,
      { rtkFollowsLive: false },
      {
        repository: {
          rtkEnabled: true,
          rtkChoiceMadeAt: new Date(1000),
          renderContext: null,
        },
        rows: [newerRow],
        maintainedClaude: true,
      },
    );

    expect(out.recordWrite, out.warnings.join('\n')).toBe('written');
    const repo = fake.rows(schema.repositories)[0]!;
    expect(repo.renderContext).toMatchObject({ framework: 'newer-unrecorded' });
    expect(repo.applicableTemplateIds).toEqual(expect.arrayContaining(rtkOnly));
  });

  it('records the newest that recorded RTK while nobody switched it', async () => {
    const { fake, out } = await viaLiveRows(
      false,
      { rtkFollowsLive: false },
      {
        repository: { renderContext: null },
        rows: [newerRow],
        maintainedClaude: true,
      },
    );

    expect(out.recordWrite, out.warnings.join('\n')).toBe('written');
    expect(fake.rows(schema.repositories)[0]!.renderContext).toMatchObject({ framework: null });
  });
});

describe('a rollback whose prior rows hold no snapshot that decodes', () => {
  it.each([
    ['an empty one', {}],
    ['none', null],
  ])(
    'writes %s as none, never as {}, and skips the record without a surviving snapshot',
    async (_n, held) => {
      const repoPath = await root();
      const fake = database({ rtkFollowsLive: true });
      const detected = {
        repositoryId: REPO,
        rolledBackFromTaskId: UPGRADE_TASK,
        targets: [
          {
            diskPath: REMOVED,
            templateId: 'agent.gone',
            templateKind: 'agent',
            templateSchemaVersion: 1,
            priorArtifactId: PRIOR_ROW,
            upgradeArtifactId: null,
            removed: true,
            priorTemplateContentHash: hashOf('GONE\n'),
            priorWrittenHash: hashOf('GONE\n'),
            priorWrittenContent: 'GONE\n',
            priorFormValuesSnapshot: held,
          },
        ],
        newArtifactsToUndo: [],
        warnings: [],
      };
      const out = await upgradeRollbackStep.apply(stepContext(fake, repoPath), {
        detected,
      } as never);
      expect(out.recordWrite).toBe('skipped');
      expect(fake.rows(schema.projectStateSync)).toEqual([]);

      const rows = fake.rows(schema.onboardingArtifacts);
      expect(rows).toHaveLength(1);
      expect(rows[0]!.formValuesSnapshot).toBeNull();
    },
  );
});

import { execFile } from 'node:child_process';
import { cp, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { promisify } from 'node:util';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { eq } from 'drizzle-orm';
import { schema } from '@haive/database';
import { createFakeDb } from '@haive/database/testing';
import {
  CLI_RULES_END,
  CLI_RULES_START,
  CLI_RULES_TEMPLATE_KIND,
  extractRegion,
  normalizeContent,
  sha256Hex,
  upsertRegion,
} from '@haive/shared';
import { StepRegistry } from '../src/step-engine/registry.js';
import type { StepContext } from '../src/step-engine/step-definition.js';
import { registerOnboardingUpgradeSteps } from '../src/step-engine/steps/onboarding-upgrade/index.js';
import { buildRtkAwarenessBlock } from '../src/step-engine/steps/onboarding/_rtk-templates.js';

const run = promisify(execFile);
const USER = '00000000-0000-4000-8000-0000000000a1';
const REPO = '00000000-0000-4000-8000-0000000000b1';
const TASK = '00000000-0000-4000-8000-0000000000c1';
const UPGRADE_TASK = '00000000-0000-4000-8000-0000000000c2';

const CREATED = '.claude/agents/new.md';
const CHANGED = '.claude/agents/changed.md';
const EDITED = '.claude/agents/edited.md';
const REMOVED = '.claude/agents/removed.md';
const MANIFEST = '.haive/install.json';
const NOTES = 'notes.txt';

const AGENTS_LEFT = '# Project\n\nOur notes.\n';
const AGENTS = `${AGENTS_LEFT}${buildRtkAwarenessBlock()}`;
const hashOf = (text: string) => sha256Hex(normalizeContent(text));

const CONTEXT = {
  projectInfo: { name: 'acme' },
  framework: 'drupal',
  acceptedAgentIds: ['code-reviewer'],
  customAgentSpecs: [],
  agentTargets: [{ dir: '.claude/agents', format: 'markdown', supportsLsp: false }],
  lspLanguages: [],
  rtkEnabled: false,
  enabledCliProviders: [{ name: 'claude-code', rulesFile: 'CLAUDE.md', rulesFileMode: 'import' }],
};

const gitIn =
  (root: string) =>
  async (...args: string[]) =>
    (await run('git', ['-C', root, ...args])).stdout;
const putIn = (root: string) => async (rel: string, body: string) => {
  await mkdir(join(root, rel, '..'), { recursive: true });
  await writeFile(join(root, rel), body, 'utf8');
};

const dirs: string[] = [];
const tempDir = () => mkdtemp(join(tmpdir(), 'upgrade-rollback-commit-'));
const remove = (dir: string) => rm(dir, { recursive: true, force: true });
afterEach(async () => {
  await Promise.all(dirs.splice(0).map(remove));
});

/** A repository as an upgrade left it, committed. */
let upgraded: string;
beforeAll(async () => {
  upgraded = await tempDir();
  const git = gitIn(upgraded);
  const put = putIn(upgraded);
  await git('init', '-q');
  await git('config', 'user.email', 't@example.com');
  await git('config', 'user.name', 'T');
  await git('config', 'gc.auto', '0');
  await put(CREATED, 'HAIVE\n');
  await put(CHANGED, 'UPGRADED\n');
  await put(EDITED, 'UPGRADED\n');
  await put(MANIFEST, JSON.stringify({ schemaVersion: 1, templateSetHash: 'a', templates: [] }));
  await put(NOTES, 'a\n');
  await put('AGENTS.md', AGENTS_LEFT);
  await git('add', '-A');
  await git('commit', '-qm', 'upgraded');
});
afterAll(() => remove(upgraded));

/** A copy of that repository with a person's own uncommitted edits on top, and its ledger. */
async function world() {
  const root = await tempDir();
  dirs.push(root);
  await cp(upgraded, root, { recursive: true });
  const git = gitIn(root);
  const put = putIn(root);
  await put(NOTES, 'mine\n');
  await put(EDITED, 'MINE\n');

  const fake = createFakeDb({
    auditEvents: schema.auditEvents,
    taskEvents: schema.taskEvents,
    tasks: schema.tasks,
    taskSteps: schema.taskSteps,
    users: schema.users,
    repositories: schema.repositories,
    onboardingArtifacts: schema.onboardingArtifacts,
    projectStateSync: schema.projectStateSync,
    projectStateOutbox: schema.projectStateOutbox,
    projectStateConflicts: schema.projectStateConflicts,
    customBundles: schema.customBundles,
    customBundleItems: schema.customBundleItems,
    cliProviders: schema.cliProviders,
  });
  fake.insert(schema.repositories, {
    id: REPO,
    userId: USER,
    name: 'acme',
    source: 'blank',
    status: 'ready',
  });
  fake.insert(schema.tasks, {
    id: TASK,
    userId: USER,
    repositoryId: REPO,
    type: 'onboarding_upgrade',
    status: 'running',
    title: 'rollback',
    metadata: { mode: 'rollback' },
  });
  const row = (diskPath: string, body: string, over: Record<string, unknown> = {}) =>
    fake.insert(schema.onboardingArtifacts, {
      userId: USER,
      repositoryId: REPO,
      taskId: UPGRADE_TASK,
      diskPath,
      templateId: `agent.${diskPath}`,
      templateKind: 'agent',
      templateSchemaVersion: 1,
      templateContentHash: hashOf(body),
      writtenHash: hashOf(body),
      source: 'upgrade',
      formValuesSnapshot: CONTEXT,
      ...over,
    }).id as string;

  const target = (diskPath: string, over: Record<string, unknown> = {}) => ({
    diskPath,
    templateId: `agent.${diskPath}`,
    templateKind: 'agent',
    templateSchemaVersion: 1,
    priorArtifactId: row(diskPath, 'PRIOR\n', { supersededAt: new Date() }),
    upgradeArtifactId: row(diskPath, 'UPGRADED\n') as string | null,
    priorTemplateContentHash: hashOf('PRIOR\n'),
    priorWrittenHash: hashOf('PRIOR\n'),
    priorWrittenContent: 'PRIOR\n',
    priorFormValuesSnapshot: CONTEXT,
    ...over,
  });
  const detected = {
    repositoryId: REPO,
    rolledBackFromTaskId: UPGRADE_TASK,
    targets: [
      target(CHANGED),
      target(EDITED),
      target(REMOVED, { upgradeArtifactId: null, removed: true }),
    ],
    newArtifactsToUndo: [
      {
        diskPath: CREATED,
        templateKind: 'agent',
        upgradeArtifactId: row(CREATED, 'HAIVE\n'),
        writtenHash: hashOf('HAIVE\n'),
      },
    ],
    warnings: [] as string[],
    rtkBlockStrips: [] as { file: string; recordId: string }[],
  };
  /** What a Retry detects once the rows committed: nothing left to revert. */
  const nothingLeft = { ...detected, targets: [], newArtifactsToUndo: [] };

  const registry = new StepRegistry();
  registerOnboardingUpgradeSteps(registry);
  const noop = () => undefined;
  const ctx = {
    db: fake.db,
    repoPath: root,
    taskId: TASK,
    userId: USER,
    throwIfCancelled: noop,
    logger: { info: noop, warn: noop, error: noop, debug: noop },
  } as unknown as StepContext;
  const rollBack = (seen: unknown = detected) =>
    registry.require('04-upgrade-rollback').apply(ctx, { detected: seen } as never);
  const finish = async (commit: boolean) => {
    const later = registry.listByWorkflow('onboarding_upgrade').filter((s) => s.metadata.index > 4);
    for (const step of later) {
      if (step.shouldRun && !(await step.shouldRun(ctx))) continue;
      const seen = step.detect ? await step.detect(ctx) : undefined;
      await step.apply(ctx, { detected: seen, formValues: { commit } } as never);
    }
  };
  const committed = async () =>
    (await git('diff', '--name-status', '--no-renames', 'HEAD~1', 'HEAD'))
      .trim()
      .split('\n')
      .sort();
  const commits = async () => Number((await git('rev-list', '--count', 'HEAD')).trim());
  const recordFiles = async () =>
    (await readdir(join(root, '.haive-data/state'), { recursive: true, withFileTypes: true }))
      .filter((e) => e.isFile())
      .map((e) => relative(root, join(e.parentPath, e.name)));
  const dirty = async () => git('status', '--porcelain', '--', NOTES, EDITED);
  const all = async (): Promise<string[]> =>
    [
      `D\t${CREATED}`,
      `D\t${MANIFEST}`,
      `M\t${CHANGED}`,
      `A\t${REMOVED}`,
      ...(await recordFiles()).map((f) => `A\t${f}`),
    ].sort();
  return {
    root,
    git,
    put,
    fake,
    row,
    target,
    detected,
    nothingLeft,
    rollBack,
    finish,
    committed,
    commits,
    all,
    dirty,
  };
}

type World = Awaited<ReturnType<typeof world>>;

const regionOf = (text: string) => `${CLI_RULES_START}\n${text}\n${CLI_RULES_END}\n`;
const withRegion = (text: string) =>
  upsertRegion(AGENTS_LEFT, regionOf(text), CLI_RULES_START, CLI_RULES_END);
const regionIn = (text: string) => extractRegion(withRegion(text), CLI_RULES_START, CLI_RULES_END)!;

/** Commits AGENTS.md alone, leaving the person's other edits uncommitted. */
async function commitAgents(w: World, body: string) {
  await w.put('AGENTS.md', body);
  await w.git('commit', '-qm', 'rules', '--', 'AGENTS.md');
}

/** The upgrade added a rules region, so the rollback takes it out, and the file with it where the
 *  upgrade created that. */
async function addedRegion(w: World, fileCreated = false) {
  await commitAgents(w, fileCreated ? regionOf('Haive rules.') : withRegion('Haive rules.'));
  const region = regionIn('Haive rules.');
  (w.detected.newArtifactsToUndo as unknown[]).push({
    diskPath: 'AGENTS.md',
    templateKind: CLI_RULES_TEMPLATE_KIND,
    upgradeArtifactId: w.row('AGENTS.md', region, { templateKind: CLI_RULES_TEMPLATE_KIND }),
    writtenHash: hashOf(region),
    fileCreated,
  });
}

/** The upgrade refreshed the region, so the rollback puts the one before back. */
async function refreshedRegion(w: World) {
  await commitAgents(w, withRegion('New rules.'));
  const prior = regionIn('Old rules.');
  w.detected.targets.push(
    w.target('AGENTS.md', {
      templateKind: CLI_RULES_TEMPLATE_KIND,
      upgradeArtifactId: w.row('AGENTS.md', regionIn('New rules.'), {
        templateKind: CLI_RULES_TEMPLATE_KIND,
      }),
      priorTemplateContentHash: hashOf(prior),
      priorWrittenHash: hashOf(prior),
      priorWrittenContent: prior,
    }),
  );
}

/** The upgrade took the RTK block out of `file`, so the rollback puts it back. */
async function strippedBlock(w: World, file = 'AGENTS.md') {
  const record = w.fake.insert(schema.onboardingArtifacts, {
    userId: USER,
    repositoryId: REPO,
    taskId: UPGRADE_TASK,
    diskPath: file,
    templateId: 'rtk-block',
    templateKind: 'rtk-block',
    templateSchemaVersion: 1,
    templateContentHash: hashOf(AGENTS),
    writtenHash: hashOf(AGENTS),
    writtenContent: AGENTS,
    lastObservedDiskHash: hashOf(AGENTS_LEFT),
    source: 'backfill',
    supersededAt: new Date(),
  });
  w.detected.rtkBlockStrips.push({ file, recordId: record.id as string });
}

/** An attempt that writes its files and records them, then loses its row transaction. */
async function failAtRows(w: World) {
  vi.spyOn(w.fake.db, 'transaction').mockRejectedValueOnce(new Error('rows refused'));
  await expect(w.rollBack()).rejects.toThrow('rows refused');
}

const RULES_CHANGES = [
  ['took a rules region out', addedRegion],
  ['put a rules region back', refreshedRegion],
  ['put an RTK block back', strippedBlock],
] as const;

describe('a rollback’s commit', () => {
  it('holds exactly what was restored and deleted, not a person’s edits or a refused path', async () => {
    const w = await world();

    await w.rollBack();
    await w.finish(true);

    expect(await w.commits()).toBe(2);
    expect(await w.committed()).toEqual(await w.all());
    expect(await w.dirty()).toBe(` M ${EDITED}\n M ${NOTES}\n`);
  });

  it('is not made when the person skips it', async () => {
    const w = await world();

    await w.rollBack();
    await w.finish(false);

    expect(await w.commits()).toBe(1);
    expect(await w.git('diff', '--cached', '--name-only')).toBe('');
  });

  it('holds the first attempt’s files after a retry with no live rows left', async () => {
    const w = await world();

    await w.rollBack();
    await w.rollBack(w.nothingLeft);
    await w.finish(true);

    expect(await w.commits()).toBe(2);
    expect(await w.committed()).toEqual(await w.all());
  });

  it('holds them too when that attempt failed after its rows committed', async () => {
    const w = await world();
    const setStatus = (status: 'running' | 'cancelled') =>
      w.fake.db.update(schema.tasks).set({ status }).where(eq(schema.tasks.id, TASK));

    // A task that no longer holds the checkout is refused after the row transaction.
    await setStatus('cancelled');
    await expect(w.rollBack()).rejects.toThrow();
    await setStatus('running');
    await w.rollBack(w.nothingLeft);
    await w.finish(true);

    expect(await w.committed()).toEqual(await w.all());
  });

  it('leaves out a path a later attempt refused', async () => {
    const w = await world();

    await w.rollBack();
    await w.put(CHANGED, 'MINE SINCE\n');
    await w.rollBack();
    await w.finish(true);

    expect(await w.committed()).toEqual((await w.all()).filter((l) => l !== `M\t${CHANGED}`));
  });

  it('leaves out an RTK rules file git ignores', async () => {
    const w = await world();
    await w.put('.git/info/exclude', 'CLAUDE.md\n');
    await w.put('CLAUDE.md', AGENTS_LEFT);
    await strippedBlock(w, 'CLAUDE.md');

    await w.rollBack();
    await w.finish(true);

    expect(await w.committed()).toEqual(await w.all());
  });

  it('holds an RTK block put back into AGENTS.md', async () => {
    const w = await world();
    await strippedBlock(w);

    await w.rollBack();
    await w.finish(true);

    expect(await w.committed()).toContain('M\tAGENTS.md');
    expect(await w.git('show', 'HEAD:AGENTS.md')).toBe(AGENTS);
  });

  it('holds a rules file the rollback took the region out of', async () => {
    const w = await world();
    await addedRegion(w);

    await w.rollBack();
    await w.finish(true);

    expect(await w.committed()).toContain('M\tAGENTS.md');
    expect(await w.git('show', 'HEAD:AGENTS.md')).not.toContain('Haive rules.');
  });

  it('leaves out a rules file whose region the person had already removed', async () => {
    const w = await world();
    await addedRegion(w);
    await w.put('AGENTS.md', '# Project\n\nA note of mine.\n');

    await w.rollBack();
    await w.finish(true);

    expect(await w.committed()).not.toContain('M\tAGENTS.md');
    expect(await w.git('status', '--porcelain', '--', 'AGENTS.md')).toBe(' M AGENTS.md\n');
  });

  it.each(RULES_CHANGES)('holds AGENTS.md on a retry of the attempt that %s', async (_, set) => {
    const w = await world();
    await set(w);

    await failAtRows(w);
    await w.rollBack();
    await w.finish(true);

    expect(await w.committed()).toContain('M\tAGENTS.md');
  });

  it.each(RULES_CHANGES)(
    'leaves out AGENTS.md edited before the retry of the attempt that %s',
    async (_, set) => {
      const w = await world();
      await set(w);

      await failAtRows(w);
      const left = await readFile(join(w.root, 'AGENTS.md'), 'utf8');
      await w.put('AGENTS.md', `${left}\nA note of mine.\n`);
      await w.rollBack();
      await w.finish(true);

      expect(await w.committed()).not.toContain('M\tAGENTS.md');
      expect(await w.git('status', '--porcelain', '--', 'AGENTS.md')).toBe(' M AGENTS.md\n');
    },
  );

  it('leaves out a rules file written anew after a failed attempt deleted it', async () => {
    const w = await world();
    await addedRegion(w, true);

    await failAtRows(w);
    await w.put('AGENTS.md', 'A note of mine.\n');
    await w.rollBack();
    await w.finish(true);

    expect(await w.committed()).not.toContain('M\tAGENTS.md');
    expect(await w.git('status', '--porcelain', '--', 'AGENTS.md')).toBe(' M AGENTS.md\n');
  });
});

import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it } from 'vitest';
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

const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((d) => rm(d, { recursive: true, force: true })));
});

/** A repository as an upgrade left it, committed, with a person's own uncommitted edits on top. */
async function world() {
  const root = await mkdtemp(join(tmpdir(), 'upgrade-rollback-commit-'));
  dirs.push(root);
  const git = async (...args: string[]) => (await run('git', ['-C', root, ...args])).stdout;
  const put = async (rel: string, body: string) => {
    await mkdir(join(root, rel, '..'), { recursive: true });
    await writeFile(join(root, rel), body, 'utf8');
  };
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

  it('holds an RTK block put back into AGENTS.md', async () => {
    const w = await world();
    const record = w.fake.insert(schema.onboardingArtifacts, {
      userId: USER,
      repositoryId: REPO,
      taskId: UPGRADE_TASK,
      diskPath: 'AGENTS.md',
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
    w.detected.rtkBlockStrips.push({ file: 'AGENTS.md', recordId: record.id as string });

    await w.rollBack();
    await w.finish(true);

    expect(await w.committed()).toContain('M\tAGENTS.md');
    expect(await w.git('show', 'HEAD:AGENTS.md')).toBe(AGENTS);
  });

  it('leaves out an RTK rules file git ignores', async () => {
    const w = await world();
    await w.put('.git/info/exclude', 'CLAUDE.md\n');
    await w.put('CLAUDE.md', AGENTS_LEFT);
    const record = w.fake.insert(schema.onboardingArtifacts, {
      userId: USER,
      repositoryId: REPO,
      taskId: UPGRADE_TASK,
      diskPath: 'CLAUDE.md',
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
    w.detected.rtkBlockStrips.push({ file: 'CLAUDE.md', recordId: record.id as string });

    await w.rollBack();
    await w.finish(true);

    expect(await w.committed()).toEqual(await w.all());
  });

  /** An upgrade that added a rules region to AGENTS.md, committed, then `left` as the person has it. */
  async function addedRegion(left?: string) {
    const w = await world();
    const block = `${CLI_RULES_START}\nHaive rules.\n${CLI_RULES_END}\n`;
    const withRegion = upsertRegion(AGENTS_LEFT, block, CLI_RULES_START, CLI_RULES_END);
    await w.put('AGENTS.md', withRegion);
    await w.git('commit', '-qm', 'region', '--', 'AGENTS.md');
    if (left !== undefined) await w.put('AGENTS.md', left);
    const region = extractRegion(withRegion, CLI_RULES_START, CLI_RULES_END)!;
    const row = w.fake.insert(schema.onboardingArtifacts, {
      userId: USER,
      repositoryId: REPO,
      taskId: UPGRADE_TASK,
      diskPath: 'AGENTS.md',
      templateId: 'cli-rules',
      templateKind: CLI_RULES_TEMPLATE_KIND,
      templateSchemaVersion: 1,
      templateContentHash: hashOf(region),
      writtenHash: hashOf(region),
      source: 'upgrade',
    });
    (w.detected.newArtifactsToUndo as unknown[]).push({
      diskPath: 'AGENTS.md',
      templateKind: CLI_RULES_TEMPLATE_KIND,
      upgradeArtifactId: row.id as string,
      writtenHash: hashOf(region),
    });
    await w.rollBack();
    await w.finish(true);
    return w;
  }

  it('holds a rules file the rollback took the region out of', async () => {
    const w = await addedRegion();

    expect(await w.committed()).toContain('M\tAGENTS.md');
    expect(await w.git('show', 'HEAD:AGENTS.md')).not.toContain('Haive rules.');
  });

  it('leaves out a rules file whose region the person had already removed', async () => {
    const w = await addedRegion('# Project\n\nA note of mine.\n');

    expect(await w.committed()).not.toContain('M\tAGENTS.md');
    expect(await w.git('status', '--porcelain', '--', 'AGENTS.md')).toBe(' M AGENTS.md\n');
  });
});

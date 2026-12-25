import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const USER = vi.hoisted(() => '00000000-0000-4000-8000-0000000000a1');
const h = vi.hoisted(() => ({
  db: undefined as unknown,
  add: vi.fn(),
  wait: vi.fn(),
  events: {},
  provenance: [] as unknown[],
}));

vi.mock('../src/db.js', () => ({ getDb: () => h.db }));
vi.mock('../src/queues.js', async (load) => ({
  ...(await load<typeof import('../src/queues.js')>()),
  getPlanMirrorQueue: () => ({ add: h.add }),
  getPlanMirrorQueueEvents: () => h.events,
}));
vi.mock('../src/middleware/auth.js', () => ({
  requireAuth: async (c: { set: (key: string, value: string) => void }, next: () => unknown) => {
    c.set('userId', USER);
    await next();
  },
}));
// The claim's own writes use a condition the fake has no builder for; what it protects is not under test.
vi.mock('@haive/database', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@haive/database')>()),
  acquireRootClaim: async () => ({ release: async () => true, lost: () => false }),
}));

import { Hono } from 'hono';
import { eq } from 'drizzle-orm';
import { schema } from '@haive/database';
import { configService } from '@haive/shared';
import { createFakeDb } from '@haive/database/testing';
import { lstatNoFollow } from '@haive/shared/fs-safe';
import { bundleFileName, claimFileName } from '@haive/shared/project-state';
import { repoRoutes, resetOnboardingArtifacts, loadLiveRootWriters } from '../src/routes/repos.js';
import { errorHandler } from '../src/middleware/error-handler.js';
import type { AppEnv } from '../src/context.js';

const REPO = '00000000-0000-4000-8000-0000000000b1';
const OTHER = '00000000-0000-4000-8000-0000000000b2';

const FORMAT = '.haive-data/state/format.json';
const RENDER = '.haive-data/state/project/render.json';
const PROJECT_DIR = '.haive-data/state/project';
const STATE_DIR = '.haive-data/state';
const ARTIFACTS_DIR = '.haive-data/state/artifacts';
const BUNDLES_DIR = '.haive-data/state/bundles';
const SETTINGS_DIR = '.haive-data/state/settings';
const ENVIRONMENT = '.haive-data/state/project/environment.json';
const setting = (name: string) => `${SETTINGS_DIR}/${name}.json`;
const RULES_FILE = `${SETTINGS_DIR}/agent-rules.md`;
const AGENT = '.claude/agents/code-reviewer.md';
const claimFile = (diskPath: string) => `${STATE_DIR}/${claimFileName(diskPath)}`;
const bundleFile = (source: string) => `${STATE_DIR}/${bundleFileName(source)}`;
const ZIP_SOURCE = 'zip:team-skills';
const BASE_SOURCE = 'git:https%3A%2F%2Fexample.test%2Fx.git#main';

const dirs: string[] = [];
beforeEach(() => {
  vi.spyOn(configService, 'getFresh').mockResolvedValue('normal');
});
afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(dirs.splice(0).map((d) => rm(d, { recursive: true, force: true })));
});

const exists = async (root: string, rel: string): Promise<boolean> =>
  (await lstatNoFollow(root, rel)) !== null;

/** A repository root holding what 12 leaves under `.haive-data/state/`, and a plan snapshot beside it. */
async function repoRoot(extra: Record<string, string> = {}): Promise<string> {
  const root = await mkdtemp(path.join(os.tmpdir(), 'reset-project-state-'));
  dirs.push(root);
  const files = {
    [FORMAT]: '{"schemaVersion":1}\n',
    [RENDER]: '{"framework":null}\n',
    '.haive-data/plan.json': '{}\n',
    ...extra,
  };
  for (const [rel, text] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(root, rel)), { recursive: true });
    await writeFile(path.join(root, rel), text, 'utf8');
  }
  return root;
}

const noProvenance = {
  writtenHashes: new Map<string, string>(),
  haiveDirs: new Set<string>(),
  haiveEntries: new Map<string, string | null>(),
};

describe('the reset takes back the project state onboarding recorded', () => {
  it('removes both record files and the two directories that held them', async () => {
    const root = await repoRoot();

    const { removed } = await resetOnboardingArtifacts(root, noProvenance);

    for (const rel of [FORMAT, RENDER, PROJECT_DIR, STATE_DIR]) {
      expect(await exists(root, rel), rel).toBe(false);
      expect(removed, rel).toContain(rel);
    }
    // `.haive-data` holds more than onboarding's own: the plan snapshot is not the reset's.
    expect(await exists(root, '.haive-data/plan.json')).toBe(true);
  });

  it('keeps `.haive-data/state` while a file somebody put there is in it', async () => {
    const root = await repoRoot({ [`${STATE_DIR}/mine.md`]: 'mine\n' });

    const { removed } = await resetOnboardingArtifacts(root, noProvenance);

    expect(await exists(root, FORMAT)).toBe(false);
    expect(await exists(root, RENDER)).toBe(false);
    expect(await exists(root, PROJECT_DIR)).toBe(false);
    expect(await readFile(path.join(root, STATE_DIR, 'mine.md'), 'utf8')).toBe('mine\n');
    expect(removed).not.toContain(STATE_DIR);
  });

  it('keeps `.haive-data/state/project`, and so `.haive-data/state`, while a file of theirs is in it', async () => {
    const root = await repoRoot({ [`${PROJECT_DIR}/mine.json`]: '{}\n' });

    const { removed } = await resetOnboardingArtifacts(root, noProvenance);

    expect(await exists(root, RENDER)).toBe(false);
    expect(await exists(root, FORMAT)).toBe(false);
    expect(await readFile(path.join(root, PROJECT_DIR, 'mine.json'), 'utf8')).toBe('{}\n');
    expect(removed).not.toContain(PROJECT_DIR);
    expect(removed).not.toContain(STATE_DIR);
  });
});

describe('the reset takes back the claim files of the rows it supersedes', () => {
  const provenance = (...paths: string[]) => ({
    ...noProvenance,
    writtenHashes: new Map(paths.map((p) => [p, 'h'.repeat(64)])),
  });

  it('removes a claim file per live row and the empty directory that held them', async () => {
    const marker = '.claude/agents/imported.md';
    const root = await repoRoot({
      [claimFile(AGENT)]: '{}\n',
      [claimFile(marker)]: '{}\n',
    });

    const { removed } = await resetOnboardingArtifacts(root, provenance(AGENT, marker));

    for (const rel of [claimFile(AGENT), claimFile(marker), ARTIFACTS_DIR, STATE_DIR]) {
      expect(await exists(root, rel), rel).toBe(false);
      expect(removed, rel).toContain(rel);
    }
  });

  it.each(['.git/config', '.git./config'])(
    'removes the claim file of a live row at git-data path %j an earlier release recorded',
    async (legacy) => {
      const root = await repoRoot({ [claimFile(AGENT)]: '{}\n', [claimFile(legacy)]: '{}\n' });

      const { removed } = await resetOnboardingArtifacts(root, provenance(AGENT, legacy));

      expect(await exists(root, claimFile(legacy))).toBe(false);
      expect(removed).toContain(claimFile(legacy));
    },
  );

  // The boot migration `supersedeGitDataArtifacts` retires a ledger row recorded at a git-data
  // path, so no live row names the claim file an earlier release wrote for it. Left behind, that
  // file stands in `.haive-data/state` without `format.json`, which the sync and the writer both
  // refuse as a record.
  it.each(['.git/config', '.git./config'])(
    'removes the claim file of a retired row at git-data path %j, and the directories around it',
    async (legacy) => {
      const root = await repoRoot({ [claimFile(legacy)]: '{}\n' });

      const { removed } = await resetOnboardingArtifacts(root, {
        ...provenance(),
        supersededGitDataPaths: [legacy],
      });

      for (const rel of [claimFile(legacy), ARTIFACTS_DIR, STATE_DIR]) {
        expect(await exists(root, rel), rel).toBe(false);
        expect(removed, rel).toContain(rel);
      }
    },
  );

  it.each(['.git/config', '.git./config'])(
    'removes the claim file of a git-data claim only the sync base names at %j, and the directories around it',
    async (legacy) => {
      const root = await repoRoot({ [claimFile(legacy)]: '{}\n' });

      const { removed } = await resetOnboardingArtifacts(root, {
        ...provenance(),
        baseGitDataPaths: [legacy],
      });

      for (const rel of [claimFile(legacy), ARTIFACTS_DIR, STATE_DIR]) {
        expect(await exists(root, rel), rel).toBe(false);
        expect(removed, rel).toContain(rel);
      }
    },
  );

  it('leaves the claim file of a git-data path the sync base does not name, with its bytes', async () => {
    const named = '.git/config';
    const other = '.git/hooks/pre-commit';
    const root = await repoRoot({
      [claimFile(named)]: '{}\n',
      [claimFile(other)]: '{"unsynced":true}\n',
    });

    const { removed } = await resetOnboardingArtifacts(root, {
      ...provenance(),
      baseGitDataPaths: [named],
    });

    expect(await exists(root, claimFile(named))).toBe(false);
    expect(await readFile(path.join(root, claimFile(other)), 'utf8')).toBe('{"unsynced":true}\n');
    expect(removed).not.toContain(ARTIFACTS_DIR);
    expect(removed).not.toContain(STATE_DIR);
  });

  it('leaves a claim file no live row names, and the directory around it', async () => {
    const teammate = '.claude/agents/teammate.md';
    const root = await repoRoot({
      [claimFile(AGENT)]: '{}\n',
      [claimFile(teammate)]: '{"unsynced":true}\n',
    });

    const { removed } = await resetOnboardingArtifacts(root, provenance(AGENT));

    expect(await exists(root, claimFile(AGENT))).toBe(false);
    expect(await readFile(path.join(root, claimFile(teammate)), 'utf8')).toBe(
      '{"unsynced":true}\n',
    );
    expect(removed).not.toContain(ARTIFACTS_DIR);
    expect(removed).not.toContain(STATE_DIR);
  });
});

describe('the reset takes back the bundle descriptors of the record', () => {
  it('removes the descriptor of each source it is given, and the empty directory that held them', async () => {
    const root = await repoRoot({
      [bundleFile(ZIP_SOURCE)]: '{}\n',
      [bundleFile(BASE_SOURCE)]: '{}\n',
    });

    const { removed } = await resetOnboardingArtifacts(root, {
      ...noProvenance,
      bundleSources: [ZIP_SOURCE, BASE_SOURCE],
    });

    for (const rel of [bundleFile(ZIP_SOURCE), bundleFile(BASE_SOURCE), BUNDLES_DIR, STATE_DIR]) {
      expect(await exists(root, rel), rel).toBe(false);
      expect(removed, rel).toContain(rel);
    }
  });

  it('leaves a descriptor no source names, and the directory around it', async () => {
    const root = await repoRoot({
      [bundleFile(ZIP_SOURCE)]: '{}\n',
      [bundleFile(BASE_SOURCE)]: '{"unsynced":true}\n',
    });

    const { removed } = await resetOnboardingArtifacts(root, {
      ...noProvenance,
      bundleSources: [ZIP_SOURCE],
    });

    expect(await exists(root, bundleFile(ZIP_SOURCE))).toBe(false);
    expect(await readFile(path.join(root, bundleFile(BASE_SOURCE)), 'utf8')).toBe(
      '{"unsynced":true}\n',
    );
    expect(removed).not.toContain(BUNDLES_DIR);
    expect(removed).not.toContain(STATE_DIR);
  });
});

describe('the reset takes back the settings and the environment of the record', () => {
  it('removes the environment, every settings file this release writes and the directories that held them', async () => {
    const root = await repoRoot({
      [ENVIRONMENT]: '{}\n',
      [setting('scope-exclude-globs')]: '[]\n',
      [setting('rtk-enabled')]: 'true\n',
      [setting('onboarding-tooling')]: '{}\n',
    });

    const { removed } = await resetOnboardingArtifacts(root, noProvenance);

    for (const rel of [
      ENVIRONMENT,
      setting('scope-exclude-globs'),
      setting('onboarding-tooling'),
      SETTINGS_DIR,
      STATE_DIR,
    ]) {
      expect(await exists(root, rel), rel).toBe(false);
      expect(removed, rel).toContain(rel);
    }
  });

  it('removes the AGENTS.md rules file, which is Markdown, and leaves an agent-rules.json that is no setting file', async () => {
    const root = await repoRoot({
      [RULES_FILE]: 'Rule.\n',
      [setting('agent-rules')]: '"planted"\n',
    });

    const { removed } = await resetOnboardingArtifacts(root, noProvenance);

    expect(await exists(root, RULES_FILE)).toBe(false);
    expect(removed).toContain(RULES_FILE);
    expect(await readFile(path.join(root, setting('agent-rules')), 'utf8')).toBe('"planted"\n');
    expect(removed).not.toContain(SETTINGS_DIR);
  });

  it('removes a settings file only the sync base names', async () => {
    const root = await repoRoot({ [setting('from-a-newer-release')]: '1\n' });

    await resetOnboardingArtifacts(root, {
      ...noProvenance,
      settingNames: ['from-a-newer-release'],
    });

    expect(await exists(root, setting('from-a-newer-release'))).toBe(false);
    expect(await exists(root, SETTINGS_DIR)).toBe(false);
    expect(await exists(root, STATE_DIR)).toBe(false);
  });

  it('leaves a settings file nothing names, and the directories around it', async () => {
    const root = await repoRoot({ [setting('from-a-newer-release')]: '1\n' });

    const { removed } = await resetOnboardingArtifacts(root, noProvenance);

    expect(await exists(root, setting('from-a-newer-release'))).toBe(true);
    expect(removed).not.toContain(SETTINGS_DIR);
    expect(removed).not.toContain(STATE_DIR);
  });
});

/** The statements the route's closing transaction makes, against the fake. The provenance queries
 *  join `task_steps` and `task_events` to `tasks`, which the fake has no builder for; a repository
 *  with no onboarding run has no rows to read there. */
async function setup(root: string, snapshot: Record<string, unknown> = {}) {
  h.provenance = [];
  h.add.mockReset().mockResolvedValue({ waitUntilFinished: h.wait });
  h.wait.mockReset().mockResolvedValue(true);
  const fake = createFakeDb({
    repositories: schema.repositories,
    tasks: schema.tasks,
    onboardingArtifacts: schema.onboardingArtifacts,
    projectStateSync: schema.projectStateSync,
    projectStateConflicts: schema.projectStateConflicts,
    projectStateOutbox: schema.projectStateOutbox,
    customBundles: schema.customBundles,
  });
  const context = {
    projectInfo: {},
    framework: null,
    acceptedAgentIds: [],
    customAgentSpecs: [],
    lspLanguages: [],
    rtkChoiceRecorded: true,
  };
  for (const [id, storagePath] of [
    [REPO, root],
    [OTHER, '/elsewhere'],
  ] as const) {
    fake.insert(schema.repositories, {
      id,
      userId: USER,
      name: id,
      status: 'ready',
      storagePath,
      onboardedAt: new Date('2026-01-01T00:00:00Z'),
      renderContext: context,
    });
    fake.insert(schema.projectStateSync, {
      repositoryId: id,
      baseSnapshot: { render: context, ...snapshot },
    });
    fake.insert(schema.projectStateOutbox, { repositoryId: id, revision: 2, writtenRevision: 1 });
    fake.insert(schema.projectStateConflicts, {
      repositoryId: id,
      unit: 'project/render.json#framework',
      base: { v: 'a' },
      local: { v: 'b' },
      incoming: { v: 'c' },
    });
  }
  fake.insert(schema.projectStateConflicts, {
    repositoryId: REPO,
    unit: 'project/render.json#acceptedAgentIds',
    base: { v: [] },
    local: { v: ['x'] },
    incoming: { v: ['y'] },
    resolution: 'keep_mine',
    resolvedAt: new Date(1),
  });
  const noRows = (rows: () => unknown[] = () => h.provenance): unknown => {
    const query: Record<string, unknown> = {};
    for (const method of ['innerJoin', 'where', 'orderBy']) query[method] = () => query;
    query.then = (ok: (rows: unknown[]) => unknown, bad: (err: unknown) => unknown) =>
      Promise.resolve(rows()).then(ok, bad);
    return query;
  };
  h.db = {
    ...fake.db,
    select: (fields?: Record<string, unknown>) => ({
      from: (table: unknown) => {
        if (table === schema.taskSteps) return noRows();
        if (table === schema.taskEvents) return noRows(() => []);
        return fake.db.select(fields).from(table as never);
      },
    }),
  };
  return fake;
}

const app = new Hono<AppEnv>();
app.route('/', repoRoutes);
app.onError(errorHandler);

const reset = () => app.request(`/${REPO}/onboarding-artifacts`, { method: 'DELETE' });

describe('resetting a repository through the route', () => {
  it('names a malformed live task as a reset blocker before any deletion or worker request', async () => {
    const root = await repoRoot();
    const fake = await setup(root);
    const id = '00000000-0000-4000-8000-0000000000c1';
    fake.insert(schema.tasks, {
      id,
      userId: USER,
      repositoryId: REPO,
      type: 'derived-test',
      status: 'running',
      derivedRunPlan: { version: 999 },
      runListSnapshot: ['01-worktree-setup'],
      executionPath: null,
    });
    const before = {
      repositories: structuredClone(fake.rows(schema.repositories)),
      sync: structuredClone(fake.rows(schema.projectStateSync)),
      outbox: structuredClone(fake.rows(schema.projectStateOutbox)),
    };
    const formatBefore = await readFile(path.join(root, FORMAT), 'utf8');
    const response = await reset();
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({
      error: expect.stringContaining(id),
      code: 'invalid-derived-run-plan',
    });
    expect(await loadLiveRootWriters(h.db as never, USER, REPO)).toEqual([
      { id, code: 'invalid-derived-run-plan' },
    ]);
    expect(await readFile(path.join(root, FORMAT), 'utf8')).toBe(formatBefore);
    expect(await exists(root, RENDER)).toBe(true);
    expect(fake.rows(schema.repositories)).toEqual(before.repositories);
    expect(fake.rows(schema.projectStateSync)).toEqual(before.sync);
    expect(fake.rows(schema.projectStateOutbox)).toEqual(before.outbox);
    expect(h.add).not.toHaveBeenCalled();
  });

  it.each([
    new TypeError('broken query'),
    Object.assign(new Error('database unavailable'), { code: 'CONNECTION_CLOSED' }),
  ])('propagates query failures in the live-writer scan: %s', async (error) => {
    const db = {
      select: () => ({ from: () => ({ where: () => Promise.reject(error) }) }),
    };
    await expect(loadLiveRootWriters(db as never, USER, REPO)).rejects.toBe(error);
  });

  it('does not absorb non-plan errors while inspecting a row', async () => {
    const fake = await setup('/unused');
    fake.insert(schema.tasks, {
      id: '00000000-0000-4000-8000-0000000000c3',
      userId: USER,
      repositoryId: REPO,
      type: 'static-test',
      status: 'running',
      runListSnapshot: {},
    });
    await expect(loadLiveRootWriters(h.db as never, USER, REPO)).rejects.toBeInstanceOf(TypeError);
  });

  const skill = '.claude/skills/personal/SKILL.md';
  async function mergedSkill(storedBranch: string, kind: 'event' | 'legacy') {
    const root = await repoRoot({ [skill]: 'my untouched skill' });
    const fake = await setup(root);
    await fake.db
      .update(schema.repositories)
      .set({ checkoutBranch: storedBranch })
      .where(eq(schema.repositories.id, REPO));
    const endedAt = new Date('2026-02-01T00:00:00Z');
    h.provenance = [
      {
        taskId: 't1',
        stepId: '11d-skill-sync',
        detectOutput: { skillTargetDirs: ['.claude/skills'] },
        output: { generated: ['personal'], removed: [], indexRemovedDirs: [], skipped: [] },
        mergeResolveState: null,
        endedAt,
        ...(kind === 'event'
          ? {
              landedMerge: {
                baseShaBefore: 'a'.repeat(40),
                baseShaAfter: 'b'.repeat(40),
                landedOn: 'main',
                landedAt: endedAt.toISOString(),
                repoPath: root,
                dir: root,
              },
            }
          : {}),
      },
      {
        taskId: 't1',
        stepId: '12-worktree-cleanup',
        mergeResolveState: { merged: true, baseBranch: 'main', mergedAt: endedAt.toISOString() },
        endedAt,
      },
    ];
    return { root, fake };
  }

  it.each(['event', 'legacy'] as const)(
    'awaits a fresh branch before crediting a %s landing after a checkout switch',
    async (kind) => {
      const { root, fake } = await mergedSkill('main', kind);
      h.wait.mockImplementation(async () => {
        // The reset's own job observes feature-x. A concurrent watcher holding an older read
        // then writes main back to the column; the reset must use its job's answer.
        await fake.db
          .update(schema.repositories)
          .set({ checkoutBranch: 'main' })
          .where(eq(schema.repositories.id, REPO));
        return { branch: 'feature-x' };
      });

      expect((await reset()).status).toBe(200);

      expect(h.wait).toHaveBeenCalledWith(h.events, 5_000);
      expect(await readFile(path.join(root, skill), 'utf8')).toBe('my untouched skill');
    },
  );

  it.each(['queue', 'job', 'timeout'] as const)(
    'counts an unknown branch when observation fails at %s, ignoring the stored branch',
    async (failure) => {
      const { root } = await mergedSkill('feature-x', 'legacy');
      if (failure === 'queue') h.add.mockRejectedValue(new Error('Redis unavailable'));
      else h.wait.mockRejectedValue(new Error(failure === 'job' ? 'job failed' : 'job timed out'));

      expect((await reset()).status).toBe(200);

      expect(await exists(root, skill)).toBe(false);
    },
  );

  it('takes the record files and their directories off its checkout', async () => {
    const root = await repoRoot();
    await setup(root);

    const res = await reset();

    expect(res.status).toBe(200);
    const { removed } = (await res.json()) as { removed: string[] };
    expect(removed).toEqual(expect.arrayContaining([FORMAT, RENDER, PROJECT_DIR, STATE_DIR]));
    expect(await exists(root, STATE_DIR)).toBe(false);
  });

  it('takes the claim files of its live rows off the checkout, with their directory', async () => {
    const root = await repoRoot({ [claimFile(AGENT)]: '{}\n' });
    const fake = await setup(root);
    fake.insert(schema.onboardingArtifacts, {
      userId: USER,
      repositoryId: REPO,
      taskId: null,
      diskPath: AGENT,
      templateId: 'agent.code-reviewer',
      templateKind: 'agent',
      templateSchemaVersion: 1,
      templateContentHash: 'a'.repeat(64),
      writtenHash: 'b'.repeat(64),
      sourceStepId: 'project-state-import',
      source: 'backfill',
      importedAt: new Date(1),
    });

    expect((await reset()).status).toBe(200);

    expect(await exists(root, claimFile(AGENT))).toBe(false);
    expect(await exists(root, ARTIFACTS_DIR)).toBe(false);
    expect(await exists(root, STATE_DIR)).toBe(false);
  });

  /** A ledger row as the sync's import records one (no task): live, or retired when given a date. */
  const marker = (repositoryId: string, diskPath: string, supersededAt: Date | null = null) => ({
    userId: USER,
    repositoryId,
    taskId: null,
    diskPath,
    templateId: 'agent.code-reviewer',
    templateKind: 'agent',
    templateSchemaVersion: 1,
    templateContentHash: 'a'.repeat(64),
    writtenHash: 'b'.repeat(64),
    sourceStepId: 'project-state-import',
    source: 'backfill',
    importedAt: new Date(1),
    supersededAt,
  });

  it('takes the claim file of a row retired at a git-data path off the checkout, so the record reads as reset', async () => {
    const legacy = '.git/hooks/pre-commit';
    const root = await repoRoot({ [claimFile(legacy)]: '{}\n' });
    const fake = await setup(root);
    fake.insert(schema.onboardingArtifacts, marker(REPO, legacy, new Date(2)));

    expect((await reset()).status).toBe(200);

    expect(await exists(root, claimFile(legacy))).toBe(false);
    expect(await exists(root, ARTIFACTS_DIR)).toBe(false);
    expect(await exists(root, STATE_DIR)).toBe(false);
  });

  it('leaves the claim file of any other retired row: an ordinary path, and another repository’s git-data path', async () => {
    const legacy = '.git/hooks/pre-commit';
    const replaced = '.claude/agents/replaced.md';
    const theirs = '.git/config';
    const root = await repoRoot({
      [claimFile(AGENT)]: '{}\n',
      [claimFile(legacy)]: '{}\n',
      [claimFile(replaced)]: '{"unsynced":true}\n',
      [claimFile(theirs)]: '{"unsynced":true}\n',
    });
    const fake = await setup(root);
    fake.insert(schema.onboardingArtifacts, marker(REPO, AGENT));
    fake.insert(schema.onboardingArtifacts, marker(REPO, legacy, new Date(2)));
    fake.insert(schema.onboardingArtifacts, marker(REPO, replaced, new Date(2)));
    fake.insert(schema.onboardingArtifacts, marker(OTHER, theirs, new Date(2)));

    expect((await reset()).status).toBe(200);

    expect(await exists(root, claimFile(AGENT))).toBe(false);
    expect(await exists(root, claimFile(legacy))).toBe(false);
    for (const file of [replaced, theirs]) {
      expect(await readFile(path.join(root, claimFile(file)), 'utf8'), file).toBe(
        '{"unsynced":true}\n',
      );
    }
    expect(await exists(root, ARTIFACTS_DIR)).toBe(true);
  });

  const baseClaim = (diskPath: string) => ({
    path: diskPath,
    templateId: 'agent.code-reviewer',
    kind: 'agent',
    schemaVersion: 1,
    templateHash: 'a'.repeat(64),
    writtenHash: 'b'.repeat(64),
    haiveVersion: '1.0.0',
  });

  it('takes the claim file of a git-data claim only the sync base names off the checkout, and leaves a teammate’s claim at an ordinary path', async () => {
    const legacy = '.git/hooks/pre-commit';
    const teammate = '.claude/agents/teammate.md';
    const root = await repoRoot({
      [claimFile(legacy)]: '{}\n',
      [claimFile(teammate)]: '{"unsynced":true}\n',
    });
    await setup(root, { claims: [baseClaim(legacy), baseClaim(teammate)] });

    expect((await reset()).status).toBe(200);

    expect(await exists(root, claimFile(legacy))).toBe(false);
    expect(await readFile(path.join(root, claimFile(teammate)), 'utf8')).toBe(
      '{"unsynced":true}\n',
    );
    expect(await exists(root, ARTIFACTS_DIR)).toBe(true);
  });

  it.each([
    ['a string', 'x'],
    ['null', null],
    ['an object', { path: '.git/hooks/pre-commit' }],
    ['a list with no claim in it', [null, 5, 'x', {}, { path: 7 }]],
  ])(
    'answers 200 and takes no claim file when the sync base’s claims are %s',
    async (_name, claims) => {
      const legacy = '.git/hooks/pre-commit';
      const root = await repoRoot({ [claimFile(legacy)]: '{"unsynced":true}\n' });
      await setup(root, { claims });

      expect((await reset()).status).toBe(200);

      expect(await readFile(path.join(root, claimFile(legacy)), 'utf8')).toBe(
        '{"unsynced":true}\n',
      );
      expect(await exists(root, ARTIFACTS_DIR)).toBe(true);
    },
  );

  it('takes the claim file of a git-data claim from a sync base list that also holds entries that are no claim', async () => {
    const legacy = '.git/hooks/pre-commit';
    const root = await repoRoot({ [claimFile(legacy)]: '{}\n' });
    await setup(root, { claims: [null, 5, 'x', {}, { path: 7 }, baseClaim(legacy)] });

    expect((await reset()).status).toBe(200);

    expect(await exists(root, claimFile(legacy))).toBe(false);
    expect(await exists(root, STATE_DIR)).toBe(false);
  });

  it('takes the descriptors of the sync base and of its local bundles off the checkout', async () => {
    const root = await repoRoot({
      [bundleFile(ZIP_SOURCE)]: '{}\n',
      [bundleFile(BASE_SOURCE)]: '{}\n',
    });
    const fake = await setup(root, { bundles: [{ source: BASE_SOURCE, name: 'theirs' }] });
    fake.insert(schema.customBundles, {
      userId: USER,
      repositoryId: REPO,
      name: 'team-skills',
      sourceType: 'zip',
      storageRoot: '/bundles/team-skills',
    });

    expect((await reset()).status).toBe(200);

    expect(await exists(root, bundleFile(ZIP_SOURCE))).toBe(false);
    expect(await exists(root, bundleFile(BASE_SOURCE))).toBe(false);
    expect(await exists(root, BUNDLES_DIR)).toBe(false);
    expect(await exists(root, STATE_DIR)).toBe(false);
  });

  it('takes the settings and the environment off the checkout, the base’s unknown names too, so a later sync finds no record', async () => {
    const root = await repoRoot({
      [ENVIRONMENT]: '{}\n',
      [setting('rtk-enabled')]: 'true\n',
      [setting('from-a-newer-release')]: '1\n',
    });
    await setup(root, { settings: { 'from-a-newer-release': 1 } });

    expect((await reset()).status).toBe(200);

    expect(await exists(root, ENVIRONMENT)).toBe(false);
    expect(await exists(root, setting('rtk-enabled'))).toBe(false);
    expect(await exists(root, setting('from-a-newer-release'))).toBe(false);
    expect(await exists(root, STATE_DIR)).toBe(false);
  });

  it.each([
    ['text', 'Rule.\n'],
    ['an explicit empty override', ''],
  ])(
    'takes the rules file off the checkout and keeps the override column (%s): the next 12 re-renders the file',
    async (_name, rules) => {
      const root = await repoRoot({
        [RULES_FILE]: 'Rule.\n',
        [setting('agent-rules')]: '"planted"\n',
      });
      const fake = await setup(root);
      fake.patch(schema.repositories, REPO, { agentRulesOverride: rules });
      fake.patch(schema.repositories, OTHER, { agentRulesOverride: 'Other.\n' });

      expect((await reset()).status).toBe(200);

      expect(await exists(root, RULES_FILE)).toBe(false);
      expect(await readFile(path.join(root, setting('agent-rules')), 'utf8')).toBe('"planted"\n');
      const stored = fake.rows(schema.repositories);
      expect(stored.find((r) => r.id === REPO)!.agentRulesOverride).toBe(rules);
      expect(stored.find((r) => r.id === OTHER)!.agentRulesOverride).toBe('Other.\n');
    },
  );

  it('clears the render context it recorded, beside the onboarded stamp, and only on that repository', async () => {
    const fake = await setup(await repoRoot());

    expect((await reset()).status).toBe(200);

    const rows = fake.rows(schema.repositories);
    const mine = rows.find((r) => r.id === REPO)!;
    expect(mine.onboardedAt).toBeNull();
    expect(mine.onboardingResetAt).toBeInstanceOf(Date);
    expect(mine.renderContext).toBeNull();
    expect(rows.find((r) => r.id === OTHER)!.renderContext).not.toBeNull();
  });

  it('drops the sync record that goes with it, and only that repository’s', async () => {
    const fake = await setup(await repoRoot());

    expect((await reset()).status).toBe(200);

    expect(fake.rows(schema.projectStateSync).map((r) => r.repositoryId)).toEqual([OTHER]);
  });
});

describe('resetting a repository with a dirty project state outbox', () => {
  it('preserves pending ownership metadata for the plan files the reset leaves', async () => {
    const root = await repoRoot();
    const fake = await setup(root);
    const keptMetadata = {
      [root]: {
        '.haive-data/plan.json': { owner: { uid: 1000, gid: 1000 }, mode: 0o600 },
        '.haive-data/plan.md': { mode: 0o640 },
        [RENDER]: { mode: 0o600 },
      },
    };
    const row = fake.rows(schema.projectStateOutbox).find((r) => r.repositoryId === REPO)!;
    fake.patch(schema.projectStateOutbox, String(row.id), { keptMetadata });
    expect((await reset()).status).toBe(200);
    const pending = fake.rows(schema.projectStateOutbox).find((r) => r.repositoryId === REPO);
    expect(pending?.keptMetadata).toEqual(keptMetadata);
    expect(pending).toMatchObject({
      revision: 0,
      writtenRevision: 0,
      writeIntent: null,
      rulesReconcileIntent: null,
    });
    expect(await exists(root, '.haive-data/plan.json')).toBe(true);
  });

  it('deletes its outbox row, and only that repository’s', async () => {
    const fake = await setup(await repoRoot());

    expect((await reset()).status).toBe(200);

    expect(fake.rows(schema.projectStateOutbox).map((r) => r.repositoryId)).toEqual([OTHER]);
  });
});

describe('resetting a repository with project state conflicts', () => {
  it('deletes its conflict rows, pending and answered alike, and only that repository’s', async () => {
    const fake = await setup(await repoRoot());

    expect((await reset()).status).toBe(200);

    expect(fake.rows(schema.projectStateConflicts).map((r) => r.repositoryId)).toEqual([OTHER]);
  });

  it('leaves a plan question alone: the reset takes back files, not the plan', async () => {
    const fake = await setup(await repoRoot());
    const unit = 'plan/00000000-0000-4000-8000-0000000000c1#title';
    fake.insert(schema.projectStateConflicts, {
      repositoryId: REPO,
      unit,
      base: { v: 'a' },
      local: { v: 'b' },
      incoming: { v: 'c' },
    });

    expect((await reset()).status).toBe(200);

    expect(fake.rows(schema.projectStateConflicts).map((r) => [r.repositoryId, r.unit])).toEqual([
      [OTHER, 'project/render.json#framework'],
      [REPO, unit],
    ]);
  });
});

describe('reset recorded CLI member units', () => {
  const CLI_DIR = `${STATE_DIR}/cli`;
  const cli = (name: string) => `${CLI_DIR}/${name}.json`;
  it('removes known and future recorded members by name and sweeps the empty CLI/state directories', async () => {
    const names = ['claude-code', 'codex', 'future-cli'];
    const root = await repoRoot(
      Object.fromEntries(names.map((name) => [cli(name), JSON.stringify({ provider: name })])),
    );
    const evidence = { ...noProvenance, cliNames: names };
    const { removed } = await resetOnboardingArtifacts(root, evidence);
    for (const rel of [...names.map(cli), CLI_DIR, STATE_DIR]) {
      expect.soft(await exists(root, rel), rel).toBe(false);
      expect.soft(removed, rel).toContain(rel);
    }
    expect(await readFile(path.join(root, '.haive-data/plan.json'), 'utf8')).toBe('{}\n');
  });
  it('sweeps an empty CLI directory even when the authoritative member list is empty', async () => {
    const root = await repoRoot();
    await mkdir(path.join(root, CLI_DIR));
    const evidence = { ...noProvenance, cliNames: [] };
    const { removed } = await resetOnboardingArtifacts(root, evidence);
    expect.soft(await exists(root, CLI_DIR)).toBe(false);
    expect.soft(removed).toContain(CLI_DIR);
    expect.soft(await exists(root, STATE_DIR)).toBe(false);
  });
  it('leaves unproven member files and unrelated CLI contents, preserving the directory around them', async () => {
    const root = await repoRoot({
      [cli('mine')]: 'my record\n',
      [`${CLI_DIR}/notes.txt`]: 'notes\n',
    });
    await resetOnboardingArtifacts(root, noProvenance);
    expect(await readFile(path.join(root, cli('mine')), 'utf8')).toBe('my record\n');
    expect(await readFile(path.join(root, CLI_DIR, 'notes.txt'), 'utf8')).toBe('notes\n');
    expect(await exists(root, CLI_DIR)).toBe(true);
  });
  it('removes only named leaves when a recorded member shares cli/ with unproven contents', async () => {
    const root = await repoRoot({
      [cli('future-cli')]: '{"provider":"future-cli"}\n',
      [cli('mine')]: 'user metadata\n',
      [`${CLI_DIR}/notes.txt`]: 'notes\n',
    });
    const evidence = { ...noProvenance, cliNames: ['future-cli'] };
    await resetOnboardingArtifacts(root, evidence);
    expect(await exists(root, cli('future-cli'))).toBe(false);
    expect(await readFile(path.join(root, cli('mine')), 'utf8')).toBe('user metadata\n');
    expect(await readFile(path.join(root, CLI_DIR, 'notes.txt'), 'utf8')).toBe('notes\n');
    expect(await exists(root, CLI_DIR)).toBe(true);
  });
  it('rejects invalid provider names instead of interpreting them as paths', async () => {
    const root = await repoRoot({
      [`${STATE_DIR}/escape.json`]: 'outside cli\n',
      [cli('mine')]: 'unproven\n',
    });
    const evidence = {
      ...noProvenance,
      cliNames: ['../escape', 'mine/../../escape', 'bad_name', '', '.git'],
    };
    await resetOnboardingArtifacts(root, evidence);
    expect(await readFile(path.join(root, STATE_DIR, 'escape.json'), 'utf8')).toBe('outside cli\n');
    expect(await readFile(path.join(root, cli('mine')), 'utf8')).toBe('unproven\n');
  });
  it('never traverses a linked CLI directory or removes its outside member', async () => {
    const root = await repoRoot(),
      outside = await repoRoot();
    await writeFile(path.join(outside, 'future-cli.json'), 'outside\n');
    await symlink(outside, path.join(root, CLI_DIR));
    const evidence = { ...noProvenance, cliNames: ['future-cli'] };
    await resetOnboardingArtifacts(root, evidence);
    expect(await readFile(path.join(outside, 'future-cli.json'), 'utf8')).toBe('outside\n');
    expect(await exists(root, CLI_DIR)).toBe(true);
  });
  it('unlinks a proven member leaf link without following it to an outside file', async () => {
    const root = await repoRoot(),
      outside = await repoRoot();
    await writeFile(path.join(outside, 'member.json'), 'outside\n');
    await mkdir(path.join(root, CLI_DIR));
    await symlink(path.join(outside, 'member.json'), path.join(root, cli('future-cli')));
    const evidence = { ...noProvenance, cliNames: ['future-cli'] };
    await resetOnboardingArtifacts(root, evidence);
    expect.soft(await exists(root, cli('future-cli'))).toBe(false);
    expect(await readFile(path.join(outside, 'member.json'), 'utf8')).toBe('outside\n');
  });
});

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { execFile } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { cp, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

const USER = vi.hoisted(() => '00000000-0000-4000-8000-0000000000a1');
const h = vi.hoisted(() => ({
  db: undefined as unknown,
  add: vi.fn(),
  wait: vi.fn(),
  events: {},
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
import { getTableColumns } from 'drizzle-orm';
import { schema } from '@haive/database';
import { configService, normalizeContent } from '@haive/shared';
import { createFakeDb } from '@haive/database/testing';
import { lstatNoFollow } from '@haive/shared/fs-safe';
import { KB_DIR } from '@haive/shared/knowledge-paths';
import { repoRoutes } from '../src/routes/repos.js';
import { errorHandler } from '../src/middleware/error-handler.js';
import type { AppEnv } from '../src/context.js';

const REPO = '00000000-0000-4000-8000-0000000000b1';
const HAS_COLUMN = 'onboardingResetRemovals' in getTableColumns(schema.repositories);
const exec = promisify(execFile);
const git = async (root: string, args: string[]): Promise<string> =>
  (await exec('git', ['-C', root, ...args])).stdout;

type Removal = { path: string; oid: string };

const AGENT = '.claude/agents/code-reviewer.md';
const OWN_AGENT = '.claude/agents/mine.md';
const KB_FILE = `${KB_DIR}/INDEX.md`;
const KB_NESTED = `${KB_DIR}/deep/two words é.md`;
const KB_UNTRACKED = `${KB_DIR}/untracked.md`;
const FORMAT = '.haive-data/state/format.json';
const RENDER = '.haive-data/state/project/render.json';
const SETTINGS = '.claude/settings.json';
const AGENT_TEXT = '# Code reviewer\n';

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

async function put(root: string, files: Record<string, string>): Promise<void> {
  for (const [rel, text] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(root, rel)), { recursive: true });
    await writeFile(path.join(root, rel), text, 'utf8');
  }
}

const tempRoot = () => mkdtemp(path.join(os.tmpdir(), 'reset-removals-'));

/** An onboarded repository root, built once and copied per test: everything here is committed but
 *  `KB_UNTRACKED`, which git never tracked. */
let template: string;

beforeAll(async () => {
  template = await tempRoot();
  await put(template, {
    'README.md': 'readme\n',
    'GEMINI.md': '@AGENTS.md\n',
    'CLAUDE.md': '# My own notes\n\n@AGENTS.md\n',
    [AGENT]: AGENT_TEXT,
    [OWN_AGENT]: '# Mine\n',
    [KB_FILE]: '# Index\n',
    [KB_NESTED]: '# Deep\n',
    [FORMAT]: '{"schemaVersion":1}\n',
    [RENDER]: '{"framework":null}\n',
    [SETTINGS]: '{ "theme": "mine" }\n',
  });
  await git(template, ['init', '-q', '-b', 'main']);
  await git(template, ['config', 'user.email', 't@example.com']);
  await git(template, ['config', 'user.name', 'T']);
  await git(template, ['config', 'gc.auto', '0']);
  await git(template, ['add', '-A']);
  await git(template, ['commit', '-q', '-m', 'seed']);
  await put(template, { [KB_UNTRACKED]: 'never committed\n' });
});

afterAll(async () => {
  await rm(template, { recursive: true, force: true });
});

/** A copy of the template. Without `withGit` it has no repository. */
async function repoRoot(withGit = true): Promise<string> {
  const root = await tempRoot();
  dirs.push(root);
  await cp(template, root, { recursive: true });
  if (!withGit) await rm(path.join(root, '.git'), { recursive: true });
  return root;
}

const headFiles = async (root: string): Promise<string[]> =>
  (await git(root, ['ls-tree', '-r', '-z', '--name-only', 'HEAD'])).split('\0').filter(Boolean);
const blob = async (root: string, rel: string): Promise<string> =>
  (await git(root, ['rev-parse', `HEAD:${rel}`])).trim();

function setup(root: string, stored: Removal[] | null = null) {
  h.add.mockReset().mockResolvedValue({ waitUntilFinished: h.wait });
  h.wait.mockReset().mockResolvedValue({ branch: 'main' });
  const fake = createFakeDb({
    repositories: schema.repositories,
    tasks: schema.tasks,
    onboardingArtifacts: schema.onboardingArtifacts,
    projectStateSync: schema.projectStateSync,
    projectStateConflicts: schema.projectStateConflicts,
    projectStateOutbox: schema.projectStateOutbox,
    customBundles: schema.customBundles,
  });
  fake.insert(schema.repositories, {
    id: REPO,
    userId: USER,
    name: 'repo',
    status: 'ready',
    storagePath: root,
    onboardedAt: new Date('2026-01-01T00:00:00Z'),
    ...(HAS_COLUMN ? { onboardingResetRemovals: stored } : {}),
  });
  // Puts `.claude/agents` in the reset's scope, so the unclaimed file beside it is quarantined.
  fake.insert(schema.onboardingArtifacts, {
    repositoryId: REPO,
    userId: USER,
    diskPath: AGENT,
    writtenHash: createHash('sha256').update(normalizeContent(AGENT_TEXT)).digest('hex'),
  });
  // The provenance queries join `task_steps` and `task_events` to `tasks`, which the fake has no
  // builder for.
  const noRows = (): unknown => {
    const query: Record<string, unknown> = {};
    for (const method of ['innerJoin', 'where', 'orderBy', 'limit']) query[method] = () => query;
    query.then = (ok: (rows: unknown[]) => unknown, bad: (err: unknown) => unknown) =>
      Promise.resolve([]).then(ok, bad);
    return query;
  };
  h.db = {
    ...fake.db,
    select: (fields?: Record<string, unknown>) => ({
      from: (table: unknown) =>
        table === schema.taskSteps || table === schema.taskEvents
          ? noRows()
          : fake.db.select(fields).from(table as never),
    }),
  };
  return fake;
}

const app = new Hono<AppEnv>();
app.route('/', repoRoutes);
app.onError(errorHandler);

const reset = () => app.request(`/${REPO}/onboarding-artifacts`, { method: 'DELETE' });

function storedRemovals(fake: ReturnType<typeof setup>): Removal[] | null | undefined {
  const row = fake.rows(schema.repositories)[0] as Record<string, unknown>;
  return row.onboardingResetRemovals as Removal[] | null | undefined;
}

const byPath = (a: Removal, b: Removal) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0);

describe('the reset records what it removed that HEAD still holds', () => {
  it('records every tracked file it removed, with the HEAD blob id, and nothing else', async () => {
    const root = await repoRoot();
    const tracked = await headFiles(root);
    const oids = new Map<string, string>();
    for (const rel of tracked) oids.set(rel, await blob(root, rel));
    const fake = setup(root);

    const res = await reset();
    expect(res.status).toBe(200);

    // What the reset did to the tree, so the record below is judged against a known walk.
    for (const rel of [AGENT, KB_FILE, KB_NESTED, KB_UNTRACKED, FORMAT, RENDER, 'GEMINI.md']) {
      expect(await exists(root, rel), rel).toBe(false);
    }
    expect(await exists(root, OWN_AGENT)).toBe(false);
    expect(await exists(root, '.claude/agents-legacy/mine.md')).toBe(true);
    expect(await exists(root, SETTINGS)).toBe(true);
    expect(await exists(root, 'CLAUDE.md')).toBe(true);

    const expected = [AGENT, KB_FILE, KB_NESTED, FORMAT, RENDER, 'GEMINI.md']
      .map((rel) => ({ path: rel, oid: oids.get(rel)! }))
      .sort(byPath);
    expect([...(storedRemovals(fake) ?? [])].sort(byPath)).toEqual(expected);
  });

  it('keeps earlier entries, takes the newer oid, and drops a path it quarantined', async () => {
    const root = await repoRoot();
    const earlier = { path: 'docs/earlier.md', oid: randomBytes(20).toString('hex') };
    const stale = { path: KB_FILE, oid: randomBytes(20).toString('hex') };
    const moved = { path: OWN_AGENT, oid: await blob(root, OWN_AGENT) };
    const kbOid = await blob(root, KB_FILE);
    const fake = setup(root, [earlier, stale, moved]);

    const res = await reset();
    expect(res.status).toBe(200);

    const stored = storedRemovals(fake) ?? [];
    expect(stored).toContainEqual(earlier);
    expect(stored.filter((e) => e.path === KB_FILE)).toEqual([{ path: KB_FILE, oid: kbOid }]);
    expect(stored.map((e) => e.path)).not.toContain(OWN_AGENT);
  });

  it('succeeds on a repository with no git and records nothing', async () => {
    const root = await repoRoot(false);
    const fake = setup(root);

    const res = await reset();

    expect(res.status).toBe(200);
    expect(await exists(root, KB_FILE)).toBe(false);
    expect(storedRemovals(fake) ?? null).toBeNull();
  });
});

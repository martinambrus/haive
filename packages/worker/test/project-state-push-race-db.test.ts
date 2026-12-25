import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { eq, sql } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { createDatabase, lockRepositoryTasksKey, schema, type Database } from '@haive/database';
import { configService } from '@haive/shared';
import { commitProjectStatePush, runProjectStatePush } from '../src/project-state/push.js';
import { sweepDirtyProjectStates } from '../src/project-state/refresh.js';
import { resyncHaiveProjections } from '../src/project-state/set-aside.js';
import { watchCheckout } from '../src/project-state/watch.js';
import { writeProjectStateRecord } from '../src/project-state/write.js';

const url = process.env.PROJECT_STATE_PUSH_RACE_TEST_URL;
if (url && !new URL(url).pathname.startsWith('/project_state_push_race_test')) {
  throw new Error('Use a dedicated project_state_push_race_test database for the push race test');
}

const identity = {
  GIT_AUTHOR_NAME: 'fixture',
  GIT_AUTHOR_EMAIL: 'fixture@local',
  GIT_COMMITTER_NAME: 'fixture',
  GIT_COMMITTER_EMAIL: 'fixture@local',
};
const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', args, { cwd, env: { ...process.env, ...identity }, encoding: 'utf8' }).trim();
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
/** How long a racing call gets to reach the writer: long enough that a slow machine still races. */
const RACE_MS = 1500;
/** 'ok', or why it was refused: a rejection nobody awaits yet would fail the run on its own. */
const settle = (work: Promise<unknown>) =>
  work.then(
    () => 'ok',
    (err: unknown) => (err instanceof Error ? err.message : String(err)),
  );

const context = {
  projectInfo: { name: 'push-race' },
  framework: null,
  acceptedAgentIds: [],
  customAgentSpecs: [],
  lspLanguages: [],
  cliTargets: ['claude-code'],
};

describe.skipIf(!url)('two pushes of one repository', () => {
  let db: Database;
  const users: string[] = [];
  const dirs: string[] = [];

  beforeAll(() => {
    db = createDatabase(url!);
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    for (const id of users.splice(0)) await db.delete(schema.users).where(eq(schema.users.id, id));
    for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
  });
  afterAll(async () => {
    await db.$client.end({ timeout: 5 });
  });

  /** A repository with a committed record, a column the next write stores differently (an earlier
   *  release kept no agent targets) holding a change its record does not yet hold, and two running
   *  tasks, each with its own feature worktree. */
  async function fixture() {
    const userId = randomUUID();
    users.push(userId);
    await db.insert(schema.users).values({
      id: userId,
      emailEncrypted: 'fixture',
      emailBlindIndex: userId,
      passwordHash: 'fixture',
    });
    const root = await mkdtemp(join(tmpdir(), 'push-race-'));
    dirs.push(root);
    git(root, 'init', '-q', '-b', 'main');
    const [repo] = await db
      .insert(schema.repositories)
      .values({ userId, name: 'push-race', source: 'blank', status: 'ready', storagePath: root })
      .returning();
    await writeProjectStateRecord(db, {
      repositoryId: repo!.id,
      repoPath: root,
      context: context as never,
      rtkChoiceRecorded: false,
    });
    await writeFile(join(root, 'code.txt'), 'x\n');
    git(root, 'add', '-A');
    git(root, 'commit', '-qm', 'initial');
    const row = async () =>
      (await db.select().from(schema.repositories).where(eq(schema.repositories.id, repo!.id)))[0]!;
    const set = (values: Partial<typeof schema.repositories.$inferInsert>) =>
      db.update(schema.repositories).set(values).where(eq(schema.repositories.id, repo!.id));
    const stored = (await row()).renderContext as Record<string, unknown>;
    await set({
      renderContext: {
        ...stored,
        agentTargets: [],
        projectInfo: { name: 'push-race-renamed' },
      },
    });
    const task = async (name: string) => {
      const [created] = await db
        .insert(schema.tasks)
        .values({
          userId,
          repositoryId: repo!.id,
          type: 'workflow',
          title: name,
          status: 'running',
        })
        .returning();
      const worktree = join(root, '.haive', 'worktrees', name);
      git(root, 'worktree', 'add', '-q', '-b', `feature/${name}`, worktree);
      // A task with its own worktree leaves the root checkout to the watcher.
      await db
        .update(schema.tasks)
        .set({ worktreePath: worktree })
        .where(eq(schema.tasks.id, created!.id));
      return { id: created!.id, worktree };
    };
    return { root, id: repo!.id, row, set, a: await task('a'), b: await task('b') };
  }
  type Fixture = Awaited<ReturnType<typeof fixture>>;

  const prepare = (database: Database, s: Fixture, task: Fixture['a']) =>
    runProjectStatePush(
      database,
      { repositoryId: s.id, sourcePath: s.root, taskId: task.id },
      async () => {},
    );

  /** The whole push step 12 runs: the record is flushed, then carried into the task's branch. */
  const push = (database: Database, s: Fixture, task: Fixture['a']) =>
    runProjectStatePush(database, { repositoryId: s.id, sourcePath: s.root, taskId: task.id }, () =>
      database.transaction((tx) =>
        commitProjectStatePush(tx, {
          repositoryId: s.id,
          sourcePath: s.root,
          targetPath: task.worktree,
          identity,
          taskId: task.id,
        }),
      ),
    );

  const rendered = async (s: Fixture) =>
    readFile(join(s.root, '.haive-data/state/project/render.json'), 'utf8');
  const committed = (task: Fixture['a']) =>
    git(task.worktree, 'show', 'HEAD:.haive-data/state/project/render.json');

  /** Holds the task-creation key, which each of a writer's transactions takes first. */
  async function holdWriters(repositoryId: string) {
    let release!: () => void;
    let locked!: () => void;
    const released = new Promise<void>((resolve) => (release = resolve));
    const isLocked = new Promise<void>((resolve) => (locked = resolve));
    const held = db.transaction(async (tx) => {
      await lockRepositoryTasksKey(tx, repositoryId);
      locked();
      await released;
    });
    await isLocked;
    return async () => {
      release();
      await held;
    };
  }

  /** Waits until `count` sessions queue for an advisory lock, or gives up after `ms`. */
  async function queued(count: number, ms: number) {
    const until = Date.now() + ms;
    while (Date.now() < until) {
      const [found] = await db.execute<{ n: number }>(
        sql`select count(*)::int as n from pg_locks where locktype = 'advisory' and not granted
          and database = (select oid from pg_database where datname = current_database())`,
      );
      if (found!.n >= count) return;
      await sleep(20);
    }
  }

  /** A database whose `from`-th transaction, and each after it, first waits for `gate`: a writer's
   *  first transaction commits its journal, its second writes the files. `reached` settles when the
   *  gated transaction is asked for. */
  function gated(from: number, gate: () => Promise<unknown>) {
    let calls = 0;
    let reach!: () => void;
    const reached = new Promise<void>((resolve) => (reach = resolve));
    const database = Object.create(db) as Database;
    let opened: Promise<unknown> | undefined;
    database.transaction = (async (...args: Parameters<Database['transaction']>) => {
      if (++calls >= from) {
        reach();
        await (opened ??= gate());
      }
      return db.transaction(...args);
    }) as Database['transaction'];
    return { db: database, reached };
  }

  it('lets the second of two concurrent prepares succeed after the first', async () => {
    const s = await fixture();
    const release = await holdWriters(s.id);
    const first = settle(prepare(db, s, s.a));
    await queued(1, 5000);
    const second = settle(prepare(db, s, s.b));
    await queued(2, RACE_MS);
    await release();

    expect(await first).toBe('ok');
    expect(await second).toBe('ok');
    expect(await rendered(s)).toContain('push-race-renamed');
    const column = (await s.row()).renderContext as { agentTargets: unknown[] };
    expect(column.agentTargets.length).toBeGreaterThan(0);
    const [outbox] = await db
      .select()
      .from(schema.projectStateOutbox)
      .where(eq(schema.projectStateOutbox.repositoryId, s.id));
    expect(outbox!.writeIntent).toBeNull();
    expect(outbox!.writtenRevision).toBe(outbox!.revision);
  });

  it('does not refuse the second for the column the first rewrote after it read it', async () => {
    const s = await fixture();
    const release = await holdWriters(s.id);
    const first = settle(prepare(db, s, s.a));
    await queued(1, 5000);
    const late = gated(1, () => first);
    const second = settle(prepare(late.db, s, s.b));
    await Promise.race([late.reached, sleep(RACE_MS)]);
    await release();

    expect(await first).toBe('ok');
    expect(await second).toBe('ok');
    expect(await rendered(s)).toContain('push-race-renamed');
  });

  it('carries the record into both feature branches, no commit meeting a half-made write', async () => {
    const s = await fixture();
    let second: Promise<string> | undefined;
    let first: Promise<string> | undefined;
    const other = gated(2, () => first!);
    // The first push's commit is its third transaction: the second push starts before it runs.
    const one = gated(3, async () => {
      second = settle(push(other.db, s, s.b));
      await Promise.race([other.reached, sleep(RACE_MS)]);
    });
    first = settle(push(one.db, s, s.a));

    expect(await first).toBe('ok');
    expect(await second).toBe('ok');
    expect(committed(s.a)).toContain('push-race-renamed');
    expect(committed(s.b)).toContain('push-race-renamed');
  });

  it.each<[string, (s: Fixture) => Promise<unknown>]>([
    ['the dirty-record sweep', () => sweepDirtyProjectStates(db)],
    ['the checkout watcher', (s) => watchCheckout(db, s.id)],
    ['a re-sync after a checkout move', (s) => resyncHaiveProjections(db, s.id, s.root)],
  ])('is not undone by %s between its journal and its write', async (_name, bystander) => {
    const s = await fixture();
    vi.spyOn(configService, 'getBoolean').mockResolvedValue(true);
    let other: Promise<unknown> | undefined;
    const one = gated(2, async () => {
      other = bystander(s);
      // Long enough for it to recover the journal when it takes no turn; with one it waits.
      await Promise.race([other, sleep(RACE_MS)]);
    });

    expect(await settle(prepare(one.db, s, s.a))).toBe('ok');
    await other;
    expect(await rendered(s)).toContain('push-race-renamed');
  });

  it.each([
    ['a reset', (s: Fixture) => s.set({ onboardingResetAt: new Date(), renderContext: null })],
    [
      'a live reset claim',
      (s: Fixture) => s.set({ rootClaimedAt: new Date(), rootClaimKind: 'reset' }),
    ],
    [
      'an open git operation',
      (s: Fixture) =>
        writeFile(join(s.root, '.git', 'MERGE_HEAD'), `${git(s.root, 'rev-parse', 'HEAD')}\n`),
    ],
  ])('still refuses %s between its read and its write', async (_name, happens) => {
    const s = await fixture();
    const one = gated(1, async () => happens(s));

    expect(await settle(prepare(one.db, s, s.a))).toContain('nothing was pushed');
    expect(await rendered(s)).not.toContain('push-race-renamed');
  });
});

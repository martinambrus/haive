import { drizzle } from 'drizzle-orm/pg-proxy';
import { execFileSync } from 'node:child_process';
import { cp, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, expect, it, vi } from 'vitest';
import { configService } from '@haive/shared';
import * as fsSafe from '@haive/shared/fs-safe';
import { schema, type Database } from '@haive/database';
import * as gitExec from '../src/repo/git-exec.js';
import { sweepReverts, REVERT_LIMITS } from '../src/queues/outcome-reverts.js';

const claim = vi.hoisted(() => vi.fn());
vi.mock('../src/redis.js', () => ({ getRedis: () => ({ set: claim }) }));
const day = 86_400_000;
const start = Date.UTC(2026, 11, 1);
const time = (n: number) => new Date(start + n * day);
let root: string;
let merge: string;
let pushed: string;
let reverted: string;
let undone: string;
let feature: string;
let kbTip: string;
let squash: string;
let squashRevert: string;
let reapplied: string;
let revertedAgain: string;
let indented: string;
let lastOwn: string;
let rebasedTip: string;
let sync: string;

async function checkoutAt(sha: string) {
  const local = await mkdtemp(join(tmpdir(), 'outcome-copy-'));
  await cp(root, local, { recursive: true });
  execFileSync('git', ['update-ref', 'refs/remotes/origin/trunk', sha], { cwd: local });
  return local;
}

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), 'outcomes-'));
  let date = time(0);
  const git = (...args: string[]) =>
    execFileSync('git', args, {
      cwd: root,
      encoding: 'utf8',
      env: {
        ...process.env,
        GIT_AUTHOR_DATE: date.toISOString(),
        GIT_COMMITTER_DATE: date.toISOString(),
      },
    }).trim();
  git('init', '-q', '-b', 'trunk');
  git('config', 'maintenance.auto', 'false');
  git('config', 'user.email', 'test@example.invalid');
  git('config', 'user.name', 'Test');
  const add = async (file: string, message: string, content = 'content\n') => {
    await writeFile(join(root, file), content);
    git('add', file);
    git('commit', '-qm', message);
    return git('rev-parse', 'HEAD');
  };
  await add('base', 'initial');
  git('checkout', '-qb', 'side');
  feature = await add('one', 'first');
  await add('two', 'second');
  git('checkout', '-q', 'trunk');
  git('merge', '--no-ff', '-qm', 'landing', 'side');
  merge = git('rev-parse', 'HEAD');
  date = time(1);
  pushed = await add('three', 'This reverts commit ' + merge, 'x'.repeat(2048));
  date = time(2);
  git('revert', '--no-commit', '-m', '1', merge);
  git('commit', '-qm', 'different wording');
  reverted = git('rev-parse', 'HEAD');
  date = time(3);
  git('rm', '-q', 'three');
  git('commit', '-qm', 'remove file');
  undone = git('rev-parse', 'HEAD');
  git('update-ref', 'refs/remotes/origin/trunk', undone);
  git('symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/trunk');
  git('checkout', '-qb', 'task');
  await add('code', 'implementation');
  kbTip = await add('kb', 'knowledge');
  git('checkout', '-qb', 'rebased', undone);
  git('merge', '--ff-only', 'task');
  git('revert', '--no-edit', kbTip);
  git('checkout', '-q', 'trunk');
  git('merge', '--squash', 'task');
  git('commit', '-qm', 'squashed');
  squash = git('rev-parse', 'HEAD');
  git('revert', '--no-edit', squash);
  squashRevert = git('rev-parse', 'HEAD');
  git('checkout', '-qb', 'reapply', undone);
  git('revert', '--no-edit', reverted);
  reapplied = git('rev-parse', 'HEAD');
  git('revert', '--no-edit', reapplied);
  revertedAgain = git('rev-parse', 'HEAD');
  git('checkout', '-qb', 'indent', undone);
  const indent = async (n: number) => {
    await writeFile(join(root, 'base'), ' '.repeat(n) + 'content\n');
    git('commit', '-qam', 'change indentation');
  };
  await indent(4);
  indented = git('rev-parse', 'HEAD');
  git('checkout', '-qb', 'dedent');
  git('revert', '--no-edit', indented);
  git('checkout', '-q', 'indent');
  await indent(8);
  git('checkout', '-qb', 'two-rounds', undone);
  await add('a.ts', 'C1');
  await writeFile(join(root, 'a.ts'), 'content\nfix\n');
  git('commit', '-qam', 'C2');
  lastOwn = git('rev-parse', 'HEAD');
  git('rebase', '-q', squashRevert);
  rebasedTip = git('rev-parse', 'HEAD');
  git('revert', '--no-edit', rebasedTip);
  git('checkout', '-qb', 'sync', 'task');
  git('merge', '-qm', 'merge base into task', 'indent');
  sync = git('rev-parse', 'HEAD');
  git('checkout', '-qb', 'fast-forward', 'indent');
  git('merge', '--ff-only', 'sync');
  git('revert', '--no-edit', '-m', '1', sync);
  git('checkout', '-q', 'side');
});
afterAll(async () => rm(root, { force: true, recursive: true }));
afterEach(() => vi.restoreAllMocks());

function fixture(enabled = true, storagePath = root, branch = 'side') {
  vi.spyOn(configService, 'getFresh').mockResolvedValue(String(enabled));
  claim.mockReset().mockResolvedValue('OK');
  const repo = {
    changedPaths: null as string[] | null,
    commitSha: null as string | null,
    compareTip: false,
    repositoryId: 'repo',
    storagePath,
    localPath: null,
    branch,
  };
  const events = [
    {
      ...repo,
      taskId: 'pr',
      eventType: 'outcome.merged',
      createdAt: time(0),
      payload: { landedSha: merge },
    },
    {
      ...repo,
      taskId: 'side',
      eventType: 'outcome.merged',
      createdAt: time(0),
      payload: { landedSha: feature },
    },
    {
      ...repo,
      taskId: 'unknown',
      eventType: 'outcome.merged',
      createdAt: time(0),
      payload: { landedSha: null },
    },
  ];
  const pushes = [
    {
      ...repo,
      taskId: 'push',
      changedPaths: ['three'],
      stepId: '11a-gate-4-push',
      endedAt: time(1),
      commitSha: pushed,
      output: { pushed: true, branch: 'trunk' },
    },
    {
      ...repo,
      taskId: 'other',
      stepId: '11a-gate-4-push',
      endedAt: time(1),
      commitSha: pushed,
      output: { pushed: true, branch: 'side' },
    },
  ];
  const writes = new Map<string, typeof schema.taskEvents.$inferInsert>();
  const select = vi.fn((fields: Record<string, unknown>) => {
    let source: unknown;
    const chain = {
      from: (table: unknown) => {
        source = table;
        return chain;
      },
      innerJoin: () => chain,
      leftJoin: () => chain,
      where: async () => {
        if (source !== schema.taskEvents) return pushes;
        if (!fields.id) return events;
        const rows = [...writes.values()];
        return rows.filter((row) => !rows.some((next) => next.payload?.supersedes === row.id));
      },
    };
    return chain;
  });
  const db = {
    select,
    insert: () => ({
      values: (event: typeof schema.taskEvents.$inferInsert) => ({
        onConflictDoNothing: () => {
          if (!writes.has(event.id!)) writes.set(event.id!, event);
        },
      }),
    }),
  } as unknown as Database;
  const run = (days = 5, commits = 5) => sweepReverts(db, time(3), { days, commits });
  return { db, run, writes, select, events, pushes };
}

it('matches only first-parent inverse patches on the fetched default branch, regardless of subject', async () => {
  const { run, writes } = fixture();
  await run();
  await run();
  expect([...writes.values()]).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        taskId: 'pr',
        eventType: 'outcome.reverted',
        createdAt: time(2),
        payload: { version: 1, landedSha: merge, revertingSha: reverted },
      }),
      expect.objectContaining({
        taskId: 'push',
        eventType: 'outcome.reverted',
        createdAt: time(3),
        payload: { version: 1, landedSha: pushed, revertingSha: undone },
      }),
    ]),
  );
  expect(writes.size).toBe(2);
});

it('bounds eligible landings and later commits and claims an hour across restarts', async () => {
  expect(REVERT_LIMITS).toEqual({ days: 30, commits: 200 });
  const { run, writes, select } = fixture();
  await run(1);
  expect(writes.size).toBe(0);
  await run(5, 1);
  expect([...writes.values()].map((row) => row.taskId)).toEqual(['push']);
  expect(claim).toHaveBeenCalledWith(expect.any(String), '1', 'EX', 3600, 'NX');
  claim.mockResolvedValue(null);
  select.mockClear();
  await run();
  expect(select).not.toHaveBeenCalled();
});

it('does no sweep work with the switch off', async () => {
  const { run, writes, select } = fixture(false);
  await run();
  expect(claim).not.toHaveBeenCalled();
  expect(select).not.toHaveBeenCalled();
  expect(writes.size).toBe(0);
});

it('checks the configured branch after a local refresh without remote tracking refs', async () => {
  const local = await mkdtemp(join(tmpdir(), 'local-outcomes-'));
  try {
    await cp(root, local, { recursive: true });
    await rm(join(local, '.git/refs/remotes'), { recursive: true });
    const { run, writes, pushes, events } = fixture(true, local, 'trunk');
    Object.assign(pushes[0]!, {
      stepId: '99-run-app-ready',
      changedPaths: null,
      previewPaths: ['three'],
      commitSha: null,
      detectedBranch: 'trunk',
      output: { committed: true, pushed: true, commitSha: pushed },
    });
    Object.assign(events[0]!, {
      eventType: 'merge.landed',
      payload: {
        landedAt: time(0).toISOString(),
        landedOn: 'trunk',
        repoPath: local,
        dir: local,
        baseShaBefore: 'a'.repeat(40),
        baseShaAfter: merge,
        mergeStage: 'feature',
      },
    });
    const baseSync = structuredClone(events[0]!);
    baseSync.taskId = 'base-sync';
    Object.assign(baseSync.payload, { mergeStage: 'base-sync' });
    events.push(baseSync);
    await run();
    expect([...writes.values()].map((row) => row.taskId).sort()).toEqual(['pr', 'push']);
  } finally {
    await rm(local, { recursive: true, force: true });
  }
});

it('checks a recovered Run app commit against its own recorded paths', async () => {
  const local = await mkdtemp(join(tmpdir(), 'local-outcomes-'));
  try {
    await cp(root, local, { recursive: true });
    await rm(join(local, '.git/refs/remotes'), { recursive: true });
    const { run, writes, pushes } = fixture(true, local, 'trunk');
    // Retry rebuilt the preview with no edits and reused the commit that had already landed.
    Object.assign(pushes[0]!, {
      stepId: '99-run-app-ready',
      changedPaths: null,
      previewPaths: [],
      landedCommit: { commit: pushed, paths: ['three'] },
      commitSha: null,
      detectedBranch: 'trunk',
      output: { committed: true, pushed: true, commitSha: pushed },
    });
    await run();
    expect([...writes.values()].map((row) => row.taskId)).toContain('push');
  } finally {
    await rm(local, { recursive: true, force: true });
  }
});

it('requires a recorded push for local landings, even when the task has a commit SHA', async () => {
  fixture();
  const queries: Array<{ sql: string; params: unknown[] }> = [];
  const db = drizzle(async (sql, params) => {
    queries.push({ sql, params });
    return { rows: [] };
  });
  await sweepReverts(db as unknown as Database, time(3));
  expect(queries).toHaveLength(2);
  expect(queries[0]!.params).toEqual(
    expect.arrayContaining(['outcome.merged', 'merge.landed', '12-worktree-cleanup']),
  );
  expect(queries[0]!.sql).toContain(`"merge_resolve_state"->'pushed' = 'true'::jsonb`);
  expect(queries[1]!.params).toEqual(
    expect.arrayContaining(['done', '11a-gate-4-push', '99-run-app-ready']),
  );
  expect(queries[1]!.sql).toContain(`"output"->'pushed' = 'true'::jsonb`);
  for (const { sql } of queries) {
    expect(sql).toContain('"tasks"."commit_sha"');
    expect(sql).toContain("gate.step_id = '10-gate-3-commit'");
    expect(sql).toContain("gate.output->'committed' = 'true'::jsonb");
    expect(sql).toContain("delivery.event_type = 'change_size.delivered'");
    expect(sql).toContain("delivery.payload->>'outcome' = 'committed'");
    expect(sql.match(/offset 1/g)).toHaveLength(2);
    expect(sql).toContain("plan.mode = 'dag'");
  }
});

it('skips a rebased fix to the same file and refuses missing last commits', async () => {
  const local = await checkoutAt('two-rounds');
  try {
    expect(rebasedTip).not.toBe(lastOwn);
    const { events, pushes, run, writes } = fixture(true, local);
    pushes.length = 0;
    events.length = 1;
    const task = events[0]!;
    task.changedPaths = ['a.ts'];
    task.payload.landedSha = rebasedTip;
    for (const commitSha of [lastOwn, null, 'f'.repeat(40)]) {
      events.push({ ...task, taskId: 'multi-' + commitSha, compareTip: true, commitSha });
    }
    await run();
    expect([...writes.values()].map((row) => row.taskId)).toEqual(['pr']);
  } finally {
    await rm(local, { recursive: true, force: true });
  }
});

it('skips the last direct push of a multi-commit task', async () => {
  const { events, pushes, run, writes } = fixture();
  events.length = 0;
  pushes[0]!.compareTip = true;
  await run();
  expect(writes.size).toBe(0);
});

it.each([
  ['rebased', (): string => 'rebased', (): string => kbTip, ['code'], false],
  ['squashed', (): string => squashRevert, (): string => squash, ['code'], true],
  ['unrecorded', (): string => squashRevert, (): string => squash, null, false],
] as const)(
  'checks the recorded code paths for a %s single-parent landing',
  async (_, tip, landed, paths, expected) => {
    const local = await checkoutAt(tip());
    try {
      const { events, pushes, run, writes } = fixture(true, local);
      pushes.length = 0;
      events.length = 1;
      Object.assign(events[0]!, {
        changedPaths: paths,
        payload: { landedSha: landed() },
        compareTip: landed() === squash,
        commitSha: kbTip,
      });
      await run();
      expect(writes.size).toBe(expected ? 1 : 0);
    } finally {
      await rm(local, { recursive: true, force: true });
    }
  },
);

it.each([
  [0, false],
  [199, true],
  [200, false],
] as const)('checks the gate 3 path guard with %i recorded paths', async (count, covered) => {
  const { events, pushes, run, writes } = fixture();
  events.length = 1;
  pushes.length = 1;
  const paths = Array.from({ length: count }, (_, i) => `file-${i}.ts`);
  events[0]!.changedPaths = paths;
  pushes[0]!.changedPaths = paths;
  // Every recorded name must match so the coverage test alone cannot reject the landing.
  const original = gitExec.gitRun;
  vi.spyOn(gitExec, 'gitRun').mockImplementation(async (...args) => {
    if (args[1].includes('--name-only'))
      return { code: 0, stdout: paths.join('\0') + '\0', stderr: '' };
    return original(...args);
  });
  await run();
  expect([...writes.values()].map((row) => row.taskId).sort()).toEqual(
    covered ? ['pr', 'push'] : [],
  );
});

it('checks recorded paths before attributing a fast-forwarded base sync to the task', async () => {
  const local = await checkoutAt('fast-forward');
  try {
    const { events, pushes, run, writes } = fixture(true, local);
    pushes.length = 0;
    events.length = 1;
    const task = events[0]!;
    task.payload.landedSha = sync;
    task.changedPaths = ['code'];
    events.push({ ...task, taskId: 'covered', changedPaths: ['base'] });
    await run();
    expect([...writes.values()].map((row) => row.taskId)).toEqual(['covered']);
  } finally {
    await rm(local, { recursive: true, force: true });
  }
});

it('does not publish a revert when the last matching patch reapplies the change', async () => {
  const local = await checkoutAt(reapplied);
  try {
    const { pushes, run, writes } = fixture(true, local);
    pushes.length = 0;
    await run();
    expect(writes.size).toBe(0);
  } finally {
    await rm(local, { recursive: true, force: true });
  }
});

it('supersedes earlier observations across sweeps, including another revert at the same timestamp', async () => {
  const local = await checkoutAt(undone);
  try {
    const { pushes, run, writes } = fixture(true, local);
    pushes.length = 0;
    await run();
    const [first] = [...writes.values()];
    expect(first?.payload?.revertingSha).toBe(reverted);
    const advance = async (sha: string) => {
      execFileSync('git', ['update-ref', 'refs/remotes/origin/trunk', sha], { cwd: local });
      await run();
      await run();
    };
    await advance(reapplied);
    expect(writes.size).toBe(2);
    const second = [...writes.values()][1]!;
    expect(second).toMatchObject({
      eventType: 'outcome.reapplied',
      payload: { landedSha: merge, reapplyingSha: reapplied, supersedes: first!.id },
    });
    await advance(revertedAgain);
    expect(writes.size).toBe(3);
    expect([...writes.values()][2]).toMatchObject({
      eventType: 'outcome.reverted',
      payload: { landedSha: merge, revertingSha: revertedAgain, supersedes: second.id },
    });
  } finally {
    await rm(local, { recursive: true, force: true });
  }
});

it('records a re-apply of a recorded revert without proving coverage again', async () => {
  const local = await checkoutAt(undone);
  try {
    const { events, pushes, run, writes } = fixture(true, local);
    pushes.length = 0;
    await run();
    const before = writes.size;
    expect([...writes.values()].some((w) => w.eventType === 'outcome.reverted')).toBe(true);
    // The first event was written only after coverage passed. A later sweep that can no
    // longer prove it (the task commit is gone after a squash) must still see the re-apply.
    for (const event of events)
      Object.assign(event, {
        changedPaths: ['absent'],
        compareTip: true,
        commitSha: 'f'.repeat(40),
      });
    execFileSync('git', ['update-ref', 'refs/remotes/origin/trunk', reapplied], { cwd: local });
    await run();
    await run();
    expect(writes.size).toBeGreaterThan(before);
    expect([...writes.values()].at(-1)).toMatchObject({
      eventType: 'outcome.reapplied',
      payload: { landedSha: merge, reapplyingSha: reapplied },
    });
  } finally {
    await rm(local, { recursive: true, force: true });
  }
});

it.each([
  ['indent', 0],
  ['dedent', 1],
] as const)('compares whitespace verbatim for a later %s', async (tip, count) => {
  const local = await checkoutAt(tip);
  try {
    const { events, pushes, run, writes } = fixture(true, local);
    pushes.length = 0;
    events.length = 1;
    Object.assign(events[0]!, { changedPaths: ['base'], payload: { landedSha: indented } });
    await run();
    expect(writes.size).toBe(count);
  } finally {
    await rm(local, { recursive: true, force: true });
  }
});

it('shares a sweep between repositories and resumes an unfinished history on the next sweep', async () => {
  const local = await checkoutAt(undone);
  try {
    const { events, pushes, writes, run } = fixture();
    events.length = 1;
    pushes.length = 1;
    pushes[0]!.repositoryId = 'second';
    pushes[0]!.storagePath = local;
    await run(5, 2);
    expect([...writes.values()].map((row) => row.taskId)).toEqual(['push']);
    await run(5, 2);
    expect([...writes.values()].map((row) => row.taskId)).toEqual(['push', 'pr']);
  } finally {
    await rm(local, { recursive: true, force: true });
  }
});

it('spends no history slots when the recorded revert is still the branch tip', async () => {
  const { events, pushes, run, writes } = fixture();
  events.length = 0;
  pushes.length = 1;
  await run();
  expect(writes.size).toBe(1);
  const calls = vi.spyOn(gitExec, 'gitRun');
  await run();
  expect(
    calls.mock.calls.some(([, argv]) => argv.includes('rev-list') || argv.includes('diff-tree')),
  ).toBe(false);
});

it('orders the revert by ancestry even when it predates the forge observation', async () => {
  const { events, pushes, run, writes } = fixture();
  events.length = 1;
  events[0]!.createdAt = time(2.5);
  pushes.length = 0;
  await run();
  expect([...writes.values()]).toMatchObject([
    { createdAt: time(2), payload: { revertingSha: reverted } },
  ]);
});

it('starts each complete sweep at the next repository', async () => {
  const { events, pushes, run } = fixture();
  pushes.length = 0;
  const ids = ['a', 'b', 'c'];
  const task = events[0]!;
  events.length = 0;
  for (const id of ids) events.push({ ...task, repositoryId: id, storagePath: id });
  const open = vi.spyOn(fsSafe, 'openDirNoFollow').mockRejectedValue(new Error('unavailable'));
  for (const id of ids) {
    open.mockClear();
    await run();
    expect(open).toHaveBeenCalledTimes(3);
    expect(open.mock.calls[0]?.[0]).toBe(id);
  }
});

it('resumes at the third repository when the first two exhaust the budget', async () => {
  const third = await checkoutAt(undone);
  try {
    const { events, pushes, run } = fixture();
    events.length = 0;
    pushes.length = 1;
    pushes.push({ ...pushes[0]!, repositoryId: 'second', taskId: 'second' });
    pushes.push({ ...pushes[0]!, repositoryId: 'third', taskId: 'third', storagePath: third });
    const open = vi.spyOn(fsSafe, 'openDirNoFollow');
    await run(5, 2);
    expect(open).toHaveBeenCalledTimes(2);
    open.mockClear();
    await run(5, 2);
    expect(open.mock.calls[0]?.[0]).toBe(third);
  } finally {
    await rm(third, { recursive: true, force: true });
  }
});

it('rotates repositories under one global slot even when the first still has work', async () => {
  const local = await checkoutAt(undone);
  try {
    const { events, pushes, writes, run } = fixture();
    events.length = 1;
    pushes.push({ ...pushes[0]!, repositoryId: 'second', taskId: 'next', storagePath: local });
    await run(5, 1);
    expect([...writes.values()].map((row) => row.taskId)).toEqual(['push']);
    await run(5, 1);
    expect([...writes.values()].map((row) => row.taskId)).toEqual(['push', 'next']);
  } finally {
    await rm(local, { recursive: true, force: true });
  }
});

it('reports a clean inverse above a patch larger than the read budget', async () => {
  const local = await checkoutAt(reverted);
  try {
    const { db, events, pushes, writes } = fixture(true, local);
    events.length = 1;
    pushes.length = 0;
    const calls = vi.spyOn(gitExec, 'gitRun');
    await sweepReverts(db, time(3), REVERT_LIMITS, {
      maxBuffer: 1024,
      timeout: 5000,
      sweepMs: 60_000,
    });
    expect([...writes.values()]).toMatchObject([{ payload: { revertingSha: reverted } }]);
    expect(
      calls.mock.calls.some(([, argv]) => argv.includes('diff-tree') && argv.includes(pushed)),
    ).toBe(false);
  } finally {
    await rm(local, { recursive: true, force: true });
  }
});

it('withholds an inverse when a subsequent patch cannot be read', async () => {
  const { events, pushes, run, writes } = fixture();
  events.length = 1;
  pushes.length = 0;
  const original = gitExec.gitRun;
  vi.spyOn(gitExec, 'gitRun').mockImplementation(async (...args) => {
    const [, argv] = args;
    if (argv.includes('diff-tree') && argv.includes(undone))
      return { code: 124, stdout: '', stderr: '' };
    return original(...args);
  });
  await run();
  expect(writes.size).toBe(0);
});

it('resolves supersession for this task independently of the landing window', async () => {
  fixture();
  const queries: Array<{ sql: string; params: unknown[] }> = [];
  const db = drizzle(async (sql, params) => {
    queries.push({ sql, params });
    if (queries.length === 1)
      return {
        rows: [
          [
            'pr',
            null,
            'repo',
            root,
            null,
            'trunk',
            null,
            false,
            'outcome.merged',
            { landedSha: merge },
            '2026-12-01 00:00:00',
          ],
        ],
      };
    if (queries.length === 3)
      return {
        rows: [['event', 'pr', 'outcome.reverted', { landedSha: merge, revertingSha: undone }]],
      };
    return { rows: [] };
  });
  await sweepReverts(db as unknown as Database, time(3));
  expect(queries).toHaveLength(3);
  const { sql, params } = queries[2]!;
  expect(params).toEqual(expect.arrayContaining(['pr', 'outcome.reverted', 'outcome.reapplied']));
  expect(sql).toContain('not exists');
  expect(sql).toContain('successor.task_id = "task_events"."task_id"');
  expect(sql).toContain(`successor.payload->>'supersedes' = "task_events"."id"::text`);
  expect(sql).not.toContain('created_at');
});

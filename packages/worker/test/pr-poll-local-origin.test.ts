import type { SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { randomBytes } from 'node:crypto';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { CONFIG_KEYS, configService, secretsService } from '@haive/shared';
import { runPrPollTick } from '../src/queues/pr-poll-queue.js';
const h = vi.hoisted(() => ({ resolve: vi.fn(), state: vi.fn(), info: vi.fn() }));
vi.mock('@haive/shared', async (original) => {
  const actual = await original<typeof import('@haive/shared')>();
  const child = actual.logger.child({});
  child.info = h.info;
  return { ...actual, logger: { ...actual.logger, child: () => child } };
});
vi.mock('../src/forge/index.js', async (original) => ({
  ...(await original<typeof import('../src/forge/index.js')>()),
  resolveForgeContext: h.resolve,
  resolveForgeProvider: () => ({ getPullRequestState: h.state }),
}));
afterEach(() => vi.restoreAllMocks());
beforeEach(() => {
  h.resolve.mockReset();
  h.state.mockReset();
  h.info.mockClear();
});
function fixture(
  opts: {
    prRemoteUrl?: string | null;
    repoRemote?: string | null;
    matchingStep?: boolean;
    resetStep?: boolean;
    movedOn?: boolean;
    prUrl?: string | null;
    auto?: boolean;
    outcomes?: boolean;
  } = {},
) {
  vi.spyOn(configService, 'getBoolean').mockResolvedValue(true);
  vi.spyOn(configService, 'getFresh').mockImplementation(async (key) =>
    key === CONFIG_KEYS.TASK_OUTCOMES_ENABLED && opts.outcomes ? 'true' : null,
  );
  h.resolve.mockResolvedValue({ provider: 'github', host: 'github.com' });
  h.state.mockResolvedValue({ state: 'open' });
  const predicates: SQL[] = [];
  const writes: Record<string, unknown>[] = [];
  const events: Record<string, unknown>[] = [];
  let committed = false;
  const remoteUrl = 'https://github.com/acme/app.git';
  const db = {
    transaction: async (run: (tx: unknown) => Promise<unknown>) => {
      committed = false;
      const result = await run(db);
      committed = true;
      return result;
    },
    insert: () => ({
      values: (event: Record<string, unknown>) => {
        expect(committed).toBe(false);
        if (!event.id) events.push(event);
        return {
          onConflictDoNothing: async () => {
            if (!events.some((row) => row.id === event.id)) events.push(event);
          },
        };
      },
    }),
    query: {
      taskClaims: { findFirst: async () => ({ claimedAt: '2026-01-01 00:00:00.123456' }) },
      tasks: {
        findMany: async () => [
          {
            id: 'task',
            userId: 'user',
            repositoryId: 'repo',
            prNumber: '7',
            prCredentialId: 'cred',
            prState: 'open',
            prFinalizeMode: opts.auto ? 'auto' : 'manual',
            prUrl: opts.prUrl === undefined ? 'https://github.com/acme/app/pull/7' : opts.prUrl,
            prRemoteUrl: opts.prRemoteUrl ?? null,
          },
        ],
      },
      repositories: {
        findFirst: vi.fn(async () => ({
          source: 'local_path',
          remoteUrl: opts.repoRemote ?? null,
        })),
      },
      taskSteps: {
        findFirst: vi.fn(async () =>
          opts.resetStep
            ? undefined
            : {
                detectOutput: { originUrl: remoteUrl },
                output: {
                  action: 'create_pr',
                  prUrl:
                    opts.matchingStep === false
                      ? 'https://github.com/acme/other/pull/7'
                      : 'https://github.com/acme/app/pull/7',
                },
              },
        ),
      },
    },
    update: () => ({
      set: (values: Record<string, unknown>) => ({
        where: (where: SQL) => {
          predicates.push(where);
          writes.push(values);
          return Object.assign(Promise.resolve(), {
            returning: async () => (opts.movedOn ? [] : [{ id: 'task' }]),
          });
        },
      }),
    }),
  };
  return { db, writes, events, predicates, remoteUrl, committed: () => committed };
}
it('polls and stamps the origin used to open a local_path PR when remote_url is NULL', async () => {
  const { db, writes, remoteUrl } = fixture();
  await runPrPollTick(db as never);
  expect(h.resolve).toHaveBeenCalledWith(expect.objectContaining({ remoteUrl }));
  expect(h.state).toHaveBeenCalled();
  expect(writes[0]?.prPollError).toBeNull();
  expect(writes[0]?.prRemoteUrl).toBe(remoteUrl);
});
it('keeps a recorded PR origin after the repository is relinked and step output reset', async () => {
  const recorded = 'https://github.com/original/app.git';
  const { db } = fixture({
    prRemoteUrl: recorded,
    repoRemote: 'https://github.com/new/app.git',
    resetStep: true,
  });
  await runPrPollTick(db as never);
  expect(h.resolve).toHaveBeenCalledWith(expect.objectContaining({ remoteUrl: recorded }));
  expect(db.query.taskSteps.findFirst).not.toHaveBeenCalled();
  expect(db.query.repositories.findFirst).not.toHaveBeenCalled();
});
it('uses the matching legacy PR step before a relinked repository address', async () => {
  const { db, remoteUrl } = fixture({ repoRemote: 'https://github.com/new/app.git' });
  await runPrPollTick(db as never);
  expect(h.resolve).toHaveBeenCalledWith(expect.objectContaining({ remoteUrl }));
});
it('does not borrow another PR origin from step output', async () => {
  const { db, writes } = fixture({ matchingStep: false });
  await runPrPollTick(db as never);
  expect(h.resolve).not.toHaveBeenCalled();
  expect(writes[0]?.prPollError).toMatch(/no remote URL/);
});
it('retains repository fallback for older PRs without usable step output', async () => {
  const remote = 'https://github.com/legacy/app.git';
  const { db } = fixture({ resetStep: true, repoRemote: remote });
  await runPrPollTick(db as never);
  expect(h.resolve).toHaveBeenCalledWith(expect.objectContaining({ remoteUrl: remote }));
});
it('records a legacy lookup failure instead of silently dropping the poll', async () => {
  const { db, writes } = fixture();
  db.query.taskSteps.findFirst.mockRejectedValueOnce(new Error('lookup unavailable'));
  await runPrPollTick(db as never);
  expect(writes[0]?.prPollError).toBe('lookup unavailable');
  expect(h.state).not.toHaveBeenCalled();
});

it('preserves an explicit default port while sanitizing a legacy polling stamp', async () => {
  const { db, writes } = fixture({
    prRemoteUrl:
      'https://fixture-user:fixture-password@github.com:443/acme/app.git?fixture-query#fixture-fragment',
  });
  await runPrPollTick(db as never);
  expect(h.resolve).toHaveBeenCalledWith(
    expect.objectContaining({ remoteUrl: 'https://github.com:443/acme/app.git' }),
  );
  expect(writes[0]?.prRemoteUrl === 'https://github.com:443/acme/app.git').toBe(true);
  expect(JSON.stringify(writes).includes('fixture-password')).toBe(false);
});

it('commits the tenure-bound merged observation with PR state before manual finalization', async () => {
  const { db, writes, events, committed } = fixture({
    prRemoteUrl: 'https://github.com/acme/app.git',
    resetStep: true,
  });
  h.state.mockResolvedValue({
    state: 'merged',
    mergedAt: new Date('2026-01-02T00:00:00Z'),
    mergeCommit: 'a'.repeat(40),
  });
  await runPrPollTick(db as never);
  expect(writes[0]).toMatchObject({ prState: 'merged' });
  expect(events).toMatchObject([
    {
      eventType: 'task.pr_merged',
      payload: {
        version: 1,
        prUrl: 'https://github.com/acme/app/pull/7',
        claimTenure: '2026-01-01 00:00:00.123456',
        mergeCommit: 'a'.repeat(40),
      },
    },
  ]);
  expect(committed()).toBe(true);
});
it('closed unmerged PR records no landing fact', async () => {
  const { db, writes, events } = fixture({ prRemoteUrl: 'https://github.com/acme/app.git' });
  h.state.mockResolvedValue({ state: 'closed', mergedAt: null });
  await runPrPollTick(db as never);
  expect(writes[0]).toMatchObject({ prState: 'closed' });
  expect(events).toEqual([]);
});

it('a moved-on row records no merged event, merged log or PR-wait advance', async () => {
  const { db, events } = fixture({
    prRemoteUrl: 'https://github.com/acme/app.git',
    resetStep: true,
    movedOn: true,
    auto: true,
  });
  h.state.mockResolvedValue({ state: 'merged' });
  await runPrPollTick(db as never);
  expect(events).toEqual([]);
  expect(h.info.mock.calls.some((args) => args[1] === 'pull request merged')).toBe(false);
  expect(db.query.taskSteps.findFirst).not.toHaveBeenCalled();
});
it('a PR without its URL records no merged event or advance', async () => {
  const { db, events } = fixture({
    prRemoteUrl: 'https://github.com/acme/app.git',
    resetStep: true,
    prUrl: null,
    auto: true,
  });
  h.state.mockResolvedValue({ state: 'merged' });
  await runPrPollTick(db as never);
  expect(events).toEqual([]);
  expect(h.info.mock.calls.some((args) => args[1] === 'pull request merged')).toBe(false);
  expect(db.query.taskSteps.findFirst).not.toHaveBeenCalled();
});

it.each([
  { source: 'stamp', port: '', separator: '?' },
  { source: 'repository', port: '', separator: '?' },
  { source: 'approval', port: '', separator: '?' },
  { source: 'stamp', port: ':' + randomBytes(2).readUInt16BE(), separator: '?' },
  { source: 'repository', port: ':', separator: '#' },
])(
  'keeps a withheld $source private across polls, case %#',
  async ({ source, port, separator }) => {
    vi.spyOn(secretsService, 'getMasterKek').mockResolvedValue(randomBytes(32).toString('hex'));
    const prefix = 'x' + randomBytes(8).toString('hex');
    const binding = `https://${prefix}${port ? '.test' + port : ''}/acme/app`;
    const raw = `${binding}${separator}${randomBytes(8).toString('hex')}@example.test`;
    const { db, writes } = fixture({
      prRemoteUrl: source === 'stamp' ? raw : null,
      repoRemote: source === 'repository' ? raw : null,
      resetStep: source !== 'approval',
    });
    if (source === 'approval') {
      const step = await db.query.taskSteps.findFirst();
      Object.assign(step!.detectOutput, { originUrl: binding, originWithheld: true });
      db.query.taskSteps.findFirst.mockResolvedValue(step);
    }
    await runPrPollTick(db as never);
    const stored = writes[0]?.prRemoteUrl;
    expect(typeof stored).toBe('string');
    expect(JSON.stringify(writes).includes(prefix)).toBe(false);
    const next = fixture({
      prRemoteUrl: stored as string,
      repoRemote: 'https://other.test/new/repo',
    });
    await runPrPollTick(next.db as never);
    expect(h.resolve.mock.calls.map(([args]) => args.remoteUrl === binding)).toEqual([true, true]);
    expect(JSON.stringify(next.writes).includes(prefix)).toBe(false);
  },
);

it.each(['merged', 'closed'])(
  'records the %s outcome once across a replay of the PR observation',
  async (state) => {
    const { db, events, writes } = fixture({ outcomes: true });
    const sha = 'a'.repeat(40);
    const mergedAt = new Date('2026-01-02T00:00:00Z');
    h.state.mockResolvedValue({ state, mergedAt, mergeCommit: sha });
    await runPrPollTick(db as never);
    await runPrPollTick(db as never);
    const outcomes = events.filter((row) => String(row.eventType).startsWith('outcome.'));
    expect(outcomes).toEqual([
      {
        id: expect.stringMatching(/^[0-9a-f-]{36}$/),
        taskId: 'task',
        eventType: state === 'merged' ? 'outcome.merged' : 'outcome.closed_unmerged',
        createdAt: state === 'merged' ? mergedAt : expect.any(Date),
        payload: { version: 1, prNumber: '7', landedSha: state === 'merged' ? sha : null },
      },
    ]);
    expect(writes.every((row) => row.prState === state)).toBe(true);
    expect(h.state).toHaveBeenCalledTimes(2);
    expect(h.info).toHaveBeenCalledWith(
      { taskId: 'task', prUrl: 'https://github.com/acme/app/pull/7' },
      state === 'merged' ? 'pull request merged' : 'pull request closed without merging',
    );
  },
);

it.each(['merged', 'closed'])(
  'ignores a stale %s observation after the task moved on',
  async (state) => {
    const { db, events } = fixture({ outcomes: true, movedOn: true });
    h.state.mockResolvedValue({ state });
    await runPrPollTick(db as never);
    expect(events).toEqual([]);
  },
);

it('still records a merge when the forge has no commit or timestamp', async () => {
  const { db, events } = fixture({ outcomes: true });
  h.state.mockResolvedValue({ state: 'merged', mergedAt: null });
  await runPrPollTick(db as never);
  expect(events).toContainEqual(
    expect.objectContaining({
      eventType: 'outcome.merged',
      createdAt: expect.any(Date),
      payload: { version: 1, prNumber: '7', landedSha: null },
    }),
  );
});

it.each(['merged', 'closed'])(
  'only writes a %s observation for the PR number and state it read',
  async (state) => {
    const { db, predicates } = fixture({ outcomes: true });
    h.state.mockResolvedValue({ state });
    await runPrPollTick(db as never);
    const { sql, params } = new PgDialect().sqlToQuery(predicates[0]!);
    expect(sql).toContain('"pr_number" = $3');
    expect(sql).toContain('"pr_state" = $5');
    expect(params).toEqual([
      'task',
      'waiting_pr',
      '7',
      'https://github.com/acme/app/pull/7',
      'open',
    ]);
  },
);

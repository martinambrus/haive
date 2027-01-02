import { afterEach, expect, it, vi } from 'vitest';
import type { Database } from '@haive/database';
import { configService } from '@haive/shared';
import { executePreparedInvocation } from '../src/queues/cli-exec/invocation-kernel.js';
import { readClaimContext } from '@haive/shared/task-claims';
import {
  claimDelivery,
  currentNotice,
  peekClaimInbox,
  promptReceipt,
  reconcileInbox,
  reserveClaimNotices,
  StaleClaimPrompt,
} from '../src/step-engine/claim-inbox.js';

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

function fixture() {
  const owner = { userId: 'user', repositoryId: 'repo' };
  const row = {
    sender: { ...owner, id: 'source' },
    receiver: { ...owner, id: 'task', epoch: 1, status: 'running', type: 'workflow' },
    claim: {
      repositoryId: 'repo',
      claimedAt: 'tenure',
      expected: ['a'],
      actual: [],
      ids: ['blue'],
    },
    event: {
      id: 'event',
      kind: 'announce',
      announceKind: 'rename',
      repositoryId: 'repo',
      sourceTaskId: 'source',
      sourceUserId: 'user',
      summary: 'PRIVATE',
      summaryScrubbedAt: null,
      data: { componentIds: ['red'], components: ['Orders'] },
    },
    delivery: {
      eventId: 'event',
      receiverTaskId: 'task',
      receiverClaimedAt: 'tenure',
      state: 'prompt_reserved',
      sameOwnerAtSend: true,
      matchedPaths: ['a', 'b'],
      componentNames: ['Orders'],
      promptInvocationId: 'inv',
      replayedAt: null as string | null,
    },
    run: {
      id: 'inv',
      startedAt: null as Date | null,
      endedAt: null as Date | null,
      supersededAt: null as Date | null,
      context: { launching: false },
    },
  };
  const writes: Record<string, unknown>[] = [];
  const query = {
    from: () => query,
    innerJoin: () => query,
    leftJoin: () => query,
    where: () => query,
    orderBy: () => query,
    limit: vi.fn(async () => [row]),
  };
  const db = {
    execute: async () => {},
    select: () => query,
    update: () => ({
      set: (write: Record<string, unknown>) => ({
        where: () => {
          writes.push(write);
          return { returning: async () => [{ id: 'inv' }] };
        },
      }),
    }),
    transaction: (fn: (tx: unknown) => unknown) => fn(db),
  } as unknown as Database;
  const project = () => currentNotice(row as unknown as Parameters<typeof currentNotice>[0]);
  const notice = project();
  if (typeof notice === 'string') throw new Error('fixture has no notice');
  const claimContext = promptReceipt([notice], 'user', 1, 0);
  const run = { id: 'inv', taskId: 'task', taskStepId: 'step', claimContext };
  const gate = vi.spyOn(configService, 'getFresh').mockResolvedValue('true');
  return { db, row, project, notice, run, writes, gate, limit: query.limit };
}

it('rechecks the original owner, exact matched subjects and component ids', () => {
  const { row, notice, project } = fixture();
  expect(notice.text).toContain('PRIVATE');
  expect(notice.text).not.toContain('Orders');
  expect(notice.text).not.toContain('"b"');
  row.sender.userId = 'new';
  expect(project()).toMatchObject({ text: expect.not.stringContaining('PRIVATE') });
  row.claim.expected = [];
  expect(project()).toBe('no_match');
  row.claim.ids = ['red'];
  expect(project()).toMatchObject({ text: expect.stringContaining('Orders') });
});

it('matches a title shared by two announced components only while every id with it is claimed', () => {
  const { row, project } = fixture();
  // A delivery stores names only, so it cannot say which of two equal titles matched.
  row.event.data = { componentIds: ['red', 'green'], components: ['Orders', 'Orders'] };
  row.claim.expected = [];
  row.claim.ids = ['green'];
  expect(project()).toBe('no_match');
  row.claim.ids = ['red', 'green'];
  expect(project()).toMatchObject({ text: expect.stringContaining('Orders') });
});

it.each(['owner', 'disabled', 'outage', 'scope', 'tenure', 'epoch'])(
  'rejects a stale receipt at launch after %s changes',
  async (reason) => {
    const { db, row, run, writes, gate } = fixture();
    const hooks = claimDelivery(db, run)!;
    expect(readClaimContext(run.claimContext)).toBeNull();
    expect(await hooks.valid()).toBe(true);
    if (reason === 'owner') row.sender.userId = 'other';
    if (reason === 'disabled') gate.mockResolvedValue('false');
    if (reason === 'outage') gate.mockRejectedValue(new Error('offline'));
    if (reason === 'scope') row.claim.expected = [];
    if (reason === 'tenure') row.claim.claimedAt = 'later';
    if (reason === 'epoch') row.receiver.epoch++;
    await expect(hooks.beforePromptStart()).rejects.toThrow(StaleClaimPrompt);
    expect(writes).toEqual([]);
    expect(gate).toHaveBeenCalledTimes(4);
  },
);

it('records once on input, never on a start or a peek', async () => {
  const { db, run, writes } = fixture();
  const hooks = claimDelivery(db, run)!;
  expect(await peekClaimInbox(db, 'task')).toEqual([]);
  await hooks.beforePromptStart();
  expect(writes).toHaveLength(1);
  expect(writes[0]).not.toHaveProperty('state');
  hooks.promptHandoff('stdin-written');
  hooks.promptHandoff('completed');
  await hooks.flush();
  expect(writes.filter((w) => w.state === 'prompted')).toEqual([
    expect.objectContaining({ promptedAt: expect.anything(), settledAt: expect.anything() }),
  ]);
});

it('marks a stdin notice prompted while the provider is still running', async () => {
  const { db, run, writes } = fixture();
  const hooks = claimDelivery(db, run)!;
  await executePreparedInvocation({
    ...hooks,
    spec: {
      command: 'claude',
      args: [],
      env: {},
      stdinPrompt: 'prompt',
      outputFormat: 'claude-stream-json',
    },
    limits: {},
    sinks: { chunk: async () => {} },
    runtime: {
      image: null,
      workdir: '/fixture',
      mountRoot: '/fixture',
      secrets: {},
      mcpExtraArgs: [],
      validate: async (spec, image) => ({ spec, image }),
      materializeEnvironment: async () => ({}),
      config: { promptCaching1h: async () => false },
      input: {},
      spawner: async (_, opts) => {
        await opts.beforePromptStart!();
        opts.onLifecycle!({ type: 'stdin-written' });
        expect(writes.some((w) => w.state === 'prompted')).toBe(false);
        const stdout =
          '{"type":"assistant","message":{"model":"served","content":[{"type":"text","text":"answer"}]}}\n';
        opts.onStdoutChunk!(stdout);
        await hooks.flush();
        expect(writes.filter((w) => w.state === 'prompted')).toHaveLength(1);
        return { stdout, stderr: '', exitCode: 1, timedOut: false, durationMs: 1 };
      },
    },
  });
});

it('bounds teardown when evidence storage stalls', async () => {
  vi.useFakeTimers();
  const { db, run } = fixture();
  vi.spyOn(db, 'transaction').mockReturnValue(new Promise(() => {}));
  const hooks = claimDelivery(db, run, 10)!;
  hooks.promptHandoff('provider-response');
  const done = vi.fn();
  const flush = hooks.flush().then(done);
  await vi.advanceTimersByTimeAsync(9);
  expect(done).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  await flush;
});

it.each(['Stop', 'Retry', 'preparation failure'])(
  'returns a reservation after %s without spending a replay',
  async (reason) => {
    const { db, row, writes } = fixture();
    if (reason === 'preparation failure') {
      row.run.startedAt = new Date();
      row.run.endedAt = new Date();
    } else row.run.supersededAt = new Date();
    expect(await reconcileInbox(db, true, 'task')).toHaveLength(1);
    expect(writes[0]).toMatchObject({ state: 'prompt_pending', reason: 'superseded' });
    expect(writes[0]).not.toHaveProperty('replayedAt');
  },
);

it('drains a confirmed disable even if a prompt is still queued', async () => {
  const { db, writes } = fixture();
  await reconcileInbox(db, false, undefined, 2);
  expect(writes[0]).toMatchObject({
    state: 'disabled',
    reason: 'disabled',
    settledAt: expect.anything(),
  });
});

it('repairs the publication gap, preserves a parked task, and closes only a replaced tenure or ended task', async () => {
  const { db, row, writes, limit } = fixture();
  row.delivery.state = 'pending';
  row.receiver.status = 'waiting_user';
  await reconcileInbox(db, true, undefined, 2);
  expect(limit).toHaveBeenCalledWith(2);
  expect(writes[0]).toMatchObject({ state: 'prompt_pending', reason: 'no_target' });
  row.delivery.state = 'prompt_pending';
  await reconcileInbox(db, true);
  expect(writes[1]).not.toHaveProperty('state');
  row.claim.claimedAt = 'later';
  await reconcileInbox(db, true);
  expect(writes[2]).toMatchObject({ state: 'undelivered', reason: 'tenure_changed' });
  row.receiver.status = 'completed';
  await reconcileInbox(db, true);
  expect(writes[3]).toMatchObject({ state: 'undelivered', reason: 'receiver_ended' });
});

it('rotates a live reservation and spends a single replay on ambiguous death', async () => {
  const { db, row, writes } = fixture();
  vi.useFakeTimers();
  row.run.startedAt = new Date();
  row.run.context.launching = true;
  await vi.advanceTimersByTimeAsync(60_000);
  await reconcileInbox(db, true);
  expect(writes[0]).not.toHaveProperty('state');
  row.run.endedAt = new Date();
  await reconcileInbox(db, true);
  expect(writes[1]).toMatchObject({
    state: 'prompt_pending',
    reason: 'no_evidence',
    replayedAt: expect.anything(),
  });
  row.delivery.replayedAt = new Date().toISOString();
  await reconcileInbox(db, true);
  expect(writes[2]).toMatchObject({
    state: 'uncertain',
    reason: 'uncertain',
    settledAt: expect.anything(),
  });
});

it('skips all inbox queries when announcements are off', async () => {
  const { db, gate } = fixture();
  gate.mockResolvedValue('false');
  const select = vi.spyOn(db, 'select');
  const update = vi.spyOn(db, 'update');
  expect(await peekClaimInbox(db, 'task')).toEqual([]);
  expect(select).not.toHaveBeenCalled();
  expect(update).not.toHaveBeenCalled();
});

it.each([false, true])(
  'retries a failed handoff once during flush (persistent failure: %s)',
  async (persistent) => {
    const { db, run, writes } = fixture();
    const tx = vi.spyOn(db, 'transaction').mockRejectedValueOnce(new Error('unavailable'));
    if (persistent) tx.mockRejectedValue(new Error('unavailable'));
    const hooks = claimDelivery(db, run)!;
    hooks.promptHandoff('provider-response');
    await hooks.flush();
    await hooks.flush();
    expect(tx).toHaveBeenCalledTimes(2);
    expect(writes.filter((w) => w.state === 'prompted')).toHaveLength(persistent ? 0 : 1);
  },
);

it.each([false, true])(
  'retries a failed refusal once during flush (persistent failure: %s)',
  async (persistent) => {
    const { db, run, writes } = fixture();
    const update = db.update.bind(db);
    const failing = () =>
      ({
        set: () => ({ where: () => Promise.reject(new Error('unavailable')) }),
      }) as unknown as ReturnType<Database['update']>;
    const spy = vi.spyOn(db, 'update').mockImplementationOnce(failing);
    if (persistent) spy.mockImplementation(failing);
    else spy.mockImplementation(update);
    const hooks = claimDelivery(db, run)!;
    hooks.promptNotSent();
    await hooks.flush();
    await hooks.flush();
    expect(spy).toHaveBeenCalledTimes(2);
    expect(writes).toHaveLength(persistent ? 0 : 1);
  },
);

it('clears recovery reasons on reservation and handoff', async () => {
  const { db, run, notice, writes } = fixture();
  await db.transaction((tx) => reserveClaimNotices(tx, run, [notice]));
  const hooks = claimDelivery(db, run)!;
  hooks.promptHandoff('provider-response');
  await hooks.flush();
  expect(writes.filter((w) => w.state)).toMatchObject([
    { state: 'prompt_reserved', reason: null },
    { state: 'prompted', reason: null },
  ]);
});

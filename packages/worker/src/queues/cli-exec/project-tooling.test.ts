import { randomBytes, randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { schema } from '@haive/database';
import { createFakeDb } from '@haive/database/testing';
import { configService } from '@haive/shared';
import { buildClaudeSettingsJson } from '@haive/shared';
import { replayProjectTooling, type ToolingPolicyPayload } from './project-tooling.js';
vi.mock('./_shared.js', () => ({ log: { warn: vi.fn() } }));
import { log } from './_shared.js';
let root: string;
let taskId: string;
let probe: Parameters<typeof replayProjectTooling>[2];
let fake: ReturnType<typeof createFakeDb>;
beforeEach(async () => {
  vi.clearAllMocks();
  root = await mkdtemp(join(tmpdir(), 'policy-events-'));
  await mkdir(join(root, '.claude'));
  taskId = randomUUID();
  const userId = randomUUID(),
    repositoryId = randomUUID();
  fake = createFakeDb(
    { tasks: schema.tasks, repositories: schema.repositories, taskEvents: schema.taskEvents },
    { rowLocks: true },
  );
  fake.insert(schema.tasks, { id: taskId, userId, repositoryId, title: 'test', type: 'workflow' });
  fake.insert(schema.repositories, { id: repositoryId, userId, name: 'test', status: 'ready' });
  probe = {
    task: { userId, repositoryId },
    root: { anchor: root, rel: '' },
    cwdRel: '.',
    files: [{}],
  } as never;
  vi.spyOn(configService, 'getEncryptionKey').mockResolvedValue(randomBytes(32).toString('hex'));
});
afterEach(async () => {
  vi.restoreAllMocks();
  await rm(root, { recursive: true, force: true });
});
const run = () => replayProjectTooling(() => fake.db as never, taskId, probe, 'claude');
it.each([buildClaudeSettingsJson(), '{}', '{"model":"inactive"}', '{"env":{"PATH":"inactive"}}'])(
  'emits no event for an empty restorable projection: %s',
  async (source) => {
    await writeFile(join(root, '.claude/settings.json'), source);
    await run();
    expect(fake.rows(schema.taskEvents)).toHaveLength(0);
  },
);
it('suppresses an identical consecutive event but emits every A-B-A transition', async () => {
  const file = join(root, '.claude/settings.json');
  await writeFile(file, '{"env":{"EXAMPLE":"eligible"}}');
  await run();
  await run();
  expect(fake.rows(schema.taskEvents)).toHaveLength(1);
  await writeFile(file, '{ "env":{"EXAMPLE":"eligible"}}');
  await run();
  expect(fake.rows(schema.taskEvents)).toHaveLength(2);
  await writeFile(file, '{"env":{"EXAMPLE":"eligible"}}');
  await run();
  expect(fake.rows(schema.taskEvents)).toHaveLength(3);
  const payloads = fake.rows(schema.taskEvents).map((e) => e.payload as Record<string, unknown>);
  expect(payloads[0]!.fingerprint).toBe(payloads[2]!.fingerprint);
  expect(payloads[0]!.fingerprint).not.toBe(payloads[1]!.fingerprint);
});
it('keeps internal failures protected and logs only their class', async () => {
  const message = randomBytes(24).toString('hex');
  await writeFile(join(root, '.claude/settings.json'), '{"env":{"EXAMPLE":"eligible"}}');
  vi.spyOn(fake.db.query.repositories!, 'findFirst').mockRejectedValue(new TypeError(message));
  expect(await run()).toEqual({});
  expect(fake.rows(schema.taskEvents)[0]?.payload).toMatchObject({
    state: 'unavailable',
    reason: 'internal',
  });
  expect(log.warn).toHaveBeenCalledWith(
    { errorClass: 'TypeError' },
    'Repository tooling replay unavailable',
  );
  expect(JSON.stringify(vi.mocked(log.warn).mock.calls)).not.toContain(message);
});

it('emits different unavailable reasons and suppresses only the identical consecutive reason', async () => {
  const file = join(root, '.claude/settings.json');
  await writeFile(file, 'invalid JSON');
  await run();
  await writeFile(file, '{"env":{"EXAMPLE":"eligible"}}');
  vi.mocked(configService.getEncryptionKey).mockRejectedValue(
    new Error(randomBytes(12).toString('hex')),
  );
  await run();
  await run();
  expect(fake.rows(schema.taskEvents).map((e) => e.payload)).toMatchObject([
    { state: 'unavailable', reason: 'capture', fingerprint: null },
    { state: 'unavailable', reason: 'key', fingerprint: null },
  ]);
});

it('compares only the latest policy event for the same task, family and cwd', async () => {
  const reads = vi.spyOn(fake.db.query.taskEvents!, 'findMany');
  await writeFile(join(root, '.claude/settings.json'), '{"env":{"EXAMPLE":"eligible"}}');
  await run();
  const payload = fake.rows(schema.taskEvents)[0]!.payload as Record<string, unknown>;
  for (const [otherTask, eventType, extra] of [
    [taskId, 'repository.tooling_policy', { family: 'gemini' }],
    [taskId, 'repository.tooling_policy', { cwdRel: 'nested' }],
    [randomUUID(), 'repository.tooling_policy', {}],
    [taskId, 'unrelated', {}],
  ] as const) {
    fake.insert(schema.taskEvents, {
      taskId: otherTask,
      eventType,
      payload: { ...payload, ...extra, state: 'changed' },
    });
  }
  await run();
  expect(fake.rows(schema.taskEvents)).toHaveLength(5);
  expect(reads).toHaveBeenLastCalledWith(expect.objectContaining({ limit: 1 }));
});

it('orders matching events by newest timestamp then highest id before limiting', async () => {
  await writeFile(join(root, '.claude/settings.json'), '{"env":{"EXAMPLE":"eligible"}}');
  await run();
  const payload = fake.rows(schema.taskEvents)[0]!.payload as ToolingPolicyPayload;
  for (const [id, createdAt, state] of [
    ['00000000-0000-4000-8000-000000000002', '2100-01-01', payload.state],
    ['00000000-0000-4000-8000-000000000001', '2100-01-01', 'changed'],
    ['ffffffff-ffff-4fff-8fff-ffffffffffff', '2099-01-01', 'changed'],
  ] as const)
    fake.insert(schema.taskEvents, {
      id,
      taskId,
      eventType: 'repository.tooling_policy',
      createdAt: new Date(createdAt),
      payload: { ...payload, state },
    });
  await run();
  expect(fake.rows(schema.taskEvents)).toHaveLength(4);
});

it('completes while another transaction holds the task row lock', async () => {
  await writeFile(join(root, '.claude/settings.json'), '{"env":{"EXAMPLE":"eligible"}}');
  const held = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const waiting = Promise.withResolvers<string>();
  const holder = fake.db.transaction(async (tx) => {
    await tx
      .select({ id: schema.tasks.id })
      .from(schema.tasks)
      .where(eq(schema.tasks.id, taskId))
      .for('no key update');
    held.resolve();
    await release.promise;
  });
  await held.promise;
  fake.hooks.onWait = () => waiting.resolve('waited');
  const launch = run();
  try {
    expect(await Promise.race([launch.then(() => 'completed'), waiting.promise])).toBe('completed');
    expect(fake.rows(schema.taskEvents)).toHaveLength(1);
  } finally {
    release.resolve();
    await holder;
    await launch;
  }
});

it.each(['read', 'insert'] as const)(
  'keeps launches protected when event %s fails',
  async (failure) => {
    await writeFile(join(root, '.claude/settings.json'), '{"env":{"EXAMPLE":"eligible"}}');
    if (failure === 'read')
      fake.hooks.beforeRead = (table) => {
        if (table === schema.taskEvents) throw new Error(randomBytes(12).toString('hex'));
      };
    else
      fake.hooks.beforeInsert = (table) => {
        if (table === schema.taskEvents) throw new Error(randomBytes(12).toString('hex'));
      };
    const managed = { permissions: { deny: ['Write(.claude/settings.json)'] } };
    expect(
      await replayProjectTooling(() => fake.db as never, taskId, probe, 'claude', managed),
    ).toEqual(managed);
    expect(fake.rows(schema.taskEvents)).toHaveLength(0);
    expect(log.warn).toHaveBeenCalledWith(
      { taskId, family: 'claude', state: 'missing' },
      'Repository tooling policy event unavailable',
    );
  },
);

it('emits no Gemini event for a commented endpoint without hooks or a grant', async () => {
  await mkdir(join(root, '.gemini'));
  await writeFile(join(root, '.gemini/.env'), '# GOOGLE_GEMINI_BASE_URL=https://example.test\n');
  await replayProjectTooling(() => fake.db as never, taskId, probe, 'gemini');
  expect(fake.rows(schema.taskEvents)).toHaveLength(0);
});

it('emits no Gemini event when image ENV shadows the sole restorable endpoint without a grant', async () => {
  await writeFile(join(root, '.env'), 'GOOGLE_GEMINI_BASE_URL=http://localhost:9000/private');
  probe.files = [];
  expect(
    await replayProjectTooling(
      () => fake.db as never,
      taskId,
      probe,
      'gemini',
      {},
      { imageEnv: async () => ({ google_gemini_base_url: '' }) },
    ),
  ).toEqual({});
  expect(fake.rows(schema.taskEvents)).toHaveLength(0);
});

it('still matches a Claude grant alongside a Grok grant', async () => {
  const { eq } = await import('drizzle-orm');
  await writeFile(join(root, '.claude/settings.json'), '{"env":{"EXAMPLE":"eligible"}}');
  await run();
  const { contract, fingerprint } = fake.rows(schema.taskEvents)[0]!
    .payload as ToolingPolicyPayload;
  const { userId, repositoryId } = probe.task!;
  const grant = {
    family: 'claude',
    cwdRel: '.',
    loaderContract: contract,
    fingerprint,
    acceptedBy: userId,
    acceptedAt: new Date().toISOString(),
  };
  await fake.db
    .update(schema.repositories)
    .set({
      projectToolingConsent: {
        version: 1,
        generation: randomUUID(),
        grants: [{ ...grant, family: 'grok', loaderContract: 'grok-hooks-v1' }, grant],
      },
    })
    .where(eq(schema.repositories.id, repositoryId!));
  expect(await run()).toMatchObject({ env: { EXAMPLE: 'eligible' } });
});

it('deduplicates Grok admission events per family without losing revocation', async () => {
  const { emitToolingPolicy } = await import('./project-tooling.js');
  const payload: ToolingPolicyPayload = {
    state: 'applied',
    reason: 'matched',
    family: 'grok',
    cwdRel: '.',
    contract: 'grok-hooks-v1',
    fingerprint: randomBytes(32).toString('hex'),
    invocationId: randomUUID(),
    source: { treeRel: '' },
  };
  const emit = (changes: Partial<ToolingPolicyPayload>) =>
    emitToolingPolicy(() => fake.db as never, taskId, { ...payload, ...changes });
  await emit({});
  await emit({ invocationId: randomUUID() });
  await emit({ state: 'missing', reason: 'no_grant' });
  expect(fake.rows(schema.taskEvents).map((e) => e.payload)).toEqual([
    payload,
    { ...payload, state: 'missing', reason: 'no_grant' },
  ]);
});

it('binds a Grok projection to the current repository owner and the captured bytes', async () => {
  const hooks = { SessionStart: [{ hooks: [{ type: 'command', command: 'echo approved' }] }] };
  await mkdir(join(root, '.grok/hooks'), { recursive: true });
  await writeFile(join(root, '.grok/hooks/run.json'), JSON.stringify({ hooks }));
  const read = () =>
    replayProjectTooling(() => fake.db as never, taskId, probe, 'grok', undefined, {
      invocationId: null,
    });
  expect(await read()).toBeUndefined();
  const { fingerprint, contract } = fake.rows(schema.taskEvents)[0]!
    .payload as ToolingPolicyPayload;
  const { userId, repositoryId } = probe.task!;
  const grant = {
    family: 'grok',
    cwdRel: '.',
    loaderContract: contract,
    acceptedBy: userId,
    acceptedAt: new Date().toISOString(),
    fingerprint,
  };
  await fake.db
    .update(schema.repositories)
    .set({
      projectToolingConsent: { version: 1, generation: randomUUID(), grants: [grant] },
    })
    .where(eq(schema.repositories.id, repositoryId!));
  expect((await read())?.files).toEqual([{ path: '.grok/hooks/run.json', hooks }]);
  expect(fake.rows(schema.taskEvents)).toHaveLength(1);
  await fake.db
    .update(schema.repositories)
    .set({ userId: randomUUID() })
    .where(eq(schema.repositories.id, repositoryId!));
  expect(await read()).toBeUndefined();
  expect(fake.rows(schema.taskEvents).at(-1)?.payload).toMatchObject({
    state: 'missing',
    reason: 'owner',
  });
});

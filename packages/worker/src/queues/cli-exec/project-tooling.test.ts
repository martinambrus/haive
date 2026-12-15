import { randomBytes, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { schema } from '@haive/database';
import { createFakeDb } from '@haive/database/testing';
import { configService } from '@haive/shared';
import { buildClaudeSettingsJson } from '@haive/shared';
import { replayProjectTooling } from './project-tooling.js';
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
it('emits once per task, family, cwd, state and fingerprint even for concurrent spawns', async () => {
  const file = join(root, '.claude/settings.json');
  await writeFile(file, '{"env":{"EXAMPLE":"eligible"}}');
  await Promise.all([run(), run()]);
  await run();
  expect(fake.rows(schema.taskEvents)).toHaveLength(1);
  await writeFile(file, '{ "env":{"EXAMPLE":"eligible"}}');
  await run();
  expect(fake.rows(schema.taskEvents)).toHaveLength(2);
});
it('keeps internal failures protected and logs only their class', async () => {
  const message = randomBytes(24).toString('hex');
  await writeFile(join(root, '.claude/settings.json'), '{"env":{"EXAMPLE":"eligible"}}');
  vi.spyOn(fake.db.query.repositories, 'findFirst').mockRejectedValue(new TypeError(message));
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

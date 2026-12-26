import { beforeEach, expect, it, vi } from 'vitest';
import { schema, type Database } from '@haive/database';
import { createFakeDb } from '@haive/database/testing';
import { ideUserDataVolumeName, volumeName } from '@haive/shared';
import { ensureIdeVolumes, killTaskIdeContainers } from '../src/sandbox/ide-runner.js';

const h = vi.hoisted(() => ({
  volumes: new Map<string, string | null>(),
  remove: vi.fn(async () => ({ ok: true })),
  label: vi.fn(async (name: string, key: string): Promise<string | null | undefined> =>
    key === 'haive.task.id' ? h.volumes.get(name) : null,
  ),
  run: vi.fn(async () => ({ exitCode: 0 })),
}));
vi.mock('../src/sandbox/runtime-runner-ownership.js', () => ({
  listOwnedTaskRunnerIds: async () => [],
}));
vi.mock('../src/sandbox/sandbox-core-image.js', () => ({ ensureSandboxCoreImage: async () => {} }));
vi.mock('../src/sandbox/docker-runner.js', async (original) => ({
  ...(await original<typeof import('../src/sandbox/docker-runner.js')>()),
  defaultDockerRunner: {
    volumeExists: async (name: string) => h.volumes.has(name),
    volumeLabel: h.label,
    volumeCreate: async (name: string) => {
      h.volumes.set(name, null);
      return { ok: true };
    },
    volumeRemove: h.remove,
    run: h.run,
  },
}));

const task = '12345678-9abc-4000-8000-000000000001';
const other = '12345678-9abc-4000-8000-000000000002';
const legacy = volumeName('ide_udata', '123456789abc');
const full = volumeName('ide_udata', task.replaceAll('-', ''));
const fake = createFakeDb({ tasks: schema.tasks });
fake.insert(schema.tasks, { id: task });
const db = fake.db as unknown as Database;
const ensure = (id: string) => ensureIdeVolumes(id, 'user', '{}', db);
beforeEach(() => {
  h.volumes.clear();
  h.remove.mockClear();
  h.run.mockClear();
});

it('prepares different user data for tasks sharing all twelve legacy digits', async () => {
  const first = await ensure(task);
  const second = await ensure(other);
  expect(first.udataVolume).toBe(full);
  expect(second.udataVolume).not.toBe(first.udataVolume);
  expect(second.udataVolume).toBe(ideUserDataVolumeName(other));
  expect(h.volumes.has(legacy)).toBe(false);
});

it.each([
  [task, false, legacy],
  [other, false, full],
  [null, false, legacy],
  [null, true, full],
  [task, true, full],
] as const)(
  'legacy owner %s, full volume present %s selects %s',
  async (owner, exists, expected) => {
    h.volumes.set(legacy, owner);
    if (exists) h.volumes.set(full, null);
    expect((await ensure(task)).udataVolume).toBe(expected);
    expect(h.run).toHaveBeenCalledWith(
      expect.objectContaining({
        mounts: expect.arrayContaining([
          expect.objectContaining({ source: expected, target: '/udata' }),
        ]),
      }),
    );
    expect(h.volumes.get(legacy)).toBe(owner);
    expect(h.remove).not.toHaveBeenCalled();
  },
);

it('never gives ambiguous unlabelled data to either colliding task', async () => {
  const pair = createFakeDb({ tasks: schema.tasks });
  for (const id of [task, other]) pair.insert(schema.tasks, { id });
  h.volumes.set(legacy, null);
  for (const id of [task, other]) {
    const result = await ensureIdeVolumes(id, 'user', '{}', pair.db as unknown as Database);
    expect(result.udataVolume).not.toBe(legacy);
  }
});

it('never seeds the legacy volume on an unreadable owner', async () => {
  h.volumes.set(legacy, null);
  h.label.mockRejectedValueOnce(new Error('inspect failed'));
  await expect(ensure(task)).rejects.toThrow('inspect failed');
  expect(h.run).not.toHaveBeenCalled();
  expect(h.volumes.has(full)).toBe(false);
});

it('limits task-end cleanup to the full ID even with legacy user data', async () => {
  h.volumes.set(legacy, other);
  await killTaskIdeContainers(task);
  expect(h.remove).toHaveBeenCalledExactlyOnceWith(full);
});

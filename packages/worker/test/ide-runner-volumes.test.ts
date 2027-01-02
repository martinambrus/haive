import { spawnSync } from 'node:child_process';
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { serializeError } from '@haive/shared/logger';
import { beforeEach, expect, it, vi } from 'vitest';
import { schema, type Database } from '@haive/database';
import { createFakeDb } from '@haive/database/testing';
import { ideRunnerName, ideUserDataVolumeName, volumeName } from '@haive/shared';
import { defaultDockerRunner } from '../src/sandbox/docker-runner.js';
import { RunnerProbeError } from '../src/sandbox/runner-probe.js';
import { ensureIdeVolumes, killTaskIdeContainers } from '../src/sandbox/ide-runner.js';

const h = vi.hoisted(() => ({
  list: vi.fn(async (): Promise<string[]> => []),
  docker: vi.fn(async () => ({ stdout: '', stderr: '' })),
  volumes: new Map<string, string | null>(),
  exists: vi.fn(async (name: string, _options?: unknown) => h.volumes.has(name)),
  remove: vi.fn(async (): Promise<{ ok: boolean; stderr: string; exitCode?: number }> => ({
    ok: true,
    stderr: '',
  })),
  warn: vi.fn(),
  label: vi.fn(async (name: string, key: string): Promise<string | null | undefined> =>
    key === 'haive.task.id' ? h.volumes.get(name) : null,
  ),
  run: vi.fn(async () => ({ exitCode: 0 })),
}));
vi.mock('@haive/shared', async (original) => ({
  ...(await original<typeof import('@haive/shared')>()),
  logger: { child: () => ({ warn: h.warn }) },
}));
vi.mock('../src/sandbox/runtime-runner-ownership.js', () => ({
  listOwnedTaskRunnerIds: h.list,
}));
vi.mock('node:child_process', async (original) => {
  const { promisify } = await import('node:util');
  return {
    ...(await original<typeof import('node:child_process')>()),
    execFile: Object.assign(vi.fn(), { [promisify.custom]: h.docker }),
  };
});
vi.mock('../src/sandbox/sandbox-core-image.js', () => ({ ensureSandboxCoreImage: async () => {} }));
vi.mock('../src/sandbox/docker-runner.js', async (original) => ({
  ...(await original<typeof import('../src/sandbox/docker-runner.js')>()),
  defaultDockerRunner: {
    volumeExists: h.exists,
    volumeLabel: h.label,
    volumeCreate: vi.fn(async (name: string) => {
      h.volumes.set(name, null);
      return { ok: true, stderr: '' };
    }),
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
fake.insert(schema.tasks, { id: 'abcdef01-2345-4000-8000-000000000003' });
const db = fake.db as unknown as Database;
const ensure = (id: string) => ensureIdeVolumes(id, 'user', '{}', db);
beforeEach(() => {
  h.volumes.clear();
  h.docker.mockClear();
  h.remove.mockClear();
  h.warn.mockClear();
  h.run.mockClear();
});

it('T994.93 sends the editor settings to the volume helper on stdin', async () => {
  const settings = JSON.stringify({ 'fixture.key': randomBytes(24).toString('hex') + 'é' });
  await ensureIdeVolumes(task, 'user', settings, db);
  const call = vi.mocked(defaultDockerRunner.run).mock.calls[0]![0];
  expect(call.cmd.join('\0').includes(settings)).toBe(false);
  expect(call.env === undefined).toBe(true);
  expect(call.stdinPrompt === settings).toBe(true);
  const root = mkdtempSync(join(tmpdir(), 'ide-seed-'));
  try {
    const dir = join(root, 'User');
    mkdirSync(dir);
    const file = join(dir, 'settings.json');
    writeFileSync(file, 'previous');
    const script = call.cmd[2]!.replaceAll('/udata', root).replaceAll('chown ', 'true ');
    const seed = (input: string) => spawnSync('bash', ['-c', script], { input }).status;
    for (const input of ['', settings.slice(0, -1), settings + '\n']) {
      expect(seed(input)).not.toBe(0);
      expect(readFileSync(file, 'utf8')).toBe('previous');
      expect(readdirSync(dir)).toEqual(['settings.json']);
    }
    expect(seed(call.stdinPrompt!)).toBe(0);
    expect(readFileSync(file, 'utf8')).toBe(settings);
    expect(statSync(file).mode & 0o777).toBe(0o644);
    expect(readdirSync(dir)).toEqual(['settings.json']);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

it.each([true, false])(
  'classifies IDE volume creation failure with timedOut=%s',
  async (timedOut) => {
    const output = 'no space left on device';
    vi.mocked(defaultDockerRunner.volumeCreate).mockResolvedValueOnce({
      ok: false,
      stderr: output,
      timedOut,
    });
    const result = await ensure(task).catch((err: Error) => err);
    expect(result).toBeInstanceOf(Error);
    expect(serializeError(result)).toEqual({ type: 'ToolOutputError', code: 'tool_failed' });
    expect(String(result)).toContain('IDE volume');
    expect(String(result)).toContain(timedOut ? 'timed out' : output);
    expect(h.run).not.toHaveBeenCalled();
  },
);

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

it('names editor volumes, not auth volumes, when a lookup fails', async () => {
  h.volumes.set(legacy, task);
  await ensure(task);
  expect(h.exists).toHaveBeenCalledWith(legacy, expect.objectContaining({ kind: 'editor' }));
  expect(h.label).toHaveBeenCalledWith(legacy, 'haive.task.id', 'editor');
});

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

it.each([
  [task, [task, other], true],
  [null, [task], true],
  [null, [], false],
  [task, [], true],
  [other, [task], false],
  [null, [task, other], false],
] as const)('task-end cleanup with legacy owner %s and task rows %j', async (owner, ids, owned) => {
  const rows = createFakeDb({ tasks: schema.tasks });
  for (const id of ids) rows.insert(schema.tasks, { id });
  h.volumes.set(legacy, owner);
  h.volumes.set(full, null);
  await killTaskIdeContainers(task, rows.db as unknown as Database);
  expect(h.remove).toHaveBeenCalledWith(full);
  if (owned) {
    expect(h.remove).toHaveBeenCalledWith(legacy);
  } else {
    expect(h.remove).not.toHaveBeenCalledWith(legacy);
    expect(h.warn).toHaveBeenCalledWith(
      expect.objectContaining({ taskId: task, legacy }),
      expect.any(String),
    );
  }
});

it('keeps and logs legacy data when task-end inspection fails', async () => {
  h.volumes.set(legacy, null);
  h.label.mockRejectedValueOnce(new Error('inspect failed'));
  await killTaskIdeContainers(task, db);
  expect(h.remove).toHaveBeenCalledExactlyOnceWith(full);
  expect(h.warn).toHaveBeenCalledWith(
    expect.objectContaining({ taskId: task, legacy }),
    expect.any(String),
  );
});

it('sheds every owned editor for PR wait without removing either user-data volume', async () => {
  h.volumes.set(full, null);
  h.volumes.set(legacy, task);
  h.list.mockResolvedValueOnce(['one', 'two']);
  await expect(killTaskIdeContainers(task, db, { keepUserData: true })).resolves.toBe(2);
  expect(h.remove).not.toHaveBeenCalled();
  expect(h.docker).toHaveBeenCalledWith(
    'docker',
    ['rm', '-f', '-v', 'one', 'two'],
    expect.anything(),
  );
  expect(h.docker.mock.calls[0]).toContainEqual(['stop', '--time', '10', 'one', 'two']);
});

it.each([true, false])(
  'counts only confirmed editor removals with keepUserData=%s',
  async (keepUserData) => {
    h.list.mockResolvedValueOnce(['one', 'two']);
    if (keepUserData) h.docker.mockResolvedValueOnce({ stdout: '', stderr: '' });
    const err = Object.assign(new Error('rm failed'), { stdout: 'one\none\nother\ntwo' });
    h.docker.mockRejectedValueOnce(err);
    await expect(killTaskIdeContainers(task, db, { keepUserData })).resolves.toBe(1);
    expect(h.warn).toHaveBeenCalledWith(
      expect.objectContaining({ taskId: task, removed: 1, unconfirmedIds: ['two'] }),
      expect.stringContaining('removal failed'),
    );
    expect(h.remove).toHaveBeenCalledTimes(keepUserData ? 0 : 1);
  },
);

it('defers repository cleanup when a batch leaves an editor unconfirmed', async () => {
  h.list.mockResolvedValueOnce(['one', 'two']).mockResolvedValueOnce(['two']);
  h.docker.mockRejectedValueOnce(Object.assign(new Error('rm failed'), { stdout: 'one\n' }));
  const removal = killTaskIdeContainers(task, db, { requireRemoval: true });
  await expect(removal).rejects.toBeInstanceOf(RunnerProbeError);
  await expect(removal).rejects.toThrow(`Could not remove editor ${ideRunnerName(task)}`);
  expect(h.remove).not.toHaveBeenCalled();
});

it('attempts both owned volumes before reporting a failed task editor listing', async () => {
  h.volumes.set(full, null);
  h.volumes.set(legacy, task);
  h.list.mockRejectedValueOnce(new Error('listing timed out'));
  await expect(killTaskIdeContainers(task, db)).rejects.toBeInstanceOf(RunnerProbeError);
  expect(h.warn).toHaveBeenCalledWith(
    expect.objectContaining({ taskId: task }),
    expect.stringContaining('listing failed'),
  );
  expect(h.docker).not.toHaveBeenCalled();
  expect(h.remove.mock.calls).toEqual([[full], [legacy]]);
});

it('protects the Docker listing cause when the caller logs the retryable probe', async () => {
  const output = randomBytes(16).toString('hex');
  const cause = Object.assign(new Error(output), { code: 1, stderr: output });
  h.list.mockRejectedValueOnce(cause);
  const error = await killTaskIdeContainers(task, db, { keepUserData: true }).catch(
    (err: unknown) => err,
  );
  expect(error).toBeInstanceOf(RunnerProbeError);
  expect(JSON.stringify([h.warn.mock.calls, serializeError(error)])).not.toContain(output);
  expect(serializeError(error)).toMatchObject({
    type: 'RunnerProbeError',
    message: expect.stringContaining(ideRunnerName(task)),
    cause: { name: 'Error', code: 1 },
  });
});

it('preserves both volumes on a failed task editor listing during PR wait', async () => {
  h.volumes.set(full, null);
  h.volumes.set(legacy, task);
  h.list.mockRejectedValueOnce(new Error('listing timed out'));
  await expect(killTaskIdeContainers(task, db, { keepUserData: true })).rejects.toBeInstanceOf(
    RunnerProbeError,
  );
  expect(h.remove).not.toHaveBeenCalled();
});

it.each(['nonzero exit', 'rejection'])(
  'warns on full-ID removal %s and still cleans up owned legacy data',
  async (failure) => {
    h.volumes.set(legacy, task);
    if (failure === 'nonzero exit')
      h.remove.mockResolvedValueOnce({ ok: false, stderr: 'volume is in use' });
    else h.remove.mockRejectedValueOnce(new Error('daemon unavailable'));
    await killTaskIdeContainers(task, db);
    expect(h.warn).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ taskId: task, volume: full }),
      expect.any(String),
    );
    expect(h.remove).toHaveBeenCalledWith(legacy);
  },
);

it('logs only termination details for container and volume removal failures', async () => {
  const output = randomBytes(16).toString('hex');
  h.list.mockResolvedValueOnce(['editor-id']);
  h.docker.mockRejectedValueOnce(Object.assign(new Error(output), { code: 5, stderr: output }));
  h.remove.mockResolvedValueOnce({ ok: false, stderr: output, exitCode: 9 });
  await killTaskIdeContainers(task, db);
  expect(JSON.stringify(h.warn.mock.calls)).not.toContain(output);
  expect(h.warn.mock.calls[0]?.[0]).toMatchObject({
    unconfirmedIds: ['editor-id'],
    name: 'Error',
    code: 5,
    exitCode: 5,
    reason: 'nonzero_exit',
  });
  expect(h.warn.mock.calls[1]?.[0]).toMatchObject({
    volume: full,
    exitCode: 9,
    reason: 'nonzero_exit',
  });
});

it.each(['full', 'legacy', 'legacy inspection', 'rejection'])(
  'reports a %s volume failure for repository cleanup',
  async (failure) => {
    h.volumes.set(legacy, task);
    const onVolumeFailure = vi.fn();
    if (failure === 'legacy inspection') h.label.mockRejectedValueOnce(new Error('inspect failed'));
    else if (failure === 'rejection')
      h.remove.mockRejectedValueOnce(new Error('daemon unavailable'));
    else {
      if (failure === 'legacy') h.remove.mockResolvedValueOnce({ ok: true, stderr: '' });
      h.remove.mockResolvedValueOnce({ ok: false, stderr: 'volume is in use' });
    }
    await killTaskIdeContainers(task, db, { onVolumeFailure });
    expect(onVolumeFailure).toHaveBeenCalledOnce();
    if (failure !== 'legacy inspection') expect(h.remove).toHaveBeenCalledWith(legacy);
  },
);

it('does not warn when the full-ID volume was already removed', async () => {
  h.remove.mockResolvedValueOnce({
    ok: false,
    stderr: `Error response from daemon: no such volume: ${full}`,
  });
  const onVolumeFailure = vi.fn();
  await killTaskIdeContainers(task, db, { onVolumeFailure });
  expect(onVolumeFailure).not.toHaveBeenCalled();
  expect(h.warn).not.toHaveBeenCalled();
});

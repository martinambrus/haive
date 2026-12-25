import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cliAuthTaskVolumeName } from '@haive/shared';
import * as gemini from '../src/sandbox/gemini-settings.js';
import type { DockerRunOpts, DockerRunner } from '../src/sandbox/docker-runner.js';
import {
  clearTaskAuthPreparationState,
  seedRtkInTaskVolume,
} from '../src/sandbox/task-auth-volume.js';

const sha = (c: string) => `sha256:${c.repeat(64)}`;
const ok = (version?: string | null) => ({
  exitCode: 0,
  stdout: JSON.stringify({
    advanced: { ignoreLocalEnv: true },
    ...(version === undefined ? {} : { haiveGeminiCliVersion: version }),
  }),
  stderr: '',
});

let ids: Record<string, string | null>;
let run: ReturnType<typeof vi.fn<(options: DockerRunOpts) => Promise<any>>>;
let runner: DockerRunner;
const task = () => {
  const id = randomUUID();
  const source = cliAuthTaskVolumeName(id, 'gemini', 1);
  return { id, mounts: [{ source, target: '/home/node/.gemini' }] };
};
const prepare = (
  image = 'tag',
  path?: string,
  mounts: { source: string; target: string }[] = [],
  signal?: AbortSignal,
) => gemini.prepareGeminiSettings(image, path, mounts, mounts.length > 0, runner, signal);

beforeEach(() => {
  ids = { tag: sha('a') };
  run = vi.fn(async (_options: DockerRunOpts) => ok('0.73.0'));
  runner = {
    run,
    inspect: async (image: string) => ({
      exists: Boolean(ids[image]),
      imageId: ids[image] ?? null,
    }),
  } as unknown as DockerRunner;
});
afterEach(() => {
  gemini.forgetGeminiSettings?.();
  vi.restoreAllMocks();
});

describe('helper result cache', () => {
  it('runs one helper per image id and policy, on the id', async () => {
    const first = await prepare();
    expect(await prepare()).toBe(first);
    expect(run).toHaveBeenCalledTimes(1);
    expect(run.mock.calls[0]![0].image).toBe(sha('a'));
    expect(JSON.parse(first)).toEqual({ advanced: { ignoreLocalEnv: true } });
    await prepare('tag', '/etc/other.json');
    ids.tag = sha('b');
    await prepare();
    expect(run).toHaveBeenCalledTimes(3);
  });
  it('takes an image id as is', async () => {
    await prepare(sha('c'));
    await prepare(sha('c'));
    expect(run).toHaveBeenCalledTimes(1);
  });
  it('runs on the image, uncached, when it has no id', async () => {
    await prepare('unknown');
    await prepare('unknown');
    expect(run).toHaveBeenCalledTimes(2);
    expect(run.mock.calls[0]![0].image).toBe('unknown');
  });
  it('does not cache a failure', async () => {
    run.mockResolvedValueOnce({ exitCode: 1, stdout: '', stderr: '' });
    await expect(prepare()).rejects.toThrow('preparation failed');
    await prepare();
    expect(run).toHaveBeenCalledTimes(2);
  });
  it('merges once for concurrent siblings of one volume, and again for another volume', async () => {
    const a = task();
    await Promise.all([1, 2, 3].map(() => prepare('tag', undefined, a.mounts)));
    expect(run).toHaveBeenCalledTimes(1);
    await prepare('tag', undefined, task().mounts);
    expect(run).toHaveBeenCalledTimes(2);
  });
  it('merges again after the rtk seed rewrote the volume', async () => {
    const a = task();
    await prepare('tag', undefined, a.mounts);
    await seedRtkInTaskVolume(a.id, 'gemini', null, runner);
    await prepare('tag', undefined, a.mounts);
    expect(run.mock.calls.filter(([options]) => options.cmd[0] === 'node')).toHaveLength(2);
  });
  it.each([undefined, 'gemini'])(
    'forgets a task volume when its preparation state is cleared (%s)',
    async (provider) => {
      const a = task();
      const b = task();
      await prepare('tag', undefined, a.mounts);
      await prepare('tag', undefined, b.mounts);
      clearTaskAuthPreparationState(a.id, 'codex');
      await prepare('tag', undefined, a.mounts);
      expect(run).toHaveBeenCalledTimes(2);
      clearTaskAuthPreparationState(a.id, provider);
      await prepare('tag', undefined, a.mounts);
      await prepare('tag', undefined, b.mounts);
      expect(run).toHaveBeenCalledTimes(3);
    },
  );
});

describe('abort', () => {
  it('hands the signal to the helper and propagates the abort, uncached', async () => {
    const controller = new AbortController();
    const reason = new Error('stopped');
    run.mockImplementationOnce(async (options) => {
      expect(options.signal).toBe(controller.signal);
      controller.abort(reason);
      return { exitCode: null, stdout: '', stderr: '' };
    });
    await expect(prepare('tag', undefined, [], controller.signal)).rejects.toBe(reason);
    await prepare();
    expect(run).toHaveBeenCalledTimes(2);
  });
});

describe('measured gemini-cli version', () => {
  it.each(['0.74.0', '1.73.0', null, undefined])('warns once per image for %s', async (version) => {
    const warn = vi.spyOn(gemini.geminiSettingsLog, 'warn').mockImplementation(() => undefined);
    run.mockImplementation(async () => ok(version));
    ids.tag = sha(String(['0.74.0', '1.73.0', null, undefined].indexOf(version) + 1));
    await prepare();
    await prepare('tag', '/etc/other.json');
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0]![0]).toMatchObject({
      geminiCliVersion: version ?? null,
      measuredGeminiCliVersion: '0.73.0',
    });
  });
  it.each(['0.73.0', '0.73.9'])('is silent for %s', async (version) => {
    const warn = vi.spyOn(gemini.geminiSettingsLog, 'warn').mockImplementation(() => undefined);
    run.mockImplementation(async () => ok(version));
    ids.tag = sha(version === '0.73.0' ? '8' : '9');
    await prepare();
    expect(warn).not.toHaveBeenCalled();
    expect(gemini.MEASURED_GEMINI_CLI_VERSION).toBe('0.73.0');
  });
});

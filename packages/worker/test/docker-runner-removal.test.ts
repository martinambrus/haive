import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { expect, it, vi } from 'vitest';
import { toolFailureDetails } from '../src/tool-output-error.js';
const h = vi.hoisted(() => ({ removeCode: 0, calls: [] as string[][] }));
vi.mock('node:child_process', () => ({
  spawn: (_command: string, args: string[]) => {
    h.calls.push(args);
    const child = Object.assign(new EventEmitter(), {
      stdout: new PassThrough(),
      stderr: new PassThrough(),
      stdin: new PassThrough(),
      kill: vi.fn(),
      pid: undefined,
    });
    if (args[0] === 'volume' && args[1] === 'rm') {
      child.kill.mockImplementationOnce(() => child.emit('close', null));
    } else {
      queueMicrotask(() =>
        child.emit('close', args[0] === 'rm' ? h.removeCode : args[0] === 'create' ? 0 : null),
      );
    }
    return child;
  },
}));
import { defaultDockerRunner } from '../src/sandbox/docker-runner.js';

it('classifies a hung volume removal as timed_out', async () => {
  vi.useFakeTimers();
  try {
    const removal = defaultDockerRunner.volumeRemove('fixture');
    await vi.advanceTimersByTimeAsync(30_000);
    const result = await removal;
    expect(result.ok).toBe(false);
    expect(toolFailureDetails(result)).toEqual({ exitCode: null, reason: 'timed_out' });
  } finally {
    vi.useRealTimers();
  }
});

it.each([0, 1])('reports removal outcome after a lost Docker client, rm exit %s', async (code) => {
  h.removeCode = code;
  const result = await defaultDockerRunner.run({ image: 'fixture', cmd: ['cli'] });
  expect(result).toMatchObject({
    exitCode: null,
    containerRemoval: code === 0 ? 'gone' : 'unknown',
  });
  expect(h.calls.at(-1)?.slice(0, 2)).toEqual(['rm', '-f']);
});

it('removes a prepared container before start if the prompt is no longer authorized', async () => {
  h.calls.length = 0;
  h.removeCode = 0;
  await expect(
    defaultDockerRunner.run({
      image: 'fixture',
      cmd: ['cli'],
      beforePromptStart: async () => {
        throw new Error('stale');
      },
    }),
  ).rejects.toThrow('stale');
  expect(h.calls.map((args) => args[0])).toEqual(['create', 'rm']);
});

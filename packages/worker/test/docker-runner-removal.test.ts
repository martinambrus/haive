import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { expect, it, vi } from 'vitest';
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
    queueMicrotask(() => child.emit('close', args[0] === 'rm' ? h.removeCode : null));
    return child;
  },
}));
import { defaultDockerRunner } from '../src/sandbox/docker-runner.js';
it.each([0, 1])('reports removal outcome after a lost Docker client, rm exit %s', async (code) => {
  h.removeCode = code;
  const result = await defaultDockerRunner.run({ image: 'fixture', cmd: ['cli'] });
  expect(result).toMatchObject({
    exitCode: null,
    containerRemoval: code === 0 ? 'gone' : 'unknown',
  });
  expect(h.calls.at(-1)?.slice(0, 2)).toEqual(['rm', '-f']);
});

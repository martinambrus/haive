import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { afterEach, expect, it, vi } from 'vitest';
const fake = vi.hoisted(() => ({ spawn: vi.fn() }));
vi.mock('node:child_process', () => ({ spawn: fake.spawn }));
import { runTool } from '../src/repo/tool-spawn.js';
afterEach(() => vi.restoreAllMocks());
it.each(['abort', 'overflow'])(
  'waits for close after %s before rejecting and releasing held resources',
  async (kind) => {
    const child = Object.assign(new EventEmitter(), {
      stdout: new PassThrough(),
      stderr: new PassThrough(),
      kill: vi.fn(),
    });
    fake.spawn.mockReturnValue(child);
    let settled = false;
    const result = runTool('test-tool', [], { maxStdout: 1, waitForClose: true }).catch(
      (error: unknown) => {
        settled = true;
        return error;
      },
    );
    const abort = Object.assign(new Error('aborted'), { code: 'ABORT_ERR' });
    if (kind === 'abort') child.emit('error', abort);
    else child.stdout.emit('data', Buffer.from('too much'));
    await Promise.resolve();
    expect(child.kill).toHaveBeenCalledWith('SIGKILL');
    expect(settled).toBe(false);
    child.emit('close', null);
    const error = await result;
    if (kind === 'abort') expect(error).toBe(abort);
    else expect(error).toBeInstanceOf(Error);
    expect(settled).toBe(true);
  },
);

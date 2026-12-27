import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FakeChild } from './support/fake-child.js';
import { defaultCliSpawner } from '../src/cli-executor/runner.js';
import { probeVersion } from '../src/cli-adapters/base-adapter.js';
import { createStreamJsonCollector } from '../src/queues/cli-exec/stream.js';
import { copyTree } from '../src/repo/clone.js';
import { runTool } from '../src/repo/tool-spawn.js';

const spawn = vi.hoisted(() => vi.fn());
vi.mock('node:child_process', async (original) => ({
  ...(await original<typeof import('node:child_process')>()),
  spawn,
}));

let child: FakeChild;
beforeEach(() => {
  vi.useFakeTimers();
  child = new FakeChild();
  spawn.mockReset().mockReturnValue(child);
});
afterEach(() => {
  vi.useRealTimers();
});

describe('CLI UTF-8 output', () => {
  const spec = { command: 'cli', args: [], env: {} };

  it('keeps interleaved pipes independent and delivers intact stream-json lines', async () => {
    const collector = createStreamJsonCollector();
    const stdout: string[] = [];
    const stderr: string[] = [];
    const result = defaultCliSpawner(spec, {
      onStdoutChunk(text) {
        stdout.push(text);
        collector.onChunk(text);
      },
      onStderrChunk: (text) => stderr.push(text),
    });
    const lines =
      '{"type":"system","subtype":"init"}\n{"type":"result","subtype":"success","result":"🌍"}\n';
    const out = Buffer.from(lines);
    const split = out.indexOf('🌍') + 2;
    const err = Buffer.from('č');
    child.stdout.emit('data', out.subarray(0, split));
    child.stderr.emit('data', err.subarray(0, 1));
    child.stdout.emit('data', out.subarray(split));
    child.stderr.emit('data', err.subarray(1));
    child.emit('close', 0);
    expect(await result).toMatchObject({ stdout: lines, stderr: 'č' });
    expect(stdout.join('')).toBe(lines);
    expect(stderr).toEqual(['č']);
    expect(collector.getResult()).toBe('🌍');
  });

  it('flushes an unfinished character once to both the result and callback', async () => {
    const chunks: string[] = [];
    const result = defaultCliSpawner(spec, { onStdoutChunk: (text) => chunks.push(text) });
    const bytes = Buffer.from('🌍');
    child.stdout.emit('data', bytes.subarray(0, 1));
    child.stdout.emit('data', bytes.subarray(1, 3));
    child.emit('close', 0);
    expect((await result).stdout).toBe('\ufffd');
    expect(chunks).toEqual(['\ufffd']);
  });

  it('preserves ASCII including CRLF and NUL byte for byte', async () => {
    const result = defaultCliSpawner(spec);
    child.stdout.emit('data', Buffer.from('one\r'));
    child.stdout.emit('data', Buffer.from('\ntwo\0'));
    child.stderr.emit('data', Buffer.from('err\n'));
    child.emit('close', 0);
    expect(await result).toMatchObject({ stdout: 'one\r\ntwo\0', stderr: 'err\n' });
  });

  it.each(['stdout', 'stderr'] as const)('decodes the version on %s', async (pipe) => {
    const result = probeVersion('cli');
    const bytes = Buffer.from('v1 β');
    child[pipe].emit('data', bytes.subarray(0, -1));
    child[pipe].emit('data', bytes.subarray(-1));
    child.emit('close', 0);
    expect(await result).toEqual({ ok: true, version: 'v1 β' });
  });
});

describe('repository UTF-8 output', () => {
  it('drains copy errors even when the last bytes arrive after exit', async () => {
    const result = copyTree('source', 'dest');
    const bytes = Buffer.from('cannot copy /ž');
    child.stderr.emit('data', bytes.subarray(0, -1));
    child.emit('exit', 1);
    child.stderr.emit('data', bytes.subarray(-1));
    child.emit('close', 1);
    await expect(result).rejects.toThrow('cp -a failed (exit 1): cannot copy /ž');
  });

  it('decodes tool stderr without changing binary stdout', async () => {
    const result = runTool('tool', [], { maxStdout: 2 });
    const bytes = Buffer.from('é');
    child.stderr.emit('data', bytes.subarray(0, 1));
    child.stdout.emit('data', Buffer.from([255, 0]));
    child.stderr.emit('data', bytes.subarray(1));
    child.emit('close', 0);
    expect(await result).toMatchObject({ stderr: 'é', stdoutBytes: Buffer.from([255, 0]) });
  });
});

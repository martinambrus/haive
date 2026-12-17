import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { INSTALL_LABEL } from '@haive/shared';

const boundary = vi.hoisted(() => ({
  calls: [] as { args: string[]; child: any }[],
  route: (_args: string[], _child: any) => {},
}));
vi.mock('node:child_process', () => ({
  spawn: (_command: string, args: string[]) => {
    const child = Object.assign(new EventEmitter(), {
      stdout: new PassThrough(),
      stderr: new PassThrough(),
      stdin: new PassThrough(),
      kill: vi.fn(),
      pid: undefined,
    });
    boundary.calls.push({ args, child });
    queueMicrotask(() => boundary.route(args, child));
    return child;
  },
}));
import { defaultDockerRunner } from '../src/sandbox/docker-runner.js';

const ID = 'a'.repeat(64);
const INSTALL = 'bench_test';
let present = true;
let label = INSTALL;
let name = '';
let state = 'running';
const finish = (child: any, text = '', exit = 0) => {
  if (text) child.stdout.emit('data', Buffer.from(text));
  child.emit('close', exit);
};
const run = (extra = {}) =>
  defaultDockerRunner.run({
    image: 'local-fixture',
    cmd: ['cli'],
    supervision: { installId: INSTALL, cleanupTimeoutMs: 20, killGraceMs: 5 },
    ...extra,
  });
const removed = () => boundary.calls.filter((c) => c.args[0] === 'rm');
beforeEach(() => {
  vi.useFakeTimers();
  boundary.calls.length = 0;
  present = true;
  label = INSTALL;
  state = 'running';
  name = '';
  boundary.route = (args, child) => {
    if (args[0] === 'create') {
      name = args[args.indexOf('--name') + 1]!;
      finish(child, ID + '\n');
    } else if (args[0] === 'ps')
      finish(child, present ? `${ID}\t${name}\t${label}\t${state}\n` : '');
    else if (args[0] === 'rm') {
      present = false;
      finish(child);
    } else if (args[0] === 'start') finish(child, 'ANSWER');
    else finish(child);
  };
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('owned invocation lifecycle', () => {
  it('propagates the explicit install label, creates once, and awaits verified removal after success', async () => {
    const events: unknown[] = [];
    const out = await run({ onLifecycle: (event: unknown) => events.push(event) });
    expect(out.stdout).toBe('ANSWER');
    expect(out.cleanup).toMatchObject({ status: 'verified-absent', id: ID, installId: INSTALL });
    const create = boundary.calls.find((c) => c.args[0] === 'create')!;
    expect(create.args).toContain(`${INSTALL_LABEL}=${INSTALL}`);
    expect(create.args.filter((a) => a.startsWith(`${INSTALL_LABEL}=`))).toHaveLength(1);
    expect(name.startsWith(`${INSTALL}-cli-`)).toBe(true);
    expect(events).toContainEqual({ type: 'created', id: ID, name, installId: INSTALL });
    expect(removed()).toHaveLength(1);
    expect(removed()[0]!.args).toEqual(['rm', '-f', ID]);
    expect(boundary.calls.at(-1)?.args[0]).toBe('ps');
    expect(vi.getTimerCount()).toBe(0);
  });
  it('unowned decoys survive even with the exact journalled name', async () => {
    label = 'other_install';
    const out = await run();
    expect(removed()).toHaveLength(0);
    expect(boundary.calls.some((c) => c.args[0] === 'kill')).toBe(false);
    expect(out.cleanup?.status).toBe('failed');
    expect(out.stdout).toBe('ANSWER');
  });
  it.each(['daemon', 'state', 'malformed'])(
    '%s is unknown, never verified absent',
    async (reason) => {
      const original = boundary.route;
      boundary.route = (args, child) => {
        if (args[0] !== 'ps') return original(args, child);
        if (reason === 'daemon') finish(child, '', 1);
        else if (reason === 'malformed') finish(child, 'not a docker record');
        else {
          state = 'future-state';
          original(args, child);
        }
      };
      const out = await run();
      expect(out.cleanup?.status).toBe('unknown');
      expect(removed()).toHaveLength(0);
      expect(out.stdout).toBe('ANSWER');
    },
  );
  it('signal before create creates nothing and sends nothing', async () => {
    const out = await run({ signal: AbortSignal.abort() });
    expect(boundary.calls.some((c) => ['create', 'start', 'kill', 'rm'].includes(c.args[0]!))).toBe(
      false,
    );
    expect(out.stdout).toBe('');
  });
  it('cancel after create never starts or writes a prompt and awaits cleanup', async () => {
    const controller = new AbortController();
    const original = boundary.route;
    boundary.route = (args, child) => {
      original(args, child);
      if (args[0] === 'create') controller.abort();
    };
    const out = await run({ signal: controller.signal, stdinPrompt: 'PROMPT' });
    expect(boundary.calls.some((c) => c.args[0] === 'start')).toBe(false);
    expect(removed()).toHaveLength(1);
    expect(out.cleanup?.status).toBe('verified-absent');
  });
  it('bounded removal escalates to SIGKILL and retains the model outcome on cleanup failure', async () => {
    const original = boundary.route;
    boundary.route = (args, child) => {
      if (args[0] !== 'rm') original(args, child);
    };
    const pending = run();
    await vi.advanceTimersByTimeAsync(200);
    const out = await pending;
    expect(out.stdout).toBe('ANSWER');
    expect(out.exitCode).toBe(0);
    expect(out.cleanup?.status).toBe('failed');
    expect(
      boundary.calls.filter((c) => c.args[0] === 'kill').some((c) => c.args.includes('SIGKILL')),
    ).toBe(true);
    expect(
      removed().every((c) => c.child.kill.mock.calls.some((a: unknown[]) => a[0] === 'SIGKILL')),
    ).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });
  it('rejects a conflicting install label before creating anything', async () => {
    await expect(run({ labels: { [INSTALL_LABEL]: 'haive' } })).rejects.toThrow('install label');
    expect(boundary.calls).toHaveLength(0);
  });
  it('the raw byte hook precedes UTF-8 decoding and retains split characters', async () => {
    const raw: Buffer[] = [];
    const decoded: string[] = [];
    const bytes = Buffer.from('é🙂');
    const original = boundary.route;
    boundary.route = (args, child) => {
      if (args[0] !== 'start') return original(args, child);
      child.stdout.emit('data', bytes.subarray(0, 1));
      child.stdout.emit('data', bytes.subarray(1, 4));
      child.stdout.emit('data', bytes.subarray(4));
      child.emit('close', 0);
    };
    const out = await run({
      onOutputBytes: (_stream: string, b: Buffer) => raw.push(Buffer.from(b)),
      onStdoutChunk: (s: string) => decoded.push(s),
    });
    expect(Buffer.concat(raw)).toEqual(bytes);
    expect(decoded.join('')).toBe('é🙂');
    expect(out.stdout).toBe('é🙂');
  });
});

it('a renamed journalled ID or a same-name replacement never establishes absence and is never removed', async () => {
  const original = boundary.route;
  boundary.route = (args, child) => {
    if (args[0] !== 'ps') return original(args, child);
    const listedName = args.includes(`id=${ID}`) ? `${name}-renamed` : name;
    finish(child, `${ID}\t${listedName}\t${INSTALL}\trunning\n`);
  };
  const out = await run();
  expect(out.cleanup?.status).toBe('failed');
  expect(removed()).toHaveLength(0);
});

it('an unacknowledged create is unknown even when a successful listing currently finds no container', async () => {
  present = false;
  const original = boundary.route;
  boundary.route = (args, child) => {
    if (args[0] === 'create') {
      name = args[args.indexOf('--name') + 1]!;
      finish(child, '', 1);
    } else original(args, child);
  };
  const out = await run();
  expect(out.cleanup).toMatchObject({ status: 'unknown', reason: 'create-unacknowledged' });
  expect(boundary.calls.filter((c) => c.args[0] === 'create')).toHaveLength(1);
  expect(boundary.calls.some((c) => c.args[0] === 'start')).toBe(false);
  expect(removed()).toHaveLength(0);
});

it('a cleanup command rejection is contained and cannot erase a nonzero model outcome', async () => {
  const original = boundary.route;
  boundary.route = (args, child) => {
    if (args[0] === 'start') finish(child, 'PARTIAL', 23);
    else if (args[0] === 'rm') {
      child.emit('error', new Error('docker failed'));
      child.emit('close', 1);
    } else original(args, child);
  };
  const out = await run();
  expect(out.exitCode).toBe(23);
  expect(out.stdout).toBe('PARTIAL');
  expect(out.cleanup?.status).toBe('failed');
  expect(vi.getTimerCount()).toBe(0);
});

it('the supervised branch preserves the existing low-level output limit', async () => {
  const out = await run({ maxOutputBytes: 4 });
  expect(out.error).toBe('Docker output exceeded capture limit');
  expect(out.stdout).toBe('');
  expect(out.cleanup?.status).toBe('verified-absent');
});

it('cancellation while a create fence is waiting prevents the later create callback from launching Docker', async () => {
  const cancel = new AbortController();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const pending = run({
    signal: cancel.signal,
    guardCreate: async (create: () => Promise<unknown>) => {
      await gate;
      return create();
    },
  });
  await vi.advanceTimersByTimeAsync(0);
  cancel.abort();
  release();
  const out = await pending;
  expect(boundary.calls).toHaveLength(0);
  expect(out.stdout).toBe('');
});

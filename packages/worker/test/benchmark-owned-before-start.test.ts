import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { randomBytes, randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const boundary = vi.hoisted(() => ({
  calls: [] as { args: string[] }[],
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
    boundary.calls.push({ args });
    queueMicrotask(() => boundary.route(args, child));
    return child;
  },
}));
import { defaultDockerRunner } from '../src/sandbox/docker-runner.js';

const ID = 'c'.repeat(64);
const INSTALL = `bench_${randomBytes(4).toString('hex')}`;
let present = true;
let name = '';
const finish = (child: any, text = '', exit = 0) => {
  if (text) child.stdout.emit('data', Buffer.from(text));
  child.emit('close', exit);
};
const supervision = { installId: INSTALL, cleanupTimeoutMs: 20, killGraceMs: 5 };
const run = (extra: Record<string, unknown> = {}) =>
  defaultDockerRunner.run({
    image: 'local-fixture',
    cmd: ['cli'],
    supervision: { ...supervision, containerName: `${INSTALL}-cli-${randomUUID()}` },
    ...extra,
  });
const verbs = () => boundary.calls.map((c) => c.args[0]);
const settle = async () => {
  for (let i = 0; i < 20; i += 1) await Promise.resolve();
};

beforeEach(() => {
  boundary.calls.length = 0;
  present = true;
  name = '';
  boundary.route = (args, child) => {
    if (args[0] === 'create') {
      name = args[args.indexOf('--name') + 1]!;
      finish(child, ID + '\n');
    } else if (args[0] === 'ps')
      finish(child, present ? `${ID}\t${name}\t${INSTALL}\texited\n` : '');
    else if (args[0] === 'rm') {
      present = false;
      finish(child);
    } else finish(child, 'ANSWER');
  };
});
afterEach(() => {
  vi.restoreAllMocks();
});

describe('beforeStart on an owned container', () => {
  it('is awaited after create and the network connects, and holds docker start back', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const seen: { id: string; name: string }[] = [];
    const pending = run({
      connectNetworks: ['owned-net'],
      beforeStart: async (container: { id: string; name: string }) => {
        seen.push(container);
        await gate;
      },
    });
    await settle();
    expect(verbs()).toEqual(['create', 'network']);
    expect(seen).toEqual([{ id: ID, name }]);
    release();
    const out = await pending;
    expect(verbs().filter((v) => v === 'start')).toEqual(['start']);
    expect(verbs().indexOf('start')).toBeGreaterThan(verbs().indexOf('network'));
    expect(out.stdout).toBe('ANSWER');
    expect(out.cleanup).toMatchObject({ status: 'verified-absent', id: ID });
  });

  it('a rejecting hook starts nothing, reports no exit code and still removes the container', async () => {
    const out = await run({
      beforeStart: async () => {
        throw new Error('measurement refused');
      },
    });
    expect(verbs()).not.toContain('start');
    expect(out.exitCode).toBeNull();
    expect(out.error).toBeTruthy();
    expect(out.stdout).toBe('');
    expect(verbs()).toContain('rm');
    expect(out.cleanup).toMatchObject({ status: 'verified-absent', id: ID });
  });

  it('an abort while the hook is pending never starts the container and removes it', async () => {
    const controller = new AbortController();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const pending = run({
      signal: controller.signal,
      beforeStart: async () => {
        await gate;
      },
    });
    await settle();
    controller.abort();
    release();
    const out = await pending;
    expect(verbs()).not.toContain('start');
    expect(out.exitCode).toBeNull();
    expect(out.cleanup).toMatchObject({ status: 'verified-absent', id: ID });
  });

  it('a hook that never settles is bounded by the deadline: nothing starts and the container goes', async () => {
    const out = await run({ timeoutMs: 40, beforeStart: () => new Promise<void>(() => {}) });
    expect(verbs()).not.toContain('start');
    expect(out.exitCode).toBeNull();
    expect(out.timedOut).toBe(true);
    expect(verbs()).toContain('rm');
    expect(out.cleanup).toMatchObject({ status: 'verified-absent', id: ID });
  }, 3000);

  it('an abort unblocks a hook that never settles: nothing starts and the container goes', async () => {
    const controller = new AbortController();
    const pending = run({
      signal: controller.signal,
      beforeStart: () => new Promise<void>(() => {}),
    });
    await settle();
    controller.abort();
    const out = await pending;
    expect(verbs()).not.toContain('start');
    expect(out.exitCode).toBeNull();
    expect(out.timedOut).toBe(false);
    expect(out.cleanup).toMatchObject({ status: 'verified-absent', id: ID });
  }, 3000);

  it('without a hook the call order is unchanged', async () => {
    await run({ connectNetworks: ['owned-net'] });
    expect(verbs().filter((v) => ['create', 'network', 'start'].includes(v!))).toEqual([
      'create',
      'network',
      'start',
    ]);
  });

  it('is refused loud on a run without owned supervision, before any docker call', async () => {
    await expect(
      defaultDockerRunner.run({
        image: 'local-fixture',
        cmd: ['cli'],
        beforeStart: async () => {},
      }),
    ).rejects.toThrow(/beforeStart/);
    expect(boundary.calls).toHaveLength(0);
  });
});

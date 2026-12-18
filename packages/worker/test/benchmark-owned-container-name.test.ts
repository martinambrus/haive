import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { randomBytes, randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CONTAINER_FAMILY, INSTALL_LABEL } from '@haive/shared';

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

const ID = 'b'.repeat(64);
const INSTALL = `bench_${randomBytes(4).toString('hex')}`;
let present = true;
let name = '';
const finish = (child: any, text = '', exit = 0) => {
  if (text) child.stdout.emit('data', Buffer.from(text));
  child.emit('close', exit);
};
const run = (containerName?: string, extra = {}) =>
  defaultDockerRunner.run({
    image: 'local-fixture',
    cmd: ['cli'],
    supervision: {
      installId: INSTALL,
      cleanupTimeoutMs: 20,
      killGraceMs: 5,
      ...(containerName === undefined ? {} : { containerName }),
    },
    ...extra,
  });
const created = () => boundary.calls.filter((c) => c.args[0] === 'create');

beforeEach(() => {
  vi.useFakeTimers();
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
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('owner-supplied container name', () => {
  it('uses the supplied name as the exact --name of docker create and in the created event', async () => {
    const supplied = `${INSTALL}-helper-${randomUUID()}`;
    const events: any[] = [];
    const out = await run(supplied, { onLifecycle: (event: unknown) => events.push(event) });
    expect(created()).toHaveLength(1);
    const args = created()[0]!.args;
    expect(args[args.indexOf('--name') + 1]).toBe(supplied);
    expect(events).toContainEqual({ type: 'created', id: ID, name: supplied, installId: INSTALL });
    expect(out.cleanup).toMatchObject({ status: 'verified-absent', id: ID, name: supplied });
  });

  it('a crash after create with no created event delivered still names the container', async () => {
    const supplied = `${INSTALL}-cli-${randomUUID()}`;
    const journal = [supplied];
    await run(supplied, {
      onLifecycle: (event: any) => {
        if (event.type === 'created') throw new Error('crash before the created event is stored');
      },
    }).catch(() => undefined);
    expect(created()).toHaveLength(1);
    const args = created()[0]!.args;
    expect(journal).toContain(args[args.indexOf('--name') + 1]);
  });

  it.each([
    ['without the install dash prefix', () => `other-cli-${randomUUID()}`],
    ['with a regex character', () => `${INSTALL}-cli-a.b`],
    ['with an uppercase character', () => `${INSTALL}-CLI-x`],
    ['that is the prefix alone', () => `${INSTALL}-`],
    ['that is empty', () => ''],
    ['over 128 characters', () => `${INSTALL}-${'a'.repeat(128)}`],
  ])('refuses a name %s before any docker call', async (_why, make) => {
    await expect(run(make())).rejects.toThrow(/container name is not the owner install's/);
    expect(boundary.calls).toHaveLength(0);
  });

  it('mints as before when no name is supplied', async () => {
    await run();
    const args = created()[0]!.args;
    const minted = args[args.indexOf('--name') + 1]!;
    expect(new RegExp(`^${INSTALL}-${CONTAINER_FAMILY.cli}-[0-9a-f-]{36}$`).test(minted)).toBe(
      true,
    );
    expect(args).toContain(`${INSTALL_LABEL}=${INSTALL}`);
  });
});

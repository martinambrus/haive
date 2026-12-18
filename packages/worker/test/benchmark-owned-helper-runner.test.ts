import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { randomBytes, randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { INSTALL_LABEL } from '@haive/shared';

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
import type { OwnedSandboxResources } from '../src/sandbox/owned-resources.js';
import { ownedHelperRunner } from '../src/sandbox/owned-helper-runner.js';
import { fakeDockerRunner } from './fake-docker-runner.js';

const ID = 'c'.repeat(64);
const INSTALL = `bench_${randomBytes(4).toString('hex')}`;
const VOLUME = `${INSTALL}_auth_${randomBytes(3).toString('hex')}`;
const ROOT = `/srv/${randomBytes(4).toString('hex')}`;
const order: string[] = [];
let present = true;
let name = '';
const hooks = {
  reserve: vi.fn(async (role: string) => {
    order.push(`reserve:${role}`);
    return `${INSTALL}-${role}-${randomUUID()}`;
  }),
  created: vi.fn(),
  cleaned: vi.fn(),
};
const resources: OwnedSandboxResources = {
  installId: INSTALL,
  liveInstallId: 'live_a',
  labels: { 'haive.benchmark.owner': randomBytes(4).toString('hex') },
  wrappers: { volume: `${INSTALL}_w`, workerPath: `${ROOT}/w`, sandboxPath: '/haive/wrappers' },
  npmCacheVolume: `${INSTALL}_npm`,
  networks: {},
  caps: { memoryMb: 512, cpus: 0.5, pidsLimit: 64 },
  tmpfsBytes: 1024,
  owned: { volumes: [VOLUME], networks: [], bindRoots: [ROOT] },
  containers: hooks,
};
const supervision = { installId: INSTALL, cleanupTimeoutMs: 20, killGraceMs: 5 };
const finish = (child: any, text = '', exit = 0) => {
  if (text) child.stdout.emit('data', Buffer.from(text));
  child.emit('close', exit);
};

beforeEach(() => {
  vi.useFakeTimers();
  boundary.calls.length = 0;
  order.length = 0;
  hooks.reserve.mockClear();
  hooks.created.mockClear();
  hooks.cleaned.mockClear();
  present = true;
  name = '';
  boundary.route = (args, child) => {
    order.push(`docker:${args[0]}`);
    if (args[0] === 'create') {
      name = args[args.indexOf('--name') + 1]!;
      finish(child, ID + '\n');
    } else if (args[0] === 'ps')
      finish(child, present ? `${ID}\t${name}\t${INSTALL}\texited\n` : '');
    else if (args[0] === 'rm') {
      present = false;
      finish(child);
    } else finish(child, 'OUT');
  };
});
afterEach(() => {
  vi.useRealTimers();
});

describe('ownedHelperRunner', () => {
  it('creates a labelled, capped, offline container under the reserved name', async () => {
    const runner = ownedHelperRunner(resources, { supervision });
    const lifecycle: any[] = [];
    await runner.run({
      image: 'local-fixture',
      cmd: ['x'],
      mounts: [{ source: VOLUME, target: '/home/node/.gemini' }],
      onLifecycle: (event) => lifecycle.push(event),
    });
    const create = boundary.calls.find((c) => c.args[0] === 'create')!.args;
    const reserved = await hooks.reserve.mock.results[0]!.value;
    expect(create[create.indexOf('--name') + 1]).toBe(reserved);
    expect(order.indexOf('reserve:helper')).toBeLessThan(order.indexOf('docker:create'));
    expect(create).toContain('haive.benchmark.role=helper');
    expect(create).toContain(`haive.benchmark.owner=${resources.labels['haive.benchmark.owner']}`);
    expect(create).toContain(`${INSTALL_LABEL}=${INSTALL}`);
    const pair = (flag: string) => create[create.indexOf(flag) + 1];
    expect(pair('--memory')).toBe('512m');
    expect(pair('--memory-swap')).toBe('512m');
    expect(pair('--cpus')).toBe('0.500');
    expect(pair('--pids-limit')).toBe('64');
    expect(pair('--pull')).toBe('never');
    expect(pair('--network')).toBe('none');
    expect(hooks.created).toHaveBeenCalledWith(reserved, ID);
    expect(hooks.cleaned).toHaveBeenCalledWith(
      expect.objectContaining({ status: 'verified-absent', id: ID, name: reserved }),
    );
    expect(lifecycle).toContainEqual(expect.objectContaining({ type: 'created', id: ID }));
  });

  it('forces network none and pull never over what the caller asks', async () => {
    const runner = ownedHelperRunner(resources, { supervision });
    await runner.run({ image: 'local-fixture', cmd: ['x'], pull: 'always', network: 'none' });
    const create = boundary.calls.find((c) => c.args[0] === 'create')!.args;
    expect(create[create.indexOf('--pull') + 1]).toBe('never');
  });

  it('swallows a failing created or cleaned hook', async () => {
    hooks.created.mockRejectedValueOnce(new Error('journal down'));
    hooks.cleaned.mockImplementationOnce(() => {
      throw new Error('journal down');
    });
    const runner = ownedHelperRunner(resources, { supervision });
    await expect(runner.run({ image: 'local-fixture', cmd: ['x'] })).resolves.toMatchObject({
      stdout: 'OUT',
    });
  });

  it.each([
    ['a default-family volume', [{ source: 'haive_foreign', target: '/x' }]],
    ['an unowned volume', [{ source: `${INSTALL}_other`, target: '/x' }]],
    ['a bind outside the owned roots', [{ source: '/etc', target: '/x' }]],
  ])('refuses %s with no reserve and no docker call', async (_why, mounts) => {
    const base = fakeDockerRunner({ run: vi.fn() });
    const runner = ownedHelperRunner(resources, { supervision }, base);
    await expect(runner.run({ image: 'i', cmd: ['x'], mounts })).rejects.toMatchObject({
      name: 'ResourceRefusal',
    });
    expect(hooks.reserve).not.toHaveBeenCalled();
    expect(base.run).not.toHaveBeenCalled();
    expect(boundary.calls).toHaveLength(0);
  });

  it('refuses a network other than none before reserving', async () => {
    const base = fakeDockerRunner({ run: vi.fn() });
    const runner = ownedHelperRunner(resources, { supervision }, base);
    await expect(runner.run({ image: 'i', cmd: ['x'], network: 'bridge' })).rejects.toMatchObject({
      code: 'network_unowned',
    });
    expect(hooks.reserve).not.toHaveBeenCalled();
    expect(base.run).not.toHaveBeenCalled();
  });

  it.each([
    ['connectNetworks', { connectNetworks: ['n'] }],
    ['privateEnvNames', { privateEnvNames: ['DOCKER_HOST'] }],
    ['securityOpt', { securityOpt: ['seccomp=unconfined'] }],
    ['addHosts', { addHosts: ['h:127.0.0.1'] }],
    ['guardCreate', { guardCreate: async () => null }],
    ['capDrop', { capDrop: [] }],
    ['an unknown key', { somethingNew: true }],
    ['workdir', { workdir: '/' }],
    ['interactive', { interactive: true }],
    ['stdinInitial', { stdinInitial: 'x' }],
    ['readOnly', { readOnly: false }],
    ['a tmpfs mount', { mounts: [{ source: '', target: '/t', tmpfs: true as const }] }],
    ['a subpath mount', { mounts: [{ source: VOLUME, target: '/x', subpath: '../up' }] }],
    ['a mount target with options', { mounts: [{ source: VOLUME, target: '/x:rw,z' }] }],
  ])('refuses %s with no reserve, no journal entry and no base call', async (_why, extra) => {
    const base = fakeDockerRunner({ run: vi.fn() });
    const runner = ownedHelperRunner(resources, { supervision }, base);
    await expect(runner.run({ image: 'i', cmd: ['x'], ...extra } as never)).rejects.toMatchObject({
      name: 'ResourceRefusal',
    });
    expect(hooks.reserve).not.toHaveBeenCalled();
    expect(hooks.created).not.toHaveBeenCalled();
    expect(order).toEqual([]);
    expect(base.run).not.toHaveBeenCalled();
  });

  it('still runs the options the real callers pass', async () => {
    const base = fakeDockerRunner({
      run: vi.fn(async () => ({
        exitCode: 0,
        stdout: '',
        stderr: '',
        durationMs: 1,
        timedOut: false,
      })),
    });
    const runner = ownedHelperRunner(resources, { supervision }, base);
    await runner.run({
      image: 'i',
      cmd: ['x'],
      user: 'root',
      entrypoint: '',
      pull: 'never',
      network: 'none',
      mounts: [{ source: VOLUME, target: '/x', readOnly: true, kind: 'auth' }],
      env: { HOME: '/h' },
      timeoutMs: 15_000,
      maxOutputBytes: 100,
    });
    expect(base.run).toHaveBeenCalledWith(
      expect.objectContaining({
        user: 'root',
        entrypoint: '',
        env: { HOME: '/h' },
        timeoutMs: 15_000,
        maxOutputBytes: 100,
        network: 'none',
      }),
    );
  });

  it('refuses a run with no supervision', async () => {
    const base = fakeDockerRunner({ run: vi.fn() });
    const runner = ownedHelperRunner(resources, {}, base);
    await expect(runner.run({ image: 'i', cmd: ['x'] })).rejects.toMatchObject({
      code: 'label_conflict',
    });
    expect(hooks.reserve).not.toHaveBeenCalled();
    expect(base.run).not.toHaveBeenCalled();
  });

  it('lets a failed reserve refuse the create', async () => {
    hooks.reserve.mockRejectedValueOnce(new Error('no journal'));
    const base = fakeDockerRunner({ run: vi.fn() });
    const runner = ownedHelperRunner(resources, { supervision }, base);
    await expect(runner.run({ image: 'i', cmd: ['x'] })).rejects.toThrow('no journal');
    expect(base.run).not.toHaveBeenCalled();
  });

  it('refuses build, remove and every volume method; inspect delegates', async () => {
    const inspected = { exists: true };
    const base = fakeDockerRunner({ inspect: vi.fn(async () => inspected) as never });
    const runner = ownedHelperRunner(resources, { supervision }, base);
    await expect(runner.inspect('img')).resolves.toBe(inspected);
    const refused = { name: 'ResourceRefusal', code: 'resource_foreign' };
    await expect(runner.build({} as never)).rejects.toMatchObject(refused);
    await expect(runner.remove('x')).rejects.toMatchObject(refused);
    await expect(runner.volumeCreate('v')).rejects.toMatchObject(refused);
    await expect(runner.volumeExists('v')).rejects.toMatchObject(refused);
    await expect(runner.volumeRemove('v')).rejects.toMatchObject(refused);
    expect(runner.volumeLabel).toBeUndefined();
    expect(runner.volumeList).toBeUndefined();
    expect(runner.volumeHasContainers).toBeUndefined();
    expect(runner.removeStoppedContainersUsingVolume).toBeUndefined();
    expect(defaultDockerRunner).toBeDefined();
  });
});

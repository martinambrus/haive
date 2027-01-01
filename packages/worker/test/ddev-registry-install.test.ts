import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ exec: vi.fn() }));
vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  const { promisify } = await import('node:util');
  return { ...actual, execFile: Object.assign(vi.fn(), { [promisify.custom]: h.exec }) };
});

beforeEach(() => {
  vi.resetModules();
  h.exec.mockReset().mockResolvedValue({ stdout: '', stderr: '' });
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

it.each(['haive', 'tib_second'])('labels the registry cache for install %s', async (install) => {
  vi.stubEnv('HAIVE_INSTALL_ID', install);
  const { ensureDdevRegistryCache } = await import('../src/sandbox/ddev-runner.js');

  await ensureDdevRegistryCache();

  const args = h.exec.mock.calls
    .map(([, args]) => args as string[])
    .find((args) => args[0] === 'run')!;
  expect(args).toBeDefined();
  const labels = args.flatMap((arg, i) => (arg === '--label' ? [args[i + 1]] : []));
  expect(labels).toContain(`haive.install=${install}`);
  expect(labels).toContain('haive.role=ddev-registry-cache');
  expect(args[args.indexOf('--name') + 1]).toBe(`${install}-ddev-registry`);
});

it.each([false, true])('retries failed network attachment (adopt=%s)', async (adopt) => {
  vi.stubEnv('SANDBOX_NETWORK', 'sandbox-test');
  let exists = adopt;
  let connected = false;
  let fail = true;
  h.exec.mockImplementation(async (_bin: string, args: string[]) => {
    if (args[0] === 'ps') return { stdout: exists ? 'running\n' : '' };
    if (args[0] === 'inspect')
      return { stdout: JSON.stringify(connected ? { 'sandbox-test': {} } : { bridge: {} }) };
    if (args[0] === 'run') exists = true;
    if (args[0] === 'network') {
      if (fail) throw new Error('connect failed');
      connected = true;
    }
    return { stdout: '', stderr: '' };
  });
  const { ensureDdevRegistryCache } = await import('../src/sandbox/ddev-runner.js');
  await ensureDdevRegistryCache();
  expect(h.exec.mock.calls.filter(([, args]) => args[0] === 'network')).toHaveLength(1);
  fail = false;
  h.exec.mockClear();
  expect(await ensureDdevRegistryCache()).toBe(true);
  expect(h.exec.mock.calls.filter(([, args]) => args[0] === 'network')).toHaveLength(1);
  h.exec.mockClear();
  expect(await ensureDdevRegistryCache()).toBe(true);
  expect(h.exec).not.toHaveBeenCalled();
});

it('adopts an attached live registry without reconnecting', async () => {
  vi.stubEnv('SANDBOX_NETWORK', 'sandbox-test');
  h.exec.mockImplementation(async (_bin: string, args: string[]) => ({
    stdout: args[0] === 'ps' ? 'running\n' : JSON.stringify({ 'sandbox-test': {} }),
  }));
  const { ensureDdevRegistryCache } = await import('../src/sandbox/ddev-runner.js');
  expect(await ensureDdevRegistryCache()).toBe(true);
  expect(h.exec.mock.calls.some(([, args]) => args[0] === 'network')).toBe(false);
});

it('stays unready if a successful connect does not establish membership', async () => {
  vi.stubEnv('SANDBOX_NETWORK', 'sandbox-test');
  h.exec.mockImplementation(async (_bin: string, args: string[]) => ({
    stdout: args[0] === 'ps' ? 'running\n' : '{}',
  }));
  const { ensureDdevRegistryCache } = await import('../src/sandbox/ddev-runner.js');
  expect(await ensureDdevRegistryCache()).toBe(false);
  h.exec.mockClear();
  expect(await ensureDdevRegistryCache()).toBe(false);
  expect(h.exec).toHaveBeenCalled();
});

// Hold creation so a second caller arrives while the first attempt is in flight.
it.each([false, true])('shares a concurrent registry creation (fail=%s)', async (fail) => {
  vi.stubEnv('SANDBOX_NETWORK', '');
  let release!: () => void;
  let started!: () => void;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  const creating = new Promise<void>((resolve) => {
    started = resolve;
  });
  h.exec.mockImplementation(async (_bin: string, args: string[]) => {
    if (args[0] === 'run') {
      started();
      await held;
      if (fail) throw new Error('create failed');
    }
    return { stdout: '', stderr: '' };
  });
  const { ensureDdevRegistryCache } = await import('../src/sandbox/ddev-runner.js');
  const first = ensureDdevRegistryCache();
  await creating;
  const second = ensureDdevRegistryCache();
  release();
  expect(await Promise.all([first, second])).toEqual([!fail, !fail]);
  expect(h.exec.mock.calls.filter(([, args]) => args[0] === 'run')).toHaveLength(1);
  expect(h.exec.mock.calls.filter(([, args]) => args[0] === 'rm')).toHaveLength(1);
  h.exec.mockClear().mockResolvedValue({ stdout: '', stderr: '' });
  expect(await ensureDdevRegistryCache()).toBe(true);
  expect(h.exec.mock.calls.filter(([, args]) => args[0] === 'run')).toHaveLength(fail ? 1 : 0);
});

it.each([
  { connectFails: true, attached: true },
  { connectFails: false, attached: false },
  { connectFails: true, attached: false },
])(
  'logs only unconfirmed attachment ($connectFails, $attached)',
  async ({ connectFails, attached }) => {
    vi.stubEnv('SANDBOX_NETWORK', 'sandbox-test');
    const { logger } = await import('@haive/shared');
    const child = logger.child.bind(logger);
    const warn = vi.fn();
    vi.spyOn(logger, 'child').mockImplementation((bindings, options) => {
      const result = child(bindings, options);
      if (bindings.module === 'ddev-runner') vi.spyOn(result, 'warn').mockImplementation(warn);
      return result;
    });
    const error = Object.assign(new Error('connect failed with private detail'), { code: 'EFAIL' });
    let connecting = false;
    h.exec.mockImplementation(async (_bin: string, args: string[]) => {
      if (args[0] === 'ps') return { stdout: 'running\n' };
      if (args[0] === 'inspect')
        return { stdout: JSON.stringify(connecting && attached ? { 'sandbox-test': {} } : {}) };
      if (args[0] === 'network') {
        connecting = true;
        if (connectFails) throw error;
      }
      return { stdout: '', stderr: '' };
    });
    const { ensureDdevRegistryCache } = await import('../src/sandbox/ddev-runner.js');
    expect(await ensureDdevRegistryCache()).toBe(attached);
    if (attached) expect(warn).not.toHaveBeenCalled();
    else {
      expect(warn).toHaveBeenCalledTimes(1);
      expect(warn).toHaveBeenCalledWith(
        connectFails
          ? { sandboxNetwork: 'sandbox-test', cause: { name: 'Error', code: 'EFAIL' } }
          : { sandboxNetwork: 'sandbox-test' },
        'ddev registry cache network connect failed',
      );
    }
  },
);

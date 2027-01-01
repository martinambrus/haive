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
afterEach(() => vi.unstubAllEnvs());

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

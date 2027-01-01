import { randomBytes } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const boundary = vi.hoisted(() => ({ exec: vi.fn(), acquire: vi.fn() }));
vi.mock('node:child_process', async (original) => {
  const { promisify } = await import('node:util');
  return {
    ...(await original<typeof import('node:child_process')>()),
    execFile: Object.assign(vi.fn(), { [promisify.custom]: boundary.exec }),
  };
});
vi.mock('../src/sandbox/runner-probe.js', async (original) => ({
  ...(await original<typeof import('../src/sandbox/runner-probe.js')>()),
  taskRunnerId: boundary.acquire,
}));
import { runnerExec } from '../src/sandbox/ddev-runner.js';
import { appRunnerExec } from '../src/sandbox/app-runner.js';

beforeEach(() => {
  boundary.exec.mockReset().mockResolvedValue({ stdout: 'ok', stderr: '' });
  boundary.acquire.mockReset().mockResolvedValue('immutable-runner-id');
});
afterEach(() => vi.unstubAllEnvs());

const value = () => randomBytes(24).toString('hex');
const handle = { taskId: 'fixture-task', container: 'fixture-runner', projectDir: '/p' };

describe.each([
  { name: 'DDEV', run: runnerExec },
  { name: 'app', run: appRunnerExec },
])('$name private exec env', ({ run }) => {
  it('passes sign-in values by name, merging them over the parent env', async () => {
    const env = { HAIVE_APP_USERNAME: value(), HAIVE_APP_PASSWORD: value(), SETTING: value() };
    vi.stubEnv('HAIVE_APP_PASSWORD', value());
    vi.stubEnv('HAIVE_EXEC_PARENT_FIXTURE', value());
    await run(handle, 'login', { env, timeoutMs: 4567 });
    const [command, args, opts] = boundary.exec.mock.calls[0]!;
    expect(command).toBe('docker');
    expect(args).toContain('immutable-runner-id');
    for (const [key, secret] of Object.entries(env)) {
      expect(args[args.indexOf(key) - 1]).toBe('-e');
      expect(args.join('\0').includes(secret)).toBe(false);
      expect(opts.env?.[key] === secret).toBe(true);
    }
    expect(opts.env?.HAIVE_EXEC_PARENT_FIXTURE === process.env.HAIVE_EXEC_PARENT_FIXTURE).toBe(
      true,
    );
    expect(opts.timeout).toBe(4567);
  });

  it.each(['DOCKER_HOST', 'DOCKER_CONFIG', 'PATH', 'HOME', 'HTTPS_PROXY', 'DOCKER_AUTH_TOKEN'])(
    'refuses client name %s before acquisition or exec',
    async (key) => {
      const secret = value();
      const result = await run(handle, 'login', { env: { [key]: secret } }).catch((e) => e);
      expect(result).toMatchObject({ code: 'DOCKER_PRIVATE_ENV_REFUSED' });
      expect(String(result).includes(secret)).toBe(false);
      expect(boundary.acquire).not.toHaveBeenCalled();
      expect(boundary.exec).not.toHaveBeenCalled();
    },
  );
});

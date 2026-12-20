import { readFileSync, readdirSync } from 'node:fs';
import { afterEach, describe, expect, it } from 'vitest';
import { assertDaemonVisibleRoot, ROOT_CHECK_LIMITS } from '../src/benchmark/runtime-bind-root.js';
import { SANDBOX_UID, SANDBOX_GID } from '../src/sandbox/sandbox-identity.js';
import { FakeEgressDocker } from './support/benchmark-egress-fake-docker.js';
import { removeTempDirs, tempDir } from './support/benchmark-bench-support.js';

afterEach(removeTempDirs);
function world(mode: 'shared' | 'different' | 'missing' = 'shared') {
  const docker = new FakeEgressDocker();
  const root = tempDir('bench-root-check-');
  const image = `sha256:${'a'.repeat(64)}`;
  docker.addImage(image);
  docker.attach = (container) => {
    const mount = container.argv[container.argv.indexOf('--mount') + 1]!;
    const source = mount
      .split(',')
      .find((v) => v.startsWith('src='))!
      .slice(4);
    return mode === 'missing'
      ? { exitCode: 1, stdout: '' }
      : { stdout: mode === 'shared' ? readFileSync(source, 'utf8') : 'other-directory' };
  };
  const input = { root, docker: docker.port, image, liveInstallId: 'live_test' };
  return { docker, root, input };
}
describe('daemon-visible artifact root', () => {
  it('proves identical bytes with a single offline container and removes its exact id', async () => {
    const w = world();
    await assertDaemonVisibleRoot(w.input);
    const created = w.docker.calls.find((args) => args[0] === 'create')!;
    expect(created.slice(created.indexOf('--pull'), created.indexOf('--pull') + 2)).toEqual([
      '--pull',
      'never',
    ]);
    expect(created.slice(created.indexOf('--network'), created.indexOf('--network') + 2)).toEqual([
      '--network',
      'none',
    ]);
    expect(created[created.indexOf('--user') + 1]).toBe(`${SANDBOX_UID}:${SANDBOX_GID}`);
    expect(created.at(-1)).toBe('cat /probe');
    expect(w.docker.calls.filter((args) => args[0] === 'rm').map((args) => args.at(-1))).toEqual(
      w.docker.created.map((r) => r.id),
    );
    expect(w.docker.containers).toEqual([]);
    expect(readdirSync(w.root)).toEqual([]);
    expect(ROOT_CHECK_LIMITS).toEqual({
      totalMs: 20000,
      commandTimeoutMs: 10000,
      cleanup: { commandTimeoutMs: 10000, totalMs: 30000 },
    });
  });
  it.each(['different', 'missing'] as const)(
    'refuses a %s daemon directory and still removes its container',
    async (mode) => {
      const w = world(mode);
      await expect(assertDaemonVisibleRoot(w.input)).rejects.toThrow('bind_unavailable');
      expect(w.docker.containers).toEqual([]);
      expect(readdirSync(w.root)).toEqual([]);
    },
  );
  it.each(['create', 'start'] as const)(
    '%s failure leaves neither container nor scratch',
    async (stage) => {
      const w = world();
      w.docker.hooks.push({ match: (args) => args[0] === stage, action: 'fail' });
      await expect(assertDaemonVisibleRoot(w.input)).rejects.toThrow('bind_unavailable');
      expect(w.docker.containers).toEqual([]);
      expect(readdirSync(w.root)).toEqual([]);
    },
  );
  it('refuses mount-option delimiters before Docker', async () => {
    const w = world();
    await expect(
      assertDaemonVisibleRoot({ ...w.input, root: `${w.root},other=value` }),
    ).rejects.toThrow('bind_unavailable');
    expect(w.docker.calls).toEqual([]);
  });

  it('reports unverified cleanup and leaves the container and scratch', async () => {
    const w = world();
    for (const nth of [1, 2])
      w.docker.hooks.push({ match: (args) => args[0] === 'rm', action: 'fail', nth });
    await expect(assertDaemonVisibleRoot(w.input)).rejects.toMatchObject({
      code: 'cleanup_unverified',
    });
    expect(w.docker.containers).toHaveLength(1);
    expect(readdirSync(w.root)).toHaveLength(1);
    const id = w.docker.created[0]!.id;
    w.docker.hooks.length = 0;
    await w.docker.port(['rm', '-f', '-v', id]);
    expect(w.docker.containers).toEqual([]);
  });
});

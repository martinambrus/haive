import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { recoverExperimentResources } from '../src/benchmark/observation-recovery.js';
import {
  listRuntimeProbes,
  RUNTIME_PROBE_LIFETIME_MS,
} from '../src/benchmark/runtime-probe-journal.js';
import { runBenchCommand } from '../src/benchmark/bench-commands.js';
import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { assertDaemonVisibleRoot, ROOT_CHECK_LIMITS } from '../src/benchmark/runtime-bind-root.js';
import {
  ROOT_CHECK_BOUND_MS,
  ROOT_CHECK_FORGET_MS,
  ROOT_CHECK_TEARDOWN_MS,
} from '../src/benchmark/runtime-probe-limits.js';
import { SANDBOX_UID, SANDBOX_GID } from '../src/sandbox/sandbox-identity.js';
import { FakeEgressDocker } from './support/benchmark-egress-fake-docker.js';
import { FakeStore, removeTempDirs, tempDir } from './support/benchmark-bench-support.js';

afterEach(() => {
  vi.useRealTimers();
  removeTempDirs();
});
async function ageProbe(root: string) {
  const [probe] = await listRuntimeProbes(root);
  writeFileSync(
    path.join(root, `.runtime-probe-${probe!.observationId}.json`),
    JSON.stringify({
      ...probe,
      startedAt: new Date(Date.now() - RUNTIME_PROBE_LIFETIME_MS - 1).toISOString(),
    }),
  );
}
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
    expect(readdirSync(w.root)).toHaveLength(2);
    const id = w.docker.created[0]!.id;
    w.docker.hooks.length = 0;
    await w.docker.port(['rm', '-f', '-v', id]);
    expect(w.docker.containers).toEqual([]);
  });
});

it('T871-7 makes a leaked root probe discoverable by resource recovery', async () => {
  const w = world();
  for (const nth of [1, 2])
    w.docker.hooks.push({ match: (a) => a[0] === 'rm', action: 'fail', nth });
  await expect(assertDaemonVisibleRoot(w.input)).rejects.toMatchObject({
    code: 'cleanup_unverified',
  });
  const id = w.docker.created[0]!.id;
  w.docker.hooks.length = 0;
  await ageProbe(w.root);
  const report = await recoverExperimentResources({
    experimentId: randomUUID(),
    runIds: [],
    scopesParent: path.join(w.root, 'scopes'),
    probeRoot: w.root,
    docker: w.docker.port,
    liveInstallId: 'live_test',
  });
  expect(report).toMatchObject({ complete: true, checked: 1, recovered: 1 });
  expect(w.docker.containers).toEqual([]);
  expect(w.docker.calls.filter((a) => a[0] === 'rm').map((a) => a.at(-1))).toContain(id);
});

it('T871-7 persists the probe identity and container intent before Docker creates it', async () => {
  const w = world();
  await assertDaemonVisibleRoot({
    ...w.input,
    docker: async (args, opts) => {
      if (args[0] === 'create') {
        const [probe] = await listRuntimeProbes(w.root);
        expect(probe).toBeDefined();
        const dir = `obs-${probe!.observationId.replace(/-/g, '').slice(0, 20)}`;
        const entries = JSON.parse(readFileSync(path.join(w.root, dir, 'journal.json'), 'utf8'));
        expect(entries).toContainEqual(
          expect.objectContaining({ name: args[args.indexOf('--name') + 1], status: 'intended' }),
        );
      }
      return w.docker.port(args, opts);
    },
  });
  expect(await listRuntimeProbes(w.root)).toEqual([]);
});

it('T871-D3 refuses a probe UUID with no stored experiment and leaves its resources alone', async () => {
  const w = world();
  for (const nth of [1, 2])
    w.docker.hooks.push({ match: (a) => a[0] === 'rm', action: 'fail', nth });
  await expect(assertDaemonVisibleRoot(w.input)).rejects.toMatchObject({
    code: 'cleanup_unverified',
  });
  const [probe] = await listRuntimeProbes(w.root);
  w.docker.hooks.length = 0;
  const lines: unknown[] = [];
  const store = new FakeStore();
  expect(
    await runBenchCommand(
      ['recover', '--experiment', probe!.experimentId, '--artifact-root', w.root],
      {
        openStore: async () => store.handle(),
        recoverResources: (req) =>
          recoverExperimentResources({ ...req, docker: w.docker.port, liveInstallId: 'live_test' }),
        stdout: (line) => lines.push(JSON.parse(line)),
      },
    ),
  ).toBe(3);
  expect(lines).toEqual([{ result: 'refused', code: 'experiment_missing' }]);
  expect(w.docker.containers).toHaveLength(1);
  expect(await listRuntimeProbes(w.root)).toHaveLength(1);
  await w.docker.port(['rm', '-f', '-v', w.docker.created[0]!.id]);
});

it('T871-7 leaves a probe at the cutoff untouched and recovers it later', async () => {
  const w = world();
  for (const nth of [1, 2])
    w.docker.hooks.push({ match: (a) => a[0] === 'rm', action: 'fail', nth });
  await expect(assertDaemonVisibleRoot(w.input)).rejects.toMatchObject({
    code: 'cleanup_unverified',
  });
  const [probe] = await listRuntimeProbes(w.root);
  w.docker.hooks.length = 0;
  const input = {
    experimentId: randomUUID(),
    runIds: [],
    scopesParent: path.join(w.root, 'scopes'),
    probeRoot: w.root,
    docker: w.docker.port,
    liveInstallId: 'live_test',
  };
  const before = w.docker.calls.length;
  expect(
    await recoverExperimentResources({ ...input, stampedBefore: probe!.startedAt }),
  ).toMatchObject({
    complete: false,
    problems: [{ run: probe!.observationId, code: 'recover_live' }],
  });
  expect(w.docker.calls).toHaveLength(before);
  expect(w.docker.containers).toHaveLength(1);
  await ageProbe(w.root);
  expect(await recoverExperimentResources(input)).toMatchObject({ complete: true, recovered: 1 });
  expect(w.docker.containers).toEqual([]);
});

it('T871-D1 leaves a fresh cross-experiment probe live and recovers it only after its lifetime', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  expect(ROOT_CHECK_FORGET_MS).toBe(10_000);
  expect(ROOT_CHECK_TEARDOWN_MS).toBe(70_000);
  expect(ROOT_CHECK_BOUND_MS).toBe(90_000);
  expect(RUNTIME_PROBE_LIFETIME_MS).toBe(ROOT_CHECK_BOUND_MS + ROOT_CHECK_TEARDOWN_MS);
  const w = world();
  for (const nth of [1, 2])
    w.docker.hooks.push({ match: (a) => a[0] === 'rm', action: 'fail', nth });
  await expect(assertDaemonVisibleRoot(w.input)).rejects.toMatchObject({
    code: 'cleanup_unverified',
  });
  w.docker.hooks.length = 0;
  const [probe] = await listRuntimeProbes(w.root);
  const input = {
    experimentId: randomUUID(),
    runIds: [],
    scopesParent: path.join(w.root, 'scopes'),
    probeRoot: w.root,
    docker: w.docker.port,
    liveInstallId: 'live_test',
  };
  const before = w.docker.calls.length;
  expect(await recoverExperimentResources(input)).toMatchObject({
    complete: false,
    checked: 1,
    recovered: 0,
    problems: [{ run: probe!.observationId, status: 'unverified', code: 'recover_live' }],
  });
  expect(w.docker.calls).toHaveLength(before);
  expect(w.docker.containers).toHaveLength(1);
  expect(await listRuntimeProbes(w.root)).toEqual([probe]);
  vi.setSystemTime(Date.parse(probe!.startedAt) + ROOT_CHECK_BOUND_MS + 1);
  expect(await recoverExperimentResources(input)).toMatchObject({
    complete: false,
    recovered: 0,
    problems: [{ code: 'recover_live' }],
  });
  expect(w.docker.calls).toHaveLength(before);
  vi.setSystemTime(Date.parse(probe!.startedAt) + RUNTIME_PROBE_LIFETIME_MS);
  expect(await recoverExperimentResources(input)).toMatchObject({
    complete: false,
    recovered: 0,
    problems: [{ code: 'recover_live' }],
  });
  expect(w.docker.calls).toHaveLength(before);
  await ageProbe(w.root);
  expect(await recoverExperimentResources(input)).toMatchObject({ complete: true, recovered: 1 });
  expect(w.docker.containers).toEqual([]);
  expect(await listRuntimeProbes(w.root)).toEqual([]);
});

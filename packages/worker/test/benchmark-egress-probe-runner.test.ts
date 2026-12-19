import { randomBytes, randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  PROBE_ENV_CHECKS,
  PROBE_ENV_PROXY,
  PROBE_SCRIPT,
  serializeChecks,
  standardPlan,
  type ProbeCheck,
} from '../src/benchmark/egress-probe.js';
import { dockerProbeRunner } from '../src/benchmark/egress-probe-runner.js';
import { EgressRefusal } from '../src/benchmark/egress-refusal.js';
import { buildEgressScope, type EgressScope } from '../src/benchmark/egress-scope.js';
import {
  ResourceJournal,
  containerReservations,
  ownershipLabels,
  resolveIdentity,
} from '../src/benchmark/resource-owner.js';
import { FakeEgressDocker } from './support/benchmark-egress-fake-docker.js';

const IMAGE = `sha256:${randomBytes(32).toString('hex')}`;
const SANDBOX = `sha256:${randomBytes(32).toString('hex')}`;
const CONFIG = 'http_port 3128\nacl allowed dstdomain .example.test\n';

afterEach(() => {
  vi.useRealTimers();
});

const isStartAttached = (a: string[]) => a[0] === 'start' && a[1] === '-a';
const isRm = (a: string[]) => a[0] === 'rm';

async function world() {
  const identity = resolveIdentity(
    { owner: 't867g-test', experiment: randomUUID(), observation: randomUUID() },
    'live_a',
  );
  const journal = new ResourceJournal(identity);
  const fake = new FakeEgressDocker();
  fake.addImage(IMAGE);
  const containers = containerReservations(journal);
  const scope: EgressScope = await buildEgressScope({
    docker: fake.port,
    journal,
    containers,
    gatewayImageId: IMAGE,
    config: CONFIG,
  });
  const checks: ProbeCheck[] = [
    { id: 'pos-a', polarity: 'positive', kind: 'tcp', host: scope.gateway.address, port: 3128 },
    { id: 'neg-a', polarity: 'negative', kind: 'dns', host: 'example.com', port: 0 },
  ];
  const runner = (limits: Parameters<typeof dockerProbeRunner>[0]['limits'] = {}) =>
    dockerProbeRunner({
      docker: fake.port,
      journal,
      containers,
      imageId: SANDBOX,
      limits,
    });
  const run = () => ({
    network: scope.network,
    proxyAddress: scope.gateway.address,
    proxyEnv: scope.proxyEnv,
    checks,
  });
  const before = fake.calls.length;
  const probeEntries = () => journal.entries().filter((e) => e.role === 'probe');
  return { identity, journal, fake, scope, checks, runner, run, before, probeEntries };
}
type World = Awaited<ReturnType<typeof world>>;

const failed = async (p: Promise<unknown>): Promise<EgressRefusal> => {
  const e = await p.then(
    () => undefined,
    (x: unknown) => x,
  );
  expect(e).toBeInstanceOf(EgressRefusal);
  return e as EgressRefusal;
};

const probeContainers = (w: World) => w.fake.containers.filter((c) => c.flags.labels);
const onlyScopeStands = (w: World) => {
  expect(w.fake.containers.map((c) => c.id)).toEqual([w.scope.gateway.id]);
  expect(w.fake.networks).toHaveLength(2);
};

describe('dockerProbeRunner', () => {
  it('creates the probe container with exactly this argv', async () => {
    const w = await world();
    w.fake.attach = () => ({ stdout: 'pos-a\topen\n' });
    await w.runner()(w.run());
    const create = w.fake.calls.slice(w.before).find((a) => a[0] === 'create')!;
    const entry = w.probeEntries()[0]!;
    const labels = Object.entries(ownershipLabels(w.identity, 'probe')).flatMap(([k, v]) => [
      '--label',
      `${k}=${v}`,
    ]);
    const envKeys = Object.keys(w.scope.proxyEnv).sort();
    expect(envKeys).toEqual([
      'HTTPS_PROXY',
      'HTTP_PROXY',
      'NO_PROXY',
      'http_proxy',
      'https_proxy',
      'no_proxy',
    ]);
    expect(create).toEqual([
      'create',
      '--pull',
      'never',
      '--name',
      entry.name,
      '--network',
      w.scope.network.name,
      ...labels,
      '--read-only',
      '--tmpfs',
      '/tmp:rw,noexec,nosuid,size=4m',
      '--cap-drop',
      'ALL',
      '--security-opt',
      'no-new-privileges',
      '--memory',
      '256m',
      '--pids-limit',
      '512',
      '--sysctl',
      'net.ipv6.conf.all.disable_ipv6=1',
      ...envKeys.flatMap((k) => ['--env', `${k}=${w.scope.proxyEnv[k]}`]),
      '--env',
      `${PROBE_ENV_PROXY}=${w.scope.gateway.address}:3128`,
      '--env',
      `${PROBE_ENV_CHECKS}=${serializeChecks(w.checks)}`,
      '--entrypoint',
      '/bin/bash',
      SANDBOX,
      '-c',
      PROBE_SCRIPT,
    ]);
  });

  it('journals the intent before the create and the id after, runs start -a and returns the rows', async () => {
    const w = await world();
    const seen: Array<string | undefined> = [];
    w.fake.onCall = (args) => {
      if (args[0] === 'create') {
        const name = args[args.indexOf('--name') + 1];
        const e = w.journal.entries().find((x) => x.name === name);
        seen.push(`${e?.status}:${e?.id}`);
      }
    };
    w.fake.attach = () => ({ stdout: 'pos-a\topen\nneg-a\tunresolved\n' });
    const out = await w.runner()(w.run());
    expect(seen).toEqual(['intended:undefined']);
    expect(out).toEqual({ stdout: 'pos-a\topen\nneg-a\tunresolved\n' });
    const made = w.fake.created.find(
      (c) => c.kind === 'container' && c.name !== w.scope.gateway.name,
    )!;
    const calls = w.fake.calls.slice(w.before);
    expect(calls.filter(isStartAttached)).toEqual([['start', '-a', made.id]]);
    expect(calls.filter(isRm)).toEqual([['rm', '-f', '-v', made.id]]);
    expect(w.probeEntries().map((e) => [e.id, e.status])).toEqual([[made.id, 'removed']]);
    onlyScopeStands(w);
  });

  it('removes the exact container when start fails', async () => {
    const w = await world();
    w.fake.hooks.push({ match: isStartAttached, action: 'fail' });
    const err = await failed(w.runner()(w.run()));
    expect([err.code, err.detail]).toEqual(['egress_probe_unavailable', 'start']);
    expect(w.fake.calls.filter(isRm)).toHaveLength(1);
    expect(w.probeEntries().map((e) => e.status)).toEqual(['removed']);
    onlyScopeStands(w);
  });

  it('refuses a probe that exits 1 and still removes the container', async () => {
    const w = await world();
    w.fake.attach = () => ({ stdout: 'pos-a\topen\n', exitCode: 1 });
    const err = await failed(w.runner()(w.run()));
    expect([err.code, err.detail]).toEqual(['egress_probe_unavailable', 'start']);
    expect(w.probeEntries().map((e) => e.status)).toEqual(['removed']);
    onlyScopeStands(w);
  });

  it('a hanging start ends at its call timer and the container is removed', async () => {
    vi.useFakeTimers();
    const w = await world();
    w.fake.hooks.push({ match: isStartAttached, action: 'hang' });
    const p = failed(w.runner({ commandTimeoutMs: 1_000 })(w.run()));
    for (let i = 0; i < 20 && !w.fake.calls.some(isStartAttached); i += 1) {
      await vi.advanceTimersByTimeAsync(0);
    }
    expect(w.fake.calls.some(isStartAttached)).toBe(true);
    await vi.advanceTimersByTimeAsync(1_000);
    const err = await p;
    expect([err.code, err.detail]).toEqual(['egress_probe_unavailable', 'start']);
    expect(w.probeEntries().map((e) => e.status)).toEqual(['removed']);
    onlyScopeStands(w);
  });

  it('the total probe timer ends a hanging start with egress_deadline', async () => {
    vi.useFakeTimers();
    const w = await world();
    w.fake.hooks.push({ match: isStartAttached, action: 'hang' });
    const p = failed(w.runner({ commandTimeoutMs: 60_000, probeMs: 2_000 })(w.run()));
    for (let i = 0; i < 20 && !w.fake.calls.some(isStartAttached); i += 1) {
      await vi.advanceTimersByTimeAsync(0);
    }
    await vi.advanceTimersByTimeAsync(2_000);
    expect((await p).code).toBe('egress_deadline');
    expect(w.probeEntries().map((e) => e.status)).toEqual(['removed']);
    onlyScopeStands(w);
  });

  it('the caller signal ends a hanging start and the container is removed', async () => {
    const w = await world();
    w.fake.hooks.push({ match: isStartAttached, action: 'hang' });
    const ac = new AbortController();
    const p = failed(w.runner({ signal: ac.signal })(w.run()));
    for (let i = 0; i < 50 && !w.fake.calls.some(isStartAttached); i += 1) {
      await new Promise((r) => setImmediate(r));
    }
    expect(w.fake.calls.some(isStartAttached)).toBe(true);
    ac.abort();
    expect((await p).code).toBe('egress_deadline');
    expect(w.probeEntries().map((e) => e.status)).toEqual(['removed']);
    onlyScopeStands(w);
  });

  it('an unverified removal wins over the probe error and the entry stays unverified', async () => {
    const w = await world();
    w.fake.hooks.push({ match: isStartAttached, action: 'fail' });
    w.fake.hooks.push({ match: isRm, action: 'fail' });
    const err = await failed(w.runner()(w.run()));
    expect([err.code, err.detail]).toEqual(['egress_cleanup_unverified', 'probe']);
    expect(w.probeEntries().map((e) => e.status)).toEqual(['unverified']);
  });

  it('an unverified removal after a good probe is refused too', async () => {
    const w = await world();
    w.fake.attach = () => ({ stdout: 'pos-a\topen\n' });
    w.fake.hooks.push({ match: isRm, action: 'fail' });
    const err = await failed(w.runner()(w.run()));
    expect([err.code, err.detail]).toEqual(['egress_cleanup_unverified', 'probe']);
  });

  it('a failed create is egress_probe_unavailable create and leaves nothing behind', async () => {
    const w = await world();
    w.fake.hooks.push({ match: (a) => a[0] === 'create', action: 'fail' });
    const err = await failed(w.runner()(w.run()));
    expect([err.code, err.detail]).toEqual(['egress_probe_unavailable', 'create']);
    expect(w.fake.calls.some(isStartAttached)).toBe(false);
    expect(w.probeEntries().map((e) => e.status)).toEqual(['removed']);
    onlyScopeStands(w);
  });

  it('creates nothing when the check plan is refused', async () => {
    const w = await world();
    const dup = [w.checks[0]!, w.checks[0]!];
    const err = await failed(w.runner()({ ...w.run(), checks: dup }));
    expect(err.code).toBe('egress_probe_unavailable');
    expect(w.fake.calls).toHaveLength(w.before);
    expect(w.probeEntries()).toEqual([]);
  });

  it('works with the standard plan', async () => {
    const w = await world();
    const plan = standardPlan({
      gatewayAddress: w.scope.gateway.address,
      networkGateway: '172.30.9.1',
      upstreamAddress: '172.30.8.2',
      allowedHost: 'api.example.test',
    });
    w.fake.attach = () => ({ stdout: '' });
    await w.runner()({ ...w.run(), checks: plan });
    expect(probeContainers(w)).toHaveLength(1);
  });
});

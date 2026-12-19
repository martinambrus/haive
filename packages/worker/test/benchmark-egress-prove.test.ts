import { randomBytes, randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { checkSquidConformance } from '../src/benchmark/egress-conformance.js';
import { allowlistIdentity, egressProfile } from '../src/benchmark/egress-profile.js';
import { dockerProbeRunner, type ProbeRunner } from '../src/benchmark/egress-probe-runner.js';
import { GATEWAY_ACCESS_LOG_PATH } from '../src/sandbox/squid-config.js';
import { provenEgressScope } from '../src/benchmark/egress-prove.js';
import {
  GATEWAY_PROBE_PORT,
  probeIdentity,
  standardPlan,
  type ProbeCheck,
} from '../src/benchmark/egress-probe.js';
import { verifyEvidenceRecord } from '../src/benchmark/egress-proof.js';
import { EgressRefusal } from '../src/benchmark/egress-refusal.js';
import { EgressBuildFailure } from '../src/benchmark/egress-scope.js';
import { verifyJudgeIsolation } from '../src/benchmark/judge-evidence.js';
import type { JudgeIsolationFacts } from '../src/benchmark/judge-exec.js';
import {
  ResourceJournal,
  containerReservations,
  resolveIdentity,
} from '../src/benchmark/resource-owner.js';
import {
  FakeEgressDocker,
  type FakeContainer,
  type FakeHook,
} from './support/benchmark-egress-fake-docker.js';

vi.mock('../src/benchmark/egress-conformance.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/benchmark/egress-conformance.js')>();
  return { ...actual, checkSquidConformance: vi.fn(actual.checkSquidConformance) };
});

const IMAGE = `sha256:${randomBytes(32).toString('hex')}`;
const SANDBOX = `sha256:${randomBytes(32).toString('hex')}`;
const profile = egressProfile('claude-code');
const HOST = profile.domains.find((d) => !d.startsWith('*'))!;
const FORBIDDEN = [{ host: '10.9.9.9', port: 5432 }];

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

const isRm = (a: string[]) => a[0] === 'rm' || (a[0] === 'network' && a[1] === 'rm');
const isLogs = (a: string[]) => a[0] === 'exec' && a[2] === 'cat';

const outcomeOf = (c: { id: string; kind: string; polarity?: string }): string => {
  if (c.id.startsWith('pos-')) {
    return { tcp: 'open', dns: 'resolved', connect: 'http-200', get: 'http-200' }[c.kind]!;
  }
  return { tcp: 'closed', dns: 'unresolved', connect: 'http-403', get: 'http-403' }[c.kind]!;
};
const passing = (checks: readonly ProbeCheck[]): string =>
  checks.map((c) => `${c.id}\t${outcomeOf(c)}`).join('\n') + '\n';

const logLine = (target: string, status: string) =>
  `1700000000.100 172.30.1.5 CONNECT ${target} ${status} TCP_TUNNEL`;
const goodLog =
  [logLine(`${HOST}:443`, '200'), logLine('example.com:443', '403')].join('\n') + '\n';

function world() {
  const identity = resolveIdentity(
    { owner: 't867g-test', experiment: randomUUID(), observation: randomUUID() },
    'live_a',
  );
  const journal = new ResourceJournal(identity);
  const fake = new FakeEgressDocker();
  fake.addImage(IMAGE);
  fake.logsOf = () => ({ stdout: goodLog });
  const containers = containerReservations(journal);
  const seen: Array<Parameters<ProbeRunner>[0]> = [];
  const probe: ProbeRunner = async (run) => {
    seen.push(run);
    return { stdout: passing(run.checks) };
  };
  const input = (extra: Record<string, unknown> = {}) => ({
    docker: fake.port,
    journal,
    containers,
    gatewayImageId: IMAGE,
    profile,
    plan: { allowedHost: HOST, forbidden: FORBIDDEN },
    probe,
    ...extra,
    limits: { sleep: async () => undefined, ...(extra.limits as object | undefined) },
  });
  return { identity, journal, fake, containers, input, seen };
}
type World = ReturnType<typeof world>;

async function failure(w: World, extra: Record<string, unknown> = {}): Promise<EgressBuildFailure> {
  const err = await provenEgressScope(w.input(extra) as never).then(
    () => undefined,
    (e: unknown) => e,
  );
  expect(err).toBeInstanceOf(EgressBuildFailure);
  return err as EgressBuildFailure;
}

const expectEmpty = (w: World, err: EgressBuildFailure) => {
  expect(err.cleanup.status).toBe('verified-absent');
  expect(w.fake.isEmpty()).toBe(true);
  expect(w.journal.entries().every((e) => e.status === 'removed')).toBe(true);
};

const isolation = (network: unknown): JudgeIsolationFacts =>
  ({
    scratch: { cwd: 'a', home: 'b', session: 'c', empty: true },
    steering: { steerable: false, stdinInitial: false, interactive: false },
    mcp: { configured: [] },
    network,
    mounts: [],
    delivered: { promptSha256: 'p' },
    created: { containers: ['one'], volumes: [] },
    removed: { containers: [], volumes: [] },
    image: { id: 'img', configSha256: 'cfg' },
  }) as unknown as JudgeIsolationFacts;

describe('provenEgressScope success', () => {
  it('returns the scope and a proof whose fact and evidence verify; the probe container is gone', async () => {
    const w = world();
    const out = await provenEgressScope(w.input() as never);
    const { scope, proof } = out;
    const id = allowlistIdentity(profile, IMAGE);
    expect(proof.fact).toMatchObject({
      mode: 'gateway',
      network: scope.network.name,
      internal: true,
      hostAddress: 'inhibited',
      gatewayContainerId: scope.gateway.id,
      allowlistHash: id.hash,
      proxyEnv: scope.proxyEnv,
    });
    expect(
      verifyJudgeIsolation(isolation(proof.fact), {
        profile: { imageIdentity: 'img', configSha256: 'cfg', egressHash: id.hash },
        usedScratch: new Set(),
        sharedReadOnlyVolumes: [],
        promptSha256: 'p',
      }),
    ).toEqual([]);
    expect(verifyEvidenceRecord(proof.evidence)).toBe(true);
    expect(proof.evidence).toMatchObject({
      allowlistHash: id.hash,
      configSha256: id.configSha256,
      gatewayImageId: IMAGE,
      proxyEnv: scope.proxyEnv,
      accessLog: proof.accessLog,
    });
    expect(proof.probe.ok).toBe(true);
    expect(proof.accessLog.rows).toEqual([
      { host: HOST, port: 443, status: '200', count: 1 },
      { host: 'example.com', port: 443, status: '403', count: 1 },
    ]);
    const identityOfProbe = probeIdentity(w.seen[0]!.checks);
    expect(proof.evidence.probe).toMatchObject(identityOfProbe);
    expect(w.fake.containers.map((c) => c.id)).toEqual([scope.gateway.id]);
    expect(w.fake.networks).toHaveLength(2);
    const td = await scope.teardown();
    expect(td.status).toBe('verified-absent');
    expect(w.fake.isEmpty()).toBe(true);
  });

  it('hands the probe the measured addresses, the plan host and the forbidden list', async () => {
    const w = world();
    const { scope } = await provenEgressScope(w.input() as never);
    const run = w.seen[0]!;
    const upLeg = (
      scope.inspect.gateway as {
        NetworkSettings: { Networks: Record<string, { IPAddress: string }> };
      }
    ).NetworkSettings.Networks[scope.upstream.name]!.IPAddress;
    const ipam = (scope.inspect.network as { IPAM: { Config: Array<{ Gateway?: string }> } }).IPAM;
    expect(ipam.Config[0]!.Gateway).toBeUndefined();
    expect(run.network).toEqual(scope.network);
    expect(run.proxyAddress).toBe(scope.gateway.address);
    expect(run.proxyEnv).toEqual(scope.proxyEnv);
    expect(run.checks).toEqual(
      standardPlan({
        gatewayAddress: scope.gateway.address,
        networkGateway: ipam.Config[0]!.Gateway,
        upstreamAddress: upLeg,
        allowedHost: HOST,
        forbidden: FORBIDDEN,
      }),
    );
    expect(GATEWAY_PROBE_PORT).toBe(3128);
  });

  it('reads the access log file through exec, never through docker logs', async () => {
    const w = world();
    const { scope } = await provenEgressScope(w.input() as never);
    const reads = w.fake.calls.filter(isLogs);
    expect(reads.length).toBeGreaterThan(0);
    for (const call of reads) {
      expect(call).toEqual(['exec', scope.gateway.id, 'cat', GATEWAY_ACCESS_LOG_PATH]);
    }
    expect(w.fake.calls.some((a) => a[0] === 'logs')).toBe(false);
  });

  it('keeps reading after the positive row until two reads agree, so a late denied row is caught', async () => {
    const w = world();
    let reads = 0;
    w.fake.logsOf = () => {
      reads += 1;
      return { stdout: reads === 1 ? goodLog : goodLog + logLine('example.com:443', '200') + '\n' };
    };
    const err = await failure(w);
    expect([err.code, err.detail]).toEqual(['egress_host_reachable', 'neg-proxy-example']);
    expect(reads).toBe(3);
    expectEmpty(w, err);
  });

  it('a valid extraNoProxy builds a scope whose proxy env carries it', async () => {
    const w = world();
    const { scope } = await provenEgressScope(w.input({ extraNoProxy: ['broker'] }) as never);
    expect(scope.proxyEnv.NO_PROXY?.split(',')).toContain('broker');
    expect(scope.proxyEnv.no_proxy?.split(',')).toContain('broker');
    await scope.teardown();
  });

  it('settles after exactly two identical reads when the log is stable', async () => {
    const w = world();
    const out = await provenEgressScope(w.input() as never);
    expect(w.fake.calls.filter(isLogs)).toHaveLength(2);
    await out.scope.teardown();
  });

  it('works end to end with the docker probe runner and ends with its container removed', async () => {
    const w = world();
    w.fake.attach = (c: FakeContainer) => {
      const env = c.flags.env.find((e) => e.startsWith('HAIVE_PROBE_CHECKS='))!.slice(19);
      const checks = env.split('\n').map((l) => {
        const [id, kind] = l.split(' ');
        return { id: id!, kind: kind! };
      });
      return { stdout: checks.map((c2) => `${c2.id}\t${outcomeOf(c2)}`).join('\n') + '\n' };
    };
    const probe = dockerProbeRunner({
      docker: w.fake.port,
      journal: w.journal,
      containers: w.containers,
      imageId: SANDBOX,
    });
    const { scope } = await provenEgressScope(w.input({ probe }) as never);
    const rms = w.fake.calls.filter(isRm);
    expect(rms).toHaveLength(1);
    expect(w.fake.containers.map((c) => c.id)).toEqual([scope.gateway.id]);
    const probeEntry = w.journal.entries().find((e) => e.role === 'probe')!;
    expect(probeEntry.status).toBe('removed');
    await scope.teardown();
    expect(w.fake.isEmpty()).toBe(true);
  });
});

describe('provenEgressScope refusals', () => {
  it('a nonconforming config creates nothing', async () => {
    const w = world();
    vi.mocked(checkSquidConformance).mockReturnValueOnce({
      ok: false,
      violations: [{ code: 'allow_unconditional', line: 1 }],
    });
    const err = await failureOrRefusal(w, {});
    expect([err.code, err.detail]).toEqual(['egress_config_nonconforming', 'allow_unconditional']);
    expect(w.fake.calls).toEqual([]);
    expect(w.journal.entries()).toEqual([]);
  });

  it('an allowed host outside the profile is egress_allowlist_invalid, before any docker call', async () => {
    const w = world();
    const err = (await failureOrRefusal(w, { plan: { allowedHost: 'not-in-profile.test' } }))!;
    expect(err.code).toBe('egress_allowlist_invalid');
    expect(w.fake.calls).toEqual([]);
  });

  it('a wildcard allowed host is egress_allowlist_invalid', async () => {
    const w = world();
    const err = (await failureOrRefusal(w, { plan: { allowedHost: '*.anthropic.com' } }))!;
    expect(err.code).toBe('egress_allowlist_invalid');
    expect(w.fake.calls).toEqual([]);
  });

  const rows: Array<{
    label: string;
    arrange: (w: World) => Record<string, unknown> | void;
    code: string;
    detail?: string;
  }> = [
    {
      label: 'docker reports a privileged gateway',
      arrange: (w) => {
        w.fake.rewrite = (args, r) => {
          if (args[0] !== 'inspect' || args[1] !== '--type') return r;
          const [c] = JSON.parse(r.stdout) as Array<{ HostConfig: { Privileged: boolean } }>;
          c!.HostConfig.Privileged = true;
          return { ...r, stdout: JSON.stringify([c]) };
        };
      },
      code: 'egress_construction_invalid',
      detail: 'gateway.HostConfig.Privileged',
    },
    {
      label: 'the probe is blind',
      arrange: (w) => {
        const probe: ProbeRunner = async (run) => {
          w.seen.push(run);
          return {
            stdout: passing(run.checks).replace('pos-gateway-tcp\topen', 'pos-gateway-tcp\tclosed'),
          };
        };
        return { probe };
      },
      code: 'egress_probe_blind',
      detail: 'pos-gateway-tcp',
    },
    {
      label: 'a denied target is reachable',
      arrange: (w) => {
        const probe: ProbeRunner = async (run) => {
          w.seen.push(run);
          return {
            stdout: passing(run.checks).replace(
              'neg-internet-tcp\tclosed',
              'neg-internet-tcp\topen',
            ),
          };
        };
        return { probe };
      },
      code: 'egress_host_reachable',
      detail: 'neg-internet-tcp',
    },
    {
      label: 'the probe printed nothing',
      arrange: () => ({ probe: async () => ({ stdout: '' }) }),
      code: 'egress_probe_unavailable',
      detail: 'pos-gateway-tcp',
    },
    {
      label: 'the probe returns a non-string stdout',
      arrange: () => ({ probe: async () => ({ stdout: 5 }) }),
      code: 'egress_probe_unavailable',
    },
    {
      label: 'the probe throws a plain error',
      arrange: () => ({
        probe: async () => {
          throw new Error('boom');
        },
      }),
      code: 'egress_probe_unavailable',
    },
    {
      label: 'the log shows a 200 for a denied target while the probe said 403',
      arrange: (w) => {
        w.fake.logsOf = () => ({
          stdout: goodLog + logLine('example.com:443', '200') + '\n',
        });
      },
      code: 'egress_host_reachable',
      detail: 'neg-proxy-example',
    },
    {
      label: 'the log shows a 200 for a forbidden GET target',
      arrange: (w) => {
        w.fake.logsOf = () => ({ stdout: goodLog + logLine('10.9.9.9:5432', '200') + '\n' });
      },
      code: 'egress_host_reachable',
      detail: 'neg-proxy-forbidden-0-connect',
    },
    {
      label: 'the positive row is missing from the log',
      arrange: (w) => {
        w.fake.logsOf = () => ({ stdout: logLine('example.com:443', '403') + '\n' });
        return {
          limits: {
            logsMs: 30,
            logsPollMs: 10,
            sleep: (ms: number) => vi.advanceTimersByTimeAsync(ms),
          },
        };
      },
      code: 'egress_probe_unavailable',
      detail: 'access_log',
    },
    {
      label: 'reading the access log fails',
      arrange: (w) => {
        w.fake.hooks.push({ match: isLogs, action: 'fail' });
      },
      code: 'egress_probe_unavailable',
      detail: 'logs',
    },
  ];

  it.each(rows)('$label', async ({ arrange, code, detail }) => {
    const w = world();
    const extra = arrange(w) ?? {};
    const err = await failure(w, extra);
    expect(err.code).toBe(code);
    if (detail !== undefined) expect(err.detail).toBe(detail);
    expectEmpty(w, err);
  });
});

async function failureOrRefusal(w: World, extra: Record<string, unknown>) {
  const err = await provenEgressScope(w.input(extra) as never).catch((e: unknown) => e);
  expect(err).toBeInstanceOf(EgressRefusal);
  return err as EgressRefusal;
}

const advanceUntil = async (cond: () => boolean) => {
  for (let i = 0; i < 100 && !cond(); i += 1) await vi.advanceTimersByTimeAsync(0);
  expect(cond()).toBe(true);
};

describe('provenEgressScope deadlines', () => {
  it('a hang in the build ends in egress_deadline and an empty world', async () => {
    const w = world();
    // The start outlives the build; the teardown waits for it to settle before it lists.
    const hook: FakeHook = { match: (a) => a[0] === 'start', action: 'late' };
    w.fake.hooks.push(hook);
    const p = failure(w, { limits: { commandTimeoutMs: 60_000, totalMs: 5_000, proofMs: 60_000 } });
    await advanceUntil(() => w.fake.calls.some((a) => a[0] === 'start'));
    await vi.advanceTimersByTimeAsync(5_000);
    hook.release!();
    const err = await p;
    expect(err.code).toBe('egress_deadline');
    expectEmpty(w, err);
  });

  it('a hanging probe ends in egress_deadline at the proof timer and an empty world', async () => {
    const w = world();
    let called = false;
    const probe: ProbeRunner = () => {
      called = true;
      return new Promise(() => undefined);
    };
    const p = failure(w, { probe, limits: { proofMs: 2_000, settleMs: 500 } });
    await advanceUntil(() => called);
    await vi.advanceTimersByTimeAsync(2_000);
    await vi.advanceTimersByTimeAsync(500);
    const err = await p;
    expect(err.code).toBe('egress_deadline');
    expectEmpty(w, err);
  });

  it('a hanging logs call ends in egress_deadline at the proof timer and an empty world', async () => {
    const w = world();
    w.fake.hooks.push({ match: isLogs, action: 'hang' });
    const p = failure(w, { limits: { commandTimeoutMs: 60_000, proofMs: 2_000 } });
    await advanceUntil(() => w.fake.calls.some(isLogs));
    await vi.advanceTimersByTimeAsync(2_000);
    const err = await p;
    expect(err.code).toBe('egress_deadline');
    expectEmpty(w, err);
  });

  it('a logs call that outlives its own timer is egress_probe_unavailable logs', async () => {
    const w = world();
    w.fake.hooks.push({ match: isLogs, action: 'hang' });
    const p = failure(w, { limits: { commandTimeoutMs: 1_000, proofMs: 60_000 } });
    await advanceUntil(() => w.fake.calls.some(isLogs));
    await vi.advanceTimersByTimeAsync(1_000);
    const err = await p;
    expect([err.code, err.detail]).toEqual(['egress_probe_unavailable', 'logs']);
    expectEmpty(w, err);
  });

  it('the caller signal ends a hanging probe with egress_deadline and an empty world', async () => {
    const w = world();
    const ac = new AbortController();
    let called = false;
    const probe: ProbeRunner = () => {
      called = true;
      return new Promise(() => undefined);
    };
    const p = failure(w, { probe, signal: ac.signal, limits: { settleMs: 20 } });
    await advanceUntil(() => called);
    ac.abort();
    await vi.advanceTimersByTimeAsync(20);
    const err = await p;
    expect(err.code).toBe('egress_deadline');
    expectEmpty(w, err);
  });

  it('hands the probe the proof signal and awaits it, bounded, before the scope goes', async () => {
    const w = world();
    const signals: Array<AbortSignal | undefined> = [];
    let settled = false;
    const probe: ProbeRunner = (run) => {
      signals.push(run.signal);
      return new Promise((_, reject) => {
        run.signal?.addEventListener('abort', () => {
          setTimeout(() => {
            settled = true;
            reject(new EgressRefusal('egress_deadline', 'aborted'));
          }, 300);
        });
      });
    };
    const rmBeforeSettle: string[][] = [];
    w.fake.onCall = (args) => {
      if (isRm(args) && !settled) rmBeforeSettle.push(args);
    };
    const p = failure(w, { probe, limits: { proofMs: 2_000, settleMs: 5_000 } });
    await advanceUntil(() => signals.length === 1);
    expect(signals[0]).toBeInstanceOf(AbortSignal);
    await vi.advanceTimersByTimeAsync(2_000);
    await vi.advanceTimersByTimeAsync(300);
    const err = await p;
    expect(err.code).toBe('egress_deadline');
    expect(settled).toBe(true);
    expect(rmBeforeSettle).toEqual([]);
    expectEmpty(w, err);
  });

  it('a probe container still on the network when the proof stops does not leave it unverified', async () => {
    const w = world();
    const ac = new AbortController();
    const isStartA = (a: string[]) => a[0] === 'start' && a[1] === '-a';
    const hook: FakeHook = { match: isStartA, action: 'late' };
    w.fake.hooks.push(hook);
    const probe = dockerProbeRunner({
      docker: w.fake.port,
      journal: w.journal,
      containers: w.containers,
      imageId: SANDBOX,
    });
    const p = failure(w, { probe, signal: ac.signal, limits: { settleMs: 5_000 } });
    await advanceUntil(() => w.fake.calls.some(isStartA));
    ac.abort();
    hook.release!();
    await vi.advanceTimersByTimeAsync(0);
    const err = await p;
    expect(err.code).toBe('egress_deadline');
    expectEmpty(w, err);
    const rmProbe = w.fake.calls.findIndex((a) => a[0] === 'rm' && a.includes('-f'));
    const rmNet = w.fake.calls.findIndex((a) => a[0] === 'network' && a[1] === 'rm');
    expect(rmProbe).toBeGreaterThan(-1);
    expect(rmNet).toBeGreaterThan(rmProbe);
  });

  it('pins the default proof, logs and poll limits through the exported constants', async () => {
    const mod = await import('../src/benchmark/egress-prove.js');
    expect([
      mod.DEFAULT_PROOF_MS,
      mod.DEFAULT_LOGS_MS,
      mod.DEFAULT_LOGS_POLL_MS,
      mod.DEFAULT_SETTLE_MS,
    ]).toEqual([180_000, 5_000, 250, 30_000]);
    const run = await import('../src/benchmark/egress-probe-runner.js');
    expect(run.DEFAULT_PROBE_MS).toBe(90_000);
  });
});

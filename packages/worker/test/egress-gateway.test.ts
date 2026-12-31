import { serializeError } from '@haive/shared/logger';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { installLabel, networkName } from '@haive/shared';

type Reply = { stall?: boolean; code?: number; stdout?: string; stderr?: string; error?: Error };

const h = vi.hoisted(() => {
  const log = {
    warn: vi.fn(),
    info: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
    child: () => log,
  };
  const fake = {
    calls: [] as string[][],
    route: (_args: string[]): Reply | undefined => undefined,
  };
  return { log, fake };
});

vi.mock('@haive/shared', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@haive/shared')>()),
  logger: h.log,
}));

vi.mock('node:child_process', async (importOriginal) => {
  const { EventEmitter: Emitter } = await import('node:events');
  return {
    ...(await importOriginal<typeof import('node:child_process')>()),
    spawn: (_cmd: string, args: string[]) => {
      const stdout = new Emitter();
      const stderr = new Emitter();
      const child = Object.assign(new Emitter(), { stdout, stderr, kill: vi.fn() });
      h.fake.calls.push(args);
      const reply = h.fake.route(args) ?? defaultReply(args);
      if (reply.stall) {
        child.kill.mockImplementation(() => child.emit('close', null));
        return child;
      }
      Promise.resolve().then(() => {
        if (reply.error) {
          child.emit('error', reply.error);
          return;
        }
        if (reply.stdout) stdout.emit('data', Buffer.from(reply.stdout));
        if (reply.stderr) stderr.emit('data', Buffer.from(reply.stderr));
        child.emit('close', reply.code ?? 0);
      });
      return child;
    },
  };
});

const UPSTREAM = networkName('egress-upstream');

/** A healthy gateway: the container runs, squid listens, the upstream network is the owned one. */
function defaultReply(args: string[]): Reply {
  if (args[0] === 'inspect') return { stdout: 'true' };
  if (args[0] === 'network' && args[1] === 'ls') return { stdout: `${UPSTREAM}\n` };
  if (args[0] === 'network' && args[1] === 'inspect') {
    return { stdout: `false|upstream|${installLabel().split('=')[1]}` };
  }
  if (args[0] === 'logs') return { stdout: 'Accepting HTTP Socket connections at conn1' };
  return {};
}

const configRoot = mkdtempSync(join(tmpdir(), 'egress-gateway-test-'));
process.env.SANDBOX_SQUID_CONFIG_WORKER_PATH = configRoot;
delete process.env.SANDBOX_SQUID_IMAGE;
delete process.env.SANDBOX_SQUID_UPSTREAM_NETWORK;

const gw = await import('../src/sandbox/egress-gateway.js');

afterAll(() => {
  rmSync(configRoot, { recursive: true, force: true });
});

beforeEach(() => {
  h.fake.calls = [];
  h.fake.route = () => undefined;
  vi.clearAllMocks();
});

const callsOf = (verb: string): string[][] => h.fake.calls.filter((a) => a[0] === verb);

describe('squid image pin (T868 item 3)', () => {
  it('defaults to a digest reference', () => {
    expect(gw.DEFAULT_SQUID_IMAGE).toMatch(/^[a-z0-9/._-]+@sha256:[0-9a-f]{64}$/);
    expect(gw.DEFAULT_SQUID_IMAGE).toBe(
      'ubuntu/squid@sha256:6a097f68bae708cedbabd6188d68c7e2e7a38cedd05a176e1cc0ba29e3bbe029',
    );
  });

  it('creates the container from the pinned image', async () => {
    const g = await gw.createEgressGateway({ domains: ['example.com'], ips: [] });
    const create = callsOf('create')[0] ?? [];
    expect(create).toContain(gw.DEFAULT_SQUID_IMAGE);
    expect(create.join(' ')).not.toContain(':latest');
    await g.cleanup();
  });

  it('lets SANDBOX_SQUID_IMAGE override the default', async () => {
    process.env.SANDBOX_SQUID_IMAGE = 'registry.example/squid@sha256:' + 'a'.repeat(64);
    try {
      const g = await gw.createEgressGateway({ domains: [], ips: [] });
      expect(callsOf('create')[0]).toContain(process.env.SANDBOX_SQUID_IMAGE);
      await g.cleanup();
    } finally {
      delete process.env.SANDBOX_SQUID_IMAGE;
    }
  });
});

describe('cleanup removes the anonymous volumes (T868 item 6)', () => {
  it('removes the gateway container with -v', async () => {
    const g = await gw.createEgressGateway({ domains: [], ips: [] });
    await g.cleanup();
    const rm = callsOf('rm');
    expect(rm).toHaveLength(1);
    expect(rm[0]).toEqual(['rm', '-f', '-v', g.proxyHost]);
  });
});

describe('readiness probes the port, never reads log text (T868 item 5)', () => {
  const PROBE = ['exec', expect.any(String), 'bash', '-c', 'exec 3<>/dev/tcp/127.0.0.1/3128'];
  const small = { readyTimeoutMs: 40, pollMs: 2 };

  // Docker is fully mocked, so the poll and the deadline run on fake time (testing.md "No real waiting").
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  /**
   * Runs the gateway to completion on fake time. Real turns (setImmediate is not faked) let the mocked
   * docker replies and the config write land; the clock moves only while a fake timer (the poll) is pending.
   */
  async function settle<T>(p: Promise<T>): Promise<T> {
    let done = false;
    const out = p.then(
      (v) => {
        done = true;
        return v;
      },
      (err: unknown) => {
        done = true;
        throw err;
      },
    );
    out.catch(() => undefined);
    while (!done) {
      await new Promise((resolve) => setImmediate(resolve));
      if (!done && vi.getTimerCount() > 0) await vi.advanceTimersToNextTimerAsync();
    }
    return out;
  }

  it('distinguishes an egress cleanup deadline from a missing exit status', async () => {
    const gateway = await settle(gw.createEgressGateway({ domains: [], ips: [] }));
    h.fake.route = (args) => (args[0] === 'rm' ? { stall: true } : undefined);
    await settle(gateway.cleanup());
    expect(h.log.warn).toHaveBeenCalledWith(
      expect.objectContaining({ reason: 'timed_out' }),
      'failed to remove squid container',
    );
  });

  it('pins the production limits', () => {
    expect(gw.DEFAULT_SQUID_READY_TIMEOUT_MS).toBe(15_000);
    expect(gw.DEFAULT_SQUID_READY_POLL_MS).toBe(250);
  });

  it('is ready when the probe exits 0 although the logs never say so', async () => {
    h.fake.route = (args) => (args[0] === 'logs' ? { stdout: 'nothing useful' } : undefined);
    const g = await settle(gw.createEgressGateway({ domains: [], ips: [] }, small));
    expect(callsOf('exec')[0]).toEqual(PROBE);
    expect(callsOf('exec')[0]?.[1]).toBe(g.proxyHost);
    expect(callsOf('logs')).toHaveLength(0);
    await g.cleanup();
  });

  it('keeps polling until the probe succeeds', async () => {
    let probes = 0;
    h.fake.route = (args) => (args[0] === 'exec' && ++probes < 3 ? { code: 1 } : undefined);
    const g = await settle(gw.createEgressGateway({ domains: [], ips: [] }, small));
    expect(probes).toBe(3);
    await g.cleanup();
  });

  it('rejects a squid that never listens, with the log tail as text', async () => {
    h.fake.route = (args) => {
      if (args[0] === 'exec') return { code: 1 };
      if (args[0] === 'logs') return { stderr: 'listening on the moon' };
      return undefined;
    };
    await expect(settle(gw.createEgressGateway({ domains: [], ips: [] }, small))).rejects.toThrow(
      /not ready after 40ms[\s\S]*listening on the moon/,
    );
    expect(callsOf('rm')).toHaveLength(1);
  });

  it('rejects at once when the container has exited', async () => {
    h.fake.route = (args) => {
      if (args[0] === 'inspect') return { stdout: 'false\n' };
      if (args[0] === 'logs') return { stderr: 'cannot open the config' };
      return undefined;
    };
    await expect(
      gw.createEgressGateway({ domains: [], ips: [] }, { readyTimeoutMs: 60_000, pollMs: 60_000 }),
    ).rejects.toThrow(/exited[\s\S]*cannot open the config/);
    expect(callsOf('exec')).toHaveLength(0);
  });

  it.each(['Accepting HTTP Socket connections at conn1', 'FATAL: bungled config'])(
    'does not branch on log text: %s',
    async (text) => {
      h.fake.route = (args) => {
        if (args[0] === 'logs') return { stdout: text };
        if (args[0] === 'exec') return { code: 1 };
        return undefined;
      };
      await expect(settle(gw.createEgressGateway({ domains: [], ips: [] }, small))).rejects.toThrow(
        /not ready after/,
      );
      h.fake.route = (args) => (args[0] === 'logs' ? { stdout: text } : undefined);
      const g = await settle(gw.createEgressGateway({ domains: [], ips: [] }, small));
      await g.cleanup();
    },
  );
});

describe('owned upstream network (T868 item 4)', () => {
  const netCalls = (sub: string): string[][] =>
    h.fake.calls.filter((a) => a[0] === 'network' && a[1] === sub);
  const rolesIn = (reply: string) => (args: string[]) =>
    args[0] === 'network' && args[1] === 'inspect' ? { stdout: reply } : undefined;

  it('creates it, labelled and not internal, when it is absent', async () => {
    let listed = 0;
    h.fake.route = (args) =>
      args[0] === 'network' && args[1] === 'ls' && listed++ === 0 ? { stdout: '' } : undefined;
    const g = await gw.createEgressGateway({ domains: [], ips: [] });
    const create = netCalls('create').find((a) => a.includes(UPSTREAM));
    expect(create).toEqual([
      'network',
      'create',
      '--label',
      installLabel(),
      '--label',
      'haive.egress=upstream',
      UPSTREAM,
    ]);
    expect(netCalls('connect')[0]).toEqual(['network', 'connect', UPSTREAM, g.proxyHost]);
    await g.cleanup();
  });

  it('keeps the per-run network internal', async () => {
    const g = await gw.createEgressGateway({ domains: [], ips: [] });
    const perRun = netCalls('create').find((a) => a.includes(g.networkName));
    expect(perRun).toContain('--internal');
    await g.cleanup();
  });

  it('reuses an existing owned network without creating it', async () => {
    const g = await gw.createEgressGateway({ domains: [], ips: [] });
    expect(netCalls('create').filter((a) => a.includes(UPSTREAM))).toHaveLength(0);
    expect(netCalls('inspect')[0]).toEqual([
      'network',
      'inspect',
      UPSTREAM,
      '--format',
      '{{.Internal}}|{{index .Labels "haive.egress"}}|{{index .Labels "haive.install"}}',
    ]);
    await g.cleanup();
  });

  it('adopts the network a concurrent run created first', async () => {
    let listed = 0;
    h.fake.route = (args) => {
      if (args[0] === 'network' && args[1] === 'ls')
        return { stdout: listed++ === 0 ? '' : UPSTREAM };
      if (args[0] === 'network' && args[1] === 'create' && args.includes(UPSTREAM)) {
        return { code: 1, stderr: 'network with name exists' };
      }
      return undefined;
    };
    const g = await gw.createEgressGateway({ domains: [], ips: [] });
    expect(netCalls('connect')[0]?.[2]).toBe(UPSTREAM);
    await g.cleanup();
  });

  it('compares the name exactly, not as the filter substring', async () => {
    let listed = 0;
    h.fake.route = (args) =>
      args[0] === 'network' && args[1] === 'ls' && listed++ === 0
        ? { stdout: `${UPSTREAM}-old\n` }
        : undefined;
    const g = await gw.createEgressGateway({ domains: [], ips: [] });
    expect(netCalls('create').some((a) => a.includes(UPSTREAM))).toBe(true);
    await g.cleanup();
  });

  it('throws when creation fails and it still does not exist', async () => {
    h.fake.route = (args) => {
      if (args[0] === 'network' && args[1] === 'ls') return { stdout: '' };
      if (args[0] === 'network' && args[1] === 'create' && args.includes(UPSTREAM)) {
        return { code: 1, stderr: 'daemon said no' };
      }
      return undefined;
    };
    await expect(gw.createEgressGateway({ domains: [], ips: [] })).rejects.toThrow(
      new RegExp(`${UPSTREAM}[\\s\\S]*daemon said no`),
    );
  });

  const own = installLabel().split('=')[1];
  it.each([
    ['internal', `true|upstream|${own}`],
    ['unlabelled', 'false||'],
    ['wrong role', `false|net|${own}`],
    ['another install', 'false|upstream|someone-else'],
  ])('refuses a %s network and creates no per-run resource', async (_name, shape) => {
    h.fake.route = rolesIn(shape);
    const err = await gw.createEgressGateway({ domains: [], ips: [] }).catch((e: unknown) => e);
    expect(serializeError(err)).toMatchObject({ message: expect.stringContaining(UPSTREAM) });
    expect(netCalls('create')).toHaveLength(0);
    expect(callsOf('create')).toHaveLength(0);
    expect(callsOf('rm')).toHaveLength(0);
    expect(netCalls('rm')).toHaveLength(0);
  });

  it('uses SANDBOX_SQUID_UPSTREAM_NETWORK verbatim and checks nothing', async () => {
    process.env.SANDBOX_SQUID_UPSTREAM_NETWORK = 'my-own-net';
    try {
      const g = await gw.createEgressGateway({ domains: [], ips: [] });
      expect(netCalls('ls')).toHaveLength(0);
      expect(netCalls('inspect')).toHaveLength(0);
      expect(netCalls('create').some((a) => a.includes('my-own-net'))).toBe(false);
      expect(netCalls('connect')[0]).toEqual(['network', 'connect', 'my-own-net', g.proxyHost]);
      await g.cleanup();
    } finally {
      delete process.env.SANDBOX_SQUID_UPSTREAM_NETWORK;
    }
  });

  it('never removes the upstream network on cleanup', async () => {
    const g = await gw.createEgressGateway({ domains: [], ips: [] });
    await g.cleanup();
    expect(netCalls('rm')).toEqual([['network', 'rm', g.networkName]]);
  });
});

describe('labels and cleanup logging (T868 item 2)', () => {
  const own = installLabel();
  const labelsOf = (args: string[]): string[] =>
    args.flatMap((a, i) => (args[i - 1] === '--label' ? [a] : []));

  it('labels the per-run network, the container and the upstream network', async () => {
    let listed = 0;
    h.fake.route = (args) =>
      args[0] === 'network' && args[1] === 'ls' && listed++ === 0 ? { stdout: '' } : undefined;
    const g = await gw.createEgressGateway({ domains: [], ips: [] });
    const netCreate = h.fake.calls.find((a) => a[1] === 'create' && a.includes(g.networkName));
    expect(labelsOf(netCreate ?? [])).toEqual([own, 'haive.egress=net']);
    expect(labelsOf(callsOf('create')[0] ?? [])).toEqual([own, 'haive.egress=gateway']);
    const upstream = h.fake.calls.find((a) => a[1] === 'create' && a.includes(UPSTREAM));
    expect(labelsOf(upstream ?? [])).toEqual([own, 'haive.egress=upstream']);
    await g.cleanup();
  });

  it('puts neither task nor invocation labels on the gateway', async () => {
    const g = await gw.createEgressGateway({ domains: [], ips: [] });
    expect(callsOf('create')[0]?.join(' ')).not.toMatch(/haive\.(task|invocation)\.id/);
    await g.cleanup();
  });

  it('merges caller labels on top, caller keys winning', async () => {
    const g = await gw.createEgressGateway({
      domains: [],
      ips: [],
      labels: { 'haive.owner': 'row-7', 'haive.egress': 'custom' },
    });
    const create = labelsOf(callsOf('create')[0] ?? []);
    expect(create).toContain('haive.owner=row-7');
    expect(create).toContain('haive.egress=custom');
    expect(create).not.toContain('haive.egress=gateway');
    await g.cleanup();
  });

  it('warns with exit code, name and reason when a removal exits non-zero', async () => {
    const g = await gw.createEgressGateway({ domains: [], ips: [] });
    h.fake.route = (args) =>
      args[0] === 'rm' || args[1] === 'rm' ? { code: 1, stderr: 'busy' } : undefined;
    await expect(g.cleanup()).resolves.toBeUndefined();
    const warns = h.log.warn.mock.calls.map((c) => c[0]);
    expect(warns).toContainEqual(
      expect.objectContaining({ exitCode: 1, name: g.proxyHost, reason: 'nonzero_exit' }),
    );
    expect(warns).toContainEqual(
      expect.objectContaining({ exitCode: 1, name: g.networkName, reason: 'nonzero_exit' }),
    );
  });

  it('keeps logging and never rejects when a removal cannot even spawn', async () => {
    const g = await gw.createEgressGateway({ domains: [], ips: [] });
    h.fake.route = (args) =>
      args[0] === 'rm' || args[1] === 'rm' ? { error: new Error('no docker') } : undefined;
    await expect(g.cleanup()).resolves.toBeUndefined();
    expect(h.log.warn).toHaveBeenCalledWith(
      expect.objectContaining({ err: expect.any(Error) }),
      expect.any(String),
    );
  });
});

import { randomBytes, randomUUID } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { dashPrefix } from '@haive/shared';
import { BrokerRefusal } from '../src/benchmark/credential-broker.js';
import { allowlistIdentity } from '../src/benchmark/egress-profile.js';
import { buildEgressScope } from '../src/benchmark/egress-scope.js';
import { observationIdentity, SCOPES_DIR } from '../src/benchmark/observation-identity.js';
import {
  RECOVERY_SCOPE_MS,
  recoverExperimentResources,
  type RecoveryInput,
} from '../src/benchmark/observation-recovery.js';
import { buildOwnedSandboxResources } from '../src/benchmark/observation-resources.js';
import {
  recoverObservationScope,
  scratchName,
  withObservationScope,
} from '../src/benchmark/observation-scope.js';
import { startPrivatePostgres } from '../src/benchmark/private-postgres.js';
import type { DockerPort, JournalEntry } from '../src/benchmark/resource-owner.js';
import { FakeEgressDocker } from './support/benchmark-egress-fake-docker.js';
import { removeTempDirs, tempDir } from './support/benchmark-bench-support.js';

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
  removeTempDirs();
});

const LIVE = 'live_a';
const hex = (n = 16) => randomBytes(n).toString('hex');
const GATEWAY_IMAGE = `sha256:${hex(32)}`;
const POSTGRES_IMAGE = `sha256:${hex(32)}`;
const SANDBOX_IMAGE = `sha256:${hex(32)}`;
const PROFILE = {
  version: 1,
  transport: 'claude-code',
  adapter: 'claude-code',
  domains: ['api.example.com'],
};
const CAPS = { memoryMb: 512, cpus: 1, pidsLimit: 64 };
const PROXY_NAMES = [
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'NO_PROXY',
  'http_proxy',
  'https_proxy',
  'no_proxy',
];
const JOURNAL_FILE = 'journal.json';

const flush = () => vi.advanceTimersByTimeAsync(0);
/** A real 1 ms wait of the event loop, so file io can settle, kept before the fake clock replaces it. */
const realTurn = (
  (fn) => () =>
    new Promise<void>((resolve) => fn(resolve, 1))
)(setTimeout);
/** Real file work is not on the fake clock: yield to the io loop until the awaited point is observed. */
async function reached(predicate: () => boolean): Promise<void> {
  for (let i = 0; i < 6000; i += 1) {
    if (predicate()) return;
    await realTurn();
    await flush();
  }
  throw new Error('the awaited point was never reached');
}

function ids() {
  const experiment = randomUUID();
  const run = randomUUID();
  return { experiment, run, identity: observationIdentity({ experiment, observation: run }, LIVE) };
}

const input = (
  w: { experiment: string },
  parent: string,
  docker: DockerPort,
  over: Partial<RecoveryInput> = {},
): RecoveryInput => ({
  experimentId: w.experiment,
  runIds: [],
  scopesParent: parent,
  docker,
  liveInstallId: LIVE,
  ...over,
});

const isCreate = (a: string[]) =>
  (a[0] === 'network' && a[1] === 'create') ||
  a[0] === 'create' ||
  (a[0] === 'volume' && a[1] === 'create') ||
  a[0] === 'run';
const label = (a: string[]) =>
  a[0] === 'network' || a[0] === 'volume' ? `${a[0]} ${a[1]}` : a[0]!;

describe('crash at every create point', () => {
  /** The whole composition PRs 4a, 5a-B and 5a-A build, over one scope and one fake docker. */
  async function compose(
    fake: FakeEgressDocker,
    docker: DockerPort,
    parent: string,
    identity: ReturnType<typeof ids>['identity'],
  ) {
    return withObservationScope(
      { parent, identity, docker, cleanup: { commandTimeoutMs: 1000, totalMs: 5000 } },
      async (scope) => {
        // stands in for the restored repository; the real restore is never called here
        await mkdir(path.join(scope.dir, 'repos', `replay-${hex(4)}`), { recursive: true });
        await writeFile(path.join(scope.dir, 'repos', 'replay-x.txt'), 'file');
        const egress = await buildEgressScope({
          docker,
          journal: scope.journal,
          containers: scope.containers,
          gatewayImageId: GATEWAY_IMAGE,
          config: 'http_port 3128\n',
        });
        const proxyEnv = Object.fromEntries(PROXY_NAMES.map((k) => [k, egress.proxyEnv[k]!]));
        const proven = {
          scope: { network: { name: egress.network.name }, proxyEnv },
          proof: {
            fact: {
              mode: 'gateway' as const,
              network: egress.network.name,
              internal: true as const,
              hostAddress: 'inhibited' as const,
              gatewayContainerId: egress.gateway.id,
              allowlistHash: allowlistIdentity(PROFILE, GATEWAY_IMAGE).hash,
              proxyEnv: { ...proxyEnv },
            },
          },
        };
        await buildOwnedSandboxResources({
          docker,
          journal: scope.journal,
          containers: scope.containers,
          proven,
          profile: PROFILE,
          gatewayImageId: GATEWAY_IMAGE,
          image: SANDBOX_IMAGE,
          scopeDir: scope.dir,
          liveInstallId: LIVE,
          caps: CAPS,
          tmpfsBytes: 4096,
        });
        await startPrivatePostgres({
          docker,
          journal: scope.journal,
          image: POSTGRES_IMAGE,
          connect: async () => ({ unsafe: async () => [], end: async () => undefined }),
        });
        return fake;
      },
    );
  }

  const newFake = () => {
    const fake = new FakeEgressDocker();
    fake.addImage(GATEWAY_IMAGE);
    fake.addImage(POSTGRES_IMAGE);
    return fake;
  };

  /** A "process" whose docker calls all fail once it is severed; the fake itself is the daemon. */
  function process_(fake: FakeEgressDocker, at?: { k: number; when: 'before' | 'after' }) {
    let seen = 0;
    let severed = false;
    const port: DockerPort = async (args, opts) => {
      if (severed) throw new Error('process is gone');
      if (at && isCreate(args)) {
        seen += 1;
        if (seen === at.k) {
          severed = true;
          if (at.when === 'after') await fake.port(args, opts);
          throw new Error('process is gone');
        }
      }
      return fake.port(args, opts);
    };
    return port;
  }

  it('creates the six create-class calls in a fixed order when nothing dies', async () => {
    const w = ids();
    const parent = tempDir('bench-recover-');
    const fake = newFake();
    const done = await compose(fake, process_(fake), parent, w.identity);
    expect(done.ok).toBe(true);
    expect(done.cleanup.scratch).toBe('removed');
    expect(fake.calls.filter(isCreate).map(label)).toEqual(CREATE_POINTS);
    expect(fake.isEmpty()).toBe(true);
  });

  const CREATE_POINTS = [
    'network create',
    'network create',
    'create',
    'volume create',
    'volume create',
    'run',
  ];
  const cases = CREATE_POINTS.flatMap((name, i) =>
    (['before', 'after'] as const).map((when) => ({ name, k: i + 1, when })),
  );

  it.each(cases)(
    'recovers a process that died $when create point $k ($name)',
    async ({ k, when }) => {
      const w = ids();
      const parent = tempDir('bench-recover-');
      const fake = newFake();
      const died = await compose(fake, process_(fake, { k, when }), parent, w.identity);
      expect(died.ok).toBe(false);
      const dir = path.join(parent, scratchName(w.identity));
      expect(died.cleanup.scratch).toBe('kept');
      expect(existsSync(path.join(dir, JOURNAL_FILE))).toBe(true);
      expect(existsSync(path.join(dir, 'repos'))).toBe(true);
      const heldBefore = fake.created.length;
      expect(heldBefore).toBe(when === 'after' ? k : k - 1);

      const mark = fake.calls.length;
      const report = await recoverExperimentResources(
        input(w, parent, fake.port, { runIds: [w.run] }),
      );
      expect(report).toEqual({
        complete: true,
        checked: 1,
        absent: 0,
        recovered: 1,
        problems: [],
        credential: null,
      });
      expect(fake.isEmpty()).toBe(true);
      expect(existsSync(dir)).toBe(false);

      const after = fake.calls.slice(mark);
      const ledger = fake.created;
      const containerRm = after.filter((a) => a[0] === 'rm');
      const networkRm = after.filter((a) => a[0] === 'network' && a[1] === 'rm');
      const volumeRm = after.filter((a) => a[0] === 'volume' && a[1] === 'rm');
      for (const a of containerRm) {
        expect(a.slice(0, 3)).toEqual(['rm', '-f', '-v']);
        expect(a[3]).toMatch(/^[0-9a-f]{64}$/);
      }
      for (const a of networkRm) expect(a[2]).toMatch(/^[0-9a-f]{64}$/);
      expect(containerRm.map((a) => a[3]).sort()).toEqual(
        ledger
          .filter((c) => c.kind === 'container')
          .map((c) => c.id)
          .sort(),
      );
      expect(networkRm.map((a) => a[2]).sort()).toEqual(
        ledger
          .filter((c) => c.kind === 'network')
          .map((c) => c.id)
          .sort(),
      );
      expect(volumeRm.map((a) => a[2]).sort()).toEqual(
        ledger
          .filter((c) => c.kind === 'volume')
          .map((c) => c.name)
          .sort(),
      );

      const second = await recoverExperimentResources(
        input(w, parent, fake.port, { runIds: [w.run] }),
      );
      expect(second).toMatchObject({ complete: true, checked: 1, absent: 1, recovered: 0 });
    },
  );
});

describe('scope states', () => {
  const dirOf = (parent: string, w: ReturnType<typeof ids>) =>
    path.join(parent, scratchName(w.identity));

  it('recovers and removes a scope holding only .claim and home (no journal)', async () => {
    const w = ids();
    const parent = tempDir('bench-recover-');
    const dir = dirOf(parent, w);
    mkdirSync(dir, { mode: 0o700 });
    writeFileSync(path.join(dir, '.claim'), '');
    mkdirSync(path.join(dir, 'home'), { mode: 0o700 });
    const fake = new FakeEgressDocker();
    const report = await recoverExperimentResources(
      input(w, parent, fake.port, { runIds: [w.run] }),
    );
    expect(report).toMatchObject({ complete: true, recovered: 1, absent: 0, problems: [] });
    expect(existsSync(dir)).toBe(false);
    expect(fake.calls).toEqual([]);
  });

  it('reports an absent scope without touching docker', async () => {
    const w = ids();
    const parent = tempDir('bench-recover-');
    const fake = new FakeEgressDocker();
    const report = await recoverExperimentResources(
      input(w, parent, fake.port, { runIds: [w.run] }),
    );
    expect(report).toMatchObject({ complete: true, checked: 1, absent: 1, recovered: 0 });
    expect(fake.calls).toEqual([]);
  });

  it('reports a scopes directory that does not exist as absent', async () => {
    const w = ids();
    const fake = new FakeEgressDocker();
    const report = await recoverExperimentResources(
      input(w, path.join(tempDir('bench-recover-'), SCOPES_DIR), fake.port, { runIds: [w.run] }),
    );
    expect(report).toMatchObject({ complete: true, absent: 1 });
  });

  it('reports an unreadable scopes directory as failed, never absent', async () => {
    const w = ids();
    const parent = tempDir('bench-recover-');
    mkdirSync(dirOf(parent, w), { mode: 0o700 });
    chmodSync(parent, 0o000);
    try {
      const fake = new FakeEgressDocker();
      const report = await recoverExperimentResources(
        input(w, parent, fake.port, { runIds: [w.run] }),
      );
      expect(report).toMatchObject({
        complete: false,
        absent: 0,
        problems: [{ run: w.run, status: 'failed' }],
      });
      expect(fake.calls).toEqual([]);
    } finally {
      chmodSync(parent, 0o700);
    }
  });

  it('refuses a journal naming a foreign resource and makes no docker call', async () => {
    const w = ids();
    const parent = tempDir('bench-recover-');
    const dir = dirOf(parent, w);
    mkdirSync(dir, { mode: 0o700 });
    const foreign: JournalEntry = {
      kind: 'container',
      name: `someone-else-${hex(4)}`,
      role: 'cli',
      status: 'intended',
    };
    writeFileSync(path.join(dir, JOURNAL_FILE), JSON.stringify([foreign]));
    const fake = new FakeEgressDocker();
    const report = await recoverExperimentResources(
      input(w, parent, fake.port, { runIds: [w.run] }),
    );
    expect(report).toMatchObject({
      complete: false,
      recovered: 0,
      problems: [{ run: w.run, status: 'failed', code: 'journal_invalid' }],
    });
    expect(fake.calls).toEqual([]);
    expect(existsSync(dir)).toBe(true);
  });

  it('refuses a link in place of the scope directory and leaves it untouched', async () => {
    const w = ids();
    const parent = tempDir('bench-recover-');
    const target = tempDir('bench-target-');
    writeFileSync(path.join(target, 'keep.txt'), 'keep');
    symlinkSync(target, dirOf(parent, w));
    const fake = new FakeEgressDocker();
    const report = await recoverExperimentResources(
      input(w, parent, fake.port, { runIds: [w.run] }),
    );
    expect(report).toMatchObject({
      complete: false,
      problems: [{ run: w.run, status: 'failed' }],
    });
    expect(fake.calls).toEqual([]);
    expect(lstatSync(dirOf(parent, w)).isSymbolicLink()).toBe(true);
    expect(readFileSync(path.join(target, 'keep.txt'), 'utf8')).toBe('keep');
    expect(existsSync(path.join(target, JOURNAL_FILE))).toBe(false);
  });

  it('reports an invalid run id as a failed run with a code, never a message', async () => {
    const w = ids();
    const parent = tempDir('bench-recover-');
    const report = await recoverExperimentResources(
      input(w, parent, new FakeEgressDocker().port, { runIds: ['not-a-uuid'] }),
    );
    expect(report.problems).toEqual([
      { run: 'not-a-uuid', status: 'failed', code: 'identity_invalid' },
    ]);
  });

  it('reports a scope whose docker cleanup could not verify as unverified', async () => {
    const w = ids();
    const parent = tempDir('bench-recover-');
    const dir = dirOf(parent, w);
    mkdirSync(dir, { mode: 0o700 });
    const entry: JournalEntry = {
      kind: 'container',
      name: `${dashPrefix({ HAIVE_INSTALL_ID: w.identity.installId })}cli-${hex(4)}`,
      role: 'cli',
      status: 'intended',
    };
    writeFileSync(path.join(dir, JOURNAL_FILE), JSON.stringify([entry]));
    const failing: DockerPort = async () => ({
      exitCode: 1,
      stdout: '',
      stderr: 'x',
      timedOut: false,
    });
    const report = await recoverExperimentResources(input(w, parent, failing, { runIds: [w.run] }));
    expect(report).toMatchObject({
      complete: false,
      problems: [{ run: w.run, status: 'unverified', code: 'recover_unverified' }],
    });
    expect(existsSync(dir)).toBe(true);
  });
});

describe('deadlines', () => {
  function pending(w: ReturnType<typeof ids>, parent: string, count = 3) {
    const dir = path.join(parent, scratchName(w.identity));
    mkdirSync(dir, { mode: 0o700 });
    const prefix = dashPrefix({ HAIVE_INSTALL_ID: w.identity.installId });
    const entries: JournalEntry[] = Array.from({ length: count }, (_, i) => ({
      kind: 'container',
      name: `${prefix}cli-${i}-${hex(4)}`,
      role: 'cli',
      status: 'intended',
    }));
    writeFileSync(path.join(dir, JOURNAL_FILE), JSON.stringify(entries));
    return dir;
  }

  it('pins the default scope deadline', () => {
    expect(RECOVERY_SCOPE_MS).toBe(135_000);
  });

  it('ends a docker call that never settles at the scope deadline and issues no further call', async () => {
    const w = ids();
    const parent = tempDir('bench-recover-');
    const dir = pending(w, parent);
    const calls: string[][] = [];
    let release: (() => void) | undefined;
    const empty = { exitCode: 0, stdout: '', stderr: '', timedOut: false };
    // only the first call hangs; any later call (there must be none) would answer at once
    const docker: DockerPort = (args) => {
      calls.push(args);
      if (calls.length > 1) return Promise.resolve(empty);
      return new Promise((resolve) => {
        release = () => resolve(empty);
      });
    };
    let abandoned: Promise<unknown> | undefined;
    const recover = ((o: Parameters<typeof recoverObservationScope>[0]) =>
      (abandoned = recoverObservationScope(o))) as typeof recoverObservationScope;
    const limits = { commandTimeoutMs: 60_000, scopeMs: 5_000 };
    const done = recoverExperimentResources(
      input(w, parent, docker, { runIds: [w.run], limits, recover }),
    );
    await reached(() => calls.length === 1);
    await vi.advanceTimersByTimeAsync(4_999);
    let settled = false;
    void done.then(() => (settled = true));
    await flush();
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    const report = await done;
    expect(report).toMatchObject({
      complete: false,
      problems: [{ run: w.run, status: 'unverified', code: 'recover_deadline' }],
    });
    expect(existsSync(dir)).toBe(true);
    // the abandoned recovery runs to its end once the hung call settles, and makes no further call
    release?.();
    await abandoned;
    expect(calls).toHaveLength(1);
    expect(existsSync(dir)).toBe(true);
  });

  it('ends an injected recovery that never settles at the scope deadline', async () => {
    const w = ids();
    const parent = tempDir('bench-recover-');
    const dir = pending(w, parent);
    const recover = vi.fn(() => new Promise<never>(() => undefined));
    const limits = { scopeMs: 7_000 };
    const done = recoverExperimentResources(
      input(w, parent, new FakeEgressDocker().port, {
        runIds: [w.run],
        limits,
        recover: recover as never,
      }),
    );
    await reached(() => recover.mock.calls.length === 1);
    await vi.advanceTimersByTimeAsync(7_000);
    expect(await done).toMatchObject({
      complete: false,
      problems: [{ run: w.run, status: 'unverified', code: 'recover_deadline' }],
    });
    expect(existsSync(dir)).toBe(true);
  });

  it('hands the injected recovery the observation scratch parent and identity', async () => {
    const w = ids();
    const parent = tempDir('bench-recover-');
    pending(w, parent);
    const recover = vi.fn(async () => {
      throw new Error('boom');
    });
    const report = await recoverExperimentResources(
      input(w, parent, new FakeEgressDocker().port, { runIds: [w.run], recover: recover as never }),
    );
    const given = (recover.mock.calls[0] as unknown as [{ parent: string; identity: unknown }])[0];
    expect(given.parent).toBe(parent);
    expect(given.identity).toEqual(w.identity);
    expect(JSON.stringify(report)).not.toContain('boom');
    expect(report.problems).toEqual([{ run: w.run, status: 'failed', code: 'journal_invalid' }]);
  });
});

describe('many runs', () => {
  it('walks 23 runs one at a time and keeps the report small', async () => {
    const experiment = randomUUID();
    const parent = tempDir('bench-recover-');
    const runs = Array.from({ length: 23 }, () => randomUUID());
    const present = new Set([runs[2]!, runs[11]!, runs[22]!]);
    for (const run of runs) {
      if (!present.has(run)) continue;
      const identity = observationIdentity({ experiment, observation: run }, LIVE);
      const dir = path.join(parent, scratchName(identity));
      mkdirSync(dir, { mode: 0o700 });
      const prefix = dashPrefix({ HAIVE_INSTALL_ID: identity.installId });
      writeFileSync(
        path.join(dir, JOURNAL_FILE),
        JSON.stringify([
          { kind: 'container', name: `${prefix}cli-${hex(4)}`, role: 'cli', status: 'intended' },
        ]),
      );
    }
    const fake = new FakeEgressDocker();
    let live = 0;
    let peak = 0;
    const docker: DockerPort = async (args, opts) => {
      live += 1;
      peak = Math.max(peak, live);
      try {
        return await fake.port(args, opts);
      } finally {
        live -= 1;
      }
    };
    const report = await recoverExperimentResources({
      experimentId: experiment,
      runIds: runs,
      scopesParent: parent,
      docker,
      liveInstallId: LIVE,
    });
    expect(report).toEqual({
      complete: true,
      checked: 23,
      absent: 20,
      recovered: 3,
      problems: [],
      credential: null,
    });
    expect(peak).toBe(1);
    expect(JSON.stringify(report).length).toBeLessThan(200);
    const names = fake.calls.filter((a) => a[0] === 'ps').length;
    expect(names).toBeGreaterThanOrEqual(3);
  });
});

describe('credential recovery', () => {
  const ref = 'cred_abcdef12';
  const run = async (broker: unknown, accountRef: string | null = ref) => {
    const w = ids();
    return recoverExperimentResources(
      input(w, tempDir('bench-recover-'), new FakeEgressDocker().port, {
        ...(accountRef === null ? {} : { accountRef }),
        broker: broker as RecoveryInput['broker'],
      }),
    );
  };

  it('recovered when the broker answers ok', async () => {
    const broker = { recover: vi.fn(async () => ({ ok: true, carried: false, generation: 1 })) };
    const report = await run(broker);
    expect(broker.recover).toHaveBeenCalledWith(ref);
    expect(report).toMatchObject({
      complete: true,
      credential: { ref, status: 'recovered' },
    });
  });

  it('unverified with the broker reason when it is not ok', async () => {
    const broker = {
      recover: async () => ({ ok: false, reason: 'writer_alive', retained: ['v'] }),
    };
    const report = await run(broker);
    expect(report.complete).toBe(false);
    expect(report.credential).toEqual({ ref, status: 'unverified', code: 'writer_alive' });
  });

  it('failed with the refusal code', async () => {
    const broker = {
      recover: async () => {
        throw new BrokerRefusal('registry_invalid');
      },
    };
    const report = await run(broker);
    expect(report.complete).toBe(false);
    expect(report.credential).toEqual({ ref, status: 'failed', code: 'registry_invalid' });
  });

  it('failed credential_failed for anything else, without the message', async () => {
    const broker = {
      recover: async () => {
        throw new Error('secret-ish text');
      },
    };
    const report = await run(broker);
    expect(report.credential).toEqual({ ref, status: 'failed', code: 'credential_failed' });
    expect(JSON.stringify(report)).not.toContain('secret-ish');
  });

  it('reports credentials_unwired when a ref is given and there is no broker', async () => {
    const report = await run(undefined);
    expect(report.complete).toBe(false);
    expect(report.credential).toEqual({ ref, status: 'failed', code: 'credentials_unwired' });
  });

  it('never calls the broker without a ref', async () => {
    const broker = { recover: vi.fn() };
    const report = await run(broker, null);
    expect(broker.recover).not.toHaveBeenCalled();
    expect(report.credential).toBeNull();
    expect(report.complete).toBe(true);
  });

  it('ends a broker that never settles at the deadline', async () => {
    const broker = { recover: vi.fn(() => new Promise<never>(() => undefined)) };
    const w = ids();
    const done = recoverExperimentResources(
      input(w, tempDir('bench-recover-'), new FakeEgressDocker().port, {
        accountRef: ref,
        broker: broker as never,
        limits: { scopeMs: 9_000 },
      }),
    );
    await reached(() => broker.recover.mock.calls.length === 1);
    await vi.advanceTimersByTimeAsync(9_000);
    const report = await done;
    expect(report.complete).toBe(false);
    expect(report.credential).toEqual({ ref, status: 'unverified', code: 'recover_deadline' });
  });

  it('keeps a scope problem and a recovered credential separate', async () => {
    const w = ids();
    const parent = tempDir('bench-recover-');
    mkdirSync(path.join(parent, scratchName(w.identity)), { mode: 0o700 });
    writeFileSync(
      path.join(parent, scratchName(w.identity), JOURNAL_FILE),
      JSON.stringify([{ kind: 'container', name: 'other', role: 'x', status: 'intended' }]),
    );
    const broker = { recover: async () => ({ ok: true, carried: true, generation: 2 }) };
    const report = await recoverExperimentResources(
      input(w, parent, new FakeEgressDocker().port, {
        runIds: [w.run],
        accountRef: ref,
        broker: broker as never,
      }),
    );
    expect(report.complete).toBe(false);
    expect(report.credential).toMatchObject({ status: 'recovered' });
  });
});

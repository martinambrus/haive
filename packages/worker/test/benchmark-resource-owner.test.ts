import { randomBytes, randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { installId } from '@haive/shared';
import { ResourceRefusal, type RefusalCode } from '../src/benchmark/resource-guards.js';
import {
  BENCHMARK_LABEL,
  ResourceJournal,
  benchmarkInstallId,
  cleanupJournalled,
  createOwnedNetwork,
  createOwnedVolume,
  ownershipLabels,
  resolveIdentity,
  type DockerPort,
  type JournalEntry,
  type OwnerIdentity,
} from '../src/benchmark/resource-owner.js';

const LIVE = 'live_a';
const hex = (n: number): string => randomBytes(n).toString('hex');
const flush = async (): Promise<void> => {
  for (let i = 0; i < 60; i += 1) await Promise.resolve();
};

function makeIdentity(): OwnerIdentity {
  return resolveIdentity(
    { owner: 's3d1-test', experiment: randomUUID(), observation: randomUUID() },
    LIVE,
  );
}

function codeSync(fn: () => unknown): RefusalCode {
  try {
    fn();
  } catch (e) {
    expect(e).toBeInstanceOf(ResourceRefusal);
    return (e as ResourceRefusal).code;
  }
  throw new Error('expected a throw');
}

type Res = { exitCode: number | null; stdout: string; stderr: string; timedOut: boolean };
const ok = (stdout = ''): Res => ({ exitCode: 0, stdout, stderr: '', timedOut: false });

interface Item {
  id: string;
  name: string;
  labels: Record<string, string>;
}

/** An in-memory docker that answers exactly the argv shapes the journal cleanup issues. */
class FakeDocker {
  containers: Item[] = [];
  networks: Item[] = [];
  volumes: Item[] = [];
  calls: string[][] = [];
  opts: Array<{ timeoutMs?: number } | undefined> = [];
  inFlight = 0;
  maxInFlight = 0;
  stickyRemoval = false;
  /** Return a result (or throw) for a call instead of the registry answer. */
  intercept?: (args: string[], n: number) => Res | Promise<Res> | undefined;
  /** When set, every call waits for the test to release it. */
  gated = false;
  pending: Array<() => void> = [];
  order?: string[];
  onCall?: () => void;

  port: DockerPort = async (args, opts) => {
    this.calls.push([...args]);
    this.opts.push(opts);
    this.order?.push(`docker:${args.slice(0, 2).join(' ')}`);
    this.onCall?.();
    this.inFlight += 1;
    this.maxInFlight = Math.max(this.maxInFlight, this.inFlight);
    try {
      if (this.gated) await new Promise<void>((r) => this.pending.push(r));
      else await Promise.resolve();
      const forced = this.intercept?.(args, this.calls.length);
      if (forced) return Object.freeze({ ...(await forced) });
      return Object.freeze(this.answer(args));
    } finally {
      this.inFlight -= 1;
    }
  };

  private rows(items: Item[], match: (i: Item) => boolean): Res {
    const lines = items
      .filter(match)
      .map((i) =>
        [
          i.id,
          i.name,
          i.labels['haive.install'] ?? '',
          i.labels[BENCHMARK_LABEL.owner] ?? '',
          i.labels[BENCHMARK_LABEL.experiment] ?? '',
          i.labels[BENCHMARK_LABEL.observation] ?? '',
        ].join('\t'),
      );
    return ok(lines.length ? `${lines.join('\n')}\n` : '');
  }

  private filterValue(args: string[], key: 'id' | 'name'): string {
    const f = args[args.indexOf('--filter') + 1] ?? '';
    expect(f.startsWith(`${key}=`)).toBe(true);
    return f.slice(key.length + 1);
  }

  /** Docker filters match substrings: id=<x> or name=^/<x>$ both answer by substring. */
  private matcher(args: string[], anchor: string): (i: Item) => boolean {
    const f = args[args.indexOf('--filter') + 1] ?? '';
    if (f.startsWith('id=')) return (i) => i.id.includes(f.slice(3));
    expect(f.startsWith(`name=^${anchor}`) && f.endsWith('$')).toBe(true);
    const v = f.slice(`name=^${anchor}`.length, -1);
    return (i) => i.name.includes(v);
  }

  private formatOf(args: string[]): string {
    return args[args.indexOf('--format') + 1] ?? '';
  }

  answer(args: string[]): Res {
    const [a, b] = args;
    if (a === 'ps') {
      expect(args.slice(0, 3)).toEqual(['ps', '-a', '--no-trunc']);
      this.checkFormat(args);
      return this.rows(this.containers, this.matcher(args, '/'));
    }
    if (a === 'network' && b === 'ls') {
      expect(args).toContain('--no-trunc');
      this.checkFormat(args);
      return this.rows(this.networks, this.matcher(args, ''));
    }
    if (a === 'volume' && b === 'ls') {
      this.checkFormat(args);
      const v = this.filterValue(args, 'name');
      return this.rows(this.volumes, (i) => i.name.includes(v));
    }
    if (a === 'rm') {
      if (!this.stickyRemoval) this.containers = this.containers.filter((i) => i.id !== args[3]);
      return ok(`${args[3]}\n`);
    }
    if (a === 'network' && b === 'rm') {
      if (!this.stickyRemoval) this.networks = this.networks.filter((i) => i.id !== args[2]);
      return ok(`${args[2]}\n`);
    }
    if (a === 'volume' && b === 'rm') {
      if (!this.stickyRemoval) this.volumes = this.volumes.filter((i) => i.name !== args[2]);
      return ok(`${args[2]}\n`);
    }
    if (a === 'volume' && b === 'create') return ok(`${args[args.length - 1]}\n`);
    if (a === 'network' && b === 'create') return ok(`${hex(32)}\n`);
    throw new Error(`unexpected docker argv: ${args.join(' ')}`);
  }

  private checkFormat(args: string[]): void {
    const f = this.formatOf(args);
    for (const k of [
      'haive.install',
      BENCHMARK_LABEL.owner,
      BENCHMARK_LABEL.experiment,
      BENCHMARK_LABEL.observation,
    ]) {
      expect(f).toContain(k);
    }
  }

  release(): void {
    this.pending.shift()?.();
  }

  removals(): string[][] {
    return this.calls.filter(
      (c) =>
        c[0] === 'rm' ||
        (c[0] === 'network' && c[1] === 'rm') ||
        (c[0] === 'volume' && c[1] === 'rm'),
    );
  }
}

interface World {
  identity: OwnerIdentity;
  journal: ResourceJournal;
  docker: FakeDocker;
  container: Item;
  network: Item;
  volume: Item;
  persisted: Array<readonly JournalEntry[]>;
}

async function world(
  persist?: (e: readonly JournalEntry[]) => Promise<void>,
  withEntries = true,
): Promise<World> {
  const identity = makeIdentity();
  const persisted: Array<readonly JournalEntry[]> = [];
  const journal = new ResourceJournal(
    identity,
    persist ??
      (async (e) => {
        persisted.push(e.map((x) => ({ ...x })));
      }),
  );
  const docker = new FakeDocker();
  const labels = (role: string) => ownershipLabels(identity, role);
  const container: Item = { id: hex(32), name: `c_${hex(6)}`, labels: labels('agent') };
  const network: Item = { id: hex(32), name: `${identity.installId}-net`, labels: labels('net') };
  const volume: Item = {
    name: `${identity.installId}_ws_${hex(16)}`,
    id: '',
    labels: labels('ws'),
  };
  volume.id = volume.name;
  if (withEntries) {
    await journal.intend('container', container.name, 'agent');
    await journal.created(container.name, container.id);
    await journal.intend('network', network.name, 'net');
    await journal.created(network.name, network.id);
    await journal.intend('volume', volume.name, 'ws');
    await journal.created(volume.name);
    docker.containers.push(container);
    docker.networks.push(network);
    docker.volumes.push(volume);
  }
  return { identity, journal, docker, container, network, volume, persisted };
}

const statusOf = (j: ResourceJournal, name: string) =>
  j.entries().find((e) => e.name === name)?.status;

describe('labels and creation', () => {
  it('O1 ownership labels carry every key plus the nondefault install', () => {
    const id = makeIdentity();
    const l = ownershipLabels(id, 'workspace', { extra_key: 'v' });
    expect(l).toMatchObject({
      [BENCHMARK_LABEL.owner]: id.owner,
      [BENCHMARK_LABEL.experiment]: id.experiment,
      [BENCHMARK_LABEL.observation]: id.observation,
      [BENCHMARK_LABEL.role]: 'workspace',
      'haive.install': id.installId,
      extra_key: 'v',
    });
    expect(BENCHMARK_LABEL.version).toBe('haive.benchmark.version');
    expect(typeof l[BENCHMARK_LABEL.version]).toBe('string');
    expect(id.installId).not.toBe('haive');
  });

  it('O1 an extra that contradicts a reserved label is refused, an identical one is fine', () => {
    const id = makeIdentity();
    for (const key of [
      'haive.install',
      BENCHMARK_LABEL.owner,
      BENCHMARK_LABEL.experiment,
      BENCHMARK_LABEL.observation,
      BENCHMARK_LABEL.role,
      BENCHMARK_LABEL.version,
    ]) {
      expect(
        codeSync(() => ownershipLabels(id, 'workspace', { [key]: 'other' })),
        key,
      ).toBe('label_conflict');
    }
    expect(() => ownershipLabels(id, 'workspace', { 'haive.install': id.installId })).not.toThrow();
  });

  it('O1 createOwnedVolume labels the volume and journals it created', async () => {
    const w = await world(undefined, false);
    const name = await createOwnedVolume(w.docker.port, w.journal, 'workspace');
    expect(name).toMatch(new RegExp(`^${w.identity.installId}_workspace_[0-9a-f]{32}$`));
    const argv = w.docker.calls[0]!;
    expect(argv.slice(0, 2)).toEqual(['volume', 'create']);
    expect(argv[argv.length - 1]).toBe(name);
    const pairs = argv.flatMap((a, i) => (argv[i - 1] === '--label' ? [a] : []));
    for (const [k, v] of Object.entries(ownershipLabels(w.identity, 'workspace'))) {
      expect(pairs).toContain(`${k}=${v}`);
    }
    expect(w.journal.entries()).toMatchObject([{ kind: 'volume', name, status: 'created' }]);
  });

  it('O1 createOwnedVolume with bind adds the local-driver bind options and journals created', async () => {
    const w = await world(undefined, false);
    const root = `/tmp/bench-${hex(4)}`;
    const device = `${root}/wrappers`;
    const name = await createOwnedVolume(w.docker.port, w.journal, 'wrappers', {
      bind: { device, root },
    });
    const argv = w.docker.calls[0]!;
    expect(argv.slice(0, 8)).toEqual([
      'volume',
      'create',
      '--driver',
      'local',
      '--opt',
      'type=none',
      '--opt',
      'o=bind',
    ]);
    expect(argv.slice(8, 10)).toEqual(['--opt', `device=${device}`]);
    expect(argv[argv.length - 1]).toBe(name);
    const pairs = argv.flatMap((a, i) => (argv[i - 1] === '--label' ? [a] : []));
    for (const [k, v] of Object.entries(ownershipLabels(w.identity, 'wrappers'))) {
      expect(pairs).toContain(`${k}=${v}`);
    }
    expect(w.journal.entries()).toMatchObject([{ kind: 'volume', name, status: 'created' }]);
  });

  it.each([
    ['a relative device', 'wrappers'],
    ['a device outside the root', '/tmp/elsewhere/w'],
    ['a dot dot device', '/tmp/bench-root/../etc'],
    ['a comma', '/tmp/bench-root/a,b'],
    ['a space', '/tmp/bench-root/a b'],
    ['the root itself', '/tmp/bench-root'],
  ])(
    'O1 createOwnedVolume refuses %s with no docker call and no journal entry',
    async (_n, device) => {
      const w = await world(undefined, false);
      await expect(
        createOwnedVolume(w.docker.port, w.journal, 'wrappers', {
          bind: { device, root: '/tmp/bench-root' },
        }),
      ).rejects.toMatchObject({ code: 'mount_bind_arbitrary' });
      expect(w.docker.calls).toEqual([]);
      expect(w.journal.entries()).toEqual([]);
      expect(w.persisted).toEqual([]);
    },
  );

  it('O1 createOwnedNetwork is internal, labelled and journals the returned id', async () => {
    const w = await world(undefined, false);
    const net = await createOwnedNetwork(w.docker.port, w.journal, 'obs');
    expect(net.id).toMatch(/^[0-9a-f]{64}$/);
    const argv = w.docker.calls[0]!;
    expect(argv.slice(0, 2)).toEqual(['network', 'create']);
    expect(argv).toContain('--internal');
    expect(argv[argv.length - 1]).toBe(net.name);
    const pairs = argv.flatMap((a, i) => (argv[i - 1] === '--label' ? [a] : []));
    for (const [k, v] of Object.entries(ownershipLabels(w.identity, 'obs'))) {
      expect(pairs).toContain(`${k}=${v}`);
    }
    expect(w.journal.entries()).toMatchObject([
      { kind: 'network', name: net.name, id: net.id, status: 'created' },
    ]);
  });

  it('O1c inhibitHostAddress adds the bridge option once; the default adds none', async () => {
    const w = await world(undefined, false);
    await createOwnedNetwork(w.docker.port, w.journal, 'obs');
    expect(w.docker.calls[0]).not.toContain('--opt');
    const net = await createOwnedNetwork(w.docker.port, w.journal, 'inh', {
      inhibitHostAddress: true,
    });
    const argv = w.docker.calls[1]!;
    expect(argv.filter((a) => a === '--opt')).toHaveLength(1);
    expect(argv[argv.indexOf('--opt') + 1]).toBe('com.docker.network.bridge.inhibit_ipv4=true');
    expect(argv).toContain('--internal');
    expect(argv[argv.length - 1]).toBe(net.name);
  });

  it('O1d internal:false omits --internal; the default and internal:true keep the same argv', async () => {
    const w = await world(undefined, false);
    await createOwnedNetwork(w.docker.port, w.journal, 'a');
    await createOwnedNetwork(w.docker.port, w.journal, 'b', { internal: true });
    await createOwnedNetwork(w.docker.port, w.journal, 'c', { internal: false });
    const [dflt, explicit, open] = w.docker.calls;
    expect(dflt!.slice(0, 3)).toEqual(['network', 'create', '--internal']);
    expect(explicit!.slice(0, 3)).toEqual(['network', 'create', '--internal']);
    expect(explicit).toHaveLength(dflt!.length);
    expect(open).not.toContain('--internal');
    expect(open!.slice(0, 3)).toEqual(['network', 'create', '--label']);
  });

  it('O1e internal:false combined with inhibitHostAddress keeps the bridge option only', async () => {
    const w = await world(undefined, false);
    const net = await createOwnedNetwork(w.docker.port, w.journal, 'both', {
      internal: false,
      inhibitHostAddress: true,
    });
    const argv = w.docker.calls[0]!;
    expect(argv).not.toContain('--internal');
    expect(argv.slice(0, 4)).toEqual([
      'network',
      'create',
      '--opt',
      'com.docker.network.bridge.inhibit_ipv4=true',
    ]);
    expect(argv[argv.length - 1]).toBe(net.name);
  });

  it('O1 a failing create leaves the entry intended and rejects', async () => {
    const w = await world(undefined, false);
    w.docker.intercept = () => ({ exitCode: 1, stdout: '', stderr: 'boom', timedOut: false });
    await expect(createOwnedVolume(w.docker.port, w.journal, 'workspace')).rejects.toBeDefined();
    expect(w.journal.entries()).toHaveLength(1);
    expect(w.journal.entries()[0]!.status).toBe('intended');
    w.docker.intercept = () => {
      throw new Error('docker down');
    };
    await expect(createOwnedNetwork(w.docker.port, w.journal, 'obs')).rejects.toBeDefined();
    expect(w.journal.entries().map((e) => e.status)).toEqual(['intended', 'intended']);
  });

  it('O2 the journal is persisted before docker create runs', async () => {
    const order: string[] = [];
    const w = await world(async (e) => {
      order.push(`persist:${e.map((x) => x.status).join(',')}`);
    }, false);
    w.docker.order = order;
    await createOwnedVolume(w.docker.port, w.journal, 'workspace');
    const create = order.indexOf('docker:volume create');
    expect(create).toBeGreaterThan(0);
    expect(order[create - 1]).toBe('persist:intended');
    expect(order.slice(create + 1).some((o) => o === 'persist:created')).toBe(true);
    await createOwnedNetwork(w.docker.port, w.journal, 'obs');
    const net = order.indexOf('docker:network create');
    expect(order[net - 1]).toBe('persist:created,intended');
  });

  it('O2b a rejecting persist at intend rejects, leaves no entry and issues no docker command', async () => {
    const w = await world(async () => {
      throw new Error('disk full');
    }, false);
    await expect(createOwnedVolume(w.docker.port, w.journal, 'workspace')).rejects.toThrow(
      'disk full',
    );
    await expect(createOwnedNetwork(w.docker.port, w.journal, 'obs')).rejects.toThrow('disk full');
    expect(w.journal.entries()).toEqual([]);
    expect(w.docker.calls).toEqual([]);
  });

  it('O2c overlapping persists are serialized and the last one carries every entry', async () => {
    const snaps: string[][] = [];
    let running = 0;
    let maxRunning = 0;
    let call = 0;
    const journal = new ResourceJournal(makeIdentity(), async (e) => {
      const mine = (call += 1);
      running += 1;
      maxRunning = Math.max(maxRunning, running);
      snaps.push(e.map((x) => x.name));
      // the first write is slow, the second fast: unserialized, the older snapshot lands last
      for (let i = 0; i < (mine === 1 ? 40 : 1); i += 1) await Promise.resolve();
      running -= 1;
    });
    await Promise.all([
      journal.intend('volume', 'a_vol', 'ws'),
      journal.intend('volume', 'b_vol', 'ws'),
    ]);
    expect(maxRunning).toBe(1);
    expect(snaps[snaps.length - 1]).toEqual(['a_vol', 'b_vol']);
  });

  it('O2d an intend whose own write rejects drops its entry while a concurrent one succeeds', async () => {
    let call = 0;
    const journal = new ResourceJournal(makeIdentity(), async () => {
      call += 1;
      if (call === 1) throw new Error('disk full');
    });
    const [bad, good] = await Promise.allSettled([
      journal.intend('volume', 'bad_vol', 'ws'),
      journal.intend('volume', 'good_vol', 'ws'),
    ]);
    expect(bad.status).toBe('rejected');
    expect(good.status).toBe('fulfilled');
    expect(journal.entries().map((e) => e.name)).toEqual(['good_vol']);
  });

  it('O2e a rejected mark flush does not stop later writes', async () => {
    let call = 0;
    const snaps: string[] = [];
    const journal = new ResourceJournal(makeIdentity(), async (e) => {
      call += 1;
      if (call === 2) throw new Error('flaky');
      snaps.push(e.map((x) => x.status).join(','));
    });
    await journal.intend('volume', 'v1', 'ws');
    await journal.mark('v1', 'created');
    await journal.mark('v1', 'removed');
    expect(call).toBe(3);
    expect(snaps).toEqual(['intended', 'removed']);
  });

  it('O2 duplicate intended names throw and entries() returns copies', async () => {
    const w = await world(undefined, false);
    await w.journal.intend('volume', 'dup_name', 'ws');
    await expect(w.journal.intend('volume', 'dup_name', 'ws')).rejects.toBeDefined();
    const copy = w.journal.entries();
    copy[0]!.status = 'removed';
    copy.push({ kind: 'volume', name: 'x', role: 'r', status: 'created' });
    expect(w.journal.entries()).toHaveLength(1);
    expect(w.journal.entries()[0]!.status).toBe('intended');
  });
});

describe('cleanup', () => {
  it('O3 removes exactly the journalled ids and names and never touches decoys', async () => {
    const w = await world();
    const { identity } = w;
    const l = (over: Record<string, string>) => ({
      ...ownershipLabels(identity, 'agent'),
      ...over,
    });
    const decoys = {
      sameInstanceOtherObservation: {
        id: hex(32),
        name: 'd1',
        labels: l({ [BENCHMARK_LABEL.observation]: randomUUID() }),
      },
      defaultInstall: { id: hex(32), name: 'd2', labels: l({ 'haive.install': 'haive' }) },
      unlabelled: { id: hex(32), name: 'd3', labels: {} },
    };
    w.docker.containers.push(...Object.values(decoys));
    const prefixVolume: Item = {
      name: `${w.volume.name}_extra`,
      id: `${w.volume.name}_extra`,
      labels: ownershipLabels(identity, 'ws'),
    };
    w.docker.volumes.push(prefixVolume);

    const report = await cleanupJournalled(w.journal, w.docker.port);

    expect(report.removed.map((e) => e.name).sort()).toEqual(
      [w.container.name, w.network.name, w.volume.name].sort(),
    );
    expect(report.unverified).toEqual([]);
    expect(report.refused).toEqual([]);
    expect(w.journal.entries().map((e) => e.status)).toEqual(['removed', 'removed', 'removed']);
    expect(w.docker.containers.map((c) => c.id).sort()).toEqual(
      Object.values(decoys)
        .map((d) => d.id)
        .sort(),
    );
    expect(w.docker.volumes).toEqual([prefixVolume]);
    const allowed = new Set([w.container.id, w.network.id, w.volume.name]);
    expect(w.docker.removals()).toEqual([
      ['rm', '-f', '-v', w.container.id],
      ['network', 'rm', w.network.id],
      ['volume', 'rm', w.volume.name],
    ]);
    for (const c of w.docker.calls) {
      expect(c).not.toContain('prune');
      if (c.includes('rm')) expect(c).not.toContain('--filter');
    }
    for (const rm of w.docker.removals()) expect(allowed.has(rm[rm.length - 1]!)).toBe(true);
  });

  it('O3b a role limit settles only that role and never lists the others', async () => {
    const w = await world();
    const vc: Item = {
      id: hex(32),
      name: `v_${hex(6)}`,
      labels: ownershipLabels(w.identity, 'verify'),
    };
    const vn: Item = {
      id: hex(32),
      name: `${w.identity.installId}-verify-${hex(4)}`,
      labels: ownershipLabels(w.identity, 'verify'),
    };
    await w.journal.intend('container', vc.name, 'verify');
    await w.journal.created(vc.name, vc.id);
    await w.journal.intend('network', vn.name, 'verify');
    await w.journal.created(vn.name, vn.id);
    w.docker.containers.push(vc);
    w.docker.networks.push(vn);

    const report = await cleanupJournalled(w.journal, w.docker.port, { role: 'verify' });

    expect(report.removed.map((e) => e.name).sort()).toEqual([vc.name, vn.name].sort());
    expect(w.docker.removals()).toEqual([
      ['rm', '-f', '-v', vc.id],
      ['network', 'rm', vn.id],
    ]);
    for (const c of w.docker.calls) {
      for (const other of [w.container, w.network, w.volume]) {
        expect(c.join(' ')).not.toContain(other.id);
        expect(c.join(' ')).not.toContain(other.name);
      }
    }
    expect(statusOf(w.journal, w.container.name)).toBe('created');
    expect(statusOf(w.journal, w.network.name)).toBe('created');
    expect(statusOf(w.journal, w.volume.name)).toBe('created');
    expect(w.docker.containers).toContain(w.container);

    const rest = await cleanupJournalled(w.journal, w.docker.port);
    expect(rest.removed.map((e) => e.name).sort()).toEqual(
      [w.container.name, w.network.name, w.volume.name].sort(),
    );
  });

  it('O3 an entry already absent on the first listing is removed without any rm', async () => {
    const w = await world();
    w.docker.containers = [];
    w.docker.networks = [];
    w.docker.volumes = [];
    const report = await cleanupJournalled(w.journal, w.docker.port);
    expect(report.removed).toHaveLength(3);
    expect(w.docker.removals()).toEqual([]);
  });

  it('O4 a removal that does not make the resource vanish is unverified', async () => {
    const w = await world();
    w.docker.stickyRemoval = true;
    const report = await cleanupJournalled(w.journal, w.docker.port);
    expect(report.removed).toEqual([]);
    expect(report.unverified.map((e) => e.name).sort()).toEqual(
      [w.container.name, w.network.name, w.volume.name].sort(),
    );
    expect(w.journal.entries().map((e) => e.status)).toEqual([
      'unverified',
      'unverified',
      'unverified',
    ]);
    expect(w.journal.entries()).toHaveLength(3);
  });

  it.each([
    ['exit 1', (): Res => ({ exitCode: 1, stdout: '', stderr: 'x', timedOut: false })],
    ['timeout', (): Res => ({ exitCode: null, stdout: '', stderr: '', timedOut: true })],
    ['garbage', (): Res => ok('this is not a row\n')],
    ['short row', (): Res => ok('a\tb\n')],
  ])('O4 a listing with %s is unknown, never removed by assumption', async (_n, bad) => {
    const w = await world();
    w.docker.intercept = (args) => (args.includes('ls') || args[0] === 'ps' ? bad() : undefined);
    const report = await cleanupJournalled(w.journal, w.docker.port);
    expect(report.removed).toEqual([]);
    expect(report.unverified).toHaveLength(3);
    expect(w.docker.removals()).toEqual([]);
    expect(w.journal.entries().every((e) => e.status === 'unverified')).toBe(true);
  });

  it('O4 a failing re-listing after a removal stays unverified', async () => {
    const w = await world();
    let lists = 0;
    w.docker.intercept = (args) => {
      if (args[0] === 'ps' && ++lists === 2) return { ...ok(), exitCode: 1 };
      return undefined;
    };
    const report = await cleanupJournalled(w.journal, w.docker.port);
    expect(report.unverified.map((e) => e.name)).toEqual([w.container.name]);
    expect(report.removed).toHaveLength(2);
    expect(statusOf(w.journal, w.container.name)).toBe('unverified');
  });

  it.each([
    ['install', 'haive.install', 'haive'],
    ['owner', BENCHMARK_LABEL.owner, 'someone-else'],
    ['experiment', BENCHMARK_LABEL.experiment, randomUUID()],
    ['observation', BENCHMARK_LABEL.observation, randomUUID()],
    ['install missing', 'haive.install', ''],
  ])('O5 a resource whose %s label differs is refused and never removed', async (_n, key, val) => {
    const w = await world();
    for (const item of [w.container, w.network, w.volume])
      item.labels = { ...item.labels, [key]: val };
    const report = await cleanupJournalled(w.journal, w.docker.port);
    expect(report.refused).toHaveLength(3);
    expect(report.removed).toEqual([]);
    expect(w.docker.removals()).toEqual([]);
    expect(w.journal.entries().every((e) => e.status === 'refused')).toBe(true);
  });

  it('O5 a container or network with the journalled id but another name is refused', async () => {
    const w = await world();
    w.container.name = 'someone_elses_name';
    w.network.name = 'someone_elses_net';
    const report = await cleanupJournalled(w.journal, w.docker.port);
    expect(report.refused.map((e) => e.kind).sort()).toEqual(['container', 'network']);
    expect(w.docker.removals()).toEqual([['volume', 'rm', w.volume.name]]);
  });

  it('O6 commands are strictly sequential and cleanup waits for the last one', async () => {
    const w = await world();
    w.docker.gated = true;
    let done = false;
    const p = cleanupJournalled(w.journal, w.docker.port).then((r) => {
      done = true;
      return r;
    });
    let released = 0;
    for (let i = 0; i < 40; i += 1) {
      await flush();
      if (w.docker.pending.length === 0) break;
      expect(w.docker.pending).toHaveLength(1);
      expect(done).toBe(false);
      w.docker.release();
      released += 1;
    }
    const report = await p;
    expect(released).toBe(9);
    expect(w.docker.maxInFlight).toBe(1);
    expect(report.removed).toHaveLength(3);
  });

  it('O7 an exhausted total budget marks the rest unverified without more commands', async () => {
    const w = await world();
    let clock = 5_000_000;
    const startedAt: number[] = [];
    w.docker.onCall = () => {
      startedAt.push(clock);
      clock += 1_000;
    };
    const report = await cleanupJournalled(w.journal, w.docker.port, {
      totalMs: 1_500,
      commandTimeoutMs: 777,
      now: () => clock,
    });
    expect(startedAt.length).toBeGreaterThan(0);
    for (const t of startedAt) expect(t - 5_000_000).toBeLessThan(1_500);
    for (const o of w.docker.opts) expect(o?.timeoutMs).toBeLessThanOrEqual(777);
    const all = [...report.removed, ...report.unverified, ...report.refused];
    expect(all).toHaveLength(3);
    expect(report.unverified.map((e) => e.name)).toContain(w.volume.name);
    expect(statusOf(w.journal, w.volume.name)).toBe('unverified');
    expect(w.docker.calls.some((c) => c[0] === 'volume')).toBe(false);
  });

  it('O8 a docker rejection never rejects cleanup', async () => {
    const w = await world();
    w.docker.intercept = (args) => {
      if (args[0] === 'ps') throw new Error('docker exploded');
      return undefined;
    };
    const report = await cleanupJournalled(w.journal, w.docker.port);
    expect(report.unverified.map((e) => e.name)).toEqual([w.container.name]);
    expect(report.removed).toHaveLength(2);
  });

  it('O8 a rejecting persist never rejects cleanup and prior copies stay untouched', async () => {
    let failing = false;
    const w = await world(async () => {
      if (failing) throw new Error('disk full');
    });
    failing = true;
    const before = w.journal.entries();
    const snapshot = JSON.parse(JSON.stringify(before)) as unknown;
    const report = await cleanupJournalled(w.journal, w.docker.port);
    expect(report.removed).toHaveLength(3);
    expect(before).toEqual(snapshot);
    expect(w.journal.entries().every((e) => e.status === 'removed')).toBe(true);
  });

  it('O8 persist is awaited after each status change', async () => {
    const w = await world();
    const before = w.persisted.length;
    await cleanupJournalled(w.journal, w.docker.port);
    expect(w.persisted.length).toBeGreaterThanOrEqual(before + 3);
    expect(w.persisted[w.persisted.length - 1]!.every((e) => e.status === 'removed')).toBe(true);
  });

  it('O9 cleans containers, then networks, then volumes whatever the journal order', async () => {
    const identity = makeIdentity();
    const journal = new ResourceJournal(identity);
    const docker = new FakeDocker();
    const v = `${identity.installId}_ws_${hex(4)}`;
    const n = `${identity.installId}-n`;
    const c = `c_${hex(4)}`;
    await journal.intend('volume', v, 'ws');
    await journal.created(v);
    await journal.intend('network', n, 'net');
    await journal.created(n, hex(32));
    await journal.intend('container', c, 'agent');
    await journal.created(c, hex(32));
    await cleanupJournalled(journal, docker.port);
    const kinds = docker.calls.map((a) =>
      a[0] === 'ps' || a[0] === 'rm' ? 'c' : a[0] === 'network' ? 'n' : 'v',
    );
    expect(kinds).toEqual(['c', 'n', 'v']);
  });
});

describe('cleanup of an entry without an id', () => {
  async function intendedOnly(kind: 'container' | 'network') {
    const w = await world(undefined, false);
    const name = kind === 'container' ? `c_${hex(6)}` : `${w.identity.installId}-n-${hex(6)}`;
    await w.journal.intend(kind, name, 'r');
    const item: Item = { id: hex(32), name, labels: ownershipLabels(w.identity, 'r') };
    (kind === 'container' ? w.docker.containers : w.docker.networks).push(item);
    return { w, name, item };
  }

  it.each(['container', 'network'] as const)(
    'O11 an intended-only %s is removed by its listed id and the entry learns it',
    async (kind) => {
      const { w, name, item } = await intendedOnly(kind);
      const decoy: Item = { id: hex(32), name: `${name}_decoy`, labels: item.labels };
      (kind === 'container' ? w.docker.containers : w.docker.networks).push(decoy);
      const report = await cleanupJournalled(w.journal, w.docker.port);
      expect(report.removed).toMatchObject([{ name, id: item.id, status: 'removed' }]);
      expect(w.docker.removals()).toEqual([
        kind === 'container' ? ['rm', '-f', '-v', item.id] : ['network', 'rm', item.id],
      ]);
      expect(w.docker.calls[0]!).toContain(
        kind === 'container' ? `name=^/${name}$` : `name=^${name}$`,
      );
    },
  );

  it.each(['container', 'network'] as const)(
    'O11 an exact-name %s with foreign or unlabelled labels is refused, never removed',
    async (kind) => {
      for (const labels of [{}, { 'haive.install': 'haive' }] as Array<Record<string, string>>) {
        const { w, item } = await intendedOnly(kind);
        item.labels = labels;
        const report = await cleanupJournalled(w.journal, w.docker.port);
        expect(report.refused).toHaveLength(1);
        expect(report.removed).toEqual([]);
        expect(w.docker.removals()).toEqual([]);
      }
    },
  );

  it('O11 a prefix-sharing decoy is never touched and an absent name is removed without rm', async () => {
    const { w, name, item } = await intendedOnly('container');
    w.docker.containers = [{ ...item, id: hex(32), name: `${name}_longer` }];
    const report = await cleanupJournalled(w.journal, w.docker.port);
    expect(report.removed).toHaveLength(1);
    expect(w.docker.removals()).toEqual([]);
    expect(w.docker.containers).toHaveLength(1);
  });

  it('O11 a failing name listing is unverified', async () => {
    const { w } = await intendedOnly('network');
    w.docker.intercept = () => ({ exitCode: 1, stdout: '', stderr: 'x', timedOut: false });
    const report = await cleanupJournalled(w.journal, w.docker.port);
    expect(report.unverified).toHaveLength(1);
    expect(w.docker.removals()).toEqual([]);
  });
});

describe('identity', () => {
  it('O10 benchmarkInstallId is deterministic, unique and a valid install id', () => {
    const u = randomUUID();
    expect(benchmarkInstallId(u)).toBe(`bench_${u.replace(/-/g, '').slice(0, 20)}`);
    expect(benchmarkInstallId(u)).toBe(benchmarkInstallId(u));
    expect(benchmarkInstallId(u)).toHaveLength(26);
    expect(benchmarkInstallId(randomUUID())).not.toBe(benchmarkInstallId(u));
    expect(installId({ HAIVE_INSTALL_ID: benchmarkInstallId(u) })).toBe(benchmarkInstallId(u));
  });

  it('O10 resolveIdentity derives the install id and refuses malformed input', () => {
    const experiment = randomUUID();
    const observation = randomUUID();
    const id = resolveIdentity({ owner: 'a'.repeat(63), experiment, observation }, LIVE);
    expect(id).toEqual({
      owner: 'a'.repeat(63),
      experiment,
      observation,
      installId: benchmarkInstallId(observation),
    });
    const bad: Array<[string, string, string]> = [
      ['', experiment, observation],
      ['Upper', experiment, observation],
      ['-lead', experiment, observation],
      ['a'.repeat(64), experiment, observation],
      ['o', 'not-a-uuid', observation],
      ['o', experiment.toUpperCase(), observation],
      ['o', experiment, 'nope'],
      ['o', experiment, observation.toUpperCase()],
    ];
    for (const [owner, e, o] of bad) {
      expect(codeSync(() => resolveIdentity({ owner, experiment: e, observation: o }, LIVE))).toBe(
        'identity_invalid',
      );
    }
    expect(
      codeSync(() =>
        resolveIdentity({ owner: 'o', experiment, observation }, benchmarkInstallId(observation)),
      ),
    ).toBe('install_live');
  });
});

describe('database and role entries', () => {
  it('intend keeps the nonce and persists it before anything else can run', async () => {
    const id = makeIdentity();
    const seen: JournalEntry[][] = [];
    const journal = new ResourceJournal(id, async (e) => {
      seen.push(e.map((x) => ({ ...x })));
    });
    const nonce = hex(16);
    await journal.intend('role', 'bench_role_x', 'db', { nonce });
    await journal.intend('database', 'bench_core_x', 'db', { nonce });
    expect(seen.at(-1)!.map((e) => [e.kind, e.nonce])).toEqual([
      ['role', nonce],
      ['database', nonce],
    ]);
    expect(journal.entries()[0]).toEqual({
      kind: 'role',
      name: 'bench_role_x',
      role: 'db',
      status: 'intended',
      nonce,
    });
  });

  it('cleanupJournalled issues no docker call for them', async () => {
    const journal = new ResourceJournal(makeIdentity());
    await journal.intend('role', 'bench_role_x', 'db', { nonce: hex(16) });
    await journal.intend('database', 'bench_core_x', 'db', { nonce: hex(16) });
    const calls: string[][] = [];
    const docker: DockerPort = async (args) => {
      calls.push(args);
      return ok();
    };
    const report = await cleanupJournalled(journal, docker);
    expect(calls).toEqual([]);
    expect(report).toEqual({ removed: [], unverified: [], refused: [] });
    expect(journal.entries().map((e) => e.status)).toEqual(['intended', 'intended']);
  });

  it('restore loads entries verbatim and refuses a malformed shape', async () => {
    const id = makeIdentity();
    const entries: JournalEntry[] = [
      { kind: 'database', name: 'bench_core_x', role: 'db', status: 'created', nonce: hex(16) },
      { kind: 'container', name: 'c1', id: hex(32), role: 'cli', status: 'unverified' },
    ];
    const persisted: JournalEntry[][] = [];
    const journal = ResourceJournal.restore(id, entries, async (e) => {
      persisted.push(e.map((x) => ({ ...x })));
    });
    expect(journal.identity).toBe(id);
    expect(journal.entries()).toEqual(entries);
    await journal.mark('c1', 'removed');
    expect(persisted.at(-1)![1]!.status).toBe('removed');
    for (const bad of [
      'x',
      [null],
      [{ kind: 'pod', name: 'a', role: 'r', status: 'created' }],
      [{ kind: 'volume', name: 'a', role: 'r', status: 'gone' }],
      [{ kind: 'volume', name: '', role: 'r', status: 'created' }],
      [{ kind: 'volume', name: 'a', role: 'r', status: 'created', nonce: 5 }],
      [
        { kind: 'volume', name: 'a', role: 'r', status: 'created' },
        { kind: 'volume', name: 'a', role: 'r', status: 'created' },
      ],
    ]) {
      expect(() => ResourceJournal.restore(id, bad as never)).toThrow();
    }
  });

  it.each([
    ['short', 'abc'],
    ['uppercase', 'A'.repeat(64)],
    ['63 characters', 'a'.repeat(63)],
    ['65 characters', 'a'.repeat(65)],
    ['not hex', 'g'.repeat(64)],
    ['a number', 5],
    ['an object', {}],
  ])('restore refuses an id that is %s', (_n, bad) => {
    const entry = { kind: 'container', name: 'c1', id: bad, role: 'cli', status: 'created' };
    expect(() => ResourceJournal.restore(makeIdentity(), [entry])).toThrow(
      'journal entry is malformed',
    );
  });

  it('restore loads a full 64-hex id', () => {
    const id = hex(32);
    const entry = { kind: 'container', name: 'c1', id, role: 'cli', status: 'created' };
    const journal = ResourceJournal.restore(makeIdentity(), [entry]);
    expect(journal.entries()[0]!.id).toBe(id);
  });
});

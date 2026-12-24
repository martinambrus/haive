import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  ensureDirNoFollow,
  lstatNoFollow,
  readTextNoFollow,
  removeNoFollow,
  writeFileNoFollow,
} from '@haive/shared/fs-safe';
import {
  recoverObservationScope,
  withObservationScope,
} from '../src/benchmark/observation-scope.js';
import {
  BENCHMARK_LABEL,
  createOwnedNetwork,
  createOwnedVolume,
  ownedContainerName,
  ownershipLabels,
  resolveIdentity,
  type DockerPort,
  type JournalEntry,
  type OwnerIdentity,
} from '../src/benchmark/resource-owner.js';

const LIVE = 'live_a';
const hex = (n: number): string => randomBytes(n).toString('hex');
const flush = async (): Promise<void> => {
  for (let i = 0; i < 200; i += 1) await new Promise<void>((r) => setImmediate(r));
};
// Real filesystem work completes in event-loop time, not in a fixed number of turns: bound by clock.
const until = async (cond: () => boolean): Promise<void> => {
  const deadline = Date.now() + 10_000;
  while (!cond() && Date.now() < deadline) await new Promise<void>((r) => setImmediate(r));
  expect(cond()).toBe(true);
};

type Res = { exitCode: number | null; stdout: string; stderr: string; timedOut: boolean };
const ok = (stdout = ''): Res => ({ exitCode: 0, stdout, stderr: '', timedOut: false });

interface Item {
  id: string;
  name: string;
  labels: Record<string, string>;
}

class FakeDocker {
  containers: Item[] = [];
  networks: Item[] = [];
  volumes: Item[] = [];
  calls: string[][] = [];
  inFlight = 0;
  maxInFlight = 0;
  stickyRemoval = false;
  gated = false;
  pending: Array<() => void> = [];
  onCall?: (args: string[]) => Promise<void>;
  order?: string[];

  port: DockerPort = async (args) => {
    this.calls.push([...args]);
    this.order?.push(`docker:${args.slice(0, 2).join(' ')}`);
    this.inFlight += 1;
    this.maxInFlight = Math.max(this.maxInFlight, this.inFlight);
    try {
      if (this.gated) await new Promise<void>((r) => this.pending.push(r));
      else await Promise.resolve();
      await this.onCall?.(args);
      return this.answer(args);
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

  private labelsOf(args: string[]): Record<string, string> {
    const labels: Record<string, string> = {};
    args.forEach((a, i) => {
      if (a === '--label') {
        const [k, ...v] = args[i + 1]!.split('=');
        labels[k!] = v.join('=');
      }
    });
    return labels;
  }

  private matcher(args: string[], anchor: string): (i: Item) => boolean {
    const f = args[args.indexOf('--filter') + 1] ?? '';
    if (f.startsWith('id=')) return (i) => i.id.includes(f.slice(3));
    const v = f.slice(`name=^${anchor}`.length, -1);
    return (i) => i.name.includes(v);
  }

  answer(args: string[]): Res {
    const [a, b] = args;
    if (a === 'ps') return this.rows(this.containers, this.matcher(args, '/'));
    if (a === 'network' && b === 'ls') return this.rows(this.networks, this.matcher(args, ''));
    if (a === 'volume' && b === 'ls') {
      const v = (args[args.indexOf('--filter') + 1] ?? '').slice('name='.length);
      return this.rows(this.volumes, (i) => i.name.includes(v));
    }
    if (a === 'rm') {
      if (!this.stickyRemoval) this.containers = this.containers.filter((i) => i.id !== args[3]);
      return ok();
    }
    if (a === 'network' && b === 'rm') {
      if (!this.stickyRemoval) this.networks = this.networks.filter((i) => i.id !== args[2]);
      return ok();
    }
    if (a === 'volume' && b === 'rm') {
      if (!this.stickyRemoval) this.volumes = this.volumes.filter((i) => i.name !== args[2]);
      return ok();
    }
    if (a === 'volume' && b === 'create') {
      const name = args[args.length - 1]!;
      this.volumes.push({ id: name, name, labels: this.labelsOf(args) });
      return ok(`${name}\n`);
    }
    if (a === 'network' && b === 'create') {
      const name = args[args.length - 1]!;
      const id = hex(32);
      this.networks.push({ id, name, labels: this.labelsOf(args) });
      return ok(`${id}\n`);
    }
    throw new Error(`unexpected docker argv: ${args.join(' ')}`);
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

const roots: string[] = [];
async function makeParent(): Promise<string> {
  const parent = await mkdtemp(path.join(tmpdir(), 'obs-scope-'));
  roots.push(parent);
  return parent;
}

afterEach(async () => {
  for (const root of roots.splice(0)) {
    await removeNoFollow(path.dirname(root), path.basename(root), { recursive: true });
  }
});

const identity = (): OwnerIdentity =>
  resolveIdentity(
    { owner: 's3d1-test', experiment: randomUUID(), observation: randomUUID() },
    LIVE,
  );
const dirName = (id: OwnerIdentity): string =>
  `obs-${id.observation.replace(/-/g, '').slice(0, 20)}`;
const entriesOf = async (dir: string): Promise<JournalEntry[]> =>
  JSON.parse((await readTextNoFollow(dir, 'journal.json')) ?? 'null') as JournalEntry[];
const exists = async (parent: string, name: string): Promise<boolean> =>
  (await lstatNoFollow(parent, name)) !== null;

describe('withObservationScope', () => {
  it('S-claim: two concurrent scopes for one observation: one runs work, the other refuses', async () => {
    const parent = await makeParent();
    const id = identity();
    const docker = new FakeDocker();
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let ran = 0;
    const marker = hex(4);
    const run = () =>
      withObservationScope({ parent, identity: id, docker: docker.port }, async (s) => {
        await writeFileNoFollow(s.dir, 'scratch.txt', marker);
        ran += 1;
        await gate;
        return ran;
      });
    const settled = [run(), run()].map((p) =>
      p.then(
        (v) => ({ v }),
        (e: unknown) => ({ e }),
      ),
    );
    await until(() => ran >= 1);
    await flush();
    expect(ran).toBe(1);
    expect(await readTextNoFollow(path.join(parent, dirName(id)), 'scratch.txt')).toBe(marker);
    release();
    const results = await Promise.all(settled);
    expect(results.filter((r) => 'e' in r)).toHaveLength(1);
    expect(results.filter((r) => 'v' in r)).toHaveLength(1);
  });

  it('S1: the journal is on disk before docker create runs', async () => {
    const parent = await makeParent();
    const id = identity();
    const docker = new FakeDocker();
    let seen: JournalEntry[] | undefined;
    docker.onCall = async (args) => {
      if (args[0] === 'volume' && args[1] === 'create') {
        seen = await entriesOf(path.join(parent, dirName(id)));
      }
    };
    const r = await withObservationScope({ parent, identity: id, docker: docker.port }, (s) =>
      createOwnedVolume(docker.port, s.journal, 'work'),
    );
    expect(r.ok).toBe(true);
    expect(seen).toHaveLength(1);
    expect(seen![0]).toMatchObject({ kind: 'volume', status: 'intended', role: 'work' });
  });

  it('S2: cleanup removes only journalled resources, by exact name or id', async () => {
    const parent = await makeParent();
    const id = identity();
    const docker = new FakeDocker();
    const decoyLabels = (install: string): Record<string, string> => ({
      'haive.install': install,
      [BENCHMARK_LABEL.owner]: id.owner,
      [BENCHMARK_LABEL.experiment]: id.experiment,
      [BENCHMARK_LABEL.observation]: id.observation,
    });
    docker.containers.push(
      { id: hex(32), name: 'same-install', labels: decoyLabels(id.installId) },
      { id: hex(32), name: 'default-install', labels: { 'haive.install': 'haive' } },
      { id: hex(32), name: 'unlabelled', labels: {} },
    );
    const before = structuredClone(docker.containers);
    let volume = '';
    let network = '';
    const r = await withObservationScope(
      { parent, identity: id, docker: docker.port },
      async (s) => {
        volume = await createOwnedVolume(docker.port, s.journal, 'data');
        network = (await createOwnedNetwork(docker.port, s.journal, 'net')).name;
        docker.volumes.push({
          id: `${volume}-suffix`,
          name: `${volume}-suffix`,
          labels: decoyLabels(id.installId),
        });
      },
    );
    expect(r.ok).toBe(true);
    expect(r.cleanup.scratch).toBe('removed');
    expect(r.cleanup.report.removed.map((e) => e.name).sort()).toEqual([network, volume].sort());
    expect(docker.containers).toEqual(before);
    expect(docker.volumes.map((v) => v.name)).toEqual([`${volume}-suffix`]);
    const argv = docker.calls.flat();
    expect(argv).not.toContain('prune');
    for (const call of docker.removals()) {
      expect(call).not.toContain('--filter');
      expect(
        call.slice(call[0] === 'rm' ? 3 : 2).every((a) => a === volume || /^[0-9a-f]{64}$/.test(a)),
      ).toBe(true);
    }
    expect(docker.removals()).toHaveLength(2);
    expect(await exists(parent, dirName(id))).toBe(false);
  });

  it('S3: an unverified removal keeps the scratch and the final journal', async () => {
    const parent = await makeParent();
    const id = identity();
    const docker = new FakeDocker();
    docker.stickyRemoval = true;
    const r = await withObservationScope({ parent, identity: id, docker: docker.port }, (s) =>
      createOwnedVolume(docker.port, s.journal, 'data'),
    );
    expect(r.ok).toBe(true);
    expect(r.cleanup.scratch).toBe('kept');
    expect(r.cleanup.report.unverified.map((e) => e.name)).toEqual([
      (r as { value: string }).value,
    ]);
    const onDisk = await entriesOf(path.join(parent, dirName(id)));
    expect(onDisk).toHaveLength(1);
    expect(onDisk[0]).toMatchObject({ status: 'unverified' });
  });

  it('S4: cleanup never replaces the outcome of work', async () => {
    const parent = await makeParent();
    const docker = new FakeDocker();
    docker.stickyRemoval = true;
    const boom = new Error(hex(8));
    const failed = await withObservationScope(
      { parent, identity: identity(), docker: docker.port },
      async (s) => {
        await createOwnedVolume(docker.port, s.journal, 'data');
        throw boom;
      },
    );
    expect(failed.ok).toBe(false);
    expect((failed as { error: unknown }).error).toBe(boom);
    expect(failed.cleanup.scratch).toBe('kept');

    const value = { v: hex(8) };
    const good = await withObservationScope(
      {
        parent,
        identity: identity(),
        docker: docker.port,
        extra: [
          {
            name: 'db',
            run: async () => {
              throw new Error('teardown');
            },
          },
          { name: 'later', run: async () => 'verified' },
        ],
      },
      async () => value,
    );
    expect(good.ok).toBe(true);
    expect((good as { value: unknown }).value).toBe(value);
    expect(good.cleanup.extra).toEqual([
      { name: 'db', status: 'threw' },
      { name: 'later', status: 'verified' },
    ]);
    expect(good.cleanup.scratch).toBe('kept');
  });

  it('S5: every cleanup step is awaited, in order, one docker command at a time', async () => {
    const parent = await makeParent();
    const docker = new FakeDocker();
    const order: string[] = [];
    docker.order = order;
    const releases: Array<() => void> = [];
    let settled = false;
    const p = withObservationScope(
      {
        parent,
        identity: identity(),
        docker: docker.port,
        extra: [
          {
            name: 'a',
            run: async () => {
              order.push('extra:a');
              await new Promise<void>((r) => releases.push(r));
              return 'verified';
            },
          },
          {
            name: 'b',
            run: async () => {
              order.push('extra:b');
              await new Promise<void>((r) => releases.push(r));
              return 'verified';
            },
          },
        ],
      },
      async (s) => {
        await createOwnedVolume(docker.port, s.journal, 'data');
        await createOwnedNetwork(docker.port, s.journal, 'net');
      },
    ).then((r) => {
      settled = true;
      return r;
    });
    await until(() => releases.length === 1);
    await flush();
    expect(order.filter((o) => o.startsWith('extra'))).toEqual(['extra:a']);
    expect(docker.calls.length).toBe(2);
    releases.shift()!();
    await until(() => releases.length === 1);
    expect(order.filter((o) => o.startsWith('extra'))).toEqual(['extra:a', 'extra:b']);
    await flush();
    expect(docker.calls.length).toBe(2);
    docker.gated = true;
    releases.shift()!();
    await until(() => docker.pending.length === 1);
    expect(docker.calls.length).toBe(3);
    while (!settled) {
      docker.release();
      await flush();
      expect(docker.maxInFlight).toBe(1);
    }
    const r = await p;
    expect(r.cleanup.scratch).toBe('removed');
    expect(docker.maxInFlight).toBe(1);
    const firstCleanup = order.findIndex(
      (o) => o === 'docker:network ls' || o === 'docker:volume ls',
    );
    expect(order.indexOf('extra:b')).toBeLessThan(firstCleanup);
  });

  it('S6: an existing claim, a relative parent or a missing parent is refused before work', async () => {
    const parent = await makeParent();
    const docker = new FakeDocker();
    let ran = 0;
    const work = async (): Promise<void> => void (ran += 1);
    const id = identity();
    await ensureDirNoFollow(parent, dirName(id), { mode: 0o700 });
    await expect(
      withObservationScope({ parent, identity: id, docker: docker.port }, work),
    ).rejects.toThrow();
    const linked = identity();
    const { symlink } = await import('node:fs/promises');
    await symlink(parent, path.join(parent, dirName(linked)));
    await expect(
      withObservationScope({ parent, identity: linked, docker: docker.port }, work),
    ).rejects.toThrow();
    await expect(
      withObservationScope(
        { parent: 'relative/dir', identity: identity(), docker: docker.port },
        work,
      ),
    ).rejects.toThrow();
    await expect(
      withObservationScope(
        { parent: path.join(parent, 'missing'), identity: identity(), docker: docker.port },
        work,
      ),
    ).rejects.toThrow();
    expect(await exists(parent, 'missing')).toBe(false);
    expect(ran).toBe(0);
    expect(docker.calls).toEqual([]);
  });

  it('S7: a journal that cannot be written fails the work before docker create', async () => {
    const parent = await makeParent();
    const id = identity();
    const docker = new FakeDocker();
    const r = await withObservationScope(
      { parent, identity: id, docker: docker.port },
      async (s) => {
        await removeNoFollow(s.dir, 'journal.json').catch(() => false);
        await ensureDirNoFollow(s.dir, 'journal.json');
        await writeFileNoFollow(s.dir, 'unrelated', 'x');
        return createOwnedVolume(docker.port, s.journal, 'data');
      },
    );
    expect(r.ok).toBe(false);
    expect(docker.calls.filter((c) => c[1] === 'create')).toEqual([]);
  });
});

describe('a removed entry that never had a docker id', () => {
  const late = (docker: FakeDocker, id: OwnerIdentity, name: string): void => {
    docker.containers.push({ id: hex(32), name, labels: ownershipLabels(id, 'verify') });
  };

  it('recovery removes the container the daemon created after it was marked removed', async () => {
    const parent = await makeParent();
    const id = identity();
    const docker = new FakeDocker();
    const name = ownedContainerName(id);
    await ensureDirNoFollow(parent, dirName(id), { mode: 0o700 });
    await writeFileNoFollow(
      path.join(parent, dirName(id)),
      'journal.json',
      JSON.stringify([{ kind: 'container', name, role: 'verify', status: 'removed' }]),
    );
    late(docker, id, name);
    const cleanup = await recoverObservationScope({ parent, identity: id, docker: docker.port });
    expect(docker.containers).toEqual([]);
    expect(cleanup.scratch).toBe('removed');
  });

  it('the finish of a live scope does not revisit it', async () => {
    const parent = await makeParent();
    const id = identity();
    const docker = new FakeDocker();
    const name = ownedContainerName(id);
    await withObservationScope({ parent, identity: id, docker: docker.port }, async (s) => {
      await s.journal.intend('container', name, 'verify');
      await s.journal.mark(name, 'removed');
      late(docker, id, name);
    });
    expect(docker.calls).toEqual([]);
    expect(docker.containers).toHaveLength(1);
  });
});

import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { dashPrefix } from '@haive/shared';
import { INSTALL_LABEL } from '@haive/shared/naming';
import { withObservationScope } from '../src/benchmark/observation-scope.js';
import {
  BENCHMARK_LABEL,
  ResourceJournal,
  containerReservations,
  ownedContainerName,
  resolveIdentity,
  type DockerPort,
  type JournalEntry,
  type OwnerIdentity,
} from '../src/benchmark/resource-owner.js';
import type { OwnedCleanupEvidence } from '../src/cli-executor/execution-control.js';

const LIVE = 'live_a';
const hex = (n: number): string => randomBytes(n).toString('hex');
const identity = (): OwnerIdentity =>
  resolveIdentity(
    { owner: 's3d2-test', experiment: randomUUID(), observation: randomUUID() },
    LIVE,
  );

interface Item {
  id: string;
  name: string;
  labels: Record<string, string>;
}

class FakeDocker {
  containers: Item[] = [];
  calls: string[][] = [];
  port: DockerPort = async (args) => {
    this.calls.push([...args]);
    const out = (stdout = '') => ({ exitCode: 0, stdout, stderr: '', timedOut: false });
    if (args[0] === 'rm') {
      this.containers = this.containers.filter((c) => c.id !== args[3]);
      return out();
    }
    if (args[0] === 'ps') {
      const f = args[args.indexOf('--filter') + 1]!;
      const rows = this.containers.filter((c) =>
        f.startsWith('name=^/') ? `name=^/${c.name}$` === f : `id=${c.id}` === f,
      );
      return out(
        rows
          .map((c) =>
            [
              c.id,
              c.name,
              c.labels[INSTALL_LABEL],
              c.labels[BENCHMARK_LABEL.owner],
              c.labels[BENCHMARK_LABEL.experiment],
              c.labels[BENCHMARK_LABEL.observation],
            ].join('\t'),
          )
          .join('\n'),
      );
    }
    return out();
  };
}

const labelsOf = (id: OwnerIdentity): Record<string, string> => ({
  [INSTALL_LABEL]: id.installId,
  [BENCHMARK_LABEL.owner]: id.owner,
  [BENCHMARK_LABEL.experiment]: id.experiment,
  [BENCHMARK_LABEL.observation]: id.observation,
});

const evidence = (name: string): OwnedCleanupEvidence =>
  ({ name, id: hex(8) }) as unknown as OwnedCleanupEvidence;

describe('container reservations', () => {
  it('persists the intended entry before reserve resolves, under the install prefix', async () => {
    const id = identity();
    const snapshots: JournalEntry[][] = [];
    const journal = new ResourceJournal(id, async (e) => {
      snapshots.push(e.map((x) => ({ ...x })));
    });
    const reserved = await containerReservations(journal).reserve('child');
    expect(reserved.startsWith(dashPrefix({ HAIVE_INSTALL_ID: id.installId }))).toBe(true);
    expect(reserved).toBe(journal.entries()[0]!.name);
    expect(snapshots.at(-1)).toEqual([
      { kind: 'container', name: reserved, role: 'child', status: 'intended' },
    ]);
  });

  it('mints names with the owned-container shape from an injected random', () => {
    const id = identity();
    const r = randomUUID();
    expect(ownedContainerName(id, () => r)).toBe(
      `${dashPrefix({ HAIVE_INSTALL_ID: id.installId })}cli-${r}`,
    );
  });

  it('propagates a persist rejection and leaves no usable name', async () => {
    const journal = new ResourceJournal(identity(), async () => {
      throw new Error('disk full');
    });
    await expect(containerReservations(journal).reserve('child')).rejects.toThrow('disk full');
    expect(journal.entries()).toEqual([]);
  });

  it('a reload of the persisted entries after a crash still names the container', async () => {
    let disk: JournalEntry[] = [];
    const journal = new ResourceJournal(identity(), async (e) => {
      disk = e.map((x) => ({ ...x }));
    });
    const name = await containerReservations(journal).reserve('child');
    const reloaded = JSON.parse(JSON.stringify(disk)) as JournalEntry[];
    expect(reloaded.map((e) => e.name)).toEqual([name]);
  });

  it('created marks the entry with its id and swallows a failing persist', async () => {
    let fail = false;
    const journal = new ResourceJournal(identity(), async () => {
      if (fail) throw new Error('late');
    });
    const res = containerReservations(journal);
    const name = await res.reserve('child');
    const cid = hex(32);
    res.created(name, cid);
    await Promise.resolve();
    expect(journal.entries()[0]).toMatchObject({ status: 'created', id: cid });
    fail = true;
    expect(() => res.created(name, cid)).not.toThrow();
    expect(() => res.created(`${name}-unknown`, cid)).not.toThrow();
  });

  it('keeps copies of the cleanup evidence', () => {
    const res = containerReservations(new ResourceJournal(identity()));
    const e = evidence('x');
    res.cleaned(e);
    (e as unknown as { name: string }).name = 'mutated';
    const got = res.evidence();
    expect(got).toHaveLength(1);
    expect((got[0] as unknown as { name: string }).name).toBe('x');
    (got[0] as unknown as { name: string }).name = 'again';
    expect((res.evidence()[0] as unknown as { name: string }).name).toBe('x');
  });
});

describe('scope fold', () => {
  const setup = async () => {
    const parent = await mkdtemp(path.join(tmpdir(), 'bench-res-'));
    return { parent, id: identity(), docker: new FakeDocker() };
  };

  it('returns the recorded evidence even when work threw', async () => {
    const { parent, id, docker } = await setup();
    const ev = evidence('exact');
    const r = await withObservationScope(
      { parent, identity: id, docker: docker.port },
      async (scope) => {
        scope.containers.cleaned(ev);
        throw new Error('boom');
      },
    );
    expect(r.ok).toBe(false);
    expect(r.cleanup.containers).toEqual([ev]);
  });

  it('cleans a reserved but never created container by its exact name, leaving a decoy', async () => {
    const { parent, id, docker } = await setup();
    const decoyName = `${dashPrefix({ HAIVE_INSTALL_ID: id.installId })}cli-${randomUUID()}`;
    const decoy: Item = { id: hex(32), name: decoyName, labels: labelsOf(id) };
    docker.containers.push(decoy);
    let name = '';
    const r = await withObservationScope(
      { parent, identity: id, docker: docker.port },
      async (scope) => {
        name = await scope.containers.reserve('child');
        docker.containers.push({ id: hex(32), name, labels: labelsOf(id) });
      },
    );
    expect(r.ok).toBe(true);
    expect(r.cleanup.report.removed.map((e) => e.name)).toEqual([name]);
    expect(docker.containers).toEqual([decoy]);
    const touched = docker.calls.flat();
    expect(touched).not.toContain(decoy.id);
    expect(touched.some((a) => a.includes(decoyName))).toBe(false);
  });

  it('passes the scope to an extra step', async () => {
    const { parent, id, docker } = await setup();
    let seen: unknown;
    await withObservationScope(
      {
        parent,
        identity: id,
        docker: docker.port,
        extra: [
          {
            name: 'x',
            run: async (scope) => {
              seen = scope;
              return 'verified';
            },
          },
        ],
      },
      async (scope) => scope,
    ).then((r) => expect(seen).toBe(r.ok ? r.value : undefined));
  });
});

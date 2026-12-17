import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { access, mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { dashPrefix } from '@haive/shared';
import { INSTALL_LABEL } from '@haive/shared/naming';
import { withObservationScope, type ObservationScope } from '../src/benchmark/observation-scope.js';
import {
  BENCHMARK_LABEL,
  ownershipLabels,
  resolveIdentity,
  type DockerPort,
  type JournalEntry,
  type OwnerIdentity,
} from '../src/benchmark/resource-owner.js';
import type { OwnedCleanupEvidence } from '../src/cli-executor/execution-control.js';
import type { DockerRunner, DockerRunOpts } from '../src/sandbox/docker-runner.js';
import { ownedHelperRunner } from '../src/sandbox/owned-helper-runner.js';
import type { OwnedSandboxResources } from '../src/sandbox/owned-resources.js';
import {
  runInSandbox,
  type SandboxRunnerOptions,
  type SandboxRunSpec,
} from '../src/sandbox/sandbox-runner.js';

const LIVE = 'live_a';
const hex = (n: number): string => randomBytes(n).toString('hex');
const IMAGE = `sha256:${hex(32)}`;
const ran = { exitCode: 0, stdout: '', stderr: '', durationMs: 1, timedOut: false };
const noneOpts: SandboxRunnerOptions = { networkPolicy: { mode: 'none', domains: [], ips: [] } };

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
  rmFails = false;
  port: DockerPort = async (args) => {
    this.calls.push([...args]);
    const out = (stdout = '') => ({ exitCode: 0, stdout, stderr: '', timedOut: false });
    if (args[0] === 'rm') {
      if (this.rmFails) return { exitCode: 1, stdout: '', stderr: 'refused', timedOut: false };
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

const ownerLabels = (id: OwnerIdentity): Record<string, string> => ({
  [INSTALL_LABEL]: id.installId,
  [BENCHMARK_LABEL.owner]: id.owner,
  [BENCHMARK_LABEL.experiment]: id.experiment,
  [BENCHMARK_LABEL.observation]: id.observation,
});

let hostRoot: string;
let parent: string;
beforeEach(async () => {
  hostRoot = mkdtempSync(path.join(tmpdir(), 'haive-container-recovery-'));
  parent = await mkdtemp(path.join(tmpdir(), 'bench-recovery-'));
});
afterEach(() => {
  rmSync(hostRoot, { recursive: true, force: true });
  rmSync(parent, { recursive: true, force: true });
});

const ownedResources = (
  id: OwnerIdentity,
  containers: OwnedSandboxResources['containers'],
): OwnedSandboxResources => {
  const wrappers = {
    volume: `${id.installId}_wrappers_${hex(4)}`,
    workerPath: hostRoot,
    sandboxPath: '/haive/wrappers',
  };
  const npmCacheVolume = `${id.installId}_npm_${hex(4)}`;
  const { [INSTALL_LABEL]: _install, ...labels } = ownershipLabels(id, 'cli');
  return {
    installId: id.installId,
    liveInstallId: LIVE,
    labels,
    wrappers,
    npmCacheVolume,
    networks: {},
    caps: { memoryMb: 2048, cpus: 1, pidsLimit: 128 },
    tmpfsBytes: 64 * 1024 * 1024,
    owned: { volumes: [wrappers.volume, npmCacheVolume], networks: [], bindRoots: [hostRoot] },
    containers,
  };
};

const spec = (id: OwnerIdentity): SandboxRunSpec => ({
  command: 'claude',
  args: ['-p', 'x'],
  wrapperContent: 'exec "$@"',
  supervision: { installId: id.installId },
});

const run = (id: OwnerIdentity, resources: OwnedSandboxResources, docker: DockerRunner) =>
  runInSandbox(spec(id), { image: IMAGE, docker, ...noneOpts, resources });

const register = (fake: FakeDocker, opts: DockerRunOpts, id: OwnerIdentity): Item => {
  const item: Item = {
    id: hex(32),
    name: opts.supervision!.containerName!,
    labels: { ...opts.labels, [INSTALL_LABEL]: id.installId },
  };
  fake.containers.push(item);
  return item;
};

const decoys = (fake: FakeDocker, id: OwnerIdentity) => {
  const sameInstall: Item = {
    id: hex(32),
    name: `${dashPrefix({ HAIVE_INSTALL_ID: id.installId })}cli-${randomUUID()}`,
    labels: ownerLabels(id),
  };
  const other = identity();
  const otherInstall: Item = {
    id: hex(32),
    name: `${dashPrefix({ HAIVE_INSTALL_ID: other.installId })}cli-${randomUUID()}`,
    labels: ownerLabels(other),
  };
  fake.containers.push(sameInstall, otherInstall);
  return { sameInstall, otherInstall };
};

const journalMismatch = async (
  scope: ObservationScope,
  id: OwnerIdentity,
  name: string,
  role: string,
): Promise<string | undefined> => {
  const prefix = dashPrefix({ HAIVE_INSTALL_ID: id.installId });
  if (!name.startsWith(prefix)) return 'the name lacks the install prefix';
  const find = (entries: readonly JournalEntry[]) =>
    entries.find((e) => e.kind === 'container' && e.name === name);
  const live = find(scope.journal.entries());
  if (!live) return 'the journal does not hold the name';
  if (live.role !== role) return 'the journal role differs';
  const file = JSON.parse(await readFile(path.join(scope.dir, 'journal.json'), 'utf8'));
  return find(file as JournalEntry[]) ? undefined : 'journal.json does not hold the name';
};

const exists = (p: string): Promise<boolean> =>
  access(p).then(
    () => true,
    () => false,
  );

describe('owner-named container recovery', () => {
  it('journals the exact supervision name as an intended cli container before run', async () => {
    const id = identity();
    const fake = new FakeDocker();
    let seen: string | undefined;
    const r = await withObservationScope(
      { parent, identity: id, docker: fake.port },
      async (scope) => {
        const docker = {
          run: async (opts: DockerRunOpts) => {
            seen = await journalMismatch(scope, id, opts.supervision!.containerName!, 'cli');
            const entry = scope.journal
              .entries()
              .find((e) => e.name === opts.supervision!.containerName);
            expect(entry?.status).toBe('intended');
            return ran;
          },
        } as unknown as DockerRunner;
        return run(id, ownedResources(id, scope.containers), docker);
      },
    );
    expect(r.ok).toBe(true);
    expect(seen).toBeUndefined();
  });

  it('recovers a container created and lost before the created event, by exact name', async () => {
    const id = identity();
    const fake = new FakeDocker();
    const { sameInstall, otherInstall } = decoys(fake, id);
    let name = '';
    let dir = '';
    const r = await withObservationScope(
      { parent, identity: id, docker: fake.port },
      async (scope) => {
        dir = scope.dir;
        const docker = {
          run: async (opts: DockerRunOpts) => {
            name = register(fake, opts, id).name;
            throw new Error('died after docker create');
          },
        } as unknown as DockerRunner;
        return run(id, ownedResources(id, scope.containers), docker);
      },
    );
    expect(r.ok).toBe(false);
    expect(r.cleanup.report.removed.map((e) => e.name)).toEqual([name]);
    expect(r.cleanup.report.unverified).toEqual([]);
    expect(fake.containers).toEqual([sameInstall, otherInstall]);
    const touched = fake.calls.flat();
    expect(touched).not.toContain(sameInstall.id);
    expect(touched).not.toContain(otherInstall.id);
    expect(r.cleanup.scratch).toBe('removed');
    expect(await exists(dir)).toBe(false);
  });

  it('keeps the container unremoved and the scratch when docker rm fails', async () => {
    const id = identity();
    const fake = new FakeDocker();
    fake.rmFails = true;
    let name = '';
    let dir = '';
    const r = await withObservationScope(
      { parent, identity: id, docker: fake.port },
      async (scope) => {
        dir = scope.dir;
        const docker = {
          run: async (opts: DockerRunOpts) => {
            name = register(fake, opts, id).name;
            throw new Error('died after docker create');
          },
        } as unknown as DockerRunner;
        return run(id, ownedResources(id, scope.containers), docker);
      },
    );
    expect(r.ok).toBe(false);
    expect(r.cleanup.report.removed).toEqual([]);
    expect(r.cleanup.report.unverified.map((e) => e.name)).toEqual([name]);
    expect(fake.containers.map((c) => c.name)).toEqual([name]);
    expect(r.cleanup.scratch).toBe('kept');
    expect(await exists(dir)).toBe(true);
  });

  it('records the created id and folds the supervisor cleanup evidence into the scope', async () => {
    const id = identity();
    const fake = new FakeDocker();
    const cid = hex(32);
    let name = '';
    let evidence: OwnedCleanupEvidence | undefined;
    const r = await withObservationScope(
      { parent, identity: id, docker: fake.port },
      async (scope) => {
        const docker = {
          run: async (opts: DockerRunOpts) => {
            name = opts.supervision!.containerName!;
            opts.onLifecycle?.({ type: 'created', id: cid, name, installId: id.installId });
            await Promise.resolve();
            expect(scope.journal.entries().find((e) => e.name === name)).toMatchObject({
              status: 'created',
              id: cid,
            });
            evidence = { status: 'verified-absent', id: cid, name, installId: id.installId };
            return { ...ran, cleanup: evidence };
          },
        } as unknown as DockerRunner;
        return run(id, ownedResources(id, scope.containers), docker);
      },
    );
    expect(r.ok).toBe(true);
    expect(r.cleanup.containers).toEqual([evidence]);
    expect(r.cleanup.report.refused).toEqual([]);
  });

  it('the ordering control fails when reserve journals one name and returns another', async () => {
    const id = identity();
    const fake = new FakeDocker();
    let seen: string | undefined;
    await withObservationScope({ parent, identity: id, docker: fake.port }, async (scope) => {
      const lying: OwnedSandboxResources['containers'] = {
        ...scope.containers,
        reserve: async (role) => {
          await scope.containers.reserve(role);
          return `${dashPrefix({ HAIVE_INSTALL_ID: id.installId })}cli-${randomUUID()}`;
        },
      };
      const docker = {
        run: async (opts: DockerRunOpts) => {
          seen = await journalMismatch(scope, id, opts.supervision!.containerName!, 'cli');
          return ran;
        },
      } as unknown as DockerRunner;
      return run(id, ownedResources(id, lying), docker);
    });
    expect(seen).toBe('the journal does not hold the name');
  });

  it('a helper container is journalled before the base run and recovered after a crash', async () => {
    const id = identity();
    const fake = new FakeDocker();
    const { sameInstall, otherInstall } = decoys(fake, id);
    let name = '';
    let mismatch: string | undefined;
    let dir = '';
    const r = await withObservationScope(
      { parent, identity: id, docker: fake.port },
      async (scope) => {
        dir = scope.dir;
        const base = {
          run: async (opts: DockerRunOpts) => {
            name = register(fake, opts, id).name;
            mismatch = await journalMismatch(scope, id, name, 'helper');
            throw new Error('died after docker create');
          },
        } as unknown as DockerRunner;
        const helper = ownedHelperRunner(
          ownedResources(id, scope.containers),
          { supervision: { installId: id.installId } },
          base,
        );
        return helper.run({ image: IMAGE, cmd: ['true'], mounts: [] } as unknown as DockerRunOpts);
      },
    );
    expect(r.ok).toBe(false);
    expect(mismatch).toBeUndefined();
    expect(r.cleanup.report.removed.map((e) => e.name)).toEqual([name]);
    expect(fake.containers).toEqual([sameInstall, otherInstall]);
    expect(r.cleanup.scratch).toBe('removed');
    expect(await exists(dir)).toBe(false);
  });
});

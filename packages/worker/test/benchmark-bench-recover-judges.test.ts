import { randomUUID } from 'node:crypto';
import { mkdirSync, existsSync } from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { runBenchCommand, type BenchDeps } from '../src/benchmark/bench-commands.js';
import { runJudgeObservation } from '../src/benchmark/judge-admission.js';
import { RunJournal } from '../src/benchmark/run-journal.js';
import {
  recoverExperimentResources,
  type RecoveryRequest,
} from '../src/benchmark/observation-recovery.js';
import { observationIdentity } from '../src/benchmark/observation-identity.js';
import { scratchName } from '../src/benchmark/observation-scope.js';
import { FakeEgressDocker } from './support/benchmark-egress-fake-docker.js';
import { FakeStore, removeTempDirs } from './support/benchmark-bench-support.js';
import {
  judgeBuilt,
  judgeWorld,
  openArtifacts,
  removeArtifactDirs,
  SLOTS,
} from './support/benchmark-judge-admission-fixture.js';

afterEach(() => {
  removeArtifactDirs();
  removeTempDirs();
});
const helper = `sha256:${'a'.repeat(64)}`;

async function world() {
  const artifacts = await openArtifacts();
  const w = await judgeWorld(judgeBuilt(), { artifacts });
  w.crashAt = 'after_dispatch';
  await expect(runJudgeObservation(w.deps, w.input())).rejects.toThrow();
  w.crashAt = 'after_reserve';
  await expect(runJudgeObservation(w.deps, w.input({ slotId: SLOTS.c1 }))).rejects.toThrow();
  w.crashAt = null;
  const store = new FakeStore();
  store.experiments.set(w.store.experimentId, (await w.store.getExperiment(w.store.experimentId))!);
  const root = artifacts.root;
  await new RunJournal(root).markExperiment(w.store.experimentId);
  const requests: RecoveryRequest[] = [];
  const docker = new FakeEgressDocker();
  const broker = {
    recover: vi.fn(async () => ({ ok: true as const, carried: false, generation: 1 })),
  };
  const recoverResources = vi.fn(async (request: RecoveryRequest) => {
    requests.push(request);
    return recoverExperimentResources({
      ...request,
      docker: docker.port,
      liveInstallId: 'live_a',
      broker,
    });
  });
  const deps: BenchDeps = {
    openStore: async () => ({ ...store.handle(), judges: w.store }),
    recoverResources,
    now: w.clock.now,
  };
  const args = ['recover', '--experiment', w.store.experimentId, '--artifact-root', root];
  const bench = async (extra: string[] = [], over: Partial<BenchDeps> = {}) => {
    const lines: Record<string, unknown>[] = [];
    const errors: string[] = [];
    const code = await runBenchCommand([...args, ...extra], {
      ...deps,
      ...over,
      stdout: (line) => lines.push(JSON.parse(line)),
      stderr: (line) => errors.push(line),
    });
    return { code, lines, errors };
  };
  return { w, store, root, broker, requests, docker, recoverResources, bench };
}

const held = (x: Awaited<ReturnType<typeof world>>) => new Set(x.w.store.rows.keys());

describe('bench recover judges', () => {
  it('settles only stamped judges unknown and recovers every judge scope by exact observation id', async () => {
    const x = await world();
    const rows = [...x.w.store.rows.values()];
    const parent = path.join(x.root, 'scopes');
    mkdirSync(parent, { mode: 0o700 });
    const dirs = rows.map((row) => {
      const dir = path.join(
        parent,
        scratchName(
          observationIdentity({ experiment: row.experimentId, observation: row.id }, 'live_a'),
        ),
      );
      mkdirSync(dir, { mode: 0o700 });
      return dir;
    });
    const foreign = path.join(
      parent,
      scratchName(
        observationIdentity({ experiment: randomUUID(), observation: randomUUID() }, 'live_a'),
      ),
    );
    mkdirSync(foreign, { mode: 0o700 });
    const result = await x.bench();
    expect(result.code).toBe(0);
    expect(x.w.store.rows.get(rows[0]!.id)!.outcome).toBe('unknown');
    expect(x.w.store.rows.get(rows[1]!.id)!.outcome).toBeNull();
    expect(x.requests[0]!.runIds.sort()).toEqual(rows.map((r) => r.id).sort());
    expect(dirs.every((dir) => !existsSync(dir))).toBe(true);
    expect(existsSync(foreign)).toBe(true);
    expect(x.w.port.executeCalls).toBe(0);
    expect(x.docker.calls).toEqual([]);
    expect(await x.bench()).toMatchObject({ code: 0 });
    expect(x.w.port.executeCalls).toBe(0);
  });

  it('recovers both distinct account refs through the existing bounded resource path', async () => {
    const x = await world();
    const result = await x.bench([
      '--account-ref',
      'contestant',
      '--judge-account-ref',
      'judge',
      '--registry-dir',
      '/synthetic/registry',
      '--helper-image',
      helper,
    ]);
    expect(result.code).toBe(0);
    expect(result.lines.slice(1).map((line) => line.role)).toEqual(['contestant', 'judge']);
    expect(result.lines[0]!.judges).not.toHaveProperty('credential');
    expect(x.broker.recover.mock.calls).toEqual([
      ['contestant', held(x)],
      ['judge', held(x)],
    ]);
    expect(x.requests[1]!.runIds).toEqual([]);
  });

  it('keeps contestant and finalized judge scopes in recovery and never resends', async () => {
    const x = await world();
    const completed = await runJudgeObservation(x.w.deps, x.w.input({ slotId: SLOTS.cal }));
    expect(completed.status).toBe('finalized');
    const contestantId = randomUUID();
    x.store.runs.set(contestantId, {
      id: contestantId,
      experimentId: x.w.store.experimentId,
      outcome: 'succeeded',
      slotId: 'contestant',
      runIndex: 0,
    } as never);
    expect(await x.bench()).toMatchObject({ code: 0 });
    expect(x.requests[0]!.runIds.sort()).toEqual([contestantId, ...x.w.store.rows.keys()].sort());
    expect(x.w.port.executeCalls).toBe(1);
  });

  it('cancels unsent judges and recovers stamped judges when --cancel is used', async () => {
    const x = await world();
    const result = await x.bench(['--cancel']);
    expect(result.code).toBe(0);
    expect(result.lines[0]).toMatchObject({ result: 'cancelled', judges: { cancelled: 1 } });
    const rows = [...x.w.store.rows.values()];
    expect(rows[0]!.outcome).toBe('unknown');
    expect(rows[1]!.result).toMatchObject({
      outcome: 'cancelled',
      admissionUsage: { tokens: 0, usd: 0 },
    });
    expect(x.requests[0]!.runIds.sort()).toEqual(rows.map((r) => r.id).sort());
    expect(x.w.port.executeCalls).toBe(0);
  });

  it('recovers the second ref even when the first is unverified and exits incomplete', async () => {
    const x = await world();
    x.broker.recover.mockResolvedValueOnce({
      ok: false,
      reason: 'writer_alive',
      retained: [],
    } as never);
    const result = await x.bench([
      '--account-ref',
      'contestant',
      '--judge-account-ref',
      'judge',
      '--registry-dir',
      '/synthetic/registry',
      '--helper-image',
      helper,
    ]);
    expect(result.code).toBe(3);
    expect(x.broker.recover.mock.calls).toEqual([
      ['contestant', held(x)],
      ['judge', held(x)],
    ]);
    expect(result.lines[2]).toMatchObject({
      result: 'resources',
      role: 'judge',
      complete: true,
      credential: { ref: 'judge', status: 'recovered' },
    });
  });

  it.each([[], ['--cancel']].map((flags) => [flags]))(
    'reports an unrecovered judge credential without its account ref: %j',
    async (flags) => {
      const x = await world();
      const result = await x.bench(flags);
      expect(result.code).toBe(0);
      expect(result.lines[0]).toMatchObject({
        judges: {
          credential: { status: 'not_recovered', code: 'judge_account_ref_missing' },
        },
      });
      expect(x.broker.recover).not.toHaveBeenCalled();
    },
  );

  it('reports the missing judge ref even when a contestant credential is recovered', async () => {
    const x = await world();
    const result = await x.bench([
      '--account-ref',
      'contestant',
      '--registry-dir',
      '/synthetic/registry',
      '--helper-image',
      helper,
    ]);
    expect(result.code).toBe(0);
    expect(result.lines[0]).toMatchObject({
      judges: { credential: { status: 'not_recovered', code: 'judge_account_ref_missing' } },
    });
    expect(x.broker.recover.mock.calls).toEqual([['contestant', held(x)]]);
  });

  it('reports the missing judge ref when resource recovery is unavailable', async () => {
    const x = await world();
    const result = await x.bench([], { recoverResources: undefined });
    expect(result.code).toBe(0);
    expect(result.lines).toHaveLength(1);
    expect(result.lines[0]).toMatchObject({
      judges: { credential: { status: 'not_recovered', code: 'judge_account_ref_missing' } },
    });
  });

  it('accepts a judge-only ref and deduplicates a shared ref', async () => {
    const x = await world();
    const flags = ['--registry-dir', '/synthetic/registry', '--helper-image', helper];
    const judgeOnly = await x.bench(['--judge-account-ref', 'judge', ...flags]);
    expect(judgeOnly.code).toBe(0);
    expect(judgeOnly.lines[1]).toEqual({
      result: 'resources',
      experimentId: x.w.store.experimentId,
      role: 'judge',
      complete: true,
      checked: 2,
      absent: 2,
      recovered: 0,
      problems: [],
      credential: { ref: 'judge', status: 'recovered' },
    });
    expect(x.broker.recover.mock.calls).toEqual([['judge', held(x)]]);
    x.broker.recover.mockClear();
    const shared = await x.bench([
      '--account-ref',
      'shared',
      '--judge-account-ref',
      'shared',
      ...flags,
    ]);
    expect(shared.code).toBe(0);
    expect(shared.lines.slice(1).map((line) => line.role)).toEqual(['contestant']);
    expect(x.broker.recover.mock.calls).toEqual([['shared', held(x)]]);
  });

  it('refuses an unrecoverable judge ref before opening the store or writing', async () => {
    const x = await world();
    const openStore = vi.fn();
    const result = await x.bench(
      [
        '--judge-account-ref',
        'judge',
        '--registry-dir',
        '/synthetic/registry',
        '--helper-image',
        helper,
      ],
      { openStore, recoverResources: undefined },
    );
    expect(result).toMatchObject({
      code: 3,
      lines: [{ result: 'refused', code: 'runtime_not_wired' }],
    });
    expect(openStore).not.toHaveBeenCalled();
    expect([...x.w.store.rows.values()].every((r) => r.outcome === null)).toBe(true);
  });

  it('refuses unavailable judge storage before settling contestants', async () => {
    const x = await world();
    const result = await x.bench([], { openStore: async () => x.store.handle() });
    expect(result).toMatchObject({
      code: 3,
      lines: [{ result: 'refused', code: 'runtime_not_wired' }],
    });
    expect(x.recoverResources).not.toHaveBeenCalled();
  });

  it.each(
    [
      [],
      ['--registry-dir', '/synthetic/registry'],
      [
        '--registry-dir',
        '/synthetic/registry',
        '--helper-image',
        helper,
        '--judge-account-ref',
        'duplicate',
      ],
    ].map((flags) => [flags]),
  )('refuses malformed judge flags before opening storage: %j', async (flags) => {
    const x = await world();
    const openStore = vi.fn();
    expect(await x.bench(['--judge-account-ref', 'judge', ...flags], { openStore })).toMatchObject({
      code: 2,
    });
    expect(openStore).not.toHaveBeenCalled();
  });
});

it.each([[], ['--cancel']])(
  'T871-2 protects a judge stamped at the cutoff: %j',
  async (...flags) => {
    const x = await world();
    const stamped = [...x.w.store.rows.values()].find((r) => r.dispatchedAt !== null)!;
    const result = await x.bench(['--stamped-before', stamped.dispatchedAt!, ...flags]);
    expect(result.lines[0]).toMatchObject({ judges: { live: [stamped.id], unknown: [] } });
    expect(x.w.store.rows.get(stamped.id)!.outcome).toBeNull();
    expect(x.recoverResources).not.toHaveBeenCalled();
    expect(result.code).toBe(3);
  },
);

it('T871-2 defers resources even when no dispatch in the snapshot is recent', async () => {
  const x = await world();
  const result = await x.bench(['--stamped-before', '2099-01-01T00:00:00.000Z']);
  expect(result).toMatchObject({
    code: 3,
    lines: [{ resourcesDeferred: true, judges: { live: [] } }],
  });
  expect(x.recoverResources).not.toHaveBeenCalled();
});

it('T871-2 rejects an invalid cutoff before opening storage', async () => {
  const x = await world();
  const openStore = vi.fn();
  expect(await x.bench(['--stamped-before', 'invalid'], { openStore })).toMatchObject({ code: 2 });
  expect(openStore).not.toHaveBeenCalled();
});

it('T871-D4 usage explains the UTC cutoff syntax and exit 3 for deferred resources', async () => {
  const x = await world();
  const result = await x.bench(['--stamped-before', 'invalid']);
  expect(result.errors[0]).toContain('UTC ISO datetime');
  expect(result.errors[0]).toContain('HH:mm:ss[.fraction]Z');
  expect(result.errors[0]).toContain('offsets and local times are rejected');
  expect(result.errors[0]).toContain('exit 3 while resources are deferred');
});

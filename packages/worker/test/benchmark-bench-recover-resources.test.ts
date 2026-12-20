import { legacyRuntimeArgs } from './support/benchmark-enforcement-fake.js';
import { mkdirSync, realpathSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { randomBytes, randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { dashPrefix } from '@haive/shared';
import { installId } from '@haive/shared/naming';
import { buildPlan } from '../src/benchmark/bench-plan.js';
import { runBenchCommand, type BenchDeps } from '../src/benchmark/bench-commands.js';
import { productionBenchDeps } from '../src/benchmark/bench-runtime.js';
import { registerCredential } from '../src/benchmark/credential-registry.js';
import { observationIdentity } from '../src/benchmark/observation-identity.js';
import type { ResourceRecovery } from '../src/benchmark/observation-recovery.js';
import { JOURNAL_FILE, scratchName } from '../src/benchmark/observation-scope.js';
import { publishPack } from '../src/benchmark/publish-pack.js';
import {
  ACCOUNT,
  FakePort,
  FakeStore,
  makeInput,
  makePack,
  removeTempDirs,
  tempDir,
} from './support/benchmark-bench-support.js';

const spawn = vi.hoisted(() => ({ calls: 0 }));
vi.mock('../src/sandbox/docker-runner.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/sandbox/docker-runner.js')>();
  return {
    ...actual,
    spawnAndCollect: async () => {
      spawn.calls += 1;
      throw new Error('no docker in this test');
    },
  };
});
vi.mock('@haive/module-benchmarks/graders', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@haive/module-benchmarks/graders')>();
  return { ...actual, checkPackGraderReadiness: () => ({ graderReady: true }) };
});
beforeEach(() => {
  spawn.calls = 0;
});
afterEach(() => {
  vi.unstubAllEnvs();
  removeTempDirs();
});

const HELPER = `sha256:${randomBytes(32).toString('hex')}`;
const registryFlags = ['--registry-dir', '/reg/dir', '--helper-image', HELPER];

type Line = Record<string, unknown>;
async function bench(argv: string[], deps: BenchDeps) {
  const out: string[] = [];
  const err: string[] = [];
  const code = await runBenchCommand(argv, {
    ...deps,
    stdout: (l) => out.push(l),
    stderr: (l) => err.push(l),
  });
  return { code, out, err, lines: out.map((l) => JSON.parse(l) as Line) };
}

async function world() {
  const pack = makePack();
  const dir = tempDir();
  await publishPack(pack, { parent: dir, name: 'pack' }, { private: true });
  const input = makeInput(pack, { k: 4 });
  writeFileSync(path.join(dir, 'input.json'), JSON.stringify(input));
  const root = tempDir('haive-bench-root-');
  const store = new FakeStore();
  const deps: BenchDeps = { openStore: async () => store.handle(), port: new FakePort() };
  const made = await bench(
    [
      'run',
      ...legacyRuntimeArgs(dir),
      '--pack',
      path.join(dir, 'pack'),
      '--input',
      path.join(dir, 'input.json'),
      '--approved-plan-hash',
      buildPlan(pack.manifest, input).planHash,
      '--account-ref',
      ACCOUNT,
      '--artifact-root',
      root,
      '--phase',
      'primary',
    ],
    deps,
  );
  const id = made.lines[0]!.experimentId as string;
  const slots = store.experiments.get(id)!.policy.slots.filter((s) => s.phase === 'extra');
  for (const slot of slots) await store.reserveRun(id, slot.id);
  const runIds = [...store.runs.values()].filter((r) => r.experimentId === id).map((r) => r.id);
  return { store, deps, root, id, runIds };
}

const report = (over: Partial<ResourceRecovery> = {}): ResourceRecovery => ({
  complete: true,
  checked: 3,
  absent: 3,
  recovered: 0,
  problems: [],
  credential: null,
  ...over,
});

describe('bench recover with resource recovery', () => {
  it('without the dep prints exactly the one recovered line', async () => {
    const w = await world();
    const r = await bench(['recover', '--experiment', w.id, '--artifact-root', w.root], w.deps);
    expect(r.code).toBe(0);
    expect(r.out).toHaveLength(1);
    expect(r.lines[0]).toMatchObject({ result: 'recovered', experimentId: w.id });
  });

  it('prints the resources line after the recovered line and exits 0 when complete', async () => {
    const w = await world();
    expect(w.runIds.length).toBeGreaterThan(2);
    const recoverResources = vi.fn(async () => report({ checked: w.runIds.length }));
    const before = await bench(
      ['recover', '--experiment', w.id, '--artifact-root', w.root],
      w.deps,
    );
    const r = await bench(['recover', '--experiment', w.id, '--artifact-root', w.root], {
      ...w.deps,
      recoverResources,
    });
    expect(r.code).toBe(0);
    expect(r.out).toHaveLength(2);
    expect(r.out[0]).toBe(before.out[0]);
    expect(r.out[1]).toBe(
      JSON.stringify({
        result: 'resources',
        experimentId: w.id,
        role: 'contestant',
        complete: true,
        checked: w.runIds.length,
        absent: 3,
        recovered: 0,
        problems: [],
        credential: null,
      }),
    );
    expect(recoverResources).toHaveBeenCalledTimes(1);
    const given = (recoverResources.mock.calls[0] as unknown as [Record<string, unknown>])[0];
    expect(given.experimentId).toBe(w.id);
    expect([...(given.runIds as string[])].sort()).toEqual([...w.runIds].sort());
    expect(given.scopesParent).toBe(path.join(realpathSync(w.root), 'scopes'));
    expect('accountRef' in given).toBe(false);
  });

  it('exits 3 when the report is not complete', async () => {
    const w = await world();
    const bad = report({
      complete: false,
      problems: [{ run: w.runIds[0]!, status: 'unverified', code: 'recover_deadline' }],
    });
    const r = await bench(['recover', '--experiment', w.id, '--artifact-root', w.root], {
      ...w.deps,
      recoverResources: async () => bad,
    });
    expect(r.code).toBe(3);
    expect(r.lines[1]).toMatchObject({
      result: 'resources',
      complete: false,
      problems: bad.problems,
    });
  });

  it('runs after --cancel too', async () => {
    const w = await world();
    const r = await bench(
      ['recover', '--experiment', w.id, '--cancel', '--artifact-root', w.root],
      { ...w.deps, recoverResources: async () => report() },
    );
    expect(r.code).toBe(0);
    expect(r.lines.map((l) => l.result)).toEqual(['cancelled', 'resources']);
  });

  it('plumbs --account-ref', async () => {
    const w = await world();
    const recoverResources = vi.fn(async () =>
      report({ credential: { ref: 'cred_ab', status: 'recovered' } }),
    );
    const r = await bench(
      [
        'recover',
        '--experiment',
        w.id,
        '--artifact-root',
        w.root,
        '--account-ref',
        'cred_ab',
        ...registryFlags,
      ],
      { ...w.deps, recoverResources },
    );
    expect(r.code).toBe(0);
    expect(recoverResources.mock.calls[0] as unknown as [Record<string, unknown>]).toMatchObject([
      { accountRef: 'cred_ab', registryDir: '/reg/dir', helperImageId: HELPER },
    ]);
  });

  it('needs the registry dir and helper image with --account-ref, and only then', async () => {
    const w = await world();
    const recoverResources = vi.fn();
    const base = ['recover', '--experiment', w.id, '--artifact-root', w.root];
    for (const extra of [
      ['--account-ref', 'cred_ab'],
      ['--account-ref', 'cred_ab', '--registry-dir', '/reg/dir'],
      ['--account-ref', 'cred_ab', '--helper-image', HELPER],
      ['--account-ref', 'cred_ab', '--registry-dir', '/reg/dir', '--helper-image', 'sha256:abc'],
      ['--registry-dir', '/reg/dir', '--helper-image', HELPER],
      ['--helper-image', HELPER],
      ['--registry-dir', '/reg/dir'],
      // a relative directory refuses here, before the experiment is touched
      ['--account-ref', 'cred_ab', '--registry-dir', 'rel/dir', '--helper-image', HELPER],
    ]) {
      const r = await bench([...base, ...extra], { ...w.deps, recoverResources });
      expect(r.code, extra.join(' ')).toBe(2);
      expect(r.out).toEqual([]);
      expect(r.err.every((l) => l.startsWith('usage:'))).toBe(true);
    }
    expect(recoverResources).not.toHaveBeenCalled();
  });

  it('validates --account-ref as an id and says so in the usage', async () => {
    const w = await world();
    const recoverResources = vi.fn();
    const r = await bench(
      [
        'recover',
        '--experiment',
        w.id,
        '--artifact-root',
        w.root,
        '--account-ref',
        'not an id!',
        ...registryFlags,
      ],
      { ...w.deps, recoverResources },
    );
    expect(r.code).toBe(2);
    expect(r.err[0]).toContain('--account-ref <id>');
    expect(r.out).toEqual([]);
    expect(recoverResources).not.toHaveBeenCalled();
  });

  it('refuses a ref with no recoverResources dep as runtime_not_wired before touching anything', async () => {
    const w = await world();
    const openStore = vi.fn();
    const r = await bench(
      [
        'recover',
        '--experiment',
        w.id,
        '--artifact-root',
        w.root,
        '--account-ref',
        'cred_ab',
        ...registryFlags,
      ],
      { openStore },
    );
    expect(r.code).toBe(3);
    expect(r.lines).toEqual([{ result: 'refused', code: 'runtime_not_wired' }]);
    expect(openStore).not.toHaveBeenCalled();
  });
});

describe('production recoverResources', () => {
  const experimentId = randomUUID();
  const request = (scopesParent: string, runIds: string[]) => ({
    experimentId,
    runIds,
    scopesParent,
  });

  it('needs no docker when no scope is on disk', async () => {
    const recover = productionBenchDeps().recoverResources!;
    const out = await recover(request(tempDir('bench-scopes-'), [randomUUID(), randomUUID()]));
    expect(out).toEqual({
      complete: true,
      checked: 2,
      absent: 2,
      recovered: 0,
      problems: [],
      credential: null,
    });
    expect(spawn.calls).toBe(0);
  });

  it('reports a refused docker selection as an unverified scope, not a crash', async () => {
    vi.stubEnv('DOCKER_HOST', 'tcp://127.0.0.1:1');
    const run = randomUUID();
    const parent = tempDir('bench-scopes-');
    const identity = observationIdentity(
      { experiment: experimentId, observation: run },
      installId(process.env),
    );
    const dir = path.join(parent, scratchName(identity));
    mkdirSync(dir, { mode: 0o700 });
    writeFileSync(
      path.join(dir, JOURNAL_FILE),
      JSON.stringify([
        {
          kind: 'container',
          name: `${dashPrefix({ HAIVE_INSTALL_ID: identity.installId })}cli-1`,
          role: 'cli',
          status: 'intended',
        },
      ]),
    );
    const out = await productionBenchDeps().recoverResources!(request(parent, [run]));
    expect(out.complete).toBe(false);
    expect(out.problems).toEqual([{ run, status: 'unverified', code: 'docker_context_named' }]);
    expect(spawn.calls).toBe(0);
  });

  it('names the refusal only on the scopes that needed docker', async () => {
    vi.stubEnv('DOCKER_HOST', 'tcp://127.0.0.1:1');
    const parent = tempDir('bench-scopes-');
    const scope = (run: string) => {
      const identity = observationIdentity(
        { experiment: experimentId, observation: run },
        installId(process.env),
      );
      const dir = path.join(parent, scratchName(identity));
      mkdirSync(dir, { mode: 0o700 });
      return { dir, identity };
    };
    const [bare, owned, foreign] = [randomUUID(), randomUUID(), randomUUID()];
    const a = scope(bare);
    writeFileSync(path.join(a.dir, '.claim'), '');
    mkdirSync(path.join(a.dir, 'home'), { mode: 0o700 });
    const b = scope(owned);
    writeFileSync(
      path.join(b.dir, JOURNAL_FILE),
      JSON.stringify([
        {
          kind: 'container',
          name: `${dashPrefix({ HAIVE_INSTALL_ID: b.identity.installId })}cli-1`,
          role: 'cli',
          status: 'intended',
        },
      ]),
    );
    const c = scope(foreign);
    writeFileSync(
      path.join(c.dir, JOURNAL_FILE),
      JSON.stringify([
        {
          kind: 'container',
          name: `someone-else-${randomBytes(4).toString('hex')}`,
          role: 'cli',
          status: 'intended',
        },
      ]),
    );
    const out = await productionBenchDeps().recoverResources!(
      request(parent, [bare, owned, foreign]),
    );
    expect(out).toMatchObject({ complete: false, recovered: 1, absent: 0 });
    expect(out.problems).toEqual([
      { run: owned, status: 'unverified', code: 'docker_context_named' },
      { run: foreign, status: 'failed', code: 'journal_invalid' },
    ]);
    expect(spawn.calls).toBe(0);
  });
});

describe('production recoverResources with a credential ref', () => {
  const experimentId = randomUUID();
  async function registered() {
    const parent = tempDir('bench-registry-');
    const registryDir = path.join(parent, 'reg');
    const ref = `cred_${randomBytes(6).toString('hex')}`;
    await registerCredential({
      registryDir,
      ref,
      transport: 'claude-code',
      secret: randomBytes(24).toString('hex'),
    });
    return { registryDir, ref };
  }
  const ask = (over: Record<string, unknown>) =>
    productionBenchDeps().recoverResources!({
      experimentId,
      runIds: [],
      scopesParent: tempDir('bench-scopes-'),
      helperImageId: HELPER,
      ...over,
    } as never);

  it('recovers a registered ref with no lock through the real broker and no docker call', async () => {
    const { registryDir, ref } = await registered();
    const out = await ask({ accountRef: ref, registryDir });
    expect(out.credential).toEqual({ ref, status: 'recovered' });
    expect(out.complete).toBe(true);
    expect(spawn.calls).toBe(0);
  });

  it('reports an unknown ref as failed ref_unknown', async () => {
    const { registryDir } = await registered();
    const ref = `cred_${randomBytes(6).toString('hex')}`;
    const out = await ask({ accountRef: ref, registryDir });
    expect(out.credential).toEqual({ ref, status: 'failed', code: 'ref_unknown' });
    expect(out.complete).toBe(false);
    expect(spawn.calls).toBe(0);
  });

  it('reports a bad helper image id as failed registry_invalid, not a throw', async () => {
    const { registryDir, ref } = await registered();
    const out = await ask({ accountRef: ref, registryDir, helperImageId: 'sha256:abc' });
    expect(out.credential).toEqual({ ref, status: 'failed', code: 'registry_invalid' });
    expect(spawn.calls).toBe(0);
  });

  it('builds no broker without a ref', async () => {
    const { registryDir } = await registered();
    const out = await ask({ registryDir });
    expect(out.credential).toBeNull();
  });
});

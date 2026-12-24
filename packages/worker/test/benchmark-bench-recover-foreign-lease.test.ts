import { randomBytes, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { INSTALL_LABEL } from '@haive/shared/naming';
import { runBenchCommand, type BenchDeps } from '../src/benchmark/bench-commands.js';
import { CredentialBroker } from '../src/benchmark/credential-broker.js';
import { runJudgeObservation } from '../src/benchmark/judge-admission.js';
import {
  recoverExperimentResources,
  type RecoveryRequest,
} from '../src/benchmark/observation-recovery.js';
import { BENCHMARK_LABEL } from '../src/benchmark/resource-guards.js';
import type { DockerPort } from '../src/benchmark/resource-owner.js';
import { RunJournal } from '../src/benchmark/run-journal.js';
import { FakeStore, removeTempDirs, tempDir } from './support/benchmark-bench-support.js';
import {
  judgeBuilt,
  judgeWorld,
  openArtifacts,
  removeArtifactDirs,
} from './support/benchmark-judge-admission-fixture.js';

afterEach(() => {
  removeArtifactDirs();
  removeTempDirs();
});

const LIVE = 'live_a';
const hex = (n: number): string => randomBytes(n).toString('hex');

/** Volumes with their labels, a helper that always succeeds and no container that stays. */
function fakeDocker() {
  const vols = new Map<string, Record<string, string>>();
  const calls: string[][] = [];
  const port: DockerPort = async (args) => {
    calls.push([...args]);
    const res = (stdout = '') => ({ exitCode: 0, stdout, stderr: '', timedOut: false });
    const name = args.at(-1)!;
    if (args[0] !== 'volume') return res();
    if (args[1] === 'create') {
      const labels = args.flatMap((a, i) => (a === '--label' ? [args[i + 1]!] : []));
      vols.set(name, Object.fromEntries(labels.map((l) => l.split(/=(.*)/s).slice(0, 2))));
      return res(name);
    }
    if (args[1] === 'rm') {
      vols.delete(name);
      return res(name);
    }
    const want = args[args.indexOf('--filter') + 1]!.slice('name='.length);
    const l = vols.get(want);
    if (!l) return res();
    const keys = [
      INSTALL_LABEL,
      BENCHMARK_LABEL.owner,
      BENCHMARK_LABEL.experiment,
      BENCHMARK_LABEL.observation,
    ];
    return res([want, want, ...keys.map((k) => l[k] ?? '')].join('\t'));
  };
  return { vols, calls, port };
}

function registry() {
  const dir = tempDir('bench-registry-');
  const contestant = `cred_${hex(6)}`;
  const judge = `cred_${hex(6)}`;
  const routingHash = hex(32);
  const name = ['CLAUDE', 'CODE', 'OAUTH', 'TOKEN'].join('_');
  const entry = {
    cli: 'claude-code',
    authMode: 'subscription',
    label: 'acct',
    routingHash,
    envNames: [name],
    state: 'ready',
  };
  writeFileSync(
    path.join(dir, 'registry.json'),
    JSON.stringify({ version: 1, entries: { [contestant]: entry, [judge]: entry } }),
    { mode: 0o600 },
  );
  mkdirSync(path.join(dir, 'secrets'), { mode: 0o700 });
  writeFileSync(path.join(dir, 'secrets', `${judge}.json`), JSON.stringify({ [name]: hex(16) }), {
    mode: 0o600,
  });
  return { dir, contestant, judge, routingHash };
}

describe("bench recover beside another experiment's live lease", () => {
  it('leaves the shared judge lease alone and reports it blocked from recovery', async () => {
    const artifacts = await openArtifacts();
    const w = await judgeWorld(judgeBuilt(), { artifacts });
    w.crashAt = 'after_dispatch';
    await expect(runJudgeObservation(w.deps, w.input())).rejects.toThrow();
    w.crashAt = null;
    const store = new FakeStore();
    store.experiments.set(
      w.store.experimentId,
      (await w.store.getExperiment(w.store.experimentId))!,
    );
    await new RunJournal(artifacts.root).markExperiment(w.store.experimentId);
    const reg = registry();
    const docker = fakeDocker();
    const helperImageId = `sha256:${hex(32)}`;
    const brokerFor = (registryDir: string, image: string) =>
      new CredentialBroker({
        registryDir,
        docker: docker.port,
        liveInstallId: LIVE,
        helperImageId: image,
      });
    // experiment B's live run holds the judge ref
    const lease = await brokerFor(reg.dir, helperImageId).acquire({
      credentialRef: reg.judge,
      observationId: randomUUID(),
      cli: 'claude-code',
      authMode: 'subscription',
      routingHash: reg.routingHash,
    });
    const before = docker.calls.length;
    const deps: BenchDeps = {
      openStore: async () => ({ ...store.handle(), judges: w.store }),
      recoverResources: (request: RecoveryRequest) =>
        recoverExperimentResources({
          ...request,
          docker: docker.port,
          liveInstallId: LIVE,
          broker: {
            recover: (ref: string, holders?: ReadonlySet<string>) =>
              brokerFor(request.registryDir!, request.helperImageId!).recover(ref, holders),
          },
        }),
      now: w.clock.now,
    };
    const lines: Record<string, unknown>[] = [];
    const code = await runBenchCommand(
      [
        'recover',
        '--experiment',
        w.store.experimentId,
        '--artifact-root',
        artifacts.root,
        '--account-ref',
        reg.contestant,
        '--judge-account-ref',
        reg.judge,
        '--registry-dir',
        reg.dir,
        '--helper-image',
        helperImageId,
      ],
      { ...deps, stdout: (line) => lines.push(JSON.parse(line)), stderr: () => undefined },
    );
    expect(lines.find((l) => l.role === 'judge')).toMatchObject({
      result: 'resources',
      complete: false,
      credential: { status: 'failed', code: 'lock_held' },
    });
    expect(code).toBe(3);
    for (const file of ['lock', 'journal.json'])
      expect(existsSync(path.join(reg.dir, 'locks', `${reg.judge}.${file}`))).toBe(true);
    expect(docker.calls.slice(before).filter((a) => a[0] === 'volume' && a[1] === 'rm')).toEqual(
      [],
    );
    for (const volume of lease.ownedVolumes) expect(docker.vols.has(volume)).toBe(true);
  });
});

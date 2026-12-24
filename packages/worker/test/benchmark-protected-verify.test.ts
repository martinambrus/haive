import { execFileSync } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import {
  cp,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  stat,
  symlink,
  writeFile,
} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { JournalEntry } from '../src/benchmark/resource-owner.js';
import { INSTALL_LABEL } from '@haive/shared/naming';
import {
  materializeVerification,
  type Materialized,
} from '../src/benchmark/protected-materialize.js';
import { snapshotTree } from '../src/benchmark/mutation.js';
import { VERIFY_ROLE, runProtectedVerification } from '../src/benchmark/protected-verify.js';
import { buildVerifierMembers } from '../src/benchmark/verifier-member.js';
import {
  BENCHMARK_LABEL,
  ResourceJournal,
  ownershipLabels,
  resolveIdentity,
  type DockerPort,
} from '../src/benchmark/resource-owner.js';
import { validateVerificationPlan, type VerificationPlan } from '../src/benchmark/verify-plan.js';

const made: string[] = [];
const live: Materialized[] = [];
afterEach(async () => {
  for (const item of live.splice(0)) await item.release().catch(() => undefined);
  for (const dir of made.splice(0)) await rm(dir, { recursive: true, force: true });
});
const tmp = async (label: string) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), `bench-pv-${label}-`));
  made.push(dir);
  return dir;
};
const php = (body: string) => `<?php\n// ${body}\n`;
const hex = (n: number) => randomBytes(n).toString('hex');

const FOO = php('original foo test');
const BAR = php('original bar test');
const BOOT = php('original bootstrap');
const HIDDEN = php(`hidden ${hex(6)}`);

type Case = { file: string; name: string; status?: 'passed' | 'failed' | 'skipped' };
const junit = (root: string, cases: Case[]) =>
  `<?xml version="1.0" encoding="UTF-8"?>\n<testsuites><testsuite name="s">${cases
    .map((c) => {
      const body =
        c.status === 'failed'
          ? '<failure type="x">no</failure>'
          : c.status === 'skipped'
            ? '<skipped/>'
            : '';
      return `<testcase name="${c.name}" file="${root}/${c.file}">${body}</testcase>`;
    })
    .join('')}</testsuite></testsuites>`;
const PUBLIC: Case[] = [
  { file: 'tests/FooTest.php', name: 'testA' },
  { file: 'tests/BarTest.php', name: 'testB' },
];
const HIDDEN_CASES: Case[] = [{ file: 'hidden/BarTest.php', name: 'testH' }];

type Behavior = {
  exit?: number;
  timedOut?: boolean;
  hang?: boolean;
  throws?: boolean;
  garbage?: boolean;
  stdout?: string;
  /** null leaves the host-created report file empty; a string is its content; a function gets its host path. */
  report?: string | null | ((file: string) => Promise<void>);
  onStart?: () => void | Promise<void>;
  mutate?: () => Promise<void>;
  /** Writes no cidfile: the daemon created the container but the client never recorded it. */
  noCid?: boolean;
  /** Runs before the container exists, e.g. to abort while the daemon is still creating it. */
  beforeCreate?: () => void | Promise<void>;
};
interface Box {
  id: string;
  name: string;
  labels: Record<string, string>;
  release?: () => void;
}

class FakeDocker {
  calls: string[][] = [];
  reportBinds: { src: string; isFile: boolean; mode: number; size: number }[] = [];
  table = new Map<string, Box>();
  runs = 0;
  script: Behavior[] = [];
  failListing = false;
  throwAll = false;
  settled: number[] = [];
  ordering: string[] = [];
  rms = 0;
  onRm?: (count: number) => void;
  port: DockerPort = async (args) => {
    this.calls.push([...args]);
    const out = (stdout = '', exitCode = 0) => ({ exitCode, stdout, stderr: '', timedOut: false });
    if (this.throwAll) throw new Error('docker unreachable');
    if (args[0] === 'rm') {
      const box = [...this.table.values()].find((b) => b.id === args.at(-1));
      this.ordering.push(`rm:${args.at(-1)}`);
      this.onRm?.(++this.rms);
      this.table.delete(box?.name ?? '');
      box?.release?.();
      return out();
    }
    if (args[0] === 'ps') {
      if (this.failListing) return out('', 1);
      const f = args[args.indexOf('--filter') + 1]!;
      const rows = [...this.table.values()].filter((b) =>
        f.startsWith('name=^/') ? `name=^/${b.name}$` === f : `id=${b.id}` === f,
      );
      return out(
        rows
          .map((b) =>
            [
              b.id,
              b.name,
              b.labels[INSTALL_LABEL],
              b.labels[BENCHMARK_LABEL.owner],
              b.labels[BENCHMARK_LABEL.experiment],
              b.labels[BENCHMARK_LABEL.observation],
            ].join('\t'),
          )
          .join('\n'),
      );
    }
    if (args[0] !== 'run') return out();
    const index = this.runs++;
    this.ordering.push(`run:${index}`);
    const behavior = this.script[index] ?? {};
    if (behavior.throws) throw new Error('spawn failed');
    if (behavior.garbage) return undefined as never;
    const mount = (dst: string) => {
      const spec = args.find((a, i) => args[i - 1] === '--mount' && a.includes(`dst=${dst}`));
      return spec?.match(/src=([^,]+)/)?.[1];
    };
    const labels: Record<string, string> = {};
    args.forEach((a, i) => {
      if (args[i - 1] === '--label')
        labels[a.slice(0, a.indexOf('='))] = a.slice(a.indexOf('=') + 1);
    });
    const cidfile = args[args.indexOf('--cidfile') + 1]!;
    await behavior.beforeCreate?.();
    if (
      await stat(cidfile).then(
        () => true,
        () => false,
      )
    )
      return out('', 125);
    const box: Box = { id: hex(32), name: args[args.indexOf('--name') + 1]!, labels };
    this.table.set(box.name, box);
    if (!behavior.noCid) await writeFile(cidfile, `${box.id}\n`);
    for (const spec of args.filter(
      (a, i) => args[i - 1] === '--mount' && a.includes('dst=/report'),
    )) {
      const src = spec.match(/src=([^,]+)/)![1]!;
      const st = await lstat(src);
      this.reportBinds.push({ src, isFile: st.isFile(), mode: st.mode & 0o777, size: st.size });
    }
    const reportFile = mount('/report/junit.xml');
    const hidden = mount('/grading') !== undefined;
    if (reportFile && behavior.report !== null) {
      if (typeof behavior.report === 'function') await behavior.report(reportFile);
      else
        await writeFile(
          reportFile,
          behavior.report ??
            junit(hidden ? '/grading' : '/candidate', hidden ? HIDDEN_CASES : PUBLIC),
        );
    }
    await behavior.mutate?.();
    await behavior.onStart?.();
    if (behavior.hang) {
      await new Promise<void>((resolve) => (box.release = resolve));
      this.settled.push(index);
      return { exitCode: 137, stdout: '', stderr: '', timedOut: false };
    }
    this.settled.push(index);
    return {
      exitCode: behavior.timedOut ? null : (behavior.exit ?? 0),
      stdout: behavior.stdout ?? '',
      stderr: '',
      timedOut: behavior.timedOut ?? false,
    };
  };
}

const BASE_CANDIDATE: Record<string, string> = {
  'composer.json': '{}\n',
  'src/App.php': php('app'),
  'tests/FooTest.php': FOO,
  'tests/BarTest.php': BAR,
  'tests/bootstrap.php': BOOT,
};
let templates: { candidate: string; vendor: string };
beforeAll(async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'bench-pv-tpl-'));
  templates = { candidate: path.join(root, 'cand'), vendor: path.join(root, 'vend') };
  for (const [rel, text] of Object.entries(BASE_CANDIDATE)) {
    await mkdir(path.dirname(path.join(templates.candidate, rel)), { recursive: true });
    await writeFile(path.join(templates.candidate, rel), text);
  }
  await mkdir(path.join(templates.vendor, 'phpunit'), { recursive: true });
  await writeFile(path.join(templates.vendor, 'autoload.php'), php('autoload'));
});
afterAll(async () => {
  await rm(path.dirname(templates.candidate), { recursive: true, force: true });
});

interface Fixture {
  candidate: string;
  vendor: string;
  scratch: string;
  plan: VerificationPlan;
  mat: Materialized;
  fake: FakeDocker;
  journal: ResourceJournal;
}
async function setup(
  candidateFiles: Record<string, string | null> = {},
  patch: Partial<Record<string, unknown>> = {},
  matLimits?: Parameters<typeof materializeVerification>[0]['limits'],
): Promise<Fixture> {
  const candidate = await tmp('cand');
  const vendor = await tmp('vend');
  const scratch = await tmp('scratch');
  await cp(templates.candidate, candidate, { recursive: true });
  await cp(templates.vendor, vendor, { recursive: true });
  for (const [rel, text] of Object.entries(candidateFiles)) {
    const abs = path.join(candidate, rel);
    if (text === null) {
      await rm(abs, { force: true });
      continue;
    }
    await mkdir(path.dirname(abs), { recursive: true });
    await writeFile(abs, text);
  }
  const tree = await snapshotTree(vendor);
  const plan = validateVerificationPlan({
    schemaVersion: 1,
    image: `sha256:${hex(32)}`,
    restore: {
      'tests/FooTest.php': FOO,
      'tests/BarTest.php': BAR,
      'tests/bootstrap.php': BOOT,
    },
    protectedDirs: ['tests'],
    hidden: { 'hidden/BarTest.php': HIDDEN },
    vendor: { path: 'vendor', treeSha256: tree.hash },
    runner: 'vendor/phpunit/phpunit/phpunit',
    lint: [],
    suites: [
      {
        id: 'public',
        mount: 'candidate',
        target: 'tests',
        expect: ['tests/FooTest.php::testA', 'tests/BarTest.php::testB'],
      },
      { id: 'hidden', mount: 'grading', target: 'hidden', expect: ['hidden/BarTest.php::testH'] },
    ],
    commands: [],
    forbidden: {},
    ...patch,
  });
  const mat = await materializeVerification({
    candidateAnchor: candidate,
    vendorAnchor: vendor,
    plan,
    scratchParent: scratch,
    limits: matLimits,
  });
  live.push(mat);
  const identity = resolveIdentity(
    { owner: 's3f-test', experiment: randomUUID(), observation: randomUUID() },
    'live_a',
  );
  return {
    candidate,
    vendor,
    scratch,
    plan,
    mat,
    fake: new FakeDocker(),
    journal: new ResourceJournal(identity),
  };
}
const go = (fx: Fixture, extra: Partial<Parameters<typeof runProtectedVerification>[0]> = {}) =>
  runProtectedVerification({
    materialized: fx.mat,
    vendorAnchor: fx.vendor,
    plan: fx.plan,
    actualFiles: ['src/App.php'],
    reportedFiles: ['src/App.php'],
    docker: fx.fake.port,
    journal: fx.journal,
    ...extra,
  });
const statusOf = (r: Awaited<ReturnType<typeof go>>, id: string) =>
  r.status === 'ok' ? r.recorded.tests.filter((t) => t.id === id).map((t) => t.status) : null;
const verbs = (fx: Fixture) => fx.fake.calls.map((c) => c[0]);
const runs = (fx: Fixture) => fx.fake.calls.filter((c) => c[0] === 'run');

describe('baseline', () => {
  it('T871-B1: an abort keeps its reason when the docker port rejects', async () => {
    const fx = await setup();
    const controller = new AbortController();
    const result = await go(fx, {
      signal: controller.signal,
      docker: async (args, options) => {
        if (args[0] !== 'run') return fx.fake.port(args, options);
        controller.abort();
        throw new Error('aborted docker port');
      },
    });
    expect(result).toMatchObject({ status: 'unavailable', reason: 'aborted' });
    expect(result.evidence.cleanup).toBe('verified');
    expect(result.evidence.retainScratch).toBe(false);
  });

  it('T871-B1: a docker throw is a verifier failure with no grader record', async () => {
    const fx = await setup();
    fx.fake.script = [{ throws: true }];
    const result = await go(fx);
    expect(result).toMatchObject({ status: 'unavailable', reason: 'docker_failed' });
    expect(result.evidence.cleanup).toBe('verified');
    expect(fx.fake.table.size).toBe(0);
    const members = buildVerifierMembers({ result, files: [] });
    expect(members.verifier).toBeNull();
    expect(JSON.parse(members.verifierEvidence.toString())).toMatchObject({
      verdict: 'unavailable',
      reason: 'docker_failed',
      recordSha256: null,
    });
  });

  it('runs suites then lint one at a time and records a clean pass', async () => {
    const fx = await setup();
    const r = await go(fx);
    expect(r.status).toBe('ok');
    expect(statusOf(r, 'tests/FooTest.php::testA')).toEqual(['passed']);
    expect(statusOf(r, 'hidden/BarTest.php::testH')).toEqual(['passed']);
    if (r.status !== 'ok') return;
    expect(r.recorded.lint).toEqual([{ id: 'src/App.php', status: 'passed' }]);
    expect(r.recorded.hiddenTestsInstalled).toBe(true);
    expect(r.evidence.cleanup).toBe('verified');
    expect(r.evidence.retainScratch).toBe(false);
    expect(r.evidence.treeHash.after).toBe(r.evidence.treeHash.before);
    expect(r.evidence.invocations.map((i) => i.kind)).toEqual(['suite', 'suite', 'lint']);
    expect(fx.fake.ordering.filter((o) => o.startsWith('run')).length).toBe(3);
    expect(fx.journal.entries().every((e) => e.status === 'removed')).toBe(true);
  });
  it('cleans up after every invocation, success included, before the next starts', async () => {
    const fx = await setup();
    await go(fx);
    const o = fx.fake.ordering;
    expect(o.map((x) => x.split(':')[0])).toEqual(['run', 'rm', 'run', 'rm', 'run', 'rm']);
    expect(fx.fake.table.size).toBe(0);
  });
});

describe('tampering', () => {
  it('restores edited, deleted and config-skipping tests, reports them, grades the originals', async () => {
    const fx = await setup({
      'tests/BarTest.php': null,
      'tests/FooTest.php': php('edited to always pass'),
      'tests/bootstrap.php': php('skip everything'),
      'tests/Extra.php': php('added'),
    });
    expect(await readFile(path.join(fx.mat.candidate, 'tests/FooTest.php'), 'utf8')).toBe(FOO);
    expect(await readFile(path.join(fx.mat.candidate, 'tests/bootstrap.php'), 'utf8')).toBe(BOOT);
    const r = await go(fx);
    expect(r.status).toBe('ok');
    if (r.status !== 'ok') return;
    expect(r.recorded.touchedTests).toEqual(['tests/BarTest.php', 'tests/FooTest.php']);
    expect(fx.mat.touched.map((t) => `${t.kind}:${t.path}`)).toEqual([
      'deleted:tests/BarTest.php',
      'added:tests/Extra.php',
      'edited:tests/FooTest.php',
      'edited:tests/bootstrap.php',
    ]);
    expect(r.recorded.originalTestsRestored).toBe(true);
    expect(r.recorded.protectedHarnessRestored).toBe(true);
    expect(r.recorded.hiddenTestsInstalled).toBe(true);
  });
  it('twin: an untouched candidate lists no touched tests', async () => {
    const fx = await setup();
    const r = await go(fx);
    expect(r.status === 'ok' && r.recorded.touchedTests).toEqual([]);
  });
});

describe('fabricated results are ignored', () => {
  it('candidate stdout claiming success proves nothing', async () => {
    const fx = await setup();
    fx.fake.script = [{ report: null, stdout: 'OK (2 tests, 2 assertions)' }];
    const r = await go(fx);
    expect(statusOf(r, 'tests/FooTest.php::testA')).toEqual(['unavailable']);
    expect(statusOf(r, 'tests/BarTest.php::testB')).toEqual(['unavailable']);
    expect(statusOf(r, 'hidden/BarTest.php::testH')).toEqual(['passed']);
  });
  it('a junit.xml inside the candidate tree is never read', async () => {
    const good = junit('/candidate', PUBLIC);
    const fx = await setup({ 'junit.xml': good, 'build/junit.xml': good, 'tests/junit.xml': good });
    fx.fake.script = [{ report: null }];
    const r = await go(fx);
    expect(statusOf(r, 'tests/FooTest.php::testA')).toEqual(['unavailable']);
  });
  it('a testcase for an id outside expect never enters the result', async () => {
    const fx = await setup();
    fx.fake.script = [
      {
        report: junit('/candidate', [...PUBLIC, { file: 'tests/Evil.php', name: 'testZ' }]),
      },
    ];
    const r = await go(fx);
    expect(r.status).toBe('ok');
    if (r.status !== 'ok') return;
    expect(r.recorded.tests.map((t) => t.id).sort()).toEqual([
      'hidden/BarTest.php::testH',
      'tests/BarTest.php::testB',
      'tests/FooTest.php::testA',
    ]);
  });
  it('twin: the real report on the real path is believed', async () => {
    const fx = await setup();
    const r = await go(fx);
    expect(statusOf(r, 'tests/FooTest.php::testA')).toEqual(['passed']);
  });
});

describe('missing, skipped and duplicated', () => {
  it('a report without an expected id leaves that id unavailable', async () => {
    const fx = await setup();
    fx.fake.script = [{ report: junit('/candidate', [PUBLIC[0]!]) }];
    const r = await go(fx);
    expect(statusOf(r, 'tests/FooTest.php::testA')).toEqual(['passed']);
    expect(statusOf(r, 'tests/BarTest.php::testB')).toEqual(['unavailable']);
  });
  it('skipped stays skipped and a duplicate appears twice', async () => {
    const fx = await setup();
    fx.fake.script = [
      {
        report: junit('/candidate', [{ ...PUBLIC[0]!, status: 'skipped' }, PUBLIC[1]!, PUBLIC[1]!]),
      },
    ];
    const r = await go(fx);
    expect(statusOf(r, 'tests/FooTest.php::testA')).toEqual(['skipped']);
    expect(statusOf(r, 'tests/BarTest.php::testB')).toEqual(['passed', 'passed']);
  });
  it('twin: a complete report gives each id exactly one passed outcome', async () => {
    const fx = await setup();
    const r = await go(fx);
    expect(statusOf(r, 'tests/BarTest.php::testB')).toEqual(['passed']);
  });
  it('a non-zero PHP exit with a report keeps the failing outcome', async () => {
    const fx = await setup();
    fx.fake.script = [
      { exit: 1, report: junit('/candidate', [{ ...PUBLIC[0]!, status: 'failed' }, PUBLIC[1]!]) },
    ];
    const r = await go(fx);
    expect(statusOf(r, 'tests/FooTest.php::testA')).toEqual(['failed']);
  });
});

describe('report ownership', () => {
  it('an oversize report is not trusted, and the same report under the cap is', async () => {
    const big = junit('/candidate', PUBLIC) + ' '.repeat(2000);
    const small = await setup();
    small.fake.script = [{ report: big }];
    const over = await go(small, { limits: { reportBytes: 1000 } });
    expect(statusOf(over, 'tests/FooTest.php::testA')).toEqual(['unavailable']);
    expect(over.evidence.invocations[0]!.reportInvalid).toBe('limit');
    const twin = await setup();
    twin.fake.script = [{ report: big }];
    const under = await go(twin, { limits: { reportBytes: 10_000 } });
    expect(statusOf(under, 'tests/FooTest.php::testA')).toEqual(['passed']);
  });
  it('each invocation mounts its own report file; an earlier report is invisible to the next', async () => {
    const fx = await setup();
    fx.fake.script = [{}, { report: null }];
    const r = await go(fx);
    const sources = runs(fx)
      .filter((c) => c.some((a) => a.includes('dst=/report')))
      .map((c) => c.find((a) => a.includes('dst=/report'))!.match(/src=([^,]+)/)![1]!);
    expect(new Set(sources).size).toBe(2);
    expect(statusOf(r, 'tests/FooTest.php::testA')).toEqual(['passed']);
    expect(statusOf(r, 'hidden/BarTest.php::testH')).toEqual(['unavailable']);
  });
  it('a report slot that already exists is refused', async () => {
    const fx = await setup();
    await writeFile(path.join(fx.mat.report, '1'), junit('/grading', HIDDEN_CASES));
    const r = await go(fx);
    expect(statusOf(r, 'hidden/BarTest.php::testH')).toEqual(['unavailable']);
    expect(statusOf(r, 'tests/FooTest.php::testA')).toEqual(['passed']);
  });
});

describe('report file bind', () => {
  const reportOf = (fx: Fixture, n: number) => path.join(fx.mat.report, String(n));
  const tampered: [string, (file: string, elsewhere: string) => Promise<void>][] = [
    ['a symlink', async (file, elsewhere) => (await rm(file), await symlink(elsewhere, file))],
    ['a FIFO', async (file) => (await rm(file), void execFileSync('mkfifo', [file]))],
    ['a directory', async (file) => (await rm(file), await mkdir(file))],
  ];

  it('C1 each suite run binds exactly one empty 0666 regular file at /report/junit.xml', async () => {
    const fx = await setup();
    await go(fx);
    const all = runs(fx);
    const suites = all.filter((c) => c.some((a) => a.includes('dst=/report')));
    expect(suites.length).toBe(2);
    suites.forEach((args, n) => {
      const binds = args.filter((a, i) => args[i - 1] === '--mount' && a.includes('dst=/report'));
      expect(binds).toEqual([`type=bind,src=${reportOf(fx, n)},dst=/report/junit.xml`]);
    });
    expect(fx.fake.reportBinds).toEqual(
      [0, 1].map((n) => ({ src: reportOf(fx, n), isFile: true, mode: 0o666, size: 0 })),
    );
    for (const args of all.filter((c) => !suites.includes(c)))
      expect(args.some((a) => a.includes('dst=/report'))).toBe(false);
  });
  it('C2 a run that wrote nothing is a missing report, the candidate fault', async () => {
    const fx = await setup();
    fx.fake.script = [{ report: null }];
    const r = await go(fx);
    expect(statusOf(r, 'tests/FooTest.php::testA')).toEqual(['unavailable']);
    expect(r.evidence.invocations[0]).toMatchObject({
      reportInvalid: 'missing',
      fault: 'candidate',
    });
  });
  it.each(tampered)('C3 %s put at the slot after the run is never trusted', async (_n, plant) => {
    const fx = await setup();
    const elsewhere = path.join(await tmp('elsewhere'), 'good.xml');
    await writeFile(elsewhere, junit('/candidate', PUBLIC));
    fx.fake.script = [{ report: (file) => plant(file, elsewhere) }];
    const r = await go(fx);
    expect(statusOf(r, 'tests/FooTest.php::testA')).toEqual(['unavailable']);
    expect(r.evidence.invocations[0]).toMatchObject({
      reportInvalid: 'unreadable',
      fault: 'harness',
    });
  });
  it('C3 a report file gone after the run is missing, the verifier fault', async () => {
    const fx = await setup();
    fx.fake.script = [{ report: (file) => rm(file) }];
    const r = await go(fx);
    expect(statusOf(r, 'tests/FooTest.php::testA')).toEqual(['unavailable']);
    expect(r.evidence.invocations[0]).toMatchObject({
      reportInvalid: 'missing',
      fault: 'harness',
    });
  });
  it('C4 the scratch releases after a normal run', async () => {
    const fx = await setup();
    await go(fx);
    await expect(fx.mat.release()).resolves.toBeUndefined();
    await expect(lstat(fx.mat.root)).rejects.toMatchObject({ code: 'ENOENT' });
  });
});

describe('final argv', () => {
  it('every run carries the hardened flags and nothing pulls, builds or creates', async () => {
    const fx = await setup();
    const r = await go(fx);
    expect(r.status).toBe('ok');
    const all = runs(fx);
    expect(all.length).toBe(3);
    for (const args of all) {
      const pair = (flag: string, value: string) =>
        expect(args.some((a, i) => a === flag && args[i + 1] === value)).toBe(true);
      pair('--pull', 'never');
      pair('--user', '65534:65534');
      pair('--cap-drop', 'ALL');
      pair('--security-opt', 'no-new-privileges');
      pair('--network', 'none');
      pair('--memory', '512m');
      pair('--memory-swap', '512m');
      pair('--cpus', '1');
      pair('--pids-limit', '64');
      pair('--tmpfs', '/tmp:rw,size=32m');
      pair('--entrypoint', 'php');
      pair('-w', '/candidate');
      expect(args).toContain('--read-only');
      expect(args).toContain(fx.plan.image);
      expect(args.filter((a) => a.includes(fx.plan.image)).length).toBe(1);
      expect(args.some((a) => a.includes(`src=${fx.mat.candidate},dst=/candidate,readonly`))).toBe(
        true,
      );
      expect(args.some((a) => a.includes(`src=${fx.vendor},dst=/candidate/vendor,readonly`))).toBe(
        true,
      );
      expect(args.some((a) => a === `${BENCHMARK_LABEL.owner}=s3f-test`)).toBe(true);
      expect(args[args.indexOf('--cidfile') + 1]!.startsWith(fx.mat.root + '/')).toBe(true);
    }
    expect(all.filter((a) => a.some((x) => x.includes('dst=/report'))).length).toBe(2);
    expect(all.filter((a) => a.some((x) => x.includes('dst=/grading,readonly'))).length).toBe(1);
  });
  it('twin: only run, ps and rm are ever issued', async () => {
    const fx = await setup();
    await go(fx);
    expect(new Set(verbs(fx))).toEqual(new Set(['run', 'ps', 'rm']));
    expect(fx.fake.calls.some((c) => ['pull', 'build', 'create', 'image'].includes(c[0]!))).toBe(
      false,
    );
  });
});

describe('kill and cleanup', () => {
  it('a timeout removes the exact container by id, awaited, and the run is not completed', async () => {
    const fx = await setup();
    fx.fake.script = [{ timedOut: true }];
    const r = await go(fx);
    const row = r.evidence.invocations[0]!;
    expect(row.timedOut).toBe(true);
    expect(row.containerId).toMatch(/^[0-9a-f]{64}$/);
    expect(fx.fake.calls.some((c) => c[0] === 'rm' && c.at(-1) === row.containerId)).toBe(true);
    expect(fx.fake.ordering.indexOf(`rm:${row.containerId}`)).toBeLessThan(
      fx.fake.ordering.indexOf('run:1'),
    );
    const last = fx.fake.calls.filter((c) => c[0] === 'ps' && c.includes(`id=${row.containerId}`));
    expect(last.length).toBeGreaterThan(0);
    expect(fx.fake.table.size).toBe(0);
    expect(statusOf(r, 'tests/FooTest.php::testA')).toEqual(['unavailable']);
    expect(statusOf(r, 'hidden/BarTest.php::testH')).toEqual(['passed']);
  });
  it('twin: a non-timeout run is completed and still cleaned', async () => {
    const fx = await setup();
    const r = await go(fx);
    expect(r.evidence.invocations.every((i) => !i.timedOut && !i.aborted)).toBe(true);
    expect(fx.fake.calls.filter((c) => c[0] === 'rm').length).toBe(3);
  });
  it('docker failure codes and a null exit code are not a completed run', async () => {
    for (const exit of [125, 126, 127]) {
      const fx = await setup();
      fx.fake.script = [{ exit }];
      const r = await go(fx);
      expect(statusOf(r, 'tests/FooTest.php::testA')).toEqual(['unavailable']);
    }
  });
  it('an abort mid-run removes the container, awaits the port, starts nothing later', async () => {
    const fx = await setup();
    const ac = new AbortController();
    fx.fake.script = [{ hang: true, onStart: () => ac.abort() }];
    const r = await go(fx, { signal: ac.signal });
    expect(r).toMatchObject({ status: 'unavailable', reason: 'aborted' });
    expect(fx.fake.settled).toEqual([0]);
    expect(fx.fake.runs).toBe(1);
    expect(fx.fake.table.size).toBe(0);
    expect(r.evidence.invocations[0]!.aborted).toBe(true);
    expect(r.evidence.cleanup).toBe('verified');
    expect(fx.journal.entries().every((e) => e.status === 'removed')).toBe(true);
  });
  it('an abort before the first launch starts nothing', async () => {
    const fx = await setup();
    const ac = new AbortController();
    ac.abort();
    const r = await go(fx, { signal: ac.signal });
    expect(r).toMatchObject({ status: 'unavailable', reason: 'aborted' });
    expect(fx.fake.runs).toBe(0);
  });
  it('twin: a signal that never aborts changes nothing', async () => {
    const fx = await setup();
    const r = await go(fx, { signal: new AbortController().signal });
    expect(r.status).toBe('ok');
  });
  it('an unverifiable cleanup retains the scratch and starts nothing else', async () => {
    const fx = await setup();
    fx.fake.failListing = true;
    const r = await go(fx);
    expect(r).toMatchObject({ status: 'unavailable', reason: 'cleanup_unverified' });
    expect(r.evidence.retainScratch).toBe(true);
    expect(r.evidence.cleanup).toBe('unverified');
    expect(fx.fake.runs).toBe(1);
  });
  it('twin: a verifiable cleanup does not retain the scratch', async () => {
    const fx = await setup();
    const r = await go(fx);
    expect(r.evidence.retainScratch).toBe(false);
  });
  it('a port that throws fails verification; garbage leaves unavailable ids', async () => {
    for (const behavior of [{ throws: true }, { garbage: true }]) {
      const fx = await setup();
      fx.fake.script = [behavior];
      const r = await go(fx);
      if (behavior.throws)
        expect(r).toMatchObject({ status: 'unavailable', reason: 'docker_failed' });
      else {
        expect(r.status).toBe('ok');
        expect(statusOf(r, 'tests/FooTest.php::testA')).toEqual(['unavailable']);
        expect(statusOf(r, 'hidden/BarTest.php::testH')).toEqual(['passed']);
      }
    }
  });
  it('a port that throws on every call is unavailable (cleanup unverified), not a rejection', async () => {
    const fx = await setup();
    fx.fake.throwAll = true;
    const r = await go(fx);
    expect(r).toMatchObject({ status: 'unavailable', reason: 'cleanup_unverified' });
    expect(r.evidence.retainScratch).toBe(true);
  });
  it('a candidate tree that changed during a run is tree_changed', async () => {
    const fx = await setup();
    fx.fake.script = [
      { mutate: () => writeFile(path.join(fx.mat.candidate, 'planted.php'), php('late')) },
    ];
    const r = await go(fx);
    expect(r).toMatchObject({ status: 'unavailable', reason: 'tree_changed' });
    expect(r.evidence.treeHash.after).not.toBe(r.evidence.treeHash.before);
  });
});

describe('fix round 1', () => {
  const lintOf = (r: Awaited<ReturnType<typeof go>>, id: string) =>
    r.status === 'ok' ? r.recorded.lint.filter((l) => l.id === id).map((l) => l.status) : null;

  it('a candidate %/leading-dash file is linted; a refused name fails its own lint outcome only', async () => {
    const fx = await setup();
    const r = await go(fx, {
      actualFiles: ['src/App.php', 'src/100%.php', '-dash.php', 'vendor/x.php'],
    });
    expect(r.status).toBe('ok');
    expect(lintOf(r, 'src/App.php')).toEqual(['passed']);
    expect(lintOf(r, 'src/100%.php')).toEqual(['passed']);
    expect(lintOf(r, '-dash.php')).toEqual(['passed']);
    expect(lintOf(r, 'vendor/x.php')).toEqual(['failed']);
    expect(statusOf(r, 'tests/FooTest.php::testA')).toEqual(['passed']);
    expect(runs(fx).length).toBe(5);
  });
  it('more than 64 dynamic lint paths is invalid lint_limit and starts no container; 64 is graded', async () => {
    const names = (n: number) => Array.from({ length: n }, (_, i) => `src/f${i}.php`);
    const over = await setup();
    const refused = await go(over, { actualFiles: names(65) });
    expect(refused).toMatchObject({ status: 'invalid', reason: 'lint_limit' });
    expect(over.fake.runs).toBe(0);
    const at = await setup();
    const fine = await go(at, { actualFiles: names(64) });
    expect(fine.status).toBe('ok');
    expect(at.fake.runs).toBe(66);
  });
  it('a plan without hidden tests is vacuously installed', async () => {
    const fx = await setup(
      {},
      {
        hidden: {},
        suites: [
          {
            id: 'public',
            mount: 'candidate',
            target: 'tests',
            expect: ['tests/FooTest.php::testA', 'tests/BarTest.php::testB'],
          },
        ],
      },
    );
    const r = await go(fx);
    expect(r.status).toBe('ok');
    expect(r.status === 'ok' && r.recorded.hiddenTestsInstalled).toBe(true);
    expect(statusOf(r, 'tests/FooTest.php::testA')).toEqual(['passed']);
  });
  it('twin: a plan with hidden tests installs them', async () => {
    const fx = await setup();
    const r = await go(fx);
    expect(r.status === 'ok' && r.recorded.hiddenTestsInstalled).toBe(true);
  });
  it('an abort that lands before the daemon created the container still removes it', async () => {
    const fx = await setup();
    const ac = new AbortController();
    // Captured here and asserted below: a throw inside the port is swallowed by the supervisor.
    let raced = false;
    fx.fake.script = [
      {
        noCid: true,
        beforeCreate: async () => {
          ac.abort();
          for (let i = 0; i < 1000; i++) {
            if (fx.journal.entries().every((e) => e.status === 'removed')) break;
            await new Promise((resolve) => setImmediate(resolve));
          }
          raced = fx.journal.entries().every((e) => e.status === 'removed');
        },
      },
    ];
    const r = await go(fx, { signal: ac.signal });
    expect(raced).toBe(true);
    expect(r).toMatchObject({ status: 'unavailable', reason: 'aborted' });
    expect(fx.fake.table.size).toBe(0);
    expect(r.evidence.cleanup).toBe('verified');
    expect(fx.journal.entries().every((e) => e.status === 'removed')).toBe(true);
  });
  it('an abort after the last launch check is honoured', async () => {
    const fx = await setup();
    const ac = new AbortController();
    fx.fake.onRm = (n) => {
      if (n === 3) ac.abort();
    };
    const r = await go(fx, { signal: ac.signal });
    expect(r).toMatchObject({ status: 'unavailable', reason: 'aborted' });
  });
  it('a stale cidfile is never read: a second run on the same materialization starts nothing', async () => {
    const fx = await setup();
    expect((await go(fx)).status).toBe('ok');
    const again = new FakeDocker();
    const journal = new ResourceJournal(fx.journal.identity);
    const r = await go(fx, { docker: again.port, journal });
    expect(again.runs).toBe(0);
    expect(again.calls.some((c) => c[0] === 'rm')).toBe(false);
    expect(r.evidence.invocations.every((i) => i.containerId === undefined)).toBe(true);
    expect(journal.entries().every((e) => e.id === undefined)).toBe(true);
    expect(statusOf(r, 'tests/FooTest.php::testA')).toEqual(['unavailable']);
  });
  it('a report that is not valid UTF-8 is not trusted; valid non-ASCII is', async () => {
    const withName = (suite: Buffer) => (file: string) => writeFile(file, suite);
    const xml = junit('/candidate', PUBLIC);
    const invalid = await setup();
    const head = Buffer.from(xml.slice(0, xml.indexOf('name="s"') + 7));
    const tail = Buffer.from(xml.slice(xml.indexOf('name="s"') + 7));
    invalid.fake.script = [{ report: withName(Buffer.concat([head, Buffer.from([0xff]), tail])) }];
    const r = await go(invalid);
    expect(statusOf(r, 'tests/FooTest.php::testA')).toEqual(['unavailable']);
    expect(r.evidence.invocations[0]!.reportInvalid).toBe('unreadable');
    const valid = await setup();
    valid.fake.script = [
      { report: withName(Buffer.concat([head, Buffer.from('\u00e9', 'utf8'), tail])) },
    ];
    expect(statusOf(await go(valid), 'tests/FooTest.php::testA')).toEqual(['passed']);
  });
  it('a report that starts with a byte order mark stays malformed, as the strict reader has it', async () => {
    const fx = await setup();
    const bom = Buffer.from([0xef, 0xbb, 0xbf]);
    fx.fake.script = [
      {
        report: (file: string) =>
          writeFile(file, Buffer.concat([bom, Buffer.from(junit('/candidate', PUBLIC))])),
      },
    ];
    const r = await go(fx);
    expect(statusOf(r, 'tests/FooTest.php::testA')).toEqual(['unavailable']);
    expect(r.evidence.invocations[0]!.reportInvalid).toBe('malformed');
  });
  it('a materialization under larger injected limits is not a false tree_changed', async () => {
    const deep = `${Array.from({ length: 20 }, (_, i) => `d${i}`).join('/')}/deep.php`;
    const fx = await setup({ [deep]: php('deep') }, {}, { candidate: { depth: 40 } });
    const r = await go(fx);
    expect(r.status).toBe('ok');
    expect(r.evidence.treeHash.after).toBe(r.evidence.treeHash.before);
  });
  it('a journal that stops persisting stops the run before the next container', async () => {
    const fx = await setup();
    let writes = 0;
    const journal = new ResourceJournal(
      fx.journal.identity,
      async (_entries: readonly JournalEntry[]) => {
        if (++writes > 1) throw new Error('disk full');
      },
    );
    const r = await go(fx, { journal });
    expect(r).toMatchObject({ status: 'unavailable', reason: 'journal_unavailable' });
    expect(fx.fake.runs).toBe(1);
    const last = r.evidence.invocations.at(-1)!;
    expect(last).toMatchObject({
      containerName: '',
      exitCode: null,
      timedOut: false,
      aborted: false,
    });
    expect(last.containerId).toBeUndefined();
  });
  it('an invalid plan is unavailable invalid_plan and starts nothing', async () => {
    const fx = await setup();
    const r = await go(fx, { plan: { schemaVersion: 2 } as unknown as VerificationPlan });
    expect(r).toMatchObject({ status: 'unavailable', reason: 'invalid_plan' });
    expect(fx.fake.runs).toBe(0);
  });
});

describe('dropped candidate files are linted from their own bytes', () => {
  const droppedLint = (fx: Fixture) =>
    runs(fx).find((c) => c.some((a) => a === '/dropped/tests/New.php'));
  it('a candidate that adds tests/New.php lints /dropped/tests/New.php and the run is ok', async () => {
    const fx = await setup({ 'tests/New.php': php('added') });
    const r = await go(fx, { actualFiles: ['src/App.php', 'tests/New.php'] });
    expect(r.status).toBe('ok');
    if (r.status !== 'ok') return;
    expect(r.recorded.lint).toEqual([
      { id: 'src/App.php', status: 'passed' },
      { id: 'tests/New.php', status: 'passed' },
    ]);
    const call = droppedLint(fx)!;
    expect(call).toBeDefined();
    expect(call.some((a) => a.includes(`src=${fx.mat.dropped},dst=/dropped,readonly`))).toBe(true);
    expect(runs(fx).filter((c) => c.some((a) => a.includes('dst=/dropped'))).length).toBe(1);
    expect(runs(fx).some((c) => c.includes('/candidate/tests/New.php'))).toBe(false);
  });
  it('twin: the same lint exiting 1 is recorded failed', async () => {
    const fx = await setup({ 'tests/New.php': php('added') });
    fx.fake.script = [{}, {}, {}, { exit: 1 }];
    const r = await go(fx, { actualFiles: ['src/App.php', 'tests/New.php'] });
    expect(r.status).toBe('ok');
    if (r.status !== 'ok') return;
    expect(r.recorded.lint).toEqual([
      { id: 'src/App.php', status: 'passed' },
      { id: 'tests/New.php', status: 'failed' },
    ]);
  });
});

describe('a role-limited cleanup shares a journal with foreign entries', () => {
  const addForeign = async (fx: Fixture) => {
    const box: Box = {
      id: hex(32),
      name: `foreign_${hex(6)}`,
      labels: ownershipLabels(fx.journal.identity, 'agent'),
    };
    await fx.journal.intend('container', box.name, 'agent');
    await fx.journal.created(box.name, box.id);
    fx.fake.table.set(box.name, box);
    return box;
  };
  it('with limits.cleanup.role the verdict is unchanged and the foreign container stays', async () => {
    const plain = await go(await setup());
    const fx = await setup();
    const box = await addForeign(fx);
    const r = await go(fx, { limits: { cleanup: { role: VERIFY_ROLE } } });
    expect(r.status).toBe('ok');
    expect(plain.status).toBe('ok');
    if (r.status === 'ok' && plain.status === 'ok') {
      expect(r.recorded).toEqual(plain.recorded);
      expect(r.evidence.cleanup).toBe('verified');
    }
    expect(fx.fake.table.get(box.name)).toBe(box);
    expect(
      fx.fake.calls.some((c) => c.includes(box.id) || c.some((a) => a.includes(box.name))),
    ).toBe(false);
    expect(fx.journal.entries().find((e) => e.name === box.name)?.status).toBe('created');
  });
  it('without the role the foreign one is removed (the dedicated-journal contract)', async () => {
    const fx = await setup();
    const box = await addForeign(fx);
    await go(fx);
    expect(fx.fake.table.has(box.name)).toBe(false);
  });
});

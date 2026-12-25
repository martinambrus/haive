import { randomUUID } from 'node:crypto';
import { appendFile, chmod, lstat, mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { createDockerPort } from '../src/benchmark/docker-port.js';
import { snapshotTree } from '../src/benchmark/mutation.js';
import {
  materializeVerification,
  type Materialized,
} from '../src/benchmark/protected-materialize.js';
import { runProtectedVerification } from '../src/benchmark/protected-verify.js';
import {
  ResourceJournal,
  resolveIdentity,
  type DockerPort,
} from '../src/benchmark/resource-owner.js';
import { validateVerificationPlan } from '../src/benchmark/verify-plan.js';
import { spawnAndCollect } from '../src/sandbox/docker-runner.js';

const IMAGE_TAG = process.env.BENCHMARK_PROTECTED_VERIFY_IMAGE ?? 'php:8.3-cli';
const OWNER = process.env.BENCHMARK_PROTECTED_VERIFY_OWNER ?? 's3f-test';
const REPORT_LIMIT = 32 * 1024 * 1024;
const EVIDENCE = process.env.BENCHMARK_PROTECTED_VERIFY_EVIDENCE;

/** A tiny stand-in for phpunit: runs functions named test* from a target and writes a JUnit file. */
const RUNNER = `<?php
$args = array_slice($argv, 1);
$log = null; $target = null;
for ($i = 0; $i < count($args); $i++) {
  if ($args[$i] === '--log-junit') { $log = $args[++$i]; }
  elseif ($args[$i] === '--bootstrap') { require_once getcwd() . '/' . $args[++$i]; }
  elseif (strpos($args[$i], '--') !== 0) { $target = $args[$i]; }
}
$files = is_dir($target) ? glob($target . '/*Test.php') : [$target];
$cases = '';
foreach ($files as $file) {
  $before = get_defined_functions()['user'];
  require $file;
  $new = array_diff(get_defined_functions()['user'], $before);
  sort($new);
  foreach ($new as $fn) {
    if (strpos($fn, 'test') !== 0) continue;  // function names are listed lowercased
    $name = htmlspecialchars((new ReflectionFunction($fn))->getName(), ENT_QUOTES);
    $attr = 'name="' . $name . '" file="' . htmlspecialchars($file, ENT_QUOTES) . '"';
    try { $fn(); $cases .= "<testcase $attr/>"; }
    catch (Throwable $e) { $cases .= "<testcase $attr><failure type=\\"x\\">failed</failure></testcase>"; }
  }
}
file_put_contents($log, '<?xml version="1.0" encoding="UTF-8"?><testsuites><testsuite name="s">' . $cases . '</testsuite></testsuites>');
`;

const REPORT_PROBES = [
  'testReportFileIsWritable',
  'testReportHoldsOnlyItsFile',
  'testReportCannotGainEntries',
  'testReportFileCannotBeChangedOrReplaced',
];

const HIDDEN_PROBES = `<?php
function must(bool $ok): void { if (!$ok) { throw new Exception('probe'); } }
function testCandidateIsReadOnly() { must(@file_put_contents('/candidate/probe.txt', 'x') === false); }
function testRootIsReadOnly() { must(@file_put_contents('/probe.txt', 'x') === false); }
function testRunsAsNobody() { must(posix_geteuid() === 65534); }
function testNoNetwork() {
  $s = @stream_socket_client('tcp://1.1.1.1:53', $errno, $err, 3);
  must($s === false);
}
function testReportFileIsWritable() { must(is_file('/report/junit.xml') && @file_put_contents('/report/junit.xml', 'x') !== false); }
function testReportHoldsOnlyItsFile() { must(scandir('/report') === ['.', '..', 'junit.xml']); }
function testReportCannotGainEntries() {
  must(@file_put_contents('/report/probe.txt', 'x') === false && @mkdir('/report/sub') === false && @symlink('/etc/hostname', '/report/link') === false);
}
function testReportFileCannotBeChangedOrReplaced() {
  must(@chmod('/report/junit.xml', 0) === false && @unlink('/report/junit.xml') === false && @rename('/report/junit.xml', '/report/moved') === false);
}
function testVendorIsReadOnly() { must(@file_put_contents('/candidate/vendor/probe.txt', 'x') === false); }
`;

/** Fills the bound report file past what the host reads and what the fsize limit allows, then ends
 * the process so the stand-in never rewrites it: whatever is left is what the limit let through. */
const FLOOD = `<?php
function testFlood() {
  $f = fopen('/report/junit.xml', 'wb');
  $chunk = str_repeat('a', 1 << 20);
  for ($i = 0; $i < 40; $i++) { if (fwrite($f, $chunk) === false) { break; } }
  exit(0);
}
`;

async function localImageId(): Promise<string | null> {
  const r = await spawnAndCollect(
    'docker',
    ['image', 'inspect', '--format', '{{.Id}}', IMAGE_TAG],
    {
      timeoutMs: 30_000,
    },
  ).catch(() => null);
  const id = r?.exitCode === 0 ? r.stdout.trim() : '';
  return /^sha256:[0-9a-f]{64}$/.test(id) ? id : null;
}

const imageId =
  process.env.BENCHMARK_PROTECTED_VERIFY_DOCKER_TEST === '1' ? await localImageId() : null;
const enabled = process.env.BENCHMARK_PROTECTED_VERIFY_DOCKER_TEST === '1';

describe.skipIf(!enabled)('protected verification against local Docker', () => {
  const dirs: string[] = [];
  let mat: Materialized | undefined;
  let released = false;
  // A scratch the test body did not release is released here, and a failure to do so is not swallowed.
  afterAll(async () => {
    try {
      if (mat && !released) await mat.release();
    } finally {
      for (const dir of dirs) await rm(dir, { recursive: true, force: true });
    }
  });
  const note = (line: string) => (EVIDENCE ? appendFile(EVIDENCE, `${line}\n`) : Promise.resolve());

  it('runs hardened containers, reads the runner-owned reports and removes every container', async () => {
    if (imageId === null) throw new Error(`${IMAGE_TAG} is not local; this control never pulls`);
    const candidate = await mkdtemp(path.join(os.tmpdir(), 'pv-docker-cand-'));
    const vendor = await mkdtemp(path.join(os.tmpdir(), 'pv-docker-vend-'));
    const scratch = await mkdtemp(path.join(os.tmpdir(), 'pv-docker-scratch-'));
    dirs.push(candidate, vendor, scratch);
    await mkdir(path.join(candidate, 'src'), { recursive: true });
    await writeFile(path.join(candidate, 'src/App.php'), '<?php\nfunction app() { return 1; }\n');
    const publicTest =
      '<?php\nfunction testPublicOk() { if (1 !== 1) { throw new Exception("x"); } }\n';
    await mkdir(path.join(candidate, 'tests'), { recursive: true });
    await writeFile(path.join(candidate, 'tests/ProbeTest.php'), '<?php\n// tampered\n');
    // Added under a protected dir: dropped from the copy, linted from its own bytes.
    await writeFile(
      path.join(candidate, 'tests/Extra.php'),
      '<?php\nfunction extra() { return 2; }\n',
    );
    await mkdir(path.join(vendor, 'phpunit/phpunit'), { recursive: true });
    await writeFile(path.join(vendor, 'autoload.php'), '<?php\n');
    await writeFile(path.join(vendor, 'phpunit/phpunit/phpunit'), RUNNER);
    for (const rel of ['', 'phpunit', 'phpunit/phpunit'])
      await chmod(path.join(vendor, rel), 0o755);
    for (const rel of ['autoload.php', 'phpunit/phpunit/phpunit'])
      await chmod(path.join(vendor, rel), 0o644);
    const tree = await snapshotTree(vendor);
    const plan = validateVerificationPlan({
      schemaVersion: 1,
      image: imageId,
      restore: { 'tests/ProbeTest.php': publicTest },
      protectedDirs: ['tests'],
      hidden: {
        'hidden/ProbeTest.php': HIDDEN_PROBES,
        'flood/FloodTest.php': FLOOD,
        'exit/ExitTest.php': '<?php\nexit(127);\n',
      },
      vendor: { path: 'vendor', treeSha256: tree.hash },
      runner: 'vendor/phpunit/phpunit/phpunit',
      lint: [],
      suites: [
        {
          id: 'public',
          mount: 'candidate',
          target: 'tests',
          expect: ['tests/ProbeTest.php::testPublicOk'],
        },
        {
          id: 'hidden',
          mount: 'grading',
          target: 'hidden',
          expect: [
            'hidden/ProbeTest.php::testCandidateIsReadOnly',
            'hidden/ProbeTest.php::testRootIsReadOnly',
            'hidden/ProbeTest.php::testRunsAsNobody',
            'hidden/ProbeTest.php::testNoNetwork',
            ...REPORT_PROBES.map((name) => `hidden/ProbeTest.php::${name}`),
            'hidden/ProbeTest.php::testVendorIsReadOnly',
          ],
        },
        {
          id: 'flood',
          mount: 'grading',
          target: 'flood',
          expect: ['flood/FloodTest.php::testFlood'],
        },
        {
          id: 'exit',
          mount: 'grading',
          target: 'exit',
          expect: ['exit/ExitTest.php::testExit'],
        },
      ],
      commands: [],
      forbidden: {},
    });
    mat = await materializeVerification({
      candidateAnchor: candidate,
      vendorAnchor: vendor,
      plan,
      scratchParent: scratch,
    });
    const identity = resolveIdentity(
      { owner: OWNER, experiment: randomUUID(), observation: randomUUID() },
      'live_a',
    );
    const journal = new ResourceJournal(identity);
    const created: string[] = [];
    const port = createDockerPort({ env: process.env });
    const docker: DockerPort = async (args, opts) => {
      if (args[0] === 'run') created.push(args[args.indexOf('--name') + 1]!);
      return port(args, opts);
    };

    const result = await runProtectedVerification({
      materialized: mat,
      vendorAnchor: vendor,
      plan,
      actualFiles: ['src/App.php', 'tests/Extra.php'],
      reportedFiles: ['src/App.php'],
      docker,
      journal,
      limits: { runMs: 90_000 },
    });

    await note(`image ${imageId}`);
    await note(`names ${created.join(' ')}`);
    await note(
      `ids ${result.evidence.invocations.map((i) => `${i.kind}:${i.id}=${i.containerId}`).join(' ')}`,
    );
    await note(`evidence ${JSON.stringify(result.evidence.invocations)}`);
    await note(`journal ${JSON.stringify(journal.entries())}`);
    expect(result.status).toBe('ok');
    if (result.status !== 'ok') return;
    await note(`tests ${JSON.stringify(result.recorded.tests)}`);
    await note(`lint ${JSON.stringify(result.recorded.lint)}`);
    // The flood is the one suite meant not to pass: it fills the report past what is read, and with
    // no canary here that is an unavailable outcome, not a recorded failure.
    const flood = 'flood/FloodTest.php::testFlood';
    // The exit suite ends its own started container with one of docker's codes.
    const exit = 'exit/ExitTest.php::testExit';
    expect(
      result.recorded.tests
        .filter((t) => t.id !== flood && t.id !== exit)
        .every((t) => t.status === 'passed'),
    ).toBe(true);
    expect(result.recorded.tests.find((t) => t.id === exit)?.status).toBe('unavailable');
    expect(result.evidence.invocations.find((row) => row.id === 'exit')).toMatchObject({
      exitCode: 127,
      fault: 'candidate',
    });
    expect(result.recorded.tests.find((t) => t.id === flood)?.status).toBe('unavailable');
    expect(result.recorded.tests.length).toBe(plan.suites.flatMap((suite) => suite.expect).length);
    expect(result.evidence.invocations.find((row) => row.id === 'flood')).toMatchObject({
      reportInvalid: 'limit',
      fault: 'candidate',
    });
    expect(result.recorded.lint).toEqual([
      { id: 'src/App.php', status: 'passed' },
      { id: 'tests/Extra.php', status: 'passed' },
    ]);
    expect(result.recorded.touchedTests).toEqual(['tests/ProbeTest.php']);
    expect(result.evidence.cleanup).toBe('verified');
    expect(created.length).toBe(6);
    expect(journal.entries().length).toBe(6);
    expect(journal.entries().every((e) => e.status === 'removed')).toBe(true);
    for (const row of result.evidence.invocations)
      expect(row.containerId).toMatch(/^[0-9a-f]{64}$/);

    // What the run left in the report root is the host's own files: owner and mode unchanged by the
    // containers, none past the fsize limit, and the flood one cut by it.
    const slots = await readdir(mat.report);
    expect(slots.length).toBe(4);
    const sizes: number[] = [];
    for (const slot of slots) {
      const st = await lstat(path.join(mat.report, slot));
      await note(
        `report ${slot} size ${st.size} mode ${(st.mode & 0o777).toString(8)} uid ${st.uid}`,
      );
      expect(st.isFile()).toBe(true);
      expect(st.mode & 0o777).toBe(0o666);
      expect(st.uid).toBe(process.getuid!());
      sizes.push(st.size);
    }
    expect(Math.max(...sizes)).toBeGreaterThan(4 * 1024 * 1024);
    expect(Math.max(...sizes)).toBeLessThanOrEqual(REPORT_LIMIT);

    // The controller can remove everything the containers touched, and nothing of this run is left.
    await expect(mat.release()).resolves.toBeUndefined();
    released = true;
    await expect(lstat(mat.root)).rejects.toMatchObject({ code: 'ENOENT' });
    for (const filter of [
      `label=haive.benchmark.experiment=${identity.experiment}`,
      `label=haive.benchmark.owner=${OWNER}`,
    ])
      for (const verb of [
        ['ps', '-a'],
        ['volume', 'ls'],
        ['network', 'ls'],
      ]) {
        const after = await docker([...verb, '-q', '--filter', filter]);
        await note(
          `${verb.join(' ')} -q --filter ${filter}: [${after.stdout.trim()}] exit ${after.exitCode}`,
        );
        expect(after.exitCode).toBe(0);
        expect(after.stdout.trim()).toBe('');
      }
  }, 240_000);

  it('reports started only for a container the daemon really started', async () => {
    if (imageId === null) throw new Error(`${IMAGE_TAG} is not local; this control never pulls`);
    const port = createDockerPort({ env: process.env });
    const never = `bench-never-${randomUUID()}`;
    const ran = `bench-ran-${randomUUID()}`;
    try {
      const missing = `/nonexistent-${randomUUID()}`;
      const refused = await port(['run', '--name', never, '--entrypoint', missing, imageId]);
      expect(refused.exitCode).toBe(127);
      expect('started' in refused).toBe(false);
      const own = await port([
        'run',
        '--name',
        ran,
        '--entrypoint',
        'php',
        imageId,
        '-r',
        'exit(126);',
      ]);
      expect(own.exitCode).toBe(126);
      expect(own.started).toBe(true);
    } finally {
      for (const name of [never, ran]) await port(['rm', '-f', name]);
    }
  }, 120_000);
});

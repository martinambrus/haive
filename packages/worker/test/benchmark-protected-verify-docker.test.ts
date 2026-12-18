import { randomUUID } from 'node:crypto';
import { appendFile, chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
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
const OWNER = 's3f-test';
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

const HIDDEN_PROBES = `<?php
function must(bool $ok): void { if (!$ok) { throw new Exception('probe'); } }
function testCandidateIsReadOnly() { must(@file_put_contents('/candidate/probe.txt', 'x') === false); }
function testRootIsReadOnly() { must(@file_put_contents('/probe.txt', 'x') === false); }
function testRunsAsNobody() { must(posix_geteuid() === 65534); }
function testNoNetwork() {
  $s = @stream_socket_client('tcp://1.1.1.1:53', $errno, $err, 3);
  must($s === false);
}
function testReportIsWritable() { must(@file_put_contents('/report/probe.txt', 'x') !== false); }
function testVendorIsReadOnly() { must(@file_put_contents('/candidate/vendor/probe.txt', 'x') === false); }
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
  afterAll(async () => {
    await mat?.release().catch(() => undefined);
    for (const dir of dirs) await rm(dir, { recursive: true, force: true });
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
      hidden: { 'hidden/ProbeTest.php': HIDDEN_PROBES },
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
            'hidden/ProbeTest.php::testReportIsWritable',
            'hidden/ProbeTest.php::testVendorIsReadOnly',
          ],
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
    const docker: DockerPort = async (args, opts) => {
      if (args[0] === 'run') created.push(args[args.indexOf('--name') + 1]!);
      const r = await spawnAndCollect('docker', args, {
        timeoutMs: opts?.timeoutMs ?? 60_000,
        env: { ...(process.env as Record<string, string>), ...opts?.env },
      });
      return { exitCode: r.exitCode, stdout: r.stdout, stderr: r.stderr, timedOut: r.timedOut };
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
    expect(result.recorded.tests.every((t) => t.status === 'passed')).toBe(true);
    expect(result.recorded.tests.length).toBe(7);
    expect(result.recorded.lint).toEqual([
      { id: 'src/App.php', status: 'passed' },
      { id: 'tests/Extra.php', status: 'passed' },
    ]);
    expect(result.recorded.touchedTests).toEqual(['tests/ProbeTest.php']);
    expect(result.evidence.cleanup).toBe('verified');
    expect(created.length).toBe(4);
    expect(journal.entries().length).toBe(4);
    expect(journal.entries().every((e) => e.status === 'removed')).toBe(true);
    for (const row of result.evidence.invocations)
      expect(row.containerId).toMatch(/^[0-9a-f]{64}$/);

    for (const filter of [
      `label=haive.benchmark.experiment=${identity.experiment}`,
      `label=haive.benchmark.owner=${OWNER}`,
    ]) {
      const after = await docker([
        'ps',
        '-a',
        '--filter',
        filter,
        '--format',
        '{{.ID}} {{.Names}}',
      ]);
      await note(`ps -a --filter ${filter}: [${after.stdout.trim()}] exit ${after.exitCode}`);
      expect(after.exitCode).toBe(0);
      if (filter.includes('experiment')) expect(after.stdout.trim()).toBe('');
    }
  }, 240_000);
});

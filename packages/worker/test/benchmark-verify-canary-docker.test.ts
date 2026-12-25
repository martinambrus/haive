import { randomUUID } from 'node:crypto';
import { chmod, lstat, mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { runBenchCommand } from '../src/benchmark/bench-commands.js';
import { productionDockerPort } from '../src/benchmark/docker-context.js';
import { snapshotVendor } from '../src/benchmark/protected-materialize.js';
import { BENCHMARK_LABEL } from '../src/benchmark/resource-owner.js';
import type { ReplayDeps } from '../src/benchmark/replay.js';
import { spawnAndCollect } from '../src/sandbox/docker-runner.js';
import { IMPLEMENT_UNIT, NOW, publishTo, sealedPack } from './support/benchmark-authoring-kit.js';
import { withGradingKey } from './support/benchmark-grading-key.js';
import { vendorWithPlan } from './support/benchmark-verification-pack.js';

const IMAGE_TAG = process.env.BENCHMARK_PROTECTED_VERIFY_IMAGE ?? 'php:8.3-cli';
const enabled = process.env.BENCHMARK_VERIFY_CANARY_DOCKER_TEST === '1';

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
    if (strpos($fn, 'test') !== 0) continue;
    $name = htmlspecialchars((new ReflectionFunction($fn))->getName(), ENT_QUOTES);
    $attr = 'name="' . $name . '" file="' . htmlspecialchars($file, ENT_QUOTES) . '"';
    try { $fn(); $cases .= "<testcase $attr/>"; }
    catch (Throwable $e) { $cases .= "<testcase $attr><failure type=\\"x\\">failed</failure></testcase>"; }
  }
}
file_put_contents($log, '<?xml version="1.0" encoding="UTF-8"?><testsuites><testsuite name="s">' . $cases . '</testsuite></testsuites>');
`;

/** The base file makes the test fail; the overlay replaces it with a passing one. */
const BASE_APP = '<?php\nfunction appValue() { return 1; }\n';
const FIXED_APP = '<?php\nfunction appValue() { return 2; }\n';
const TEST_FILE =
  '<?php\nrequire_once __DIR__ . "/../src/App.php";\nfunction testValue() { if (appValue() !== 2) { throw new Exception("x"); } }\n';

async function localImageId(): Promise<string | null> {
  const r = await spawnAndCollect(
    'docker',
    ['image', 'inspect', '--format', '{{.Id}}', IMAGE_TAG],
    { timeoutMs: 30_000 },
  ).catch(() => null);
  const id = r?.exitCode === 0 ? r.stdout.trim() : '';
  return /^sha256:[0-9a-f]{64}$/.test(id) ? id : null;
}
const imageId = enabled ? await localImageId() : null;

describe.skipIf(!enabled)('bench verify-canary against local Docker', () => {
  const dirs: string[] = [];
  afterAll(async () => {
    for (const dir of dirs) await rm(dir, { recursive: true, force: true });
  });

  it('passes the canary, fails the base, and leaves no container behind', async () => {
    if (imageId === null) throw new Error(`${IMAGE_TAG} is not local; this control never pulls`);
    // The vendor tree and the scratch lie under the home directory: Docker Desktop binds nothing under /tmp.
    const root = await mkdtemp(path.join(os.homedir(), '.bench-canary-docker-'));
    dirs.push(root);
    await chmod(root, 0o700);
    const repo = path.join(root, 'repo');
    const vendorParent = path.join(root, 'vendor-parent');
    const vendorDir = path.join(vendorParent, 'vendor');
    await mkdir(repo);
    await mkdir(path.join(vendorDir, 'phpunit/phpunit'), { recursive: true });
    await writeFile(path.join(vendorDir, 'autoload.php'), '<?php\n');
    await writeFile(path.join(vendorDir, 'phpunit/phpunit/phpunit'), RUNNER);
    for (const rel of ['', 'phpunit', 'phpunit/phpunit'])
      await chmod(path.join(vendorDir, rel), 0o755);
    for (const rel of ['autoload.php', 'phpunit/phpunit/phpunit'])
      await chmod(path.join(vendorDir, rel), 0o644);
    const hidden = {
      'hidden/ValueTest.php': TEST_FILE.replace('__DIR__ . "/../src', '"/candidate/src'),
    };
    const built = await vendorWithPlan({
      image: imageId,
      restore: { 'tests/ValueTest.php': TEST_FILE },
      hidden,
      vendor: { path: 'vendor', treeSha256: (await snapshotVendor(vendorDir)).hash },
      suites: [
        {
          id: 'public',
          mount: 'candidate',
          target: 'tests',
          expect: ['tests/ValueTest.php::testValue'],
        },
        {
          id: 'hidden',
          mount: 'grading',
          target: 'hidden',
          expect: ['hidden/ValueTest.php::testValue'],
        },
      ],
      lint: [],
      commands: [],
    });
    await rm(built.vendorDir, { recursive: true, force: true });
    const pack = withGradingKey(
      sealedPack({
        image: imageId,
        hidden,
        verification: {
          plan: JSON.parse(JSON.stringify(built.plan)),
          reference: { overlay: { 'src/App.php': FIXED_APP } },
        },
      }),
    );
    const packDir = await publishTo(path.join(root, 'pack'), pack);

    const restoreBase: ReplayDeps['restoreBase'] = async (_pack, _unit, parent) => {
      const dir = path.join(parent, `replay-${randomUUID()}`);
      await mkdir(path.join(dir, 'src'), { recursive: true });
      await writeFile(path.join(dir, 'src/App.php'), BASE_APP);
      return {
        anchor: dir,
        directory: path.basename(dir),
        release: () => rm(dir, { recursive: true, force: true }),
      };
    };
    const out: string[] = [];
    const err: string[] = [];
    const prunes: Array<number | null> = [];
    const code = await runBenchCommand(
      ['verify-canary', '--pack', packDir, '--unit', IMPLEMENT_UNIT, '--vendor-dir', vendorDir],
      {
        now: () => NOW,
        stdout: (line) => out.push(line),
        stderr: (line) => err.push(line),
        authoring: {
          repoRoot: repo,
          restoreBase,
          docker: async () => {
            const port = await productionDockerPort({ env: process.env });
            return async (args, opts) => {
              const result = await port(args, opts);
              if (args[1] === 'prune') prunes.push(result.exitCode);
              return result;
            };
          },
        },
      },
    );
    expect(err).toEqual([]);
    expect(out).toHaveLength(1);
    // A real daemon accepts the sweep of a killed canary's stopped containers.
    expect(prunes).toEqual([0]);
    const line = JSON.parse(out[0]!);
    expect(code).toBe(0);
    expect(line).toMatchObject({
      result: 'canary',
      ok: true,
      canary: { status: 'passed', reason: null, faulted: 0 },
      candidate: { status: 'ok', passesAll: false, tests: { expected: 2, passed: 0, failed: 2 } },
      cleanup: 'verified',
    });
    expect('retained' in line).toBe(false);
    expect(await readdir(vendorParent)).toEqual(['vendor']);
    expect((await lstat(vendorDir)).isDirectory()).toBe(true);

    const left = await spawnAndCollect(
      'docker',
      ['ps', '-aq', '--filter', `label=${BENCHMARK_LABEL.owner}=verify-canary`],
      { timeoutMs: 30_000 },
    );
    expect(left.exitCode).toBe(0);
    expect(left.stdout.trim()).toBe('');
  }, 300_000);
});

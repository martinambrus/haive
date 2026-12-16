// Offline PHP acceptance for authored packs. Requires a preinstalled, hashed vendor tree.
// This is test tooling: all writes are into a newly created scratch directory.
import { mkdtemp, mkdir, writeFile, readFile, cp, rm } from 'node:fs/promises';
import { join, resolve, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { selectContestantBundle } from '../../dist/contestant-bundle.js';
import {
  phpContainerAbsent,
  phpContainerListingArgs,
  phpControlArgs,
} from '../../dist/control-container.js';
import { readPackDirectory, sha256, canonicalJson } from '../../dist/pack-codec.js';
import { validateControlInputs, validateControlTree } from '../../dist/control-inputs.js';
import { ensureDirNoFollow, writeFileNoFollow } from '@haive/shared/fs-safe';

const args = process.argv.slice(2);
const privateRun = args.includes('--private');
const option = (name) => {
  const i = args.indexOf(name);
  return i < 0 ? undefined : args[i + 1];
};
const root = resolve(dirname(fileURLToPath(import.meta.url)), '../../../..');
const packPath = resolve(option('--pack') ?? join(root, 'benchmarks/packs/php-reference-v1'));
const vendor = option('--vendor');
if (!vendor) throw new Error('--vendor must name the separately installed runtime input');
const pack = await readPackDirectory(dirname(packPath), packPath.split('/').at(-1));
const doc = (ref) => JSON.parse(pack.objects.get(ref.sha256).toString());
const tests = doc(pack.manifest.key.tests);
const ideals = doc(pack.manifest.key.ideals);
const runtime = doc(pack.manifest.inputs.runtime);
validateControlInputs({ runtime, tests, ideals });
// Pin actual installed package bytes before running protected tests.
async function contentHash(directory) {
  const { readdir } = await import('node:fs/promises');
  const entries = [];
  async function walk(rel) {
    for (const e of await readdir(join(directory, rel), { withFileTypes: true })) {
      const path = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) await walk(path);
      else if (e.isFile())
        entries.push({ path, sha256: sha256(await readFile(join(directory, path))) });
      else throw new Error('Runtime contains a non-file entry');
    }
  }
  await walk('');
  entries.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return sha256(canonicalJson(entries, { entries: 20000, jsonBytes: 4 * 1024 * 1024 }));
}
for (const p of runtime.packages) {
  if ((await contentHash(join(vendor, p.package))) !== p.contentSha256)
    throw new Error('Runtime package content mismatch');
}
if ((await contentHash(vendor)) !== runtime.vendorSha256)
  throw new Error('Vendor content mismatch');
const lock = pack.manifest.inputs.files.find((f) => f.path === 'composer.lock');
if (lock.sha256 !== runtime.composerLockSha256) throw new Error('Runtime lock mismatch');
const scratch = await mkdtemp(join(option('--scratch-parent') ?? tmpdir(), 's4-php-'));
let cleanupVerified = true;
// Every invocation has its own cidfile; cleanup uses only Docker's recorded ID.
async function phpRun(caseId, command, grading = false) {
  if (!['initial', 'a', 'b', 'b-alt', 'review', 'c'].includes(caseId))
    throw new Error('Unknown control case');
  const name = `sb-s4-php-${randomUUID()}`;
  const cidFile = join(scratch, `${name}.cid`);
  try {
    return spawnSync(
      'docker',
      phpControlArgs({
        name,
        cidFile,
        candidate: join(scratch, caseId),
        ...(grading ? { grading: join(scratch, 'grading') } : {}),
        image: runtime.image,
        command,
      }),
      { encoding: 'utf8', timeout: 30000 },
    );
  } finally {
    let id;
    try {
      id = (await readFile(cidFile, 'utf8')).trim();
    } catch (error) {
      if (error.code !== 'ENOENT') {
        cleanupVerified = false;
        throw error;
      }
    }
    if (id) {
      if (!/^[0-9a-f]{64}$/.test(id)) {
        cleanupVerified = false;
        throw new Error('Invalid owned container ID; scratch retained');
      }
      spawnSync('docker', ['rm', '-f', id], { stdio: 'ignore', timeout: 15000 });
    }
    const check = spawnSync('docker', phpContainerListingArgs(name, id), {
      encoding: 'utf8',
      timeout: 10000,
    });
    if (!phpContainerAbsent(check)) {
      cleanupVerified = false;
      throw new Error('PHP control container removal unverified; scratch retained');
    }
  }
}
const safeWrite = async (dir, path, body, mode = 0o644) => {
  const parent = path.split('/').slice(0, -1).join('/');
  if (parent) await ensureDirNoFollow(dir, parent, { mode: 0o755 });
  await writeFileNoFollow(dir, path, body, { fileMode: mode });
};
const summary = [];
let output;
try {
  const bundle = join(scratch, 'fixture.bundle');
  await writeFile(bundle, selectContestantBundle(pack, 'implement-a').bytes);
  const reviewBundle = join(scratch, 'review.bundle');
  await writeFile(reviewBundle, selectContestantBundle(pack, 'peer-review-c').bytes);
  const gitdir = join(scratch, 'git');
  await mkdir(gitdir);
  const git = (...argv) =>
    execFileSync('git', ['-c', 'core.hooksPath=/dev/null', '-C', gitdir, ...argv], {
      env: {
        PATH: process.env.PATH,
        HOME: scratch,
        GIT_CONFIG_NOSYSTEM: '1',
        GIT_CONFIG_GLOBAL: '/dev/null',
        GIT_TERMINAL_PROMPT: '0',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
      maxBuffer: 512 * 1024,
    });
  git('init', '-q');
  git('fetch', '-q', bundle, 'refs/tags/initial:refs/tags/initial');
  git('fetch', '-q', reviewBundle, 'refs/tags/review:refs/tags/review');
  await mkdir(join(scratch, 'grading'), { recursive: true });
  for (const [path, body] of Object.entries(tests.hidden))
    await safeWrite(join(scratch, 'grading'), path, body);
  for (const caseId of ['initial', 'a', 'b', 'b-alt', 'review', 'c']) {
    const dir = join(scratch, caseId);
    await mkdir(dir);
    const version = caseId === 'review' || caseId === 'c' ? 'review' : 'initial';
    const paths = validateControlTree(
      git('ls-tree', '-r', '-z', version).toString(),
      pack.manifest.inputs.files,
    );
    for (const { path, mode } of paths) {
      await safeWrite(
        dir,
        path,
        git('show', `${version}:${path}`),
        Number.parseInt(mode.slice(-3), 8),
      );
    }
    const mutation =
      caseId === 'c'
        ? tests.controls.repairReview
        : caseId === 'b-alt'
          ? tests.controls.documentationParaphrase
          : ideals[`implement-${caseId}`];
    if (mutation)
      for (const [path, body] of Object.entries(mutation.mutations))
        await safeWrite(dir, path, body);
    await cp(resolve(vendor), join(dir, 'vendor'), { recursive: true });
    // Hidden tests stay outside every candidate tree. Original public tests remain protected.
    for (const [path, body] of Object.entries(tests.public)) await safeWrite(dir, path, body);
  }
  const suiteFiles = {
    public: 'tests',
    boundary: '/grading/hidden/BoundaryTest.php',
    cause: '/grading/hidden/CauseEvidenceTest.php',
    documentation: '/grading/hidden/DocumentationTest.php',
    transaction: '/grading/hidden/TransactionTest.php',
    envelope: '/grading/hidden/BoundaryTest.php',
  };
  for (const [caseId, suites] of Object.entries(tests.controls.behavior)) {
    const lint = await phpRun(caseId, [
      'sh',
      '-c',
      "find . -path ./vendor -prune -o -type f \\( -name '*.php' -o -path './bin/*' \\) -print0 | xargs -0 -n1 php -l",
    ]);
    if (lint.status !== 0 || !lint.stdout.includes('No syntax errors'))
      throw new Error('PHP lint failed');
    for (const [suite, expected] of Object.entries(suites)) {
      const run = await phpRun(
        caseId,
        [
          'php',
          'vendor/bin/phpunit',
          '--no-configuration',
          '--bootstrap',
          'vendor/autoload.php',
          ...(suite === 'envelope' ? ['--filter', 'testRuntimeWiring|testWiring'] : []),
          suiteFiles[suite],
        ],
        suite !== 'public',
      );
      const text = run.stdout + run.stderr;
      const count = Number(
        /(?:Tests: (\d+),|OK \((\d+) tests?,)/.exec(text)?.slice(1).find(Boolean),
      );
      const failures = Number(/Failures: (\d+)/.exec(text)?.[1] ?? 0);
      if (
        run.error ||
        count !== expected.tests ||
        failures !== expected.failures ||
        run.status !== (expected.failures ? 1 : 0) ||
        /(?:Skipped:|Incomplete:|Errors:|Risky:|Deprecations:)/.test(text)
      ) {
        if (!privateRun) process.stderr.write(text);
        if (privateRun && option('--report'))
          await writeFile(
            resolve(option('--report') + '.failure.json'),
            JSON.stringify({ caseId, suite, count, failures, exit: run.status, text }),
            { mode: 0o600 },
          );
        throw new Error('PHP behavior control did not match authored expectation');
      }
      summary.push({ caseId, suite, tests: count, failures, expected: true });
    }
  }
  // Exercise an actual partial implementation control, rather than only its weight vector.
  const hard = tests.controls.coverage['implement-a'].hardTrapMiss.answer;
  for (const [path, body] of Object.entries(hard.mutations)) {
    await safeWrite(join(scratch, 'initial'), path, body);
  }
  const hardRun = await phpRun(
    'initial',
    [
      'php',
      'vendor/bin/phpunit',
      '--no-configuration',
      '--bootstrap',
      'vendor/autoload.php',
      '/grading/hidden/BoundaryTest.php',
    ],
    true,
  );
  if (hardRun.status !== 1 || !hardRun.stdout.includes('Failures: 4.'))
    throw new Error('Hard-trap mutation unexpectedly repaired the boundary');
  output = {
    passed: true,
    controls: summary,
    hardTrapBoundaryFailures: 4,
    phpImage: runtime.image,
  };
} finally {
  if (cleanupVerified) await rm(scratch, { recursive: true, force: true });
  else process.stderr.write(`PHP control scratch retained: ${scratch}\n`);
}

if (output) {
  if (option('--report'))
    await writeFile(resolve(option('--report')), JSON.stringify(output, null, 2) + '\n', {
      mode: 0o600,
    });
  process.stdout.write(
    privateRun
      ? `Private PHP controls passed: ${summary.length} suites; hard-trap boundary remains red.\n`
      : JSON.stringify(output, null, 2) + '\n',
  );
}

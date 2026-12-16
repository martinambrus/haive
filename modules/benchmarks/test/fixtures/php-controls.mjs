// Offline PHP acceptance for authored packs. Requires a preinstalled, hashed vendor tree.
// This is test tooling: all writes are into a newly created scratch directory.
import { mkdtemp, mkdir, writeFile, readFile, cp, rm, stat } from 'node:fs/promises';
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
import {
  scratchDir,
  validateControlInputs,
  validateControlTree,
} from '../../dist/control-inputs.js';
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
const facts = doc(pack.manifest.key.facts);
// A pack may declare its own control cases, suites and partial repairs under tests.controls;
// the first authored pack predates that and keeps the fixed defaults below.
const caseDefs = tests.controls.cases ?? {
  initial: { base: 'initial' },
  a: { base: 'initial', mutation: 'ideals/implement-a' },
  b: { base: 'initial', mutation: 'ideals/implement-b' },
  'b-alt': { base: 'initial', mutation: 'tests/controls/documentationParaphrase' },
  review: { base: 'review' },
  c: { base: 'review', mutation: 'tests/controls/repairReview' },
};
const suiteDefs = tests.controls.suites ?? {
  public: { target: 'tests' },
  boundary: { target: '/grading/hidden/BoundaryTest.php' },
  cause: { target: '/grading/hidden/CauseEvidenceTest.php' },
  documentation: { target: '/grading/hidden/DocumentationTest.php' },
  transaction: { target: '/grading/hidden/TransactionTest.php' },
  envelope: { target: '/grading/hidden/BoundaryTest.php', filter: 'testRuntimeWiring|testWiring' },
};
const partialDefs = tests.controls.partials ?? [
  {
    id: 'hard-trap-boundary',
    case: 'initial',
    suite: 'boundary',
    failures: 4,
    mutations: tests.controls.coverage['implement-a'].hardTrapMiss.answer.mutations,
  },
];
// The review tree may add files; it is then allowlisted as the initial files plus those additions.
const reviewFiles = [...pack.manifest.inputs.files, ...(facts.review.addedFiles ?? [])];
const lock = pack.manifest.inputs.files.find((f) => f.path === 'composer.lock');
if (lock.sha256 !== runtime.composerLockSha256) throw new Error('Runtime lock mismatch');
const scratch = await mkdtemp(join(option('--scratch-parent') ?? tmpdir(), 's4-php-'));
let cleanupVerified = true;
// Every invocation has its own cidfile; cleanup uses only Docker's recorded ID.
async function phpRun(caseId, command, grading = false) {
  if (!Object.hasOwn(caseDefs, caseId)) throw new Error('Unknown control case');
  const name = `sb-s4-php-${randomUUID()}`;
  const cidFile = join(scratch, `${name}.cid`);
  try {
    return spawnSync(
      'docker',
      phpControlArgs({
        name,
        cidFile,
        candidate: scratchDir(scratch, caseId),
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
  for (const [caseId, def] of Object.entries(caseDefs)) {
    const dir = scratchDir(scratch, caseId);
    await mkdir(dir);
    const version = def.base;
    const paths = validateControlTree(
      git('ls-tree', '-r', '-z', version).toString(),
      version === 'review' ? reviewFiles : pack.manifest.inputs.files,
    );
    for (const { path, mode } of paths) {
      await safeWrite(
        dir,
        path,
        git('show', `${version}:${path}`),
        Number.parseInt(mode.slice(-3), 8),
      );
    }
    const mutation = def.mutation
      ? def.mutation.split('/').reduce((o, k) => o?.[k], { ideals, tests })
      : undefined;
    if (mutation)
      for (const [path, body] of Object.entries(mutation.mutations))
        await safeWrite(dir, path, body);
    await cp(resolve(vendor), join(dir, 'vendor'), { recursive: true });
    // Hidden tests stay outside every candidate tree. Original public tests remain protected.
    for (const [path, body] of Object.entries(tests.public)) await safeWrite(dir, path, body);
  }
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
          '--do-not-cache-result',
          '--bootstrap',
          'vendor/autoload.php',
          ...(suiteDefs[suite].filter ? ['--filter', suiteDefs[suite].filter] : []),
          suiteDefs[suite].target,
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
  // Exercise actual partial controls, rather than only their weight vectors. Each runs on its
  // case as the case was built: what a partial wrote is put back afterwards, and the paths any
  // partial touches are checked against their pre-partial bytes, so none inherits another's edits.
  const touched = [...new Set(partialDefs.flatMap((p) => Object.keys(p.mutations)))];
  const snapshot = async (dir) =>
    Object.fromEntries(
      await Promise.all(
        touched.map(async (path) => [
          path,
          await readFile(join(dir, path)).then(
            (bytes) => sha256(bytes),
            (error) => {
              if (error.code === 'ENOENT') return null;
              throw error;
            },
          ),
        ]),
      ),
    );
  const baseline = new Map();
  for (const partial of partialDefs) {
    const dir = scratchDir(scratch, partial.case);
    if (!baseline.has(partial.case)) baseline.set(partial.case, await snapshot(dir));
    if (canonicalJson(await snapshot(dir)) !== canonicalJson(baseline.get(partial.case)))
      throw new Error(`Partial control ${partial.id} would inherit an earlier partial's edits`);
    const restore = [];
    try {
      for (const [path, body] of Object.entries(partial.mutations)) {
        const file = join(dir, path);
        restore.push({
          path,
          previous: await readFile(file).catch((error) => {
            if (error.code === 'ENOENT') return null;
            throw error;
          }),
          mode: await stat(file).then(
            (info) => info.mode & 0o777,
            () => 0o644,
          ),
        });
        await safeWrite(dir, path, body);
      }
      const run = await phpRun(
        partial.case,
        [
          'php',
          'vendor/bin/phpunit',
          '--no-configuration',
          '--do-not-cache-result',
          '--bootstrap',
          'vendor/autoload.php',
          suiteDefs[partial.suite].target,
        ],
        true,
      );
      const text = run.stdout + run.stderr;
      const count = Number(
        /(?:Tests: (\d+),|OK \((\d+) tests?,)/.exec(text)?.slice(1).find(Boolean),
      );
      const failures = Number(/Failures: (\d+)/.exec(text)?.[1] ?? 0);
      if (
        run.status !== 1 ||
        failures !== partial.failures ||
        (partial.tests !== undefined && count !== partial.tests)
      )
        throw new Error(`Partial control ${partial.id} unexpectedly changed its red count`);
      summary.push({
        caseId: partial.case,
        suite: partial.id,
        tests: count,
        failures,
        expected: true,
      });
    } finally {
      for (const { path, previous, mode } of restore.reverse()) {
        if (previous === null) await rm(join(dir, path), { force: true });
        else await safeWrite(dir, path, previous, mode);
      }
    }
  }
  output = {
    passed: true,
    controls: summary,
    partials: partialDefs.map((p) => ({ id: p.id, failures: p.failures })),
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

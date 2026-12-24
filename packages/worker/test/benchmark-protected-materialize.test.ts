import {
  mkdtemp,
  mkdir,
  writeFile,
  rm,
  symlink,
  link,
  chmod,
  stat,
  readdir,
  readFile,
  cp,
} from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import os from 'node:os';
import { randomBytes, randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { copyFileNoFollow, removeNoFollow } from '@haive/shared/fs-safe';
import { sha256 } from '@haive/module-benchmarks/pack-codec';
import { runBenchCommand } from '../src/benchmark/bench-commands.js';
import { snapshotTree } from '../src/benchmark/mutation.js';
import {
  MaterializeRefusal,
  materializeVerification,
  verdictOfRefusal,
  type Materialized,
} from '../src/benchmark/protected-materialize.js';
import { validateVerificationPlan, type VerificationPlan } from '../src/benchmark/verify-plan.js';

const made: string[] = [];
const live: Materialized[] = [];
afterEach(async () => {
  for (const item of live.splice(0)) await item.release().catch(() => undefined);
  for (const dir of made.splice(0)) await rm(dir, { recursive: true, force: true });
});
const tmp = async (label: string) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), `bench-mat-${label}-`));
  made.push(dir);
  return dir;
};

const php = (body: string) => `<?php\n// ${body}\n`;
const ORIG_TEST = php('original public test');
const ORIG_BOOT = php('original bootstrap runs every test');
const ORIG_GONE = php('original test the candidate deletes');
const HIDDEN = php('hidden test ' + randomBytes(6).toString('hex'));

type Spec = Record<string, string | { text: string; mode?: number }>;
async function put(root: string, files: Spec) {
  for (const [rel, value] of Object.entries(files)) {
    const { text, mode } = typeof value === 'string' ? { text: value, mode: 0o644 } : value;
    const abs = path.join(root, rel);
    await mkdir(path.dirname(abs), { recursive: true });
    await writeFile(abs, text);
    await chmod(abs, mode ?? 0o644);
  }
}

const VENDOR: Spec = {
  'autoload.php': php('pinned autoload'),
  'bin/phpunit': { text: php('pinned phpunit'), mode: 0o755 },
  'composer/autoload_real.php': php('pinned real'),
};
const CANDIDATE: Spec = {
  'composer.json': '{}\n',
  'src/App.php': php('app'),
  'src/run.sh': { text: '#!/bin/sh\n', mode: 0o755 },
  'tests/UnitTest.php': ORIG_TEST,
  'tests/bootstrap.php': ORIG_BOOT,
  'tests/Gone.php': ORIG_GONE,
};

let templates: { candidate: string; vendor: string };
beforeAll(async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'bench-mat-tpl-'));
  templates = { candidate: path.join(root, 'cand'), vendor: path.join(root, 'vend') };
  await put(templates.candidate, CANDIDATE);
  await put(templates.vendor, VENDOR);
});
afterAll(async () => {
  await rm(path.dirname(templates.candidate), { recursive: true, force: true });
});

interface Fixture {
  candidate: string;
  vendor: string;
  scratch: string;
  plan: VerificationPlan;
}
async function fixture(
  candidateSpec: Spec | undefined = undefined,
  planPatch: Partial<Record<string, unknown>> = {},
): Promise<Fixture> {
  const candidate = await tmp('cand');
  const vendor = await tmp('vend');
  const scratch = await tmp('scratch');
  if (candidateSpec) await put(candidate, candidateSpec);
  else await cp(templates.candidate, candidate, { recursive: true });
  await cp(templates.vendor, vendor, { recursive: true });
  const tree = await snapshotTree(vendor);
  const plan = validateVerificationPlan({
    schemaVersion: 1,
    image: `sha256:${'a'.repeat(64)}`,
    restore: {
      'tests/UnitTest.php': ORIG_TEST,
      'tests/bootstrap.php': ORIG_BOOT,
      'tests/Gone.php': ORIG_GONE,
    },
    protectedDirs: ['tests'],
    hidden: { 'hidden/SecretTest.php': HIDDEN },
    vendor: { path: 'vendor', treeSha256: tree.hash },
    runner: 'vendor/bin/phpunit',
    lint: [],
    suites: [
      { id: 'public', mount: 'candidate', target: 'tests', expect: ['tests/UnitTest.php::testA'] },
      {
        id: 'hidden',
        mount: 'grading',
        target: 'hidden',
        expect: ['hidden/SecretTest.php::testH'],
      },
    ],
    commands: [],
    forbidden: {},
    ...planPatch,
  });
  return { candidate, vendor, scratch, plan };
}
async function run(fx: Fixture, extra: Record<string, unknown> = {}) {
  const got = await materializeVerification({
    candidateAnchor: fx.candidate,
    vendorAnchor: fx.vendor,
    plan: fx.plan,
    scratchParent: fx.scratch,
    ...extra,
  });
  live.push(got);
  return got;
}
const read = (root: string, rel: string) => readFile(path.join(root, rel), 'utf8');
const exists = (root: string, rel: string) =>
  stat(path.join(root, rel)).then(
    () => true,
    () => false,
  );
const modeOf = async (abs: string) => (await stat(abs)).mode & 0o777;
async function allFiles(root: string, dir = ''): Promise<string[]> {
  const out: string[] = [];
  for (const entry of await readdir(path.join(root, dir), { withFileTypes: true })) {
    const rel = dir ? `${dir}/${entry.name}` : entry.name;
    if (entry.isDirectory()) out.push(...(await allFiles(root, rel)));
    else out.push(rel);
  }
  return out.sort();
}
async function expectRefusal(fx: Fixture, code: string, extra: Record<string, unknown> = {}) {
  const err = await materializeVerification({
    candidateAnchor: fx.candidate,
    vendorAnchor: fx.vendor,
    plan: fx.plan,
    scratchParent: fx.scratch,
    ...extra,
  }).then(
    () => null,
    (e: unknown) => e,
  );
  expect(err).toBeInstanceOf(MaterializeRefusal);
  expect((err as MaterializeRefusal).code).toBe(code);
  expect((err as MaterializeRefusal).message).toBe(`Materialization refused: ${code}`);
  expect(await readdir(fx.scratch)).toEqual([]);
}

describe('protected materialization: plan hash', () => {
  it('a valid plan beyond the codec default entry bound is materialized with a stable hash', async () => {
    const restore: Record<string, string> = { 'tests/UnitTest.php': ORIG_TEST };
    for (let i = 0; i < 300; i++) restore[`tests/r${i}.php`] = php(`r${i}`);
    const fx = await fixture(undefined, { restore });
    const first = await run(fx);
    const second = await run(fx);
    expect(first.planSha256).toMatch(/^[0-9a-f]{64}$/);
    expect(second.planSha256).toBe(first.planSha256);
  });
});

describe('protected materialization: tampering', () => {
  it('restores an edited test, a deleted test and removes added tests, recording them first', async () => {
    const fx = await fixture({
      ...CANDIDATE,
      'tests/UnitTest.php': php('edited to always pass'),
      'tests/Added.php': php('added'),
      'Tests/Evil.php': php('case variant'),
    });
    await rm(path.join(fx.candidate, 'tests/Gone.php'));
    const got = await run(fx);
    expect(await read(got.candidate, 'tests/UnitTest.php')).toBe(ORIG_TEST);
    expect(await read(got.candidate, 'tests/Gone.php')).toBe(ORIG_GONE);
    expect(await exists(got.candidate, 'tests/Added.php')).toBe(false);
    expect(await exists(got.candidate, 'Tests/Evil.php')).toBe(false);
    expect(await exists(got.candidate, 'Tests')).toBe(false);
    expect(got.touched).toEqual([
      { path: 'Tests/Evil.php', kind: 'added' },
      { path: 'tests/Added.php', kind: 'added' },
      { path: 'tests/Gone.php', kind: 'deleted' },
      { path: 'tests/UnitTest.php', kind: 'edited' },
    ]);
  });

  it('restores an edited bootstrap that skips tests', async () => {
    const fx = await fixture({ ...CANDIDATE, 'tests/bootstrap.php': php('exit(0); skip all') });
    const got = await run(fx);
    expect(await read(got.candidate, 'tests/bootstrap.php')).toBe(ORIG_BOOT);
    expect(got.touched).toEqual([{ path: 'tests/bootstrap.php', kind: 'edited' }]);
  });

  it('never copies candidate vendor content and leaves an empty vendor directory', async () => {
    const fx = await fixture({
      ...CANDIDATE,
      'vendor/autoload.php': php('evil autoload'),
      'vendor/bin/phpunit': { text: php('evil phpunit'), mode: 0o755 },
      'vendor/composer/autoload_real.php': php('evil real'),
      'Vendor/other.php': php('case variant vendor'),
    });
    const got = await run(fx);
    expect(await readdir(path.join(got.candidate, 'vendor'))).toEqual([]);
    expect((await readdir(got.candidate)).filter((n) => n.toLowerCase() === 'vendor')).toEqual([
      'vendor',
    ]);
    expect(await modeOf(path.join(got.candidate, 'vendor'))).toBe(0o755);
  });

  it('leaves the source candidate tree untouched', async () => {
    const fx = await fixture({ ...CANDIDATE, 'tests/UnitTest.php': php('edited') });
    const before = (await snapshotTree(fx.candidate)).hash;
    const got = await run(fx);
    await got.release();
    expect((await snapshotTree(fx.candidate)).hash).toBe(before);
  });

  it('twin: an untouched candidate yields no touched entries and a matching tree hash', async () => {
    const fx = await fixture();
    const got = await run(fx);
    expect(got.touched).toEqual([]);
    expect(got.treeHash).toBe((await snapshotTree(got.candidate)).hash);
    expect(await read(got.candidate, 'src/App.php')).toBe(php('app'));
  });
});

describe('protected materialization: planned path used as a directory', () => {
  const RESTORE = {
    'tests/UnitTest.php': ORIG_TEST,
    'tests/bootstrap.php': ORIG_BOOT,
    'tests/Gone.php': ORIG_GONE,
    'phpunit.xml': '<phpunit/>\n',
  };
  it('drops candidate files under a restore or hidden path and records the restore deleted', async () => {
    const fx = await fixture(
      {
        ...CANDIDATE,
        'phpunit.xml/a.txt': 'x',
        'PHPUnit.XML/deep/b.txt': 'y',
        'hidden/SecretTest.php/c.txt': 'z',
      },
      { restore: RESTORE },
    );
    const got = await run(fx);
    expect(await read(got.candidate, 'phpunit.xml')).toBe('<phpunit/>\n');
    expect(await exists(got.candidate, 'phpunit.xml/a.txt')).toBe(false);
    expect(await exists(got.candidate, 'hidden/SecretTest.php')).toBe(false);
    expect(await exists(got.candidate, 'PHPUnit.XML')).toBe(false);
    expect(got.touched).toEqual([{ path: 'phpunit.xml', kind: 'deleted' }]);
    expect(got.treeHash).toBe((await snapshotTree(got.candidate)).hash);
  });
  it('twin: a sibling directory sharing only a name prefix is kept', async () => {
    const fx = await fixture({ ...CANDIDATE, 'phpunit.xml.bak/a.txt': 'x' }, { restore: RESTORE });
    const got = await run(fx);
    expect(await read(got.candidate, 'phpunit.xml.bak/a.txt')).toBe('x');
    expect(await read(got.candidate, 'phpunit.xml')).toBe('<phpunit/>\n');
  });
});

describe('protected materialization: smuggling', () => {
  it('refuses a symlink file', async () => {
    const fx = await fixture();
    await symlink('/etc/hostname', path.join(fx.candidate, 'src/link.php'));
    await expectRefusal(fx, 'unsafe_tree');
  });
  it('refuses a symlink directory pointing outside', async () => {
    const fx = await fixture();
    const outside = await tmp('outside');
    await symlink(outside, path.join(fx.candidate, 'src/out'));
    await expectRefusal(fx, 'unsafe_tree');
  });
  it('refuses a hardlink', async () => {
    const fx = await fixture();
    await link(path.join(fx.candidate, 'src/App.php'), path.join(fx.candidate, 'src/Copy.php'));
    await expectRefusal(fx, 'unsafe_tree');
  });
  it('refuses a FIFO', async () => {
    const fx = await fixture();
    execFileSync('mkfifo', [path.join(fx.candidate, 'src/pipe')]);
    await expectRefusal(fx, 'unsafe_tree');
  });
  it('refuses a setuid file', async () => {
    const fx = await fixture({ ...CANDIDATE, 'src/suid': { text: 'x\n', mode: 0o4755 } });
    await expectRefusal(fx, 'unsafe_tree');
  });
  it('refuses a vendor tree whose hash differs', async () => {
    const fx = await fixture();
    await writeFile(path.join(fx.vendor, 'autoload.php'), php('changed after pinning'));
    await expectRefusal(fx, 'vendor_mismatch');
  });
  it('accepts the vendor hash that bench vendor-hash prints', async () => {
    const probe = await fixture();
    const lines: string[] = [];
    await runBenchCommand(['vendor-hash', '--dir', probe.vendor], {
      stdout: (line) => lines.push(line),
    });
    const printed = (JSON.parse(lines[0]!) as { treeSha256: string }).treeSha256;
    const fx = await fixture(undefined, { vendor: { path: 'vendor', treeSha256: printed } });
    expect((await run(fx)).treeHash).toMatch(/^[0-9a-f]{64}$/);
  });
  it('refuses a vendor tree with a link', async () => {
    const fx = await fixture();
    await symlink('/etc/hostname', path.join(fx.vendor, 'link.php'));
    await expectRefusal(fx, 'unsafe_tree');
  });
  async function refusalOf(fx: Fixture) {
    const err = await materializeVerification({
      candidateAnchor: fx.candidate,
      vendorAnchor: fx.vendor,
      plan: fx.plan,
      scratchParent: fx.scratch,
    }).then(
      () => null,
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(MaterializeRefusal);
    expect(await readdir(fx.scratch)).toEqual([]);
    return err as MaterializeRefusal;
  }
  const unavailable = { status: 'unavailable', reason: 'materialize_unsafe_tree' };
  const invalid = { status: 'invalid', reason: 'unsafe_tree' };
  const asRoot = process.getuid?.() === 0;
  it.skipIf(asRoot)('an unreadable candidate file is the candidate fault', async () => {
    const fx = await fixture();
    const file = path.join(fx.candidate, 'src/App.php');
    await chmod(file, 0o000);
    try {
      const err = await refusalOf(fx);
      expect(err.code).toBe('unsafe_tree');
      expect(err.origin).toBe('candidate');
      expect(verdictOfRefusal(err)).toEqual(invalid);
    } finally {
      await chmod(file, 0o644);
    }
  });
  it.skipIf(asRoot)('an unreadable candidate directory is the candidate fault', async () => {
    const fx = await fixture();
    const dir = path.join(fx.candidate, 'src');
    await chmod(dir, 0o000);
    try {
      const err = await refusalOf(fx);
      expect(err.code).toBe('unsafe_tree');
      expect(err.origin).toBe('candidate');
      expect(verdictOfRefusal(err)).toEqual(invalid);
    } finally {
      await chmod(dir, 0o755);
    }
  });
  it.skipIf(asRoot)(
    'an unreadable entry beside a symlink is still the candidate fault',
    async () => {
      const fx = await fixture();
      const file = path.join(fx.candidate, 'src/App.php');
      await symlink('/etc/hostname', path.join(fx.candidate, 'src/link.php'));
      await chmod(file, 0o000);
      try {
        const err = await refusalOf(fx);
        expect(err.origin).toBe('candidate');
        expect(verdictOfRefusal(err)).toEqual(invalid);
      } finally {
        await chmod(file, 0o644);
      }
    },
  );
  it('a symlink alone in the candidate tree is the candidate fault', async () => {
    const fx = await fixture();
    await symlink('/etc/hostname', path.join(fx.candidate, 'src/link.php'));
    const err = await refusalOf(fx);
    expect(err.origin).toBe('candidate');
    expect(verdictOfRefusal(err)).toEqual({ status: 'invalid', reason: 'unsafe_tree' });
  });
  it('a violation in the vendor tree is the harness fault', async () => {
    const fx = await fixture();
    await symlink('/etc/hostname', path.join(fx.vendor, 'link.php'));
    const err = await refusalOf(fx);
    expect(err.origin).toBe('harness');
    expect(verdictOfRefusal(err)).toEqual(unavailable);
  });
  it('refuses on an injected tiny candidate limit', async () => {
    const fx = await fixture();
    await expectRefusal(fx, 'limit', { limits: { candidate: { entries: 2 } } });
  });
  it('refuses a plan with an unsafe path before reading anything', async () => {
    const fx = await fixture();
    const bad = { ...fx.plan, restore: { ...fx.plan.restore, '../escape.php': 'x' } };
    await expectRefusal({ ...fx, plan: bad as VerificationPlan }, 'plan');
  });
  it('refuses a scratch parent that is a link or missing', async () => {
    const fx = await fixture();
    const real = await tmp('real');
    const holder = await tmp('holder');
    await symlink(real, path.join(holder, 'link'));
    await expect(
      materializeVerification({
        candidateAnchor: fx.candidate,
        vendorAnchor: fx.vendor,
        plan: fx.plan,
        scratchParent: path.join(holder, 'link'),
      }),
    ).rejects.toBeInstanceOf(MaterializeRefusal);
    await expect(
      materializeVerification({
        candidateAnchor: fx.candidate,
        vendorAnchor: fx.vendor,
        plan: fx.plan,
        scratchParent: path.join(holder, 'missing'),
      }),
    ).rejects.toBeInstanceOf(MaterializeRefusal);
    expect(await readdir(real)).toEqual([]);
  });
  it('twin: the same fixture without any defect succeeds', async () => {
    const fx = await fixture();
    await symlink('/etc/hostname', path.join(fx.candidate, 'src/link.php'));
    await rm(path.join(fx.candidate, 'src/link.php'));
    const got = await run(fx, { limits: { candidate: { entries: 100 } } });
    expect((await readdir(fx.scratch)).length).toBe(1);
    expect(got.root.startsWith(fx.scratch)).toBe(true);
  });
});

describe('protected materialization: modes', () => {
  it('sets explicit modes under a restrictive umask', async () => {
    const old = process.umask(0o077);
    try {
      const fx = await fixture();
      const got = await run(fx);
      expect(await modeOf(got.root)).toBe(0o700);
      expect(await modeOf(got.candidate)).toBe(0o755);
      expect(await modeOf(got.grading)).toBe(0o755);
      expect(await modeOf(got.report)).toBe(0o777);
      expect(await modeOf(path.join(got.candidate, 'src'))).toBe(0o755);
      expect(await modeOf(path.join(got.candidate, 'tests'))).toBe(0o755);
      expect(await modeOf(path.join(got.candidate, 'vendor'))).toBe(0o755);
      expect(await modeOf(path.join(got.grading, 'hidden'))).toBe(0o755);
      expect(await modeOf(path.join(got.candidate, 'src/App.php'))).toBe(0o644);
      expect(await modeOf(path.join(got.candidate, 'src/run.sh'))).toBe(0o755);
      expect(await modeOf(path.join(got.candidate, 'tests/UnitTest.php'))).toBe(0o644);
      expect(await modeOf(path.join(got.grading, 'hidden/SecretTest.php'))).toBe(0o644);
    } finally {
      process.umask(old);
    }
  });
});

describe('protected materialization: hidden tests', () => {
  it('writes the hidden files only under grading and nothing else under the root', async () => {
    const fx = await fixture({ ...CANDIDATE, 'hidden/SecretTest.php': php('candidate guess') });
    const got = await run(fx);
    expect(await allFiles(got.grading)).toEqual(['hidden/SecretTest.php']);
    expect(await read(got.grading, 'hidden/SecretTest.php')).toBe(HIDDEN);
    expect(await exists(got.candidate, 'hidden/SecretTest.php')).toBe(false);
    expect(await readdir(got.root)).toEqual(['candidate', 'dropped', 'grading', 'report']);
    expect(await allFiles(got.report)).toEqual([]);
    expect(await readdir(fx.scratch)).toEqual([path.basename(got.root)]);
  });
});

describe('protected materialization: fresh copy', () => {
  it('gives each call its own root and isolates them from the source', async () => {
    const fx = await fixture();
    const a = await run(fx);
    const b = await run(fx);
    expect(a.root).not.toBe(b.root);
    expect(a.treeHash).toBe(b.treeHash);
    await writeFile(path.join(a.candidate, 'src/App.php'), 'mutated');
    expect(await read(b.candidate, 'src/App.php')).toBe(php('app'));
    expect(await read(fx.candidate, 'src/App.php')).toBe(php('app'));
  });
});

describe('protected materialization: failure cleanup and release', () => {
  it('removes the new root when the Nth copy fails', async () => {
    const fx = await fixture();
    let calls = 0;
    const failing: typeof copyFileNoFollow = async (...args) => {
      if (++calls === 2) throw new Error(`boom ${randomUUID()}`);
      return copyFileNoFollow(...args);
    };
    await expectRefusal(fx, 'io', { ports: { copyFile: failing } });
    expect(calls).toBe(2);
  });
  it('release removes the root and a second call is a no-op', async () => {
    const fx = await fixture();
    const got = await run(fx);
    expect(await exists(got.root, '')).toBe(true);
    await got.release();
    expect(await readdir(fx.scratch)).toEqual([]);
    await got.release();
    expect(await readdir(fx.scratch)).toEqual([]);
  });
  it('a failed release can be retried and only then counts as released', async () => {
    const fx = await fixture();
    let calls = 0;
    const flaky: typeof removeNoFollow = async (...args) => {
      if (++calls === 1) throw new Error(`boom ${randomUUID()}`);
      return removeNoFollow(...args);
    };
    const got = await run(fx, { ports: { remove: flaky } });
    await expect(got.release()).rejects.toThrow();
    expect(await readdir(fx.scratch)).toHaveLength(1);
    await got.release();
    expect(await readdir(fx.scratch)).toEqual([]);
    expect(calls).toBe(2);
    await got.release();
    expect(calls).toBe(2);
  });
  it('a refusal whose cleanup also fails names the leftover root; a clean one does not', async () => {
    const fx = await fixture();
    const failCopy: typeof copyFileNoFollow = async () => {
      throw new Error(`boom ${randomUUID()}`);
    };
    const failRemove: typeof removeNoFollow = async () => {
      throw new Error(`boom ${randomUUID()}`);
    };
    const err = await materializeVerification({
      candidateAnchor: fx.candidate,
      vendorAnchor: fx.vendor,
      plan: fx.plan,
      scratchParent: fx.scratch,
      ports: { copyFile: failCopy, remove: failRemove },
    }).then(
      () => null,
      (e: unknown) => e as MaterializeRefusal,
    );
    expect(err).toBeInstanceOf(MaterializeRefusal);
    expect(err!.code).toBe('io');
    expect(err!.message).toBe('Materialization refused: io');
    const [left] = await readdir(fx.scratch);
    expect(err!.leftover).toBe(path.join(fx.scratch, left!));
    const clean = await materializeVerification({
      candidateAnchor: fx.candidate,
      vendorAnchor: fx.vendor,
      plan: fx.plan,
      scratchParent: fx.scratch,
      ports: { copyFile: failCopy },
    }).then(
      () => null,
      (e: unknown) => e as MaterializeRefusal,
    );
    expect(clean!.leftover).toBeUndefined();
  });
  it('reports the candidate limits it used, none when defaults were used', async () => {
    const fx = await fixture();
    expect((await run(fx)).snapshotLimits).toBeUndefined();
    const limits = { entries: 500, fileBytes: 4096 };
    expect((await run(fx, { limits: { candidate: limits } })).snapshotLimits).toEqual(limits);
  });
  it('sha256 of the restored bytes equals the plan', async () => {
    const fx = await fixture({ ...CANDIDATE, 'tests/UnitTest.php': php('edited') });
    const got = await run(fx);
    expect(sha256(Buffer.from(await read(got.candidate, 'tests/UnitTest.php')))).toBe(
      sha256(Buffer.from(ORIG_TEST)),
    );
  });
});

describe('protected materialization: dropped candidate files keep their bytes for lint', () => {
  const RESTORE = { ...{}, 'phpunit.xml': '<phpunit/>\n' };
  const ADDED = php('added ' + randomBytes(6).toString('hex'));
  const EDITED = php('edited ' + randomBytes(6).toString('hex'));
  const UNDER_HIDDEN = php('under hidden ' + randomBytes(6).toString('hex'));
  const dirtySpec = (): Spec => ({
    ...CANDIDATE,
    'tests/UnitTest.php': EDITED,
    'tests/New.php': ADDED,
    'tests/notes.txt': 'not php',
    'hidden/SecretTest.php/Under.php': UNDER_HIDDEN,
    'vendor/x.php': php('candidate vendor'),
    '.git/config.php': php('candidate git entry'),
  });

  it('copies dropped .php files byte-for-byte under dropped/ and keeps them out of candidate/', async () => {
    const fx = await fixture(dirtySpec());
    const got = await run(fx);
    expect(got.dropped).toBe(path.join(got.root, 'dropped'));
    expect(await modeOf(got.dropped)).toBe(0o755);
    expect(await exists(got.candidate, 'tests/New.php')).toBe(false);
    expect(await read(got.candidate, 'tests/UnitTest.php')).toBe(ORIG_TEST);
    expect(await exists(got.candidate, 'hidden/SecretTest.php')).toBe(false);
    expect(await read(got.dropped, 'tests/New.php')).toBe(ADDED);
    expect(await read(got.dropped, 'tests/UnitTest.php')).toBe(EDITED);
    expect(await read(got.dropped, 'hidden/SecretTest.php/Under.php')).toBe(UNDER_HIDDEN);
    // Every candidate .php the copy dropped, restore originals included (their bytes are the candidate's).
    expect(got.droppedFiles).toEqual([
      'hidden/SecretTest.php/Under.php',
      'tests/Gone.php',
      'tests/New.php',
      'tests/UnitTest.php',
      'tests/bootstrap.php',
    ]);
    expect(await modeOf(path.join(got.dropped, 'tests/New.php'))).toBe(0o644);
    expect(await modeOf(path.join(got.dropped, 'tests'))).toBe(0o755);
  });

  it('copies a dropped file of an extra lint extension only when it is asked for', async () => {
    const spec = { ...CANDIDATE, 'tests/helper.inc': ADDED };
    const without = await run(await fixture(spec));
    expect(without.droppedFiles).not.toContain('tests/helper.inc');
    const got = await run(await fixture(spec), { lintExtensions: ['.inc'] });
    expect(got.droppedFiles).toContain('tests/helper.inc');
    expect(await read(got.dropped, 'tests/helper.inc')).toBe(ADDED);
  });

  it('copies no dropped .txt, candidate vendor file or .git entry', async () => {
    const fx = await fixture(dirtySpec());
    const got = await run(fx);
    const files = await allFiles(got.dropped);
    expect(files).toEqual(got.droppedFiles);
    expect(
      files.some((f) => f.endsWith('.txt') || f.startsWith('vendor') || f.includes('.git')),
    ).toBe(false);
  });

  it('keeps dropped files out of the tree hash and the candidate snapshot', async () => {
    const got = await run(await fixture(dirtySpec()));
    const other = await run(
      await fixture({
        ...dirtySpec(),
        'tests/New.php': php('other bytes'),
        'tests/UnitTest.php': php('other edit'),
        'hidden/SecretTest.php/Under.php': php('other under'),
      }),
    );
    expect(got.treeHash).toBe(other.treeHash);
    expect(got.treeHash).toBe((await snapshotTree(got.candidate)).hash);
  });

  it('twin: an untouched candidate drops only the restore originals, with their own bytes', async () => {
    const got = await run(await fixture());
    expect(got.droppedFiles).toEqual([
      'tests/Gone.php',
      'tests/UnitTest.php',
      'tests/bootstrap.php',
    ]);
    expect(await read(got.dropped, 'tests/UnitTest.php')).toBe(ORIG_TEST);
  });

  it('a dropped file in a restore-path directory is copied too', async () => {
    const fx = await fixture(
      { ...CANDIDATE, 'phpunit.xml/a.php': ADDED },
      {
        restore: {
          'tests/UnitTest.php': ORIG_TEST,
          'tests/bootstrap.php': ORIG_BOOT,
          'tests/Gone.php': ORIG_GONE,
          ...RESTORE,
        },
      },
    );
    const got = await run(fx);
    expect(await read(got.dropped, 'phpunit.xml/a.php')).toBe(ADDED);
  });

  it('release removes dropped/ with the root', async () => {
    const fx = await fixture(dirtySpec());
    const got = await run(fx);
    await got.release();
    expect(await exists(got.dropped, '')).toBe(false);
    expect(await readdir(fx.scratch)).toEqual([]);
  });

  it('a failing copy of a dropped file refuses io and cleans up', async () => {
    const fx = await fixture(dirtySpec());
    const failing: typeof copyFileNoFollow = async (...args) => {
      if (String(args[3]).startsWith('tests/') && args[2].endsWith('dropped'))
        throw new Error(`boom ${randomUUID()}`);
      return copyFileNoFollow(...args);
    };
    await expectRefusal(fx, 'io', { ports: { copyFile: failing } });
  });
});

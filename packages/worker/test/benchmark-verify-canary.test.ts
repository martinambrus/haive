import { randomUUID } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { lstat, mkdir, readdir, readFile, stat, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { INSTALL_LABEL } from '@haive/shared/naming';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  loadVerificationSource,
  type VerificationInvalidDetail,
} from '../src/benchmark/verification-source.js';
import { materializeVerification, snapshotVendor } from '../src/benchmark/protected-materialize.js';
import { VERIFY_ROLE, runProtectedVerification } from '../src/benchmark/protected-verify.js';
import { ResourceJournal, resolveIdentity } from '../src/benchmark/resource-owner.js';
import { validateVerificationPlan } from '../src/benchmark/verify-plan.js';
import {
  IMPLEMENT_UNIT,
  TRIAGE_UNIT,
  captureWrites,
  cleanAuthoring,
  findMarks,
  hashTree,
  readPackAt,
  type BenchRun,
} from './support/benchmark-authoring-kit.js';
import {
  BENCHMARK_LABEL,
  CANARY_USAGE,
  LIVE_INSTALL,
  canaryWorld,
  cleanCanary,
  expectedIds,
  type CanaryOptions,
  type CanaryWorld,
} from './support/benchmark-canary-world.js';

// The logger is created at module load, so only a mock that exists before the imports sees every call.
const rec = vi.hoisted(() => {
  const calls: string[] = [];
  const text = (args: unknown[]) =>
    args
      .map((arg) => {
        try {
          return arg instanceof Error ? `${arg.name}: ${arg.message}` : JSON.stringify(arg);
        } catch {
          return String(arg);
        }
      })
      .join(' ');
  const make = (): Record<string, unknown> => {
    const log: Record<string, unknown> = { level: 'info', child: () => make() };
    for (const level of ['trace', 'debug', 'info', 'warn', 'error', 'fatal'])
      log[level] = (...args: unknown[]) => void calls.push(text(args));
    return log;
  };
  return { calls, logger: make() };
});
vi.mock('@haive/shared', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  logger: rec.logger,
}));
vi.mock('@haive/shared/logger', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  logger: rec.logger,
}));

// A verdict the supervisor returned, rewritten by a test: the exit code must not lean on the supervisor's own coupling.
const tamper = vi.hoisted(() => ({ fn: null as null | ((verdict: any) => any) }));
vi.mock('../src/benchmark/protected-verify.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../src/benchmark/protected-verify.js')>();
  return {
    ...real,
    runProtectedVerification: async (...args: Parameters<typeof real.runProtectedVerification>) => {
      const verdict = await real.runProtectedVerification(...args);
      return tamper.fn ? tamper.fn(verdict) : verdict;
    },
  };
});

afterEach(() => {
  tamper.fn = null;
  cleanCanary();
  cleanAuthoring();
});

// ---------------------------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------------------------

const refusedLine = (code: string, detail?: VerificationInvalidDetail) =>
  JSON.stringify({ result: 'refused', code, detail });
const KEYS = ['result', 'ok', 'canary', 'candidate', 'cleanup'].sort();

/** What the plan implies: the number of tests, and the number of invocations a lane runs. */
const sizes = (w: CanaryWorld) => ({
  tests: expectedIds(w.plan).length,
  invocations: w.plan.suites.length + w.plan.lint.length + w.plan.commands.length,
  lint: w.plan.lint.length as number,
  commands: w.plan.commands.length as number,
});

/** Asserts the one-line verdict shape and returns the parsed line. */
function reportLine(got: BenchRun, code: number): Record<string, any> {
  expect(got.err).toEqual([]);
  expect(got.raw).toHaveLength(1);
  expect(got.code).toBe(code);
  const line = got.lines[0]!;
  expect(line.result).toBe('canary');
  return line;
}

async function expectRefused(
  w: CanaryWorld,
  got: BenchRun,
  code: string,
  detail?: VerificationInvalidDetail,
): Promise<void> {
  expect(got.code).toBe(3);
  expect(got.raw).toEqual([refusedLine(code, detail)]);
  expect(got.err).toEqual([]);
  expect(w.restoreCalls).toEqual([]);
  expect(w.dockerRuns()).toEqual([]);
  expect(await readdir(w.scratchRoot)).toEqual([]);
}

/** Every status found next to `id` in a parsed detail document. */
function statusesOf(doc: unknown, id: string): string[] {
  const found: string[] = [];
  const walk = (node: unknown): void => {
    if (Array.isArray(node)) return node.forEach(walk);
    if (node === null || typeof node !== 'object') return;
    const values = Object.values(node as Record<string, unknown>);
    if (values.includes(id))
      for (const value of values) if (typeof value === 'string' && value !== id) found.push(value);
    values.forEach(walk);
  };
  walk(doc);
  return found;
}

// ---------------------------------------------------------------------------------------------
// World self-tests (green before the tool exists): the world drives the real supervisor the way
// the tool is meant to, so what the controls expect is what the supervisor produces.
// ---------------------------------------------------------------------------------------------

/** Restores twice, overlays one, materializes both and runs the plan once, as the tool must. */
async function driveLikeTheTool(w: CanaryWorld) {
  const parent = path.join(w.scratchRoot, `.verify-canary-${randomUUID().replace(/-/g, '')}`);
  await mkdir(parent);
  const plan = validateVerificationPlan(w.plan);
  const restore = async (overlay: boolean) => {
    const got = await w.deps.authoring!.restoreBase!(w.pack, IMPLEMENT_UNIT, parent);
    if (overlay)
      for (const [rel, text] of Object.entries(w.section.reference!.overlay)) {
        await mkdir(path.dirname(path.join(got.anchor, rel)), { recursive: true });
        await writeFile(path.join(got.anchor, rel), text);
      }
    return got;
  };
  const base = await restore(false);
  const ref = await restore(true);
  const mat = (anchor: string, dir: string) =>
    materializeVerification({
      candidateAnchor: anchor,
      vendorAnchor: w.vendorDir,
      plan,
      scratchParent: dir,
    });
  const candidate = await mat(base.anchor, parent);
  const reference = await mat(ref.anchor, parent);
  const journal = new ResourceJournal(
    resolveIdentity(
      { owner: 'verify-canary', experiment: randomUUID(), observation: randomUUID() },
      LIVE_INSTALL,
    ),
  );
  const docker = await w.deps.authoring!.docker!();
  const run = await runProtectedVerification({
    materialized: candidate,
    reference,
    vendorAnchor: w.vendorDir,
    plan,
    actualFiles: [],
    reportedFiles: [],
    docker,
    journal,
  });
  await candidate.release();
  await reference.release();
  await base.release();
  await ref.release();
  return run;
}

describe('canary world', () => {
  it('T871-B4: refuses a runtime vendor mismatch before Docker access', async () => {
    const w = await canaryWorld({ runtimeVendorMismatch: true });
    await expectRefused(w, await w.run(), 'verification_runtime_vendor_mismatch');
    expect(w.fake.calls).toEqual([]);
  });

  it.each(['lint', 'command'] as const)(
    'T871-B2: refuses a reference whose planned %s exits non-zero',
    async (kind) => {
      const w = await canaryWorld();
      const at = w.plan.suites.length + (kind === 'command' ? w.plan.lint.length : 0);
      w.fake.canary[at] = { exit: 1 };
      const line = reportLine(await w.run(), 3);
      expect(line.ok).toBe(false);
      expect(line.canary).toMatchObject({
        status: 'failed',
        reason: kind === 'lint' ? 'lint_not_passed' : 'commands_not_passed',
      });
      expect(w.fake.table.size).toBe(0);
      expect(await readdir(w.scratchRoot)).toEqual([]);
    },
  );

  it('builds a pack the loader reads, with the plan, hidden files, image and vendor pinned', async () => {
    const w = await canaryWorld();
    const read = await readPackAt(w.packDir);
    const source = loadVerificationSource(read);
    expect(source.plan.vendor.treeSha256).toBe((await snapshotVendor(w.vendorDir)).hash);
    expect(source.reference).toEqual({ overlay: { 'src/Fix.php': expect.any(String) } });
    expect(read.manifest.inputs.fixtures.map((f) => [f.unitId, f.applyMode])).toEqual([
      [IMPLEMENT_UNIT, 'isolated-once'],
      [TRIAGE_UNIT, 'none'],
    ]);
    expect(w.vendorParent).toBe(path.dirname(w.vendorDir));
    expect(await readdir(w.vendorParent)).toEqual(['vendor']);
    expect(await readdir(w.scratchRoot)).toEqual([]);
    expect(w.argv.slice(0, 1)).toEqual(['verify-canary']);
    expect(sizes(w)).toEqual({ tests: 3, invocations: 4, lint: 1, commands: 1 });
  });

  it('marks every free-text field of a marked section and keeps the pack loadable', async () => {
    const w = await canaryWorld({ marked: true });
    const source = loadVerificationSource(await readPackAt(w.packDir));
    expect(source.plan.vendor.treeSha256).toBe((await snapshotVendor(w.vendorDir)).hash);
    expect(findMarks(JSON.stringify(w.section)).length).toBeGreaterThan(10);
    expect(findMarks(Object.keys(source.reference!.overlay).join(''))).not.toEqual([]);
  });

  it('pack variants fail the loader as the refusal codes expect', async () => {
    const code = async (opts: CanaryOptions): Promise<string> => {
      const w = await canaryWorld(opts);
      try {
        loadVerificationSource(await readPackAt(w.packDir));
        return 'loaded';
      } catch (error) {
        return (error as { code: string }).code;
      }
    };
    expect(await code({})).toBe('loaded');
    expect(await code({ section: 'missing' })).toBe('verification_missing');
    expect(await code({ section: 'invalid' })).toBe('verification_invalid');
    expect(await code({ imageMismatch: true })).toBe('verification_image_mismatch');
    expect(await code({ hiddenMismatch: true })).toBe('verification_hidden_mismatch');
    expect(await code({ overlay: null })).toBe('loaded');
    const w = await canaryWorld({ applyMode: { [IMPLEMENT_UNIT]: 'none' } });
    expect((await readPackAt(w.packDir)).manifest.inputs.fixtures.map((f) => f.applyMode)).toEqual([
      'none',
      'none',
    ]);
  });

  it('runs the real supervisor: reference passes, the base passes some and fails some', async () => {
    const w = await canaryWorld();
    const run = await driveLikeTheTool(w);
    const n = sizes(w);
    expect(run.status).toBe('ok');
    if (run.status !== 'ok') return;
    expect(run.evidence.canary).toMatchObject({
      status: 'passed',
      reason: null,
      cleanup: 'verified',
    });
    expect(run.evidence.canary!.invocations).toHaveLength(n.invocations);
    const statuses = run.recorded.tests.map((t) => t.status);
    expect(statuses.filter((s) => s === 'passed')).toHaveLength(n.tests - 1);
    expect(statuses.filter((s) => s === 'failed')).toHaveLength(1);
    expect(run.recorded.lint.map((l) => l.status)).toEqual(['passed']);
    expect(run.recorded.commands.map((c) => c.status)).toEqual(['failed']);
    expect(run.evidence.cleanup).toBe('verified');
    expect(w.fake.lanes).toEqual([
      'canary',
      'canary',
      'canary',
      'canary',
      'candidate',
      'candidate',
      'candidate',
      'candidate',
    ]);
    expect(w.created).toHaveLength(8);
    expect(w.created.map((c) => c.id).sort()).toEqual(w.removedIds().sort());
    expect(w.fake.table.size).toBe(0);
    expect(w.restoreCalls.every((c) => c.released)).toBe(true);
    expect(await readdir(w.scratchRoot).then((l) => l.length)).toBe(1);
  });

  it.each([
    ['one reference test fails', { reference: 'one-fails' }, 'failed', 'tests_not_passed'],
    ['no reference report', { reference: 'no-report' }, 'unavailable', 'no_result'],
  ] as const)('%s: canary %s', async (_name, opts, status, reason) => {
    const run = await driveLikeTheTool(await canaryWorld(opts));
    expect(run.evidence.canary).toMatchObject({ status, reason });
  });

  it('base lane variants: all pass, crash after a passing canary', async () => {
    const all = await driveLikeTheTool(await canaryWorld({ base: 'all' }));
    expect(all.status === 'ok' && all.recorded.tests.every((t) => t.status === 'passed')).toBe(
      true,
    );
    const crash = await driveLikeTheTool(await canaryWorld({ base: 'crash' }));
    expect(crash.evidence.canary!.status).toBe('passed');
    expect(crash.status).toBe('ok');
    if (crash.status !== 'ok') return;
    expect(crash.recorded.tests.map((t) => t.status)).toEqual(['failed', 'failed', 'failed']);
    expect(crash.candidateFaults).toBeGreaterThan(0);
  });

  it('marked plan: reports follow the plan ids, still a passing canary', async () => {
    const run = await driveLikeTheTool(await canaryWorld({ marked: true }));
    expect(run.status).toBe('ok');
    expect(run.evidence.canary!.status).toBe('passed');
  });

  it('the listing failure leaves cleanup unverified; image inspect answers the id or fails', async () => {
    const w = await canaryWorld({ listingFails: true });
    const run = await driveLikeTheTool(w);
    expect(
      run.evidence.cleanup === 'unverified' || run.evidence.canary?.cleanup === 'unverified',
    ).toBe(true);
    const present = await canaryWorld();
    const port = await present.deps.authoring!.docker!();
    const image = present.plan.image as string;
    const args = ['image', 'inspect', '--format', '{{.Id}}', image];
    expect(await port(args)).toMatchObject({ exitCode: 0, stdout: `${image}\n` });
    const absent = await canaryWorld({ imageAbsent: true });
    expect((await (await absent.deps.authoring!.docker!())(args)).exitCode).not.toBe(0);
    await expect(
      (await canaryWorld({ dockerThrows: true })).deps.authoring!.docker!(),
    ).rejects.toThrow();
  });

  it('records the writes and logger calls it is asked to see', async () => {
    const cap = captureWrites();
    process.stdout.write('MARK_0123456789ab');
    cap.stop();
    expect(findMarks(cap.texts.join(''))).toEqual(['MARK_0123456789ab']);
    (rec.logger.info as (...a: unknown[]) => void)('MARK_0123456789ab');
    expect(findMarks(rec.calls.splice(0).join(''))).toEqual(['MARK_0123456789ab']);
  });
});

// ---------------------------------------------------------------------------------------------
// Controls (red until `bench verify-canary` exists)
// ---------------------------------------------------------------------------------------------

describe('C1 reference passes, base passes some and fails some', () => {
  it('exits 0 with the exact counts the plan and scripts imply', async () => {
    const w = await canaryWorld();
    const n = sizes(w);
    const got = await w.run();
    const line = reportLine(got, 0);
    expect(Object.keys(line).sort()).toEqual(KEYS);
    expect(line).toEqual({
      result: 'canary',
      ok: true,
      canary: { status: 'passed', reason: null, invocations: n.invocations, faulted: 0 },
      candidate: {
        status: 'ok',
        reason: null,
        passesAll: false,
        tests: { expected: n.tests, passed: n.tests - 1, failed: 1 },
        lint: { expected: n.lint, passed: 1, failed: 0 },
        commands: { expected: n.commands, passed: 0, failed: 1 },
      },
      cleanup: 'verified',
    });
    expect('retained' in line).toBe(false);
  });
});

describe('C2 to C5 verdicts', () => {
  it('C2 the reference fails a test: exit 3, canary failed, candidate counts still printed', async () => {
    const w = await canaryWorld({ reference: 'one-fails' });
    const n = sizes(w);
    const line = reportLine(await w.run(), 3);
    expect(line.ok).toBe(false);
    expect(line.canary).toMatchObject({ status: 'failed', reason: 'tests_not_passed' });
    expect(line.candidate.tests).toEqual({ expected: n.tests, passed: n.tests - 1, failed: 1 });
    expect(line.cleanup).toBe('verified');
  });

  it('C3 the reference leaves no report: exit 3, canary unavailable', async () => {
    const w = await canaryWorld({ reference: 'no-report' });
    const line = reportLine(await w.run(), 3);
    expect(line.ok).toBe(false);
    expect(line.canary.status).toBe('unavailable');
    expect(line.canary.reason).toEqual(expect.any(String));
  });

  it('C3b docker cannot start the reference suites: exit 3, canary unavailable, faults counted', async () => {
    const w = await canaryWorld({ reference: 'throws' });
    const line = reportLine(await w.run(), 3);
    expect(line.ok).toBe(false);
    expect(line.canary).toMatchObject({
      status: 'unavailable',
      reason: 'docker_failed',
      faulted: 1,
    });
    expect(line.cleanup).toBe('verified');
  });

  it('C4 the base passes every expected test: exit 3, passesAll', async () => {
    const w = await canaryWorld({ base: 'all' });
    const n = sizes(w);
    const line = reportLine(await w.run(), 3);
    expect(line.ok).toBe(false);
    expect(line.canary).toMatchObject({ status: 'passed', reason: null });
    expect(line.candidate).toMatchObject({
      status: 'ok',
      passesAll: true,
      tests: { expected: n.tests, passed: n.tests, failed: 0 },
    });
  });

  it('C5 the base crashes after a passing canary: exit 0, a failing base', async () => {
    const w = await canaryWorld({ base: 'crash' });
    const n = sizes(w);
    const line = reportLine(await w.run(), 0);
    expect(line.ok).toBe(true);
    expect(line.canary).toMatchObject({ status: 'passed', reason: null });
    expect(line.candidate).toMatchObject({
      status: 'ok',
      passesAll: false,
      tests: { expected: n.tests, passed: 0, failed: n.tests },
    });
  });
});

describe('C6 refusals: exit 3, the exact line, nothing restored, run or created', () => {
  const docker = { HAIVE_INSTALL_ID: LIVE_INSTALL, DOCKER_CONTEXT: 'elsewhere' };
  const REFUSALS: [string, string, CanaryOptions, VerificationInvalidDetail?][] = [
    ['verification_missing', 'no verification section', { section: 'missing' }],
    ['verification_invalid', 'a plan the schema refuses', { section: 'invalid' }, 'invalid_plan'],
    ['verification_image_mismatch', 'runtime image differs', { imageMismatch: true }],
    ['verification_hidden_mismatch', 'hidden files differ', { hiddenMismatch: true }],
    ['unit_unknown', 'unknown unit', { unit: 'nope-a' }],
    ['unit_not_isolated', 'unit applies none', { unit: TRIAGE_UNIT }],
    ['reference_absent', 'section reference null', { overlay: null }],
    ['install_invalid', 'a malformed HAIVE_INSTALL_ID', { env: { HAIVE_INSTALL_ID: 'Bad_Id' } }],
    ['docker_unavailable', 'the seam throws', { dockerThrows: true }],
    ['docker_unavailable', 'DOCKER_CONTEXT named, no seam', { noDockerSeam: true, env: docker }],
    ['image_absent', 'image not local', { imageAbsent: true }],
    [
      'vendor_mismatch',
      'vendor changed after pinning',
      { mutateVendor: (dir) => void writeFileSyncAt(dir) },
    ],
  ];
  it.each(REFUSALS)('%s (%s)', async (code, _name, opts, detail) => {
    const w = await canaryWorld(opts);
    await expectRefused(w, await w.run(), code, detail);
    expect(await readdir(w.vendorParent)).toEqual(['vendor']);
  });
});

function writeFileSyncAt(dir: string): void {
  writeFileSync(path.join(dir, 'extra.php'), '<?php // changed\n');
}

describe('C7 detail file', () => {
  it('is absent by default', async () => {
    const w = await canaryWorld();
    reportLine(await w.run(), 0);
    expect(await readdir(w.detailDir)).toEqual([]);
  });

  it('is created once, 0600, JSON with every case status and invocation row; stdout keeps its keys', async () => {
    const plain = await canaryWorld();
    const without = reportLine(await plain.run(), 0);

    const w = await canaryWorld();
    const line = reportLine(await w.run({ argv: w.argvDetail }), 0);
    expect(Object.keys(line).sort()).toEqual(Object.keys(without).sort());
    expect(Object.keys(line.candidate).sort()).toEqual(Object.keys(without.candidate).sort());
    expect(line).toEqual(without);
    expect(await readdir(w.detailDir)).toEqual(['detail.json']);
    expect((await stat(w.detailFile)).mode & 0o777).toBe(0o600);
    const doc = JSON.parse(await readFile(w.detailFile, 'utf8'));
    const ids = expectedIds(w.plan);
    const failing = ids.filter((id) => id === w.plan.suites[0].expect.at(-1));
    for (const id of ids)
      expect(statusesOf(doc, id)).toContain(failing.includes(id) ? 'failed' : 'passed');
    const text = JSON.stringify(doc);
    for (const row of [...w.plan.suites.map((s: { id: string }) => s.id), ...w.plan.lint, 'cmd-a'])
      expect(text).toContain(row);
    const out = JSON.stringify(line);
    for (const secret of [w.detailFile, w.detailDir, ...ids, 'cmd-a', 'src/App.php', 'src/Fix.php'])
      expect(out).not.toContain(secret);
  });

  it.each([
    ['C2 canary fails', { reference: 'one-fails' }],
    ['C4 base passes all', { base: 'all' }],
  ] as const)('is created also on %s (exit 3)', async (_name, opts) => {
    const w = await canaryWorld(opts);
    reportLine(await w.run({ argv: w.argvDetail }), 3);
    expect(await readdir(w.detailDir)).toEqual(['detail.json']);
    JSON.parse(await readFile(w.detailFile, 'utf8'));
  });

  it('accepts a detail file beside the repository, in a directory named like it', async () => {
    const w = await canaryWorld();
    const beside = path.join(w.root, 'repo-detail');
    await mkdir(beside);
    const file = path.join(beside, 'detail.json');
    reportLine(await w.run({ argv: [...w.argv, '--detail-file', file] }), 0);
    expect(await readdir(beside)).toEqual(['detail.json']);
  });

  it('refuses detail_inside_repo', async () => {
    const w = await canaryWorld();
    const inside = path.join(w.repo, 'detail.json');
    const got = await w.run({ argv: [...w.argv, '--detail-file', inside] });
    await expectRefused(w, got, 'detail_inside_repo');
    expect(await readdir(w.repo)).toEqual([]);
  });

  it('refuses detail_unusable: existing file, missing parent, parent behind a link', async () => {
    const w = await canaryWorld();
    await writeFile(w.detailFile, 'keep');
    await expectRefused(w, await w.run({ argv: w.argvDetail }), 'detail_unusable');
    expect(await readFile(w.detailFile, 'utf8')).toBe('keep');

    const missing = path.join(w.root, 'no-such-dir', 'detail.json');
    await expectRefused(
      w,
      await w.run({ argv: [...w.argv, '--detail-file', missing] }),
      'detail_unusable',
    );
    expect(await readdir(w.root)).not.toContain('no-such-dir');

    const link = path.join(w.root, 'detail-link');
    await symlink(w.detailDir, link);
    const behind = path.join(link, 'second.json');
    await expectRefused(
      w,
      await w.run({ argv: [...w.argv, '--detail-file', behind] }),
      'detail_unusable',
    );
    expect(await readdir(w.detailDir)).toEqual(['detail.json']);
  });

  it.each([
    ['verification_missing', { section: 'missing' }],
    ['unit_unknown', { unit: 'nope-a' }],
    ['reference_absent', { overlay: null }],
    ['install_invalid', { env: { HAIVE_INSTALL_ID: 'Bad_Id' } }],
    ['docker_unavailable', { dockerThrows: true }],
    ['image_absent', { imageAbsent: true }],
    ['vendor_mismatch', { mutateVendor: (dir: string) => writeFileSyncAt(dir) }],
  ] as [string, CanaryOptions][])('creates nothing on the refusal %s', async (code, opts) => {
    const w = await canaryWorld(opts);
    await expectRefused(w, await w.run({ argv: w.argvDetail }), code);
    expect(await readdir(w.detailDir)).toEqual([]);
  });
});

describe('C8 hygiene: no plan, id, overlay, hidden or key text on any channel', () => {
  const docker = { HAIVE_INSTALL_ID: LIVE_INSTALL, DOCKER_CONTEXT: 'elsewhere' };
  const SCENARIOS: [string, number, CanaryOptions][] = [
    ['success', 0, {}],
    ['C2 canary fails', 3, { reference: 'one-fails' }],
    ['C3 no canary report', 3, { reference: 'no-report' }],
    ['C4 base passes all', 3, { base: 'all' }],
    ['C5 base crashes', 0, { base: 'crash' }],
    ['unverified cleanup', 3, { listingFails: true }],
    ['verification_missing', 3, { section: 'missing' }],
    ['verification_invalid', 3, { section: 'invalid' }],
    ['verification_image_mismatch', 3, { imageMismatch: true }],
    ['verification_hidden_mismatch', 3, { hiddenMismatch: true }],
    ['unit_unknown', 3, { unit: 'nope-a' }],
    ['unit_not_isolated', 3, { unit: TRIAGE_UNIT }],
    ['reference_absent', 3, { overlay: null }],
    ['install_invalid', 3, { env: { HAIVE_INSTALL_ID: 'Bad_Id' } }],
    ['docker_unavailable seam', 3, { dockerThrows: true }],
    ['docker_unavailable context', 3, { noDockerSeam: true, env: docker }],
    ['image_absent', 3, { imageAbsent: true }],
    ['vendor_mismatch', 3, { mutateVendor: (dir: string) => writeFileSyncAt(dir) }],
  ];
  it.each(SCENARIOS)('%s', async (_name, code, opts) => {
    const w = await canaryWorld({ ...opts, marked: true });
    expect(findMarks(JSON.stringify(w.section))).not.toEqual([]);
    rec.calls.length = 0;
    const cap = captureWrites();
    let run: BenchRun;
    try {
      run = await w.run();
    } finally {
      cap.stop();
    }
    expect(run.code).toBe(code);
    expect(run.raw).toHaveLength(1);
    expect({
      stdout: findMarks(run.raw.join('\n')),
      stderr: findMarks(run.err.join('\n')),
      writes: findMarks(cap.texts.join('')),
      logs: findMarks(rec.calls.join('\n')),
    }).toEqual({ stdout: [], stderr: [], writes: [], logs: [] });
  });

  it('the detail file does hold markers, so the check can see them', async () => {
    const w = await canaryWorld({ marked: true });
    reportLine(await w.run({ argv: w.argvDetail }), 0);
    expect(findMarks(await readFile(w.detailFile, 'utf8'))).not.toEqual([]);
  });
});

describe('C9 cleanup verified', () => {
  it('releases both restores, empties the scratch root, removes every container by id', async () => {
    const w = await canaryWorld();
    const n = sizes(w);
    reportLine(await w.run(), 0);
    expect(w.restoreCalls).toHaveLength(2);
    expect(w.restoreCalls.every((c) => c.released)).toBe(true);
    // The restored base, the overlay and the hidden files live in a private directory.
    expect(w.restoreCalls.map((c) => c.parentMode)).toEqual([0o700, 0o700]);
    expect(await readdir(w.scratchRoot)).toEqual([]);
    expect(w.created).toHaveLength(2 * n.invocations);
    expect(w.created.map((c) => c.id).sort()).toEqual(w.removedIds().sort());
    expect(w.fake.table.size).toBe(0);
    for (const box of w.created) {
      expect(box.labels[BENCHMARK_LABEL.owner]).toBe('verify-canary');
      expect(box.labels[BENCHMARK_LABEL.role]).toBe(VERIFY_ROLE);
    }
    const runs = w.dockerRuns();
    expect(runs).toHaveLength(w.created.length);
    for (const args of runs) {
      expect(args).toContain(`${BENCHMARK_LABEL.owner}=verify-canary`);
      expect(args).toContain(`${BENCHMARK_LABEL.role}=${VERIFY_ROLE}`);
      // Every container carries a benchmark install label, never the live install's.
      const install = args.find((a) => a.startsWith(`${INSTALL_LABEL}=`));
      expect(install).toMatch(/^[^=]+=bench_[0-9a-f]{20}$/);
      expect(install).not.toBe(`${INSTALL_LABEL}=${LIVE_INSTALL}`);
      // No spend and no network: a local image, never pulled, and a container with no network.
      expect(args.join(' ')).toContain('--pull never');
      expect(args.join(' ')).toContain('--network none');
    }
  });
});

describe('C9b stopped containers of a killed canary', () => {
  const PRUNE = [
    'container',
    'prune',
    '--force',
    '--filter',
    `label=${BENCHMARK_LABEL.owner}=verify-canary`,
    '--filter',
    `label=${BENCHMARK_LABEL.role}=${VERIFY_ROLE}`,
    '--filter',
    'until=1h',
  ];
  const prunes = (w: CanaryWorld) => w.fake.calls.filter((c) => c[1] === 'prune');
  it('prunes its own older than an hour, once, before any run', async () => {
    const w = await canaryWorld();
    reportLine(await w.run(), 0);
    expect(prunes(w)).toEqual([PRUNE]);
    const verbs = w.fake.calls.map((c) => c.slice(0, 2).join(' '));
    expect(verbs.indexOf('container prune')).toBeLessThan(
      w.fake.calls.findIndex((c) => c[0] === 'run'),
    );
  });
  it('does not prune when the image is absent', async () => {
    const w = await canaryWorld({ imageAbsent: true });
    await w.run();
    expect(w.fake.calls.length).toBeGreaterThan(0);
    expect(prunes(w)).toEqual([]);
  });
});

describe('C10 cleanup unverified', () => {
  it('keeps the scratch, says where, adds nothing else', async () => {
    const w = await canaryWorld({ listingFails: true });
    const run = await w.run();
    const line = reportLine(run, 3);
    expect(Object.keys(line).sort()).toEqual([...KEYS, 'retained'].sort());
    expect(line.ok).toBe(false);
    expect(line.cleanup).toBe('unverified');
    expect(line.retained.startsWith(`${w.scratchRoot}${path.sep}`)).toBe(true);
    expect((await lstat(line.retained)).isDirectory()).toBe(true);
    expect(w.restoreCalls.length).toBeGreaterThan(0);
    expect(w.restoreCalls.some((c) => c.released)).toBe(false);
  });
});

describe('C10b the base lane alone cannot be cleaned up', () => {
  it('keeps the scratch although the canary lane was clean, and the verdict is not ok', async () => {
    const w = await canaryWorld({ listingFails: 'base' });
    const line = reportLine(await w.run(), 3);
    expect(Object.keys(line).sort()).toEqual([...KEYS, 'retained'].sort());
    expect(line).toMatchObject({
      ok: false,
      cleanup: 'unverified',
      canary: { status: 'passed', reason: null },
      candidate: { status: 'unavailable', reason: 'cleanup_unverified' },
    });
    expect(line.retained.startsWith(`${w.scratchRoot}${path.sep}`)).toBe(true);
    expect((await lstat(line.retained)).isDirectory()).toBe(true);
    expect(w.restoreCalls.some((c) => c.released)).toBe(false);
  });
});

describe('C10c the base lane cannot run after a passing canary', () => {
  it('is not ok: no test failed because none ran, and nothing is left behind', async () => {
    const w = await canaryWorld({ base: 'throws' });
    const n = sizes(w);
    const line = reportLine(await w.run(), 3);
    expect(line.ok).toBe(false);
    expect(line.canary).toMatchObject({ status: 'passed', reason: null });
    expect(line.candidate).toMatchObject({
      passesAll: false,
      tests: { expected: n.tests, passed: 0, failed: 0 },
    });
    expect(line.cleanup).toBe('verified');
    expect('retained' in line).toBe(false);
    expect(await readdir(w.scratchRoot)).toEqual([]);
  });
});

describe('C17 the exit code does not lean on the supervisor alone', () => {
  it('a completed verdict whose cleanup is unverified is not ok', async () => {
    tamper.fn = (verdict) => ({
      ...verdict,
      evidence: { ...verdict.evidence, cleanup: 'unverified' },
    });
    const w = await canaryWorld();
    const line = reportLine(await w.run(), 3);
    expect(line).toMatchObject({ ok: false, cleanup: 'unverified', canary: { status: 'passed' } });
  });
});

describe('C18 the lanes run the trees they are named for', () => {
  it('the reference tree holds the overlay and the untouched base does not', async () => {
    const w = await canaryWorld();
    reportLine(await w.run(), 0);
    const overlay = Object.values(w.section.reference!.overlay)[0];
    const canary = w.overlaySeen.filter((seen) => seen.lane === 'canary');
    const base = w.overlaySeen.filter((seen) => seen.lane === 'candidate');
    expect(canary).toHaveLength(sizes(w).invocations);
    expect(base).toHaveLength(sizes(w).invocations);
    for (const seen of canary) expect(seen.text).toBe(overlay);
    for (const seen of base) expect(seen.text).not.toBe(overlay);
  });
});

describe('C19 a restore that refuses', () => {
  it.each([
    ['first', 0],
    ['second', 1],
  ] as const)(
    'the %s restore: exit 3, nothing run, nothing left behind',
    async (which, restored) => {
      const w = await canaryWorld({ restoreRefuses: which });
      const got = await w.run();
      expect(got.code).toBe(3);
      expect(got.raw).toEqual([refusedLine('restore_unavailable')]);
      expect(got.err).toEqual([]);
      expect(w.restoreCalls).toHaveLength(restored);
      expect(w.restoreCalls.every((c) => c.released)).toBe(true);
      expect(w.dockerRuns()).toEqual([]);
      expect(await readdir(w.scratchRoot)).toEqual([]);
    },
  );
});

describe('C11 abort and signal listeners', () => {
  it('a pre-aborted signal runs no container and leaves no scratch', async () => {
    const w = await canaryWorld({ signal: AbortSignal.abort() });
    const line = reportLine(await w.run(), 3);
    expect(line.ok).toBe(false);
    expect(line.canary.status).toBe('unavailable');
    expect(line.candidate.tests).toEqual({ expected: sizes(w).tests, passed: 0, failed: 0 });
    expect(w.dockerRuns()).toEqual([]);
    expect(await readdir(w.scratchRoot)).toEqual([]);
    expect(w.restoreCalls.every((c) => c.released)).toBe(true);
  });

  it.each([
    ['a normal run', {}, 0],
    ['a refusal', { unit: 'nope-a' }, 3],
  ] as [string, CanaryOptions, number][])(
    'leaves SIGINT and SIGTERM listeners as found after %s',
    async (_n, opts, code) => {
      const w = await canaryWorld(opts);
      const before = [process.listenerCount('SIGINT'), process.listenerCount('SIGTERM')];
      expect((await w.run()).code).toBe(code);
      expect([process.listenerCount('SIGINT'), process.listenerCount('SIGTERM')]).toEqual(before);
    },
  );
});

describe('C12 usage errors', () => {
  const swap = (argv: string[], flag: string, value: string) =>
    argv.map((arg, i) => (argv[i - 1] === flag ? value : arg));
  const drop = (argv: string[], flag: string) => {
    const at = argv.indexOf(flag);
    return [...argv.slice(0, at), ...argv.slice(at + 2)];
  };
  const CASES: [string, (w: CanaryWorld) => string[]][] = [
    ['relative --pack', (w) => swap(w.argv, '--pack', 'rel/pack')],
    ['relative --vendor-dir', (w) => swap(w.argv, '--vendor-dir', './vendor')],
    ['relative --detail-file', (w) => [...w.argv, '--detail-file', 'detail.json']],
    ['missing --pack', (w) => drop(w.argv, '--pack')],
    ['missing --unit', (w) => drop(w.argv, '--unit')],
    ['missing --vendor-dir', (w) => drop(w.argv, '--vendor-dir')],
    ['repeated --unit', (w) => [...w.argv, '--unit', 'other-a']],
    ['repeated --detail-file', (w) => [...w.argvDetail, '--detail-file', '/tmp/second.json']],
    ['unit with a space', (w) => swap(w.argv, '--unit', 'a b')],
  ];
  it.each(CASES)('%s', async (_name, change) => {
    const w = await canaryWorld();
    const before = await hashTree(w.root);
    const run = await w.run({ argv: change(w) });
    expect(run.code).toBe(2);
    expect(run.raw).toEqual([]);
    expect(run.err).toEqual([CANARY_USAGE]);
    expect(await hashTree(w.root)).toBe(before);
    expect(w.restoreCalls).toEqual([]);
    expect(w.fake.calls).toEqual([]);
  });
});

describe('C13 the pack and the vendor dir are byte-identical after every run', () => {
  const SCENARIOS: [string, CanaryOptions, boolean][] = [
    ['success', {}, false],
    ['C2', { reference: 'one-fails' }, true],
    ['C4', { base: 'all' }, true],
    ['crash', { base: 'crash' }, false],
    ['unverified cleanup', { listingFails: true }, false],
    ['abort', { signal: AbortSignal.abort() }, false],
    ['vendor_mismatch', { mutateVendor: (dir: string) => writeFileSyncAt(dir) }, false],
    ['unit_unknown', { unit: 'nope-a' }, false],
  ];
  it.each(SCENARIOS)('%s', async (_name, opts, detail) => {
    const w = await canaryWorld(opts);
    const before = [await hashTree(w.packDir), await hashTree(w.vendorDir)];
    const run = await w.run(detail ? { argv: w.argvDetail } : {});
    expect(run.raw).toHaveLength(1);
    expect(run.lines[0]!.result).toMatch(/^(canary|refused)$/);
    expect([await hashTree(w.packDir), await hashTree(w.vendorDir)]).toEqual(before);
  });
});

describe('C14 default scratch location', () => {
  it('works beside the vendor dir and leaves nothing there', async () => {
    const w = await canaryWorld({ defaultScratch: true });
    reportLine(await w.run(), 0);
    expect(w.restoreCalls.length).toBeGreaterThanOrEqual(2);
    for (const call of w.restoreCalls) {
      expect(path.dirname(call.parent)).toBe(w.vendorParent);
      expect(path.basename(call.parent).startsWith('.verify-canary-')).toBe(true);
    }
    expect(await readdir(w.vendorParent)).toEqual(['vendor']);
    expect(await readdir(w.scratchRoot)).toEqual([]);
  });
});

describe('C15 scratch refusals', () => {
  const withScratch = (w: CanaryWorld, scratchRoot: string) => ({
    ...w.deps,
    scratchRoot,
  });
  async function expectScratchRefused(w: CanaryWorld, scratch: string, code: string) {
    const before = await hashTree(w.root);
    const run = await w.run({ deps: withScratch(w, scratch) });
    expect(run.code).toBe(3);
    expect(run.raw).toEqual([refusedLine(code)]);
    expect(run.err).toEqual([]);
    expect(w.restoreCalls).toEqual([]);
    expect(w.dockerRuns()).toEqual([]);
    expect(await hashTree(w.root)).toBe(before);
  }

  it('scratch_inside_repo: inside the repository and around it', async () => {
    const w = await canaryWorld();
    const inside = path.join(w.repo, 'scratch');
    await mkdir(inside);
    await expectScratchRefused(w, inside, 'scratch_inside_repo');
    await expectScratchRefused(w, w.repo, 'scratch_inside_repo');
    await expectScratchRefused(w, w.root, 'scratch_inside_repo');
  });

  it('scratch_unusable: missing, not a directory, behind a link', async () => {
    const w = await canaryWorld();
    await expectScratchRefused(w, path.join(w.root, 'no-such-scratch'), 'scratch_unusable');
    const file = path.join(w.root, 'scratch-file');
    await writeFile(file, 'x');
    await expectScratchRefused(w, file, 'scratch_unusable');
    const link = path.join(w.root, 'scratch-link');
    await symlink(w.scratchRoot, link);
    await expectScratchRefused(w, link, 'scratch_unusable');
  });
});

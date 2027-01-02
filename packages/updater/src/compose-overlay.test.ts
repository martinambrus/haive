import { randomBytes, randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { cp, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const h = vi.hoisted(() => ({
  exec: vi.fn(),
  sql: Object.assign(
    vi.fn(async () => []),
    { end: vi.fn(async () => {}) },
  ),
}));
vi.mock('node:child_process', () => ({
  execFile: Object.assign(vi.fn(), { [Symbol.for('nodejs.util.promisify.custom')]: h.exec }),
}));
vi.mock('postgres', () => ({ default: vi.fn(() => h.sql) }));
vi.mock('@haive/shared', async (original) => ({
  ...(await original<typeof import('@haive/shared')>()),
  configService: { initialize: vi.fn(), set: vi.fn() },
}));
vi.mock('./journal.js', () => ({
  ensureJournal: vi.fn(),
  findLiveRun: vi.fn(),
  lastDoneChannel: vi.fn(),
  recordRunError: vi.fn(),
  recordAttempt: vi.fn(),
  startRun: vi.fn(),
  tryLock: vi.fn(),
  enterPhase: vi.fn(),
  finishRun: vi.fn(),
  mergeMetadata: vi.fn(),
  readFoundState: vi.fn().mockResolvedValue(null),
}));
vi.mock('./run.js', async (original) => {
  const actual = await original<typeof import('./run.js')>();
  return {
    ...actual,
    phaseDraining: vi.fn(),
    phaseMaintenance: vi.fn(),
    phaseMigrate: vi.fn(),
    // Exercise the real verification deployment, then force the CLI's rollback path.
    phaseVerify: vi.fn(async (ctx) => {
      expect(await actual.phaseVerify(ctx)).toBe(true);
      return false;
    }),
  };
});

import { main } from './cli.js';
import * as dk from './docker.js';
import * as images from './images.js';
import * as journal from './journal.js';

let fixture: string;
let dir: string;
const argv = process.argv;
const baseFiles = ['docker-compose.yml', 'docker-compose.run.yml'];
const gpu = 'docker-compose.gpu.yml';
const vulkan = 'docker-compose.vulkan.yml';

beforeAll(async () => {
  fixture = await mkdtemp(join(tmpdir(), 'updater-overlay-fixture-'));
  for (const file of baseFiles) await writeFile(join(fixture, file), 'services: {}\n');
  await writeFile(join(fixture, '.env'), 'HAIVE_VERSION=1.0.0\n');
  await writeFile(
    join(fixture, 'release.json'),
    JSON.stringify({
      manifestVersion: 1,
      version: '1.1.0',
      builtAt: '2026-11-13',
      minFrom: '0.0.0',
      migrationHead: '0100',
    }),
  );
});
beforeEach(async () => {
  vi.spyOn(dk, 'requireNoRunningOneShots').mockResolvedValue(undefined);
  dir = await mkdtemp(join(tmpdir(), 'updater-overlay-install-'));
  await cp(fixture, dir, { recursive: true });
  process.argv = [
    'node',
    'updater',
    '--install-dir',
    dir,
    '--registry',
    'registry.test',
    '--manifest',
    join(dir, 'release.json'),
    '--postgres-volume',
    'fixture-postgres',
  ];
  vi.stubEnv('DATABASE_URL', 'postgres://isolated');
  vi.stubEnv('REDIS_URL', 'redis://isolated');
  vi.spyOn(console, 'log').mockImplementation(() => {});
  h.exec.mockResolvedValue({ stdout: '' });
  vi.mocked(journal.tryLock).mockResolvedValue(true);
  vi.mocked(journal.findLiveRun).mockResolvedValue(null);
  vi.mocked(journal.lastDoneChannel).mockResolvedValue(null);
  vi.mocked(journal.startRun).mockResolvedValue('fixture-run');
  vi.spyOn(images, 'readImageSettings').mockResolvedValue(
    Object.fromEntries(images.IMAGE_SETTING_KEYS.map((key) => [key, ''])) as images.ImageSettings,
  );
  vi.spyOn(dk, 'localImages').mockResolvedValue(
    ['api', 'worker', 'web'].map((host) => `registry.test/haive-${host}:1.0.0`),
  );
  vi.spyOn(dk, 'snapshotVolume').mockResolvedValue(undefined);
  vi.stubGlobal(
    'fetch',
    vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ version: '1.1.0', migrationHead: '0100' }),
    }),
  );
});
afterEach(async () => {
  process.argv = argv;
  vi.restoreAllMocks();
  vi.clearAllMocks();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  await rm(dir, { recursive: true, force: true });
});
afterAll(async () => {
  await rm(fixture, { recursive: true, force: true });
});

it.each([
  { label: 'CPU', installed: [], selected: [] },
  { label: 'NVIDIA', installed: [gpu], selected: [gpu] },
  { label: 'Vulkan', installed: [vulkan], selected: [vulkan] },
  { label: 'both (NVIDIA first)', installed: [vulkan, gpu], selected: [gpu] },
])(
  'preserves the $label install overlay through pull, snapshot, verify, rollback and resume',
  async ({ installed, selected }) => {
    for (const file of installed) await writeFile(join(dir, file), 'services: {}\n');

    expect(await main()).toBe(5);
    // A new updater process reconstructs the same list before recovering an interrupted run.
    vi.mocked(journal.findLiveRun).mockResolvedValue({
      id: 'fixture-run',
      fromVersion: '1.0.0',
      toVersion: '1.1.0',
      channel: 'public',
      status: 'running',
      error: null,
      phase: 'verify',
      startedAt: new Date('2026-11-13T00:00:00Z'),
      metadata: { migrationHead: '0100' },
    });
    expect(await main()).toBe(0);

    const files = [...baseFiles, ...selected].flatMap((file) => ['-f', file]);
    expect(h.exec.mock.calls.map(([command, args]) => [command, args])).toEqual(
      [
        ['pull'],
        ['stop', 'postgres'],
        ['up', '-d', 'postgres'],
        ['up', '-d'],
        ['up', '-d', '--remove-orphans'],
        ['up', '-d', '--remove-orphans'],
      ].map((operation) => ['docker', ['compose', ...files, ...operation]]),
    );
    expect(h.exec.mock.calls.map(([, , options]) => options.cwd)).toEqual(Array(6).fill(dir));
    expect(h.exec.mock.calls.map(([, , options]) => options.env.HAIVE_VERSION)).toEqual([
      '1.1.0',
      '1.0.0',
      '1.0.0',
      '1.1.0',
      '1.0.0',
      '1.0.0',
    ]);
  },
);

it('scrubs the pre-commit failure in the report, rollback event and stored reason', async () => {
  const run = await import('./run.js');
  vi.mocked(run.phaseMigrate).mockRejectedValueOnce(
    new Error("cannot open '/private/install/file'"),
  );
  expect(await main()).toBe(5);
  const reason = "cannot open '[path]'";
  const events = vi.mocked(console.log).mock.calls.map(([line]) => JSON.parse(String(line)));
  expect(events).toContainEqual(expect.objectContaining({ event: 'error', message: reason }));
  expect(events).toContainEqual(expect.objectContaining({ event: 'rollback', reason }));
  expect(journal.finishRun).toHaveBeenCalledWith(h.sql, 'fixture-run', 'rolled_back', reason);
});

it.each(['path', 'bound query'])(
  'scrubs a commit failure containing a %s without rolling back',
  async (kind) => {
    const run = await import('./run.js');
    vi.mocked(run.phaseVerify).mockResolvedValueOnce(true);
    const error = new Error('commit failed at /private/install/file');
    if (kind === 'bound query')
      Object.assign(error, { query: 'SELECT $1', params: [error.message] });
    vi.spyOn(run, 'phaseCommit').mockRejectedValueOnce(error);
    expect(await main()).toBe(1);
    expect(JSON.parse(String(vi.mocked(console.log).mock.calls.at(-1)![0]))).toMatchObject({
      event: 'error',
      phase: 'commit',
      message: kind === 'path' ? 'commit failed at [path]' : 'Database operation failed',
    });
    expect(journal.finishRun).not.toHaveBeenCalled();
  },
);

it('redacts install values from a Compose up failure before reporting and storing it', async () => {
  const value = randomUUID();
  const short = randomBytes(4).toString('hex');
  await writeFile(
    join(dir, '.env'),
    `HAIVE_VERSION=1.0.0\nEXTRA="${value}" # note\nOTHER='${short}'\n`,
  );
  h.exec.mockImplementation(async (_cmd, args: string[]) => {
    if (args.includes('up') && !args.includes('postgres') && !args.includes('--remove-orphans')) {
      const stderr = `dependency ${value} rejected ${short} again ${value}`;
      throw Object.assign(new Error(`Command failed: docker compose up\n${stderr}`), {
        stderr,
        code: 23,
      });
    }
    return { stdout: '' };
  });
  expect(await main()).toBe(5);
  const logs = JSON.stringify(vi.mocked(console.log).mock.calls);
  const reason = vi.mocked(journal.finishRun).mock.calls[0]![3]!;
  for (const text of [logs, reason]) {
    expect(text.includes(value) || text.includes(short)).toBe(false);
    expect(text).toContain('dependency [redacted] rejected [redacted] again [redacted]');
    expect(text).toContain('exit 23');
  }
});

it('records the process facts and diagnostic tail of a failed Compose run', async () => {
  const stderr = 'pulling layers\nlost dependency';
  h.exec
    .mockResolvedValueOnce({ stdout: '' })
    .mockRejectedValueOnce(
      Object.assign(new Error(stderr), { stderr, code: 17, signal: 'SIGTERM', killed: true }),
    );
  expect(await main()).toBe(5);
  const reason = vi.mocked(journal.finishRun).mock.calls[0]![3]!;
  expect(reason).toContain('exit 17');
  expect(reason).toContain('SIGTERM');
  expect(reason).toContain('timeout');
  expect(reason).toMatch(/lost dependency$/);
});

it('bounds multibyte Compose stderr while keeping the process facts and diagnostic tail', async () => {
  // A small injected limit proves the clipping branch (docs/architecture/testing.md, "Limits are
  // injectable"); the production constant is pinned in the next test.
  const stderr = '界'.repeat(60) + ' lost dependency';
  const error = await dk.composeFailure(
    dir,
    'up',
    Object.assign(new Error(stderr), { stderr, code: 17, signal: 'SIGTERM', killed: true }),
    500,
    128,
  );
  expect(Buffer.byteLength(error.message)).toBeLessThanOrEqual(128);
  expect(Buffer.byteLength(stderr)).toBeGreaterThan(128);
  expect(error.message).toContain('exit 17');
  expect(error.message).toContain('SIGTERM');
  expect(error.message).toContain('timeout');
  expect(error.message).toMatch(/lost dependency$/);
  expect(error.message).not.toContain('\uFFFD');
});

it('redacts a value crossing the diagnostic tail boundary before clipping it', async () => {
  expect(dk.COMPOSE_ERROR_MAX_BYTES).toBe(4096);
  const value = randomUUID();
  await writeFile(join(dir, '.env'), `EXTRA=${value}\n`);
  const error = await dk.composeFailure(
    dir,
    'up',
    Object.assign(new Error(value), { code: 9 }),
    500,
    48,
  );
  expect(error.message).toBe('docker compose up failed (exit 9): [redacted]');
});

it('redacts both written and decoded double-quoted settings', async () => {
  const decoded = randomUUID() + '"\\\n\t' + randomUUID();
  const quoted = JSON.stringify(decoded);
  await writeFile(join(dir, '.env'), `EXTRA=${quoted}\n`);
  const stderr = `refused ${quoted.slice(1, -1)} and ${decoded}`;
  const error = await dk.composeFailure(dir, 'pull', { stderr, code: 1 }, 500);
  expect(error.message).toBe(
    'docker compose pull failed (exit 1): refused [redacted] and [redacted]',
  );
});

it.each([
  ['single quote', "'", "\\'", "'"],
  ['dollar', '"', '\\$', '$'],
  ['carriage return', '"', '\\r', '\r'],
])(
  'redacts a quoted setting with an escaped %s in both forms',
  async (_, quote, escape, decoded) => {
    const prefix = randomUUID();
    const written = `${prefix}${escape}1`;
    await writeFile(join(dir, '.env'), `EXTRA=${quote}${written}${quote}\n`);
    const stderr = `refused ${written} and ${prefix}${decoded}1`;
    const error = await dk.composeFailure(dir, 'pull', { stderr, code: 1 }, 500);
    expect(error.message.endsWith('refused [redacted] and [redacted]')).toBe(true);
  },
);

it('redacts a setting written in the colon form', async () => {
  const value = randomUUID();
  await writeFile(join(dir, '.env'), `EXTRA: ${value}\n`);
  const error = await dk.composeFailure(dir, 'pull', { stderr: `refused ${value}`, code: 1 }, 500);
  expect(error.message.endsWith('refused [redacted]')).toBe(true);
});

it.each([
  'EXTRA=${OTHER}suffix',
  'EXTRA=$SETTING',
  'EXTRA="$_OPTION"',
  'EXTRA="unterminated',
  // `KEY: value` is a Compose assignment (envkeys.ts), so only a line with no separator is unknown.
  'EXTRA unknown',
])('explains why stderr was withheld for %s', async (settings) => {
  await writeFile(join(dir, '.env'), settings);
  const stderr = randomUUID();
  const error = await dk.composeFailure(dir, 'pull', { stderr, code: 1 }, 500);
  expect(error.message).toMatch(/^docker compose pull failed \(exit 1\): diagnostic withheld: .+/);
  expect(error.message).not.toContain(stderr);
});

it('redacts literal dollar references without withholding the cause', async () => {
  const literal = randomUUID() + '${SETTING}';
  const prefix = randomUUID();
  await writeFile(join(dir, '.env'), `EXTRA='${literal}'\nOTHER=${prefix}$$SETTING\n`);
  const stderr = `refused ${literal} and ${prefix}$SETTING`;
  const error = await dk.composeFailure(dir, 'pull', { stderr, code: 1 }, 500);
  expect(error.message).toBe(
    'docker compose pull failed (exit 1): refused [redacted] and [redacted]',
  );
});

it('removes colour and control codes before matching install values', async () => {
  const value = randomUUID();
  await writeFile(join(dir, '.env'), `EXTRA=${value}\n`);
  const stderr = `refused ${value.slice(0, 8)}\x1b[31m${value.slice(8, 12)}\x07${value.slice(12)}\x1b[0m`;
  const error = await dk.composeFailure(dir, 'pull', { stderr, code: 1 }, 500);
  expect(error.message).toBe('docker compose pull failed (exit 1): refused [redacted]');
});

/** Acceptance tests for the helper-script swap an upgrade performs (T895 PR4). They drive the CLI
 * upgrade with the real phases and bundle swap; only Docker, Postgres, Redis, the network and the
 * upgrade journal are stubbed. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { readFileSync, readlinkSync, realpathSync } from 'node:fs';
import {
  chmod,
  chown,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  stat,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

const h = vi.hoisted(() => {
  const query = (strings: TemplateStringsArray): Promise<unknown[]> =>
    Promise.resolve(strings.join('?').includes('count(*)') ? [{ n: '0' }] : []);
  const sql = Object.assign(query, {
    json: (value: unknown) => value,
    reserve: async () =>
      Object.assign((s: TemplateStringsArray) => query(s), {
        release: () => undefined,
        json: (value: unknown) => value,
      }),
    end: async () => undefined,
  });
  return {
    sql,
    config: { initialize: vi.fn(), set: vi.fn(), getFresh: vi.fn() },
  };
});
vi.mock('postgres', () => ({ default: vi.fn(() => h.sql) }));
vi.mock('@haive/shared', async (original) => ({
  ...(await original<typeof import('@haive/shared')>()),
  configService: h.config,
}));
vi.mock('./journal.js', async (original) => ({
  formatAttemptError: (await original<typeof import('./journal.js')>()).formatAttemptError,
  ensureJournal: vi.fn(),
  findLiveRun: vi.fn(),
  lastDoneChannel: vi.fn(),
  recordRunError: vi.fn(),
  mergeMetadata: vi.fn(),
  recordAttempt: vi.fn(),
  startRun: vi.fn(),
  tryLock: vi.fn(),
  enterPhase: vi.fn(),
  finishRun: vi.fn(),
  readFoundState: vi.fn(),
  recordFoundState: vi.fn(),
}));

import { parseReleaseManifest, RELEASE_SCRIPT_FILES } from '@haive/shared/release';
import { main } from './cli.js';
import * as dk from './docker.js';
import * as images from './images.js';
import * as journal from './journal.js';
import { backupBundle, restoreBundle, swapBundle, type BundleState } from './bundle-swap.js';
import { InstallDirectory } from './install-files.js';
import { recogniseLegacyScript } from './legacy-scripts.js';

type Script = (typeof RELEASE_SCRIPT_FILES)[number];
const SCRIPTS: readonly Script[] = RELEASE_SCRIPT_FILES;
const COMPOSE = ['docker-compose.yml', 'docker-compose.run.yml'];
const RECORD = '.haive-bundle.json';
const REGISTRY = 'ghcr.io/martinambrus';
const HEAD = '0221';
const FIXTURES = join(import.meta.dirname, '../test/fixtures');

const sha = (bytes: Buffer): string => `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
const script = (label: string): Buffer =>
  Buffer.from(`#!/bin/sh\n# ${label} ${randomBytes(8).toString('hex')}\n`);
const legacy = (file: string): Buffer => readFileSync(join(FIXTURES, 'legacy-scripts', file));
const LEGACY: Record<Script, string> = {
  haive: 'haive.566e84f0ae2c',
  'uninstall.sh': 'uninstall.sh.c4b844a0613d',
  'haive.ps1': 'haive.ps1.2036c84cb115',
  'uninstall.ps1': 'uninstall.ps1.14d98d6bbd8f',
};

const oldCompose = Buffer.from('services: {}\n');
const newCompose = Buffer.from('services: { next: {} }\n');
const composeHashes = (bytes: Buffer) => Object.fromEntries(COMPOSE.map((n) => [n, sha(bytes)]));

let dir: string;
let outside: string;
let release: Record<Script, Buffer>;
let known: Partial<Record<Script, Buffer>>;
let target = '9.9.9';
let channel = 'public';
let runIds: string[];
let journalled: Record<string, unknown>;
let argv: string[];

const pinned = (name: string) => `private/haive-acme-${name}@sha256:${'a'.repeat(64)}`;

function manifest(): Record<string, unknown> {
  return {
    manifestVersion: 1,
    channel,
    version: target,
    builtAt: '2026-11-14',
    migrationHead: HEAD,
    ...(channel === 'public'
      ? {}
      : {
          images: {
            api: pinned('api'),
            worker: pinned('worker'),
            web: pinned('web'),
            builder: pinned('builder'),
          },
        }),
    bundle: {
      files: composeHashes(newCompose),
      known: [composeHashes(oldCompose)],
      env: [],
      scripts: {
        files: Object.fromEntries(SCRIPTS.map((n) => [n, sha(release[n])])),
        known: [Object.fromEntries(Object.entries(known).map(([n, b]) => [n, sha(b!)]))],
      },
    },
  };
}

const at = (name: string) => join(dir, name);
const bytesOf = (name: string) => readFile(at(name));
const envText = () => readFile(at('.env'), 'utf8');
const record = async () =>
  JSON.parse(await readFile(at(RECORD), 'utf8')) as {
    version: string;
    files: Record<string, string>;
    scripts?: Record<string, string>;
  };
const oldRecord = (scripts?: Partial<Record<Script, Buffer>>): string =>
  JSON.stringify({
    version: '1.0.0',
    files: composeHashes(oldCompose),
    ...(scripts
      ? { scripts: Object.fromEntries(Object.entries(scripts).map(([n, b]) => [n, sha(b!)])) }
      : {}),
  }) + '\n';
const events = () =>
  vi
    .mocked(console.log)
    .mock.calls.map(([line]) => JSON.parse(String(line)) as Record<string, unknown>);
const warningText = () => ({
  event: JSON.stringify(events().filter((e) => e.event === 'bundle-classified')),
  summary: vi
    .mocked(console.error)
    .mock.calls.map(([line]) => String(line))
    .join('\n'),
});

async function put(name: string, bytes: Buffer, mode = 0o755): Promise<void> {
  await writeFile(at(name), bytes);
  await chmod(at(name), mode);
}

function setArgv(...args: string[]): void {
  process.argv = ['node', 'updater', ...args];
}
const publicArgs = (...extra: string[]) =>
  setArgv(
    '--install-dir',
    dir,
    '--manifest',
    'https://release.test/release.json',
    '--version',
    target,
    ...extra,
  );

/** Every entry under the install directory, with the bytes of each regular file. */
async function tree(root = dir): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  for (const name of (await readdir(root)).sort()) {
    const path = join(root, name);
    const info = await lstat(path);
    if (info.isDirectory()) {
      out[`${name}/`] = '';
      for (const [k, v] of Object.entries(await tree(path))) out[`${name}/${k}`] = v;
    } else out[name] = info.isFile() ? (await readFile(path)).toString('base64') : 'special';
  }
  return out;
}

const liveRun = (metadata: Record<string, unknown>) =>
  ({
    id: 'new-run',
    fromVersion: '1.0.0',
    toVersion: '9.9.9',
    channel: 'public',
    startedAt: new Date(),
    phase: 'verify',
    metadata,
  }) as never;

/** Runs `hook` before every write into the install directory itself (not its staging or backup). */
function onRootWrite(hook: (name: string, bytes: Buffer) => void) {
  const original = InstallDirectory.prototype.atomic;
  return vi.spyOn(InstallDirectory.prototype, 'atomic').mockImplementation(async function (
    this: InstallDirectory,
    name,
    bytes,
    owner,
  ) {
    if (readlinkSync(dirname(this.path(name))) === realpathSync(dir)) hook(name, bytes);
    return original.call(this, name, bytes, owner);
  });
}

beforeEach(async () => {
  argv = process.argv;
  dir = await mkdtemp(join(tmpdir(), 'scripts-upgrade-'));
  outside = await mkdtemp(join(tmpdir(), 'scripts-outside-'));
  target = '9.9.9';
  channel = 'public';
  runIds = ['new-run', 'later-run'];
  journalled = {};
  release = Object.fromEntries(SCRIPTS.map((n) => [n, script(`release ${n}`)])) as Record<
    Script,
    Buffer
  >;
  known = {};
  for (const name of COMPOSE) await writeFile(at(name), oldCompose);
  await writeFile(
    at('.env'),
    `HAIVE_VERSION=1.0.0\nUNRELATED=${randomBytes(12).toString('hex')}\n`,
  );
  publicArgs();
  vi.stubEnv('DATABASE_URL', 'postgres://isolated');
  vi.stubEnv('REDIS_URL', 'redis://isolated');
  vi.stubEnv('DOCKER_CONFIG', '/ambient');
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
  let maintenance = 'normal';
  h.config.getFresh.mockImplementation(async () => maintenance);
  h.config.set.mockImplementation(async (_key: string, value: string) => {
    maintenance = value;
  });
  vi.mocked(journal.tryLock).mockResolvedValue(true);
  vi.mocked(journal.recordRunError).mockResolvedValue(undefined);
  vi.mocked(journal.recordAttempt).mockResolvedValue(undefined);
  vi.mocked(journal.findLiveRun).mockResolvedValue(null);
  vi.mocked(journal.lastDoneChannel).mockResolvedValue(null);
  vi.mocked(journal.readFoundState).mockResolvedValue('normal');
  vi.mocked(journal.startRun).mockImplementation(async (_sql, entry) => {
    journalled = { ...entry.metadata };
    return runIds.shift()!;
  });
  vi.mocked(journal.mergeMetadata).mockImplementation(async (_sql, _id, patch) => {
    Object.assign(journalled, structuredClone(patch));
  });
  vi.spyOn(images, 'readImageSettings').mockImplementation(async () => ({
    HAIVE_API_IMAGE: channel === 'public' ? '' : pinned('api'),
    HAIVE_WORKER_IMAGE: channel === 'public' ? '' : pinned('worker'),
    HAIVE_WEB_IMAGE: channel === 'public' ? '' : pinned('web'),
    HAIVE_CHANNEL: channel,
    DOCKER_CONFIG: channel === 'public' ? '' : join(dir, '.docker'),
    HAIVE_CHANNEL_REGISTRY: channel === 'public' ? '' : 'private',
    HAIVE_INSTALL_ID: '',
    HAIVE_OWN_MODULES_HOST_DIR: '',
    HAIVE_BUILDER_IMAGE: '',
    HAIVE_OWN_MODULES_REBUILD_WEB: '',
  }));
  vi.spyOn(images, 'prepareImages').mockResolvedValue(images.emptyOverrides());
  vi.spyOn(dk, 'requireNoRunningOneShots').mockResolvedValue(undefined);
  vi.spyOn(dk, 'localImages').mockResolvedValue([
    ...['1.0.0', '9.9.9'].flatMap((version) =>
      (['api', 'worker', 'web'] as const).map((s) =>
        images.imageFor(s, version, REGISTRY, images.emptyOverrides()),
      ),
    ),
    pinned('api'),
    pinned('worker'),
    pinned('web'),
  ]);
  vi.spyOn(dk, 'readReleaseManifestImage').mockImplementation(async () => ({
    text: JSON.stringify(manifest()),
    bundle: new Map(COMPOSE.map((n) => [n, newCompose])),
    scripts: new Map(SCRIPTS.map((n) => [n, release[n]])),
  }));
  vi.spyOn(dk, 'validateCompose').mockResolvedValue(undefined);
  vi.spyOn(dk, 'composeUp').mockResolvedValue(undefined as never);
  vi.spyOn(dk, 'composeStop').mockResolvedValue(undefined as never);
  vi.spyOn(dk, 'snapshotVolume').mockResolvedValue(undefined as never);
  vi.spyOn(dk, 'runOneShot').mockResolvedValue('');
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string) =>
      String(url).endsWith('/version')
        ? new Response(JSON.stringify({ version: target, migrationHead: HEAD }))
        : new Response(JSON.stringify(manifest())),
    ),
  );
});

afterEach(async () => {
  process.argv = argv;
  vi.restoreAllMocks();
  vi.clearAllMocks();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  await rm(dir, { recursive: true, force: true });
  await rm(outside, { recursive: true, force: true });
});

/** An upgrade that succeeded and swapped the compose files, so a script assertion that follows fails
 * for what happened to the scripts and not because the run never got there. */
async function upgraded(): Promise<void> {
  const code = await main();
  expect(code, JSON.stringify(events())).toBe(0);
  for (const name of COMPOSE) expect(await bytesOf(name)).toEqual(newCompose);
}

describe('1: a script equal to its recorded hash', () => {
  it.each(SCRIPTS)(
    '%s is replaced with the release bytes, keeping mode and owner',
    async (name) => {
      const installed = script(`recorded ${name}`);
      await put(name, installed, 0o750);
      if (process.getuid?.() === 0) await chown(at(name), 65534, 65534);
      const before = await stat(at(name));
      await writeFile(at(RECORD), oldRecord({ [name]: installed }));

      await upgraded();

      expect(await bytesOf(name)).toEqual(release[name]);
      const after = await stat(at(name));
      expect([after.mode, after.uid, after.gid]).toEqual([before.mode, before.uid, before.gid]);
      expect((await record()).scripts).toEqual({ [name]: sha(release[name]) });
    },
  );
});

describe('2: a recognised script', () => {
  it.each(SCRIPTS)('%s listed in bundle.scripts.known is replaced', async (name) => {
    known = { [name]: script(`earlier release ${name}`) };
    await put(name, known[name]!, 0o700);

    await upgraded();

    expect(await bytesOf(name)).toEqual(release[name]);
    expect((await stat(at(name))).mode & 0o777).toBe(0o700);
    expect((await record()).scripts).toEqual({ [name]: sha(release[name]) });
  });

  it.each(SCRIPTS)('%s written by an earlier installer is replaced', async (name) => {
    expect(recogniseLegacyScript(name, legacy(LEGACY[name])).recognised).toBe(true);
    await put(name, legacy(LEGACY[name]));

    await upgraded();

    expect(await bytesOf(name)).toEqual(release[name]);
    expect((await record()).scripts).toEqual({ [name]: sha(release[name]) });
  });
});

describe('3: an edited script', () => {
  it.each(['uninstall.sh', 'haive.ps1', 'uninstall.ps1'] as const)(
    '%s is left as it is, named in both warnings and left out of the record',
    async (name) => {
      const edited = Buffer.concat([legacy(LEGACY[name]), Buffer.from('# my edit\n')]);
      await put(name, edited, 0o700);
      await put('haive', legacy(LEGACY.haive));

      await upgraded();

      expect(await bytesOf(name)).toEqual(edited);
      const warned = warningText();
      expect(warned.event).toContain(name);
      expect(warned.summary).toContain(name);
      expect((await record()).scripts).toEqual({ haive: sha(release.haive) });
    },
  );

  it('haive, edited since it was recorded, is left as it is and dropped from the record', async () => {
    const installed = script('recorded haive');
    const other = script('recorded uninstall');
    const edited = Buffer.concat([installed, Buffer.from('# my edit\n')]);
    await put('haive', edited);
    await put('uninstall.sh', other);
    await writeFile(at(RECORD), oldRecord({ haive: installed, 'uninstall.sh': other }));

    await upgraded();

    expect(await bytesOf('haive')).toEqual(edited);
    expect((await record()).scripts).toEqual({ 'uninstall.sh': sha(release['uninstall.sh']) });
  });

  it('is replaced under --replace-modified-bundle and its backup survives pruning', async () => {
    const edited = script('operator edit');
    await put('uninstall.sh', edited, 0o700);
    publicArgs('--replace-modified-bundle');

    await upgraded();

    expect(await bytesOf('uninstall.sh')).toEqual(release['uninstall.sh']);
    const previous = '.haive-upgrade/new-run/previous';
    expect(await bytesOf(`${previous}/uninstall.sh`)).toEqual(edited);
    expect(await readFile(at(`${previous}/.haive-backup-kind`), 'utf8')).toBe('modified\n');

    target = '9.9.10';
    vi.mocked(dk.localImages).mockResolvedValue(
      (['api', 'worker', 'web'] as const).map((s) =>
        images.imageFor(s, '9.9.9', REGISTRY, images.emptyOverrides()),
      ),
    );
    publicArgs();
    expect(await main(), JSON.stringify(events())).toBe(0);
    expect(await bytesOf(`${previous}/uninstall.sh`)).toEqual(edited);
  });
});

describe('4: a script that is not there to replace', () => {
  it('is never created', async () => {
    await put('haive', legacy(LEGACY.haive));

    await upgraded();

    for (const name of SCRIPTS.filter((n) => n !== 'haive'))
      await expect(lstat(at(name))).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('a link, a directory or a pipe at a script name is left alone while the rest is swapped', async () => {
    const linked = script('linked');
    const source = join(outside, 'uninstall.sh');
    await writeFile(source, linked);
    await symlink(source, at('uninstall.sh'));
    await mkdir(at('haive.ps1'));
    execFileSync('mkfifo', [at('uninstall.ps1')]);
    await put('haive', legacy(LEGACY.haive));
    await writeFile(at(RECORD), oldRecord({ 'uninstall.sh': linked }));

    await upgraded();

    expect(await bytesOf('haive')).toEqual(release.haive);
    expect((await lstat(at('uninstall.sh'))).isSymbolicLink()).toBe(true);
    expect(await readFile(source)).toEqual(linked);
    expect((await lstat(at('haive.ps1'))).isDirectory()).toBe(true);
    expect(await readdir(at('haive.ps1'))).toEqual([]);
    expect((await lstat(at('uninstall.ps1'))).isFIFO()).toBe(true);
    expect((await record()).scripts).toEqual({ haive: sha(release.haive) });
  });
});

describe('5: --check', () => {
  it('writes nothing in the install directory', async () => {
    const fork = legacy(LEGACY.haive).toString().replace('martinambrus/haive', 'someone/fork');
    await put('haive', Buffer.from(fork));
    await put('uninstall.sh', script('edited'));
    await writeFile(at(RECORD), oldRecord());
    const before = await tree();
    publicArgs('--check', '--replace-modified-bundle');

    expect(await main(), JSON.stringify(events())).toBe(0);

    expect(await tree()).toEqual(before);
    expect(journal.startRun).not.toHaveBeenCalled();
    expect(journal.mergeMetadata).not.toHaveBeenCalled();
    expect(journal.recordAttempt).not.toHaveBeenCalled();
  });
});

describe('6: the new record', () => {
  it('lists the replaced and the already current scripts and no other', async () => {
    await put('haive', legacy(LEGACY.haive));
    await put('uninstall.sh', release['uninstall.sh']);
    await put('haive.ps1', script('edited'));

    await upgraded();

    expect((await record()).scripts).toEqual({
      haive: sha(release.haive),
      'uninstall.sh': sha(release['uninstall.sh']),
    });
  });

  it.each(['no script', 'only an edited script'])(
    'has no scripts key with %s installed',
    async (installed) => {
      const edited = installed !== 'no script';
      if (edited) await put('uninstall.sh', script('edited'));

      await upgraded();

      expect(await record()).not.toHaveProperty('scripts');
      if (edited) expect(warningText().summary).toContain('uninstall.sh');
    },
  );
});

describe('7: the repository a fork install came from', () => {
  const forkOf = (slug: string) =>
    Buffer.from(legacy(LEGACY.haive).toString().replace('martinambrus/haive', slug));
  const repoLines = async () => (await envText()).match(/^HAIVE_REPO=.*$/gm) ?? [];

  it('is added to .env once, before the script that named it is swapped', async () => {
    await put('haive', forkOf('someone/fork'));
    const atSwap: string[] = [];
    onRootWrite((name) => {
      if (name === 'haive') atSwap.push(readFileSync(at('.env'), 'utf8'));
    });

    await upgraded();

    expect(await repoLines()).toEqual(['HAIVE_REPO=someone/fork']);
    expect(await bytesOf('haive')).toEqual(release.haive);
    expect(atSwap, 'no write of haive went through InstallDirectory.atomic').not.toHaveLength(0);
    for (const env of atSwap) expect(env).toMatch(/^HAIVE_REPO=someone\/fork$/m);
  });

  it('is not added when .env already names one', async () => {
    await writeFile(at('.env'), `${await envText()}HAIVE_REPO=other/kept\n`);
    await put('haive', forkOf('someone/fork'));

    await upgraded();

    expect(await bytesOf('haive')).toEqual(release.haive);
    expect(await repoLines()).toEqual(['HAIVE_REPO=other/kept']);
  });

  it.each(['../fork', 'someone/..', './fork', 'someone/.'])(
    'is not written for the slug %s',
    async (slug) => {
      const bytes = forkOf(slug);
      expect(recogniseLegacyScript('haive', bytes)).toEqual({ recognised: true, repo: slug });
      await put('haive', bytes);

      await upgraded();

      expect(await bytesOf('haive')).toEqual(release.haive);
      expect(await repoLines()).toEqual([]);
    },
  );
});

describe('8: a failure after the swap', () => {
  /** A CRLF script with a BOM: recognised through normalisation, restored as the raw bytes. */
  const raw = (name: Script) =>
    Buffer.from(`\uFEFF${legacy(LEGACY[name]).toString().replaceAll('\n', '\r\n')}`);

  async function install(): Promise<void> {
    await put('haive', raw('haive'), 0o750);
    await put('uninstall.sh', raw('uninstall.sh'), 0o700);
    await writeFile(at(RECORD), oldRecord());
  }

  async function expectOriginals(): Promise<void> {
    expect(await bytesOf('haive')).toEqual(raw('haive'));
    expect(await bytesOf('uninstall.sh')).toEqual(raw('uninstall.sh'));
    expect((await stat(at('haive'))).mode & 0o777).toBe(0o750);
    expect((await stat(at('uninstall.sh'))).mode & 0o777).toBe(0o700);
    expect(await readFile(at(RECORD), 'utf8')).toBe(oldRecord());
    for (const name of COMPOSE) expect(await bytesOf(name)).toEqual(oldCompose);
  }

  it('rolls the scripts and the record back', async () => {
    await install();
    let swapped: Buffer | undefined;
    vi.mocked(dk.composeUp).mockImplementationOnce(async () => {
      swapped = readFileSync(at('haive'));
      throw new Error('compose up failed');
    });

    expect(await main(), JSON.stringify(events())).toBe(5);

    expect(swapped).toEqual(release.haive);
    await expectOriginals();
  });

  it('recovers on the next run from a crash between two script renames', async () => {
    await install();
    let written = 0;
    let dead = false;
    const fault = onRootWrite((name) => {
      if (!dead && (SCRIPTS as readonly string[]).includes(name)) dead = ++written === 2;
      if (dead) throw new Error('updater died');
    });

    const code = await main();
    expect(dead, 'the second script rename was never reached').toBe(true);
    expect(code).not.toBe(0);
    const half = [await bytesOf('haive'), await bytesOf('uninstall.sh')];
    expect(
      half.filter((b) => b.equals(release.haive) || b.equals(release['uninstall.sh'])),
    ).toHaveLength(1);
    fault.mockRestore();

    vi.mocked(journal.findLiveRun).mockResolvedValue(liveRun(journalled));
    expect(await main(), JSON.stringify(events())).toBe(0);

    await expectOriginals();
  });
});

/** Bytes an upgrade by the v0.3.0 updater left behind, captured from that code before this change:
 * the journal metadata and the install's files as they were when the new containers were started. */
describe('9: a journal and record written by the v0.3.0 updater', () => {
  interface Capture {
    metadata: { bundle: BundleState; [key: string]: unknown };
    oldRecord: string;
    swappedRecord: string;
    release: unknown;
    backup: Record<string, string>;
  }
  const capture = JSON.parse(
    readFileSync(join(FIXTURES, 'scripts-upgrade/v030-journal.json'), 'utf8'),
  ) as Capture;
  const before: Record<string, Buffer> = Object.fromEntries(COMPOSE.map((n) => [n, oldCompose]));

  async function lay(files: Record<string, Buffer>, recordText: string): Promise<void> {
    const backup = at(capture.metadata.bundle.backupDir);
    await mkdir(backup, { recursive: true });
    for (const [name, text] of Object.entries(capture.backup))
      await writeFile(join(backup, name), text);
    for (const [name, bytes] of Object.entries(files)) await writeFile(at(name), bytes);
    await writeFile(at(RECORD), recordText);
  }

  it('is rolled back to a byte-identical old record', async () => {
    await lay(Object.fromEntries(COMPOSE.map((n) => [n, newCompose])), capture.swappedRecord);
    vi.mocked(journal.findLiveRun).mockResolvedValue(liveRun(capture.metadata));
    setArgv('--install-dir', dir);

    expect(await main(), JSON.stringify(events())).toBe(0);

    expect(await readFile(at(RECORD), 'utf8')).toBe(capture.oldRecord);
    for (const name of COMPOSE) expect(await bytesOf(name)).toEqual(before[name]);
  });

  it('swaps to a byte-identical record and back from the journalled state', async () => {
    await lay(before, capture.oldRecord);
    const staged = at('.haive-upgrade/pending/new');
    await mkdir(staged, { recursive: true });
    for (const name of COMPOSE) await writeFile(join(staged, name), newCompose);
    const compose = { dir, files: [...COMPOSE] };
    const state = capture.metadata.bundle;

    await swapBundle(compose, state, '9.9.9');
    expect(await readFile(at(RECORD), 'utf8')).toBe(capture.swappedRecord);
    await restoreBundle(compose, state);
    expect(await readFile(at(RECORD), 'utf8')).toBe(capture.oldRecord);
  });

  it('is what a target without scripts still writes', async () => {
    await lay(before, capture.oldRecord);
    const staged = at('.haive-upgrade/pending/new');
    await mkdir(staged, { recursive: true });
    for (const name of COMPOSE) await writeFile(join(staged, name), newCompose);
    const compose = { dir, files: [...COMPOSE] };

    const state = await backupBundle(compose, 'again', parseReleaseManifest(capture.release));
    await swapBundle(compose, state, '9.9.9');

    expect(await readFile(at(RECORD), 'utf8')).toBe(capture.swappedRecord);
  });
});

describe('10: the arguments the generated helpers pass', () => {
  const helpers = JSON.parse(
    readFileSync(join(FIXTURES, 'scripts-upgrade/helper-argv.json'), 'utf8'),
  ) as {
    public: string[];
    channel: string[];
    shapes: { name: string; install: 'public' | 'channel'; extra: string[] }[];
  };

  it.each(helpers.shapes)('accepts $name', async ({ install, extra }) => {
    if (install === 'channel') channel = 'acme';
    if (extra.includes('--change-channel'))
      vi.mocked(journal.lastDoneChannel).mockResolvedValue('public');
    await put('haive', legacy(LEGACY.haive));
    setArgv(...helpers[install].map((a) => a.replace('{install}', dir)), ...extra);

    await upgraded();
  });
});

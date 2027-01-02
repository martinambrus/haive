import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtemp, open, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer, type AddressInfo } from 'node:net';
const h = vi.hoisted(() => ({
  sql: Object.assign(vi.fn(), { end: vi.fn(), options: { parsers: {}, serializers: {} } }),
  initialize: vi.fn(),
  dockerExec: vi.fn(),
  setConfig: vi.fn(),
  getFreshConfig: vi.fn(),
}));
vi.mock('node:child_process', () => ({
  execFile: Object.assign(vi.fn(), {
    [Symbol.for('nodejs.util.promisify.custom')]: h.dockerExec,
  }),
}));
vi.mock('postgres', () => ({ default: vi.fn(() => h.sql) }));
import postgres from 'postgres';
vi.mock('@haive/shared', async (original) => ({
  ...(await original<typeof import('@haive/shared')>()),
  configService: { initialize: h.initialize, set: h.setConfig, getFresh: h.getFreshConfig },
}));
vi.mock('./journal.js', async (original) => ({
  formatAttemptError: (await original<typeof import('./journal.js')>()).formatAttemptError,
  ensureJournal: vi.fn(),
  enterPhase: vi.fn(),
  recordFoundState: vi.fn(),
  readFoundState: vi.fn(),
  finishRun: vi.fn(),
  findLiveRun: vi.fn(),
  lastDoneChannel: vi.fn(),
  recordRunError: vi.fn(),
  mergeMetadata: vi.fn(),
  recordAttempt: vi.fn(),
  startRun: vi.fn(),
  tryLock: vi.fn(),
}));
vi.mock('./run.js', async (original) => ({
  ...(await original<typeof import('./run.js')>()),
  readEnvVar: vi.fn(),
  resume: vi.fn(),
  rollback: vi.fn(),
  phaseDraining: vi.fn(),
  phaseMaintenance: vi.fn(),
  phaseSnapshot: vi.fn(),
  recordSnapshot: vi.fn(),
  phaseMigrate: vi.fn(),
  phaseVerify: vi.fn(),
  phaseCommit: vi.fn(),
}));
import { main } from './cli.js';
import { UpgradeRefusal } from './refusal.js';
import { STACK_LOCK_BEAT_MS, StackLock } from './stack-lock.js';
import * as images from './images.js';
import * as install from './install-files.js';
import * as dk from './docker.js';
import * as journal from './journal.js';
import * as run from './run.js';
import { backupBundle, swapBundle } from './bundle-swap.js';
import { bundleHash, stageBundle } from './bundle.js';
import { assertStackLease } from './lease-fence.js';
import { parseReleaseManifest } from '@haive/shared/release';

// The other party is simulated at protocol level on purpose. The lock module is imported only to
// watch the updater's own beats.
const LOCK = '.haive-stack-lock';
const manifest = {
  manifestVersion: 1,
  channel: 'public',
  version: '9.9.9',
  builtAt: '2026-11-14',
  migrationHead: '0221',
};
const settings: images.ImageSettings = {
  HAIVE_API_IMAGE: '',
  HAIVE_WORKER_IMAGE: '',
  HAIVE_WEB_IMAGE: '',
  HAIVE_CHANNEL: 'public',
  DOCKER_CONFIG: '',
  HAIVE_CHANNEL_REGISTRY: '',
  HAIVE_INSTALL_ID: '',
  HAIVE_OWN_MODULES_HOST_DIR: '',
  HAIVE_BUILDER_IMAGE: '',
  HAIVE_OWN_MODULES_REBUILD_WEB: '',
};
const record = (token: string, holder: string, seq: number): string =>
  `${JSON.stringify({ v: 1, token, holder, startedAt: '2026-11-21T10:00:00.000Z', seq })}\n`;
const liveRun = {
  id: 'live',
  fromVersion: '1.0.0',
  toVersion: '9.9.9',
  channel: 'public',
  startedAt: new Date(),
  phase: 'migrate',
  metadata: { migrationHead: '0221' },
};

let dir: string;
let lock: string;
let argv: string[];
let ext: { token: string; seq: number };
const rawJson = (text: string) => JSON.parse(text) as { holder: string; token: string };
const heldBy = async (): Promise<string | null> => {
  try {
    return rawJson(await readFile(lock, 'utf8')).holder;
  } catch {
    return null;
  }
};
// A held lock must refuse a second exclusive create of the same name.
const exclusionHolds = async (): Promise<boolean> => {
  try {
    await (await open(lock, 'wx')).close();
    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EEXIST';
  }
};
const beat = async (): Promise<void> => {
  ext.seq += 1;
  await writeFile(lock, record(ext.token, 'extension', ext.seq));
};
const sleeps = { n: 0 };
const beatingSleep = async (): Promise<void> => {
  sleeps.n += 1;
  await beat();
};
const idleSleep = async (): Promise<void> => {
  sleeps.n += 1;
};
const events = (): string[] =>
  vi.mocked(console.log).mock.calls.map(([line]) => String(JSON.parse(String(line)).event));
const quick = { heartbeat: false, staleMs: 5, pollMs: 1, now: () => 0 };

beforeEach(async () => {
  vi.resetAllMocks();
  h.dockerExec.mockResolvedValue({ stdout: '' });
  dir = await mkdtemp(join(tmpdir(), 'rbr-lock-'));
  lock = join(dir, LOCK);
  ext = { token: randomBytes(16).toString('hex'), seq: 1 };
  sleeps.n = 0;
  await writeFile(join(dir, '.env'), `JWT_SECRET=${randomBytes(24).toString('hex')}\n`);
  await writeFile(join(dir, 'docker-compose.yml'), 'services: {}\n');
  await writeFile(join(dir, 'docker-compose.run.yml'), 'services: {}\n');
  argv = process.argv;
  process.argv = [
    'node',
    'updater',
    '--install-dir',
    dir,
    '--manifest',
    'https://release.test/release.json',
    '--version',
    '9.9.9',
    '--postgres-volume',
    'vol',
  ];
  vi.mocked(postgres)
    .mockReset()
    .mockReturnValue(h.sql as never);
  vi.stubEnv('DATABASE_URL', 'postgres://isolated');
  vi.stubEnv('REDIS_URL', 'redis://isolated');
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => new Response(JSON.stringify(manifest))),
  );
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(images, 'readImageSettings').mockResolvedValue({ ...settings });
  vi.spyOn(images, 'prepareImages').mockResolvedValue(images.emptyOverrides());
  vi.spyOn(dk, 'localImages').mockResolvedValue(
    (['api', 'worker', 'web'] as const).map((host) =>
      images.imageFor(host, '1.0.0', 'ghcr.io/martinambrus'),
    ),
  );
  vi.mocked(journal.tryLock).mockResolvedValue(true);
  vi.mocked(journal.findLiveRun).mockResolvedValue(null);
  vi.mocked(journal.lastDoneChannel).mockResolvedValue(null);
  vi.mocked(journal.startRun).mockResolvedValue('new-run');
  vi.mocked(journal.readFoundState).mockResolvedValue(null);
  vi.mocked(journal.finishRun).mockImplementation(assertStackLease);
  vi.mocked(journal.recordRunError).mockResolvedValue(undefined);
  vi.mocked(run.phaseVerify).mockResolvedValue(true);
  vi.mocked(run.phaseSnapshot).mockResolvedValue('dump.sql');
  vi.mocked(run.readEnvVar).mockResolvedValue('1.0.0');
  h.sql.end.mockResolvedValue(undefined);
});
afterEach(async () => {
  process.argv = argv;
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.clearAllMocks();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  await rm(dir, { recursive: true, force: true });
});

describe('race, updater side: another holder of the install stack lock', () => {
  it('refuses with install-locked before any run, drain or snapshot, leaving the record alone', async () => {
    await writeFile(lock, record(ext.token, 'extension', ext.seq));
    expect(await main({ stackLock: { ...quick, sleep: beatingSleep } })).toBe(3);
    expect(journal.startRun).not.toHaveBeenCalled();
    expect(run.phaseDraining).not.toHaveBeenCalled();
    expect(run.phaseSnapshot).not.toHaveBeenCalled();
    expect(journal.recordAttempt).toHaveBeenCalledWith(
      h.sql,
      expect.objectContaining({ status: 'refused', metadata: { refusal: 'install-locked' } }),
    );
    expect(await readFile(lock, 'utf8')).toBe(record(ext.token, 'extension', ext.seq));
    expect((await readdir(dir)).sort()).toEqual(
      ['.env', LOCK, 'docker-compose.run.yml', 'docker-compose.yml'].sort(),
    );
  });
  it('never breaks a holder that keeps beating, however often it is observed', async () => {
    await writeFile(lock, record(ext.token, 'extension', ext.seq));
    const inode = (await stat(lock)).ino;
    for (let i = 0; i < 4; i++) {
      expect(await main({ stackLock: { ...quick, sleep: beatingSleep } })).toBe(3);
      // Checked after every run: a move-aside and restore alternates between two inode numbers.
      expect((await stat(lock)).ino).toBe(inode);
    }
    expect(rawJson(await readFile(lock, 'utf8')).token).toBe(ext.token);
    expect(run.phaseSnapshot).not.toHaveBeenCalled();
  });
});

describe('race, other direction: the updater lock is exclusive for the whole run', () => {
  const opts = { stackLock: { ...quick, sleep: idleSleep } };
  const seen: Array<[string, string | null, boolean]> = [];
  const probe = (phase: string) => async () => {
    seen.push([phase, await heldBy(), await exclusionHolds()]);
  };
  beforeEach(() => {
    seen.length = 0;
  });
  it('holds as updater through snapshot, migrate and verify', async () => {
    vi.mocked(run.phaseSnapshot).mockImplementation(async () => {
      await probe('snapshot')();
      return 'dump.sql';
    });
    vi.mocked(run.phaseMigrate).mockImplementation(probe('migrate'));
    vi.mocked(run.phaseVerify).mockImplementation(async () => {
      await probe('verify')();
      return true;
    });
    expect(await main(opts)).toBe(0);
    expect(seen).toEqual([
      ['snapshot', 'updater', true],
      ['migrate', 'updater', true],
      ['verify', 'updater', true],
    ]);
  });
  it('still holds while a failed verify is rolled back', async () => {
    vi.mocked(run.phaseVerify).mockResolvedValue(false);
    vi.mocked(run.rollback).mockImplementation(probe('rollback'));
    expect(await main(opts)).toBe(5);
    expect(seen).toEqual([['rollback', 'updater', true]]);
  });
});

describe('rollback holds survive a second journal failure', () => {
  it.each(['found-state read', 'state write'])(
    'exits 6 and resumes the existing running row after a failed %s and error write',
    async (failure) => {
      const actual = await vi.importActual<typeof import('./run.js')>('./run.js');
      vi.mocked(run.rollback).mockImplementation(actual.rollback);
      vi.mocked(run.resume).mockImplementation(actual.resume);
      vi.mocked(run.phaseVerify).mockResolvedValue(false);
      const row: journal.UpgradeRun = {
        ...liveRun,
        id: 'new-run',
        phase: 'verify',
        status: 'running',
        error: null,
      };
      // The durable row was inserted before any hold; failing to append an error must not retire it.
      vi.mocked(journal.startRun).mockImplementation(async () => {
        vi.mocked(journal.findLiveRun).mockImplementation(async () =>
          row.status === 'running' ? row : null,
        );
        return row.id;
      });
      vi.mocked(journal.finishRun).mockImplementation(async (_sql, _id, status) => {
        row.status = status;
      });
      Object.assign(h.sql, {
        reserve: vi.fn(async () =>
          Object.assign(
            vi.fn(async () => []),
            { release: vi.fn() },
          ),
        ),
      });
      let stored = 'maintenance';
      h.setConfig.mockImplementation(async (_key, state: string) => {
        stored = state;
      });
      vi.mocked(journal.readFoundState).mockResolvedValue('normal');
      if (failure === 'found-state read') {
        vi.mocked(journal.readFoundState).mockRejectedValueOnce(
          new Error('found-state read failed'),
        );
      } else {
        h.setConfig.mockRejectedValueOnce(new Error('state write failed'));
      }
      vi.mocked(journal.recordRunError).mockRejectedValueOnce(new Error('error write failed'));
      const opts = { stackLock: { ...quick, sleep: idleSleep } };

      expect(await main(opts)).toBe(6);
      expect(row.status).toBe('running');
      expect(journal.finishRun).not.toHaveBeenCalled();
      expect(journal.recordRunError).toHaveBeenCalledWith(
        h.sql,
        row.id,
        expect.stringContaining(`${failure} failed`),
      );
      expect(events()).toContain('rollback-failed');
      expect(stored).toBe('maintenance');

      expect(await main(opts)).toBe(0);
      expect(run.resume).toHaveBeenCalledWith(expect.objectContaining({ runId: row.id }), 'verify');
      expect(journal.startRun).toHaveBeenCalledTimes(1);
      expect(h.setConfig).toHaveBeenLastCalledWith(expect.anything(), 'normal');
      expect(stored).toBe('normal');
      expect(row.status).toBe('rolled_back');
    },
  );
});

describe('real recovery under stack lease proofs', () => {
  const opts = { stackLock: { ...quick, sleep: idleSleep } };
  const interrupted = async () => {
    const compose = { dir, files: ['docker-compose.yml', 'docker-compose.run.yml'] };
    const payload = new Map(
      compose.files.map((name) => [name, Buffer.from('services: {new: {}}\n')]),
    );
    const target = parseReleaseManifest({
      ...manifest,
      bundle: {
        files: Object.fromEntries([...payload].map(([name, bytes]) => [name, bundleHash(bytes)])),
        known: [],
        env: [],
      },
    });
    const bundle = await backupBundle(compose, 'live', target);
    await stageBundle(compose, target.bundle!, payload);
    await swapBundle(compose, bundle, target.version);
    vi.mocked(journal.findLiveRun).mockResolvedValue({
      ...liveRun,
      metadata: { ...liveRun.metadata, bundle },
    } as never);
    const actual = await vi.importActual<typeof run>('./run.js');
    vi.mocked(run.resume).mockImplementation(actual.resume);
    return bundle;
  };

  it.each(['before-resume', 'after-restore'] as const)(
    'finishes reverse recovery with an unproven record %s',
    async (point) => {
      await interrupted();
      const unprove = async () => writeFile(lock, '{');
      if (point === 'before-resume')
        vi.mocked(images.readImageSettings).mockImplementationOnce(async () => {
          await unprove();
          return { ...settings };
        });
      else {
        const atomic = install.InstallDirectory.prototype.atomic;
        vi.spyOn(install.InstallDirectory.prototype, 'atomic').mockImplementation(async function (
          this: install.InstallDirectory,
          ...args
        ) {
          await atomic.call(this, ...args);
          if (args[0] === '.env') await unprove();
        });
      }
      expect(await main(opts)).toBe(0);
      expect(await readFile(join(dir, 'docker-compose.yml'), 'utf8')).toBe('services: {}\n');
      expect(h.dockerExec.mock.calls.some(([, args]) => args.includes('--remove-orphans'))).toBe(
        true,
      );
      expect(journal.finishRun).toHaveBeenCalledWith(
        h.sql,
        'live',
        'rolled_back',
        expect.any(String),
      );
      expect(journal.recordRunError).not.toHaveBeenCalled();
      expect(events()).toContain('rolled-back');
      expect(await readFile(lock, 'utf8')).toBe('{');
    },
  );

  it.each(['entry', 'after-restore'] as const)(
    'expires an unproven reverse resume at %s before further mutations',
    async (point) => {
      vi.useFakeTimers();
      await interrupted();
      const expire = async () => {
        await writeFile(lock, '{');
        await vi.advanceTimersByTimeAsync(20);
      };
      if (point === 'entry')
        vi.mocked(images.readImageSettings).mockImplementationOnce(async () => {
          await expire();
          return { ...settings };
        });
      else {
        const atomic = install.InstallDirectory.prototype.atomic;
        vi.spyOn(install.InstallDirectory.prototype, 'atomic').mockImplementation(async function (
          this: install.InstallDirectory,
          ...args
        ) {
          await atomic.call(this, ...args);
          if (args[0] === '.env') await expire();
        });
      }
      expect(
        await main({
          stackLock: { ...quick, staleMs: 20, now: () => Date.now(), sleep: idleSleep },
        }),
      ).toBe(3);
      if (point === 'entry') expect(run.resume).not.toHaveBeenCalled();
      expect(h.dockerExec.mock.calls.some(([, args]) => args.includes('--remove-orphans'))).toBe(
        false,
      );
      expect(journal.finishRun).not.toHaveBeenCalled();
      expect(journal.recordRunError).not.toHaveBeenCalled();
      expect(journal.recordAttempt).not.toHaveBeenCalled();
      expect(await readFile(lock, 'utf8')).toBe('{');
      expect(events().filter((event) => event === 'stack-lock-lost')).toHaveLength(1);
    },
  );

  it('stops reverse recovery on a proven foreign record after restoring the bundle', async () => {
    await interrupted();
    const foreign = record(ext.token, 'extension', 1);
    const atomic = install.InstallDirectory.prototype.atomic;
    vi.spyOn(install.InstallDirectory.prototype, 'atomic').mockImplementation(async function (
      this: install.InstallDirectory,
      ...args
    ) {
      await atomic.call(this, ...args);
      if (args[0] === '.env') await writeFile(lock, foreign);
    });
    expect(await main(opts)).toBe(3);
    expect(await readFile(join(dir, 'docker-compose.yml'), 'utf8')).toBe('services: {}\n');
    expect(h.dockerExec.mock.calls.some(([, args]) => args.includes('--remove-orphans'))).toBe(
      false,
    );
    expect(journal.finishRun).not.toHaveBeenCalled();
    expect(journal.recordRunError).not.toHaveBeenCalled();
    expect(await readFile(lock, 'utf8')).toBe(foreign);
    expect(events()).toContain('stack-lock-lost');
  });

  it.each(['before-prune', 'during-prune', 'heartbeat-during-prune'] as const)(
    'keeps exit 0 and stops real pruning on lease loss %s after done',
    async (point) => {
      const bundle = await interrupted();
      vi.mocked(journal.findLiveRun).mockResolvedValue({
        ...liveRun,
        phase: 'commit',
        metadata: { ...liveRun.metadata, bundle },
      } as never);
      const proof = vi.spyOn(StackLock.prototype, 'assertOwned');
      const foreign = record(ext.token, 'extension', 1);
      let done = false;
      let displaced = false;
      let removed = 0;
      const lose = async () => {
        displaced = true;
        await writeFile(lock, foreign);
        if (point === 'heartbeat-during-prune')
          expect(await (proof.mock.contexts[0] as StackLock).beat()).toBe('lost');
      };
      vi.mocked(journal.finishRun).mockImplementation(async () => {
        await assertStackLease();
        done = true;
        if (point === 'before-prune') await lose();
      });
      const remove = install.InstallDirectory.prototype.remove;
      vi.spyOn(install.InstallDirectory.prototype, 'remove').mockImplementation(async function (
        this: install.InstallDirectory,
        name,
      ) {
        await remove.call(this, name);
        if (done) {
          removed++;
          if (!displaced) await lose();
        }
      });
      expect(await main(opts)).toBe(0);
      expect(journal.finishRun).toHaveBeenCalledExactlyOnceWith(h.sql, 'live', 'done');
      expect(removed).toBe(point === 'before-prune' ? 0 : 1);
      expect(await readdir(join(dir, '.haive-upgrade/pending/new'))).toHaveLength(
        point === 'before-prune' ? 2 : 1,
      );
      expect(await readFile(join(dir, bundle.backupDir, 'docker-compose.yml'), 'utf8')).toBe(
        'services: {}\n',
      );
      expect(await readFile(lock, 'utf8')).toBe(foreign);
      expect(events()).toEqual(
        expect.arrayContaining(['stack-lock-lost', 'bundle-prune-failed', 'done']),
      );
      expect(events()).not.toContain('refused');
      expect(events()).not.toContain('rolled-back');
      expect(journal.recordRunError).not.toHaveBeenCalled();
      expect(run.rollback).not.toHaveBeenCalled();
    },
  );

  it('keeps forward commit recovery strict for an unproven record', async () => {
    await interrupted();
    vi.mocked(journal.findLiveRun).mockResolvedValue({ ...liveRun, phase: 'commit' } as never);
    vi.mocked(images.readImageSettings).mockImplementationOnce(async () => {
      await writeFile(lock, '{');
      return { ...settings };
    });
    expect(await main(opts)).toBe(3);
    expect(run.resume).not.toHaveBeenCalled();
    expect(journal.finishRun).not.toHaveBeenCalled();
    expect(h.dockerExec.mock.calls.some(([, args]) => args[0] === 'run')).toBe(false);
    expect(events()).toContain('refused');
  });
});

describe('a long phase keeps the lock live', () => {
  it('rewrites the record on its own timer while a phase runs, with the default heartbeat', async () => {
    // Only the heartbeat's interval is faked; the lock's file operations stay real and are awaited.
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const beat = vi.spyOn(StackLock.prototype, 'beat');
    const seqs: number[] = [];
    vi.mocked(run.phaseSnapshot).mockImplementation(async () => {
      for (let tick = 0; tick < 3; tick++) {
        await vi.advanceTimersByTimeAsync(STACK_LOCK_BEAT_MS);
        // The tick starts one beat; wait for that beat, then read what it wrote.
        await beat.mock.results.at(-1)!.value;
        seqs.push((JSON.parse(await readFile(lock, 'utf8')) as { seq: number }).seq);
      }
      return 'dump.sql';
    });
    expect(await main({ stackLock: { sleep: idleSleep } })).toBe(0);
    expect(seqs).toEqual([2, 3, 4]);
    expect(await heldBy()).toBeNull();
  });
});

describe('every exit path releases the lock', () => {
  const opts = { stackLock: { ...quick, sleep: idleSleep } };
  let during: Array<string | null>;
  const mark = async () => {
    during.push(await heldBy());
  };
  beforeEach(() => {
    during = [];
    vi.mocked(journal.lastDoneChannel).mockImplementation(async () => {
      await mark();
      return null;
    });
  });
  const gone = async () => expect(await heldBy()).toBeNull();
  const files = async () => expect(await readdir(dir)).toHaveLength(3);

  it('exit 0', async () => {
    const sigint = process.listenerCount('SIGINT');
    const sigterm = process.listenerCount('SIGTERM');
    expect(await main(opts)).toBe(0);
    expect(process.listenerCount('SIGINT')).toBe(sigint);
    expect(process.listenerCount('SIGTERM')).toBe(sigterm);
    expect(during).toEqual(['updater']);
    await gone();
    await files();
  });
  it('preflight refusal 3', async () => {
    vi.mocked(journal.lastDoneChannel).mockImplementation(async () => {
      await mark();
      return 'other';
    });
    expect(await main(opts)).toBe(3);
    expect(during).toEqual(['updater']);
    await gone();
    await files();
  });
  it('a thrown error rejects and still releases', async () => {
    vi.spyOn(dk, 'localImages').mockImplementation(async () => {
      await mark();
      throw new Error('docker unreachable');
    });
    await expect(main(opts)).rejects.toThrow('docker unreachable');
    expect(during).toEqual(['updater', 'updater']);
    await gone();
    await files();
  });
  it.each(['migrate', 'commit', 'resume', 'resume-commit'] as const)(
    'journals a cleanup refusal and exits 3 without rollback during %s',
    async (phase) => {
      const refusal = new UpgradeRefusal(
        'updater-child-cleanup-failed',
        'could not stop migration containers (EACCES); original client failure: ERR_CHILD_PROCESS_STDIO_MAXBUFFER',
      );
      if (phase.startsWith('resume')) {
        vi.mocked(journal.findLiveRun).mockResolvedValue({
          ...liveRun,
          phase: phase === 'resume-commit' ? 'commit' : 'migrate',
        } as never);
        vi.mocked(run.resume).mockRejectedValueOnce(refusal);
      } else {
        vi.mocked(phase === 'commit' ? run.phaseCommit : run.phaseMigrate).mockRejectedValueOnce(
          refusal,
        );
      }
      vi.mocked(journal.recordRunError).mockResolvedValueOnce(undefined);
      expect(await main(opts)).toBe(3);
      expect(run.rollback).not.toHaveBeenCalled();
      expect(journal.recordRunError).toHaveBeenCalledWith(
        h.sql,
        phase.startsWith('resume') ? 'live' : 'new-run',
        expect.stringContaining('ERR_CHILD_PROCESS_STDIO_MAXBUFFER'),
      );
      expect(journal.recordAttempt).not.toHaveBeenCalled();
      expect(
        vi.mocked(console.log).mock.calls.map(([line]) => JSON.parse(String(line))),
      ).toContainEqual(
        expect.objectContaining({ event: 'refused', refusal: 'updater-child-cleanup-failed' }),
      );
      await gone();
    },
  );
  it('verify failure rolled back 5', async () => {
    vi.mocked(run.phaseVerify).mockResolvedValue(false);
    vi.mocked(run.rollback).mockImplementation(mark);
    expect(await main(opts)).toBe(5);
    expect(during).toEqual(['updater', 'updater']);
    await gone();
    await files();
  });
  it('rollback that throws 6', async () => {
    vi.mocked(run.phaseVerify).mockResolvedValue(false);
    vi.mocked(run.rollback).mockImplementation(async () => {
      await mark();
      throw new Error('restore failed');
    });
    vi.mocked(journal.recordRunError).mockResolvedValue(undefined);
    expect(await main(opts)).toBe(6);
    expect(during).toEqual(['updater', 'updater']);
    await gone();
    await files();
  });
  it('commit failure 1', async () => {
    vi.mocked(run.phaseCommit).mockImplementation(async () => {
      await mark();
      throw new Error('commit failed');
    });
    expect(await main(opts)).toBe(1);
    expect(during).toEqual(['updater', 'updater']);
    await gone();
    await files();
  });
  it('resume of a live run', async () => {
    vi.mocked(journal.findLiveRun).mockResolvedValue(liveRun as never);
    vi.mocked(run.resume).mockImplementation(mark);
    expect(await main(opts)).toBe(0);
    expect(during).toEqual(['updater']);
    await gone();
    await files();
  });
  it('a busy database lock never creates it', async () => {
    vi.mocked(journal.tryLock).mockResolvedValue(false);
    const created = vi.spyOn(dk, 'localImages');
    expect(await main(opts)).toBe(4);
    expect(during).toEqual([]);
    expect(created).not.toHaveBeenCalled();
    await gone();
    await files();
  });
});

describe('crash recovery of an abandoned record', () => {
  it.each([false, true])(
    'refuses a surviving one-shot after breaking the dead holder lease (recovery=%s)',
    async (recover) => {
      await writeFile(lock, record(ext.token, 'updater', ext.seq));
      if (recover) vi.mocked(journal.findLiveRun).mockResolvedValue(liveRun as never);
      h.dockerExec.mockResolvedValue({ stdout: 'abc123\tdead-holder-attempt\tmigration\n' });
      expect(await main({ stackLock: { ...quick, sleep: idleSleep } })).toBe(3);
      expect(events()).toContain('stack-lock-broken');
      expect(run.resume).not.toHaveBeenCalled();
      expect(journal.startRun).not.toHaveBeenCalled();
      expect(run.phaseDraining).not.toHaveBeenCalled();
      expect(run.phaseSnapshot).not.toHaveBeenCalled();
      expect(images.prepareImages).not.toHaveBeenCalled();
      expect(fetch).not.toHaveBeenCalled();
      expect(
        vi.mocked(console.log).mock.calls.map(([line]) => JSON.parse(String(line))),
      ).toContainEqual(
        expect.objectContaining({ event: 'refused', refusal: 'updater-child-running' }),
      );
      expect(await heldBy()).toBeNull();
      if (!recover) {
        expect(journal.recordAttempt).toHaveBeenCalledWith(
          h.sql,
          expect.objectContaining({
            status: 'refused',
            metadata: { refusal: 'updater-child-running' },
          }),
        );
      }
    },
  );
  it('refuses an unavailable Docker check before recovery and releases the lease', async () => {
    vi.mocked(journal.findLiveRun).mockResolvedValue(liveRun as never);
    h.dockerExec.mockRejectedValue(new Error('docker unavailable'));
    expect(await main({ stackLock: { ...quick, sleep: idleSleep } })).toBe(3);
    expect(run.resume).not.toHaveBeenCalled();
    expect(images.prepareImages).not.toHaveBeenCalled();
    expect(await heldBy()).toBeNull();
    expect(
      vi.mocked(console.log).mock.calls.map(([line]) => JSON.parse(String(line))),
    ).toContainEqual(
      expect.objectContaining({ event: 'refused', refusal: 'updater-child-check-failed' }),
    );
  });
  it('uses the install identity even when the network is overridden', async () => {
    vi.stubEnv('HAIVE_INSTALL_ID', 'team_install');
    process.argv.push('--network', 'custom-network');
    h.dockerExec.mockResolvedValue({ stdout: 'abc123\tprior\tmigration\n' });
    expect(await main({ stackLock: { ...quick, sleep: idleSleep } })).toBe(3);
    expect(h.dockerExec.mock.calls[0]![1]).toEqual([
      'ps',
      '--filter',
      'label=haive.install=team_install',
      '--filter',
      'label=org.haive.updater.attempt',
      '--filter',
      'label=org.haive.updater.role',
      '--format',
      '{{.ID}}\t{{.Label "org.haive.updater.attempt"}}\t{{.Label "org.haive.updater.role"}}',
    ]);
  });
  it('checks children using the install Docker config that subsequent launches use', async () => {
    vi.stubEnv('DOCKER_CONFIG', '/ambient');
    vi.mocked(images.readImageSettings).mockResolvedValue({
      ...settings,
      HAIVE_CHANNEL: 'acme',
      DOCKER_CONFIG: join(dir, '.docker'),
    });
    let checkedConfig: string | undefined;
    h.dockerExec.mockImplementation(async () => {
      checkedConfig = process.env.DOCKER_CONFIG;
      return { stdout: 'abc123\tdead-holder-attempt\tmigration\n' };
    });
    expect(await main({ stackLock: { ...quick, sleep: idleSleep } })).toBe(3);
    expect(checkedConfig).toBe(join(dir, '.docker'));
    expect(journal.recordAttempt).toHaveBeenCalledWith(
      h.sql,
      expect.objectContaining({
        channel: 'acme',
        fromVersion: '1.0.0',
        metadata: { refusal: 'updater-child-running' },
      }),
    );
    expect(run.resume).not.toHaveBeenCalled();
    expect(images.prepareImages).not.toHaveBeenCalled();
  });
  it('breaks a record that never changes after exactly staleMs of sleeps, then proceeds', async () => {
    await writeFile(lock, record(ext.token, 'extension', ext.seq));
    expect(await main({ stackLock: { ...quick, sleep: idleSleep } })).toBe(0);
    expect(events()).toContain('stack-lock-broken');
    expect(sleeps.n).toBe(5);
    expect(await heldBy()).toBeNull();
    expect(await readdir(dir)).toHaveLength(3);
  });
  it('still honours the record when it beats on the last poll before the stale boundary', async () => {
    await writeFile(lock, record(ext.token, 'extension', ext.seq));
    const sleep = async () => {
      sleeps.n += 1;
      if (sleeps.n === 4) await beat();
    };
    expect(await main({ stackLock: { ...quick, sleep } })).toBe(3);
    expect(events()).not.toContain('stack-lock-broken');
    expect(rawJson(await readFile(lock, 'utf8')).token).toBe(ext.token);
  });
  it('honours the record one poll short of the stale window', async () => {
    await writeFile(lock, record(ext.token, 'extension', ext.seq));
    let count = 0;
    const sleep = async () => {
      count += 1;
      // The holder beats on the fifth requested sleep, i.e. as the window would close.
      if (count === 5) await beat();
    };
    const outcome = await main({ stackLock: { ...quick, staleMs: 6, sleep } });
    expect(outcome).toBe(3);
    expect(count).toBe(5);
  });
});

describe('the live run is read again under the lock', () => {
  // The first updater's snapshot restarts PostgreSQL, which ends its session lock on the database. A
  // second updater then passes tryLock, reads the first one's live run and waits for the stack lock.
  // The first updater's end (the journal changes, its lock file goes) lands during that wait, so
  // what the second one read before the wait is out of date. The hook below is that end, and it
  // runs inside the second updater's own poll, so nothing depends on timing.
  const firstUpdaterEnds = (journalAfter: typeof liveRun | null) => async (): Promise<void> => {
    vi.mocked(journal.findLiveRun).mockResolvedValue(journalAfter as never);
    await rm(lock, { force: true });
  };
  // The install-file writer's temp name for .env; the updater's cleanup removes it.
  const leftoverName = () => `..env.${randomUUID()}`;
  beforeEach(async () => {
    vi.mocked(journal.findLiveRun).mockResolvedValue(liveRun as never);
    await writeFile(lock, record(ext.token, 'updater', ext.seq));
  });
  it('neither resumes nor rolls back a run that finished during the wait', async () => {
    const leftover = join(dir, leftoverName());
    await writeFile(leftover, 'crashed writer');
    const outcome = await main({ stackLock: { ...quick, sleep: firstUpdaterEnds(null) } });
    expect(outcome).toBe(0);
    expect(run.resume).not.toHaveBeenCalled();
    expect(run.rollback).not.toHaveBeenCalled();
    expect(journal.startRun).toHaveBeenCalledTimes(1);
    // The run that acts cleans the leftover, which makes the check below meaningful.
    await expect(stat(leftover)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await heldBy()).toBeNull();
  });
  it('recovers from the run as it is under the lock, not as it was before the wait', async () => {
    const later = { ...liveRun, phase: 'verify' };
    expect(await main({ stackLock: { ...quick, sleep: firstUpdaterEnds(later) } })).toBe(0);
    expect(run.resume).toHaveBeenCalledTimes(1);
    expect(run.resume).toHaveBeenCalledWith(expect.objectContaining({ runId: 'live' }), 'verify');
    expect(run.rollback).not.toHaveBeenCalled();
    expect(journal.startRun).not.toHaveBeenCalled();
  });
  it('recovers a run that began during the wait instead of starting a second one', async () => {
    vi.mocked(journal.findLiveRun).mockResolvedValue(null);
    expect(await main({ stackLock: { ...quick, sleep: firstUpdaterEnds(liveRun) } })).toBe(0);
    expect(run.resume).toHaveBeenCalledWith(expect.objectContaining({ runId: 'live' }), 'migrate');
    expect(journal.startRun).not.toHaveBeenCalled();
  });
  it('records a later refusal as an attempt, since the run it saw no longer exists', async () => {
    vi.mocked(journal.lastDoneChannel).mockResolvedValue('other');
    expect(await main({ stackLock: { ...quick, sleep: firstUpdaterEnds(null) } })).toBe(3);
    expect(journal.recordAttempt).toHaveBeenCalledWith(
      h.sql,
      expect.objectContaining({ status: 'refused', metadata: { refusal: 'channel-changed' } }),
    );
  });
  it('stays read-only for a --check whose live run finished during the wait', async () => {
    process.argv.push('--check');
    // A crashed writer's leftover is cleaned only by a run that acts, never by a read-only check.
    const leftover = join(dir, leftoverName());
    await writeFile(leftover, 'crashed writer');
    expect(await main({ stackLock: { ...quick, sleep: firstUpdaterEnds(null) } })).toBe(0);
    expect(run.resume).not.toHaveBeenCalled();
    expect(journal.startRun).not.toHaveBeenCalled();
    expect(await readFile(leftover, 'utf8')).toBe('crashed writer');
    expect(await heldBy()).toBeNull();
  });
});

describe('read-only and absent installs', () => {
  it('--check with no live run does not contend and leaves the record alone', async () => {
    process.argv.push('--check');
    await writeFile(lock, record(ext.token, 'extension', ext.seq));
    const sleep = vi.fn(async () => {
      throw new Error('a read-only check must not observe the lock');
    });
    expect(await main({ stackLock: { ...quick, sleep } })).toBe(0);
    expect(sleep).not.toHaveBeenCalled();
    expect(h.dockerExec).not.toHaveBeenCalled();
    expect(await readFile(lock, 'utf8')).toBe(record(ext.token, 'extension', ext.seq));
    expect(await readdir(dir)).toHaveLength(4);
  });
  it('--check with a live run does contend', async () => {
    process.argv.push('--check');
    vi.mocked(journal.findLiveRun).mockResolvedValue(liveRun as never);
    await writeFile(lock, record(ext.token, 'extension', ext.seq));
    expect(await main({ stackLock: { ...quick, sleep: beatingSleep } })).toBe(3);
    expect(run.resume).not.toHaveBeenCalled();
  });
  it('a nonexistent install directory takes no lock and the run proceeds', async () => {
    process.argv[process.argv.indexOf('--install-dir') + 1] = '/host/install-absent';
    process.argv.push('--check');
    vi.mocked(journal.findLiveRun).mockResolvedValue(liveRun as never);
    expect(await main()).toBe(0);
    expect(events()).toContain('stack-lock-skipped');
    expect(run.resume).toHaveBeenCalled();
  });
});

describe('SIGTERM while a one-shot is running', () => {
  it('exits 143 after loss, removes only this attempt children and preserves the new lock', async () => {
    const saved = process.listeners('SIGTERM') as NodeJS.SignalsListener[];
    process.removeAllListeners('SIGTERM');
    let started!: () => void;
    let finish!: () => void;
    const running = new Promise<void>((resolve) => {
      started = resolve;
    });
    const child = new Promise<{ stdout: string }>((resolve) => {
      finish = () => resolve({ stdout: '' });
    });
    const proof = vi.spyOn(StackLock.prototype, 'assertOwned');
    const children = new Map([['new-child', 'org.haive.updater.attempt=new-holder']]);
    let attempt: string | undefined;
    h.dockerExec.mockImplementation(async (_cmd, args: string[]) => {
      if (args[0] === 'run') {
        attempt = args.find((arg) => arg.startsWith('org.haive.updater.attempt='));
        children.set('old-child', attempt!);
        started();
        return child;
      }
      if (args[1] === '-aq') {
        expect(args).toContain('label=haive.install=haive');
        expect(args).toContain('label=' + attempt);
        expect(args).toContain('label=org.haive.updater.role');
        return {
          stdout: [...children]
            .filter(([, owner]) => args.includes('label=' + owner))
            .map(([id]) => id)
            .join('\n'),
        };
      }
      if (args[0] === 'rm') for (const id of args.slice(2)) children.delete(id);
      return { stdout: '' };
    });
    vi.mocked(run.phaseMigrate).mockImplementation(async () => {
      await dk.runOneShot('target', ['migrate'], {});
    });
    let exitDone!: (code: number) => void;
    const exited = new Promise<number>((resolve) => {
      exitDone = resolve;
    });
    vi.spyOn(process, 'exit').mockImplementation((code) => {
      exitDone(Number(code));
      return undefined as never;
    });
    const result = main({ stackLock: { ...quick, sleep: idleSleep } });
    const replacement = record(ext.token, 'updater', 7);
    try {
      await running;
      await writeFile(lock, replacement);
      expect(await (proof.mock.contexts.at(-1) as StackLock).beat()).toBe('lost');
      process.emit('SIGTERM');
      expect(await exited).toBe(143);
      expect(
        h.dockerExec.mock.calls.filter(([, args]) => args[0] === 'rm').map(([, args]) => args),
      ).toEqual([['rm', '-f', 'old-child']]);
      expect([...children.keys()]).toEqual(['new-child']);
      expect(await readFile(lock, 'utf8')).toBe(replacement);
      finish();
      expect(await result).toBe(3);
      expect(run.rollback).not.toHaveBeenCalled();
      expect(journal.recordAttempt).not.toHaveBeenCalled();
      expect(await readFile(lock, 'utf8')).toBe(replacement);
    } finally {
      finish();
      await result;
      process.removeAllListeners('SIGTERM');
      for (const listener of saved) process.on('SIGTERM', listener);
    }
  });
  it('keeps the lock when the Docker client settles before SIGTERM cleanup finishes', async () => {
    const saved = process.listeners('SIGTERM') as NodeJS.SignalsListener[];
    process.removeAllListeners('SIGTERM');
    let started: () => void = () => {};
    let removed: () => void = () => {};
    let committed: () => void = () => {};
    let finishChild: () => void = () => {};
    let finishRemoval: () => void = () => {};
    const running = new Promise<void>((resolve) => {
      started = resolve;
    });
    const removing = new Promise<void>((resolve) => {
      removed = resolve;
    });
    const commit = new Promise<void>((resolve) => {
      committed = resolve;
    });
    const child = new Promise<{ stdout: string }>((resolve) => {
      finishChild = () => resolve({ stdout: '' });
    });
    const removal = new Promise<{ stdout: string }>((resolve) => {
      finishRemoval = () => resolve({ stdout: '' });
    });
    h.dockerExec.mockImplementation(async (_cmd, args) => {
      if (args[0] === 'run') {
        started();
        return child;
      }
      if (args[1] === '-aq') return { stdout: 'abc123\n' };
      if (args[0] === 'rm') {
        removed();
        return removal;
      }
      return { stdout: '' };
    });
    vi.mocked(run.phaseMigrate).mockImplementation(async () => {
      await dk.runOneShot('target', ['migrate'], {});
    });
    vi.mocked(run.phaseCommit).mockImplementation(async () => {
      committed();
    });
    const release = vi.spyOn(StackLock.prototype, 'release');
    let exitDone: () => void = () => {};
    const exited = new Promise<void>((resolve) => {
      exitDone = resolve;
    });
    vi.spyOn(process, 'exit').mockImplementation(() => {
      exitDone();
      return undefined as never;
    });
    const result = main({ stackLock: { ...quick, sleep: idleSleep } });
    try {
      await running;
      process.emit('SIGTERM');
      await removing;
      finishChild();
      await commit;
      await Promise.resolve();
      await Promise.resolve();
      expect(release).not.toHaveBeenCalled();
      expect(await heldBy()).toBe('updater');
    } finally {
      finishChild();
      finishRemoval();
      await exited;
      await result;
      process.removeAllListeners('SIGTERM');
      for (const listener of saved) process.on('SIGTERM', listener);
    }
  });

  it.each([false, true])(
    'removes owned children before release even when cleanup fails (%s)',
    async (fails) => {
      const saved = process.listeners('SIGTERM') as NodeJS.SignalsListener[];
      process.removeAllListeners('SIGTERM');
      let finish: () => void = () => {};
      let started: () => void = () => {};
      const running = new Promise<void>((resolve) => {
        started = resolve;
      });
      const child = new Promise<{ stdout: string }>((resolve) => {
        finish = () => resolve({ stdout: '' });
      });
      const checks: Array<string | null> = [];
      let removed = false;
      h.dockerExec.mockImplementation(async (_cmd, args) => {
        if (args[0] === 'run') {
          started();
          return child;
        }
        if (args[0] === 'ps' && args[1] === '-aq') {
          checks.push(await heldBy());
          return { stdout: removed ? '' : 'abc123\n' };
        }
        if (args[0] === 'rm') {
          checks.push(await heldBy());
          if (fails) throw Object.assign(new Error('secret stderr'), { code: 'EACCES' });
          removed = true;
        }
        return { stdout: '' };
      });
      vi.mocked(run.phaseMigrate).mockImplementation(async () => {
        await dk.runOneShot('target', ['migrate'], {});
      });
      let exitDone: (code: number) => void = () => {};
      const exited = new Promise<number>((resolve) => {
        exitDone = resolve;
      });
      vi.spyOn(process, 'exit').mockImplementation((code) => {
        exitDone(Number(code));
        return undefined as never;
      });
      const result = main({ stackLock: { ...quick, sleep: idleSleep } });
      try {
        await running;
        process.emit('SIGTERM');
        expect(await exited).toBe(143);
        expect(checks).toEqual(['updater', 'updater', 'updater']);
        expect(await heldBy()).toBeNull();
        const launch = h.dockerExec.mock.calls.find(
          ([, args]) => args[0] === 'run',
        )![1] as string[];
        const attemptLabel = launch.find((arg) => arg.startsWith('org.haive.updater.attempt='));
        expect(h.dockerExec.mock.calls.find(([, args]) => args[1] === '-aq')?.[1]).toEqual([
          'ps',
          '-aq',
          '--filter',
          'label=haive.install=haive',
          '--filter',
          `label=${attemptLabel}`,
          '--filter',
          'label=org.haive.updater.role',
        ]);
        if (fails) {
          expect(
            vi.mocked(console.log).mock.calls.map(([line]) => JSON.parse(String(line))),
          ).toContainEqual(
            expect.objectContaining({
              event: 'updater-child-cleanup-failed',
              message: expect.stringContaining('EACCES'),
            }),
          );
        }
      } finally {
        finish();
        await result;
        process.removeAllListeners('SIGTERM');
        for (const listener of saved) process.on('SIGTERM', listener);
      }
    },
  );
});

describe('unproven lease recovery', () => {
  const opts = { stackLock: { ...quick, sleep: idleSleep } };
  const unreadable = () =>
    vi.spyOn(install.InstallDirectory.prototype, 'read').mockImplementation(async function (
      this: install.InstallDirectory,
      name,
      cap,
    ) {
      if (name === LOCK) throw Object.assign(new Error('io'), { code: 'EIO' });
      return originalRead.call(this, name, cap);
    });
  const originalRead = install.InstallDirectory.prototype.read;
  const lossEvents = () => events().filter((event) => event === 'stack-lock-lost');
  it('restarts postgres in snapshot finally and rolls back after persistent proof read errors', async () => {
    const actual = await vi.importActual<typeof import('./run.js')>('./run.js');
    vi.mocked(run.phaseSnapshot).mockImplementation(actual.phaseSnapshot);
    h.sql.mockResolvedValue([]);
    const lost = vi.spyOn(StackLock.prototype, 'lost', 'get');
    h.dockerExec.mockImplementation(async (_cmd, args) => {
      if (args[0] === 'run') unreadable();
      return { stdout: '' };
    });
    expect(await main(opts)).toBe(3);
    expect(
      h.dockerExec.mock.calls.filter(([, args]) => args[0] === 'compose').map(([, args]) => args),
    ).toEqual([
      expect.arrayContaining(['stop', 'postgres']),
      expect.arrayContaining(['up', '-d', 'postgres']),
    ]);
    expect(run.rollback).toHaveBeenCalledOnce();
    expect(run.phaseMigrate).not.toHaveBeenCalled();
    expect(lossEvents()).toEqual([]);
    expect(lost.mock.results.every((result) => result.value === false)).toBe(true);
    expect(
      vi.mocked(console.log).mock.calls.map(([line]) => JSON.parse(String(line))),
    ).toContainEqual(expect.objectContaining({ event: 'refused', refusal: 'stack-lock-unproven' }));
  });
  it('records an unproven preflight refusal and releases normally', async () => {
    vi.mocked(images.prepareImages).mockImplementation(async () => {
      unreadable();
      return images.emptyOverrides();
    });
    vi.mocked(journal.recordAttempt).mockResolvedValue(undefined);
    const release = vi.spyOn(StackLock.prototype, 'release');
    expect(await main(opts)).toBe(3);
    expect(journal.startRun).not.toHaveBeenCalled();
    expect(journal.recordAttempt).toHaveBeenCalledWith(
      h.sql,
      expect.objectContaining({
        status: 'refused',
        metadata: { refusal: 'stack-lock-unproven' },
      }),
    );
    expect(release).toHaveBeenCalledOnce();
    expect(lossEvents()).toEqual([]);
    // Read failures prevent token verification at release; retry remains safe and reports failure.
    expect(events()).toContain('stack-lock-release-failed');
  });
  it('still stops recovery if a foreign record is proved after an unproven phase', async () => {
    vi.mocked(run.phaseMigrate).mockImplementation(async () => {
      const read = unreadable();
      try {
        await dk.runOneShot('target', ['migrate'], {});
      } finally {
        read.mockRestore();
        await writeFile(lock, record(ext.token, 'updater', 7));
      }
    });
    expect(await main(opts)).toBe(3);
    expect(run.rollback).not.toHaveBeenCalled();
    expect(await readFile(lock, 'utf8')).toBe(record(ext.token, 'updater', 7));
    expect(lossEvents()).toHaveLength(1);
  });
});

describe('lease loss fences the attempt', () => {
  beforeEach(() => {
    vi.mocked(journal.recordRunError).mockResolvedValue(undefined);
    vi.mocked(journal.recordAttempt).mockResolvedValue(undefined);
  });
  const opts = { stackLock: { ...quick, sleep: idleSleep } };
  const takeover = async () => writeFile(lock, record(ext.token, 'updater', 7));
  const refused = async () => {
    expect(await main(opts)).toBe(3);
    expect(
      vi.mocked(console.log).mock.calls.map(([line]) => JSON.parse(String(line))),
    ).toContainEqual(expect.objectContaining({ event: 'refused', refusal: 'stack-lock-lost' }));
    expect(run.rollback).not.toHaveBeenCalled();
    expect(journal.recordRunError).not.toHaveBeenCalled();
    expect(journal.recordAttempt).not.toHaveBeenCalled();
    expect(await readFile(lock, 'utf8')).toBe(record(ext.token, 'updater', 7));
    expect(h.dockerExec.mock.calls.filter(([, args]) => args[0] === 'rm')).toEqual([]);
  };
  it('emits exactly one refusal for a proven loss', async () => {
    vi.mocked(run.phaseMigrate).mockImplementation(takeover);
    expect(await main(opts)).toBe(3);
    expect(
      vi
        .mocked(console.log)
        .mock.calls.map(([line]) => JSON.parse(String(line)))
        .filter((event) => event.event === 'refused' && event.refusal === 'stack-lock-lost'),
    ).toHaveLength(1);
  });
  it.each(['ok', 'rolledBack'] as const)(
    'keeps the decided %s result when the last mutation is followed by heartbeat loss',
    async (outcome) => {
      const proof = vi.spyOn(StackLock.prototype, 'assertOwned');
      const lateLoss = async () => {
        await takeover();
        const holder = proof.mock.contexts.at(-1) as StackLock;
        expect(await holder.beat()).toBe('lost');
      };
      if (outcome === 'ok') vi.mocked(run.phaseCommit).mockImplementation(lateLoss);
      else {
        vi.mocked(run.phaseVerify).mockResolvedValue(false);
        vi.mocked(run.rollback).mockImplementation(lateLoss);
      }
      expect(await main(opts)).toBe(outcome === 'ok' ? 0 : 5);
      expect(events().filter((event) => event === 'refused')).toEqual([]);
      expect(journal.recordAttempt).not.toHaveBeenCalled();
      expect(await readFile(lock, 'utf8')).toBe(record(ext.token, 'updater', 7));
    },
  );
  it.each([
    ['draining', 'phaseDraining', 'phaseMaintenance'],
    ['maintenance', 'phaseMaintenance', 'phaseSnapshot'],
    ['migrate', 'phaseMigrate', 'phaseVerify'],
    ['verify', 'phaseVerify', 'phaseCommit'],
  ] as const)(
    'does not dispatch the next phase after %s loses ownership',
    async (_name, phase, next) => {
      vi.mocked(run[phase]).mockImplementation(async () => {
        await takeover();
        return true as never;
      });
      await refused();
      expect(run[next]).not.toHaveBeenCalled();
    },
  );
  it.each(['error', 'verify-false', 'rollback-error', 'commit-error', 'recovery-error'])(
    'does not write or roll back after %s and takeover',
    async (where) => {
      const fail = async () => {
        await takeover();
        throw Object.assign(new Error('phase failed'), { code: 'EIO' });
      };
      if (where === 'error') vi.mocked(run.phaseMigrate).mockImplementation(fail);
      if (where === 'verify-false')
        vi.mocked(run.phaseVerify).mockImplementation(async () => {
          await takeover();
          return false;
        });
      if (where === 'rollback-error') {
        vi.mocked(run.phaseVerify).mockResolvedValue(false);
        vi.mocked(run.rollback).mockImplementation(fail);
      }
      if (where === 'commit-error') vi.mocked(run.phaseCommit).mockImplementation(fail);
      if (where === 'recovery-error') {
        vi.mocked(journal.findLiveRun).mockResolvedValue(liveRun as never);
        vi.mocked(run.resume).mockImplementation(fail);
      }
      // A rollback entered while owning is permitted; its failure must not write over recovery.
      if (where === 'rollback-error') {
        expect(await main(opts)).toBe(3);
        expect(run.rollback).toHaveBeenCalledTimes(1);
        expect(journal.recordRunError).not.toHaveBeenCalled();
        expect(await readFile(lock, 'utf8')).toBe(record(ext.token, 'updater', 7));
      } else await refused();
    },
  );
  it('does not start a run or record an attempt after preparation loses ownership', async () => {
    vi.mocked(images.prepareImages).mockImplementation(async () => {
      await takeover();
      return images.emptyOverrides();
    });
    await refused();
    expect(journal.startRun).not.toHaveBeenCalled();
  });
  it.each(['snapshot', 'restore', 'migration', 'builder', 'compose-up', 'compose-stop'])(
    'does not start %s after takeover inside a phase',
    async (role) => {
      vi.mocked(run.phaseMigrate).mockImplementation(async () => {
        await takeover();
        const ctx = { dir, files: ['docker-compose.yml', 'docker-compose.run.yml'] };
        if (role === 'snapshot') await dk.snapshotVolume('isolated', dir, 'backup.tgz');
        if (role === 'restore') await dk.restoreVolume('isolated', dir, 'backup.tgz');
        if (role === 'migration') await dk.runOneShot('target', ['migrate'], {});
        if (role === 'builder') await dk.buildOwnModules('builder', dir, {});
        if (role === 'compose-up') await dk.composeUp(ctx, {});
        if (role === 'compose-stop') await dk.composeStop(ctx, {}, ['postgres']);
      });
      await refused();
      expect(
        h.dockerExec.mock.calls.filter(([, args]) => args[0] === 'run' || args[0] === 'compose'),
      ).toEqual([]);
    },
  );
  it('checks again after a builder pull, before docker run', async () => {
    h.dockerExec.mockImplementation(async (_cmd, args) => {
      if (args[0] === 'pull') await takeover();
      return { stdout: '' };
    });
    vi.mocked(run.phaseMigrate).mockImplementation(async () =>
      dk.buildOwnModules('builder', dir, {}),
    );
    await refused();
    expect(h.dockerExec.mock.calls.filter(([, args]) => args[0] === 'run')).toEqual([]);
  });
  it('does not restart postgres in snapshot finally after takeover', async () => {
    const actual = await vi.importActual<typeof import('./run.js')>('./run.js');
    vi.mocked(run.phaseSnapshot).mockImplementation(actual.phaseSnapshot);
    h.dockerExec.mockImplementation(async (_cmd, args) => {
      if (args[0] === 'run') await takeover();
      return { stdout: '' };
    });
    await refused();
    expect(
      h.dockerExec.mock.calls.filter(([, args]) => args[0] === 'compose').map(([, args]) => args),
    ).toEqual([expect.arrayContaining(['stop', 'postgres'])]);
    expect(run.recordSnapshot).not.toHaveBeenCalled();
  });
  it.each(['phase', 'metadata', 'finish', 'error', 'start', 'attempt', 'found'])(
    'fences the actual %s journal writer after takeover',
    async (writer) => {
      const actual = await vi.importActual<typeof import('./journal.js')>('./journal.js');
      const sql = Object.assign(
        vi.fn(async () => [{ id: 'new' }]),
        {
          json: (value: unknown) => value,
          begin: vi.fn(async (work: (tx: unknown) => Promise<void>) => work(sql)),
        },
      );
      vi.mocked(run.phaseMigrate).mockImplementation(async () => {
        await takeover();
        const db = sql as never;
        if (writer === 'phase') await actual.enterPhase(db, 'new-run', 'commit');
        if (writer === 'metadata') await actual.mergeMetadata(db, 'new-run', {});
        if (writer === 'finish') await actual.finishRun(db, 'new-run', 'done');
        if (writer === 'error') await actual.recordRunError(db, 'new-run', 'failure');
        if (writer === 'start')
          await actual.startRun(db, {
            fromVersion: '1.0.0',
            toVersion: '9.9.9',
            channel: 'public',
          });
        if (writer === 'attempt')
          await actual.recordAttempt(db, {
            fromVersion: '1.0.0',
            toVersion: '9.9.9',
            channel: 'public',
            status: 'refused',
            error: 'failure',
            metadata: {},
          });
        if (writer === 'found') await actual.recordFoundState(db, 'new-run', 'normal');
      });
      await refused();
      expect(sql).not.toHaveBeenCalled();
      expect(sql.begin).not.toHaveBeenCalled();
    },
  );
  it.each(['pin', 'atomic', 'mkdir', 'remove', 'prune', 'temps', 'env-keys'])(
    'fences the actual %s install writer after takeover',
    async (writer) => {
      const actual = await vi.importActual<typeof import('./run.js')>('./run.js');
      const { inInstall } = await import('./install-files.js');
      const { ensureEnvKeys } = await import('./envkeys.js');
      const victim = writer === 'temps' ? '..env.' + randomUUID() : 'victim';
      if (writer !== 'temps') await writeFile(join(dir, victim), 'keep');
      const envBefore = await readFile(join(dir, '.env'), 'utf8');
      vi.mocked(run.phaseMigrate).mockImplementation(async () => {
        if (writer === 'temps') await writeFile(join(dir, victim), 'keep');
        await takeover();
        if (writer === 'pin') await actual.setEnvVar(join(dir, '.env'), 'HAIVE_VERSION', '9.9.9');
        else if (writer === 'env-keys')
          await ensureEnvKeys(join(dir, '.env'), [
            { key: 'MAILPIT_UI_PASSWORD', generate: 'hex', bytes: 24 },
          ]);
        else
          await inInstall(dir, async (root) => {
            if (writer === 'atomic') await root.atomic(victim, Buffer.from('changed'));
            if (writer === 'mkdir') await (await root.child('new-directory', true)).close();
            if (writer === 'remove') await root.remove(victim);
            if (writer === 'prune') await root.removeTree(victim);
            if (writer === 'temps') await root.removeTemps();
          });
      });
      await refused();
      expect(await readFile(join(dir, victim), 'utf8')).toBe('keep');
      expect(await readFile(join(dir, '.env'), 'utf8')).toBe(envBefore);
      await expect(stat(join(dir, 'new-directory'))).rejects.toMatchObject({ code: 'ENOENT' });
    },
  );
  it('checks after waiting for the maintenance fence before changing configuration', async () => {
    const actual = await vi.importActual<typeof import('./run.js')>('./run.js');
    const fence = Object.assign(
      vi.fn(async () => []),
      { release: vi.fn() },
    );
    const sql = {
      reserve: vi.fn(async () => {
        await takeover();
        return fence;
      }),
    };
    vi.mocked(run.phaseMaintenance).mockImplementation(async (ctx) => {
      await actual.phaseMaintenance({ ...ctx, sql: sql as never, drainForced: true });
    });
    await refused();
    expect(h.setConfig).not.toHaveBeenCalled();
    expect(fence.release).toHaveBeenCalledOnce();
  });
  it('checks again after a maintenance recount before changing configuration', async () => {
    const actual = await vi.importActual<typeof import('./run.js')>('./run.js');
    const fence = Object.assign(
      vi.fn(async (parts: TemplateStringsArray) => {
        if (parts.join('').includes('::text AS n')) {
          await takeover();
          return [{ n: '0' }];
        }
        return [{ has_dead_at: false }];
      }),
      { release: vi.fn() },
    );
    h.getFreshConfig.mockResolvedValue('draining');
    vi.mocked(run.phaseMaintenance).mockImplementation(async (ctx) => {
      await actual.phaseMaintenance({ ...ctx, sql: { reserve: async () => fence } as never });
    });
    await refused();
    expect(h.setConfig).not.toHaveBeenCalled();
    expect(fence.release).toHaveBeenCalledOnce();
  });
  it('propagates a lost lease during best-effort attempt recording as refusal exit 3', async () => {
    vi.mocked(journal.lastDoneChannel).mockResolvedValue('other');
    vi.mocked(journal.recordAttempt).mockImplementation(async () => {
      await takeover();
      const actual = await vi.importActual<typeof import('./journal.js')>('./journal.js');
      await actual.recordAttempt(h.sql as never, {
        fromVersion: '1.0.0',
        toVersion: '9.9.9',
        channel: 'public',
        status: 'refused',
        error: 'failure',
        metadata: {},
      });
    });
    expect(await main(opts)).toBe(3);
    expect(
      vi.mocked(console.log).mock.calls.map(([line]) => JSON.parse(String(line))),
    ).toContainEqual(expect.objectContaining({ event: 'refused', refusal: 'stack-lock-lost' }));
    expect(await readFile(lock, 'utf8')).toBe(record(ext.token, 'updater', 7));
    expect(h.sql.end).toHaveBeenCalled();
  });
  it('client-failure cleanup only removes the old attempt children after takeover', async () => {
    let attempt: string | undefined;
    const children = new Map([
      ['old-child', ''],
      ['new-child', 'new-holder-attempt'],
    ]);
    h.dockerExec.mockImplementation(async (_cmd, args) => {
      if (args[0] === 'run') {
        attempt = args.find((a: string) => a.startsWith('org.haive.updater.attempt='));
        children.set('old-child', attempt!);
        await takeover();
        throw Object.assign(new Error('client killed'), { signal: 'SIGKILL' });
      }
      if (args[1] === '-aq') {
        expect(args).toContain('label=' + attempt);
        return {
          stdout: [...children]
            .filter(([, owner]) => owner === attempt)
            .map(([id]) => id)
            .join('\n'),
        };
      }
      if (args[0] === 'rm') for (const id of args.slice(2)) children.delete(id);
      return { stdout: '' };
    });
    vi.mocked(run.phaseMigrate).mockImplementation(async () => {
      await dk.runOneShot('target', ['migrate'], {});
    });
    expect(await main(opts)).toBe(3);
    expect(
      h.dockerExec.mock.calls.filter(([, args]) => args[0] === 'rm').map(([, args]) => args),
    ).toEqual([['rm', '-f', 'old-child']]);
    expect([...children.keys()]).toEqual(['new-child']);
    expect(run.rollback).not.toHaveBeenCalled();
    expect(journal.recordRunError).not.toHaveBeenCalled();
    expect(await readFile(lock, 'utf8')).toBe(record(ext.token, 'updater', 7));
  });
});

describe('takeover after a snapshot stopped PostgreSQL', () => {
  it.each([
    'ECONNREFUSED',
    'ENOTFOUND',
    'EAI_AGAIN',
    'ETIMEDOUT',
    'CONNECT_TIMEOUT',
    'CONNECTION_CLOSED',
    'CONNECTION_DESTROYED',
    '08006',
    '57P01',
    '57P02',
    '57P03',
  ])('names the journal connection refusal with code %s before either lock', async (code) => {
    // Use the real snapshot stop wrapper at the Docker seam. SIGKILL leaves this stop in
    // effect and the lease unchanged; no real Docker daemon or development stack is used.
    await dk.composeStop({ dir, files: ['docker-compose.yml'] }, {}, ['postgres']);
    expect(h.dockerExec).toHaveBeenCalledWith(
      'docker',
      expect.arrayContaining(['stop', 'postgres']),
      expect.anything(),
    );
    const dead = record(ext.token, 'updater', ext.seq);
    await writeFile(lock, dead);
    const offline = Object.assign(new Error(randomBytes(24).toString('hex')), {
      code,
    });
    vi.mocked(journal.ensureJournal).mockRejectedValueOnce(offline);

    expect(await main({ stackLock: { ...quick, sleep: idleSleep } })).toBe(3);
    expect(
      vi.mocked(console.log).mock.calls.map(([line]) => JSON.parse(String(line))),
    ).toContainEqual(
      expect.objectContaining({
        event: 'refused',
        refusal: 'updater-bootstrap-failed',
        message: `could not bootstrap updater journal (${code}); an interrupted snapshot may have left PostgreSQL stopped; check for and remove surviving updater one-shot containers for this install (labels org.haive.updater.attempt and org.haive.updater.role) before starting PostgreSQL again; then check PostgreSQL availability and retry`,
      }),
    );
    const output = JSON.stringify(vi.mocked(console.log).mock.calls);
    expect(output).not.toContain(offline.message);
    expect(journal.tryLock).not.toHaveBeenCalled();
    expect(journal.findLiveRun).not.toHaveBeenCalled();
    expect(run.resume).not.toHaveBeenCalled();
    expect(journal.recordAttempt).not.toHaveBeenCalled();
    expect(await readFile(lock, 'utf8')).toBe(dead);
    expect(h.sql.end).toHaveBeenCalledWith({ timeout: 5 });
  });
});

it('names the refusal from real ensureJournal against a closed local PostgreSQL port', async () => {
  const listener = createServer();
  await new Promise<void>((resolve, reject) => {
    listener.once('error', reject);
    listener.listen(0, '127.0.0.1', resolve);
  });
  const port = (listener.address() as AddressInfo).port;
  await new Promise<void>((resolve, reject) =>
    listener.close((error) => (error ? reject(error) : resolve())),
  );
  const { default: rawPostgres } = await vi.importActual<{ default: typeof postgres }>('postgres');
  const { ensureJournal } = await vi.importActual<typeof import('./journal.js')>('./journal.js');
  // Inject the real client at the factory seam. Only the socket's deadline is real;
  // the listener is already closed and no database or Docker daemon is required.
  const sql = rawPostgres({
    host: '127.0.0.1',
    port,
    username: 'probe',
    database: 'probe',
    password: randomBytes(16).toString('hex'),
    max: 1,
    connect_timeout: 0.05,
  });
  const end = vi.spyOn(sql, 'end');
  vi.mocked(postgres).mockReturnValueOnce(sql);
  let failure: unknown;
  vi.mocked(journal.ensureJournal).mockImplementationOnce(async (client) => {
    expect(client).toBe(sql);
    try {
      await ensureJournal(client);
    } catch (error) {
      failure = error;
      throw error;
    }
  });
  const dead = record(ext.token, 'updater', ext.seq);
  await writeFile(lock, dead);
  try {
    expect(await main()).toBe(3);
    expect(failure).toBeInstanceOf(Error);
    const { code } = failure as NodeJS.ErrnoException;
    expect(['ECONNREFUSED', 'CONNECT_TIMEOUT']).toContain(code);
    expect(
      vi.mocked(console.log).mock.calls.map(([line]) => JSON.parse(String(line))),
    ).toContainEqual(
      expect.objectContaining({
        event: 'refused',
        refusal: 'updater-bootstrap-failed',
        message: expect.stringContaining(`(${code})`),
      }),
    );
    expect(journal.tryLock).not.toHaveBeenCalled();
    expect(journal.findLiveRun).not.toHaveBeenCalled();
    expect(journal.recordAttempt).not.toHaveBeenCalled();
    expect(h.dockerExec).not.toHaveBeenCalled();
    expect(await readFile(lock, 'utf8')).toBe(dead);
    expect(end).toHaveBeenCalledExactlyOnceWith({ timeout: 5 });
  } finally {
    await sql.end({ timeout: 5 });
  }
});

describe('bootstrap errors that must retain their diagnosis', () => {
  it.each(['bootstrap', 'journal'] as const)(
    'passes through non-connection errors from %s by identity',
    async (stage) => {
      const error = Object.assign(new Error(randomBytes(24).toString('hex')), {
        code: stage === 'bootstrap' ? 'ECONNREFUSED' : '42501',
      });
      if (stage === 'bootstrap') h.initialize.mockRejectedValueOnce(error);
      else vi.mocked(journal.ensureJournal).mockRejectedValueOnce(error);
      await expect(main()).rejects.toBe(error);
      expect(events()).not.toContain('refused');
      // The upgrade never reached its lock; only the history write takes it, to check and write.
      expect(journal.tryLock).toHaveBeenCalledTimes(stage === 'bootstrap' ? 1 : 0);
      expect(journal.recordAttempt).toHaveBeenCalledTimes(stage === 'bootstrap' ? 1 : 0);
      expect(h.sql.end).toHaveBeenCalledWith({ timeout: 5 });
    },
  );

  it.each([undefined, '28P01', '42601', '57P10', '0800', 'NOT_ECONNREFUSED'])(
    'does not classify journal errors by message or unrelated code %s',
    async (code) => {
      const error = Object.assign(new Error('ECONNREFUSED CONNECT_TIMEOUT 08006'), { code });
      vi.mocked(journal.ensureJournal).mockRejectedValueOnce(error);
      await expect(main()).rejects.toBe(error);
      expect(events()).not.toContain('refused');
    },
  );

  it('passes through an existing journal refusal by identity', async () => {
    const refusal = new UpgradeRefusal('stack-lock-lost', 'lease lost');
    vi.mocked(journal.ensureJournal).mockRejectedValueOnce(refusal);
    expect(await main()).toBe(3);
    expect(
      vi.mocked(console.log).mock.calls.map(([line]) => JSON.parse(String(line))),
    ).toContainEqual(
      expect.objectContaining({ refusal: refusal.refusal, message: refusal.message }),
    );
  });
});

describe('CLI lease deadline controls', () => {
  const opts = { stackLock: { ...quick, staleMs: 20, now: () => Date.now(), sleep: idleSleep } };
  it.each([19, 20])(
    'keeps forward commit strict after %i ms of unproven ownership',
    async (elapsed) => {
      vi.useFakeTimers();
      const actual = await vi.importActual<typeof run>('./run.js');
      vi.mocked(run.phaseCommit).mockImplementation(actual.phaseCommit);
      vi.mocked(journal.mergeMetadata).mockImplementation(assertStackLease);
      h.dockerExec.mockImplementation(async (_cmd, args) => {
        if (args[0] === 'run') {
          await writeFile(lock, '{');
          await vi.advanceTimersByTimeAsync(elapsed);
        }
        return { stdout: '' };
      });
      expect(await main(opts)).toBe(3);
      expect(journal.enterPhase).toHaveBeenCalledWith(h.sql, 'new-run', 'commit');
      expect(journal.finishRun).not.toHaveBeenCalled();
      expect(h.setConfig).not.toHaveBeenCalled();
      expect(run.rollback).not.toHaveBeenCalled();
      expect(journal.recordRunError).not.toHaveBeenCalled();
      expect(journal.recordAttempt).not.toHaveBeenCalled();
      expect(await readFile(lock, 'utf8')).toBe('{');
      expect(
        vi.mocked(console.log).mock.calls.map(([line]) => JSON.parse(String(line))),
      ).toContainEqual(
        expect.objectContaining({
          event: 'refused',
          refusal: elapsed === 20 ? 'stack-lock-lost' : 'stack-lock-unproven',
        }),
      );
    },
  );
  it.each([19, 20])(
    'handles a full-disk snapshot with torn own bytes after %i ms',
    async (elapsed) => {
      vi.useFakeTimers();
      const actual = await vi.importActual<typeof run>('./run.js');
      vi.mocked(run.phaseSnapshot).mockImplementation(actual.phaseSnapshot);
      vi.mocked(run.rollback).mockImplementation(assertStackLease);
      h.sql.mockResolvedValue([]);
      const proof = vi.spyOn(StackLock.prototype, 'assertOwned');
      const probe = await open(join(dir, 'probe'), 'w');
      const proto = Object.getPrototypeOf(probe) as { writeFile: () => Promise<void> };
      await probe.close();
      h.dockerExec.mockImplementation(async (_cmd, args) => {
        if (args[0] === 'run') {
          // The real overwrite truncates the held lock, then its write fails with ENOSPC.
          vi.spyOn(proto, 'writeFile').mockRejectedValueOnce(
            Object.assign(new Error('full'), { code: 'ENOSPC' }),
          );
          expect(await (proof.mock.contexts.at(-1) as StackLock).beat()).toBe('error');
          expect(await readFile(lock, 'utf8')).toBe('');
          await vi.advanceTimersByTimeAsync(elapsed);
          throw Object.assign(new Error('snapshot disk full'), { code: 'ENOSPC' });
        }
        return { stdout: '' };
      });
      expect(await main(opts)).toBe(elapsed === 20 ? 3 : 5);
      const composeCalls = h.dockerExec.mock.calls
        .filter(([, args]) => args[0] === 'compose')
        .map(([, args]) => args);
      expect(composeCalls).toHaveLength(elapsed === 20 ? 1 : 2);
      expect(composeCalls[0]).toEqual(expect.arrayContaining(['stop', 'postgres']));
      if (elapsed === 19) {
        expect(composeCalls[1]).toEqual(expect.arrayContaining(['up', '-d', 'postgres']));
        expect(run.rollback).toHaveBeenCalledOnce();
      } else expect(run.rollback).not.toHaveBeenCalled();
      expect(run.phaseMigrate).not.toHaveBeenCalled();
      expect(run.phaseCommit).not.toHaveBeenCalled();
      expect(run.recordSnapshot).not.toHaveBeenCalled();
      expect(journal.recordRunError).not.toHaveBeenCalled();
      expect(journal.recordAttempt).not.toHaveBeenCalled();
      expect(await readFile(lock, 'utf8')).toBe('');
      expect(events().filter((event) => event === 'stack-lock-lost')).toHaveLength(
        elapsed === 20 ? 1 : 0,
      );
    },
  );
});

it('uses the install directory from main to redact a failed one-shot', async () => {
  const value = randomUUID();
  await writeFile(join(dir, '.env'), `EXTRA=${value}\n`);
  const actual = await vi.importActual<typeof run>('./run.js');
  vi.mocked(run.phaseCommit).mockImplementationOnce(actual.phaseCommit);
  h.dockerExec.mockImplementation(async (_cmd, args) => {
    if (args[0] === 'run')
      throw Object.assign(new Error('migration failed'), { code: 1, stderr: `rejected ${value}` });
    return { stdout: '' };
  });
  expect(await main({ stackLock: quick })).toBe(1);
  expect(console.log).toHaveBeenCalledWith(
    expect.stringContaining('docker run failed (exit 1): rejected [redacted]'),
  );
});

describe('early attempt history', () => {
  describe.each([false, true])('with a live run = %s', (live) => {
    it.each(['missing Redis URL', 'configuration', 'lock error', 'install id', 'overlay lookup'])(
      'records %s only in the absence of a live run',
      async (stage) => {
        if (live) vi.mocked(journal.findLiveRun).mockResolvedValue(liveRun as never);
        const failure = new Error('cannot read /private/setting');
        let reason = 'cannot read [path]';
        if (stage === 'missing Redis URL') {
          vi.stubEnv('REDIS_URL', undefined);
          reason = 'REDIS_URL';
          expect(await main()).toBe(2);
        } else if (stage === 'install id') {
          vi.stubEnv('HAIVE_INSTALL_ID', 'invalid-id');
          reason = 'HAIVE_INSTALL_ID';
          await expect(main()).rejects.toThrow(reason);
        } else {
          if (stage === 'configuration') h.initialize.mockRejectedValueOnce(failure);
          if (stage === 'lock error') vi.mocked(journal.tryLock).mockRejectedValueOnce(failure);
          if (stage === 'overlay lookup') {
            const context = await import('./compose-context.js');
            vi.spyOn(context, 'readComposeContext').mockRejectedValueOnce(failure);
          }
          await expect(main()).rejects.toBe(failure);
        }
        if (live) expect(journal.recordAttempt).not.toHaveBeenCalled();
        else
          expect(journal.recordAttempt).toHaveBeenCalledExactlyOnceWith(
            h.sql,
            expect.objectContaining({
              status: 'failed',
              toVersion: '9.9.9',
              error: expect.stringContaining(reason),
            }),
          );
        expect(journal.startRun).not.toHaveBeenCalled();
        expect(h.dockerExec).not.toHaveBeenCalled();
        expect(h.sql.end).toHaveBeenCalledWith({ timeout: 5 });
      },
    );
  });

  it.each(['missing Redis URL', 'configuration'])(
    'skips the early attempt for %s when the live-run check fails',
    async (stage) => {
      vi.mocked(journal.findLiveRun).mockRejectedValueOnce(new Error('journal unavailable'));
      if (stage === 'missing Redis URL') {
        vi.stubEnv('REDIS_URL', undefined);
        expect(await main()).toBe(2);
      } else {
        const failure = new Error('configuration failed');
        h.initialize.mockRejectedValueOnce(failure);
        await expect(main()).rejects.toBe(failure);
      }
      expect(journal.findLiveRun).toHaveBeenCalledExactlyOnceWith(h.sql);
      expect(journal.recordAttempt).not.toHaveBeenCalled();
      expect(events()).toContain('attempt-record-failed');
    },
  );

  it.each(['missing Redis URL', 'configuration', 'lock error'])(
    'skips the early attempt for %s while another updater holds the upgrade lock',
    async (stage) => {
      const failure = new Error('configuration failed');
      if (stage === 'missing Redis URL') {
        vi.stubEnv('REDIS_URL', undefined);
        vi.mocked(journal.tryLock).mockResolvedValue(false);
        expect(await main()).toBe(2);
      } else {
        if (stage === 'configuration') {
          h.initialize.mockRejectedValueOnce(failure);
          vi.mocked(journal.tryLock).mockResolvedValue(false);
        } else {
          // The main lock attempt fails; the history write then finds the lock busy.
          vi.mocked(journal.tryLock).mockRejectedValueOnce(failure).mockResolvedValue(false);
        }
        await expect(main()).rejects.toBe(failure);
      }
      expect(journal.tryLock).toHaveBeenCalledWith(h.sql);
      expect(journal.findLiveRun).not.toHaveBeenCalled();
      expect(journal.recordAttempt).not.toHaveBeenCalled();
    },
  );

  it('keeps the original outcome when the existing journal cannot accept an early attempt', async () => {
    vi.stubEnv('REDIS_URL', undefined);
    vi.mocked(journal.recordAttempt).mockRejectedValueOnce(
      new Error('cannot write /private/journal'),
    );
    expect(await main()).toBe(2);
    expect(journal.recordAttempt).toHaveBeenCalledTimes(1);
    expect(events()).toContain('attempt-record-failed');
    expect(JSON.stringify(vi.mocked(console.log).mock.calls)).not.toContain('/private/journal');
  });

  it.each(['--check', 'missing database', 'invalid arguments'])(
    'skips early history for %s',
    async (mode) => {
      vi.stubEnv('REDIS_URL', undefined);
      if (mode === '--check') process.argv.push('--check');
      if (mode === 'missing database') vi.stubEnv('DATABASE_URL', undefined);
      if (mode === 'invalid arguments') process.argv.push('--manifest-image', 'other');
      expect(await main()).toBe(2);
      expect(journal.recordAttempt).not.toHaveBeenCalled();
    },
  );
});

vi.mock('../src/repo/interactive-checkout.js', async (original) => ({
  ...(await original<typeof import('../src/repo/interactive-checkout.js')>()),
  suspendCheckoutSessions: vi.fn(async () => () => {}),
}));
import {
  suspendCheckoutSessions,
  CheckoutSessionsBusyError,
} from '../src/repo/interactive-checkout.js';
import { execFile } from 'node:child_process';
import {
  cp,
  mkdir,
  lstat,
  mkdtemp,
  readFile,
  readdir,
  rename,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { REPO_JOB_NAMES } from '@haive/shared';
import { UnrecoverableError, type Job, type Processor } from 'bullmq';
import { schema } from '@haive/database';
import * as repositoryLocks from '@haive/database';
import * as fsSafe from '@haive/shared/fs-safe';
import { restoreFaults } from '../src/project-state/set-aside.js';
import * as projections from '../src/project-state/set-aside.js';
import * as stateWriter from '../src/project-state/write.js';
import type { Database } from '@haive/database';
import type { RepoJobPayload } from '@haive/shared';
import { failGit, type FakeGit } from './support/fake-git.js';
import { killGit } from './support/kill-git.js';

const fsFaults = vi.hoisted(() => ({
  remove: false,
  stat: null as null | { anchor: string; rel: string },
}));
vi.mock('@haive/shared/fs-safe', async (original) => {
  const real = await original<typeof import('@haive/shared/fs-safe')>();
  return {
    ...real,
    lstatNoFollow: async (...args: Parameters<typeof real.lstatNoFollow>) => {
      if (fsFaults.stat?.anchor === args[0] && fsFaults.stat.rel === args[1]) {
        if (args[2]?.strict) throw Object.assign(new Error('checkout stat EIO'), { code: 'EIO' });
        return null;
      }
      return real.lstatNoFollow(...args);
    },
    removeNoFollow: async (...args: Parameters<typeof real.removeNoFollow>) => {
      if (fsFaults.remove && args[1].includes('.rebuild-'))
        throw Object.assign(new Error('staging cleanup EIO'), { code: 'EIO' });
      return real.removeNoFollow(...args);
    },
  };
});

const h = vi.hoisted(() => ({
  persist: vi.fn(),
  restore: vi.fn(),
  seed: vi.fn(),
  helper: vi.fn(),
  clone: vi.fn(),
  /** Stands in for the copy that follows the move; null runs the real one. */
  copyFault: null as null | ((src: string, dest: string) => Promise<void>),
  holding: 0,
  taskWorktrees: [] as Record<string, unknown>[],
  legacyWorktrees: [] as Record<string, unknown>[],
  processor: null as Processor | null,
}));
vi.mock('../src/repo/clone.js', async (original) => {
  const real = await original<typeof import('../src/repo/clone.js')>();
  return {
    ...real,
    withRootClaim: async (_db: unknown, _id: string, fn: () => Promise<void>) => fn(),
    persistDetection: h.persist,
    restoreProjectData: h.restore,
    gitClone: h.clone,
    copyTree: (src: string, dest: string) =>
      h.copyFault ? h.copyFault(src, dest) : real.copyTree(src, dest),
  };
});
vi.mock('../src/repo/git-push.js', async (original) => ({
  ...(await original<typeof import('../src/repo/git-push.js')>()),
  buildCredentialHelper: h.helper,
}));
vi.mock('../src/plan/mirror.js', async (original) => ({
  ...(await original<typeof import('../src/plan/mirror.js')>()),
  seedPlanBaseFromCheckout: h.seed,
}));
vi.mock('bullmq', async (original) => ({
  ...(await original<typeof import('bullmq')>()),
  Worker: class {
    constructor(_name: string, processor: Processor) {
      h.processor = processor;
    }
    on() {}
  },
}));
vi.mock('../src/db.js', () => ({ getDb: () => db }));
vi.mock('../src/redis.js', () => ({ getBullRedis: () => ({}) }));
import { startRepoWorker } from '../src/queues/repo-queue.js';
import { usableCheckout } from '../src/repo/refresh.js';
import { handleRefresh } from './support/repo-preparation.js';

const exec = promisify(execFile);
const git = async (cwd: string, args: string[]) =>
  (
    await exec('git', args, {
      cwd,
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: 'T',
        GIT_AUTHOR_EMAIL: 't@local',
        GIT_COMMITTER_NAME: 'T',
        GIT_COMMITTER_EMAIL: 't@local',
      },
    })
  ).stdout.trim();
let root: string;
let shim: FakeGit | null = null;
const row: {
  status: string;
  statusMessage?: string;
  errorCode?: string | null;
  refreshPending?: boolean;
  refreshJobId?: string | null;
  checkoutSessionReason?: string | null;
} = {
  status: 'ready',
};
const db = {
  execute: async () => {},
  query: {
    repositories: { findFirst: async () => row },
    taskSteps: { findMany: async () => h.legacyWorktrees },
    users: { findFirst: async () => ({ role: 'admin' }) },
    tasks: {
      findMany: async (opts: { columns?: { worktreePath?: boolean } }) =>
        opts.columns?.worktreePath
          ? h.taskWorktrees
          : Array.from({ length: h.holding }, () => ({ id: 'holder' })),
    },
  },
  transaction: async (fn: (tx: unknown) => unknown) => fn(db),
  select: () => ({
    from: (table: unknown) => ({
      where: () => ({
        for: async () =>
          table === schema.repositories ? [{ id: 'r1', userId: 'u1', ...row }] : [],
        limit: async () =>
          table === schema.planNodes
            ? [{ id: 'node' }]
            : table === schema.repositories
              ? [row]
              : [],
      }),
    }),
  }),
  insert: () => ({ values: () => ({ onConflictDoUpdate: async () => {} }) }),
  update: () => ({
    set: (values: object) => ({
      where: () =>
        Object.assign(Promise.resolve(Object.assign(row, values)), {
          returning: async () => [row],
        }),
    }),
  }),
} as unknown as Database;
beforeEach(async () => {
  vi.clearAllMocks();
  row.status = 'cloning';
  h.holding = 0;
  h.taskWorktrees = [];
  h.legacyWorktrees = [];
  h.copyFault = null;
  fsFaults.remove = false;
  fsFaults.stat = null;
  h.seed.mockResolvedValue(undefined);
  h.restore.mockReset().mockResolvedValue(undefined);
  delete row.statusMessage;
  delete row.errorCode;
  delete row.checkoutSessionReason;
  h.persist.mockImplementation(async (_db, _id, _dest, note) => {
    row.status = 'ready';
    row.statusMessage = note;
  });
  root = await mkdtemp(path.join(tmpdir(), 'refresh-operation-'));
});
afterEach(async () => {
  vi.restoreAllMocks();
  delete restoreFaults.afterRestore;
  delete restoreFaults.beforePutBack;
  await shim?.restore();
  shim = null;
  await rm(root, { recursive: true, force: true });
});
async function fixture() {
  const source = path.join(root, 'source');
  const dest = path.join(root, 'u1', 'r1');
  await mkdir(source);
  await mkdir(path.dirname(dest));
  await git(source, ['init', '-b', 'main']);
  await git(source, ['commit', '--allow-empty', '-m', 'one']);
  await git(root, ['clone', source, dest]);
  await git(source, ['commit', '--allow-empty', '-m', 'two']);
  await mkdir(path.join(dest, '.haive-data'));
  await writeFile(path.join(dest, '.haive-data/plan.md'), 'pending\n');
  return {
    dest,
    payload: {
      source: 'local_path',
      localPath: source,
      userId: 'u1',
      repositoryId: 'r1',
    } as RepoJobPayload,
  };
}
it.each(['failed git-path', 'external git-dir'])(
  'refresh refuses an unreadable operation: %s',
  async (kind) => {
    const { dest, payload } = await fixture();
    const before = await git(dest, ['rev-parse', 'HEAD']);
    if (kind === 'failed git-path') shim = await failGit(['rev-parse', '--git-path']);
    else {
      const gitDir = path.join(root, 'outside.git');
      await rename(path.join(dest, '.git'), gitDir);
      await writeFile(path.join(dest, '.git'), `gitdir: ${gitDir}\n`);
    }
    await handleRefresh(payload, db, root);
    expect(row.status).toBe('ready');
    expect(row.statusMessage).toMatch(
      /^Not refreshed: .*could not be checked for an open merge or rebase .*The checkout was not moved\.$/,
    );
    await shim?.restore();
    shim = null;
    expect(await git(dest, ['rev-parse', 'HEAD'])).toBe(before);
    expect(await readFile(path.join(dest, '.haive-data/plan.md'), 'utf8')).toBe('pending\n');
  },
);

it('an unknown checkout fails through the queue without detection, import or rebuild', async () => {
  const { dest, payload } = await fixture();
  const before = await git(dest, ['rev-parse', 'HEAD']);
  shim = await failGit(['rev-parse', '--show-cdup']);
  await expect(runRefresh(payload)).rejects.toThrow(
    /^Not refreshed: the checkout could not be examined \(.*\)\. Nothing was moved\. Retry cannot help until the checkout is repaired\. Removing the repository deletes this checkout, including any commit that was never pushed\.$/,
  );
  expect(h.persist).not.toHaveBeenCalled();
  expect(h.seed).not.toHaveBeenCalled();
  expect(row.status).toBe('error');
  expect(row.statusMessage).toMatch(/^Not refreshed: the checkout could not be examined \(/);
  await shim.restore();
  shim = null;
  expect(await git(dest, ['rev-parse', 'HEAD'])).toBe(before);
  expect(await readFile(path.join(dest, '.haive-data/plan.md'), 'utf8')).toBe('pending\n');
});

it.each([false, true])(
  'a git read that never finished does not tell the user to repair the checkout (check only: %s)',
  async (checkCheckoutOnly) => {
    const { dest, payload } = await fixture();
    row.errorCode = 'source_repair_needed';
    shim = await killGit(['rev-parse', '--show-cdup']);
    await expect(runRefresh({ ...payload, checkCheckoutOnly })).rejects.toThrow(
      /^Not refreshed: the checkout could not be examined \(.*SIGKILL.*\)\. Nothing was moved\.$/,
    );
    expect(row.status).toBe('error');
    expect(row.statusMessage).not.toContain('Retry cannot help');
    // A check-only job keeps the repair code it was started for, so Retry cannot rebuild.
    expect(row.errorCode).toBe(checkCheckoutOnly ? 'source_repair_needed' : null);
    await shim.restore();
    shim = null;
    expect(await readFile(path.join(dest, '.haive-data/plan.md'), 'utf8')).toBe('pending\n');
  },
);

it.each(['HEAD', '.git'] as const)(
  'Check repair leaves an unusable checkout with missing %s untouched',
  async (missing) => {
    const { dest, payload } = await fixture();
    row.errorCode = 'source_repair_needed';
    await rm(path.join(dest, missing === 'HEAD' ? '.git/HEAD' : '.git'), { recursive: true });
    expect(await usableCheckout(dest)).toBe('unusable');
    await expect(runRefresh({ ...payload, checkCheckoutOnly: true })).rejects.toThrow(
      /checkout.*repair/i,
    );
    expect(row).toMatchObject({ status: 'error', errorCode: 'source_repair_needed' });
    expect(await readdir(path.dirname(dest))).toEqual(['r1']);
    expect(await readFile(path.join(dest, '.haive-data/plan.md'), 'utf8')).toBe('pending\n');
    expect(
      await lstat(path.join(dest, missing === 'HEAD' ? '.git/HEAD' : '.git')).catch(() => null),
    ).toBeNull();
    expect(h.seed).not.toHaveBeenCalled();
    expect(h.restore).not.toHaveBeenCalled();
    expect(h.persist).not.toHaveBeenCalled();
  },
);

it('Check repair resumes an ordinary refresh once the checkout is usable', async () => {
  const { dest, payload } = await fixture();
  await runRefresh({ ...payload, checkCheckoutOnly: true });
  expect(row.status).toBe('ready');
  expect(await git(dest, ['rev-parse', 'HEAD'])).toBe(
    await git(payload.localPath!, ['rev-parse', 'HEAD']),
  );
  expect(h.restore).not.toHaveBeenCalled();
});

async function runRefresh(payload: RepoJobPayload) {
  row.refreshPending = true;
  row.refreshJobId = 'refresh-job';
  startRepoWorker(root);
  return h.processor!({ id: 'refresh-job', name: REPO_JOB_NAMES.REFRESH, data: payload } as Job);
}

it.each(['checkout_repair_needed', 'source_repair_needed'])(
  'T602 member 6: keeps %s after a failed recovery build',
  async (errorCode) => {
    const { dest, payload } = await fixture();
    row.errorCode = errorCode;
    await rm(path.join(dest, '.git'), { recursive: true });
    h.copyFault = async () => {
      throw new Error('recovery copy failed');
    };
    await expect(runRefresh({ ...payload, recoverCheckout: true })).rejects.toThrow(
      'recovery copy failed',
    );
    expect(row).toMatchObject({ status: 'error', errorCode, refreshPending: false });
  },
);

it.each(['usable', 'unusable', 'unknown', 'holding', 'refused'] as const)(
  'refresh %s reaches a terminal repository status',
  async (kind) => {
    const { dest, payload } = await fixture();
    if (kind === 'usable') await git(payload.localPath!, ['reset', '--hard', 'HEAD^']);
    if (kind === 'unusable') await rm(path.join(dest, '.git'), { recursive: true });
    if (kind === 'unknown') shim = await failGit(['rev-parse', '--show-cdup']);
    if (kind === 'holding') h.holding = 1;
    if (kind === 'refused') await git(dest, ['checkout', '--detach']);
    await runRefresh(payload).catch(() => undefined);
    expect(row.status).toBe(kind === 'unknown' ? 'error' : 'ready');
    expect(['ready', 'error']).toContain(row.status);
  },
);
it.each([false, true])(
  'later unreadable gate puts pending bytes and index back (put-back fails: %s)',
  async (failedPutBack) => {
    const { dest, payload } = await fixture();
    const file = '.haive-data/plan.md';
    await git(dest, ['add', '--', file]);
    const staged = await git(dest, ['ls-files', '-s', '--', file]);
    const before = await git(dest, ['rev-parse', 'HEAD']);
    let restored = 0;
    restoreFaults.afterRestore = async () => {
      restored++;
      expect(await readFile(path.join(dest, file), 'utf8').catch(() => null)).toBeNull();
      expect(await git(dest, ['ls-files', '-s', '--', file])).toBe('');
      // A sweep leaves another pending file after capture. The next pre-move gate must put back the captured one.
      await writeFile(path.join(dest, '.haive-data/plan.json'), '{}\n');
      shim = await failGit(['rev-parse', '--git-path']);
    };
    const putError = new Error('put-back fault');
    if (failedPutBack)
      restoreFaults.beforePutBack = () => {
        throw putError;
      };
    if (failedPutBack) {
      const err = await handleRefresh(payload, db, root).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(AggregateError);
      expect((err as AggregateError).errors).toContain(putError);
      expect((err as AggregateError).errors[0]).toHaveProperty(
        'name',
        'GitOperationUnreadableError',
      );
    } else {
      await handleRefresh(payload, db, root);
      expect(row.statusMessage).toMatch(/could not be checked.*The checkout was not moved/);
      expect(await readFile(path.join(dest, file), 'utf8')).toBe('pending\n');
      expect(await git(dest, ['ls-files', '-s', '--', file])).toBe(staged);
    }
    expect(restored).toBe(1);
    expect(await git(dest, ['rev-parse', 'HEAD'])).toBe(before);
  },
);

it.each(['.git/HEAD', '.git/objects'])(
  'refresh keeps a checkout with no %s aside and copies a usable replacement',
  async (missing) => {
    const { dest, payload } = await fixture();
    await rm(path.join(dest, missing), { recursive: true });
    await runRefresh(payload);
    const aside = (await readdir(path.dirname(dest))).find((entry) =>
      entry.startsWith('r1.aside-'),
    );
    expect(aside).toBeTruthy();
    expect(
      await readFile(path.join(path.dirname(dest), aside!, '.haive-data/plan.md'), 'utf8'),
    ).toBe('pending\n');
    await expect(readFile(path.join(path.dirname(dest), aside!, missing))).rejects.toHaveProperty(
      'code',
      'ENOENT',
    );
    expect(await git(dest, ['rev-parse', 'HEAD'])).toBe(
      await git(payload.localPath!, ['rev-parse', 'HEAD']),
    );
    expect(row.status).toBe('ready');
    expect(row.statusMessage).toContain(aside);
  },
);

/** A remote-sourced payload for the same repository the fixture cloned from a folder. */
const remotePayload = {
  source: 'git_https',
  remoteUrl: 'https://git.example.test/r1.git',
  credentialsId: 'cred-1',
  branch: 'main',
  userId: 'u1',
  repositoryId: 'r1',
} as RepoJobPayload;

async function untouched(dest: string): Promise<void> {
  expect(await readdir(path.dirname(dest))).toEqual(['r1']);
  expect(await readFile(path.join(dest, '.haive-data/plan.md'), 'utf8')).toBe('pending\n');
  expect(h.persist).not.toHaveBeenCalled();
}

it('a credential that cannot be built leaves the unusable checkout where it was', async () => {
  const { dest } = await fixture();
  await rm(path.join(dest, '.git/HEAD'));
  h.helper.mockRejectedValueOnce(new Error('the stored credential could not be read'));
  const err = await handleRefresh(remotePayload, db, root).catch((e: unknown) => e);
  await untouched(dest);
  expect(h.clone).not.toHaveBeenCalled();
  expect((err as Error).message).toBe('the stored credential could not be read');
});

it('a source folder that is gone leaves the unusable checkout where it was', async () => {
  const { dest, payload } = await fixture();
  await rm(path.join(dest, '.git/HEAD'));
  await rm(payload.localPath!, { recursive: true });
  const err = await handleRefresh(payload, db, root).catch((e: unknown) => e);
  await untouched(dest);
  expect((err as Error).message).toBe(
    `Not refreshed: the folder this repository was imported from (${payload.localPath}) is gone. Nothing was moved.`,
  );
});

const gitfile = (text: string | Buffer) => async (dir: string) => {
  await rm(path.join(dir, '.git'), { recursive: true });
  await writeFile(path.join(dir, '.git'), text);
};
/** The ways a `.git` stops being what git requires that refresh-usable-checkout.test.ts reads as
 *  unusable, applied here to the folder a repository was imported from. */
const deadGit: Array<[string, (dir: string) => Promise<void>]> = [
  ['no .git', (dir) => rm(path.join(dir, '.git'), { recursive: true })],
  ['no HEAD', (dir) => rm(path.join(dir, '.git/HEAD'))],
  [
    'an empty .git directory',
    async (dir) => {
      await rm(path.join(dir, '.git'), { recursive: true });
      await mkdir(path.join(dir, '.git'));
    },
  ],
  ['no objects/', (dir) => rm(path.join(dir, '.git/objects'), { recursive: true })],
  ['no refs/', (dir) => rm(path.join(dir, '.git/refs'), { recursive: true })],
  ['an empty HEAD', (dir) => writeFile(path.join(dir, '.git/HEAD'), '')],
  ['a zero-filled HEAD', (dir) => writeFile(path.join(dir, '.git/HEAD'), Buffer.alloc(21))],
  [
    'a HEAD of 39 hex digits',
    async (dir) => {
      const oid = await git(dir, ['rev-parse', 'HEAD']);
      await writeFile(path.join(dir, '.git/HEAD'), `${oid.slice(0, 39)}\n`);
    },
  ],
  [
    'a HEAD that is neither a ref nor an object id',
    (dir) => writeFile(path.join(dir, '.git/HEAD'), 'garbage\n'),
  ],
  ['an empty .git file', gitfile('')],
  ['a .git file that is not a gitfile', gitfile('garbage\n')],
  ['a .git file with no space after gitdir:', gitfile('gitdir:meta.git\n')],
  [
    'a .git file behind a byte-order mark',
    gitfile(Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('gitdir: meta.git\n')])),
  ],
  ['a .git file naming a missing relative gitdir', gitfile('gitdir: missing.git\n')],
  [
    'a .git file naming a missing absolute gitdir',
    (dir) => gitfile(`gitdir: ${path.join(dir, 'missing.git')}\n`)(dir),
  ],
];

it.each(deadGit)(
  'a source folder with %s is refused before anything moves, however often it is refreshed',
  async (_shape, breakGit) => {
    const { dest, payload } = await fixture();
    await rm(path.join(dest, '.git/HEAD'));
    await breakGit(payload.localPath!);
    // The control means something only while both the checkout and its source read as dead.
    expect(await usableCheckout(dest)).toBe('unusable');
    expect(await usableCheckout(payload.localPath!)).toBe('unusable');
    for (let refresh = 1; refresh <= 3; refresh++) {
      await expect(runRefresh(payload)).rejects.toThrow(
        /^Not refreshed: the folder this repository was imported from \(.*\) is not a usable git checkout\. Nothing was moved\.$/,
      );
      expect(row.status).toBe('error');
      expect(row.statusMessage).toMatch(/is not a usable git checkout\. Nothing was moved\.$/);
      await untouched(dest);
    }
  },
);

it('a source folder git gave no answer in is refused with that, and without repair advice', async () => {
  const { dest, payload } = await fixture();
  await rm(path.join(dest, '.git/HEAD'));
  // The first --show-cdup read is the checkout's own; the second is the folder's.
  shim = await killGit(['rev-parse', '--show-cdup'], { after: 1 });
  await expect(runRefresh(payload)).rejects.toThrow(
    /^Not refreshed: the folder this repository was imported from \(.*\) could not be examined \(.*SIGKILL.*\)\. Nothing was moved\.$/,
  );
  expect(row.status).toBe('error');
  await untouched(dest);
});

it('a source folder git exited over without proof it is dead is refused with the repair advice', async () => {
  const { dest, payload } = await fixture();
  await rm(path.join(dest, '.git/HEAD'));
  // A link standing where .git should be: no structural read can call it dead, and git exits 128.
  const source = payload.localPath!;
  await rm(path.join(source, '.git'), { recursive: true });
  await mkdir(path.join(source, 'metadata'));
  await symlink('metadata', path.join(source, '.git'));
  expect(await usableCheckout(source)).toEqual({ unknown: 'git exited 128', repairNeeded: true });
  for (let refresh = 1; refresh <= 3; refresh++) {
    await expect(runRefresh(payload)).rejects.toThrow(
      /^Not refreshed: the folder this repository was imported from \(.*\) could not be examined \(git exited 128\)\. Nothing was moved\. Retry cannot help until that folder is repaired\.$/,
    );
    expect(row.status).toBe('error');
    await untouched(dest);
  }
});

it('a usable source folder is still copied over an unusable checkout', async () => {
  const { dest, payload } = await fixture();
  await rm(path.join(dest, '.git/HEAD'));
  await runRefresh(payload);
  const asides = (await readdir(path.dirname(dest))).filter((entry) =>
    entry.startsWith('r1.aside-'),
  );
  expect(asides).toHaveLength(1);
  expect(await git(dest, ['rev-parse', 'HEAD'])).toBe(
    await git(payload.localPath!, ['rev-parse', 'HEAD']),
  );
  expect(row.status).toBe('ready');
  expect(row.statusMessage).toContain(`kept next to the checkout as ${asides[0]}`);
  expect(row.statusMessage).not.toContain(path.dirname(dest));
});

const asidesOf = async (dest: string) =>
  (await readdir(path.dirname(dest)))
    .filter((entry) => entry.startsWith('r1.aside-'))
    .map((entry) => path.join(path.dirname(dest), entry));

/** Stands the copy or clone that follows the move in for one that leaves half a tree behind and throws. */
function failBuilding(kind: 'copy' | 'clone', cause: Error) {
  const leaveHalf = async (to: string) => {
    await mkdir(to, { recursive: true });
    await writeFile(path.join(to, 'half.txt'), 'x\n');
    throw cause;
  };
  if (kind === 'copy') h.copyFault = (_src, to) => leaveHalf(to);
  else h.clone.mockImplementationOnce((_url: string, to: string) => leaveHalf(to));
}
/** A tree the copy or clone finished that is not a checkout: the copy leaves a file, the clone nothing. */
function buildNoCheckout(kind: 'copy' | 'clone') {
  if (kind === 'copy')
    h.copyFault = async (_src, to) => {
      await writeFile(path.join(to, 'notes.md'), 'no .git\n');
    };
}
/** The payload each kind of rebuild comes from; the fixture's folder is a usable source for `copy`. */
const rebuildFrom = { copy: (payload: RepoJobPayload) => payload, clone: () => remotePayload };

it.each(['copy', 'clone'] as const)(
  'a %s that throws after the move ends the job unrecoverably, naming the aside and keeping the cause',
  async (kind) => {
    const { dest, payload } = await fixture();
    await rm(path.join(dest, '.git/HEAD'));
    const cause = new Error(`${kind} failed: simulated`);
    failBuilding(kind, cause);
    const err = await runRefresh(rebuildFrom[kind](payload)).catch((e: unknown) => e);
    const [aside, ...more] = await asidesOf(dest);
    expect(more).toEqual([]);
    expect(err).toBeInstanceOf(UnrecoverableError);
    expect((err as Error).message).toContain(path.basename(aside!));
    expect((err as Error).message).toContain(cause.message);
    expect((err as Error).cause).toBe(cause);
    expect(row.status).toBe('error');
    expect(row.statusMessage).toContain(`kept next to the checkout as ${path.basename(aside!)}`);
    expect(row.statusMessage).toBe((err as Error).message);
    expect(h.persist).not.toHaveBeenCalled();
    expect(await readFile(path.join(aside!, '.haive-data/plan.md'), 'utf8')).toBe('pending\n');
  },
);

it.each(['copy', 'clone'] as const)(
  'a %s that builds a tree that is not usable ends the job unrecoverably, naming the aside',
  async (kind) => {
    const { dest, payload } = await fixture();
    await rm(path.join(dest, '.git/HEAD'));
    buildNoCheckout(kind);
    const err = await runRefresh(rebuildFrom[kind](payload)).catch((e: unknown) => e);
    const [aside, ...more] = await asidesOf(dest);
    expect(more).toEqual([]);
    expect(err).toBeInstanceOf(UnrecoverableError);
    expect((err as Error).message).toContain(path.basename(aside!));
    expect((err as Error).message).toMatch(
      /the rebuilt checkout is not usable\.\n\nThe previous folder was kept next to the checkout as r1\.aside-[\dTZ-]+\. Its files and unpushed commits are retained there\.$/,
    );
    expect(row.status).toBe('error');
    expect(row.statusMessage).toContain(`kept next to the checkout as ${path.basename(aside!)}`);
    expect(row.statusMessage).toBe((err as Error).message);
    expect(h.persist).not.toHaveBeenCalled();
    expect(await readFile(path.join(aside!, '.haive-data/plan.md'), 'utf8')).toBe('pending\n');
  },
);

it('a rebuilt tree git gave no answer about ends the job unrecoverably too, and says why', async () => {
  const { dest } = await fixture();
  await rm(path.join(dest, '.git/HEAD'));
  // The first --show-cdup read is the checkout's own; the second is the rebuilt tree's.
  shim = await killGit(['rev-parse', '--show-cdup'], { after: 1 });
  h.clone.mockImplementationOnce((_url: string, to: string) => mkdir(to, { recursive: true }));
  const err = await runRefresh(remotePayload).catch((e: unknown) => e);
  const [aside] = await asidesOf(dest);
  expect(err).toBeInstanceOf(UnrecoverableError);
  expect((err as Error).message).toContain(path.basename(aside!));
  expect((err as Error).message).toMatch(
    /the rebuilt checkout could not be examined \(.*SIGKILL.*\)\.\n\nThe previous folder was kept next to the checkout as r1\.aside-[\dTZ-]+\. Its files and unpushed commits are retained there\.$/,
  );
  expect(row.status).toBe('error');
  expect(h.persist).not.toHaveBeenCalled();
});

it.each(['throws', 'builds no checkout'] as const)(
  'a clone that %s after nothing was set aside ends the job unrecoverably and names no folder',
  async (how) => {
    const { dest } = await fixture();
    await rm(dest, { recursive: true });
    const cause = new Error('clone failed: simulated');
    if (how === 'throws') failBuilding('clone', cause);
    const err = await runRefresh(remotePayload).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(UnrecoverableError);
    expect((err as Error).cause).toBe(how === 'throws' ? cause : undefined);
    expect((err as Error).message).not.toContain('previous folder');
    expect(await asidesOf(dest)).toEqual([]);
    expect(row.status).toBe('error');
  },
);

it('a refusal before the move stays an ordinary error, which nothing makes final', async () => {
  const { dest, payload } = await fixture();
  await rm(path.join(dest, '.git/HEAD'));
  await rm(payload.localPath!, { recursive: true });
  const err = await runRefresh(payload).catch((e: unknown) => e);
  expect(err).toBeInstanceOf(Error);
  expect(err).not.toBeInstanceOf(UnrecoverableError);
  await untouched(dest);
});

it('the credential built before the move reaches the clone that follows it', async () => {
  const { dest } = await fixture();
  await rm(path.join(dest, '.git/HEAD'));
  const auth = { argv: ['-c', 'credential.helper=x'], env: { GIT_HAIVE_USER: 'u' }, secret: 's' };
  h.helper.mockResolvedValueOnce(auth);
  h.clone.mockImplementationOnce(async (_url, to) => {
    const siblings = await readdir(path.dirname(dest));
    expect(siblings.filter((entry) => entry.startsWith('r1.aside-'))).toHaveLength(1);
    expect(siblings).not.toContain('r1');
    // What a real clone leaves, since the rebuild reads what it built.
    expect(to).toMatch(/r1\.rebuild-[0-9a-f-]{36}$/);
    await git(root, ['clone', path.join(root, 'source'), to]);
  });
  await handleRefresh(remotePayload, db, root);
  expect(h.helper).toHaveBeenCalledWith(db, 'cred-1', 'u1', 'https://git.example.test/r1.git');
  expect(h.clone).toHaveBeenCalledWith(
    'https://git.example.test/r1.git',
    expect.stringMatching(/r1\.rebuild-[0-9a-f-]{36}$/),
    'main',
    auth,
    {
      db,
      userId: 'u1',
    },
  );
  expect(row.status).toBe('ready');
});

it('an unreadable first gate after a retry puts pending bytes and index back', async () => {
  const { dest, payload } = await fixture();
  const file = '.haive-data/plan.md';
  await git(dest, ['add', '--', file]);
  const staged = await git(dest, ['ls-files', '-s', '--', file]);
  const before = await git(dest, ['rev-parse', 'HEAD']);
  const aside = vi.spyOn(projections, 'setAsideHaiveProjections');
  const restore = vi
    .spyOn(projections, 'restoreProjectionsInTx')
    .mockImplementationOnce(async () => {
      await expect(readFile(path.join(dest, file))).rejects.toHaveProperty('code', 'ENOENT');
      expect(await git(dest, ['ls-files', '-s', '--', file])).toBe('');
      await writeFile(path.join(dest, '.haive-data/plan.json'), '{}\n');
      shim = await failGit(['rev-parse', '--git-path']);
      return { outcome: 'retry' };
    });
  await handleRefresh(payload, db, root);
  expect(restore).toHaveBeenCalledOnce();
  expect(aside).toHaveBeenCalledTimes(2);
  await expect(aside.mock.results[1]!.value).rejects.toHaveProperty(
    'name',
    'GitOperationUnreadableError',
  );
  expect(row.statusMessage).toMatch(/could not be checked.*The checkout was not moved/);
  expect(await readFile(path.join(dest, file), 'utf8')).toBe('pending\n');
  expect(await git(dest, ['ls-files', '-s', '--', file])).toBe(staged);
  expect(await git(dest, ['rev-parse', 'HEAD'])).toBe(before);
});

it('a copy that fails after copying valid Git metadata leaves no checkout for Retry to bless', async () => {
  const { dest, payload } = await fixture();
  await rm(path.join(dest, '.git/HEAD'));
  const source = payload.localPath!;
  await writeFile(path.join(source, 'complete.txt'), 'must be copied\n');
  await git(source, ['add', 'complete.txt']);
  await git(source, ['commit', '-m', 'tracked file']);
  h.copyFault = async (src, to) => {
    await git(root, ['clone', src, to]);
    await rm(path.join(to, 'complete.txt'));
    throw new Error('copy interrupted after Git metadata');
  };
  await expect(runRefresh(payload)).rejects.toBeInstanceOf(UnrecoverableError);
  const [aside] = await asidesOf(dest);
  expect.soft(await lstat(dest).catch(() => null)).toBeNull();
  expect.soft(await readdir(path.dirname(dest))).toEqual([path.basename(aside!)]);
  await runRefresh(payload).catch(() => undefined);
  expect(row.status).toBe('error');
  expect(h.persist).not.toHaveBeenCalled();
  expect(await asidesOf(dest)).toEqual([aside]);
  expect(await readFile(path.join(aside!, '.haive-data/plan.md'), 'utf8')).toBe('pending\n');
});

it('the checkout stays absent throughout a copy and appears complete only after the copy finishes', async () => {
  const { dest, payload } = await fixture();
  await rm(path.join(dest, '.git/HEAD'));
  await writeFile(path.join(payload.localPath!, 'complete.txt'), 'all bytes\n');
  let copyTarget: string | undefined;
  const visible: boolean[] = [];
  h.copyFault = async (src, to) => {
    copyTarget = to;
    visible.push((await lstat(dest).catch(() => null)) !== null);
    await git(root, ['clone', src, to]);
    await writeFile(path.join(to, 'complete.txt'), 'all bytes\n');
    visible.push((await lstat(dest).catch(() => null)) !== null);
  };
  await runRefresh(payload);
  expect(visible).toEqual([false, false]);
  expect(path.dirname(copyTarget!)).toBe(path.dirname(dest));
  expect(copyTarget).not.toBe(dest);
  expect(await readFile(path.join(dest, 'complete.txt'), 'utf8')).toBe('all bytes\n');
  expect(await lstat(copyTarget!).catch(() => null)).toBeNull();
  expect(row.status).toBe('ready');
});

it('a refused staging cleanup keeps both the original aside and the unfinished copy named', async () => {
  const { dest, payload } = await fixture();
  await rm(path.join(dest, '.git/HEAD'));
  fsFaults.remove = true;
  const cause = new Error('copy interrupted');
  failBuilding('copy', cause);
  const err = await runRefresh(payload).catch((e: unknown) => e);
  const siblings = await readdir(path.dirname(dest));
  const aside = siblings.find((name) => name.startsWith('r1.aside-'))!;
  const staging = siblings.find((name) => name.startsWith('r1.rebuild-'));
  expect(staging).toBeDefined();
  expect(err).toBeInstanceOf(UnrecoverableError);
  expect((err as Error).cause).toBe(cause);
  expect(row.statusMessage).toContain(aside);
  expect(row.statusMessage).toContain(staging);
  expect(row.statusMessage).toContain('staging cleanup EIO');
  expect(await lstat(dest).catch(() => null)).toBeNull();
  expect(h.persist).not.toHaveBeenCalled();
});

it.each(['copy', 'clone'] as const)(
  'a failed checkout stat refuses the %s rebuild before anything is moved or built',
  async (kind) => {
    const { dest, payload } = await fixture();
    await rm(path.join(dest, '.git/HEAD'));
    // fs-safe folds non-ENOENT failures into null unless strict was requested.
    fsFaults.stat = { anchor: root, rel: 'u1/r1' };
    const copy = vi.fn(async () => undefined);
    h.copyFault = copy;
    const err = await runRefresh(rebuildFrom[kind](payload)).catch((e: unknown) => e);
    expect(err).toMatchObject({ code: 'EIO', message: 'checkout stat EIO' });
    expect(err).not.toBeInstanceOf(UnrecoverableError);
    await untouched(dest);
    expect(copy).not.toHaveBeenCalled();
    expect(h.clone).not.toHaveBeenCalled();
    expect(row.status).toBe('error');
  },
);

it('rechecks a repaired checkout on a recovery job, keeping its files and clearing the code', async () => {
  const { dest, payload } = await fixture();
  await writeFile(path.join(dest, 'notes.txt'), 'uncommitted work');
  await handleRefresh({ ...payload, recoverCheckout: true }, db, root);
  expect((await readdir(path.dirname(dest))).filter((n) => n.includes('.aside-'))).toEqual([]);
  expect(await readFile(path.join(dest, 'notes.txt'), 'utf8')).toBe('uncommitted work');
  expect(await git(dest, ['rev-parse', 'HEAD'])).toBe(
    await git(payload.localPath!, ['rev-parse', 'HEAD']),
  );
  expect(h.persist).toHaveBeenCalledWith(db, 'r1', dest, null);
});

it.each([false, true])(
  'a usable checkout with holding tasks finishes ready without moving it (recovery: %s)',
  async (recoverCheckout) => {
    const { dest, payload } = await fixture();
    const before = await git(dest, ['rev-parse', 'HEAD']);
    await writeFile(path.join(dest, 'notes.txt'), 'uncommitted work');
    h.holding = 1;
    await handleRefresh({ ...payload, recoverCheckout }, db, root);
    expect(h.persist).toHaveBeenCalledWith(
      db,
      'r1',
      dest,
      'Not refreshed: 1 task is using this repository. Refresh once it finishes.',
    );
    expect(row.status).toBe('ready');
    expect(await readdir(path.dirname(dest))).toEqual(['r1']);
    expect(await git(dest, ['rev-parse', 'HEAD'])).toBe(before);
    expect(await readFile(path.join(dest, 'notes.txt'), 'utf8')).toBe('uncommitted work');
    expect(h.seed).not.toHaveBeenCalled();
    expect(h.clone).not.toHaveBeenCalled();
  },
);

it('seeds the legacy plan base before a recovery moves the old tree, best effort', async () => {
  const { dest, payload } = await fixture();
  await writeFile(path.join(dest, '.git/config'), '[core\n');
  h.seed.mockImplementationOnce(async () => {
    expect((await readdir(path.dirname(dest))).filter((n) => n.includes('.aside-'))).toEqual([]);
    expect(await readFile(path.join(dest, '.haive-data/plan.md'), 'utf8')).toBe('pending\n');
    throw new Error('legacy plan base unreadable');
  });
  await handleRefresh({ ...payload, recoverCheckout: true }, db, root);
  expect(h.seed).toHaveBeenCalledTimes(1);
  expect(row.status).toBe('ready');
});

it('refuses a rebuild at pickup when an unfinished task has a worktree under the checkout', async () => {
  const { dest, payload } = await fixture();
  await rm(path.join(dest, '.git/HEAD'));
  h.taskWorktrees = [
    { id: 'failed-task', worktreePath: path.join(dest, '.haive/worktrees/feature') },
  ];
  await expect(handleRefresh({ ...payload, recoverCheckout: true }, db, root)).rejects.toThrow(
    '1 task has a worktree inside this checkout',
  );
  expect((await readdir(path.dirname(dest))).filter((n) => n.includes('.aside-'))).toEqual([]);
  expect(h.persist).not.toHaveBeenCalled();
});

it.each([false, true])(
  'recounts legacy worktrees under the task lock (recovery: %s)',
  async (recoverCheckout) => {
    const { dest } = await fixture();
    await rm(path.join(dest, '.git/HEAD'));
    h.helper.mockImplementationOnce(async () => {
      h.taskWorktrees = [{ id: 'legacy-task', worktreePath: null }];
      h.legacyWorktrees = [
        {
          taskId: 'legacy-task',
          output: { mode: 'worktree', worktreePath: path.join(dest, '.haive/worktrees/legacy') },
        },
      ];
    });

    await expect(handleRefresh({ ...remotePayload, recoverCheckout }, db, root)).rejects.toThrow(
      '1 task has a worktree inside this checkout',
    );
    expect(h.clone).not.toHaveBeenCalled();
    expect(h.persist).not.toHaveBeenCalled();
    expect((await readdir(path.dirname(dest))).filter((n) => n.includes('.aside-'))).toEqual([]);
  },
);

it.each([false, true])(
  'recounts worktrees under the task lock after credentials are prepared (recovery: %s)',
  async (recoverCheckout) => {
    const { dest } = await fixture();
    await rm(path.join(dest, '.git/HEAD'));
    h.helper.mockImplementationOnce(async () => {
      h.taskWorktrees = [{ worktreePath: path.join(dest, '.haive/worktrees/late-task') }];
    });
    const lock = vi.spyOn(repositoryLocks, 'lockRepositoryTasksKey');
    const tx = { ...db };
    tx.query = {
      ...db.query,
      tasks: {
        ...db.query.tasks,
        findMany: vi.fn(async (opts: Parameters<typeof db.query.tasks.findMany>[0]) => {
          expect(lock).toHaveBeenCalledWith(tx, 'r1');
          return db.query.tasks.findMany(opts);
        }) as unknown as typeof db.query.tasks.findMany,
      } as unknown as typeof db.query.tasks,
    };
    const fenced = {
      ...db,
      transaction: async (fn: (conn: typeof tx) => unknown) => fn(tx),
    } as unknown as Database;
    await expect(
      handleRefresh({ ...remotePayload, recoverCheckout }, fenced, root),
    ).rejects.toThrow('1 task has a worktree inside this checkout');
    expect(tx.query.tasks.findMany).toHaveBeenCalled();
    expect(h.helper).toHaveBeenCalledOnce();
    expect(h.clone).not.toHaveBeenCalled();
    await untouched(dest);
  },
);

it('recounts checkout holders under the task lock after credentials are prepared', async () => {
  const { dest } = await fixture();
  await rm(path.join(dest, '.git/HEAD'));
  h.helper.mockImplementationOnce(async () => {
    h.holding = 1;
  });
  await expect(handleRefresh(remotePayload, db, root)).rejects.toThrow(
    'Not refreshed: 1 task is using this repository. Refresh once it finishes.',
  );
  expect(h.clone).not.toHaveBeenCalled();
  expect(suspendCheckoutSessions).not.toHaveBeenCalled();
  await untouched(dest);
});

it('holds the task and project-state locks for the rename and releases them before cloning', async () => {
  const { dest, payload } = await fixture();
  await rm(path.join(dest, '.git/HEAD'));
  let inTransaction = false;
  const lock = vi.spyOn(repositoryLocks, 'lockRepositoryTasksKey');
  const stateLock = vi.spyOn(stateWriter, 'lockProjectState');
  const tx = { ...db };
  const fenced = {
    ...db,
    update: () => ({
      set: (values: Record<string, unknown>) => {
        return {
          where: () =>
            Object.assign(Promise.resolve(Object.assign(row, values)), {
              returning: async () => [row],
            }),
        };
      },
    }),
    transaction: async (fn: (conn: typeof tx) => Promise<unknown>) => {
      // Earlier transactions cannot protect the rename, even when the fake reuses its handle.
      lock.mockClear();
      stateLock.mockClear();
      inTransaction = true;
      try {
        return await fn(tx);
      } finally {
        inTransaction = false;
      }
    },
  } as unknown as Database;
  const rename = fsSafe.renameNoFollow;
  vi.spyOn(fsSafe, 'renameNoFollow').mockImplementation(async (...args) => {
    // The old checkout's move holds the task key; publication of the complete private build
    // follows the clone with the renewing root claim still held, outside a database transaction.
    expect(inTransaction).toBe(args[1] === 'u1/r1');
    if (inTransaction) {
      expect(lock).toHaveBeenCalledWith(tx, 'r1');
      expect(stateLock).toHaveBeenCalledWith(tx, 'r1');
      expect(lock).toHaveBeenCalledBefore(stateLock);
    }
    return rename(...args);
  });
  h.helper.mockImplementationOnce(async () => {
    expect(inTransaction).toBe(false);
  });
  h.clone.mockImplementationOnce(async (_url, to) => {
    expect(inTransaction).toBe(false);
    await git(root, ['clone', payload.localPath!, to]);
  });
  await handleRefresh(remotePayload, fenced, root);
  expect(h.clone).toHaveBeenCalledOnce();
  expect(await asidesOf(dest)).toHaveLength(1);
  expect(row.status).toBe('ready');
});

it.each(['copy', 'clone'] as const)(
  'restores the private %s recovery before publishing and leaves source and aside intact',
  async (kind) => {
    const { dest, payload } = await fixture();
    const source = payload.localPath!;
    await mkdir(path.join(source, '.haive-data/state'), { recursive: true });
    for (const file of [
      'plan.json',
      'plan.md',
      'environment.json',
      'tooling.json',
      'exclusions.json',
    ])
      await writeFile(path.join(source, '.haive-data', file), 'stale');
    await writeFile(path.join(source, '.haive-data/state/stale'), 'stale');
    await mkdir(path.join(source, '.haive-data/knowledge_base'));
    await writeFile(path.join(source, '.haive-data/knowledge_base/keep.md'), 'keep');
    await writeFile(path.join(dest, '.git/config'), '[core\n');
    if (kind === 'clone')
      h.clone.mockImplementationOnce(async (_url, replacement) =>
        cp(source, replacement, { recursive: true }),
      );
    h.restore.mockImplementationOnce(async (_db, _id, replacement) => {
      expect(replacement).not.toBe(dest);
      await expect(readFile(path.join(dest, '.git/HEAD'))).rejects.toMatchObject({
        code: 'ENOENT',
      });
      expect((await readdir(path.join(replacement, '.haive-data'))).sort()).toEqual([
        'knowledge_base',
        'plan.json',
        'plan.md',
        'state',
      ]);
      await writeFile(path.join(replacement, '.haive-data/plan.json'), 'restored');
    });
    await handleRefresh(
      { ...(kind === 'copy' ? payload : remotePayload), recoverCheckout: true },
      db,
      root,
    );
    expect(h.restore).toHaveBeenCalledOnce();
    expect(await readFile(path.join(dest, '.haive-data/plan.json'), 'utf8')).toBe('restored');
    expect(await readFile(path.join(source, '.haive-data/plan.json'), 'utf8')).toBe('stale');
    expect(await readFile(path.join(dest, '.haive-data/knowledge_base/keep.md'), 'utf8')).toBe(
      'keep',
    );
    const aside = (await readdir(path.dirname(dest))).find((n) => n.includes('.aside-'))!;
    expect(
      await readFile(path.join(path.dirname(dest), aside, '.haive-data/plan.md'), 'utf8'),
    ).toBe('pending\n');
  },
);

it.each(['restore', 'late holder'] as const)(
  'keeps a private recovery and its journal when %s prevents publication',
  async (failure) => {
    const { dest, payload } = await fixture();
    await writeFile(path.join(dest, '.git/config'), '[core\n');
    h.restore.mockImplementationOnce(async (_db, _id, replacement) => {
      await mkdir(path.join(replacement, '.haive-data'), { recursive: true });
      await writeFile(path.join(replacement, '.haive-data/journal-proof'), 'keep private bytes');
      if (failure === 'restore') throw new Error('writer failed');
      h.holding = 1;
    });
    await expect(handleRefresh({ ...payload, recoverCheckout: true }, db, root)).rejects.toThrow(
      /private replacement was kept/,
    );
    expect(h.persist).not.toHaveBeenCalled();
    await expect(readFile(path.join(dest, '.git/HEAD'))).rejects.toMatchObject({ code: 'ENOENT' });
    const kept = (await readdir(path.dirname(dest))).find((n) => n.includes('.rebuild-'))!;
    expect(
      await readFile(path.join(path.dirname(dest), kept, '.haive-data/journal-proof'), 'utf8'),
    ).toBe('keep private bytes');
  },
);

it('does not report a private replacement after its publication acknowledgement failed', async () => {
  const { dest, payload } = await fixture();
  await writeFile(path.join(dest, '.git/config'), '[core\n');
  let restored = false;
  h.restore.mockImplementationOnce(async () => {
    restored = true;
  });
  const failedAck = {
    ...db,
    transaction: async (fn: (tx: Database) => unknown) => {
      const result = await fn(db);
      if (restored) throw new Error('publication acknowledgement lost');
      return result;
    },
  } as unknown as Database;
  await expect(
    handleRefresh({ ...payload, recoverCheckout: true }, failedAck, root),
  ).rejects.toThrow('restored replacement was published');
  expect(await git(dest, ['rev-parse', 'HEAD'])).toBe(
    await git(payload.localPath!, ['rev-parse', 'HEAD']),
  );
  expect((await readdir(path.dirname(dest))).filter((n) => n.includes('.rebuild-'))).toEqual([]);
});

it('T594 R1: keeps pending refresh work through backoff, then clears it on final failure', async () => {
  const { payload } = await fixture();
  h.seed.mockRejectedValue(new Error('transient seed failure'));
  row.refreshPending = true;
  startRepoWorker(root);
  const job = {
    id: 'refresh-job',
    name: REPO_JOB_NAMES.REFRESH,
    data: payload,
    opts: { attempts: 3 },
    attemptsMade: 0,
  } as Job<RepoJobPayload>;
  row.refreshJobId = job.id;
  await expect(h.processor!(job, 'token')).rejects.toThrow();
  expect(row.refreshPending).toBe(true);
  job.attemptsMade = 2;
  await expect(h.processor!(job, 'token')).rejects.toThrow();
  expect(row.refreshPending).toBe(false);
});

it('T594 R1: clears pending refresh work only after its handler succeeds', async () => {
  const { payload } = await fixture();
  row.refreshPending = true;
  await runRefresh(payload);
  expect(row).toMatchObject({ status: 'ready', refreshPending: false });
});

it('drains sessions after cloning commits and before the first rename', async () => {
  const { dest, payload } = await fixture();
  await rm(path.join(dest, '.git/HEAD'));
  let entered!: () => void;
  const captured = new Promise<void>((resolve) => {
    entered = resolve;
  });
  let resume!: () => void;
  const gate = new Promise<void>((resolve) => {
    resume = resolve;
  });
  const release = vi.fn();
  vi.mocked(suspendCheckoutSessions).mockImplementationOnce(async () => {
    expect(row.status).toBe('cloning');
    expect(row.checkoutSessionReason).toBe('draining');
    entered();
    await gate;
    return release;
  });
  const refresh = handleRefresh(payload, db, root);
  await captured;
  expect(await readFile(path.join(dest, '.haive-data/plan.md'), 'utf8')).toBe('pending\n');
  expect(await asidesOf(dest)).toEqual([]);
  resume();
  await refresh;
  expect(await asidesOf(dest)).toHaveLength(1);
  expect(release).toHaveBeenCalledOnce();
});

it('a Docker stop that cannot be verified leaves the checkout in place and defers the owned queue job', async () => {
  const { dest, payload } = await fixture();
  await rm(path.join(dest, '.git/HEAD'));
  vi.mocked(suspendCheckoutSessions).mockRejectedValueOnce(
    new CheckoutSessionsBusyError('docker_unknown'),
  );
  await expect(handleRefresh(payload, db, root)).rejects.toMatchObject({
    code: 'checkout_sessions_busy',
  });
  expect(await asidesOf(dest)).toEqual([]);
  expect(await readFile(path.join(dest, '.haive-data/plan.md'), 'utf8')).toBe('pending\n');
});

it('defers an unverifiable Docker stop without failing the repository or spending an attempt', async () => {
  const { dest, payload } = await fixture();
  await rm(path.join(dest, '.git/HEAD'));
  row.refreshPending = true;
  row.refreshJobId = 'refresh-job';
  vi.mocked(suspendCheckoutSessions).mockRejectedValueOnce(
    new CheckoutSessionsBusyError('docker_unknown'),
  );
  startRepoWorker(root);
  const moveToDelayed = vi.fn();
  const job = {
    id: 'refresh-job',
    name: REPO_JOB_NAMES.REFRESH,
    data: payload,
    attemptsMade: 0,
    timestamp: Date.now(),
    opts: { attempts: 1 },
    moveToDelayed,
  };
  await expect(h.processor!(job as unknown as Job, 'token')).rejects.toMatchObject({
    name: 'DelayedError',
  });
  expect(moveToDelayed).toHaveBeenCalledWith(expect.any(Number), 'token');
  expect(row).toMatchObject({
    status: 'cloning',
    refreshPending: true,
    refreshJobId: 'refresh-job',
  });
  expect(await asidesOf(dest)).toEqual([]);
});

it('injects suspension in the Git/SQL smoke seam without contacting Docker or Redis', async () => {
  const { dest, payload } = await fixture();
  await rm(path.join(dest, '.git/HEAD'));
  const suspend = vi.fn(async () => () => {});
  await handleRefresh(payload, db, root, suspend);
  expect(suspend).toHaveBeenCalledOnce();
  expect(suspendCheckoutSessions).not.toHaveBeenCalled();
});

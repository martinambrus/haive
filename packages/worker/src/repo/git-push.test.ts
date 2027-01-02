import { randomBytes } from 'node:crypto';
import { adminGitOwner } from '../../test/support/git-owner.js';
import { fixtureBase, networkGitArgs, httpOrigin } from '../../test/support/git-http.js';
import { execFile } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterEach, describe, it, expect, vi } from 'vitest';
import { logger } from '@haive/shared/logger';
import { gitTimeoutLimits } from './git-exec.js';
import { failGit, noGit, type FakeGit } from '../../test/support/fake-git.js';
import { detectOrigin, ensureOrigin, getOriginUrl, pushBranch, scrubSecret } from './git-push.js';

const exec = promisify(execFile);
const GIT_ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: 'T',
  GIT_AUTHOR_EMAIL: 't@haive.local',
  GIT_COMMITTER_NAME: 'T',
  GIT_COMMITTER_EMAIL: 't@haive.local',
};
async function git(dir: string, args: string[]): Promise<string> {
  args = networkGitArgs(args);
  const { stdout } = await exec('git', args, { cwd: dir, env: GIT_ENV });
  return stdout.toString();
}

/** A working repo on `main` with one commit, plus a bare repo to serve as origin. */
async function setupRepoWithBareOrigin(): Promise<{ work: string; bare: string }> {
  const work = await mkdtemp(path.join(fixtureBase, 'gp-work-'));
  await git(work, ['init', '-b', 'main']);
  await writeFile(path.join(work, 'f.txt'), 'one\n', 'utf8');
  await git(work, ['add', '-A']);
  await git(work, ['commit', '-m', 'one']);
  const bare = await mkdtemp(path.join(fixtureBase, 'gp-bare-'));
  await git(bare, ['init', '--bare', '-b', 'main']);
  return { work, bare };
}

// Loopback fixture remotes belong to an administrator.
const stubDb = adminGitOwner.db;

describe('detectOrigin / getOriginUrl read a failed git as an error', () => {
  const FAILED = /^git remote get-url origin failed in /;
  const dirs: string[] = [];
  const shims: FakeGit[] = [];
  const savedShort = gitTimeoutLimits.short;

  afterEach(async () => {
    gitTimeoutLimits.short = savedShort;
    for (const s of shims.splice(0)) await s.restore();
    for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true });
  });

  async function repo(setup: (dir: string) => Promise<void> = async () => {}): Promise<string> {
    const dir = await mkdtemp(path.join(fixtureBase, 'gp-'));
    dirs.push(dir);
    await git(dir, ['init', '-b', 'main']);
    await git(dir, ['config', 'gc.auto', '0']);
    await setup(dir);
    return dir;
  }
  const withOrigin = async (dir: string): Promise<void> => {
    await git(dir, ['remote', 'add', 'origin', 'https://example.com/x.git']);
  };

  async function expectBothReject(dir: string): Promise<void> {
    await expect(detectOrigin(dir)).rejects.toThrow(FAILED);
    await expect(getOriginUrl(dir)).rejects.toThrow(FAILED);
  }

  it('rejects when the origin is unreadable', async () => {
    const dir = await repo(async (d) => {
      await withOrigin(d);
      await git(d, ['config', '--add', 'remote.origin.fetch', ':::bad']);
    });
    await expectBothReject(dir);
  });

  it('rejects when git remote exits 128 on a repo with a good origin', async () => {
    const dir = await repo(withOrigin);
    shims.push(await failGit(['remote']));
    await expectBothReject(dir);
  });

  it('rejects when git remote times out', async () => {
    const dir = await repo(withOrigin);
    gitTimeoutLimits.short = 300;
    shims.push(await failGit(['remote'], { hang: true }));
    await expectBothReject(dir);
  });

  it('rejects when git is not on PATH', async () => {
    const dir = await repo(withOrigin);
    shims.push(await noGit());
    await expectBothReject(dir);
  });

  it('keys on exit 2 of get-url, not on the remote list', async () => {
    const dir = await repo(withOrigin);
    shims.push(await failGit(['remote', 'get-url'], { exit: 2 }));
    expect(await detectOrigin(dir)).toBe(false);
    expect(await getOriginUrl(dir)).toBeNull();
  });

  it('no remote at all is false / null', async () => {
    const dir = await repo();
    expect(await detectOrigin(dir)).toBe(false);
    expect(await getOriginUrl(dir)).toBeNull();
  });

  it('only an upstream remote is false / null', async () => {
    const dir = await repo(async (d) => {
      await git(d, ['remote', 'add', 'upstream', 'https://example.com/u.git']);
    });
    expect(await detectOrigin(dir)).toBe(false);
    expect(await getOriginUrl(dir)).toBeNull();
  });

  it('origin with a url is true / the url', async () => {
    const dir = await repo(withOrigin);
    expect(await detectOrigin(dir)).toBe(true);
    expect(await getOriginUrl(dir)).toBe('https://example.com/x.git');
  });

  it.each([
    ['the saved spelling of this binding', true],
    ['the saved spelling of another origin', false],
  ])('withholds the stripped binding when %s is ambiguous', async (_, same) => {
    // Reconciliation leaves only `https://<prefix>` in Git, which reads as a plain host.
    const prefix = 'x' + randomBytes(4).toString('hex');
    const dir = await repo(async (d) => {
      await git(d, ['remote', 'add', 'origin', `https://${prefix}`]);
    });
    const saved = `https://${same ? prefix : 'other'}?tail@example.test/repo`;
    let withheld = false;
    const shown = await getOriginUrl(dir, { saved, onWithheld: () => (withheld = true) });
    expect(shown?.includes(prefix)).toBe(!same);
    expect(withheld).toBe(same);
  });

  it('origin with only a fetch refspec refuses the non-URL fallback', async () => {
    const dir = await repo(async (d) => {
      await git(d, ['config', 'remote.origin.fetch', '+refs/heads/*:refs/remotes/origin/*']);
    });
    await expect(detectOrigin(dir)).rejects.toThrow(/origin URL is not allowed/);
  });
});

describe('git-push helpers', () => {
  it('detectOrigin / getOriginUrl reflect remote state', async () => {
    const work = await mkdtemp(path.join(fixtureBase, 'gp-'));
    try {
      await git(work, ['init', '-b', 'main']);
      expect(await detectOrigin(work)).toBe(false);
      expect(await getOriginUrl(work)).toBeNull();
      await git(work, ['remote', 'add', 'origin', 'https://example.com/x.git']);
      expect(await detectOrigin(work)).toBe(true);
      expect(await getOriginUrl(work)).toBe('https://example.com/x.git');
    } finally {
      await rm(work, { recursive: true, force: true });
    }
  });

  it('ensureOrigin adds, then set-urls idempotently', async () => {
    const work = await mkdtemp(path.join(fixtureBase, 'gp-'));
    try {
      await git(work, ['init', '-b', 'main']);
      expect(await ensureOrigin(work, 'https://a.test/x.git')).toEqual({
        added: true,
        updated: false,
      });
      expect(await getOriginUrl(work)).toBe('https://a.test/x.git');
      expect(await ensureOrigin(work, 'https://b.test/y.git')).toEqual({
        added: false,
        updated: true,
      });
      expect(await getOriginUrl(work)).toBe('https://b.test/y.git');
    } finally {
      await rm(work, { recursive: true, force: true });
    }
  });

  it('ensureOrigin add-only refuses a concurrently added origin without changing any URLs', async () => {
    const work = await mkdtemp(path.join(fixtureBase, 'gp-add-only-'));
    try {
      await git(work, ['init', '-b', 'main']);
      let added = 0;
      const options = {
        addOnly: true,
        onAdded: () => {
          added++;
        },
      };
      await ensureOrigin(work, 'https://a.test/x.git', options);
      await git(work, ['config', '--add', 'remote.origin.pushurl', 'https://push.test/x.git']);
      await expect(ensureOrigin(work, 'https://b.test/y.git', options)).rejects.toThrow(
        'Origin was added',
      );
      expect(await getOriginUrl(work)).toBe('https://a.test/x.git');
      expect((await git(work, ['config', '--get-all', 'remote.origin.pushurl'])).trim()).toBe(
        'https://push.test/x.git',
      );
      expect(added).toBe(1);
    } finally {
      await rm(work, { recursive: true, force: true });
    }
  });

  it('ensureOrigin reports an uncertain add on abort, so the transaction owner can restore it', async () => {
    const work = await mkdtemp(path.join(fixtureBase, 'gp-add-abort-'));
    let shim: FakeGit | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await git(work, ['init', '-b', 'main']);
      shim = await failGit(['remote', 'add'], { afterRun: true, hang: true });
      const controller = new AbortController();
      let uncertain = false;
      timer = setTimeout(() => controller.abort(), 300);
      await expect(
        ensureOrigin(work, 'https://a.test/x.git', {
          addOnly: true,
          signal: controller.signal,
          onAdded: () => {
            uncertain = true;
          },
        }),
      ).rejects.toThrow('timed out');
      expect(uncertain).toBe(true);
      await shim.restore();
      shim = undefined;
      expect(await getOriginUrl(work)).toBe('https://a.test/x.git');
      await git(work, ['remote', 'remove', 'origin']);
      expect(await getOriginUrl(work)).toBeNull();
    } finally {
      clearTimeout(timer);
      await shim?.restore();
      await rm(work, { recursive: true, force: true });
    }
  });

  it('ensureOrigin reports a partial add even when git exits with an error after writing config', async () => {
    const work = await mkdtemp(path.join(fixtureBase, 'gp-add-partial-'));
    let shim: FakeGit | undefined;
    try {
      await git(work, ['init', '-b', 'main']);
      shim = await failGit(['remote', 'add'], { afterRun: true, exit: 128 });
      let uncertain = false;
      await expect(
        ensureOrigin(work, 'https://a.test/x.git', {
          addOnly: true,
          onAdded: () => {
            uncertain = true;
          },
        }),
      ).rejects.toThrow('Git remote add failed');
      expect(await getOriginUrl(work)).toBe('https://a.test/x.git');
      expect(uncertain).toBe(true);
    } finally {
      await shim?.restore();
      await rm(work, { recursive: true, force: true });
    }
  });

  it('getOriginUrl aborts a stalled read without accepting its output', async () => {
    const work = await mkdtemp(path.join(fixtureBase, 'gp-read-abort-'));
    let shim: FakeGit | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await git(work, ['init', '-b', 'main']);
      await ensureOrigin(work, 'https://a.test/x.git');
      shim = await failGit(['remote', 'get-url'], { afterRun: true, hang: true });
      const controller = new AbortController();
      timer = setTimeout(() => controller.abort(), 300);
      await expect(getOriginUrl(work, { signal: controller.signal })).rejects.toThrow(
        'read timed out',
      );
    } finally {
      clearTimeout(timer);
      await shim?.restore();
      await rm(work, { recursive: true, force: true });
    }
  });

  it('scrubSecret masks every occurrence; passthrough on null', () => {
    expect(scrubSecret('tok=abc and abc again', 'abc')).toBe('tok=*** and *** again');
    expect(scrubSecret('nothing', null)).toBe('nothing');
  });

  it('pushBranch pushes to a bare HTTP origin and sets upstream', async () => {
    const { work, bare } = await setupRepoWithBareOrigin();
    try {
      await git(work, ['remote', 'add', 'origin', httpOrigin(bare)]);
      await git(work, ['tag', 'main']);
      await git(work, ['commit', '--allow-empty', '-m', 'branch tip']);
      const res = await pushBranch({
        approvedOrigin: httpOrigin(bare),
        cwd: work,
        branch: 'main',
        setUpstream: true,
        db: stubDb,
        userId: 'u1',
      });
      expect(res).toEqual({ pushed: true, remote: 'origin', branch: 'main' });
      expect(await git(bare, ['rev-parse', 'refs/heads/main'])).toBe(
        await git(work, ['rev-parse', 'HEAD']),
      );
      expect((await git(work, ['rev-parse', '--symbolic-full-name', '@{upstream}'])).trim()).toBe(
        'refs/remotes/origin/main',
      );
    } finally {
      await rm(work, { recursive: true, force: true });
      await rm(bare, { recursive: true, force: true, maxRetries: 5 });
    }
  });

  it.each([
    ['remote.origin.push', 'refs/heads/*:refs/for/*', 'refs/for/main'],
    ['push.default', 'upstream', 'refs/heads/review'],
  ])('pushBranch follows %s when pushing a branch by name', async (key, value, target) => {
    const { work, bare } = await setupRepoWithBareOrigin();
    try {
      await git(work, ['remote', 'add', 'origin', httpOrigin(bare)]);
      await git(work, ['config', key, value]);
      if (key === 'push.default') {
        await git(work, ['config', 'branch.main.remote', 'origin']);
        await git(work, ['config', 'branch.main.merge', target]);
      }
      await pushBranch({
        approvedOrigin: httpOrigin(bare),
        cwd: work,
        branch: 'main',
        setUpstream: false,
        db: stubDb,
        userId: 'u1',
      });
      const tip = (await git(work, ['rev-parse', 'HEAD'])).trim();
      expect((await git(bare, ['show-ref'])).trim()).toBe(`${tip} ${target}`);
    } finally {
      await rm(work, { recursive: true, force: true });
      await rm(bare, { recursive: true, force: true, maxRetries: 5 });
    }
  });

  it('pushBranch preserves Git’s detached HEAD diagnostic', async () => {
    const { work, bare } = await setupRepoWithBareOrigin();
    try {
      await git(work, ['remote', 'add', 'origin', httpOrigin(bare)]);
      await git(work, ['switch', '--detach']);
      // Git versions differ in how they describe a missing destination for HEAD.
      const { stderr } = await exec('git', ['push', '-u', 'origin', 'HEAD'], { cwd: work }).catch(
        (err: { stderr: string }) => err,
      );
      expect(stderr.trim()).not.toBe('');
      await expect(
        pushBranch({
          approvedOrigin: httpOrigin(bare),
          cwd: work,
          branch: 'HEAD',
          setUpstream: true,
          db: stubDb,
          userId: 'u1',
        }),
      ).rejects.toThrow(stderr.trim().split('\n')[0]);
    } finally {
      await rm(work, { recursive: true, force: true });
      await rm(bare, { recursive: true, force: true, maxRetries: 5 });
    }
  });

  it('pushBranch with a sha pushes that commit, not where the branch has moved to, and sets upstream', async () => {
    const { work, bare } = await setupRepoWithBareOrigin();
    try {
      await git(work, ['remote', 'add', 'origin', httpOrigin(bare)]);
      const sha = (await git(work, ['rev-parse', 'main'])).trim();
      await writeFile(path.join(work, 'f.txt'), 'two\n', 'utf8');
      await git(work, ['commit', '-am', 'two']);
      await git(work, ['tag', 'origin/main']);
      await git(work, ['config', 'remote.origin.push', 'refs/heads/*:refs/for/*']);
      const res = await pushBranch({
        approvedOrigin: httpOrigin(bare),
        cwd: work,
        branch: 'main',
        sha,
        setUpstream: true,
        db: stubDb,
        userId: 'u1',
      });
      expect(res).toEqual({ pushed: true, remote: 'origin', branch: 'main' });
      expect((await git(bare, ['rev-parse', 'main'])).trim()).toBe(sha);
      expect((await git(work, ['rev-parse', '--symbolic-full-name', '@{upstream}'])).trim()).toBe(
        'refs/remotes/origin/main',
      );
    } finally {
      await rm(work, { recursive: true, force: true });
      await rm(bare, { recursive: true, force: true, maxRetries: 5 });
    }
  });

  it.each(['seed', 'main'])(
    'configures a pinned push outside the fetch mapping when seed maps to origin/%s',
    async (destination) => {
      const { work, bare } = await setupRepoWithBareOrigin();
      try {
        const mapping = `+refs/heads/seed:refs/remotes/origin/${destination}`;
        await git(work, ['remote', 'add', 'origin', httpOrigin(bare)]);
        await git(work, ['config', 'remote.origin.fetch', mapping]);
        const sha = (await git(work, ['rev-parse', 'main'])).trim();
        // The resolver can have recorded this ref during the pre-push sync.
        await git(work, ['update-ref', 'refs/remotes/origin/main', sha]);
        const res = await pushBranch({
          approvedOrigin: httpOrigin(bare),
          cwd: work,
          branch: 'main',
          sha,
          setUpstream: true,
          db: stubDb,
          userId: 'u1',
        });
        expect((await git(bare, ['rev-parse', 'refs/heads/main'])).trim()).toBe(sha);
        expect((await git(work, ['config', '--get-all', 'remote.origin.fetch'])).trim()).toBe(
          mapping,
        );
        expect(res.upstreamError).toBeUndefined();
        expect((await git(work, ['config', 'branch.main.remote'])).trim()).toBe('origin');
        expect((await git(work, ['config', 'branch.main.merge'])).trim()).toBe('refs/heads/main');
      } finally {
        await rm(work, { recursive: true, force: true });
        await rm(bare, { recursive: true, force: true, maxRetries: 5 });
      }
    },
  );

  it.each(['mapped', 'partial'])(
    'reports a %s tracking failure without exposing stderr',
    async (kind) => {
      const { work, bare } = await setupRepoWithBareOrigin();
      const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});
      let shim: FakeGit | undefined;
      try {
        await git(work, ['remote', 'add', 'origin', httpOrigin(bare)]);
        const sha = (await git(work, ['rev-parse', 'main'])).trim();
        if (kind === 'partial')
          await git(work, [
            'config',
            'remote.origin.fetch',
            '+refs/heads/seed:refs/remotes/origin/seed',
          ]);
        shim = await failGit(
          kind === 'mapped'
            ? ['branch', '--set-upstream-to=refs/remotes/origin/main']
            : ['config', '--local', '--replace-all', 'branch.main.merge'],
          { exit: 91, stderr: 'secret diagnostics' },
        );
        const result = await pushBranch({
          approvedOrigin: httpOrigin(bare),
          cwd: work,
          branch: 'main',
          sha,
          setUpstream: true,
          db: stubDb,
          userId: 'u1',
        });
        expect(result.pushed).toBe(true);
        if (kind === 'partial') {
          expect((await git(work, ['config', 'branch.main.remote'])).trim()).toBe('origin');
          expect(result.upstreamError).toMatch(/saved.*remote.*origin.*could not save.*merge/i);
        } else {
          expect(warn).toHaveBeenCalledWith(
            expect.objectContaining({ name: 'GitUpstreamError', code: 91 }),
            expect.any(String),
          );
        }
        expect(JSON.stringify([warn.mock.calls, result])).not.toContain('secret diagnostics');
      } finally {
        await shim?.restore();
        warn.mockRestore();
        await rm(work, { recursive: true, force: true });
        await rm(bare, { recursive: true, force: true, maxRetries: 5 });
      }
    },
  );

  it.each(['missing', 'negative'])(
    'pushBranch with a sha reports a failed upstream setup for a %s mapping, and still resolves as pushed',
    async (mapping) => {
      const { work, bare } = await setupRepoWithBareOrigin();
      try {
        await git(work, ['remote', 'add', 'origin', httpOrigin(bare)]);
        if (mapping === 'missing')
          await git(work, ['config', '--unset-all', 'remote.origin.fetch']);
        else await git(work, ['config', '--add', 'remote.origin.fetch', '^refs/heads/main']);
        await writeFile(path.join(work, '.git/config.lock'), '');
        const sha = (await git(work, ['rev-parse', 'main'])).trim();
        const res = await pushBranch({
          approvedOrigin: httpOrigin(bare),
          cwd: work,
          branch: 'main',
          sha,
          setUpstream: true,
          db: stubDb,
          userId: 'u1',
        });
        expect(res).toMatchObject({ pushed: true, remote: 'origin', branch: 'main' });
        expect(res.upstreamError).toMatch(/no tracking was set.*fetch mapping.*excludes/i);
        expect(res.upstreamError).not.toMatch(/fatal:|error:|config.lock/);
        expect((await git(bare, ['rev-parse', 'main'])).trim()).toBe(sha);
      } finally {
        await rm(work, { recursive: true, force: true });
        await rm(bare, { recursive: true, force: true, maxRetries: 5 });
      }
    },
  );

  it('pushBranch throws on a rejected (non-fast-forward) push', async () => {
    const { work, bare } = await setupRepoWithBareOrigin();
    const other = await mkdtemp(path.join(fixtureBase, 'gp-other-'));
    try {
      await git(work, ['remote', 'add', 'origin', httpOrigin(bare)]);
      await pushBranch({
        approvedOrigin: httpOrigin(bare),
        cwd: work,
        branch: 'main',
        setUpstream: false,
        db: stubDb,
        userId: 'u1',
      });
      // Advance the bare origin from a second clone so `work` is now behind.
      await git(other, ['clone', httpOrigin(bare), '.']);
      await writeFile(path.join(other, 'g.txt'), 'two\n', 'utf8');
      await git(other, ['add', '-A']);
      await git(other, ['commit', '-m', 'two']);
      await git(other, ['push', 'origin', 'main']);
      // Diverge `work` so its push is a non-fast-forward → rejected.
      await writeFile(path.join(work, 'f.txt'), 'one-local\n', 'utf8');
      await git(work, ['commit', '-am', 'local edit']);
      await expect(
        pushBranch({
          approvedOrigin: httpOrigin(bare),
          cwd: work,
          branch: 'main',
          setUpstream: false,
          db: stubDb,
          userId: 'u1',
        }),
      ).rejects.toThrow(/git push failed/);
    } finally {
      await rm(work, { recursive: true, force: true });
      await rm(bare, { recursive: true, force: true, maxRetries: 5 });
      await rm(other, { recursive: true, force: true });
    }
  });
});

it.each(["'", '"', '<', '>', '`', '?', '#', ' ', '\t', '\r', '\n'])(
  'scrubs an intact known secret before URL rewriting: case %#',
  (delimiter) => {
    const secret = `fixture-prefix${delimiter}fixture-suffix`;
    const safe = scrubSecret(
      `failed https://user:${secret}@example.test/repo and token=${secret}`,
      secret,
    );
    expect(safe.includes('fixture-prefix')).toBe(false);
    expect(safe.includes('fixture-suffix')).toBe(false);
  },
);

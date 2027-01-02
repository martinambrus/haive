import { fixtureBase, networkGitArgs, httpOrigin } from '../../../../test/support/git-http.js';
import { adminGitOwner } from '../../../../test/support/git-owner.js';
import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { StepContext } from '../../step-definition.js';
import { failGit } from '../../../../test/support/fake-git.js';
import { killGit, type KilledGit } from '../../../../test/support/kill-git.js';

const step12 = vi.hoisted(() => ({
  credentialId: null as string | null,
  originUrl: null as string | null,
}));
vi.mock('./_helpers.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./_helpers.js')>()),
  loadPreviousStepOutput: async () => ({
    detect: { originUrl: step12.originUrl },
    output: {
      pushRequested: true,
      pushCredentialId: step12.credentialId,
      pushSetUpstream: true,
      branch: 'main',
    },
  }),
}));

import type { MergeResolveState } from '@haive/database';
import { openResolverMerge } from '../../merge-landing.js';
import * as gitPush from '../../../repo/git-push.js';
import { onboardingPushStep } from './13-onboarding-push.js';

const exec = promisify(execFile);
const tmpDirs: string[] = [];
let shim: KilledGit | null = null;

async function git(cwd: string, args: string[]): Promise<void> {
  args = networkGitArgs(args);
  await exec('git', ['-c', 'gc.auto=0', ...args], {
    cwd,
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'T',
      GIT_AUTHOR_EMAIL: 't@haive.local',
      GIT_COMMITTER_NAME: 'T',
      GIT_COMMITTER_EMAIL: 't@haive.local',
    },
  });
}

async function mkTmp(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(fixtureBase, prefix));
  tmpDirs.push(dir);
  return dir;
}

async function makeRepo(): Promise<string> {
  const dir = await mkTmp('onb-push-repo-');
  await git(dir, ['init', '-b', 'main']);
  await git(dir, ['config', 'gc.auto', '0']);
  await writeFile(path.join(dir, 'a.txt'), '1\n', 'utf8');
  await git(dir, ['add', '-A']);
  await git(dir, ['commit', '-m', 'c1']);
  return dir;
}

async function addBareOrigin(dir: string): Promise<string> {
  const bare = await mkTmp('onb-push-bare-');
  await git(bare, ['init', '--bare', '-b', 'main']);
  const url = httpOrigin(bare);
  step12.originUrl = url;
  await git(dir, ['remote', 'add', 'origin', url]);
  await git(dir, ['push', 'origin', 'main']);
  return url;
}

function mkCtx(repoPath: string): StepContext {
  const noop = (): void => undefined;
  return {
    repoPath,
    userId: 'u1',
    taskId: 't1',
    taskStepId: 'step1',
    db: {
      query: {
        ...adminGitOwner.db.query,
        tasks: { findFirst: async () => ({ repositoryId: null }) },
      },
    },
    logger: { info: noop, warn: noop, error: noop, debug: noop },
  } as unknown as StepContext;
}

afterEach(async () => {
  await shim?.restore();
  shim = null;
  while (tmpDirs.length) {
    await rm(tmpDirs.pop()!, { recursive: true, force: true }).catch(() => undefined);
  }
});

describe('13-onboarding-push detect', () => {
  it('keeps bound values of a failed credential read out of the detected text', async () => {
    const dir = await makeRepo();
    await addBareOrigin(dir);
    const bound = 'bound-' + randomBytes(8).toString('hex');
    const spy = vi.spyOn(gitPush, 'buildCredentialHelper').mockRejectedValue(
      Object.assign(new Error('select failed for ' + bound), {
        query: 'select 1 where id = $1',
        parameters: [bound],
      }),
    );
    step12.credentialId = 'cred-1';
    try {
      const detected = await onboardingPushStep.detect!(mkCtx(dir));
      expect(JSON.stringify(detected)).toContain('credential load failed');
      expect(JSON.stringify(detected)).not.toContain(bound);
    } finally {
      step12.credentialId = null;
      spy.mockRestore();
    }
  });

  it('rejects when git cannot read the origin, instead of reporting nothing to push', async () => {
    const dir = await makeRepo();
    await addBareOrigin(dir);
    // A bad fetch refspec makes `git remote get-url origin` exit 128 while rev-parse still works.
    await git(dir, ['config', '--add', 'remote.origin.fetch', ':::bad']);
    await expect(onboardingPushStep.detect!(mkCtx(dir))).rejects.toThrow(
      /git remote get-url origin failed in /,
    );
  });

  it('is not ready for a checkout with no origin', async () => {
    const dir = await makeRepo();
    const detected = await onboardingPushStep.detect!(mkCtx(dir));
    expect(detected).toMatchObject({ ready: false, hasOrigin: false, originUrl: null });
  });

  it('is ready against a readable origin', async () => {
    const dir = await makeRepo();
    const url = await addBareOrigin(dir);
    const detected = await onboardingPushStep.detect!(mkCtx(dir));
    expect(detected).toMatchObject({
      ready: true,
      hasOrigin: true,
      originUrl: url,
      baseBranch: 'main',
    });
  });

  it('compares branch tips when tags shadow the local and tracking names', async () => {
    const dir = await makeRepo();
    await addBareOrigin(dir);
    await git(dir, ['tag', 'main']);
    await git(dir, ['commit', '--allow-empty', '-m', 'local tip']);
    await git(dir, ['tag', 'origin/main']);
    expect(await onboardingPushStep.detect!(mkCtx(dir))).toMatchObject({
      currentBranch: 'main',
      fetchOk: true,
      branchName: 'origin/main',
      aheadBy: 1,
      behindBy: 0,
    });
  });

  it('self-merges without pulling in the tag before the first push', async () => {
    const dir = await makeRepo();
    const bare = await mkTmp('new-origin-');
    await git(bare, ['init', '--bare', '-b', 'main']);
    step12.originUrl = httpOrigin(bare);
    await git(dir, ['remote', 'add', 'origin', httpOrigin(bare)]);
    await git(dir, ['switch', '-c', 'other']);
    await git(dir, ['commit', '--allow-empty', '-m', 'unrelated work']);
    await git(dir, ['tag', 'main']);
    await git(dir, ['tag', 'origin/main']);
    await git(dir, ['switch', 'main']);
    const d = await onboardingPushStep.detect!(mkCtx(dir));
    const head = async () => (await exec('git', ['rev-parse', 'HEAD'], { cwd: dir })).stdout;
    const before = await head();
    const opened = await openResolverMerge(
      {
        mergeDir: dir,
        featureBranch: d.branchName!,
        baseBranch: d.baseBranch!,
      } as MergeResolveState,
      { GIT_COMMITTER_NAME: 'T', GIT_COMMITTER_EMAIL: 't@example.com' },
      '13-onboarding-push',
    );
    expect(opened.kind).toBe('merged');
    expect(await head()).toBe(before);
    expect(d.branchName).toBe('main');
  });

  it('rejects when the branch read ends with no exit status', async () => {
    const dir = await makeRepo();
    await addBareOrigin(dir);
    shim = await killGit(['symbolic-ref', '-q', 'HEAD']);
    await expect(onboardingPushStep.detect!(mkCtx(dir))).rejects.toThrow(
      /could not read the checkout's current branch/,
    );
  });

  it('is not ready on an unborn HEAD', async () => {
    const dir = await mkTmp('onb-push-unborn-');
    await git(dir, ['init', '-b', 'main']);
    const detected = await onboardingPushStep.detect!(mkCtx(dir));
    expect(detected).toMatchObject({ ready: false });
  });

  it('counts commits behind and ahead of origin', async () => {
    const dir = await makeRepo();
    await addBareOrigin(dir);
    await writeFile(path.join(dir, 'b.txt'), '2\n', 'utf8');
    await git(dir, ['add', '-A']);
    await git(dir, ['commit', '-m', 'c2']);
    const detected = await onboardingPushStep.detect!(mkCtx(dir));
    expect(detected).toMatchObject({ behindBy: 0, aheadBy: 1 });
  });

  it('rejects when a commit count ends with no exit status', async () => {
    const dir = await makeRepo();
    await addBareOrigin(dir);
    shim = await killGit(['rev-list', '--count']);
    await expect(onboardingPushStep.detect!(mkCtx(dir))).rejects.toThrow(
      /git rev-list --count .* failed in /,
    );
  });
});

// An ordinary git error is no answer either.
it('rejects exit 128 from the current branch read', async () => {
  const dir = await makeRepo();
  shim = await failGit(['symbolic-ref', '-q', 'HEAD']);
  await expect(onboardingPushStep.detect!(mkCtx(dir))).rejects.toThrow(/current branch/);
});

it('a failed origin-ref read cannot supply zero commit counts', async () => {
  const dir = await makeRepo();
  await addBareOrigin(dir);
  shim = await failGit(['rev-parse', '--verify', '--quiet', 'refs/remotes/origin/main']);
  await expect(onboardingPushStep.detect!(mkCtx(dir))).rejects.toThrow(
    /git rev-parse origin\/main failed/,
  );
});

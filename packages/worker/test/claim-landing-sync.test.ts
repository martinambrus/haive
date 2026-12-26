import { randomUUID } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { eq } from 'drizzle-orm';
import { expect, it, vi } from 'vitest';
import { acquireRootClaim, schema } from '@haive/database';
import { applyPlanPatch } from '@haive/shared/plan';
import { writePlanMirror } from '../src/plan/mirror.js';
import * as metadata from '../src/project-state/kept-metadata.js';
import * as projections from '../src/project-state/set-aside.js';
import { LANDING_FETCH_TIMEOUT_MS } from '../src/step-engine/base-sync.js';
import { LANDING_FETCH_INTERVAL_MS } from '../src/step-engine/claim-landing-sync.js';
import * as gitPush from '../src/repo/git-push.js';
import * as gitExec from '../src/repo/git-exec.js';
import * as refresh from '../src/repo/refresh.js';
import { fixture, git } from './support/claim-landing.js';

async function pendingPlan(f: Awaited<ReturnType<typeof fixture>>) {
  // Raw JSONB metadata writes are outside the fake's SQL support.
  vi.spyOn(metadata, 'rememberKeptMetadata').mockResolvedValue();
  vi.spyOn(metadata, 'clearKeptMetadata').mockResolvedValue();
  await applyPlanPatch(
    f.db,
    { ops: [{ op: 'upsert', nodeRef: 'root', parentRef: null, title: 'Pending plan' }] },
    { repositoryId: f.repositoryId, origin: 'user' },
  );
  await writePlanMirror(f.db, f.repositoryId, f.repoPath);
  const plan = path.join(f.repoPath, '.haive-data/plan.json');
  return { plan, pending: await readFile(plan, 'utf8') };
}

it('resumes with a clean root at the fetched tip and leaves the waiter worktree alone', async () => {
  const f = await fixture();
  const index = path.join(f.repoPath, '.git/worktrees/waiter/index');
  const before = await readFile(index);
  const run = gitExec.gitRun;
  let protectedMove = false;
  vi.spyOn(gitExec, 'gitRun').mockImplementation(async (...args) => {
    if (args[1].includes('--ff-only')) {
      const rival = await acquireRootClaim(f.db, f.repositoryId, 'rebuild');
      const claim = await f.db.query.mergeDirClaims.findFirst();
      protectedMove = rival === null && claim?.mergeDir === f.repoPath;
      await rival?.release();
    }
    return run(...args);
  });
  expect(await f.poll()).toMatchObject({ status: 'merging', journal: { baseCommit: f.tip } });
  expect(await git(f.repoPath, 'rev-parse', 'HEAD')).toBe(f.tip);
  expect(await readFile(path.join(f.repoPath, 'file'), 'utf8')).toBe('landed');
  expect(await git(f.repoPath, 'status', '--porcelain')).toBe('');
  expect(await readFile(path.join(f.workspacePath, 'file'), 'utf8')).toBe('original');
  expect(await readFile(index)).toEqual(before);
  expect(protectedMove).toBe(true);
  expect(await f.db.query.mergeDirClaims.findFirst()).toBeUndefined();
  expect(f.fetch).toHaveBeenCalledTimes(1);
});

it('sets aside and re-renders the pending Haive plan over the fast-forward', async () => {
  const f = await fixture();
  const { plan, pending } = await pendingPlan(f);
  const aside = vi.spyOn(projections, 'setAsideHaiveProjections');
  expect(await f.poll()).toMatchObject({ status: 'merging', journal: { baseCommit: f.tip } });
  expect(await aside.mock.results[0]?.value).toMatchObject({
    outcome: 'set-aside',
    paths: expect.arrayContaining(['.haive-data/plan.json']),
  });
  expect(await readFile(plan, 'utf8')).toBe(pending);
  expect(await git(f.repoPath, 'diff', '--cached', '--name-only')).toBe('');
});

it('holds and restores the pending plan when the merge would overwrite a dirty user file', async () => {
  const f = await fixture();
  const { plan, pending } = await pendingPlan(f);
  await git(f.repoPath, 'config', 'merge.autoStash', 'true');
  const file = path.join(f.repoPath, 'file');
  await writeFile(file, 'staged');
  await git(f.repoPath, 'add', 'file');
  await writeFile(file, 'uncommitted');
  const index = await readFile(path.join(f.repoPath, '.git/index'));
  expect(await f.poll()).toMatchObject({
    status: 'held',
    reason: expect.stringMatching(/fast-forward/i),
  });
  expect(await f.main()).toBe(f.base);
  expect(await readFile(path.join(f.repoPath, '.git/index'))).toEqual(index);
  expect(await readFile(file, 'utf8')).toBe('uncommitted');
  expect(await readFile(plan, 'utf8')).toBe(pending);
  expect(f.fetch).toHaveBeenCalledTimes(1);
});

it('leaves a foreign plan edit alone when set-aside refuses', async () => {
  const f = await fixture();
  const { plan } = await pendingPlan(f);
  await writeFile(plan, 'hand edit');
  expect(await f.poll()).toMatchObject({
    status: 'held',
    reason: expect.stringMatching(/project files|plan.json/i),
  });
  expect(await f.main()).toBe(f.base);
  expect(await readFile(plan, 'utf8')).toBe('hand edit');
  expect(await f.db.query.mergeDirClaims.findFirst()).toBeUndefined();
});

it('holds for an open Git operation even when no projection is dirty', async () => {
  const f = await fixture();
  await writeFile(path.join(f.repoPath, '.git/CHERRY_PICK_HEAD'), f.base);
  expect(await f.poll()).toMatchObject({
    status: 'held',
    reason: expect.stringContaining('Git operation'),
  });
  expect(await f.main()).toBe(f.base);
});

it('holds while the base is checked out in a linked worktree', async () => {
  const f = await fixture();
  await git(f.repoPath, 'switch', '-c', 'other');
  await git(f.repoPath, 'worktree', 'add', '.haive/worktrees/base', 'main');
  expect(await f.poll()).toMatchObject({
    status: 'held',
    reason: expect.stringContaining('worktree'),
  });
  expect(await f.main()).toBe(f.base);
});

it('moves only the ref under the lease when no worktree has the base checked out', async () => {
  const f = await fixture();
  await git(f.repoPath, 'switch', '-c', 'other');
  await writeFile(path.join(f.repoPath, 'file'), 'staged');
  await git(f.repoPath, 'add', 'file');
  await writeFile(path.join(f.repoPath, 'file'), 'uncommitted');
  const snapshot = () =>
    Promise.all(
      ['.git/index', '.git/worktrees/waiter/index', 'file', '.haive/worktrees/waiter/file'].map(
        (name) => readFile(path.join(f.repoPath, name)),
      ),
    );
  const before = await snapshot();
  const run = gitExec.gitRun;
  let protectedMove = false;
  vi.spyOn(gitExec, 'gitRun').mockImplementation(async (...args) => {
    if (args[1].includes('update-ref')) {
      const rival = await acquireRootClaim(f.db, f.repositoryId, 'rebuild');
      protectedMove = rival === null;
      await rival?.release();
    }
    return run(...args);
  });
  expect(await f.poll()).toMatchObject({ status: 'merging', journal: { baseCommit: f.tip } });
  expect(await f.main()).toBe(f.tip);
  expect(protectedMove).toBe(true);
  expect(await snapshot()).toEqual(before);
  expect(f.fetch).toHaveBeenCalledTimes(1);
  expect(f.fetch.mock.calls[0]?.[4]?.timeout).toBe(LANDING_FETCH_TIMEOUT_MS);
  expect(LANDING_FETCH_TIMEOUT_MS).toBe(30_000);
});

it('holds with the reason and preserves a diverged local base', async () => {
  const f = await fixture();
  await git(f.repoPath, 'commit', '--allow-empty', '-m', 'local');
  const local = await f.main();
  expect(await f.poll()).toMatchObject({
    status: 'held',
    reason: expect.stringMatching(/Holder landing does not reach.*diverg/i),
  });
  expect(await f.main()).toBe(local);
});

it('warns once on fetch failure and retries at the next interval', async () => {
  const f = await fixture();
  expect(LANDING_FETCH_INTERVAL_MS).toBe(60_000);
  await git(f.repoPath, 'remote', 'set-url', 'origin', f.remoteUrl + '-missing');
  expect((await f.poll()).status).toBe('held');
  await git(f.repoPath, 'remote', 'set-url', 'origin', f.remoteUrl);
  expect((await f.poll()).status).toBe('held');
  expect(f.warn).toHaveBeenCalledTimes(1);
  expect(await f.main()).toBe(f.base);
  f.tick();
  expect((await f.poll()).status).toBe('merging');
  expect(f.fetch).toHaveBeenCalledTimes(2);
});

it('fetches once across two polls when origin lacks the landing', async () => {
  const f = await fixture();
  await git(path.join(f.repoPath, '../bare'), 'update-ref', 'refs/heads/main', f.base);
  expect((await f.poll()).status).toBe('held');
  expect((await f.poll()).status).toBe('held');
  expect(f.fetch).toHaveBeenCalledTimes(1);
  expect(await f.main()).toBe(f.base);
});

it('defers under a foreign checkout mutation and resumes once it releases', async () => {
  const f = await fixture();
  const owner = await acquireRootClaim(f.db, f.repositoryId, 'mutation');
  expect(owner).toBeTruthy();
  try {
    expect((await f.poll()).status).toBe('held');
    expect(await f.main()).toBe(f.base);
    expect(f.fetch).not.toHaveBeenCalled();
  } finally {
    await owner!.release();
  }
  expect((await f.poll()).status).toBe('merging');
});

it('uses the credential bound to the repository and keeps the original pin on replay', async () => {
  const f = await fixture();
  const credentialsSecretId = randomUUID();
  await f.db
    .update(schema.repositories)
    .set({ credentialsSecretId })
    .where(eq(schema.repositories.id, f.repositoryId));
  const helper = vi.spyOn(gitPush, 'buildCredentialHelper').mockResolvedValue({
    argv: ['-c', 'credential.helper='],
    env: { GIT_HAIVE_PASS: 'fixture-secret' },
    secret: 'fixture-secret',
  });
  expect((await f.poll()).status).toBe('merging');
  expect(helper).toHaveBeenCalledWith(f.db, credentialsSecretId, f.userId, f.remoteUrl);
  expect(f.fetch.mock.calls[0]?.[3]).toMatchObject({ GIT_HAIVE_PASS: 'fixture-secret' });
  await git(f.repoPath, 'commit', '--allow-empty', '-m', 'later local commit');
  expect(await f.poll()).toMatchObject({ status: 'merging', journal: { baseCommit: f.tip } });
  expect(f.fetch).toHaveBeenCalledTimes(1);
});

it.each(['heads', 'remotes/origin'])(
  'refuses a concurrent change to refs/%s/main',
  async (namespace) => {
    const f = await fixture();
    await git(f.repoPath, 'switch', '-c', 'other');
    const run = gitExec.gitRun;
    let changed = false;
    vi.spyOn(gitExec, 'gitRun').mockImplementation(async (...args) => {
      if (args[1].includes('update-ref')) {
        await git(
          f.repoPath,
          'update-ref',
          `refs/${namespace}/main`,
          namespace === 'heads' ? f.landed : f.base,
        );
        changed = true;
      }
      return run(...args);
    });
    expect((await f.poll()).status).toBe('held');
    expect(changed).toBe(true);
    expect(await f.main()).toBe(namespace === 'heads' ? f.landed : f.base);
  },
);

it('does not overlap a fetch from a linked worktree, and retries once it settles', async () => {
  const f = await fixture();
  const entered = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  const run = gitExec.gitRun;
  let transports = 0;
  vi.spyOn(gitExec, 'gitRun').mockImplementation(async (...args) => {
    if (args[1].includes('fetch')) {
      transports++;
      if (args[0] === f.workspacePath) {
        entered.resolve();
        await finish.promise;
      }
    }
    return run(...args);
  });
  const first = gitPush.originGitRun(
    f.workspacePath,
    ['fetch', '--end-of-options', 'origin', 'refs/heads/main'],
    { db: f.db, userId: f.userId },
  );
  try {
    await entered.promise;
    expect((await f.poll()).status).toBe('held');
    expect(transports).toBe(1);
    expect(f.warn).not.toHaveBeenCalled();
  } finally {
    finish.resolve();
    expect((await first).code).toBe(0);
  }
  expect((await f.poll()).status).toBe('merging');
});

it('does not fetch when the local base already contains the landing', async () => {
  const f = await fixture();
  await git(f.repoPath, 'fetch', 'origin', 'main');
  await git(f.repoPath, 'merge', '--ff-only', 'origin/main');
  expect(await f.poll()).toMatchObject({ status: 'merging', journal: { baseCommit: f.tip } });
  expect(f.fetch).not.toHaveBeenCalled();
});

it('keeps the branch still when another task holds the root', async () => {
  const f = await fixture();
  vi.spyOn(refresh, 'checkoutHoldingTasks');
  f.fake.insert(schema.tasks, {
    id: randomUUID(),
    repositoryId: f.repositoryId,
    status: 'running',
    deadAt: null,
  });
  expect(await f.poll()).toMatchObject({
    status: 'held',
    reason: expect.stringContaining('checkout is in use'),
  });
  expect(await f.main()).toBe(f.base);
  expect(refresh.checkoutHoldingTasks).toHaveBeenCalledWith(
    expect.anything(),
    f.repositoryId,
    expect.objectContaining({ rootOnly: true }),
  );
});

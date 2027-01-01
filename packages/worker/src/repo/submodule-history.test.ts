import { execFile } from 'node:child_process';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { describe, expect, it } from 'vitest';
import { gitTemplate } from '../../test/support/git-template.js';
import { addWorktreeSubmodule } from '../../test/support/submodule-worktree.js';
import { submoduleHistoryAtRisk, unretainedSubmoduleHistory } from './submodule-history.js';

const exec = promisify(execFile);
const GIT_ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: 'T',
  GIT_AUTHOR_EMAIL: 't@haive.local',
  GIT_COMMITTER_NAME: 'T',
  GIT_COMMITTER_EMAIL: 't@haive.local',
};
const git = async (dir: string, ...args: string[]) =>
  (
    await exec('git', ['-c', 'maintenance.auto=false', ...args], { cwd: dir, env: GIT_ENV })
  ).stdout.toString();

/** Commits `body` in the submodule and records the new gitlink in the superproject. */
async function moveSubmodule(repo: string, body: string) {
  const sub = path.join(repo, 'mod');
  await writeFile(path.join(sub, 'a'), body);
  await git(sub, 'commit', '-qam', body);
  await git(repo, 'commit', '-qam', body);
}

const conflictedRepo = gitTemplate(async (root) => {
  const repo = path.join(root, 'repo');
  await git(root, 'init', '-q', '-b', 'main', repo);
  await addWorktreeSubmodule(repo, 'unpushed');
  const fork = (await git(path.join(repo, 'mod'), 'rev-parse', 'HEAD')).trim();
  await git(repo, 'checkout', '-q', '-b', 'other');
  await moveSubmodule(repo, 'theirs');
  await git(repo, 'checkout', '-q', 'main');
  await git(path.join(repo, 'mod'), 'checkout', '-q', '--detach', fork);
  await moveSubmodule(repo, 'ours');
  await expect(git(repo, 'merge', 'other')).rejects.toThrow();
});

describe('unretainedSubmoduleHistory', () => {
  it('checks a submodule whose gitlink is conflicted', async () => {
    const { dir } = await conflictedRepo.copy();
    const repo = path.join(dir, 'repo');
    const staged = await git(repo, 'ls-files', '--stage', 'mod');
    expect(staged.match(/ [123]\tmod$/gm)).toHaveLength(3);
    expect(await unretainedSubmoduleHistory(dir, repo, { tagsRetain: true })).toContain(
      'not reachable from its remote-tracking refs',
    );
  });
});

it('checks parent gitlinks in a gitfile-less tree without a registration', async () => {
  const { dir: root } = await gitTemplate(async (repo) => {
    await git(repo, 'init', '-q', '-b', 'main');
  }).copy();
  const tree = path.join(root, '.haive/worktrees/task');
  const child = path.join(tree, 'mod');
  await git(root, 'init', '-q', '-b', 'main', child);
  await git(child, 'remote', 'add', 'origin', root);
  await git(child, 'commit', '--allow-empty', '-qm', 'local only');
  const sha = (await git(child, 'rev-parse', 'HEAD')).trim();
  await git(root, 'update-index', '--add', '--cacheinfo', '160000', sha, 'mod');
  expect(await submoduleHistoryAtRisk(root, tree)).toContain(
    'not reachable from its remote-tracking refs',
  );
});

it("ignores the root checkout's submodules for a gitfile-less tree without a registration", async () => {
  const { dir: root } = await gitTemplate(async (repo) => {
    await git(repo, 'init', '-q', '-b', 'main');
  }).copy();
  const remote = path.join(root, '..', `${path.basename(root)}-remote`);
  await git(root, 'init', '-q', '-b', 'main', remote);
  await git(remote, 'commit', '--allow-empty', '-qm', 'base');
  await git(root, '-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', remote, 'mod');
  await git(root, 'commit', '-qm', 'add mod');
  // The root checkout's submodule holds a commit its remote lacks; the leftover tree holds none.
  await git(path.join(root, 'mod'), 'commit', '--allow-empty', '-qm', 'local only');
  const tree = path.join(root, '.haive/worktrees/task');
  await mkdir(tree, { recursive: true });
  await writeFile(path.join(tree, 'leftover'), 'x');
  expect(await submoduleHistoryAtRisk(root, tree)).toBeNull();
});

it('checks a deinitialized submodule inside an unabsorbed child repository', async () => {
  const { dir: root } = await gitTemplate(async (repo) => {
    await git(repo, 'init', '-q', '-b', 'main');
  }).copy();
  const remotes = path.join(root, '..', `${path.basename(root)}-remotes`);
  const childRemote = path.join(remotes, 'child');
  const nestedRemote = path.join(remotes, 'nested');
  for (const remote of [childRemote, nestedRemote]) {
    await git(root, 'init', '-q', '-b', 'main', remote);
    await git(remote, 'commit', '--allow-empty', '-qm', 'base');
    await git(remote, 'config', 'receive.denyCurrentBranch', 'ignore');
  }
  // The child keeps its own .git directory, so its nested modules live under child/.git/modules.
  const child = path.join(root, 'child');
  await git(root, 'clone', '-q', childRemote, child);
  await git(
    child,
    '-c',
    'protocol.file.allow=always',
    'submodule',
    'add',
    '-q',
    nestedRemote,
    'nested',
  );
  await git(child, 'commit', '-qm', 'add nested');
  await git(child, 'push', '-q', 'origin', 'HEAD:main');
  await git(path.join(child, 'nested'), 'commit', '--allow-empty', '-qm', 'local only');
  await git(child, 'submodule', '--quiet', 'deinit', '-f', 'nested');
  const sha = (await git(child, 'rev-parse', 'HEAD')).trim();
  await git(root, 'update-index', '--add', '--cacheinfo', '160000', sha, 'child');
  expect(await unretainedSubmoduleHistory(root, root, { tagsRetain: true })).toContain(
    'not reachable from its remote-tracking refs',
  );
});

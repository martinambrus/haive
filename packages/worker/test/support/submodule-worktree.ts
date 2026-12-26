import { execFile } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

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
    await exec('git', ['-c', 'protocol.file.allow=always', ...args], { cwd: dir, env: GIT_ENV })
  ).stdout
    .toString()
    .trim();

/** Which commit the worktree's submodule `mod` is left on, and recorded as. */
export type SubmoduleState = 'unpushed' | 'pushed' | 'tag';

export async function addWorktreeSubmodule(wt: string, state: SubmoduleState) {
  const source = await mkdtemp(path.join(tmpdir(), 'wt-submodule-'));
  const commit = async (dir: string, body: string) => {
    await writeFile(path.join(dir, 'a'), body);
    await git(dir, 'add', 'a');
    await git(dir, 'commit', '-qm', body);
  };
  await git(source, 'init', '-q', '-b', 'main');
  await commit(source, 'base');
  if (state === 'tag') {
    await git(source, 'checkout', '-q', '-b', 'release');
    await commit(source, 'release');
    await git(source, 'tag', 'v1');
    await git(source, 'checkout', '-q', 'main');
    await git(source, 'branch', '-q', '-D', 'release');
  }
  await git(wt, 'submodule', 'add', '-q', source, 'mod');
  const sub = path.join(wt, 'mod');
  if (state === 'tag') await git(sub, 'checkout', '-q', 'v1');
  else {
    await git(sub, 'checkout', '-q', '--detach');
    await commit(sub, 'work');
    if (state === 'pushed') await git(sub, 'push', '-q', 'origin', 'HEAD:refs/heads/saved');
  }
  await git(wt, 'add', '-A');
  await git(wt, 'commit', '-qm', 'submodule');
  const sha = await git(sub, 'rev-parse', 'HEAD');
  return {
    sha,
    /** The object type `sha` still has in the submodule; throws once its objects are gone. */
    read: () => git(sub, 'cat-file', '-t', sha),
    cleanup: () => rm(source, { recursive: true, force: true }),
  };
}

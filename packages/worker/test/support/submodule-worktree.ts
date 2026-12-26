import { execFile } from 'node:child_process';
import { rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { gitTemplate } from './git-template.js';

const exec = promisify(execFile);
const GIT_ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: 'T',
  GIT_AUTHOR_EMAIL: 't@haive.local',
  GIT_COMMITTER_NAME: 'T',
  GIT_COMMITTER_EMAIL: 't@haive.local',
};
// Maintenance off: these repositories are copied (docs/architecture/testing.md, "Fixtures are built once").
const git = async (dir: string, ...args: string[]) =>
  (
    await exec(
      'git',
      ['-c', 'protocol.file.allow=always', '-c', 'maintenance.auto=false', ...args],
      {
        cwd: dir,
        env: GIT_ENV,
      },
    )
  ).stdout
    .toString()
    .trim();

/** Which commit the worktree's submodule `mod` is left on, and recorded as. */
export type SubmoduleState = 'unpushed' | 'pushed' | 'tag';

const commit = async (dir: string, body: string) => {
  await writeFile(path.join(dir, 'a'), body);
  await git(dir, 'add', 'a');
  await git(dir, 'commit', '-qm', body);
};
const buildSource = async (dir: string) => {
  await git(dir, 'init', '-q', '-b', 'main');
  await commit(dir, 'base');
};
// The submodule's source repository, built once per test file and copied per test.
const plainSource = gitTemplate(buildSource);
const taggedSource = gitTemplate(async (dir) => {
  await buildSource(dir);
  await git(dir, 'checkout', '-q', '-b', 'release');
  await commit(dir, 'release');
  await git(dir, 'tag', 'v1');
  await git(dir, 'checkout', '-q', 'main');
  await git(dir, 'branch', '-q', '-D', 'release');
});

export async function addWorktreeSubmodule(wt: string, state: SubmoduleState) {
  const { dir: source } = await (state === 'tag' ? taggedSource : plainSource).copy();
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

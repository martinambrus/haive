import { afterEach, expect, it, vi } from 'vitest';
import * as safeFs from '@haive/shared/fs-safe';
import { gitTemplate } from '../../test/support/git-template.js';
import { git, identity, seedRepo } from '../../test/support/nested-repo.js';
import * as gitExec from './git-exec.js';
import { ToolOutputError } from '../tool-output-error.js';
import {
  GitPreviewHiddenEntriesError,
  commitGitPreview,
  gitPreview,
  refreshGitPreviewIndex,
} from './git-preview.js';
import { buildCommitDiffArtifact } from '../step-engine/steps/workflow/_commit-diff.js';

const cleanups: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const cleanup of cleanups.splice(0)) await cleanup();
});

const template = gitTemplate(seedRepo);
async function setup() {
  return (await template.copy()).dir;
}

it('keeps an ignored file removed from the index out of the pinned tree', async () => {
  const repo = await setup();
  await safeFs.writeFileNoFollow(repo, '.env', 'previously public\n');
  await safeFs.writeFileNoFollow(repo, '.gitignore', '.env\n');
  await git(repo, ['add', '-f', '--', '.env', '.gitignore']);
  await git(repo, ['commit', '-qm', 'track env']);
  await git(repo, ['rm', '--cached', '--', '.env']);
  await safeFs.writeFileNoFollow(repo, '.env', 'SECRET_CURRENT_BYTES\n');
  expect(await git(repo, ['status', '--porcelain'])).toBe('D  .env\n');
  const index = await git(repo, ['ls-files', '-s']);
  await buildCommitDiffArtifact(repo, gitExec.gitRun);
  const artifact = JSON.parse(
    (await safeFs.readFileNoFollow(repo, '.haive/gate3-diff.json'))!.data.toString('utf8'),
  );
  expect(artifact.files).toEqual([
    expect.objectContaining({ path: '.env', status: 'deleted', newContent: '' }),
  ]);
  expect(JSON.stringify(artifact)).not.toContain('SECRET_CURRENT_BYTES');

  const preview = await gitPreview(repo);
  expect(await git(repo, ['ls-files', '-s'])).toBe(index);
  expect(preview.paths).toEqual(['.env']);
  expect(await git(repo, ['ls-tree', '--name-only', preview.tree, '--', '.env'])).toBe('');
  await git(repo, ['add', '-A']);
  expect(preview.tree).toBe((await git(repo, ['write-tree'])).trim());
  expect(await commitGitPreview(repo, preview, 'stop tracking env', identity)).toBe(true);
  expect(await git(repo, ['ls-tree', '--name-only', 'HEAD', '--', '.env'])).toBe('');
});

it('pins an ordinary edit and new file while preserving a staged deletion', async () => {
  const repo = await setup();
  await safeFs.writeFileNoFollow(repo, 'deleted.txt', 'delete me\n');
  await git(repo, ['add', '-A']);
  await git(repo, ['commit', '-qm', 'add deletion fixture']);
  await git(repo, ['rm', '--', 'deleted.txt']);
  await safeFs.writeFileNoFollow(repo, 'a.txt', 'ordinary edit\n');
  await safeFs.writeFileNoFollow(repo, 'new.txt', 'ordinary new file\n');
  const preview = await gitPreview(repo);
  expect(preview.paths).toEqual(['a.txt', 'deleted.txt', 'new.txt']);
  expect(await git(repo, ['show', `${preview.tree}:a.txt`])).toBe('ordinary edit\n');
  expect(await git(repo, ['show', `${preview.tree}:new.txt`])).toBe('ordinary new file\n');
  expect(await git(repo, ['ls-tree', '--name-only', preview.tree, '--', 'deleted.txt'])).toBe('');
  await git(repo, ['add', '-A']);
  expect(preview.tree).toBe((await git(repo, ['write-tree'])).trim());
});

it('keeps the rev-parse diagnosis when symbolic-ref would also fail', async () => {
  const run = vi
    .spyOn(gitExec, 'gitRun')
    .mockResolvedValueOnce({ code: 128, stdout: '', stderr: 'fatal: HEAD read failed' })
    .mockResolvedValueOnce({ code: 128, stdout: '', stderr: 'fatal: branch read failed' });
  const preview = gitPreview('/repo');
  await expect(preview).rejects.toThrow(
    'cannot read HEAD (rev-parse code 128): fatal: HEAD read failed',
  );
  await expect(preview).rejects.toBeInstanceOf(ToolOutputError);
  expect(run).toHaveBeenCalledExactlyOnceWith('/repo', [
    'rev-parse',
    '--verify',
    '--quiet',
    'HEAD',
  ]);
});

it.each([128, gitExec.GIT_TIMED_OUT])(
  'keeps a HEAD read error even if the branch would be absent (code %i)',
  async (code) => {
    const run = vi
      .spyOn(gitExec, 'gitRun')
      .mockResolvedValueOnce({ code, stdout: '', stderr: 'fatal: git diagnostic' })
      .mockResolvedValueOnce({ code: 0, stdout: 'refs/heads/main\n', stderr: '' })
      .mockResolvedValueOnce({ code: 1, stdout: '', stderr: '' });
    const preview = gitPreview('/repo');
    await expect(preview).rejects.toBeInstanceOf(ToolOutputError);
    expect(run).not.toHaveBeenCalledWith('/repo', expect.arrayContaining(['show-ref']));
    await expect(preview).rejects.toThrow(`cannot read HEAD (rev-parse code ${code})`);
    // The owner's diagnosis keeps git's own line; ToolOutputError keeps it out of the logs.
    await expect(preview).rejects.toThrow('fatal: git diagnostic');
  },
);

it.each([0, gitExec.GIT_NO_EXIT, gitExec.GIT_TIMED_OUT, 128])(
  'keeps a failed HEAD read when the branch lookup does not confirm absence (exit %i)',
  async (code) => {
    vi.spyOn(gitExec, 'gitRun')
      .mockResolvedValueOnce({ code: 1, stdout: '', stderr: '' })
      .mockResolvedValueOnce({ code: 0, stdout: 'refs/heads/main\n', stderr: '' })
      .mockResolvedValueOnce({ code, stdout: '', stderr: 'fatal: git diagnostic' });
    const preview = gitPreview('/repo');
    await expect(preview).rejects.toBeInstanceOf(ToolOutputError);
    if (code !== 0) {
      await expect(preview).rejects.toThrow(`show-ref code ${code}`);
      await expect(preview).rejects.toThrow('fatal: git diagnostic');
    }
  },
);

it.each(['--assume-unchanged', '--skip-worktree'])(
  'refuses a preview whose scope holds an entry hidden by %s',
  async (flag) => {
    const repo = await setup();
    await safeFs.writeFileNoFollow(repo, 'a.txt', 'staged bytes\n');
    await git(repo, ['add', '--', 'a.txt']);
    await git(repo, ['update-index', flag, '--', 'a.txt']);
    await safeFs.writeFileNoFollow(repo, 'a.txt', 'hidden bytes\n');
    const index = await git(repo, ['ls-files', '-v', '-s']);
    for (const scope of [['a.txt'], undefined])
      await expect(gitPreview(repo, scope)).rejects.toBeInstanceOf(GitPreviewHiddenEntriesError);
    expect(await git(repo, ['ls-files', '-v', '-s'])).toBe(index);
  },
);

it.each(['deletion', 'rename', 'executable-bit'] as const)(
  'commits a %s and refreshes only its index paths',
  async (kind) => {
    const repo = await setup();
    if (kind === 'deletion') await safeFs.removeNoFollow(repo, 'a.txt');
    if (kind === 'rename') {
      await safeFs.renameNoFollow(repo, 'a.txt', 'renamed.txt');
      await git(repo, ['add', '-A']);
    }
    if (kind === 'executable-bit') await safeFs.chmodNoFollow(repo, 'a.txt', 0o755);
    const preview = await gitPreview(repo);
    expect(preview.paths.sort()).toEqual(kind === 'rename' ? ['a.txt', 'renamed.txt'] : ['a.txt']);
    await safeFs.writeFileNoFollow(repo, 'later.txt', 'unreviewed');
    await git(repo, ['add', '--', 'later.txt']);
    expect(await commitGitPreview(repo, preview, 'reviewed edit', identity)).toBe(true);
    expect((await git(repo, ['rev-parse', 'HEAD^{tree}'])).trim()).toBe(preview.tree);
    const tree = await git(repo, ['ls-tree', 'HEAD']);
    if (kind === 'deletion') expect(tree).not.toContain('a.txt');
    if (kind === 'rename') {
      expect(tree).not.toContain('\ta.txt');
      expect(tree).toContain('\trenamed.txt');
    }
    if (kind === 'executable-bit') expect(tree).toMatch(/^100755 blob .*\ta.txt/m);
    expect(await git(repo, ['diff', '--cached', '--name-only'])).toBe('later.txt\n');
    expect(await git(repo, ['diff', '--name-only'])).toBe('');
  },
);

it('records only the preview subject in the reflog', async () => {
  const repo = await setup();
  await safeFs.writeFileNoFollow(repo, 'a.txt', 'reviewed');
  await commitGitPreview(repo, await gitPreview(repo), 'session\n\nDetails', identity);
  expect(await git(repo, ['reflog', '-1', '--format=%gs'])).toBe('commit: session\n');
});

it('cleans preview message whitespace and keeps comment lines', async () => {
  const repo = await setup();
  await safeFs.writeFileNoFollow(repo, 'a.txt', 'reviewed');
  await commitGitPreview(repo, await gitPreview(repo), 'session \n\n\n# keep  ', identity);
  expect(await git(repo, ['log', '-1', '--format=format:%B'])).toBe('session\n\n# keep\n');
});

it('surfaces a ref lock failure without claiming the branch changed', async () => {
  const repo = await setup();
  await safeFs.writeFileNoFollow(repo, 'a.txt', 'reviewed');
  const preview = await gitPreview(repo);
  await safeFs.writeFileNoFollow(repo, '.git/refs/heads/main.lock', 'held');
  await expect(commitGitPreview(repo, preview, 'reviewed edit', identity)).rejects.toThrow(
    /git update-ref failed:.*lock/is,
  );
  expect((await git(repo, ['rev-parse', 'HEAD'])).trim()).toBe(preview.head);
});

it('surfaces an update-ref run that gives no answer', async () => {
  const repo = await setup();
  await safeFs.writeFileNoFollow(repo, 'a.txt', 'reviewed');
  const preview = await gitPreview(repo);
  const real = gitExec.gitRun;
  vi.spyOn(gitExec, 'gitRun').mockImplementation(async (...args) =>
    args[1][0] === 'update-ref'
      ? { code: -1, stdout: '', stderr: 'process killed' }
      : real(...args),
  );
  await expect(commitGitPreview(repo, preview, 'reviewed edit', identity)).rejects.toThrow(
    /git update-ref failed:.*process killed/is,
  );
});

it.each([false, true])(
  'cleanup cannot mask the preview result or original error (failed=%s)',
  async (failed) => {
    const repo = await setup();
    const scratchPaths: Parameters<typeof safeFs.removeNoFollow>[] = [];
    vi.spyOn(safeFs, 'removeNoFollow').mockImplementation(async (...args) => {
      scratchPaths.push(args);
      throw new Error('cleanup failed');
    });
    cleanups.push(() => Promise.all(scratchPaths.map((args) => safeFs.removeNoFollow(...args))));
    if (failed) {
      const real = gitExec.gitRun;
      vi.spyOn(gitExec, 'gitRun').mockImplementation(async (...args) =>
        args[1].includes('read-tree')
          ? { code: 128, stdout: '', stderr: 'read-tree failed' }
          : real(...args),
      );
      await expect(gitPreview(repo)).rejects.toThrow(/git preview failed: read-tree failed/);
    } else {
      await expect(gitPreview(repo)).resolves.toMatchObject({ paths: [] });
    }
  },
);

it('skips index refresh and names the landed branch when HEAD switches after update-ref', async () => {
  const repo = await setup();
  await safeFs.writeFileNoFollow(repo, 'a.txt', 'reviewed');
  const preview = await gitPreview(repo);
  await git(repo, ['branch', 'other']);
  const real = gitExec.gitRun;
  let index = '';
  vi.spyOn(gitExec, 'gitRun').mockImplementation(async (...args) => {
    const result = await real(...args);
    if (args[1][0] === 'update-ref' && result.code === 0) {
      await git(repo, ['switch', 'other']);
      await safeFs.writeFileNoFollow(repo, 'a.txt', 'other staged bytes');
      await git(repo, ['add', '--', 'a.txt']);
      index = await git(repo, ['ls-files', '-s']);
    }
    return result;
  });
  await expect(commitGitPreview(repo, preview, 'reviewed edit', identity)).rejects.toThrow(
    /landed on refs\/heads\/main.*branch/s,
  );
  expect(index).not.toBe('');
  expect((await git(repo, ['rev-parse', 'main^{tree}'])).trim()).toBe(preview.tree);
  expect((await git(repo, ['rev-parse', 'other'])).trim()).toBe(preview.head);
  expect(await git(repo, ['ls-files', '-s'])).toBe(index);
});

it('commits from a detached checkout and refuses once a branch is checked out', async () => {
  const repo = await setup();
  await git(repo, ['switch', '--detach']);
  await safeFs.writeFileNoFollow(repo, 'a.txt', 'detached edit');
  const detached = await gitPreview(repo);
  expect(detached.ref).toBe('HEAD');
  expect(await commitGitPreview(repo, detached, 'detached edit', identity)).toBe(true);
  expect((await git(repo, ['rev-parse', 'HEAD^{tree}'])).trim()).toBe(detached.tree);

  await safeFs.writeFileNoFollow(repo, 'a.txt', 'second edit');
  const second = await gitPreview(repo);
  await git(repo, ['switch', '-c', 'attached']);
  await expect(commitGitPreview(repo, second, 'second edit', identity)).rejects.toThrow(
    /branch changed since the commit preview/,
  );
  expect((await git(repo, ['rev-parse', 'attached'])).trim()).toBe(second.head);
});

it('refreshes only parent entries beside a staged removal, another version and a conflict', async () => {
  const repo = await setup();
  const files = ['removed', 'partial', 'conflict'];
  for (const file of files) await safeFs.writeFileNoFollow(repo, file, 'parent\n');
  await git(repo, ['add', '-A']);
  await git(repo, ['commit', '-qm', 'seed reviewed paths']);
  for (const file of [...files, 'a.txt']) await safeFs.writeFileNoFollow(repo, file, 'reviewed\n');
  const preview = await gitPreview(repo);
  await commitGitPreview(repo, preview, 'reviewed edits', identity);

  await git(repo, ['reset', '--quiet', preview.head, '--', 'a.txt']);
  await git(repo, ['rm', '--cached', 'removed']);
  await safeFs.writeFileNoFollow(repo, 'partial', 'personal staged version\n');
  await git(repo, ['add', 'partial']);
  await safeFs.writeFileNoFollow(repo, 'partial', 'reviewed\n');
  // Unmerged entries can survive without an operation marker, for example after a stash conflict.
  const parent = (await git(repo, ['rev-parse', 'HEAD^:conflict'])).trim();
  const tip = (await git(repo, ['rev-parse', 'HEAD:conflict'])).trim();
  await git(repo, ['update-index', '--force-remove', 'conflict']);
  const stages = `100644 ${parent} 2\tconflict\n100644 ${tip} 3\tconflict\n`;
  const result = await gitExec.gitRun(repo, ['update-index', '--index-info'], undefined, {
    input: Buffer.from(stages),
  });
  expect(result.code).toBe(0);
  expect(await git(repo, ['ls-files', '-u'])).toBe(stages);
  const staged = await git(repo, ['ls-files', '-s', '--', ...files]);
  const head = (await git(repo, ['rev-parse', 'HEAD'])).trim();
  await refreshGitPreviewIndex(repo, preview, head);
  expect(await git(repo, ['show', ':a.txt'])).toBe('reviewed\n');
  expect(await git(repo, ['ls-files', '-s', '--', ...files])).toBe(staged);
});

it('keeps a staged file whose path the reviewed commit turned into a directory', async () => {
  const repo = await setup();
  await safeFs.writeFileNoFollow(repo, 'd', 'parent\n');
  await git(repo, ['add', 'd']);
  await git(repo, ['commit', '-qm', 'seed a file']);
  await git(repo, ['rm', '-q', 'd']);
  await safeFs.ensureDirNoFollow(repo, 'd');
  await safeFs.writeFileNoFollow(repo, 'd/x', 'reviewed child\n');
  const preview = await gitPreview(repo);
  expect(preview.paths).toEqual(expect.arrayContaining(['d', 'd/x']));
  await commitGitPreview(repo, preview, 'file to directory', identity);
  // The index refresh failed, then the person staged their own version of the file.
  await git(repo, ['reset', '--quiet', preview.head, '--', 'd', 'd/x']);
  const blob = await gitExec.gitRun(repo, ['hash-object', '-w', '--stdin'], undefined, {
    input: Buffer.from('personal staged version\n'),
  });
  expect(blob.code).toBe(0);
  await git(repo, ['update-index', '--cacheinfo', `100644,${blob.stdout.trim()},d`]);
  const staged = await git(repo, ['ls-files', '-s']);
  const head = (await git(repo, ['rev-parse', 'HEAD'])).trim();
  await refreshGitPreviewIndex(repo, preview, head);
  expect(await git(repo, ['ls-files', '-s'])).toBe(staged);
  expect(await git(repo, ['show', ':d'])).toBe('personal staged version\n');
});

async function landNewChildWithLockedIndex(repo: string, dir: string) {
  const child = `${dir}/x`;
  await safeFs.writeFileNoFollow(repo, child, 'reviewed child\n', { createParents: true });
  const preview = await gitPreview(repo);
  expect(preview.paths).toEqual([child]);
  await safeFs.writeFileNoFollow(repo, '.git/index.lock', 'held');
  await expect(commitGitPreview(repo, preview, 'add child', identity)).rejects.toThrow(
    /index could not be refreshed/,
  );
  await safeFs.removeNoFollow(repo, '.git/index.lock');
  const head = (await git(repo, ['rev-parse', 'HEAD'])).trim();
  return { preview, head };
}

it('keeps a staged ancestor absent from the preview and its parent', async () => {
  const repo = await setup();
  const { preview, head } = await landNewChildWithLockedIndex(repo, 'd');
  await safeFs.removeNoFollow(repo, 'd', { recursive: true });
  await safeFs.writeFileNoFollow(repo, 'd', 'personal staged version\n');
  await git(repo, ['add', '--', 'd']);
  const staged = await git(repo, ['ls-files', '-s']);
  expect(staged).toContain('\td\n');
  await refreshGitPreviewIndex(repo, preview, head);
  expect(await git(repo, ['ls-files', '-s'])).toBe(staged);
});

it('refreshes a reviewed child beside an unrelated staged sibling', async () => {
  const repo = await setup();
  const { preview, head } = await landNewChildWithLockedIndex(repo, 'dir');
  await safeFs.writeFileNoFollow(repo, 'dir/other', 'personal staged version\n');
  await git(repo, ['add', '--', 'dir/other']);
  const staged = await git(repo, ['ls-files', '-s', '--', 'dir/other']);
  await refreshGitPreviewIndex(repo, preview, head);
  expect(await git(repo, ['show', ':dir/x'])).toBe('reviewed child\n');
  expect(await git(repo, ['ls-files', '-s', '--', 'dir/other'])).toBe(staged);
});

it('refuses to refresh the reviewed index during an open merge', async () => {
  const repo = await setup();
  await safeFs.writeFileNoFollow(repo, 'a.txt', 'reviewed\n');
  const preview = await gitPreview(repo);
  await commitGitPreview(repo, preview, 'reviewed edit', identity);
  await git(repo, ['reset', '--quiet', preview.head, '--', 'a.txt']);
  await safeFs.writeFileNoFollow(repo, '.git/MERGE_HEAD', preview.head + '\n');
  const index = await git(repo, ['ls-files', '-s']);
  const head = (await git(repo, ['rev-parse', 'HEAD'])).trim();
  await expect(refreshGitPreviewIndex(repo, preview, head)).rejects.toThrow(
    /finish or abort the open merge/i,
  );
  expect(await git(repo, ['ls-files', '-s'])).toBe(index);
});

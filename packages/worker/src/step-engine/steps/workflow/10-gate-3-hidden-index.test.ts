import '../../../../test/support/single-gate-submit.js';
import { execFileSync } from 'node:child_process';
import { afterEach, expect, it, vi } from 'vitest';
import { readFileNoFollow, writeFileNoFollow } from '@haive/shared/fs-safe';
import { gitTemplate } from '../../../../test/support/git-template.js';
import { gateContext, git } from '../../../../test/support/nested-repo.js';
import * as gitExec from '../../../repo/git-exec.js';
import { GitPreviewHiddenEntriesError } from '../../../repo/git-preview.js';
import { ReopenStepFormError } from '../../step-definition.js';
import { gate3CommitStep } from './10-gate-3-commit.js';
import * as diff from './_commit-diff.js';

const template = gitTemplate(async (repo) => {
  await git(repo, ['init', '-q', '-b', 'main']);
  await git(repo, ['config', 'maintenance.auto', 'false']);
  await writeFileNoFollow(repo, '.git/info/exclude', '.haive/\n');
  await writeFileNoFollow(repo, 'a.txt', 'original\n');
  await git(repo, ['add', '-A']);
  await git(repo, ['commit', '-qm', 'seed']);
  await writeFileNoFollow(repo, 'a.txt', 'staged\n');
  await git(repo, ['add', 'a.txt']);
  await writeFileNoFollow(repo, 'a.txt', 'reviewed\n');
  await writeFileNoFollow(repo, 'other', 'unstaged\n');
});

afterEach(() => vi.restoreAllMocks());

async function park() {
  const { dir } = await template.copy();
  const ctx = gateContext(dir, 'main');
  const detected = await gate3CommitStep.detect!(ctx);
  const submit = (autoSubmitted = false) =>
    gate3CommitStep.apply(ctx, {
      detected,
      formValues: { commit: true, commitMessage: 'test: commit changes' },
      autoSubmitted,
    } as never);
  return { dir, ctx, detected, submit };
}

for (const flag of ['--assume-unchanged', '--skip-worktree']) {
  it(`refuses a Gate 3 preview with ${flag} and names the repair`, async () => {
    const { dir } = await template.copy();
    const ctx = gateContext(dir);
    await writeFileNoFollow(dir, '.haive/gate3-diff.json', '{}', { createParents: true });
    await git(dir, ['update-index', flag, '--', 'a.txt']);
    await expect(diff.buildCommitDiffArtifact(dir, gitExec.gitRun)).rejects.toBeInstanceOf(
      GitPreviewHiddenEntriesError,
    );
    expect(await readFileNoFollow(dir, '.haive/gate3-diff.json')).toBeNull();
    const detected = await gate3CommitStep.detect!(ctx);
    expect(detected.diffArtifactPath).toBeNull();
    expect(detected.commitMessageContext).toBeUndefined();
    const form = gate3CommitStep.form!(ctx, detected)!;
    expect(gate3CommitStep.llm!.skipIf!({ detected, formValues: {} })).toBe(true);
    expect(form.fields.find((field) => field.id === 'commit')).toMatchObject({ default: false });
    expect(form.description).toMatch(/Finalise.*fresh preview/i);
    expect(form.description).toContain('a.txt');
    expect(form.description).toContain('repository Terminal');
    expect(form.description).not.toContain('--git-dir=');
    expect(form.description).toContain('git update-index --no-' + flag.slice(2));
    await git(dir, ['update-index', '--no-' + flag.slice(2), '--', 'a.txt']);
    await expect(
      gate3CommitStep.apply(ctx, {
        detected,
        formValues: { commit: true, commitMessage: 'retry' },
      } as never),
    ).rejects.toMatchObject({
      constructor: ReopenStepFormError,
      rerunPreForm: true,
      reuseFormValues: false,
    });
    const refreshed = await gate3CommitStep.detect!(ctx);
    expect(refreshed.diffArtifactPath).toBeTruthy();
    expect(gate3CommitStep.llm!.skipIf!({ detected: refreshed, formValues: {} })).toBe(false);
    expect(await git(dir, ['show', ':a.txt'])).toBe('staged\n');
  });

  it(`refuses ${flag} set after review before staging anything`, async () => {
    const { dir, detected, submit } = await park();
    expect(detected.tree?.fingerprint).toBeTruthy();
    await git(dir, ['update-index', flag, '--', 'a.txt']);
    const index = await git(dir, ['ls-files', '-vs']);
    const head = await git(dir, ['rev-parse', 'HEAD']);
    await expect(submit(flag === '--skip-worktree')).rejects.toMatchObject({
      constructor: GitPreviewHiddenEntriesError,
      message: expect.stringContaining('press Retry'),
    });
    expect(await git(dir, ['ls-files', '-vs'])).toBe(index);
    expect(await git(dir, ['rev-parse', 'HEAD'])).toBe(head);
  });
}

it('allows an unrelated hidden entry outside the change', async () => {
  const { dir } = await template.copy();
  await git(dir, ['restore', '--staged', 'a.txt']);
  await git(dir, ['update-index', '--skip-worktree', 'a.txt']);
  const ctx = gateContext(dir);
  const detected = await gate3CommitStep.detect!(ctx);
  expect(detected.diffArtifactPath).toBeTruthy();
  await expect(
    gate3CommitStep.apply(ctx, {
      detected,
      formValues: { commit: true, commitMessage: 'add other' },
    } as never),
  ).resolves.toMatchObject({ committed: true });
  expect(await git(dir, ['show', 'HEAD:a.txt'])).toBe('original\n');
});

it('refuses a failed flag read before staging', async () => {
  const { dir, submit } = await park();
  const run = gitExec.gitRun;
  vi.spyOn(gitExec, 'gitRun').mockImplementation(async (...args) =>
    args[1].includes('ls-files') && args[1].includes('-v') && !args[2]
      ? { code: 128, stdout: '', stderr: 'private detail' }
      : run(...args),
  );
  await expect(submit()).rejects.toThrow(/index flags.*press Retry/i);
  expect(await git(dir, ['show', ':a.txt'])).toBe('staged\n');
});

it('clears both flags from the repository Terminal in a linked worktree with a distinct admin name', async () => {
  const { dir } = await template.copy();
  const rel = '.haive/worktrees/topic';
  const worktree = dir + '/' + rel;
  // Git disambiguates admin directories when two worktrees share a basename.
  await git(dir, ['worktree', 'add', '--detach', '.haive/other/topic']);
  await git(dir, ['worktree', 'add', '--detach', rel]);
  const name = "a '$(false).txt";
  await writeFileNoFollow(dir, rel + '/' + name, 'staged');
  await git(worktree, ['add', '--', name]);
  for (const flag of ['--skip-worktree', '--assume-unchanged'])
    await git(worktree, ['update-index', flag, '--', name]);
  const flags = () => git(worktree, ['ls-files', '-v', '--', name]);
  expect(await flags()).toBe('s ' + name + '\n');
  const ctx = { ...gateContext(worktree, 'main'), repoPath: dir };
  const detected = await gate3CommitStep.detect!(ctx);
  const refusal = detected.commitPreviewError!;
  expect(refusal).toContain('repository Terminal');
  const commands = [...refusal.matchAll(/`(git [^`]+ update-index [^`]+)`/g)].map((m) => m[1]!);
  expect(commands).toHaveLength(2);
  for (const command of commands) {
    expect(command).toContain('--git-dir=');
    expect(command).toContain(rel);
    execFileSync('bash', ['-c', command], { cwd: dir });
  }
  expect(await flags()).toBe('H ' + name + '\n');
});

it.each(['root', 'worktree'])(
  'names the flag on the first submit of a %s unstaged edit hidden after review',
  async (mode) => {
    const { dir } = await template.copy();
    await git(dir, ['restore', '--staged', 'a.txt']);
    const ctx = gateContext(dir, mode === 'worktree' ? 'main' : undefined);
    const detected = await gate3CommitStep.detect!(ctx);
    if (mode === 'worktree') expect(detected.tree?.fingerprint).toBeTruthy();
    else expect(detected.tree).toBeUndefined();
    expect(detected.diffArtifactPath).toBeTruthy();
    const head = await git(dir, ['rev-parse', 'HEAD']);
    await git(dir, ['update-index', '--skip-worktree', 'a.txt']);
    await expect(
      gate3CommitStep.apply(ctx, {
        detected: structuredClone(detected),
        formValues: { commit: true, commitMessage: 'test: edit' },
      } as never),
    ).rejects.toMatchObject({
      constructor: GitPreviewHiddenEntriesError,
      paths: ['a.txt'],
      message: expect.stringContaining('skip-worktree'),
    });
    expect(await git(dir, ['rev-parse', 'HEAD'])).toBe(head);
    expect(await git(dir, ['diff', '--cached', '--name-only'])).toBe('');
  },
);

it.each([false, true])(
  'refreshes a refused preview after repair even with commit=%s and a blank message',
  async (commit) => {
    const { dir } = await template.copy();
    const ctx = gateContext(dir);
    const head = await git(dir, ['rev-parse', 'HEAD']);
    await git(dir, ['update-index', '--assume-unchanged', 'a.txt']);
    const detected = await gate3CommitStep.detect!(ctx);
    expect(detected.commitPreviewError).toBeTruthy();
    await git(dir, ['update-index', '--no-assume-unchanged', 'a.txt']);
    await expect(
      gate3CommitStep.apply(ctx, {
        detected,
        formValues: { commit, commitMessage: '' },
      } as never),
    ).rejects.toBeInstanceOf(ReopenStepFormError);
    expect(await git(dir, ['rev-parse', 'HEAD'])).toBe(head);
    expect(await git(dir, ['show', ':a.txt'])).toBe('staged\n');
  },
);

it('logs a failed preview flag read without putting stderr on the form', async () => {
  const { dir } = await template.copy();
  const ctx = gateContext(dir);
  const warn = vi.spyOn(ctx.logger, 'warn');
  const run = gitExec.gitRun;
  vi.spyOn(gitExec, 'gitRun').mockImplementation(async (...args) =>
    args[1][0] === 'ls-files' && args[1][1] === '-v' && !args[2]
      ? { code: -1, noExit: 'SIGKILL', stdout: '', stderr: 'fatal: cannot open /private/file' }
      : run(...args),
  );
  const detected = await gate3CommitStep.detect!(ctx);
  expect(detected.commitPreviewError).toContain('index flags');
  expect(detected.commitPreviewError).not.toContain('fatal');
  expect(warn).toHaveBeenCalledWith(
    expect.objectContaining({ code: -1, noExit: 'SIGKILL', stderr: 'fatal: cannot open [path]' }),
    expect.stringContaining('index flags'),
  );
});

it('retains the failed staged-path read diagnosis at submit', async () => {
  const { submit, ctx } = await park();
  const warn = vi.spyOn(ctx.logger, 'warn');
  const run = gitExec.gitRun;
  vi.spyOn(gitExec, 'gitRun').mockImplementation(async (...args) =>
    args[1].join(' ') === 'diff --cached --name-only --no-renames --ignore-submodules=none -z'
      ? { code: 128, stdout: '', stderr: 'fatal: cannot list staged paths' }
      : run(...args),
  );
  await expect(submit()).rejects.toThrow(/staged paths/);
  expect(warn).toHaveBeenCalledWith(
    expect.objectContaining({ code: 128, stderr: 'fatal: cannot list staged paths' }),
    expect.stringContaining('staged paths'),
  );
});

it('limits the listed paths but repairs every hidden path in the commands', () => {
  const paths = [...Array.from({ length: 9 }, (_, i) => 'path-' + i), 'a b;$(id).txt'];
  const error = new GitPreviewHiddenEntriesError(paths);
  expect(error.paths).toEqual(paths);
  const listed = error.message.split('\n').filter((line) => line.startsWith('- '));
  expect(listed).toHaveLength(9);
  expect(listed.at(-1)).toBe('- and 2 more');
  const quoted = paths.slice(0, 9).join(' ') + " 'a b;$(id).txt'";
  expect(error.message).toContain('git update-index --no-assume-unchanged -- ' + quoted);
  expect(error.message).toContain('git update-index --no-skip-worktree -- ' + quoted);
  expect(error.message).not.toContain('ls-files');
  const git = 'git --git-dir=.git/worktrees/topic1 --work-tree=.haive/worktrees/topic';
  expect(new GitPreviewHiddenEntriesError(paths, git).message).toContain(
    git + ' update-index --no-skip-worktree -- ' + quoted,
  );
});

it.each(['capped', 'failed'])(
  'keeps every status path when the diff artifact is %s',
  async (kind) => {
    const { dir } = await template.copy();
    const build = vi.spyOn(diff, 'buildCommitDiffArtifact');
    if (kind === 'failed') build.mockRejectedValueOnce(new Error('artifact unavailable'));
    else {
      // Simulate a one-file viewer limit, leaving the unstaged edit outside the artifact.
      build.mockResolvedValueOnce({
        artifactPath: dir + '/.haive/gate3-diff.json',
        changedFileCount: 2,
        truncated: true,
        artifact: {
          headSha: null,
          fileCount: 2,
          truncated: true,
          files: [
            {
              path: 'other',
              status: 'added',
              binary: false,
              truncated: false,
              oldContent: '',
              newContent: 'unstaged',
            },
          ],
        },
      });
    }
    await git(dir, ['restore', '--staged', 'a.txt']);
    const ctx = gateContext(dir);
    const detected = await gate3CommitStep.detect!(ctx);
    expect(build).toHaveBeenCalledOnce();
    expect(detected.commitPreviewError).toBeUndefined();
    expect(detected.previewedPaths).toEqual(['a.txt', 'other']);
    await git(dir, ['update-index', '--assume-unchanged', 'a.txt']);
    await expect(
      gate3CommitStep.apply(ctx, {
        detected,
        formValues: { commit: true, commitMessage: 'test: edit' },
      } as never),
    ).rejects.toBeInstanceOf(GitPreviewHiddenEntriesError);
  },
);

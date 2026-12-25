import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { ensureDirNoFollow, removeNoFollow, writeFileNoFollow } from '@haive/shared/fs-safe';
import { gate3CommitStep } from './10-gate-3-commit.js';
import { gateContext, git, repoFixture } from '../../../../test/support/nested-repo.js';
import { failGit } from '../../../../test/support/fake-git.js';

const cleanups: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
});

async function fixture(committed = true, name = 'nested') {
  const fixture = await repoFixture();
  cleanups.push(fixture.cleanup);
  const { repo } = fixture;
  await ensureDirNoFollow(repo, name);
  await git(path.join(repo, name), ['init', '-q', '-b', 'main']);
  await writeFileNoFollow(repo, `${name}/inside.txt`, 'nested contents\n');
  if (committed) {
    await git(path.join(repo, name), ['add', '-A']);
    await git(path.join(repo, name), ['commit', '-q', '-m', 'nested seed']);
  }
  await writeFileNoFollow(repo, 'a.txt', 'after\n');
  return repo;
}

async function preview(repo: string) {
  const ctx = gateContext(repo);
  const detected = await gate3CommitStep.detect!(ctx);
  return { detected, form: gate3CommitStep.form!(ctx, detected)! };
}

describe('gate 3 unregistered nested repository preview', () => {
  it('lists an unregistered nested repository and the two ways out', async () => {
    const { detected, form } = await preview(await fixture());
    expect(detected.unregisteredGitlinks).toEqual(['nested']);
    for (const word of ['nested', '.gitmodules', 'ordinary files', 'submodule']) {
      expect(form.description).toContain(word);
    }
  });

  it('lists nothing for a registered submodule', async () => {
    const repo = await fixture();
    await writeFileNoFollow(
      repo,
      '.gitmodules',
      '[submodule "lib"]\n\tpath = nested\n\turl = https://example.invalid/x.git\n',
    );
    const { detected, form } = await preview(repo);
    expect(detected.unregisteredGitlinks).toEqual([]);
    expect(form.description).not.toContain('not registered as submodules');
  });

  it('lists nothing for an unborn nested repository', async () => {
    const { detected, form } = await preview(await fixture(false));
    expect(detected.unregisteredGitlinks).toEqual([]);
    expect(form.description).not.toContain('not registered as submodules');
  });

  it('leaves no raw tag from a repository-derived name in the description', async () => {
    const { detected, form } = await preview(await fixture(true, 'x<img src=y>'));
    expect(detected.unregisteredGitlinks).toEqual(['x<img src=y>']);
    expect(form.description).not.toMatch(/(^|[^\\])<img/);
    expect(form.description).toContain('\\<img');
  });

  it('still resolves with the field undefined when the check throws', async () => {
    const repo = await fixture();
    const shim = await failGit(['diff-index']);
    try {
      const { detected } = await preview(repo);
      expect(detected.hasGit).toBe(true);
      expect(detected.unregisteredGitlinks).toBeUndefined();
    } finally {
      await shim.restore();
    }
  });

  it('still resolves for an outer repository with no commit', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'gitlink-preview-'));
    cleanups.push(() => removeNoFollow(tmpdir(), path.basename(dir), { recursive: true }));
    await git(dir, ['init', '-q', '-b', 'main']);
    await writeFileNoFollow(dir, 'a.txt', 'new\n');
    const { detected } = await preview(dir);
    expect(detected.unregisteredGitlinks).toEqual([]);
  });
});

describe('gate 3 preview of a submodule move that status is told to ignore', () => {
  const SUB = '.claude/skills/shared';
  let seed: Awaited<ReturnType<typeof repoFixture>>;

  beforeAll(async () => {
    seed = await repoFixture();
    const { repo } = seed;
    await ensureDirNoFollow(repo, SUB);
    const sub = path.join(repo, SUB);
    await git(sub, ['init', '-q', '-b', 'main']);
    await writeFileNoFollow(repo, `${SUB}/f.txt`, 'one\n');
    await git(sub, ['add', '-A']);
    await git(sub, ['commit', '-q', '-m', 'one']);
    await writeFileNoFollow(
      repo,
      '.gitmodules',
      `[submodule "shared"]\n\tpath = ${SUB}\n\turl = https://example.invalid/x.git\n\tignore = all\n`,
    );
    await git(repo, ['add', '-A']);
    await git(repo, ['commit', '-q', '-m', 'add submodule']);
    await git(repo, ['checkout', '-q', '-b', 'task']);
  });
  afterAll(async () => {
    await seed.cleanup();
  });

  it('lists, previews and flags it, since git add -A stages it', async () => {
    const repo = await mkdtemp(path.join(tmpdir(), 'gitlink-preview-'));
    cleanups.push(() => rm(repo, { recursive: true, force: true }));
    await promisify(execFile)('cp', ['-a', `${seed.repo}/.`, repo]);
    const sub = path.join(repo, SUB);
    const before = (await git(sub, ['rev-parse', 'HEAD'])).trim();
    await writeFileNoFollow(repo, `${SUB}/f.txt`, 'two\n');
    await git(sub, ['commit', '-q', '-am', 'two']);
    const after = (await git(sub, ['rev-parse', 'HEAD'])).trim();

    const detected = await gate3CommitStep.detect!(gateContext(repo, 'main'));
    expect(detected.dirtyFiles).toBe(1);
    expect(detected.diffSummary).toContain(SUB);
    const artifact = JSON.parse(await readFile(detected.diffArtifactPath!, 'utf8'));
    expect(artifact.files).toMatchObject([
      {
        path: SUB,
        link: 'gitlink',
        oldContent: `Subproject commit ${before}\n`,
        newContent: `Subproject commit ${after}\n`,
      },
    ]);
    expect(detected.sensitivePaths?.groups.flatMap((g) => g.files)).toContain(SUB);
    await git(repo, ['add', '-A']);
    expect(await git(repo, ['diff', '--cached', '--raw', '--ignore-submodules=none'])).toContain(
      SUB,
    );
  });
});

import { execFile } from 'node:child_process';
import { chmod, cp, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  listForkPointFiles,
  readForkPointPersonas,
  resolveForkPoint,
} from '../src/orchestrator/fork-point-personas.js';
import {
  MAX_PERSONA_BODY_BYTES,
  personaSecretMaskPolicy,
} from '../src/orchestrator/agent-isolation.js';
import * as gitExec from '../src/repo/git-exec.js';
import { secretMaskPolicy } from '../src/queues/cli-exec/secret-mask-policy.js';

// The reader behind every judging seat's persona: bytes come from the commit the task branched from,
// by object id, never from a path in the working tree.

const exec = promisify(execFile);
const env = {
  ...process.env,
  GIT_AUTHOR_NAME: 'Test',
  GIT_AUTHOR_EMAIL: 't@example.test',
  GIT_COMMITTER_NAME: 'Test',
  GIT_COMMITTER_EMAIL: 't@example.test',
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CONFIG_NOSYSTEM: '1',
};
const git = async (cwd: string, ...args: string[]) =>
  (await exec('git', ['-c', 'gc.auto=0', ...args], { cwd, env })).stdout.trim();

const DIR = '.claude/agents';
const persona = (body: string) => `---\nname: x\ndescription: d\n---\n\n${body}\n`;
const open = personaSecretMaskPolicy({ maskingEnabled: false, repoMaskEnabled: false });
const noTracked = async () => null;

let template: string;
let root: string;
let tree: string;

async function put(rel: string, content: string, base = tree): Promise<void> {
  const abs = join(base, rel);
  await mkdir(dirname(abs), { recursive: true });
  await writeFile(abs, content);
}

/** `main` holds `files`; the task's linked worktree is on `feature/x`, branched from it. */
async function seed(
  files: Record<string, string>,
  opts: { executable?: string[] } = {},
): Promise<string> {
  for (const [rel, content] of Object.entries(files)) await put(rel, content, root);
  for (const rel of opts.executable ?? []) await chmod(join(root, rel), 0o755);
  await git(root, 'add', '-A');
  await git(root, 'commit', '-qm', 'different base');
  await git(tree, 'reset', '--hard', 'main');
  return git(root, 'rev-parse', 'main');
}

const read = (ids: string[], over: Partial<Parameters<typeof readForkPointPersonas>[0]> = {}) =>
  readForkPointPersonas({
    workerTree: tree,
    baseBranch: 'main',
    projectAgentsDir: DIR,
    ids,
    policy: open,
    loadTracked: noTracked,
    ...over,
  });

beforeAll(async () => {
  template = await mkdtemp(join(tmpdir(), 'haive-fork-point-template-'));
  await git(template, 'init', '-q', '-b', 'main');
  await put('a.txt', 'a', template);
  await put(`${DIR}/peer-reviewer.md`, persona('FORK BODY'), template);
  await writeFile(join(template, '.git/info/exclude'), 'wt/\n');
  await git(template, 'add', '-A');
  await git(template, 'commit', '-qm', 'base');
});
afterAll(async () => {
  await rm(template, { recursive: true, force: true });
});
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'haive-fork-point-'));
  await cp(template, root, { recursive: true });
  tree = join(root, 'wt');
  await git(root, 'worktree', 'add', '-q', '-b', 'feature/x', tree, 'main');
});
afterEach(async () => {
  vi.restoreAllMocks();
  await rm(root, { recursive: true, force: true });
});

describe('resolveForkPoint', () => {
  it('is the commit the branch left, however far either side has moved on', async () => {
    const base = await git(root, 'rev-parse', 'main');
    await put('b.txt', 'b');
    await git(tree, 'add', '-A');
    await git(tree, 'commit', '-qm', 'task work');
    await put('c.txt', 'c', root);
    await git(root, 'add', '-A');
    await git(root, 'commit', '-qm', 'main moved');
    expect(await resolveForkPoint(tree, 'main')).toBe(base);
  });

  it.each([
    ['an unknown branch', 'no-such-branch'],
    ['an option', '--upload-pack=touch /tmp/haive-never'],
    ['HEAD', 'HEAD'],
    ['an empty name', ''],
    ['a range', 'main..feature/x'],
  ])('is null for %s', async (_label, name) => {
    expect(await resolveForkPoint(tree, name)).toBeNull();
  });

  it('is null outside a repository', async () => {
    await rm(join(root, '.git'), { recursive: true });
    expect(await resolveForkPoint(root, 'main')).toBeNull();
  });
});

describe('listForkPointFiles', () => {
  it('distinguishes a failed tree read from an empty lookup', async () => {
    const commit = await resolveForkPoint(tree, 'main');
    expect(commit).not.toBeNull();
    expect(await listForkPointFiles(tree, commit!, [])).toEqual(new Map());
    expect(await listForkPointFiles(tree, commit!, [`${DIR}/missing.md`])).toEqual(new Map());
    const realGitRun = gitExec.gitRun;
    const run = vi
      .spyOn(gitExec, 'gitRun')
      .mockImplementation(async (cwd, args, ...rest) =>
        args.includes('ls-tree')
          ? { code: 128, stdout: '', stderr: 'injected tree read failure' }
          : realGitRun(cwd, args, ...rest),
      );
    expect(await listForkPointFiles(tree, commit!, [`${DIR}/peer-reviewer.md`])).toBeNull();
    expect(run).toHaveBeenCalled();
  });
});

describe('readForkPointPersonas', () => {
  it('reads nothing when the fork point resolves but its tree read fails', async () => {
    const commit = await resolveForkPoint(tree, 'main');
    expect(commit).not.toBeNull();
    const realGitRun = gitExec.gitRun;
    vi.spyOn(gitExec, 'gitRun').mockImplementation(async (cwd, args, ...rest) =>
      args.includes('ls-tree')
        ? { code: 128, stdout: '', stderr: 'injected tree read failure' }
        : realGitRun(cwd, args, ...rest),
    );
    expect(await read(['peer-reviewer'])).toEqual({ personas: {}, oversized: [], used: 0 });
  });

  it('reads the body committed at the fork point, never the working copy', async () => {
    await put(`${DIR}/peer-reviewer.md`, persona('WORKTREE BODY'));
    const result = await read(['peer-reviewer']);
    expect(result.personas).toEqual({
      'peer-reviewer': { body: 'FORK BODY', rel: `${DIR}/peer-reviewer.md` },
    });
    expect(result.oversized).toEqual([]);
  });

  it('ignores a persona committed on the branch after the fork point', async () => {
    await rm(join(root, DIR, 'peer-reviewer.md'));
    await seed({});
    await put(`${DIR}/peer-reviewer.md`, persona('ADDED LATER'));
    await git(tree, 'add', '-A');
    await git(tree, 'commit', '-qm', 'the change adds its reviewer');
    expect((await read(['peer-reviewer'])).personas).toEqual({});
  });

  it('reads an executable file and skips an absent id', async () => {
    await seed(
      { [`${DIR}/peer-reviewer.md`]: persona('EXEC') },
      {
        executable: [`${DIR}/peer-reviewer.md`],
      },
    );
    const result = await read(['peer-reviewer', 'security-code-reviewer']);
    expect(Object.keys(result.personas)).toEqual(['peer-reviewer']);
  });

  it('refuses a persona that is a link at the fork point', async () => {
    await rm(join(root, DIR, 'peer-reviewer.md'));
    await symlink('/etc/hostname', join(root, DIR, 'peer-reviewer.md'));
    await seed({});
    expect((await read(['peer-reviewer'])).personas).toEqual({});
  });

  it('refuses a persona that is a submodule entry at the fork point', async () => {
    const head = await git(root, 'rev-parse', 'HEAD');
    await git(
      root,
      'update-index',
      '--add',
      '--cacheinfo',
      `160000,${head},${DIR}/peer-reviewer.md`,
    );
    await git(root, 'commit', '-qm', 'gitlink');
    await git(tree, 'reset', '--hard', 'main');
    await git(root, 'branch', '-f', 'base2', 'main');
    expect((await read(['peer-reviewer'], { baseBranch: 'base2' })).personas).toEqual({});
  });

  it('refuses a persona reached through a linked directory', async () => {
    await rm(join(root, DIR), { recursive: true });
    await put('real/peer-reviewer.md', persona('THROUGH A LINK'), root);
    await symlink('../real', join(root, '.claude', 'agents'));
    await seed({});
    expect((await read(['peer-reviewer'])).personas).toEqual({});
  });

  it.each([
    ['a frontmatter fence that never closes', '---\nname: x\nno closing fence\n'],
    ['an empty body', '---\nname: x\ndescription: d\n---\n\n'],
  ])('skips a file with %s', async (_label, content) => {
    await seed({ [`${DIR}/peer-reviewer.md`]: content });
    expect((await read(['peer-reviewer'])).personas).toEqual({});
  });

  it('takes a file with no frontmatter as all body, as the worktree reader does', async () => {
    await seed({ [`${DIR}/peer-reviewer.md`]: 'Plain definition.\n' });
    expect((await read(['peer-reviewer'])).personas['peer-reviewer']?.body).toBe(
      'Plain definition.',
    );
  });

  it('reports a file that does not fit, with its size, and reads none of it', async () => {
    const big = persona('x'.repeat(MAX_PERSONA_BODY_BYTES + 10));
    await seed({
      [`${DIR}/peer-reviewer.md`]: big,
      [`${DIR}/security-code-reviewer.md`]: persona('SMALL'),
    });
    const result = await read(['peer-reviewer', 'security-code-reviewer']);
    expect(result.personas).toEqual({
      'security-code-reviewer': { body: 'SMALL', rel: `${DIR}/security-code-reviewer.md` },
    });
    expect(result.oversized).toEqual([
      { id: 'peer-reviewer', rel: `${DIR}/peer-reviewer.md`, size: Buffer.byteLength(big) },
    ]);
  });

  it('spends one budget across ids, in order, and never truncates', async () => {
    const a = persona('a'.repeat(600));
    const b = persona('b'.repeat(600));
    await seed({ [`${DIR}/peer-reviewer.md`]: a, [`${DIR}/security-code-reviewer.md`]: b });
    const result = await read(['peer-reviewer', 'security-code-reviewer'], {
      budget: Buffer.byteLength(a) + 10,
    });
    expect(Object.keys(result.personas)).toEqual(['peer-reviewer']);
    expect(result.personas['peer-reviewer']!.body).toBe('a'.repeat(600));
    expect(result.oversized.map((o) => o.id)).toEqual(['security-code-reviewer']);
  });

  it('treats a path the mask policy denies as missing unless the worktree tracks it', async () => {
    const deny = secretMaskPolicy({ denyExtend: ['**/peer-reviewer.md'] });
    expect((await read(['peer-reviewer'], { policy: deny })).personas).toEqual({});
    const tracked = await read(['peer-reviewer'], {
      policy: deny,
      loadTracked: async () => new Set([`${DIR}/peer-reviewer.md`]),
    });
    expect(tracked.personas['peer-reviewer']?.body).toBe('FORK BODY');
  });

  it('reads nothing when the fork point cannot be resolved', async () => {
    for (const baseBranch of ['gone', '--bad', '']) {
      expect((await read(['peer-reviewer'], { baseBranch })).personas, baseBranch).toEqual({});
    }
  });

  it('reads nothing for an id that is not a plain persona id', async () => {
    const result = await read(['../agents/peer-reviewer', 'peer-reviewer\n', '*']);
    expect(result.personas).toEqual({});
  });
});

import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { cp, mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { TaskCancelledError } from '@haive/shared/step';
import { readTextNoFollow } from '@haive/shared/fs-safe';
import { startGitHttpServer } from './support/git-http-fixture.js';
import { adminGitOwner } from './support/git-owner.js';
import {
  fetchScanRefs,
  ScanGitTimeoutError,
  SCAN_FETCH_MAX_DEPTH,
  SCAN_FETCH_DEEPEN_STEP,
  SCAN_FETCH_MERGE_BASE_CHECK_LIMIT,
} from '../src/repo/scan-git-fetch.js';
import type { ScanGitWorkspace } from '../src/repo/scan-git-workspace.js';

vi.mock('../src/sandbox/sandbox-kill.js', () => ({ listCliSandboxesForTask: async () => [] }));
const auth = vi.hoisted(() => ({ host: '', secret: '' }));
vi.mock('../src/repo/credentials.js', () => ({
  getDecryptedCredentials: async () => ({
    username: 'fixture',
    host: auth.host,
    secret: auth.secret,
  }),
}));
let template: string;
let root: string;
let commits: string[];
let workspace: typeof import('../src/repo/scan-git-workspace.js');
const taskId = '11111111-1111-4111-8111-111111111111';
const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: { PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' },
  }).trim();
beforeAll(async () => {
  template = await mkdtemp(path.join(tmpdir(), 'scan-fetch-template-'));
  git(template, 'init', '-b', 'main');
  git(template, 'config', 'maintenance.auto', 'false');
  commits = [];
  for (let i = 0; i < 6; i++) {
    git(
      template,
      '-c',
      'user.name=Fixture',
      '-c',
      'user.email=fixture@example.test',
      'commit',
      '--allow-empty',
      '-m',
      `commit ${i}`,
    );
    commits.push(git(template, 'rev-parse', 'HEAD'));
  }
  git(template, 'branch', '+topic', commits[3]!);
  git(
    template,
    '-c',
    'user.name=Fixture',
    '-c',
    'user.email=fixture@example.test',
    'tag',
    '-a',
    'release',
    '-m',
    'annotated release',
    commits[2]!,
  );
  git(template, 'tag', 'tree', git(template, 'rev-parse', 'HEAD^{tree}'));
  git(template, 'checkout', '-b', 'side', commits[1]!);
  for (let i = 0; i < 2; i++) commit(template, `side ${i}`);
  git(template, 'checkout', 'main');
});
afterAll(async () => {
  await rm(template, { recursive: true, force: true });
});
beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), 'scan-fetch-'));
  await cp(template, path.join(root, 'source'), { recursive: true });
  vi.stubEnv('REPO_STORAGE_ROOT', root);
  workspace = await import('../src/repo/scan-git-workspace.js');
});
afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await rm(root, { recursive: true, force: true });
});
const binding = () => ({
  source: 'local_path' as const,
  localPath: path.join(root, 'source'),
  repositoryRoot: path.join(root, 'source'),
  owner: adminGitOwner,
});
const use = <T>(fn: (w: ScanGitWorkspace) => Promise<T>) =>
  workspace.withScanGitWorkspace(
    { userId: 'owner', taskId, repositoryRoot: binding().repositoryRoot },
    fn,
  );
const branch = (name = 'main') => ({ kind: 'branch' as const, name });

it.each([
  '--upload-pack=bad',
  '-x',
  'a:b',
  'a..b',
  'a.lock',
  'a/.b',
  'a b',
  'a@{b',
  'a\\b',
  'a//b',
])('refuses %s before any git run', async (name) => {
  const run = vi.fn();
  await expect(fetchScanRefs({ run }, { ...binding(), refs: [branch(name)] })).rejects.toThrow(
    'ref',
  );
  expect(run).not.toHaveBeenCalled();
});
it('fetches +topic and annotated tags with distinct main and HEAD commits', async () => {
  git(binding().repositoryRoot, 'checkout', '--detach', commits[4]!);
  await use(async (w) => {
    const spy = vi.spyOn(w, 'run');
    const res = await fetchScanRefs(w, {
      ...binding(),
      refs: [branch('+topic'), { kind: 'tag', name: 'release' }],
    });
    expect(res.tips.map((t) => t.sha)).toEqual([commits[3], commits[2]]);
    for (const [argv] of spy.mock.calls.filter(([a]) => a.includes('fetch'))) {
      expect(argv).toContain('--depth=1');
      const refspecs = argv.slice(argv.indexOf('--end-of-options') + 2);
      expect(refspecs.every((r) => /^\+refs\/(heads|tags)\/.+:refs\/scan\//.test(r))).toBe(true);
    }
    expect(
      await readTextNoFollow(root, `owner/_scratch/${taskId}/scan.git/shallow`, { strict: true }),
    ).toContain(commits[3]);
  });
});
it('refuses a tree tag at commit resolution and a missing ref by name', async () => {
  await use(async (w) => {
    await expect(
      fetchScanRefs(w, { ...binding(), refs: [{ kind: 'tag', name: 'tree' }] }),
    ).rejects.toThrow('Scan fetch refused ref tree: not a commit');
    await expect(fetchScanRefs(w, { ...binding(), refs: [branch('absent')] })).rejects.toThrow(
      'Scan fetch refused missing ref absent',
    );
  });
});
it('deepens to reachable commit, even if alternates already hold it, and refuses past the bound', async () => {
  expect(SCAN_FETCH_MAX_DEPTH).toBe(1001);
  expect(SCAN_FETCH_DEEPEN_STEP).toBe(50);
  await use(async (w) => {
    const res = await fetchScanRefs(w, {
      ...binding(),
      refs: [branch()],
      until: { commit: commits[2]! },
      deepenStep: 2,
      maxDepth: 5,
    });
    expect(res.depth).toBe(5);
    await expect(
      fetchScanRefs(w, {
        ...binding(),
        refs: [branch()],
        until: { commit: commits[0]! },
        deepenStep: 2,
        maxDepth: 3,
      }),
    ).rejects.toThrow('depth 3');
  });
});
it('deepens both sides until their merge base is visible', async () => {
  await use(async (w) => {
    const res = await fetchScanRefs(w, {
      ...binding(),
      refs: [branch(), branch('side')],
      until: { mergeBase: [0, 1] },
      deepenStep: 2,
      maxDepth: 5,
    });
    expect(res.base).toBe(commits[1]);
    expect(res.depth).toBe(5);
  });
});
it('requires named-ref reachability for a SHA and refuses invalid SHAs before git', async () => {
  const run = vi.fn();
  await expect(
    fetchScanRefs({ run }, { ...binding(), refs: [], until: { commit: commits[0]! } }),
  ).rejects.toThrow('named ref');
  await expect(
    fetchScanRefs({ run }, { ...binding(), refs: [branch()], until: { commit: 'ABC' } }),
  ).rejects.toThrow('SHA');
  expect(run).not.toHaveBeenCalled();
});
async function contentInventory(at: string): Promise<unknown[]> {
  return Promise.all(
    (await readdir(at, { withFileTypes: true }))
      .sort((a, b) => a.name.localeCompare(b.name))
      .map(async (e) => [
        e.name,
        e.isDirectory()
          ? await contentInventory(path.join(at, e.name))
          : (await readFile(path.join(at, e.name))).toString('base64'),
      ]),
  );
}
it('preserves the read-only folder bytes and ignores ambient routing set after workspace opens', async () => {
  const before = await contentInventory(binding().repositoryRoot);
  await use(async (w) => {
    vi.stubEnv('GIT_DIR', path.join(root, 'redirect'));
    vi.stubEnv('GIT_OBJECT_DIRECTORY', path.join(root, 'redirect'));
    vi.stubEnv('GIT_CONFIG_COUNT', '1');
    vi.stubEnv('GIT_CONFIG_KEY_0', 'core.bare');
    vi.stubEnv('GIT_CONFIG_VALUE_0', 'false');
    await fetchScanRefs(w, { ...binding(), refs: [branch()] });
  });
  expect(await contentInventory(binding().repositoryRoot)).toEqual(before);
});
it('uses own storage without a remote', async () => {
  await use(async (w) => {
    expect(
      (
        await fetchScanRefs(w, {
          ...binding(),
          source: 'upload',
          localPath: null,
          refs: [branch()],
        })
      ).tips[0]!.sha,
    ).toBe(commits[5]);
  });
});
it('authenticates HTTP via the existing helper with no token in argv, results or failures', async () => {
  auth.secret = randomBytes(24).toString('hex');
  const server = await startGitHttpServer(root, { username: 'fixture', password: auth.secret });
  const remoteUrl = server.httpOrigin(binding().repositoryRoot);
  auth.host = new URL(remoteUrl).host;
  try {
    const shallow = path.join(root, 'shallow');
    git(root, 'clone', '--depth=1', `file://${binding().repositoryRoot}`, shallow);
    await workspace.withScanGitWorkspace(
      { userId: 'owner', taskId, repositoryRoot: shallow },
      async (w) => {
        const spy = vi.spyOn(w, 'run');
        const options = {
          ...binding(),
          source: 'clone',
          remoteUrl,
          credentialsId: 'cred',
          refs: [branch()],
        };
        const { listSourceRefs, resolveSourceTip } =
          await import('../src/repo/scan-git-ancestry.js');
        expect((await resolveSourceTip(w, options, 'main')).oid).toBe(commits[5]);
        expect((await listSourceRefs(w, options)).refs.some((r) => r.name === 'main')).toBe(true);
        const result = await fetchScanRefs(w, {
          ...options,
          until: { commit: commits[1]! },
          deepenStep: 2,
          maxDepth: 5,
        });
        expect(result.depth).toBe(5);
        expect(JSON.stringify(result).includes(auth.secret)).toBe(false);
        expect(JSON.stringify(spy.mock.calls.map(([args]) => args)).includes(auth.secret)).toBe(
          false,
        );
        expect(await server.authCount()).toBeGreaterThan(0);
        await expect(fetchScanRefs(w, { ...options, refs: [branch('absent')] })).rejects.toThrow(
          'Scan fetch refused missing ref absent',
        );
        const failure = await fetchScanRefs(w, {
          ...options,
          remoteUrl: remoteUrl.replace('http://', `http://fixture:${auth.secret}@`),
        }).catch((e: Error) => e.message);
        expect(typeof failure).toBe('string');
        expect(JSON.stringify(failure).includes(auth.secret)).toBe(false);
      },
    );
  } finally {
    await server.close();
  }
});
it('names only the missing object on a failed history walk', async () => {
  const missing = randomBytes(20).toString('hex');
  const run = vi.fn(async (args: readonly string[]) =>
    args.includes('--is-shallow-repository')
      ? { code: 0, stdout: 'false', stderr: '' }
      : args[0] === 'cat-file' && args[1] === '-t'
        ? { code: 0, stdout: 'commit\n', stderr: '' }
        : args.includes('fetch') || args.includes('cat-file') || args.includes('for-each-ref')
          ? { code: 0, stdout: '', stderr: '' }
          : args.includes('rev-parse')
            ? { code: 0, stdout: commits[5]! + '\n', stderr: '' }
            : { code: 128, stdout: '', stderr: `error: Could not read ${missing}` },
  );
  await expect(
    fetchScanRefs({ run }, { ...binding(), refs: [branch()], until: { commit: commits[0]! } }),
  ).rejects.toThrow(missing);
});

it('keeps command bounds on every call and withholds raw failed-fetch output', async () => {
  const secret = randomBytes(24).toString('hex');
  const run = vi.fn<ScanGitWorkspace['run']>(async (args) => ({
    code: args.includes('for-each-ref') ? 0 : 128,
    stdout: args.includes('for-each-ref') ? '' : secret,
    stderr: secret,
  }));
  const failure = await fetchScanRefs(
    { run },
    { ...binding(), refs: [branch()], timeoutMs: 20, maxOutputBytes: 128 },
  ).catch((e: Error) => e.message);
  expect(JSON.stringify(failure).includes(secret)).toBe(false);
  expect(run.mock.calls.length).toBeGreaterThan(1);
  for (const [, io] of run.mock.calls) expect(io).toMatchObject({ timeout: 20, maxBuffer: 128 });
  await use(async (w) => {
    const spy = vi.spyOn(w, 'run');
    await fetchScanRefs(w, {
      ...binding(),
      refs: [branch()],
      until: { commit: commits[1]! },
      deepenStep: 2,
      maxDepth: 5,
      timeoutMs: 2000,
      maxOutputBytes: 4096,
    });
    expect(spy.mock.calls.filter(([a]) => a.includes('fetch')).length).toBeGreaterThan(1);
    for (const [, io] of spy.mock.calls)
      expect(io).toMatchObject({ timeout: 2000, maxBuffer: 4096 });
  });
});

it('retains the workspace source checks on the fetch path and refuses credential routing overrides', async () => {
  await use(async (w) => {
    await expect(
      w.run(['rev-parse', '--git-dir'], { env: { GIT_DIR: '/redirect' } }),
    ).rejects.toThrow('environment override');
    const { writeFileNoFollow } = await import('@haive/shared/fs-safe');
    await writeFileNoFollow(
      binding().repositoryRoot,
      '.git/objects/info/alternates',
      '/redirect\n',
    );
    await expect(fetchScanRefs(w, { ...binding(), refs: [branch()] })).rejects.toThrow(
      'Scan git refused source objects/info/alternates',
    );
  });
});

it('withholds a credential even when an error formats it as an object id', async () => {
  auth.secret = randomBytes(20).toString('hex');
  auth.host = 'example.test';
  const run = vi.fn<ScanGitWorkspace['run']>(async (args) => {
    if (args.includes('merge-base'))
      return { code: 128, stdout: '', stderr: `Could not read ${auth.secret}` };
    return { code: 0, stdout: args.includes('rev-parse') ? commits[5]! : '', stderr: '' };
  });
  const error = await fetchScanRefs(
    { run },
    {
      ...binding(),
      source: 'clone',
      remoteUrl: 'https://example.test/repo',
      credentialsId: 'cred',
      refs: [branch()],
      until: { commit: commits[0]! },
    },
  ).catch((e: Error) => e.message);
  expect(typeof error).toBe('string');
  expect(JSON.stringify(error).includes(auth.secret)).toBe(false);
});

const commit = (cwd: string, message: string) => {
  git(
    cwd,
    '-c',
    'user.name=Fixture',
    '-c',
    'user.email=fixture@example.test',
    'commit',
    '--allow-empty',
    '-m',
    message,
  );
  return git(cwd, 'rev-parse', 'HEAD');
};
it('updates retained branch refs after an advance and a rewrite, and moved tags', async () => {
  await use(async (w) => {
    const options = { ...binding(), refs: [branch(), { kind: 'tag' as const, name: 'release' }] };
    await fetchScanRefs(w, options);
    const advanced = commit(binding().repositoryRoot, 'advanced');
    expect((await fetchScanRefs(w, options)).tips[0]!.sha).toBe(advanced);
    git(binding().repositoryRoot, 'reset', '--hard', commits[1]!);
    const rewritten = commit(binding().repositoryRoot, 'rewritten');
    git(binding().repositoryRoot, 'tag', '-f', 'release', rewritten);
    expect((await fetchScanRefs(w, options)).tips.map((t) => t.sha)).toEqual([
      rewritten,
      rewritten,
    ]);
  });
});
it('refuses a retained a versus a/b conflict naming both refs', async () => {
  const source = binding().repositoryRoot;
  git(source, 'branch', 'a');
  await use(async (w) => {
    await fetchScanRefs(w, { ...binding(), refs: [branch('a')] });
    git(source, 'branch', '-D', 'a');
    git(source, 'branch', 'a/b');
    await expect(fetchScanRefs(w, { ...binding(), refs: [branch('a/b')] })).rejects.toThrow(
      'Scan fetch refused conflicting refs refs/scan/heads/a/b and refs/scan/heads/a',
    );
  });
});
it.each(['GIT_OBJECT_DIRECTORY', 'GIT_CONFIG_PARAMETERS', 'GIT_ALLOW_PROTOCOL'])(
  'refuses caller environment override %s',
  async (key) => {
    await use(async (w) => {
      await expect(
        w.run(['rev-parse', '--git-dir'], {
          env: { [key]: key === 'GIT_ALLOW_PROTOCOL' ? 'ext:file' : '/redirect' },
        }),
      ).rejects.toThrow('Scan git refused environment override');
    });
  },
);
it('refuses remote guard objects instead of allowing an environment bypass', async () => {
  await use(async (w) => {
    await expect(
      w.run(['rev-parse', '--git-dir'], {
        guardedRemote: { GIT_OBJECT_DIRECTORY: '/redirect' } as unknown as boolean,
      }),
    ).rejects.toThrow('Scan git refused environment override');
  });
});
it('names main-fix rather than the existing main when a ref is missing', async () => {
  await use(async (w) => {
    await expect(
      fetchScanRefs(w, { ...binding(), refs: [branch(), branch('main-fix')] }),
    ).rejects.toThrow('Scan fetch refused missing ref main-fix');
  });
});
it('stops unrelated three-commit histories at the depth actually reached', async () => {
  const source = binding().repositoryRoot;
  git(source, 'checkout', '--orphan', 'unrelated');
  for (let i = 0; i < 3; i++) commit(source, `unrelated ${i}`);
  git(source, 'branch', '-f', 'main', commits[2]!);
  await use(async (w) => {
    const spy = vi.spyOn(w, 'run');
    await expect(
      fetchScanRefs(w, {
        ...binding(),
        refs: [branch(), branch('unrelated')],
        until: { mergeBase: [0, 1] },
        deepenStep: 2,
      }),
    ).rejects.toThrow('Scan history refused at depth 3: merge base not reachable from named refs');
    expect(spy.mock.calls.filter(([a]) => a.includes('fetch')).length).toBeLessThanOrEqual(3);
  });
});
it('surfaces cancellation before starting git and after a child returns', async () => {
  for (const before of [true, false]) {
    const controller = new AbortController();
    if (before) controller.abort();
    const run = vi.fn<ScanGitWorkspace['run']>(async () => {
      controller.abort();
      return { code: -1, stdout: '', stderr: '' };
    });
    await expect(
      fetchScanRefs(
        { run },
        {
          ...binding(),
          refs: [branch()],
          signal: controller.signal,
        },
      ),
    ).rejects.toBeInstanceOf(TaskCancelledError);
    if (before) expect(run).not.toHaveBeenCalled();
  }
});
it.each(['cat-file', 'rev-parse'])('does not treat a killed %s as absence', async (command) => {
  const run = vi.fn<ScanGitWorkspace['run']>(async (args) => ({
    code: args.includes(command) ? -1 : 0,
    stdout: args.includes('rev-parse') ? commits[5]! : '',
    stderr: '',
  }));
  await expect(
    fetchScanRefs(
      { run },
      {
        ...binding(),
        refs: [branch()],
        until: { commit: commits[0]! },
      },
    ),
  ).rejects.toThrow('Scan git gave no answer');
});
it('names a fetch timeout explicitly without probing refs', async () => {
  const run = vi.fn<ScanGitWorkspace['run']>(async (args) => ({
    code: args.includes('fetch') ? 124 : 0,
    stdout: '',
    stderr: '',
  }));
  await expect(fetchScanRefs({ run }, { ...binding(), refs: [branch()] })).rejects.toThrow(
    'Scan fetch timed out',
  );
  expect(run.mock.calls.filter(([a]) => a.includes('ls-remote'))).toHaveLength(0);
});

it.each(['advance', 'rewrite', 'tag'])(
  'refreshes a retained ref after %s independently',
  async (mode) => {
    const source = binding().repositoryRoot;
    const refs = mode === 'tag' ? [{ kind: 'tag' as const, name: 'release' }] : [branch()];
    await use(async (w) => {
      await fetchScanRefs(w, { ...binding(), refs });
      if (mode === 'rewrite') git(source, 'reset', '--hard', commits[1]!);
      const tip = commit(source, `new ${mode}`);
      if (mode === 'tag') git(source, 'tag', '-f', 'release', tip);
      expect((await fetchScanRefs(w, { ...binding(), refs })).tips[0]!.sha).toBe(tip);
    });
  },
);

// X is a short parent of both tips; the better common ancestor Y is hidden
// behind independent longer paths. Shallow merge-base can incorrectly report X.
function misleadingMergeHistory() {
  const source = binding().repositoryRoot;
  const tree = git(source, 'rev-parse', 'HEAD^{tree}');
  const node = (label: string, ...parents: string[]) =>
    git(
      source,
      '-c',
      'user.name=Fixture',
      '-c',
      'user.email=fixture@example.test',
      'commit-tree',
      tree,
      ...parents.flatMap((p) => ['-p', p]),
      '-m',
      label,
    );
  const x = commits[0]!;
  const y = node('new common Y', x);
  for (const name of ['left', 'right']) {
    let tip = y;
    for (let i = 0; i < 4; i++) tip = node(`${name} ${i}`, tip);
    git(source, 'update-ref', `refs/heads/${name}`, node(`${name} merge X`, tip, x));
  }
  expect(git(source, 'merge-base', 'left', 'right')).toBe(y);
  return y;
}
// Step 1 proves across shallow boundaries; the default step completes this short
// history at once, so that case guards only the complete-history path.
it.each([1, undefined])('proves the best merge base with deepen step %s', async (deepenStep) => {
  const y = misleadingMergeHistory();
  await use(async (w) => {
    const result = await fetchScanRefs(w, {
      ...binding(),
      refs: [branch('left'), branch('right')],
      until: { mergeBase: [0, 1] },
      deepenStep,
    });
    expect(result.base).toBe(y);
  });
});
it('refuses an unproven shallow merge base at the depth bound', async () => {
  misleadingMergeHistory();
  await use(async (w) => {
    await expect(
      fetchScanRefs(w, {
        ...binding(),
        refs: [branch('left'), branch('right')],
        until: { mergeBase: [0, 1] },
        deepenStep: 1,
        maxDepth: 2,
      }),
    ).rejects.toThrow(
      'Scan history refused at depth 2: merge base not proven across shallow history',
    );
  });
});
// A natural root hides nothing: an unrelated history merged into one side after the
// divergence must not block a complete base while another ref keeps the store shallow.
it('accepts a complete base past an unrelated root while another ref keeps the store shallow', async () => {
  const source = binding().repositoryRoot;
  const tree = git(source, 'rev-parse', 'HEAD^{tree}');
  const node = (label: string, ...parents: string[]) =>
    git(
      source,
      '-c',
      'user.name=Fixture',
      '-c',
      'user.email=fixture@example.test',
      'commit-tree',
      tree,
      ...parents.flatMap((p) => ['-p', p]),
      '-m',
      label,
    );
  const base = commits[1]!;
  const unrelated = node('unrelated root');
  git(source, 'update-ref', 'refs/heads/left', node('left merge', node('left 1', base), unrelated));
  git(source, 'update-ref', 'refs/heads/right', node('right 1', base));
  let other = commits[2]!;
  // Deeper than the two tips, so the deepen steps that complete them leave it shallow.
  for (let i = 0; i < 10; i++) other = node(`other ${i}`, other);
  git(source, 'update-ref', 'refs/heads/other', other);
  await use(async (w) => {
    await fetchScanRefs(w, { ...binding(), refs: [branch('other')] });
    const result = await fetchScanRefs(w, {
      ...binding(),
      refs: [branch('left'), branch('right')],
      until: { mergeBase: [0, 1] },
      deepenStep: 1,
    });
    expect(result.base).toBe(base);
  });
});
it('accepts a simple diverged base at the first deepen step', async () => {
  const source = binding().repositoryRoot;
  git(source, 'branch', 'left', commits[2]!);
  git(source, 'checkout', '-b', 'right', commits[1]!);
  commit(source, 'right tip');
  await use(async (w) => {
    const spy = vi.spyOn(w, 'run');
    const result = await fetchScanRefs(w, {
      ...binding(),
      refs: [branch('left'), branch('right')],
      until: { mergeBase: [0, 1] },
      deepenStep: 1,
    });
    expect(result.base).toBe(commits[1]);
    expect(result.depth).toBe(2);
    expect(spy.mock.calls.filter(([a]) => a.includes('fetch'))).toHaveLength(2);
  });
});

it('bounds shallow frontier ancestry commands before attempting proof', async () => {
  const tip = commits[5]!;
  const run = vi.fn<ScanGitWorkspace['run']>(async (args) => {
    if (args.includes('--is-shallow-repository')) return { code: 0, stdout: 'true', stderr: '' };
    if (args.includes('--max-parents=0')) {
      expect(args).toContain('--max-count=2');
      return { code: 0, stdout: `${commits[0]}\n${commits[1]}`, stderr: '' };
    }
    if (args.includes('--count')) return { code: 0, stdout: '1', stderr: '' };
    return {
      code: 0,
      stdout: args.includes('rev-parse') || args.includes('merge-base') ? tip : '',
      stderr: '',
    };
  });
  await expect(
    fetchScanRefs(
      { run },
      {
        ...binding(),
        refs: [branch(), branch('side')],
        until: { mergeBase: [0, 1] },
        maxDepth: 1,
        maxMergeBaseChecks: 1,
      },
    ),
  ).rejects.toThrow('Scan history refused at depth 1');
  expect(run.mock.calls.filter(([a]) => a.includes('--is-ancestor'))).toHaveLength(0);
});
it('fetches a tag named HEAD but refuses a branch named HEAD before git', async () => {
  // Newer git refuses `git tag HEAD`; a source can still hold the ref.
  git(binding().repositoryRoot, 'update-ref', 'refs/tags/HEAD', commits[2]!);
  await use(async (w) => {
    const spy = vi.spyOn(w, 'run');
    const result = await fetchScanRefs(w, { ...binding(), refs: [{ kind: 'tag', name: 'HEAD' }] });
    expect(result.tips[0]!.sha).toBe(commits[2]);
    expect(spy.mock.calls.find(([a]) => a.includes('fetch'))![0]).toContain(
      '+refs/tags/HEAD:refs/scan/tags/HEAD',
    );
  });
  const run = vi.fn();
  await expect(fetchScanRefs({ run }, { ...binding(), refs: [branch('HEAD')] })).rejects.toThrow(
    'invalid ref name',
  );
  expect(run).not.toHaveBeenCalled();
});

it.each(['-x', 'a:b', 'a..b', 'a.lock', 'a/.b', 'a b', 'a@{b', 'a\\b', 'a//b', '', 'a\n'])(
  'refuses invalid tag %s before git',
  async (name) => {
    const run = vi.fn();
    await expect(
      fetchScanRefs({ run }, { ...binding(), refs: [{ kind: 'tag', name }] }),
    ).rejects.toThrow('invalid ref name');
    expect(run).not.toHaveBeenCalled();
  },
);

// R4 controls use the same real-Git source and task scratch fixtures as R3.
it('R4 resolves moving source tips, refuses missing names and bounds listings', async () => {
  const { listSourceRefs, resolveSourceTip } = await import('../src/repo/scan-git-ancestry.js');
  await use(async (w) => {
    expect((await resolveSourceTip(w, binding(), 'main')).oid).toBe(commits[5]);
    const advanced = commit(binding().repositoryRoot, 'source moved');
    expect((await resolveSourceTip(w, binding(), 'main')).oid).toBe(advanced);
    await expect(resolveSourceTip(w, binding(), 'absent')).rejects.toThrow('absent');
    await expect(listSourceRefs(w, { ...binding(), maxEntries: 1 })).rejects.toThrow('entry');
    await expect(listSourceRefs(w, { ...binding(), maxOutputBytes: 16 })).rejects.toThrow(
      'Scan source listing failed or exceeded its time/byte bound',
    );
    const { refs } = await listSourceRefs(w, binding());
    expect(refs.some((r) => r.kind === 'tag' && r.name === 'release')).toBe(true);
    expect(refs.some((r) => r.kind === 'branch' && r.name === 'main' && r.oid === advanced)).toBe(
      true,
    );
  });
});
it('R4 resolves a branch exactly when another ref name ends in it', async () => {
  const { resolveSourceTip } = await import('../src/repo/scan-git-ancestry.js');
  // ls-remote selectors are patterns matched at slash boundaries in every namespace, so
  // refs/heads/main also selects refs/heads/refs/heads/main and refs/original/refs/heads/main.
  git(binding().repositoryRoot, 'update-ref', 'refs/heads/refs/heads/main', commits[1]!);
  git(binding().repositoryRoot, 'update-ref', 'refs/original/refs/heads/main', commits[2]!);
  await use(async (w) => {
    expect((await resolveSourceTip(w, binding(), 'main')).oid).toBe(commits[5]);
  });
});
it('R4 refuses an annotated tag object where a commit is required', async () => {
  const { isAncestor } = await import('../src/repo/scan-git-ancestry.js');
  const tag = git(binding().repositoryRoot, 'rev-parse', 'release');
  expect(tag).not.toBe(commits[2]);
  await use(async (w) => {
    const options = { ...binding(), refs: [branch()] };
    await expect(isAncestor(w, options, tag, commits[5]!)).rejects.toThrow(
      `non-commit object ${tag}`,
    );
    await expect(isAncestor(w, options, commits[0]!, tag)).rejects.toThrow(
      `non-commit object ${tag}`,
    );
    await expect(
      fetchScanRefs(w, {
        ...binding(),
        refs: [branch(), { kind: 'tag', name: 'release' }],
        until: { commit: tag },
      }),
    ).rejects.toThrow(`non-commit object ${tag}`);
  });
});
it('R4 ancestry deepens a false shallow answer into yes and refuses at the bound', async () => {
  const { isAncestor } = await import('../src/repo/scan-git-ancestry.js');
  await use(async (w) => {
    const options = { ...binding(), refs: [branch()], deepenStep: 2 };
    await expect(
      isAncestor(w, { ...options, maxDepth: 3 }, commits[0]!, commits[5]!),
    ).rejects.toThrow('not proven across shallow history');
    expect(await isAncestor(w, options, commits[0]!, commits[5]!)).toMatchObject({
      ancestor: commits[0],
      descendant: commits[5],
      isAncestor: true,
    });
    expect(await isAncestor(w, options, commits[5]!, commits[0]!)).toMatchObject({
      isAncestor: false,
    });
    await expect(isAncestor(w, options, 'f'.repeat(40), commits[5]!)).rejects.toThrow(
      'f'.repeat(40),
    );
  });
});
it('R4 concurrent ancestry calls share the held task section', async () => {
  const { isAncestor } = await import('../src/repo/scan-git-ancestry.js');
  const events: string[] = [];
  let release!: () => void;
  let entered!: () => void;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  const started = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const first = use(async (w) => {
    events.push('first entered');
    entered();
    await held;
    const result = await isAncestor(
      w,
      { ...binding(), refs: [branch()] },
      commits[0]!,
      commits[5]!,
    );
    events.push('first done');
    return result;
  });
  await started;
  const second = use(async (w) => {
    events.push('second entered');
    const result = await isAncestor(
      w,
      { ...binding(), refs: [branch()] },
      commits[5]!,
      commits[0]!,
    );
    events.push('second done');
    return result;
  });
  release();
  const calls = await Promise.all([first, second]);
  expect(events).toEqual(['first entered', 'first done', 'second entered', 'second done']);
  expect(calls.map((r) => r.isAncestor)).toEqual([true, false]);
});

it('R4 validates immutable operands and source branch names before any Git command', async () => {
  const { isAncestor, resolveSourceTip, SCAN_SOURCE_REF_LIMIT } =
    await import('../src/repo/scan-git-ancestry.js');
  expect(SCAN_SOURCE_REF_LIMIT).toBe(4096);
  const run = vi.fn();
  await expect(resolveSourceTip({ run }, binding(), '--bad')).rejects.toThrow('ref');
  await expect(
    isAncestor({ run }, { ...binding(), refs: [branch()] }, '--bad', commits[5]!),
  ).rejects.toThrow('SHA');
  expect(run).not.toHaveBeenCalled();
});

it.each(['native', 'ancestry', 'commit', 'frontier'] as const)(
  'R4 borrowed shallow moved tip deepens (%s)',
  async (mode) => {
    const { isAncestor } = await import('../src/repo/scan-git-ancestry.js');
    const borrowed = path.join(root, 'borrowed');
    git(root, 'clone', '--depth=1', `file://${binding().localPath}`, borrowed);
    const tip = commit(binding().localPath, 'moved after clone');
    const options = { ...binding(), repositoryRoot: borrowed, refs: [branch()], deepenStep: 2 };
    await workspace.withScanGitWorkspace(
      { userId: 'owner', taskId, repositoryRoot: borrowed },
      async (w) => {
        const run = w.run.bind(w);
        // Host git 2.43 answers 1 for the missing borrowed parent; git >=2.45 answers 128.
        // Mock each failed-walk path independently of that Git version difference.
        let failed = false;
        let frontierAnswer = false;
        vi.spyOn(w, 'run').mockImplementation(async (args, io) => {
          if (mode === 'frontier' && !frontierAnswer && args.includes('--is-ancestor')) {
            frontierAnswer = true;
            return { code: 1, stdout: '', stderr: '' };
          }
          if (
            !failed &&
            ((mode === 'frontier' && args[0] === 'rev-list' && args.includes('--max-parents=0')) ||
              (mode !== 'frontier' && mode !== 'native' && args.includes('--is-ancestor')))
          ) {
            failed = true;
            return { code: 128, stdout: '', stderr: `unavailable ${commits[4]}` };
          }
          return run(args, io);
        });
        if (mode === 'commit') {
          expect(
            await fetchScanRefs(w, { ...options, until: { commit: commits[5]! } }),
          ).toMatchObject({ depth: 3 });
        } else {
          expect(await isAncestor(w, options, commits[5]!, tip)).toMatchObject({
            isAncestor: true,
            depth: 3,
          });
        }
        expect(failed).toBe(mode !== 'native');
      },
    );
  },
);

it('R4 skips rejected source refs and counts them', async () => {
  const { listSourceRefs } = await import('../src/repo/scan-git-ancestry.js');
  git(binding().localPath, 'update-ref', 'refs/heads/HEAD', commits[5]!);
  await use(async (w) => {
    const result = await listSourceRefs(w, binding());
    expect(result).toMatchObject({ skipped: 1 });
    expect(result.refs.some((r) => r.name === 'main')).toBe(true);
    expect(result.refs.some((r) => r.kind === 'branch' && r.name === 'HEAD')).toBe(false);
  });
});

it('R4 proves no over diverged non-trivial history', async () => {
  const { isAncestor } = await import('../src/repo/scan-git-ancestry.js');
  const side = git(binding().localPath, 'rev-parse', 'side');
  await use(async (w) => {
    const result = await isAncestor(
      w,
      { ...binding(), refs: [branch(), branch('side')], deepenStep: 2 },
      commits[4]!,
      side,
    );
    expect(result.isAncestor).toBe(false);
    expect(result.depth).toBeGreaterThan(1);
  });
});
it('R4 accepts negative ancestry in a non-shallow store', async () => {
  const { isAncestor } = await import('../src/repo/scan-git-ancestry.js');
  const run = vi.fn<ScanGitWorkspace['run']>(async (args) => ({
    code: args.includes('--is-ancestor') ? 1 : 0,
    stdout: args.includes('--is-shallow-repository')
      ? 'false'
      : args[0] === 'cat-file' && args[1] === '-t'
        ? 'commit'
        : args[0] === 'rev-parse'
          ? commits[5]!
          : '',
    stderr: '',
  }));
  expect(
    await isAncestor({ run }, { ...binding(), refs: [branch()] }, commits[5]!, commits[3]!),
  ).toMatchObject({ isAncestor: false });
  expect(run.mock.calls.some(([args]) => args.includes('--max-parents=0'))).toBe(false);
});
it('R4 refuses ancestry beyond its bounded frontier', async () => {
  expect(SCAN_FETCH_MERGE_BASE_CHECK_LIMIT).toBe(64);
  const { isAncestor } = await import('../src/repo/scan-git-ancestry.js');
  const run = vi.fn<ScanGitWorkspace['run']>(async (args) => {
    if (args.includes('--is-shallow-repository')) return { code: 0, stdout: 'true', stderr: '' };
    if (args.includes('--max-parents=0')) {
      expect(args).toContain('--max-count=3');
      return { code: 0, stdout: commits.slice(0, 3).join('\n'), stderr: '' };
    }
    if (args.includes('--count')) return { code: 0, stdout: '1', stderr: '' };
    return {
      code: args.includes('--is-ancestor') ? 1 : 0,
      stdout:
        args[0] === 'cat-file' && args[1] === '-t'
          ? 'commit'
          : args[0] === 'rev-parse'
            ? commits[5]!
            : '',
      stderr: '',
    };
  });
  await expect(
    isAncestor(
      { run },
      { ...binding(), refs: [branch()], maxDepth: 1, maxMergeBaseChecks: 2 },
      commits[4]!,
      commits[5]!,
    ),
  ).rejects.toThrow('Scan ancestry refused at depth 1: not proven across shallow history');
  expect(
    run.mock.calls.filter(([args]) => args[0] === 'cat-file' && args[1] === 'commit'),
  ).toHaveLength(2);
});

it.each(['ancestry', 'commit'] as const)(
  'R4 failed %s walks refuse only at the depth bound with the object',
  async (mode) => {
    const { isAncestor } = await import('../src/repo/scan-git-ancestry.js');
    await use(async (w) => {
      const run = w.run.bind(w);
      const spy = vi.spyOn(w, 'run').mockImplementation(async (args, io) => {
        if (args.includes('--is-ancestor'))
          return { code: 128, stdout: '', stderr: `object ${commits[4]}` };
        return run(args, io);
      });
      const options = { ...binding(), refs: [branch()], maxDepth: 3, deepenStep: 2 };
      await expect(
        mode === 'ancestry'
          ? isAncestor(w, options, commits[5]!, commits[5]!)
          : fetchScanRefs(w, { ...options, until: { commit: commits[5]! } }),
      ).rejects.toThrow(
        `Scan history refused missing object ${commits[4]} at depth 3: not proven across shallow history`,
      );
      expect(spy.mock.calls.filter(([args]) => args.includes('fetch'))).toHaveLength(2);
    });
  },
);

// Runner-seam controls: independent of Git's missing-parent exit-code changes.
it('R4 absent commit in complete history retains the named-ref refusal', async () => {
  const run = vi.fn<ScanGitWorkspace['run']>(async (args) => ({
    code: args.includes('cat-file') ? 1 : 0,
    stdout: args.includes('--is-shallow-repository')
      ? 'false'
      : args.includes('--count')
        ? '6'
        : args[0] === 'cat-file' && args[1] === '-t'
          ? 'commit'
          : args[0] === 'rev-parse'
            ? commits[5]!
            : '',
    stderr: '',
  }));
  await expect(
    fetchScanRefs(
      { run },
      {
        ...binding(),
        refs: [branch()],
        until: { commit: 'f'.repeat(40) },
      },
    ),
  ).rejects.toThrow('base not reachable from named refs; bare SHA fetch is unsupported');
});
it.each(['bound', 'no progress'] as const)(
  'R4 clears a recovered missing object before refusing at %s',
  async (stop) => {
    let fetches = 0;
    const run = vi.fn<ScanGitWorkspace['run']>(async (args) => {
      if (args.includes('fetch')) fetches++;
      if (args.includes('--is-ancestor'))
        return {
          code: fetches === 1 ? 128 : 1,
          stdout: '',
          stderr: fetches === 1 ? `unavailable ${commits[4]}` : '',
        };
      return {
        code: 0,
        stdout: args.includes('--is-shallow-repository')
          ? 'true'
          : args.includes('--count')
            ? String(stop === 'bound' ? fetches * 2 - 1 : 1)
            : args.includes('--max-parents=0')
              ? commits[3]!
              : args[0] === 'cat-file' && args[1] === 'commit'
                ? `parent ${commits[2]}\n\nroot`
                : args[0] === 'cat-file' && args[1] === '-t'
                  ? 'commit'
                  : args[0] === 'rev-parse'
                    ? commits[5]!
                    : '',
        stderr: '',
      };
    });
    await expect(
      fetchScanRefs(
        { run },
        {
          ...binding(),
          refs: [branch()],
          maxDepth: 3,
          deepenStep: 2,
          until: { ancestry: [commits[4]!, commits[5]!] },
        },
      ),
    ).rejects.toThrow(
      `Scan ancestry refused at depth ${stop === 'bound' ? 3 : 1}: not proven across shallow history`,
    );
    expect(fetches).toBe(2);
  },
);

it.each(['deepen', 'bound'] as const)(
  'R4 failed shallow merge-base frontier follows bounded %s',
  async (stop) => {
    let fetches = 0;
    const run = vi.fn<ScanGitWorkspace['run']>(async (args) => {
      if (args.includes('fetch')) fetches++;
      if (args.includes('--max-parents=0'))
        return {
          code: 128,
          stdout: '',
          stderr: `unavailable ${commits[4]}`,
        };
      return {
        code: 0,
        stdout: args.includes('--is-shallow-repository')
          ? fetches === 1
            ? 'true'
            : 'false'
          : args.includes('--count')
            ? String(fetches * 2 - 1)
            : args[0] === 'merge-base'
              ? commits[1]!
              : args[0] === 'cat-file' && args[1] === '-t'
                ? 'commit'
                : args[0] === 'rev-parse'
                  ? commits[5]!
                  : '',
        stderr: '',
      };
    });
    const result = fetchScanRefs(
      { run },
      {
        ...binding(),
        refs: [branch(), branch('side')],
        until: { mergeBase: [0, 1] },
        deepenStep: 2,
        maxDepth: stop === 'bound' ? 1 : 3,
      },
    );
    if (stop === 'bound') {
      await expect(result).rejects.toThrow(
        `Scan history refused missing object ${commits[4]} at depth 1: not proven across shallow history`,
      );
      expect(fetches).toBe(1);
    } else {
      await expect(result).resolves.toMatchObject({ base: commits[1], depth: 3 });
      expect(fetches).toBe(2);
    }
  },
);

it('R4 reports initial and deepened depths from fetchScanRefs', async () => {
  let fetches = 0;
  const depths: [number, number][] = [];
  const run = vi.fn<ScanGitWorkspace['run']>(async (args) => {
    if (args.includes('fetch')) fetches++;
    return {
      code: args.includes('--is-ancestor') && fetches === 1 ? 1 : 0,
      stdout: args.includes('--is-shallow-repository')
        ? 'true'
        : args.includes('--count')
          ? String(fetches * 2 - 1)
          : args[0] === 'cat-file' && args[1] === '-t'
            ? 'commit'
            : args[0] === 'rev-parse'
              ? commits[5]!
              : '',
      stderr: '',
    };
  });
  await expect(
    fetchScanRefs(
      { run },
      {
        ...binding(),
        refs: [branch()],
        until: { commit: commits[4]! },
        deepenStep: 2,
        maxDepth: 3,
        onDepth: (depth) => depths.push([depth, fetches]),
      },
    ),
  ).resolves.toMatchObject({ depth: 3 });
  expect(depths).toEqual([
    [1, 1],
    [3, 2],
  ]);
});
it.each(['fetch', 'merge-base'])(
  'R4 runner exit 124 from %s becomes ScanGitTimeoutError',
  async (command) => {
    const run = vi.fn<ScanGitWorkspace['run']>(async (args) => ({
      code: args.includes(command) ? 124 : 0,
      stdout:
        args[0] === 'cat-file' && args[1] === '-t'
          ? 'commit'
          : args[0] === 'rev-parse'
            ? commits[5]!
            : '',
      stderr: '',
    }));
    await expect(
      fetchScanRefs(
        { run },
        {
          ...binding(),
          refs: [branch()],
          until: { commit: commits[4]! },
        },
      ),
    ).rejects.toBeInstanceOf(ScanGitTimeoutError);
    expect(run.mock.calls.some(([args]) => args.includes('ls-remote'))).toBe(false);
  },
);

it('R5b pins both fork tips and their base in one bounded fetch sequence', async () => {
  const { resolveMergeBase } = await import('../src/repo/scan-git-ancestry.js');
  const side = git(binding().localPath, 'rev-parse', 'side');
  await use(async (w) => {
    const spy = vi.spyOn(w, 'run');
    const options = { ...binding(), refs: [branch(), branch('side')], deepenStep: 2 };
    expect(await resolveMergeBase(w, options)).toEqual({
      tips: [
        { ...branch(), oid: commits[5], commit: commits[5] },
        { ...branch('side'), oid: side, commit: side },
      ],
      base: commits[1],
      depth: 5,
    });
    const fetches = spy.mock.calls.map(([args]) => args).filter((args) => args.includes('fetch'));
    expect(fetches.map((args) => args[args.indexOf('fetch') + 1])).toEqual([
      '--depth=1',
      '--deepen=2',
      '--deepen=2',
    ]);
    for (const args of fetches)
      expect(args.slice(-2)).toEqual([
        '+refs/heads/main:refs/scan/heads/main',
        '+refs/heads/side:refs/scan/heads/side',
      ]);
  });
});

it('R5b pins a SHA and a branch in one named fetch sequence', async () => {
  const { resolveMergeBase } = await import('../src/repo/scan-git-ancestry.js');
  const side = git(binding().localPath, 'rev-parse', 'side');
  const sha = commits[3]!;
  await use(async (w) => {
    const spy = vi.spyOn(w, 'run');
    const options = { ...binding(), refs: [branch(), branch('side')], deepenStep: 2 };
    expect(await resolveMergeBase(w, options, [sha, branch('side')])).toEqual({
      tips: [
        { kind: 'sha', oid: sha, commit: sha },
        { ...branch('side'), oid: side, commit: side },
      ],
      base: commits[1],
      depth: 5,
    });
    const fetches = spy.mock.calls.map(([args]) => args).filter((args) => args.includes('fetch'));
    expect(fetches.map((args) => args[args.indexOf('fetch') + 1])).toEqual([
      '--depth=1',
      '--deepen=2',
      '--deepen=2',
    ]);
    for (const args of fetches)
      expect(args.slice(args.indexOf('--end-of-options') + 2)).toEqual([
        '+refs/heads/main:refs/scan/heads/main',
        '+refs/heads/side:refs/scan/heads/side',
      ]);
  });
});

it('R5b proves both SHA operands even when the borrowed store already has their base', async () => {
  const { resolveMergeBase } = await import('../src/repo/scan-git-ancestry.js');
  const options = { ...binding(), refs: [branch()], deepenStep: 1 };
  const pair = [commits[4]!, commits[3]!] as const;
  await use(async (w) => {
    expect(await resolveMergeBase(w, options, pair)).toEqual({
      tips: pair.map((oid) => ({ kind: 'sha', oid, commit: oid })),
      base: pair[1],
      depth: 3,
    });
    const side = git(binding().localPath, 'rev-parse', 'side');
    await expect(resolveMergeBase(w, options, [pair[0], side])).rejects.toThrow(
      `commit ${side} not reachable from named refs`,
    );
  });
});

it('R5b rejects abbreviated merge operands before Git', async () => {
  const { resolveMergeBase } = await import('../src/repo/scan-git-ancestry.js');
  const run = vi.fn();
  await expect(
    resolveMergeBase({ run }, { ...binding(), refs: [branch()] }, [
      branch(),
      commits[2]!.slice(0, 8),
    ]),
  ).rejects.toThrow('invalid commit SHA');
  expect(run).not.toHaveBeenCalled();
});

it('R5b selects Git’s single merge base for a criss-cross and peels tag tips', async () => {
  const { resolveMergeBase } = await import('../src/repo/scan-git-ancestry.js');
  const source = binding().localPath;
  const merge = (a: string, b: string) =>
    git(
      source,
      '-c',
      'user.name=Fixture',
      '-c',
      'user.email=fixture@example.test',
      'commit-tree',
      'HEAD^{tree}',
      '-p',
      a,
      '-p',
      b,
      '-m',
      'merge',
    );
  const left = merge('main', 'side');
  const right = merge('side', 'main');
  git(source, 'branch', 'left', left);
  git(
    source,
    '-c',
    'user.name=Fixture',
    '-c',
    'user.email=fixture@example.test',
    'tag',
    '-a',
    'right',
    right,
    '-m',
    'right',
  );
  expect(git(source, 'merge-base', '--all', left, right).split('\n')).toHaveLength(2);
  const tag = { kind: 'tag' as const, name: 'right' };
  const result = await use((w) =>
    resolveMergeBase(w, { ...binding(), refs: [branch('left'), tag] }),
  );
  expect(result.base).toBe(git(source, 'merge-base', left, right));
  expect(result.tips[1]).toEqual({ ...tag, oid: git(source, 'rev-parse', 'right'), commit: right });
});

it('R5b distinguishes an unreached fork from a misleading shallow base', async () => {
  const { resolveMergeBase } = await import('../src/repo/scan-git-ancestry.js');
  misleadingMergeHistory();
  await use(async (w) => {
    const options = { ...binding(), maxDepth: 2 };
    await expect(
      resolveMergeBase(w, { ...options, refs: [branch(), branch('side')] }),
    ).rejects.toThrow('depth 2: merge base not reachable');
    await expect(
      resolveMergeBase(w, { ...options, refs: [branch('left'), branch('right')] }),
    ).rejects.toThrow('depth 2: merge base not proven across shallow history');
  });
});

it('R5b names an unreadable shallow frontier object without leaking Git output', async () => {
  misleadingMergeHistory();
  await use(async (w) => {
    const run = w.run.bind(w);
    let missing: string | undefined;
    vi.spyOn(w, 'run').mockImplementation((args, io) => {
      if (args[0] === 'cat-file' && args[1] === 'commit') {
        missing = args.at(-1);
        return Promise.resolve({ code: 128, stdout: '', stderr: 'private' });
      }
      return run(args, io);
    });
    const result = await fetchScanRefs(w, {
      ...binding(),
      refs: [branch('left'), branch('right')],
      until: { mergeBase: [0, 1] },
      maxDepth: 2,
    }).catch((e: Error) => e.message);
    expect(missing).toMatch(/^[a-f0-9]{40}$/);
    expect(result).toBe(
      `Scan history refused missing object ${missing} at depth 2: not proven across shallow history`,
    );
  });
});

it('R5b refuses an exit-one diagnostic without an oid in complete history', async () => {
  const { isAncestor } = await import('../src/repo/scan-git-ancestry.js');
  const run = vi.fn<ScanGitWorkspace['run']>(async (args) => {
    if (args.includes('--is-ancestor')) return { code: 1, stdout: '', stderr: 'private' };
    const stdout = args.includes('--is-shallow-repository')
      ? 'false'
      : args[0] === 'rev-parse'
        ? commits[5]!
        : args.includes('-t')
          ? 'commit'
          : '';
    return { code: 0, stdout, stderr: '' };
  });
  await expect(
    isAncestor({ run }, { ...binding(), refs: [branch()] }, commits[3]!, commits[5]!),
  ).rejects.toThrow(/^Scan history refused incomplete walk at depth 1$/);
});

it.each([true, false])(
  'R5b treats exit one naming a missing parent as a failed ancestry walk (shallow %s)',
  async (shallow) => {
    const { isAncestor } = await import('../src/repo/scan-git-ancestry.js');
    const missing = commits[4]!;
    let fetches = 0;
    const run = vi.fn<ScanGitWorkspace['run']>(async (args) => {
      if (args.includes('fetch')) fetches++;
      if (args.includes('--is-ancestor') && fetches === 1)
        return { code: 1, stdout: '', stderr: `private ${missing}` };
      const stdout = args.includes('--is-shallow-repository')
        ? String(shallow)
        : args.includes('--count')
          ? String(fetches)
          : args[0] === 'rev-parse'
            ? commits[5]!
            : args.includes('-t')
              ? 'commit'
              : args.includes('--max-parents=0')
                ? commits[0]!
                : '';
      return { code: 0, stdout, stderr: '' };
    });
    const result = isAncestor(
      { run },
      { ...binding(), refs: [branch()], maxDepth: 2 },
      commits[3]!,
      commits[5]!,
    );
    if (shallow) await expect(result).resolves.toMatchObject({ isAncestor: true, depth: 2 });
    else
      await expect(result).rejects.toThrow(
        `Scan history refused missing object ${missing} at depth 1`,
      );
    expect(fetches).toBe(shallow ? 2 : 1);
  },
);

it.each(['branch', 'tag'] as const)(
  'R5b refuses a moved %s between deepen rounds',
  async (kind) => {
    const { resolveMergeBase } = await import('../src/repo/scan-git-ancestry.js');
    let fetches = 0;
    const run = vi.fn<ScanGitWorkspace['run']>(async (args) => {
      if (args.includes('fetch')) fetches++;
      if (args[0] === 'merge-base') return { code: 1, stdout: '', stderr: '' };
      const revision = args.at(-1)!;
      const stdout = args.includes('--is-shallow-repository')
        ? 'true'
        : args.includes('--count')
          ? '1'
          : args[0] !== 'rev-parse'
            ? ''
            : revision === 'refs/scan/heads/main^{commit}'
              ? commits[5]!
              : kind === 'tag' && revision.endsWith('^{commit}')
                ? commits[2]!
                : commits[fetches]!;
      return { code: 0, stdout, stderr: '' };
    });
    await expect(
      resolveMergeBase(
        { run },
        { ...binding(), refs: [branch(), { kind, name: 'moving' }], maxDepth: 2 },
      ),
    ).rejects.toThrow('named ref moved at depth 2');
  },
);

it('R5b refuses a missing merge-base object even when Git exits one', async () => {
  const missing = commits[3]!;
  const run = vi.fn<ScanGitWorkspace['run']>(async (args) => {
    if (args[0] === 'merge-base')
      return { code: 1, stdout: '', stderr: `error: Could not read ${missing}` };
    const stdout = args.includes('--is-shallow-repository')
      ? 'true'
      : args.includes('--count')
        ? '1'
        : args[0] === 'rev-parse'
          ? commits[5]!
          : '';
    return { code: 0, stdout, stderr: '' };
  });
  await expect(
    fetchScanRefs(
      { run },
      { ...binding(), refs: [branch(), branch('side')], until: { mergeBase: [0, 1] }, maxDepth: 1 },
    ),
  ).rejects.toThrow(`missing object ${missing} at depth 1`);
});

it.each([2, 3])(
  'R5b deepens through a named ref for a missing first parent with depth bound %i',
  async (maxDepth) => {
    const { readFirstParent } = await import('../src/repo/scan-git-ancestry.js');
    const borrowed = path.join(root, 'borrowed');
    git(root, 'clone', '--depth=1', `file://${binding().localPath}`, borrowed);
    const target = commits[4]!;
    const parent = commits[3]!;
    const options = { ...binding(), repositoryRoot: borrowed, refs: [branch()], deepenStep: 1 };
    await workspace.withScanGitWorkspace(
      { userId: 'owner', taskId, repositoryRoot: borrowed },
      async (w) => {
        const spy = vi.spyOn(w, 'run');
        const result = readFirstParent(w, { ...options, maxDepth }, target);
        if (maxDepth === 2) {
          await expect(result).rejects.toThrow(`missing object ${parent} at depth 2`);
          return;
        }
        expect(await result).toEqual({
          commit: target,
          parent,
          merge: false,
          root: false,
          depth: 3,
        });
        expect((await w.run(['cat-file', '-t', parent])).stdout.trim()).toBe('commit');
        for (const [args] of spy.mock.calls.filter(([a]) => a.includes('fetch'))) {
          expect(args.slice(args.indexOf('--end-of-options') + 2)).toEqual([
            '+refs/heads/main:refs/scan/heads/main',
          ]);
          expect(args).not.toContain('--unshallow');
        }
      },
    );
  },
);

it('R5b keeps the first merge parent and ignores parent-looking message lines on a root', async () => {
  const { readFirstParent } = await import('../src/repo/scan-git-ancestry.js');
  const source = binding().localPath;
  const node = (...args: string[]) =>
    git(
      source,
      '-c',
      'user.name=Fixture',
      '-c',
      'user.email=fixture@example.test',
      'commit-tree',
      'HEAD^{tree}',
      '-m',
      `parent ${commits[3]}`,
      ...args,
    );
  const first = node();
  const merge = node('-p', first, '-p', 'main');
  git(source, 'branch', 'merged', merge);
  await use(async (w) => {
    const options = { ...binding(), refs: [branch('merged')], deepenStep: 1 };
    expect(await readFirstParent(w, options, merge)).toMatchObject({
      commit: merge,
      parent: first,
      merge: true,
      root: false,
    });
    expect(await readFirstParent(w, options, first)).toMatchObject({
      commit: first,
      parent: null,
      merge: false,
      root: true,
    });
  });
});

it('R5b refuses an unreachable borrowed commit and invalid typed SHAs', async () => {
  const { readFirstParent } = await import('../src/repo/scan-git-ancestry.js');
  const options = { ...binding(), refs: [branch()] };
  const run = vi.fn();
  await expect(readFirstParent({ run }, options, '--bad')).rejects.toThrow('SHA');
  expect(run).not.toHaveBeenCalled();
  const side = git(binding().localPath, 'rev-parse', 'side');
  await expect(use((w) => readFirstParent(w, options, side))).rejects.toThrow(
    `commit ${side} not reachable from named refs`,
  );
  await expect(
    use((w) => readFirstParent(w, { ...options, maxDepth: 1 }, commits[3]!)),
  ).rejects.toThrow(`depth 1: commit ${commits[3]} reachability not proven across shallow history`);
});

it('R5b preserves direct tag oids and peels commits from a single depth-one fetch per ref', async () => {
  const { resolveSourceRef } = await import('../src/repo/scan-git-ancestry.js');
  const source = binding().localPath;
  const tag = (name: string) => ({ kind: 'tag' as const, name });
  git(source, 'tag', 'light', commits[2]!);
  const oid = git(source, 'rev-parse', 'release');
  expect(oid).not.toBe(commits[2]);
  await use(async (w) => {
    const spy = vi.spyOn(w, 'run');
    expect(await resolveSourceRef(w, binding(), tag('release'))).toEqual({
      ...tag('release'),
      oid,
      commit: commits[2],
    });
    expect(await resolveSourceRef(w, binding(), tag('light'))).toEqual({
      ...tag('light'),
      oid: commits[2],
      commit: commits[2],
    });
    expect(await resolveSourceRef(w, binding(), branch('+topic'))).toEqual({
      ...branch('+topic'),
      oid: commits[3],
      commit: commits[3],
    });
    const fetches = spy.mock.calls.filter(([args]) => args.includes('fetch'));
    expect(fetches).toHaveLength(3);
    for (const [args] of fetches) expect(args).toContain('--depth=1');
    expect(spy.mock.calls.some(([args]) => args.includes('ls-remote'))).toBe(false);
  });
});

it('R5b refuses option-shaped names before Git and tree and blob tags at commit peeling', async () => {
  const { resolveSourceRef } = await import('../src/repo/scan-git-ancestry.js');
  const run = vi.fn();
  await expect(resolveSourceRef({ run }, binding(), branch('--bad'))).rejects.toThrow('ref');
  expect(run).not.toHaveBeenCalled();
  const source = binding().localPath;
  git(source, 'tag', 'blob', git(source, 'hash-object', '-w', '.git/HEAD'));
  await use(async (w) => {
    const spy = vi.spyOn(w, 'run');
    for (const name of ['tree', 'blob']) {
      await expect(resolveSourceRef(w, binding(), { kind: 'tag', name })).rejects.toThrow(
        'not a commit',
      );
    }
    const revisions = spy.mock.calls
      .filter(([args]) => args.includes('--verify'))
      .map(([args]) => args.at(-1));
    expect(revisions).toEqual(
      ['tree', 'blob'].flatMap((name) => [
        `refs/scan/tags/${name}`,
        `${git(source, 'rev-parse', name)}^{commit}`,
      ]),
    );
  });
});

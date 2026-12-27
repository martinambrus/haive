import { lstatNoFollow, readFileNoFollow } from '@haive/shared/fs-safe';
import { DrizzleQueryError } from 'drizzle-orm/errors';
import { logger } from '@haive/shared/logger';
import { runTool } from '../src/repo/tool-spawn.js';
import type { Database } from '@haive/database';
import { withTaskScratchWorkspace } from '../src/repo/scratch-workspace.js';
import { computeSecretMasks } from '../src/queues/cli-exec/secret-mask.js';
import { randomBytes, randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import {
  mkdtemp,
  mkdir,
  readFile,
  readdir,
  writeFile,
  rm,
  symlink,
  chmod,
  stat,
  cp,
  chown,
  lstat,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { PassThrough } from 'node:stream';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  CommittedSnapshotError,
  issueCommittedSnapshot,
  exportReplayTree,
  REPLAY_LIMITS,
  resolveCommittedSnapshots,
  resolveTaskCommittedSnapshots,
  shownPath,
  SNAPSHOT_LIMITS,
} from '../src/repo/committed-snapshot.js';

vi.mock('../src/repo/tool-spawn.js', async (original) => ({
  ...(await original<object>()),
  runTool: vi.fn((await original<typeof import('../src/repo/tool-spawn.js')>()).runTool),
}));

vi.mock('@haive/shared/fs-safe', async (original) => ({
  ...(await original<object>()),
  lstatNoFollow: vi.fn((await original<typeof import('@haive/shared/fs-safe')>()).lstatNoFollow),
  readFileNoFollow: vi.fn(
    (await original<typeof import('@haive/shared/fs-safe')>()).readFileNoFollow,
  ),
}));

let root: string;
let repo: string;
let commitOid: string;
const scope = { userId: randomUUID(), repositoryId: randomUUID(), taskId: randomUUID() };
const secret = randomBytes(24).toString('hex');
const binary = Buffer.concat([Buffer.from([0, 255]), randomBytes(12)]);
const git = (...args: string[]) =>
  execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8' }).trim();
const options = () => ({ storageRoot: root, repositoryRoot: repo, scope });
const failureOf = (work: Promise<unknown>) =>
  work.then(
    () => {
      throw new Error('Expected a snapshot failure');
    },
    (error) => error as Error & { refusal?: unknown },
  );
/** Raw objects, since git's index refuses the names and modes these tests need. */
function rawObject(dir: string, type: 'tree' | 'commit', input: Buffer | string): string {
  return execFileSync(
    'git',
    ['-C', dir, 'hash-object', '-t', type, '--literally', '-w', '--stdin'],
    { input, encoding: 'utf8' },
  ).trim();
}
const rawTree = (dir: string, items: { mode: string; name: string; oid: string }[]) =>
  rawObject(
    dir,
    'tree',
    Buffer.concat(
      items.map((i) =>
        Buffer.concat([Buffer.from(`${i.mode} ${i.name}\0`), Buffer.from(i.oid, 'hex')]),
      ),
    ),
  );
const rawCommit = (dir: string, treeOid: string) =>
  rawObject(
    dir,
    'commit',
    `tree ${treeOid}\nauthor Test <test@example.invalid> 1 +0000\ncommitter Test <test@example.invalid> 1 +0000\n\nfixture\n`,
  );
async function linksUnder(dir: string): Promise<string[]> {
  const found: string[] = [];
  for (const name of await readdir(dir)) {
    const info = await lstat(join(dir, name));
    if (info.isSymbolicLink()) found.push(join(dir, name));
    else if (info.isDirectory()) found.push(...(await linksUnder(join(dir, name))));
  }
  return found;
}
beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), 'committed-snapshot-'));
  repo = join(root, 'repo');
  await mkdir(repo);
  git('init', '-q');
  git('config', 'user.email', 'test@example.invalid');
  git('config', 'user.name', 'Test');
  await writeFile(join(repo, 'history'), 'first');
  await chmod(join(repo, 'history'), 0o755);
  git('add', '.');
  git('commit', '-qm', 'first');
  await writeFile(join(repo, '.env'), secret);
  await writeFile(join(repo, 'data.bin'), binary);
  await mkdir(join(repo, 'nested'));
  await writeFile(join(repo, 'nested', 'content'), 'pinned');
  await writeFile(join(repo, 'nested', 'café'), 'unicode path');
  git('add', '.');
  git('commit', '-qm', 'fixture');
  commitOid = git('rev-parse', 'HEAD');
});
afterAll(async () => {
  await rm(root, { recursive: true, force: true });
});

describe('owned committed snapshot', () => {
  it('pins bytes despite dirty bytes and a moving HEAD, and rebuilds only that tree', async () => {
    const ref = await issueCommittedSnapshot(commitOid, options());
    await writeFile(join(repo, '.env'), randomBytes(24).toString('hex'));
    git('add', '.');
    git('commit', '-qm', 'move');
    git('replace', commitOid, git('rev-parse', 'HEAD'));
    let resolved = await resolveCommittedSnapshots({ snapshotRef: ref }, options());
    expect(await readFile(join(resolved!.target.workerRoot, '.env'), 'utf8')).toBe(secret);
    expect(resolved!.target.tracked.has('.env')).toBe(true);
    expect(await readFile(join(resolved!.target.workerRoot, 'data.bin'))).toEqual(binary);
    expect(await readFile(join(resolved!.target.workerRoot, 'nested/content'), 'utf8')).toBe(
      'pinned',
    );
    await rm(resolved!.target.workerRoot, { recursive: true });
    resolved = await resolveCommittedSnapshots({ snapshotRef: ref }, options());
    expect(await readFile(join(resolved!.target.workerRoot, '.env'), 'utf8')).toBe(secret);
  });
  it('binds the descriptor to DB ownership and holds the scratch fence through dispatch reads', async () => {
    const ref = await issueCommittedSnapshot(commitOid, options());
    const previous = process.env.REPO_STORAGE_ROOT;
    process.env.REPO_STORAGE_ROOT = root;
    const task = { userId: scope.userId, repositoryId: scope.repositoryId };
    const repository = { userId: scope.userId, storagePath: repo, localPath: null };
    const db = {
      query: {
        tasks: { findFirst: async () => task },
        repositories: { findFirst: async () => repository },
      },
    } as unknown as Database;
    let release!: () => void, entered!: () => void;
    const enteredRead = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const holdRead = new Promise<void>((resolve) => {
      release = resolve;
    });
    try {
      const reader = resolveTaskCommittedSnapshots(
        db,
        scope.taskId,
        { snapshotRef: ref },
        async (view) => {
          expect(view.target.tracked.has('.env')).toBe(true);
          entered();
          await holdRead;
        },
      );
      await Promise.race([
        enteredRead,
        reader.then(() => {
          throw new Error('Dispatch reader did not run');
        }),
      ]);
      let reaperEntered = false;
      const reaper = withTaskScratchWorkspace(scope.userId, scope.taskId, async () => {
        reaperEntered = true;
      });
      await Promise.resolve();
      expect(reaperEntered).toBe(false);
      release();
      await reader;
      await reaper;
      expect(reaperEntered).toBe(true);
      repository.userId = randomUUID();
      await expect(
        resolveTaskCommittedSnapshots(db, scope.taskId, { snapshotRef: ref }),
      ).rejects.toThrow('SNAPSHOT_INVALID');
    } finally {
      release?.();
      if (previous === undefined) delete process.env.REPO_STORAGE_ROOT;
      else process.env.REPO_STORAGE_ROOT = previous;
    }
  });
  it('keeps target and base distinct and refuses foreign scope, forged or missing inventory', async () => {
    const target = await issueCommittedSnapshot(commitOid, options());
    const base = await issueCommittedSnapshot(commitOid, options());
    const pair = await resolveCommittedSnapshots(
      { snapshotRef: target, baseSnapshotRef: base },
      options(),
    );
    expect(pair!.target.workerRoot).not.toBe(pair!.base!.workerRoot);
    await expect(
      resolveCommittedSnapshots({ snapshotRef: { ...target, taskId: randomUUID() } }, options()),
    ).rejects.toThrow('SNAPSHOT_INVALID');
    await expect(
      resolveCommittedSnapshots(
        { snapshotRef: { ...target, inventorySha256: 'f'.repeat(64) } },
        options(),
      ),
    ).rejects.toThrow('SNAPSHOT_INVALID');
    await expect(
      resolveCommittedSnapshots(
        { snapshotRef: { ...target, inventoryId: randomUUID() } },
        options(),
      ),
    ).rejects.toThrow('SNAPSHOT_INVALID');
  });
  const limitCases = [
    ['maxBytes', 1, { code: 'byte_limit', path: '.env', limit: 1 }, '".env"', '1 bytes'],
    ['maxEntries', 4, { code: 'entry_limit', limit: 4 }, '4 tree entries', '4 tree entries'],
    ['maxDepth', 0, { code: 'depth_limit', path: 'nested', limit: 0 }, '"nested"', '0 levels'],
    ['timeoutMs', 0, { code: 'time_limit', limit: 0 }, '0 ms', 'time limit'],
  ] as const;
  it.each(limitCases)(
    'names the injected %s bound at issue',
    async (key, value, refusal, ...named) => {
      const error = await failureOf(
        issueCommittedSnapshot(commitOid, { ...options(), limits: { [key]: value } }),
      );
      expect(error.refusal).toEqual(refusal);
      expect(error.message).toMatch(/^SNAPSHOT_INVALID: Committed snapshot refused: .+\.$/);
      for (const text of named) expect(error.message).toContain(text);
    },
  );
  it('pins the production size limits', () => {
    expect(SNAPSHOT_LIMITS.maxBytes).toBe(256 * 1024 * 1024);
    expect(SNAPSHOT_LIMITS.maxEntries).toBe(50_000);
  });
  it('refuses to issue an inventory above the resolver byte cap before publishing it', async () => {
    expect(SNAPSHOT_LIMITS.maxInventoryBytes).toBe(16 * 1024 * 1024);
    expect(SNAPSHOT_LIMITS.timeoutMs).toBe(300_000);
    const ref = await issueCommittedSnapshot(commitOid, options());
    const namespace = join(root, scope.userId, '_scratch', scope.taskId, 'committed-snapshots');
    const body = await readFile(join(namespace, ref.inventoryId, 'inventory.json'), 'utf8');
    const size = Buffer.byteLength(body);
    expect(size).toBeGreaterThan(body.length);
    const exact = { ...options(), limits: { maxInventoryBytes: size } };
    const accepted = await issueCommittedSnapshot(commitOid, exact);
    expect(await resolveCommittedSnapshots({ snapshotRef: accepted }, exact)).not.toBeNull();
    const before = await readdir(namespace);
    const short = { ...options(), limits: { maxInventoryBytes: size - 1 } };
    const refusal = { code: 'inventory_limit', limit: size - 1 };
    const issued = await failureOf(issueCommittedSnapshot(commitOid, short));
    expect(issued.refusal).toEqual(refusal);
    expect(issued.message).toContain(`${size - 1} bytes`);
    expect(await readdir(namespace)).toEqual(before);
    const resolved = await failureOf(resolveCommittedSnapshots({ snapshotRef: accepted }, short));
    expect(resolved.refusal).toEqual(refusal);
    expect(resolved.message).toContain(`${size - 1} bytes`);
  });
  it("refuses extra files while retaining the masking helper's tracked-secret policy", async () => {
    const ref = await issueCommittedSnapshot(commitOid, options());
    const result = (await resolveCommittedSnapshots({ snapshotRef: ref }, options()))!;
    await writeFile(join(result.target.workerRoot, 'private.key'), randomBytes(24));
    await expect(resolveCommittedSnapshots({ snapshotRef: ref }, options())).rejects.toThrow(
      'SNAPSHOT_INVALID',
    );
    const verified = result;
    expect(
      await computeSecretMasks(
        verified.target.workerRoot,
        {},
        '/haive/workdir',
        verified.target.tracked,
      ),
    ).toEqual([{ containerPath: '/haive/workdir/private.key', content: '' }]);
    expect(
      await computeSecretMasks(
        verified.target.workerRoot,
        { allow: ['private.key'] },
        '/haive/workdir',
        verified.target.tracked,
      ),
    ).toEqual([]);
    expect(
      await computeSecretMasks(
        verified.target.workerRoot,
        { denyExtend: ['nested/content'] },
        '/haive/workdir',
        verified.target.tracked,
      ),
    ).toEqual([{ containerPath: '/haive/workdir/private.key', content: '' }]);
    await expect(
      resolveCommittedSnapshots({ snapshotRef: { ...ref, treeOid: 'e'.repeat(40) } }, options()),
    ).rejects.toThrow('SNAPSHOT_INVALID');
  });
  it('refuses missing inventory, modified tracked bytes and an intermediate symlink', async () => {
    const ref = await issueCommittedSnapshot(commitOid, options());
    const result = (await resolveCommittedSnapshots({ snapshotRef: ref }, options()))!;
    const manifest = join(dirname(result.target.workerRoot), 'inventory.json');
    await rm(manifest);
    await expect(resolveCommittedSnapshots({ snapshotRef: ref }, options())).rejects.toThrow(
      'SNAPSHOT_INVALID',
    );
    const next = await issueCommittedSnapshot(commitOid, options());
    const tree = (await resolveCommittedSnapshots({ snapshotRef: next }, options()))!.target
      .workerRoot;
    await chmod(join(tree, '.env'), 0o644);
    await writeFile(join(tree, '.env'), randomBytes(24));
    await expect(resolveCommittedSnapshots({ snapshotRef: next }, options())).rejects.toThrow(
      'SNAPSHOT_INVALID',
    );
    const last = await issueCommittedSnapshot(commitOid, options());
    const lastTree = (await resolveCommittedSnapshots({ snapshotRef: last }, options()))!.target
      .workerRoot;
    await rm(join(lastTree, 'nested'), { recursive: true });
    await symlink(join(repo, 'nested'), join(lastTree, 'nested'));
    await expect(resolveCommittedSnapshots({ snapshotRef: last }, options())).rejects.toThrow(
      'SNAPSHOT_INVALID',
    );
  });
  it('refuses traversal and a substituted tree symlink', async () => {
    const ref = await issueCommittedSnapshot(commitOid, options());
    await expect(
      resolveCommittedSnapshots({ snapshotRef: { ...ref, inventoryId: '../escape' } }, options()),
    ).rejects.toThrow('SNAPSHOT_INVALID');
    const resolved = await resolveCommittedSnapshots({ snapshotRef: ref }, options());
    await rm(resolved!.target.workerRoot, { recursive: true });
    await symlink(repo, resolved!.target.workerRoot);
    await expect(resolveCommittedSnapshots({ snapshotRef: ref }, options())).rejects.toThrow(
      'SNAPSHOT_INVALID',
    );
  });
  it('resolves HEAD from a depth-one clone with multiple source commits', async () => {
    const shallow = join(root, 'shallow');
    execFileSync('git', ['clone', '-q', '--depth', '1', `file://${repo}`, shallow]);
    const opts = { ...options(), repositoryRoot: shallow };
    const head = execFileSync('git', ['-C', shallow, 'rev-parse', 'HEAD'], {
      encoding: 'utf8',
    }).trim();
    expect(
      execFileSync('git', ['-C', shallow, 'rev-parse', '--is-shallow-repository'], {
        encoding: 'utf8',
      }).trim(),
    ).toBe('true');
    const ref = await issueCommittedSnapshot(head, opts);
    expect(
      (await resolveCommittedSnapshots({ snapshotRef: ref }, opts))?.target.tracked.has('.env'),
    ).toBe(true);
  });
  it.each(['empty', 'incomplete'])('rebuilds a crash-claimed %s tree', async (kind) => {
    const ref = await issueCommittedSnapshot(commitOid, options());
    const tree = (await resolveCommittedSnapshots({ snapshotRef: ref }, options()))!.target
      .workerRoot;
    await rm(tree, { recursive: true });
    await mkdir(tree, { mode: 0o700 });
    if (kind === 'incomplete') await writeFile(join(tree, '.env'), secret, { mode: 0o444 });
    const rebuilt = await resolveCommittedSnapshots({ snapshotRef: ref }, options());
    expect(await readFile(join(rebuilt!.target.workerRoot, 'nested/content'), 'utf8')).toBe(
      'pinned',
    );
  });
  it.each([0o002, 0o077])(
    'sets readable, non-writable directory modes under umask %s',
    async (mask) => {
      const previous = process.umask(mask);
      try {
        const ref = await issueCommittedSnapshot(commitOid, options());
        const view = await resolveCommittedSnapshots({ snapshotRef: ref }, options());
        expect((await stat(join(view!.target.workerRoot, 'nested'))).mode & 0o777).toBe(0o755);
      } finally {
        process.umask(previous);
      }
    },
  );
  it('does not charge concurrent resolver lock wait against the work budget', async () => {
    const ref = await issueCommittedSnapshot(commitOid, options());
    let now = Date.now();
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
    let enter!: () => void, release!: () => void;
    const entered = new Promise<void>((r) => {
      enter = r;
    });
    const held = new Promise<void>((r) => {
      release = r;
    });
    const blocker = withTaskScratchWorkspace(scope.userId, scope.taskId, async () => {
      enter();
      await held;
    });
    await entered;
    try {
      const resolutions = Array.from({ length: 4 }, () =>
        resolveCommittedSnapshots(
          { snapshotRef: ref },
          { ...options(), limits: { timeoutMs: 10000 } },
        ),
      );
      now += 50000;
      release();
      await blocker;
      const views = await Promise.all(resolutions);
      expect(views.every((v) => v!.target.tracked.has('.env'))).toBe(true);
    } finally {
      release();
      clock.mockRestore();
    }
  });
  it.each(limitCases)(
    'names the injected %s bound at resolve',
    async (key, value, refusal, ...named) => {
      const ref = await issueCommittedSnapshot(commitOid, options());
      const error = await failureOf(
        resolveCommittedSnapshots({ snapshotRef: ref }, { ...options(), limits: { [key]: value } }),
      );
      expect(error.refusal).toEqual(refusal);
      for (const text of named) expect(error.message).toContain(text);
    },
  );
  it.each(['alternates', 'http-alternates'])('refuses an object-store %s', async (kind) => {
    const copy = join(root, `unsafe-${kind}`);
    await cp(repo, copy, { recursive: true });
    await writeFile(join(copy, '.git/objects/info', kind), repo + '/.git/objects');
    await expect(
      issueCommittedSnapshot(commitOid, { ...options(), repositoryRoot: copy }),
    ).rejects.toThrow('SNAPSHOT_INVALID');
  });
  it('omits every symlink and submodule, lists them and never mounts a link', async () => {
    const linked = join(root, 'linked');
    await mkdir(linked);
    const run = (...args: string[]) =>
      execFileSync('git', ['-C', linked, ...args], { encoding: 'utf8' }).trim();
    run('init', '-q');
    run('config', 'user.email', 'test@example.invalid');
    run('config', 'user.name', 'Test');
    await mkdir(join(linked, 'nested'));
    await mkdir(join(linked, 'only'));
    await writeFile(join(linked, 'kept'), 'kept');
    await writeFile(join(linked, 'nested', 'kept'), 'nested kept');
    await symlink('kept', join(linked, 'root-link'));
    await symlink('/etc/hostname', join(linked, 'nested', 'absolute'));
    await symlink('../kept', join(linked, 'only', 'link'));
    run('add', '.');
    run('update-index', '--add', '--cacheinfo', `160000,${commitOid},vendor/module`);
    run('commit', '-qm', 'links');
    const opts = { ...options(), repositoryRoot: linked };
    const ref = await issueCommittedSnapshot(run('rev-parse', 'HEAD'), opts);
    const first = (await resolveCommittedSnapshots({ snapshotRef: ref }, opts))!.target;
    expect(first.omissions).toEqual([
      { path: 'nested/absolute', kind: 'symlink' },
      { path: 'only/link', kind: 'symlink' },
      { path: 'root-link', kind: 'symlink' },
      { path: 'vendor/module', kind: 'submodule' },
    ]);
    expect([...first.tracked].sort()).toEqual(['kept', 'nested/kept']);
    expect(await linksUnder(first.workerRoot)).toEqual([]);
    expect((await readdir(first.workerRoot)).sort()).toEqual(['kept', 'nested']);
    const again = (await resolveCommittedSnapshots({ snapshotRef: ref }, opts))!.target;
    expect(again.omissions).toEqual(first.omissions);
    await rm(first.workerRoot, { recursive: true });
    const rebuilt = (await resolveCommittedSnapshots({ snapshotRef: ref }, opts))!.target;
    expect(await readFile(join(rebuilt.workerRoot, 'nested/kept'), 'utf8')).toBe('nested kept');
    expect(await linksUnder(rebuilt.workerRoot)).toEqual([]);
  });
  it('keeps the exact inventory body of a tree without links', async () => {
    // Taken from origin/main's code, before omissions existed. Resolve compares a stored body
    // byte for byte, so a reference issued then must still produce exactly this.
    const before =
      '{"version":1,"userId":"11111111-1111-4111-8111-111111111111",' +
      '"repositoryId":"22222222-2222-4222-8222-222222222222",' +
      '"taskId":"33333333-3333-4333-8333-333333333333",' +
      '"commitOid":"4691c1a4fa5f5a762892d8a9ffe25cf265f1d89b",' +
      '"treeOid":"d07fe17ca6cab7ddf42aabe11b95e558bc63cc5d","entries":[' +
      '{"path":"alpha","oid":"87037ea6bfdcee0f85c6b25f58f03b7c0d60d204","mode":"100755","size":13},' +
      '{"path":"dir/beta","oid":"c8bd85835a9150d1a08f5eaf97a0247da2ff8b2d","mode":"100644","size":12}]}';
    const golden = join(root, 'golden');
    execFileSync('git', ['init', '-q', '--object-format=sha1', golden]);
    const blobOf = (text: string) =>
      execFileSync('git', ['-C', golden, 'hash-object', '-w', '--stdin'], {
        input: text,
        encoding: 'utf8',
      }).trim();
    const tree = rawTree(golden, [
      { mode: '100755', name: 'alpha', oid: blobOf('golden alpha\n') },
      {
        mode: '40000',
        name: 'dir',
        oid: rawTree(golden, [{ mode: '100644', name: 'beta', oid: blobOf('golden beta\n') }]),
      },
    ]);
    const opts = {
      ...options(),
      repositoryRoot: golden,
      scope: {
        userId: '11111111-1111-4111-8111-111111111111',
        repositoryId: '22222222-2222-4222-8222-222222222222',
        taskId: '33333333-3333-4333-8333-333333333333',
      },
    };
    const ref = await issueCommittedSnapshot(rawCommit(golden, tree), opts);
    const view = (await resolveCommittedSnapshots({ snapshotRef: ref }, opts))!.target;
    expect(await readFile(join(dirname(view.workerRoot), 'inventory.json'), 'utf8')).toBe(before);
    expect(view.omissions).toEqual([]);
  });
  describe('a refused tree', () => {
    let copy: string;
    let blob: string;
    beforeAll(async () => {
      copy = join(root, 'refused');
      await cp(repo, copy, { recursive: true });
      blob = execFileSync('git', ['-C', copy, 'rev-parse', `${commitOid}:.env`], {
        encoding: 'utf8',
      }).trim();
    });
    const refused = (treeOid: string, limits = {}) =>
      failureOf(
        issueCommittedSnapshot(rawCommit(copy, treeOid), {
          ...options(),
          repositoryRoot: copy,
          limits,
        }),
      );
    const nestedIn = (items: Parameters<typeof rawTree>[1]) =>
      rawTree(copy, [{ mode: '40000', name: 'dir', oid: rawTree(copy, items) }]);

    it.each([
      ['unsupported mode', '100600', 'odd', 'unsupported_entry'],
      ['.git name', '100644', '.git', 'invalid_name'],
    ])('names the path of an %s', async (_label, mode, name, code) => {
      const error = await refused(nestedIn([{ mode, name, oid: blob }]));
      expect(error.refusal).toEqual({ code, path: `dir/${name}` });
      expect(error.message).toContain(`"dir/${name}"`);
    });
    it('names a missing blob', async () => {
      const error = await refused(
        nestedIn([{ mode: '100644', name: 'gone', oid: 'd'.repeat(40) }]),
      );
      expect(error.refusal).toEqual({ code: 'invalid_object', path: 'dir/gone' });
      expect(error.message).toContain('"dir/gone"');
    });
    it('refuses a name a tree holds twice, also against an omitted link', async () => {
      const error = await refused(
        nestedIn([
          { mode: '120000', name: 'twice', oid: blob },
          { mode: '100644', name: 'twice', oid: blob },
        ]),
      );
      expect(error.refusal).toEqual({ code: 'invalid_object', path: 'dir/twice' });
    });
    it('names a tree object over its cap', async () => {
      const error = await refused(
        nestedIn([{ mode: '100644', name: 'n'.repeat(600), oid: blob }]),
        { maxEntries: 1 },
      );
      expect(error.refusal).toEqual({ code: 'object_limit', path: 'dir', limit: 512 });
      expect(error.message).toContain('"dir"');
      const over = await refused(
        rawTree(copy, [{ mode: '100644', name: 'n'.repeat(600), oid: blob }]),
        { maxEntries: 1 },
      );
      expect(over.refusal).toEqual({ code: 'object_limit', limit: 512 });
      expect(over.message).toContain('512 bytes');
    });
    it('keeps the path in the message on one line', async () => {
      const name = 'a\nb\u2028c\u202ed\u009be';
      const logged = vi.spyOn(logger, 'warn').mockImplementation(() => {});
      const error = await refused(rawTree(copy, [{ mode: '100600', name, oid: blob }]));
      const shown = '"a\\nb\\u2028c\\u202ed\\u009be"';
      expect(logged).toHaveBeenCalledWith(
        expect.objectContaining({ refusal: { code: 'unsupported_entry', path: shown } }),
        expect.any(String),
      );
      logged.mockRestore();
      expect(error.refusal).toEqual({ code: 'unsupported_entry', path: name });
      expect(error.message).toContain(shown);
      expect(error.message).not.toMatch(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u);
    });
    it.each([
      ['file', '100644', 'n'.repeat(256)],
      ['directory', '40000', 'n'.repeat(256)],
      // 128 characters, 256 bytes.
      ['multibyte file', '100644', '\u00e9'.repeat(128)],
    ])('names a %s name no file system holds', async (_kind, mode, name) => {
      const oid = mode === '40000' ? rawTree(copy, []) : blob;
      const error = await refused(rawTree(copy, [{ mode, name, oid }]));
      expect(error.refusal).toEqual({ code: 'invalid_name', path: name });
    });
    it('takes a name of exactly 255 bytes', async () => {
      const name = 'n'.repeat(255);
      const treeOid = rawTree(copy, [{ mode: '100644', name, oid: blob }]);
      const opts = { ...options(), repositoryRoot: copy };
      const ref = await issueCommittedSnapshot(rawCommit(copy, treeOid), opts);
      const view = (await resolveCommittedSnapshots({ snapshotRef: ref }, opts))!.target;
      expect([...view.tracked]).toEqual([name]);
    });
    it('omits a link whose name no file system holds', async () => {
      const name = 'n'.repeat(256);
      const treeOid = rawTree(copy, [{ mode: '120000', name, oid: blob }]);
      const opts = { ...options(), repositoryRoot: copy };
      const ref = await issueCommittedSnapshot(rawCommit(copy, treeOid), opts);
      const view = (await resolveCommittedSnapshots({ snapshotRef: ref }, opts))!.target;
      expect(view.omissions).toEqual([{ path: name, kind: 'symlink' }]);
      expect(await readdir(view.workerRoot)).toEqual([]);
    });
    it('says that a name is empty', async () => {
      const error = await refused(rawTree(copy, [{ mode: '100644', name: '', oid: blob }]));
      expect(error.refusal).toEqual({ code: 'invalid_name' });
      expect(error.message).toContain('an entry with an empty name');
    });
    it('reads no real mode out of a mode with the high bit set', async () => {
      // "100644" with the high bit on its first byte.
      const tree = rawObject(
        copy,
        'tree',
        Buffer.concat([Buffer.from([0xb1]), Buffer.from('00644 odd\0'), Buffer.from(blob, 'hex')]),
      );
      const error = await refused(tree);
      expect(error.refusal).toEqual({ code: 'unsupported_entry', path: 'odd' });
    });
  });
  it('names an altered tree file', async () => {
    const ref = await issueCommittedSnapshot(commitOid, options());
    const tree = (await resolveCommittedSnapshots({ snapshotRef: ref }, options()))!.target
      .workerRoot;
    await chmod(join(tree, 'nested/content'), 0o644);
    await writeFile(join(tree, 'nested/content'), 'other!');
    await chmod(join(tree, 'nested/content'), 0o444);
    const error = await failureOf(resolveCommittedSnapshots({ snapshotRef: ref }, options()));
    expect(error.refusal).toEqual({ code: 'tree_changed', path: 'nested/content' });
    expect(error.message).toContain('"nested/content"');
  });
  it('reports a git child killed by the deadline as the time limit', async () => {
    const actual = await vi.importActual<typeof import('../src/repo/tool-spawn.js')>(
      '../src/repo/tool-spawn.js',
    );
    const deadline = new AbortController();
    const timeout = vi.spyOn(AbortSignal, 'timeout').mockReturnValue(deadline.signal);
    vi.mocked(runTool).mockImplementationOnce((cmd, args, opts) => {
      const child = actual.runTool(cmd, args, {
        ...opts,
        interact: async (_input, output) => {
          for await (const _chunk of output);
        },
      });
      deadline.abort();
      return child;
    });
    try {
      const error = await failureOf(issueCommittedSnapshot(commitOid, options()));
      expect(error.refusal).toEqual({ code: 'time_limit', limit: SNAPSHOT_LIMITS.timeoutMs });
      expect(error.message).toContain(`${SNAPSHOT_LIMITS.timeoutMs / 1000} s`);
    } finally {
      timeout.mockRestore();
    }
  });
  it('refuses an unsafe directory mode and an unsafe tracked-file mode', async () => {
    const ref = await issueCommittedSnapshot(commitOid, options());
    const tree = (await resolveCommittedSnapshots({ snapshotRef: ref }, options()))!.target
      .workerRoot;
    await chmod(join(tree, 'nested'), 0o775);
    await expect(resolveCommittedSnapshots({ snapshotRef: ref }, options())).rejects.toThrow(
      'SNAPSHOT_INVALID',
    );
    await chmod(join(tree, 'nested'), 0o755);
    await chmod(join(tree, '.env'), 0o444 | 0o111);
    await expect(resolveCommittedSnapshots({ snapshotRef: ref }, options())).rejects.toThrow(
      'SNAPSHOT_INVALID',
    );
  });
  it.each([
    ['.env', 0o400],
    ['.env', 0o666],
    ['history', 0o511],
    ['history', 0o777],
  ] as const)('refuses changed tracked-file permissions %s %s', async (name, mode) => {
    const ref = await issueCommittedSnapshot(commitOid, options());
    const tree = (await resolveCommittedSnapshots({ snapshotRef: ref }, options()))!.target
      .workerRoot;
    expect((await stat(join(tree, name))).mode & 0o777).toBe(name === '.env' ? 0o444 : 0o555);
    await chmod(join(tree, name), mode);
    await expect(resolveCommittedSnapshots({ snapshotRef: ref }, options())).rejects.toThrow(
      'SNAPSHOT_INVALID',
    );
  });
  it('refuses mode 0000 even when the host can still read the tracked bytes', async () => {
    const ref = await issueCommittedSnapshot(commitOid, options());
    const actual =
      await vi.importActual<typeof import('@haive/shared/fs-safe')>('@haive/shared/fs-safe');
    // Root can read a mode-0000 file. Inject just its stat bits so this control also runs as non-root.
    vi.mocked(lstatNoFollow).mockImplementation(async (anchor, rel, opts) => {
      const info = await actual.lstatNoFollow(anchor, rel, opts);
      return info && rel.endsWith('/tree/.env')
        ? { ...info, stats: { ...info.stats, mode: info.stats.mode & ~0o777 } }
        : info;
    });
    try {
      await expect(resolveCommittedSnapshots({ snapshotRef: ref }, options())).rejects.toThrow(
        'SNAPSHOT_INVALID',
      );
    } finally {
      vi.mocked(lstatNoFollow).mockImplementation(actual.lstatNoFollow);
    }
  });
  it.runIf(process.getuid?.() === 0)('refuses a foreign tree uid', async () => {
    const ref = await issueCommittedSnapshot(commitOid, options());
    const tree = (await resolveCommittedSnapshots({ snapshotRef: ref }, options()))!.target
      .workerRoot;
    await chown(join(tree, '.env'), 65534, 65534);
    await expect(resolveCommittedSnapshots({ snapshotRef: ref }, options())).rejects.toThrow(
      'SNAPSHOT_INVALID',
    );
  });
  it('preserves the original cause on a sanitized snapshot error', async () => {
    const ref = await issueCommittedSnapshot(commitOid, options());
    const db = {
      query: {
        tasks: {
          findFirst: async () => {
            throw new Error('lookup failed');
          },
        },
      },
    } as unknown as Database;
    const logged = vi.spyOn(logger, 'warn').mockImplementation(() => {});
    const error = await resolveTaskCommittedSnapshots(db, scope.taskId, { snapshotRef: ref }).catch(
      (e) => e,
    );
    expect(logged).toHaveBeenCalledWith(
      expect.objectContaining({
        err: expect.anything(),
        taskId: scope.taskId,
        snapshotRef_inventoryId: ref.inventoryId,
      }),
      expect.any(String),
    );
    logged.mockRestore();
    expect(error.message).toContain('SNAPSHOT_INVALID');
    expect(error.cause?.message).toBe('lookup failed');
  });
  it.each(['CONNECTION_CLOSED', 'CONNECTION_DESTROYED', 'ECONNRESET', '57P01'])(
    'preserves transient %s faults for retry',
    async (code) => {
      const ref = await issueCommittedSnapshot(commitOid, options());
      const driver = Object.assign(new Error('database interrupted'), { code });
      const failure = new DrizzleQueryError('select task', [], driver);
      const db = {
        query: {
          tasks: {
            findFirst: async () => {
              throw failure;
            },
          },
        },
      } as unknown as Database;
      await expect(
        resolveTaskCommittedSnapshots(db, scope.taskId, { snapshotRef: ref }),
      ).rejects.toBe(failure);
    },
  );

  it.each([
    ['tasks', 'CONNECT_TIMEOUT'],
    ['repositories', '53300'],
  ])('preserves a transient %s lookup fault %s for retry', async (table, code) => {
    const ref = await issueCommittedSnapshot(commitOid, options());
    const driver = Object.assign(new Error('database unavailable'), { code });
    const failure = new DrizzleQueryError('select', [], driver);
    const found = async () => ({ userId: scope.userId, repositoryId: scope.repositoryId });
    const fails = async () => {
      throw failure;
    };
    const db = {
      query: {
        tasks: { findFirst: table === 'tasks' ? fails : found },
        repositories: { findFirst: fails },
      },
    } as unknown as Database;
    await expect(
      resolveTaskCommittedSnapshots(db, scope.taskId, { snapshotRef: ref }),
    ).rejects.toBe(failure);
  });

  it('reports a process fault coded like a socket error as an invalid snapshot', async () => {
    const fault = Object.assign(new Error('write EPIPE'), { code: 'EPIPE' });
    vi.mocked(runTool).mockRejectedValueOnce(fault);
    const error = await issueCommittedSnapshot(commitOid, options()).catch((e) => e);
    expect(error.message).toMatch(/^SNAPSHOT_INVALID:/);
    expect(error.cause).toBe(fault);
  });

  it('holds the Git descriptor until an abandoned object dialogue has ended', async () => {
    const input = new PassThrough();
    const output = new PassThrough();
    const aborted = Object.assign(new Error('aborted'), { code: 'ABORT_ERR' });
    vi.mocked(runTool).mockImplementationOnce(async (_cmd, _args, opts) => {
      opts!.interact!(input, output).catch(() => undefined);
      throw aborted;
    });
    let settled = false;
    const issue = issueCommittedSnapshot(commitOid, options())
      .catch((e) => e)
      .finally(() => {
        settled = true;
      });
    await vi.waitFor(() => expect(input.readableLength).toBeGreaterThan(0));
    // Each stat is one filesystem round trip, far more than closing both descriptors takes.
    for (let i = 0; i < 50; i++) await stat(root);
    expect(settled).toBe(false);
    output.end();
    expect((await issue).cause).toBe(aborted);
  });

  it('uses one bounded Git batch child for issue and for resolve', async () => {
    vi.mocked(runTool).mockClear();
    const ref = await issueCommittedSnapshot(commitOid, options());
    expect(runTool).toHaveBeenCalledTimes(1);
    expect(vi.mocked(runTool).mock.calls[0]![1]).toContain('--batch-command');
    vi.mocked(runTool).mockClear();
    await resolveCommittedSnapshots({ snapshotRef: ref }, options());
    expect(runTool).toHaveBeenCalledTimes(1);
  });

  it('reuses a verified inventory within one fan-out while exec still verifies tree bytes', async () => {
    const ref = await issueCommittedSnapshot(commitOid, options());
    const cache = new Map();
    const first = await resolveCommittedSnapshots(
      { snapshotRef: ref },
      options(),
      undefined,
      cache,
    );
    vi.mocked(readFileNoFollow).mockClear();
    const next = await resolveCommittedSnapshots(
      { snapshotRef: ref, baseSnapshotRef: ref },
      options(),
      undefined,
      cache,
    );
    expect(next!.target).toBe(first!.target);
    expect(next!.base).toBe(first!.target);
    expect(readFileNoFollow).not.toHaveBeenCalled();
    await expect(
      resolveCommittedSnapshots(
        { snapshotRef: { ...ref, treeOid: 'f'.repeat(40) } },
        options(),
        undefined,
        cache,
      ),
    ).rejects.toThrow('SNAPSHOT_INVALID');
    await chmod(join(first!.target.workerRoot, '.env'), 0o644);
    await writeFile(join(first!.target.workerRoot, '.env'), randomBytes(24));
    await expect(resolveCommittedSnapshots({ snapshotRef: ref }, options())).rejects.toThrow(
      'SNAPSHOT_INVALID',
    );
  });
});

describe('a refused path as messages and logs show it', () => {
  it('escapes a name onto one line', () => {
    expect(shownPath('a\nb\u2028c\u202ed\u009be')).toBe('"a\\nb\\u2028c\\u202ed\\u009be"');
  });

  it('escapes default-ignorable characters as well as format controls', () => {
    expect(shownPath('a\u0600\u115f\u{e0100}')).toBe('"a\\u0600\\u115f\\udb40\\udd00"');
  });

  it('leaves a short name whole', () => {
    expect(shownPath('src/app.ts')).toBe('"src/app.ts"');
  });

  it('caps a long name', () => {
    const shown = shownPath('n'.repeat(1000));
    expect(shown.length).toBeLessThanOrEqual(300);
    expect(shown).toContain('n'.repeat(200));
    expect(shown.endsWith('..."')).toBe(true);
  });

  it('never cuts a surrogate pair in half', () => {
    for (const lead of ['', 'x']) {
      const shown = shownPath(lead + '\u{1F600}'.repeat(200));
      expect(shown).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/);
    }
  });

  it('keeps the whole path in the refusal, out of what a log serializer copies', () => {
    const path = 'n'.repeat(1000);
    const error = new CommittedSnapshotError(undefined, 'refused', {
      code: 'unsupported_entry',
      path,
    });
    expect(Object.keys(error)).not.toContain('refusal');
    expect(error.refusal).toEqual({ code: 'unsupported_entry', path });
  });
});

describe('base replay export', () => {
  it('exports stored binary and executable files without changing Git state', async () => {
    const head = git('rev-parse', 'HEAD');
    const state = () => [
      git('show-ref'),
      git('ls-files', '--stage'),
      git('worktree', 'list', '--porcelain'),
    ];
    const before = state();
    const files = new Map<string, Buffer>();
    await exportReplayTree(commitOid, options(), async (entry, data) => {
      files.set(entry.path, data);
      if (entry.path === 'history') expect(entry.mode).toBe('100755');
    });
    expect(files.get('history')?.toString()).toBe('first');
    expect(files.get('data.bin')).toEqual(binary);
    expect(state()).toEqual(before);
    expect(git('rev-parse', 'HEAD')).toBe(head);
    expect(REPLAY_LIMITS).toMatchObject({ maxBytes: 512 * 1024 * 1024, maxEntries: 50000 });
  });
  it('refuses incomplete inventories before writing anything', async () => {
    const sink = vi.fn();
    for (const [limits, code] of [
      [{ maxEntries: 2 }, 'entry_limit'],
      [{ maxBytes: 2 }, 'byte_limit'],
    ] as const) {
      await expect(
        exportReplayTree(commitOid, { ...options(), limits }, sink),
      ).rejects.toMatchObject({ refusal: { code } });
    }
    for (const mode of ['120000', '160000']) {
      const bad = rawCommit(repo, rawTree(repo, [{ name: 'link', mode, oid: commitOid }]));
      await expect(exportReplayTree(bad, options(), sink)).rejects.toThrow(/symlink|submodule/);
    }
    expect(sink).not.toHaveBeenCalled();
  });
});

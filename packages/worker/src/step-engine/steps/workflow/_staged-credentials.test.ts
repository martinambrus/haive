import { randomBytes } from 'node:crypto';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { readFileNoFollow, writeFileNoFollow } from '@haive/shared/fs-safe';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  scanStagedCredentials,
  previewStagedCredentials,
  stagedCredentialsRow,
  stagedCredentialsWarning,
  STAGED_SCAN_LIMITS,
} from './_staged-credentials.js';
import { gitRun, GIT_MAX_BUFFER } from '../../../repo/git-exec.js';
import { TaskCancelledError } from '../../step-definition.js';
import { StepSupersededError } from '../../step-ownership.js';

const secret = () => randomBytes(24).toString('hex');
const ok = (stdout: string) => ({ code: 0, stdout, stderr: '' });
const runner = (patch: string, listing = '1\t0\tsrc/config.ts\0') =>
  vi.fn<typeof gitRun>(async (_cwd, args) => ok(args.includes('--numstat') ? listing : patch));

describe('staged credential scan', () => {
  it('reports the added-side file, line and existing pattern name, never bytes', async () => {
    const value = secret();
    const run = runner(
      `diff --git a/src/config.ts b/src/config.ts\n--- a/src/config.ts\n+++ b/src/config.ts\n@@ -3,0 +4 @@\n+const password = "${value}";\n`,
    );
    const data = await scanStagedCredentials('/task', { run });
    expect(data.hits).toEqual([{ file: 'src/config.ts', line: 4, kind: 'credential assignment' }]);
    expect(JSON.stringify(data)).not.toContain(value);
    const row = stagedCredentialsRow(data)!;
    expect(row.body).toContain('src/config.ts');
    expect(row.body).toContain('4');
    expect(row.body).toContain('credential assignment');
    expect(JSON.stringify(row)).not.toContain(value);
    expect(run.mock.calls.every(([, args]) => args.includes('--cached'))).toBe(true);
    expect(
      run.mock.calls.every(
        ([, args]) => args.includes('--no-ext-diff') && args.includes('--no-textconv'),
      ),
    ).toBe(true);
  });

  it('ignores removed lines and context and tracks multiple hunks including +++ content', async () => {
    const value = secret();
    const patch = `@@ -1,2 +1 @@\n-password = "${value}"\n safe\n@@ -10,0 +10,2 @@\n+++ harmless\n+password = "${value}"\n`;
    expect((await scanStagedCredentials('/task', { run: runner(patch) })).hits[0]?.line).toBe(11);
    expect(
      (await scanStagedCredentials('/task', { run: runner(patch.split('@@ -10')[0]!) })).hits,
    ).toEqual([]);
  });

  it.each(['binary', 'oversized', 'unreadable'])(
    'shows %s as incomplete, with no error/patch bytes',
    async (reason) => {
      const value = secret();
      const run = runner(
        `${reason === 'binary' ? '\0' : ''}+password = "${value}"`,
        reason === 'binary' ? '-\t-\tsrc/config.ts\0' : undefined,
      );
      if (reason === 'unreadable')
        run.mockImplementation(async (_cwd, args) =>
          args.includes('--numstat')
            ? ok('1\t0\tsrc/config.ts\0')
            : { code: 1, stdout: value, stderr: value },
        );
      const data = await scanStagedCredentials('/task', {
        run,
        limits: reason === 'oversized' ? { perFileBytes: 4 } : {},
      });
      expect(data.incomplete).toEqual([reason]);
      expect(stagedCredentialsRow(data)?.statusLabel).toBe('INCOMPLETE');
      expect(JSON.stringify(data)).not.toContain(value);
      expect(JSON.stringify(stagedCredentialsRow(data))).not.toContain(value);
    },
  );

  it('states count and hit limits and preserves the candidates that fit', async () => {
    const value = secret();
    const patch = `@@ -0,0 +1,2 @@\n+password = "${value}"\n+token = "${secret()}"\n`;
    const data = await scanStagedCredentials('/task', {
      run: runner(patch, '2\t0\ta.ts\0' + '1\t0\tb.ts\0'),
      limits: { maxFiles: 1, maxHits: 1 },
    });
    expect(data.hits).toHaveLength(1);
    expect(data.omitted).toBe(1);
    expect(stagedCredentialsRow(data)?.body).toContain('1 more');
    expect(stagedCredentialsRow(data)?.detail).toContain('Attention only');
    expect(stagedCredentialsRow(data)?.statusLabel).toBe('INCOMPLETE');
  });

  it('discloses an unavailable inventory and tolerates legacy absence', async () => {
    const run = vi.fn<typeof gitRun>(async () => ({ code: 124, stdout: '', stderr: secret() }));
    expect(stagedCredentialsRow(await scanStagedCredentials('/task', { run }))?.statusLabel).toBe(
      'INCOMPLETE',
    );
    expect(stagedCredentialsRow(undefined)).toBeNull();
  });
});

describe('staged scan resource and data boundaries', () => {
  it('keeps staging warnings outside a small inventory output limit', async () => {
    const budgets: number[] = [];
    const run = vi.fn<typeof gitRun>(async (_cwd, args, _env, io) => {
      if (args.includes('add') || args.includes('update-index')) {
        const budget = io?.maxBuffer ?? GIT_MAX_BUFFER;
        budgets.push(budget);
        if (budget < 8)
          return {
            code: -1,
            noExit: 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER',
            stdout: '',
            stderr: 'warning\n',
          };
        return { ...ok(''), stderr: 'warning\n' };
      }
      return ok('');
    });
    const data = await previewStagedCredentials('/task', [], {
      run,
      limits: { inventoryBytes: 4 },
    });
    expect(data.incomplete).toEqual([]);
    expect(budgets).toEqual([GIT_MAX_BUFFER, GIT_MAX_BUFFER]);
    expect(run.mock.calls.find(([, args]) => args.includes('--numstat'))?.[3]?.maxBuffer).toBe(4);
  });

  it('does not charge binary probes to file or patch-byte limits', async () => {
    const value = secret();
    const patch = `@@ -0,0 +1 @@\n+password = "${value}"\n`;
    const run = vi.fn<typeof gitRun>(async (_cwd, args) => {
      if (args.includes('--numstat'))
        return ok('-\t-\ta.bin\0-\t-\tb.bin\0-\t-\tc.bin\0-\t-\td.txt\0');
      if (args.at(-1)?.endsWith('a.bin')) return ok('\0'.repeat(patch.length));
      if (args.at(-1)?.endsWith('b.bin'))
        return {
          code: -1,
          noExit: 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER',
          stdout: 'x'.repeat(patch.length),
          stderr: '',
        };
      if (args.at(-1)?.endsWith('c.bin')) return ok('x'.repeat(patch.length + 1));
      return ok(patch);
    });
    const data = await scanStagedCredentials('/task', {
      run,
      limits: { maxFiles: 1, totalBytes: patch.length, perFileBytes: patch.length },
    });
    expect(data.hits).toEqual([{ file: 'd.txt', line: 1, kind: 'credential assignment' }]);
    expect(data.incomplete).toEqual(['binary']);
    expect(data.files).toBe(1);
    expect(JSON.stringify(data)).not.toContain(value);
  });

  it('treats a forced-text deletion with binary attributes as clean', async () => {
    const run = runner('@@ -1 +0,0 @@\n-safe\n', '-\t-\tdeleted.txt\0');
    const data = await scanStagedCredentials('/task', { run });
    expect(data.incomplete).toEqual([]);
    expect(data.hits).toEqual([]);
  });

  it('does not charge forced-text deletions to the file or patch-byte limits', async () => {
    const value = secret();
    const patch = `@@ -0,0 +1 @@\n+password = "${value}"\n`;
    const run = vi.fn<typeof gitRun>(async (_cwd, args) => {
      if (args.includes('--numstat'))
        return ok('-\t-\ta_deleted.txt\0-\t-\tb_deleted.txt\0' + '1\t0\tz.txt\0');
      if (args.at(-1)?.endsWith('deleted.txt')) return ok('@@ -1,2 +0,0 @@\n-safe\n-safe\n');
      return ok(patch);
    });
    const data = await scanStagedCredentials('/task', {
      run,
      limits: { maxFiles: 1, totalBytes: patch.length, perFileBytes: patch.length },
    });
    expect(data.hits).toEqual([{ file: 'z.txt', line: 1, kind: 'credential assignment' }]);
    expect(data.incomplete).toEqual([]);
    expect(data.files).toBe(1);
    expect(JSON.stringify(data)).not.toContain(value);
  });

  it('lets both index listings exceed an injected change-listing limit', async () => {
    const budgets: number[] = [];
    const run = vi.fn<typeof gitRun>(async (_cwd, args, _env, io) => {
      if (args.includes('ls-files')) budgets.push(io!.maxBuffer!);
      return ok('');
    });
    const data = await previewStagedCredentials('/task', [], {
      run,
      limits: { inventoryBytes: 4 },
    });
    expect(data.incomplete).toEqual([]);
    expect(budgets).toEqual([64 * 1024 * 1024, 64 * 1024 * 1024]);
    expect(run.mock.calls.find(([, args]) => args.includes('--numstat'))?.[3]?.maxBuffer).toBe(4);
  });

  it.each([new TaskCancelledError(), new StepSupersededError('step')])(
    'propagates control errors through both scan catches',
    async (error) => {
      const run = vi.fn<typeof gitRun>(async () => {
        throw error;
      });
      await expect(scanStagedCredentials('/task', { run })).rejects.toBe(error);
      await expect(previewStagedCredentials('/task', [], { run })).rejects.toBe(error);
    },
  );
  it.each(['content', 'hunk header', 'pathname'])(
    'isolates non-UTF-8 %s from later files',
    async (part) => {
      const value = secret();
      const badName = part === 'pathname' ? 'a_\xff.txt' : 'a_legacy.txt';
      const run = vi.fn<typeof gitRun>(async (_cwd, args) =>
        ok(
          args.includes('--numstat')
            ? `1\t0\t${badName}\0` + '1\t0\tz_secret.ts\0'
            : args.at(-1)?.includes('z_secret')
              ? `@@ -0,0 +7 @@\n+password = "${value}"\n`
              : part === 'hunk header'
                ? '@@ -0,0 +1 @@ \xff\n+safe\n'
                : '@@ -0,0 +1 @@\n+\xff\n',
        ),
      );
      const data = await scanStagedCredentials('/task', { run });
      expect(data.incomplete).toContain('unreadable');
      expect(data.hits).toEqual([{ file: 'z_secret.ts', line: 7, kind: 'credential assignment' }]);
      expect(JSON.stringify(data)).not.toContain(value);
    },
  );

  it('counts only records that reach a patch read toward the file limit', async () => {
    const value = secret();
    const run = runner(
      `@@ -0,0 +1 @@\n+password = "${value}"\n`,
      '0\t1\ta_deleted\0' + '0\t0\tb_mode\0' + '1\t0\tz_secret\0',
    );
    const data = await scanStagedCredentials('/task', { run, limits: { maxFiles: 1 } });
    expect(data.hits).toHaveLength(1);
    expect(data.incomplete).not.toContain('file limit');
  });

  it.each(['inventory', 'patch'])('reports %s timeout as time limit', async (where) => {
    const run = vi.fn<typeof gitRun>(async (_cwd, args) =>
      where === 'patch' && args.includes('--numstat')
        ? ok('1\t0\ta\0')
        : { code: 124, stdout: '', stderr: '' },
    );
    expect((await scanStagedCredentials('/task', { run })).incomplete).toEqual(['time limit']);
  });

  it('preserves the repository-sized index listing budget and reports overflow', async () => {
    const run = vi.fn<typeof gitRun>(async (_cwd, args, _env, io) => {
      if (args.includes('ls-files')) {
        expect(io?.maxBuffer).toBe(64 * 1024 * 1024);
        return { code: -1, noExit: 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER', stdout: '', stderr: '' };
      }
      return ok('');
    });
    const data = await previewStagedCredentials('/task', [], {
      run,
      limits: { inventoryBytes: 4 },
    });
    expect(run).toHaveBeenCalled();
    expect(data.incomplete).toEqual(['byte limit']);
  });

  it('forces text diffing and includes the supplied task base in every diff', async () => {
    const run = runner('@@ -0,0 +1 @@\n+safe\n');
    await scanStagedCredentials('/task', { run, base: 'a'.repeat(40) });
    expect(
      run.mock.calls.every(([, args]) => args.includes('--text') && args.includes('a'.repeat(40))),
    ).toBe(true);
  });

  it('caps a binary probe at the named limit and names it on the Limits line', async () => {
    const run = runner('\0', '-\t-\ta.bin\0');
    const data = await scanStagedCredentials('/task', { run, limits: { binaryProbeBytes: 17 } });
    expect(run.mock.calls[1]?.[3]?.maxBuffer).toBe(17);
    expect(stagedCredentialsRow(data)?.body).toContain('17 bytes per binary probe');
  });

  it('prints the default binary probe cap for a scan persisted without it', async () => {
    const data = await scanStagedCredentials('/task', { run: runner('\0', '-\t-\ta.bin\0') });
    const { binaryProbeBytes: _absent, ...limits } = data.limits;
    const body = stagedCredentialsRow({ ...data, limits: limits as typeof data.limits })!.body;
    expect(body).toContain(`${64 * 1024} bytes per binary probe`);
    expect(body).not.toContain('undefined');
  });

  it('stops probing binary records at the cap, discloses the rest and still scans text files', async () => {
    const value = secret();
    const listing =
      Array.from({ length: 5 }, (_, i) => `-\t-\ta${i}.bin\0`).join('') + '1\t0\tz.ts\0';
    const run = vi.fn<typeof gitRun>(async (_cwd, args) => {
      if (args.includes('--numstat')) return ok(listing);
      if (args.at(-1)?.endsWith('.bin')) return ok('\0');
      return ok(`@@ -0,0 +1 @@\n+password = "${value}"\n`);
    });
    const data = await scanStagedCredentials('/task', { run, limits: { maxBinaryProbes: 2 } });
    expect(run.mock.calls.filter(([, args]) => args.at(-1)?.endsWith('.bin'))).toHaveLength(2);
    expect(data.hits).toEqual([{ file: 'z.ts', line: 1, kind: 'credential assignment' }]);
    expect(data.incomplete).toEqual(['binary', 'binary probe limit']);
    expect(data.unprobed).toBe(3);
    const line = '3 files git reported as binary were not probed.';
    expect(stagedCredentialsRow(data)?.body).toContain(line);
    expect(stagedCredentialsRow(data)?.body).toContain('2 binary probes');
    expect(stagedCredentialsWarning(data)).toContain(line);
  });

  it('omits the unprobed count and the absent probe limit of an older scan', async () => {
    const data = await scanStagedCredentials('/task', { run: runner('\0', '-\t-\ta.bin\0') });
    expect(data).not.toHaveProperty('unprobed');
    const { maxBinaryProbes: _absent, ...limits } = data.limits;
    const body = stagedCredentialsRow({ ...data, limits: limits as typeof data.limits })!.body;
    expect(body).not.toContain('binary probes');
    expect(body).not.toContain('undefined');
  });

  it('writes the warning as markdown with each path in a code span of a list item', () => {
    const scan = {
      hits: [{ file: '__x__.env', line: 3, kind: 'private key' as const }],
      omitted: 0,
      files: 1,
      incomplete: [],
      limits: STAGED_SCAN_LIMITS,
    };
    expect(stagedCredentialsWarning(scan)!.split('\n\n')).toEqual([
      'Staged credentials: ATTENTION. Values fully withheld.',
      '- `"__x__.env"`: line 3, private key; value fully withheld.',
    ]);
  });

  it('pins production limits', () => {
    expect(STAGED_SCAN_LIMITS).toEqual({
      maxFiles: 500,
      maxHits: 100,
      perFileBytes: 512 * 1024,
      totalBytes: 8 * 1024 * 1024,
      inventoryBytes: 2 * 1024 * 1024,
      binaryProbeBytes: 64 * 1024,
      maxBinaryProbes: 200,
      timeoutMs: 20_000,
    });
  });

  it('bounds total patch bytes and the inventory read', async () => {
    const patch = '@@ -0,0 +1 @@\n+safe\n';
    const run = runner(patch, '1\t0\ta.ts\0' + '1\t0\tb.ts\0');
    const data = await scanStagedCredentials('/task', {
      run,
      limits: { totalBytes: patch.length },
    });
    expect(data.incomplete).toContain('byte limit');
    expect(run.mock.calls).toHaveLength(2);
    expect(run.mock.calls[0]?.[3]?.maxBuffer).toBe(STAGED_SCAN_LIMITS.inventoryBytes);
  });

  it('stops at the deadline without another patch read', async () => {
    vi.useFakeTimers();
    try {
      const run = runner('');
      const data = await scanStagedCredentials('/task', { run, limits: { timeoutMs: 0 } });
      expect(data.incomplete).toContain('time limit');
      expect(run.mock.calls).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('forwards the index and cancellation signal and refuses invalid UTF-8 bytes', async () => {
    const signal = new AbortController().signal;
    const run = runner('@@ -0,0 +1 @@\n+\xff\n');
    const data = await scanStagedCredentials('/task', {
      run,
      env: { GIT_INDEX_FILE: '/scratch' },
      signal,
    });
    expect(data.incomplete).toContain('unreadable');
    expect(
      run.mock.calls.every(
        ([, , env, io]) => env?.GIT_INDEX_FILE === '/scratch' && io?.signal === signal,
      ),
    ).toBe(true);
  });

  it('reuses all four scanner kinds with generated credentials', async () => {
    const lines = [
      `password = "${secret()}"`,
      `const id = "ghp_${randomBytes(18).toString('hex')}"`,
      '-----BEGIN PRIVATE KEY-----',
      `redis://:${secret()}@cache.example`,
    ];
    const patch = `@@ -0,0 +1,4 @@\n${lines.map((s) => '+' + s).join('\n')}\n`;
    const data = await scanStagedCredentials('/task', {
      run: runner(patch, '4\t0\tsrc/config.ts\0'),
    });
    expect(data.hits.map((h) => h.kind)).toEqual([
      'credential assignment',
      'provider key',
      'private key',
      'credential URL',
    ]);
    expect(data.incomplete).toEqual([]);
    for (const line of lines.slice(0, 2)) expect(JSON.stringify(data)).not.toContain(line);
  });
});

describe('staged preview Git semantics', () => {
  let repo: string;
  const identity = {
    GIT_AUTHOR_NAME: 'T',
    GIT_AUTHOR_EMAIL: 't@haive.local',
    GIT_COMMITTER_NAME: 'T',
    GIT_COMMITTER_EMAIL: 't@haive.local',
  };
  const git = async (args: string[]) => {
    const result = await gitRun(repo, args, identity);
    expect(result.code).toBe(0);
    return result.stdout.trim();
  };
  beforeAll(async () => {
    repo = await mkdtemp(path.join(os.tmpdir(), 'credential-preview-'));
    await git(['init', '-q', '-b', 'main']);
    await writeFileNoFollow(repo, 'seed.txt', 'safe\n');
    await git(['add', '-A']);
    await git(['commit', '-qm', 'seed']);
  });
  afterAll(async () => {
    await rm(repo, { recursive: true, force: true });
  });

  it('still finds a text secret after binaries larger than the injected text budget', async () => {
    const value = secret();
    const base = await git(['rev-parse', 'HEAD']);
    const files = Array.from({ length: 20 }, (_, i) => `a_binary_${i}.bin`);
    const payload = randomBytes(6 * 1024);
    payload[0] = 0;
    for (const file of files) await writeFileNoFollow(repo, file, payload);
    await writeFileNoFollow(repo, 'z_secret.ts', `password = "${value}"\n`);
    try {
      await git(['add', '-A']);
      // 20 probes of 6 KiB each would overrun a 16 KiB text budget if they were charged.
      const scan = await scanStagedCredentials(repo, {
        base,
        limits: { perFileBytes: 4 * 1024, totalBytes: 16 * 1024 },
      });
      expect(scan.hits).toEqual([{ file: 'z_secret.ts', line: 1, kind: 'credential assignment' }]);
      expect(scan.incomplete).toEqual(['binary']);
      expect(scan.files).toBe(1);
      expect(JSON.stringify(scan)).not.toContain(value);
    } finally {
      for (const file of [...files, 'z_secret.ts'])
        await rm(path.join(repo, file), { force: true });
      await git(['reset', '-q', 'HEAD']);
    }
  });

  it('spends no binary probe on a deleted binary', async () => {
    const value = secret();
    const start = await git(['rev-parse', 'HEAD']);
    const files = ['d_one.bin', 'd_two.bin'];
    const payload = randomBytes(1024);
    payload[0] = 0;
    for (const file of files) await writeFileNoFollow(repo, file, payload);
    try {
      await git(['add', '-A']);
      await git(['commit', '-qm', 'binaries to delete']);
      for (const file of files) await rm(path.join(repo, file));
      await writeFileNoFollow(repo, 'z_added.ts', `password = "${value}"\n`);
      await git(['add', '-A']);
      const scan = await scanStagedCredentials(repo, { limits: { maxBinaryProbes: 1 } });
      expect(scan.hits).toEqual([{ file: 'z_added.ts', line: 1, kind: 'credential assignment' }]);
      expect(scan.incomplete).toEqual([]);
      expect(scan).not.toHaveProperty('unprobed');
    } finally {
      await git(['reset', '-q', '--hard', start]);
    }
  });

  it.each(['-diff', 'binary'])(
    'finds committed task credentials with a clean index and %s attributes',
    async (attribute) => {
      const base = await git(['rev-parse', 'HEAD']);
      const value = secret();
      await writeFileNoFollow(repo, '.gitattributes', `*.txt ${attribute}\n`);
      await writeFileNoFollow(repo, 'committed.txt', `password = "${value}"\n`);
      await writeFileNoFollow(repo, 'true-binary.txt', Buffer.from([0, 1, attribute.length]));
      await git(['add', '-A']);
      await git(['commit', '-qm', 'task issue']);
      expect(await git(['status', '--porcelain'])).toBe('');
      const scan = await previewStagedCredentials(repo, [], { base });
      expect(scan.incomplete).toEqual(['binary']);
      expect(scan.hits).toEqual([
        { file: 'committed.txt', line: 1, kind: 'credential assignment' },
      ]);
      expect(JSON.stringify(scan)).not.toContain(value);
    },
  );

  it.each(['success', 'failure', 'abort'] as const)(
    'leaves the real index and scratch directory unchanged after %s',
    async (mode) => {
      const scratch = await mkdtemp(path.join(os.tmpdir(), 'credential-scratch-'));
      const saved = process.env.TMPDIR;
      const before = await git(['ls-files', '-s']);
      const indexBytes = (await readFileNoFollow(repo, '.git/index'))!.data;
      const controller = new AbortController();
      const run: typeof gitRun = async (cwd, args, env, io) => {
        const result = await gitRun(cwd, args, env, io);
        if (args.includes('add')) {
          // Model a writer interrupted after creating its companion lock.
          await writeFileNoFollow(scratch, `${path.basename(env!.GIT_INDEX_FILE!)}.lock`, '');
          if (mode === 'abort') controller.abort();
          if (mode === 'failure') return { code: 1, stdout: '', stderr: '' };
        }
        return result;
      };
      try {
        process.env.TMPDIR = scratch;
        const preview = previewStagedCredentials(repo, [], { run, signal: controller.signal });
        if (mode === 'abort') await expect(preview).rejects.toBeInstanceOf(TaskCancelledError);
        else expect((await preview).incomplete).toEqual(mode === 'failure' ? ['unreadable'] : []);
        expect(await readdir(scratch)).toEqual([]);
        expect(await git(['ls-files', '-s'])).toBe(before);
        expect((await readFileNoFollow(repo, '.git/index'))!.data).toEqual(indexBytes);
      } finally {
        if (saved === undefined) delete process.env.TMPDIR;
        else process.env.TMPDIR = saved;
        await rm(scratch, { recursive: true, force: true });
      }
    },
  );
});

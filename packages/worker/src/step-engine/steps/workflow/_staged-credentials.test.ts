import { randomBytes } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import {
  scanStagedCredentials,
  stagedCredentialsRow,
  STAGED_SCAN_LIMITS,
} from './_staged-credentials.js';
import type { gitRun } from '../../../repo/git-exec.js';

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
        `+password = "${value}"`,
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
  it('pins production limits', () => {
    expect(STAGED_SCAN_LIMITS).toEqual({
      maxFiles: 500,
      maxHits: 100,
      perFileBytes: 512 * 1024,
      totalBytes: 8 * 1024 * 1024,
      inventoryBytes: 2 * 1024 * 1024,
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

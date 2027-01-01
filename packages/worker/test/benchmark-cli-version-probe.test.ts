import { logger } from '@haive/shared';
import { randomBytes, randomUUID, createHash } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  CLI_VERSION_PROBE_MS,
  CLI_VERSION_PROBE_BYTES,
  probeCliVersion,
  observedVersionWithProbe,
} from '../src/benchmark/cli-version-probe.js';
import {
  ResourceJournal,
  containerReservations,
  resolveIdentity,
} from '../src/benchmark/resource-owner.js';
import { FakeEgressDocker } from './support/benchmark-egress-fake-docker.js';

// Captured as root, network none, empty HOME in haive-cli-sandbox:antigravity-installer-8dfd14e5f498f949.
// Source: DAY-1228/t836-evidence/measure-agy-version3.log; agy --version, exit 0.
const measured = '1.5.32\n';
const image = `sha256:${randomBytes(32).toString('hex')}`;
function world() {
  const fake = new FakeEgressDocker();
  fake.addImage(image);
  fake.attach = () => ({ stdout: measured });
  const journal = new ResourceJournal(
    resolveIdentity(
      { owner: 'observation', experiment: randomUUID(), observation: randomUUID() },
      'live_a',
    ),
  );
  return {
    fake,
    journal,
    input: {
      cli: 'antigravity',
      executable: 'agy',
      image,
      docker: fake.port,
      journal,
      containers: containerReservations(journal),
      limits: { timeoutMs: 100, maxOutputBytes: 32 },
    },
  };
}
afterEach(() => vi.useRealTimers());
describe('offline contestant CLI version', () => {
  it('measures only the exact image and publishes bounded provenance without mounts or credentials', async () => {
    const w = world();
    const ev = await probeCliVersion(w.input);
    expect(ev).toMatchObject({
      version: '1.5.32',
      image,
      executable: 'agy',
      exitCode: 0,
      outputSha256: createHash('sha256').update(measured).digest('hex'),
    });
    const args = w.fake.calls.find((a) => a[0] === 'create')!;
    expect(args).toContain(image);
    expect(args.slice(-1)).toEqual(['--version']);
    expect(args[args.indexOf('--network') + 1]).toBe('none');
    expect(args).not.toContain('--mount');
    expect(args).not.toContain('-v');
    const attached = w.fake.calls.findIndex((a) => a[0] === 'start');
    expect(w.fake.callOpts[attached]?.maxOutputBytes).toBe(32);
    expect(args[args.indexOf('--env') + 1]).toBe('HOME=/tmp');
    expect(w.fake.isEmpty()).toBe(true);
    expect(observedVersionWithProbe(Buffer.from(''), ev, image)).toBe('1.5.32');
    expect(observedVersionWithProbe(Buffer.from(''), ev, `sha256:${'b'.repeat(64)}`)).toBeNull();
  });
  it('prefers an existing stream version over a successful probe', async () => {
    const w = world();
    const ev = await probeCliVersion(w.input);
    expect(ev?.version).toBe('1.5.32');
    const stdout = Buffer.from(
      JSON.stringify({
        type: 'system',
        subtype: 'init',
        claude_code_version: '2.1.0',
      }),
    );
    expect(observedVersionWithProbe(stdout, ev, image)).toBe('2.1.0');
  });
  it.each([
    'claude-code',
    'openrouter',
    'muse',
    'zai',
    'ollama',
    'codex',
    'codex-app-server',
    'gemini',
    'grok',
    'amp',
  ])('does not probe %s', async (cli) => {
    const w = world();
    expect(await probeCliVersion({ ...w.input, cli })).toBeNull();
    expect(w.fake.calls).toEqual([]);
  });
  it.each(['', 'version 1.5.32\n', '1.5.32\nextra', '1.5.32\n\n', '1'.repeat(30) + '.5.32\n'])(
    'refuses missing, malformed or oversized stdout %j',
    async (stdout) => {
      const w = world();
      w.fake.attach = () => ({ stdout });
      const ev = await probeCliVersion(w.input);
      expect(ev?.version).toBeNull();
      expect(observedVersionWithProbe(Buffer.alloc(0), ev, image)).toBeNull();
      expect(w.fake.isEmpty()).toBe(true);
    },
  );
  it.each(['nonzero', 'timeout', 'overflow', 'cancelled'])('refuses %s', async (kind) => {
    const w = world();
    const controller = new AbortController();
    w.fake.rewrite = (a, r) => {
      if (a[0] !== 'start') return r;
      if (kind === 'cancelled') controller.abort();
      return {
        ...r,
        exitCode: kind === 'nonzero' ? 1 : r.exitCode,
        timedOut: kind === 'timeout',
        outputLimited: kind === 'overflow',
      };
    };
    const ev = await probeCliVersion({ ...w.input, signal: controller.signal });
    expect(ev?.version).toBeNull();
    expect(ev).toMatchObject({
      failure: {
        nonzero: 'non_zero_exit',
        timeout: 'timeout',
        overflow: 'oversized',
        cancelled: 'cancelled',
      }[kind],
    });
    expect(w.fake.isEmpty()).toBe(true);
  });
  it.each(['create', 'start'])('bounds a hanging %s and cleans a late completion', async (verb) => {
    vi.useFakeTimers();
    const w = world();
    const hook = {
      match: (a: string[]) => a[0] === verb,
      action: 'late' as const,
      release: undefined as (() => void) | undefined,
    };
    w.fake.hooks.push(hook);
    const running = probeCliVersion(w.input);
    for (let i = 0; i < 50 && !hook.release; i++) await Promise.resolve();
    expect(hook.release).toBeTypeOf('function');
    await vi.advanceTimersByTimeAsync(101);
    hook.release!();
    expect((await running)?.version).toBeNull();
    expect(w.fake.isEmpty()).toBe(true);
  });
  it('a pre-aborted probe creates nothing and stream version remains authoritative', async () => {
    const w = world();
    const ev = await probeCliVersion({ ...w.input, signal: AbortSignal.abort() });
    expect(ev?.version).toBeNull();
    expect(w.fake.calls).toEqual([]);
    const stdout = Buffer.from(
      JSON.stringify({ type: 'system', subtype: 'init', claude_code_version: '2.1.0' }),
    );
    expect(observedVersionWithProbe(stdout, ev, image)).toBe('2.1.0');
  });
  it.each(['create', 'start', 'format'])(
    'records %s failure and warns exactly once without output bytes',
    async (kind) => {
      const w = world();
      const warn = vi.spyOn(logger, 'warn').mockImplementation(() => undefined);
      if (kind === 'format') w.fake.attach = () => ({ stdout: 'private-output' });
      else w.fake.hooks.push({ match: (a) => a[0] === kind, action: 'fail' });
      try {
        const ev = await probeCliVersion(w.input);
        expect(ev).toMatchObject({
          failure: { create: 'create_failed', start: 'non_zero_exit', format: 'format_mismatch' }[
            kind
          ],
          version: null,
        });
        expect(warn).toHaveBeenCalledTimes(1);
        expect(warn.mock.calls[0]![0]).toMatchObject({
          failure: ev!.failure,
          outputSha256: ev!.outputSha256,
          outputBytes: ev!.outputBytes,
        });
        expect(JSON.stringify(warn.mock.calls)).not.toContain('private-output');
        expect(ev!.durationMs).toBeGreaterThanOrEqual(0);
      } finally {
        warn.mockRestore();
      }
    },
  );
  it('pins the production bounds', () => {
    expect(CLI_VERSION_PROBE_MS).toBe(5_000);
    expect(CLI_VERSION_PROBE_BYTES).toBe(256);
  });
  it.each(['image-tag', 'unmeasured-command'])(
    'refuses %s without running Docker',
    async (kind) => {
      const w = world();
      const ev = await probeCliVersion({
        ...w.input,
        ...(kind === 'image-tag' ? { image: 'agy:latest' } : { executable: 'different' }),
      });
      expect(ev?.version).toBeNull();
      expect(w.fake.calls).toEqual([]);
    },
  );
  it('a cancellation during cleanup invalidates the measurement', async () => {
    const w = world();
    const controller = new AbortController();
    w.fake.onCall = (a) => {
      if (a[0] === 'rm') controller.abort();
    };
    const ev = await probeCliVersion({ ...w.input, signal: controller.signal });
    expect(ev?.version).toBeNull();
    expect(w.fake.isEmpty()).toBe(true);
  });
  it('keeps the first failure when cleanup is then unverified', async () => {
    const w = world();
    w.fake.attach = () => ({ stdout: 'agy 2.0\n' });
    w.fake.hooks.push({ match: (a) => a[0] === 'rm', action: 'fail' });
    const ev = await probeCliVersion(w.input);
    expect(ev).toMatchObject({ version: null, failure: 'format_mismatch' });
    w.fake.hooks.length = 0;
    for (const c of [...w.fake.containers]) await w.fake.port(['rm', '-f', '-v', c.id]);
    expect(w.fake.isEmpty()).toBe(true);
  });
  it('unverified cleanup invalidates the measurement and retains the journal intent', async () => {
    const w = world();
    w.fake.hooks.push({ match: (a) => a[0] === 'rm', action: 'fail' });
    const ev = await probeCliVersion(w.input);
    expect(ev?.version).toBeNull();
    expect(ev).toMatchObject({ failure: 'cleanup_unverified' });
    expect(w.journal.entries().some((e) => e.status !== 'removed')).toBe(true);
    w.fake.hooks.length = 0;
    for (const c of [...w.fake.containers]) await w.fake.port(['rm', '-f', '-v', c.id]);
    expect(w.fake.isEmpty()).toBe(true);
  });
});

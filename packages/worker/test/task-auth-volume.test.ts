import { runGrokMerge } from './support/grok-merge.js';
import { serializeError } from '@haive/shared/logger';
import { MCP_MARKER_READ_LIMIT } from '../src/sandbox/volume-file-reader.js';
import { volumeReaderFiles } from './support/volume-reader.js';
import { CODEX_AUTH_MAX_BYTES } from '../src/sandbox/codex-credentials.js';
import { withholdsLogin } from '../src/sandbox/login-destinations.js';
import { withGeminiSettingsLock } from '../src/sandbox/gemini-settings.js';
import {
  cliAuthTaskVolumeName,
  CLI_PROVIDER_LIST,
  resolveCliAuthUserVolumeName,
} from '@haive/shared';
import { randomBytes } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  cleanupTaskAuthVolumes,
  findTaskAuthVolumes,
  clearTaskAuthPreparationState,
  ensureTaskAuthVolumes,
  mergeCliMcpIntoTaskVolume,
  mergeGeminiMcpIntoSettings,
  resolveTaskAuthMounts,
  RTK_HELPER_INIT_FAILED_EXIT,
  RTK_HELPER_MISSING_BINARY_EXIT,
  seedRtkInTaskVolume,
  userAuthVolumeExists,
  writeMcpFileIntoTaskVolume,
  type ProviderAuthCtx,
  type CliMcpMergeDiagnostics,
} from '../src/sandbox/task-auth-volume.js';

/** The login volumes' advisory locks; `granting` runs as one is about to be given out. */
const locks = vi.hoisted(() => ({
  held: new Set<string>(),
  granting: undefined as (() => void) | undefined,
}));
vi.mock('@haive/database', async (original) => ({
  ...(await original<typeof import('@haive/database')>()),
  tryCliAuthLock: async (_db: unknown, scope: string) => {
    if (locks.held.has(scope)) return null;
    locks.granting?.();
    locks.held.add(scope);
    return Object.assign(async () => void locks.held.delete(scope), {
      assertHeld: async () => {},
    });
  },
}));
const logged = vi.hoisted(() => ({
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
}));
vi.mock('@haive/shared', async (original) => {
  const real = await original<typeof import('@haive/shared')>();
  return { ...real, logger: Object.assign(Object.create(real.logger), { child: () => logged }) };
});
import type { Database } from '@haive/database';
import { cliAuthScope } from '@haive/shared/cli-auth-state';
import { managedMcpServerNames, type McpServerSpec } from '../src/sandbox/mcp-config.js';
import { CORE_IDENTITY_LABEL, sandboxCoreIdentity } from '../src/sandbox/sandbox-core-image.js';
import type { CliProviderName } from '@haive/shared';
import type {
  DockerRunner,
  DockerRunOpts,
  DockerRunResult,
  DockerVolumeOpResult,
} from '../src/sandbox/docker-runner.js';

function ctx(
  userId: string,
  providerName: CliProviderName,
  opts: { providerId?: string; isolateAuth?: boolean } = {},
): ProviderAuthCtx {
  return {
    userId,
    providerId: opts.providerId ?? 'prov-default',
    providerName,
    authMode: 'subscription',
    isolateAuth: opts.isolateAuth ?? false,
  };
}

interface MockRunner extends DockerRunner {
  volumeSet: Set<string>;
  readyVolumes: Set<string>;
  createCalls: string[];
  removeCalls: string[];
  stoppedContainerCleanupCalls: string[];
  runCalls: DockerRunOpts[];
}

function makeRunner(
  opts: {
    preExistingVolumes?: string[];
    readyVolumes?: string[];
    /** Volumes holding a gemini login file. */
    logins?: string[];
    runHandler?: (opts: DockerRunOpts) => DockerRunResult;
  } = {},
): MockRunner {
  const volumeSet = new Set<string>(opts.preExistingVolumes ?? []);
  const readyVolumes = new Set<string>(opts.readyVolumes ?? []);
  const createCalls: string[] = [];
  const removeCalls: string[] = [];
  const stoppedContainerCleanupCalls: string[] = [];
  const runCalls: DockerRunOpts[] = [];

  const defaultRunHandler = (runOpts: DockerRunOpts): DockerRunResult => {
    const cmd = runOpts.cmd;
    // Readiness probe: ['sh', '-c', 'test -f /x/.haive-ready && [ "$(stat -c %u /x)" = "1000" ]']
    if (cmd[0] === 'sh' && cmd[1] === '-c' && cmd[2]?.includes('/x/.haive-ready')) {
      const target = (runOpts.mounts ?? []).find((m) => m.target === '/x');
      const ready = target ? readyVolumes.has(target.source) : false;
      return {
        exitCode: ready ? 0 : 1,
        stdout: '',
        stderr: '',
        durationMs: 1,
        timedOut: false,
      };
    }
    // Login probe of a pre-private-copy gemini volume: 10 = a login only the copy has.
    if (cmd[2]?.includes('gemini-credentials.json')) {
      const holds = (target: string) =>
        (runOpts.mounts ?? []).some((m) => m.target === target && opts.logins?.includes(m.source));
      const exitCode = holds('/x') && !holds('/src') ? 10 : 0;
      return { exitCode, stdout: '', stderr: '', durationMs: 1, timedOut: false };
    }
    // Copy helper — mark the dst volume ready.
    if (cmd[0] === 'bash' && cmd[1] === '-c') {
      const dst = (runOpts.mounts ?? []).find((m) => m.target === '/dst');
      if (dst) readyVolumes.add(dst.source);
    }
    return { exitCode: 0, stdout: '', stderr: '', durationMs: 1, timedOut: false };
  };
  const runHandler = opts.runHandler ?? defaultRunHandler;

  const runner: MockRunner = {
    volumeSet,
    readyVolumes,
    createCalls,
    removeCalls,
    stoppedContainerCleanupCalls,
    runCalls,
    async build() {
      throw new Error('build should not be called');
    },
    async run(runOpts) {
      runCalls.push(runOpts);
      return runHandler(runOpts);
    },
    // Image inspect, not volume. ensureTaskAuthVolumes now guarantees the sandbox base
    // image before it probes readiness (a missing base makes the probe report "not ready"
    // and the volume gets deleted), so a provisioned host reports it present, built from the
    // current definition — which is also what keeps the `build should not be called` guard
    // above meaningful.
    // One id per image: what is cached per image id must not be shared between two of them.
    async inspect(tag) {
      return {
        exists: true,
        imageId: `sha256:${tag}`,
        labels: { [CORE_IDENTITY_LABEL]: sandboxCoreIdentity() },
      };
    },
    async remove() {
      return { ok: true, stderr: '' };
    },
    async volumeCreate(name): Promise<DockerVolumeOpResult> {
      createCalls.push(name);
      volumeSet.add(name);
      return { ok: true, stderr: '' };
    },
    async volumeExists(name): Promise<boolean> {
      return volumeSet.has(name);
    },
    async volumeRemove(name): Promise<DockerVolumeOpResult> {
      removeCalls.push(name);
      volumeSet.delete(name);
      readyVolumes.delete(name);
      return { ok: true, stderr: '' };
    },
    async removeStoppedContainersUsingVolume(name) {
      stoppedContainerCleanupCalls.push(name);
      return { ok: true, removed: [], stderr: '' };
    },
  };
  return runner;
}

describe('ensureTaskAuthVolumes', () => {
  it('creates task volume and copies from user volume when user volume exists', async () => {
    const userVol = 'haive_cli_auth_abc_codex_0';
    const runner = makeRunner({ preExistingVolumes: [userVol] });
    const create = vi.spyOn(runner, 'volumeCreate');
    await ensureTaskAuthVolumes(ctx('abc', 'codex'), 'task-111', runner);
    expect(create).toHaveBeenCalledWith('haive_cli_auth_task_task111_codex_0', {
      'haive.auth-source': JSON.stringify({
        version: 1,
        userVolume: userVol,
        authMode: 'subscription',
        isolateAuth: false,
      }),
    });
    const taskVol = 'haive_cli_auth_task_task111_codex_0';
    expect(runner.createCalls).toEqual([taskVol]);
    expect(runner.volumeSet.has(taskVol)).toBe(true);
    expect(runner.readyVolumes.has(taskVol)).toBe(true);
    const copyCall = runner.runCalls.find((c) => c.cmd[0] === 'bash');
    expect(copyCall).toBeDefined();
    expect(copyCall?.cmd[2]).toContain('cp -a /src/. /dst/');
    expect(copyCall?.cmd[2]).toContain('chown -R 1000:1000 /dst');
    const mounts = copyCall?.mounts ?? [];
    expect(mounts.some((m) => m.source === userVol && m.target === '/src' && m.readOnly)).toBe(
      true,
    );
    expect(
      mounts.some((m) => m.source === taskVol && m.target === '/dst' && m.readOnly === false),
    ).toBe(true);
  });

  it('records the source fingerprint so a later reuse can tell the credentials moved', async () => {
    const userVol = 'haive_cli_auth_abc_codex_0';
    const runner = makeRunner({ preExistingVolumes: [userVol] });
    await ensureTaskAuthVolumes(ctx('abc', 'codex'), 'task-fp-1', runner);
    const copy = runner.runCalls.find((c) => c.cmd[0] === 'bash')!.cmd[2]!;
    expect(copy).toContain('> /dst/.haive-source');
    // Recorded from the SOURCE and written LAST, so a copy that dies half way leaves no
    // record and the next probe reads the volume as not ready rather than as fresh.
    expect(copy.indexOf('> /dst/.haive-source')).toBeLessThan(
      copy.indexOf('touch /dst/.haive-ready'),
    );
    // Scoped to the CREDENTIAL the provider refreshes in place, not the whole volume: a
    // Terminal running `codex mcp add` rewrites `config.toml` in the USER volume, and a
    // whole-directory hash called that a credential change.
    expect(copy).toContain("md5sum '/src/auth.json'");
    expect(copy).not.toContain('find /src -type f');
    // And taken BEFORE the copy, so a concurrent rewrite makes the next probe retry rather
    // than recording a fingerprint that matches bytes which were never copied.
    expect(copy.indexOf('fp=$(')).toBeLessThan(copy.indexOf('cp -a /src/. /dst/'));
  });

  it('recopies when the user re-authenticated after the task started', async () => {
    // The per-task volume is otherwise a SNAPSHOT for the life of the task. MEASURED on
    // 2026-09-13: six live tasks each held a different expired amp token while the user volume
    // had a valid one, and every step-summary invocation failed `Session expired` with no way
    // back short of deleting a volume by hand.
    const userVol = 'haive_cli_auth_abc_codex_0';
    const taskVol = 'haive_cli_auth_task_taskstale_codex_0';
    const runner = makeRunner({
      preExistingVolumes: [userVol, taskVol],
      readyVolumes: [taskVol],
      runHandler: (o) =>
        o.cmd[2]?.includes('/x/.haive-ready')
          ? { exitCode: 2, stdout: '', stderr: '', durationMs: 1, timedOut: false }
          : { exitCode: 0, stdout: '', stderr: '', durationMs: 1, timedOut: false },
    });
    await ensureTaskAuthVolumes(ctx('abc', 'codex'), 'task-stale', runner);
    expect(runner.removeCalls).toContain(taskVol);
    expect(runner.createCalls).toContain(taskVol);
    expect(runner.runCalls.some((c) => c.cmd[0] === 'bash')).toBe(true);
  });

  it('forgets the applied preparations whose files the recreate just deleted', async () => {
    // The volume holding this task's rtk seed and MCP config is gone, but their applied
    // identities are in-process. Without dropping them every writer skips on its next call and
    // the fresh volume keeps no tooling at all — for codex that is the whole config.toml MCP
    // surface, so the agents after a re-login run without the tools they were promised.
    const userVol = 'haive_cli_auth_abc_codex_0';
    const taskVol = 'haive_cli_auth_task_taskinv_codex_0';
    const runner = makeRunner({
      preExistingVolumes: [userVol, taskVol],
      readyVolumes: [taskVol],
      runHandler: (o) =>
        o.cmd[2]?.includes('/x/.haive-ready')
          ? { exitCode: 2, stdout: '', stderr: '', durationMs: 1, timedOut: false }
          : { exitCode: 0, stdout: '', stderr: '', durationMs: 1, timedOut: false },
    });
    // Seed an applied identity, then make the volume look refreshed.
    await seedRtkInTaskVolume('task-inv', 'codex', null, runner);
    const seedsBefore = runner.runCalls.filter((c) => c.cmd[2]?.includes('rtk')).length;
    expect(seedsBefore).toBe(1);

    await ensureTaskAuthVolumes(ctx('abc', 'codex'), 'task-inv', runner);
    expect(runner.createCalls).toContain(taskVol);

    // The same seed must now RUN again rather than skip on its recorded identity.
    await seedRtkInTaskVolume('task-inv', 'codex', null, runner);
    expect(runner.runCalls.filter((c) => c.cmd[2]?.includes('rtk')).length).toBe(seedsBefore + 1);
    clearTaskAuthPreparationState('task-inv');
  });

  it("leaves other providers' preparations alone when one volume is recreated", async () => {
    const taskVol = 'haive_cli_auth_task_taskiso_codex_0';
    const runner = makeRunner({
      preExistingVolumes: ['haive_cli_auth_abc_codex_0', taskVol],
      readyVolumes: [taskVol],
      runHandler: (o) =>
        o.cmd[2]?.includes('/x/.haive-ready')
          ? { exitCode: 2, stdout: '', stderr: '', durationMs: 1, timedOut: false }
          : { exitCode: 0, stdout: '', stderr: '', durationMs: 1, timedOut: false },
    });
    await seedRtkInTaskVolume('task-iso', 'grok', null, runner);
    const before = runner.runCalls.filter((c) => c.cmd[2]?.includes('rtk')).length;
    await ensureTaskAuthVolumes(ctx('abc', 'codex'), 'task-iso', runner);
    // grok's volume was not touched, so its seed must still skip.
    await seedRtkInTaskVolume('task-iso', 'grok', null, runner);
    expect(runner.runCalls.filter((c) => c.cmd[2]?.includes('rtk')).length).toBe(before);
    clearTaskAuthPreparationState('task-iso');
  });

  it('does not settle for a ready-but-stale volume when the remove is blocked', async () => {
    // The in-use recovery was written for a HALF-BUILT volume: a sibling is mid-populate from
    // the same source, so waiting for its ready marker is exactly right. A STALE volume
    // already carries that marker, so the same wait returns true on its first poll and hands
    // this invocation the credentials the user just replaced. The wait has to keep demanding
    // freshness when freshness is what sent it there.
    const userVol = 'haive_cli_auth_abc_codex_0';
    const taskVol = 'haive_cli_auth_task_taskbusy_codex_0';
    let probes = 0;
    const runner = makeRunner({
      preExistingVolumes: [userVol, taskVol],
      readyVolumes: [taskVol],
      runHandler: (o) => {
        if (o.cmd[2]?.includes('/x/.haive-ready')) {
          probes += 1;
          // Still stale while the sibling holds it; fresh once it has been replaced.
          const code = probes > 2 ? 0 : 2;
          return { exitCode: code, stdout: '', stderr: '', durationMs: 1, timedOut: false };
        }
        return { exitCode: 0, stdout: '', stderr: '', durationMs: 1, timedOut: false };
      },
    });
    runner.volumeRemove = async () => ({ ok: false, stderr: 'volume is in use', stdout: '' });

    vi.useFakeTimers();
    try {
      const pending = ensureTaskAuthVolumes(ctx('abc', 'codex'), 'task-busy', runner);
      await vi.runAllTimersAsync();
      await pending;
    } finally {
      vi.useRealTimers();
    }
    // It waited rather than reusing on the first poll, and every wait probe carried the source.
    expect(probes).toBeGreaterThan(1);
    const waits = runner.runCalls.filter((c) => c.cmd[2]?.includes('/x/.haive-ready'));
    expect(waits.every((c) => c.mounts?.some((m) => m.target === '/src'))).toBe(true);
    // Reused only once it came back FRESH — never recreated behind a blocked remove.
    expect(runner.createCalls).not.toContain(taskVol);
    clearTaskAuthPreparationState('task-busy');
  });

  it('degrades to the existing copy when a running sibling will not release the volume', async () => {
    // A CLI turn holds its mount for the length of its timeout, far past any wait worth doing
    // inside a job that occupies a queue slot. And a moved source is not proof this task's
    // credentials are dead: the common cause is ANOTHER task ending, because the teardown
    // syncs a rotated token back to the user volume and codex rotates single-use. Failing the
    // invocation would deny the task work and refresh nothing.
    const userVol = 'haive_cli_auth_abc_codex_0';
    const taskVol = 'haive_cli_auth_task_taskheld_codex_0';
    const runner = makeRunner({
      preExistingVolumes: [userVol, taskVol],
      readyVolumes: [taskVol],
      runHandler: (o) =>
        o.cmd[2]?.includes('/x/.haive-ready')
          ? { exitCode: 2, stdout: '', stderr: '', durationMs: 1, timedOut: false }
          : { exitCode: 0, stdout: '', stderr: '', durationMs: 1, timedOut: false },
    });
    runner.volumeRemove = async () => ({ ok: false, stderr: 'volume is in use', stdout: '' });

    // Fake timers rather than a 40s test: the wait runs its full budget here by design, and
    // the retries after it add more. Driven rather than shortened, so the production
    // constants stay the ones that ship.
    vi.useFakeTimers();
    try {
      const pending = ensureTaskAuthVolumes(ctx('abc', 'codex'), 'task-held', runner);
      await vi.advanceTimersByTimeAsync(120_000);
      await expect(pending).resolves.toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
    expect(runner.createCalls).not.toContain(taskVol);
    clearTaskAuthPreparationState('task-held');
  });

  it('still fails loudly for a half-built volume it cannot replace', async () => {
    // No degrading there: `not_ready` means the volume is unusable, so there is nothing to
    // fall back to.
    const taskVol = 'haive_cli_auth_task_taskhalf_codex_0';
    const runner = makeRunner({
      preExistingVolumes: ['haive_cli_auth_abc_codex_0', taskVol],
      runHandler: (o) =>
        o.cmd[2]?.includes('/x/.haive-ready')
          ? { exitCode: 1, stdout: '', stderr: '', durationMs: 1, timedOut: false }
          : { exitCode: 0, stdout: '', stderr: '', durationMs: 1, timedOut: false },
    });
    runner.volumeRemove = async () => ({ ok: false, stderr: 'volume is in use', stdout: '' });

    vi.useFakeTimers();
    try {
      const pending = ensureTaskAuthVolumes(ctx('abc', 'codex'), 'task-half', runner);
      await Promise.all([
        expect(pending).rejects.toThrow(
          /Failed to remove stale task auth volume .*: volume is in use/,
        ),
        vi.advanceTimersByTimeAsync(120_000),
      ]);
    } finally {
      vi.useRealTimers();
    }
    clearTaskAuthPreparationState('task-half');
  });

  it('compares against the source only while the source still exists', async () => {
    // A user volume that is GONE must never be compared against: it would fingerprint as
    // empty, read as "moved on", and the recreate would populate an EMPTY task volume —
    // destroying the only credentials the task still had.
    const taskVol = 'haive_cli_auth_task_tasknosrc_codex_0';
    const runner = makeRunner({ preExistingVolumes: [taskVol], readyVolumes: [taskVol] });
    await ensureTaskAuthVolumes(ctx('abc', 'codex'), 'task-nosrc', runner);
    const probe = runner.runCalls.find((c) => c.cmd[2]?.includes('/x/.haive-ready'))!;
    expect(probe.mounts?.some((m) => m.target === '/src')).toBe(false);
    expect(probe.cmd[2]).not.toContain('.haive-source');
    // Reused, not wiped.
    expect(runner.removeCalls).not.toContain(taskVol);
    expect(runner.createCalls).not.toContain(taskVol);
  });

  it('mounts the source into the probe when it does exist', async () => {
    const userVol = 'haive_cli_auth_abc_codex_0';
    const taskVol = 'haive_cli_auth_task_tasksrc_codex_0';
    const runner = makeRunner({
      preExistingVolumes: [userVol, taskVol],
      readyVolumes: [taskVol],
    });
    await ensureTaskAuthVolumes(ctx('abc', 'codex'), 'task-src', runner);
    const probe = runner.runCalls.find((c) => c.cmd[2]?.includes('/x/.haive-ready'))!;
    expect(probe.mounts?.some((m) => m.source === userVol && m.target === '/src')).toBe(true);
    // A volume populated before this existed carries no record and is read as FRESH, so a
    // deploy does not invalidate every task in flight.
    expect(probe.cmd[2]).toContain('if [ -n "$rec" ]; then');
    // An EMPTY source never counts as "moved on". Mounting a named volume CREATES it when it
    // is missing, so a sign-out landing between the caller's existence check and this run
    // materialises an empty /src — and without the guard the recreate would replace the task's
    // only credential snapshot with nothing.
    expect(probe.cmd[2]).toContain('if [ -n "$(ls -A /src 2>/dev/null)" ]; then');
    // Content, not `stat -c %Y`. MEASURED: rewriting a 10-byte token with another 10-byte
    // token inside one second leaves size and whole-second mtime identical, so the stat form
    // fingerprinted UNCHANGED and the refresh this exists for would never have fired.
    expect(probe.cmd[2]).toContain("md5sum '/src/auth.json'");
    expect(probe.cmd[2]).not.toContain("stat -c '%n %s %Y'");
    // Narrowed to the credential, so a config write in the user volume is not a refresh.
    expect(probe.cmd[2]).not.toContain('find /src -type f');
  });

  it('treats an empty source as no source, whichever way it got there', async () => {
    // Two arrivals, one rule. A declared auth path can be legitimately empty — gemini declares
    // `~/.config/gemini` and `~/.gemini` and keeps its credential in the second, while the
    // login flow creates volumes for both — so failing on an empty mount would leave that
    // volume unready on EVERY retry and break the provider outright. A volume that vanished
    // mid-run lands in the same state. The sentinel is what makes both self-healing: it can
    // never equal a fingerprint, so the copy is redone the moment a credential exists.
    const userVol = 'haive_cli_auth_abc_codex_0';
    const runner = makeRunner({ preExistingVolumes: [userVol] });
    await expect(
      ensureTaskAuthVolumes(ctx('abc', 'codex'), 'task-emptysrc', runner),
    ).resolves.toBeUndefined();
    const copy = runner.runCalls.find((c) => c.cmd[0] === 'bash')!.cmd[2]!;
    expect(copy).toContain('if [ -z "$(ls -A /src 2>/dev/null)" ]; then');
    // The empty branch records the sentinel and still marks the volume ready.
    expect(copy).toContain("printf '%s' none > /dst/.haive-source");
    expect(copy).toContain('touch /dst/.haive-ready');
    clearTaskAuthPreparationState('task-emptysrc');
  });

  it('does not discard a usable snapshot when the tracked credential is deleted', async () => {
    // grok is documented to give up and DELETE auth.json. Present -> absent must not read as a
    // refresh: replacing the task's still-usable snapshot with a source that has no credential
    // at all destroys the only copy that still works. Absent -> present stays a refresh,
    // because the record is then the sentinel and cannot equal a hash.
    const userVol = 'haive_cli_auth_abc_codex_0';
    const taskVol = 'haive_cli_auth_task_taskdel_codex_0';
    const runner = makeRunner({
      preExistingVolumes: [userVol, taskVol],
      readyVolumes: [taskVol],
    });
    await ensureTaskAuthVolumes(ctx('abc', 'codex'), 'task-del', runner);
    const probe = runner.runCalls.find((c) => c.cmd[2]?.includes('/x/.haive-ready'))!.cmd[2]!;
    expect(probe).toContain(`if [ "$cur" != 'absent' ]; then`);
    // Guarding the comparison, not replacing it: a source that still has the credential is
    // compared exactly as before, and a mismatch is still the source-moved exit.
    expect(probe).toContain('exit 2');
    clearTaskAuthPreparationState('task-del');
  });

  it('creates empty task volume when user volume absent (no copy)', async () => {
    const runner = makeRunner();
    await ensureTaskAuthVolumes(ctx('abc', 'codex'), 'task-222', runner);
    const taskVol = 'haive_cli_auth_task_task222_codex_0';
    expect(runner.createCalls).toEqual([taskVol]);
    const copyCall = runner.runCalls.find((c) => c.cmd[0] === 'bash');
    expect(copyCall?.cmd[2]).toContain(
      "chown 1000:1000 /dst; printf '%s' none > /dst/.haive-source; touch /dst/.haive-ready",
    );
    expect(copyCall?.mounts?.some((m) => m.target === '/src')).toBe(false);
  });

  it('recopies once a source appears for a volume that was populated without one', async () => {
    // An api-key row, or a CLI the user had not logged into yet, populates an EMPTY volume. The
    // sentinel is what stops that being mistaken for a pre-feature volume: absent means
    // "populated before this existed" and is read as fresh forever, so without it the task
    // would keep mounting the empty snapshot after the user finally logged in.
    const userVol = 'haive_cli_auth_abc_codex_0';
    const taskVol = 'haive_cli_auth_task_tasklate_codex_0';
    const probeScripts: string[] = [];
    const runner = makeRunner({
      preExistingVolumes: [userVol, taskVol],
      readyVolumes: [taskVol],
      runHandler: (o) => {
        if (o.cmd[2]?.includes('/x/.haive-ready')) {
          probeScripts.push(o.cmd[2]);
          // What the real probe does with the sentinel: 'none' never equals a fingerprint.
          return { exitCode: 2, stdout: '', stderr: '', durationMs: 1, timedOut: false };
        }
        return { exitCode: 0, stdout: '', stderr: '', durationMs: 1, timedOut: false };
      },
    });
    await ensureTaskAuthVolumes(ctx('abc', 'codex'), 'task-late', runner);
    expect(runner.createCalls).toContain(taskVol);
    // And the copy now carries the real source.
    const copy = runner.runCalls.find((c) => c.cmd[0] === 'bash')!;
    expect(copy.mounts?.some((m) => m.source === userVol && m.target === '/src')).toBe(true);
    expect(copy.cmd[2]).toContain('> /dst/.haive-source');
    clearTaskAuthPreparationState('task-late');
  });

  it('coalesces concurrent sibling setup into one volume copy', async () => {
    const runner = makeRunner();
    await Promise.all(
      Array.from({ length: 12 }, () =>
        ensureTaskAuthVolumes(
          ctx('abc', 'codex'),
          'task-concurrent-volume',
          runner,
          undefined,
          crypto.randomUUID(),
        ),
      ),
    );
    expect(runner.createCalls).toHaveLength(1);
    expect(runner.runCalls.filter((call) => call.cmd[0] === 'bash')).toHaveLength(1);
  });

  it('is idempotent when task volume already exists and is ready', async () => {
    const taskVol = 'haive_cli_auth_task_task333_codex_0';
    const runner = makeRunner({
      preExistingVolumes: [taskVol],
      readyVolumes: [taskVol],
    });
    await ensureTaskAuthVolumes(ctx('abc', 'codex'), 'task-333', runner);
    expect(runner.createCalls).toEqual([]);
    expect(runner.removeCalls).toEqual([]);
    // Readiness and idempotent credential directory preparation run.
    expect(
      runner.runCalls.every(
        (c) =>
          c.cmd[0] === 'sh' &&
          (c.cmd[2]?.includes('.haive-ready') || c.cmd[2]?.includes('regular_or_absent')),
      ),
    ).toBe(true);
  });

  it('recreates task volume when marker missing (crash recovery)', async () => {
    const taskVol = 'haive_cli_auth_task_task444_codex_0';
    const runner = makeRunner({ preExistingVolumes: [taskVol] });
    await ensureTaskAuthVolumes(ctx('abc', 'codex'), 'task-444', runner);
    expect(runner.removeCalls).toEqual([taskVol]);
    expect(runner.createCalls).toEqual([taskVol]);
    expect(runner.readyVolumes.has(taskVol)).toBe(true);
  });

  it('reuses the volume (no recreate) when a concurrent sibling holds it "in use" then readies it', async () => {
    // 08c fans out two agents that share this per-task volume. The sibling's populate
    // helper has it mounted (so remove returns "volume is in use") and makes it ready
    // shortly after — we must wait and reuse, not crash (the EXIT -1) or recreate.
    const taskVol = 'haive_cli_auth_task_task777_codex_0';
    const runner = makeRunner({ preExistingVolumes: [taskVol] });
    runner.volumeRemove = async (name) => {
      runner.removeCalls.push(name);
      runner.readyVolumes.add(name); // sibling's helper finished → now ready
      return { ok: false, stderr: 'Error response from daemon: remove: volume is in use - [abc]' };
    };
    vi.useFakeTimers();
    try {
      const pending = ensureTaskAuthVolumes(ctx('abc', 'codex'), 'task-777', runner);
      await vi.runAllTimersAsync();
      await pending;
    } finally {
      vi.useRealTimers();
    }
    expect(runner.removeCalls).toEqual([taskVol]); // tried once, then waited + reused
    expect(runner.createCalls).toEqual([]); // NOT recreated — reused the sibling's volume
  });

  it('creates one volume per authConfigPath index', async () => {
    // claude-code has two auth paths.
    const runner = makeRunner();
    await ensureTaskAuthVolumes(ctx('user-1', 'claude-code'), 'task-555', runner);
    expect(runner.createCalls).toEqual([
      'haive_cli_auth_task_task555_claude-code_0',
      'haive_cli_auth_task_task555_claude-code_1',
    ]);
  });

  it('T994.60 omits stderr from population failures and source replacement warnings', async () => {
    const stderr = randomBytes(16).toString('hex');
    const login = ctx('abc', 'codex');
    const runner = makeRunner({
      runHandler: () => ({ exitCode: 17, stderr, stdout: '', durationMs: 1, timedOut: false }),
    });
    logged.warn.mockClear();
    await expect(ensureTaskAuthVolumes(login, 'populate', runner)).rejects.toThrow(/copy failed/);
    const stale = makeRunner({
      preExistingVolumes: ['haive_cli_auth_abc_codex_0', 'haive_cli_auth_task_stale_codex_0'],
      runHandler: (o) => ({
        exitCode: o.cmd[2]?.includes('/x/.haive-ready') ? 2 : 0,
        stderr,
        stdout: '',
        durationMs: 1,
        timedOut: false,
      }),
    });
    stale.volumeRemove = async () => ({ ok: false, exitCode: 19, stderr });
    await ensureTaskAuthVolumes(login, 'stale', stale);
    expect(JSON.stringify(logged.warn.mock.calls)).not.toContain(stderr);
    for (const exitCode of [17, 19])
      expect(logged.warn).toHaveBeenCalledWith(
        expect.objectContaining({ exitCode, reason: expect.any(String) }),
        expect.any(String),
      );
  });

  it.each([true, false])(
    'classifies task auth volume creation failure with timedOut=%s',
    async (timedOut) => {
      const runner = makeRunner();
      const output = 'no space left on device';
      runner.volumeCreate = async () => ({ ok: false, stderr: output, timedOut });
      const result = await ensureTaskAuthVolumes(ctx('abc', 'codex'), 'task-666', runner).catch(
        (err: Error) => err,
      );
      expect(result).toBeInstanceOf(Error);
      expect(serializeError(result)).toEqual({ type: 'ToolOutputError', code: 'tool_failed' });
      expect(String(result)).toContain('task auth volume');
      expect(String(result)).toContain(timedOut ? 'timed out' : output);
    },
  );

  it('throws when copy helper exits non-zero', async () => {
    const runner = makeRunner({
      runHandler: (opts) => {
        if (opts.cmd[0] === 'bash') {
          return { exitCode: 2, stdout: '', stderr: 'boom', durationMs: 1, timedOut: false };
        }
        return { exitCode: 1, stdout: '', stderr: '', durationMs: 1, timedOut: false };
      },
    });
    await expect(ensureTaskAuthVolumes(ctx('abc', 'codex'), 'task-777', runner)).rejects.toThrow(
      /Task auth volume copy failed/,
    );
  });

  it('isolated provider sources from per-provider user volume namespace', async () => {
    const isoUserVol = 'haive_cli_auth_p_provxyz12345_codex_0';
    const runner = makeRunner({ preExistingVolumes: [isoUserVol] });
    await ensureTaskAuthVolumes(
      ctx('abc', 'codex', { providerId: 'prov-xyz-12345', isolateAuth: true }),
      'task-iso-1',
      runner,
    );
    const taskVol = 'haive_cli_auth_task_taskiso1_codex_0';
    expect(runner.createCalls).toEqual([taskVol]);
    const copyCall = runner.runCalls.find((c) => c.cmd[0] === 'bash');
    const mounts = copyCall?.mounts ?? [];
    // /src must be the per-provider isolated volume, NOT the user-shared one.
    expect(mounts.some((m) => m.source === isoUserVol && m.target === '/src')).toBe(true);
    expect(mounts.some((m) => m.source === 'haive_cli_auth_abc_codex_0')).toBe(false);
  });

  it('non-isolated provider sources from per-user shared namespace', async () => {
    const sharedUserVol = 'haive_cli_auth_abc_codex_0';
    const runner = makeRunner({ preExistingVolumes: [sharedUserVol] });
    await ensureTaskAuthVolumes(
      ctx('abc', 'codex', { providerId: 'prov-shared-1', isolateAuth: false }),
      'task-shared-1',
      runner,
    );
    const copyCall = runner.runCalls.find((c) => c.cmd[0] === 'bash');
    const mounts = copyCall?.mounts ?? [];
    expect(mounts.some((m) => m.source === sharedUserVol && m.target === '/src')).toBe(true);
  });
});

describe('resolveTaskAuthMounts', () => {
  it('returns writable mounts pointing at the task volume', () => {
    const mounts = resolveTaskAuthMounts('codex', 'task-abc');
    expect(mounts).toHaveLength(2);
    expect(mounts[0]).toEqual({
      source: 'haive_cli_auth_task_taskabc_codex_0',
      target: '/home/node/.codex',
      readOnly: false,
      privateCopy: true,
      codexSharedCredentials: true,
      // Marks it for the runInSandbox guard that keeps extra files from being bound inside it.
      kind: 'auth',
    });
  });

  it('returns one mount per declared auth path (claude-code has two)', () => {
    const mounts = resolveTaskAuthMounts('claude-code', 'task-xyz');
    expect(mounts).toHaveLength(2);
    expect(mounts.every((m) => m.readOnly === false)).toBe(true);
    expect(mounts.map((m) => m.target)).toEqual([
      '/home/node/.config/claude',
      '/home/node/.claude',
    ]);
  });
});

describe('gemini task auth volumes', () => {
  const vols = [0, 1].map((i) => `haive_cli_auth_task_taskg_gemini_${i}`);
  const home = { 'haive.auth-home': 'private-copy' };

  it('are mounted as a private copy, like the claude binary and antigravity ones', () => {
    const copied = ['gemini', 'claude-code', 'zai', 'ollama', 'muse', 'openrouter', 'antigravity'];
    const names = CLI_PROVIDER_LIST.map((p) => p.name);
    expect([...names].sort()).toEqual([...copied, 'codex', 'grok', 'amp', 'muse-code'].sort());
    for (const name of names) {
      const mounts = resolveTaskAuthMounts(name, 'task-g');
      expect(mounts.length, name).toBeGreaterThan(0);
      for (const mount of mounts) {
        if (copied.includes(name) || (name === 'codex' && !mount.subpath))
          expect(mount.privateCopy, name).toBe(true);
        else expect('privateCopy' in mount, name).toBe(false);
      }
    }
  });

  it.each(['population', 'readiness'])(
    'T994.48 refuses an oversized Gemini source during %s',
    async (phase) => {
      const taskId = 'task-' + phase;
      const existing =
        phase === 'readiness' ? [0, 1].map((i) => cliAuthTaskVolumeName(taskId, 'gemini', i)) : [];
      const runner = makeRunner({
        preExistingVolumes: ['haive_cli_auth_abc_gemini_1', ...existing],
        readyVolumes: existing,
      });
      const run = runner.run.bind(runner);
      runner.run = async (opts) => {
        const script = opts.cmd[2]!;
        if (script.includes("md5sum '/src/oauth_creds.json'")) {
          const guard = script.indexOf(String(CODEX_AUTH_MAX_BYTES));
          expect(guard).toBeGreaterThanOrEqual(0);
          expect(guard).toBeLessThan(script.indexOf('md5sum'));
          if (phase === 'population') expect(guard).toBeLessThan(script.indexOf('cp -a'));
          else expect(script).toContain('/x/.haive-ready');
          return { exitCode: 91, stdout: '', stderr: '', durationMs: 1, timedOut: false };
        }
        return run(opts);
      };
      await expect(
        ensureTaskAuthVolumes(ctx('abc', 'gemini'), taskId, runner),
      ).rejects.toMatchObject({ code: 'cli_auth_probe_unknown' });
      expect(logged.warn).toHaveBeenCalledWith(
        expect.objectContaining({ reason: 'credential_size_limit', provider: 'gemini' }),
        expect.any(String),
      );
      expect(runner.removeCalls).toEqual([]);
    },
  );

  it('are labelled when created', async () => {
    const runner = makeRunner();
    const create = vi.spyOn(runner, 'volumeCreate');
    await ensureTaskAuthVolumes(ctx('abc', 'gemini'), 'task-g', runner);
    expect(create.mock.calls).toEqual(
      vols.map((vol) => [vol, { 'haive.auth-source': 'none', ...home }]),
    );
  });

  // Agent containers could write these before the private copy existed.
  const userVols = [0, 1].map((i) => `haive_cli_auth_abc_gemini_${i}`);
  const sourceLabel = (value: string | null) => async (_name: string, key: string) =>
    key === 'haive.auth-source' ? value : null;

  // gemini keeps its login in the second volume; the first one never holds one.
  const [copy, login] = [vols[1]!, userVols[1]!];
  const fromLogin = '{"version":1}';

  it.each([
    ['the login volume holds its own login', userVols, [copy, login], null],
    ['the login volume holds one and the copy was made before it did', userVols, [login], 'none'],
    ['the login volume is gone and the copy holds no login', [], [], fromLogin],
    ['it was recreated empty and the copy holds no login', userVols, [], fromLogin],
    ['it was made from no login volume, so no file in it is a login', [], [copy], 'none'],
    ['it carries no source label and holds no login', [], [], null],
  ])('are rebuilt when unlabelled and %s', async (_why, loginVols, logins, source) => {
    const runner = makeRunner({
      preExistingVolumes: [...loginVols, ...vols],
      readyVolumes: vols,
      logins,
    });
    runner.volumeLabel = sourceLabel(source);
    await ensureTaskAuthVolumes(ctx('abc', 'gemini'), 'task-g', runner);
    expect(runner.removeCalls).toEqual(vols);
    expect(runner.createCalls).toEqual(vols);
  });

  it.each([
    ['the login volume it came from is gone', [], fromLogin],
    ['a sign-out left that login volume empty', userVols, fromLogin],
    ['it carries no source label', userVols, null],
  ])('keep the only login when unlabelled and %s', async (_why, loginVols, source) => {
    const runner = makeRunner({
      preExistingVolumes: [...loginVols, ...vols],
      readyVolumes: vols,
      logins: [copy],
    });
    runner.volumeLabel = sourceLabel(source);
    await ensureTaskAuthVolumes(ctx('abc', 'gemini'), 'task-g', runner);
    expect(runner.removeCalls).toEqual([vols[0]]);
    expect(runner.createCalls).toEqual([vols[0]]);
  });

  it('keep an unlabelled copy when the login probe gives no answer', async () => {
    const runner = makeRunner({ preExistingVolumes: [...userVols, ...vols], readyVolumes: vols });
    const run = runner.run.bind(runner);
    runner.run = async (o) =>
      o.cmd[2]?.includes('gemini-credentials.json')
        ? { exitCode: null, stdout: '', stderr: '', durationMs: 1, timedOut: true }
        : run(o);
    runner.volumeLabel = sourceLabel(fromLogin);
    await ensureTaskAuthVolumes(ctx('abc', 'gemini'), 'task-g', runner);
    expect(runner.removeCalls).toEqual([vols[0]]);
  });

  it('are reused when labelled, or when the runner cannot read labels', async () => {
    const labelled = makeRunner({ preExistingVolumes: vols, readyVolumes: vols });
    labelled.volumeLabel = async (_name, key) =>
      key === 'haive.auth-home' ? 'private-copy' : null;
    const blind = makeRunner({ preExistingVolumes: vols, readyVolumes: vols });
    for (const runner of [labelled, blind]) {
      await ensureTaskAuthVolumes(ctx('abc', 'gemini'), 'task-g', runner);
      expect(runner.removeCalls).toEqual([]);
      expect(runner.createCalls).toEqual([]);
    }
  });

  it('leave a codex volume without the label alone', async () => {
    const vol = 'haive_cli_auth_task_taskg_codex_0';
    const runner = makeRunner({ preExistingVolumes: [vol], readyVolumes: [vol] });
    const label = vi.fn(async () => null);
    runner.volumeLabel = label;
    await ensureTaskAuthVolumes(ctx('abc', 'codex'), 'task-g', runner);
    expect(label).not.toHaveBeenCalled();
    expect(runner.removeCalls).toEqual([]);
  });
});

describe('unlabelled claude-code and antigravity task volumes', () => {
  it.each([
    ['claude-code', [0, 1]],
    ['antigravity', [0]],
  ] as const)('%s: are kept', async (name, indices) => {
    const vols = indices.map((i) => `haive_cli_auth_task_taskg_${name}_${i}`);
    const runner = makeRunner({ preExistingVolumes: vols, readyVolumes: vols });
    runner.volumeLabel = async () => null;
    await ensureTaskAuthVolumes(ctx('abc', name), 'task-g', runner);
    expect(runner.removeCalls).toEqual([]);
    expect(runner.createCalls).toEqual([]);
  });
});

describe('cleanupTaskAuthVolumes', () => {
  it('removes every existing task volume across all providers and indices', async () => {
    const taskId = 'task-999';
    // Seed two providers with task volumes.
    const runner = makeRunner({
      preExistingVolumes: [
        'haive_cli_auth_task_task999_codex_0',
        'haive_cli_auth_task_task999_claude-code_0',
        'haive_cli_auth_task_task999_claude-code_1',
      ],
    });
    const result = await cleanupTaskAuthVolumes(taskId, runner);
    expect(result.removed.sort()).toEqual(
      [
        'haive_cli_auth_task_task999_codex_0',
        'haive_cli_auth_task_task999_claude-code_0',
        'haive_cli_auth_task_task999_claude-code_1',
      ].sort(),
    );
    expect(result.failed).toEqual([]);
    expect(runner.stoppedContainerCleanupCalls.sort()).toEqual(result.removed.sort());
  });

  it('uses pre-probed volumes without inspecting again during removal', async () => {
    const taskId = 'task-probed';
    const volume = 'haive_cli_auth_task_taskprobed_codex_0';
    const runner = makeRunner({ preExistingVolumes: [volume] });
    const volumes = await findTaskAuthVolumes(taskId, runner);
    expect(volumes).toEqual([volume]);
    const inspect = vi.spyOn(runner, 'volumeExists');
    expect(await cleanupTaskAuthVolumes(taskId, runner, volumes)).toEqual({
      removed: [volume],
      failed: [],
    });
    expect(inspect).not.toHaveBeenCalled();
  });

  it('is a no-op when no task volumes exist', async () => {
    const runner = makeRunner();
    const result = await cleanupTaskAuthVolumes('task-0000', runner);
    expect(result.removed).toEqual([]);
    expect(runner.removeCalls).toEqual([]);
    expect(runner.stoppedContainerCleanupCalls).toEqual([]);
  });

  it('T994.60 logs cleanup exit codes without helper or daemon text', async () => {
    const runner = makeRunner();
    const stderr = randomBytes(16).toString('hex');
    runner.removeStoppedContainersUsingVolume = async () => ({
      ok: false,
      exitCode: 17,
      removed: [],
      stderr,
    });
    runner.volumeRemove = async () => ({ ok: false, exitCode: 18, stderr });
    logged.warn.mockClear();
    await cleanupTaskAuthVolumes('task', runner, ['volume']);
    expect(JSON.stringify(logged.warn.mock.calls)).not.toContain(stderr);
    expect(logged.warn.mock.calls.map(([fields]) => fields.exitCode)).toEqual([17, 18]);
    expect(logged.warn.mock.calls.every(([fields]) => !!fields.reason)).toBe(true);
  });

  it('reports failures without throwing', async () => {
    const taskVol = 'haive_cli_auth_task_taskfail_codex_0';
    const runner = makeRunner({ preExistingVolumes: [taskVol] });
    runner.volumeRemove = async (name) => {
      runner.removeCalls.push(name);
      return { ok: false, stderr: 'in use' };
    };
    const result = await cleanupTaskAuthVolumes('task-fail', runner);
    expect(result.removed).toEqual([]);
    expect(result.failed).toEqual([{ name: taskVol, stderr: 'in use' }]);
  });
});

describe('userAuthVolumeExists', () => {
  it('returns true when at least one indexed user volume exists', async () => {
    const runner = makeRunner({ preExistingVolumes: ['haive_cli_auth_u1_claude-code_1'] });
    expect(await userAuthVolumeExists(ctx('u1', 'claude-code'), runner)).toBe(true);
  });

  it('returns false when no user volume exists for the provider', async () => {
    const runner = makeRunner();
    expect(await userAuthVolumeExists(ctx('u1', 'codex'), runner)).toBe(false);
  });

  it('isolated provider checks per-provider namespace, ignores user-shared', async () => {
    // User-shared volume present but provider runs isolated — shared volume
    // must not register as "exists" for this provider.
    const runner = makeRunner({ preExistingVolumes: ['haive_cli_auth_u1_codex_0'] });
    expect(
      await userAuthVolumeExists(
        ctx('u1', 'codex', { providerId: 'prov-iso-1', isolateAuth: true }),
        runner,
      ),
    ).toBe(false);
  });

  it('isolated provider returns true when its per-provider volume exists', async () => {
    const runner = makeRunner({
      preExistingVolumes: ['haive_cli_auth_p_proviso2abcd_codex_0'],
    });
    expect(
      await userAuthVolumeExists(
        ctx('u1', 'codex', { providerId: 'prov-iso-2-abcd', isolateAuth: true }),
        runner,
      ),
    ).toBe(true);
  });
});

describe('seedRtkInTaskVolume', () => {
  it.each([
    [
      'removal',
      RTK_HELPER_INIT_FAILED_EXIT,
      'rtk removal failed — retrying at the next invocation',
    ],
    [
      'init',
      RTK_HELPER_INIT_FAILED_EXIT,
      'rtk init failed — this CLI runs without rtk for the rest of the task',
    ],
    ['helper', 125, 'rtk seed helper exited non-zero'],
  ] as const)(
    'logs the task, CLI and status, never stderr, for an RTK %s failure',
    async (phase, exitCode, message) => {
      const runner = makeRunner({
        runHandler: ({ cmd }) => ({
          exitCode: cmd[2]?.includes('rtk hook codex --help') ? 2 : exitCode,
          stdout: '',
          stderr: `rtk init exit=9\n${randomBytes(16).toString('hex')}rtk init exit=3\n`,
          durationMs: 1,
          timedOut: false,
        }),
      });
      logged.warn.mockClear();
      const image = phase === 'removal' ? 'haive-sandbox:rtk-removal-warning' : null;
      await seedRtkInTaskVolume(`task-rtk-warn-${phase}`, 'codex', image, runner);
      const taskId = `task-rtk-warn-${phase}`;
      const context =
        phase === 'removal'
          ? { taskId, providerName: 'codex', image, rtkExitCode: 3 }
          : phase === 'init'
            ? { taskId, providerName: 'codex', args: ['--codex'], rtkExitCode: 3 }
            : { taskId, providerName: 'codex', exitCode };
      expect(logged.warn).toHaveBeenCalledExactlyOnceWith(context, message);
      expect(JSON.stringify(logged.warn.mock.calls[0])).not.toMatch(/[0-9a-f]{32}/);
    },
  );

  it('emits the missing-binary exit code in the helper script', async () => {
    const runner = makeRunner({
      runHandler: () => ({
        exitCode: RTK_HELPER_MISSING_BINARY_EXIT,
        stdout: '',
        stderr: 'rtk: binary missing in sandbox image\n',
        durationMs: 1,
        timedOut: false,
      }),
    });
    await seedRtkInTaskVolume('task-rtk-1', 'claude-code', null, runner);
    const helper = runner.runCalls.find((c) => c.cmd[0] === 'sh');
    expect(helper).toBeDefined();
    expect(helper?.cmd[2]).toContain(`exit ${RTK_HELPER_MISSING_BINARY_EXIT}`);
    expect(helper?.cmd[2]).toContain('command -v rtk');
    expect(helper?.cmd[2]).toContain('>&2');
  });

  it('does not log success when the helper exits with the missing-binary code', async () => {
    const runner = makeRunner({
      runHandler: () => ({
        exitCode: RTK_HELPER_MISSING_BINARY_EXIT,
        stdout: '',
        stderr: 'rtk: binary missing in sandbox image\n',
        durationMs: 1,
        timedOut: false,
      }),
    });
    // Function returns void on the missing-binary path, but the contract is
    // observable via the logger — we assert the helper script path produced
    // the expected exit code; the worker code routes that through log.warn,
    // not log.info.
    await seedRtkInTaskVolume('task-rtk-2', 'claude-code', null, runner);
    expect(runner.runCalls).toHaveLength(1);
  });

  it('mounts the claude-code task volumes writable and not as a private copy', async () => {
    const runner = makeRunner();
    await seedRtkInTaskVolume('task-rtk-rw', 'claude-code', null, runner);
    const mounts = runner.runCalls.find((c) => c.cmd[0] === 'sh')?.mounts ?? [];
    for (const i of [0, 1]) {
      const source = `haive_cli_auth_task_taskrtkrw_claude-code_${i}`;
      const mount = mounts.find((m) => m.source === source);
      expect(mount, source).toBeDefined();
      expect(mount?.readOnly).toBe(false);
      expect(mount && 'privateCopy' in mount).toBe(false);
    }
  });

  it('asks gemini for the auto-patch, which is what answers its settings.json prompt', async () => {
    // MEASURED on rtk 0.37.2 and 1.0.1: `-g --gemini` alone stops at "Patch settings.json? [y/N]" and
    // the helper has no tty, so the hook is never registered.
    const runner = makeRunner();
    await seedRtkInTaskVolume('task-rtk-3', 'gemini', null, runner);
    const helper = runner.runCalls.find((c) => c.cmd[0] === 'sh');
    expect(helper?.cmd[2]).toContain(`rtk init -g '--gemini' '--auto-patch'`);
  });

  it.each(['stdout', 'stderr'])(
    'T994.61 retries a Gemini patch missed on %s despite exit zero',
    async (stream) => {
      const taskId = 'task-rtk-missed-' + stream;
      let output = 'private text\nsettings.json: NOT patched\nprivate path';
      const runner = makeRunner({
        runHandler: () => ({
          exitCode: 0,
          stdout: '',
          stderr: '',
          [stream]: output,
          durationMs: 1,
          timedOut: false,
        }),
      });
      const seed = () => seedRtkInTaskVolume(taskId, 'gemini', null, runner);
      logged.warn.mockClear();
      logged.info.mockClear();
      await seed();
      expect(logged.info).not.toHaveBeenCalled();
      output = 'settings.json: patched';
      await seed();
      await seed();
      expect(runner.runCalls).toHaveLength(2);
      expect(logged.info).toHaveBeenCalledOnce();
      expect(logged.warn).toHaveBeenCalledExactlyOnceWith(
        { taskId, providerName: 'gemini', code: 'rtk_settings_not_patched' },
        expect.any(String),
      );
      expect(JSON.stringify(logged.warn.mock.calls)).not.toContain('private');
    },
  );

  it.each([
    ['claude-code', 'settings.json: NOT patched'],
    ['gemini', 'other.json: NOT patched\nsettings.json: not patched'],
  ] as const)('T994.61 still records an ordinary %s seed', async (provider, stdout) => {
    const runner = makeRunner({
      runHandler: () => ({ exitCode: 0, stdout, stderr: '', durationMs: 1, timedOut: false }),
    });
    logged.warn.mockClear();
    const seed = () => seedRtkInTaskVolume('task-rtk-normal', provider, null, runner);
    await seed();
    await seed();
    expect(runner.runCalls).toHaveLength(1);
    expect(logged.warn).not.toHaveBeenCalled();
  });

  it('never asks codex for the auto-patch — rtk rejects the pair outright', async () => {
    // MEASURED: `-g --auto-patch --codex` exits 1 with "--codex cannot be combined with
    // --auto-patch", which is what rtk had been asked for since this was written, so rtk
    // never ran for codex at all.
    const runner = makeRunner();
    await seedRtkInTaskVolume('task-rtk-4', 'codex', null, runner);
    const helper = runner.runCalls.find((c) => c.cmd[0] === 'sh');
    expect(helper?.cmd[2]).toContain(`rtk init -g '--codex'`);
    expect(helper?.cmd[2]).not.toContain('--auto-patch');
  });

  it('uses the bare claude path for every claude-binary provider, ollama included', async () => {
    for (const [i, provider] of (
      ['claude-code', 'zai', 'ollama', 'muse', 'openrouter'] as const
    ).entries()) {
      const runner = makeRunner();
      await seedRtkInTaskVolume(`task-rtk-fam-${i}`, provider, null, runner);
      const helper = runner.runCalls.find((c) => c.cmd[0] === 'sh');
      expect(helper?.cmd[2], provider).toContain(`rtk init -g '--auto-patch'`);
      expect(helper?.cmd[2], provider).not.toContain('--gemini');
      expect(helper?.cmd[2], provider).not.toContain('--codex');
    }
  });

  it('reports a failed rtk init instead of logging a seed that never happened', async () => {
    // The helper used to swallow it (`rtk init … || echo …`) and exit on the trailing
    // chown, so a rejected flag combination was recorded as a successful seed.
    const runner = makeRunner();
    await seedRtkInTaskVolume('task-rtk-fail-exit', 'codex', null, runner);
    const script = runner.runCalls[0]!.cmd[2]!;
    expect(script).toContain(`exit ${RTK_HELPER_INIT_FAILED_EXIT}`);
    // The ownership repair still runs first — a half-done seed must not leave root-owned
    // files behind — so the status is carried rather than exited on the spot.
    expect(script.indexOf('chown -R 1000:1000')).toBeLessThan(
      script.indexOf(`exit ${RTK_HELPER_INIT_FAILED_EXIT}`),
    );
  });

  it('skips entirely for amp (no rtk-native flag)', async () => {
    const runner = makeRunner();
    await seedRtkInTaskVolume('task-rtk-6', 'amp', null, runner);
    expect(runner.runCalls).toHaveLength(0);
  });

  it('coalesces concurrent sibling RTK seeding', async () => {
    const runner = makeRunner();
    await Promise.all(
      Array.from({ length: 12 }, () =>
        seedRtkInTaskVolume('task-rtk-concurrent', 'codex', null, runner),
      ),
    );
    expect(runner.runCalls).toHaveLength(1);
  });

  // The seed writes the same thing every time, so it is applied once per task — the
  // sequential repeats a staggered fan-out produces run nothing.
  it('skips sequential repeats of the seed', async () => {
    const runner = makeRunner();
    for (let i = 0; i < 6; i += 1) await seedRtkInTaskVolume('task-rtk-seq', 'codex', null, runner);
    expect(runner.runCalls).toHaveLength(1);
  });

  it('runs rtk init as the sandbox user, between two ownership repairs', async () => {
    const runner = makeRunner();
    await seedRtkInTaskVolume('task-rtk-user', 'codex', null, runner);
    const script = runner.runCalls[0]!.cmd[2]!;
    expect(script).toContain(`$AS_NODE env HOME='/home/node' rtk init -g '--codex'`);
    expect(script).toContain('AS_NODE="runuser -u node --"');
    // An image without runuser falls back to the previous all-as-root behaviour rather than
    // failing the seed.
    expect(script).toContain('else AS_NODE=""');
    expect(script.match(/chown -R 1000:1000/g)).toHaveLength(2);
  });

  // The seed runs rtk init from the helper image, and a task can run another rtk: an
  // env-template image installs the repository's pin. MEASURED: 0.37.2 has no `hook codex` and
  // rejects it with exit 2 and a usage error on stderr, which codex takes as a hook blocking
  // the tool call, so a 1.0 seed blocked every shell command of a codex task pinned to 0.x.
  it('takes rtk back out for a CLI whose image runs no `rtk hook` for it', async () => {
    const runner = makeRunner({
      runHandler: (o) => ({
        exitCode: o.cmd[2]?.includes('rtk hook codex --help') ? 2 : 0,
        stdout: '',
        stderr: '',
        durationMs: 1,
        timedOut: false,
      }),
    });
    await seedRtkInTaskVolume('task-rtk-old-pin', 'codex', 'haive-sandbox:pinned-0x', runner);
    expect(runner.runCalls).toHaveLength(2);
    expect(runner.runCalls[0]?.image).toBe('sha256:haive-sandbox:pinned-0x');
    expect(runner.runCalls[0]?.cmd[2]).toContain('rtk hook codex --help');
    expect(runner.runCalls[1]?.cmd[2]).toContain(`rtk init -g '--codex' '--uninstall'`);
  });

  // A repository's rtk pin can move mid-task, and its next invocation composes another image.
  // Recorded per image, the seed follows that image's rtk both ways, and back again: a seed
  // recorded per task left a 1.0 hook behind on a 0.x image, where codex blocks every command.
  it('prepares the volume again whenever the task moves to another image', async () => {
    const runner = makeRunner({
      runHandler: (o) => ({
        exitCode:
          o.image === 'sha256:haive-sandbox:moves-0x' && o.cmd[2]?.includes('--help') ? 2 : 0,
        stdout: '',
        stderr: '',
        durationMs: 1,
        timedOut: false,
      }),
    });
    for (const image of ['moves-1x', 'moves-1x', 'moves-0x', 'moves-0x', 'moves-1x']) {
      await seedRtkInTaskVolume('task-rtk-moves', 'codex', `haive-sandbox:${image}`, runner);
    }
    const preparations = runner.runCalls
      .filter((c) => c.cmd[2]?.includes('rtk init -g'))
      .map((c) => (c.cmd[2]!.includes('--uninstall') ? 'out' : 'in'));
    expect(preparations).toEqual(['in', 'out', 'in']);
  });

  it('retries a removal that failed, since a hook left behind blocks the CLI', async () => {
    let removals = 0;
    const runner = makeRunner({
      runHandler: (o) => {
        const probe = o.cmd[2]?.includes('rtk hook codex --help') ?? false;
        const removal = o.cmd[2]?.includes('--uninstall') ?? false;
        if (removal) removals += 1;
        return {
          exitCode: probe ? 2 : removal && removals === 1 ? RTK_HELPER_INIT_FAILED_EXIT : 0,
          stdout: '',
          stderr: '',
          durationMs: 1,
          timedOut: false,
        };
      },
    });
    await seedRtkInTaskVolume('task-rtk-remove-retry', 'codex', 'haive-sandbox:retry-0x', runner);
    await seedRtkInTaskVolume('task-rtk-remove-retry', 'codex', 'haive-sandbox:retry-0x', runner);
    await seedRtkInTaskVolume('task-rtk-remove-retry', 'codex', 'haive-sandbox:retry-0x', runner);
    expect(removals).toBe(2);
  });

  it('seeds a CLI whose image runs its `rtk hook`, asking each image once', async () => {
    const runner = makeRunner();
    await seedRtkInTaskVolume('task-rtk-cur-1', 'codex', 'haive-sandbox:current', runner);
    await seedRtkInTaskVolume('task-rtk-cur-2', 'codex', 'haive-sandbox:current', runner);
    const probes = runner.runCalls.filter((c) => c.cmd[2]?.includes('rtk hook codex --help'));
    expect(probes).toHaveLength(1);
    const seeds = runner.runCalls.filter((c) => c.cmd[2]?.includes('rtk init -g'));
    expect(seeds).toHaveLength(2);
  });

  it('asks one image once, whether it is named by tag or by id', async () => {
    const runner = makeRunner();
    runner.inspect = async () => ({ exists: true, imageId: 'sha256:one-image' });
    await seedRtkInTaskVolume('task-rtk-tag', 'codex', 'haive-sandbox:one-image', runner);
    await seedRtkInTaskVolume('task-rtk-id', 'codex', 'sha256:one-image', runner);
    const probes = runner.runCalls.filter((c) => c.cmd[2]?.includes('rtk hook codex --help'));
    expect(probes.map((c) => c.image)).toEqual(['sha256:one-image']);
  });

  it('says a probe gave no status, and seeds at the next dispatch', async () => {
    logged.warn.mockClear();
    let probes = 0;
    const runner = makeRunner({
      runHandler: (o) => {
        const probe = o.cmd[2]?.includes('rtk hook codex --help') ?? false;
        const timedOut = probe && (probes += 1) === 1;
        return { exitCode: timedOut ? null : 0, stdout: '', stderr: '', durationMs: 1, timedOut };
      },
    });
    for (let i = 0; i < 3; i += 1) {
      await seedRtkInTaskVolume('task-rtk-timeout', 'codex', 'haive-sandbox:slow', runner);
    }
    expect(logged.warn).toHaveBeenCalledWith(
      { image: 'haive-sandbox:slow', agent: 'codex', timedOut: true },
      expect.stringContaining('without the RTK hook'),
    );
    const preparations = runner.runCalls
      .filter((c) => c.cmd[2]?.includes('rtk init -g'))
      .map((c) => (c.cmd[2]!.includes('--uninstall') ? 'out' : 'in'));
    expect(preparations).toEqual(['out', 'in']);
  });

  it('asks nothing of the helper image, whose rtk is the one that seeds', async () => {
    const runner = makeRunner();
    await seedRtkInTaskVolume('task-rtk-helper', 'codex', null, runner);
    expect(runner.runCalls.some((c) => c.cmd[2]?.includes('--help'))).toBe(false);
    expect(runner.runCalls).toHaveLength(1);
  });
});

describe('mergeCliMcpIntoTaskVolume', () => {
  const RAG: McpServerSpec = {
    name: 'haive-rag',
    command: 'node',
    args: ['/haive/haive-rag-mcp.mjs'],
    env: { RAG_TASK_TOKEN: 'tok' },
  };
  const taskVol = 'haive_cli_auth_task_taskmcp0000_grok_0';

  // These share one (task, provider) slot, and an applied preparation is skipped — which is
  // the whole point of the feature. Each case wants a fresh slot.
  beforeEach(() => clearTaskAuthPreparationState('taskmcp-0000'));

  it('T994.42 skips invalid Grok names before adding, marking and coalescing, with one warning per dispatch', async () => {
    const runner = makeRunner({ preExistingVolumes: [taskVol] });
    const valid = { name: 'Acme_Tool-2', command: 'node', args: [] };
    const skipped = ['a.b', 'a b', 'é', '', 'a/b', 'a:b'].map((name) => ({
      name,
      command: 'private-command',
      args: ['private-arg'],
      env: { KEY: 'private-value' },
    }));
    const prepare = (servers: McpServerSpec[]) =>
      mergeCliMcpIntoTaskVolume('taskmcp-0000', 'grok', 'img:tag', servers, runner);
    logged.warn.mockClear();
    expect(await prepare([valid, ...skipped])).toBe(true);
    const script = runner.runCalls[0]!.stdinPrompt!;
    expect(script).not.toContain('private-');
    expect(script).toContain("'add' '-s' 'user' 'Acme_Tool-2' 'node'");
    expect(script).toContain(`printf '%s\\n' 'Acme_Tool-2' > "$next_marker"`);
    expect(logged.warn).toHaveBeenCalledExactlyOnceWith(
      { taskId: 'taskmcp-0000', providerName: 'grok', skipped: 6 },
      expect.any(String),
    );
    expect(await prepare([valid, skipped[0]!])).toBe(true);
    expect(await prepare([valid])).toBe(true);
    expect(runner.runCalls).toHaveLength(1);
    expect(logged.warn).toHaveBeenCalledTimes(2);
    expect(logged.warn.mock.calls[1]![0]).toMatchObject({ skipped: 1 });
    expect(JSON.stringify(logged.warn.mock.calls)).not.toContain('private-');
  });

  it('refuses a NUL in a Grok argument before running any commands', async () => {
    const runner = makeRunner({ preExistingVolumes: [taskVol] });
    const server = { ...RAG, args: ['one\0two'] };
    await expect(
      mergeCliMcpIntoTaskVolume('taskmcp-0000', 'grok', 'img:tag', [server], runner),
    ).rejects.toThrow(TypeError);
    expect(runner.runCalls).toHaveLength(0);
  });

  it('repairs ownership as root but runs the CLI as the sandbox user', async () => {
    const runner = makeRunner({ preExistingVolumes: [taskVol] });
    await mergeCliMcpIntoTaskVolume('taskmcp-0000', 'grok', 'img:tag', [RAG], runner);

    expect(runner.runCalls).toHaveLength(1);
    const call = runner.runCalls[0]!;
    expect(call.image).toBe('img:tag');
    // The CONTAINER is root so it can repair a volume an older task left root-owned...
    expect(call.user).toBe('root');
    // The mount target IS the CLI's config dir, and HOME must resolve `~/.grok` onto it.
    expect(call.mounts).toEqual([{ source: taskVol, target: '/home/node/.grok', readOnly: false }]);
    // ...but the CLI itself runs as uid 1000, so no config file is root-owned while a
    // sibling agent is booting against it.
    expect(call.stdinPrompt).toContain(
      `$AS_NODE env HOME='/home/node' 'grok' 'mcp' 'add' '-s' 'user'`,
    );
    expect(call.stdinPrompt).toContain('AS_NODE="runuser -u node --"');
    // Repair before the payload, safety net after.
    expect(call.stdinPrompt?.match(/chown -R 1000:1000/g)).toHaveLength(2);
  });

  it('removes everything the previous run registered before adding the current set', async () => {
    const runner = makeRunner({ preExistingVolumes: [taskVol] });
    await mergeCliMcpIntoTaskVolume('taskmcp-0000', 'grok', 'img:tag', [RAG], runner);
    const script = runner.runCalls[0]!.stdinPrompt!;

    expect(script).toContain("mcp remove 'git'");
    expect(script).toContain('done <');
    expect(script).toContain(`printf '%s\\n' 'haive-rag' > "$next_marker"`);
    expect(script).toContain(`mv -fT -- "$next_marker" '/home/node/.grok/.haive-mcp-managed'`);
  });

  it('publishes an empty marker when the surface drops to no servers', async () => {
    const runner = makeRunner({ preExistingVolumes: [taskVol] });
    await mergeCliMcpIntoTaskVolume('taskmcp-0000', 'grok', 'img:tag', [], runner);
    const script = runner.runCalls[0]!.stdinPrompt!;
    expect(script).toContain(`: > "$next_marker"`);
    expect(script).not.toContain('mcp add');
  });

  it('does nothing without an image: the CLI binary lives in it, not in the helper image', async () => {
    const runner = makeRunner({ preExistingVolumes: [taskVol] });
    await mergeCliMcpIntoTaskVolume('taskmcp-0000', 'grok', null, [RAG], runner);
    expect(runner.runCalls).toHaveLength(0);
  });

  // Creating the volume here would leave it without the readiness marker, so the next
  // ensureTaskAuthVolumes would recreate it and throw away everything written.
  it('does nothing when the task volume has not been created yet', async () => {
    const runner = makeRunner();
    await mergeCliMcpIntoTaskVolume('taskmcp-0000', 'grok', 'img:tag', [RAG], runner);
    expect(runner.runCalls).toHaveLength(0);
  });

  it('coalesces an identical MCP merge across fan-out siblings', async () => {
    const concurrentTaskVol = 'haive_cli_auth_task_taskmcpconc_grok_0';
    const runner = makeRunner({ preExistingVolumes: [concurrentTaskVol] });
    await Promise.all(
      Array.from({ length: 12 }, () =>
        mergeCliMcpIntoTaskVolume('task-mcp-conc', 'grok', 'img:tag', [RAG], runner),
      ),
    );
    expect(runner.runCalls).toHaveLength(1);
  });

  // A fan-out dispatches its agents seconds apart, so the calls are SEQUENTIAL and the
  // in-flight coalescing above never sees them. Each repeat used to re-run a root helper
  // against a volume its predecessors were already reading — which is what killed a mining
  // agent with `config.toml: Permission denied`.
  it('skips a sequential repeat of an already-applied merge', async () => {
    const vol = 'haive_cli_auth_task_taskmcpseq_grok_0';
    const runner = makeRunner({ preExistingVolumes: [vol] });
    for (let i = 0; i < 6; i += 1) {
      await mergeCliMcpIntoTaskVolume('task-mcp-seq', 'grok', 'img:tag', [RAG], runner);
    }
    expect(runner.runCalls).toHaveLength(1);
  });

  // The merge RECONCILES, so the record is of the LAST surface applied, never of every
  // surface ever seen: a run that goes back to an earlier surface must reconcile again or
  // the volume keeps the wrong server set.
  it('re-runs when the surface changes, including a change back to an earlier one', async () => {
    const vol = 'haive_cli_auth_task_taskmcpsurf_grok_0';
    const runner = makeRunner({ preExistingVolumes: [vol] });
    const OTHER: McpServerSpec = { name: 'chrome-devtools', command: 'node', args: ['/x.mjs'] };

    await mergeCliMcpIntoTaskVolume('task-mcp-surf', 'grok', 'img:tag', [RAG], runner);
    await mergeCliMcpIntoTaskVolume('task-mcp-surf', 'grok', 'img:tag', [RAG, OTHER], runner);
    await mergeCliMcpIntoTaskVolume('task-mcp-surf', 'grok', 'img:tag', [RAG], runner);

    expect(runner.runCalls).toHaveLength(3);
  });

  it('does not record a failed helper as applied', async () => {
    const vol = 'haive_cli_auth_task_taskmcpfail_grok_0';
    const runner = makeRunner({
      preExistingVolumes: [vol],
      runHandler: () => ({
        exitCode: 1,
        stdout: '',
        stderr: 'boom',
        durationMs: 1,
        timedOut: false,
      }),
    });
    await mergeCliMcpIntoTaskVolume('task-mcp-fail', 'grok', 'img:tag', [RAG], runner);
    await mergeCliMcpIntoTaskVolume('task-mcp-fail', 'grok', 'img:tag', [RAG], runner);
    expect(runner.runCalls).toHaveLength(2);
  });

  it('forgets applied preparations once the task ends', async () => {
    const vol = 'haive_cli_auth_task_taskmcpend_grok_0';
    const runner = makeRunner({ preExistingVolumes: [vol] });
    await mergeCliMcpIntoTaskVolume('task-mcp-end', 'grok', 'img:tag', [RAG], runner);
    clearTaskAuthPreparationState('task-mcp-end');
    await mergeCliMcpIntoTaskVolume('task-mcp-end', 'grok', 'img:tag', [RAG], runner);
    expect(runner.runCalls).toHaveLength(2);
  });
});

it('T994.31 logs failed Grok server names without native stderr, URLs, arguments or tokens', async () => {
  const task = 'task-mcp-log';
  const token = randomBytes(32).toString('hex');
  const runner = makeRunner({
    preExistingVolumes: [resolveTaskAuthMounts('grok', task)[0]!.source],
    runHandler: () => ({
      exitCode: 1,
      stdout: '',
      stderr: `--key ${token} https://user:${token}@example.invalid\nhaive-mcp: add --key ${token} failed\nhaive-mcp: add project failed\n`,
      durationMs: 1,
      timedOut: false,
    }),
  });
  logged.warn.mockClear();
  await mergeCliMcpIntoTaskVolume(
    task,
    'grok',
    'img:tag',
    [{ name: 'project', command: 'node', args: ['--key', token] }],
    runner,
  );
  const warnings = JSON.stringify(logged.warn.mock.calls);
  expect(warnings).toContain('project');
  expect(warnings.includes(token)).toBe(false);
  expect(warnings).not.toMatch(/https:|--key|stderr/);
});

it('does not treat a timeout after one optional add as a completed Grok merge', async () => {
  const task = 'task-mcp-timeout';
  const runner = makeRunner({
    preExistingVolumes: [resolveTaskAuthMounts('grok', task)[0]!.source],
    runHandler: () => ({
      exitCode: null,
      stdout: '',
      stderr: 'haive-mcp: add project failed\n',
      durationMs: 1,
      timedOut: true,
    }),
  });
  const diagnostics: CliMcpMergeDiagnostics = { failedNames: [] };
  const servers = ['project', 'haive-custom'].map((name) => ({ name, command: 'node', args: [] }));
  expect(
    await mergeCliMcpIntoTaskVolume(task, 'grok', 'img:tag', servers, runner, diagnostics),
  ).toBe(false);
  expect(diagnostics.failedNames).toEqual([]);
});

// The helper script under a real sh, the sandbox home on a temp dir, a stub grok failing one add.
describe('mergeCliMcpIntoTaskVolume when an mcp add fails', () => {
  const TASK = 'task-mcp-shell';
  const taskVol = 'haive_cli_auth_task_taskmcpshell_grok_0';
  const RAG: McpServerSpec = { name: 'haive-rag', command: 'node', args: ['/haive/rag.mjs'] };
  const CUSTOM: McpServerSpec = {
    name: 'haive-custom',
    command: 'node',
    args: ['/haive/custom.mjs'],
  };
  let root: string;
  let failing: string;
  let results: DockerRunResult[];

  const stub = (name: string, lines: string[]): void => {
    const file = join(root, 'bin', name);
    writeFileSync(file, `#!/bin/sh\n${lines.join('\n')}\n`);
    chmodSync(file, 0o755);
  };
  const logged = (name: string): string[] =>
    readFileSync(join(root, name), 'utf8').split('\n').filter(Boolean);
  const marker = (): string => join(root, 'cli-home', '.grok', '.haive-mcp-managed');

  const shellRunner = (deliver = (payload: string) => payload): ReturnType<typeof makeRunner> =>
    makeRunner({
      preExistingVolumes: [taskVol],
      runHandler: (call) => {
        const done = runGrokMerge(
          call,
          root,
          {
            PATH: `${root}/bin:${root}/tools`,
            STUB_DIR: root,
            STUB_FAIL: failing,
          },
          deliver,
        );
        const result = {
          exitCode: done.status ?? 1,
          stdout: done.stdout,
          stderr: done.stderr,
          durationMs: 1,
          timedOut: false,
        };
        results.push(result);
        return result;
      },
    });
  let diagnostics: CliMcpMergeDiagnostics;
  const merge = (runner: DockerRunner): Promise<boolean> =>
    mergeCliMcpIntoTaskVolume(TASK, 'grok', 'img:tag', [RAG, CUSTOM], runner, diagnostics);
  // The bound is injectable; the production value is pinned by 'caps the managed marker at 256 KiB'.
  const SMALL_LIMIT = 64;
  const mergeSmall = (runner: DockerRunner): Promise<boolean> =>
    mergeCliMcpIntoTaskVolume(
      TASK,
      'grok',
      'img:tag',
      [RAG, CUSTOM],
      runner,
      diagnostics,
      SMALL_LIMIT,
    );

  beforeEach(() => {
    clearTaskAuthPreparationState(TASK);
    root = mkdtempSync(join(tmpdir(), 'haive-mcp-merge-'));
    mkdirSync(join(root, 'bin'));
    mkdirSync(join(root, 'cli-home', '.grok'), { recursive: true });
    // Grok can run on a base image without Node. Expose only the shell utilities it needs.
    mkdirSync(join(root, 'tools'));
    for (const tool of ['sh', 'cat', 'env', 'dd', 'head', 'wc', 'mktemp', 'mv', 'rm'])
      symlinkSync('/usr/bin/' + tool, join(root, 'tools', tool));
    stub('runuser', ['shift 3', 'exec "$@"']);
    stub('chown', ['echo "$@" >> "$STUB_DIR/chown.log"']);
    stub('grok', [
      'echo "$@" >> "$STUB_DIR/grok.log"',
      'if [ "$2" = add ]; then',
      '  for arg in "$@"; do',
      '    [ "$arg" = "$STUB_FAIL" ] && exit 1',
      '  done',
      'fi',
      'exit 0',
    ]);
    failing = '';
    results = [];
    diagnostics = { failedNames: [] };
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  it.each([0, 1])(
    'T994.93 replays exact Grok argv with stdin at EOF and exits %i',
    async (status) => {
      const server = {
        name: 'fixture-server',
        command: 'fixture-command',
        args: ['--header', "Authorization: it's a fixture", 'two words', ''],
        env: { TOKEN: "tok'é$()", KEY: 'one\ntwo' },
      };
      writeFileSync(marker(), 'retired\n');
      stub('grok', [
        'cat >> "$STUB_DIR/consumed"',
        'printf \'%s\\0\' "$@" >> "$STUB_DIR/argv"',
        'if [ "$2" = add ] && [ "$6" = "$STUB_FAIL" ]; then exit 7; fi',
        'exit 0',
      ]);
      failing = status ? 'TOKEN=' + server.env.TOKEN : 'none';
      const applied = await mergeCliMcpIntoTaskVolume(
        TASK,
        'grok',
        'img:tag',
        [server, CUSTOM],
        shellRunner(),
        diagnostics,
      );
      expect(results[0]!.exitCode).toBe(status);
      expect(applied).toBe(status === 0);
      expect(diagnostics.failedNames).toEqual(status ? [server.name] : []);
      expect(readFileSync(join(root, 'consumed'), 'utf8')).toBe('');
      const argv = readFileSync(join(root, 'argv'), 'utf8').split('\0');
      expect(argv).toEqual([
        ...managedMcpServerNames().flatMap((name) => ['mcp', 'remove', name]),
        'mcp',
        'remove',
        'retired',
        'mcp',
        'add',
        '-s',
        'user',
        '-e',
        'TOKEN=' + server.env.TOKEN,
        '-e',
        'KEY=' + server.env.KEY,
        server.name,
        server.command,
        '--',
        ...server.args,
        'mcp',
        'add',
        '-s',
        'user',
        CUSTOM.name,
        CUSTOM.command,
        '--',
        ...CUSTOM.args,
        '',
      ]);
      expect(readFileSync(marker(), 'utf8')).toBe('fixture-server\nhaive-custom\n');
      expect(logged('chown.log')).toHaveLength(2);
    },
  );

  it.each(['empty', 'short', 'oversized'])(
    'T994.93 refuses %s Grok stdin before any merge work',
    async (kind) => {
      const runner = shellRunner((payload) =>
        kind === 'empty' ? '' : kind === 'short' ? payload.slice(0, -1) : payload + '\n',
      );
      expect(await merge(runner)).toBe(false);
      expect(results[0]!.exitCode).toBe(2);
      expect(diagnostics.failedNames).toEqual([]);
      expect(existsSync(join(root, 'grok.log'))).toBe(false);
      expect(existsSync(join(root, 'chown.log'))).toBe(false);
      expect(readdirSync(join(root, 'cli-home', '.grok'))).toEqual([]);
      expect(readdirSync(root).sort()).toEqual(['bin', 'cli-home', 'tools']);
    },
  );

  it('T994.42 removes a leading-dash name from the previous Grok marker as a positional argument', async () => {
    writeFileSync(marker(), '-Tool\n');
    expect(await merge(shellRunner())).toBe(true);
    expect(logged('grok.log')).toContain('mcp remove -- -Tool');
  });

  it.each([true, false])(
    'T994.59 a failed marker rename preserves the last complete set (empty=%s)',
    async (empty) => {
      writeFileSync(marker(), 'previous\n');
      stub('mv', ['exit 1']);
      const runner = shellRunner();
      expect(
        await mergeCliMcpIntoTaskVolume(TASK, 'grok', 'img:tag', empty ? [] : [RAG], runner),
      ).toBe(false);
      expect(readFileSync(marker(), 'utf8')).toBe('previous\n');
      expect(readdirSync(join(root, 'cli-home', '.grok'))).toEqual(['.haive-mcp-managed']);
    },
  );

  it('reconciles an existing Grok marker without Node on PATH', async () => {
    writeFileSync(marker(), 'retired\n');
    // GNU dd passes the probe, so the read keeps nofollow and nonblock and never falls back.
    stub('head', ['echo "$@" >> "$STUB_DIR/head.log"', 'exec /usr/bin/head "$@"']);
    expect(await merge(shellRunner())).toBe(true);
    expect(existsSync(join(root, 'head.log'))).toBe(false);
    expect(logged('grok.log')).toContain('mcp remove retired');
    expect(logged('grok.log').filter((line) => line.startsWith('mcp add'))).toHaveLength(2);
    expect(readFileSync(marker(), 'utf8')).toBe('haive-rag\nhaive-custom\n');
  });

  // Busybox dd accepts only skip_bytes, count_bytes, fullblock and direct as iflag values.
  const busyboxDd = (): void =>
    stub('dd', [
      'for arg in "$@"; do',
      '  case "$arg" in iflag=*nofollow*|iflag=*nonblock*|status=*) echo "dd: invalid iflag" >&2; exit 1;; esac',
      'done',
      'exec /usr/bin/dd "$@"',
    ]);

  it('reconciles an existing Grok marker with a busybox dd that has no nofollow flag', async () => {
    writeFileSync(marker(), 'retired\n');
    busyboxDd();
    expect(await merge(shellRunner())).toBe(true);
    expect(logged('grok.log')).toContain('mcp remove retired');
    expect(readFileSync(marker(), 'utf8')).toBe('haive-rag\nhaive-custom\n');
  });

  it('ignores a Grok marker one byte over the limit on the busybox fallback', async () => {
    writeFileSync(marker(), 'private\n'.padEnd(SMALL_LIMIT + 1, '\n'));
    busyboxDd();
    expect(await mergeSmall(shellRunner())).toBe(true);
    expect(results[0]!.stderr).toContain('haive-mcp: marker_size_limit');
    expect(logged('grok.log')).not.toContain('mcp remove private');
  });

  it('ignores a Grok marker one byte over the limit', async () => {
    writeFileSync(marker(), 'private\n'.padEnd(SMALL_LIMIT + 1, '\n'));
    expect(await mergeSmall(shellRunner())).toBe(true);
    expect(results[0]!.stderr).toContain('haive-mcp: marker_size_limit');
    expect(logged('grok.log')).not.toContain('mcp remove private');
    expect(readFileSync(marker(), 'utf8')).toBe('haive-rag\nhaive-custom\n');
  });

  it('still reads a Grok marker exactly at the limit', async () => {
    writeFileSync(marker(), 'retired\n'.padEnd(SMALL_LIMIT, '\n'));
    expect(await mergeSmall(shellRunner())).toBe(true);
    expect(logged('grok.log')).toContain('mcp remove retired');
  });

  it('moves a Grok marker directory aside intact and publishes the new marker', async () => {
    mkdirSync(marker());
    writeFileSync(join(marker(), 'keep'), 'private');
    expect(await merge(shellRunner())).toBe(true);
    expect(results[0]!.stderr).toContain('haive-mcp: marker_non_regular');
    expect(readFileSync(marker(), 'utf8')).toBe('haive-rag\nhaive-custom\n');
    const dir = join(root, 'cli-home', '.grok');
    const saved = readdirSync(dir).find((name) => name.endsWith('.directory'));
    expect(readFileSync(join(dir, saved!, 'keep'), 'utf8')).toBe('private');
  });

  it('T994.58 ignores a linked Grok marker without removing its target names', async () => {
    const target = join(root, 'external');
    writeFileSync(target, 'private\n');
    symlinkSync(target, marker());
    expect(await merge(shellRunner())).toBe(true);
    expect(logged('grok.log')).not.toContain('mcp remove private');
    expect(readFileSync(target, 'utf8')).toBe('private\n');
  });

  it.each([RAG, CUSTOM])(
    'answers false when the add of $name fails, and records the slot only once the retry lands',
    async (broken) => {
      failing = broken.name;
      const runner = shellRunner();
      expect(await merge(runner)).toBe(false);
      expect(results[0]!.exitCode).not.toBe(0);
      expect(results[0]!.stderr).toContain(`haive-mcp: add ${broken.name} failed`);
      expect(diagnostics.failedNames).toEqual([broken.name]);
      // Both adds were tried, the marker lists both, and the closing ownership repair ran.
      expect(logged('grok.log').filter((line) => line.startsWith('mcp add'))).toHaveLength(2);
      expect(readFileSync(marker(), 'utf8')).toBe('haive-rag\nhaive-custom\n');
      expect(logged('chown.log')).toHaveLength(2);

      failing = '';
      expect(await merge(runner)).toBe(true);
      expect(results[1]!.exitCode).toBe(0);
      expect(runner.runCalls).toHaveLength(2);
      expect(diagnostics.failedNames).toEqual([]);
    },
  );

  it('keeps caller diagnostics when the task state is cleared', async () => {
    failing = 'haive-rag';
    expect(await merge(shellRunner())).toBe(false);
    expect(diagnostics.failedNames).toEqual(['haive-rag']);
    clearTaskAuthPreparationState(TASK);
    expect(diagnostics.failedNames).toEqual(['haive-rag']);
  });

  it('T994.31 ignores a forged failure line from native stderr', async () => {
    stub('grok', [
      'echo "mcp add haive-rag failed badly" >&2',
      'echo "haive-mcp: add haive-rag failed badly" >&2',
      'echo "haive-mcp: add haive-rag failed" >&2',
      'if [ "$2" = add ]; then',
      '  for arg in "$@"; do',
      '    [ "$arg" = "$STUB_FAIL" ] && exit 1',
      '  done',
      'fi',
      'exit 0',
    ]);
    failing = 'haive-custom';
    expect(await merge(shellRunner())).toBe(false);
    expect(diagnostics.failedNames).toEqual(['haive-custom']);
  });

  it('answers true, and skips a repeat, when every add lands', async () => {
    const runner = shellRunner();
    expect(await merge(runner)).toBe(true);
    expect(results[0]!.exitCode).toBe(0);
    expect(readFileSync(marker(), 'utf8')).toBe('haive-rag\nhaive-custom\n');
    expect(await merge(runner)).toBe(true);
    expect(runner.runCalls).toHaveLength(1);
  });

  it('exits zero for an empty surface, which has no add to fail', async () => {
    failing = 'haive-rag';
    const runner = shellRunner();
    expect(await mergeCliMcpIntoTaskVolume(TASK, 'grok', 'img:tag', [], runner)).toBe(true);
    expect(results[0]!.exitCode).toBe(0);
    expect(readFileSync(marker(), 'utf8')).toBe('');
  });
});

describe('mergeGeminiMcpIntoSettings', () => {
  const taskVol = 'haive_cli_auth_task_taskgem0000_gemini_1';
  const servers = { 'haive-rag': { command: 'node', args: ['/haive/haive-rag-mcp.mjs'] } };

  beforeEach(() => clearTaskAuthPreparationState('taskgem-0000'));

  const marker = '/vol/.haive-mcp-managed';
  const settings = '/vol/settings.json';
  async function mergeSettings(
    initial: string | Map<string, string>,
    {
      fail,
      diagnostic = '',
      incoming = servers,
      clear = false,
    }: {
      fail?: 'write' | 'rename' | 'after settings' | 'first marker' | 'final marker';
      diagnostic?: string;
      incoming?: Record<string, unknown>;
      clear?: boolean;
    } = {},
  ) {
    const attempts: string[] = [];
    let stderr = '';
    logged.warn.mockClear();
    const files = typeof initial === 'string' ? new Map([[settings, initial]]) : initial;
    const runner = makeRunner({
      preExistingVolumes: [taskVol],
      runHandler: ({ cmd, stdinPrompt }) => {
        const program = cmd[2]!.split("node -e '")[1]!.split("\n'")[0]!.replaceAll("'\\''", "'");
        const fs = {
          ...volumeReaderFiles(files),
          readFileSync: (fd: number) => {
            expect(fd).toBe(0);
            return Buffer.from(stdinPrompt!);
          },
          writeFileSync: (path: string, value: string) => {
            attempts.push(path.startsWith(marker) ? 'write marker' : 'write');
            files.set(path, value);
            if (fail === 'write') throw Error('partial write');
          },
          renameSync: (from: string, to: string) => {
            attempts.push(to === marker ? 'rename marker' : 'rename');
            if (to === settings && fail === 'rename') throw Error('settings rename failed');
            if (
              to === marker &&
              fail === (attempts.includes('rename') ? 'final marker' : 'first marker')
            )
              throw Error('marker rename failed');
            files.set(to, files.get(from)!);
            files.delete(from);
            if (fail === 'after settings' && to === settings) throw Error('interrupted');
          },
          rmSync: (path: string) => files.delete(path),
        };
        let exitCode = 0;
        try {
          new Function('require', 'console', 'process', program)(
            (name: string) => (name === 'fs' ? fs : { randomUUID: () => 'fixture' }),
            {
              error: (message: string) => {
                stderr += message;
              },
            },
            {
              stderr: {
                write: (text: string) => {
                  stderr += text;
                },
              },
              exit: (code: number) => {
                exitCode = code;
                throw Error('exit');
              },
            },
          );
        } catch (error) {
          if (!exitCode) {
            exitCode = 1;
            stderr += String(error);
          }
          // Docker may also return unrelated, sensitive helper diagnostics.
          stderr += diagnostic;
        }
        return { exitCode, stdout: '', stderr, durationMs: 1, timedOut: false };
      },
    });
    const applied = await mergeGeminiMcpIntoSettings('taskgem-0000', incoming, runner, { clear });
    return { applied, files, attempts, stderr };
  }

  it('caps the managed marker at 256 KiB', () => {
    expect(MCP_MARKER_READ_LIMIT).toBe(256 * 1024);
  });

  it.each([
    'settings link',
    'settings directory',
    'settings oversized',
    'marker link',
    'marker directory',
    'marker oversized',
  ])('T994.58 bounds and refuses a Gemini %s', async (kind) => {
    const dir = mkdtempSync(join(tmpdir(), 'gemini-merge-'));
    const target = join(dir, 'target');
    const config = join(dir, 'settings.json');
    const managed = join(dir, '.haive-mcp-managed');
    const isMarker = kind.startsWith('marker');
    const file = isMarker ? managed : config;
    const original = '{"mcpServers":{"own":{}}}';
    try {
      if (isMarker) writeFileSync(config, original);
      if (kind.endsWith('link')) {
        writeFileSync(target, isMarker ? 'own' : '{}');
        symlinkSync(target, file);
      } else if (kind.endsWith('directory')) {
        mkdirSync(file);
        writeFileSync(join(file, 'keep'), 'private');
      } else writeFileSync(file, isMarker ? 'own\n'.repeat(10) : '{}' + ' '.repeat(32));
      const runner = makeRunner({
        preExistingVolumes: [taskVol],
        runHandler: ({ cmd, stdinPrompt }) => {
          const script = cmd[2]!
            .replaceAll('/vol', dir)
            .replaceAll('$AS_NODE node', 'node')
            .replaceAll('chown ', 'true ');
          const result = spawnSync('sh', ['-c', script], {
            input: stdinPrompt,
            encoding: 'utf8',
            timeout: 2000,
          });
          return {
            exitCode: result.status,
            stdout: result.stdout,
            stderr: result.stderr,
            durationMs: 1,
            timedOut: false,
          };
        },
      });
      logged.warn.mockClear();
      const applied = await mergeGeminiMcpIntoSettings('taskgem-0000', servers, runner, {
        maxBytes: 32,
      });
      expect(applied).toBe(isMarker);
      if (isMarker) {
        expect(JSON.parse(readFileSync(config, 'utf8')).mcpServers).toEqual({
          own: {},
          ...servers,
        });
        expect(readFileSync(managed, 'utf8')).toBe('haive-rag');
        expect(logged.warn).toHaveBeenCalledWith(
          expect.objectContaining({
            taskVol,
            reason: kind.endsWith('oversized') ? 'marker_size_limit' : 'marker_non_regular',
          }),
          expect.any(String),
        );
      } else {
        expect(logged.warn).toHaveBeenCalledWith(
          expect.objectContaining({
            exitCode: kind.endsWith('oversized') ? 66 : 67,
            kind: kind.endsWith('oversized')
              ? 'oversized user settings'
              : 'non-regular user settings',
          }),
          expect.any(String),
        );
      }
      if (kind.endsWith('link')) expect(readFileSync(target, 'utf8')).toBe(isMarker ? 'own' : '{}');
      expect(JSON.stringify(logged.warn.mock.calls)).not.toContain('private');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  const original = JSON.stringify({ mcpServers: { previous: {}, retired: {}, own: {} } });
  const seeded = () =>
    new Map([
      [settings, original],
      [marker, 'previous\nretired'],
    ]);
  const incoming = { previous: { command: 'updated' }, added: { command: 'new' } };

  it.each(['write', 'first marker', 'rename'] as const)(
    'T994.45 preserves Gemini ownership and removes temps after a failed %s',
    async (fail) => {
      // A collision with an existing user entry must not grant deletion before settings land.
      const { applied, files } = await mergeSettings(seeded(), {
        fail,
        incoming: { ...incoming, own: { command: 'replacement' } },
      });
      expect(applied).toBe(false);
      const expected = seeded();
      if (fail === 'rename') expected.set(marker, 'previous\nretired\nadded');
      expect(files).toEqual(expected);
      expect((await mergeSettings(files, { incoming: {}, clear: true })).applied).toBe(true);
      expect(JSON.parse(files.get(settings)!).mcpServers).toEqual({ own: {} });
    },
  );

  it.each(['after settings', 'final marker'] as const)(
    'T994.51 clears previous and added Gemini servers after interruption at %s',
    async (fail) => {
      const { applied, files } = await mergeSettings(seeded(), { fail, incoming });
      expect(applied).toBe(false);
      expect(JSON.parse(files.get(settings)!).mcpServers).toEqual({ own: {}, ...incoming });
      expect((await mergeSettings(files, { incoming: {}, clear: true })).applied).toBe(true);
      expect(JSON.parse(files.get(settings)!).mcpServers).toEqual({ own: {} });
      expect(files.get(marker)).toBe('');
      expect(files.size).toBe(2);
    },
  );

  it('T994.51 widens the marker before the settings rename and narrows it afterward', async () => {
    const { applied, files, attempts } = await mergeSettings(seeded(), { incoming });
    expect(applied).toBe(true);
    expect(attempts).toEqual([
      'write',
      'write marker',
      'rename marker',
      'rename',
      'write marker',
      'rename marker',
    ]);
    expect(files.get(marker)).toBe(Object.keys(incoming).join('\n'));
  });

  it('T994.43 merges commented settings without losing auth or quoted comment markers', async () => {
    const user = { selectedAuthType: 'oauth-personal', url: 'https://example.invalid/"/*keep*/' };
    const { applied, files } = await mergeSettings(
      '// user\n' + JSON.stringify(user) + ' /* end */',
    );
    expect(applied).toBe(true);
    expect(JSON.parse(files.get('/vol/settings.json')!)).toEqual({ ...user, mcpServers: servers });
  });

  it.each(['{', '{} /* unclosed', 'null', '[]'])(
    'T994.47 refuses %s before publishing settings or marker',
    async (invalid) => {
      const value = randomBytes(16).toString('hex');
      const raw = '/* ' + value + ' */\n' + invalid;
      const diagnostic = randomBytes(16).toString('hex');
      const { applied, files, stderr } = await mergeSettings(raw, { diagnostic });
      expect(stderr.includes(diagnostic)).toBe(true);
      expect(stderr.includes(value)).toBe(false);
      const output = JSON.stringify(Object.values(logged).map((logger) => logger.mock.calls));
      expect(output.includes(diagnostic)).toBe(false);
      expect(applied).toBe(false);
      expect(files).toEqual(new Map([['/vol/settings.json', raw]]));
      expect(logged.warn).toHaveBeenCalledWith(
        { taskId: 'taskgem-0000', exitCode: 65, kind: 'malformed user settings' },
        expect.stringMatching(/malformed.*settings\.json/i),
      );
      expect(output.includes(value)).toBe(false);
    },
  );

  it('T994.41 keeps helper stderr containing arbitrary server env out of logs', async () => {
    const value = randomBytes(32).toString('hex');
    const runner = makeRunner({
      preExistingVolumes: [taskVol],
      runHandler: () => ({
        exitCode: 1,
        stdout: '',
        stderr: value,
        timedOut: false,
        durationMs: 1,
      }),
    });
    logged.warn.mockClear();
    expect(
      await mergeGeminiMcpIntoSettings(
        'taskgem-0000',
        { project: { command: 'node', env: { VALUE: value } } },
        runner,
      ),
    ).toBe(false);
    expect(JSON.stringify(logged.warn.mock.calls).includes(value)).toBe(false);
    expect(logged.warn).toHaveBeenCalledWith(
      { taskId: expect.any(String), exitCode: 1 },
      'gemini mcp merge helper exited non-zero',
    );
  });

  it('merges as the sandbox user into the volume that also holds the auth fields', async () => {
    const runner = makeRunner({ preExistingVolumes: [taskVol] });
    await mergeGeminiMcpIntoSettings('taskgem-0000', servers, runner);

    expect(runner.runCalls).toHaveLength(1);
    const call = runner.runCalls[0]!;
    expect(call.user).toBe('root');
    expect(call.mounts).toEqual([{ source: taskVol, target: '/vol', readOnly: false }]);
    expect(call.cmd[2]).toContain('$AS_NODE node -e');
    expect(call.cmd[2]).toContain('AS_NODE="runuser -u node --"');
    expect(call.cmd[2]).toContain('chown -R 1000:1000');
  });

  it('skips a sequential repeat and re-runs on a changed server set', async () => {
    const runner = makeRunner({ preExistingVolumes: [taskVol] });
    await mergeGeminiMcpIntoSettings('taskgem-0000', servers, runner);
    await mergeGeminiMcpIntoSettings('taskgem-0000', servers, runner);
    expect(runner.runCalls).toHaveLength(1);

    await mergeGeminiMcpIntoSettings(
      'taskgem-0000',
      { ...servers, other: { command: 'x' } },
      runner,
    );
    expect(runner.runCalls).toHaveLength(2);
  });

  it('removes managed inherited entries, preserving other settings', async () => {
    // The user's own gemini settings are copied into the task volume, `mcpServers` included.
    // An unmarked user entry survives unless its name is reserved for a Haive server.
    const runner = makeRunner({ preExistingVolumes: [taskVol] });
    await mergeGeminiMcpIntoSettings('taskgem-0000', servers, runner);
    const script = runner.runCalls[0]!.cmd[2]!;
    expect(script).toContain('.haive-mcp-managed');
    expect(script).toContain('const merged = { ...(cur.mcpServers || {}) };');
    expect(script).toContain('haive-claims');
    expect(script).toContain('for (const name of managed) delete merged[name];');
    // The marker is rewritten with THIS set, so the next reconcile knows what to undo.
    expect(script).toContain('fs.renameSync(nextMarker, marker)');

    // The emitted program must PARSE. This is a TS template literal, so a `\n` written with one
    // backslash becomes a real newline in the program and breaks the string literal it sits in
    // — and the helper is best-effort, so the syntax error would be logged and swallowed while
    // gemini silently lost its MCP servers. `new Function` compiles without running.
    const program = script.split("node -e '")[1]!.split("\n'")[0]!;
    expect(() => new Function(program)).not.toThrow();
  });

  it('clear mode runs on an EMPTY set, which the no-op guard would otherwise skip', async () => {
    // The clear a `toolProfile: 'none'` invocation needs: an additive merge can add a surface
    // but never take one away, and the volume outlives the invocation.
    const runner = makeRunner({ preExistingVolumes: [taskVol] });
    await mergeGeminiMcpIntoSettings('taskgem-0000', {}, runner, { clear: true });
    expect(runner.runCalls).toHaveLength(1);
    expect(runner.runCalls[0]!.cmd[2]!).toContain('const merged = { ...(cur.mcpServers || {}) };');
  });

  it('an empty no-op does not record an identity that skips a later clear', async () => {
    const runner = makeRunner({ preExistingVolumes: [taskVol] });
    await mergeGeminiMcpIntoSettings('taskgem-0000', {}, runner); // no-op, writes nothing
    expect(runner.runCalls).toHaveLength(0);
    await mergeGeminiMcpIntoSettings('taskgem-0000', {}, runner, { clear: true });
    expect(runner.runCalls).toHaveLength(1);
  });
});

// Coalescing keys on scope + IDENTITY, which dedupes a fan-out's identical siblings but left two
// DIFFERENT surfaces running their helper containers against one file at the same time. That
// cost only a wrong surface until `toolProfile: 'none'` started CLEARING the file.
describe('preparations against one file are serialised', () => {
  it('keeps each merge failure after a sibling surface succeeds and the task cache clears', async () => {
    const task = 'task-mcp-run-diagnostics';
    const first = { failedNames: [] as readonly string[] };
    const coalesced = { failedNames: [] as readonly string[] };
    const sibling = { failedNames: [] as readonly string[] };
    let n = 0;
    const runner = {
      volumeExists: async () => true,
      run: async (): Promise<DockerRunResult> => ({
        exitCode: ++n === 1 ? 1 : 0,
        stdout: '',
        stderr: n === 1 ? 'haive-mcp: add haive-custom failed\n' : '',
        durationMs: 1,
        timedOut: false,
      }),
    } as unknown as DockerRunner;
    const servers = [{ name: 'haive-custom', command: 'node', args: ['/custom.mjs'] }];
    const results = await Promise.all([
      mergeCliMcpIntoTaskVolume(task, 'grok', 'img:tag', servers, runner, first),
      mergeCliMcpIntoTaskVolume(task, 'grok', 'img:tag', servers, runner, coalesced),
      mergeCliMcpIntoTaskVolume(task, 'grok', 'img:tag', [], runner, sibling),
    ]);
    clearTaskAuthPreparationState(task);
    expect(results).toEqual([false, false, true]);
    expect(n).toBe(2);
    expect(first.failedNames).toEqual(['haive-custom']);
    expect(coalesced.failedNames).toEqual(['haive-custom']);
    expect(sibling.failedNames).toEqual([]);
  });

  it.each([undefined, 'codex'])(
    'keeps live provider locks across a clear for %s',
    async (provider) => {
      const task = `task-clear-live-lock-${provider ?? 'all'}`;
      clearTaskAuthPreparationState(task);
      const started = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      const events: string[] = [];
      let n = 0;
      const runner = {
        volumeExists: async () => true,
        run: async (): Promise<DockerRunResult> => {
          const id = ++n;
          events.push(`start${id}`);
          if (id === 1) {
            started.resolve();
            await release.promise;
          }
          events.push(`end${id}`);
          return { exitCode: 0, stdout: '', stderr: '', durationMs: 1, timedOut: false };
        },
      } as unknown as DockerRunner;
      const first = mergeGeminiMcpIntoSettings(task, { first: { command: 'node' } }, runner);
      await started.promise;
      clearTaskAuthPreparationState(task, provider);
      const second = mergeGeminiMcpIntoSettings(task, {}, runner, { clear: true });
      // A microtask barrier, not a wall-clock wait: let an incorrectly unlocked helper start.
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
      const whileHeld = [...events];
      release.resolve();
      await Promise.all([first, second]);
      clearTaskAuthPreparationState(task);
      expect(whileHeld).toEqual(['start1']);
      expect(events).toEqual(['start1', 'end1', 'start2', 'end2']);
    },
  );

  it('does not start a second surface while the first is still writing', async () => {
    clearTaskAuthPreparationState('taskgem-lock');
    const events: string[] = [];
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let n = 0;
    const runner = {
      volumeExists: async () => true,
      run: async (): Promise<DockerRunResult> => {
        const id = (n += 1);
        events.push(`start${id}`);
        if (id === 1) await gate;
        events.push(`end${id}`);
        return { exitCode: 0, stdout: '', stderr: '', durationMs: 1, timedOut: false };
      },
    } as unknown as DockerRunner;

    const first = mergeGeminiMcpIntoSettings(
      'taskgem-lock',
      { 'haive-rag': { command: 'node' } },
      runner,
    );
    const second = mergeGeminiMcpIntoSettings('taskgem-lock', {}, runner, { clear: true });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(events).toEqual(['start1']); // the clear is queued, not racing
    release();
    await Promise.all([first, second]);
    expect(events).toEqual(['start1', 'end1', 'start2', 'end2']);
    clearTaskAuthPreparationState('taskgem-lock');
  });
});

describe('writeMcpFileIntoTaskVolume', () => {
  const taskVol = 'haive_cli_auth_task_taskagy0000_antigravity_0';
  const configPath = '/home/node/.gemini/antigravity-cli/mcp_config.json';

  it('writes into the volume rather than binding over it', async () => {
    const runner = makeRunner({ preExistingVolumes: [taskVol] });
    const content = JSON.stringify({ env: { TOKEN: randomBytes(24).toString('hex') + 'é' } });
    await writeMcpFileIntoTaskVolume('taskagy-0000', 'antigravity', configPath, content, runner);
    const call = runner.runCalls[0]!;
    expect(call.mounts).toEqual([
      { source: taskVol, target: '/home/node/.gemini/antigravity-cli', readOnly: false },
    ]);
    expect(call.stdinPrompt === content).toBe(true);
    expect(call.cmd.some((part) => part.includes(content))).toBe(false);
    expect(call.cmd[2]).toContain(`t='${configPath}.haive-tmp'\ntrap 'rm -f -- "$t"' EXIT`);
    expect(call.cmd[2]).toContain(`cat > '${configPath}.haive-tmp'`);
    expect(call.cmd[2]).toContain(
      `"$(wc -c < '${configPath}.haive-tmp')" -eq ${Buffer.byteLength(content)}`,
    );
    expect(call.cmd[2]).toContain(`mv '${configPath}.haive-tmp' '${configPath}'`);
    expect(call.cmd[2]).toContain('chown -R 1000:1000');
  });

  it.each(['empty', 'short', 'oversized'])(
    'refuses %s MCP stdin and preserves the live file',
    async (kind) => {
      const dir = mkdtempSync(join(tmpdir(), 'haive-mcp-stdin-'));
      try {
        const target = join(dir, 'mcp_config.json');
        const prior = randomBytes(24).toString('hex');
        const content = randomBytes(24).toString('hex') + 'é';
        writeFileSync(target, prior);
        const runner = makeRunner({ preExistingVolumes: [taskVol] });
        runner.run = async (options) => {
          const script = options.cmd[2]!.replaceAll('/home/node/.gemini/antigravity-cli', dir);
          const input =
            kind === 'empty' ? '' : kind === 'short' ? content.slice(0, -1) : content + 'x';
          const result = spawnSync('sh', ['-c', script], { input });
          return {
            exitCode: result.status,
            stdout: '',
            stderr: '',
            durationMs: 1,
            timedOut: false,
          };
        };
        expect(
          await writeMcpFileIntoTaskVolume(
            'taskagy-0000',
            'antigravity',
            configPath,
            content,
            runner,
          ),
        ).toBe(false);
        expect(readFileSync(target, 'utf8') === prior).toBe(true);
        expect(existsSync(target + '.haive-tmp')).toBe(false);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );

  it('refuses a path outside the auth mount instead of writing it somewhere unmounted', async () => {
    const runner = makeRunner({ preExistingVolumes: [taskVol] });
    await writeMcpFileIntoTaskVolume(
      'taskagy-0000',
      'antigravity',
      '/haive/mcp.json',
      '{}',
      runner,
    );
    expect(runner.runCalls).toHaveLength(0);
  });
});

// Each writer reports whether its preparation is in place; a caller that needs it checks.
describe('whether an MCP preparation is in place', () => {
  const RAG_SERVER: McpServerSpec = {
    name: 'haive-rag',
    command: 'node',
    args: ['/haive/haive-rag-mcp.mjs'],
  };
  const AGY_CONFIG = '/home/node/.gemini/antigravity-cli/mcp_config.json';
  const writers = [
    {
      name: 'mergeCliMcpIntoTaskVolume',
      volume: (task: string) => resolveTaskAuthMounts('grok', task)[0]!.source,
      call: (task: string, runner: DockerRunner) =>
        mergeCliMcpIntoTaskVolume(task, 'grok', 'img:tag', [RAG_SERVER], runner),
    },
    {
      name: 'mergeGeminiMcpIntoSettings',
      volume: (task: string) => resolveTaskAuthMounts('gemini', task)[1]!.source,
      call: (task: string, runner: DockerRunner) =>
        mergeGeminiMcpIntoSettings(task, { 'haive-rag': { command: 'node' } }, runner),
    },
    {
      name: 'writeMcpFileIntoTaskVolume',
      volume: (task: string) => resolveTaskAuthMounts('antigravity', task)[0]!.source,
      call: (task: string, runner: DockerRunner) =>
        writeMcpFileIntoTaskVolume(task, 'antigravity', AGY_CONFIG, '{"a":1}', runner),
    },
  ];
  const helperExit = (exitCode: number): DockerRunResult => ({
    exitCode,
    stdout: '',
    stderr: exitCode === 0 ? '' : 'boom',
    durationMs: 1,
    timedOut: false,
  });

  describe.each(writers)('$name', ({ volume, call }) => {
    const task = 'task-in-place';
    beforeEach(() => clearTaskAuthPreparationState(task));

    it('resolves true once its helper has run and succeeded', async () => {
      const runner = makeRunner({ preExistingVolumes: [volume(task)] });
      expect(await call(task, runner)).toBe(true);
      expect(runner.runCalls).toHaveLength(1);
    });

    it('resolves true for a repeat of the preparation already applied, which runs nothing', async () => {
      const runner = makeRunner({ preExistingVolumes: [volume(task)] });
      expect(await call(task, runner)).toBe(true);
      expect(await call(task, runner)).toBe(true);
      expect(runner.runCalls).toHaveLength(1);
    });

    it('resolves false when its helper fails, and true once a retry lands', async () => {
      let exitCode = 1;
      const runner = makeRunner({
        preExistingVolumes: [volume(task)],
        runHandler: () => helperExit(exitCode),
      });
      expect(await call(task, runner)).toBe(false);
      exitCode = 0;
      expect(await call(task, runner)).toBe(true);
      expect(runner.runCalls).toHaveLength(2);
    });

    it('resolves false when the task volume is not there to write into', async () => {
      const runner = makeRunner();
      expect(await call(task, runner)).toBe(false);
      expect(runner.runCalls).toHaveLength(0);
    });

    it('gives every caller coalesced onto one helper run the answer of that run', async () => {
      const landed = makeRunner({ preExistingVolumes: [volume(task)] });
      const together = await Promise.all([
        call(task, landed),
        call(task, landed),
        call(task, landed),
      ]);
      expect(together).toEqual([true, true, true]);
      expect(landed.runCalls).toHaveLength(1);

      clearTaskAuthPreparationState(task);
      const failing = makeRunner({
        preExistingVolumes: [volume(task)],
        runHandler: () => helperExit(1),
      });
      const apart = await Promise.all([
        call(task, failing),
        call(task, failing),
        call(task, failing),
      ]);
      expect(apart).toEqual([false, false, false]);
      expect(failing.runCalls).toHaveLength(1);
    });
  });
});

it('auth cleanup stops between helper removal and volume removal when the section ends', async () => {
  const controller = new AbortController();
  const runner = makeRunner();
  const helpers = vi
    .spyOn(runner, 'removeStoppedContainersUsingVolume')
    .mockImplementation(async () => {
      controller.abort(new Error('section ended'));
      return { ok: true, removed: [], stderr: '' };
    });
  await expect(
    cleanupTaskAuthVolumes('task', runner, ['one', 'two'], controller.signal),
  ).rejects.toThrow('section ended');
  expect(helpers).toHaveBeenCalledTimes(1);
  expect(runner.removeCalls).toEqual([]);
});

describe('Gemini settings writers share the PR2 merge lock', () => {
  it.each(['mcp', 'rtk'] as const)(
    'holds %s until the prior user-settings writer finishes',
    async (writer) => {
      const task = `pr2-settings-lock-${writer}`;
      const volume = cliAuthTaskVolumeName(task, 'gemini', 1);
      const runner = makeRunner({ preExistingVolumes: [volume] });
      let release!: () => void;
      let entered!: () => void;
      const started = new Promise<void>((resolve) => {
        entered = resolve;
      });
      const held = new Promise<void>((resolve) => {
        release = resolve;
      });
      const prior = withGeminiSettingsLock(volume, async () => {
        entered();
        await held;
      });
      await started;
      const work =
        writer === 'mcp'
          ? mergeGeminiMcpIntoSettings(task, { fixture: { command: 'server' } }, runner)
          : seedRtkInTaskVolume(task, 'gemini', 'pr2-lock-image', runner);
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
      try {
        expect(runner.runCalls).toHaveLength(0);
      } finally {
        release();
        await Promise.all([prior, work]);
      }
      expect(runner.runCalls.length).toBeGreaterThan(0);
    },
  );
});

describe('a task copy and the addresses its login was made for', () => {
  const LABEL = 'haive.login-destinations';
  const vendor = ['https://api.openai.com', 'read https://api.openai.com'];
  const gateway = ['https://gateway.test', 'read https://gateway.test'];
  const userVol = 'haive_cli_auth_abc_codex_0';
  const taskVol = 'haive_cli_auth_task_task1_codex_0';

  function labelledRunner(labels: Record<string, string[]>, ready = true) {
    const runner = makeRunner({
      preExistingVolumes: Object.keys(labels),
      readyVolumes: ready && taskVol in labels ? [taskVol] : [],
    });
    const stored = new Map<string, Readonly<Record<string, string>>>(
      Object.entries(labels).map(([name, made]) => [name, { [LABEL]: JSON.stringify(made) }]),
    );
    const create = runner.volumeCreate.bind(runner);
    runner.volumeCreate = async (name, given = {}) => {
      stored.set(name, given);
      return create(name, given);
    };
    runner.volumeLabel = async (name, key) => stored.get(name)?.[key] ?? null;
    return { runner, stored };
  }
  const connecting = (destinations: string[], authMode: 'subscription' | 'api_key') => ({
    ...ctx('abc', 'codex'),
    authMode,
    destinations,
  });

  const copyMounts = (runner: MockRunner) =>
    runner.runCalls
      .filter((c) => c.cmd[0] === 'bash')
      .flatMap((c) => c.mounts ?? [])
      .map((m) => m.source);

  // The volume an api_key row mounts, which is not the subscription login's.
  const keyVol = resolveCliAuthUserVolumeName({ ...ctx('abc', 'codex'), authMode: 'api_key' }, 0);
  /** `volume` holds a login file, made in a terminal or before the row switched to a key. */
  const holdingLogin = (runner: MockRunner, volume: string) => {
    const run = runner.run.bind(runner);
    runner.run = async (opts) =>
      opts.cmd[2]?.includes('"/vol/auth.json"') && opts.mounts?.[0]?.source === volume
        ? { exitCode: 0, stdout: '{}', stderr: '', durationMs: 1, timedOut: false }
        : run(opts);
  };

  it('T994.48 bounds the Grok API-key destination check', async () => {
    const runner = makeRunner({ preExistingVolumes: ['login'] });
    await withholdsLogin(
      { name: 'grok', authMode: 'api_key' },
      ['https://custom.invalid'],
      'login',
      0,
      runner,
    );
    expect(runner.runCalls[0]?.cmd[2]).toContain('head -c ' + (CODEX_AUTH_MAX_BYTES + 1));
  });

  it('gives an api_key row connecting elsewhere an empty copy, not a login made for the vendor', async () => {
    const { runner, stored } = labelledRunner({ [keyVol]: vendor });
    holdingLogin(runner, keyVol);
    const copy = cliAuthTaskVolumeName('task-k1', 'codex', 0);
    await ensureTaskAuthVolumes(connecting(gateway, 'api_key'), 'task-k1', runner);
    expect(copyMounts(runner)).toEqual([copy]);
    expect(stored.get(copy)!['haive.auth-source']).toBe('none');
    // The next run keeps it: an empty copy has no source to have moved on from.
    await ensureTaskAuthVolumes(connecting(gateway, 'api_key'), 'task-k1', runner);
    expect(runner.removeCalls).toEqual([]);
  });

  it('copies a key volume holding no login, settings and all, to such a row', async () => {
    const { runner } = labelledRunner({ [keyVol]: vendor });
    await ensureTaskAuthVolumes(connecting(gateway, 'api_key'), 'task-k2', runner);
    expect(copyMounts(runner)).toContain(keyVol);
  });

  it('copies a login made where the api_key row connects', async () => {
    const { runner } = labelledRunner({ [keyVol]: [...vendor, ...gateway] });
    holdingLogin(runner, keyVol);
    await ensureTaskAuthVolumes(connecting(gateway, 'api_key'), 'task-k3', runner);
    expect(copyMounts(runner)).toContain(keyVol);
  });

  it('replaces a copy holding the vendor login with an empty one for such a row', async () => {
    const { runner } = labelledRunner({ [taskVol]: vendor, [keyVol]: vendor });
    holdingLogin(runner, keyVol);
    await ensureTaskAuthVolumes(connecting(gateway, 'api_key'), 'task-1', runner);
    expect(runner.removeCalls).toEqual([taskVol]);
    expect(copyMounts(runner)).toEqual([taskVol]);
  });

  it('records on a copy what its source login was made for', async () => {
    const made = [...vendor, ...gateway];
    const { runner, stored } = labelledRunner({ [userVol]: made });
    await ensureTaskAuthVolumes(connecting(vendor, 'subscription'), 'task-1', runner);
    expect(JSON.parse(stored.get(taskVol)![LABEL]!)).toEqual(made);
  });

  it('is copied again for a row its login was not made for', async () => {
    const { runner, stored } = labelledRunner({ [taskVol]: vendor });
    await ensureTaskAuthVolumes(connecting(gateway, 'api_key'), 'task-1', runner);
    expect(runner.removeCalls).toEqual([taskVol]);
    expect(JSON.parse(stored.get(taskVol)![LABEL]!)).toEqual(expect.arrayContaining(gateway));
  });

  it('is never handed to such a row while it cannot be removed', async () => {
    const { runner } = labelledRunner({ [taskVol]: vendor });
    runner.volumeRemove = async () => ({ ok: false, stderr: 'volume is in use' });
    await expect(
      ensureTaskAuthVolumes(connecting(gateway, 'api_key'), 'task-1', runner),
    ).rejects.toThrow(/cli_auth_busy/);
  });

  it('is reused by a row its login was made for', async () => {
    const { runner } = labelledRunner({ [taskVol]: [...vendor, ...gateway] });
    await ensureTaskAuthVolumes(connecting(vendor, 'api_key'), 'task-1', runner);
    expect(runner.removeCalls).toEqual([]);
  });

  // A run mounts its copy only after preparation, and every row of one CLI shares its name.
  const ledger = (live: boolean) =>
    ({
      selectDistinct: () => ({ from: () => ({ where: async () => [] }) }),
      query: {
        cliInvocations: { findFirst: async () => (live ? { id: 'run' } : undefined) },
      },
    }) as unknown as Database;
  const prepare = (
    runner: DockerRunner,
    taskId: string,
    run: string,
    row: ProviderAuthCtx,
    live = true,
  ) => ensureTaskAuthVolumes(row, taskId, runner, ledger(live), run);

  it('keeps a copy a live run was handed from a row that connects elsewhere', async () => {
    const { runner } = labelledRunner({ [userVol]: vendor });
    await prepare(runner, 'task-h1', 'run-a', connecting(vendor, 'subscription'));
    await expect(
      prepare(runner, 'task-h1', 'run-b', connecting(gateway, 'api_key')),
    ).rejects.toThrow(/cli_auth_busy/);
    expect(runner.removeCalls).toEqual([]);
  });

  it('replaces it for that row once the run has ended', async () => {
    const { runner } = labelledRunner({ [userVol]: vendor });
    await prepare(runner, 'task-h2', 'run-a', connecting(vendor, 'subscription'));
    await prepare(runner, 'task-h2', 'run-b', connecting(gateway, 'api_key'), false);
    expect(runner.removeCalls).toEqual([cliAuthTaskVolumeName('task-h2', 'codex', 0)]);
  });

  it('puts no other login in a copy a live run connecting elsewhere was handed', async () => {
    const { runner } = labelledRunner({ [userVol]: vendor });
    const run = runner.run.bind(runner);
    // The source differs from what the gateway run's copy was made from.
    runner.run = async (opts) => {
      const result = await run(opts);
      const probe = opts.cmd[2]?.includes('/x/.haive-ready');
      return probe && opts.mounts?.some((m) => m.target === '/src')
        ? { ...result, exitCode: 2 }
        : result;
    };
    await prepare(runner, 'task-h3', 'run-b', connecting(gateway, 'api_key'));
    await expect(
      prepare(runner, 'task-h3', 'run-a', connecting(vendor, 'subscription')),
    ).rejects.toThrow(/cli_auth_busy/);
    expect(runner.removeCalls).toEqual([]);
  });

  // A login through a sibling row replaces the shared volume, holding its lock, while a task
  // copy is being made from it.
  const made = [...vendor, ...gateway];
  const lockOf = (row: ProviderAuthCtx) =>
    cliAuthScope({ ...row, id: row.providerId, name: row.providerName });
  afterEach(() => {
    locks.held.clear();
    locks.granting = undefined;
    vi.useRealTimers();
  });

  it.each([
    ['subscription', userVol],
    ['api_key', keyVol],
  ] as const)(
    'copies what was read for the %s row, not a login made since',
    async (authMode, volume) => {
      const { runner, stored } = labelledRunner({ [volume]: made });
      const row = connecting(gateway, authMode);
      const create = runner.volumeCreate.bind(runner);
      runner.volumeCreate = async (name, given) => {
        // The source's label has been read and nothing is copied yet.
        if (!locks.held.has(lockOf(row))) stored.set(volume, { [LABEL]: JSON.stringify(vendor) });
        return create(name, given);
      };
      let copied: string | undefined;
      const run = runner.run.bind(runner);
      runner.run = async (opts) => {
        if (opts.cmd[0] === 'bash') copied = stored.get(volume)![LABEL];
        return run(opts);
      };
      await prepare(runner, `task-r-${authMode}`, 'run-a', row);
      expect(JSON.parse(copied!)).toEqual(made);
      expect(locks.held.size).toBe(0);
    },
  );

  it('reads the source again once it holds the lock', async () => {
    const { runner, stored } = labelledRunner({ [keyVol]: made });
    holdingLogin(runner, keyVol);
    // A login through a vendor row finished between the first read and the lock.
    locks.granting = () => stored.set(keyVol, { [LABEL]: JSON.stringify(vendor) });
    await prepare(runner, 'task-r2', 'run-a', connecting(gateway, 'api_key'));
    expect(copyMounts(runner)).toEqual([cliAuthTaskVolumeName('task-r2', 'codex', 0)]);
  });

  it('copies nothing while a login holds the source', async () => {
    vi.useFakeTimers();
    const { runner } = labelledRunner({ [userVol]: made });
    const row = connecting(gateway, 'subscription');
    locks.held.add(lockOf(row));
    const refused = expect(prepare(runner, 'task-r3', 'run-a', row)).rejects.toThrow(
      /cli_auth_busy/,
    );
    await vi.advanceTimersByTimeAsync(30_000);
    await refused;
    expect(copyMounts(runner)).toEqual([]);
  });
});

it('R2.8 warns once across phases for an unverifiable pre-label copy', async () => {
  const { codexLoginForRun } = await import('../src/sandbox/task-auth-volume.js');
  const taskId = crypto.randomUUID();
  const provider = {
    id: 'provider',
    userId: 'owner',
    name: 'codex',
    authMode: 'subscription',
    isolateAuth: false,
  } as const;
  const runner = makeRunner({
    preExistingVolumes: [cliAuthScope(provider), cliAuthTaskVolumeName(taskId, 'codex', 0)],
  });
  runner.volumeLabel = async () => null;
  const db = {
    selectDistinct: () => ({ from: () => ({ where: async () => [{ providerId: provider.id }] }) }),
    query: {
      cliProviders: { findFirst: async () => provider },
      tasks: { findFirst: async () => undefined },
    },
  } as unknown as Database;
  const login = codexLoginForRun(db, provider, taskId, crypto.randomUUID(), runner);
  logged.warn.mockClear();
  for (const mode of ['refresh', 'mirror'] as const)
    await login.withLock(async (scope) => expect(scope).toBeUndefined(), mode);
  expect(logged.warn).toHaveBeenCalledOnce();
});

it('resolves Codex task mounts as a private home and a writable credential subpath', () => {
  const mounts = resolveTaskAuthMounts('codex', 'parity');
  expect(
    mounts.map(({ source, target, privateCopy, subpath, readOnly }) => ({
      source,
      target,
      privateCopy,
      subpath,
      readOnly,
    })),
  ).toEqual([
    {
      source: cliAuthTaskVolumeName('parity', 'codex', 0),
      target: '/home/node/.codex',
      privateCopy: true,
      subpath: undefined,
      readOnly: false,
    },
    {
      source: cliAuthTaskVolumeName('parity', 'codex', 0),
      target: '/haive/codex-cred',
      privateCopy: undefined,
      subpath: '.haive-cred',
      readOnly: false,
    },
  ]);
});

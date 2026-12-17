import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import type { CliCommandSpec } from '../src/cli-adapters/types.js';

type Step = 'recheck' | 'owner' | 'claude' | 'gemini';
const stubs = vi.hoisted(() => ({
  run: vi.fn(),
  recheck: vi.fn(),
  claude: vi.fn(),
  gemini: vi.fn(),
  selectLimit: vi.fn(),
}));
vi.mock('../src/db.js', () => ({
  getDb: () => ({
    select: () => ({ from: () => ({ where: () => ({ limit: stubs.selectLimit }) }) }),
  }),
}));
vi.mock('../src/sandbox/sandbox-runner.js', async (original) => ({
  ...(await original<typeof import('../src/sandbox/sandbox-runner.js')>()),
  runInSandbox: stubs.run,
}));
vi.mock('../src/queues/cli-exec/toolchain-audit.js', () => ({
  recheckInvocationToolchain: stubs.recheck,
}));
vi.mock('../src/queues/cli-exec/claude-project-settings.js', async (original) => ({
  ...(await original<typeof import('../src/queues/cli-exec/claude-project-settings.js')>()),
  protectClaudeProjectSettings: stubs.claude,
}));
vi.mock('../src/queues/cli-exec/gemini-project-settings.js', () => ({
  protectGeminiProjectSettings: stubs.gemini,
}));
vi.mock('../src/queues/cli-exec/preempt-mark.js', () => ({
  consumePreemptionMark: async () => null,
}));
const storageRoot = await mkdtemp(join(tmpdir(), 'haive-prepare-bound-'));
vi.stubEnv('REPO_STORAGE_ROOT', storageRoot);
const { createSandboxSpawner } = await import('../src/queues/cli-exec/exec-core.js');
afterAll(async () => {
  vi.unstubAllEnvs();
  await rm(storageRoot, { recursive: true, force: true });
});

const taskId = randomUUID();
const invocationId = randomUUID();
const spec = (planSnapshot = false): CliCommandSpec =>
  ({
    command: 'cli',
    args: ['-p', 'x'],
    env: {},
    ...(planSnapshot ? { planSnapshot: { schemaVersion: 1 } } : {}),
  }) as unknown as CliCommandSpec;
const never = () => new Promise<never>(() => {});
const sandboxResult = { exitCode: 0, stdout: 'ok', stderr: '', durationMs: 1, timedOut: false };
let now = 0;
const deadline = () => ({ atMs: 1000, now: () => now });
const supervision = { installId: 'bench_t2a' };
const spawner = () =>
  createSandboxSpawner(null, null, null, '/w', null, [], [], [], taskId, invocationId);
const flush = async () => {
  for (let i = 0; i < 20; i++) await Promise.resolve();
};

/** The named step never settles; every other one passes through. */
function stall(step: Step | null, late?: { resolve: () => void }) {
  const hang = (): Promise<never> =>
    late
      ? new Promise<never>((_r, reject) => {
          late.resolve = () => reject(new Error('late failure'));
        })
      : never();
  stubs.recheck.mockImplementation((s: CliCommandSpec, image: string | null) =>
    step === 'recheck' ? hang() : Promise.resolve({ spec: s, image }),
  );
  stubs.claude.mockImplementation((_a, _b, _c, _d, _e, args: string[]) =>
    step === 'claude' ? hang() : Promise.resolve({ args, files: [] }),
  );
  stubs.gemini.mockImplementation(() =>
    step === 'gemini' ? hang() : Promise.resolve({ files: [], env: {} }),
  );
  stubs.selectLimit.mockImplementation(() =>
    step === 'owner' ? hang() : Promise.resolve([{ taskId }]),
  );
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.clearAllMocks();
  now = 0;
  stubs.run.mockResolvedValue(sandboxResult);
});
afterEach(() => vi.useRealTimers());

const STEPS: [Step, boolean][] = [
  ['recheck', false],
  ['owner', true],
  ['claude', false],
  ['gemini', false],
];

describe.each(STEPS)('stalled %s step under supervision', (step, snapshot) => {
  beforeEach(() => stall(step));

  it('the deadline passing resolves timed out and never creates a sandbox', async () => {
    const settled = vi.fn();
    void spawner()(spec(snapshot), { supervision, deadline: deadline() }).then(settled);
    await flush();
    expect(settled).not.toHaveBeenCalled();
    now = 1000;
    await vi.advanceTimersByTimeAsync(1000);
    expect(settled).toHaveBeenCalledWith({
      exitCode: null,
      stdout: '',
      stderr: '',
      durationMs: 0,
      timedOut: true,
    });
    expect(stubs.run).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('an abort while pending resolves not timed out and never creates a sandbox', async () => {
    const abort = new AbortController();
    const out = spawner()(spec(snapshot), {
      supervision,
      deadline: deadline(),
      signal: abort.signal,
    });
    await flush();
    abort.abort();
    await expect(out).resolves.toMatchObject({ exitCode: null, timedOut: false });
    expect(stubs.run).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('stop conditions', () => {
  it('an already aborted signal resolves at once and no step starts', async () => {
    stall(null);
    const abort = new AbortController();
    abort.abort();
    await expect(
      spawner()(spec(), { supervision, deadline: deadline(), signal: abort.signal }),
    ).resolves.toMatchObject({ exitCode: null, timedOut: false });
    expect(stubs.recheck).not.toHaveBeenCalled();
    expect(stubs.run).not.toHaveBeenCalled();
  });

  it('a step that completes or fails after the stop changes nothing', async () => {
    const late = { resolve: () => {} };
    stall('recheck', late);
    const abort = new AbortController();
    const unhandled = vi.fn();
    process.on('unhandledRejection', unhandled);
    const out = spawner()(spec(), { supervision, deadline: deadline(), signal: abort.signal });
    await flush();
    abort.abort();
    await out;
    late.resolve();
    await flush();
    process.off('unhandledRejection', unhandled);
    expect(unhandled).not.toHaveBeenCalled();
    expect(stubs.claude).not.toHaveBeenCalled();
    expect(stubs.run).not.toHaveBeenCalled();
  });

  it('a step that resolves after the stop is not followed by the next step', async () => {
    let finish: (v: unknown) => void = () => {};
    stubs.recheck.mockImplementation(
      (s: CliCommandSpec) => new Promise((r) => (finish = () => r({ spec: s, image: null }))),
    );
    const abort = new AbortController();
    const out = spawner()(spec(), { supervision, deadline: deadline(), signal: abort.signal });
    await flush();
    abort.abort();
    await out;
    finish(undefined);
    await flush();
    expect(stubs.claude).not.toHaveBeenCalled();
    expect(stubs.run).not.toHaveBeenCalled();
  });
});

describe('without supervision', () => {
  it('a stalled step never resolves and adds no timer or abort listener', async () => {
    stall('recheck');
    const abort = new AbortController();
    const add = vi.spyOn(abort.signal, 'addEventListener');
    const settled = vi.fn();
    void spawner()(spec(), { signal: abort.signal, deadline: deadline() }).then(settled, settled);
    await flush();
    now = 5000;
    await vi.advanceTimersByTimeAsync(10_000);
    expect(settled).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
    expect(add).not.toHaveBeenCalled();
    expect(stubs.run).not.toHaveBeenCalled();
  });
});

describe('a fast supervised run', () => {
  it('reaches the sandbox with its options and leaves no timer behind', async () => {
    stall(null);
    const abort = new AbortController();
    const remove = vi.spyOn(abort.signal, 'removeEventListener');
    const given = deadline();
    const out = await spawner()(spec(), {
      supervision,
      deadline: given,
      signal: abort.signal,
    });
    expect(out).toMatchObject({ exitCode: 0, stdout: 'ok', timedOut: false });
    expect(stubs.run).toHaveBeenCalledTimes(1);
    expect(stubs.run.mock.calls[0]![0]).toMatchObject({ supervision, deadline: given });
    expect(remove).toHaveBeenCalledWith('abort', expect.any(Function));
    expect(vi.getTimerCount()).toBe(0);
  });
});

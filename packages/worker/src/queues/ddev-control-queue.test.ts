import { randomBytes, randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  repo: { status: 'ready' } as { status: string },
  taskRow: vi.fn(),
  exec: vi.fn(),
  ensure: vi.fn(),
  handle: vi.fn(),
  workspace: vi.fn(),
  recovery: vi.fn(),
  repoReads: vi.fn(),
  mounts: vi.fn(),
  debug: vi.fn(),
  warn: vi.fn(),
}));
vi.mock('@haive/shared', async (original) => ({
  ...(await original<typeof import('@haive/shared')>()),
  logger: { child: () => ({ debug: h.debug, warn: h.warn, info: vi.fn(), error: vi.fn() }) },
}));
vi.mock('../sandbox/runner-mounts.js', () => ({
  RUNNER_MOUNTS_VERSION: '2',
  readRunnerMountsVersion: h.mounts,
}));
vi.mock('bullmq', () => ({
  Queue: class {},
  Worker: class {
    on() {}
  },
}));
vi.mock('../redis.js', () => ({ getBullRedis: () => ({}), getRedis: () => ({}) }));
vi.mock('./safe-processor.js', () => ({ safeProcessor: (fn: unknown) => fn }));
vi.mock('../db.js', () => ({
  getDb: () => ({
    query: {
      tasks: { findFirst: h.taskRow },
      repositories: {
        findFirst: async () => {
          await h.repoReads();
          return { id: 'row', storagePath: '/repos/u/r', ...h.repo };
        },
      },
    },
  }),
}));
vi.mock('../step-engine/steps/workflow/_task-meta.js', () => ({
  resolveDdevWorkspace: h.workspace,
}));
vi.mock('../sandbox/ddev-runner.js', () => ({
  runnerHandleForTask: h.handle,
  ddevExec: h.exec,
  ensureDdevStarted: h.ensure,
  probeDdevRecovery: h.recovery,
}));
import { ddevRunnerName } from '@haive/shared';
import { CheckoutUnavailableError } from '@haive/shared/checkout-access';
import {
  beginRunnerReplacement,
  whileRunnerBusy,
  withRunnerReplacement,
} from '../sandbox/runner-activity.js';
import {
  interactiveCheckouts,
  withSubpathInteractiveCheckout,
} from '../repo/interactive-checkout.js';
import { RunnerProbeError } from '../sandbox/runner-probe.js';
import { runDdevControl } from './ddev-control-queue.js';

const MSG = new CheckoutUnavailableError().message;
const REFUSAL = { ok: false, output: MSG, error: MSG };
// ensureDdevStarted probes again and may rebuild the runner (a changed browser choice), so the
// note may say what the first probe saw and that the project came back, never which action ran.
const NAMES_THE_ACTION = /in place|cold boot|rebuilt|warm/i;
const taskId = randomUUID();
let repositoryId = randomUUID();
let repoSubpath = `${randomUUID()}/${repositoryId}`;
let handle = { container: `haive-ddev-${randomUUID()}`, projectDir: `/repos/${repoSubpath}` };
const restart = () => runDdevControl({ taskId, action: 'restart' } as never);
const releases: Array<() => void> = [];

beforeEach(() => {
  vi.clearAllMocks();
  repositoryId = randomUUID();
  repoSubpath = `${randomUUID()}/${repositoryId}`;
  h.repo.status = 'ready';
  h.taskRow.mockResolvedValue({ repositoryId });
  h.workspace.mockResolvedValue({ repoSubpath });
  handle = { container: `haive-ddev-${randomUUID()}`, projectDir: `/repos/${repoSubpath}` };
  h.handle.mockReturnValue(handle);
  h.recovery.mockResolvedValue('cold-boot');
  h.mounts.mockResolvedValue('2');
  h.repoReads.mockResolvedValue(undefined);
  h.exec.mockResolvedValue({ exitCode: 0, output: 'restarted' });
  h.ensure.mockResolvedValue(undefined);
});
afterEach(() => {
  while (releases.length) releases.pop()!();
});

it.each(['repoReads', 'workspace'] as const)('returns a failure when %s rejects', async (probe) => {
  h[probe].mockRejectedValueOnce(new Error('lookup failed'));
  await expect(restart()).resolves.toEqual({ ok: false, output: '', error: 'lookup failed' });
  expect(h.exec).not.toHaveBeenCalled();
});

it.each(['replacement', 'recovery'])(
  'T986-33 keeps %s progress and stderr out of logs',
  async (mode) => {
    const line = 'private runner output ' + randomBytes(16).toString('hex');
    if (mode === 'replacement') h.mounts.mockResolvedValueOnce('1');
    else
      h.exec.mockImplementationOnce(async (_handle, _command, opts) => {
        opts.onLine(line);
        return { exitCode: 1, output: line };
      });
    h.ensure.mockImplementationOnce(async (_id, _path, opts) => {
      opts.onProgress(line);
      throw Object.assign(new Error(line), { code: 'EIO' });
    });
    await expect(restart()).resolves.toMatchObject({ ok: false });
    expect(h.ensure).toHaveBeenCalledOnce();
    expect(JSON.stringify([h.debug.mock.calls, h.warn.mock.calls])).not.toContain(line);
    expect(h.warn).toHaveBeenCalledWith(
      expect.objectContaining({ taskId, cause: { name: 'Error', code: 'EIO' } }),
      expect.any(String),
    );
  },
);

it('leaves capacity for status and logs while two restarts run and releases it afterwards', async () => {
  const hold = Promise.withResolvers<void>();
  h.exec.mockImplementation(async (_handle, action) => {
    if (action === 'restart') await hold.promise;
    return { exitCode: 0, output: 'ok' };
  });
  const start = () => runDdevControl({ taskId: randomUUID(), action: 'restart' });
  const first = start();
  const second = start();
  const third = start();
  try {
    await expect(
      Promise.race([third, new Promise((resolve) => setImmediate(() => resolve('blocked')))]),
    ).resolves.toMatchObject({ ok: false, error: expect.stringMatching(/retry/i) });
    for (const action of ['status', 'logs'] as const)
      await expect(runDdevControl({ taskId, action })).resolves.toMatchObject({ ok: true });
  } finally {
    hold.resolve();
    await Promise.all([first, second, third]);
  }
  await expect(start()).resolves.toMatchObject({ ok: true });
});

describe('ddev-control during runtime replacement', () => {
  function holdReplacement() {
    const release = Promise.withResolvers<void>();
    const replacement = withRunnerReplacement(taskId, async () => {
      beginRunnerReplacement(taskId);
      await release.promise;
    });
    return async () => {
      release.resolve();
      await replacement;
    };
  }

  it.each(['status', 'logs', 'restart'] as const)(
    'refuses %s before the fence opens and never runs it later',
    async (action) => {
      handle.container = ddevRunnerName(taskId);
      const release = holdReplacement();
      // Keep the real fence in the exec fake. An ordinary exec would wait here for up to an hour.
      const run = vi.fn(async () => ({ exitCode: 0, output: 'ran' }));
      h.exec.mockImplementation(() => whileRunnerBusy(handle.container, run));
      const result = runDdevControl({ taskId, action });
      const held = await Promise.race([
        result,
        new Promise((resolve) => setImmediate(() => resolve('waiting'))),
      ]);
      await release();
      await result;
      expect(held).toEqual({
        ok: false,
        error: expect.stringMatching(/runtime replacement.*retry in a few minutes/i),
        output: expect.stringMatching(/runtime replacement.*retry in a few minutes/i),
      });
      expect(h.mounts).not.toHaveBeenCalled();
      expect(h.ensure).not.toHaveBeenCalled();
      expect(h.recovery).not.toHaveBeenCalled();
      expect(run).not.toHaveBeenCalled();
      await expect(runDdevControl({ taskId, action })).resolves.toMatchObject({ ok: true });
      expect(run).toHaveBeenCalledOnce();
    },
  );

  it('T986S-4 hides daemon and worker paths in a recovery exception', async () => {
    h.exec.mockResolvedValueOnce({ exitCode: 1, output: '' });
    h.ensure.mockRejectedValueOnce(
      new Error('mount /var/lib/docker/volumes/repos from /app/config in /host-fs/project'),
    );
    await expect(restart()).resolves.toMatchObject({
      ok: false,
      error: 'mount [path] from [path] in [path]',
    });
  });

  it('T986S-8 keeps project-relative paths in a recovery exception', async () => {
    h.exec.mockResolvedValueOnce({ exitCode: 1, output: '' });
    h.ensure.mockRejectedValueOnce(
      new Error('see .ddev/config.yaml and web/sites/x.php in /var/lib/docker/volumes/r'),
    );
    await expect(restart()).resolves.toMatchObject({
      ok: false,
      error: 'see .ddev/config.yaml and web/sites/x.php in [path]',
    });
  });

  it.each([
    ['file:///host-fs/project', '[path]'],
    ['open:/host-fs/project', 'open: [path]'],
    ['x/host-fs/project', 'x[path]'],
    ['\x1b[31m/host-fs/project\x1b[0m', '[path]'],
  ])('T986S-7 scrubs %s in recovery errors and fenced output', async (raw, expected) => {
    h.exec.mockResolvedValueOnce({ exitCode: 1, output: '' });
    h.ensure.mockRejectedValueOnce(new Error(raw));
    const failure = await restart();

    handle.container = ddevRunnerName(taskId);
    let release!: () => Promise<void>;
    h.exec.mockResolvedValueOnce({ exitCode: 1, output: raw });
    h.recovery.mockImplementationOnce(async () => {
      release = holdReplacement();
      return 'warm-start';
    });
    const fenced = await restart();
    await release();
    expect(failure).toMatchObject({ ok: false, error: expected });
    expect(fenced).toMatchObject({ ok: false, output: expected });
  });

  it.each(['checkout', 'recovery'])(
    'T986S-4 reports a failed restart when fenced during the %s recheck',
    async (phase) => {
      handle.container = ddevRunnerName(taskId);
      let release!: () => Promise<void>;
      h.exec.mockImplementationOnce(async () => {
        if (phase === 'checkout') {
          h.repoReads.mockImplementationOnce(async () => {
            release = holdReplacement();
          });
        }
        return {
          exitCode: 75,
          output:
            'password=' +
            randomBytes(16).toString('hex') +
            '\n/host-fs/private/runner failed\nlock busy /var/www/html/index.php',
        };
      });
      if (phase === 'recovery') {
        h.recovery.mockImplementationOnce(async () => {
          release = holdReplacement();
          return 'warm-start';
        });
      }
      const result = await restart();
      await release();
      expect(h.exec).toHaveBeenCalledOnce();
      expect(h.recovery).toHaveBeenCalledTimes(phase === 'checkout' ? 0 : 1);
      expect(h.ensure).not.toHaveBeenCalled();
      expect(result).toMatchObject({
        ok: false,
        error: expect.stringMatching(/ddev restart failed .*exit 75.*runtime replacement.*retry/i),
        output: expect.stringContaining('lock busy /var/www/html/index.php'),
      });
      expect(result.output).not.toMatch(/secret=|password=|private/);
    },
  );

  it.each(['1', '2'])(
    'rechecks after reading mounts version %s before restarting or booting',
    async (version) => {
      handle.container = ddevRunnerName(taskId);
      let release!: () => Promise<void>;
      h.mounts.mockImplementationOnce(async () => {
        release = holdReplacement();
        return version;
      });
      const result = await restart();
      await release();
      expect(result).toMatchObject({
        ok: false,
        error: expect.stringMatching(/runtime replacement/i),
      });
      expect(h.exec).not.toHaveBeenCalled();
      expect(h.ensure).not.toHaveBeenCalled();
    },
  );
});

describe('ddev restart gate', () => {
  it.each(['cloning', 'error'])('refuses restart while the repository is %s', async (status) => {
    h.repo.status = status;
    h.exec.mockResolvedValue({ exitCode: 1, output: 'down' });
    await expect(restart()).resolves.toEqual(REFUSAL);
    expect(h.exec).not.toHaveBeenCalled();
    expect(h.ensure).not.toHaveBeenCalled();
  });

  it('refuses while the process barrier is suspended, allows after release', async () => {
    const release = await interactiveCheckouts.suspend(repositoryId, async () => {});
    releases.push(release);
    await expect(restart()).resolves.toEqual(REFUSAL);
    expect(h.exec).not.toHaveBeenCalled();
    expect(h.ensure).not.toHaveBeenCalled();
    release();
    await expect(restart()).resolves.toMatchObject({ ok: true });
    expect(h.exec).toHaveBeenCalledOnce();
  });

  it('does not cold boot when the repository became unavailable during the exec', async () => {
    h.exec.mockImplementation(async () => {
      h.repo.status = 'cloning';
      return { exitCode: 1, output: 'down' };
    });
    await expect(restart()).resolves.toEqual(REFUSAL);
    expect(h.ensure).not.toHaveBeenCalled();
  });

  it('does not cold boot, and does not deadlock, when the barrier suspends during the exec', async () => {
    let suspended: Promise<() => void> | undefined;
    h.exec.mockImplementation(async () => {
      suspended = interactiveCheckouts
        .suspend(repositoryId, async () => {})
        .then((release) => {
          releases.push(release);
          return release;
        });
      return { exitCode: 1, output: 'down' };
    });
    await expect(restart()).resolves.toEqual(REFUSAL);
    expect(h.ensure).not.toHaveBeenCalled();
    const outcome = await Promise.race([
      suspended!.then(() => 'settled'),
      new Promise((resolve) => setTimeout(() => resolve('timeout'), 1000)),
    ]);
    expect(outcome).toBe('settled');
  });

  it.each([null, '2'])('restarts in place when the mounts label reads %s', async (label) => {
    h.mounts.mockResolvedValue(label);
    await restart();
    expect(h.exec).toHaveBeenCalledOnce();
    expect(h.ensure).not.toHaveBeenCalled();
  });

  it.each(['', '1'])('replaces a runner whose mounts label reads "%s"', async (label) => {
    h.mounts.mockResolvedValue(label);
    await expect(restart()).resolves.toMatchObject({ ok: true });
    expect(h.exec).not.toHaveBeenCalled();
    expect(h.ensure).toHaveBeenCalledOnce();
  });

  it('restarts a ready repository in place', async () => {
    await expect(restart()).resolves.toEqual({ ok: true, output: 'restarted' });
    expect(h.ensure).not.toHaveBeenCalled();
  });

  it('recovers a failed restart when the probe says cold-boot, naming what it saw and the outcome', async () => {
    h.exec.mockResolvedValue({ exitCode: 1, output: 'gone' });
    h.recovery.mockResolvedValue('cold-boot');
    const result = await restart();
    expect(result).toEqual({
      ok: true,
      output:
        'gone\n[ddev restart failed (exit 1); the runner or its dockerd was not usable; the runtime recovery brought it back]',
    });
    expect(result.output).not.toMatch(NAMES_THE_ACTION);
    expect(h.recovery).toHaveBeenCalledExactlyOnceWith(handle, repoSubpath);
    expect(h.ensure).toHaveBeenCalledExactlyOnceWith(taskId, repoSubpath, {
      onProgress: expect.any(Function),
    });
  });

  it('recovers a failed restart when the probe says warm-start, naming what it saw and the outcome', async () => {
    h.exec.mockResolvedValue({ exitCode: 75, output: 'port busy' });
    h.recovery.mockResolvedValue('warm-start');
    const result = await restart();
    expect(result).toEqual({
      ok: true,
      output:
        'port busy\n[ddev restart failed (exit 75); the project was down; the runtime recovery brought it back]',
    });
    expect(result.output).not.toMatch(NAMES_THE_ACTION);
    expect(h.recovery).toHaveBeenCalledExactlyOnceWith(handle, repoSubpath);
    expect(h.ensure).toHaveBeenCalledExactlyOnceWith(taskId, repoSubpath, {
      onProgress: expect.any(Function),
    });
  });

  it.each(['cold-boot', 'warm-start'])(
    'keeps the note of a %s recovery when the restart output is long',
    async (recovery) => {
      h.exec.mockResolvedValue({ exitCode: 1, output: 'x'.repeat(9000) });
      h.recovery.mockResolvedValue(recovery);
      const result = await restart();
      expect(result.ok).toBe(true);
      expect(result.output).toHaveLength(8000);
      expect(result.output).toMatch(/\[ddev restart failed \(exit 1\); .*brought it back\]$/);
    },
  );

  it.each([1, 75, 124])(
    'reports a failed restart whose project is still serving (exit %i) and recovers nothing',
    async (exitCode) => {
      const output = 'x'.repeat(9000) + 'tail-marker';
      h.exec.mockResolvedValue({ exitCode, output });
      h.recovery.mockResolvedValue('reuse');
      const result = await restart();
      expect(result).toEqual({
        ok: false,
        output: output.slice(-8000),
        error: expect.stringMatching(
          new RegExp(`^ddev restart failed \\(exit ${exitCode}\\); the project is still serving`),
        ),
      });
      expect(h.recovery).toHaveBeenCalledExactlyOnceWith(handle, repoSubpath);
      expect(h.ensure).not.toHaveBeenCalled();
    },
  );

  it.each([['Error response from daemon: No such container: x'], ['unrelated text']])(
    'does not key the decision on wording (%s)',
    async (output) => {
      h.exec.mockResolvedValue({ exitCode: 1, output });
      h.recovery.mockResolvedValue('reuse');
      await expect(restart()).resolves.toMatchObject({ ok: false, output });
      expect(h.ensure).not.toHaveBeenCalled();
      h.recovery.mockResolvedValue('warm-start');
      await expect(restart()).resolves.toMatchObject({ ok: true });
      expect(h.ensure).toHaveBeenCalledOnce();
    },
  );

  it('does not recover when the recovery probe has no answer', async () => {
    const error = new RunnerProbeError(handle.container, new Error('docker down'));
    h.exec.mockResolvedValue({ exitCode: 1, output: 'down' });
    h.recovery.mockRejectedValue(error);
    await expect(restart()).resolves.toEqual({ ok: false, output: '', error: error.message });
    expect(h.ensure).not.toHaveBeenCalled();
  });

  it.each(['cold-boot', 'warm-start'])(
    'answers the failure, not a success, when the %s recovery throws',
    async (recovery) => {
      h.exec.mockResolvedValue({ exitCode: 1, output: 'down' });
      h.recovery.mockResolvedValue(recovery);
      h.ensure.mockRejectedValue(new Error('ddev start failed: boom'));
      await expect(restart()).resolves.toEqual({
        ok: false,
        output: '',
        error: 'ddev start failed: boom',
      });
    },
  );

  it.each(['cold-boot', 'warm-start', 'reuse'])(
    'the refusal wins over the probe answer %s, and nothing is probed',
    async (recovery) => {
      h.recovery.mockResolvedValue(recovery);
      h.exec.mockImplementation(async () => {
        h.repo.status = 'cloning';
        return { exitCode: 1, output: 'down' };
      });
      await expect(restart()).resolves.toEqual(REFUSAL);
      expect(h.recovery).not.toHaveBeenCalled();
      expect(h.ensure).not.toHaveBeenCalled();
    },
  );

  it('never probes the runner after a successful restart', async () => {
    h.exec.mockResolvedValue({ exitCode: 0, output: 'restarted' });
    await expect(restart()).resolves.toEqual({ ok: true, output: 'restarted' });
    expect(h.recovery).not.toHaveBeenCalled();
  });

  it('answers a database error at the gate without its bound values', async () => {
    const secret = randomBytes(16).toString('hex');
    const dbError = Object.assign(new Error(`select failed for ${secret}`), { params: [secret] });
    h.repoReads.mockResolvedValueOnce(undefined).mockRejectedValueOnce(dbError);
    const result = await restart();
    expect(result).toEqual({ ok: false, output: '', error: 'Database operation failed' });
    expect(JSON.stringify(result)).not.toContain(secret);
    expect(h.exec).not.toHaveBeenCalled();
  });

  it('lets the cold boot open the checkout again without deadlock', async () => {
    h.exec.mockResolvedValue({ exitCode: 1, output: 'gone' });
    h.ensure.mockImplementation(() => withSubpathInteractiveCheckout(repoSubpath, async () => {}));
    await expect(restart()).resolves.toMatchObject({ ok: true });
    expect(h.ensure).toHaveBeenCalledOnce();
  });
});

describe('ungated actions', () => {
  beforeEach(() => {
    h.repo.status = 'cloning';
  });
  it('status still execs', async () => {
    h.exec.mockResolvedValue({ exitCode: 0, output: '{}' });
    await expect(runDdevControl({ taskId, action: 'status' } as never)).resolves.toEqual({
      ok: true,
      output: '{}',
    });
    expect(h.exec).toHaveBeenCalledOnce();
  });
  it('logs still execs', async () => {
    h.exec.mockResolvedValue({ exitCode: 0, output: 'a\nb' });
    await expect(runDdevControl({ taskId, action: 'logs' } as never)).resolves.toEqual({
      ok: true,
      output: 'a\nb',
    });
    expect(h.exec).toHaveBeenCalledOnce();
  });
  it('rejects an unknown action', async () => {
    await expect(runDdevControl({ taskId, action: 'nope' } as never)).resolves.toMatchObject({
      ok: false,
      error: 'unknown action: nope',
    });
  });
});

it('scrubs paths and credentials from lookup failures', async () => {
  const secret = randomBytes(16).toString('hex');
  h.workspace.mockRejectedValueOnce(new Error('Cannot open /private/project\npassword=' + secret));
  const result = await restart();
  expect(result.ok).toBe(false);
  expect(result.error).toContain('Cannot open [path]');
  expect(result.error?.includes(secret)).toBe(false);
});

it('rejects another restart of the same task before lookup and leaves the other slot available', async () => {
  const hold = Promise.withResolvers<void>();
  h.repoReads.mockImplementationOnce(() => hold.promise);
  const first = restart();
  try {
    await expect(restart()).resolves.toMatchObject({
      ok: false,
      error: expect.stringMatching(/already restarting/i),
    });
    expect(h.taskRow).toHaveBeenCalledOnce();
    await expect(
      runDdevControl({ taskId: randomUUID(), action: 'restart' }),
    ).resolves.toMatchObject({ ok: true });
  } finally {
    hold.resolve();
    await first;
  }
  await expect(restart()).resolves.toMatchObject({ ok: true });
});

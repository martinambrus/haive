import { randomBytes } from 'node:crypto';
import { CREDENTIAL_WITHHELD } from '@haive/shared/credential-scan';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { schema, type Database } from '@haive/database';
import { createFakeDb } from '@haive/database/testing';

const warn = vi.hoisted(() => vi.fn());
vi.mock('@haive/shared', async (original) => ({
  ...(await original<typeof import('@haive/shared')>()),
  logger: { child: () => ({ warn, info: vi.fn() }) },
}));
const wireXdebug = vi.hoisted(() => vi.fn());
const forwardDb = vi.hoisted(() => vi.fn());
import { configService } from '@haive/shared';

const { ensureDdevStarted, ddevPrimaryUrl, passThrough } = vi.hoisted(() => ({
  ensureDdevStarted: vi.fn(),
  ddevPrimaryUrl: vi.fn(),
  // The real guard until a test hands it a finding.
  passThrough: (name: string) => async (importOriginal: () => Promise<Record<string, unknown>>) => {
    const actual = await importOriginal();
    return { ...actual, [name]: vi.fn(actual[name] as () => unknown) };
  },
}));

vi.mock('node:timers/promises', async (original) => ({
  ...(await original<typeof import('node:timers/promises')>()),
  setTimeout: (ms: number, _: undefined, { signal }: { signal: AbortSignal }) =>
    new Promise<void>((resolve, reject) => {
      signal.throwIfAborted();
      const timer = setTimeout(resolve, ms);
      signal.addEventListener(
        'abort',
        () => {
          clearTimeout(timer);
          reject(signal.reason);
        },
        { once: true },
      );
    }),
}));
vi.mock('../../../sandbox/ddev-runner.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../sandbox/ddev-runner.js')>()),
  ensureDdevStarted,
  ensureDdevXdebug: wireXdebug,
  ensureDdevDbForward: forwardDb,
  ddevPrimaryUrl,
}));
vi.mock('../../../sandbox/ddev-config-yaml-guard.js', passThrough('checkDdevConfigYaml'));
vi.mock('../../../sandbox/ddev-healthcheck-guard.js', passThrough('checkDdevHealthcheckConfig'));
vi.mock('../../../sandbox/ddev-build-guard.js', passThrough('checkDdevBuildInputs'));
vi.mock('../../../sandbox/ddev-nginx-include-guard.js', passThrough('checkDdevNginxIncludes'));
vi.mock('../../../sandbox/ddev-entrypoint-guard.js', passThrough('checkDdevWebEntrypoints'));

import { DdevRestoreRefused } from '../../../sandbox/ddev-runner.js';
import {
  deferRuntimeRefusal,
  RuntimeAdmissionDeferredError,
} from '../../../sandbox/runtime-wait.js';
import {
  RuntimeListingError,
  RuntimeSlotAbortedError,
} from '../../../sandbox/runtime-admission.js';
import { DdevBootAbortedError } from '../../../sandbox/ddev-boot-cancellation.js';
import { checkDdevConfigYaml } from '../../../sandbox/ddev-config-yaml-guard.js';
import { checkDdevHealthcheckConfig } from '../../../sandbox/ddev-healthcheck-guard.js';
import { checkDdevBuildInputs } from '../../../sandbox/ddev-build-guard.js';
import { checkDdevNginxIncludes } from '../../../sandbox/ddev-nginx-include-guard.js';
import { checkDdevWebEntrypoints } from '../../../sandbox/ddev-entrypoint-guard.js';
import { AdvisedStepError, TaskCancelledError } from '../../step-definition.js';
import {
  DDEV_LOCK_PROBE_RETRIES,
  DDEV_LOCK_RETRY_DELAY_MS,
  ensureAppServing,
  ensureDdevWithProgress,
  withDdevProgress,
} from './_app-runtime.js';

const SUBPATH = 'haive-test-user/haive-test-repo';
const HANDLE = { container: 'haive-ddev-ensured', projectDir: `/repos/${SUBPATH}` };
const stop = new AbortController();
const ctx = {
  taskId: 'task-1',
  signal: stop.signal,
  db: { query: { tasks: { findFirst: vi.fn(async () => null) } } },
} as never;

// 01c, 06a, 07c and 09 call this directly. The step runner tells a Stop from a failure only by
// `instanceof TaskCancelledError`, so a Stop during the runtime slot wait has to leave as that class,
// as ensureAppServing already makes it.
describe('ensureDdevWithProgress', () => {
  beforeEach(() => {
    ensureDdevStarted.mockReset();
  });

  it('skips Xdebug wiring, not the bring-up, when the debug mode read fails', async () => {
    const cause = Object.assign(new Error('private query'), { params: ['private'] });
    const findFirst = vi.fn().mockRejectedValueOnce(cause);
    const db = { query: { tasks: { findFirst } } } as unknown as Database;
    ensureDdevStarted.mockImplementationOnce(async (_task, _subpath, opts) => {
      await opts.onReady(HANDLE);
      return HANDLE;
    });
    warn.mockClear();
    wireXdebug.mockClear();
    await expect(ensureDdevWithProgress({ taskId: 'task-1', db }, SUBPATH)).resolves.toBe(HANDLE);
    expect(wireXdebug).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledWith(
      expect.objectContaining({ taskId: 'task-1', err: cause }),
      expect.stringContaining('debug mode unreadable'),
    );
  });

  it('logs only termination details for Xdebug and database wiring failures', async () => {
    const output = randomBytes(16).toString('hex');
    const failure = Object.assign(new Error(output), { code: 17, stderr: output });
    wireXdebug.mockRejectedValueOnce(failure);
    forwardDb.mockRejectedValueOnce(failure);
    const enabled = vi.spyOn(configService, 'getBoolean').mockResolvedValue(true);
    const findFirst = async () => ({ debugMode: true, exposeDbPort: true });
    const db = { query: { tasks: { findFirst } } } as unknown as Database;
    ensureDdevStarted.mockImplementationOnce(async (_task, _subpath, opts) => {
      await opts.onReady(HANDLE);
      return HANDLE;
    });
    warn.mockClear();
    try {
      await expect(ensureDdevWithProgress({ taskId: 'task-1', db }, SUBPATH)).resolves.toBe(HANDLE);
    } finally {
      enabled.mockRestore();
    }
    expect(JSON.stringify(warn.mock.calls)).not.toContain(output);
    for (const message of ['xdebug wiring', 'db-port exposure']) {
      expect(warn).toHaveBeenCalledWith(
        expect.objectContaining({
          taskId: 'task-1',
          container: HANDLE.container,
          name: 'Error',
          code: 17,
          exitCode: 17,
          reason: 'nonzero_exit',
        }),
        expect.stringContaining(message),
      );
    }
  });

  it('forwards the project check inside the ensure with its progress callbacks', async () => {
    const beforeProjectStart = vi.fn(async () => true);
    ensureDdevStarted.mockImplementationOnce(async (_task, _subpath, opts) => {
      expect(await opts.beforeProjectStart(HANDLE)).toBe(true);
      return HANDLE;
    });
    await ensureDdevWithProgress(ctx, SUBPATH, { beforeProjectStart });
    expect(beforeProjectStart).toHaveBeenCalledWith(
      HANDLE,
      expect.any(Function),
      expect.any(Function),
    );
  });

  it('maps a Stop during the runtime slot wait to a cancel', async () => {
    ensureDdevStarted.mockRejectedValueOnce(new RuntimeSlotAbortedError('task-1'));

    const err = await ensureDdevWithProgress(ctx, SUBPATH).then(
      () => null,
      (e: unknown) => e,
    );

    expect(err, 'the slot wait abort escaped as itself').toBeInstanceOf(TaskCancelledError);
  });

  it.each(['ready', 'stopped'])(
    'retries a busy restore during a step until %s',
    async (outcome) => {
      vi.useFakeTimers();
      try {
        const controller = new AbortController();
        const attempted = Promise.withResolvers<void>();
        const emitProgress = vi.fn(async (_line: string) => {});
        const busy = Object.assign(new DdevRestoreRefused('busy', 'Restore running'), {
          retryable: true,
        });
        ensureDdevStarted
          .mockImplementationOnce(async () => {
            attempted.resolve();
            throw busy;
          })
          .mockImplementationOnce(async () => {
            expect(emitProgress).toHaveBeenLastCalledWith(
              expect.stringMatching(/^Ensuring the DDEV environment is up… /),
            );
            return HANDLE;
          });
        const result = ensureDdevWithProgress(
          { taskId: 'task-1', db: {} as Database, signal: controller.signal, emitProgress },
          SUBPATH,
        ).catch((error: unknown) => error);
        await attempted.promise;
        await vi.advanceTimersByTimeAsync(0);
        expect(ensureDdevStarted).toHaveBeenCalledOnce();
        expect(emitProgress).toHaveBeenLastCalledWith(
          expect.stringContaining('Waiting for the previous DDEV operation to finish…'),
        );
        if (outcome === 'stopped') controller.abort();
        await vi.advanceTimersByTimeAsync(5000);
        if (outcome === 'stopped') {
          expect(await result).toBeInstanceOf(TaskCancelledError);
          expect(ensureDdevStarted).toHaveBeenCalledOnce();
        } else {
          expect(await result).toBe(HANDLE);
          expect(ensureDdevStarted).toHaveBeenCalledTimes(2);
        }
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it.each(['ready', 'stopped', 'persistent'])(
    'retries an unknown lock probe at most three times during a step (%s)',
    async (outcome) => {
      vi.useFakeTimers();
      try {
        const controller = new AbortController();
        const attempted = Promise.withResolvers<void>();
        const refusal = new DdevRestoreRefused('probe-unknown', 'Cannot verify lock');
        ensureDdevStarted.mockImplementation(async () => {
          attempted.resolve();
          if (outcome === 'ready' && ensureDdevStarted.mock.calls.length === 4) return HANDLE;
          throw refusal;
        });
        const result = ensureDdevWithProgress(
          { taskId: 'task-1', db: {} as Database, signal: controller.signal },
          SUBPATH,
        ).catch((error: unknown) => error);
        await attempted.promise;
        await vi.advanceTimersByTimeAsync(4999);
        expect(ensureDdevStarted).toHaveBeenCalledOnce();
        if (outcome === 'stopped') controller.abort();
        await vi.advanceTimersByTimeAsync(15001);
        if (outcome === 'stopped') {
          expect(await result).toBeInstanceOf(TaskCancelledError);
          expect(ensureDdevStarted).toHaveBeenCalledOnce();
        } else {
          expect(ensureDdevStarted).toHaveBeenCalledTimes(4);
          expect(await result).toBe(outcome === 'ready' ? HANDLE : refusal);
        }
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it('takes small retry limits, and pins the production ones', async () => {
    vi.useFakeTimers();
    try {
      const run = async (refusal: DdevRestoreRefused, opts: Record<string, number>) => {
        ensureDdevStarted.mockReset();
        const attempted = Promise.withResolvers<void>();
        ensureDdevStarted.mockImplementation(async () => {
          attempted.resolve();
          throw refusal;
        });
        const result = ensureDdevWithProgress(
          { taskId: 'task-1', db: {} as Database, signal: new AbortController().signal },
          SUBPATH,
          opts,
        ).catch((error: unknown) => error);
        await attempted.promise;
        for (let i = 0; i < 10; i++) await vi.advanceTimersByTimeAsync(10);
        expect(await result).toBe(refusal);
        return ensureDdevStarted.mock.calls.length;
      };
      const unknown = new DdevRestoreRefused('probe-unknown', 'Cannot verify lock');
      expect(await run(unknown, { probeRetries: 1, retryDelayMs: 10 })).toBe(2);
      const busy = new DdevRestoreRefused('busy', 'Restore running');
      const calls = await run(busy, { fenceWaitMs: 25, retryDelayMs: 10 });
      expect(calls).toBeGreaterThan(1);
      expect(calls).toBeLessThan(6);
    } finally {
      vi.useRealTimers();
    }
    expect(DDEV_LOCK_PROBE_RETRIES).toBe(3);
    expect(DDEV_LOCK_RETRY_DELAY_MS).toBe(5000);
  });

  it('does not retry an unknown lock probe without a step signal', async () => {
    const refusal = new DdevRestoreRefused('probe-unknown', 'Cannot verify lock');
    ensureDdevStarted.mockRejectedValueOnce(refusal);
    await expect(
      ensureDdevWithProgress({ taskId: 'task-1', db: {} as Database }, SUBPATH),
    ).rejects.toBe(refusal);
    expect(ensureDdevStarted).toHaveBeenCalledOnce();
  });

  it('passes any other error through unchanged', async () => {
    const boom = new Error('ddev start failed: boom');
    ensureDdevStarted.mockRejectedValueOnce(boom);

    await expect(ensureDdevWithProgress(ctx, SUBPATH)).rejects.toBe(boom);
  });

  it('maps an interrupted cold boot to a cancel rather than a step failure', async () => {
    ensureDdevStarted.mockRejectedValueOnce(new DdevBootAbortedError());
    await expect(ensureDdevWithProgress(ctx, SUBPATH)).rejects.toBeInstanceOf(TaskCancelledError);
  });

  it('passes a cancel the ensure itself raised through unchanged', async () => {
    const cancel = new TaskCancelledError();
    ensureDdevStarted.mockRejectedValueOnce(cancel);

    await expect(ensureDdevWithProgress(ctx, SUBPATH)).rejects.toBe(cancel);
  });

  it('does not take an error that only describes an aborted wait for the abort', async () => {
    const lookalike = new Error('runtime slot wait aborted: task task-1 was stopped');
    ensureDdevStarted.mockRejectedValueOnce(lookalike);

    await expect(ensureDdevWithProgress(ctx, SUBPATH)).rejects.toBe(lookalike);
  });

  // A Stop after admission, or during a warm start, is not seen by the ensure itself, so the boot
  // returns as if nothing happened, and the caller's migration or import must not run on it.
  it('rechecks for a Stop that landed during the boot before it returns the handle', async () => {
    const cancel = new TaskCancelledError();
    const stopped = {
      taskId: 'task-1',
      signal: stop.signal,
      db: { query: { tasks: { findFirst: vi.fn(async () => null) } } },
      throwIfCancelled: () => {
        throw cancel;
      },
    } as never;
    ensureDdevStarted.mockImplementationOnce(async (_task, _subpath, opts) => {
      await opts.onReady(HANDLE);
      return HANDLE;
    });

    await expect(ensureDdevWithProgress(stopped, SUBPATH)).rejects.toBe(cancel);
  });

  it('rechecks for a Stop that landed during the debug and database wiring', async () => {
    const cancel = new TaskCancelledError();
    let stopPressed = false;
    // Both wirings read the task row first, so the Stop lands while they run.
    const findFirst = vi.fn(async () => {
      stopPressed = true;
      return null;
    });
    const stoppedMidWiring = {
      taskId: 'task-1',
      signal: stop.signal,
      db: { query: { tasks: { findFirst } } },
      throwIfCancelled: () => {
        if (stopPressed) throw cancel;
      },
    } as never;
    ensureDdevStarted.mockImplementationOnce(async (_task, _subpath, opts) => {
      await opts.onReady(HANDLE);
      return HANDLE;
    });

    await expect(ensureDdevWithProgress(stoppedMidWiring, SUBPATH)).rejects.toBe(cancel);
    expect(
      findFirst,
      'the wiring never ran, so the Stop never landed during it',
    ).toHaveBeenCalled();
  });

  it('hands the step abort signal to the ensure and returns the live handle', async () => {
    ensureDdevStarted.mockResolvedValueOnce(HANDLE);

    await expect(ensureDdevWithProgress(ctx, SUBPATH)).resolves.toBe(HANDLE);

    expect(ensureDdevStarted).toHaveBeenCalledWith(
      'task-1',
      SUBPATH,
      expect.objectContaining({ signal: stop.signal }),
    );
  });

  it('withholds streamed private keys until the matching end marker', async () => {
    vi.useFakeTimers();
    try {
      const emitProgress = vi.fn(async () => {});
      const label = ['RSA', 'PRIVATE', 'KEY-----'].join(' ');
      await withDdevProgress({ emitProgress }, 'Starting', async (onLine) => {
        onLine('\x1b[31m-----BEGIN ' + label + '\x1b[0m');
        onLine('-----END PRIVATE KEY-----');
        onLine(randomBytes(48).toString('base64'));
        await vi.advanceTimersByTimeAsync(2500);
        onLine('-----END ' + label);
        onLine('ready');
        await vi.advanceTimersByTimeAsync(2500);
      });
      expect(emitProgress.mock.calls).toEqual([
        ['Starting 3s — ' + CREDENTIAL_WITHHELD],
        ['Starting 5s — ready'],
      ]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('withholds streamed continuations of a Composer command', async () => {
    vi.useFakeTimers();
    try {
      const emitProgress = vi.fn(async () => {});
      await withDdevProgress({ emitProgress }, 'Installing', async (onLine) => {
        onLine('composer -n config bearer.repo.test \\');
        onLine(randomBytes(24).toString('hex'));
        await vi.advanceTimersByTimeAsync(2500);
      });
      expect(emitProgress.mock.calls).toEqual([['Installing 3s — ' + CREDENTIAL_WITHHELD]]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps DDEV progress live after a huge cursor-forward count', async () => {
    vi.useFakeTimers();
    try {
      const emitProgress = vi.fn(async () => {});
      await withDdevProgress({ emitProgress }, 'Starting', async (onLine) => {
        onLine('\x1b[999999999C ready');
        await vi.advanceTimersByTimeAsync(2500);
      });
      expect(emitProgress.mock.calls).toEqual([['Starting 3s — ready']]);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each(['\u001b[33m', '\u001b[2K'])(
    'redacts DDEV output and command labels after stripping %j',
    async (escape) => {
      vi.useFakeTimers();
      try {
        const emitProgress = vi.fn(async () => {});
        const secret = randomBytes(24).toString('hex');
        // Cutting the quoted assignment first loses the closing quote.
        const line = 'x'.repeat(114) + ' ' + escape + 'TOKEN\u001b[0m="' + secret + '"';
        await withDdevProgress({ emitProgress }, line, async (onLine) => {
          onLine(line);
          await vi.advanceTimersByTimeAsync(2500);
        });
        expect(emitProgress.mock.calls).toEqual([
          [CREDENTIAL_WITHHELD + ' 3s — ' + CREDENTIAL_WITHHELD],
        ]);
      } finally {
        vi.useRealTimers();
      }
    },
  );

  // Haive's own phase lines travel on a sink of their own, so DDEV's output cannot overwrite them.
  it('writes a phase line at once and keeps it ahead of the DDEV output', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] });
    try {
      const emitProgress = vi.fn(async () => {});
      ensureDdevStarted.mockImplementationOnce(async (_task, _subpath, opts) => {
        await vi.advanceTimersByTimeAsync(2500);
        opts.onPhase?.('Saving the database…');
        opts.onProgress?.('Creating database snapshot...');
        await vi.advanceTimersByTimeAsync(2500);
        return HANDLE;
      });

      await ensureDdevWithProgress(Object.assign({}, ctx, { emitProgress }), SUBPATH);

      expect(emitProgress.mock.calls).toEqual([
        [expect.stringContaining('starting containers…'), 'heartbeat'],
        [expect.stringMatching(/^Saving the database… \d+s$/)],
        [expect.stringMatching(/^Saving the database… \d+s — Creating database snapshot\.\.\.$/)],
      ]);
    } finally {
      vi.useRealTimers();
    }
  });

  // The message is what the page shows and what `fixLoopOnError` classifies; the advice
  // Haive wrote into it travels apart, so the step runner can hand it over as guidance.
  it.each([
    ['config YAML', checkDdevConfigYaml],
    ['healthcheck', checkDdevHealthcheckConfig],
    ['image-build inputs', checkDdevBuildInputs],
    ['nginx include', checkDdevNginxIncludes],
    ['web entrypoint', checkDdevWebEntrypoints],
  ])(
    'leaves a finding of the %s guard with its advice apart, before any boot',
    async (_n, guard) => {
      vi.mocked(guard).mockResolvedValueOnce({
        problem: 'DDEV config is not valid YAML: x.',
        advice: 'Quote it.',
      });

      const err = await ensureDdevWithProgress(ctx, SUBPATH).then(
        () => null,
        (e: unknown) => e,
      );

      expect(err).toBeInstanceOf(AdvisedStepError);
      const failure = err as AdvisedStepError;
      expect(failure.message).toBe(
        'DDEV cannot start: DDEV config is not valid YAML: x. Quote it.',
      );
      expect(failure.diagnosis).toBe('DDEV cannot start: DDEV config is not valid YAML: x.');
      expect(failure.advice).toBe('Quote it.');
      expect(ensureDdevStarted, 'a guard failure went on to boot DDEV').not.toHaveBeenCalled();
    },
  );
});

describe('ensureAppServing', () => {
  const USER = '00000000-0000-4000-8000-0000000000a1';
  const REPO = '00000000-0000-4000-8000-0000000000b1';
  const TASK = '00000000-0000-4000-8000-000000000001';

  let root = '';
  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  async function servingContext() {
    root = await mkdtemp(path.join(tmpdir(), 'haive-serving-stop-'));
    await mkdir(path.join(root, '.ddev'), { recursive: true });
    await writeFile(path.join(root, '.ddev/config.yaml'), 'name: serving-stop\n');
    const fake = createFakeDb({ tasks: schema.tasks, taskSteps: schema.taskSteps });
    fake.insert(schema.tasks, { id: TASK, userId: USER, repositoryId: REPO });

    return {
      db: fake.db as unknown as Database,
      taskId: TASK,
      repoPath: root,
      logger: { info() {}, warn() {}, error() {}, debug() {} },
    };
  }

  it('defers a listing refusal from the DDEV ensure itself', async () => {
    const refusal = new RuntimeListingError('listing failed');
    ensureDdevStarted.mockReset().mockRejectedValueOnce(refusal);
    ddevPrimaryUrl.mockReset();
    await expect(
      ensureAppServing(await servingContext(), deferRuntimeRefusal),
    ).rejects.toMatchObject({
      constructor: RuntimeAdmissionDeferredError,
      cause: refusal,
    });
    expect(ensureDdevStarted).toHaveBeenCalledOnce();
    expect(ddevPrimaryUrl).not.toHaveBeenCalled();
  });

  // The DDEV branch looks up the project URL (up to 30 s) after its last bring-up check, so a Stop
  // landing then must still keep the runtime from reaching the step.
  it('rechecks for a Stop that landed while the DDEV URL resolved', async () => {
    const cancel = new TaskCancelledError();
    let stopPressed = false;
    ensureDdevStarted.mockReset().mockResolvedValueOnce(HANDLE);
    ddevPrimaryUrl.mockReset().mockImplementationOnce(async () => {
      stopPressed = true;
      return 'https://serving-stop.ddev.site';
    });

    const serving = ensureAppServing({
      ...(await servingContext()),
      throwIfCancelled: () => {
        if (stopPressed) throw cancel;
      },
    });

    await expect(serving).rejects.toBe(cancel);
    expect(
      ddevPrimaryUrl,
      'the URL lookup never ran, so the Stop never landed during it',
    ).toHaveBeenCalled();
  });
});

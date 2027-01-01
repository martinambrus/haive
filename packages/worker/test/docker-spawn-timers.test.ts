import { FakeChild } from './support/fake-child.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { APP_RUNNER_LABEL, IDE_RUNNER_LABEL, INSTALL_LABEL, logger } from '@haive/shared';
import { REPLAY_MARKER } from '../src/sandbox/replay-identity.js';

interface Run {
  stdout?: string;
  error?: boolean;
  exitCode?: number;
  hang?: boolean;
}

const h = vi.hoisted(() => ({ spawn: vi.fn(), findTask: vi.fn(), down: vi.fn(), probe: vi.fn() }));

vi.mock('../src/sandbox/runtime-admission.js', async (original) => ({
  ...(await original<typeof import('../src/sandbox/runtime-admission.js')>()),
  markBrowserDesktopDown: h.down,
}));
vi.mock('../src/sandbox/runner-probe.js', async (original) => ({
  ...(await original<typeof import('../src/sandbox/runner-probe.js')>()),
  probeRunner: h.probe,
}));
vi.mock('node:child_process', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:child_process')>()),
  spawn: h.spawn,
}));
vi.mock('../src/db.js', () => ({
  getDb: () => ({ query: { tasks: { findFirst: h.findTask } } }),
}));

const { killSandboxContainersByTaskLabel } = await import('../src/queues/task-queue.js');
const { reapStaleComposedImages } = await import('../src/sandbox/composed-image-reaper.js');
const { killCliSandboxesForTask } = await import('../src/sandbox/sandbox-kill.js');
const { listTaskAuthVolumes } = await import('../src/sandbox/auth-volume-reaper.js');

const TASK = '0b0f7a52-3c5e-4e0a-9d6e-5a3f0c1d2e41';
let script: ((args: string[]) => Run) | null = null;
let children: Array<{ args: string[]; child: FakeChild }> = [];

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubEnv('HAIVE_INSTALL_ID', 'haive');
  h.findTask.mockReset().mockResolvedValue(undefined);
  script = null;
  children = [];
  h.spawn.mockReset();
  h.down.mockClear();
  h.probe.mockReset().mockResolvedValue({ state: 'absent' });
  h.spawn.mockImplementation((cmd: string, args: string[]) => {
    if (!script || cmd !== 'docker') throw new Error(`unscripted spawn: ${cmd}`);
    const run = script(args);
    const child = new FakeChild();
    children.push({ args, child });
    queueMicrotask(() => {
      child.stderr.emit('data', Buffer.from('private stderr'));
      if (run.error) {
        child.emit('error', new Error('spawn docker ENOENT'));
        return;
      }
      if (run.stdout) child.stdout.emit('data', Buffer.from(run.stdout));
      if (!run.hang) child.emit('close', run.exitCode ?? 0, null);
    });
    return child;
  });
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

const verbs = (verb: string) => children.filter((c) => c.args[0] === verb);

async function expectNoTimerLeft(): Promise<void> {
  expect(h.spawn).toHaveBeenCalled();
  expect(children.length).toBeGreaterThan(0);
  expect(vi.getTimerCount()).toBe(0);
  await vi.advanceTimersByTimeAsync(31_000);
  for (const c of children) expect(c.child.kill).not.toHaveBeenCalled();
}

describe('task-queue killSandboxContainersByTaskLabel', () => {
  it('W3a clears the listing timer when the listing exits', async () => {
    script = () => ({ stdout: '' });
    await expect(killSandboxContainersByTaskLabel(TASK)).resolves.toBe(0);
    await expectNoTimerLeft();
  });

  it('W3b clears the listing timer when the listing cannot spawn', async () => {
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => undefined);
    script = () => ({ error: true });
    await expect(killSandboxContainersByTaskLabel(TASK)).resolves.toBe(0);
    await expectNoTimerLeft();
    expect(warn).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ taskId: TASK, cause: 'spawn docker ENOENT' }),
      expect.stringMatching(/listing failed/),
    );
    expect(JSON.stringify(warn.mock.calls)).not.toContain('private stderr');
  });

  it('W4a clears the removal timer when the removal exits', async () => {
    script = (args) => ({ stdout: args[0] === 'ps' ? 'abc\n' : '' });
    await expect(killSandboxContainersByTaskLabel(TASK)).resolves.toBe(1);
    expect(verbs('rm')).toHaveLength(1);
    await expectNoTimerLeft();
  });

  it('W4b clears the removal timer when the removal cannot spawn', async () => {
    script = (args) => (args[0] === 'ps' ? { stdout: 'abc\n' } : { error: true });
    await expect(killSandboxContainersByTaskLabel(TASK)).resolves.toBe(0);
    expect(verbs('rm')).toHaveLength(1);
    await expectNoTimerLeft();
  });

  it('counts completed IDs in a failed batch alongside a successful DDEV removal', async () => {
    script = (args) => {
      if (args[0] === 'ps') return { stdout: 'abc\ndef\nddev\thaive\t1\t\t\thaive-ddev\n' };
      return args.includes('-v') ? {} : { stdout: 'abc\nabc\nunknown\n', exitCode: 1 };
    };
    await expect(killSandboxContainersByTaskLabel(TASK)).resolves.toBe(2);
    expect(h.down).toHaveBeenCalledWith('haive-ddev');
    await expectNoTimerLeft();
  });

  it.each([
    ['non-zero exit', { stdout: 'abc\nabc\nunknown\ndef', exitCode: 1 }, ['def']],
    ['spawn error', { error: true }, ['abc', 'def']],
    ['timeout', { stdout: 'abc\n', hang: true }, ['def']],
  ] as const)(
    'warns once with unconfirmed cancel IDs on %s',
    async (reason, failure, unconfirmedIds) => {
      const warn = vi.spyOn(logger, 'warn').mockImplementation(() => undefined);
      script = (args) => (args[0] === 'ps' ? { stdout: 'abc\ndef\n' } : failure);
      const killing = killSandboxContainersByTaskLabel(TASK);
      await vi.advanceTimersByTimeAsync(30_000);
      await expect(killing).resolves.toBe(2 - unconfirmedIds.length);
      verbs('rm')[0]!.child.emit('close', null);
      expect(warn).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          taskId: TASK,
          unconfirmedIds,
          cause: expect.stringMatching(
            reason === 'timeout'
              ? /timed out/i
              : reason === 'spawn error'
                ? /spawn docker ENOENT/
                : /exit.*1/i,
          ),
        }),
        expect.stringContaining('removal failed'),
      );
      expect(JSON.stringify(warn.mock.calls)).not.toContain('private stderr');
      expect(vi.getTimerCount()).toBe(0);
    },
  );

  it('discards listing output when docker exits unsuccessfully', async () => {
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => undefined);
    script = () => ({ stdout: 'abc\thaive\t\t\t\n', exitCode: 1 });

    await expect(killSandboxContainersByTaskLabel(TASK)).resolves.toBe(0);

    expect(verbs('rm')).toHaveLength(0);
    await expectNoTimerLeft();
    expect(warn).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ taskId: TASK, cause: 'docker ps exited with code 1' }),
      expect.stringMatching(/listing failed/),
    );
    expect(JSON.stringify(warn.mock.calls)).not.toContain('private stderr');
  });

  it('discards partial ownership metadata when the listing times out', async () => {
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => undefined);
    script = (args) => (args[0] === 'ps' ? { stdout: 'abc\thaive\t\t\t', hang: true } : {});
    const killing = killSandboxContainersByTaskLabel(TASK);
    await vi.advanceTimersByTimeAsync(10_000);

    await expect(killing).resolves.toBe(0);

    expect(verbs('rm')).toHaveLength(0);
    expect(children[0]!.child.kill).toHaveBeenCalledWith('SIGKILL');
    expect(vi.getTimerCount()).toBe(0);
    expect(warn).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ taskId: TASK, cause: 'docker ps timed out' }),
      expect.stringMatching(/listing failed/),
    );
    expect(JSON.stringify(warn.mock.calls)).not.toContain('private stderr');
  });
});

describe.each(['haive', 'rio'])('cancel container ownership for install %s', (install) => {
  const kinds = ['sandbox', APP_RUNNER_LABEL, IDE_RUNNER_LABEL];
  const fixture = (id: string, kind: string, label?: string) => ({
    id,
    labels: {
      'haive.task.id': TASK,
      ...(kind === 'sandbox' ? {} : { [kind]: '1' }),
      ...(label === undefined ? {} : { [INSTALL_LABEL]: label }),
    } as Record<string, string>,
  });
  const list = (containers: ReturnType<typeof fixture>[]) => {
    script = (args) => {
      if (args[0] !== 'ps') return {};
      expect(args).toContain(`label=haive.task.id=${TASK}`);
      const format = args.includes('--format') ? args[args.indexOf('--format') + 1]! : '{{.ID}}';
      return {
        stdout: containers
          .map(({ id, labels }) =>
            format
              .replaceAll(REPLAY_MARKER, 'haive.replay.attempt' in labels ? '1' : '')
              .replaceAll('{{.ID}}', id)
              .replaceAll('{{.Names}}', `${install}-${id}`)
              .replace(/\{\{\.Label "([^"]+)"\}\}/g, (_, key: string) => labels[key] ?? ''),
          )
          .join('\n'),
      };
    };
  };
  beforeEach(() => vi.stubEnv('HAIVE_INSTALL_ID', install));

  it('excludes even malformed replay attempts from generic cancel removal', async () => {
    const empty = fixture('empty', 'haive.replay.attempt', install);
    empty.labels['haive.replay.attempt'] = '';
    list([
      empty,
      fixture('replay', 'haive.replay.attempt', install),
      fixture('legacy-replay', 'haive.replay.attempt'),
      fixture('cli', 'sandbox', install),
    ]);
    await expect(killSandboxContainersByTaskLabel(TASK)).resolves.toBe(1);
    expect(verbs('ps')[0]?.args.at(-1)).toContain('haive.replay.attempt');
    expect(verbs('rm').map(({ args }) => args)).toEqual([['rm', '-f', 'cli']]);
    await expectNoTimerLeft();
  });

  it('clears both owned browser surcharges in the first cancel sweep', async () => {
    list([
      fixture('ddev', 'haive.ddev', install),
      fixture('app', APP_RUNNER_LABEL, install),
      fixture('foreign', APP_RUNNER_LABEL, 'elsewhere'),
      fixture('editor', IDE_RUNNER_LABEL, install),
      fixture('cli', 'sandbox', install),
    ]);
    await expect(killSandboxContainersByTaskLabel(TASK)).resolves.toBe(4);
    expect(h.down).toHaveBeenCalledTimes(2);
    expect(h.down).toHaveBeenCalledWith(`${install}-ddev`);
    expect(h.down).toHaveBeenCalledWith(`${install}-app`);
    await expectNoTimerLeft();
  });

  it('keeps the charge of a live successor and an unconfirmed removal on cancel', async () => {
    list([fixture('ddev', 'haive.ddev', install), fixture('app', APP_RUNNER_LABEL, install)]);
    h.probe
      .mockResolvedValueOnce({ state: 'present', running: true })
      .mockResolvedValueOnce({ state: 'unknown' });
    await expect(killSandboxContainersByTaskLabel(TASK)).resolves.toBe(2);
    expect(h.down).not.toHaveBeenCalled();
  });

  it('removes only the owned DDEV runner and its volume on cancellation', async () => {
    list([
      fixture('runner', 'haive.ddev', install),
      fixture('foreign', 'haive.ddev', 'elsewhere'),
      fixture('unknown', 'haive.ddev'),
    ]);
    await expect(killSandboxContainersByTaskLabel(TASK)).resolves.toBe(1);
    expect(verbs('rm').map(({ args }) => args)).toEqual([['rm', '-f', '-v', 'runner']]);
    await expectNoTimerLeft();
  });

  it('removes this install’s containers and keeps foreign containers with the same task id', async () => {
    list(
      kinds.flatMap((kind, i) => [
        fixture(`own-${i}`, kind, install),
        fixture(`foreign-${i}`, kind, 'elsewhere'),
      ]),
    );

    await expect(killSandboxContainersByTaskLabel(TASK)).resolves.toBe(kinds.length);

    expect(verbs('rm').map(({ args }) => args)).toEqual([
      ['rm', '-f', ...kinds.map((_, i) => `own-${i}`)],
    ]);
    expect(h.findTask).not.toHaveBeenCalled();
    await expectNoTimerLeft();
  });

  it.each([false, true])(
    'uses task proof for legacy runners and the sandbox legacy rule (known task: %s)',
    async (known) => {
      h.findTask.mockResolvedValue(known ? { id: TASK } : undefined);
      list(kinds.map((kind, i) => fixture(`legacy-${i}`, kind)));
      const ids = kinds.flatMap((_, i) =>
        (i === 0 ? install === 'haive' : known) ? [`legacy-${i}`] : [],
      );

      await expect(killSandboxContainersByTaskLabel(TASK)).resolves.toBe(ids.length);

      expect(verbs('rm').map(({ args }) => args)).toEqual(ids.length ? [['rm', '-f', ...ids]] : []);
      await expectNoTimerLeft();
    },
  );

  it('keeps legacy runners when the ownership lookup fails', async () => {
    h.findTask.mockRejectedValue(new Error('database unavailable'));
    list(kinds.slice(1).map((kind, i) => fixture(`legacy-${i}`, kind)));

    await expect(killSandboxContainersByTaskLabel(TASK)).resolves.toBe(0);

    expect(verbs('rm')).toHaveLength(0);
    await expectNoTimerLeft();
  });
});

describe('composed-image-reaper dockerLines', () => {
  const REF = 'haive-sandbox:old';
  const answer = (args: string[]): Run => {
    if (args[0] === 'images') return { stdout: `${REF}\n` };
    return { stdout: '' };
  };

  it('W5a clears every timer when the commands exit', async () => {
    script = answer;
    await expect(reapStaleComposedImages()).resolves.toBe(0);
    expect(verbs('image')).toHaveLength(1);
    expect(verbs('ps')).toHaveLength(1);
    await expectNoTimerLeft();
  });

  it('W5b clears the listing timer when the listing cannot spawn', async () => {
    script = () => ({ error: true });
    await expect(reapStaleComposedImages()).resolves.toBe(0);
    await expectNoTimerLeft();
  });

  it('W5c clears the follow-up timers when the follow-ups cannot spawn', async () => {
    script = (args) => (args[0] === 'images' ? answer(args) : { error: true });
    await expect(reapStaleComposedImages()).resolves.toBe(0);
    expect(verbs('image')).toHaveLength(1);
    expect(verbs('ps')).toHaveLength(1);
    await expectNoTimerLeft();
  });
});

describe('sandbox-kill', () => {
  it('W6a clears the listing timer when the listing exits', async () => {
    script = () => ({ stdout: '' });
    await expect(killCliSandboxesForTask(TASK)).resolves.toBe(0);
    await expectNoTimerLeft();
  });

  it('W6b clears the listing timer when the listing cannot spawn', async () => {
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => undefined);
    script = () => ({ error: true });
    await expect(killCliSandboxesForTask(TASK)).resolves.toBe(0);
    await expectNoTimerLeft();
    expect(warn).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ taskId: TASK }),
      expect.stringMatching(/listing failed/),
    );
    expect(JSON.stringify(warn.mock.calls)).not.toContain('private stderr');
  });

  it('W6c clears the removal timer when the removal exits', async () => {
    script = (args) => ({ stdout: args[0] === 'ps' ? 'abc\n' : '' });
    await expect(killCliSandboxesForTask(TASK)).resolves.toBe(1);
    expect(verbs('rm')).toHaveLength(1);
    await expectNoTimerLeft();
  });

  it.each([false, true])(
    'counts only complete task sandbox IDs on failure (timeout %s)',
    async (hang) => {
      script = (args) =>
        args[0] === 'ps'
          ? { stdout: 'abc\ndef\n' }
          : { stdout: 'abc\nabc\nunknown\ndef', exitCode: 1, hang };
      const killed = killCliSandboxesForTask(TASK);
      await vi.advanceTimersByTimeAsync(30_000);
      await expect(killed).resolves.toBe(1);
    },
  );

  it('W6d clears the removal timer when the removal cannot spawn', async () => {
    script = (args) => (args[0] === 'ps' ? { stdout: 'abc\n' } : { error: true });
    await expect(killCliSandboxesForTask(TASK)).resolves.toBe(0);
    expect(verbs('rm')).toHaveLength(1);
    await expectNoTimerLeft();
  });
});

describe('auth-volume-reaper runDocker', () => {
  it('W7a clears the timer when the listing exits', async () => {
    script = () => ({ stdout: 'vol1\nvol2\n' });
    await expect(listTaskAuthVolumes()).resolves.toEqual(['vol1', 'vol2']);
    await expectNoTimerLeft();
  });

  it('W7b clears the timer when the listing cannot spawn', async () => {
    script = () => ({ error: true });
    await expect(listTaskAuthVolumes()).rejects.toMatchObject({
      name: 'AuthVolumeListingError',
      reason: 'spawn',
    });
    await expectNoTimerLeft();
  });
});

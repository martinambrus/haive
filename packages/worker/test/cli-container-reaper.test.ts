import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { installId } from '@haive/shared';

const h = vi.hoisted(() => {
  const log = {
    warn: vi.fn(),
    info: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
    child: () => log,
  };
  const fake = {
    calls: [] as Array<{ args: string[]; kill: ReturnType<typeof vi.fn> }>,
    route: (
      _verb: string,
      _filter: string,
    ): { stdout: string; hang: boolean; exitCode?: number; error?: boolean } => ({
      stdout: '',
      hang: false,
    }),
  };
  return { log, fake };
});

vi.mock('@haive/shared', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@haive/shared')>()),
  logger: h.log,
}));

vi.mock('node:child_process', async (original) => {
  const { EventEmitter: Emitter } = await import('node:events');
  return {
    ...(await original<typeof import('node:child_process')>()),
    spawn: (_cmd: string, args: string[]) => {
      const stdout = new Emitter();
      const kill = vi.fn();
      const child = Object.assign(new Emitter(), { stdout, stderr: new Emitter(), kill });
      h.fake.calls.push({ args, kill });
      const verb = args[0] ?? '';
      const filter = args[args.indexOf('--filter') + 1] ?? '';
      const plan = h.fake.route(verb, filter);
      if (plan.error) {
        Promise.resolve().then(() => child.emit('error', new Error('spawn docker ENOENT')));
      } else {
        Promise.resolve().then(() => {
          if (plan.stdout) stdout.emit('data', Buffer.from(plan.stdout));
          if (!plan.hang) child.emit('close', plan.exitCode ?? 0);
        });
      }
      return child;
    },
  };
});

const { reapAllCliSandboxes, SHUTDOWN_REAP_BUDGET_MS } =
  await import('../src/sandbox/cli-container-reaper.js');

const { killSandboxContainersByTaskLabel } = await import('../src/queues/task-queue.js');

const BUDGET = 3_000;
const CUT = 'cli sandbox reap cut at its shutdown budget; the next worker boot reaps the rest';

const verbs = (verb: string) => h.fake.calls.filter((c) => c.args[0] === verb);

async function flush(): Promise<void> {
  for (let i = 0; i < 10; i += 1) await Promise.resolve();
}

function track(p: Promise<number>): { settled: () => number | undefined } {
  let value: number | undefined;
  void p.then((v) => {
    value = v;
  });
  return { settled: () => value };
}

const cutLogs = () => h.log.warn.mock.calls.filter((c) => c[1] === CUT);

beforeEach(() => {
  vi.useFakeTimers();
  h.fake.calls.length = 0;
  h.fake.route = () => ({ stdout: '', hang: false });
  h.log.warn.mockClear();
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

describe('reapAllCliSandboxes shutdown budget', () => {
  it('C1 cuts a listing that hangs, kills the listings and never removes', async () => {
    h.fake.route = (verb) => ({ stdout: '', hang: verb === 'ps' });
    const r = track(reapAllCliSandboxes('worker SIGTERM', BUDGET));

    await vi.advanceTimersByTimeAsync(BUDGET - 1);
    await flush();
    expect(r.settled()).toBeUndefined();

    await vi.advanceTimersByTimeAsync(1);
    await flush();
    expect(r.settled()).toBe(0);

    expect(h.log.warn).toHaveBeenCalledTimes(1);
    expect(h.log.warn).toHaveBeenCalledWith(
      expect.objectContaining({
        reason: 'worker SIGTERM',
        budgetMs: BUDGET,
        unlisted: expect.any(Array),
        unremoved: [],
      }),
      CUT,
    );
    const [ctx] = h.log.warn.mock.calls[0] as [{ unlisted: string[] }];
    expect(ctx.unlisted).toHaveLength(6);

    const ps = verbs('ps');
    expect(ps).toHaveLength(6);
    for (const c of ps) expect(c.kill).toHaveBeenCalledWith('SIGKILL');

    await vi.advanceTimersByTimeAsync(40_000);
    await flush();
    expect(verbs('rm')).toHaveLength(0);
  });

  it('C2 cuts a removal that hangs and kills the rm child', async () => {
    const owned = `abc123\t${installId()}\n`;
    h.fake.route = (verb, filter) => {
      if (verb === 'rm') return { stdout: '', hang: true };
      if (filter === 'label=haive.task.id') return { stdout: owned, hang: false };
      return { stdout: '', hang: false };
    };
    const r = track(reapAllCliSandboxes('worker SIGTERM', BUDGET));

    await vi.advanceTimersByTimeAsync(BUDGET);
    await flush();
    expect(r.settled()).toBe(0);

    expect(h.log.warn).toHaveBeenCalledWith(
      expect.objectContaining({ budgetMs: BUDGET, unlisted: [], unremoved: ['abc123'] }),
      CUT,
    );
    const rm = verbs('rm');
    expect(rm).toHaveLength(1);
    expect(rm[0]!.kill).toHaveBeenCalledWith('SIGKILL');
  });

  it('reports the confirmed subset when shutdown interrupts a batch', async () => {
    h.fake.route = (verb, filter) => ({
      stdout:
        verb === 'rm'
          ? 'one\none\ntwo'
          : filter === 'label=haive.task.id'
            ? 'one\thaive\ntwo\thaive\n'
            : '',
      hang: verb === 'rm',
    });
    const result = reapAllCliSandboxes('worker SIGTERM', BUDGET);
    await vi.advanceTimersByTimeAsync(BUDGET);
    expect(await result).toBe(1);
    expect(cutLogs()[0]?.[0]).toMatchObject({ unremoved: ['two'] });
  });

  it('C3 keeps the boot reap unbounded: no budget, no cut', async () => {
    h.fake.route = (verb) => ({ stdout: '', hang: verb === 'ps' });
    const r = track(reapAllCliSandboxes('worker boot'));

    await vi.advanceTimersByTimeAsync(9_999);
    await flush();
    expect(r.settled()).toBeUndefined();

    await vi.advanceTimersByTimeAsync(1);
    await flush();
    expect(r.settled()).toBe(0);
    expect(cutLogs()).toHaveLength(0);
  });

  it('C4 returns the count when the reap finishes in time and never cuts it', async () => {
    const owned = `abc123\t${installId()}\n`;
    h.fake.route = (verb, filter) => {
      if (verb === 'ps' && filter === 'label=haive.task.id') return { stdout: owned, hang: false };
      return { stdout: '', hang: false };
    };
    const r = track(reapAllCliSandboxes('worker SIGTERM', BUDGET));

    await vi.advanceTimersByTimeAsync(BUDGET - 1);
    await flush();
    expect(r.settled()).toBe(1);

    await vi.advanceTimersByTimeAsync(BUDGET);
    await flush();
    expect(cutLogs()).toHaveLength(0);
    for (const c of h.fake.calls) expect(c.kill).not.toHaveBeenCalled();
  });
});

describe('kill timers', () => {
  const owned = `abc123\t${installId()}\n`;
  const labelListing = (verb: string, filter: string) =>
    verb === 'ps' && filter === 'label=haive.task.id';

  async function expectNoTimerLeft(): Promise<void> {
    await flush();
    expect(h.fake.calls.length).toBeGreaterThan(0);
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(31_000);
    for (const c of h.fake.calls) expect(c.kill).not.toHaveBeenCalled();
  }

  it('logs a failed cancel listing and reports no removals', async () => {
    h.fake.route = () => ({ stdout: '', hang: false, error: true });
    await expect(killSandboxContainersByTaskLabel('task')).resolves.toBe(0);
    expect(h.log.warn).toHaveBeenCalledWith(
      expect.objectContaining({ taskId: 'task' }),
      expect.stringMatching(/list/i),
    );
    expect(verbs('rm')).toHaveLength(0);
  });

  it.each([{ error: true }, { exitCode: 1 }, { hang: true }])(
    'reports a failed listing without leaking output (%j)',
    async (failure) => {
      const filter = 'label=haive.task.id';
      h.fake.route = (_, requested) =>
        requested === filter
          ? { stdout: 'private output', hang: false, ...failure }
          : { stdout: '', hang: false };
      const reap = reapAllCliSandboxes('boot');
      await vi.advanceTimersByTimeAsync(10_000);
      await expect(reap).resolves.toBe(0);
      expect(h.log.warn).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ filter }),
        expect.stringMatching(/listing failed/),
      );
      expect(JSON.stringify(h.log.warn.mock.calls)).not.toContain('private output');
      expect(verbs('rm')).toHaveLength(0);
    },
  );

  it('W1a clears the listing timer when the listing exits', async () => {
    await reapAllCliSandboxes('x');
    expect(verbs('ps')).toHaveLength(7);
    await expectNoTimerLeft();
  });

  it('W1b clears the listing timer when the listing cannot spawn', async () => {
    h.fake.route = (verb) => ({ stdout: '', hang: false, error: verb === 'ps' });
    await reapAllCliSandboxes('x');
    expect(verbs('ps')).toHaveLength(7);
    await expectNoTimerLeft();
  });

  it('W2a clears the removal timer when the removal exits', async () => {
    h.fake.route = (verb, filter) => ({
      stdout: labelListing(verb, filter) ? owned : '',
      hang: false,
    });
    await expect(reapAllCliSandboxes('x')).resolves.toBe(1);
    expect(verbs('rm')).toHaveLength(1);
    await expectNoTimerLeft();
  });

  it.each(['exit', 'timeout', 'shutdown'])(
    'reports only confirmed sandbox IDs on %s',
    async (failure) => {
      h.fake.route = (verb, filter) =>
        verb === 'rm'
          ? { stdout: 'abc123\nabc123\nother\ndef', hang: failure !== 'exit', exitCode: 1 }
          : {
              stdout: labelListing(verb, filter) ? owned + 'def\t' + installId() + '\n' : '',
              hang: false,
            };
      const shutdown = failure === 'shutdown';
      const removed = reapAllCliSandboxes('x', shutdown ? BUDGET : undefined);
      await vi.advanceTimersByTimeAsync(shutdown ? BUDGET : 30_000);
      await expect(removed).resolves.toBe(1);
      expect(h.log.warn).toHaveBeenCalledWith(
        expect.objectContaining(shutdown ? { unremoved: ['def'] } : { unconfirmedIds: ['def'] }),
        expect.any(String),
      );
      expect(vi.getTimerCount()).toBe(0);
    },
  );

  it('W2b clears the removal timer when the removal cannot spawn', async () => {
    h.fake.route = (verb, filter) => ({
      stdout: labelListing(verb, filter) ? owned : '',
      hang: false,
      error: verb === 'rm',
    });
    await expect(reapAllCliSandboxes('x')).resolves.toBe(0);
    expect(verbs('rm')).toHaveLength(1);
    await expectNoTimerLeft();
  });
});

describe('SHUTDOWN_REAP_BUDGET_MS', () => {
  it('C5 is 3 s', () => {
    expect(SHUTDOWN_REAP_BUDGET_MS).toBe(3_000);
  });
});

// A task label finds repo and foreign-name shells too; the name pass recovers legacy shells.
describe.each(['haive', 'tib_second'])('terminal shell ownership for install %s', (install) => {
  it('removes own shells and only the default install claims legacy shells', async () => {
    vi.stubEnv('HAIVE_INSTALL_ID', install);
    const own = 'aaaaaaaa1111';
    const foreign = 'bbbbbbbb2222';
    const legacy = 'cccccccc3333';
    h.fake.route = (verb, filter) => ({
      stdout:
        verb === 'ps' && (filter === 'label=haive.task.id' || filter.startsWith('name='))
          ? `${own}\t${install}\n${foreign}\telsewhere\n${legacy}\t\n`
          : '',
      hang: false,
    });

    await expect(reapAllCliSandboxes('worker boot')).resolves.toBe(install === 'haive' ? 2 : 1);
    expect(verbs('rm').map(({ args }) => args)).toEqual([
      ['rm', '-f', '-v', own, ...(install === 'haive' ? [legacy] : [])],
    ]);
  });
});

it.each(['worker boot', 'worker SIGTERM'])(
  'reaps owned probes in every state at %s',
  async (reason) => {
    h.fake.route = (verb, filter) => ({
      stdout:
        verb === 'ps' && filter === 'label=haive.toolchain-probe'
          ? `created\t${installId()}\nexited\t${installId()}\nforeign\telsewhere\n`
          : '',
      hang: false,
    });
    expect(await reapAllCliSandboxes(reason)).toBe(2);
    const probe = verbs('ps').find(({ args }) => args.includes('label=haive.toolchain-probe'));
    expect(probe?.args).toContain('-a');
    expect(verbs('rm')[0]?.args).toEqual(['rm', '-f', '-v', 'created', 'exited']);
  },
);

it('production reaper excludes a nondefault benchmark install while retaining its normal live and legacy selection', async () => {
  vi.stubEnv('HAIVE_INSTALL_ID', 'haive');
  h.fake.route = (verb, filter) => ({
    stdout:
      verb === 'ps' && filter === 'label=haive.task.id'
        ? 'live\thaive\nbenchmark\tbench_offline_control\nlegacy\t\n'
        : '',
    hang: false,
  });
  await expect(reapAllCliSandboxes('worker boot')).resolves.toBe(2);
  expect(verbs('rm').map((call) => call.args)).toEqual([['rm', '-f', '-v', 'live', 'legacy']]);
});

it('R2.7 reaps orphaned credential helpers at boot', async () => {
  h.fake.route = (_verb, filter) => ({
    stdout: filter === 'label=haive.credential-helper' ? 'orphan\t' + installId() + '\n' : '',
    hang: false,
  });
  expect(await reapAllCliSandboxes('worker boot')).toBe(1);
});

it('keeps DDEV on the task listing even if the separate runner listing fails', async () => {
  h.fake.route = (verb, filter) => ({
    stdout: verb === 'ps' && filter === 'label=haive.task.id' ? 'runner\thaive\t1\n' : '',
    error: filter === 'label=haive.ddev',
    hang: false,
  });
  await expect(reapAllCliSandboxes('worker boot')).resolves.toBe(0);
  expect(verbs('rm')).toEqual([]);
});

it.each([
  ['an app runner', 'label=haive.apprunner', 'runner\thaive\t\t1\n'],
  ['an IDE', 'label=haive.ide', 'runner\thaive\t\t\t1\n'],
])('keeps %s on the task listing even if its own runner listing fails', async (_, own, row) => {
  h.fake.route = (verb, filter) => ({
    stdout: verb === 'ps' && filter === 'label=haive.task.id' ? row : '',
    error: filter === own,
    hang: false,
  });
  await expect(reapAllCliSandboxes('worker boot')).resolves.toBe(0);
  expect(verbs('rm')).toEqual([]);
});

it.each(['worker boot', 'worker SIGTERM'])(
  'excludes replay markers in the victim row at %s',
  async (reason) => {
    h.fake.route = (verb, filter) => ({
      stdout:
        verb === 'ps' && filter === 'label=haive.task.id'
          ? 'cli\thaive\nbase\thaive\t\t\t\t12345678\nbad\thaive\t\t\t\tinvalid\n'
          : '',
      hang: false,
    });
    const count = await reapAllCliSandboxes(reason, reason === 'worker boot' ? undefined : BUDGET);
    expect(verbs('ps')[0]?.args.at(-1)).toContain('haive.replay.attempt');
    expect(verbs('rm').map((c) => c.args)).toEqual([['rm', '-f', '-v', 'cli']]);
    expect(count).toBe(1);
  },
);

it('counts only complete, targeted IDs from a failed CLI removal', async () => {
  h.fake.route = (verb, filter) => ({
    stdout:
      verb === 'rm'
        ? 'one\none\nunknown\ntwo'
        : filter === 'label=haive.task.id'
          ? 'one\thaive\ntwo\thaive\n'
          : '',
    exitCode: verb === 'rm' ? 1 : 0,
    hang: false,
  });
  expect(await reapAllCliSandboxes('worker boot')).toBe(1);
});

import { interactiveCheckouts } from '../src/repo/interactive-checkout.js';
import { schema } from '@haive/database';
import { createFakeDb } from '@haive/database/testing';
import { once } from 'node:events';
import { PassThrough } from 'node:stream';
import { beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
import {
  TERMINAL_CLOSE_CODES,
  TERMINAL_CTL_CHANNEL_PREFIX,
  TERMINAL_EXIT_KEY_PREFIX,
  TERMINAL_IN_CHANNEL_PREFIX,
  TERMINAL_PROVIDER_DISABLED_MESSAGE,
  TERMINAL_REPLY_CHANNEL_PREFIX,
  TERMINAL_REQUEST_CHANNEL,
  type TerminalOpenResult,
} from '@haive/shared';

vi.mock('../src/sandbox/git-mcp-root.js', () => ({
  resolveRepoGitDirectory: async () => false,
}));
vi.mock('../src/queues/cli-exec-queue.js', () => ({
  resolveRepoMount: vi.fn(async () => ({ source: 'repo', target: '/haive/workdir' })),
  resolveTaskRepoMount: vi.fn(async () => ({ source: 'repo', target: '/haive/workdir' })),
  resolveTaskSandboxWorkdir: vi.fn(async () => '/haive/workdir'),
}));
vi.mock('../src/queues/cli-exec/gitfile-mask.js', () => ({
  lookupInRepoMount: vi.fn(async () => ({ entry: null })),
  repoGitDataBoundary: vi.fn(async () => ({ mounts: [], masks: [] })),
}));
vi.mock('../src/queues/cli-exec/worktrees-boundary.js', () => ({
  worktreesBoundary: async () => [],
}));
vi.mock('../src/terminal/terminal-container.js', () => ({
  ensureShellContainer: vi.fn(async () => ({
    containerName: 'haive-shell-1',
    containerId: 'haive-shell-1',
    shell: 'bash',
  })),
  seedShellTrust: vi.fn(async () => undefined),
}));

import { TerminalSessionManager } from '../src/terminal/terminal-session-manager.js';
import { ensureShellContainer, seedShellTrust } from '../src/terminal/terminal-container.js';
import { TerminalProviderDisabledError } from '../src/terminal/provider-disabled-error.js';
import { resolveTaskSandboxWorkdir } from '../src/queues/cli-exec-queue.js';

const repoRow = { status: 'ready' };
const WORKTREE = '/haive/workdir/.haive-worktrees/task-1';
const ROOT = '/haive/workdir';

interface ExecCall {
  container: string;
  cmd: string[];
  workingDir?: string;
}

interface Harness {
  mgr: TerminalSessionManager;
  provider: { enabled: boolean };
  execs: ExecCall[];
  openTask: (userId?: string) => Promise<TerminalOpenResult>;
  openRepo: (userId?: string, cliProviderId?: string) => Promise<TerminalOpenResult>;
  sendRequest: (req: unknown) => Promise<void>;
  sendInput: (sessionId: string) => Promise<void>;
  sendCtl: (sessionId: string, frame: unknown) => Promise<void>;
  attaches: PassThrough[];
  published: () => string[];
  stored: () => [string, string][];
  /** Each entry holds back the start of the next attach until it resolves. */
  attachGates: Promise<void>[];
}

/** `probe` is what `tmux display-message` prints, or null for a non-zero exit (no session). */
function harness(probe: string | null, killExit: number | number[] = 0): Harness {
  const killExits = Array.isArray(killExit) ? [...killExit] : null;
  const execs: ExecCall[] = [];
  const attaches: PassThrough[] = [];
  const attachGates: Promise<void>[] = [];
  const docker = {
    getContainer: (container: string) => ({
      exec: async (opts: { Cmd: string[]; WorkingDir?: string }) => {
        execs.push({ container, cmd: opts.Cmd, workingDir: opts.WorkingDir });
        const isAttach = opts.Cmd[1] === 'new-session';
        const isProbe = opts.Cmd[1] === 'display-message';
        return {
          start: async () => {
            if (isAttach && attachGates.length > 0) await attachGates.shift();
            const stream = new PassThrough();
            if (isAttach) attaches.push(stream);
            if (!isAttach) {
              setImmediate(() => {
                if (isProbe && probe !== null) {
                  const bytes = Buffer.from(probe);
                  stream.write(bytes.subarray(0, -1));
                  stream.write(bytes.subarray(-1));
                  stream.write('\r\n');
                }
                stream.end();
              });
            }
            return stream;
          },
          inspect: async () => ({
            ExitCode: isProbe
              ? probe === null
                ? 1
                : 0
              : isAttach
                ? null
                : killExits
                  ? (killExits.shift() ?? 0)
                  : killExit,
          }),
          resize: async () => undefined,
        };
      },
    }),
  };
  const provider = { enabled: true };
  const db = {
    query: {
      tasks: {
        findFirst: async () => ({
          id: 'task-1',
          userId: 'user-1',
          status: 'running',
          type: 'onboarding',
          repositoryId: 'repo-1',
        }),
      },
      repositories: { findFirst: async () => ({ id: 'repo-1', status: repoRow.status }) },
      taskSteps: { findFirst: async () => ({ status: 'done' }) },
      cliProviders: { findFirst: async () => ({ enabled: provider.enabled }) },
    },
  };
  const redis = {
    publish: vi.fn(async () => 0),
    set: vi.fn(async () => 'OK'),
    hset: vi.fn(async () => 0),
    hsetnx: vi.fn(async () => 0),
  };
  const subscriber = {
    subscribe: vi.fn(async () => undefined),
    unsubscribe: vi.fn(async () => undefined),
    on: vi.fn(),
  };
  const mgr = new TerminalSessionManager({
    db: db as never,
    redis: redis as never,
    subscriberRedis: subscriber as never,
    docker: docker as never,
    buildMcpServers: async () => [],
  });
  const priv = mgr as unknown as {
    openSession: (req: unknown) => Promise<TerminalOpenResult>;
    handleSubscriberMessage: (channel: string, raw: string) => Promise<void>;
  };
  return {
    mgr,
    provider,
    execs,
    attaches,
    attachGates,
    published: () => redis.publish.mock.calls.map((c) => (c as unknown[])[1] as string),
    stored: () => redis.set.mock.calls.map((c) => (c as unknown[]).slice(0, 2) as [string, string]),
    openTask: (userId = 'user-1') =>
      priv.openSession({
        op: 'open',
        correlationId: 'c1',
        userId,
        cliProviderId: 'prov-1',
        scope: 'task',
        taskId: 'task-1',
      }),
    sendRequest: (req) =>
      priv.handleSubscriberMessage(TERMINAL_REQUEST_CHANNEL, JSON.stringify(req)),
    sendInput: (sid) =>
      priv.handleSubscriberMessage(`${TERMINAL_IN_CHANNEL_PREFIX}${sid}`, 'input'),
    openRepo: (userId = 'user-1', cliProviderId = 'prov-1') =>
      priv.openSession({
        op: 'open',
        correlationId: 'c2',
        userId,
        cliProviderId,
        scope: 'repo',
        repositoryId: 'repo-1',
      }),
    sendCtl: (sessionId, frame) =>
      priv.handleSubscriberMessage(
        `${TERMINAL_CTL_CHANNEL_PREFIX}${sessionId}`,
        JSON.stringify(frame),
      ),
  };
}

const killCalls = (execs: ExecCall[]) => execs.filter((e) => e.cmd[1] === 'kill-session');
const probeCalls = (execs: ExecCall[]) => execs.filter((e) => e.cmd[1] === 'display-message');

describe('terminal UTF-8 output', () => {
  it('publishes split characters independently for each PTY, with no empty frames', async () => {
    const h = harness(null);
    await h.openRepo();
    await h.openRepo();
    const bytes = Buffer.from('🌍');
    h.attaches[0]!.write(bytes.subarray(0, 2));
    h.attaches[1]!.write('č');
    h.attaches[0]!.write(bytes.subarray(2));
    expect(h.published()).toEqual(['č', '🌍']);
  });

  it('flushes an incomplete character once before publishing the exit', async () => {
    const h = harness(null);
    await h.openRepo();
    const stream = h.attaches[0]!;
    const ended = once(stream, 'end');
    const bytes = Buffer.from('🌍');
    stream.write(bytes.subarray(0, 1));
    stream.end(bytes.subarray(1, 3));
    await ended;
    expect(h.published()).toEqual(['\ufffd', JSON.stringify({ type: 'exit' })]);
  });

  it('preserves a split character in the tmux session path', async () => {
    const h = harness('/repo/č');
    expect(await h.openTask()).toMatchObject({ workdirMismatch: { sessionPath: '/repo/č' } });
  });
});

describe('task shell start directory', () => {
  beforeEach(() => {
    vi.mocked(resolveTaskSandboxWorkdir).mockResolvedValue(ROOT);
  });

  it('reports the session path when the live session started elsewhere', async () => {
    const h = harness(WORKTREE);
    const reply = await h.openTask();
    expect(reply).toMatchObject({
      ok: true,
      workdirMismatch: { sessionPath: WORKTREE, expected: ROOT },
    });
  });

  it('reports nothing when the session started in the expected directory', async () => {
    const h = harness(ROOT);
    const reply = await h.openTask();
    expect(reply.ok && reply.workdirMismatch).toBeFalsy();
  });

  it('reports nothing when no session exists yet', async () => {
    const h = harness(null);
    const reply = await h.openTask();
    expect(reply.ok && reply.workdirMismatch).toBeFalsy();
  });

  it('probes read-only, before it attaches', async () => {
    const h = harness(WORKTREE);
    await h.openTask();
    const order = h.execs.map((e) => e.cmd[1]);
    expect(order).toEqual(['display-message', 'new-session']);
    expect(probeCalls(h.execs)[0]?.cmd).toEqual([
      'tmux',
      'display-message',
      '-p',
      '-t',
      'haive-task',
      '#{session_path}',
    ]);
  });

  it('answers a later probe with the workspace the task has moved to since the open', async () => {
    vi.mocked(resolveTaskSandboxWorkdir).mockResolvedValue(WORKTREE);
    const h = harness(WORKTREE);
    const reply = await h.openTask();
    if (!reply.ok) throw new Error('open failed');
    expect(reply.workdirMismatch).toBeUndefined();

    vi.mocked(resolveTaskSandboxWorkdir).mockResolvedValue(ROOT);
    await h.sendCtl(reply.sessionId, { type: 'probe_workdir' });

    expect(h.published()).toContain(
      JSON.stringify({ workdirMismatch: { sessionPath: WORKTREE, expected: ROOT } }),
    );
  });

  it('attaches at the workspace current when its turn comes, not when the open began', async () => {
    vi.mocked(resolveTaskSandboxWorkdir).mockResolvedValueOnce(WORKTREE).mockResolvedValue(ROOT);
    const h = harness(null);
    await h.openTask();
    expect(h.execs.find((e) => e.cmd[1] === 'new-session')?.workingDir).toBe(ROOT);
  });

  it('trusts the workdir it attaches at in a reused container', async () => {
    vi.mocked(ensureShellContainer).mockResolvedValueOnce({
      containerName: 'haive-shell-1',
      containerId: 'pinned-shell-id',
      shell: 'bash',
      created: false,
      imageTag: 'img',
      cliName: 'claude-code',
    } as never);
    vi.mocked(resolveTaskSandboxWorkdir).mockResolvedValue(WORKTREE);
    const h = harness(null);
    await h.openTask();
    expect(h.execs.find((e) => e.cmd[1] === 'new-session')?.container).toBe('pinned-shell-id');
    expect(vi.mocked(seedShellTrust)).toHaveBeenCalledWith(
      expect.anything(),
      'pinned-shell-id',
      'claude-code',
      [WORKTREE],
    );
  });

  it('answers no probe for a repo shell', async () => {
    const h = harness(WORKTREE);
    const reply = await h.openRepo();
    if (!reply.ok) throw new Error('open failed');
    await h.sendCtl(reply.sessionId, { type: 'probe_workdir' });
    expect(h.published().filter((m) => m.includes('workdirMismatch'))).toEqual([]);
  });

  it('never probes a repo shell', async () => {
    const h = harness(WORKTREE);
    const reply = await h.openRepo();
    expect(reply.ok && reply.workdirMismatch).toBeFalsy();
    expect(probeCalls(h.execs)).toHaveLength(0);
  });
});

describe('restart shell', () => {
  it('kills only the tmux session in that container', async () => {
    const h = harness(ROOT);
    const reply = await h.openTask();
    if (!reply.ok) throw new Error('open failed');
    await h.sendCtl(reply.sessionId, { type: 'restart_shell', userId: 'user-1' });
    const kills = killCalls(h.execs);
    expect(kills).toHaveLength(1);
    expect(kills[0]).toMatchObject({
      container: 'haive-shell-1',
      cmd: ['tmux', 'kill-session', '-t', 'haive-task'],
    });
  });

  // tmux detaches every client of the killed session, so every tab on it must learn why.
  it('tells every shell on the restarted session that its end was the restart', async () => {
    const h = harness(ROOT);
    const first = await h.openTask();
    const second = await h.openTask();
    if (!first.ok || !second.ok) throw new Error('open failed');
    await h.sendCtl(first.sessionId, { type: 'restart_shell', userId: 'user-1' });
    for (const a of h.attaches) a.end();
    await new Promise((r) => setImmediate(r));
    const exits = h.published().filter((m) => m.startsWith('{"type":"exit"'));
    expect(exits).toEqual([
      JSON.stringify({ type: 'exit', reason: 'restart' }),
      JSON.stringify({ type: 'exit', reason: 'restart' }),
    ]);
  });

  it('keeps the end of a shell for an api that subscribes after the publish', async () => {
    const h = harness(ROOT);
    const reply = await h.openTask();
    if (!reply.ok) throw new Error('open failed');
    for (const a of h.attaches) a.end();
    await vi.waitFor(() =>
      expect(h.published().filter((m) => m.startsWith('{"type":"exit"'))).toHaveLength(1),
    );
    expect(h.stored()).toEqual([
      [`${TERMINAL_EXIT_KEY_PREFIX}${reply.sessionId}`, JSON.stringify({ type: 'exit' })],
    ]);
  });

  it('tells a shell whose attach was still in flight during the restart', async () => {
    const h = harness(ROOT);
    const first = await h.openTask();
    if (!first.ok) throw new Error('open failed');
    let release!: () => void;
    h.attachGates.push(new Promise<void>((r) => (release = r)));
    const pending = h.openTask();
    await vi.waitFor(() =>
      expect(h.execs.filter((e) => e.cmd[1] === 'new-session')).toHaveLength(2),
    );
    const restart = h.sendCtl(first.sessionId, { type: 'restart_shell', userId: 'user-1' });
    release();
    await restart;
    if (!(await pending).ok) throw new Error('open failed');
    for (const a of h.attaches) a.end();
    await new Promise((r) => setImmediate(r));
    expect(h.published().filter((m) => m.startsWith('{"type":"exit"'))).toEqual([
      JSON.stringify({ type: 'exit', reason: 'restart' }),
      JSON.stringify({ type: 'exit', reason: 'restart' }),
    ]);
  });

  it('runs a restart only after an open has attached, never between its probe and its attach', async () => {
    const h = harness('/haive/workdir/.haive/worktrees/old');
    const first = await h.openTask();
    if (!first.ok) throw new Error('open failed');
    let release!: () => void;
    h.attachGates.push(new Promise<void>((r) => (release = r)));
    const pending = h.openTask();
    await vi.waitFor(() =>
      expect(h.execs.filter((e) => e.cmd[1] === 'new-session')).toHaveLength(2),
    );
    const restart = h.sendCtl(first.sessionId, { type: 'restart_shell', userId: 'user-1' });
    await new Promise((r) => setTimeout(r, 10));
    expect(killCalls(h.execs)).toHaveLength(0);
    release();
    await restart;
    await pending;
    const order = h.execs.map((e) => e.cmd[1]);
    expect(order.lastIndexOf('new-session')).toBeLessThan(order.indexOf('kill-session'));
  });

  it('keeps the mark of a restart that killed the session when a concurrent one finds it gone', async () => {
    const h = harness(ROOT, [1, 0]);
    const a = await h.openTask();
    const b = await h.openTask();
    if (!a.ok || !b.ok) throw new Error('open failed');
    await Promise.all([
      h.sendCtl(a.sessionId, { type: 'restart_shell', userId: 'user-1' }),
      h.sendCtl(b.sessionId, { type: 'restart_shell', userId: 'user-1' }),
    ]);
    for (const att of h.attaches) att.end();
    await new Promise((r) => setImmediate(r));
    expect(h.published().filter((m) => m.startsWith('{"type":"exit"'))).toEqual([
      JSON.stringify({ type: 'exit', reason: 'restart' }),
      JSON.stringify({ type: 'exit', reason: 'restart' }),
    ]);
  });

  it('does not tell a shell attached after the restart', async () => {
    const h = harness(ROOT);
    const first = await h.openTask();
    if (!first.ok) throw new Error('open failed');
    await h.sendCtl(first.sessionId, { type: 'restart_shell', userId: 'user-1' });
    h.attaches[0]!.end();
    await new Promise((r) => setTimeout(r, 5));
    const later = await h.openTask();
    if (!later.ok) throw new Error('open failed');
    h.attaches[1]!.end();
    await new Promise((r) => setImmediate(r));
    expect(h.published().filter((m) => m.startsWith('{"type":"exit"'))).toEqual([
      JSON.stringify({ type: 'exit', reason: 'restart' }),
      JSON.stringify({ type: 'exit' }),
    ]);
  });

  it('does not tell a shell attached in the same millisecond as the restart', async () => {
    const now = vi.spyOn(Date, 'now').mockReturnValue(1_000);
    try {
      const h = harness(ROOT);
      const first = await h.openTask();
      if (!first.ok) throw new Error('open failed');
      await h.sendCtl(first.sessionId, { type: 'restart_shell', userId: 'user-1' });
      h.attaches[0]!.end();
      const later = await h.openTask();
      if (!later.ok) throw new Error('open failed');
      h.attaches[1]!.end();
      await new Promise((r) => setImmediate(r));
      expect(h.published().filter((m) => m.startsWith('{"type":"exit"'))).toEqual([
        JSON.stringify({ type: 'exit', reason: 'restart' }),
        JSON.stringify({ type: 'exit' }),
      ]);
    } finally {
      now.mockRestore();
    }
  });

  it('does not blame a later exit on a restart whose kill failed', async () => {
    const h = harness(ROOT, 1);
    const reply = await h.openTask();
    if (!reply.ok) throw new Error('open failed');
    await h.sendCtl(reply.sessionId, { type: 'restart_shell', userId: 'user-1' });
    h.attaches[0]!.end();
    await new Promise((r) => setImmediate(r));
    expect(h.published().filter((m) => m.startsWith('{"type":"exit"'))).toEqual([
      JSON.stringify({ type: 'exit' }),
    ]);
  });

  it('ends a shell that exits on its own without the restart reason', async () => {
    const h = harness(ROOT);
    const reply = await h.openTask();
    if (!reply.ok) throw new Error('open failed');
    h.attaches[0]!.end();
    await new Promise((r) => setImmediate(r));
    expect(h.published().filter((m) => m.startsWith('{"type":"exit"'))).toEqual([
      JSON.stringify({ type: 'exit' }),
    ]);
  });

  it("refuses another user's request", async () => {
    const h = harness(ROOT);
    const reply = await h.openTask();
    if (!reply.ok) throw new Error('open failed');
    await h.sendCtl(reply.sessionId, { type: 'restart_shell', userId: 'user-2' });
    expect(killCalls(h.execs)).toHaveLength(0);
  });

  it('refuses a frame without a user', async () => {
    const h = harness(ROOT);
    const reply = await h.openTask();
    if (!reply.ok) throw new Error('open failed');
    await h.sendCtl(reply.sessionId, { type: 'restart_shell' });
    expect(killCalls(h.execs)).toHaveLength(0);
  });

  it('refuses a repo shell', async () => {
    const h = harness(ROOT);
    const reply = await h.openRepo();
    if (!reply.ok) throw new Error('open failed');
    await h.sendCtl(reply.sessionId, { type: 'restart_shell', userId: 'user-1' });
    expect(killCalls(h.execs)).toHaveLength(0);
  });

  it('ignores a session id it does not hold', async () => {
    const h = harness(ROOT);
    await h.sendCtl('nope', { type: 'restart_shell', userId: 'user-1' });
    expect(h.execs).toHaveLength(0);
  });
});

it('registers a fresh shell for idle cleanup even when tmux start fails', async () => {
  const h = harness(null);
  const { redis } = h.mgr as unknown as { redis: { hset: Mock; hsetnx: Mock } };
  const gate = Promise.withResolvers<void>();
  h.attachGates.push(gate.promise);
  const pending = expect(h.openRepo()).rejects.toThrow('start failed');
  await new Promise((resolve) => setImmediate(resolve));
  expect(h.attachGates).toHaveLength(0);
  gate.reject(new Error('start failed'));
  await pending;
  const key = 'terminal:session:user-1:repo:repo-1:prov-1';
  expect(redis.hset).toHaveBeenCalledWith(key, { containerName: 'haive-shell-1', shell: 'bash' });
  expect(redis.hsetnx).toHaveBeenCalledWith(key, 'lastSeenAt', expect.any(String));
  expect(redis.hsetnx).toHaveBeenCalledWith(key, 'refcount', '0');
});

describe('terminal open failure cleanup', () => {
  const internals = (h: Harness) =>
    h.mgr as unknown as {
      sessions: Map<string, unknown>;
      subscriber: { subscribe: Mock };
      redis: { publish: Mock };
      db: { query: { cliProviders: { findFirst: () => Promise<unknown> } } };
      handleSubscriberMessage: (channel: string, raw: string) => Promise<void>;
    };

  it.each(['subscribe', 'provider recheck'] as const)(
    'leaves no session when %s fails during open',
    async (failing) => {
      const h = harness(ROOT);
      const mgr = internals(h);
      const fail = async () => {
        expect(mgr.sessions.size).toBe(1);
        throw new Error('Connection is closed.');
      };
      if (failing === 'subscribe') mgr.subscriber.subscribe.mockImplementationOnce(fail);
      else {
        // The earlier environment lookup must succeed before the post-attach recheck.
        mgr.db.query.cliProviders.findFirst = async () =>
          mgr.sessions.size ? fail() : { enabled: true };
      }

      await expect(h.openTask()).rejects.toThrow('Connection is closed.');

      expect(mgr.sessions.size).toBe(0);
      expect(h.attaches[0]!.destroyed).toBe(true);
    },
  );

  it('answers the failure, once that session is gone, while no stop has begun', async () => {
    const h = harness(ROOT);
    const mgr = internals(h);
    await h.mgr.start();
    mgr.subscriber.subscribe.mockImplementationOnce(async () => {
      expect(mgr.sessions.size).toBe(1);
      throw new Error('subscription failed');
    });
    const replyChannel = `${TERMINAL_REPLY_CHANNEL_PREFIX}c-fail`;
    let sessionsAtReply = -1;
    mgr.redis.publish.mockImplementation(async (channel: string) => {
      if (channel === replyChannel) sessionsAtReply = mgr.sessions.size;
      return 0;
    });

    await mgr.handleSubscriberMessage(
      TERMINAL_REQUEST_CHANNEL,
      JSON.stringify({
        op: 'open',
        correlationId: 'c-fail',
        userId: 'user-1',
        cliProviderId: 'prov-1',
        scope: 'task',
        taskId: 'task-1',
      }),
    );

    const replies = mgr.redis.publish.mock.calls.filter(([channel]) => channel === replyChannel);
    expect(replies).toEqual([
      [replyChannel, JSON.stringify({ ok: false, error: 'subscription failed' })],
    ]);
    expect(sessionsAtReply).toBe(0);
    expect(mgr.sessions.size).toBe(0);
    expect(h.attaches[0]!.destroyed).toBe(true);
    await h.mgr.stop();
  });

  it('keeps the session and the shell of an open that succeeds', async () => {
    const h = harness(ROOT);
    const reply = await h.openTask();
    expect(reply.ok).toBe(true);
    expect(internals(h).sessions.size).toBe(1);
    expect(h.attaches[0]!.destroyed).toBe(false);
  });
});

const repoRequest = {
  op: 'open',
  correlationId: 'repo-open',
  scope: 'repo',
  repositoryId: 'repo-1',
  userId: 'user-1',
  cliProviderId: 'prov-1',
};

it('detaches only the unanswered PTY when the reply has no subscribers', async () => {
  const h = harness(null);
  await h.mgr.start();
  await h.openRepo();
  await h.sendRequest(repoRequest);
  expect(h.attaches.map((stream) => stream.destroyed)).toEqual([false, true]);
  expect(killCalls(h.execs)).toEqual([]);
  h.attaches[1]!.write('abandoned');
  expect(h.published()).not.toContain('abandoned');
  await h.mgr.stop();
});

it('also detaches when publishing a successful reply rejects', async () => {
  const h = harness(null);
  await h.mgr.start();
  const { redis } = h.mgr as unknown as { redis: { publish: Mock } };
  redis.publish.mockRejectedValueOnce(new Error('disconnected'));
  await expect(h.sendRequest(repoRequest)).rejects.toThrow('disconnected');
  expect(h.attaches[0]!.destroyed).toBe(true);
  await h.mgr.stop();
});

it('refuses every pending open on stop and stops its notices before the build ends', async ({
  onTestFinished,
}) => {
  vi.useFakeTimers();
  onTestFinished(() => {
    vi.useRealTimers();
  });
  const h = harness(null);
  await h.mgr.start();
  const gate = Promise.withResolvers<never>();
  vi.mocked(ensureShellContainer).mockImplementationOnce(({ onBuilding }) => {
    onBuilding?.();
    return gate.promise;
  });
  const first = h.sendRequest({ ...repoRequest, supportsBuildStatus: true });
  const legacy = h.sendRequest({ ...repoRequest, correlationId: 'legacy' });
  await vi.advanceTimersByTimeAsync(0);
  await h.mgr.stop();
  const { redis } = h.mgr as unknown as { redis: { publish: Mock } };
  const timersAtStop = vi.getTimerCount();
  const atStop = redis.publish.mock.calls.map(([channel, raw]) => [channel, JSON.parse(raw)]);
  gate.reject(new Error('build ended'));
  await Promise.all([first, legacy]);
  const refused = { ok: false, error: expect.stringMatching(/shutting down/) };
  expect(atStop).toEqual([
    [TERMINAL_REPLY_CHANNEL_PREFIX + 'repo-open', { status: 'building' }],
    [TERMINAL_REPLY_CHANNEL_PREFIX + 'repo-open', refused],
    [TERMINAL_REPLY_CHANNEL_PREFIX + 'legacy', refused],
  ]);
  expect(redis.publish).toHaveBeenCalledTimes(3);
  expect(timersAtStop).toBe(0);
  expect(vi.getTimerCount()).toBe(0);
});

it('repeats build notices only for opted-in openers until the shared build ends', async ({
  onTestFinished,
}) => {
  vi.useFakeTimers();
  onTestFinished(() => {
    vi.useRealTimers();
  });
  const h = harness(null);
  await h.mgr.start();
  const { redis } = h.mgr as unknown as { redis: { publish: Mock } };
  redis.publish.mockResolvedValue(1);
  const gate = Promise.withResolvers<void>();
  const started = Promise.withResolvers<void>();
  vi.mocked(ensureShellContainer)
    .mockClear()
    .mockImplementationOnce(async ({ onBuilding }) => {
      onBuilding?.();
      started.resolve();
      await gate.promise;
      return {
        containerName: 'haive-shell-1',
        containerId: 'shell-id',
        shell: 'bash',
        created: true,
        imageTag: 'img',
        cliName: 'codex',
      };
    });
  const first = h.sendRequest({ ...repoRequest, supportsBuildStatus: true });
  await started.promise;
  const late = h.sendRequest({ ...repoRequest, correlationId: 'late', supportsBuildStatus: true });
  const legacy = h.sendRequest({ ...repoRequest, correlationId: 'legacy' });
  await vi.advanceTimersByTimeAsync(10_000);
  const progress = [...redis.publish.mock.calls];
  gate.resolve();
  await Promise.all([first, late, legacy]);
  expect(ensureShellContainer).toHaveBeenCalledOnce();
  const notices = ['repo-open', 'late'].map((id) => [
    `${TERMINAL_REPLY_CHANNEL_PREFIX}${id}`,
    JSON.stringify({ status: 'building' }),
  ]);
  expect(progress).toEqual([...notices, ...notices, ...notices]);
  expect(vi.getTimerCount()).toBe(0);
  expect(
    h
      .published()
      .slice(progress.length)
      .map((raw) => JSON.parse(raw).ok),
  ).toEqual([true, true, true]);
  await h.mgr.stop();
});

describe('provider shell revocation', () => {
  it('detaches existing shells when the subscriber returns after missing a provider deletion', async ({
    onTestFinished,
  }) => {
    const h = harness(ROOT);
    const userId = '00000000-0000-4000-8000-0000000000a1';
    const id = '00000000-0000-4000-8000-0000000000b1';
    await h.openRepo(userId, id);
    await h.openRepo(userId, 'prov-2');

    // Drive the real publisher and receiver across a missed publication without a Redis server.
    const fake = createFakeDb({
      auditEvents: schema.auditEvents,
      cliProviders: schema.cliProviders,
    });
    fake.insert(schema.cliProviders, { id, userId, name: 'codex', label: 'CLI', enabled: true });
    let subscribed = false;
    const publish = vi.fn(async (channel: string, raw: string) => {
      if (!subscribed || channel !== TERMINAL_REQUEST_CHANNEL) return 0;
      await h.sendRequest(JSON.parse(raw));
      return 1;
    });
    vi.doMock('../../api/src/db.js', () => ({ getDb: () => fake.db }));
    vi.doMock('../../api/src/redis.js', () => ({ getRedis: () => ({ publish }) }));
    vi.doMock('../../api/src/middleware/auth.js', () => ({
      requireAuth: async (
        c: { set: (key: string, value: string) => void },
        next: () => unknown,
      ) => {
        c.set('userId', userId);
        await next();
      },
    }));
    onTestFinished(() => {
      vi.useRealTimers();
      vi.doUnmock('../../api/src/db.js');
      vi.doUnmock('../../api/src/redis.js');
      vi.doUnmock('../../api/src/middleware/auth.js');
    });
    const route = new URL('../../api/src/routes/cli-providers.ts', import.meta.url).href;
    const { cliProviderRoutes } = await import(route);
    vi.useFakeTimers();
    const response = await cliProviderRoutes.request(`/${id}`, { method: 'DELETE' });
    expect(response.status).toBe(200);
    expect(publish).toHaveBeenCalledOnce();
    expect(h.attaches.every((pty) => !pty.destroyed)).toBe(true);
    subscribed = true;
    await vi.runAllTimersAsync();
    expect(h.attaches.map((pty) => pty.destroyed)).toEqual([true, false]);
    const exit = JSON.stringify({ type: 'exit', reason: 'provider_disabled' });
    expect(h.published()).toEqual([exit]);
  });

  it('closes every matching task/repo attachment, records the refusal for late subscribers and stops input', async () => {
    const h = harness(ROOT);
    const replies = [await h.openTask(), await h.openRepo(), await h.openRepo()];
    const writes = h.attaches.map((pty) => vi.spyOn(pty, 'write'));
    await h.sendRequest({ op: 'close-provider', userId: 'user-1', cliProviderId: 'prov-1' });
    const exit = JSON.stringify({ type: 'exit', reason: 'provider_disabled' });
    for (const [i, reply] of replies.entries()) {
      if (!reply.ok) throw new Error('open failed');
      expect(h.attaches[i]!.destroyed).toBe(true);
      await h.sendInput(reply.sessionId);
      expect(writes[i]).not.toHaveBeenCalled();
      h.attaches[i]!.emit('end');
      expect(h.stored()).toContainEqual([`${TERMINAL_EXIT_KEY_PREFIX}${reply.sessionId}`, exit]);
    }
    expect(h.published().filter((m) => m.startsWith('{"type":"exit"'))).toEqual([exit, exit, exit]);
    expect(killCalls(h.execs)).toHaveLength(0);
  });

  it('leaves other providers and other users attached and accepting input', async () => {
    const h = harness(ROOT);
    await h.openRepo();
    const others = [await h.openRepo('user-1', 'prov-2'), await h.openRepo('user-2')];
    const writes = h.attaches.slice(1).map((pty) => vi.spyOn(pty, 'write'));
    await h.sendRequest({ op: 'close-provider', userId: 'user-1', cliProviderId: 'prov-1' });
    expect(h.attaches[0]!.destroyed).toBe(true);
    for (const [i, reply] of others.entries()) {
      if (!reply.ok) throw new Error('open failed');
      expect(h.attaches[i + 1]!.destroyed).toBe(false);
      await h.sendInput(reply.sessionId);
      expect(writes[i]).toHaveBeenCalledWith('input');
    }
  });

  it('keeps ordinary PTY exit notification when manager stop ended the attachment', async () => {
    const h = harness(ROOT);
    await h.mgr.start();
    await h.openRepo();
    await h.mgr.stop();
    h.attaches[0]!.emit('end');
    await new Promise((r) => setImmediate(r));
    expect(h.published()).toContain(JSON.stringify({ type: 'exit' }));
  });

  it('refuses an open whose provider was disabled while its container was being ensured', async () => {
    const h = harness(ROOT);
    // The close-provider for this disable ran before the session existed and found nothing.
    vi.mocked(ensureShellContainer).mockImplementationOnce(async () => {
      h.provider.enabled = false;
      await h.sendRequest({ op: 'close-provider', userId: 'user-1', cliProviderId: 'prov-1' });
      return {
        containerName: 'haive-shell-1',
        containerId: 'shell-id',
        shell: 'bash',
        created: false,
        imageTag: 'img',
        cliName: 'claude-code',
      };
    });
    await expect(h.openRepo()).rejects.toThrow(TERMINAL_PROVIDER_DISABLED_MESSAGE);
    expect(h.attaches[0]!.destroyed).toBe(true);
    const mgr = h.mgr as unknown as {
      redis: { hset: Mock };
      subscriber: { subscribe: Mock };
    };
    // The refused container is registered, so the idle reaper still removes it.
    expect(mgr.redis.hset).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ containerName: 'haive-shell-1' }),
    );
    expect(mgr.subscriber.subscribe).not.toHaveBeenCalled();
  });

  it('does not subscribe a session that a close-provider removed during the provider read', async () => {
    const h = harness(ROOT);
    const mgr = h.mgr as unknown as {
      db: { query: { cliProviders: { findFirst: () => Promise<unknown> } } };
      subscriber: { subscribe: Mock };
    };
    // The read saw the database before the disable committed.
    mgr.db.query.cliProviders.findFirst = async () => {
      await h.sendRequest({ op: 'close-provider', userId: 'user-1', cliProviderId: 'prov-1' });
      return { enabled: true };
    };
    await expect(h.openRepo()).rejects.toThrow(TERMINAL_PROVIDER_DISABLED_MESSAGE);
    expect(mgr.subscriber.subscribe).not.toHaveBeenCalled();
  });

  it('does not subscribe a session that an api close removed during the provider read', async () => {
    const h = harness(ROOT);
    const mgr = h.mgr as unknown as {
      db: { query: { cliProviders: { findFirst: () => Promise<unknown> } } };
      sessions: Map<string, unknown>;
      subscriber: { subscribe: Mock };
    };
    mgr.db.query.cliProviders.findFirst = async () => {
      const [sessionId] = [...mgr.sessions.keys()];
      await h.sendRequest({ op: 'close', sessionId });
      return { enabled: true };
    };
    await expect(h.openRepo()).rejects.toThrow('the shell ended while it was opening');
    expect(mgr.subscriber.subscribe).not.toHaveBeenCalled();
  });

  it('answers a refused open with the provider-disabled close code', async () => {
    const h = harness(ROOT);
    await h.mgr.start();
    h.provider.enabled = false;
    vi.mocked(ensureShellContainer).mockImplementationOnce(async () => {
      throw new TerminalProviderDisabledError();
    });
    await h.sendRequest({
      op: 'open',
      correlationId: 'c-off',
      userId: 'user-1',
      cliProviderId: 'prov-1',
      scope: 'repo',
      repositoryId: 'repo-1',
    });
    const reply = h
      .published()
      .map((raw) => {
        try {
          return JSON.parse(raw) as Record<string, unknown>;
        } catch {
          return null;
        }
      })
      .find((m) => m?.ok === false);
    expect(reply).toEqual({
      ok: false,
      error: TERMINAL_PROVIDER_DISABLED_MESSAGE,
      closeCode: TERMINAL_CLOSE_CODES.PROVIDER_DISABLED,
    });
  });

  it('ignores incomplete provider revocation requests', async () => {
    const h = harness(ROOT);
    await h.openRepo();
    await h.sendRequest({ op: 'close-provider', cliProviderId: 'prov-1' });
    await h.sendRequest({ op: 'close-provider', userId: 'user-1' });
    expect(h.attaches[0]!.destroyed).toBe(false);
  });
});

describe('checkout replacement shell closure', () => {
  it.each(['task', 'repo'] as const)(
    'closes the %s PTY, removes input routing and retains a structural exit',
    async (scope) => {
      const h = harness(ROOT);
      const opened = await (scope === 'task' ? h.openTask() : h.openRepo());
      expect(opened.ok).toBe(true);
      await h.mgr.closeRepository(scope === 'task' ? 'repo-1' : 'repo-1');
      expect(h.attaches[0]!.destroyed).toBe(true);
      const reason = JSON.stringify({ type: 'exit', reason: 'repository_rebuilt' });
      expect(h.published()).toContain(reason);
      expect(h.stored().some(([, value]) => value === reason)).toBe(true);
      const before = h.attaches[0]!.readableLength;
      if (opened.ok) await h.sendInput(opened.sessionId);
      expect(h.attaches[0]!.readableLength).toBe(before);
      h.attaches[0]!.emit('end');
      expect(h.published().filter((raw) => raw === JSON.stringify({ type: 'exit' }))).toHaveLength(
        0,
      );
    },
  );
});

it('drains a Terminal open started before cloning before stopping detached containers', async () => {
  const h = harness(ROOT);
  let entered!: () => void;
  const arrived = new Promise<void>((resolve) => {
    entered = resolve;
  });
  let resume!: () => void;
  const gate = new Promise<void>((resolve) => {
    resume = resolve;
  });
  vi.mocked(ensureShellContainer).mockImplementationOnce(async () => {
    entered();
    await gate;
    return { containerName: 'haive-shell-late', shell: 'bash' } as never;
  });
  const opening = h.openRepo();
  const refused = expect(opening).rejects.toMatchObject({ code: 'checkout_unavailable' });
  await arrived;
  const stop = vi.fn(async () => {
    await h.mgr.closeRepository('repo-1');
  });
  const suspension = interactiveCheckouts.suspend('repo-1', stop);
  expect(stop).not.toHaveBeenCalled();
  resume();
  await refused;
  (await suspension)();
  const { redis } = h.mgr as unknown as { redis: { hset: Mock } };
  expect(redis.hset).toHaveBeenCalledWith(
    expect.any(String),
    expect.objectContaining({ containerName: 'haive-shell-late' }),
  );
  expect(stop).toHaveBeenCalledOnce();
  expect(h.attaches).toHaveLength(0);
});

describe('a repository that is not ready', () => {
  beforeEach(() => {
    repoRow.status = 'cloning';
    vi.mocked(ensureShellContainer).mockClear();
    return () => {
      repoRow.status = 'ready';
    };
  });

  it.each(['openRepo', 'openTask'] as const)(
    'refuses %s before any shell container starts',
    async (open) => {
      const h = harness(ROOT);
      await expect(h[open]()).rejects.toMatchObject({ code: 'checkout_unavailable' });
      expect(ensureShellContainer).not.toHaveBeenCalled();
      expect(h.attaches).toHaveLength(0);
    },
  );
});

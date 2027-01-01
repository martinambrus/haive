import { schema, type Database } from '@haive/database';
import { createFakeDb } from '@haive/database/testing';
import { describe, expect, it } from 'vitest';
import type Docker from 'dockerode';
import type { Redis } from 'ioredis';
import { TERMINAL_SESSION_PREFIX } from '@haive/shared';
import {
  TerminalSessionReaper,
  reapAllSessionsForTask,
} from '../src/sandbox/terminal-session-reaper.js';

interface FakeRecord {
  refcount: string;
  lastSeenAt: string;
  containerName: string;
  startedAt?: string;
  shell?: string;
}

function fakeRedis(seed: Map<string, FakeRecord>): {
  redis: Redis;
  scans: number;
  deletes: string[];
} {
  let scans = 0;
  const deletes: string[] = [];
  const redis = {
    scan: async (cursor: string, _match: 'MATCH', _pattern: string) => {
      scans += 1;
      if (cursor !== '0') return ['0', []] as [string, string[]];
      return ['0', Array.from(seed.keys())] as [string, string[]];
    },
    hgetall: async (key: string) => {
      const rec = seed.get(key);
      if (!rec) return {};
      return { ...rec } as Record<string, string>;
    },
    del: async (key: string) => {
      deletes.push(key);
      seed.delete(key);
      return 1;
    },
  } as unknown as Redis;
  return { redis, scans, deletes };
}

function fakeDocker(taskId = 't1', failures: Error[] = []): { docker: Docker; removed: string[] } {
  const removed: string[] = [];
  const docker = {
    getContainer: (name: string) => ({
      inspect: async () => ({
        Id: 'id-' + name,
        Config: {
          Labels: {
            'haive.task.id': taskId,
            'haive.user.id': name.endsWith('idle') ? 'u2' : 'u1',
            'haive.provider.id': name.endsWith('idle') ? 'p2' : 'p1',
          },
        },
      }),
      remove: async (_opts?: unknown) => {
        if (failures.length) throw failures.shift();
        removed.push(name);
        return undefined;
      },
    }),
  } as unknown as Docker;
  return { docker, removed };
}

describe('TerminalSessionReaper.sweep', () => {
  it('keeps sessions with refcount > 0 alive', async () => {
    const seed = new Map<string, FakeRecord>([
      [
        `${TERMINAL_SESSION_PREFIX}u1:t1:p1`,
        {
          refcount: '2',
          lastSeenAt: String(Date.now() - 5_000_000),
          containerName: 'haive-shell-aa-bb-cc',
        },
      ],
    ]);
    const { redis } = fakeRedis(seed);
    const { docker, removed } = fakeDocker();
    const reaper = new TerminalSessionReaper({ redis, docker, graceMs: 1000 });
    const result = await reaper.sweep();
    expect(result.scanned).toBe(1);
    expect(result.reaped).toBe(0);
    expect(removed).toEqual([]);
  });

  it('keeps idle sessions within the grace window alive', async () => {
    const seed = new Map<string, FakeRecord>([
      [
        `${TERMINAL_SESSION_PREFIX}u1:t1:p1`,
        {
          refcount: '0',
          lastSeenAt: String(Date.now() - 1_000),
          containerName: 'haive-shell-recent',
        },
      ],
    ]);
    const { redis } = fakeRedis(seed);
    const { docker, removed } = fakeDocker();
    const reaper = new TerminalSessionReaper({ redis, docker, graceMs: 60_000 });
    const result = await reaper.sweep();
    expect(result.reaped).toBe(0);
    expect(removed).toEqual([]);
  });

  it('reaps idle sessions past the grace window and removes the container', async () => {
    const containerName = 'haive-shell-stale-1';
    const seed = new Map<string, FakeRecord>([
      [
        `${TERMINAL_SESSION_PREFIX}u1:t1:p1`,
        {
          refcount: '0',
          lastSeenAt: String(Date.now() - 5_000_000),
          containerName,
        },
      ],
    ]);
    const { redis, deletes } = fakeRedis(seed);
    const { docker, removed } = fakeDocker();
    const reaper = new TerminalSessionReaper({ redis, docker, graceMs: 1000 });
    const result = await reaper.sweep();
    expect(result.reaped).toBe(1);
    expect(removed).toEqual(['id-' + containerName]);
    expect(deletes).toEqual([`${TERMINAL_SESSION_PREFIX}u1:t1:p1`]);
  });

  it.each([
    ['404', Object.assign(new Error('missing'), { statusCode: 404 })],
    ['no such container', new Error('No such container: shell')],
  ] as const)('retries a failed removal until Docker confirms absence (%s)', async (_, gone) => {
    const key = `${TERMINAL_SESSION_PREFIX}u1:t1:p1`;
    const { redis, deletes } = fakeRedis(
      new Map([[key, { refcount: '0', lastSeenAt: '0', containerName: 'shell' }]]),
    );
    const failures = [new Error('daemon unavailable'), gone];
    const { docker } = fakeDocker('t1', failures);
    const reaper = new TerminalSessionReaper({ redis, docker });
    expect(await reaper.sweep()).toEqual({ scanned: 1, reaped: 0 });
    expect(deletes).toEqual([]);
    expect(await reaper.sweep()).toEqual({ scanned: 1, reaped: 1 });
    expect(failures).toEqual([]);
    expect(deletes).toEqual([key]);
  });

  it('drops registry entries with no containerName', async () => {
    const seed = new Map<string, FakeRecord>([
      [
        `${TERMINAL_SESSION_PREFIX}u1:t1:p1`,
        {
          refcount: '0',
          lastSeenAt: String(Date.now() - 5_000_000),
          containerName: '',
        },
      ],
    ]);
    const { redis } = fakeRedis(seed);
    const { docker, removed } = fakeDocker();
    const reaper = new TerminalSessionReaper({ redis, docker, graceMs: 1000 });
    const result = await reaper.sweep();
    expect(result.reaped).toBe(1);
    expect(removed).toEqual([]);
  });
});

describe('reapAllSessionsForTask', () => {
  it('reaps every session matching :{taskId}: regardless of refcount', async () => {
    const taskId = '00000000-0000-4000-8000-000000000009';
    const seed = new Map<string, FakeRecord>([
      [
        `${TERMINAL_SESSION_PREFIX}u1:${taskId}:p1`,
        {
          refcount: '5',
          lastSeenAt: String(Date.now()),
          containerName: 'haive-shell-attached',
        },
      ],
      [
        `${TERMINAL_SESSION_PREFIX}u2:${taskId}:p2`,
        {
          refcount: '0',
          lastSeenAt: String(Date.now()),
          containerName: 'haive-shell-idle',
        },
      ],
    ]);
    const { redis, deletes } = fakeRedis(seed);
    const { docker, removed } = fakeDocker(taskId);
    const fake = createFakeDb({ tasks: schema.tasks });
    fake.insert(schema.tasks, { id: taskId, status: 'failed' });
    const killed = await reapAllSessionsForTask(
      redis,
      docker,
      taskId,
      fake.db as unknown as Database,
    );
    expect(killed).toBe(2);
    expect(removed.sort()).toEqual(['id-haive-shell-attached', 'id-haive-shell-idle']);
    expect(deletes).toHaveLength(2);
  });

  it('returns zero when no sessions exist for the task', async () => {
    const seed = new Map<string, FakeRecord>();
    const { redis } = fakeRedis(seed);
    const { docker, removed } = fakeDocker();
    const killed = await reapAllSessionsForTask(
      redis,
      docker,
      'task-none',
      createFakeDb({ tasks: schema.tasks }).db as unknown as Database,
    );
    expect(killed).toBe(0);
    expect(removed).toEqual([]);
  });
});

it.each(['idle', 'task end'])(
  'leaves a replacement owned by a colliding task alone at %s',
  async (when) => {
    const taskId = '00000000-0000-4000-8000-000000000009';
    const other = '00000000-0000-4000-8000-000000000010';
    const { redis } = fakeRedis(
      new Map([
        [
          `${TERMINAL_SESSION_PREFIX}u1:${taskId}:p1`,
          { refcount: '0', lastSeenAt: '0', containerName: 'haive-shell-00000000-p1-u1' },
        ],
      ]),
    );
    const { docker, removed } = fakeDocker(other);
    if (when === 'idle') await new TerminalSessionReaper({ redis, docker }).sweep();
    else {
      const fake = createFakeDb({ tasks: schema.tasks });
      fake.insert(schema.tasks, { id: taskId, status: 'failed' });
      await reapAllSessionsForTask(redis, docker, taskId, fake.db as unknown as Database);
    }
    expect(removed).toEqual([]);
  },
);

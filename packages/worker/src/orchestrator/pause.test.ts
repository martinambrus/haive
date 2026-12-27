import { afterEach, describe, expect, it, vi } from 'vitest';
import { schema, type Database } from '@haive/database';
import { DrizzleQueryError } from 'drizzle-orm/errors';

const budgetLog = vi.hoisted(() => ({ warn: vi.fn() }));
vi.mock('@haive/shared', async (original) => ({
  ...(await original<object>()),
  logger: { child: () => budgetLog },
}));
import { ReplyError } from 'ioredis';
import { ConfigUnavailableError, configService } from '@haive/shared';
import { pauseParkMessage, resolvePause } from './pause.js';

/** A db whose task-row read answers `row`, or throws when `row` is an Error. */
function fakeDb(
  row:
    | {
        pausedAt: Date | null;
        status?: string;
        budgetParkedAt?: Date | null;
        budgetTokenLimit?: number;
      }
    | Error,
  budgetError?: Error,
): Database {
  return {
    select: () => ({
      from: (table: unknown) => {
        if (table === schema.cliInvocations) throw budgetError;
        return {
          where: () => ({
            limit: async () => {
              if (row instanceof Error) throw row;
              return [row];
            },
          }),
        };
      },
    }),
  } as unknown as Database;
}

afterEach(() => {
  vi.restoreAllMocks();
  budgetLog.warn.mockClear();
});

describe('resolvePause', () => {
  it('answers global when the switch is on', async () => {
    vi.spyOn(configService, 'getBoolean').mockResolvedValue(true);
    expect(await resolvePause(fakeDb({ pausedAt: null }), 't')).toBe('global');
  });

  it('answers task for a paused row and null for a live one', async () => {
    vi.spyOn(configService, 'getBoolean').mockResolvedValue(false);
    expect(await resolvePause(fakeDb({ pausedAt: new Date() }), 't')).toBe('task');
    expect(await resolvePause(fakeDb({ pausedAt: null }), 't')).toBeNull();
  });

  it('holds as unreadable when the config store is unavailable', async () => {
    vi.spyOn(configService, 'getBoolean').mockRejectedValue(
      new ConfigUnavailableError('getBoolean'),
    );
    expect(await resolvePause(fakeDb({ pausedAt: null }), 't')).toBe('unreadable');
  });

  it('holds as unreadable when Redis refuses the global read', async () => {
    vi.spyOn(configService, 'getBoolean').mockRejectedValue(new ReplyError('NOAUTH'));
    expect(await resolvePause(fakeDb({ pausedAt: null }), 't')).toBe('unreadable');
  });

  it('keeps going to the task row on any other global read error', async () => {
    vi.spyOn(configService, 'getBoolean').mockRejectedValue(new Error('not initialized'));
    expect(await resolvePause(fakeDb({ pausedAt: null }), 't')).toBeNull();
    expect(await resolvePause(fakeDb({ pausedAt: new Date() }), 't')).toBe('task');
  });

  it('holds as unreadable when the task row cannot be read', async () => {
    vi.spyOn(configService, 'getBoolean').mockResolvedValue(false);
    expect(await resolvePause(fakeDb(new Error('db down')), 't')).toBe('unreadable');
  });
});

describe('pauseParkMessage', () => {
  it.each(['task', 'global'] as const)(
    'never tells the reader to resume in the %s scope, since the plan chat and plan merge print it to a viewer who may be locked out',
    (scope) => {
      expect(pauseParkMessage(scope)).not.toMatch(/\bresume\b/i);
    },
  );

  it.each(['task', 'global'] as const)('still says the step is paused in the %s scope', (scope) => {
    expect(pauseParkMessage(scope)).toMatch(/^Paused/);
  });

  it('does not claim a pause or promise a resume when the pause state is unreadable', () => {
    const text = pauseParkMessage('unreadable');
    expect(text).not.toMatch(/^Paused/);
    expect(text).not.toMatch(/\bresume\b/i);
  });
});

it('holds a budget latch independently of manual pause', async () => {
  vi.spyOn(configService, 'getBoolean').mockResolvedValue(false);
  expect(
    await resolvePause(
      fakeDb({ pausedAt: null, status: 'running', budgetParkedAt: new Date() }),
      't',
    ),
  ).toBe('budget');
});

it.each([
  [new Error('usage unavailable'), 'usage unavailable'],
  [
    new DrizzleQueryError('select $1', ['private-bound-value'], new Error('private-bound-value')),
    'Database operation failed',
  ],
])('holds and names a task budget evaluation failure safely (%s)', async (error, message) => {
  vi.spyOn(configService, 'getBoolean').mockResolvedValue(false);
  const scope = await resolvePause(
    fakeDb({ pausedAt: null, status: 'running', budgetTokenLimit: 10 }, error),
    't',
  );
  expect(scope).toBe('budget_unreadable');
  expect(pauseParkMessage(scope!)).toBe('Waiting: the task budget could not be evaluated');
  expect(budgetLog.warn).toHaveBeenCalledWith(
    { taskId: 't', error: message },
    'task budget evaluation failed; holding',
  );
  expect(JSON.stringify(budgetLog.warn.mock.calls)).not.toContain('private-bound-value');
});

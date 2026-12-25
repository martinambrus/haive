import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

type Store = { mode: 'internal' | 'external'; connectionString: string | null };

const h = vi.hoisted(() => ({
  ensure: vi.fn<(conn: { store: string }, opts?: unknown) => Promise<unknown>>(),
  settings: { mode: 'internal', connectionString: null } as Store & {
    embeddingDimensions?: number;
  },
  connectOpts: [] as unknown[],
  connectDelayMs: 0,
  ends: [] as unknown[],
  closes: 0,
  onEnd: undefined as (() => void) | undefined,
  backfill: vi.fn<(step: unknown) => Promise<boolean>>(),
  freshDims: null as string | null,
  freshMode: 'internal' as string | null,
  modeSeq: [] as string[],
  freshConnection: null as string | null,
}));

vi.mock('../src/global-kb/connection.js', () => ({
  resolveGlobalKbSettings: async () => ({ ...h.settings }),
  resolveGlobalKbConnection: async (settings: Store, _db: unknown, opts: unknown) => {
    h.connectOpts.push(opts);
    if (h.connectDelayMs > 0) await new Promise((resolve) => setTimeout(resolve, h.connectDelayMs));
    return {
      store: settings.connectionString ?? settings.mode,
      pg: Object.assign(() => Promise.resolve([]), {
        end: async (endOpts: unknown) => {
          h.ends.push(endOpts);
          h.onEnd?.();
        },
      }),
      embeddingDimensions: 8,
      close: async () => {
        h.closes += 1;
      },
    };
  },
}));
vi.mock('../src/global-kb/ensure-schema.js', () => ({
  ensureGlobalKbSchema: async (...args: [{ store: string }, unknown?]) =>
    (await h.ensure(...args)) ?? { usedPgvector: true, identifierBackfillDone: true },
  backfillGlobalIdentifierTsv: h.backfill,
}));
vi.mock('../src/config/config.service.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/config/config.service.js')>()),
  configService: {
    getFresh: async (key: string) =>
      key.endsWith(':mode')
        ? h.modeSeq.length > 0
          ? h.modeSeq.shift()!
          : h.freshMode
        : h.freshDims,
  },
}));
vi.mock('../src/config/secrets.service.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/config/secrets.service.js')>()),
  secretsService: {
    getOptional: async () =>
      h.freshConnection ? { state: 'stored', value: h.freshConnection } : { state: 'absent' },
  },
}));
vi.mock('../src/global-kb/schema.js', () => ({ createGlobalKbDb: () => ({}) }));

/** A fresh module each time: the ensure is remembered per process, i.e. per module instance. */
async function load() {
  vi.resetModules();
  return (await import('../src/global-kb/client.js')).withGlobalKb;
}

const haiveDb = {} as Parameters<Awaited<ReturnType<typeof load>>>[0];

// The first import transforms the module graph (over 5 s at host load 16); every later load reuses it.
beforeAll(async () => {
  await load();
}, 60_000);

beforeEach(() => {
  vi.useFakeTimers();
  h.ensure.mockReset();
  h.backfill.mockReset();
  h.freshMode = 'internal';
  h.modeSeq = [];
  h.freshConnection = null;
  h.settings = { mode: 'internal', connectionString: null };
  h.connectOpts = [];
  h.connectDelayMs = 0;
  h.ends = [];
  h.closes = 0;
  h.onEnd = undefined;
});

afterEach(() => vi.useRealTimers());

describe('withGlobalKb', () => {
  it('hands the ensure a width read fresh from Redis when it asks, not the cached settings', async () => {
    const asked: number[] = [];
    h.ensure.mockImplementation(async (_conn, opts) => {
      h.freshDims = '16';
      asked.push(await (opts as { resolveDims: () => Promise<number> }).resolveDims());
    });
    h.settings = { ...h.settings, embeddingDimensions: 8 };
    h.freshDims = '8';
    const withGlobalKb = await load();

    await withGlobalKb(haiveDb, async () => {});
    expect(asked).toEqual([16]);
  });

  it("keeps the opened store's width when the configured store has changed since", async () => {
    const asked: number[] = [];
    h.ensure.mockImplementation(async (_conn, opts) => {
      h.freshMode = 'external';
      h.freshConnection = 'postgres://kb.example/b';
      h.freshDims = '16';
      asked.push(await (opts as { resolveDims: () => Promise<number> }).resolveDims());
    });
    h.settings = { ...h.settings, embeddingDimensions: 8 };
    const withGlobalKb = await load();

    await withGlobalKb(haiveDb, async () => {});
    expect(asked).toEqual([8]);
  });

  it('keeps the opened width when the store switches while the width is read', async () => {
    const asked: number[] = [];
    h.ensure.mockImplementation(async (_conn, opts) => {
      h.modeSeq = ['internal', 'external'];
      h.freshConnection = 'postgres://kb.example/b';
      h.freshDims = '16';
      asked.push(await (opts as { resolveDims: () => Promise<number> }).resolveDims());
    });
    h.settings = { ...h.settings, embeddingDimensions: 8 };
    const withGlobalKb = await load();

    await withGlobalKb(haiveDb, async () => {});
    expect(asked).toEqual([8]);
  });

  it('falls back to the settings width when Redis holds none', async () => {
    const asked: number[] = [];
    h.ensure.mockImplementation(async (_conn, opts) => {
      asked.push(await (opts as { resolveDims: () => Promise<number> }).resolveDims());
    });
    h.settings = { ...h.settings, embeddingDimensions: 8 };
    h.freshDims = null;
    const withGlobalKb = await load();

    await withGlobalKb(haiveDb, async () => {});
    expect(asked).toEqual([8]);
  });

  it('runs one schema ensure for concurrent first calls, and none after', async () => {
    let finish!: () => void;
    h.ensure.mockImplementation(() => new Promise<void>((resolve) => (finish = resolve)));
    const withGlobalKb = await load();
    const ran: string[] = [];

    const first = withGlobalKb(haiveDb, async () => void ran.push('first'));
    const second = withGlobalKb(haiveDb, async () => void ran.push('second'));
    await vi.waitFor(() => expect(h.ensure).toHaveBeenCalled());
    await vi.advanceTimersByTimeAsync(0);
    expect(h.ensure).toHaveBeenCalledTimes(1);
    expect(ran).toEqual([]);

    finish();
    await Promise.all([first, second]);
    await withGlobalKb(haiveDb, async () => void ran.push('later'));
    expect(ran.sort()).toEqual(['first', 'later', 'second']);
    expect(h.ensure).toHaveBeenCalledTimes(1);
  });

  it('tries a failed ensure again on the next call', async () => {
    h.ensure.mockRejectedValueOnce(new Error('ensure failed')).mockResolvedValueOnce(undefined);
    const withGlobalKb = await load();

    await expect(withGlobalKb(haiveDb, async () => undefined)).rejects.toThrow('ensure failed');
    await withGlobalKb(haiveDb, async () => undefined);
    expect(h.ensure).toHaveBeenCalledTimes(2);
  });

  it("ensures a store switched to while another store's ensure is in flight", async () => {
    const finish: Record<string, () => void> = {};
    h.ensure.mockImplementation(
      (conn) => new Promise<void>((resolve) => (finish[conn.store] = resolve)),
    );
    const withGlobalKb = await load();
    const ran: string[] = [];

    const internal = withGlobalKb(haiveDb, async () => void ran.push('internal'));
    await vi.waitFor(() => expect(finish.internal).toBeDefined());
    h.settings = { mode: 'external', connectionString: 'postgres://kb.example/one' };
    const external = withGlobalKb(haiveDb, async () => void ran.push('external'));
    finish.internal!();
    await internal;
    await vi.advanceTimersByTimeAsync(0);

    expect(ran).toEqual(['internal']);
    expect(h.ensure.mock.calls.map(([conn]) => conn.store)).toEqual([
      'internal',
      'postgres://kb.example/one',
    ]);
    finish['postgres://kb.example/one']!();
    await external;
    expect(ran).toEqual(['internal', 'external']);
  });

  it('ensures a store switched to after the first one was ensured, once', async () => {
    h.ensure.mockResolvedValue(undefined);
    const withGlobalKb = await load();

    await withGlobalKb(haiveDb, async () => undefined);
    h.settings = { mode: 'external', connectionString: 'postgres://kb.example/one' };
    await withGlobalKb(haiveDb, async () => undefined);
    await withGlobalKb(haiveDb, async () => undefined);
    h.settings = { mode: 'internal', connectionString: null };
    await withGlobalKb(haiveDb, async () => undefined);

    expect(h.ensure.mock.calls.map(([conn]) => conn.store)).toEqual([
      'internal',
      'postgres://kb.example/one',
    ]);
  });
});

describe('the owed identifier backfill', () => {
  const loadClient = async () => {
    vi.resetModules();
    return import('../src/global-kb/client.js');
  };
  const storeA = { mode: 'external' as const, connectionString: 'postgres://kb.example/a' };

  it("is retried for the store whose ensure left it unfinished, even after another store's ensure finished", async () => {
    h.ensure.mockImplementation(async (conn) => ({
      usedPgvector: true,
      identifierBackfillDone: conn.store !== storeA.connectionString,
    }));
    h.backfill.mockResolvedValue(true);
    const client = await loadClient();

    h.settings = storeA;
    await client.withGlobalKb(haiveDb, async () => undefined);
    h.settings = { mode: 'internal', connectionString: null };
    await client.withGlobalKb(haiveDb, async () => undefined);
    await client.retryOwedGlobalIdentifierBackfill(haiveDb);
    expect(h.backfill).not.toHaveBeenCalled();

    h.settings = storeA;
    await client.retryOwedGlobalIdentifierBackfill(haiveDb);
    await client.retryOwedGlobalIdentifierBackfill(haiveDb);
    expect(h.backfill).toHaveBeenCalledTimes(1);
  });

  it('stays owed while the retry does not finish', async () => {
    h.ensure.mockResolvedValue({ usedPgvector: true, identifierBackfillDone: false });
    h.backfill.mockResolvedValue(false);
    const client = await loadClient();

    await client.withGlobalKb(haiveDb, async () => undefined);
    await client.retryOwedGlobalIdentifierBackfill(haiveDb);
    await client.retryOwedGlobalIdentifierBackfill(haiveDb);
    expect(h.backfill).toHaveBeenCalledTimes(2);
  });
});

describe('withGlobalKb with limits for one call', () => {
  it('leaves the connection its own limits when none are asked for', async () => {
    h.ensure.mockResolvedValue(undefined);
    const withGlobalKb = await load();
    await withGlobalKb(haiveDb, async () => undefined);
    // The sync job and the api embed and wait on locks inside this call: a bound that was the
    // default would turn their waits into failures.
    expect(h.connectOpts).toEqual([
      { connectTimeoutSeconds: undefined, deadlineMs: undefined, signal: undefined },
    ]);
    expect(h.ends).toEqual([]);
  });

  it('hands the connect timeout to the connection, and skips the type fetch once there is a deadline', async () => {
    h.ensure.mockResolvedValue(undefined);
    const withGlobalKb = await load();
    await withGlobalKb(haiveDb, async () => undefined, { connectTimeoutSeconds: 3 });
    await withGlobalKb(haiveDb, async () => undefined, {
      connectTimeoutSeconds: 3,
      deadlineMs: 5000,
    });
    expect(h.connectOpts).toEqual([
      { connectTimeoutSeconds: 3, deadlineMs: undefined, signal: undefined },
      {
        connectTimeoutSeconds: 3,
        fetchTypes: false,
        deadlineMs: 5000,
        signal: expect.any(AbortSignal),
      },
    ]);
  });

  it('opens the store from the settings a caller already read, without reading them again', async () => {
    h.ensure.mockResolvedValue(undefined);
    const withGlobalKb = await load();
    const read = { mode: 'external', connectionString: 'postgres://read-before' } as never;

    const seen = await withGlobalKb(
      haiveDb,
      async ({ conn, settings }) => ({
        store: (conn as unknown as { store: string }).store,
        settings,
      }),
      { settings: read },
    );

    expect(seen).toEqual({ store: 'postgres://read-before', settings: read });
  });

  it('returns what fn returns, closes once and never destroys the pool when fn finishes first', async () => {
    h.ensure.mockResolvedValue(undefined);
    const withGlobalKb = await load();
    await expect(withGlobalKb(haiveDb, async () => 'done', { deadlineMs: 5000 })).resolves.toBe(
      'done',
    );
    expect(h.closes).toBe(1);
    expect(h.ends).toEqual([]);
  });

  it('passes fn failures through unchanged inside the deadline', async () => {
    h.ensure.mockResolvedValue(undefined);
    const withGlobalKb = await load();
    await expect(
      withGlobalKb(
        haiveDb,
        async () => {
          throw new Error('query failed');
        },
        { deadlineMs: 5000 },
      ),
    ).rejects.toThrow('query failed');
    expect(h.ends).toEqual([]);
  });

  it('rejects at the deadline and destroys the pool at once, when the store goes silent', async () => {
    h.ensure.mockResolvedValue(undefined);
    const withGlobalKb = await load();
    let release!: (err: Error) => void;
    h.onEnd = () => release(new Error('connection destroyed'));
    const call = withGlobalKb(
      haiveDb,
      () => new Promise<never>((_, reject) => (release = reject)),
      { deadlineMs: 80 },
    );
    const outcome = expect(call).rejects.toMatchObject({
      code: 'GLOBAL_KB_DEADLINE',
      name: 'GlobalKbDeadlineError',
    });
    await vi.advanceTimersByTimeAsync(80);
    await outcome;
    expect(h.ends).toEqual([{ timeout: 0 }]);
    // fn settles because the pool was destroyed, and the connection is still closed after it.
    await vi.waitFor(() => expect(h.closes).toBe(1));
  });

  it('rejects at the deadline while the schema is still being ensured', async () => {
    h.ensure.mockImplementation(() => new Promise(() => {}));
    const withGlobalKb = await load();
    const outcome = expect(
      withGlobalKb(haiveDb, async () => 'never', { deadlineMs: 60 }),
    ).rejects.toMatchObject({ code: 'GLOBAL_KB_DEADLINE' });
    await vi.advanceTimersByTimeAsync(60);
    await outcome;
    expect(h.ends).toEqual([{ timeout: 0 }]);
  });

  it('destroys a connection that only opens after the deadline has passed', async () => {
    h.ensure.mockResolvedValue(undefined);
    h.connectDelayMs = 150;
    const withGlobalKb = await load();
    const ran = vi.fn();
    const outcome = expect(
      withGlobalKb(haiveDb, async () => ran(), { deadlineMs: 40 }),
    ).rejects.toMatchObject({ code: 'GLOBAL_KB_DEADLINE' });
    await vi.advanceTimersByTimeAsync(40);
    await outcome;
    expect(h.ends).toEqual([]);
    await vi.advanceTimersByTimeAsync(110);
    expect(h.ends).toEqual([{ timeout: 0 }]);
    expect(ran).not.toHaveBeenCalled();
  });
});

describe('the schema ensure of a call with a deadline', () => {
  it('does not fail an unbounded call when its own deadline destroys the pool mid-ensure', async () => {
    let destroyed!: (err: Error) => void;
    let started!: () => void;
    const ensureStarted = new Promise<void>((resolve) => (started = resolve));
    h.ensure
      .mockImplementationOnce(() => {
        started();
        return new Promise<void>((_, reject) => (destroyed = reject));
      })
      .mockResolvedValue(undefined);
    h.onEnd = () => destroyed(new Error('connection destroyed'));
    const withGlobalKb = await load();

    const bounded = withGlobalKb(haiveDb, async () => 'bounded', { deadlineMs: 60 });
    await ensureStarted;
    const unbounded = withGlobalKb(haiveDb, async () => 'unbounded');

    const outcome = expect(bounded).rejects.toMatchObject({ code: 'GLOBAL_KB_DEADLINE' });
    await vi.advanceTimersByTimeAsync(60);
    await outcome;
    await expect(unbounded).resolves.toBe('unbounded');
  });

  it('waits for the ensure another call started and runs none of its own', async () => {
    let finish!: () => void;
    h.ensure.mockImplementation(() => new Promise<void>((resolve) => (finish = resolve)));
    const withGlobalKb = await load();
    const ran: string[] = [];

    const unbounded = withGlobalKb(haiveDb, async () => void ran.push('unbounded'));
    await vi.waitFor(() => expect(h.ensure).toHaveBeenCalledTimes(1));
    const bounded = withGlobalKb(haiveDb, async () => void ran.push('bounded'), {
      deadlineMs: 5000,
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(ran).toEqual([]);

    finish();
    await Promise.all([unbounded, bounded]);
    expect(ran.sort()).toEqual(['bounded', 'unbounded']);
    expect(h.ensure).toHaveBeenCalledTimes(1);
  });

  it('records the ensure it ran itself once it succeeded, so later calls run none', async () => {
    h.ensure.mockResolvedValue(undefined);
    const withGlobalKb = await load();
    await withGlobalKb(haiveDb, async () => undefined, { deadlineMs: 5000 });
    await withGlobalKb(haiveDb, async () => undefined);
    await withGlobalKb(haiveDb, async () => undefined, { deadlineMs: 5000 });
    expect(h.ensure).toHaveBeenCalledTimes(1);
  });

  it('records nothing when its own ensure failed, so the next call ensures again', async () => {
    h.ensure.mockRejectedValueOnce(new Error('ensure failed')).mockResolvedValueOnce(undefined);
    const withGlobalKb = await load();
    await expect(
      withGlobalKb(haiveDb, async () => undefined, { deadlineMs: 5000 }),
    ).rejects.toThrow('ensure failed');
    await withGlobalKb(haiveDb, async () => undefined, { deadlineMs: 5000 });
    expect(h.ensure).toHaveBeenCalledTimes(2);
  });
});

describe('cancelling a background KB call', () => {
  it('destroys the pool, rejects immediately, clears its deadline and never caches a cancelled ensure', async () => {
    let finish!: () => void;
    h.ensure.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          finish = resolve;
        }),
    );
    const withGlobalKb = await load();
    const controller = new AbortController();
    const ran = vi.fn(async () => 'ran');
    const call = withGlobalKb(haiveDb, ran, { deadlineMs: 100, signal: controller.signal });
    const outcome = call.catch((err) => err);
    await vi.advanceTimersByTimeAsync(0);
    const reason = new Error('worker stopping');
    controller.abort(reason);
    await vi.advanceTimersByTimeAsync(0);
    expect(h.ends).toEqual([{ timeout: 0 }]);
    expect(await outcome).toBe(reason);
    expect(vi.getTimerCount()).toBe(0);
    finish();
    await vi.advanceTimersByTimeAsync(0);
    expect(ran).not.toHaveBeenCalled();
    await withGlobalKb(haiveDb, async () => {}, { deadlineMs: 100 });
    expect(h.ensure).toHaveBeenCalledTimes(2);
  });

  it('never ensures or runs work on a connection arriving after cancellation', async () => {
    h.connectDelayMs = 30;
    const withGlobalKb = await load();
    const controller = new AbortController();
    const ran = vi.fn();
    const call = withGlobalKb(haiveDb, async () => ran(), {
      deadlineMs: 100,
      signal: controller.signal,
    });
    const outcome = call.catch((err) => err);
    await vi.advanceTimersByTimeAsync(0);
    controller.abort(new Error('shutdown'));
    await vi.advanceTimersByTimeAsync(30);
    expect(h.ends).toEqual([{ timeout: 0 }]);
    expect(await outcome).toMatchObject({ message: 'shutdown' });
    expect(h.ensure).not.toHaveBeenCalled();
    expect(ran).not.toHaveBeenCalled();
    expect(h.closes).toBe(1);
    expect(vi.getTimerCount()).toBe(0);
  });
});

it('a timed-out waiter never runs after a shared ensure completes', async () => {
  let finish!: () => void;
  h.ensure.mockImplementationOnce(
    () =>
      new Promise<void>((resolve) => {
        finish = resolve;
      }),
  );
  const withGlobalKb = await load();
  const first = withGlobalKb(haiveDb, async () => 'shared');
  await vi.advanceTimersByTimeAsync(0);
  const ran = vi.fn(async () => 'bounded');
  const bounded = withGlobalKb(haiveDb, ran, { deadlineMs: 10 });
  const outcome = expect(bounded).rejects.toMatchObject({ code: 'GLOBAL_KB_DEADLINE' });
  await vi.advanceTimersByTimeAsync(10);
  await outcome;
  finish();
  expect(await first).toBe('shared');
  await vi.advanceTimersByTimeAsync(0);
  expect(ran).not.toHaveBeenCalled();
  expect(h.ensure).toHaveBeenCalledTimes(1);
});

describe('bounded call policy and bare probes', () => {
  it('pins defaults and permits an injected budget and owner signal', async () => {
    const { globalKbCallOptions, GLOBAL_KB_CALL_DEADLINE_MS, GLOBAL_KB_CONNECT_TIMEOUT_SECONDS } =
      await import('../src/global-kb/client.js');
    expect(GLOBAL_KB_CALL_DEADLINE_MS).toBe(60_000);
    expect(GLOBAL_KB_CONNECT_TIMEOUT_SECONDS).toBe(30);
    const signal = new AbortController().signal;
    expect(globalKbCallOptions({ deadlineMs: 12, signal })).toEqual({
      deadlineMs: 12,
      signal,
      connectTimeoutSeconds: 30,
    });
  });

  it('bounds a bare probe without ensuring or publishing the schema', async () => {
    const { withGlobalKbConnection } = await import('../src/global-kb/client.js');
    const result = expect(
      withGlobalKbConnection(haiveDb, async () => new Promise(() => {}), { deadlineMs: 12 }),
    ).rejects.toMatchObject({ code: 'GLOBAL_KB_DEADLINE' });
    await vi.advanceTimersByTimeAsync(12);
    await result;
    expect(h.ensure).not.toHaveBeenCalled();
    expect(h.ends).toEqual([{ timeout: 0 }]);
  });
});

it('clears schema readiness after a wrapped missing-database error', async () => {
  const withKb = await load();
  await withKb(haiveDb, async () => {});
  const error = new Error('wrapped', {
    cause: Object.assign(new Error('opaque'), { code: '3D000' }),
  });
  await expect(
    withKb(haiveDb, async () => {
      throw error;
    }),
  ).rejects.toBe(error);
  await withKb(haiveDb, async () => {});
  expect(h.ensure).toHaveBeenCalledTimes(2);
});

import { createHmac, randomBytes } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';

const SECRET = randomBytes(32).toString('hex');

const h = vi.hoisted(() => ({
  wait: vi.fn(async (): Promise<DdevControlResult> => ({ ok: true, output: 'ran' })),
  state: vi.fn(),
  expireWait: false,
  existingRestart: false,
  jobs: [] as unknown[],
  logged: [] as unknown[],
}));

vi.mock('../src/db.js', () => ({
  getDb: () => ({
    insert: () => ({
      values: async (row: unknown) => {
        h.logged.push(row);
      },
    }),
  }),
}));
vi.mock('../src/queues.js', () => ({
  getDdevControlQueue: () => ({
    add: async (name: string, payload: unknown, opts: JobsOptions) => {
      expect(opts).toMatchObject({ removeOnComplete: true, removeOnFail: true });
      h.jobs.push(payload);
      const queue = Object.assign(new EventEmitter(), {
        waitUntilReady: async () => {},
        toKey: (key: string) => key,
        backend: { isFinished: async () => [0] },
      });
      const duplicate = h.existingRestart && opts.deduplication?.id === 'restart-task-1';
      const job = new Job(
        queue as never,
        name,
        payload,
        opts,
        duplicate ? 'earlier' : (opts.jobId ?? '42'),
      );
      job.getState = h.state;
      if (!h.expireWait) job.waitUntilFinished = h.wait;
      return job;
    },
  }),
  getDdevControlQueueEvents: () =>
    Object.assign(new EventEmitter(), { waitUntilReady: async () => {} }),
}));
vi.mock('@haive/shared/global-kb', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@haive/shared/global-kb')>()),
  resolveTaskStackContext: async () => ({
    repositoryId: null,
    tooling: { ragMode: 'none' },
    envDetectData: null,
    confirmed: null,
  }),
  resolveGlobalKbEnabled: async () => false,
}));

import { EventEmitter } from 'node:events';
import { Job, type JobsOptions } from 'bullmq';
import type { AddressInfo } from 'node:net';
import { serve } from '@hono/node-server';
import { Hono } from 'hono';
import { configService, logger, type DdevControlResult } from '@haive/shared';
import { signTaskToken, type TaskTokenAudience } from '@haive/shared/task-token';
import { QUEUE_ADD_WAIT_MS } from '../src/lib/queue-bounded.js';
import { ragRoutes } from '../src/routes/rag.js';
import { ddevControlRoutes } from '../src/routes/ddev-control.js';
import { SANDBOX_BODY_LIMIT_BYTES } from '../src/middleware/sandbox-body-limit.js';
import { errorHandler } from '../src/middleware/error-handler.js';
import type { AppEnv } from '../src/context.js';

const app = new Hono<AppEnv>();
app.route('/rag', ragRoutes);
app.route('/ddev', ddevControlRoutes);
app.onError(errorHandler);

const DDEV_ACTIONS = ['status', 'logs', 'restart'] as const;

const taskToken = (aud: TaskTokenAudience, taskId = 'task-1', ttlSeconds?: number): string =>
  signTaskToken({ aud, taskId, ttlSeconds }, SECRET);

/** The audience-less two-part form from before v1, `<payload>.<hmac(raw secret, payload)>`. */
function legacyRagToken(taskId = 'task-1'): string {
  const exp = Math.floor(Date.now() / 1000) + 60;
  const payload = Buffer.from(JSON.stringify({ taskId, exp })).toString('base64url');
  return `${payload}.${createHmac('sha256', SECRET).update(payload).digest('base64url')}`;
}

async function post(
  path: string,
  token: string | null,
  body: string,
  headers: Record<string, string> = {},
): Promise<Response> {
  return app.request(path, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...headers,
    },
    body,
  });
}

/** `<payload>.<mac>`: a task token with its version part dropped. */
const withoutVersion = (token: string): string => token.split('.').slice(1).join('.');

/** The same token with its payload swapped for another task's and its MAC kept. */
function tamperedPayload(token: string, taskId: string): string {
  const [version, , mac] = token.split('.');
  const payload = Buffer.from(
    JSON.stringify({ aud: 'ddev', taskId, exp: 99_999_999_999 }),
  ).toString('base64url');
  return `${version}.${payload}.${mac}`;
}

/** A body of exactly `bytes` bytes that every route reads as JSON and ignores the padding of. */
function bodyOf(bytes: number): string {
  const frame = JSON.stringify({ query: 'q', service: 'web', pad: '' });
  return JSON.stringify({ query: 'q', service: 'web', pad: 'x'.repeat(bytes - frame.length) });
}

beforeEach(() => {
  vi.stubEnv('CONFIG_ENCRYPTION_KEY', SECRET);
  h.state.mockReset();
  h.expireWait = false;
  h.jobs = [];
  h.logged = [];
  vi.spyOn(configService, 'getBoolean').mockImplementation(
    async (_key, fallback = false) => fallback,
  );
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe('harness: the routes answer a plain request', () => {
  it.each(DDEV_ACTIONS)('POST /ddev/%s without a token answers 401', async (action) => {
    const res = await post(`/ddev/${action}`, null, '{}');

    expect(res.status).toBe(401);
    expect(h.jobs).toEqual([]);
  });

  it('POST /rag/search with a RAG task token and a small body answers 200', async () => {
    const res = await post('/rag/search', taskToken('rag'), '{"query":"q"}');

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ hits: [] });
  });
});

describe('controls: a RAG task token does not open /ddev', () => {
  it.each(DDEV_ACTIONS)('POST /ddev/%s answers 401 and enqueues nothing', async (action) => {
    const res = await post(`/ddev/${action}`, taskToken('rag'), '{}');

    expect(res.status).toBe(401);
    expect(h.jobs).toEqual([]);
  });
});

describe('controls: an oversize body is refused', () => {
  const oversize = (field: string) => JSON.stringify({ [field]: 'x'.repeat(70 * 1024) });

  it('POST /rag/search answers 413', async () => {
    const res = await post('/rag/search', taskToken('rag'), oversize('query'));

    expect(res.status).toBe(413);
  });

  it.each(DDEV_ACTIONS)('POST /ddev/%s answers 413 and enqueues nothing', async (action) => {
    const res = await post(`/ddev/${action}`, taskToken('rag'), oversize('service'));

    expect(res.status).toBe(413);
    expect(h.jobs).toEqual([]);
  });
});

describe('/rag/search', () => {
  it('serves a rag task token, and acts for the task it names', async () => {
    const res = await post('/rag/search', taskToken('rag', 'task-xyz'), '{"query":"q"}');

    expect(res.status).toBe(200);
    expect(h.logged).toEqual([expect.objectContaining({ taskId: 'task-xyz', query: 'q' })]);
  });

  it('refuses a ddev task token', async () => {
    const res = await post('/rag/search', taskToken('ddev'), '{"query":"q"}');

    expect(res.status).toBe(401);
    expect(h.logged).toEqual([]);
  });

  it.each([
    ['an expired rag token', () => taskToken('rag', 'task-1', -1)],
    ['the legacy two-part rag token', () => legacyRagToken()],
    [
      'a rag token signed with another secret',
      () => signTaskToken({ aud: 'rag', taskId: 't' }, 'x'),
    ],
    ['a rag token with another task swapped in', () => tamperedPayload(taskToken('rag'), 'task-2')],
    ['a rag token with its version dropped', () => withoutVersion(taskToken('rag'))],
    ['a ddev token with its version dropped', () => withoutVersion(taskToken('ddev'))],
    ['a rag token with a fourth part', () => `${taskToken('rag')}.extra`],
    ['a malformed token', () => 'v1.not.a-token'],
  ])('refuses %s', async (_name, mint) => {
    const res = await post('/rag/search', mint(), '{"query":"q"}');

    expect(res.status).toBe(401);
    expect(h.logged).toEqual([]);
  });

  it.each([
    ['no Authorization header', {}],
    ['an empty Bearer token', { authorization: 'Bearer ' }],
    ['another scheme', { authorization: `Basic ${taskToken('rag')}` }],
    ['no scheme', { authorization: taskToken('rag') }],
  ])('refuses %s', async (_name, headers) => {
    const res = await post('/rag/search', null, '{"query":"q"}', headers);

    expect(res.status).toBe(401);
  });
});

describe('/ddev', () => {
  // Let the installed BullMQ produce the timeout rejection without a Redis server.
  async function expireWait(action: 'restart' | 'status', state: string) {
    h.expireWait = true;
    if (state === 'unreadable') h.state.mockRejectedValueOnce(new Error('state unavailable'));
    else if (state === 'hung') h.state.mockReturnValueOnce(new Promise<never>(() => {}));
    else h.state.mockResolvedValueOnce(state);
    const wait = vi.spyOn(Job.prototype, 'waitUntilFinished');
    const ttl = action === 'restart' ? 240_000 : 60_000;
    vi.useFakeTimers();
    try {
      const response = post(`/ddev/${action}`, taskToken('ddev'), '{}');
      await vi.advanceTimersByTimeAsync(ttl);
      expect(wait).toHaveBeenCalledWith(expect.anything(), ttl);
      await vi.advanceTimersByTimeAsync(QUEUE_ADD_WAIT_MS);
      return await response;
    } finally {
      vi.useRealTimers();
    }
  }

  it.each(['active', 'waiting', 'delayed'])(
    'reports a pending restart after the BullMQ wait expires (%s)',
    async (state) => {
      const res = await expireWait('restart', state);
      expect(res.status).toBe(202);
      expect(await res.json()).toMatchObject({
        pending: true,
        output: expect.stringMatching(state === 'active' ? /still running/i : /queued/i),
      });
    },
  );

  it('answers immediately when BullMQ keeps an already queued or active restart', async () => {
    h.existingRestart = true;
    try {
      const waits = h.wait.mock.calls.length;
      const res = await post('/ddev/restart', taskToken('ddev'), '{}');
      expect(await res.json()).toMatchObject({
        ok: false,
        error: expect.stringMatching(/already restarting/i),
      });
      expect(h.wait).toHaveBeenCalledTimes(waits);
    } finally {
      h.existingRestart = false;
    }
  });

  it('relays a completed command result with ok false unchanged', async () => {
    h.wait.mockResolvedValueOnce({ ok: false, output: 'restart refused' });
    const res = await post('/ddev/restart', taskToken('ddev'), '{}');
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: false, output: 'restart refused' });
  });

  it.each(['unknown', 'completed', 'failed', 'unreadable', 'hung'])(
    'reports an unknown outcome after the BullMQ wait expires (%s)',
    async (state) => {
      const res = await expireWait('restart', state);
      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({
        ok: false,
        error: expect.stringMatching(/outcome unknown.*check ddev_status/i),
      });
    },
  );

  it('returns the failure reason even when removeOnFail has removed the restart job', async () => {
    const reason = 'job stalled more than allowable limit';
    h.wait.mockRejectedValueOnce(new Error(reason));
    h.state.mockResolvedValueOnce('unknown');
    const res = await post('/ddev/restart', taskToken('ddev'), '{}');
    expect(res.status).toBe(500);
    expect(await res.json()).toMatchObject({ error: reason });
    expect(h.state).not.toHaveBeenCalled();
  });

  it.each(['job', 'result'])(
    'logs a failed restart %s without credentials or repository paths',
    async (mode) => {
      const secret = randomBytes(16).toString('hex');
      const message = 'private restart stderr in /private/repo\npassword=' + secret;
      const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});
      try {
        if (mode === 'job') h.wait.mockRejectedValueOnce(new Error(message));
        else h.wait.mockResolvedValueOnce({ ok: false, output: message });
        await post('/ddev/restart', taskToken('ddev'), '{}');
        expect(warn).toHaveBeenCalledWith(
          expect.objectContaining({ taskId: 'task-1' }),
          expect.stringMatching(/restart/i),
        );
        const logged = JSON.stringify(warn.mock.calls);
        expect(logged).not.toContain(secret);
        expect(logged).not.toContain('/private/');
        expect(logged).not.toContain('private restart stderr');
      } finally {
        warn.mockRestore();
      }
    },
  );

  it.each([
    ['file:///host-fs/project', '[path]'],
    ['open:/host-fs/project', 'open: [path]'],
    ['x/host-fs/project', 'x[path]'],
    ['\x1b[31m/host-fs/project\x1b[0m', '[path]'],
  ])('T986S-7 scrubs %s in both failure fields', async (raw, expected) => {
    vi.stubEnv('HOST_REPO_ROOT', '/host-fs');
    h.wait.mockResolvedValueOnce({ ok: false, error: raw, output: raw });
    const res = await post('/ddev/status', taskToken('ddev'), '{}');
    expect(await res.json()).toEqual({ ok: false, error: expected, output: expected });
  });

  it.each([...DDEV_ACTIONS, 'rejected restart'])(
    'T986S-4 retains container and URL paths while hiding server roots in a %s failure',
    async (action) => {
      vi.stubEnv('REPO_STORAGE_ROOT', '/custom/storage');
      vi.stubEnv('HOST_REPO_ROOT', '/custom/host');
      const detail =
        'open /var/www/html/index.php /etc/nginx/site.conf /mnt/ddev_config/app GET "/x" https://example.invalid/x';
      const text = detail + ' in /custom/storage/u/r and /custom/host/project';
      const expected = detail + ' in [path] and [path]';
      const rejected = action === 'rejected restart';
      if (rejected) h.wait.mockRejectedValueOnce(new Error(text));
      else {
        const failure = { ok: false, error: text, output: text };
        h.wait.mockResolvedValueOnce(failure);
      }
      const res = await post(`/ddev/${rejected ? 'restart' : action}`, taskToken('ddev'), '{}');
      expect(res.status).toBe(rejected ? 500 : 200);
      expect(await res.json()).toMatchObject(
        rejected ? { error: expected } : { ok: false, error: expected, output: expected },
      );
    },
  );

  it.each(DDEV_ACTIONS)('T986-33 scrubs both fields of a finished %s failure', async (action) => {
    const secret = randomBytes(16).toString('hex');
    vi.stubEnv('REPO_STORAGE_ROOT', '/srv/private');
    vi.stubEnv('HOST_REPO_ROOT', '/home/worker');
    const failure = {
      ok: false,
      error: 'failed in /srv/private/repo\npassword=' + secret,
      output: 'open /home/worker/file\npassword=' + secret,
    };
    h.wait.mockResolvedValueOnce(failure);
    const res = await post(`/ddev/${action}`, taskToken('ddev'), '{}');
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toMatchObject({
      ok: false,
      error: expect.stringContaining('failed in [path]'),
      output: expect.stringContaining('open [path]'),
    });
    expect(JSON.stringify(body)).not.toContain(secret);
  });

  it('scrubs paths and credentials from a failed restart reason', async () => {
    const secret = randomBytes(12).toString('hex');
    vi.stubEnv('REPO_STORAGE_ROOT', '/srv/haive/repos');
    const url = new URL('https://example.invalid/repo.git');
    url.username = 'deploy';
    url.password = secret;
    h.wait.mockRejectedValueOnce(
      new Error(`hook failed in /srv/haive/repos/u/r/.ddev\nclone ${url.href} failed`),
    );
    const res = await post('/ddev/restart', taskToken('ddev'), '{}');
    expect(res.status).toBe(500);
    const body = JSON.stringify(await res.json());
    expect(body).not.toContain('/srv/haive/repos');
    expect(body).not.toContain(secret);
  });

  it.each(['status', 'logs'])('T986-33 keeps rejected %s job text out of logs', async (action) => {
    const log = vi.spyOn(logger, 'error').mockImplementation(() => {});
    onTestFinished(() => log.mockRestore());
    const detail = 'private stderr ' + randomBytes(12).toString('hex');
    h.wait.mockRejectedValueOnce(Object.assign(new Error(detail), { code: 'EIO' }));
    const res = await post(`/ddev/${action}`, taskToken('ddev'), '{}');
    expect(res.status).toBe(500);
    expect(await res.json()).toMatchObject({ error: 'Internal server error' });
    expect(JSON.stringify(log.mock.calls)).not.toContain(detail);
    expect(log).toHaveBeenCalledWith(
      expect.objectContaining({ action, cause: { name: 'Error', code: 'EIO' } }),
      expect.any(String),
    );
  });

  it('does not apply the restart fallback to an expired status wait', async () => {
    const res = await expireWait('status', 'active');
    expect(h.state).not.toHaveBeenCalled();
    expect(res.status).toBe(500);
  });

  it.each(DDEV_ACTIONS)(
    'POST /ddev/%s serves a ddev task token for the task it names',
    async (action) => {
      const res = await post(`/ddev/${action}`, taskToken('ddev', 'task-xyz'), '{}');

      expect(res.status).toBe(200);
      expect(h.jobs).toEqual([expect.objectContaining({ taskId: 'task-xyz', action })]);
    },
  );

  it.each(DDEV_ACTIONS)('POST /ddev/%s refuses a rag task token', async (action) => {
    const res = await post(`/ddev/${action}`, taskToken('rag'), '{}');

    expect(res.status).toBe(401);
    expect(h.jobs).toEqual([]);
  });

  it.each(DDEV_ACTIONS)('POST /ddev/%s refuses the legacy 2-part RAG token', async (action) => {
    const res = await post(`/ddev/${action}`, legacyRagToken(), '{}');

    expect(res.status).toBe(401);
    expect(h.jobs).toEqual([]);
  });

  it.each([
    ['an expired ddev token', () => taskToken('ddev', 'task-1', -1)],
    [
      'a ddev token signed with another secret',
      () => signTaskToken({ aud: 'ddev', taskId: 't' }, 'x'),
    ],
    [
      'a ddev token with another task swapped in',
      () => tamperedPayload(taskToken('ddev'), 'task-2'),
    ],
    ['a ddev token with its version dropped', () => withoutVersion(taskToken('ddev'))],
    ['a rag token with its version dropped', () => withoutVersion(taskToken('rag'))],
    ['a ddev token with a fourth part', () => `${taskToken('ddev')}.extra`],
    ['a malformed token', () => 'v1.not.a-token'],
  ])('refuses %s', async (_name, mint) => {
    for (const action of DDEV_ACTIONS) {
      const res = await post(`/ddev/${action}`, mint(), '{}');

      expect(res.status, action).toBe(401);
    }
    expect(h.jobs).toEqual([]);
  });

  it.each([
    ['no Authorization header', {}],
    ['an empty Bearer token', { authorization: 'Bearer ' }],
    ['another scheme', { authorization: `Basic ${taskToken('ddev')}` }],
    ['no scheme', { authorization: taskToken('ddev') }],
  ])('refuses %s', async (_name, headers) => {
    const res = await post('/ddev/status', null, '{}', headers);

    expect(res.status).toBe(401);
    expect(h.jobs).toEqual([]);
  });

  it.each(['', '{}'])('defaults logs options for body %j', async (body) => {
    const res = await post('/ddev/logs', taskToken('ddev'), body);
    expect(res.status).toBe(200);
    expect(h.jobs).toEqual([
      { taskId: 'task-1', action: 'logs', service: undefined, tail: undefined },
    ]);
  });

  it.each([
    ['truncated JSON', '{"tail":'],
    ['whitespace JSON', '  '],
    ['null root', 'null'],
    ['list root', '[]'],
    ['non-string service', '{"service":5}'],
    ['non-number tail', '{"tail":"50"}'],
    ['null tail', '{"tail":null}'],
  ])('refuses logs with %s before enqueue', async (_name, body) => {
    const res = await post('/ddev/logs', taskToken('ddev'), body);
    expect(res.status).toBe(400);
    expect(h.jobs).toEqual([]);
  });

  it.each([
    [3000, 2000],
    [0, undefined],
    [-1, undefined],
    [1.5, undefined],
  ])('preserves logs tail normalization for %s', async (tail, expected) => {
    const res = await post('/ddev/logs', taskToken('ddev'), JSON.stringify({ tail }));
    expect(res.status).toBe(200);
    expect(h.jobs).toEqual([expect.objectContaining({ tail: expected })]);
  });

  it('passes the logs arguments through', async () => {
    const res = await post('/ddev/logs', taskToken('ddev'), '{"service":"db","tail":50}');

    expect(res.status).toBe(200);
    expect(h.jobs).toEqual([{ taskId: 'task-1', action: 'logs', service: 'db', tail: 50 }]);
  });
});

describe('the body limit', () => {
  const LIMIT = SANDBOX_BODY_LIMIT_BYTES;
  const ROUTES: Array<[string, TaskTokenAudience]> = [
    ['/rag/search', 'rag'],
    ['/ddev/status', 'ddev'],
    ['/ddev/logs', 'ddev'],
    ['/ddev/restart', 'ddev'],
  ];
  const framings: Array<[string, (body: string) => Record<string, string>]> = [
    ['streamed', () => ({})],
    ['with a Content-Length', (body) => ({ 'content-length': String(Buffer.byteLength(body)) })],
  ];

  it('is 64 KiB', () => {
    expect(LIMIT).toBe(65_536);
  });

  describe.each(ROUTES)('%s', (path, aud) => {
    describe.each(framings)('%s', (_framing, headers) => {
      it('serves a body at the limit', async () => {
        const body = bodyOf(LIMIT);

        const res = await post(path, taskToken(aud), body, headers(body));

        expect(Buffer.byteLength(body)).toBe(LIMIT);
        expect(res.status).toBe(200);
      });

      it('answers 413 one byte past it, with a JSON error that names the limit', async () => {
        const body = bodyOf(LIMIT + 1);

        const res = await post(path, taskToken(aud), body, headers(body));

        expect(res.status).toBe(413);
        expect(await res.json()).toEqual({ error: expect.stringContaining('65536'), code: null });
        expect(h.jobs).toEqual([]);
        expect(h.logged).toEqual([]);
      });
    });
  });

  it('answers 413 to a request that never declares a length and then sends too much', async () => {
    const chunk = new TextEncoder().encode('x'.repeat(1024));
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        for (let i = 0; i < 70; i += 1) controller.enqueue(chunk);
        controller.close();
      },
    });

    const res = await app.request('/ddev/logs', {
      method: 'POST',
      headers: { authorization: `Bearer ${taskToken('ddev')}` },
      body: stream,
      duplex: 'half',
    } as RequestInit);

    expect(res.status).toBe(413);
    expect(h.jobs).toEqual([]);
  });

  it('leaves the user-facing rag playground mount alone', async () => {
    const playground = new Hono<AppEnv>();
    playground.post('/query', async (c) => c.json({ bytes: (await c.req.text()).length }));
    const mounted = new Hono<AppEnv>();
    mounted.route('/rag', ragRoutes);
    mounted.route('/rag/playground', playground);
    mounted.onError(errorHandler);

    const res = await mounted.request('/rag/playground/query', {
      method: 'POST',
      body: 'x'.repeat(LIMIT + 1024),
    });

    expect(await res.json()).toEqual({ bytes: LIMIT + 1024 });
  });
});

describe('over a real socket', () => {
  it('answers 413 to an oversize body and still serves a small one', async () => {
    let port = 0;
    const server = serve({ fetch: app.fetch, port: 0, hostname: '127.0.0.1' }, (info) => {
      port = (info as AddressInfo).port;
    });
    await new Promise((resolve) => server.once('listening', resolve));
    const call = (path: string, aud: TaskTokenAudience, body: string) =>
      fetch(`http://127.0.0.1:${port}${path}`, {
        method: 'POST',
        headers: { authorization: `Bearer ${taskToken(aud)}`, 'content-type': 'application/json' },
        body,
      });

    try {
      const small = await call('/ddev/logs', 'ddev', '{"tail":5}');
      const big = await call('/ddev/logs', 'ddev', bodyOf(SANDBOX_BODY_LIMIT_BYTES + 1));
      const bigRag = await call('/rag/search', 'rag', bodyOf(SANDBOX_BODY_LIMIT_BYTES + 1));

      expect(small.status).toBe(200);
      expect(big.status).toBe(413);
      expect(bigRag.status).toBe(413);
      expect(h.jobs).toEqual([expect.objectContaining({ action: 'logs', tail: 5 })]);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });
});

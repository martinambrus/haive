import { randomBytes } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CLI_LOGIN_CLOSE_CODES, CLI_LOGIN_REFUSAL_CODES } from '@haive/shared/constants';
vi.mock('@haive/database', async (original) => ({
  ...(await original<typeof import('@haive/database')>()),
  tryCliAuthLock: async () => {
    await h.onAuthLock?.();
    return h.authBusy ? null : Object.assign(h.releaseAuth, { assertHeld: h.assertAuth });
  },
}));
import { EventEmitter } from 'node:events';
import type { Server } from 'node:http';
import { Duplex } from 'node:stream';
import type Docker from 'dockerode';
import { DrizzleQueryError } from 'drizzle-orm/errors';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  db: undefined as unknown,
  leaseSet: vi.fn(async () => 'OK'),
  leaseEval: vi.fn(async () => 1),
  loginPayload: undefined as Record<string, unknown> | undefined,
  authBusy: false,
  upgrade: vi.fn(),
  onAuthLock: undefined as (() => Promise<void>) | undefined,
  releaseAuth: vi.fn(async () => {}),
  assertAuth: vi.fn(async () => {}),
  updates: [] as Record<string, unknown>[],
  stampGate: undefined as Promise<void> | undefined,
  stampError: false,
  auditGate: undefined as Promise<void> | undefined,
  loginEnqueueGate: undefined as Promise<void> | undefined,
  audits: [] as Record<string, unknown>[],
  auditError: false,
  ws: undefined as unknown,
  log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
  save: vi.fn(),
  attach: vi.fn(),
  start: vi.fn(),
  remove: vi.fn(),
  resize: vi.fn(),
  probe: vi.fn(),
  usagePoll: vi.fn(),
  exec: vi.fn(),
  queueError: undefined as Error | undefined,
  createError: undefined as string | undefined,
  createCode: undefined as string | undefined,
  probeError: undefined as Error | string | undefined,
  // While set, a post-login probe job stays pending until it resolves.
  probeGate: undefined as Promise<void> | undefined,
  probeResult: undefined as unknown,
}));
vi.mock('@haive/shared', async (original) => ({
  ...(await original<typeof import('@haive/shared')>()),
  logger: { child: () => h.log },
  secretsService: { getMasterKek: async () => '00'.repeat(32) },
  upsertProviderSecret: h.save,
}));
vi.mock('ws', async (original) => ({
  ...(await original<typeof import('ws')>()),
  WebSocketServer: class {
    handleUpgrade(_req: unknown, _socket: unknown, _head: unknown, cb: (ws: unknown) => void) {
      h.upgrade();
      cb(h.ws);
    }
  },
}));
vi.mock('../src/redis.js', () => ({
  getRedis: () => ({ set: h.leaseSet, eval: h.leaseEval }),
}));
vi.mock('../src/db.js', () => ({ getDb: () => h.db }));
vi.mock('../src/auth/jwt.js', () => ({ verifyAccessToken: async () => ({ sub: 'user', tv: 0 }) }));
vi.mock('../src/routes/terminal.js', () => ({ attachContainerStream: h.attach }));
vi.mock('../src/routes/docker-exec.js', () => ({ execInContainer: h.exec }));
vi.mock('../src/queues.js', () => ({
  getCliExecQueueEvents: () => ({}),
  getUsagePollQueue: () => ({
    add: async () => {
      h.usagePoll();
      return {};
    },
  }),
  getCliExecQueue: () => ({
    add: async (name: string, payload: unknown) => {
      if (name === 'cli-login-create') h.loginPayload = payload as Record<string, unknown>;
      if (name === 'cli-login-create' && h.loginEnqueueGate) await h.loginEnqueueGate;
      if (h.queueError) throw h.queueError;
      let delivered = false;
      if (name !== 'cli-login-create') h.probe(payload);
      return {
        getState: async () => (delivered ? 'unknown' : 'active'),
        waitUntilFinished: async () => {
          // Completed jobs are removed and cannot supply a second container result.
          if (delivered) throw new Error('job removed');
          delivered = true;
          if (name !== 'cli-login-create' && h.probeGate) await h.probeGate;
          if (name !== 'cli-login-create' && h.probeError) throw h.probeError;
          return name === 'cli-login-create'
            ? h.createError
              ? { ok: false, error: h.createError, ...(h.createCode ? { code: h.createCode } : {}) }
              : { ok: true, containerRowId: 'row', dockerContainerId: 'container' }
            : h.probeResult;
        },
      };
    },
  }),
}));

import { installCliLoginBannerWebSocket } from '../src/routes/cli-login-banner.js';
import { ACCESS_COOKIE } from '../src/auth/cookies.js';
import type { CliProviderName } from '@haive/shared';

// Synthetic credentials only. Assertions return booleans so failures never print their text.
const TOKEN = 'sk-ant-oat01-' + 'Az9_xQ7-vR2'.repeat(10).slice(0, 95);
const CODE = 'ZXCV-9876';
const PROVIDER = '11111111-2222-4333-8444-555555555555';
let ws: EventEmitter & { readyState: number; send: ReturnType<typeof vi.fn>; close: () => void };
let stream: Duplex;
let providerName: CliProviderName;
const settle = async () => {
  for (let i = 0; i < 80; i++) await Promise.resolve();
};

beforeEach(() => {
  vi.useFakeTimers();
  vi.clearAllMocks();
  h.loginEnqueueGate = undefined;
  h.loginPayload = undefined;
  h.leaseSet.mockReset().mockResolvedValue('OK');
  h.leaseEval.mockReset().mockResolvedValue(1);
  h.authBusy = false;
  h.assertAuth.mockReset().mockResolvedValue(undefined);
  h.onAuthLock = undefined;
  h.updates = [];
  h.stampGate = undefined;
  h.stampError = false;
  h.auditGate = undefined;
  h.save.mockReset();
  h.attach.mockReset();
  h.start.mockReset().mockResolvedValue(undefined);
  h.remove.mockReset().mockResolvedValue(undefined);
  h.resize.mockReset().mockResolvedValue(undefined);
  h.exec.mockReset().mockResolvedValue({ exitCode: 0, stdout: '', stderr: '' });
  h.queueError = undefined;
  h.createError = undefined;
  h.createCode = undefined;
  h.probeError = undefined;
  h.probeGate = undefined;
  h.probeResult = {
    ok: true,
    providerId: PROVIDER,
    targetMode: 'cli',
    cli: { ok: true, authStatus: 'ok' },
  };
  providerName = 'claude-code';
  h.audits = [];
  h.auditError = false;
  h.db = {
    transaction: async (fn: (tx: unknown) => unknown) => fn(h.db),
    insert: () => ({
      values: async (ev: Record<string, unknown>) => {
        if (h.auditGate) await h.auditGate;
        if (h.auditError) throw new Error('audit refused');
        h.audits.push(ev);
      },
    }),
    select: () => {
      const chain: Record<string, unknown> = {
        then: (resolve: (rows: unknown[]) => unknown, reject: (e: unknown) => unknown) =>
          Promise.resolve([
            {
              id: PROVIDER,
              userId: 'user',
              name: providerName,
              authMode: 'subscription',
              isolateAuth: false,
            },
          ]).then(resolve, reject),
        for: async () => [{ id: PROVIDER, envVars: {} }],
      };
      chain.from = () => chain;
      chain.where = () => chain;
      chain.orderBy = () => chain;
      return chain;
    },
    query: {
      users: { findFirst: async () => ({ id: 'user', status: 'active', tokenVersion: 0 }) },
      cliProviders: {
        findFirst: vi.fn(async () => ({
          id: PROVIDER,
          userId: 'user',
          name: providerName,
          authMode: 'subscription',
          isolateAuth: false,
          envVars: {},
        })),
      },
      cliProviderSecrets: { findMany: async () => [] },
    },
    update: () => ({
      set: (values: Record<string, unknown>) => ({
        where: async () => {
          if (values.authGeneration && h.stampError) throw new Error('stamp refused');
          if (values.authGeneration && h.stampGate) await h.stampGate;
          h.updates.push(values);
        },
      }),
    }),
  };
  ws = Object.assign(new EventEmitter(), {
    readyState: 1,
    send: vi.fn(),
    ping: vi.fn(),
    close: vi.fn(() => {
      ws.readyState = 3;
      ws.emit('close');
    }),
  });
  stream = new Duplex({
    read() {},
    write(_chunk, _encoding, cb) {
      cb();
    },
  });
  h.ws = ws;
  h.attach.mockResolvedValue(stream);
});
afterEach(async () => {
  ws.close();
  await settle();
  vi.useRealTimers();
});

async function start(query = '', attached = true, providerId = PROVIDER) {
  const server = new EventEmitter();
  const docker = {
    getContainer: () => ({ start: h.start, remove: h.remove, resize: h.resize }),
  } as unknown as Docker;
  installCliLoginBannerWebSocket(server as Server, { docker });
  // The shared upgrade guard listens on the socket and the session registry tracks req.socket.
  const socket = Object.assign(new EventEmitter(), {
    write: vi.fn(),
    end: vi.fn(),
    destroy: vi.fn(),
    destroyed: false,
  });
  server.emit(
    'upgrade',
    {
      url: `/cli-login-banner/${providerId}${query}`,
      headers: { cookie: `${ACCESS_COOKIE}=synthetic-session` },
      socket,
    },
    socket,
    Buffer.alloc(0),
  );
  await settle();
  if (attached) expect(stream.listenerCount('data')).toBe(1);
  return socket;
}
function assertNoCredentialText(...values: string[]) {
  const strings: string[] = [];
  const seen = new Set<object>();
  const visit = (value: unknown): void => {
    if (typeof value === 'string') strings.push(value);
    if (typeof value !== 'object' || value === null || seen.has(value)) return;
    seen.add(value);
    // Error.message and Error.stack are not enumerable, but a logger serializes them.
    for (const key of Object.getOwnPropertyNames(value)) {
      strings.push(key);
      visit((value as Record<string, unknown>)[key]);
    }
  };
  visit(Object.values(h.log).flatMap((fn) => fn.mock.calls));
  const logged = strings.join('\n');
  const leaked = values.some((value) =>
    Array.from({ length: value.length - 5 }, (_, i) => value.slice(i, i + 6)).some((part) =>
      logged.includes(part),
    ),
  );
  expect(leaked).toBe(false);
}
async function paste() {
  ws.emit('message', Buffer.from(JSON.stringify({ type: 'token-input', token: CODE })));
  await settle();
}

describe('Claude OAuth token capture controls', () => {
  const token = (length: number) =>
    'sk-ant-oat01-' + 'Az9_xQ7-vR2'.repeat(Math.ceil(length / 10)).slice(0, length);

  async function ready() {
    await start();
    stream.emit('data', Buffer.from('https://claude.ai/oauth/authorize\n\n'));
    await paste();
  }

  const crWrapCases = [
    ['CR', '\r'],
    ['CR LF', '\r\n'],
    ['CR CR LF', '\r\r\n'],
    ['LF', '\n'],
  ] as const;
  const wrapSplits = crWrapCases.flatMap(([label, wrap]) =>
    [90, 100].flatMap((bodyBeforeWrap) => {
      const wrapStart = 'sk-ant-oat01-'.length + bodyBeforeWrap;
      const splits = [
        ...Array.from({ length: wrap.length + 3 }, (_, i) => ({
          label: `split ${i - 1}`,
          offsets: [wrapStart + i - 1],
        })),
        {
          label: 'separate every wrap byte',
          offsets: Array.from({ length: wrap.length + 1 }, (_, i) => wrapStart + i),
        },
        { label: 'whole stream', offsets: [] },
      ];
      return splits.flatMap((split) =>
        ['data', 'end'].map((completion) => ({
          label: `${label}, ${bodyBeforeWrap} body chars, ${split.label}, ${completion}`,
          wrap,
          bodyBeforeWrap,
          offsets: split.offsets,
          completion,
        })),
      );
    }),
  );

  it.each(wrapSplits)(
    'fix-round3 CR boundary captures exactly once: $label',
    async ({ wrap, bodyBeforeWrap, offsets, completion }) => {
      const expected = token(bodyBeforeWrap + 5);
      const wrapStart = 'sk-ant-oat01-'.length + bodyBeforeWrap;
      const output =
        expected.slice(0, wrapStart) +
        wrap +
        expected.slice(wrapStart) +
        (completion === 'data' ? '\n\n' : '');
      await ready();
      let previous = 0;
      for (const offset of offsets) {
        stream.emit('data', Buffer.from(output.slice(previous, offset)));
        await settle();
        // Incomplete wraps must not save a plausible prefix or start its probe.
        expect(h.save.mock.calls.length === 0 && h.probe.mock.calls.length === 0).toBe(true);
        previous = offset;
      }
      stream.emit('data', Buffer.from(output.slice(previous)));
      await settle();
      if (completion === 'end') {
        expect(h.save.mock.calls.length === 0 && h.probe.mock.calls.length === 0).toBe(true);
      } else {
        expect(h.save.mock.calls.length === 1 && h.save.mock.calls[0]?.[1].value === expected).toBe(
          true,
        );
        expect(h.probe.mock.calls.length === 1).toBe(true);
      }
      stream.emit('end');
      stream.emit('end');
      await settle();
      expect(h.save.mock.calls.length === 1 && h.save.mock.calls[0]?.[1].value === expected).toBe(
        true,
      );
      expect(h.probe.mock.calls.length === 1).toBe(true);
      for (const type of ['auth-success', 'saved']) {
        expect(
          ws.send.mock.calls.filter(([raw]) => JSON.parse(raw).type === type).length === 1,
        ).toBe(true);
      }
      assertNoCredentialText(expected, CODE);
    },
  );

  it.each(['\r', '\r\r', '\r\r\r'])(
    'fix-round3 CR boundary leaves a trailing %j pending until actual end',
    async (ending) => {
      await ready();
      for (const chunk of [TOKEN, ...ending]) {
        stream.emit('data', Buffer.from(chunk));
        await settle();
        expect(h.save.mock.calls.length === 0 && h.probe.mock.calls.length === 0).toBe(true);
      }
      stream.emit('end');
      stream.emit('end');
      await settle();
      expect(h.save.mock.calls.length === 1 && h.save.mock.calls[0]?.[1].value === TOKEN).toBe(
        true,
      );
      expect(h.probe.mock.calls.length === 1).toBe(true);
      assertNoCredentialText(TOKEN, CODE);
    },
  );

  it.each([
    ['wide terminal', 95, 103],
    ['three token lines', 160, 80],
  ] as const)(
    'fix-round2 geometry refuses an ambiguous final fragment with %s',
    async (_label, length, width) => {
      const expected = token(length);
      const lines = Array.from({ length: Math.ceil(expected.length / width) }, (_, i) =>
        expected.slice(i * width, (i + 1) * width),
      );
      await ready();
      stream.emit('data', Buffer.from(`${lines.join('\n')} (valid for 1 year)\n`));
      stream.emit('end');
      await settle();
      expect(h.save.mock.calls.length === 0).toBe(true);
      assertNoCredentialText(expected, CODE);
    },
  );

  it.each(['Store this token securely', 'Done.'])(
    'fix-round2 geometry saves the exact wrapped token before %s',
    async (prose) => {
      await ready();
      stream.emit('data', Buffer.from(`${TOKEN.slice(0, 80)}\n${TOKEN.slice(80)}\n${prose}\n`));
      await settle();
      expect(h.save.mock.calls.length === 1 && h.save.mock.calls[0]?.[1].value === TOKEN).toBe(
        true,
      );
      assertNoCredentialText(TOKEN, CODE);
    },
  );

  it('fix-round2 geometry refuses prose immediately after a one-line token', async () => {
    await ready();
    stream.emit('data', Buffer.from(`${TOKEN}\nStore this token\n`));
    stream.emit('end');
    await settle();
    expect(h.save.mock.calls.length === 0).toBe(true);
    assertNoCredentialText(TOKEN, CODE);
  });

  it.each([
    ['short previous line', 95, true],
    ['full previous line', 147, false],
  ] as const)(
    'fix-round2 geometry ignores trailing padding on a %s',
    async (_label, length, saves) => {
      const expected = token(length);
      const first = expected.slice(0, 80).padEnd(84, ' ');
      const previous = expected.slice(80).padEnd(80, ' ');
      await ready();
      stream.emit('data', Buffer.from(`${first}\n${previous}\nDone.\n`));
      stream.emit('end');
      await settle();
      expect(
        saves
          ? h.save.mock.calls.length === 1 && h.save.mock.calls[0]?.[1].value === expected
          : h.save.mock.calls.length === 0,
      ).toBe(true);
      assertNoCredentialText(expected, CODE);
    },
  );

  it('fix-round2 geometry counts text before the prefix in the first line width', async () => {
    const expected = token(137);
    const before = 'Token: ';
    await ready();
    stream.emit(
      'data',
      Buffer.from(`${before}${expected.slice(0, 73)}\n${expected.slice(73)}\nDone.\n`),
    );
    await settle();
    expect(h.save.mock.calls.length === 1 && h.save.mock.calls[0]?.[1].value === expected).toBe(
      true,
    );
    assertNoCredentialText(expected, CODE);
  });

  it('fix-round2 geometry counts leading blanks in the previous line width', async () => {
    await ready();
    stream.emit(
      'data',
      Buffer.from(`${TOKEN.slice(0, 80)}\n${' '.repeat(52)}${TOKEN.slice(80)}\nDone.\n`),
    );
    stream.emit('end');
    await settle();
    expect(h.save.mock.calls.length === 0).toBe(true);
    assertNoCredentialText(TOKEN, CODE);
  });

  it.each([
    ['trailing blanks', ' \t\r\n'],
    ['cursor forward', '\x1b[2C\r\n'],
    ['CR CR LF', '\r\r\n'],
    ['LF CR', '\n\r'],
  ])('fix-round1 D2 captures an 80-column wrap with %s', async (_label, wrap) => {
    await ready();
    stream.emit('data', Buffer.from(`${TOKEN.slice(0, 80)}${wrap}${TOKEN.slice(80)}\n\n`));
    await settle();
    expect(h.save.mock.calls.length === 1 && h.save.mock.calls[0]?.[1].value === TOKEN).toBe(true);
    assertNoCredentialText(TOKEN, CODE);
  });

  it('fix-round1 D2 captures exactly or refuses a final fragment followed by prose', async () => {
    await ready();
    stream.emit(
      'data',
      Buffer.from(`${TOKEN.slice(0, 80)}\n${TOKEN.slice(80)} (valid for 1 year)\n`),
    );
    await settle();
    expect(h.save.mock.calls.every(([, input]) => input.value === TOKEN)).toBe(true);
    assertNoCredentialText(TOKEN, CODE);
  });

  it('fix-round1 D2 captures exactly or refuses an escape split at the wrap', async () => {
    await ready();
    stream.emit('data', Buffer.from(`${TOKEN.slice(0, 80)}\x1b[`));
    stream.emit('data', Buffer.from(`32m\n${TOKEN.slice(80)}\x1b[0m\n\n`));
    await settle();
    expect(h.save.mock.calls.every(([, input]) => input.value === TOKEN)).toBe(true);
    assertNoCredentialText(TOKEN, CODE);
  });

  const styled =
    `\x1b]0;synthetic\x1b\\\x1b[?25l\x1b7\x1b[32m${TOKEN.slice(0, 80)}\x1b[0m\r\n` +
    `\x1b[2C\x1b[1m${TOKEN.slice(80)}\x1b[0m\n\n`;
  it.each(Array.from({ length: styled.length - 1 }, (_, i) => i + 1))(
    'fix-round1 F1 captures a styled wrapped token split at offset %i',
    async (offset) => {
      await ready();
      stream.emit('data', Buffer.from(styled.slice(0, offset)));
      stream.emit('data', Buffer.from(styled.slice(offset)));
      await settle();
      expect(h.save.mock.calls.length === 1 && h.save.mock.calls[0]?.[1].value === TOKEN).toBe(
        true,
      );
      assertNoCredentialText(TOKEN, CODE);
    },
  );

  const sgr0 = `${TOKEN}\x1b(B\x1b[m\r\n\r\n`;
  it.each(Array.from({ length: sgr0.length - 1 }, (_, i) => i + 1))(
    'a charset designation after the token leaves no extra character on it, split at offset %i',
    async (offset) => {
      await ready();
      stream.emit('data', Buffer.from(sgr0.slice(0, offset)));
      stream.emit('data', Buffer.from(sgr0.slice(offset)));
      await settle();
      expect(h.save.mock.calls.length === 1 && h.save.mock.calls[0]?.[1].value === TOKEN).toBe(
        true,
      );
      assertNoCredentialText(TOKEN, CODE);
    },
  );

  it('fix-round1 F1 clears an incomplete escape when the user pastes again', async () => {
    await ready();
    stream.emit('data', Buffer.from('\x1b]unfinished'));
    await paste();
    stream.emit('data', Buffer.from(`${TOKEN}\n\n`));
    await settle();
    expect(h.save.mock.calls.length === 1 && h.save.mock.calls[0]?.[1].value === TOKEN).toBe(true);
    assertNoCredentialText(TOKEN, CODE);
  });

  it.each([
    ['two-byte', 'é', 1],
    ['four-byte', '🧪', 1],
    ['four-byte', '🧪', 2],
    ['four-byte', '🧪', 3],
  ] as const)(
    'fix-round1 F4 preserves %s UTF-8 (%s) split at byte %i',
    async (_label, char, split) => {
      providerName = 'antigravity';
      await start();
      const bytes = Buffer.from(char);
      stream.emit('data', bytes.subarray(0, split));
      stream.emit('data', bytes.subarray(split));
      const output = ws.send.mock.calls
        .map(([raw]) => JSON.parse(raw))
        .filter((frame) => frame.type === 'output')
        .map((frame) => frame.data)
        .join('');
      expect(output === char).toBe(true);
    },
  );

  it.each(['', '\n', '\r\n', '\n '])(
    'fix-round1 D1 captures exactly once at stream end after %j',
    async (ending) => {
      await ready();
      stream.emit('data', Buffer.from(`${TOKEN}${ending}`));
      expect(h.save.mock.calls.length === 0).toBe(true);
      stream.emit('end');
      // The save/probe is still awaiting its first promise: end must defer cleanup.
      expect(
        ws.readyState === 1 && !ws.send.mock.calls.some(([raw]) => JSON.parse(raw).type === 'exit'),
      ).toBe(true);
      stream.emit('end');
      await settle();
      expect(h.save.mock.calls.length === 1 && h.save.mock.calls[0]?.[1].value === TOKEN).toBe(
        true,
      );
      expect(
        ws.send.mock.calls.filter(([raw]) => JSON.parse(raw).type === 'auth-success').length === 1,
      ).toBe(true);
      expect(
        ws.send.mock.calls.filter(([raw]) => JSON.parse(raw).type === 'saved').length === 1,
      ).toBe(true);
      assertNoCredentialText(TOKEN, CODE);
    },
  );

  it.each(['prefix', 'authorization URL', 'pasted code'])(
    'fix-round1 D1 keeps the %s gate at stream end',
    async (missing) => {
      await start();
      if (missing !== 'authorization URL') {
        stream.emit('data', Buffer.from('https://claude.ai/oauth/authorize\n\n'));
      }
      if (missing !== 'pasted code') await paste();
      const output = missing === 'prefix' ? TOKEN.slice('sk-ant-oat01-'.length) : TOKEN;
      stream.emit('data', Buffer.from(output));
      stream.emit('end');
      await settle();
      expect(h.save.mock.calls.length === 0).toBe(true);
    },
  );

  it('requests the usage tick only after the login releases its auth lock', async () => {
    await ready();
    stream.emit('data', Buffer.from(`${TOKEN}\n\n`));
    await settle();
    expect(h.save).toHaveBeenCalledTimes(1);
    expect(h.usagePoll).toHaveBeenCalledTimes(1);
    expect(h.usagePoll.mock.invocationCallOrder[0]).toBeGreaterThan(
      h.releaseAuth.mock.invocationCallOrder.at(-1)!,
    );
  });

  it('fix-round1 D1 does not save again at end after a data capture', async () => {
    await ready();
    stream.emit('data', Buffer.from(`${TOKEN}\n\n`));
    stream.emit('end');
    await settle();
    expect(h.save.mock.calls.length === 1 && h.save.mock.calls[0]?.[1].value === TOKEN).toBe(true);
  });

  it.each([513, 30000])('fix-round1 D4 refuses an oversized %i-character body', async (length) => {
    await ready();
    stream.emit('data', Buffer.from(`${token(length)}\n\n`));
    await settle();
    expect(h.save.mock.calls.length === 0).toBe(true);
  });

  it('fix-round1 D4 accepts the 512-character ceiling exactly', async () => {
    const expected = token(512);
    await ready();
    stream.emit('data', Buffer.from(`${expected}\n\n`));
    await settle();
    expect(h.save.mock.calls.length === 1 && h.save.mock.calls[0]?.[1].value === expected).toBe(
      true,
    );
    assertNoCredentialText(expected, CODE);
  });

  it('fix-round1 D5 scans 30000 trailing blanks in under 50 ms', async () => {
    vi.useRealTimers();
    await ready();
    const bytes = Buffer.from(`${TOKEN.slice(0, 80)}\n${TOKEN.slice(80)}${' '.repeat(30000)}\n\n`);
    const began = performance.now();
    stream.emit('data', bytes);
    const elapsed = performance.now() - began;
    await settle();
    expect(elapsed < 50).toBe(true);
    expect(h.save.mock.calls.length === 1 && h.save.mock.calls[0]?.[1].value === TOKEN).toBe(true);
    assertNoCredentialText(TOKEN, CODE);
  });

  it('fix-round1 D3 refuses an ambiguous punctuated word after a one-line token', async () => {
    await ready();
    stream.emit('data', Buffer.from(`${TOKEN}\nDone.\n`));
    await settle();
    expect(h.save.mock.calls.length === 0).toBe(true);
    assertNoCredentialText(TOKEN, CODE);
  });

  it.each([95, 100, 90])('saves the complete %i-character body', async (length) => {
    const expected = token(length);
    await ready();
    stream.emit('data', Buffer.from(`${expected}\n\nStore this token securely\n`));
    await settle();
    expect(h.save.mock.calls.length === 1 && h.save.mock.calls[0]?.[1].value === expected).toBe(
      true,
    );
    assertNoCredentialText(expected, CODE);
  });

  it.each([' ', '\n', '\n\n'])(
    'captures exactly or refuses a shorter token before prose separated by %j',
    async (separator) => {
      const expected = token(90);
      await ready();
      stream.emit('data', Buffer.from(`${expected}${separator}Store this token securely\n`));
      await settle();
      expect(
        separator === '\n'
          ? h.save.mock.calls.length === 0
          : h.save.mock.calls.length === 1 && h.save.mock.calls[0]?.[1].value === expected,
      ).toBe(true);
      assertNoCredentialText(expected, CODE);
    },
  );

  it.each(['.', '/', '=', ':'])(
    'ends a token at the non-alphabet delimiter %s',
    async (delimiter) => {
      const expected = token(100);
      await ready();
      stream.emit('data', Buffer.from(`${expected}${delimiter}prose\n`));
      await settle();
      expect(h.save.mock.calls.length === 1 && h.save.mock.calls[0]?.[1].value === expected).toBe(
        true,
      );
    },
  );

  it('captures line wraps and ANSI styling without joining the following paragraph', async () => {
    const expected = token(100);
    await ready();
    stream.emit(
      'data',
      Buffer.from(
        `\x1b[32m${expected.slice(0, 47)}\x1b[0m\r\n  ` +
          `\x1b[1m${expected.slice(47, 80)}\x1b[0m\n\t${expected.slice(80)}\n\nKeep it safe\n`,
      ),
    );
    await settle();
    expect(h.save.mock.calls.length === 1 && h.save.mock.calls[0]?.[1].value === expected).toBe(
      true,
    );
    assertNoCredentialText(expected, CODE);
  });

  it('keeps the first token when two tokens appear in one output', async () => {
    await ready();
    stream.emit('data', Buffer.from(`${TOKEN}\n\n${token(100)}\n\n`));
    await settle();
    expect(h.save.mock.calls.length === 1 && h.save.mock.calls[0]?.[1].value === TOKEN).toBe(true);
  });

  it.each([20, 63, 64, 89])(
    'rejects a %i-character token body below the minimum',
    async (length) => {
      await ready();
      stream.emit('data', Buffer.from(`${token(length)}\n\nStore this token securely\n`));
      await settle();
      expect(h.save.mock.calls.length === 0).toBe(true);
    },
  );

  it.each(['', '\r\n  '])('waits for a boundary across a chunk ending in %j', async (wrap) => {
    const expected = token(100);
    await ready();
    stream.emit('data', Buffer.from(expected.slice(0, 108) + wrap));
    await settle();
    expect(h.save.mock.calls.length === 0).toBe(true);
    stream.emit('data', Buffer.from(`${expected.slice(108)}\n\n`));
    await settle();
    expect(h.save.mock.calls.length === 1 && h.save.mock.calls[0]?.[1].value === expected).toBe(
      true,
    );
  });

  it.each(['prefix', 'authorization URL', 'pasted code'])(
    'requires the existing %s signal',
    async (missing) => {
      await start();
      if (missing !== 'authorization URL') {
        stream.emit('data', Buffer.from('https://claude.ai/oauth/authorize\n\n'));
      }
      if (missing !== 'pasted code') await paste();
      const output = missing === 'prefix' ? TOKEN.slice('sk-ant-oat01-'.length) : TOKEN;
      stream.emit('data', Buffer.from(`${output}\n\n`));
      await settle();
      expect(h.save.mock.calls.length === 0).toBe(true);
    },
  );
});

describe('CLI login banner credential logging', () => {
  it.each(['queue', 'probe', 'stream'] as const)(
    'sanitizes a structured DB failure from %s',
    async (source) => {
      const err = new DrizzleQueryError(
        'insert into secrets (value) values ($1)',
        [TOKEN],
        new Error(TOKEN),
      );
      if (source === 'queue') h.queueError = err;
      if (source === 'probe') {
        providerName = 'grok';
        h.probeError = err;
      }
      await start('', source !== 'queue');
      if (source === 'stream') stream.emit('error', err);
      if (source === 'probe')
        stream.emit(
          'data',
          Buffer.from(`https://accounts.x.ai/oauth2/device?user_code=${CODE}\n\nSigned in\n`),
        );
      await settle();
      const sent = JSON.stringify(ws.send.mock.calls);
      expect(ws.send.mock.calls.some(([raw]) => JSON.parse(raw).type === 'error')).toBe(true);
      expect(
        Array.from({ length: TOKEN.length - 5 }, (_, i) => TOKEN.slice(i, i + 6)).some((part) =>
          sent.includes(part),
        ),
      ).toBe(false);
    },
  );

  it.each([
    'provider not found',
    'no adapter registered for synthetic',
    'Database operation failed (23505)',
  ])('fix7 forwards the worker reason: %s', async (message) => {
    h.createError = message;
    await start('', false);
    expect(
      ws.send.mock.calls.some(([raw]) => {
        const frame = JSON.parse(raw);
        return frame.type === 'error' && frame.message === message;
      }),
    ).toBe(true);
  });

  it.each(Object.values(CLI_LOGIN_REFUSAL_CODES))(
    'forwards the worker code of a sandbox image refusal beside its message: %s',
    async (code) => {
      h.createError = 'synthetic image refusal';
      h.createCode = code;
      await start('', false);
      const frames = ws.send.mock.calls.map(([raw]) => JSON.parse(raw));
      expect(frames.filter((frame) => frame.type === 'error')).toEqual([
        { type: 'error', message: 'synthetic image refusal', code },
      ]);
    },
  );

  it('sends no code when the worker refused without one', async () => {
    h.createError = 'provider not found';
    await start('', false);
    const frames = ws.send.mock.calls.map(([raw]) => JSON.parse(raw));
    expect(frames.filter((frame) => frame.type === 'error')).toEqual([
      { type: 'error', message: 'provider not found' },
    ]);
  });

  it('fix7 preserves the non-Error post-login fallback', async () => {
    providerName = 'grok';
    h.probeError = 'synthetic non-Error rejection';
    await start();
    stream.emit(
      'data',
      Buffer.from(`https://accounts.x.ai/oauth2/device?user_code=${CODE}\n\nSigned in\n`),
    );
    await settle();
    expect(
      ws.send.mock.calls.some(([raw]) => {
        const frame = JSON.parse(raw);
        return frame.type === 'error' && frame.message === 'post-login probe failed';
      }),
    ).toBe(true);
  });

  it('captures a wrapped Claude token without logging any six-character substring', async () => {
    await start();
    stream.emit('data', Buffer.from('https://claude.ai/oauth/authorize\n\n'));
    await paste();
    stream.emit('data', Buffer.from(`${TOKEN.slice(0, 47)}\n${TOKEN.slice(47)}\n\n`));
    await settle();
    expect(h.save.mock.calls.some(([, input]) => input.value === TOKEN)).toBe(true);
    expect(
      h.log.info.mock.calls.some(
        ([fields, message]) =>
          message === 'claude oauth token captured from stdout' &&
          fields.providerId === PROVIDER &&
          fields.tokenLen === TOKEN.length,
      ),
    ).toBe(true);
    assertNoCredentialText(TOKEN, CODE);
  });

  it('does not log device codes embedded in authorization URLs', async () => {
    providerName = 'grok';
    await start();
    stream.emit('data', Buffer.from(`https://accounts.x.ai/oauth2/device?user_code=${CODE}\n\n`));
    assertNoCredentialText(CODE);
  });

  it('does not log antigravity authorization URL parameters', async () => {
    providerName = 'antigravity';
    await start();
    stream.emit('data', Buffer.from(`https://accounts.google.com/o/oauth2/auth?code=${CODE}\n\n`));
    assertNoCredentialText(CODE);
  });

  it('does not log unparsed antigravity OAuth output', async () => {
    providerName = 'antigravity';
    await start();
    stream.emit('data', Buffer.from(`oauth2 code=${CODE}\n`));
    assertNoCredentialText(CODE);
  });

  it('does not log the rejected code echoed by the CLI', async () => {
    await start();
    stream.emit('data', Buffer.from('https://claude.ai/oauth/authorize\n\n'));
    await paste();
    stream.emit('data', Buffer.from(`invalid token: ${CODE}\n`));
    assertNoCredentialText(CODE);
  });

  it('does not log or return partial credentials on capture timeout', async () => {
    await start();
    stream.emit('data', Buffer.from('https://claude.ai/oauth/authorize\n\n'));
    await paste();
    stream.emit('data', Buffer.from(TOKEN.slice(0, 45)));
    await vi.advanceTimersByTimeAsync(60_000);
    assertNoCredentialText(TOKEN, CODE);
    const sent = JSON.stringify(ws.send.mock.calls);
    expect(sent.includes(TOKEN.slice(0, 20))).toBe(false);
  });

  it('does not log credentials supplied in the upgrade query', async () => {
    await start(`?code=${CODE}`);
    assertNoCredentialText(CODE);
  });

  it('does not log credential text carried by a stream error', async () => {
    await start();
    stream.emit('error', new Error(`synthetic transport failure: ${CODE}`));
    await settle();
    assertNoCredentialText(CODE);
  });

  it.each([true, false])('fix6 logs query-free upgrade paths (valid id: %s)', async (valid) => {
    const id = valid ? PROVIDER : 'malformed-provider';
    await start(`?code=${CODE}`, valid, id);
    const path = `/cli-login-banner/${id}`;
    expect(h.log.info.mock.calls.some(([fields]) => fields?.path === path)).toBe(true);
    if (!valid) expect(h.log.warn.mock.calls.some(([fields]) => fields?.path === path)).toBe(true);
    assertNoCredentialText(CODE);
  });

  it.each(['queue', 'stream', 'probe'])(
    'fix2 preserves the infrastructure %s error response',
    async (source) => {
      const message = 'Synthetic infrastructure failure';
      if (source === 'queue') h.queueError = new Error(message);
      if (source === 'probe') {
        providerName = 'grok';
        h.probeError = new Error(message);
      }
      await start('', source !== 'queue');
      if (source === 'stream') stream.emit('error', new Error(message));
      if (source === 'probe') {
        stream.emit(
          'data',
          Buffer.from(`https://accounts.x.ai/oauth2/device?user_code=${CODE}\n\nSigned in\n`),
        );
      }
      await settle();
      expect(
        ws.send.mock.calls.some(([raw]) => {
          const frame = JSON.parse(raw);
          return frame.type === 'error' && frame.message === message;
        }),
      ).toBe(true);
    },
  );

  it('fix1 logs only the error class and nested code for a failed credential write', async () => {
    class DrizzleQueryError extends Error {}
    const cause = Object.assign(new Error(`synthetic driver params: ${TOKEN}`), { code: '23505' });
    h.save.mockRejectedValueOnce(
      new DrizzleQueryError(`synthetic query params: ${TOKEN}`, { cause }),
    );
    await start();
    stream.emit('data', Buffer.from('https://claude.ai/oauth/authorize\n\n'));
    await paste();
    stream.emit('data', Buffer.from(`${TOKEN}\n\n`));
    await settle();
    assertNoCredentialText(TOKEN, CODE);
    expect(
      h.log.error.mock.calls.some(
        ([fields]) => fields?.error?.name === 'DrizzleQueryError' && fields.error.code === '23505',
      ),
    ).toBe(true);
    expect(JSON.stringify(ws.send.mock.calls).includes(TOKEN)).toBe(false);
  });

  it('does not log or return credential text carried by a save error', async () => {
    h.save.mockRejectedValueOnce(new Error(`synthetic save failure: ${TOKEN}`));
    await start();
    stream.emit('data', Buffer.from('https://claude.ai/oauth/authorize\n\n'));
    await paste();
    stream.emit('data', Buffer.from(`${TOKEN}\n\n`));
    await settle();
    expect(h.log.error).toHaveBeenCalled();
    assertNoCredentialText(TOKEN, CODE);
    expect(JSON.stringify(ws.send.mock.calls).includes(TOKEN)).toBe(false);
  });
});

describe('CLI login banner startup cleanup', () => {
  it.each([false, true])(
    'ends the stream when start fails (remove fails: %s)',
    async (removeFails) => {
      h.start.mockRejectedValueOnce(new Error('start unavailable'));
      h.remove.mockImplementationOnce(async () => {
        expect(stream.writableEnded).toBe(true);
        if (removeFails) throw new Error('remove unavailable');
      });
      await start('', false);
      expect(stream.writableEnded).toBe(true);
      expect(h.remove).toHaveBeenCalledWith({ force: true });
      const destroyed = { status: 'destroyed', destroyedAt: expect.any(Date) };
      if (removeFails) expect(h.updates).not.toContainEqual(destroyed);
      else expect(h.updates).toContainEqual(destroyed);
      expect(ws.readyState).toBe(3);
      expect(ws.send).toHaveBeenCalledWith(
        JSON.stringify({ type: 'error', message: 'Failed to start login container' }),
      );
      expect(vi.getTimerCount()).toBe(0);
    },
  );

  it.each([false, true])(
    'handles a stream error while container start is still pending (bound: %s)',
    async (bound) => {
      let finish!: () => void;
      h.start.mockImplementationOnce(
        () =>
          new Promise<void>((resolve) => {
            finish = resolve;
          }),
      );
      await start('', false);
      expect(h.start).toHaveBeenCalledOnce();
      const failure = bound
        ? new DrizzleQueryError('select $1', [TOKEN], new Error(TOKEN))
        : new Error('attach socket failed');
      // EventEmitter throws here on the old code: no error listener exists yet.
      try {
        expect(() => stream.emit('error', failure)).not.toThrow();
        await settle();
        expect(stream.writableEnded).toBe(true);
        expect(h.remove).toHaveBeenCalledOnce();
        expect(ws.readyState).toBe(3);
        const errorFrame = {
          type: 'error',
          message: bound ? 'Database operation failed' : failure.message,
        };
        expect(ws.send.mock.calls.some(([raw]) => raw === JSON.stringify(errorFrame))).toBe(true);
      } finally {
        finish();
        await settle();
      }
      expect(stream.listenerCount('data')).toBe(0);
      expect(h.remove).toHaveBeenCalledOnce();
      expect(vi.getTimerCount()).toBe(0);
      if (bound) {
        assertNoCredentialText(TOKEN);
        expect(JSON.stringify(ws.send.mock.calls).includes(TOKEN)).toBe(false);
      }
    },
  );

  it.each(['attach', 'start'])('ends the stream when cancelled during %s', async (stage) => {
    if (stage === 'attach')
      h.attach.mockImplementationOnce(async () => {
        ws.close();
        return stream;
      });
    else
      h.start.mockImplementationOnce(async () => {
        ws.close();
      });
    await start('', false);
    expect(stream.writableEnded).toBe(true);
    expect(h.remove).toHaveBeenCalledOnce();
    expect(stream.listenerCount('data')).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('cleans up the stream and heartbeat if session timer setup fails', async () => {
    const timeout = globalThis.setTimeout;
    vi.spyOn(globalThis, 'setTimeout').mockImplementation(((
      ...args: Parameters<typeof setTimeout>
    ) => {
      if (args[1] === 10 * 60 * 1000) throw new Error('timer unavailable');
      return timeout(...args);
    }) as typeof setTimeout);
    try {
      await start('', false);
      expect(stream.writableEnded).toBe(true);
      expect(h.remove).toHaveBeenCalledOnce();
      expect(ws.readyState).toBe(3);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.mocked(globalThis.setTimeout).mockRestore();
    }
  });
});

describe('CLI login banner lock watch', () => {
  const frames = () => ws.send.mock.calls.map(([raw]) => JSON.parse(raw));

  it('reports a lost lock and closes the session', async () => {
    await start();
    h.assertAuth.mockRejectedValue(new Error('lost'));
    await vi.advanceTimersByTimeAsync(1_000);
    await settle();
    expect(frames()).toContainEqual({
      type: 'error',
      message: 'Authentication changed. Retry the login.',
    });
  });

  it('does not report lock loss while startup releases authentication with the socket still open', async () => {
    let rejectAttach!: (err: Error) => void;
    let rejectCheck!: (err: Error) => void;
    let finishRelease!: () => void;
    h.attach.mockImplementationOnce(
      () =>
        new Promise((_, reject) => {
          rejectAttach = reject;
        }),
    );
    h.releaseAuth.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          finishRelease = resolve;
        }),
    );
    await start('', false);
    h.assertAuth.mockImplementationOnce(
      () =>
        new Promise<void>((_, reject) => {
          rejectCheck = reject;
        }),
    );
    await vi.advanceTimersByTimeAsync(1_000);
    rejectAttach(new Error('attach refused'));
    await settle();
    expect(h.releaseAuth).toHaveBeenCalledOnce();
    expect(ws.readyState).toBe(1);
    rejectCheck(new Error('lock released'));
    await settle();
    expect(frames()).not.toContainEqual({
      type: 'error',
      message: 'Authentication changed. Retry the login.',
    });
    expect(h.log.warn).not.toHaveBeenCalledWith(
      expect.anything(),
      'login authentication lock lost; stopping session',
    );
    finishRelease();
    await settle();
    expect(frames()).toContainEqual({
      type: 'error',
      message: 'Failed to attach to login container',
    });
  });

  it('does not report a lost lock for a check still running when the session ends', async () => {
    await start();
    let reject!: (err: Error) => void;
    h.assertAuth.mockImplementation(() => new Promise<void>((_, r) => (reject = r)));
    await vi.advanceTimersByTimeAsync(1_000);
    expect(h.assertAuth).toHaveBeenCalled();
    // The session ends on its own (socket still open): cleanup releases the lock while the
    // check is in flight, and the check then rejects as released.
    stream.emit('end');
    reject(new Error('CLI authentication lock was lost; retry the operation'));
    await settle();
    expect(JSON.stringify(frames())).not.toContain('Authentication changed');
    expect(h.log.warn).not.toHaveBeenCalledWith(
      expect.anything(),
      'login authentication lock lost; stopping session',
    );
  });
});

describe('CLI login banner antigravity PTY size', () => {
  const SIZE = { h: 40, w: 120 };

  it('sizes the PTY at 250 ms and again at 1200 ms while the session is alive', async () => {
    providerName = 'antigravity';
    await start();
    await vi.advanceTimersByTimeAsync(249);
    expect(h.resize).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(h.resize.mock.calls).toEqual([[SIZE]]);
    await vi.advanceTimersByTimeAsync(949);
    expect(h.resize.mock.calls.length).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(h.resize.mock.calls).toEqual([[SIZE], [SIZE]]);
  });

  it('closing the dialog before 250 ms leaves no timer and no resize', async () => {
    providerName = 'antigravity';
    await start();
    ws.close();
    await settle();
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(1500);
    expect(h.resize).not.toHaveBeenCalled();
  });

  it('closing the dialog between 250 and 1200 ms leaves one resize and no timer', async () => {
    providerName = 'antigravity';
    await start();
    await vi.advanceTimersByTimeAsync(250);
    ws.close();
    await settle();
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(1500);
    expect(h.resize.mock.calls).toEqual([[SIZE]]);
  });
});

describe('CLI login banner token paste', () => {
  // The Enter is its own write 150 ms after the code, so the CLI's input registers the paste first.
  // A write to a stream that has ended does not throw: it is an 'error' event on that stream.
  function watchStream() {
    const errors: unknown[] = [];
    stream.on('error', (err) => errors.push(err));
    const write = vi.spyOn(stream, 'write');
    return {
      codes: () => write.mock.calls.map(([chunk]) => chunk === CODE),
      enters: () => write.mock.calls.filter(([chunk]) => chunk === '\r').length,
      errors: () => errors.length,
    };
  }

  it('writes the code, then Enter 150 ms later', async () => {
    await start();
    const seen = watchStream();
    await paste();
    expect(seen.codes()).toEqual([true]);
    await vi.advanceTimersByTimeAsync(149);
    expect(seen.enters()).toBe(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(seen.enters()).toBe(1);
    expect(seen.errors()).toBe(0);
  });

  it.each(['the dialog closes', 'the stream ends'])(
    'writes no Enter to the ended stream when %s before it is due',
    async (when) => {
      await start();
      const seen = watchStream();
      await paste();
      if (when === 'the stream ends') stream.emit('end');
      else ws.close();
      await settle();
      expect(stream.writableEnded).toBe(true);
      expect(vi.getTimerCount()).toBe(0);
      await vi.advanceTimersByTimeAsync(150);
      expect(seen.enters()).toBe(0);
      expect(seen.errors()).toBe(0);
    },
  );
});

// beforeEach fakes the global setImmediate; a real event-loop turn needs the original.
const realSetImmediate = setImmediate;

describe('CLI login banner client frames', () => {
  // Valid JSON that is not an object: ignored, as text that is not JSON already is.
  const FRAMES = ['null', '[]', '[{"type":"ping"}]', '"ping"', '5', 'true'];

  it.each(FRAMES)(
    'ignores %s: the listener resolves and the session is unchanged',
    async (json) => {
      await start();
      const listeners = ws.listeners('message') as Array<(raw: Buffer) => Promise<void>>;
      expect(listeners).toHaveLength(1);
      const sent = ws.send.mock.calls.length;
      const timers = vi.getTimerCount();
      const write = vi.spyOn(stream, 'write');
      await expect(listeners[0]!(Buffer.from(json))).resolves.toBeUndefined();
      expect(ws.send).toHaveBeenCalledTimes(sent);
      expect(write).not.toHaveBeenCalled();
      expect(h.remove).not.toHaveBeenCalled();
      expect(ws.readyState).toBe(1);
      expect(vi.getTimerCount()).toBe(timers);
    },
  );

  it.each(FRAMES)('ignores %s: no unhandled rejection through the socket', async (json) => {
    await start();
    const unhandled: unknown[] = [];
    const collect = (reason: unknown) => unhandled.push(reason);
    process.on('unhandledRejection', collect);
    try {
      ws.emit('message', Buffer.from(json));
      await settle();
      await new Promise((resolve) => realSetImmediate(resolve));
    } finally {
      process.off('unhandledRejection', collect);
    }
    expect(unhandled).toHaveLength(0);
  });

  it('keeps serving: after all of them a ping gets exactly one pong', async () => {
    await start();
    const sent = ws.send.mock.calls.length;
    for (const json of [...FRAMES, '{"type":"ping"}']) ws.emit('message', Buffer.from(json));
    await settle();
    const frames = ws.send.mock.calls.slice(sent).map(([text]) => JSON.parse(text));
    expect(JSON.stringify(frames) === '[{"type":"pong"}]').toBe(true);
  });
});

describe('CLI login banner auth URL chunking', () => {
  // Synthetic, ~200 characters, hard-wrapped at 80 columns the way the CLI's PTY prints it.
  const CLAUDE_URL =
    'https://claude.ai/oauth/authorize?code=true&client_id=synthetic-client-id' +
    '&response_type=code&redirect_uri=https%3A%2F%2Fexample.invalid%2Fcb' +
    '&code_challenge=SyntheticChallenge0123456789&state=SyntheticState01';
  const CLAUDE_LINES = Array.from({ length: Math.ceil(CLAUDE_URL.length / 80) }, (_, i) =>
    CLAUDE_URL.slice(i * 80, (i + 1) * 80),
  );
  const AMP_CODE = 'QRST-2468';
  const CODEX_CODE = 'ABCD-12345';

  // `body` is the URL as printed (wraps and colour included) and `end` what has to follow it before
  // it is known to be complete; `codeEnd` is where a device code printed in `rest` is. `done` is the
  // offset into `raw` from which the frame is sent.
  const banner = (spec: {
    label: string;
    provider: CliProviderName;
    url: string;
    head: string;
    body?: string;
    end: string;
    rest: string;
    tokenPaste?: boolean;
    deviceCode?: string;
    codeEnd?: string;
  }) => {
    const body = spec.body ?? spec.url;
    const printed = spec.head + body + spec.end;
    const codePart =
      spec.codeEnd === undefined
        ? ''
        : spec.rest.slice(0, spec.rest.indexOf(spec.codeEnd) + spec.codeEnd.length);
    return {
      ...spec,
      body,
      raw: printed + spec.rest,
      codePart,
      done: printed.length + codePart.length,
    };
  };
  type Banner = ReturnType<typeof banner>;

  const CLAUDE = banner({
    label: 'claude-code, URL wrapped over three lines',
    provider: 'claude-code',
    url: CLAUDE_URL,
    head: "\x1b]0;Claude Code\x07Browser didn't open? Use the url below to sign in\r\n\r\n",
    body: CLAUDE_LINES.map((line) => `\x1b[34m${line}\x1b[39m`).join('\r\n'),
    end: '\r\n\r\n',
    rest: 'Paste code here if prompted > ',
    tokenPaste: true,
  });
  const CODEX = banner({
    label: 'codex device login',
    provider: 'codex',
    url: 'https://auth.openai.com/codex/device',
    head: '1. Open this link in your browser and sign in to your account\r\n   \x1b[94m',
    end: '\x1b[0m\r\n\r\n',
    rest: `2. Enter this one-time code (expires in 15 minutes)\r\n   \x1b[94m${CODEX_CODE}\x1b[0m\r\n`,
    tokenPaste: false,
    deviceCode: CODEX_CODE,
    codeEnd: `${CODEX_CODE}\x1b[0m`,
  });
  const GROK = banner({
    label: 'grok device login',
    provider: 'grok',
    url: `https://accounts.x.ai/oauth2/device?user_code=${CODE}`,
    head: '\nTo sign in, open this URL in your browser:\n\n  ',
    end: '\n\n',
    rest: `Confirm this code in your browser:\n\n  ${CODE}\n\nWaiting for authorization...\n`,
    tokenPaste: false,
    deviceCode: CODE,
  });
  const AMP_DEVICE = banner({
    label: 'amp device login',
    provider: 'amp',
    url: `https://auth.ampcode.com/device?user_code=${AMP_CODE}`,
    head: 'To log in, visit:\r\n\r\n\x1b[34m\x1b[1m',
    end: '\x1b[22m\x1b[39m\r\n\r\n',
    rest: `and confirm that the code shown matches: \x1b[1m${AMP_CODE}\x1b[22m\r\n\r\nWaiting for confirmation in the browser...\r\n`,
    tokenPaste: false,
    deviceCode: AMP_CODE,
  });
  const AMP_PASTE = banner({
    label: 'amp paste-back login',
    provider: 'amp',
    url: `https://ampcode.com/auth/cli-login?authToken=${'a'.repeat(64)}`,
    head: 'If your browser does not open automatically, visit:\r\n\r\n\x1b[34m\x1b[1m',
    end: '\x1b[22m\x1b[39m\r\n\r\n',
    rest: '',
    tokenPaste: true,
  });
  const ANTIGRAVITY = banner({
    label: 'antigravity terminal login',
    provider: 'antigravity',
    url:
      'https://accounts.google.com/o/oauth2/v2/auth?client_id=synthetic-client.example.invalid' +
      '&response_type=code&redirect_uri=urn%3Aietf%3Awg%3Aoauth%3A2.0%3Aoob' +
      '&scope=openid%20email&state=SyntheticState01',
    head: 'Sign in with Google\r\n\r\nOpen this URL in your browser:\r\n\r\n',
    end: '\r\n\r\n',
    rest: 'Enter the authorization code: ',
  });
  const banners = [CLAUDE, CODEX, GROK, AMP_DEVICE, AMP_PASTE, ANTIGRAVITY];

  const frames = () => ws.send.mock.calls.map(([raw]) => JSON.parse(raw));
  const authUrlFrames = () => frames().filter((frame) => frame.type === 'auth-url');
  // `delivered` is the output the session was given: the frame carries the device code exactly when
  // that output had it.
  function expectOneAuthUrl(b: Banner, delivered = b.raw) {
    const sent = authUrlFrames();
    expect(sent.length).toBe(1);
    expect(sent[0]?.url?.length).toBe(b.url.length);
    expect(sent[0]?.url === b.url).toBe(true);
    expect(sent[0]?.tokenPaste).toBe(b.tokenPaste);
    if (b.deviceCode) {
      const expected = delivered.includes(b.deviceCode) ? b.deviceCode : undefined;
      expect(sent[0]?.deviceCode === expected).toBe(true);
    }
    if (b.provider === 'grok') assertNoCredentialText(CODE);
    if (b.provider === 'codex') assertNoCredentialText(CODEX_CODE);
  }

  const splits = banners.flatMap((b) =>
    Array.from({ length: b.raw.length - 1 }, (_, i) => ({ ...b, k: i + 1 })),
  );
  it.each(splits)('$label: two chunks split at offset $k', async (c) => {
    providerName = c.provider;
    await start();
    stream.emit('data', Buffer.from(c.raw.slice(0, c.k)));
    expect(authUrlFrames().length).toBe(c.k >= c.done ? 1 : 0);
    stream.emit('data', Buffer.from(c.raw.slice(c.k)));
    expectOneAuthUrl(c);
  });

  it.each(banners)('$label: one byte per chunk sends once, at the terminator', async (b) => {
    providerName = b.provider;
    await start();
    const wrong: number[] = [];
    for (let i = 0; i < b.raw.length; i++) {
      stream.emit('data', Buffer.from(b.raw.charAt(i)));
      if (authUrlFrames().length !== (i + 1 >= b.done ? 1 : 0)) wrong.push(i + 1);
    }
    expect(wrong).toEqual([]);
    expectOneAuthUrl(b);
  });

  const sameChunkEnds = [
    ['a blank line', '\n\n'],
    ['CRLF CRLF', '\r\n\r\n'],
    ['a closing colour then CRLF CRLF', '\x1b[39m\r\n\r\n'],
    ['a charset designation then CRLF CRLF', '\x1b(B\r\n\r\n'],
    ['a prose line right after', '\nprose here\n'],
    ['prose on the same line', ' trailing prose'],
  ] as const;
  it.each(banners.flatMap((b) => sameChunkEnds.map(([after, tail]) => ({ ...b, after, tail }))))(
    '$label: $after in the same chunk sends at once',
    async (c) => {
      providerName = c.provider;
      await start();
      stream.emit('data', Buffer.from(c.head + c.url + c.tail + c.codePart));
      expectOneAuthUrl(c);
    },
  );

  const streamEnds = [
    ['nothing', ''],
    ['a closing colour', '\x1b[39m'],
    ['a cut escape', '\x1b[3'],
  ] as const;
  it.each(banners.flatMap((b) => streamEnds.map(([after, tail]) => ({ ...b, after, tail }))))(
    '$label: the stream ending after the URL and $after sends it, then exit',
    async (c) => {
      providerName = c.provider;
      await start();
      stream.emit('data', Buffer.from(c.head + c.body + c.tail));
      await settle();
      expect(authUrlFrames().length).toBe(0);
      stream.emit('end');
      await settle();
      expectOneAuthUrl(c, c.head + c.body + c.tail);
      const types = frames().map((frame) => frame.type);
      expect(types.indexOf('exit')).toBeGreaterThan(types.indexOf('auth-url'));
    },
  );

  const firstLineEnd = CLAUDE.body.indexOf('\r\n') + 2;
  const firstChunk = CLAUDE.head + CLAUDE.body.slice(0, firstLineEnd);
  const laterLines = CLAUDE.body.slice(firstLineEnd);

  it('sends a URL that has not visibly ended one second after it first appeared', async () => {
    providerName = 'grok';
    await start();
    stream.emit('data', Buffer.from(`${GROK.head}${GROK.url}\r\n`));
    await vi.advanceTimersByTimeAsync(999);
    expect(authUrlFrames().length).toBe(0);
    await vi.advanceTimersByTimeAsync(1);
    expectOneAuthUrl(GROK);
  });

  it('counts the second from when the URL first appeared, not from the last chunk', async () => {
    providerName = 'claude-code';
    await start();
    const idle = vi.getTimerCount();
    stream.emit('data', Buffer.from(firstChunk));
    await vi.advanceTimersByTimeAsync(600);
    stream.emit('data', Buffer.from(laterLines));
    expect(vi.getTimerCount()).toBe(idle + 1);
    await vi.advanceTimersByTimeAsync(399);
    expect(authUrlFrames().length).toBe(0);
    await vi.advanceTimersByTimeAsync(1);
    expectOneAuthUrl(CLAUDE);
  });

  it('is not held back by whitespace-free output that keeps arriving under the URL', async () => {
    providerName = 'grok';
    await start();
    stream.emit('data', Buffer.from(`${GROK.head}${GROK.url}\r\n`));
    for (let i = 0; i < 80; i++) {
      await vi.advanceTimersByTimeAsync(100);
      stream.emit('data', Buffer.from('⠋\r\n'));
    }
    const sent = authUrlFrames();
    expect(sent.length).toBe(1);
    expect(sent[0]?.url?.startsWith(GROK.url)).toBe(true);
  });

  it('cancels the wait when the URL ends in time', async () => {
    providerName = 'claude-code';
    await start();
    const idle = vi.getTimerCount();
    stream.emit('data', Buffer.from(firstChunk));
    expect(vi.getTimerCount()).toBe(idle + 1);
    await vi.advanceTimersByTimeAsync(500);
    stream.emit('data', Buffer.from(laterLines + CLAUDE.end));
    expectOneAuthUrl(CLAUDE);
    expect(vi.getTimerCount()).toBe(idle);
    await vi.advanceTimersByTimeAsync(5000);
    expect(authUrlFrames().length).toBe(1);
  });

  const codexUrlOnly = CODEX.head + CODEX.body + CODEX.end;
  const codexCutCode = CODEX.raw.slice(0, CODEX.raw.indexOf(CODEX_CODE) + CODEX_CODE.length - 1);

  it('codex: a URL with no code line after it is sent without a code one second after it first appeared', async () => {
    providerName = 'codex';
    await start();
    stream.emit('data', Buffer.from(codexUrlOnly));
    await vi.advanceTimersByTimeAsync(999);
    expect(authUrlFrames().length).toBe(0);
    await vi.advanceTimersByTimeAsync(1);
    expectOneAuthUrl(CODEX, codexUrlOnly);
  });

  it('codex: output that stops inside the code sends the code as it stands one second after the URL first appeared', async () => {
    providerName = 'codex';
    await start();
    stream.emit('data', Buffer.from(codexCutCode));
    await vi.advanceTimersByTimeAsync(999);
    expect(authUrlFrames().length).toBe(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(authUrlFrames().length).toBe(1);
    expect(authUrlFrames()[0]?.deviceCode === CODEX_CODE.slice(0, -1)).toBe(true);
    assertNoCredentialText(CODEX_CODE);
  });

  it('codex: the stream ending while the frame waits for the code sends it first, then exit', async () => {
    providerName = 'codex';
    await start();
    stream.emit('data', Buffer.from(codexUrlOnly));
    expect(authUrlFrames().length).toBe(0);
    stream.emit('end');
    await settle();
    expectOneAuthUrl(CODEX, codexUrlOnly);
    const types = frames().map((frame) => frame.type);
    expect(types.indexOf('exit')).toBeGreaterThan(types.indexOf('auth-url'));
  });

  it('codex: one timer covers an open URL that later ends without a code, counted from its first sight', async () => {
    providerName = 'codex';
    await start();
    const idle = vi.getTimerCount();
    stream.emit('data', Buffer.from(CODEX.head + CODEX.body));
    expect(vi.getTimerCount()).toBe(idle + 1);
    await vi.advanceTimersByTimeAsync(600);
    stream.emit('data', Buffer.from(CODEX.end));
    expect(authUrlFrames().length).toBe(0);
    expect(vi.getTimerCount()).toBe(idle + 1);
    await vi.advanceTimersByTimeAsync(399);
    expect(authUrlFrames().length).toBe(0);
    await vi.advanceTimersByTimeAsync(1);
    expectOneAuthUrl(CODEX, codexUrlOnly);
    expect(vi.getTimerCount()).toBe(idle);
  });

  it('codex: the wait is cleared when the code ends in time', async () => {
    providerName = 'codex';
    await start();
    const idle = vi.getTimerCount();
    stream.emit('data', Buffer.from(codexUrlOnly));
    expect(vi.getTimerCount()).toBe(idle + 1);
    await vi.advanceTimersByTimeAsync(500);
    stream.emit('data', Buffer.from(CODEX.codePart));
    expectOneAuthUrl(CODEX, codexUrlOnly + CODEX.codePart);
    expect(vi.getTimerCount()).toBe(idle);
    await vi.advanceTimersByTimeAsync(5000);
    expect(authUrlFrames().length).toBe(1);
  });

  it('codex: closing the dialog while the frame waits for the code leaves no timer behind', async () => {
    providerName = 'codex';
    await start();
    const idle = vi.getTimerCount();
    stream.emit('data', Buffer.from(codexUrlOnly));
    expect(vi.getTimerCount()).toBe(idle + 1);
    ws.close();
    await settle();
    expect(vi.getTimerCount()).toBe(0);
    stream.emit('data', Buffer.from('abc'));
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each([GROK, AMP_DEVICE])(
    '$label: a code inside the URL does not hold the frame back',
    async (b) => {
      providerName = b.provider;
      await start();
      stream.emit('data', Buffer.from(b.head + b.body + b.end));
      expectOneAuthUrl(b);
    },
  );

  it.each([CLAUDE, CODEX, GROK])(
    '$label: closing the dialog inside the URL leaves no timer behind',
    async (b) => {
      providerName = b.provider;
      await start();
      const idle = vi.getTimerCount();
      stream.emit('data', Buffer.from(b.head + b.body));
      expect(vi.getTimerCount()).toBe(idle + 1);
      ws.close();
      await settle();
      expect(vi.getTimerCount()).toBe(0);
      stream.emit('data', Buffer.from('abc'));
      expect(vi.getTimerCount()).toBe(0);
    },
  );

  it.each([AMP_DEVICE, AMP_PASTE])(
    '$label: sending the URL starts the credentials poller',
    async (b) => {
      providerName = b.provider;
      await start();
      const idle = vi.getTimerCount();
      stream.emit('data', Buffer.from(b.raw));
      expectOneAuthUrl(b);
      expect(vi.getTimerCount()).toBe(idle + 1);
      ws.close();
      await settle();
      expect(vi.getTimerCount()).toBe(0);
    },
  );

  it.each([
    [8, 0],
    [9, 1],
  ])('antigravity: a URL %i characters past its prefix sends %i frames', async (extra, count) => {
    providerName = 'antigravity';
    await start();
    stream.emit(
      'data',
      Buffer.from(`https://accounts.google.com/o/oauth2/${'a'.repeat(extra)}\n\n`),
    );
    expect(authUrlFrames().length).toBe(count);
  });

  // agy's creds poller reads its token file every second: the first read is the baseline, a later
  // one that differs is a sign-in. Here the URL shows after the baseline read, the sign-in lands 500
  // ms into the second the open URL is held, and the probe it starts stays pending past that second.
  async function signInWhileUrlHeld() {
    providerName = 'antigravity';
    const signature = (letter: string) => ({
      exitCode: 0,
      stdout: `usable\n${letter.repeat(32)}\n`,
      stderr: '',
    });
    h.exec.mockResolvedValueOnce(signature('a')).mockResolvedValue(signature('b'));
    let release!: () => void;
    h.probeGate = new Promise<void>((resolve) => {
      release = resolve;
    });
    await start();
    await vi.advanceTimersByTimeAsync(1500);
    stream.emit('data', Buffer.from(ANTIGRAVITY.head + ANTIGRAVITY.body));
    await vi.advanceTimersByTimeAsync(500);
    expect(frames().some((frame) => frame.type === 'auth-success')).toBe(true);
    expect(authUrlFrames().length).toBe(0);
    expect(h.audits).toMatchObject([
      { action: 'cli_provider.login', metadata: { source: 'volume' } },
    ]);
    return release;
  }

  it.each(['the second passes', 'the stream ends'])(
    'antigravity: no auth-url follows auth-success when %s',
    async (when) => {
      const release = await signInWhileUrlHeld();
      if (when === 'the stream ends') stream.emit('end');
      else await vi.advanceTimersByTimeAsync(1000);
      await settle();
      const types = frames().map((frame) => frame.type);
      expect(types.slice(types.indexOf('auth-success') + 1)).not.toContain('auth-url');
      release();
      await settle();
    },
  );

  const notExtracted = () =>
    h.log.info.mock.calls.filter(
      ([, message]) => message === 'antigravity oauth2 present but URL not extracted',
    ).length;

  it('antigravity: a URL that has not ended yet is not logged as one that was not extracted', async () => {
    providerName = 'antigravity';
    await start();
    const cut = ANTIGRAVITY.head.length + 60;
    stream.emit('data', Buffer.from(ANTIGRAVITY.raw.slice(0, cut)));
    expect(authUrlFrames().length).toBe(0);
    expect(notExtracted()).toBe(0);
    stream.emit('data', Buffer.from(ANTIGRAVITY.raw.slice(cut)));
    expectOneAuthUrl(ANTIGRAVITY);
    expect(notExtracted()).toBe(0);
  });

  it('antigravity: oauth2 output with no URL in it is logged as not extracted, once', async () => {
    providerName = 'antigravity';
    await start();
    stream.emit('data', Buffer.from('oauth2 consent screen\n'));
    stream.emit('data', Buffer.from('oauth2 consent screen again\n'));
    expect(authUrlFrames().length).toBe(0);
    expect(notExtracted()).toBe(1);
  });

  it('antigravity: output after the sign-in does not log the unsent URL as not extracted', async () => {
    const release = await signInWhileUrlHeld();
    await vi.advanceTimersByTimeAsync(1000);
    stream.emit('data', Buffer.from('⠋'));
    expect(authUrlFrames().length).toBe(0);
    expect(notExtracted()).toBe(0);
    release();
    await settle();
  });

  it('antigravity: output after the sign-in presses no Enter, even once the URL scrolled out', async () => {
    const release = await signInWhileUrlHeld();
    await vi.advanceTimersByTimeAsync(1000);
    const write = vi.spyOn(stream, 'write');
    // More repainted TUI output than the 64 KiB raw buffer holds pushes the URL, and its 'oauth2', out.
    stream.emit('data', Buffer.from('⠋'.repeat(70 * 1024)));
    await vi.advanceTimersByTimeAsync(1500);
    expect(write).not.toHaveBeenCalledWith('\r');
    release();
    await settle();
  });

  it('antigravity: output with no URL in it presses Enter once, 1.5 s after it stops', async () => {
    providerName = 'antigravity';
    await start();
    const write = vi.spyOn(stream, 'write');
    stream.emit('data', Buffer.from('Select a login method\n'));
    await vi.advanceTimersByTimeAsync(1499);
    expect(write).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(write.mock.calls).toEqual([['\r']]);
  });

  it('antigravity: output after the session ended arms no menu-advance timer', async () => {
    providerName = 'antigravity';
    await start();
    ws.close();
    await settle();
    expect(vi.getTimerCount()).toBe(0);
    stream.emit('data', Buffer.from('Select a login method\n'));
    expect(vi.getTimerCount()).toBe(0);
  });

  it('antigravity: oauth2 output after the session ended is not logged as not extracted', async () => {
    providerName = 'antigravity';
    await start();
    ws.close();
    await settle();
    stream.emit('data', Buffer.from('oauth2 consent screen\n'));
    expect(notExtracted()).toBe(0);
  });
});

it('an audit refusal fails the verified login before credential storage', async () => {
  await start();
  stream.emit('data', Buffer.from('https://claude.ai/oauth/authorize\n\n'));
  await paste();
  (h.db as { insert: () => never }).insert = () => {
    throw new Error('audit refused');
  };
  stream.emit('data', Buffer.from(`${TOKEN}\n\n`));
  stream.emit('end');
  await settle();
  expect(h.save).not.toHaveBeenCalled();
  expect(h.probe).toHaveBeenCalledTimes(1);
  expect(ws.send.mock.calls.some(([raw]) => JSON.parse(raw).type === 'error')).toBe(true);
  expect(ws.send.mock.calls.some(([raw]) => JSON.parse(raw).type === 'saved')).toBe(false);
});

describe('candidate verification before credential promotion', () => {
  const frameTypes = () => ws.send.mock.calls.map(([raw]) => JSON.parse(raw).type as string);
  const capture = async () => {
    await start();
    stream.emit('data', Buffer.from('https://claude.ai/oauth/authorize\n\n'));
    await paste();
    stream.emit('data', Buffer.from(`${TOKEN}\n\n`));
    await settle();
  };

  it.each([
    { ok: false, cli: { ok: false, authStatus: 'auth_expired' } },
    { ok: true, cli: { ok: true, authStatus: 'unknown' } },
    { ok: true, cli: { ok: true } },
    { ok: false, cli: { ok: true, authStatus: 'ok' } },
    { ok: true, cli: { ok: false, authStatus: 'ok' } },
    undefined,
  ])('preserves the working credential on an unverified result %#', async (result) => {
    h.probeResult = result;
    let current = 'previous-working-credential';
    h.save.mockImplementation(async (_tx, input) => {
      current = input.value;
    });
    await capture();
    expect(current === 'previous-working-credential').toBe(true);
    expect(h.probe).toHaveBeenCalledTimes(1);
    expect(h.save.mock.calls.length === 0).toBe(true);
    expect(frameTypes().includes('auth-success')).toBe(false);
    expect(ws.send.mock.calls.some(([raw]) => JSON.parse(raw).type === 'saved')).toBe(false);
    expect(ws.send.mock.calls.some(([raw]) => JSON.parse(raw).type === 'error')).toBe(true);
    assertNoCredentialText(TOKEN);
  });

  it('sends only an encrypted candidate to the probe and promotes after explicit success', async () => {
    let release!: () => void;
    h.probeGate = new Promise<void>((resolve) => {
      release = resolve;
    });
    await capture();
    expect(h.save.mock.calls.length === 0).toBe(true);
    expect(frameTypes().includes('auth-success')).toBe(false);
    stream.emit('end');
    stream.emit('data', Buffer.from(`${TOKEN}\n\n`));
    expect(frameTypes().includes('exit')).toBe(false);
    expect(h.probe).toHaveBeenCalledTimes(1);
    const payload = h.probe.mock.calls[0]?.[0];
    expect(JSON.stringify(payload).includes(TOKEN)).toBe(false);
    const { envelopeDecrypt } = await import('@haive/shared');
    const candidate = JSON.parse(envelopeDecrypt(payload.oauthCandidate, '00'.repeat(32)));
    expect(
      candidate.token === TOKEN && candidate.userId === 'user' && candidate.providerId === PROVIDER,
    ).toBe(true);
    release();
    await settle();
    expect(h.save.mock.calls.length === 1 && h.save.mock.calls[0]?.[1].value === TOKEN).toBe(true);
    expect(frameTypes().filter((type) => type === 'auth-success' || type === 'saved')).toEqual([
      'auth-success',
      'saved',
    ]);
    assertNoCredentialText(TOKEN);
  });

  it('preserves the working credential when the candidate probe throws', async () => {
    h.probeError = new Error('candidate rejected');
    await capture();
    expect(h.save.mock.calls.length === 0).toBe(true);
    expect(frameTypes().includes('auth-success')).toBe(false);
    expect(ws.send.mock.calls.some(([raw]) => JSON.parse(raw).type === 'saved')).toBe(false);
  });

  it.each(['close', 'timeout', 'revocation-handshake'] as const)(
    'ignores delayed success after session %s',
    async (why) => {
      let release!: () => void;
      h.probeGate = new Promise<void>((resolve) => {
        release = resolve;
      });
      await capture();
      expect(h.probe).toHaveBeenCalledTimes(1);
      if (why === 'close') ws.close();
      else if (why === 'revocation-handshake') ws.readyState = 2;
      else await vi.advanceTimersByTimeAsync(10 * 60 * 1000);
      await settle();
      release();
      await settle();
      expect(h.save.mock.calls.length === 0).toBe(true);
      expect(frameTypes().includes('auth-success')).toBe(false);
      expect(ws.send.mock.calls.some(([raw]) => JSON.parse(raw).type === 'saved')).toBe(false);
      expect(vi.getTimerCount()).toBe(0);
    },
  );
});

describe('login success wire persistence boundary', () => {
  const frameTypes = () => ws.send.mock.calls.map(([raw]) => JSON.parse(raw).type as string);

  it('waits for captured-token promotion commit before auth-success and saved', async () => {
    let release!: () => void;
    const commitGate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let reachedCommit!: () => void;
    const reached = new Promise<void>((resolve) => {
      reachedCommit = resolve;
    });
    let committed = false;
    const fixture = h.db as { transaction: (fn: (tx: unknown) => unknown) => Promise<unknown> };
    const transaction = fixture.transaction;
    fixture.transaction = async (fn) => {
      await transaction(fn);
      reachedCommit();
      await commitGate;
      committed = true;
    };
    await start();
    stream.emit('data', Buffer.from('https://claude.ai/oauth/authorize\n\n'));
    await paste();
    stream.emit('data', Buffer.from(`${TOKEN}\n\n`));
    await reached;
    try {
      expect(h.save.mock.calls.length === 1).toBe(true);
      expect(frameTypes().includes('auth-success') || frameTypes().includes('saved')).toBe(false);
    } finally {
      release();
      await settle();
    }
    expect(committed).toBe(true);
    expect(frameTypes().filter((type) => type === 'auth-success' || type === 'saved')).toEqual([
      'auth-success',
      'saved',
    ]);
    assertNoCredentialText(TOKEN);
  });

  it('keeps volume-login auth-success before its pending verification', async () => {
    providerName = 'grok';
    let release!: () => void;
    h.probeGate = new Promise<void>((resolve) => {
      release = resolve;
    });
    await start();
    stream.emit(
      'data',
      Buffer.from(`https://accounts.x.ai/oauth2/device?user_code=${CODE}\n\nSigned in\n`),
    );
    await settle();
    expect(h.probe).toHaveBeenCalledTimes(1);
    expect(frameTypes().filter((type) => type === 'auth-success' || type === 'saved')).toEqual([
      'auth-success',
    ]);
    stream.emit('end');
    expect(frameTypes().includes('exit')).toBe(false);
    release();
    await settle();
    expect(frameTypes().filter((type) => type === 'auth-success' || type === 'saved')).toEqual([
      'auth-success',
      'saved',
    ]);
  });
});

describe('volume login audit', () => {
  it('records a success before the post-login probe and keeps it when that probe fails', async () => {
    providerName = 'grok';
    await start();
    h.probeError = new Error('probe failed after credential write');
    stream.emit(
      'data',
      Buffer.from('https://accounts.x.ai/oauth2/device?user_code=ABCD-1234\n\nSigned in\n'),
    );
    await settle();
    expect(h.audits).toMatchObject([
      {
        action: 'cli_provider.login',
        actorUserId: 'user',
        targetId: PROVIDER,
        metadata: { source: 'volume' },
      },
    ]);
    expect(h.save).not.toHaveBeenCalled();
  });
  it('a refused row cannot undo the CLI credential and does not block its probe', async () => {
    providerName = 'grok';
    await start();
    h.auditError = true;
    stream.emit(
      'data',
      Buffer.from('https://accounts.x.ai/oauth2/device?user_code=ABCD-1234\n\nSigned in\n'),
    );
    await settle();
    expect(h.probe).toHaveBeenCalled();
    expect(
      h.log.error.mock.calls.some((args) => args.includes('failed to write audit event')),
    ).toBe(true);
  });
  it('does not audit a login without a success signal', async () => {
    providerName = 'grok';
    await start();
    stream.emit('data', Buffer.from('Waiting for login approval'));
    await settle();
    expect(h.audits).toEqual([]);
  });
});

it.each(['codex', 'amp'] as const)(
  '%s success writes exactly one volume login row',
  async (name) => {
    providerName = name;
    await start();
    const url =
      name === 'codex'
        ? 'https://auth.openai.com/codex/device'
        : 'https://auth.ampcode.com/device?user_code=ABCD-1234';
    stream.emit('data', Buffer.from(url + '\nABCD-12345\n\nSigned in\n'));
    await settle();
    expect(h.audits).toMatchObject([
      { action: 'cli_provider.login', targetId: PROVIDER, metadata: { source: 'volume' } },
    ]);
    stream.emit('data', Buffer.from('Signed in'));
    await settle();
    expect(h.audits).toHaveLength(1);
  },
);
it('amp credential-file success writes a volume login row', async () => {
  providerName = 'amp';
  h.exec
    .mockResolvedValueOnce({ exitCode: 0, stdout: 'baseline', stderr: '' })
    .mockResolvedValue({ exitCode: 0, stdout: 'changed', stderr: '' });
  await start();
  stream.emit('data', Buffer.from('https://auth.ampcode.com/device?user_code=ABCD-1234\n\n'));
  await vi.advanceTimersByTimeAsync(2500);
  expect(h.audits).toMatchObject([{ action: 'cli_provider.login', targetId: PROVIDER }]);
});

describe('login generation and lock lifecycle', () => {
  it('rejects a conflicting login before creating any container', async () => {
    h.authBusy = true;
    const socket = await start('', false);
    expect(h.upgrade).toHaveBeenCalledOnce();
    expect(ws.close).toHaveBeenCalledWith(CLI_LOGIN_CLOSE_CODES.AUTH_BUSY);
    expect(ws.listenerCount('error')).toBe(1);
    expect(socket.write).not.toHaveBeenCalled();
    expect(h.releaseAuth).not.toHaveBeenCalled();
    expect(h.attach).not.toHaveBeenCalled();
    expect(h.start).not.toHaveBeenCalled();
  });
  it('an abandoned login releases its lock without advancing generation', async () => {
    providerName = 'grok';
    await start();
    ws.close();
    await settle();
    expect(h.releaseAuth).toHaveBeenCalledOnce();
    expect(h.updates.some((v) => v.authGeneration)).toBe(false);
  });
  it('keeps the lock across a close between volume credential write and completion stamp', async () => {
    providerName = 'grok';
    await start();
    let resume!: () => void;
    h.stampGate = new Promise<void>((resolve) => {
      resume = resolve;
    });
    stream.emit(
      'data',
      Buffer.from('https://accounts.x.ai/oauth2/device?user_code=ABCD-1234\n\nSigned in\n'),
    );
    await settle();
    ws.close();
    await settle();
    expect(h.releaseAuth).not.toHaveBeenCalled();
    resume();
    await settle();
    expect(h.updates.some((v) => typeof v.authGeneration === 'string')).toBe(true);
    expect(h.releaseAuth).toHaveBeenCalledOnce();
  });
});

it('releases an abandoned login while its Redis enqueue is still pending, without starting a late container', async () => {
  let resume!: () => void;
  h.loginEnqueueGate = new Promise<void>((resolve) => {
    resume = resolve;
  });
  await start('', false);
  ws.close();
  await settle();
  expect(h.releaseAuth).toHaveBeenCalledOnce();
  expect(h.updates.some((v) => v.authGeneration)).toBe(false);
  resume();
  await settle();
  expect(h.start).not.toHaveBeenCalled();
});

it('retains the volume-login audit if the completion stamp fails', async () => {
  providerName = 'grok';
  await start();
  h.stampError = true;
  stream.emit(
    'data',
    Buffer.from('https://accounts.x.ai/oauth2/device?user_code=ABCD-1234\n\nSigned in\n'),
  );
  await settle();
  expect(h.audits).toMatchObject([{ action: 'cli_provider.login', targetId: PROVIDER }]);
  expect(h.probe).not.toHaveBeenCalled();
  expect(h.releaseAuth).toHaveBeenCalledOnce();
});
it('keeps the lock across a close while the volume-login audit is pending', async () => {
  providerName = 'grok';
  await start();
  let resume!: () => void;
  h.auditGate = new Promise<void>((resolve) => {
    resume = resolve;
  });
  stream.emit(
    'data',
    Buffer.from('https://accounts.x.ai/oauth2/device?user_code=ABCD-1234\n\nSigned in\n'),
  );
  await settle();
  ws.close();
  await settle();
  expect(h.releaseAuth).not.toHaveBeenCalled();
  resume();
  await settle();
  expect(h.audits).toHaveLength(1);
  expect(h.updates.some((v) => typeof v.authGeneration === 'string')).toBe(true);
  expect(h.releaseAuth).toHaveBeenCalledOnce();
});

it('refuses a login when its settings change between the provider read and auth lock', async () => {
  const db = h.db as any;
  h.onAuthLock = async () => {
    db.query.cliProviders.findFirst.mockResolvedValue({
      id: PROVIDER,
      userId: 'user',
      name: providerName,
      authMode: 'subscription',
      isolateAuth: true,
      envVars: {},
    });
  };
  const socket = await start('', false);
  expect(h.upgrade).toHaveBeenCalledOnce();
  expect(ws.close).toHaveBeenCalledWith(CLI_LOGIN_CLOSE_CODES.SETTINGS_CHANGED);
  expect(ws.listenerCount('error')).toBe(1);
  expect(socket.write).not.toHaveBeenCalled();
  expect(h.releaseAuth.mock.invocationCallOrder[0]).toBeLessThan(
    h.upgrade.mock.invocationCallOrder[0]!,
  );
  expect(h.attach).not.toHaveBeenCalled();
  expect(h.start).not.toHaveBeenCalled();
  expect(h.releaseAuth).toHaveBeenCalledOnce();
});

it.each(['paste-enter', 'menu-enter'] as const)(
  'checks lock ownership again before delayed %s input',
  async (phase) => {
    if (phase === 'menu-enter') providerName = 'antigravity';
    await start();
    const write = vi.spyOn(stream, 'write');
    if (phase === 'paste-enter') await paste();
    else {
      stream.emit('data', Buffer.from('Select a login method\n'));
      await vi.advanceTimersByTimeAsync(1000);
    }
    write.mockClear();
    h.assertAuth.mockRejectedValue(new Error('authentication lock lost'));
    await vi.advanceTimersByTimeAsync(phase === 'paste-enter' ? 150 : 500);
    await settle();
    expect(write).not.toHaveBeenCalled();
    expect(h.releaseAuth).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  },
);

it('refuses promotion when the auth connection was lost during candidate verification', async () => {
  let resume!: () => void;
  h.probeGate = new Promise<void>((resolve) => {
    resume = resolve;
  });
  await start();
  stream.emit('data', Buffer.from('https://claude.ai/oauth/authorize\n\n'));
  await paste();
  stream.emit('data', Buffer.from(`${TOKEN}\n\n`));
  await settle();
  h.assertAuth.mockRejectedValue(new Error('authentication lock lost'));
  resume();
  await settle();
  expect(h.save).not.toHaveBeenCalled();
  expect(h.releaseAuth).toHaveBeenCalledOnce();
  expect(h.updates.some((v) => v.authGeneration)).toBe(false);
});

it('stops an idle login when its auth backend is lost and refuses later input', async () => {
  await start();
  const write = vi.spyOn(stream, 'write');
  h.assertAuth.mockRejectedValue(new Error('authentication lock lost'));
  await vi.advanceTimersByTimeAsync(1_000);
  await settle();
  expect(h.remove).toHaveBeenCalledOnce();
  expect(h.releaseAuth).toHaveBeenCalledOnce();
  ws.emit('message', Buffer.from(JSON.stringify({ type: 'input', data: 'late-input' })));
  await settle();
  expect(write).not.toHaveBeenCalled();
  expect(vi.getTimerCount()).toBe(0);
});

it.each(['enqueue', 'attach', 'start'] as const)(
  'bounds the pre-container auth hold while %s is stalled',
  async (phase) => {
    let resume!: () => void;
    const gate = new Promise<void>((resolve) => {
      resume = resolve;
    });
    if (phase === 'enqueue') h.loginEnqueueGate = gate;
    if (phase === 'attach')
      h.attach.mockImplementation(async () => {
        await gate;
        return stream;
      });
    if (phase === 'start')
      h.start.mockImplementation(async () => {
        await gate;
      });
    await start('', false);
    try {
      await vi.advanceTimersByTimeAsync(2 * 60 * 1000);
      await settle();
      expect(ws.readyState).toBe(3);
      expect(h.releaseAuth).toHaveBeenCalledOnce();
    } finally {
      resume();
      await settle();
    }
    if (phase !== 'start') expect(h.start).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  },
);

it.each(['close', 'timeout'])('owns a late attach stream after startup %s', async (reason) => {
  let resume!: () => void;
  h.attach.mockImplementationOnce(
    () =>
      new Promise<Duplex>((resolve) => {
        resume = () => resolve(stream);
      }),
  );
  await start('', false);
  if (reason === 'close') ws.close();
  else await vi.advanceTimersByTimeAsync(2 * 60 * 1000);
  await settle();
  resume();
  await settle();
  expect(() => stream.emit('error', new Error('late attach socket failed'))).not.toThrow();
  expect(stream.destroyed).toBe(true);
  expect(h.start).not.toHaveBeenCalled();
  expect(h.releaseAuth).toHaveBeenCalledOnce();
  expect(vi.getTimerCount()).toBe(0);
});

it('releases the auth hold after bounded Docker teardown and observes a late removal safely', async () => {
  await start();
  let resume!: () => void;
  h.remove.mockImplementation(
    () =>
      new Promise<void>((resolve) => {
        resume = resolve;
      }),
  );
  ws.close();
  await settle();
  try {
    await vi.advanceTimersByTimeAsync(29_999);
    expect(h.releaseAuth).not.toHaveBeenCalled();
    expect(h.leaseEval).toHaveBeenCalledWith(
      expect.stringContaining('pexpire'),
      1,
      expect.any(String),
      expect.any(String),
      60_000,
    );
    expect(h.leaseEval).not.toHaveBeenCalledWith(
      expect.stringContaining("'del'"),
      1,
      expect.any(String),
      expect.any(String),
    );
    await vi.advanceTimersByTimeAsync(1);
    await settle();
    expect(h.leaseEval).toHaveBeenCalledWith(
      expect.stringContaining("'del'"),
      1,
      expect.any(String),
      expect.any(String),
    );
    expect(h.releaseAuth).toHaveBeenCalledOnce();
    expect(h.updates.some((v) => v.status === 'destroyed')).toBe(false);
    expect(
      h.log.warn.mock.calls.some(
        ([, message]) =>
          message === 'login removal unconfirmed; retaining row for the worker reaper',
      ),
    ).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    resume();
    await settle();
  }
  expect(h.updates.some((v) => v.status === 'destroyed')).toBe(true);
  expect(h.releaseAuth).toHaveBeenCalledOnce();
});

it('owns a renewable lease before queueing a login container and drops it on auth release', async () => {
  await start();
  expect(h.leaseSet).toHaveBeenCalledOnce();
  expect(h.loginPayload?.leaseId).toEqual(expect.any(String));
  await vi.advanceTimersByTimeAsync(20_000);
  expect(h.leaseEval).toHaveBeenCalled();
  ws.close();
  await settle();
  expect(h.releaseAuth).toHaveBeenCalledOnce();
  const calls = h.leaseEval.mock.calls.length;
  await vi.advanceTimersByTimeAsync(60_000);
  expect(h.leaseEval).toHaveBeenCalledTimes(calls);
});

it('keeps the login through one failed lease renewal', async () => {
  await start();
  h.leaseEval.mockRejectedValueOnce(new Error('Redis timeout'));
  await vi.advanceTimersByTimeAsync(20_000);
  await settle();
  expect(h.remove).not.toHaveBeenCalled();
  expect(h.releaseAuth).not.toHaveBeenCalled();
  expect(ws.readyState).not.toBe(3);
});

it('stops the login when its lease cannot be renewed', async () => {
  await start();
  h.leaseEval.mockRejectedValue(new Error('Redis unavailable'));
  await vi.advanceTimersByTimeAsync(60_000);
  await settle();
  expect(h.remove).toHaveBeenCalledOnce();
  expect(h.releaseAuth).toHaveBeenCalledOnce();
  expect(ws.readyState).toBe(3);
});

it('drops a lease whose initial write returns after the socket released authentication', async () => {
  let finish!: (value: string) => void;
  h.leaseSet.mockImplementationOnce(
    () =>
      new Promise<string>((resolve) => {
        finish = resolve;
      }),
  );
  await start('', false);
  ws.close();
  await settle();
  expect(h.releaseAuth).toHaveBeenCalledOnce();
  finish('OK');
  await settle();
  expect(h.loginPayload).toBeUndefined();
  expect(h.leaseEval).toHaveBeenCalledOnce();
  const calls = h.leaseEval.mock.calls.length;
  await vi.advanceTimersByTimeAsync(60_000);
  expect(h.leaseEval).toHaveBeenCalledTimes(calls);
});

describe('antigravity credential layouts', () => {
  it('keeps existing credentials as a first-read baseline until they change', async () => {
    providerName = 'antigravity';
    const baseline = randomBytes(16).toString('hex');
    h.exec.mockResolvedValue({ exitCode: 0, stdout: `usable\n${baseline}`, stderr: '' });
    await start();
    await vi.advanceTimersByTimeAsync(2000);
    expect(ws.send.mock.calls.some(([raw]) => JSON.parse(raw).type === 'auth-success')).toBe(false);
    h.exec.mockResolvedValue({
      exitCode: 0,
      stdout: `usable\n${randomBytes(16).toString('hex')}`,
      stderr: '',
    });
    await vi.advanceTimersByTimeAsync(1000);
    expect(ws.send.mock.calls.some(([raw]) => JSON.parse(raw).type === 'auth-success')).toBe(true);
  });

  it.each([
    'removal',
    'session-only',
    'unified-only',
    'old-unified-only',
    'empty-read',
    'remove-old-from-both',
    'remove-pair-from-both',
    'stale-unified-marker',
    'old-stale-unified-marker',
  ])('does not confirm %s; confirms a newly completed pair', async (mode) => {
    const home = await mkdtemp(join(tmpdir(), 'agy-signature-'));
    try {
      const dir = join(home, '.gemini', 'antigravity-cli');
      await mkdir(dir, { recursive: true });
      const old = join(dir, 'antigravity-oauth-token');
      const unified = `${old}-unified`;
      const session = `${unified}-session`;
      providerName = 'antigravity';
      if (
        mode === 'removal' ||
        mode === 'empty-read' ||
        mode.startsWith('old-') ||
        mode.includes('both')
      )
        await writeFile(old, randomBytes(24).toString('hex'));
      if (mode.includes('marker')) await writeFile(unified, randomBytes(24).toString('hex'));
      if (mode.includes('both')) {
        await writeFile(unified, randomBytes(24).toString('hex'));
        await writeFile(session, '');
      }
      h.exec.mockImplementation(async (_docker, _id, command: string[]) => ({
        exitCode: 0,
        stdout: execFileSync(command[0]!, command.slice(1), {
          env: { PATH: process.env.PATH, HOME: home },
          encoding: 'utf8',
        }),
        stderr: '',
      }));
      if (mode === 'empty-read')
        h.exec.mockResolvedValueOnce({ exitCode: 0, stdout: '', stderr: '' });
      await start();
      await vi.advanceTimersByTimeAsync(1000);
      if (mode === 'removal' || mode === 'remove-old-from-both') await rm(old);
      if (mode === 'remove-pair-from-both') await rm(session);
      if (mode === 'session-only' || mode.includes('marker')) await writeFile(session, '');
      if (mode === 'unified-only' || mode === 'old-unified-only')
        await writeFile(unified, randomBytes(24).toString('hex'));
      await vi.advanceTimersByTimeAsync(2000);
      expect(ws.send.mock.calls.some(([raw]) => JSON.parse(raw).type === 'auth-success')).toBe(
        false,
      );
      if (mode === 'session-only' || mode === 'unified-only') {
        expect(
          h.log.info.mock.calls.some(
            ([data, msg]) =>
              msg === 'antigravity creds baseline captured' && data.present === false,
          ),
        ).toBe(true);
      }
      // For the old-token control, complete the same pending token with only its marker.
      if (mode !== 'old-unified-only') await writeFile(unified, randomBytes(24).toString('hex'));
      await writeFile(session, '');
      await vi.advanceTimersByTimeAsync(1000);
      expect(ws.send.mock.calls.some(([raw]) => JSON.parse(raw).type === 'auth-success')).toBe(
        true,
      );
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });
  it('confirms an old-file-only credential write with the real command', async () => {
    const home = await mkdtemp(join(tmpdir(), 'agy-signature-'));
    try {
      const dir = join(home, '.gemini', 'antigravity-cli');
      await mkdir(dir, { recursive: true });
      const file = join(dir, 'antigravity-oauth-token');
      await writeFile(file, randomBytes(24).toString('hex'));
      providerName = 'antigravity';
      h.exec.mockImplementation(async (_docker, _id, command: string[]) => ({
        exitCode: 0,
        stdout: execFileSync(command[0]!, command.slice(1), {
          env: { PATH: process.env.PATH, HOME: home },
          encoding: 'utf8',
        }),
        stderr: '',
      }));
      await start();
      await vi.advanceTimersByTimeAsync(2000);
      expect(ws.send.mock.calls.some(([raw]) => JSON.parse(raw).type === 'auth-success')).toBe(
        false,
      );
      await writeFile(file, randomBytes(24).toString('hex'));
      await vi.advanceTimersByTimeAsync(1000);
      expect(ws.send.mock.calls.some(([raw]) => JSON.parse(raw).type === 'auth-success')).toBe(
        true,
      );
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });
  it('does not confirm Amp removal; confirms a new credential file', async () => {
    const home = await mkdtemp(join(tmpdir(), 'amp-signature-'));
    try {
      const dir = join(home, '.config', 'amp');
      await mkdir(dir, { recursive: true });
      const file = join(dir, 'secrets.json');
      await writeFile(file, randomBytes(24).toString('hex'));
      providerName = 'amp';
      h.exec.mockImplementation(async (_docker, _id, command: string[]) => ({
        exitCode: 0,
        stdout: execFileSync(command[0]!, command.slice(1), {
          env: { PATH: process.env.PATH, HOME: home },
          encoding: 'utf8',
        }),
        stderr: '',
      }));
      await start();
      // Amp arms its poller when it prints its approval URL.
      stream.emit(
        'data',
        Buffer.from(
          'https://auth.ampcode.com/device?user_code=' + randomBytes(8).toString('hex') + '\n\n',
        ),
      );
      await vi.advanceTimersByTimeAsync(2000);
      expect(h.log.info.mock.calls.some(([, msg]) => msg === 'amp creds baseline captured')).toBe(
        true,
      );
      await rm(file);
      await vi.advanceTimersByTimeAsync(2000);
      expect(h.exec).toHaveBeenCalled();
      expect(ws.send.mock.calls.some(([raw]) => JSON.parse(raw).type === 'auth-success')).toBe(
        false,
      );
      await writeFile(file, randomBytes(24).toString('hex'));
      await vi.advanceTimersByTimeAsync(1000);
      expect(ws.send.mock.calls.some(([raw]) => JSON.parse(raw).type === 'auth-success')).toBe(
        true,
      );
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });
});

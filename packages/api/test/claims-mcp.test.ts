import { logger } from '@haive/shared/logger';
import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { signTaskToken } from '@haive/shared/task-token';
import { configService } from '@haive/shared';
import { createApiApp } from '../src/index.js';
import { SANDBOX_BODY_LIMIT_BYTES } from '../src/middleware/sandbox-body-limit.js';
const h = vi.hoisted(() => ({ lookup: vi.fn(), admit: vi.fn() }));
vi.mock('../src/db.js', () => ({
  getDb: () => ({ query: { cliInvocations: { findFirst: h.lookup } } }),
}));
vi.mock('@haive/shared/task-claims', async (original) => ({
  ...(await original<typeof import('@haive/shared/task-claims')>()),
  admitAnnouncement: h.admit,
}));
const app = createApiApp('http://localhost:3000');
const key = 'ab'.repeat(32);
const ids = { taskId: randomUUID(), taskStepId: randomUUID(), cliInvocationId: randomUUID() };
const run = {
  ...ids,
  id: ids.cliInvocationId,
  endedAt: null,
  supersededAt: null,
  startedAt: new Date(),
};
const signed = signTaskToken({ ...ids, aud: 'claims-mcp' }, key);
const body = {
  tool: 'announce',
  arguments: { paths: ['a'], componentIds: [], kind: 'rename', summary: 'CANARY' },
};
const post = (token = '', text = JSON.stringify(body), origin?: string) =>
  app.request('/claims-mcp/call', {
    method: 'POST',
    headers: {
      cookie: 'access=ignored',
      authorization: 'Bearer ' + token,
      'content-type': 'application/json',
      ...(origin ? { origin } : {}),
    },
    body: text,
  });
beforeEach(() => {
  vi.stubEnv('CONFIG_ENCRYPTION_KEY', key);
  vi.spyOn(configService, 'get').mockResolvedValue(null);
  vi.spyOn(configService, 'getFresh').mockResolvedValue(null);
  h.lookup.mockResolvedValue(run);
  h.admit.mockResolvedValue('accepted');
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.clearAllMocks();
});
it('refuses another origin, oversized bodies, sessions, task-only, expired and wrong-audience tokens before lookup', async () => {
  expect((await post(signed, '{', 'http://localhost:3002')).status).toBe(403);
  expect((await post(signed, 'x'.repeat(SANDBOX_BODY_LIMIT_BYTES + 1))).status).toBe(413);
  for (const token of [
    '',
    signTaskToken({ aud: 'claims-mcp', taskId: ids.taskId }, key),
    signTaskToken({ ...ids, aud: 'claims-mcp', ttlSeconds: -1 }, key),
    signTaskToken({ ...ids, aud: 'custom-mcp' }, key),
  ]) {
    expect((await post(token)).status).toBe(401);
  }
  expect(h.lookup).not.toHaveBeenCalled();
});
it('requires the exact started live run', async () => {
  for (const patch of [
    { taskId: randomUUID() },
    { taskStepId: randomUUID() },
    { id: randomUUID() },
    { endedAt: new Date() },
    { startedAt: null },
    { supersededAt: new Date() },
  ]) {
    h.lookup.mockResolvedValueOnce({ ...run, ...patch });
    expect((await post(signed)).status).toBe(401);
  }
  expect(h.admit).not.toHaveBeenCalled();
});
it('uses constant responses and never reflects the body or a failure cause', async () => {
  expect((await post(signed, '{')).status).toBe(400);
  const result = await post(signed);
  expect(result.status).toBe(200);
  expect(await result.json()).toEqual({ text: 'Accepted.' });
  expect(h.admit).toHaveBeenCalledWith(expect.anything(), ids, body);
  for (const [code, status] of [
    ['invalid-arguments', 400],
    ['not-allowed', 403],
    ['limit-reached', 429],
    ['unavailable', 503],
  ] as const) {
    h.admit.mockResolvedValueOnce(code);
    const r = await post(signed);
    expect(r.status).toBe(status);
    expect(await r.json()).toEqual({ code });
  }
  h.lookup.mockRejectedValueOnce(new Error('CANARY'));
  expect(await (await post(signed)).json()).toEqual({ code: 'unavailable' });
});

it('logs refusal codes and safe lookup diagnostics without the bearer or arguments', async () => {
  const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});
  const info = vi.spyOn(logger, 'info').mockImplementation(() => {});
  h.lookup.mockRejectedValueOnce(Object.assign(new Error('CANARY'), { code: '55P03' }));
  expect((await post(signed)).status).toBe(503);
  expect(warn).toHaveBeenCalledWith({ ...ids, name: 'Error', code: '55P03' }, expect.any(String));
  expect(info).toHaveBeenCalledWith({ ...ids, code: 'unavailable' }, expect.any(String));
  expect((await post()).status).toBe(401);
  expect(info).toHaveBeenCalledWith({ code: 'invalid-token' }, expect.any(String));
  const logs = JSON.stringify([warn.mock.calls, info.mock.calls]);
  expect(logs).not.toContain(signed);
  expect(logs).not.toMatch(/CANARY|paths/);
});

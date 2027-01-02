import { Hono } from 'hono';
import { eq } from 'drizzle-orm';
import { schema } from '@haive/database';
import { admitAnnouncement } from '@haive/shared/task-claims';
import { type AppEnv } from '../context.js';
import { getDb } from '../db.js';
import { assertInvocationLive, claimsFromBearer } from '../lib/task-call-auth.js';
import { sandboxBodyLimit } from '../middleware/sandbox-body-limit.js';

const status = {
  'invalid-token': 401,
  'invocation-not-live': 401,
  'invalid-arguments': 400,
  'not-allowed': 403,
  'limit-reached': 429,
  unavailable: 503,
} as const;
// Keep a fixed set of process counters independent of tool names, arguments and task ids.
const refusals = new Map<number, number>();
export const claimRefusalCount = (status: number) => refusals.get(status) ?? 0;
export const claimsMcpRoutes = new Hono<AppEnv>();
claimsMcpRoutes.post(
  '/call',
  async (c, next) => {
    await next();
    const code = c.res.status;
    if (code >= 400)
      refusals.set(code, Math.min(Number.MAX_SAFE_INTEGER, claimRefusalCount(code) + 1));
  },
  sandboxBodyLimit,
  async (c) => {
    const refuse = (code: keyof typeof status) => c.json({ code }, status[code]);
    let caller;
    try {
      caller = claimsFromBearer(c.req.header('authorization'), 'claims-mcp');
    } catch {
      return refuse('invalid-token');
    }
    try {
      const db = getDb();
      const run = await db.query.cliInvocations.findFirst({
        where: eq(schema.cliInvocations.id, caller.cliInvocationId),
        columns: {
          id: true,
          taskId: true,
          taskStepId: true,
          startedAt: true,
          endedAt: true,
          supersededAt: true,
        },
      });
      try {
        assertInvocationLive(run, caller);
      } catch {
        return refuse('invocation-not-live');
      }
      if (run.id !== caller.cliInvocationId || !run.startedAt) return refuse('invocation-not-live');
      const body: unknown = await c.req.json().catch(() => null);
      if (!body) return refuse('invalid-arguments');
      const result = await admitAnnouncement(db, caller, body);
      return result === 'accepted' ? c.json({ text: 'Accepted.' }) : refuse(result);
    } catch {
      return refuse('unavailable');
    }
  },
);

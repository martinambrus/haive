import { logger, safeErrorDetails } from '@haive/shared/logger';
import { Hono } from 'hono';
import { eq } from 'drizzle-orm';
import { schema } from '@haive/database';
import { admitAnnouncement } from '@haive/shared/task-claims';
import { type AppEnv } from '../context.js';
import { getDb } from '../db.js';
import {
  assertInvocationLive,
  claimsFromBearer,
  type TaskCallClaims,
} from '../lib/task-call-auth.js';
import { sandboxBodyLimit } from '../middleware/sandbox-body-limit.js';

const status = {
  'invalid-token': 401,
  'invocation-not-live': 401,
  'invalid-arguments': 400,
  'not-allowed': 403,
  'limit-reached': 429,
  unavailable: 503,
} as const;
export const claimsMcpRoutes = new Hono<AppEnv>();
claimsMcpRoutes.post('/call', sandboxBodyLimit, async (c) => {
  let caller: TaskCallClaims | undefined;
  const refuse = (code: keyof typeof status) => {
    logger.info({ ...caller, code }, 'claim announcement refused');
    return c.json({ code }, status[code]);
  };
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
  } catch (error) {
    logger.warn({ ...caller, ...safeErrorDetails(error) }, 'claims MCP call failed');
    return refuse('unavailable');
  }
});

import { Hono } from 'hono';
import { TASK_JOB_NAMES } from '@haive/shared';
import { and, eq } from 'drizzle-orm';
import { schema } from '@haive/database';
import { readTaskClaims, readTaskClaimPark } from '@haive/shared/task-claims';
import { z } from 'zod';
import { readClaimHistory } from '../../lib/task-claim-history.js';
import { proceedClaimPark } from '../../lib/task-claim-proceed.js';
import { addBestEffort } from '../../lib/queue-bounded.js';
import { getTaskQueue } from '../../queues.js';
import { HttpError } from '../../context.js';
import { getDb } from '../../db.js';
import { requireAuth } from '../../middleware/auth.js';
import type { AppEnv } from '../../context.js';

export const taskClaimRoutes = new Hono<AppEnv>();
taskClaimRoutes.use('*', requireAuth);
function ownedClaimTask(id: string, userId: string) {
  const taskId = z.string().uuid().safeParse(id);
  if (!taskId.success) return null;
  return getDb().query.tasks.findFirst({
    where: and(eq(schema.tasks.id, taskId.data), eq(schema.tasks.userId, userId)),
    columns: { id: true },
  });
}

taskClaimRoutes.get('/:id/claims', async (c) => {
  c.header('Cache-Control', 'no-store');
  const task = await ownedClaimTask(c.req.param('id'), c.get('userId'));
  if (!task) return c.json({ error: 'Task not found' }, 404);
  const db = getDb();
  const [claims, park] = await Promise.all([
    readTaskClaims(db, task.id, c.get('userId')),
    readTaskClaimPark(db, task.id, c.get('userId')),
  ]);
  return c.json({ claims, park });
});

taskClaimRoutes.get('/:id/claims/events', async (c) => {
  c.header('Cache-Control', 'no-store');
  const userId = c.get('userId');
  const task = await ownedClaimTask(c.req.param('id'), userId);
  if (!task) return c.json({ error: 'Task not found' }, 404);
  const cursor = z
    .string()
    .regex(/^[0-9a-f]{64}$/)
    .optional()
    .safeParse(c.req.query('cursor'));
  if (!cursor.success) return c.json({ error: 'Invalid history cursor' }, 400);
  return c.json(await readClaimHistory(getDb(), task.id, userId, cursor.data));
});

taskClaimRoutes.post('/:id/claims/proceed', async (c) => {
  c.header('Cache-Control', 'no-store');
  const id = z.string().uuid().safeParse(c.req.param('id'));
  if (!id.success) throw new HttpError(404, 'Task not found');
  const body = z
    .object({ parkId: z.string().uuid() })
    .strict()
    .safeParse(await c.req.json());
  if (!body.success) throw new HttpError(400, 'A valid parkId is required');
  const { result, advance } = await proceedClaimPark(
    getDb(),
    id.data,
    c.get('userId'),
    body.data.parkId,
  );
  if (advance)
    await addBestEffort(
      () =>
        getTaskQueue().add(TASK_JOB_NAMES.ADVANCE_STEP, advance, {
          attempts: 3,
          backoff: { type: 'exponential', delay: 5000 },
          removeOnComplete: true,
          removeOnFail: true,
        }),
      'claim Proceed advance deferred to stalled recovery',
      { taskId: id.data },
    );
  return c.json(result);
});

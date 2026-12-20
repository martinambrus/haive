import { Hono } from 'hono';
import { TASK_JOB_NAMES } from '@haive/shared';
import { and, eq } from 'drizzle-orm';
import { schema } from '@haive/database';
import { readTaskClaims, readTaskClaimPark } from '@haive/shared/task-claims';
import { z } from 'zod';
import { proceedClaimPark } from '../../lib/task-claim-proceed.js';
import { addBestEffort } from '../../lib/queue-bounded.js';
import { getTaskQueue } from '../../queues.js';
import { HttpError } from '../../context.js';
import { getDb } from '../../db.js';
import { requireAuth } from '../../middleware/auth.js';
import type { AppEnv } from '../../context.js';

export const taskClaimRoutes = new Hono<AppEnv>();
taskClaimRoutes.use('*', requireAuth);
taskClaimRoutes.get('/:id/claims', async (c) => {
  c.header('Cache-Control', 'no-store');
  const id = z.string().uuid().safeParse(c.req.param('id'));
  if (!id.success) return c.json({ error: 'Task not found' }, 404);
  const db = getDb();
  const task = await db.query.tasks.findFirst({
    where: and(eq(schema.tasks.id, id.data), eq(schema.tasks.userId, c.get('userId'))),
    columns: { id: true },
  });
  if (!task) return c.json({ error: 'Task not found' }, 404);
  const [claims, park] = await Promise.all([
    readTaskClaims(db, task.id, c.get('userId')),
    readTaskClaimPark(db, task.id, c.get('userId')),
  ]);
  return c.json({ claims, park });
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

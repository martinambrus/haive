import { Hono } from 'hono';
import { and, eq } from 'drizzle-orm';
import { schema } from '@haive/database';
import { readTaskClaims } from '@haive/shared/task-claims';
import { z } from 'zod';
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
  return c.json({ claims: await readTaskClaims(db, task.id, c.get('userId')) });
});

import { and, eq } from 'drizzle-orm';
import { schema, type Database } from '@haive/database';
import { canUseMuseCode, configService } from '@haive/shared';

/** Resolve ownership from storage, never the queued payload's user ID. */
export async function assertMuseCodeDispatchAvailable(
  db: Database,
  taskId: string,
  providerId: string,
): Promise<void> {
  const provider = await db.query.cliProviders.findFirst({
    where: eq(schema.cliProviders.id, providerId),
    columns: { name: true, userId: true },
  });
  if (!provider) throw new Error('Muse Code provider no longer exists');
  if (provider.name !== 'muse-code') return;
  const task = await db.query.tasks.findFirst({
    where: and(eq(schema.tasks.id, taskId), eq(schema.tasks.userId, provider.userId)),
    columns: { userId: true },
  });
  if (!task || !(await canUseMuseCode(task.userId, (key) => configService.getFresh(key)))) {
    throw new Error('Muse Code is not available for this task owner');
  }
}

import { ToolOutputError } from '../tool-output-error.js';
import { and, eq, inArray, sql } from 'drizzle-orm';
import { canonicalUuid, schema, type Database } from '@haive/database';
import { MODULE_SOURCE_JOB_NAMES, secretsService } from '@haive/shared';
import type { Queue } from 'bullmq';
import { fetchModuleSource, sourceFetchError } from './source-fetch.js';
import { pinModuleTree } from './source-pin.js';

/** postgres.js/Date truncates fractional milliseconds; match request identities at that precision. */
export function moduleSourceUpdatedAtMatches(at: Date) {
  return eq(sql`date_trunc('milliseconds', ${schema.moduleSources.updatedAt})`, at.toISOString());
}

export async function runModuleSourceFetch(
  db: Database,
  sourceId: string,
  requestedAt?: string,
): Promise<void> {
  let token: string | null = null;
  let claimedAt: Date | undefined;
  try {
    await db.transaction(async (lock) => {
      const held = await lock.execute(
        sql`SELECT pg_try_advisory_xact_lock(hashtext(${'module-source:' + canonicalUuid(sourceId)})) AS held`,
      );
      if (!held[0]?.held) return;
      const [source] = await db
        .update(schema.moduleSources)
        .set({ fetchStatus: 'fetching', lastError: null })
        .where(
          and(
            eq(schema.moduleSources.id, sourceId),
            inArray(schema.moduleSources.fetchStatus, ['queued', 'fetching']),
            requestedAt ? moduleSourceUpdatedAtMatches(new Date(requestedAt)) : undefined,
          ),
        )
        .returning();
      if (!source) return;
      claimedAt = source.updatedAt;
      const identity = and(
        eq(schema.moduleSources.id, sourceId),
        moduleSourceUpdatedAtMatches(source.updatedAt),
        eq(schema.moduleSources.fetchStatus, 'fetching'),
      );
      const stored = await secretsService.getOptional('module_source:' + source.id + ':token');
      // The sources table asks for it again, so the fetch says that, not the decrypt failure.
      if (stored.state === 'unreadable')
        throw new Error('The stored access token is unreadable, enter it again.');
      // has_token outlives a row the key-loss discard removed: never fetch without that token.
      if (stored.state === 'absent' && source.hasToken)
        throw new Error('The stored access token is missing, enter it again.');
      token = stored.state === 'stored' ? stored.value : null;
      const sha = await fetchModuleSource(
        source,
        token,
        async (tree, hostDir, moduleId, image) => {
          const [current] = await lock
            .select()
            .from(schema.moduleSources)
            .where(identity)
            .for('update');
          if (!current) throw new Error('Module fetch request was superseded');
          await pinModuleTree(tree, hostDir, moduleId, image);
        },
        async (resolvedSha, resolvedRef) => {
          const changed = await db
            .update(schema.moduleSources)
            .set({ resolvedSha, resolvedRef })
            .where(identity)
            .returning({ id: schema.moduleSources.id });
          if (!changed.length) throw new Error('Module fetch request was superseded');
        },
      );
      await lock
        .update(schema.moduleSources)
        .set({ fetchStatus: 'pinned', resolvedSha: sha, fetchedAt: new Date(), lastError: null })
        .where(identity);
    });
  } catch (error) {
    const message = sourceFetchError(error, token);
    if (claimedAt)
      await db
        .update(schema.moduleSources)
        .set({ fetchStatus: 'failed', lastError: message })
        .where(
          and(
            eq(schema.moduleSources.id, sourceId),
            moduleSourceUpdatedAtMatches(claimedAt),
            eq(schema.moduleSources.fetchStatus, 'fetching'),
          ),
        );
    const Failure = error instanceof ToolOutputError ? ToolOutputError : Error;
    throw new Failure(message);
  }
}

export async function recoverModuleSourceFetches(
  db: Database,
  queue: Pick<Queue, 'add'>,
): Promise<void> {
  if (process.env.HAIVE_PUBLISHED_INSTALL !== 'true') return;
  const rows = await db
    .select({
      id: schema.moduleSources.id,
      moduleId: schema.moduleSources.moduleId,
      updatedAt: schema.moduleSources.updatedAt,
    })
    .from(schema.moduleSources)
    .where(inArray(schema.moduleSources.fetchStatus, ['queued', 'fetching']));
  for (const source of rows)
    await queue.add(
      MODULE_SOURCE_JOB_NAMES.FETCH,
      {
        sourceId: source.id,
        moduleId: source.moduleId,
        requestedAt: source.updatedAt.toISOString(),
      },
      {
        jobId: 'source-' + source.id + '-' + source.updatedAt.getTime(),
        removeOnComplete: true,
        removeOnFail: true,
      },
    );
}

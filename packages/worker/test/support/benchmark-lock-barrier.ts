import type postgres from 'postgres';

export async function pollLockBarrier(
  probe: () => Promise<boolean>,
  options: { timeoutMs?: number; now?: () => number } = {},
): Promise<void> {
  const now = options.now ?? (() => performance.now());
  const deadline = now() + (options.timeoutMs ?? 10_000);
  while (now() < deadline) {
    if (await probe()) return;
  }
  throw new Error('contender never reached the lock barrier');
}

export async function waitForRowLock(
  sql: postgres.Sql,
  pid: number,
  table: 'benchmark_experiments' | 'benchmark_runs',
  rowId: string,
  timeoutMs = 10_000,
): Promise<void> {
  await pollLockBarrier(
    async () => {
      // Row waits normally appear as transactionid locks, with the waiter holding
      // the tuple lock while its owner finishes. A later waiter may instead wait
      // for that tuple lock. In either case bind the evidence to this exact row.
      const [row] = await sql`WITH target AS (
        SELECT tableoid AS relation, (ctid::text::point)[0]::int AS page,
          (ctid::text::point)[1]::int AS tuple
        FROM ${sql(table)} WHERE id = ${rowId}
      ) SELECT EXISTS (
        SELECT 1 FROM pg_locks w CROSS JOIN target t
        WHERE w.pid = ${pid} AND NOT w.granted AND (
          (w.locktype IN ('relation', 'tuple') AND w.relation = t.relation AND
            (w.locktype = 'relation' OR (w.page = t.page AND w.tuple = t.tuple))) OR
          (w.locktype = 'transactionid' AND EXISTS (
            SELECT 1 FROM pg_locks held WHERE held.pid = w.pid AND held.granted
              AND held.locktype = 'tuple' AND held.relation = t.relation
              AND held.page = t.page AND held.tuple = t.tuple
          ))
        )
      ) AS blocked`;
      return row!.blocked as boolean;
    },
    { timeoutMs },
  );
}

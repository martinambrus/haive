import { UPGRADE_JOURNAL_DDL } from '@haive/database';
import { maintenanceStateSchema, type MaintenanceState } from '@haive/shared';
import type { ISql, Sql } from 'postgres';
import { assertStackLease } from './lease-fence.js';
import { attemptVersion } from './attempt-fields.js';
import type { RunStatus, UpgradePhase } from './phases.js';

/** Metadata is written to a jsonb column and read back by a human and by a resumed run, so it is
 *  deliberately JSON-shaped rather than `unknown`: anything that cannot survive a round trip
 *  through the column has no business being recorded as the state of an upgrade. */
export type JsonValue = string | number | boolean | null | JsonValue[] | { [k: string]: JsonValue };
export type RunMetadata = Record<string, JsonValue>;

export interface UpgradeRun {
  id: string;
  fromVersion: string;
  toVersion: string;
  channel: string;
  phase: UpgradePhase;
  status: RunStatus;
  error: string | null;
  metadata: RunMetadata;
  startedAt: Date;
}

export async function ensureJournal(sql: Sql): Promise<void> {
  await assertStackLease();
  await sql.unsafe(UPGRADE_JOURNAL_DDL, [], { simple: true });
}

/** The interrupted run, if any. At most one can exist — the partial unique index says so. */
export async function findLiveRun(sql: Sql): Promise<UpgradeRun | null> {
  const rows = await sql<
    {
      id: string;
      from_version: string;
      to_version: string;
      channel: string;
      phase: string;
      status: string;
      error: string | null;
      metadata: RunMetadata;
      started_at: Date;
    }[]
  >`SELECT * FROM upgrade_runs WHERE status = 'running' LIMIT 1`;
  const r = rows[0];
  if (!r) return null;
  return {
    id: r.id,
    fromVersion: r.from_version,
    toVersion: r.to_version,
    channel: r.channel,
    phase: r.phase as UpgradePhase,
    status: r.status as RunStatus,
    error: r.error,
    metadata: r.metadata ?? {},
    startedAt: r.started_at,
  };
}

/** Failed and rolled-back runs leave the install on its last completed channel. */
export async function lastDoneChannel(sql: Sql): Promise<string | null> {
  const rows = await sql<{ channel: string }[]>`
    SELECT channel FROM upgrade_runs WHERE status = 'done'
    ORDER BY started_at DESC, id DESC LIMIT 1`;
  return rows[0]?.channel ?? null;
}

export async function startRun(
  sql: Sql,
  entry: { fromVersion: string; toVersion: string; channel: string; metadata?: RunMetadata },
): Promise<string> {
  await assertStackLease();
  // Written in the INSERT itself: a kill before recordFoundState must still be distinguishable.
  const rows = await sql<{ id: string }[]>`
    INSERT INTO upgrade_runs (from_version, to_version, channel, phase, status, metadata)
    VALUES (${entry.fromVersion}, ${entry.toVersion}, ${entry.channel}, 'preflight', 'running',
            ${sql.json({ ...entry.metadata, foundStateRequired: true })})
    RETURNING id`;
  return rows[0]!.id;
}

/** Bound the diagnosis before joining the display note, so truncation cannot erase the note. */
export function formatAttemptError(error: string, note?: string, limit = 2048): string {
  const marker = '… [truncated] ';
  const bound = (text: string, budget: number): string => {
    if (text.length <= budget) return text;
    if (budget <= marker.length) return marker.slice(0, budget);
    // Keep Docker's process facts ahead of the cut and spend the rest on the final error lines.
    const facts = text.match(/^docker (?:compose )?\w+ failed \([^)]+\): /)?.[0] ?? '';
    const prefix = facts.length + marker.length < budget ? facts : '';
    const start = text.length - (budget - prefix.length - marker.length);
    // Avoid starting the retained tail halfway through a surrogate pair.
    return prefix + marker + text.slice(start + (/[\uDC00-\uDFFF]/.test(text[start]!) ? 1 : 0));
  };
  if (!note) return bound(error, limit);
  const suffix = bound(note, limit);
  const budget = limit - suffix.length - 2;
  if (budget <= 0) return suffix;
  const diagnosis = bound(error, budget);
  return `${diagnosis}${/[.!?]\s*$/.test(diagnosis) ? '' : '.'} ${suffix}`;
}

/** A terminal preflight attempt is history only: it can neither resume nor pin a channel. */
export async function recordAttempt(
  sql: Sql,
  entry: {
    fromVersion: string;
    toVersion: string;
    channel: string;
    status: 'refused' | 'failed';
    error: string;
    metadata: RunMetadata;
  },
): Promise<void> {
  await assertStackLease();
  const error = formatAttemptError(entry.error);
  await sql.begin(async (tx) => {
    await assertStackLease();
    const rows = await tx<{ id: string }[]>`
      INSERT INTO upgrade_runs (from_version, to_version, channel, phase, status, error, metadata, ended_at)
      VALUES (${entry.fromVersion}, ${attemptVersion(entry.toVersion)}, ${entry.channel}, 'preflight', ${entry.status},
              ${error}, ${tx.json(entry.metadata)}, now())
      RETURNING id`;
    // Must change together with attemptRow in packages/api/src/lib/upgrade-run.ts.
    await assertStackLease();
    await tx`DELETE FROM upgrade_runs WHERE id IN (
      SELECT id FROM (
        SELECT id FROM upgrade_runs
         WHERE phase = 'preflight' AND status IN ('refused', 'failed')
         ORDER BY started_at DESC, id DESC OFFSET 50
      ) AS stale_attempts WHERE id <> ${rows[0]!.id}
    )`;
  });
}

/** Record the phase BEFORE doing it. A journal written after the fact cannot say what was in
 *  progress when the process died, which is the only question it exists to answer. */
export async function enterPhase(sql: Sql, id: string, phase: UpgradePhase): Promise<void> {
  await assertStackLease();
  await sql`UPDATE upgrade_runs SET phase = ${phase}, updated_at = now() WHERE id = ${id}`;
}

export async function mergeMetadata(sql: Sql, id: string, patch: RunMetadata): Promise<void> {
  await assertStackLease();
  await sql`
    UPDATE upgrade_runs
       SET metadata = metadata || ${sql.json(patch)}, updated_at = now()
     WHERE id = ${id}`;
}

/** The right operand of jsonb `||` wins, so a state already recorded is never replaced. */
export async function recordFoundState(
  sql: ISql<{}>,
  id: string,
  state: MaintenanceState,
): Promise<void> {
  await assertStackLease();
  await sql`
    UPDATE upgrade_runs
       SET metadata = ${sql.json({ foundState: state })} || metadata, updated_at = now()
     WHERE id = ${id}`;
}

/** New runs require a recorded state. Older releases had no marker and retain their normal
 *  fallback; a missing row or an invalid required state is unknown, never permission to lift a hold. */
export async function readFoundState(sql: Sql, id: string): Promise<MaintenanceState | null> {
  const [row] = await sql<{ found: string | null; required: string | null }[]>`
    SELECT metadata ->> 'foundState' AS found,
           metadata ->> 'foundStateRequired' AS required
      FROM upgrade_runs WHERE id = ${id}`;
  if (!row) return null;
  const parsed = maintenanceStateSchema.safeParse(row.found);
  if (parsed.success) return parsed.data;
  return row.required == null ? 'normal' : null;
}

export async function finishRun(
  sql: Sql,
  id: string,
  status: Exclude<RunStatus, 'running'>,
  error?: string,
): Promise<void> {
  await assertStackLease();
  await sql`
    UPDATE upgrade_runs
       SET status = ${status}, error = ${error ?? null}, ended_at = now(), updated_at = now()
     WHERE id = ${id}`;
}

/** Records why a run could not be undone while leaving it `running`, so the next updater finds it. */
export async function recordRunError(sql: Sql, id: string, error: string): Promise<void> {
  await assertStackLease();
  await sql`UPDATE upgrade_runs SET error = ${error}, updated_at = now() WHERE id = ${id}`;
}

const LOCK_KEY = 'haive:upgrade';

/** Session-scoped, like the migration runner's and for the same reason: the upgrade spans many
 *  transactions, so a transaction-scoped lock would release after the first one. */
export async function tryLock(sql: Sql): Promise<boolean> {
  const rows = await sql<{ locked: boolean }[]>`
    SELECT pg_try_advisory_lock(hashtext(${LOCK_KEY})) AS locked`;
  return rows[0]?.locked === true;
}

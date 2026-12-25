import { and, asc, eq, inArray, isNotNull } from 'drizzle-orm';
import { schema, type Database, type DbTx } from '@haive/database';
import {
  UPGRADE_APPLY_CHOICE_EVENT,
  UPGRADE_APPLY_PATHS_EVENT,
  UPGRADE_APPLY_RETIRED_EVENT,
} from '@haive/shared';
import type { StepContext } from '../../step-definition.js';
import { loadPreviousStepOutput } from '../onboarding/_helpers.js';
import type { UpgradePlanEntry } from './01-upgrade-plan.js';

export type AppliedChoice = 'apply' | 'delete' | 'strip' | 'untrack' | 'keep';

/** What an attempt of 02 did to one entry. Never file bytes: those are kept in artifact rows. */
export interface ChoiceRecord {
  templateId: string;
  diskPath: string;
  /** Null once it no longer stands. */
  choice: AppliedChoice | null;
  /** The entry's bucket then. */
  bucket: UpgradePlanEntry['bucket'];
  /** For an apply: the hash of the exact bytes it wrote. */
  wrote?: string;
  /** Where a removed rules region stood, and the hash of the file left without it. */
  regionAt?: { at: number; left: string };
  /** For a Keep: the row it moved, that row's template id then, and the record of its values. */
  row?: { id: string; templateId: string; recordId: string };
}

/** No catch: an attempt that cannot record what it is about to do must not do it. */
export async function recordChoice(
  ctx: StepContext,
  record: ChoiceRecord,
  db: Database | DbTx = ctx.db,
): Promise<void> {
  await db.insert(schema.taskEvents).values({
    taskId: ctx.taskId,
    taskStepId: ctx.taskStepId,
    eventType: UPGRADE_APPLY_CHOICE_EVENT,
    payload: { ...record },
  });
}

async function payloads(
  db: Database | DbTx,
  taskId: string,
  eventType: string,
): Promise<unknown[]> {
  const events = await db.query.taskEvents.findMany({
    where: and(eq(schema.taskEvents.taskId, taskId), eq(schema.taskEvents.eventType, eventType)),
    orderBy: asc(schema.taskEvents.createdAt),
    columns: { payload: true },
  });
  return events.map((e) => e.payload);
}

/** Not the entry id: a re-plan renumbers those. */
export const choiceKey = (e: { templateId: string; diskPath: string }): string =>
  `${e.templateId}\n${e.diskPath}`;

/** The choice standing for each entry, by `choiceKey`. */
export async function loadChoices(
  db: Database,
  taskId: string,
): Promise<Map<string, ChoiceRecord>> {
  const latest = new Map<string, ChoiceRecord>();
  for (const payload of await payloads(db, taskId, UPGRADE_APPLY_CHOICE_EVENT)) {
    const record = payload as ChoiceRecord;
    if (record.choice === null) latest.delete(choiceKey(record));
    else latest.set(choiceKey(record), record);
  }
  return latest;
}

/** Every render any attempt wrote to each path, by `choiceKey`: whatever the bucket then or what
 *  became of the choice, those bytes are the upgrade's and not the person's. */
export async function loadRenders(db: Database, taskId: string): Promise<Map<string, Set<string>>> {
  const renders = new Map<string, Set<string>>();
  for (const payload of await payloads(db, taskId, UPGRADE_APPLY_CHOICE_EVENT)) {
    const record = payload as ChoiceRecord;
    if (!record.wrote) continue;
    const key = choiceKey(record);
    renders.set(key, (renders.get(key) ?? new Set<string>()).add(record.wrote));
  }
  return renders;
}

/** The entry's earlier choice, only while the plan still puts it in the bucket it was made in. */
export function choiceFor(
  choices: ReadonlyMap<string, ChoiceRecord>,
  entry: Pick<UpgradePlanEntry, 'templateId' | 'diskPath' | 'bucket'>,
): ChoiceRecord | undefined {
  const record = choices.get(choiceKey(entry));
  return record?.bucket === entry.bucket ? record : undefined;
}

export async function recordRetired(
  tx: DbTx,
  ctx: StepContext,
  rows: readonly { id: string }[],
): Promise<void> {
  await tx.insert(schema.taskEvents).values({
    taskId: ctx.taskId,
    taskStepId: ctx.taskStepId,
    eventType: UPGRADE_APPLY_RETIRED_EVENT,
    payload: { ids: rows.map((r) => r.id) },
  });
}

/** The removal of `path` an earlier attempt recorded no longer stands once it is put back: left in
 *  place, 03 would commit a later removal by the person as the upgrade's. */
export async function forgetRemoval(ctx: StepContext, path: string): Promise<void> {
  const events = await ctx.db.query.taskEvents.findMany({
    where: and(
      eq(schema.taskEvents.taskId, ctx.taskId),
      eq(schema.taskEvents.eventType, UPGRADE_APPLY_PATHS_EVENT),
    ),
    columns: { id: true, payload: true },
  });
  for (const event of events) {
    const recorded = event.payload as { path: string; hash: string | null };
    if (recorded.path === path && recorded.hash === null) {
      await ctx.db.delete(schema.taskEvents).where(eq(schema.taskEvents.id, event.id));
    }
  }
}

/** The copies of `entries` this task saved that a Retry could still put back and no rollback reads:
 *  a rollback takes only `used`. Set-aside copies are not listed, and stay. */
export async function loadSavedCopyIds(
  db: Database,
  taskId: string,
  entries: readonly Pick<UpgradePlanEntry, 'templateId' | 'diskPath'>[],
  used: readonly string[],
): Promise<string[]> {
  if (entries.length === 0) return [];
  const keys = new Set(entries.map(choiceKey));
  const taken = new Set(used);
  const rows = schema.onboardingArtifacts;
  const saved = await db
    .select({ id: rows.id, templateId: rows.templateId, diskPath: rows.diskPath })
    .from(rows)
    .where(
      and(
        eq(rows.taskId, taskId),
        eq(rows.sourceStepId, '02-upgrade-apply'),
        eq(rows.source, 'backfill'),
        isNotNull(rows.supersededAt),
        // A marker of a path where nothing stood holds no copy.
        isNotNull(rows.lastObservedDiskHash),
      ),
    );
  return saved.filter((r) => keys.has(choiceKey(r)) && !taken.has(r.id)).map((r) => r.id);
}

/** The upgrade `taskId` has finished, so nothing puts its saved copies back any more. */
export async function clearSavedCopies(ctx: StepContext, taskId: string): Promise<void> {
  try {
    const applied = await loadPreviousStepOutput(ctx.db, taskId, '02-upgrade-apply');
    const ids = (applied?.output as { savedCopyIds?: string[] } | null | undefined)?.savedCopyIds;
    if (!ids?.length) return;
    const rows = schema.onboardingArtifacts;
    await ctx.db.delete(rows).where(and(eq(rows.taskId, taskId), inArray(rows.id, ids)));
  } catch (err) {
    // The upgrade is done either way, and a copy left behind is only a row.
    ctx.logger.warn({ err }, 'saved upgrade copies not deleted');
  }
}

/** Every row any attempt of this task retired. */
export async function loadRetired(db: Database | DbTx, taskId: string): Promise<Set<string>> {
  const all = await payloads(db, taskId, UPGRADE_APPLY_RETIRED_EVENT);
  return new Set(all.flatMap((p) => (p as { ids: string[] }).ids));
}

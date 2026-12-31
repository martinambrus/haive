import { importRulesFilesFor } from '@haive/shared/rules-files';
import {
  decodeUtf8Strict,
  errno,
  isPathContainmentError,
  lstatNoFollow,
  ParkedFileError,
  removeFileIfNoFollow,
  rewriteFileIfNoFollow,
  toSafeRel,
  writeFileNoFollow,
} from '@haive/shared/fs-safe';
import {
  readUpgradeFile,
  deletableClaim,
  RULES_FILE_READ_CAP,
  type UnreadReason,
} from '@haive/shared/rules-files';
import { and, asc, eq, inArray, isNotNull, isNull, sql } from 'drizzle-orm';
import {
  lockRepositoryTasksKey,
  isLockNotAvailable,
  REPOSITORY_TASKS_LOCK_TIMEOUT_MS,
  schema,
  type Database,
  type DbTx,
} from '@haive/database';
import { safeErrorMessage } from '@haive/shared/logger';
import {
  CLI_RULES_END,
  CLI_RULES_START,
  CLI_RULES_TEMPLATE_KIND,
  extractRegion,
  getHaiveVersion,
  HAIVE_DATA_FILES,
  normalizeContent,
  sha256Hex,
  upsertRegion,
  type FormSchema,
} from '@haive/shared';
import {
  claimFileName,
  isRtkChoiceRecorded,
  namesGitData,
  PROJECT_STATE_DIR,
  rtkLeftoversToRemove,
  sameValue,
  readRenderContextColumn,
  recordedCliTargets,
  recoverCliMembership,
} from '@haive/shared/project-state';
import type { StepContext, StepDefinition } from '../../step-definition.js';
import {
  updateApplicableTemplateIds,
  type TemplateRenderContext,
} from '../../template-manifest.js';
import { extractBundleItemId } from '../../_custom-bundle-loader.js';
import {
  INSTALL_MANIFEST_PATH,
  retireInstallManifest,
  retireLegacyMirrors,
  toolingOutsideRecord,
} from '../../_retire-install-manifest.js';
import {
  diskHashes,
  loadAppliedPaths,
  loadRestoredPaths,
  recordAppliedPath,
  recordRestoredPath,
} from '../onboarding/_stage-record.js';
import { loadLiveArtifacts, unionExpandedFor } from '../../_upgrade-render.js';
import {
  failIfCheckoutUnavailable,
  failIfColumnStale,
  ProjectStateImportDeferredError,
  lockProjectState,
  ProjectStateMovedError,
  refuseMovedColumn,
  refuseReleasedCheckout,
  ProjectStateWriteError,
  renderContextColumnFor,
  inheritCliMembership,
  completeWriterCliMembership,
  writeProjectStateRecord,
} from '../../../project-state/write.js';
import { readAgentRulesOverrideRaw } from '../../_agent-rules-override.js';
import { loadPreviousStepOutput } from '../onboarding/_helpers.js';
import {
  appendRtkBlock,
  cliRulesRegionRecord,
  enabledImportRulesFiles,
  loadCliRulesRenderHashes,
  restoreRulesImportStubs,
  RTK_BLOCK_HOME,
  RTK_BLOCK_RECORD,
  RTK_BLOCK_RESTORE_RECORD,
  stripRtkBlocks,
  takeOutRestoredRtkBlock,
  withoutRtkBlocks,
  type RulesImportStubOutcome,
} from '../onboarding/_rules-files.js';
import { buildRtkAwarenessBlock, withoutRtkHookEntry } from '../onboarding/_rtk-templates.js';
import {
  backfillRecord,
  readRenderContextColumnRaw,
  recordableContext,
  type UpgradePlanOutput,
  type UpgradePlanEntry,
} from './01-upgrade-plan.js';
import { putBackOverwritten, restoreRemoved } from './_restore.js';
import {
  choiceFor,
  choiceKey,
  forgetRemoval,
  loadChoices,
  loadRenders,
  loadRetired,
  loadSavedCopyIds,
  recordChoice,
  recordRetired,
  type AppliedChoice,
  type ChoiceRecord,
} from './_retry-choices.js';

const RESTORE_RTK_BLOCK_FIELD = 'restoreRtkBlock';

const EARLIER_VERSION_KEPT =
  'The earlier version is kept until the upgrade finishes and can still be restored: choose ' +
  '"Keep my edits" while the file holds the new template.';

/** The template id and kind of the record of a row a Keep moved; no manifest item has it. */
const KEPT_ROW_RECORD = 'upgrade-kept-row';

/** One per Haive file 02 removes, so a retry that finds it gone knows this task removed it. */
export const HAIVE_FILE_RETIRED_EVENT = 'upgrade.haive_file_retired';

async function retiredByThisTask(db: Database, taskId: string): Promise<Map<string, string[]>> {
  const events = await db
    .select({ id: schema.taskEvents.id, payload: schema.taskEvents.payload })
    .from(schema.taskEvents)
    .where(
      and(
        eq(schema.taskEvents.taskId, taskId),
        eq(schema.taskEvents.eventType, HAIVE_FILE_RETIRED_EVENT),
      ),
    );
  const ids = new Map<string, string[]>();
  for (const { id, payload } of events) {
    const path = payload?.path;
    if (typeof path === 'string') ids.set(path, [...(ids.get(path) ?? []), id]);
  }
  return ids;
}

const CONFLICT_CHOICE_VALUES = ['apply_theirs', 'keep_ours', 'skip'] as const;
type ConflictChoice = (typeof CONFLICT_CHOICE_VALUES)[number];

/** Action the apply loop should take for a single plan entry. */
export type ApplyAction = 'apply' | 'adopt' | 'delete' | 'strip' | 'untrack' | 'keep' | 'skip';

export interface ApplySelections {
  selectedUpdates: ReadonlySet<string>;
  selectedNew: ReadonlySet<string>;
  selectedReinstate: ReadonlySet<string>;
  selectedObsoleteRemovals: ReadonlySet<string>;
  selectedRtkHookStrips: ReadonlySet<string>;
  selectedObsoleteUntracks?: ReadonlySet<string>;
  conflictChoices: ReadonlyMap<string, ConflictChoice>;
}

const PLAN_NO_LONGER_HOLDS =
  "The repository's project settings changed after this upgrade was planned, so its plan " +
  'no longer holds. Retry the plan step to plan the upgrade again.';

/** The columns this plan may find: the one it read, or the one its own record write stores. */
function plannedColumns(plan: UpgradePlanOutput): unknown[] {
  return [plan.renderContextColumn, ownRecordColumn(plan)];
}

function ownRecordColumn(plan: UpgradePlanOutput): unknown {
  try {
    return renderContextColumnFor(
      plan.renderCtxSnapshot as unknown as TemplateRenderContext,
      plan.rtkFollowsLive === true,
      plan.renderContextColumn,
    );
  } catch {
    return undefined;
  }
}

/** Pure classifier for the apply loop. Splits the per-entry decision out of
 *  the imperative loop so each branch can be unit-tested without a DB or
 *  file system. `adopt` asks nothing: the file already holds the render. The `untrack`
 *  branch — supersede the artifact row without touching disk — fires when
 *  the user picked an obsolete file to be kept, or skipped an obsolete custom-bundle
 *  row whose source bundle item is gone AND no other entry in the plan rewrites the
 *  same diskPath; that combination signals the file is now user-owned and should
 *  drop out of drift tracking on the next upgrade. */
export function classifyApplyAction(
  entry: UpgradePlanEntry,
  allEntries: ReadonlyArray<UpgradePlanEntry>,
  selections: ApplySelections,
): ApplyAction {
  if (entry.bucket === 'foreign') return 'skip';
  if (entry.bucket === 'adopt') return 'adopt';
  // What the plan did not read is never written, kept or removed; only its row may be untracked.
  const read = entry.unread === undefined;
  const shouldApply =
    read &&
    ((entry.bucket === 'clean_update' && selections.selectedUpdates.has(entry.entryId)) ||
      (entry.bucket === 'new_artifact' && selections.selectedNew.has(entry.entryId)) ||
      (entry.bucket === 'user_deleted' && selections.selectedReinstate.has(entry.entryId)) ||
      (entry.bucket === 'conflict' &&
        selections.conflictChoices.get(entry.entryId) === 'apply_theirs'));
  if (shouldApply) return 'apply';
  if (
    read &&
    entry.bucket === 'conflict' &&
    selections.conflictChoices.get(entry.entryId) === 'keep_ours'
  ) {
    return 'keep';
  }

  const shouldDelete =
    read && entry.bucket === 'obsolete' && selections.selectedObsoleteRemovals.has(entry.entryId);
  if (shouldDelete) return 'delete';
  if (read && entry.bucket === 'obsolete' && selections.selectedRtkHookStrips.has(entry.entryId)) {
    return 'strip';
  }
  if (
    read &&
    entry.bucket === 'obsolete' &&
    entry.liveArtifactId !== null &&
    selections.selectedObsoleteUntracks?.has(entry.entryId)
  ) {
    return 'untrack';
  }

  const shouldUntrackDangling =
    entry.bucket === 'obsolete' &&
    !selections.selectedObsoleteRemovals.has(entry.entryId) &&
    entry.templateId.startsWith('custom.') &&
    entry.liveArtifactId !== null &&
    !allEntries.some(
      (other) =>
        other !== entry &&
        other.diskPath === entry.diskPath &&
        (other.bucket === 'clean_update' ||
          other.bucket === 'conflict' ||
          other.bucket === 'new_artifact'),
    );
  if (shouldUntrackDangling) return 'untrack';

  return 'skip';
}

/** The file an edited, obsolete RTK settings entry would become with the RTK hook taken out, which
 *  the form offers in place of a delete that would keep it. Null for every other entry. */
export function rtkHookStripPreview(entry: UpgradePlanEntry): string | null {
  if (entry.bucket !== 'obsolete' || entry.templateKind !== 'rtk-config') return null;
  if (entry.currentContent === null || entry.currentHash === entry.baselineWrittenHash) return null;
  return withoutRtkHookEntry(entry.templateId, entry.currentContent);
}

// 02 deletes a file only while it holds the bytes its row records, so deletion is offered for
// those and for a path already gone, as the banner counts them. 01 stores a rules region already
// cut out of AGENTS.md.
function removes(e: UpgradePlanEntry): boolean {
  return deletableClaim(
    e.currentContent === null ? { kind: 'absent' } : { kind: 'text', text: e.currentContent },
    { templateId: e.templateId, writtenHash: e.baselineWrittenHash ?? '' },
    { regionExtracted: true },
  );
}

/** Whether the form lets the person make this choice for the entry, and so take it back. */
function offers(e: UpgradePlanEntry, choice: AppliedChoice): boolean {
  if (e.unread !== undefined) return false;
  switch (choice) {
    case 'apply':
      return ['clean_update', 'new_artifact', 'user_deleted', 'conflict'].includes(e.bucket);
    case 'keep':
      return e.bucket === 'conflict';
    case 'delete':
      return e.bucket === 'obsolete' && rtkHookStripPreview(e) === null && removes(e);
    case 'strip':
      return rtkHookStripPreview(e) !== null;
    case 'untrack':
      return (
        e.bucket === 'obsolete' && !e.templateId.startsWith('custom.') && e.liveArtifactId !== null
      );
  }
}

/** Resolve a candidate `bundle_item_id` to either the live row's id or null.
 *  The bundle_item_id column is FK-enforced; templateIds may reference items
 *  that have since been deleted (e.g. user replaced the source ZIP). Use this
 *  helper to guard inserts so we never violate the FK. */
export function resolveBundleItemId(
  templateId: string,
  liveBundleItemIds: ReadonlySet<string>,
): string | null {
  const id = extractBundleItemId(templateId);
  return id && liveBundleItemIds.has(id) ? id : null;
}

/** What sits at a path as its row records it, and hashed the way the plan compares it: the whole
 *  file, or the rules region alone. Null only when nothing is there: a link, anything but a
 *  regular file and a file past the cap throw, so no caller mistakes one for absence. */
export async function pathContent(
  repoPath: string,
  rel: string,
  templateKind: string,
): Promise<{ content: string; hash: string } | null> {
  const read = await readUpgradeFile(repoPath, rel);
  if (read.kind === 'absent') return null;
  if (read.kind === 'unread') throw new Error(unreadWording(read.reason));
  const raw = read.text;
  if (templateKind !== CLI_RULES_TEMPLATE_KIND) {
    return { content: raw, hash: sha256Hex(normalizeContent(raw)) };
  }
  const region = extractRegion(raw, CLI_RULES_START, CLI_RULES_END);
  if (region === null) return null;
  return { content: region, hash: sha256Hex(normalizeContent(region)) };
}

/** What "Keep my edits" writes over a live row: the version declined, under that version's identity,
 *  and the bytes kept, for a later rollback to restore. `writtenHash` stays, claiming none of them. */
export function keptRowUpdate(
  entry: Pick<UpgradePlanEntry, 'templateId' | 'templateSchemaVersion'>,
  declinedTemplateContentHash: string,
  kept: { content: string; hash: string },
  liveBundleItemIds: ReadonlySet<string>,
) {
  return {
    templateId: entry.templateId,
    bundleItemId: resolveBundleItemId(entry.templateId, liveBundleItemIds),
    templateContentHash: declinedTemplateContentHash,
    templateSchemaVersion: entry.templateSchemaVersion ?? 1,
    writtenContent: kept.content,
    lastObservedDiskHash: kept.hash,
    userModified: true,
  };
}

const NOT_WHAT_HAIVE_WROTE =
  'it does not hold what Haive wrote there, so delete it by hand if it should go';

const keptRefusal = (diskPath: string) => `kept ${diskPath}: ${NOT_WHAT_HAIVE_WROTE}`;

const unjudgedRefusal = (diskPath: string) =>
  `kept ${diskPath}: it could not be compared with what Haive wrote there (a link, not a regular ` +
  `file, or larger than ${RULES_FILE_READ_CAP} bytes), so delete it by hand if it should go`;

/** Why the upgrade leaves a path it did not read as it is. */
export function unreadWording(reason: UnreadReason): string {
  if (reason === 'oversized') return `it is larger than ${RULES_FILE_READ_CAP} bytes`;
  return reason === 'undecodable'
    ? 'it is not valid UTF-8, so writing it back would change more than the upgrade means to'
    : 'it is not a regular file the upgrade could read';
}

/** `content` is what a removal took: the file, or the rules region with its markers. */
export type Removal =
  | { outcome: 'removed'; content: string }
  | { outcome: 'absent' }
  | { outcome: 'kept'; refusal: string };

/** Remove the file at `rel`, or the rules region alone, only while it holds `writtenHash`, judged on
 *  the bytes removed: a row alone proves nothing, since 12 records one for a file 07 skipped. With
 *  `exact` (hashes of raw bytes) `writtenHash` is not read, and a save differing only in line
 *  endings or blank lines stays. */
export async function removeIfHaives(
  repoPath: string,
  rel: string,
  entry: { diskPath: string; templateKind: string; fileCreated?: boolean },
  writtenHash: string | null | undefined,
  exact?: ReadonlySet<string>,
): Promise<Removal> {
  let judged = false;
  let undecodable = false;
  const haives = (text: string) => {
    judged = true;
    return exact ? exact.has(sha256Hex(text)) : sha256Hex(normalizeContent(text)) === writtenHash;
  };
  /** Whether a file left without its region holds nothing of the person's. */
  const emptied = (rest: string) => (exact ? rest === '' || rest === '\n' : rest.trim() === '');
  const kept = (): Removal => ({
    outcome: 'kept',
    refusal: undecodable
      ? `kept ${entry.diskPath}: ${unreadWording('undecodable')}`
      : judged
        ? keptRefusal(entry.diskPath)
        : unjudgedRefusal(entry.diskPath),
  });
  const cap = { maxBytes: RULES_FILE_READ_CAP };
  try {
    let content = '';
    if (entry.templateKind !== CLI_RULES_TEMPLATE_KIND) {
      const result = await removeFileIfNoFollow(
        repoPath,
        rel,
        (data) => {
          const text = decodeUtf8Strict(data);
          if (text === null) {
            undecodable = true;
            return false;
          }
          content = text;
          return haives(content);
        },
        cap,
      );
      if (result === 'kept') return kept();
      return result === 'removed' ? { outcome: 'removed', content } : { outcome: 'absent' };
    }
    if (entry.fileCreated) {
      // A file created for the region goes whole while nothing but the region was written to it.
      const whole = await removeFileIfNoFollow(
        repoPath,
        rel,
        (data) => {
          const current = decodeUtf8Strict(data);
          if (current === null) {
            undecodable = true;
            return false;
          }
          const region = extractRegion(current, CLI_RULES_START, CLI_RULES_END);
          content = region ?? '';
          return (
            region !== null &&
            haives(region) &&
            emptied(upsertRegion(current, '', CLI_RULES_START, CLI_RULES_END))
          );
        },
        cap,
      );
      if (whole === 'removed') return { outcome: 'removed', content };
      if (whole === 'absent') return { outcome: 'absent' };
    }
    let noRegion = false;
    const result = await rewriteFileIfNoFollow(
      repoPath,
      rel,
      (data) => {
        const current = decodeUtf8Strict(data);
        if (current === null) {
          undecodable = true;
          return null;
        }
        const region = extractRegion(current, CLI_RULES_START, CLI_RULES_END);
        noRegion = region === null;
        if (region === null || !haives(region)) return null;
        content = region;
        return Buffer.from(upsertRegion(current, '', CLI_RULES_START, CLI_RULES_END), 'utf8');
      },
      cap,
    );
    if (result === 'rewritten') return { outcome: 'removed', content };
    return result === 'absent' || noRegion ? { outcome: 'absent' } : kept();
  } catch (err) {
    if (isPathContainmentError(err)) {
      if (['link', 'not-directory', 'not-regular-file'].includes(err.reason)) return kept();
    } else if (['ENOENT', 'ENOTDIR'].includes(errno(err) ?? '')) {
      return { outcome: 'absent' };
    }
    throw err;
  }
}

function conflictFieldId(entryId: string): string {
  // radio field ids must not contain characters the renderer treats specially;
  // entryId already embeds disk path so we hash it for a stable short key.
  return `conflict__${sha256Hex(entryId).slice(0, 16)}`;
}

const TEMPLATE_KIND_LABELS: Record<string, string> = {
  agent: 'Agents',
  'agents-index': 'Agent index',
  command: 'Commands',
  'workflow-config': 'Workflow config',
  'plugin-file': 'Plugin files',
  'agents-md-block': 'AGENTS.md blocks',
  'cli-rules-block': 'CLI rules blocks',
  'custom-agent': 'Bundle agents',
  'custom-skill': 'Bundle skills',
  'rtk-config': 'RTK token-saver',
};

function templateKindLabel(kind: string): string {
  return TEMPLATE_KIND_LABELS[kind] ?? kind;
}

/** `diskPath` reaches this step from a plan row — i.e. from the database — and is joined onto the
 *  repository root, so it is validated before it addresses anything.
 *
 *  A bad one is REPORTED and skipped rather than thrown. An upgrade must not fail wholesale because
 *  one row carries a path it should not, and `onboarding_artifacts` was EMPTY on the install this
 *  shipped from, so nothing measured what is actually out there; failing soft is the only honest
 *  default. It also matters that the apply branch below is not inside a `try` — a throw there would
 *  abort every remaining entry.
 *
 *  This validates the derived DISK PATH and never a template id: an id is a composite key that
 *  embeds a path (`plugin.drupal-php-lsp..claude/plugins/…`), which `toSafeRel` would accept while
 *  yielding nonsense, because its first segment contains `..` without BEING `..`. */
export function safeDiskRel(diskPath: string): string | null {
  let rel: string;
  try {
    rel = toSafeRel(diskPath);
  } catch {
    return null;
  }
  if (namesGitData(rel)) return null;
  // `toSafeRel('')` is NOT an error: it drops empty segments and returns `''`, which addresses the
  // ANCHOR itself — legitimate for a read, never for one of these writes or deletes. Left to fall
  // through it would reach the primitives, which refuse it by throwing, in the one branch that has
  // no `try` around it.
  return rel === '' ? null : rel;
}

export interface UpgradeApplyOutput {
  appliedCount: number;
  skippedCount: number;
  deletedCount: number;
  /** Paths already holding the render, recorded as current without a write. Optional because it is
   *  read back from a persisted output that may predate it. */
  adoptedCount?: number;
  warnings: string[];
  rulesImportStubs: RulesImportStubOutcome[];
  /** Every repository path this run wrote, for 03 to stage. Optional because it is read back
   *  from a persisted output that may predate it. */
  writtenPaths?: string[];
  /** Every repository path this run removed, for 03 to stage the removal. Optional likewise. */
  deletedPaths?: string[];
  /** Updates offered ticked that the person left out; 03 does not stage an earlier attempt's
   *  write of them. Optional likewise. */
  untickedPaths?: string[];
  /** Files something was put back into that still hold a change of this upgrade, which 03 therefore
   *  leaves out and names. */
  heldBackPaths?: string[];
  /** Every path this run wrote where nothing stood (no file, or for the rules region no region),
   *  with the live row it retired there, so a rollback puts the absence back. Optional likewise. */
  createdPaths?: CreatedPath[];
  /** Every row this run retired or kept as a baseline: the only rows a rollback of it restores. */
  retiredRowIds?: string[];
  /** Every path whose file, or rules region, this run removed. Each has a baseline among
   *  `retiredRowIds` holding what it removed, so a rollback puts it back. Optional likewise. */
  removedPaths?: string[];
  /** Every rules file this run took an RTK block out of, with the record of what it held, so a
   *  rollback puts the block back. Optional likewise. */
  rtkBlockStrips?: RtkBlockStrip[];
  /** Every rules file this run put the RTK block back into, with the record of what it held, so a
   *  rollback takes the block out again. Optional likewise. */
  rtkBlockRestores?: RtkBlockStrip[];
  /** Every row this run untracked: superseded with its file left alone, so a rollback puts it back
   *  live. Optional likewise. */
  untrackedRowIds?: string[];
  /** Saved copies of conflict files a Retry could still put back and no rollback reads: 03, or 04
   *  for a rollback of this upgrade, deletes them once it has ended well. Optional likewise. */
  savedCopyIds?: string[];
  /** What the project state record write did; 'failed' when it or the retire block after it threw.
   *  Optional because it is read back from a persisted output that may predate it. */
  recordWrite?: 'written' | 'failed' | 'skipped' | 'deferred';
}

/** What a row records about the bytes at its path. */
interface ArtifactRecord {
  templateContentHash: string;
  writtenHash: string;
  writtenContent: string | null;
  lastObservedDiskHash: string | null;
  userModified: boolean;
}

/** What stood at a path before a write: bytes, or nothing (no file, or for the rules region no
 *  region in the file). */
type Standing = { absent: 'file' | 'region' } | { content: string; hash: string };

export interface CreatedPath {
  diskPath: string;
  /** Whether the file itself was missing, which for the rules region is more than the region. */
  fileCreated: boolean;
  retiredRowId: string | null;
}

export interface RtkBlockStrip {
  file: string;
  recordId: string;
}

async function resolvePlanFromStep(ctx: {
  db: import('@haive/database').Database;
  taskId: string;
}): Promise<UpgradePlanOutput> {
  const prev = await loadPreviousStepOutput(ctx.db, ctx.taskId, '01-upgrade-plan');
  const plan = (prev?.output ?? null) as UpgradePlanOutput | null;
  if (!plan) throw new Error('upgrade-apply: 01-upgrade-plan output missing');
  return plan;
}

/** The plan, and what earlier attempts of this step applied of it. */
export interface UpgradeApplyDetect extends UpgradePlanOutput {
  appliedEarlier?: Record<string, AppliedChoice>;
  rtkRestoreApplied?: boolean;
  /** Conflicts whose saved version from before the upgrade is not what the path holds now. */
  savedEarlierVersion?: string[];
}

/** The bytes an apply leaves at the entry's path: for a rules region, what upsertRegion actually
 *  leaves between the markers. */
function renderAsWritten(templateKind: string, newContent: string): string {
  if (templateKind !== CLI_RULES_TEMPLATE_KIND) return newContent;
  const file = upsertRegion('', newContent, CLI_RULES_START, CLI_RULES_END);
  return extractRegion(file, CLI_RULES_START, CLI_RULES_END) ?? newContent;
}

/** The records this task's attempts of this step left, oldest first. */
function loadTaskRecords(db: Database, taskId: string) {
  return db
    .select({
      id: schema.onboardingArtifacts.id,
      diskPath: schema.onboardingArtifacts.diskPath,
      templateId: schema.onboardingArtifacts.templateId,
      templateKind: schema.onboardingArtifacts.templateKind,
      writtenContent: schema.onboardingArtifacts.writtenContent,
      lastObservedDiskHash: schema.onboardingArtifacts.lastObservedDiskHash,
      supersededAt: schema.onboardingArtifacts.supersededAt,
    })
    .from(schema.onboardingArtifacts)
    .where(
      and(
        eq(schema.onboardingArtifacts.taskId, taskId),
        eq(schema.onboardingArtifacts.sourceStepId, '02-upgrade-apply'),
        eq(schema.onboardingArtifacts.source, 'backfill'),
        isNotNull(schema.onboardingArtifacts.supersededAt),
      ),
    )
    .orderBy(asc(schema.onboardingArtifacts.generatedAt));
}

type TaskRecord = Awaited<ReturnType<typeof loadTaskRecords>>[number];

const isRtkBlockRecord = (r: TaskRecord) =>
  r.templateKind === RTK_BLOCK_RECORD || r.templateKind === RTK_BLOCK_RESTORE_RECORD;

/** The newest record of a path holding what stood before the upgrade: a later attempt also
 *  records the render it replaces. */
function preimageOf(
  records: readonly TaskRecord[],
  key: string,
  renders: ReadonlySet<string>,
): TaskRecord | undefined {
  return records
    .filter(
      (r) =>
        choiceKey(r) === key &&
        (r.lastObservedDiskHash === null ||
          r.writtenContent === null ||
          !renders.has(sha256Hex(r.writtenContent))),
    )
    .at(-1);
}

/** The renders any attempt of this task wrote to the entry's path, and the current one, which an
 *  attempt that recorded no choice wrote. */
function rendersOf(
  renders: ReadonlyMap<string, ReadonlySet<string>>,
  entry: UpgradePlanEntry,
): Set<string> {
  const ours = new Set(renders.get(choiceKey(entry)));
  if (entry.newContent) {
    ours.add(sha256Hex(renderAsWritten(entry.templateKind, entry.newContent)));
  }
  return ours;
}

/** The conflicts whose saved version from before the upgrade a Keep can still put back. */
async function conflictsWithSavedCopy(
  ctx: StepContext,
  entries: readonly UpgradePlanEntry[],
  records: readonly TaskRecord[],
): Promise<string[]> {
  const renders = await loadRenders(ctx.db, ctx.taskId);
  const found: string[] = [];
  for (const entry of entries) {
    if (entry.bucket !== 'conflict') continue;
    const saved = preimageOf(records, choiceKey(entry), rendersOf(renders, entry));
    const rel = safeDiskRel(entry.diskPath);
    if (rel === null || !saved?.lastObservedDiskHash || saved.writtenContent === null) continue;
    const now = await pathContent(ctx.repoPath, rel, entry.templateKind).catch(() => undefined);
    if (now?.content !== saved.writtenContent) found.push(entry.entryId);
  }
  return found;
}

async function textAt(repoPath: string, rel: string): Promise<string | null> {
  const read = await readUpgradeFile(repoPath, rel);
  return read.kind === 'text' ? read.text : null;
}

/** This task's RTK strip and restore records that describe their file as it stands, or as the task's
 *  own last write left it with the block still as Haive left it (gone, or unedited). */
async function standingRtkRecords(ctx: StepContext): Promise<TaskRecord[]> {
  const records = (await loadTaskRecords(ctx.db, ctx.taskId)).filter(isRtkBlockRecord);
  const applied = records.length > 0 ? await loadAppliedPaths(ctx.db, ctx.taskId) : new Map();
  const standing: TaskRecord[] = [];
  for (const record of records) {
    const text = await textAt(ctx.repoPath, record.diskPath);
    if (text === null) continue;
    const blocks = withoutRtkBlocks(text)?.blocks ?? [];
    const blockAsLeft =
      record.templateKind === RTK_BLOCK_RECORD
        ? blocks.length === 0
        : blocks.length === 1 && blocks[0]!.trim() === buildRtkAwarenessBlock().trim();
    if (
      sha256Hex(normalizeContent(text)) === record.lastObservedDiskHash ||
      (blockAsLeft && sha256Hex(text) === applied.get(record.diskPath))
    ) {
      standing.push(record);
    }
  }
  return standing;
}

/** The upgrade changed a file an RTK record describes: the record follows, so a rollback and a
 *  retry still read it as standing. */
async function followRtkRecords(ctx: StepContext, standing: TaskRecord[]): Promise<void> {
  for (const record of standing) {
    const text = await textAt(ctx.repoPath, record.diskPath);
    if (text === null) continue;
    const hash = sha256Hex(normalizeContent(text));
    if (hash === record.lastObservedDiskHash) continue;
    let before: string;
    if (record.templateKind === RTK_BLOCK_RECORD) {
      const blocks = (withoutRtkBlocks(record.writtenContent ?? '')?.blocks ?? []).join('');
      const sep = text.length === 0 || text.endsWith('\n') ? '' : '\n';
      before = `${text}${sep}${blocks}`;
    } else {
      before = withoutRtkBlocks(text)?.text ?? text;
    }
    const beforeHash = sha256Hex(normalizeContent(before));
    await ctx.db
      .update(schema.onboardingArtifacts)
      .set({
        writtenContent: before,
        writtenHash: beforeHash,
        templateContentHash: beforeHash,
        lastObservedDiskHash: hash,
      })
      .where(eq(schema.onboardingArtifacts.id, record.id));
  }
}

/** Put the disk back to what stood before the attempt that made `prior`. A refusal is a warning. */
async function undoOnDisk(
  ctx: StepContext,
  entry: UpgradePlanEntry,
  prior: ChoiceRecord,
  record: TaskRecord | undefined,
  renders: ReadonlySet<string>,
  warnings: string[],
): Promise<void> {
  const choice = prior.choice;
  if (choice === 'untrack' || choice === 'keep') return;
  if (choice === 'apply' && !record) return;
  const notBack = (why: string) => warnings.push(`did not put back ${entry.diskPath}: ${why}`);
  const rel = safeDiskRel(entry.diskPath);
  if (rel === null) {
    notBack('not a path inside the repository');
    return;
  }
  const rules = entry.templateKind === CLI_RULES_TEMPLATE_KIND;

  if (choice === 'delete') {
    if (record?.writtenContent == null) {
      const now = await pathContent(ctx.repoPath, rel, entry.templateKind).catch(() => undefined);
      if (now === null) return;
      notBack('there is no record of what was removed');
      return;
    }
    const back = await restoreRemoved(
      ctx.repoPath,
      rel,
      entry.templateKind,
      record.writtenContent,
      prior.regionAt,
    );
    if (back !== 'restored') notBack('something else is there now, or it cannot be read');
    return;
  }

  if (choice === 'strip') {
    const before = record?.writtenContent ?? entry.currentContent;
    const after = before === null ? null : withoutRtkHookEntry(entry.templateId, before);
    if (before === null || after === null) {
      notBack('there is no record of what was there');
      return;
    }
    let same = false;
    let result;
    try {
      result = await rewriteFileIfNoFollow(
        ctx.repoPath,
        rel,
        (data) => {
          const current = decodeUtf8Strict(data);
          same = current === before;
          return current === after ? Buffer.from(before, 'utf8') : null;
        },
        { maxBytes: RULES_FILE_READ_CAP },
      );
    } catch (err) {
      if (!(err instanceof ParkedFileError)) throw err;
      notBack(err.message);
      return;
    }
    if (result !== 'rewritten' && !same) notBack('it changed after the upgrade');
    return;
  }

  if (!record || renders.size === 0) return;
  if (record.lastObservedDiskHash === null) {
    // A marker: nothing stood here before the write.
    const removal = await removeIfHaives(
      ctx.repoPath,
      rel,
      {
        diskPath: entry.diskPath,
        templateKind: entry.templateKind,
        fileCreated: record.writtenContent === null,
      },
      null,
      renders,
    );
    if (removal.outcome === 'kept') warnings.push(removal.refusal);
    return;
  }
  const restore = record.writtenContent;
  if (restore === null) return;
  const read = await readUpgradeFile(ctx.repoPath, rel);
  if (read.kind === 'unread') {
    // Failing keeps the record, which is all that holds the old bytes.
    throw new Error(
      `could not put back ${entry.diskPath} (${unreadWording(read.reason)}); retry once it can be read`,
    );
  }
  try {
    const { restored, seen } = await putBackOverwritten(ctx.repoPath, rel, {
      rules,
      renders,
      restore,
    });
    if (!restored && seen?.content !== restore) notBack('it changed after the upgrade');
  } catch (err) {
    if (!(err instanceof ParkedFileError)) throw err;
    notBack(err.message);
  }
}

/** Put the rows back: this attempt's rows at the path retired, the one it retired live again, and
 *  what a Keep moved restored from its record. */
async function undoRows(
  tx: DbTx,
  ctx: StepContext,
  repositoryId: string,
  entry: UpgradePlanEntry,
  prior: ChoiceRecord,
): Promise<void> {
  const retired = await loadRetired(tx, ctx.taskId);
  const rows = schema.onboardingArtifacts;
  const now = new Date();
  await tx
    .update(rows)
    .set({ supersededAt: now, updatedAt: now })
    .where(
      and(
        eq(rows.taskId, ctx.taskId),
        eq(rows.sourceStepId, '02-upgrade-apply'),
        eq(rows.repositoryId, repositoryId),
        eq(rows.diskPath, entry.diskPath),
        eq(rows.templateId, entry.templateId),
        isNull(rows.supersededAt),
      ),
    );
  const at = await tx
    .select({
      id: rows.id,
      templateId: rows.templateId,
      supersededAt: rows.supersededAt,
      taskId: rows.taskId,
      sourceStepId: rows.sourceStepId,
      source: rows.source,
    })
    .from(rows)
    .where(and(eq(rows.repositoryId, repositoryId), eq(rows.diskPath, entry.diskPath)));
  if (!at.some((r) => r.supersededAt === null)) {
    const ours = at.filter((r) => retired.has(r.id));
    const planned = at.find((r) => r.id === entry.liveArtifactId);
    // This task's own upgrade row describes the write being taken back.
    const ownWrite =
      planned?.taskId === ctx.taskId &&
      planned.sourceStepId === '02-upgrade-apply' &&
      planned.source === 'upgrade';
    const back =
      // An untrack left the file alone, so the row the plan saw still describes it.
      (prior.choice === 'untrack' ? planned : undefined) ??
      ours.find((r) => r.id === entry.liveArtifactId) ??
      ours.find((r) => r.templateId === entry.templateId) ??
      // An attempt made before retired rows were recorded.
      (ownWrite ? undefined : planned);
    if (back) {
      await tx.update(rows).set({ supersededAt: null, updatedAt: now }).where(eq(rows.id, back.id));
    }
  }
  if (prior.choice !== 'keep' || !prior.row) return;
  const [kept] = await tx
    .select({
      templateContentHash: rows.templateContentHash,
      templateSchemaVersion: rows.templateSchemaVersion,
      writtenHash: rows.writtenHash,
      writtenContent: rows.writtenContent,
      lastObservedDiskHash: rows.lastObservedDiskHash,
      userModified: rows.userModified,
      bundleItemId: rows.bundleItemId,
    })
    .from(rows)
    .where(eq(rows.id, prior.row.recordId));
  if (!kept) return;
  await tx
    .update(rows)
    .set({ ...kept, templateId: prior.row.templateId, updatedAt: now })
    .where(eq(rows.id, prior.row.id));
  await tx.delete(rows).where(eq(rows.id, prior.row.recordId));
}

function groupEntriesForForm(entries: UpgradePlanEntry[]): {
  adopted: UpgradePlanEntry[];
  cleanUpdates: UpgradePlanEntry[];
  newArtifacts: UpgradePlanEntry[];
  userDeleted: UpgradePlanEntry[];
  conflicts: UpgradePlanEntry[];
  obsolete: UpgradePlanEntry[];
  foreign: UpgradePlanEntry[];
  unread: UpgradePlanEntry[];
} {
  const read = entries.filter((e) => e.unread === undefined);
  return {
    adopted: read.filter((e) => e.bucket === 'adopt'),
    cleanUpdates: read.filter((e) => e.bucket === 'clean_update'),
    newArtifacts: read.filter((e) => e.bucket === 'new_artifact'),
    userDeleted: read.filter((e) => e.bucket === 'user_deleted'),
    conflicts: read.filter((e) => e.bucket === 'conflict'),
    obsolete: read.filter((e) => e.bucket === 'obsolete'),
    foreign: entries.filter((e) => e.bucket === 'foreign'),
    unread: entries.filter(
      (e) => e.unread !== undefined && e.bucket !== 'unchanged' && e.bucket !== 'foreign',
    ),
  };
}

export const upgradeApplyStep: StepDefinition<UpgradeApplyDetect, UpgradeApplyOutput> = {
  metadata: {
    id: '02-upgrade-apply',
    workflowType: 'onboarding_upgrade',
    index: 2,
    title: 'Apply upgrade',
    description: 'Select which template changes to apply. Conflicts require explicit resolution.',
    requiresCli: false,
  },

  async shouldRun(ctx) {
    const { shouldRunUpgrade } = await import('./04-upgrade-rollback.js');
    return shouldRunUpgrade(ctx);
  },

  async detect(ctx): Promise<UpgradeApplyDetect> {
    const plan = await resolvePlanFromStep({ db: ctx.db, taskId: ctx.taskId });
    const choices = await loadChoices(ctx.db, ctx.taskId);
    const appliedEarlier: Record<string, AppliedChoice> = {};
    for (const entry of plan.entries) {
      const choice = choiceFor(choices, entry)?.choice;
      if (choice && offers(entry, choice)) appliedEarlier[entry.entryId] = choice;
    }
    const records = await loadTaskRecords(ctx.db, ctx.taskId);
    const rtkRestoreApplied = records.some(
      (r) => r.templateKind === RTK_BLOCK_RESTORE_RECORD && r.diskPath === RTK_BLOCK_HOME,
    );
    const savedEarlierVersion = await conflictsWithSavedCopy(ctx, plan.entries, records);
    return { ...plan, appliedEarlier, rtkRestoreApplied, savedEarlierVersion };
  },

  form(_ctx, detected): FormSchema | null {
    const {
      adopted,
      cleanUpdates,
      newArtifacts,
      userDeleted,
      conflicts,
      obsolete,
      foreign,
      unread,
    } = groupEntriesForForm(detected.entries);
    const fields: FormSchema['fields'] = [];
    const earlier = detected.appliedEarlier ?? {};
    const appliedAs = (entries: UpgradePlanEntry[], choice: AppliedChoice) =>
      entries.filter((e) => earlier[e.entryId] === choice).map((e) => e.entryId);

    const toOptions = (
      entries: UpgradePlanEntry[],
      describe?: (e: UpgradePlanEntry) => string | null,
    ) =>
      entries.map((e) => {
        const opt: {
          value: string;
          label: string;
          group: string;
          description?: string;
          details?: {
            kind: 'diff';
            baseline: string | null;
            current: string;
            editable: boolean;
          };
        } = {
          value: e.entryId,
          label: e.diskPath,
          group: templateKindLabel(e.templateKind),
        };
        const description = describe?.(e);
        if (description) opt.description = description;
        if (e.newContent !== null) {
          // Diff baseline = what's actually on disk now (currentContent), so
          // the user sees the change relative to their current state — not the
          // prior baseline hash. For new_artifact / user_deleted, currentContent
          // is null and the renderer treats null as an empty file (all-added).
          opt.details = {
            kind: 'diff',
            baseline: e.currentContent,
            current: e.newContent,
            editable: false,
          };
        }
        return opt;
      });

    if (cleanUpdates.length > 0) {
      fields.push({
        type: 'multi-select',
        id: 'selectedUpdates',
        label: 'Template updates (safe to apply)',
        description: `${cleanUpdates.length} artifact(s) changed upstream; your copies match the prior baseline.`,
        options: toOptions(cleanUpdates),
        defaults: cleanUpdates.map((e) => e.entryId),
      });
    }
    if (newArtifacts.length > 0) {
      fields.push({
        type: 'multi-select',
        id: 'selectedNew',
        label: 'New templates (not yet installed)',
        description: `${newArtifacts.length} new artifact(s) introduced by the current Haive release.`,
        options: toOptions(newArtifacts),
        defaults: newArtifacts.map((e) => e.entryId),
      });
    }
    if (userDeleted.length > 0) {
      fields.push({
        type: 'multi-select',
        id: 'selectedReinstate',
        label: 'Reinstate deleted files',
        description: `${userDeleted.length} artifact(s) you had installed are missing from disk.`,
        options: toOptions(userDeleted),
        defaults: appliedAs(userDeleted, 'apply'),
      });
    }
    const savedEarlier = new Set(detected.savedEarlierVersion);
    for (const c of conflicts) {
      const why = c.liveArtifactId
        ? 'Your copy differs from the prior baseline AND the template changed. Pick one.'
        : 'Haive has no record of writing this file, and it differs from the template. Pick one.';
      fields.push({
        type: 'radio',
        id: conflictFieldId(c.entryId),
        label: `Conflict: ${c.diskPath}`,
        description: savedEarlier.has(c.entryId) ? `${why} ${EARLIER_VERSION_KEPT}` : why,
        details:
          c.newContent !== null
            ? {
                kind: 'diff' as const,
                baseline: c.currentContent,
                current: c.newContent,
                editable: false,
              }
            : undefined,
        options: [
          { value: 'apply_theirs', label: 'Overwrite with new template' },
          { value: 'keep_ours', label: 'Keep my edits (do not update)' },
          { value: 'skip', label: 'Skip (re-prompt on next upgrade)' },
        ],
        default:
          earlier[c.entryId] === 'apply'
            ? 'apply_theirs'
            : earlier[c.entryId] === 'keep'
              ? 'keep_ours'
              : 'skip',
      });
    }
    const strippable = obsolete.flatMap((e) => {
      const stripped = rtkHookStripPreview(e);
      return stripped === null ? [] : [{ entry: e, stripped }];
    });
    const removable = obsolete.filter((e) => offers(e, 'delete'));
    if (removable.length > 0) {
      fields.push({
        type: 'multi-select',
        id: 'selectedObsoleteRemovals',
        label: 'Delete obsolete files',
        description: `${removable.length} artifact(s) Haive no longer manages. Select to remove from disk.`,
        options: toOptions(removable),
        defaults: appliedAs(removable, 'delete'),
      });
    }
    const keepable = obsolete.filter((e) => offers(e, 'untrack'));
    if (keepable.length > 0) {
      fields.push({
        type: 'multi-select',
        id: 'selectedObsoleteUntracks',
        label: 'Keep these files, and stop tracking them',
        description:
          `${keepable.length} artifact(s) Haive no longer manages. Select to leave the file where ` +
          'it is and stop tracking it, so later upgrades do not offer it again. A file also ' +
          'selected for deletion is deleted.',
        options: toOptions(keepable, (e) =>
          removes(e) ? null : `Not offered for deletion: ${NOT_WHAT_HAIVE_WROTE}.`,
        ),
        defaults: appliedAs(keepable, 'untrack'),
      });
    }
    if (strippable.length > 0) {
      fields.push({
        type: 'multi-select',
        id: 'selectedRtkHookStrips',
        label: 'Remove the RTK hook from settings files you edited',
        description:
          `${strippable.length} RTK settings file(s) Haive no longer manages still hold its hook, ` +
          'and your edits keep them from being deleted. Select one to take out the RTK hook alone; ' +
          'the rest of the file stays.',
        options: strippable.map(({ entry, stripped }) => ({
          value: entry.entryId,
          label: entry.diskPath,
          group: templateKindLabel(entry.templateKind),
          details: {
            kind: 'diff' as const,
            baseline: entry.currentContent,
            current: stripped,
            editable: false,
          },
        })),
        defaults: appliedAs(
          strippable.map((s) => s.entry),
          'strip',
        ),
      });
    }
    const missingImports = detected.missingRulesImports ?? [];
    if (missingImports.length > 0) {
      fields.push({
        type: 'note',
        id: 'rulesImportNote',
        label: 'Restores the AGENTS.md import',
        body:
          `${missingImports.map((f) => `\`${f}\``).join(', ')} will get an \`@AGENTS.md\` line, ` +
          'so its CLI loads AGENTS.md and the rules in it.',
        variant: 'info',
      });
    }
    if (unread.length > 0) {
      fields.push({
        type: 'note',
        id: 'unreadNote',
        label: 'Not read, left as they are',
        body:
          'The upgrade did not read these, so it changes nothing there:\n\n' +
          unread.map((e) => `- \`${e.diskPath}\`: ${unreadWording(e.unread!)}`).join('\n'),
        variant: 'warning',
      });
    }
    const rtkBlocks = detected.rtkBlockLeftovers ?? [];
    if (rtkBlocks.length > 0) {
      fields.push({
        type: 'note',
        id: 'rtkBlockNote',
        label: 'Takes out the RTK block',
        body:
          'RTK is switched off for this repository, so the RTK block comes out of ' +
          `${rtkBlocks.map((f) => `\`${f}\``).join(', ')}.`,
        variant: 'info',
      });
    }

    if ((detected.rtkBlockRestorable ?? []).includes(RTK_BLOCK_HOME)) {
      fields.push({
        type: 'checkbox',
        id: RESTORE_RTK_BLOCK_FIELD,
        label: `Put the RTK block back into \`${RTK_BLOCK_HOME}\``,
        description: 'RTK is on again, and an earlier upgrade took the block out.',
        default: detected.rtkRestoreApplied === true,
      });
    }

    if (fields.length === 0) return null;
    const offered = [...userDeleted, ...conflicts, ...obsolete, ...cleanUpdates, ...newArtifacts];
    if (
      offered.some((e) => earlier[e.entryId] !== undefined) ||
      (detected.rtkRestoreApplied === true && fields.some((f) => f.id === RESTORE_RTK_BLOCK_FIELD))
    ) {
      fields.unshift({
        type: 'note',
        id: 'appliedEarlierNote',
        label: 'Applied by an earlier attempt',
        body:
          'An earlier attempt of this step applied some of these, so they start selected. ' +
          'Unselecting one puts back what was there before the upgrade.',
        variant: 'info',
      });
    }
    if (adopted.length > 0) {
      fields.push({
        type: 'note',
        id: 'adoptedNote',
        label: 'Already up to date',
        body:
          'These already hold the new template, so they are recorded as up to date and not ' +
          `rewritten:\n\n${adopted.map((e) => `- \`${e.diskPath}\``).join('\n')}`,
        variant: 'info',
      });
    }

    if (foreign.length > 0) {
      fields.push({
        type: 'note',
        id: 'foreignNote',
        label: "Another install's, left as they are",
        body:
          "These came from another install's record and this install cannot manage them, so " +
          `the upgrade changes nothing there:\n\n${foreign.map((e) => `- \`${e.diskPath}\``).join('\n')}`,
        variant: 'info',
      });
    }

    return {
      title: 'Upgrade selections',
      description: 'Pick which template changes to apply. Unselected items are skipped.',
      fields,
      submitLabel: 'Apply selected changes',
    };
  },

  async apply(ctx, args): Promise<UpgradeApplyOutput> {
    const plan = args.detected;
    const original = readRenderContextColumn(plan.renderContextColumn);
    if (
      plan.renderContextColumn !== undefined &&
      plan.renderCtxSnapshot.cliTargets === undefined &&
      (original.kind !== 'column' || original.column.cliTargets === undefined)
    ) {
      // Compare the writer's complete result (membership, fallback and derived metadata) with the
      // old plan's immutable own-result proof. NULL originals and same-name fallback changes can
      // differ too. Refuse before product/ledger writes; never extend the original allowlist.
      await ctx.db
        .transaction(async (tx) => {
          const [previousWait] = await tx.execute<{ value: string }>(
            sql`select current_setting('lock_timeout') as value`,
          );
          await tx.execute(
            sql`select set_config('lock_timeout', ${`${REPOSITORY_TASKS_LOCK_TIMEOUT_MS}ms`}, true)`,
          );
          await lockRepositoryTasksKey(tx, plan.repositoryId);
          await lockProjectState(tx, plan.repositoryId);
          const [locked] = await tx
            .select({ renderContext: schema.repositories.renderContext })
            .from(schema.repositories)
            .where(eq(schema.repositories.id, plan.repositoryId))
            .for('no key update');
          await tx.execute(sql`select set_config('lock_timeout', ${previousWait!.value}, true)`);
          await refuseReleasedCheckout(tx, ctx.taskId, plan.repositoryId);
          await refuseMovedColumn(tx, plan.repositoryId, plannedColumns(plan));
          const current = readRenderContextColumn(locked?.renderContext);
          const caller = renderContextColumnFor(
            plan.renderCtxSnapshot as unknown as TemplateRenderContext,
            plan.rtkFollowsLive === true,
          );
          const recovered =
            current.kind === 'column' && current.column.cliTargets !== undefined
              ? undefined
              : recoverCliMembership(await loadLiveArtifacts(tx, plan.repositoryId));
          const completed = completeWriterCliMembership(
            caller,
            current.kind === 'column' ? current.column : caller,
            recovered,
          );
          // Preserve the original stale-render refusal too: inheritance can normalize a caller's
          // different recorded names into the predicted column, but its planned files still differ.
          const plannedNames =
            recordedCliTargets(caller) ??
            (original.kind === 'column' ? recordedCliTargets(original.column) : undefined);
          if (
            completed.cliTargets !== undefined &&
            !sameValue(
              [...new Set(completed.cliTargets)].sort(),
              plannedNames === undefined ? null : [...new Set(plannedNames)].sort(),
            )
          )
            throw new Error(PLAN_NO_LONGER_HOLDS);
          const admitted =
            completed.cliTargets === undefined ? caller : inheritCliMembership(caller, completed);
          if (!sameValue(admitted, ownRecordColumn(plan))) throw new Error(PLAN_NO_LONGER_HOLDS);
        })
        .catch((err: unknown) => {
          if (isLockNotAvailable(err)) {
            ctx.logger.warn({ err, repositoryId: plan.repositoryId }, 'upgrade lock unavailable');
            // Log the original before replacing it: a bound-query cause hides this sentence.
            throw new Error('Repository is busy. Retry this step in a moment.');
          }
          throw err instanceof ProjectStateMovedError ? new Error(PLAN_NO_LONGER_HOLDS) : err;
        });
    }
    const values = args.formValues;
    const warnings: string[] = [];
    const rowContext = recordableContext(plan.renderCtxSnapshot, plan.rtkFollowsLive === true);

    // The form parks between the plan and this apply, and RTK switched meanwhile leaves the plan's
    // RTK actions pointing the wrong way.
    const plannedRtk = plan.renderCtxSnapshot.rtkEnabled;
    const [liveRepo] = await ctx.db
      .select({
        rtkEnabled: schema.repositories.rtkEnabled,
        rtkChoiceMadeAt: schema.repositories.rtkChoiceMadeAt,
      })
      .from(schema.repositories)
      .where(eq(schema.repositories.id, plan.repositoryId))
      .limit(1);
    if (
      liveRepo &&
      (plan.rtkFollowsLive === true
        ? typeof plannedRtk === 'boolean' && liveRepo.rtkEnabled !== plannedRtk
        : isRtkChoiceRecorded(false, liveRepo.rtkChoiceMadeAt))
    ) {
      throw new Error(
        `RTK was switched ${liveRepo.rtkEnabled ? 'on' : 'off'} after this upgrade was planned, so ` +
          'its plan no longer holds. Retry the plan step to plan the upgrade again.',
      );
    }
    // A sync that began before this upgrade was live can commit after 01 read the column; writing
    // this plan's context back would undo it. Read under the sync's lock: a sync in flight commits
    // first, and one after it sees this live upgrade and defers. A sync never clears the column.
    if (plan.renderContextColumn !== undefined) {
      const now = await ctx.db.transaction(async (tx) => {
        await lockProjectState(tx, plan.repositoryId);
        return readRenderContextColumnRaw(tx, plan.repositoryId);
      });
      // A retry after this plan's own record write committed finds the column it wrote.
      if (
        now !== null &&
        !sameValue(now, plan.renderContextColumn) &&
        !sameValue(now, ownRecordColumn(plan))
      ) {
        throw new Error(PLAN_NO_LONGER_HOLDS);
      }
    }
    // The region is written from the plan's `newContent`, never rendered again, so a form parked across
    // a change of the repository's rules override would write a region nobody approved. Read under the
    // same lock, before any write; NULL (the default rules) and '' (no region) are different overrides.
    if (plan.agentRulesOverride !== undefined) {
      const now = await ctx.db.transaction(async (tx) => {
        await lockProjectState(tx, plan.repositoryId);
        return readAgentRulesOverrideRaw(tx, plan.repositoryId);
      });
      if (!sameValue(now, plan.agentRulesOverride)) throw new Error(PLAN_NO_LONGER_HOLDS);
    }
    const haiveVersion = getHaiveVersion();

    const selectedUpdates = new Set<string>(toStringArray(values.selectedUpdates));
    const selectedNew = new Set<string>(toStringArray(values.selectedNew));
    const selectedReinstate = new Set<string>(toStringArray(values.selectedReinstate));
    const selectedObsoleteRemovals = new Set<string>(
      toStringArray(values.selectedObsoleteRemovals),
    );
    const selectedRtkHookStrips = new Set<string>(toStringArray(values.selectedRtkHookStrips));
    const selectedObsoleteUntracks = new Set<string>(
      toStringArray(values.selectedObsoleteUntracks),
    );

    const conflictChoices = new Map<string, ConflictChoice>();
    for (const e of plan.entries) {
      if (e.bucket !== 'conflict') continue;
      const raw = values[conflictFieldId(e.entryId)];
      const choice =
        typeof raw === 'string' && (CONFLICT_CHOICE_VALUES as readonly string[]).includes(raw)
          ? (raw as ConflictChoice)
          : 'skip';
      conflictChoices.set(e.entryId, choice);
    }

    let appliedCount = 0;
    let skippedCount = 0;
    let deletedCount = 0;
    // Live rows whose file already holds the render, each replaced by a row claiming it.
    const adoptions: {
      liveId: string;
      row: typeof schema.onboardingArtifacts.$inferInsert;
    }[] = [];
    const writtenPaths: string[] = [];
    const deletedPaths: string[] = [];
    /** Updates the person unticked: 03 leaves out what an earlier attempt wrote there. */
    const untickedPaths: string[] = [];
    const leaveOut = (diskPath: string) => {
      if (!untickedPaths.includes(diskPath)) untickedPaths.push(diskPath);
    };
    // Kept in events too: a Retry finds these files current and reports writing none of them.
    const notePaths = async (written: string[], removed: string[] = []): Promise<void> => {
      for (const rel of written) {
        writtenPaths.push(rel);
        const hashes = await diskHashes(ctx.repoPath, rel);
        if (hashes !== null) await recordAppliedPath(ctx, rel, hashes.raw);
      }
      for (const rel of removed) {
        deletedPaths.push(rel);
        await recordAppliedPath(ctx, rel, null);
      }
    };
    // An earlier attempt's change, listed again without a write. Never over a put-back: the file may
    // then hold edits the person has not committed, and only a write puts it in the commit again.
    const heldBackPaths: string[] = [];
    const noteStanding = async (rel: string): Promise<void> => {
      if (!(await loadRestoredPaths(ctx.db, ctx.taskId)).has(rel)) await notePaths([rel]);
      else if (!heldBackPaths.includes(rel)) heldBackPaths.push(rel);
    };
    const created: {
      diskPath: string;
      fileCreated: boolean;
      markerId: string;
      /** The row an earlier attempt retired where nothing stood, when its record proves which. */
      provenRetired: string | null;
    }[] = [];
    const removedPaths: string[] = [];

    const rowsToSupersede: string[] = [];
    // Rows whose file is left alone, which a rollback puts back.
    const untrackedRowIds: string[] = [];
    const rowsToInsert: (typeof schema.onboardingArtifacts.$inferInsert)[] = [];
    // Live rows whose conflict was answered "Keep my edits", moved to the version declined.
    const keptInPlace: {
      id: string;
      diskPath: string;
      update: ReturnType<typeof keptRowUpdate>;
    }[] = [];
    // Baselines of what a removal took, each written before the removal it records.
    const removalRecords: string[] = [];
    // What stood at each written path, recorded before the write.
    const preimageIds: string[] = [];
    // Every one of this task's records for the path, not only the newest.
    const preimagesOf = (entry: { templateId: string; diskPath: string }) =>
      and(
        eq(schema.onboardingArtifacts.taskId, ctx.taskId),
        eq(schema.onboardingArtifacts.sourceStepId, '02-upgrade-apply'),
        eq(schema.onboardingArtifacts.source, 'backfill'),
        isNotNull(schema.onboardingArtifacts.supersededAt),
        eq(schema.onboardingArtifacts.templateId, entry.templateId),
        eq(schema.onboardingArtifacts.diskPath, entry.diskPath),
      );
    const spendPreimages = (entry: { templateId: string; diskPath: string }) =>
      ctx.db.delete(schema.onboardingArtifacts).where(preimagesOf(entry));
    // Kept, and not read as pre-images again, where they may still hold the only copy.
    const shelvePreimages = (
      entry: { templateId: string; diskPath: string },
      db: Database | DbTx = ctx.db,
    ) =>
      db.update(schema.onboardingArtifacts).set({ source: 'rollback' }).where(preimagesOf(entry));
    // Once a Keep's copy is back in the file it is spent. The path's older ones were not put back,
    // so they are only set aside: no later retry writes one of them over a save.
    const settlePreimages = async (
      entry: { templateId: string; diskPath: string },
      restoredId: string,
    ) => {
      await shelvePreimages(entry);
      await ctx.db
        .delete(schema.onboardingArtifacts)
        .where(eq(schema.onboardingArtifacts.id, restoredId));
    };
    const selections: ApplySelections = {
      selectedUpdates,
      selectedNew,
      selectedReinstate,
      selectedObsoleteRemovals,
      selectedRtkHookStrips,
      selectedObsoleteUntracks,
      conflictChoices,
    };

    // What an earlier attempt applied and this one leaves unselected goes back first, so the
    // records read below are what still stands.
    const choices = await loadChoices(ctx.db, ctx.taskId);
    const renders = await loadRenders(ctx.db, ctx.taskId);
    const rtkRecords = await standingRtkRecords(ctx);
    // What an attempt that failed part-way wrote after a record is followed before it is read.
    await followRtkRecords(ctx, rtkRecords);
    if (
      (plan.rtkBlockRestorable ?? []).includes(RTK_BLOCK_HOME) &&
      values[RESTORE_RTK_BLOCK_FIELD] !== true
    ) {
      const restored = (await loadTaskRecords(ctx.db, ctx.taskId))
        .filter((r) => r.templateKind === RTK_BLOCK_RESTORE_RECORD && r.diskPath === RTK_BLOCK_HOME)
        .at(-1);
      if (restored) {
        await recordRestoredPath(ctx, RTK_BLOCK_HOME);
        const out = await takeOutRestoredRtkBlock(
          ctx.repoPath,
          RTK_BLOCK_HOME,
          restored.writtenContent ?? '',
          restored.lastObservedDiskHash ?? '',
        );
        if (out.outcome === 'kept' || out.outcome === 'absent') {
          const why = out.outcome === 'kept' ? out.reason : 'it was removed';
          warnings.push(`did not take the RTK block out of ${RTK_BLOCK_HOME}: ${why}`);
        }
        const records = { templateId: RTK_BLOCK_RESTORE_RECORD, diskPath: RTK_BLOCK_HOME };
        await (out.outcome === 'kept' ? shelvePreimages(records) : spendPreimages(records));
      }
    }
    for (const entry of [...plan.entries].reverse()) {
      const prior = choiceFor(choices, entry);
      if (!prior?.choice || !offers(entry, prior.choice)) continue;
      const action = classifyApplyAction(entry, plan.entries, selections);
      // The keep branch puts an overwrite back itself.
      if (action === prior.choice || (prior.choice === 'apply' && action === 'keep')) continue;
      const written = renders.get(choiceKey(entry)) ?? new Set<string>();
      const record = preimageOf(
        await loadTaskRecords(ctx.db, ctx.taskId),
        choiceKey(entry),
        prior.choice === 'apply' ? written : new Set(),
      );
      // An untrack or a Keep taken back changes no file.
      if (prior.choice !== 'untrack' && prior.choice !== 'keep') {
        await recordRestoredPath(ctx, safeDiskRel(entry.diskPath) ?? entry.diskPath);
      }
      await undoOnDisk(ctx, entry, prior, record, written, warnings);
      if (prior.choice === 'delete' || prior.choice === 'untrack') {
        await forgetRemoval(ctx, `${PROJECT_STATE_DIR}/${claimFileName(entry.diskPath)}`);
      }
      // One commit: a choice left standing over rows already put back would be re-submitted
      // against a Keep record that is gone.
      await ctx.db.transaction(async (tx) => {
        await undoRows(tx, ctx, plan.repositoryId, entry, prior);
        // Set aside rather than deleted, since one may hold the only copy of something. An untrack
        // or a Keep taken back consumed none.
        if (prior.choice !== 'untrack' && prior.choice !== 'keep') {
          await shelvePreimages(entry, tx);
        }
        const { templateId, diskPath, bucket } = entry;
        await recordChoice(ctx, { templateId, diskPath, bucket, choice: null }, tx);
      });
      choices.delete(choiceKey(entry));
      leaveOut(entry.diskPath);
    }

    // An attempt that failed part-way leaves its records, and a path it rewrote no longer shows
    // what stood there, so a retry takes the newest record of each path from them.
    const earlierRecords = new Map<string, TaskRecord>();
    const taskRecords = await loadTaskRecords(ctx.db, ctx.taskId);
    for (const r of taskRecords) {
      earlierRecords.set(choiceKey(r), r);
    }
    // The rows the plan saw live: a path still holding what its row records is recorded as that row.
    const planLiveIds = plan.entries.flatMap((e) =>
      e.liveArtifactId && e.bucket !== 'unchanged' && e.bucket !== 'foreign'
        ? [e.liveArtifactId]
        : [],
    );
    const planLive = new Map<
      string,
      {
        templateSchemaVersion: number;
        formValuesSnapshot: Record<string, unknown> | null;
        supersededAt: Date | null;
      }
    >();
    if (planLiveIds.length > 0) {
      for (const r of await ctx.db
        .select({
          id: schema.onboardingArtifacts.id,
          templateSchemaVersion: schema.onboardingArtifacts.templateSchemaVersion,
          formValuesSnapshot: schema.onboardingArtifacts.formValuesSnapshot,
          supersededAt: schema.onboardingArtifacts.supersededAt,
        })
        .from(schema.onboardingArtifacts)
        .where(inArray(schema.onboardingArtifacts.id, planLiveIds))) {
        planLive.set(r.id, r);
      }
    }
    const insertRecord = async (row: typeof schema.onboardingArtifacts.$inferInsert) => {
      const now = new Date();
      const [inserted] = await ctx.db
        .insert(schema.onboardingArtifacts)
        .values({ ...row, supersededAt: now, updatedAt: now })
        .returning({ id: schema.onboardingArtifacts.id });
      return inserted!.id;
    };

    // bundle_item_id is FK-enforced. Resolve all candidate ids from entry
    // templateIds against custom_bundle_items so we can null out linkage for
    // items that have since been deleted (race with bundle re-ingest).
    const candidateBundleItemIds = new Set<string>();
    for (const entry of plan.entries) {
      const id = extractBundleItemId(entry.templateId);
      if (id) candidateBundleItemIds.add(id);
    }
    const liveBundleItemIds = new Set<string>();
    if (candidateBundleItemIds.size > 0) {
      const found = await ctx.db
        .select({ id: schema.customBundleItems.id })
        .from(schema.customBundleItems)
        .where(inArray(schema.customBundleItems.id, Array.from(candidateBundleItemIds)));
      for (const row of found) liveBundleItemIds.add(row.id);
    }

    for (const entry of plan.entries) {
      const action = classifyApplyAction(entry, plan.entries, selections);
      // These are offered ticked, so unticked was a choice.
      if (
        action === 'skip' &&
        entry.unread === undefined &&
        (entry.bucket === 'clean_update' || entry.bucket === 'new_artifact')
      ) {
        leaveOut(entry.diskPath);
      }
      const prior = choiceFor(choices, entry);
      /** Written ahead of the change it names, so a failed attempt leaves it. */
      const chose = (
        choice: AppliedChoice | null,
        more: Pick<ChoiceRecord, 'regionAt' | 'row' | 'wrote'> = {},
      ) =>
        recordChoice(ctx, {
          templateId: entry.templateId,
          diskPath: entry.diskPath,
          bucket: entry.bucket,
          choice,
          ...more,
        });
      /** Ahead of a write, with the hash of what it will write. */
      const choseApply = (newContent: string) =>
        chose('apply', { wrote: sha256Hex(renderAsWritten(entry.templateKind, newContent)) });
      /** For a branch that ends having done nothing: an earlier attempt's same pick still stands. */
      const unchose = () => (prior?.choice === action ? recordChoice(ctx, prior) : chose(null));
      const artifactRow = (record: ArtifactRecord, source: 'upgrade' | 'backfill') => ({
        userId: ctx.userId,
        repositoryId: plan.repositoryId,
        taskId: ctx.taskId,
        diskPath: entry.diskPath,
        templateId: entry.templateId,
        templateKind: entry.templateKind,
        templateSchemaVersion: entry.templateSchemaVersion ?? 1,
        ...record,
        formValuesSnapshot: rowContext,
        sourceStepId: '02-upgrade-apply',
        source,
        haiveVersion,
        bundleItemId: resolveBundleItemId(entry.templateId, liveBundleItemIds),
      });
      const key = choiceKey(entry);
      /** Records what stands at the path, in its own statement ahead of the write so a failed attempt
       *  leaves it; a retry finding the render an earlier attempt wrote takes that attempt's record. */
      const recordBeforeWrite = async (standing: Standing, render: string) => {
        const renderHash = sha256Hex(normalizeContent(render));
        const holdsRender = 'hash' in standing && standing.hash === renderHash;
        const earlier = earlierRecords.get(key);
        const live = entry.liveArtifactId ? planLive.get(entry.liveArtifactId) : undefined;
        if (holdsRender && earlier) {
          if (earlier.lastObservedDiskHash !== null) {
            preimageIds.push(earlier.id);
            return;
          }
          // Its record takes the instant the row beside it was retired, so an equal one is that row.
          const proven =
            live?.supersededAt && live.supersededAt.getTime() === earlier.supersededAt?.getTime();
          created.push({
            diskPath: entry.diskPath,
            fileCreated: earlier.writtenContent === null,
            markerId: earlier.id,
            provenRetired: proven ? entry.liveArtifactId : null,
          });
          return;
        }
        if ('absent' in standing) {
          // Nothing stood here: a marker, whose missing observed hash is what tells it apart.
          const markerId = await insertRecord(
            artifactRow(
              {
                templateContentHash: renderHash,
                writtenHash: renderHash,
                writtenContent: standing.absent === 'file' ? null : '',
                lastObservedDiskHash: null,
                userModified: false,
              },
              'backfill',
            ),
          );
          created.push({
            diskPath: entry.diskPath,
            fileCreated: standing.absent === 'file',
            markerId,
            provenRetired: null,
          });
          return;
        }
        if (holdsRender && entry.liveArtifactId === null) return;
        let record: typeof schema.onboardingArtifacts.$inferInsert;
        if (live && standing.hash === entry.baselineWrittenHash) {
          // What its row records, recorded as that row, so a rollback restores what it always did.
          record = {
            ...artifactRow(
              {
                templateContentHash: entry.baselineTemplateContentHash ?? '',
                writtenHash: standing.hash,
                writtenContent: standing.content,
                lastObservedDiskHash: standing.hash,
                userModified: false,
              },
              'backfill',
            ),
            templateSchemaVersion: live.templateSchemaVersion,
            formValuesSnapshot: live.formValuesSnapshot,
          };
        } else if (entry.templateKind === CLI_RULES_TEMPLATE_KIND) {
          const prior = cliRulesRegionRecord(
            standing.content,
            render,
            await loadCliRulesRenderHashes(ctx.db, plan.repositoryId),
          );
          record = artifactRow(
            {
              templateContentHash: prior.templateContentHash,
              writtenHash: prior.writtenHash,
              writtenContent: prior.content,
              lastObservedDiskHash: prior.templateContentHash,
              userModified: !prior.haiveWritten,
            },
            'backfill',
          );
        } else {
          record = artifactRow(
            backfillRecord(
              {
                templateContentHash: entry.currentTemplateContentHash ?? '',
                writtenHash: renderHash,
              },
              standing,
            ),
            'backfill',
          );
        }
        preimageIds.push(await insertRecord(record));
      };

      if (action === 'skip') {
        skippedCount += 1;
        continue;
      }

      if (action === 'adopt') {
        // The form parks between the plan and this apply, so the file is read again.
        const rel = safeDiskRel(entry.diskPath);
        let now: { content: string; hash: string } | null = null;
        try {
          now = rel === null ? null : await pathContent(ctx.repoPath, rel, entry.templateKind);
        } catch {
          now = null;
        }
        if (now === null || !entry.liveArtifactId || now.hash !== entry.newContentHash) {
          warnings.push(
            `did not record ${entry.diskPath} as up to date: ${namesGitData(entry.diskPath) ? 'it names git data' : 'it changed after the upgrade was planned'}`,
          );
          skippedCount += 1;
          continue;
        }
        adoptions.push({
          liveId: entry.liveArtifactId,
          row: artifactRow(
            {
              templateContentHash: entry.currentTemplateContentHash ?? '',
              writtenHash: now.hash,
              writtenContent: now.content,
              lastObservedDiskHash: now.hash,
              userModified: false,
            },
            'backfill',
          ),
        });
        continue;
      }

      if (action === 'keep') {
        // A decision, not a write: the version declined is recorded against the bytes kept, so
        // the next upgrade offers only a newer one. An untracked path gets a row claiming nothing.
        skippedCount += 1;
        const rel = safeDiskRel(entry.diskPath);
        const ours = rendersOf(renders, entry);
        const earlier = preimageOf(taskRecords, key, ours);
        let kept: { content: string; hash: string } | null = null;
        try {
          kept = rel === null ? null : await pathContent(ctx.repoPath, rel, entry.templateKind);
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          // The person's edits live only in this task's pre-image: failing keeps them for a Retry.
          if (earlier?.lastObservedDiskHash) {
            throw new Error(
              `could not read ${entry.diskPath} to put back the edits kept there (${msg}); retry once it can be read, or answer Skip to leave it as it is`,
            );
          }
          warnings.push(`did not record keeping ${entry.diskPath}: ${msg}`);
          await unchose();
          continue;
        }
        if (kept === null) {
          // Not put back, so a saved copy stays for a later Retry.
          await unchose();
          continue;
        }
        if (!entry.currentTemplateContentHash || !entry.newContentHash) {
          await unchose();
          continue;
        }
        // A failed attempt answered Overwrite here and recorded what stood before writing: the
        // bytes this Keep means are those, so they go back while the path still holds that write.
        if (rel !== null && earlier?.lastObservedDiskHash && earlier.writtenContent !== null) {
          const restore = earlier.writtenContent;
          await recordRestoredPath(ctx, rel);
          let put: Awaited<ReturnType<typeof putBackOverwritten>>;
          try {
            put = await putBackOverwritten(ctx.repoPath, rel, {
              rules: entry.templateKind === CLI_RULES_TEMPLATE_KIND,
              renders: ours,
              restore,
            });
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            // The render was moved off the path and something else took it. The copy stays.
            if (err instanceof ParkedFileError) {
              warnings.push(`did not put back the edits kept at ${entry.diskPath}: ${msg}`);
              await unchose();
              continue;
            }
            throw new Error(
              `could not put back the edits kept at ${entry.diskPath} (${msg}); retry to try again`,
            );
          }
          const { restored, seen } = put;
          // Spent only once it is in the file; until then a later Retry can still put it back.
          if (restored || seen?.content === restore) await settlePreimages(entry, earlier.id);
          if (!restored && !seen) {
            warnings.push(`did not record keeping ${entry.diskPath}: it changed while it was read`);
            await unchose();
            continue;
          }
          // The person's own bytes, not an upgrade's write, so not staged with the upgrade.
          if (restored) {
            kept = { content: restore, hash: sha256Hex(normalizeContent(restore)) };
          } else if (seen) {
            kept = seen;
          }
        }
        let movedRow = prior?.choice === 'keep' ? prior.row : undefined;
        if (!movedRow && entry.liveArtifactId) {
          // The row's values as they stand, for a Retry that takes this Keep back.
          const [live] = await ctx.db
            .select()
            .from(schema.onboardingArtifacts)
            .where(eq(schema.onboardingArtifacts.id, entry.liveArtifactId));
          if (live) {
            const { id, generatedAt: _generatedAt, ...values } = live;
            const recordId = await insertRecord({
              ...values,
              taskId: ctx.taskId,
              templateId: KEPT_ROW_RECORD,
              templateKind: KEPT_ROW_RECORD,
              sourceStepId: '02-upgrade-apply',
              // Not 'backfill', whose rows of this task are read as pre-images.
              source: 'rollback',
            });
            movedRow = { id, templateId: live.templateId, recordId };
          }
        }
        await chose('keep', movedRow ? { row: movedRow } : {});
        if (entry.liveArtifactId) {
          keptInPlace.push({
            id: entry.liveArtifactId,
            diskPath: entry.diskPath,
            update: keptRowUpdate(entry, entry.currentTemplateContentHash, kept, liveBundleItemIds),
          });
          continue;
        }
        rowsToInsert.push({
          userId: ctx.userId,
          repositoryId: plan.repositoryId,
          taskId: ctx.taskId,
          diskPath: entry.diskPath,
          templateId: entry.templateId,
          templateKind: entry.templateKind,
          templateSchemaVersion: entry.templateSchemaVersion ?? 1,
          templateContentHash: entry.currentTemplateContentHash,
          writtenHash: entry.newContentHash,
          writtenContent: kept.content,
          lastObservedDiskHash: kept.hash,
          userModified: true,
          formValuesSnapshot: rowContext,
          sourceStepId: '02-upgrade-apply',
          source: 'backfill' as const,
          haiveVersion,
          bundleItemId: resolveBundleItemId(entry.templateId, liveBundleItemIds),
        });
        continue;
      }

      if (action === 'untrack' && entry.liveArtifactId) {
        await chose('untrack');
        rowsToSupersede.push(entry.liveArtifactId);
        untrackedRowIds.push(entry.liveArtifactId);
        skippedCount += 1;
        continue;
      }

      if (action === 'delete') {
        const rel = safeDiskRel(entry.diskPath);
        if (rel === null) {
          warnings.push(
            `refusing to delete ${entry.diskPath}: ${namesGitData(entry.diskPath) ? 'it names git data' : 'not a path inside the repository'}`,
          );
          skippedCount += 1;
          continue;
        }
        // What a removal takes is recorded before it runs, so a rollback of this upgrade can put it
        // back, and so a retry that finds the path gone can tell its own removal from a person's.
        const recordRemoval = (content: string) =>
          insertRecord(
            artifactRow(
              backfillRecord(
                {
                  templateContentHash: entry.baselineTemplateContentHash ?? '',
                  writtenHash: entry.baselineWrittenHash ?? '',
                },
                { content, hash: sha256Hex(normalizeContent(content)) },
              ),
              'backfill',
            ),
          );
        const dropRecord = async (id: string) => {
          await ctx.db
            .delete(schema.onboardingArtifacts)
            .where(eq(schema.onboardingArtifacts.id, id));
        };
        // A removal's record holds what Haive wrote there. A copy a Keep kept at the path does not,
        // and taken for one it would be what a rollback of this removal puts back.
        const newest = earlierRecords.get(key);
        const earlier =
          newest && newest.lastObservedDiskHash === entry.baselineWrittenHash ? newest.id : null;
        const planned =
          entry.currentContent !== null && entry.currentHash === entry.baselineWrittenHash
            ? entry.currentContent
            : null;
        let recorded: string | null = null;
        let taken = false;
        try {
          recorded = earlier ?? (planned === null ? null : await recordRemoval(planned));
          let regionAt = prior?.choice === 'delete' ? prior.regionAt : undefined;
          if (entry.templateKind === CLI_RULES_TEMPLATE_KIND) {
            const text = await textAt(ctx.repoPath, rel);
            if (text !== null && extractRegion(text, CLI_RULES_START, CLI_RULES_END) !== null) {
              regionAt = {
                at: text.indexOf(CLI_RULES_START),
                left: sha256Hex(upsertRegion(text, '', CLI_RULES_START, CLI_RULES_END)),
              };
            }
          }
          await chose('delete', regionAt ? { regionAt } : {});
          const removal = await removeIfHaives(ctx.repoPath, rel, entry, entry.baselineWrittenHash);
          if (removal.outcome === 'kept') {
            // An earlier attempt's record is the only copy of what its removal took, and that
            // removal is still one a Retry starts from.
            if (recorded !== null && recorded !== earlier) await dropRecord(recorded);
            await unchose();
            warnings.push(removal.refusal);
            skippedCount += 1;
            continue;
          }
          taken = true;
          if (entry.templateKind !== CLI_RULES_TEMPLATE_KIND) await notePaths([], [rel]);
          // The file stays without its region, so the commit stages the file, also when the region
          // is gone because an earlier attempt of this step took it (`earlier` is its record).
          else if (removal.outcome === 'removed') await notePaths([rel]);
          else if (earlier !== null) await noteStanding(rel);
          if (entry.liveArtifactId) rowsToSupersede.push(entry.liveArtifactId);
          if (removal.outcome === 'removed') {
            const id = recorded ?? (await recordRemoval(removal.content));
            if (recorded !== null && removal.content !== planned) {
              await ctx.db
                .update(schema.onboardingArtifacts)
                .set({ writtenContent: removal.content })
                .where(eq(schema.onboardingArtifacts.id, id));
            }
            removalRecords.push(id);
            removedPaths.push(entry.diskPath);
          } else if (earlier !== null) {
            // Gone with an earlier attempt's record standing: that attempt removed it.
            removalRecords.push(earlier);
            removedPaths.push(entry.diskPath);
          } else if (recorded !== null) {
            // Gone before this step ran, so there is nothing of the upgrade's to put back.
            await dropRecord(recorded);
          }
          deletedCount += 1;
        } catch (err) {
          // A removal that did not happen is not one a Retry starts from. One that did keeps its
          // record, the only copy of what it took.
          if (!taken) {
            if (recorded !== null && recorded !== earlier) {
              await dropRecord(recorded).catch((dropErr: unknown) =>
                ctx.logger.warn({ err: dropErr, diskPath: entry.diskPath }, 'removal record left'),
              );
            }
            await unchose();
          }
          const msg = safeErrorMessage(err);
          warnings.push(`failed to delete ${entry.diskPath}: ${msg}`);
        }
        continue;
      }

      if (action === 'strip') {
        const rel = safeDiskRel(entry.diskPath);
        if (rel === null) {
          warnings.push(
            `refusing to edit ${entry.diskPath}: ${namesGitData(entry.diskPath) ? 'it names git data' : 'not a path inside the repository'}`,
          );
          skippedCount += 1;
          continue;
        }
        // Taken from the bytes it replaces, so a save since the plan keeps its edits too.
        const edit: { read?: boolean; before?: string; after?: string; notUtf8?: boolean } = {};
        let stripped;
        await chose('strip');
        try {
          stripped = await rewriteFileIfNoFollow(
            ctx.repoPath,
            rel,
            (data) => {
              edit.read = true;
              const before = data.toString('utf8');
              // A byte that is not UTF-8 decodes to U+FFFD, which would be written back in its place.
              if (!Buffer.from(before, 'utf8').equals(data)) {
                edit.notUtf8 = true;
                return null;
              }
              const after = withoutRtkHookEntry(entry.templateId, before);
              if (after === null) {
                // An earlier attempt that edited the file and then failed left what the plan's bytes
                // strip to, and the plan still holds what stood there before it.
                const planned = earlierRecords.get(key)?.writtenContent ?? entry.currentContent;
                if (planned !== null && withoutRtkHookEntry(entry.templateId, planned) === before) {
                  edit.before = planned;
                  edit.after = before;
                }
                return null;
              }
              edit.before = before;
              edit.after = after;
              return Buffer.from(after, 'utf8');
            },
            { maxBytes: RULES_FILE_READ_CAP },
          );
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          warnings.push(`failed to remove the RTK hook from ${entry.diskPath}: ${msg}`);
          await unchose();
          skippedCount += 1;
          continue;
        }
        if (stripped === 'kept' && !edit.read) {
          warnings.push(
            `did not remove the RTK hook from ${entry.diskPath}: it could not be read (a link, not a regular file, or larger than ${RULES_FILE_READ_CAP} bytes)`,
          );
          await unchose();
          skippedCount += 1;
          continue;
        }
        if (edit.notUtf8) {
          warnings.push(
            `did not remove the RTK hook from ${entry.diskPath}: it is not valid UTF-8, so writing it back would change more than the hook`,
          );
          await unchose();
          skippedCount += 1;
          continue;
        }
        if (edit.before === undefined || edit.after === undefined) {
          warnings.push(
            `did not remove the RTK hook from ${entry.diskPath}: it no longer holds one`,
          );
          await unchose();
          skippedCount += 1;
          continue;
        }
        // Both the bytes it held and the bytes it holds now are the person's, so neither row claims
        // them: `writtenHash` stays the render's.
        const recorded = {
          templateContentHash: entry.baselineTemplateContentHash ?? '',
          writtenHash: entry.baselineWrittenHash ?? '',
        };
        const record = (content: string) =>
          backfillRecord(recorded, { content, hash: sha256Hex(normalizeContent(content)) });
        // At once: a failed attempt must leave what stood there.
        preimageIds.push(await insertRecord(artifactRow(record(edit.before), 'backfill')));
        rowsToInsert.push(artifactRow(record(edit.after), 'upgrade'));
        if (entry.liveArtifactId) rowsToSupersede.push(entry.liveArtifactId);
        if (stripped === 'rewritten') await notePaths([rel]);
        else await noteStanding(rel);
        appliedCount += 1;
        continue;
      }

      if (!entry.newContent) {
        warnings.push(`entry ${entry.diskPath} has no newContent; skipping`);
        skippedCount += 1;
        continue;
      }

      // Validated before anything is written, and a refusal skips this entry rather than throwing:
      // this branch is NOT inside a `try`, so a throw here would abort every remaining entry.
      const rel = safeDiskRel(entry.diskPath);
      if (rel === null) {
        warnings.push(
          `refusing to write ${entry.diskPath}: ${namesGitData(entry.diskPath) ? 'it names git data' : 'not a path inside the repository'}`,
        );
        skippedCount += 1;
        continue;
      }
      if (entry.templateKind === CLI_RULES_TEMPLATE_KIND) {
        // Merge the new block into the existing AGENTS.md in place, replacing
        // only the cli-rules region and leaving every other region untouched.
        const read = await readUpgradeFile(ctx.repoPath, rel);
        if (read.kind === 'unread') {
          warnings.push(
            `did not update the rules region in ${entry.diskPath}: ${unreadWording(read.reason)}`,
          );
          skippedCount += 1;
          continue;
        }
        const onDisk = read.kind === 'text' ? read.text : null;
        const existing = onDisk ?? '';
        const priorRegion = extractRegion(existing, CLI_RULES_START, CLI_RULES_END);
        await recordBeforeWrite(
          priorRegion === null
            ? { absent: onDisk === null ? 'file' : 'region' }
            : { content: priorRegion, hash: sha256Hex(normalizeContent(priorRegion)) },
          entry.newContent,
        );
        await choseApply(entry.newContent);
        await writeFileNoFollow(
          ctx.repoPath,
          rel,
          upsertRegion(existing, entry.newContent, CLI_RULES_START, CLI_RULES_END),
          { createParents: true },
        );
      } else {
        const read = await readUpgradeFile(ctx.repoPath, rel);
        if (read.kind === 'unread') {
          warnings.push(`did not write ${entry.diskPath}: ${unreadWording(read.reason)}`);
          skippedCount += 1;
          continue;
        }
        const existing = read.kind === 'text' ? read.text : null;
        await recordBeforeWrite(
          existing === null
            ? { absent: 'file' }
            : { content: existing, hash: sha256Hex(normalizeContent(existing)) },
          entry.newContent,
        );
        await choseApply(entry.newContent);
        await writeFileNoFollow(ctx.repoPath, rel, entry.newContent, { createParents: true });
      }
      await notePaths([rel]);
      appliedCount += 1;

      if (entry.liveArtifactId) rowsToSupersede.push(entry.liveArtifactId);

      const writtenHash = sha256Hex(normalizeContent(entry.newContent));
      rowsToInsert.push(
        artifactRow(
          {
            templateContentHash: entry.currentTemplateContentHash ?? '',
            writtenHash,
            writtenContent: entry.newContent,
            lastObservedDiskHash: writtenHash,
            userModified: false,
          },
          'upgrade',
        ),
      );
    }

    // Not an artifact, but without its `@AGENTS.md` line a claude-family CLI never loads AGENTS.md.
    const rulesImportStubs = await restoreRulesImportStubs(
      ctx.repoPath,
      plan.renderCtxSnapshot.cliTargets !== undefined
        ? importRulesFilesFor(plan.renderCtxSnapshot.cliTargets as string[])
        : await enabledImportRulesFiles(ctx.db, ctx.userId),
    );
    for (const stub of rulesImportStubs) {
      if (stub.result === 'created' || stub.result === 'appended') await notePaths([stub.file]);
      if (stub.result === 'refused') {
        warnings.push(`did not restore the @AGENTS.md import in ${stub.file}: ${stub.error}`);
      }
    }

    await followRtkRecords(ctx, rtkRecords);

    // A record whose write did not land would read as Haive's last action on the block.
    const dropRecords = async (ids: string[]) => {
      if (ids.length === 0) return;
      await ctx.db
        .delete(schema.onboardingArtifacts)
        .where(inArray(schema.onboardingArtifacts.id, ids));
    };

    // A retry finds the block an earlier attempt took out gone, or put in standing, and takes that
    // attempt's record while the file still holds what it left: anything else there is not its doing.
    const earlierRecord = async (templateId: string, file: string) => {
      // Read fresh: followRtkRecords moved what the records describe.
      const earlier = (await loadTaskRecords(ctx.db, ctx.taskId))
        .filter((r) => r.templateId === templateId && r.diskPath === file)
        .at(-1);
      if (!earlier) return undefined;
      const now = await readUpgradeFile(ctx.repoPath, file);
      const left = now.kind === 'text' ? sha256Hex(normalizeContent(now.text)) : null;
      return left === earlier.lastObservedDiskHash ? earlier.id : undefined;
    };

    // The RTK block is no manifest item, so no obsolete entry takes it out once RTK is off.
    const rtkBlockStrips: RtkBlockStrip[] = [];
    if (
      rtkLeftoversToRemove(
        plan.rtkFollowsLive === true,
        plan.renderCtxSnapshot.rtkEnabled !== false,
      )
    ) {
      const recorded = new Map<string, string>();
      const strips = await stripRtkBlocks(ctx.repoPath, async (file, before, after) => {
        const beforeHash = sha256Hex(normalizeContent(before));
        const recordId = await insertRecord({
          userId: ctx.userId,
          repositoryId: plan.repositoryId,
          taskId: ctx.taskId,
          diskPath: file,
          templateId: RTK_BLOCK_RECORD,
          templateKind: RTK_BLOCK_RECORD,
          templateSchemaVersion: 1,
          templateContentHash: beforeHash,
          writtenHash: beforeHash,
          writtenContent: before,
          lastObservedDiskHash: sha256Hex(normalizeContent(after)),
          formValuesSnapshot: rowContext,
          sourceStepId: '02-upgrade-apply',
          source: 'backfill',
          haiveVersion,
        });
        recorded.set(file, recordId);
      });
      for (const strip of strips) {
        if (strip.result === 'refused') {
          warnings.push(`could not check ${strip.file} for an RTK block: ${strip.error}`);
        }
        const unwritten = recorded.get(strip.file);
        if (strip.result !== 'stripped' && unwritten !== undefined) await dropRecords([unwritten]);
        const recordId =
          strip.result === 'stripped'
            ? recorded.get(strip.file)
            : strip.result === 'none'
              ? await earlierRecord(RTK_BLOCK_RECORD, strip.file)
              : undefined;
        if (recordId === undefined) continue;
        if (strip.result === 'stripped') await notePaths([strip.file]);
        else await noteStanding(strip.file);
        rtkBlockStrips.push({ file: strip.file, recordId });
      }
    }

    // Only AGENTS.md, where 07 writes the block, and only when the person ticked the box.
    const rtkBlockRestores: RtkBlockStrip[] = [];
    if (
      values[RESTORE_RTK_BLOCK_FIELD] === true &&
      (plan.rtkBlockRestorable ?? []).includes(RTK_BLOCK_HOME)
    ) {
      const recorded: string[] = [];
      const put = await appendRtkBlock(
        ctx.repoPath,
        RTK_BLOCK_HOME,
        buildRtkAwarenessBlock(),
        async (before, after) => {
          const beforeHash = sha256Hex(normalizeContent(before));
          const id = await insertRecord({
            userId: ctx.userId,
            repositoryId: plan.repositoryId,
            taskId: ctx.taskId,
            diskPath: RTK_BLOCK_HOME,
            templateId: RTK_BLOCK_RESTORE_RECORD,
            templateKind: RTK_BLOCK_RESTORE_RECORD,
            templateSchemaVersion: 1,
            templateContentHash: beforeHash,
            writtenHash: beforeHash,
            writtenContent: before,
            lastObservedDiskHash: sha256Hex(normalizeContent(after)),
            formValuesSnapshot: rowContext,
            sourceStepId: '02-upgrade-apply',
            source: 'backfill',
            haiveVersion,
          });
          recorded.push(id);
        },
      );
      if (put.result === 'absent') {
        warnings.push(`did not put back the RTK block in ${RTK_BLOCK_HOME}: it was removed`);
      } else if (put.result === 'refused') {
        warnings.push(`did not put back the RTK block in ${RTK_BLOCK_HOME}: ${put.error}`);
      }
      if (put.result !== 'appended') await dropRecords(recorded);
      const recordId =
        put.result === 'appended'
          ? recorded[0]
          : put.result === 'standing'
            ? await earlierRecord(RTK_BLOCK_RESTORE_RECORD, RTK_BLOCK_HOME)
            : undefined;
      if (recordId !== undefined) {
        if (put.result === 'appended') await notePaths([RTK_BLOCK_HOME]);
        else await noteStanding(RTK_BLOCK_HOME);
        rtkBlockRestores.push({ file: RTK_BLOCK_HOME, recordId });
      }
    }

    // Defensive supersede + insert. Plan's `liveArtifactId` is what the plan
    // *thinks* is the live row at each entry's diskPath, but if the plan was
    // generated under stale state (or with a buggy expansion that classified
    // a path as `new_artifact` while a live row already existed) the INSERT
    // would collide on the (repository_id, disk_path) WHERE supersededAt IS
    // NULL unique idx. So before inserting we supersede ANY live row at the
    // diskPaths we are about to write, in addition to the explicit ids the
    // plan attached. Wrapped in a single transaction so a half-applied state
    // is impossible.
    const insertPaths = Array.from(new Set(rowsToInsert.map((r) => r.diskPath)));
    const retiredShape = {
      id: schema.onboardingArtifacts.id,
      diskPath: schema.onboardingArtifacts.diskPath,
      taskId: schema.onboardingArtifacts.taskId,
      sourceStepId: schema.onboardingArtifacts.sourceStepId,
    };
    const retired: { id: string; diskPath: string; taskId: string | null; sourceStepId: string }[] =
      [];
    // An earlier attempt's own rows hold what it wrote, never what stood before.
    const retiredBefore = () =>
      retired.filter((r) => r.taskId !== ctx.taskId || r.sourceStepId !== '02-upgrade-apply');
    let adoptedCount = 0;
    if (
      rowsToSupersede.length > 0 ||
      insertPaths.length > 0 ||
      keptInPlace.length > 0 ||
      removalRecords.length > 0 ||
      adoptions.length > 0
    ) {
      await ctx.db.transaction(async (tx) => {
        const now = new Date();
        // Outside what a rollback restores: the upgrade wrote nothing there.
        for (const adoption of adoptions) {
          const [replaced] = await tx
            .update(schema.onboardingArtifacts)
            .set({ supersededAt: now, updatedAt: now })
            .where(
              and(
                eq(schema.onboardingArtifacts.id, adoption.liveId),
                isNull(schema.onboardingArtifacts.supersededAt),
              ),
            )
            .returning({ id: schema.onboardingArtifacts.id });
          // A retry finds the row an earlier attempt replaced already retired.
          if (!replaced) continue;
          await tx.insert(schema.onboardingArtifacts).values(adoption.row);
          adoptedCount += 1;
        }
        const records = [...removalRecords, ...preimageIds];
        if (records.length > 0) {
          // Retired in the instant the row at their path is, so the rollback takes the record.
          await tx
            .update(schema.onboardingArtifacts)
            .set({ supersededAt: now, updatedAt: now })
            .where(inArray(schema.onboardingArtifacts.id, records));
        }
        if (rowsToSupersede.length > 0) {
          retired.push(
            ...(await tx
              .update(schema.onboardingArtifacts)
              .set({ supersededAt: now, updatedAt: now })
              .where(
                and(
                  inArray(schema.onboardingArtifacts.id, rowsToSupersede),
                  isNull(schema.onboardingArtifacts.supersededAt),
                ),
              )
              .returning(retiredShape)),
          );
        }
        if (insertPaths.length > 0) {
          retired.push(
            ...(await tx
              .update(schema.onboardingArtifacts)
              .set({ supersededAt: now, updatedAt: now })
              .where(
                and(
                  eq(schema.onboardingArtifacts.repositoryId, plan.repositoryId),
                  inArray(schema.onboardingArtifacts.diskPath, insertPaths),
                  isNull(schema.onboardingArtifacts.supersededAt),
                ),
              )
              .returning(retiredShape)),
          );
        }
        if (retiredBefore().length > 0) await recordRetired(tx, ctx, retiredBefore());
        // A marker takes the instant the row beside it is retired, which a retry reads as that row.
        const markers = created.flatMap((c) =>
          retiredBefore().some((r) => r.diskPath === c.diskPath) ? [c.markerId] : [],
        );
        if (markers.length > 0) {
          await tx
            .update(schema.onboardingArtifacts)
            .set({ supersededAt: now, updatedAt: now })
            .where(inArray(schema.onboardingArtifacts.id, markers));
        }
        for (const k of keptInPlace) {
          const updated = await tx
            .update(schema.onboardingArtifacts)
            .set({ ...k.update, updatedAt: now })
            .where(
              and(
                eq(schema.onboardingArtifacts.id, k.id),
                isNull(schema.onboardingArtifacts.supersededAt),
              ),
            )
            .returning({ id: schema.onboardingArtifacts.id });
          if (updated.length > 0) continue;
          // An attempt of this task that committed and then failed retired the row for its own
          // write: that row goes, and the one the plan saw comes back carrying the decision.
          const ours = await tx
            .update(schema.onboardingArtifacts)
            .set({ supersededAt: now, updatedAt: now })
            .where(
              and(
                eq(schema.onboardingArtifacts.taskId, ctx.taskId),
                eq(schema.onboardingArtifacts.sourceStepId, '02-upgrade-apply'),
                eq(schema.onboardingArtifacts.source, 'upgrade'),
                eq(schema.onboardingArtifacts.diskPath, k.diskPath),
                isNull(schema.onboardingArtifacts.supersededAt),
              ),
            )
            .returning({ id: schema.onboardingArtifacts.id });
          if (ours.length === 0) continue;
          await tx
            .update(schema.onboardingArtifacts)
            .set({ ...k.update, supersededAt: null, updatedAt: now })
            .where(eq(schema.onboardingArtifacts.id, k.id));
        }
        if (rowsToInsert.length > 0) {
          await tx.insert(schema.onboardingArtifacts).values(rowsToInsert);
        }
      });
    }

    // Refresh applicable_template_ids from the plan's render context, expanded the way 01 and the
    // project-state sync do: Haive templates, custom bundles and the cli-rules region.
    const renderCtx = plan.renderCtxSnapshot as unknown as TemplateRenderContext;
    const expandApplicable = (db: Database | DbTx) =>
      unionExpandedFor(db, {
        repositoryId: plan.repositoryId,
        userId: ctx.userId,
        renderCtx,
        logger: ctx.logger,
      });
    if (plan.renderContextColumn === undefined) {
      await updateApplicableTemplateIds(ctx.db, plan.repositoryId, await expandApplicable(ctx.db));
    } else {
      await ctx.db
        .transaction(async (tx) => {
          await lockProjectState(tx, plan.repositoryId);
          await refuseMovedColumn(tx, plan.repositoryId, plannedColumns(plan));
          await updateApplicableTemplateIds(tx, plan.repositoryId, await expandApplicable(tx));
        })
        .catch((err: unknown) => {
          throw err instanceof ProjectStateMovedError ? new Error(PLAN_NO_LONGER_HOLDS) : err;
        });
    }

    ctx.throwIfCancelled();
    let recordWritten = false;
    let recordWrite: UpgradeApplyOutput['recordWrite'] = 'written';
    // Any entry this attempt saw there means an earlier record no longer proves this task removed it.
    const seenPresent = new Set<string>();
    // Voided in the database too, so a retry after a crash does not count those records again.
    const voidEarlier = async (path: string, ids: readonly string[]) => {
      try {
        for (const id of ids) {
          await ctx.db.delete(schema.taskEvents).where(eq(schema.taskEvents.id, id));
        }
      } catch (err) {
        const cause = safeErrorMessage(err);
        warnings.push(`${path}: the earlier record of its removal could not be voided: ${cause}`);
      }
    };
    try {
      const state = await writeProjectStateRecord(ctx.db, {
        repositoryId: plan.repositoryId,
        repoPath: ctx.repoPath,
        context: renderCtx,
        rtkChoiceRecorded: plan.rtkFollowsLive === true,
        holdingTaskId: ctx.taskId,
        ...(plan.renderContextColumn !== undefined
          ? { expectedColumns: plannedColumns(plan) }
          : {}),
      });
      recordWritten = true;
      await notePaths(state.written, state.removed);
      const retiredEarlier = await retiredByThisTask(ctx.db, ctx.taskId);
      const recordRetired = async (path: string) => {
        seenPresent.add(path);
        const [event] = await ctx.db
          .insert(schema.taskEvents)
          .values({
            taskId: ctx.taskId,
            taskStepId: ctx.taskStepId,
            eventType: HAIVE_FILE_RETIRED_EVENT,
            payload: { path },
          })
          .returning({ id: schema.taskEvents.id });
        return async () => {
          await ctx.db.delete(schema.taskEvents).where(eq(schema.taskEvents.id, event!.id));
        };
      };
      const listRetired = async (retired: Awaited<ReturnType<typeof retireLegacyMirrors>>) => {
        for (const { path, outcome } of retired) {
          if (outcome !== 'absent') seenPresent.add(path);
          if (
            outcome === 'removed' ||
            (outcome === 'absent' && retiredEarlier.has(path) && !seenPresent.has(path))
          ) {
            await notePaths([], [path]);
          } else if (seenPresent.has(path) && retiredEarlier.has(path)) {
            await voidEarlier(path, retiredEarlier.get(path) ?? []);
            retiredEarlier.delete(path);
          }
        }
      };
      await listRetired([
        {
          path: INSTALL_MANIFEST_PATH,
          outcome: await retireInstallManifest(ctx, warnings, recordRetired),
        },
      ]);
      const keepTooling = (await toolingOutsideRecord(ctx.db, plan.repositoryId))
        ? [HAIVE_DATA_FILES.tooling]
        : [];
      await listRetired(await retireLegacyMirrors(ctx, warnings, keepTooling, recordRetired));
    } catch (err) {
      failIfColumnStale(err);
      failIfCheckoutUnavailable(err);
      if (err instanceof ProjectStateMovedError) throw new Error(PLAN_NO_LONGER_HOLDS);
      // The files stand on disk whatever the database kept, and the commit stages what is listed here.
      if (err instanceof ProjectStateWriteError) {
        await notePaths(err.written, err.removed);
      }
      const message = safeErrorMessage(err);
      const failed = recordWritten
        ? 'the record was written, but retiring the files it replaces failed'
        : 'project state record write failed';
      recordWrite = err instanceof ProjectStateImportDeferredError ? 'deferred' : 'failed';
      if (err instanceof ProjectStateImportDeferredError) {
        warnings.push(`Project state record deferred: ${message}`);
        ctx.logger.info({ repositoryId: plan.repositoryId }, message);
      } else {
        warnings.push(`${failed}: ${message}`);
        ctx.logger.warn({ err }, failed);
      }
      // What this task removed, now or in an earlier attempt, is still listed.
      try {
        for (const [path, ids] of await retiredByThisTask(ctx.db, ctx.taskId)) {
          if (deletedPaths.includes(path) || seenPresent.has(path)) continue;
          // Strict: only a path proven missing is listed, never one that could not be read.
          const entry = await lstatNoFollow(ctx.repoPath, path, { strict: true }).then(
            (found) => found,
            (err: unknown) => {
              const cause = err instanceof Error ? err.message : String(err);
              warnings.push(`${path} was not listed as removed: it could not be checked: ${cause}`);
              return undefined;
            },
          );
          if (entry === null) await notePaths([], [path]);
          else if (entry !== undefined) await voidEarlier(path, ids);
        }
      } catch (lookupErr) {
        const cause = safeErrorMessage(lookupErr);
        warnings.push(`did not list the files this task removed earlier: ${cause}`);
        ctx.logger.warn({ err: lookupErr }, 'earlier removals not listed');
      }
    }

    // An attempt that removed or untracked a file and then died after its record write left the
    // claim's removal unlisted, and this record write found it already gone.
    for (const entry of plan.entries) {
      const action = classifyApplyAction(entry, plan.entries, selections);
      if (action !== 'delete' && action !== 'untrack') continue;
      if (choiceFor(choices, entry)?.choice !== action) continue;
      const claim = `${PROJECT_STATE_DIR}/${claimFileName(entry.diskPath)}`;
      if (deletedPaths.includes(claim)) continue;
      // Strict: only a path proven missing is listed, never one that could not be read.
      const found = await lstatNoFollow(ctx.repoPath, claim, { strict: true }).catch(
        () => undefined,
      );
      if (found === null) await notePaths([], [claim]);
    }

    ctx.logger.info(
      {
        appliedCount,
        skippedCount,
        deletedCount,
        adoptedCount,
        rowsInserted: rowsToInsert.length,
        warnings,
      },
      'upgrade-apply complete',
    );
    const before = retiredBefore();
    const retiredAt = (diskPath: string) => before.find((r) => r.diskPath === diskPath)?.id ?? null;
    const retiredRowIds = [
      ...before.map((r) => r.id),
      ...created.flatMap((c) =>
        c.provenRetired && retiredAt(c.diskPath) === null ? [c.provenRetired] : [],
      ),
      ...preimageIds,
      ...removalRecords,
    ];
    const savedCopyIds = await loadSavedCopyIds(
      ctx.db,
      ctx.taskId,
      plan.entries.filter((e) => e.bucket === 'conflict'),
      retiredRowIds,
    );

    return {
      appliedCount,
      skippedCount,
      deletedCount,
      adoptedCount,
      warnings,
      rulesImportStubs,
      writtenPaths,
      deletedPaths,
      ...(untickedPaths.length > 0 ? { untickedPaths } : {}),
      ...(heldBackPaths.length > 0 ? { heldBackPaths } : {}),
      createdPaths: created.map((c) => ({
        diskPath: c.diskPath,
        fileCreated: c.fileCreated,
        retiredRowId: retiredAt(c.diskPath) ?? c.provenRetired,
      })),
      retiredRowIds,
      ...(savedCopyIds.length > 0 ? { savedCopyIds } : {}),
      removedPaths,
      rtkBlockStrips,
      rtkBlockRestores,
      untrackedRowIds,
      recordWrite,
    };
  },
};

function toStringArray(v: unknown): string[] {
  if (!Array.isArray(v)) return [];
  return v.filter((x): x is string => typeof x === 'string');
}

import { logAuditEvent, type AuditEvent } from '../audit.js';
import {
  watermarkKeyOfUnit,
  REVIEW_WATERMARK_SETTING,
  reviewWatermarks,
} from '@haive/shared/project-state';
import type { NamedCheckout } from '../repo/checkout-head.js';
import { admitWatchedCheckout } from './watch-admission.js';
import { randomUUID } from 'node:crypto';
import { basename } from 'node:path';
import { and, asc, eq, inArray, isNull, sql } from 'drizzle-orm';
import {
  canonicalUuid,
  isRootClaimLive,
  lockRepositoryTasksKey,
  schema,
  type Database,
} from '@haive/database';
import {
  lstatNoFollow,
  openDirNoFollow,
  fileIdentity,
  readdirNoFollow,
  removeEmptyDirectoryIfNoFollow,
  type FileIdentity,
  JournalStagingParentError,
  moveJournalParentAsideNoFollow,
  prepareJournalFilesNoFollow,
  inspectJournalFilesNoFollow,
  restoreJournalFileNoFollow,
  type JournalPrepared,
  type JournalFileOperation,
  type JournalArtifact,
  readFileNoFollow,
  removeFileIfNoFollow,
  rewriteFileIfNoFollow,
  writeFileNoFollow,
} from '@haive/shared/fs-safe';
import {
  PROJECT_STATE_DIR,
  PROJECT_STATE_JOURNAL_DIR,
  PROJECT_STATE_LIMITS,
  type ProjectStateLimits,
  RENDER_UNIT,
  ENVIRONMENT_UNIT,
  bundleDescriptors,
  bundleFileName,
  claimFileName,
  conflictSide,
  conflictSideValue,
  emptyProjectState,
  environmentUnitOf,
  isCanonicalRepoPath,
  isClaimablePath,
  isClaimUnit,
  isEnvironmentUnit,
  isRenderUnit,
  isRtkChoiceRecorded,
  isRtkQuestion,
  isSettingUnit,
  sameValue,
  projectStateHash,
  gitBlobId,
  normalizeProjectState,
  normalizeSetting,
  isRecordName,
  portableBundleSource,
  portableRender,
  portableSettingsOf,
  settingFileName,
  settingNameOfFile,
  toolingUnitOf,
  TOOLING_UNIT_NAME,
  withoutUnchosenRtk,
  portableTemplateId,
  recordReadable,
  renderContextColumnSchema,
  readRenderContextColumn,
  deriveRenderTargets,
  completeRecordedCliMembership,
  recoverCliMembership,
  renderProjectState,
  type NamedLocalBundle,
  type ProjectEnvironment,
  type ProjectRender,
  type ProjectStateBundle,
  type ProjectStateClaim,
  type RenderContextColumn,
} from '@haive/shared/project-state';
import { CHECKOUT_HOLDING_TASK_STATUSES, logger } from '@haive/shared';
import { gitOperationInProgress } from '../repo/git-operation.js';
import { CheckoutUnavailableError, requireCheckoutAccess } from '@haive/shared/checkout-access';
import { planCheckoutAccess } from '../repo/checkout-access-scope.js';
import { markProjectStateDirty } from '@haive/shared/project-state-outbox';
import { readCheckout, readStateFiles, syncProjectStateLocked } from './sync.js';
import type { TemplateRenderContext } from '../step-engine/template-manifest.js';

type Tx = Parameters<Parameters<Database['transaction']>[0]>[0];

/** Before project-state reads and writes; when the task-creation key is needed, take it first. */
export async function lockProjectState(tx: Tx, repositoryId: string): Promise<void> {
  await tx.execute(
    sql`select pg_advisory_xact_lock(hashtextextended(${`project-state:${canonicalUuid(repositoryId)}`}, 0))`,
  );
}

/** Call only after the repository row is held FOR NO KEY UPDATE. */
export async function checkoutUnavailable(tx: Tx, repositoryId: string): Promise<boolean> {
  try {
    await requireCheckoutAccess(tx, repositoryId, planCheckoutAccess());
    return false;
  } catch (err) {
    if (err instanceof CheckoutUnavailableError) return true;
    throw err;
  }
}

interface ProjectStateColumnInput {
  limits?: ProjectStateLimits;
  repositoryId: string;
  repoPath: string;
  /** The columns the writer planned against; a column found holding anything else (null aside)
   *  refuses the write before a file changes. Omitted: written whatever the column holds. */
  expectedColumns?: unknown[];
  /** The task writing the record. Its write is refused once the task no longer holds the checkout,
   *  since a refresh may then have fast-forwarded the record files under it. */
  holdingTaskId?: string;
  /** Background refreshes must not write while onboarding, upgrade or reset holds the checkout. */
  refuseWhileHeld?: boolean;
  /** Epoch read with the background refresh column; a completed reset must not be resurrected. */
  expectedResetAt?: Date | null;
  expectedCheckout?: NamedCheckout;
}

export interface ProjectStateRecordInput extends ProjectStateColumnInput {
  context: TemplateRenderContext;
  /** Whether `context.rtkEnabled` is a choice somebody made, rather than a default. */
  rtkChoiceRecorded: boolean;
}

interface Look {
  pending: PendingRenderConflict[];
  pendingClaims: PendingClaimConflict[];
  pendingSettings: PendingRenderConflict[];
  claims: ProjectStateClaim[];
  bundles: ProjectStateBundle[];
  settings: Record<string, unknown>;
  environment: ProjectEnvironment | null;
  baseFiles: string[];
}

const RTK_SETTING_FILE = `${PROJECT_STATE_DIR}/${settingFileName('rtk-enabled')}`;
const ENVIRONMENT_FILE = `${PROJECT_STATE_DIR}/project/environment.json`;
const OWNED_FILE_PREFIXES = [
  `${PROJECT_STATE_DIR}/cli/`,
  `${PROJECT_STATE_DIR}/artifacts/`,
  `${PROJECT_STATE_DIR}/bundles/`,
  `${PROJECT_STATE_DIR}/settings/`,
];
const isOwnedFile = (path: string): boolean =>
  path === ENVIRONMENT_FILE || OWNED_FILE_PREFIXES.some((p) => path.startsWith(p));

/** The column moved past what the writer planned against, so its record would undo a newer one. */
export class ProjectStateMovedError extends Error {
  constructor(message = "The repository's project settings changed while this write was pending") {
    super(message);
    this.name = 'ProjectStateMovedError';
  }
}

/** A moved-checkout refusal caused by admission, so refresh can report the hold separately from
 *  an open git operation. It retains ProjectStateMovedError's public name and refusal semantics. */
export class ProjectStateCheckoutHeldError extends ProjectStateMovedError {}

/** The shared checkout-access policy refused: another operation holds the checkout, or it is preparing or in error. */
export class ProjectStateCheckoutUnavailableError extends ProjectStateCheckoutHeldError {
  constructor() {
    super(
      'The repository checkout is preparing or in use by another operation, so nothing was written',
    );
  }
}

/** The incoming record stays on disk for the task-end reconciliation. No column, base, audit
 *  row or record file was changed, so this deferral must neither clear the column nor re-plan 02. */
export class ProjectStateImportDeferredError extends Error {
  constructor() {
    super('imported repository rules are waiting for this upgrade to finish');
    this.name = 'ProjectStateImportDeferredError';
  }
}

/** An interrupted attempt is preserved until a person repairs a path the undo journal cannot own. */
export class ProjectStateRecoveryHeldError extends ProjectStateMovedError {
  constructor(path: string) {
    super(`an interrupted project state write is held: ${path} changed after the attempted write`);
    this.name = 'ProjectStateRecoveryHeldError';
  }
}

/** The record's files are more than a reader of the directory accepts, so none is written. */
export class ProjectStateUnreadableError extends Error {
  constructor(reason: string) {
    super(`the project state record would not be read back: ${reason}`);
    this.name = 'ProjectStateUnreadableError';
  }
}

/** What a record write left behind, as repository-relative paths: the files it wrote and the claim
 *  files it removed, for whoever commits the repository to stage. */
export interface ProjectStateWriteResult {
  blocked?: { code: 'unowned_malformed_rtk'; file: string };
  written: string[];
  removed: string[];
}

/** A write that failed once it had begun. `written` and `removed` name the repository-relative record
 *  files standing on disk, and the claim and descriptor files gone from it, by then, whatever the
 *  database kept, so that whoever commits the repository commits them. */
export class ProjectStateWriteError extends Error {
  readonly written: string[];
  readonly removed: string[];
  /** The column could not be cleared either, so it still outranks the rows its writer wrote. */
  readonly columnStale: boolean;

  constructor(cause: unknown, written: string[], columnStale = false, removed: string[] = []) {
    super(cause instanceof Error ? cause.message : String(cause), { cause });
    this.name = 'ProjectStateWriteError';
    this.written = written;
    this.removed = removed;
    this.columnStale = columnStale;
  }
}

/** A writer reports a failed record write as a warning, unless the column it leaves would outrank the
 *  rows it wrote: that one fails the step, which a retry runs again. */
export function failIfColumnStale(err: unknown): void {
  if (err instanceof ProjectStateWriteError && err.columnStale) throw err;
}

const CHECKOUT_BUSY =
  'The repository checkout is preparing or in use by another operation. Retry this step in a moment.';

/** A foreground writer fails its step on a checkout hold. The hold refuses before the column or any
 *  file changes, so no outbox row is left dirty for the sweep: a warning would end the step with the
 *  record never written, and only a retry of the step writes it. */
export function failIfCheckoutUnavailable(err: unknown): void {
  if (err instanceof ProjectStateCheckoutUnavailableError) throw new Error(CHECKOUT_BUSY);
}

/** Current explicit membership, then strict history/current legacy metadata, then recorded caller
 * provenance only while both are genuinely unknown. Never consult local provider configuration. */
export function completeWriterCliMembership(
  caller: RenderContextColumn,
  maintained: RenderContextColumn,
  recovered?: ReturnType<typeof recoverCliMembership>,
): RenderContextColumn {
  const completed = completeRecordedCliMembership(maintained, recovered);
  return completed.cliTargets === undefined ? completeRecordedCliMembership(caller) : completed;
}

/** The membership part of the admitted write, including recorded legacy fallback provenance. */
export function inheritCliMembership(
  column: RenderContextColumn,
  maintained: RenderContextColumn,
): RenderContextColumn {
  const cliTargets = column.cliTargets ?? maintained.cliTargets;
  if (cliTargets === undefined) return column;
  const sameMembership = sameValue(
    [...new Set(maintained.cliTargets ?? [])].sort(),
    [...new Set(cliTargets)].sort(),
  );
  const keepFallback = sameMembership && maintained.legacyAgentFallback === true;
  const targets = deriveRenderTargets(
    cliTargets,
    column.lspLanguages,
    maintained.agentTargets,
    keepFallback,
  );
  const next = { ...column, cliTargets, ...targets };
  // skillDirs is a derived convenience, not part of the column schema.
  const { skillDirs: _skillDirs, ...result } = next;
  if (keepFallback) result.legacyAgentFallback = true;
  else delete result.legacyAgentFallback;
  return result;
}

/** The exact column a record write stores. An original column also identifies a caller's own retry. */
export function renderContextColumnFor(
  context: TemplateRenderContext,
  rtkChoiceRecorded: boolean,
  repositoryColumn?: unknown,
): RenderContextColumn {
  const column = renderContextColumnSchema.parse({ ...context, rtkChoiceRecorded });
  const prior = readRenderContextColumn(repositoryColumn);
  // A caller's exact own-result retry proof uses the original admitted column, never a fresh read.
  // Ordinary writer input keeps absence intact until the locked admission gate below.
  if (column.cliTargets !== undefined) return column;
  if (prior.kind === 'column')
    return inheritCliMembership(column, completeWriterCliMembership(column, prior.column));
  return repositoryColumn === null
    ? inheritCliMembership(column, completeWriterCliMembership(column, column))
    : column;
}

/** A pending conflict of the render unit, its sides as values (`undefined` where a side has none). */
export interface PendingRenderConflict {
  unit: string;
  base: unknown;
  local: unknown;
  incoming: unknown;
}

async function loadPendingRows(db: Database | Tx, repositoryId: string) {
  return db
    .select({
      unit: schema.projectStateConflicts.unit,
      base: schema.projectStateConflicts.base,
      local: schema.projectStateConflicts.local,
      incoming: schema.projectStateConflicts.incoming,
    })
    .from(schema.projectStateConflicts)
    .where(
      and(
        eq(schema.projectStateConflicts.repositoryId, repositoryId),
        isNull(schema.projectStateConflicts.resolvedAt),
      ),
    )
    .orderBy(asc(schema.projectStateConflicts.unit));
}

const sidesOf = (row: Awaited<ReturnType<typeof loadPendingRows>>[number]) => ({
  unit: row.unit,
  base: conflictSideValue(row.base),
  local: conflictSideValue(row.local),
  incoming: conflictSideValue(row.incoming),
});

export async function loadPendingRenderConflicts(
  db: Database | Tx,
  repositoryId: string,
): Promise<PendingRenderConflict[]> {
  return (await loadPendingRows(db, repositoryId))
    .filter((row) => isRenderUnit(row.unit))
    .map(sidesOf);
}

/** A pending conflict of one artifact claim: its sides are the claim, `undefined` where a side
 *  holds none. */
export interface PendingClaimConflict {
  unit: string;
  base: unknown;
  local: unknown;
  incoming: unknown;
}

export async function loadPendingClaimConflicts(
  db: Database | Tx,
  repositoryId: string,
): Promise<PendingClaimConflict[]> {
  return (await loadPendingRows(db, repositoryId))
    .filter((row) => isClaimUnit(row.unit))
    .map(sidesOf);
}

/** Pending conflicts of a portable setting or of the environment, not the RTK question, which names a
 *  setting no merge contested and so has no value of the other install's to write. */
export async function loadPendingSettingConflicts(
  db: Database | Tx,
  repositoryId: string,
): Promise<PendingRenderConflict[]> {
  return (await loadPendingRows(db, repositoryId))
    .filter(
      (row) => (isSettingUnit(row.unit) || isEnvironmentUnit(row.unit)) && !isRtkQuestion(row),
    )
    .map(sidesOf);
}

/** The settings with every contested one at `side`'s value; a side that holds none leaves it out. */
export function overlaySettings(
  settings: Record<string, unknown>,
  pending: readonly PendingRenderConflict[],
  side: 'base' | 'local' | 'incoming',
): Record<string, unknown> {
  const out = { ...settings };
  for (const row of pending.filter((r) => isSettingUnit(r.unit))) {
    const watermark = watermarkKeyOfUnit(row.unit);
    if (watermark) {
      const value = { ...reviewWatermarks(out[REVIEW_WATERMARK_SETTING]) };
      if (row[side] === undefined) delete value[watermark];
      else value[watermark] = row[side] as string;
      out[REVIEW_WATERMARK_SETTING] = value;
      continue;
    }
    const name = settingNameOfFile(row.unit)!;
    if (row[side] === undefined) delete out[name];
    else out[name] = row[side];
  }
  return out;
}

/** The environment with every contested key (or the whole of it) at `side`'s value. A result missing
 *  a key is no environment. */
export function overlayEnvironment(
  environment: ProjectEnvironment | null,
  pending: readonly PendingRenderConflict[],
  side: 'base' | 'local' | 'incoming',
): ProjectEnvironment | null {
  let out: Record<string, unknown> | null = environment;
  for (const row of pending.filter((r) => isEnvironmentUnit(r.unit))) {
    if (row.unit === ENVIRONMENT_UNIT) {
      out = (row[side] ?? null) as Record<string, unknown> | null;
      continue;
    }
    out = { ...out, [row.unit.slice(ENVIRONMENT_UNIT.length + 1)]: row[side] };
  }
  const whole = out as Partial<ProjectEnvironment> | null;
  return whole?.envDetectData && whole.confirmedValues ? (whole as ProjectEnvironment) : null;
}

/** The render unit with every contested key at `side`'s value, the whole unit first. A writer renders
 *  the file with `incoming` and the sync base with `base`, so the next sync meets the same conflict
 *  rather than the writer settling it for the column's side. */
export function overlayRender(
  render: ProjectRender | null,
  pending: readonly PendingRenderConflict[],
  side: 'base' | 'local' | 'incoming',
): ProjectRender | null {
  let out: Record<string, unknown> | null = render;
  for (const row of pending) {
    const value = row[side];
    if (row.unit === RENDER_UNIT) {
      out = (value ?? null) as Record<string, unknown> | null;
      continue;
    }
    const key = row.unit.slice(RENDER_UNIT.length + 1);
    out = { ...out, [key]: value };
  }
  return out as ProjectRender | null;
}

/** The claims with every contested one at `side`'s value: a side that holds none leaves the claim out.
 *  The writer's record takes `incoming` and its sync base `base`, as for the render unit. */
export function overlayClaims(
  claims: readonly ProjectStateClaim[],
  pending: readonly PendingClaimConflict[],
  side: 'base' | 'local' | 'incoming',
): ProjectStateClaim[] {
  const contested = new Set(pending.map((row) => row.unit));
  const out = claims.filter((claim) => !contested.has(claimFileName(claim.path)));
  for (const row of pending) {
    if (row[side] !== undefined) out.push(row[side] as ProjectStateClaim);
  }
  return out;
}

export async function loadLocalBundles(
  db: Database | Tx,
  repositoryId: string,
): Promise<NamedLocalBundle[]> {
  const bundles = await db
    .select({
      id: schema.customBundles.id,
      name: schema.customBundles.name,
      sourceType: schema.customBundles.sourceType,
      gitUrl: schema.customBundles.gitUrl,
      gitBranch: schema.customBundles.gitBranch,
    })
    .from(schema.customBundles)
    .where(eq(schema.customBundles.repositoryId, repositoryId));
  if (bundles.length === 0) return [];
  const items = await db
    .select({
      id: schema.customBundleItems.id,
      bundleId: schema.customBundleItems.bundleId,
      sourcePath: schema.customBundleItems.sourcePath,
    })
    .from(schema.customBundleItems)
    .where(
      inArray(
        schema.customBundleItems.bundleId,
        bundles.map((b) => b.id),
      ),
    );
  return bundles.map((b) => ({
    bundleId: b.id,
    name: b.name,
    source: portableBundleSource(b),
    items: new Map(items.filter((i) => i.bundleId === b.id).map((i) => [i.id, i.sourcePath])),
  }));
}

/** One claim per live ledger row of the repository a record can name: a path a claim may hold,
 *  and a template another install can map back. Import markers are live rows like any other. */
export async function loadRecordClaims(
  db: Database | Tx,
  repositoryId: string,
): Promise<ProjectStateClaim[]> {
  const rows = await db
    .select({
      diskPath: schema.onboardingArtifacts.diskPath,
      templateId: schema.onboardingArtifacts.templateId,
      templateKind: schema.onboardingArtifacts.templateKind,
      templateSchemaVersion: schema.onboardingArtifacts.templateSchemaVersion,
      templateContentHash: schema.onboardingArtifacts.templateContentHash,
      writtenHash: schema.onboardingArtifacts.writtenHash,
      haiveVersion: schema.onboardingArtifacts.haiveVersion,
    })
    .from(schema.onboardingArtifacts)
    .where(
      and(
        eq(schema.onboardingArtifacts.repositoryId, repositoryId),
        isNull(schema.onboardingArtifacts.supersededAt),
      ),
    )
    .orderBy(asc(schema.onboardingArtifacts.diskPath));
  const bundles = rows.some((r) => r.templateId.startsWith('custom.'))
    ? await loadLocalBundles(db, repositoryId)
    : [];
  const claims: ProjectStateClaim[] = [];
  for (const row of rows) {
    if (!isClaimablePath(row.diskPath)) continue;
    const templateId = portableTemplateId(row.templateId, bundles);
    if (templateId === null || templateId === '') continue;
    claims.push({
      path: row.diskPath,
      templateId,
      kind: row.templateKind,
      schemaVersion: row.templateSchemaVersion,
      templateHash: row.templateContentHash,
      writtenHash: row.writtenHash,
      haiveVersion: row.haiveVersion ?? '',
    });
  }
  return claims;
}

/** The files the sync base names, claims, bundle descriptors, settings and the environment: the
 *  ones this install holds, whoever wrote them. */
async function loadBase(
  db: Database | Tx,
  repositoryId: string,
): Promise<{ files: string[]; bundles: ProjectStateBundle[] }> {
  const [row] = await db
    .select({ baseSnapshot: schema.projectStateSync.baseSnapshot })
    .from(schema.projectStateSync)
    .where(eq(schema.projectStateSync.repositoryId, repositoryId))
    .limit(1);
  const snapshot = row?.baseSnapshot as
    | {
        cli?: unknown;
        claims?: unknown;
        bundles?: unknown;
        settings?: unknown;
        environment?: unknown;
      }
    | null
    | undefined;
  const files: string[] = [];
  if (Array.isArray(snapshot?.cli)) {
    for (const name of snapshot.cli) {
      if (typeof name === 'string' && isRecordName(name))
        files.push(`${PROJECT_STATE_DIR}/cli/${name}.json`);
    }
  }
  const settings = snapshot?.settings;
  if (settings !== null && typeof settings === 'object' && !Array.isArray(settings)) {
    for (const name of Object.keys(settings)) {
      if (isRecordName(name)) files.push(`${PROJECT_STATE_DIR}/${settingFileName(name)}`);
    }
  }
  if (snapshot?.environment !== null && typeof snapshot?.environment === 'object') {
    files.push(ENVIRONMENT_FILE);
  }
  if (Array.isArray(snapshot?.claims)) {
    for (const claim of snapshot.claims) {
      const path = (claim as { path?: unknown } | null)?.path;
      // Canonical, not claimable: a git-data claim an earlier release wrote is still removed.
      if (typeof path === 'string' && isCanonicalRepoPath(path)) {
        files.push(`${PROJECT_STATE_DIR}/${claimFileName(path)}`);
      }
    }
  }
  const bundles: ProjectStateBundle[] = [];
  if (Array.isArray(snapshot?.bundles)) {
    for (const bundle of snapshot.bundles) {
      const { source, name } = (bundle ?? {}) as { source?: unknown; name?: unknown };
      if (typeof source === 'string' && source !== '' && typeof name === 'string') {
        bundles.push({ source, name });
        files.push(`${PROJECT_STATE_DIR}/${bundleFileName(source)}`);
      }
    }
  }
  return { files, bundles };
}

/** Writes the record holding the context's render unit, one claim per live ledger row and one
 *  descriptor per bundle source, then moves the repository's render context and the sync base to it in
 *  one transaction. A claim or descriptor file the previous base named and the record no longer holds
 *  is removed; one it never named is not touched. A file already holding the bytes is not rewritten
 *  but is still listed, since whoever commits the repository may not have staged it yet.
 *  Returns the repository-relative paths written and removed. */
export async function writeProjectStateRecord(
  db: Database,
  { context, rtkChoiceRecorded, ...rest }: ProjectStateRecordInput,
): Promise<ProjectStateWriteResult> {
  let column: RenderContextColumn;
  try {
    // Refused before anything is written, so the column only ever holds what reads back.
    column = renderContextColumnFor(context, rtkChoiceRecorded);
  } catch (err) {
    const cleared = await clearRenderContext(db, rest.repositoryId, rest.expectedColumns, null);
    throw new ProjectStateWriteError(err, [], !cleared, []);
  }
  return writeProjectStateColumn(db, { ...rest, column });
}

/** The record for a render context column that already reads back: what the sweep writes from the
 *  column a sync or a writer left. */
export async function writeProjectStateColumn(
  db: Database,
  {
    repositoryId,
    repoPath,
    column,
    expectedColumns,
    holdingTaskId,
    refuseWhileHeld,
    expectedResetAt,
    expectedCheckout,
    keepColumnOnFailure,
    refuseDuringGitOperation,
    discardWriteIntentOnFailure,
    limits = PROJECT_STATE_LIMITS,
  }: ProjectStateColumnInput & {
    column: RenderContextColumn;
    /** The column is what it was before the write, so a failure leaves it rather than clearing it. */
    keepColumnOnFailure?: boolean;
    /** A merge, rebase, cherry-pick or revert open in the checkout refuses the write, as the sweep refuses to start one. */
    refuseDuringGitOperation?: boolean;
    /** Only for an unpublished replacement which will be abandoned on failure. Keep its journal
     *  images, but never leave an undo intent for the next checkout to replay. */
    discardWriteIntentOnFailure?: boolean;
  },
): Promise<ProjectStateWriteResult> {
  const written: string[] = [];
  const removed: string[] = [];
  let attempted: ProjectRender | null = null;
  let mutatedFiles = false;
  let blocked = false;
  let ownIntentId: string | undefined;
  try {
    const portable = portableRender(column);
    attempted = portable;
    const planFor = (look: Look) => ({
      record: {
        ...emptyProjectState(),
        cli: column.cliTargets ?? [],
        render: overlayRender(portable, look.pending, 'incoming'),
        claims: overlayClaims(look.claims, look.pendingClaims, 'incoming'),
        bundles: look.bundles,
        settings: overlaySettings(look.settings, look.pendingSettings, 'incoming'),
        environment: overlayEnvironment(look.environment, look.pendingSettings, 'incoming'),
      },
      baseSnapshot: normalizeProjectState({
        ...emptyProjectState(),
        cli: column.cliTargets ?? [],
        render: overlayRender(portable, look.pending, 'base'),
        claims: overlayClaims(look.claims, look.pendingClaims, 'base'),
        bundles: look.bundles,
        settings: overlaySettings(look.settings, look.pendingSettings, 'base'),
        environment: overlayEnvironment(look.environment, look.pendingSettings, 'base'),
      }),
    });
    const lookAt = async (reader: Database | Tx): Promise<Look> => {
      const pendingClaims = await loadPendingClaimConflicts(reader, repositoryId);
      const claims = await loadRecordClaims(reader, repositoryId);
      const base = await loadBase(reader, repositoryId);
      const [repo] = await reader
        .select({
          scopeExcludeGlobs: schema.repositories.scopeExcludeGlobs,
          rtkEnabled: schema.repositories.rtkEnabled,
          rtkVersion: schema.repositories.rtkVersion,
          lspServers: schema.repositories.lspServers,
          lspServerVersions: schema.repositories.lspServerVersions,
          chromeDevtoolsMcpVersion: schema.repositories.chromeDevtoolsMcpVersion,
          reviewDimensions: schema.repositories.reviewDimensions,
          agentRulesOverride: schema.repositories.agentRulesOverride,
          kbSyncedCommit: schema.repositories.kbSyncedCommit,
          planSyncedCommit: schema.repositories.planSyncedCommit,
          onboardingEnvironment: schema.repositories.onboardingEnvironment,
          onboardingTooling: schema.repositories.onboardingTooling,
          rtkChoiceMadeAt: schema.repositories.rtkChoiceMadeAt,
        })
        .from(schema.repositories)
        .where(eq(schema.repositories.id, repositoryId))
        .limit(1);
      const rtkChosen = isRtkChoiceRecorded(column.rtkChoiceRecorded, repo?.rtkChoiceMadeAt);
      const settings = repo
        ? withoutUnchosenRtk(portableSettingsOf(repo), rtkChosen)
        : emptyProjectState().settings;
      const tooling = repo ? toolingUnitOf(repo.onboardingTooling) : null;
      if (tooling !== null) settings[TOOLING_UNIT_NAME] = tooling;
      return {
        settings,
        environment: repo ? environmentUnitOf(repo.onboardingEnvironment) : null,
        pending: await loadPendingRenderConflicts(reader, repositoryId),
        pendingClaims,
        pendingSettings: await loadPendingSettingConflicts(reader, repositoryId),
        claims,
        bundles: bundleDescriptors(
          await loadLocalBundles(reader, repositoryId),
          base.bundles,
          overlayClaims(claims, pendingClaims, 'incoming'),
        ),
        baseFiles: rtkChosen ? base.files : base.files.filter((f) => f !== RTK_SETTING_FILE),
      };
    };
    let plan: ReturnType<typeof planFor>;
    const writeFiles = async (baseFiles: readonly string[]): Promise<void> => {
      const files = renderProjectState(plan.record);
      const readable = recordReadable(files, limits);
      if (!readable.readable) throw new ProjectStateUnreadableError(readable.reason);
      const produced = new Set<string>();
      for (const [rel, text] of files) {
        const path = `${PROJECT_STATE_DIR}/${rel}`;
        produced.add(path);
        if (!(await holdsBytes(repoPath, path, text))) {
          const before = prepared!.previousFiles.get(rel);
          if (before === undefined) {
            try {
              await writeFileNoFollow(repoPath, path, text, {
                createParents: true,
                mode: 'create-exclusive',
                journal: journalOperation(prepared!.intent, rel, 'forward'),
              });
              mutatedFiles = true;
            } catch (err) {
              if ((err as NodeJS.ErrnoException).code === 'EEXIST')
                throw new ProjectStateMovedError();
              throw err;
            }
          } else {
            const result = await rewriteFileIfNoFollow(
              repoPath,
              path,
              (data) => (data.equals(Buffer.from(before)) ? Buffer.from(text) : null),
              {
                maxBytes: PROJECT_STATE_LIMITS.maxFileBytes,
                journal: journalOperation(prepared!.intent, rel, 'forward'),
              },
            );
            if (result !== 'rewritten') throw new ProjectStateMovedError();
            mutatedFiles = true;
          }
        }
        if (!written.includes(path)) written.push(path);
        const back = removed.indexOf(path);
        if (back >= 0) removed.splice(back, 1);
      }
      const owned = new Set([...baseFiles, ...written.filter(isOwnedFile)]);
      for (const path of owned) {
        if (produced.has(path)) continue;
        const before = prepared!.previousFiles.get(path.slice(PROJECT_STATE_DIR.length + 1));
        const gone =
          before === undefined
            ? (await lstatNoFollow(repoPath, path, { strict: true })) === null
              ? 'absent'
              : 'kept'
            : await removeFileIfNoFollow(
                repoPath,
                path,
                (data) => data.equals(Buffer.from(before)),
                {
                  maxBytes: PROJECT_STATE_LIMITS.maxFileBytes,
                  journal: journalOperation(
                    prepared!.intent,
                    path.slice(PROJECT_STATE_DIR.length + 1),
                    'forward',
                  ),
                },
              );
        if (gone === 'kept') throw new ProjectStateMovedError();
        if (gone === 'removed') mutatedFiles = true;
        const was = written.indexOf(path);
        if (was >= 0) written.splice(was, 1);
        if (!removed.includes(path)) removed.push(path);
      }
    };
    const gate = async (tx: Tx): Promise<void> => {
      await lockRepositoryTasksKey(tx, repositoryId);
      await lockProjectState(tx, repositoryId);
      // Root claims do not take the advisory key. Hold their repository row through the files,
      // so a reset cannot claim just after the last refusal check and walk this same record.
      // NO KEY UPDATE still excludes claims, deletes and writers, while child FK checks can pass.
      // Task starts/rebuilds are fenced separately by the task-creation key above.
      const [repo] = await tx
        .select({
          renderContext: schema.repositories.renderContext,
          claimedAt: schema.repositories.rootClaimedAt,
          kind: schema.repositories.rootClaimKind,
          resetAt: schema.repositories.onboardingResetAt,
        })
        .from(schema.repositories)
        .where(eq(schema.repositories.id, repositoryId))
        .for('no key update');
      if (!repo) throw new ProjectStateMovedError();
      if (
        expectedCheckout &&
        !(await admitWatchedCheckout(tx, repositoryId, repoPath, expectedCheckout))
      )
        throw new ProjectStateMovedError();
      // An open git operation preserves its diagnostic even when a live reset also holds the row.
      if (refuseDuringGitOperation && (await gitOperationInProgress(repoPath))) {
        throw new ProjectStateMovedError();
      }
      if (repo.kind === 'reset' && isRootClaimLive(repo.claimedAt))
        throw new ProjectStateCheckoutHeldError();
      if (
        expectedResetAt !== undefined &&
        (repo.resetAt?.getTime() ?? null) !== (expectedResetAt?.getTime() ?? null)
      ) {
        throw new ProjectStateMovedError();
      }
      if (await checkoutUnavailable(tx, repositoryId))
        throw new ProjectStateCheckoutUnavailableError();
      if (expectedColumns) await refuseMovedColumn(tx, repositoryId, expectedColumns);
      if (holdingTaskId) await refuseReleasedCheckout(tx, holdingTaskId, repositoryId);
      if (refuseWhileHeld) await refuseHeldCheckout(tx, repositoryId);
      const current = readRenderContextColumn(repo.renderContext);
      {
        const rows =
          current.kind !== 'column' || current.column.cliTargets === undefined
            ? await tx
                .select({
                  id: schema.onboardingArtifacts.id,
                  generatedAt: schema.onboardingArtifacts.generatedAt,
                  formValuesSnapshot: schema.onboardingArtifacts.formValuesSnapshot,
                })
                .from(schema.onboardingArtifacts)
                .where(
                  and(
                    eq(schema.onboardingArtifacts.repositoryId, repositoryId),
                    isNull(schema.onboardingArtifacts.supersededAt),
                  ),
                )
            : [];
        const completed = completeWriterCliMembership(
          column,
          current.kind === 'column' ? current.column : column,
          recoverCliMembership(rows),
        );
        const maintained = completed.cliTargets;
        if (maintained === undefined) return;
        if (column.cliTargets !== undefined) {
          if (
            maintained.some((name) => !column.cliTargets!.includes(name)) ||
            (expectedColumns === undefined &&
              !sameValue([...new Set(maintained)].sort(), [...new Set(column.cliTargets)].sort()))
          )
            throw new ProjectStateMovedError(
              'Repository CLI membership changed; plan this write again',
            );
        }
        column = inheritCliMembership(column, completed);
        // A caller's narrower admission set is never widened to whatever this read found.
        expectedColumns ??= [repo.renderContext];
        expectedResetAt ??= repo.resetAt ?? null;
      }
    };
    // Commit the retry signal before any filesystem mutation. Recheck admission and the checkout
    // after reacquiring the locks: a holder admitted between transactions leaves only this intent.
    const auditEvents: AuditEvent[] = [];
    const preparation = db.transaction(async (tx) => {
      await gate(tx);
      const recoveredStage = await recoverWriteLocked(tx, repositoryId, repoPath, expectedCheckout);
      const checkout = await readCheckout(repoPath, limits);
      if (checkout.kind === 'refused') throw new ProjectStateMovedError(checkout.reason);
      if (checkout.kind === 'absent' && checkout.hash !== 'absent') {
        throw new ProjectStateMovedError(
          'the checkout record has files but no render unit; it has not been imported',
        );
      }
      const previousBase = await loadBase(tx, repositoryId);
      const [sync] = await tx
        .select()
        .from(schema.projectStateSync)
        .where(eq(schema.projectStateSync.repositoryId, repositoryId))
        .limit(1);
      const [repo] = await tx
        .select()
        .from(schema.repositories)
        .where(eq(schema.repositories.id, repositoryId))
        .limit(1);
      if (!repo) throw new ProjectStateMovedError();
      const previousBaseFiles = isRtkChoiceRecorded(column.rtkChoiceRecorded, repo.rtkChoiceMadeAt)
        ? previousBase.files
        : previousBase.files.filter((f) => f !== RTK_SETTING_FILE);
      if (checkout.kind === 'record' && sync?.syncedHash !== checkout.hash) {
        const imported = await syncProjectStateLocked(tx, {
          auditEvents,
          repositoryId,
          repoPath,
          limits,
          checkout,
          seen: sync ?? null,
          seenRepo: repo,
          refuseDuringGitOperation,
          holdingTaskId,
          expectedCheckout,
        });
        if (imported.code === 'upgrade_rules') throw new ProjectStateImportDeferredError();
        if (['refused', 'held', 'deferred', 'superseded'].includes(imported.outcome)) {
          throw new ProjectStateMovedError(imported.reason);
        }
        // An imported context is newer than the context this caller supplied. Commit the import,
        // then ask the caller to plan again rather than undoing it in the record.
        const [after] = await tx
          .select({ renderContext: schema.repositories.renderContext })
          .from(schema.repositories)
          .where(eq(schema.repositories.id, repositoryId));
        if (!sameValue(after?.renderContext, repo.renderContext)) return null;
      }
      const unownedMalformedRtk =
        checkout.kind === 'record' &&
        Object.hasOwn(checkout.settings, 'rtk-enabled') &&
        !normalizeSetting('rtk-enabled', checkout.settings['rtk-enabled']).ok &&
        !isRtkChoiceRecorded(column.rtkChoiceRecorded, repo.rtkChoiceMadeAt);
      const now = await lookAt(tx);
      plan = planFor(now);
      const files = renderProjectState(plan.record);
      const readable = recordReadable(files, limits);
      if (!readable.readable) throw new ProjectStateUnreadableError(readable.reason);
      const before = (await readStateFiles(repoPath, { limits })) ?? new Map<string, string>();
      if (hashFiles(before) !== checkout.hash) throw new ProjectStateMovedError();
      const changes: WriteIntent['changes'] = [];
      for (const rel of new Set([
        ...files.keys(),
        ...[...now.baseFiles, ...previousBaseFiles].map((p) =>
          p.slice(PROJECT_STATE_DIR.length + 1),
        ),
      ])) {
        const old = before.get(rel) ?? null;
        const next = files.get(rel) ?? null;
        if (old === next) continue;
        const stat = await lstatNoFollow(repoPath, `${PROJECT_STATE_DIR}/${rel}`, { strict: true });
        changes.push({
          rel,
          before: old,
          after: next,
          metadata: stat
            ? {
                uid: stat.stats.uid,
                gid: stat.stats.gid,
                mode: stat.stats.mode & 0o777,
              }
            : null,
        });
      }
      const after = new Map(before);
      for (const change of changes) {
        if (change.after === null) after.delete(change.rel);
        else after.set(change.rel, change.after);
      }
      const plannedDirs = new Set<string>();
      for (const change of changes)
        if (change.after !== null) {
          const parts = change.rel.split('/');
          for (let depth = 0; depth < parts.length; depth++)
            plannedDirs.add(parts.slice(0, depth).join('/'));
        }
      const absentDirs: string[] = [];
      for (const dir of plannedDirs) {
        const stat = await lstatNoFollow(repoPath, recoveryDirPath(dir), { strict: true });
        if (stat === null) absentDirs.push(dir);
        else if (stat.kind !== 'directory') throw new ProjectStateMovedError();
      }
      const intent: WriteIntent = {
        id: randomUUID(),
        changes,
        absentDirs,
        privateReplacement: discardWriteIntentOnFailure ? basename(repoPath) : null,
      };
      validateRecoveryIntent(intent);
      intent.stage = await prepareIntentFiles(repositoryId, repoPath, intent, recoveredStage);
      ownIntentId = intent.id;
      await markProjectStateDirty(tx, repositoryId);
      await tx
        .update(schema.projectStateOutbox)
        .set({ writeIntent: intent })
        .where(eq(schema.projectStateOutbox.repositoryId, repositoryId));
      return {
        hash: checkout.hash,
        resetAt: repo.onboardingResetAt ?? null,
        intentId: intent.id,
        intent,
        look: now,
        targetHash: hashFiles(after),
        previousFiles: before,
        previousBaseFiles,
        unownedMalformedRtk,
      };
    });
    const prepared = await preparation.catch(async (err: unknown) => {
      if (err instanceof ProjectStateImportDeferredError) {
        // The import transaction rolled back, but this foreground write still owes its approved
        // context and ledger claims. Persist the local context and retry signal together, under
        // the same task/column/reset fences; leave the incoming files and sync base untouched.
        await db.transaction(async (tx) => {
          await gate(tx);
          await tx
            .update(schema.repositories)
            .set({ renderContext: column })
            .where(eq(schema.repositories.id, repositoryId));
          await markProjectStateDirty(tx, repositoryId);
          const [outbox] = await tx
            .select({ rules: schema.projectStateOutbox.rulesReconcileIntent })
            .from(schema.projectStateOutbox)
            .where(eq(schema.projectStateOutbox.repositoryId, repositoryId));
          // Preserve an earlier obligation until its guarded reconciliation succeeds.
          if (!outbox?.rules && holdingTaskId)
            await tx
              .update(schema.projectStateOutbox)
              .set({ rulesReconcileIntent: { phase: 'deferred', taskId: holdingTaskId } })
              .where(eq(schema.projectStateOutbox.repositoryId, repositoryId));
        });
      }
      throw err;
    });
    auditEvents.forEach(logAuditEvent);
    if (!prepared) throw new ProjectStateMovedError();
    await db.transaction(async (tx) => {
      await gate(tx);
      const [intent] = await tx
        .select({ value: schema.projectStateOutbox.writeIntent })
        .from(schema.projectStateOutbox)
        .where(eq(schema.projectStateOutbox.repositoryId, repositoryId));
      if ((intent?.value as WriteIntent | null)?.id !== prepared.intentId)
        throw new ProjectStateMovedError();
      const checkout = await readCheckout(repoPath, limits);
      if (checkout.kind === 'refused' || checkout.hash !== prepared.hash) {
        throw new ProjectStateMovedError();
      }
      const [repo] = await tx
        .select({ resetAt: schema.repositories.onboardingResetAt })
        .from(schema.repositories)
        .where(eq(schema.repositories.id, repositoryId));
      if (!repo || !sameValue(repo.resetAt, prepared.resetAt)) throw new ProjectStateMovedError();
      // Read before the look: a mutation after this read stays above `written_revision`.
      const revision = await readOutboxRevision(tx, repositoryId);
      const now = await lookAt(tx);
      // A mutation between the committed undo journal and this lock needs a fresh journal too.
      if (!sameValue(now, prepared.look)) throw new ProjectStateMovedError();
      plan = planFor(now);
      await writeFiles([...now.baseFiles, ...prepared.previousBaseFiles]);
      const readBack = await readCheckout(repoPath, limits);
      if (readBack.kind !== 'record' || readBack.hash !== prepared.targetHash)
        throw new ProjectStateMovedError();
      if (
        expectedCheckout &&
        !(await admitWatchedCheckout(tx, repositoryId, repoPath, expectedCheckout))
      )
        throw new ProjectStateMovedError();
      const synced = {
        syncedHead: null,
        baseSnapshot: plan.baseSnapshot,
        syncedHash: readBack.hash,
        lastError: null,
        updatedAt: new Date(),
      };
      await tx
        .update(schema.repositories)
        .set({ renderContext: column })
        .where(eq(schema.repositories.id, repositoryId));
      await recordLocalSide(tx, repositoryId, portable, now.claims, {
        settings: now.settings,
        environment: now.environment,
      });
      await tx
        .insert(schema.projectStateSync)
        .values({ repositoryId, ...synced })
        .onConflictDoUpdate({ target: schema.projectStateSync.repositoryId, set: synced });
      if (revision !== null && !prepared.unownedMalformedRtk)
        await stampOutbox(tx, repositoryId, revision);
      if (prepared.unownedMalformedRtk) {
        blocked = true;
        await tx
          .update(schema.projectStateOutbox)
          .set({
            lastError:
              'settings/rtk-enabled.json is invalid and no recorded RTK choice owns its replacement',
          })
          .where(eq(schema.projectStateOutbox.repositoryId, repositoryId));
      }
      await tx
        .update(schema.projectStateOutbox)
        .set({ writeIntent: null })
        .where(eq(schema.projectStateOutbox.repositoryId, repositoryId));
      // SQL can yield to an external checkout or editor after the earlier output check. Refuse
      // the entire semantic tail while retaining the already committed undo intent on rollback.
      const finalOutput = await readCheckout(repoPath, limits);
      if (finalOutput.kind !== 'record' || finalOutput.hash !== prepared.targetHash)
        throw new ProjectStateMovedError();
      await requireExpectedCheckout(tx, repositoryId, repoPath, expectedCheckout);
    });
  } catch (err) {
    if (discardWriteIntentOnFailure && ownIntentId !== undefined) {
      try {
        await db.transaction(async (tx) => {
          await lockRepositoryTasksKey(tx, repositoryId);
          await lockProjectState(tx, repositoryId);
          await tx
            .update(schema.projectStateOutbox)
            .set({ writeIntent: null })
            .where(
              and(
                eq(schema.projectStateOutbox.repositoryId, repositoryId),
                sql`${schema.projectStateOutbox.writeIntent}->>'id' = ${ownIntentId}`,
              ),
            );
        });
      } catch {
        // Keep the writer's own error below. A discard that failed leaves the intent, and the
        // next rebuild recognizes the abandoned private replacement before moving anything.
      }
    }
    // Admission and a CAS refused before our first mutation changed no semantic state. Once a
    // file did change, a moved checkout is a partial-write failure just like a SQL rollback: retain
    // its path report and foreground pending-local-side cleanup (background writers keep column).
    if (err instanceof ProjectStateImportDeferredError) throw err;
    if (err instanceof ProjectStateMovedError && !mutatedFiles) throw err;
    const cleared =
      keepColumnOnFailure === true ||
      (await clearRenderContext(
        db,
        repositoryId,
        expectedColumns,
        written.includes(`${PROJECT_STATE_DIR}/${RENDER_UNIT}`) ? attempted : null,
      ));
    throw new ProjectStateWriteError(err, written, !cleared, removed);
  }
  return {
    written,
    removed,
    ...(blocked
      ? {
          blocked: {
            code: 'unowned_malformed_rtk' as const,
            file: `${PROJECT_STATE_DIR}/settings/rtk-enabled.json`,
          },
        }
      : {}),
  };
}

interface WriteIntent {
  id: string;
  /** The unpublished restore tree; null means the current checkout, omitted by older workers. */
  privateReplacement?: string | null;
  /** Planned ancestors absent at preparation; omitted by journals from earlier workers. */
  absentDirs?: string[];
  stage?: JournalPrepared | null;
  changes: {
    rel: string;
    before: string | null;
    after: string | null;
    metadata: { uid: number; gid: number; mode: number } | null;
  }[];
}

const hashFiles = (files: ReadonlyMap<string, string>): string =>
  files.size === 0
    ? 'absent'
    : projectStateHash(new Map([...files].map(([rel, text]) => [rel, gitBlobId(text)])));

const JOURNAL_STAGE_PREFIX = `${PROJECT_STATE_JOURNAL_DIR}/`;
function journalOperation(
  intent: WriteIntent,
  rel: string,
  direction: 'forward' | 'undo',
): JournalFileOperation {
  const index = intent.changes.findIndex((change) => change.rel === rel);
  if (!intent.stage || index < 0)
    throw new ProjectStateMovedError('the record needs prepared recovery images');
  return { prepared: intent.stage, index, direction };
}

function holdJournalParent(repositoryId: string, err: unknown): never {
  if (err instanceof JournalStagingParentError) {
    const { kind, uid, mode } = err;
    logger.warn(
      { repositoryId, kind, uid, mode },
      'pending project-state write needs the untrusted journal parent for recovery',
    );
  }
  throw err;
}

/** Both callers hold lockProjectState. A legacy intent has no stage yet. A stage recovered
 *  earlier in this transaction is still needed if the transaction rolls back. */
async function prepareIntentFiles(
  repositoryId: string,
  repoPath: string,
  intent: WriteIntent,
  recoveredStage?: string,
): Promise<JournalPrepared | null> {
  if (intent.changes.length === 0) return null;
  const prepare = () =>
    prepareJournalFilesNoFollow(
      repoPath,
      `${JOURNAL_STAGE_PREFIX}${randomUUID()}`,
      intent.changes,
      PROJECT_STATE_LIMITS.maxFileBytes,
    );
  try {
    return await prepare();
  } catch (err) {
    if (!(err instanceof JournalStagingParentError) || err.rel !== PROJECT_STATE_JOURNAL_DIR)
      throw err;
    if (recoveredStage || intent.stage) holdJournalParent(repositoryId, err);
    const utc = new Date().toISOString().slice(0, 19).replace(/[-:]/g, '') + 'Z';
    const aside = `${JOURNAL_STAGE_PREFIX}untrusted-${utc}-${randomUUID()}`;
    await moveJournalParentAsideNoFollow(repoPath, err, aside);
    const { kind, uid, mode } = err;
    logger.warn(
      { repositoryId, kind, uid, mode, aside },
      'moved untrusted project-state journal parent aside',
    );
    return prepare();
  }
}
const recoveryDirPath = (dir: string): string =>
  dir === '' ? PROJECT_STATE_DIR : `${PROJECT_STATE_DIR}/${dir}`;

/** Changed paths are a subset of each bounded complete record; their union can temporarily be
 *  larger than either record. Validate both sides before reading only these journal-owned paths. */
function validateRecoveryIntent(intent: WriteIntent): void {
  if (!Array.isArray(intent.changes) || intent.changes.length > 2 * PROJECT_STATE_LIMITS.maxEntries)
    throw new ProjectStateUnreadableError('the recovery record has too many changed paths');
  if (intent.stage !== undefined && intent.stage !== null) {
    if (
      !intent.stage.rel.startsWith(JOURNAL_STAGE_PREFIX) ||
      !/^[0-9a-f-]{36}$/.test(intent.stage.rel.slice(JOURNAL_STAGE_PREFIX.length)) ||
      !Array.isArray(intent.stage.images) ||
      intent.stage.images.length !== intent.changes.length
    )
      throw new ProjectStateUnreadableError('the recovery image manifest is invalid');
  } else if (intent.stage === null && intent.changes.length > 0)
    throw new ProjectStateUnreadableError('the recovery images are missing');
  const names = new Set<string>();
  const before = new Map<string, string>();
  const after = new Map<string, string>();
  for (const change of intent.changes) {
    if (
      !change ||
      typeof change.rel !== 'string' ||
      !isCanonicalRepoPath(change.rel) ||
      names.has(change.rel) ||
      change.before === change.after ||
      (change.before !== null && typeof change.before !== 'string') ||
      (change.after !== null && typeof change.after !== 'string')
    )
      throw new ProjectStateUnreadableError('the recovery record has an invalid changed path');
    names.add(change.rel);
    if (change.before !== null) before.set(change.rel, change.before);
    if (change.after !== null) after.set(change.rel, change.after);
  }
  if (intent.absentDirs !== undefined) {
    if (
      !Array.isArray(intent.absentDirs) ||
      intent.absentDirs.length > PROJECT_STATE_LIMITS.maxEntries
    )
      throw new ProjectStateUnreadableError('the recovery record has too many directories');
    const plannedDirs = new Set<string>();
    const beforeDirs = new Set<string>();
    for (const [files, dirs] of [
      [after, plannedDirs],
      [before, beforeDirs],
    ] as const)
      for (const rel of files.keys()) {
        const parts = rel.split('/');
        for (let depth = 0; depth < parts.length; depth++)
          dirs.add(parts.slice(0, depth).join('/'));
      }
    const seen = new Set<string>();
    for (const dir of intent.absentDirs) {
      if (
        typeof dir !== 'string' ||
        (dir !== '' && !isCanonicalRepoPath(dir)) ||
        seen.has(dir) ||
        !plannedDirs.has(dir) ||
        beforeDirs.has(dir)
      )
        throw new ProjectStateUnreadableError('the recovery record has an invalid directory');
      seen.add(dir);
    }
  }
  for (const [side, files] of [
    ['before', before],
    ['planned', after],
  ] as const) {
    const bounds = recordReadable(files);
    if (!bounds.readable)
      throw new ProjectStateUnreadableError(`the recovery record's ${side} side: ${bounds.reason}`);
  }
}

async function requireExpectedCheckout(
  tx: Tx,
  repositoryId: string,
  repoPath: string,
  expectedCheckout?: NamedCheckout,
): Promise<void> {
  if (
    expectedCheckout &&
    !(await admitWatchedCheckout(tx, repositoryId, repoPath, expectedCheckout))
  )
    throw new ProjectStateMovedError();
}

/** Preflight recognizes every changed path's bytes and private artifacts before undo. Each restore
 *  then compares bytes and preserves metadata at its own CAS: a later edit or changed mode can hold
 *  a partially restored journal, which remains replayable. A committed write consumes its journal. */
async function recoverWriteLocked(
  tx: Tx,
  repositoryId: string,
  repoPath: string,
  expectedCheckout?: NamedCheckout,
): Promise<string | undefined> {
  const [row] = await tx
    .select({ intent: schema.projectStateOutbox.writeIntent })
    .from(schema.projectStateOutbox)
    .where(eq(schema.projectStateOutbox.repositoryId, repositoryId));
  const intent = row?.intent as WriteIntent | null;
  await requireExpectedCheckout(tx, repositoryId, repoPath, expectedCheckout);
  if (!intent) return;
  validateRecoveryIntent(intent);
  if (intent.changes.length > 0 && intent.stage === undefined)
    throw new ProjectStateMovedError('the record is awaiting prepared recovery images');
  const artifacts = intent.stage
    ? await inspectJournalFilesNoFollow(
        repoPath,
        intent.stage,
        PROJECT_STATE_LIMITS.maxFileBytes,
        intent.changes.map((change) =>
          Math.max(Buffer.byteLength(change.before ?? ''), Buffer.byteLength(change.after ?? '')),
        ),
      ).catch((err: unknown) => holdJournalParent(repositoryId, err))
    : [];
  const atBefore = new Set<string>();
  const missing = new Set<string>();
  const artifactMatches = (file: JournalArtifact, text: string | null) =>
    text !== null &&
    file.kind === 'file' &&
    !file.truncated &&
    !!file.data?.equals(Buffer.from(text));
  for (const [index, change] of intent.changes.entries()) {
    const path = `${PROJECT_STATE_DIR}/${change.rel}`;
    const read = await readFileNoFollow(repoPath, path, {
      strict: true,
      maxBytes: PROJECT_STATE_LIMITS.maxFileBytes,
    });
    const matches = (text: string | null) =>
      text === null
        ? read === null
        : read !== null && !read.truncated && read.data.equals(Buffer.from(text));
    const own = artifacts[index]!;
    for (const side of ['before', 'after'] as const) {
      const image = own[side];
      const identity = intent.stage!.images[index]![side];
      if (
        change[side] === null
          ? image.kind !== 'absent'
          : image.kind !== 'file' ||
            image.identity?.dev !== identity?.dev ||
            image.identity?.ino !== identity?.ino ||
            (!artifactMatches(image, change.before) && !artifactMatches(image, change.after))
      )
        throw new ProjectStateRecoveryHeldError(`${intent.stage!.rel}/${index}.${side}`);
    }
    for (const direction of ['forward', 'undo'] as const) {
      const parked = own[direction];
      if (
        parked.kind !== 'absent' &&
        !artifactMatches(parked, change.before) &&
        !artifactMatches(parked, change.after)
      ) {
        if (read === null) {
          await requireExpectedCheckout(tx, repositoryId, repoPath, expectedCheckout);
          await restoreJournalFileNoFollow(
            repoPath,
            path,
            journalOperation(intent, change.rel, direction),
          );
        }
        throw new ProjectStateRecoveryHeldError(path);
      }
    }
    if (read === null) missing.add(change.rel);
    if (matches(change.before)) atBefore.add(change.rel);
    else if (
      !matches(change.after) &&
      !(read === null && (own.forward.kind !== 'absent' || own.undo.kind !== 'absent'))
    )
      throw new ProjectStateRecoveryHeldError(path);
    if (
      !atBefore.has(change.rel) &&
      change.before !== null &&
      !artifactMatches(own.before, change.before)
    )
      throw new ProjectStateRecoveryHeldError(`${intent.stage!.rel}/${index}.before`);
  }
  const directories = new Map<string, FileIdentity>();
  const absentDirs = new Set(intent.absentDirs ?? []);
  const additions = new Set(
    intent.changes.filter((change) => change.after !== null).map((change) => change.rel),
  );
  for (const dir of absentDirs) {
    const path = recoveryDirPath(dir);
    const listing = await readdirNoFollow(repoPath, path, {
      strict: true,
      maxEntries: PROJECT_STATE_LIMITS.maxEntries,
    });
    if (listing === null) continue;
    for (const entry of listing) {
      const child = dir === '' ? entry.name : `${dir}/${entry.name}`;
      if (!(entry.isDirectory() ? absentDirs.has(child) : entry.isFile() && additions.has(child)))
        throw new ProjectStateRecoveryHeldError(path);
    }
    const held = await openDirNoFollow(repoPath, path);
    try {
      directories.set(dir, await fileIdentity(held));
    } finally {
      await held.close();
    }
  }
  // Git ignores the database locks. Preflight may have awaited many reads, so re-admit before
  // undo and around each public mutation; movement leaves a recognizable, replayable journal.
  await requireExpectedCheckout(tx, repositoryId, repoPath, expectedCheckout);
  for (const change of [...intent.changes].reverse()) {
    const path = `${PROJECT_STATE_DIR}/${change.rel}`;
    if (atBefore.has(change.rel)) continue;
    await requireExpectedCheckout(tx, repositoryId, repoPath, expectedCheckout);
    if (change.before === null) {
      const gone = await removeFileIfNoFollow(
        repoPath,
        path,
        (data) => data.equals(Buffer.from(change.after!)),
        {
          maxBytes: PROJECT_STATE_LIMITS.maxFileBytes,
          journal: journalOperation(intent, change.rel, 'undo'),
        },
      );
      if (gone === 'kept') throw new ProjectStateRecoveryHeldError(path);
    } else if (change.after === null || missing.has(change.rel)) {
      await writeFileNoFollow(repoPath, path, change.before, {
        mode: 'create-exclusive',
        createParents: true,
        journal: journalOperation(intent, change.rel, 'undo'),
        ...(change.metadata
          ? {
              owner: { uid: change.metadata.uid, gid: change.metadata.gid },
              fileMode: change.metadata.mode,
            }
          : {}),
      });
    } else {
      const result = await rewriteFileIfNoFollow(
        repoPath,
        path,
        (data) => (data.equals(Buffer.from(change.after!)) ? Buffer.from(change.before!) : null),
        {
          maxBytes: PROJECT_STATE_LIMITS.maxFileBytes,
          journal: journalOperation(intent, change.rel, 'undo'),
        },
      );
      if (result !== 'rewritten') throw new ProjectStateRecoveryHeldError(path);
    }
    await requireExpectedCheckout(tx, repositoryId, repoPath, expectedCheckout);
  }
  for (const [dir, identity] of [...directories].sort(([a], [b]) => b.length - a.length)) {
    await requireExpectedCheckout(tx, repositoryId, repoPath, expectedCheckout);
    if ((await removeEmptyDirectoryIfNoFollow(repoPath, recoveryDirPath(dir), identity)) === 'kept')
      throw new ProjectStateRecoveryHeldError(recoveryDirPath(dir));
    await requireExpectedCheckout(tx, repositoryId, repoPath, expectedCheckout);
  }
  // Validate the restored footprint, including empty directories, before consuming its intent.
  await readStateFiles(repoPath, { boundedDirectoryReads: true });
  await requireExpectedCheckout(tx, repositoryId, repoPath, expectedCheckout);
  await tx
    .update(schema.projectStateOutbox)
    .set({ writeIntent: null })
    .where(eq(schema.projectStateOutbox.repositoryId, repositoryId));
  await requireExpectedCheckout(tx, repositoryId, repoPath, expectedCheckout);
  return intent.stage?.rel;
}

/** Sweep recovery is fenced like the write, and never rolls target columns or merge bases forward. */
export async function recoverProjectStateWrite(
  db: Database,
  repositoryId: string,
  repoPath: string,
  expectedCheckout?: NamedCheckout,
): Promise<void> {
  const upgraded = await db.transaction(async (tx) => {
    await lockRepositoryTasksKey(tx, repositoryId);
    await lockProjectState(tx, repositoryId);
    await refuseHeldCheckout(tx, repositoryId, repoPath);
    if (
      expectedCheckout &&
      !(await admitWatchedCheckout(tx, repositoryId, repoPath, expectedCheckout))
    )
      throw new ProjectStateMovedError();
    const [row] = await tx
      .select({ intent: schema.projectStateOutbox.writeIntent })
      .from(schema.projectStateOutbox)
      .where(eq(schema.projectStateOutbox.repositoryId, repositoryId));
    const intent = row?.intent as WriteIntent | null;
    if (intent && intent.changes.length > 0 && intent.stage === undefined) {
      validateRecoveryIntent(intent);
      intent.stage = await prepareIntentFiles(repositoryId, repoPath, intent);
      await requireExpectedCheckout(tx, repositoryId, repoPath, expectedCheckout);
      await tx
        .update(schema.projectStateOutbox)
        .set({ writeIntent: intent })
        .where(eq(schema.projectStateOutbox.repositoryId, repositoryId));
      await requireExpectedCheckout(tx, repositoryId, repoPath, expectedCheckout);
      return true;
    }
    await recoverWriteLocked(tx, repositoryId, repoPath, expectedCheckout);
    await requireExpectedCheckout(tx, repositoryId, repoPath, expectedCheckout);
    return false;
  });
  if (upgraded) await recoverProjectStateWrite(db, repositoryId, repoPath, expectedCheckout);
}

async function holdsBytes(repoPath: string, path: string, text: string): Promise<boolean> {
  const bytes = Buffer.from(text, 'utf8');
  const held = await readFileNoFollow(repoPath, path, { maxBytes: bytes.length + 1 });
  return held !== null && !held.truncated && held.data.equals(bytes);
}

async function readOutboxRevision(tx: Tx, repositoryId: string): Promise<number | null> {
  const [row] = await tx
    .select({ revision: schema.projectStateOutbox.revision })
    .from(schema.projectStateOutbox)
    .where(eq(schema.projectStateOutbox.repositoryId, repositoryId))
    .limit(1);
  return row?.revision ?? null;
}

async function stampOutbox(tx: Tx, repositoryId: string, revision: number): Promise<void> {
  await tx
    .update(schema.projectStateOutbox)
    .set({
      writtenRevision: sql`LEAST(${schema.projectStateOutbox.revision}, GREATEST(${schema.projectStateOutbox.writtenRevision}, ${revision}))`,
      lastError: null,
      updatedAt: new Date(),
    })
    .where(eq(schema.projectStateOutbox.repositoryId, repositoryId));
}

/** Call after the task-creation key and project-state lock, before any semantic or file write.
 *  Recovery supplies gitGuardPath so operation priority is checked after acquiring the repository
 *  row, including an operation opened while that acquisition was waiting. Writer gates do it there. */
export async function refuseHeldCheckout(
  tx: Tx,
  repositoryId: string,
  gitGuardPath?: string,
): Promise<void> {
  const [repo] = await tx
    .select({
      claimedAt: schema.repositories.rootClaimedAt,
      kind: schema.repositories.rootClaimKind,
    })
    .from(schema.repositories)
    .where(eq(schema.repositories.id, repositoryId))
    .limit(1)
    .for('no key update');
  if (!repo) throw new ProjectStateMovedError();
  const live = await tx
    .select({ id: schema.tasks.id })
    .from(schema.tasks)
    .where(
      and(
        eq(schema.tasks.repositoryId, repositoryId),
        inArray(schema.tasks.type, ['onboarding', 'onboarding_upgrade']),
        inArray(schema.tasks.status, [...CHECKOUT_HOLDING_TASK_STATUSES]),
        isNull(schema.tasks.deadAt),
      ),
    )
    .limit(1);
  if (gitGuardPath && (await gitOperationInProgress(gitGuardPath)))
    throw new ProjectStateMovedError();
  if (live.length > 0 || (repo.kind === 'reset' && isRootClaimLive(repo.claimedAt))) {
    throw new ProjectStateCheckoutHeldError();
  }
  if (await checkoutUnavailable(tx, repositoryId)) throw new ProjectStateCheckoutUnavailableError();
}

export async function refuseReleasedCheckout(
  tx: Tx,
  taskId: string,
  repositoryId: string,
): Promise<void> {
  const [task] = await tx
    .select({
      status: schema.tasks.status,
      deadAt: schema.tasks.deadAt,
      repositoryId: schema.tasks.repositoryId,
    })
    .from(schema.tasks)
    .where(eq(schema.tasks.id, taskId))
    .limit(1);
  if (
    !task ||
    task.repositoryId !== repositoryId ||
    task.deadAt !== null ||
    !(CHECKOUT_HOLDING_TASK_STATUSES as readonly string[]).includes(task.status)
  ) {
    throw new ProjectStateMovedError();
  }
}

/** Throws ProjectStateMovedError when the column holds a context none of `expected` is. Call it
 *  under `lockProjectState`, in the transaction whose write it fences. */
export async function refuseMovedColumn(
  tx: Tx,
  repositoryId: string,
  expected: unknown[],
): Promise<void> {
  const [repo] = await tx
    .select({ renderContext: schema.repositories.renderContext })
    .from(schema.repositories)
    .where(eq(schema.repositories.id, repositoryId))
    .limit(1);
  const now = repo?.renderContext ?? null;
  if (now !== null && !expected.some((c) => sameValue(now, c))) throw new ProjectStateMovedError();
}

/** A column this write could not move would read as newer than the rows its writer just wrote, so it
 *  is cleared and every reader falls back to those rows' snapshot. One a sync moved past `expected`
 *  meanwhile is newer than both and stays. */
/** The value this install now holds for each pending key becomes the row's local side; a key that
 *  now holds what the other side has is no longer contested. `claims` are the live claims, when the
 *  caller has read them: without them a pending claim is left as it was. */
async function recordLocalSide(
  tx: Tx,
  repositoryId: string,
  rendered: ProjectRender | null,
  claims?: readonly ProjectStateClaim[],
  portable?: { settings: Record<string, unknown>; environment: ProjectEnvironment | null },
): Promise<void> {
  const settle = async (row: PendingRenderConflict, local: unknown): Promise<void> => {
    if (sameValue(local, row.local)) return;
    const agreed = sameValue(local, row.incoming);
    await tx
      .update(schema.projectStateConflicts)
      .set(
        agreed
          ? { local: conflictSide(local), resolution: 'converged', resolvedAt: new Date() }
          : { local: conflictSide(local) },
      )
      .where(
        and(
          eq(schema.projectStateConflicts.repositoryId, repositoryId),
          eq(schema.projectStateConflicts.unit, row.unit),
          isNull(schema.projectStateConflicts.resolvedAt),
        ),
      );
  };
  for (const row of await loadPendingRenderConflicts(tx, repositoryId)) {
    await settle(
      row,
      row.unit === RENDER_UNIT
        ? rendered
        : (rendered as Record<string, unknown> | null)?.[row.unit.slice(RENDER_UNIT.length + 1)],
    );
  }
  if (portable !== undefined) {
    for (const row of await loadPendingSettingConflicts(tx, repositoryId)) {
      const { settings, environment } = portable;
      await settle(
        row,
        isSettingUnit(row.unit)
          ? watermarkKeyOfUnit(row.unit)
            ? reviewWatermarks(settings[REVIEW_WATERMARK_SETTING])?.[watermarkKeyOfUnit(row.unit)!]
            : settings[settingNameOfFile(row.unit)!]
          : row.unit === ENVIRONMENT_UNIT
            ? environment
            : (environment as Record<string, unknown> | null)?.[
                row.unit.slice(ENVIRONMENT_UNIT.length + 1)
              ],
      );
    }
  }
  if (claims === undefined) return;
  for (const row of await loadPendingClaimConflicts(tx, repositoryId)) {
    await settle(
      row,
      claims.find((claim) => claimFileName(claim.path) === row.unit),
    );
  }
}

async function clearRenderContext(
  db: Database,
  repositoryId: string,
  expected: unknown[] | undefined,
  attempted: ProjectRender | null,
): Promise<boolean> {
  try {
    await db.transaction(async (tx) => {
      await lockProjectState(tx, repositoryId);
      if (expected) {
        try {
          await refuseMovedColumn(tx, repositoryId, expected);
        } catch (err) {
          if (err instanceof ProjectStateMovedError) return;
          throw err;
        }
      }
      await tx
        .update(schema.repositories)
        .set({ renderContext: null })
        .where(eq(schema.repositories.id, repositoryId));
      // The column was this install's side of each pending key; the next sync rebuilds it from the rows.
      if (attempted) {
        await recordLocalSide(tx, repositoryId, attempted);
      }
    });
    return true;
  } catch {
    return false;
  }
}

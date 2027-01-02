import {
  readStepRole,
  safeParseStepOutput,
  type LegacyStepRoleId as StepRoleId,
  type RoleBinding,
} from '@haive/shared/step-outputs';
import { loadRoleTaskPin } from '../../role-task-pin.js';
import path from 'node:path';
import { inventoryDirsFromCatalog } from '@haive/shared/stats-server';
import { readdirNoFollow } from '@haive/shared/fs-safe';
import { workspaceAnchor } from '../../../repo/worktree-paths.js';
import type { StepContext } from '../../step-definition.js';
import { and, desc, eq, isNull, lte } from 'drizzle-orm';
import { schema, type Database, type DbTx } from '@haive/database';
import {
  AGENT_DIRECTORIES,
  CLI_PROVIDER_CATALOG,
  type CliProviderMetadata,
  type CliProviderName,
} from '@haive/shared';
import {
  namesGitData,
  isProjectStateJournalPath,
  readRenderContextColumn,
  renderContextColumnSchema,
  recordedCliTargets,
  recoverCliMembership,
  skillTargetDirs,
} from '@haive/shared/project-state';

/** When the run that produced this step's agent output started.
 *
 *  The cutoff for judging a staged body stale. Keyed on the INVOCATION rather than the step:
 *  a step row survives a retry and an orphan re-dispatch, so its own `started_at` would
 *  happily vouch for a body written by an attempt that no longer exists. Falls back to the
 *  newest live invocation on the step for callers that have no id in hand (prepareForm).
 *
 *  Returns undefined rather than a guess when nothing can be resolved — a bypass stub or a
 *  step whose output came from a fan-out has no single run, and inventing a cutoff there
 *  would reject bodies for being written at the wrong time by a clock nobody consulted. */
export async function loadRunStartedAt(
  db: Database,
  taskStepId: string,
  invocationId?: string | null,
): Promise<Date | undefined> {
  if (invocationId) {
    const rows = await db
      .select({ startedAt: schema.cliInvocations.startedAt })
      .from(schema.cliInvocations)
      .where(eq(schema.cliInvocations.id, invocationId))
      .limit(1);
    return rows[0]?.startedAt ?? undefined;
  }
  const rows = await db
    .select({ startedAt: schema.cliInvocations.startedAt })
    .from(schema.cliInvocations)
    .where(
      and(
        eq(schema.cliInvocations.taskStepId, taskStepId),
        isNull(schema.cliInvocations.supersededAt),
      ),
    )
    .orderBy(desc(schema.cliInvocations.startedAt))
    .limit(1);
  return rows[0]?.startedAt ?? undefined;
}

export async function loadCliProviderMetadata(
  db: Database,
  cliProviderId: string | null,
): Promise<CliProviderMetadata | null> {
  if (!cliProviderId) return null;
  const rows = await db
    .select({ name: schema.cliProviders.name })
    .from(schema.cliProviders)
    .where(eq(schema.cliProviders.id, cliProviderId))
    .limit(1);
  const name = rows[0]?.name;
  if (!name) return null;
  return CLI_PROVIDER_CATALOG[name] ?? null;
}

/** Repo-relative skills directories to write to and verify. Recorded repository membership is
 *  authoritative, [] included; missing membership recovers from strict live snapshots before legacy
 *  metadata. Only genuinely unknown membership falls back to ENABLED providers (claude/zai/amp
 *  collapse to .claude/skills; gemini -> .gemini/skills; codex -> .agents/skills).
 *  Returns `fallback` (default []) when no enabled provider declares a skills dir.
 *  Bundle-expansion callers take the empty default so expansion no-ops rather than
 *  writing to a dir no CLI asked for; the write/verify steps (09_5/09_6) pass
 *  ['.claude/skills'] so they always have somewhere to target. */
export async function resolveSkillTargetDirs(
  db: Database | DbTx,
  userId: string,
  fallback: string[] = [],
  repositoryId?: string | null,
): Promise<string[]> {
  if (repositoryId) {
    const [repo] = await db
      .select({ renderContext: schema.repositories.renderContext })
      .from(schema.repositories)
      .where(eq(schema.repositories.id, repositoryId))
      .limit(1);
    const read = readRenderContextColumn(repo?.renderContext);
    if (read.kind === 'column' && read.column.cliTargets !== undefined)
      return skillTargetDirs(read.column.cliTargets);
    // A foreground write can leave a NULL/legacy column while live snapshots still record the
    // repository set. Use the same strict newest-recorded membership recovery as the planner.
    const snapshots = await db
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
      );
    const recovered = recoverCliMembership(snapshots);
    const cli =
      recovered?.cliTargets ??
      (read.kind === 'column' ? recordedCliTargets(read.column) : undefined);
    if (cli !== undefined) return skillTargetDirs(cli);
  }
  const rows = await db.query.cliProviders.findMany({
    where: eq(schema.cliProviders.userId, userId),
    columns: { name: true, enabled: true },
  });
  return skillTargetDirs(
    rows.filter((row) => row.enabled).map((row) => row.name as CliProviderName),
    fallback,
  );
}

export async function resolveTaskSkillTargetDirs(
  ctx: { db: Database; userId: string; taskId: string },
  fallback: string[] = [],
): Promise<string[]> {
  const [task] = await ctx.db
    .select({ repositoryId: schema.tasks.repositoryId, type: schema.tasks.type })
    .from(schema.tasks)
    .where(eq(schema.tasks.id, ctx.taskId))
    .limit(1);
  if (task?.type === 'onboarding') {
    const [generated] = await ctx.db
      .select({ detected: schema.taskSteps.detectOutput })
      .from(schema.taskSteps)
      .where(
        and(
          eq(schema.taskSteps.taskId, ctx.taskId),
          eq(schema.taskSteps.stepId, '07-generate-files'),
        ),
      )
      .orderBy(desc(schema.taskSteps.round))
      .limit(1);
    const names = renderContextColumnSchema.shape.cliTargets.safeParse(
      (generated?.detected as { cliTargets?: unknown } | null)?.cliTargets,
    );
    if (names.success && names.data !== undefined) return skillTargetDirs(names.data);
  }
  return resolveSkillTargetDirs(ctx.db, ctx.userId, fallback, task?.repositoryId);
}

/** Stored targets must name an exact native agent destination from the provider catalog. */
export function isAgentTargetDir(dir: string): boolean {
  return !namesGitData(dir) && AGENT_DIRECTORIES.includes(dir);
}

/** The reset and these writers share the catalog's exact directory inventory. */
export function isSkillTargetDir(dir: string): boolean {
  return (
    !namesGitData(dir) &&
    inventoryDirsFromCatalog().some((entry) => entry.kind === 'skill' && entry.dir === dir)
  );
}

/** A stored ID names one directory, never a path or git data. Do not normalize it:
 *  repair and sync must leave the original directory alone when its ID is refused. */
export function isSkillPathId(id: string): boolean {
  return id.length > 0 && id !== '.' && id !== '..' && !/[\\/\0]/.test(id) && !namesGitData(id);
}

/** Stored destinations are untrusted. An absent field gets its caller's legacy default;
 *  an explicit list only loses invalid entries and never acquires a fallback. */
export function filterCatalogSkillDirs(
  dirs: readonly string[],
  logger?: StepContext['logger'],
): string[] {
  const warned = new Set<string>();
  return dirs.filter((dir) => {
    if (isSkillTargetDir(dir)) return true;
    if (warned.has(dir)) return false;
    warned.add(dir);
    logger?.warn({ dir }, 'did not use a skills directory: not a catalog skills destination');
    return false;
  });
}

export function withoutUnsafeSkillIds(
  ids: readonly string[],
  logger?: StepContext['logger'],
): string[] {
  const warned = new Set<string>();
  return ids.filter((skillId) => {
    if (isSkillPathId(skillId)) return true;
    if (warned.has(skillId)) return false;
    warned.add(skillId);
    logger?.warn({ skillId }, 'did not use a skill ID: not a single non-git-data path segment');
    return false;
  });
}

/** A visible caveat alongside the existing mining/coverage note, including all-refused runs.
 *  Counts keep untrusted stored names out of the Markdown banner; logs retain the names. */
export function skillTargetRefusalNote(
  dirs: readonly string[],
  ids: readonly string[] = [],
): string | undefined {
  const droppedDirs = new Set(dirs.filter((dir) => !isSkillTargetDir(dir))).size;
  const droppedIds = new Set(ids.filter((id) => !isSkillPathId(id))).size;
  if (droppedDirs === 0 && droppedIds === 0) return undefined;
  return (
    `Skipped ${droppedDirs} invalid stored skill destination(s) and ${droppedIds} invalid stored skill ID(s). ` +
    (dirs.length > 0 && dirs.every((dir) => !isSkillTargetDir(dir))
      ? 'No skill operations were applied because every stored destination was refused.'
      : 'Operations at those targets were left unapplied.')
  );
}

/** Read the newest physical row (optionally at or below maxRound).
 * String selectors stay physical; role selectors resolve the immutable task pin.
 * No producer or no row returns null for every selector, including contracted roles.
 * A contracted row that is not done retains its identity/status but reads as absent output;
 * only a done contracted row reports outputCompatible, false for non-conforming output.
 * Core/uncontracted rows keep their historical tolerant output semantics. */
export async function loadPreviousStepOutput(
  db: Database,
  taskId: string,
  step: string | { role: StepRoleId },
  maxRound?: number,
): Promise<{
  id: string | null;
  stepId: string;
  status: string | null;
  round: number | null;
  detect: unknown;
  output: unknown;
  iterations: unknown[];
  roleBinding?: RoleBinding;
  outputCompatible?: boolean;
} | null> {
  const binding =
    typeof step === 'string'
      ? undefined
      : readStepRole(await loadRoleTaskPin(db, taskId), step.role, (b) => b);
  const stepId = typeof step === 'string' ? step : binding?.stepId;
  if (!stepId) return null;
  const rows = await db
    .select()
    .from(schema.taskSteps)
    .where(
      and(
        eq(schema.taskSteps.taskId, taskId),
        eq(schema.taskSteps.stepId, stepId),
        maxRound === undefined ? undefined : lte(schema.taskSteps.round, maxRound),
      ),
    )
    // Latest round wins: during forward execution the current round is the highest
    // that exists, so this returns the current round's row for repeating steps and
    // round 0 for steps that never recur. (Fix-loop rounds.)
    .orderBy(desc(schema.taskSteps.round))
    .limit(1);
  const row = rows[0];
  if (!row) return null;
  return {
    id: row.id,
    stepId: row.stepId,
    status: row.status,
    round: row.round,
    ...(binding
      ? {
          roleBinding: binding,
          ...(binding.outputContract && row.status === 'done'
            ? { outputCompatible: safeParseStepOutput(binding.outputContract, row.output).success }
            : {}),
        }
      : {}),
    detect: row.detectOutput,
    output: binding?.outputContract && row.status !== 'done' ? null : row.output,
    iterations: (row.iterations ?? []) as unknown[],
  };
}

/** Which value wins for one confirmable project field.
 *
 *  Only a non-empty confirmed value wins: the form submits every field, so an untouched
 *  one arrives as '' and must not erase what the scan found. */
function pickConfirmed(
  confirmed: Record<string, unknown> | undefined,
  detected: Record<string, unknown> | undefined,
  key: string,
): string | null {
  const c = confirmed?.[key];
  if (typeof c === 'string' && c.trim().length > 0) return c;
  const d = detected?.[key];
  return typeof d === 'string' && d.length > 0 ? d : null;
}

/** The precedence rule, separated from the two DB reads so it can be tested without
 *  standing up a query builder. */
export function mergeConfirmedProject(
  detectedProject: Record<string, unknown> | undefined,
  confirmedValues: Record<string, unknown> | undefined,
): { framework: string | null; primaryLanguage: string | null } {
  return {
    framework: pickConfirmed(confirmedValues, detectedProject, 'framework'),
    primaryLanguage: pickConfirmed(confirmedValues, detectedProject, 'primaryLanguage'),
  };
}

/** What this run is actually working with: 01-env-detect's scan, overlaid with the
 *  values the user confirmed at 02.
 *
 *  Reading the detect payload alone makes a correction at that gate do nothing, which is
 *  the opposite of what a confirmation step is for. It also split the run in two:
 *  `07-generate-files` already overlays the confirmed values (`extractProjectInfo`), so a
 *  corrected framework decided WHICH agent templates got written while the raw one still
 *  decided which agents were offered (06_5), what the scope pickers excluded (06_7, 09_7)
 *  and how the global KB was scoped. One answer per run. */
export async function resolveConfirmedProject(
  db: Database,
  taskId: string,
): Promise<{ framework: string | null; primaryLanguage: string | null }> {
  const [envPrev, confirmPrev] = await Promise.all([
    loadPreviousStepOutput(db, taskId, '01-env-detect'),
    loadPreviousStepOutput(db, taskId, '02-detection-confirmation'),
  ]);
  return mergeConfirmedProject(
    (envPrev?.detect as { data?: { project?: Record<string, unknown> } } | null)?.data?.project,
    (confirmPrev?.output as { values?: Record<string, unknown> } | null)?.values,
  );
}

/** Link-refusing readers for repository paths, under the names 03 and the workflow persona loader
 *  import from here. Null when absent or reached through a link; the implementation and the rule
 *  live in `@haive/shared/fs-safe`. */
export {
  readdirNoFollow,
  readTextNoFollow as readRegularFileNoFollow,
} from '@haive/shared/fs-safe';

export async function countFilesMatching(
  root: string,
  predicate: (relPath: string, isDir: boolean) => boolean,
  maxDepth = 3,
): Promise<number> {
  let total = 0;
  await walk(workspaceAnchor(root), '', 0, maxDepth, (rel, isDir) => {
    if (predicate(rel, isDir)) total += 1;
  });
  return total;
}

/** `prune` skips a directory's SUBTREE; `predicate` only decides what lands in the result.
 *  A caller that filters ignored directories out of its results still pays to enumerate them —
 *  `.venv`, `target`, `Pods` and the rest are walked in full and then discarded — so a caller
 *  that knows a directory is uninteresting should prune it as well as filter it. Results are
 *  unchanged either way; only the walking is skipped. Callers that cannot use a partial listing
 *  can supply a stricter no-follow reader for every level of the walk. */
export async function listFilesMatching(
  root: string,
  predicate: (relPath: string, isDir: boolean) => boolean,
  maxDepth = 3,
  prune?: (name: string, relPath: string) => boolean,
  readDir = readdirNoFollow,
): Promise<string[]> {
  const out: string[] = [];
  await walk(
    workspaceAnchor(root),
    '',
    0,
    maxDepth,
    (rel, isDir) => {
      if (predicate(rel, isDir)) out.push(rel);
    },
    prune,
    readDir,
  );
  return out;
}

type Visitor = (relPath: string, isDir: boolean) => void;

async function walk(
  wa: { anchor: string; prefix: string },
  rel: string,
  depth: number,
  maxDepth: number,
  visit: Visitor,
  prune?: (name: string, relPath: string) => boolean,
  readDir = readdirNoFollow,
): Promise<void> {
  if (depth > maxDepth) return;
  // No-follow, because this is the enumerator behind every `listFilesMatching` /
  // `countFilesMatching` caller: the file tree in an onboarding prompt, the KB scan, the RAG
  // candidate set. A linked directory here would enumerate — and hand downstream readers — a tree
  // that is not this repository's. A `Dirent` answers the kind without following anything, so a
  // link is neither visited as a file nor descended as a directory.
  const entries = await readDir(wa.anchor, `${wa.prefix}${rel.split(path.sep).join('/')}`);
  if (entries === null) return;
  for (const entry of entries) {
    const childRel = rel ? path.join(rel, entry.name) : entry.name;
    if (isProjectStateJournalPath(childRel)) continue;
    if (entry.isDirectory()) {
      visit(childRel, true);
      if (entry.name === 'node_modules' || entry.name === '.git' || entry.name === 'vendor') {
        continue;
      }
      // The directory itself was still visited above, so a caller counting or listing
      // directories sees it; only its contents are skipped.
      if (prune?.(entry.name, childRel)) continue;
      await walk(wa, childRel, depth + 1, maxDepth, visit, prune, readDir);
    } else if (entry.isFile()) {
      visit(childRel, false);
    }
  }
}

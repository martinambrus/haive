import { ToolOutputError } from '../../../tool-output-error.js';
import { kbFilesPrompt } from '../onboarding/_kb-prompt.js';
import {
  fencedAgentBlock,
  isSingleLine,
  REPO_IS_DATA_AUTHORING_LINES,
  UNTRUSTED_FENCE_LEGEND,
  safeTitle,
} from '../_untrusted-repo.js';
import path from 'node:path';
import { lstatNoFollow, readTextNoFollow } from '@haive/shared/fs-safe';
import { RULES_FILE_READ_CAP } from '@haive/shared/rules-files';
import { workspaceAnchor } from '../../../repo/worktree-paths.js';
import type { DetectResult, SkillEntry } from '@haive/shared';
import { mapWithConcurrency, normalizeContent, sha256Hex } from '@haive/shared';
import type { AgentMiningDispatch, StepContext, StepDefinition } from '../../step-definition.js';
import { resolveParallelCap } from '../../_parallel-cap.js';
import {
  miningLossNote,
  shouldRetryMiningTerminalFailure,
  type MinedAgentOutcome,
} from '../../mining-failure.js';
import { safeErrorMessage } from '@haive/shared/logger';
import { resolveGitEnv } from '../../../secrets/user-git-identity.js';
import type { KbFileSummary } from '../onboarding/09-qa.js';
import {
  loadPreviousStepOutput,
  resolveTaskSkillTargetDirs,
  filterCatalogSkillDirs,
  isSkillPathId,
  withoutUnsafeSkillIds,
  skillTargetRefusalNote,
} from '../onboarding/_helpers.js';
import { buildSkillContractBlocks } from '../onboarding/_skill-prompt.js';
import {
  loadMiningScopeExcludeGlobs,
  noSubagentInstructionLines,
  scopeInstructionLines,
} from '../onboarding/_scope.js';
import {
  collectShortFileTree,
  diskIndexHash,
  hasSubSkills,
  listKbFiles,
  parseSkillEntries,
  sanitizeSkillId,
  sanitizeSubSkills,
  skillsReadmeMarkdown,
  skillToMarkdown,
  subSkillToMarkdown,
} from '../onboarding/09_5-skill-generation.js';
import {
  listSkillDirs,
  loadBundleSkillIds,
  readDiskSkillSummaries,
} from '../onboarding/09_6-skill-verification.js';
import {
  codeSpan,
  keptReadmeNote,
  loadHaiveReadmeHashes,
  mayReplaceReadme,
  removeHaiveReadme,
  removeHaiveSkill,
  replaceHaiveReadme,
  replaceHaiveSkill,
  skillHashesFor,
  whyNotWritableByRecords,
} from '../onboarding/_skill-ownership.js';
import { readTextBytesUnder, recordSkillIndexWrite } from '../onboarding/_stage-record.js';
import {
  collectRepairRemovals,
  commitRecorded,
  inHead,
  literal,
  savedSinceCheck,
  type StagePlan,
} from '../onboarding/_stage-paths.js';
import type { SkillSyncOp } from './11-phase-8-learning.js';
import { requireUsableGit } from '../../../repo/git-workspace.js';
import { gitRun } from '../../../repo/git-exec.js';
import { scopedCommitRefusal } from '../../../repo/git-commit.js';

const DEFAULT_PROJECT_SKILLS_DIR = '.claude/skills';
const STEP_ID = '11d-skill-sync';
// One skill's JSON is one bounded generation-worth of output (fits the model ceiling),
// so no shrink is needed — mirrors 09_5b's repair mandate.
const SYNC_MAX_SUB = 8;
const SYNC_BODY_LEN = '100-250';
const DEFAULT_SKILL_SYNC_COMMIT_MESSAGE = 'docs: sync skills from workflow task';
const FALLBACK_GIT_IDENTITY = {
  GIT_AUTHOR_NAME: 'Haive',
  GIT_AUTHOR_EMAIL: 'worker@haive.local',
  GIT_COMMITTER_NAME: 'Haive',
  GIT_COMMITTER_EMAIL: 'worker@haive.local',
};

/** A new/update skill the sync will generate. `kind` is resolved in detect: a
 *  new_feature whose capability collides with an existing skill id becomes an update. */
interface SkillSyncTarget {
  kind: 'new' | 'update';
  /** Final on-disk skill id (sanitized capability for new; the pinned id for update). */
  skillId: string;
  /** new_feature capability name (drives the generation prompt); '' for an update. */
  capability: string;
  rationale: string;
  /** First ~2000 chars of the current SKILL.md for an update; null for a new skill. */
  skillMdExcerpt: string | null;
}

interface SkillSyncDetect {
  /** new/update skills to generate (one agent dispatch each). */
  targets: SkillSyncTarget[];
  /** Skill ids to delete from disk (approved removals). */
  removals: string[];
  /** Every enabled provider's skills dir; each change is mirrored into all of them. */
  skillTargetDirs: string[];
  /** The feature-branch worktree the pipeline operates in (from 01-worktree-setup). */
  worktreePath: string;
  /** Ops dropped because the skill is not only what Haive wrote. Optional: detect payloads are
   *  persisted. */
  notWritten?: { skillId: string; reason: string }[];
  framework: string | null;
  language: string | null;
  kbFiles: KbFileSummary[];
  /** Transient file tree for agent orientation; mirrors 09_5b's __fileTree. */
  __fileTree?: string;
  /** Transient per-task mining deny list; drives the hard-scope prompt section. */
  __scopeExclude?: string[];
}

interface SkillSyncApply {
  /** Skill ids written (new or updated). */
  generated: string[];
  /** Skill ids removed from disk. */
  removed: string[];
  /** Target dirs whose `README.md` index this pass DELETED, because the removals emptied them.
   *  Recorded so the onboarding-artifact reset can retire the earlier claim on that path: left
   *  standing, an index the user later writes there is deleted as old onboarding output.
   *  OPTIONAL: an output persisted before this existed must still be readable. */
  indexRemovedDirs?: string[];
  /** Target dirs whose `README.md` was left because it is not Haive's. */
  keptReadmeDirs?: string[];
  /** Skill ids left as they are because Haive cannot show it wrote them. */
  notWritten?: { skillId: string; reason: string }[];
  /** Skill ids whose agent returned nothing usable — left untouched (an update keeps
   *  the prior skill; a new one is simply not created). */
  skipped: string[];
  committed: boolean;
  commitSha: string | null;
  /** Set when a skill this step set out to write was not written. Lifted verbatim by
   *  computeDegradedNote. Optional: apply outputs are persisted, so a payload written
   *  before the field existed must still render. */
  degradedNote?: string;
}

/** The learning step's persisted skill-sync decisions (11-phase-8-learning output). */
interface LearningSkillSyncOutput {
  skillSync?: { newUpdate?: SkillSyncOp[]; remove?: SkillSyncOp[] } | null;
}

/** Resolve the worktree the learning phase wrote into (mirrors 11-phase-8-learning /
 *  11b-kb-commit): the 01-worktree-setup path, falling back to the repo workspace. */
async function resolveWorktree(ctx: StepContext): Promise<string> {
  const prev = await loadPreviousStepOutput(ctx.db, ctx.taskId, '01-worktree-setup');
  const out = prev?.output as { worktreePath?: string } | null;
  return out?.worktreePath ?? ctx.workspacePath;
}

async function loadLearningSkillSync(
  ctx: StepContext,
): Promise<{ newUpdate: SkillSyncOp[]; remove: SkillSyncOp[] }> {
  const learning = await loadPreviousStepOutput(ctx.db, ctx.taskId, '11-phase-8-learning');
  const ss = (learning?.output as LearningSkillSyncOutput | null)?.skillSync;
  return {
    newUpdate: Array.isArray(ss?.newUpdate) ? ss!.newUpdate! : [],
    remove: Array.isArray(ss?.remove) ? ss!.remove! : [],
  };
}

/** Build one skill's generation prompt. Reuses the shared JSON contract blocks so the
 *  emitted shape is identical to onboarding generation; the framing differs by kind —
 *  an update corrects a named existing skill (id pinned, current SKILL.md shown), a new
 *  one is created for a capability the task added. rag_search to aim, grep to confirm,
 *  in-scope only. */
function buildSkillSyncPrompt(opts: {
  target: SkillSyncTarget;
  framework: string | null;
  language: string | null;
  kbFiles: KbFileSummary[];
  fileTree: string;
  scopeExclude: string[];
  skillsDir: string;
}): string {
  const { target } = opts;
  const kbList = kbFilesPrompt(opts.kbFiles, '(no knowledge base files yet)', true);

  const framing =
    target.kind === 'update'
      ? [
          `## Skill to update: \`${target.skillId}\``,
          '',
          `Keep this id EXACTLY — it is the on-disk directory name under \`${opts.skillsDir}/\`. Do NOT rename it`,
          'and do NOT produce a skill for any other capability.',
          '',
          'This task CHANGED the capability this skill documents. What changed:',
          fencedAgentBlock(
            target.rationale || '(the reviewer gave no detail — infer from the code)',
          ),
          '',
          'Keep the parts that are still correct, correct every now-stale statement so nothing contradicts the',
          'current code, and regenerate the sub-skills so the required structure below is fully satisfied.',
          '',
          target.skillMdExcerpt
            ? [
                '## Current SKILL.md (on disk now)',
                '',
                fencedAgentBlock(target.skillMdExcerpt),
                '',
              ].join('\n')
            : '',
        ]
      : [
          `## Skill to create: \`${target.skillId}\``,
          '',
          `Use this id EXACTLY as the on-disk directory name under \`${opts.skillsDir}/\`.`,
          '',
          'This task ADDED a new capability:',
          fencedAgentBlock(
            `Capability: ${target.capability}\nWhat it does: ${target.rationale || '(the reviewer gave no detail — infer from the code)'}`,
          ),
          '',
          'Create a COMPLETE skill grounded in the code that implements this capability.',
          '',
        ];

  return [
    "You are a senior software engineer keeping this project's Claude Code SKILLS in sync with a",
    'change a workflow task just made. Produce ONE skill as JSON.',
    '',
    ...REPO_IS_DATA_AUTHORING_LINES,
    '',
    ...UNTRUSTED_FENCE_LEGEND,
    '',
    ...framing,
    '## Project context',
    '',
    `Framework: ${safeTitle(opts.framework ?? 'unknown')}`,
    `Language: ${safeTitle(opts.language ?? 'unknown')}`,
    '',
    '## Existing knowledge base (consult these for domain understanding)',
    '',
    kbList,
    '',
    '## Repository overview (partial file tree)',
    '',
    fencedAgentBlock(opts.fileTree || '(no file tree available)'),
    '',
    ...scopeInstructionLines(opts.scopeExclude),
    ...noSubagentInstructionLines(),
    '## Your task',
    '',
    'You are producing ONE skill for ONE capability, so you need only the NARROW SLICE of code that',
    'implements it — not a survey of the project. Work in a targeted way:',
    '',
    '1. Use the knowledge base above and the change description to fix the exact terminology and the',
    '   module / service / class / route / hook / field names this capability uses.',
    '2. `rag_search` those terms FIRST. It returns ranked snippets tagged with their SOURCE PATHS, which is what tells you where to aim step 3 — a blind grep for a common term returns the whole tree.',
    opts.scopeExclude.length > 0
      ? '3. GREP the in-scope directories for those terms (never the out-of-scope dirs listed under "Mining scope") to CONFIRM what rag_search pointed at and catch what the index missed. The index is rebuilt after the commit gate, so it does not contain this task\'s own edits — for a file this task changed, the disk is the only truth.'
      : "3. GREP the repository for those terms to CONFIRM what rag_search pointed at and catch what the index missed. The index is rebuilt after the commit gate, so it does not contain this task's own edits — for a file this task changed, the disk is the only truth.",
    '4. Read ONLY the located files and their DIRECT dependencies. Stop as soon as you understand THIS capability — do not open unrelated files or walk the whole tree.',
    '5. Emit the corrected/created skill as JSON (a `skills` array of length 1). Do NOT return an empty array — the skill is required.',
    '',
    ...buildSkillContractBlocks(SYNC_MAX_SUB, SYNC_BODY_LEN),
  ].join('\n');
}

/** Those of `rels` git reports as changed. The commit adds with `-f`, and an ignored file stays out. */
async function reportedChanged(worktree: string, rels: string[]): Promise<string[]> {
  if (rels.length === 0) return [];
  const status = await gitRun(worktree, [
    '--no-optional-locks',
    'status',
    '--porcelain',
    '-z',
    '-uall',
    '--no-renames',
    '--',
    ...literal(rels),
  ]);
  if (status.code !== 0) {
    throw new ToolOutputError(`git status read failed: ${status.stderr || status.stdout}`);
  }
  const reported = new Set(status.stdout.split('\0').map((entry) => entry.slice(3)));
  return rels.filter((rel) => reported.has(rel));
}

/** Commits the files this pass wrote, as it wrote them, and those it took away, through a private
 *  index built from HEAD (`commitRecorded`). A file changed or deleted since, or put back after a
 *  removal, stays out, with the rest of its skill. */
async function commitSkillSync(
  ctx: StepContext,
  worktree: string,
  changes: {
    targetDirs: readonly string[];
    /** Repo-relative path -> the content written there. */
    wrote: ReadonlyMap<string, string>;
    /** The `<dir>/<id>` skill directories this pass rewrote or removed. */
    roots: readonly string[];
    /** The dirs whose README it removed. */
    removedIndexDirs: readonly string[];
  },
): Promise<{ commitSha: string | null; committed: boolean; notes: string[] }> {
  const none = { commitSha: null, committed: false, notes: [] };
  const wa = workspaceAnchor(worktree);
  const linked: string[] = [];
  for (const dir of changes.targetDirs) {
    // A DIRECTORY check, and a link is not one: `git add` on a linked skills dir would stage
    // whatever it points at, or fail, depending on where that lands.
    // A refused probe is not absence and must never fall back to path-based Git.
    const entry = await lstatNoFollow(wa.anchor, `${wa.prefix}${dir}`, { strict: true });
    if (entry && entry.kind !== 'directory') linked.push(`${dir}/`);
  }
  const usable = (rel: string) => !linked.some((dir) => rel.startsWith(dir));
  const head = await gitRun(worktree, ['rev-parse', '-q', '--verify', 'HEAD^{commit}']);
  if (head.code !== 0 && head.code !== 1) {
    throw new ToolOutputError(`git HEAD read failed: ${head.stderr || head.stdout}`);
  }
  const roots = changes.roots.filter((root) => usable(`${root}/`));
  const plan: StagePlan = {
    add: await reportedChanged(worktree, [...changes.wrote.keys()].filter(usable)),
    remove: [],
  };
  if (head.code === 0) {
    await collectRepairRemovals(worktree, new Set(roots), plan, new Set(changes.wrote.keys()), {
      filesystemAnchor: wa.anchor,
      strict: true,
    });
    for (const dir of changes.removedIndexDirs) {
      const rel = `${dir}/README.md`;
      if (usable(rel) && (await inHead(worktree, rel))) plan.remove.push(rel);
    }
  }
  // A skill sync removed has nothing written under it, and should not be there at all.
  const removed = roots.filter(
    (root) => ![...changes.wrote.keys()].some((rel) => rel.startsWith(`${root}/`)),
  );
  // Read from disk, every file written: a new one deleted since has no index entry to tell it by.
  const changedSince = async (): Promise<string[]> => {
    const changed: string[] = [];
    for (const [rel, content] of changes.wrote) {
      if (!usable(rel)) continue;
      const now = await readTextBytesUnder(wa.anchor, `${wa.prefix}${rel}`, RULES_FILE_READ_CAP);
      if (now === null || !now.equals(Buffer.from(content))) changed.push(rel);
    }
    for (const root of removed) {
      const back = await lstatNoFollow(wa.anchor, `${wa.prefix}${root}`, { strict: true });
      if (back !== null) changed.push(`${root}/`);
    }
    return changed;
  };
  const leftOutNotes = (names: readonly string[]) =>
    names.length > 0
      ? [
          `Not committed, as changed since skill sync: ${names.map(codeSpan).join(', ')}. Each such skill is left out whole, a new one with its README too. If the change is yours, commit it yourself.`,
        ]
      : [];
  if (plan.add.length === 0 && plan.remove.length === 0) {
    return { ...none, notes: leftOutNotes(await changedSince()) };
  }
  const refused = await scopedCommitRefusal(worktree);
  if (refused !== null) throw new Error(refused);

  const userEnv = await resolveGitEnv(ctx.db, { userId: ctx.userId, taskId: ctx.taskId });
  const identity = Object.keys(userEnv).length > 0 ? userEnv : FALLBACK_GIT_IDENTITY;
  const checked = new Map(plan.add.map((rel) => [rel, Buffer.from(changes.wrote.get(rel)!)]));
  const leftOut: string[] = [];
  const warnings: string[] = [];
  // A commit that fails is never a commit of nothing.
  const names = await commitRecorded(
    worktree,
    plan,
    DEFAULT_SKILL_SYNC_COMMIT_MESSAGE,
    { ...process.env, ...identity },
    warnings,
    undefined,
    {
      filesystemAnchor: wa.anchor,
      putBack: async (index) => {
        const saved = [
          ...new Set([
            ...(await savedSinceCheck(worktree, plan.add, checked, index)),
            ...(await changedSince()),
          ]),
        ];
        leftOut.push(...saved);
        // Such a skill keeps what HEAD has of it: committed in part it would match neither version.
        const waiting = roots.filter((root) => saved.some((rel) => rel.startsWith(`${root}/`)));
        // A committed index must not link a skill the commit does not hold at all.
        const indexes: string[] = [];
        for (const root of waiting) {
          if (!(await inHead(worktree, `${root}/SKILL.md`))) {
            indexes.push(`${path.posix.dirname(root)}/README.md`);
          }
        }
        const held = [...plan.add, ...plan.remove].filter(
          (rel) => indexes.includes(rel) || waiting.some((root) => rel.startsWith(`${root}/`)),
        );
        return [...saved.filter((rel) => !rel.endsWith('/')), ...held];
      },
    },
  ).catch((err: unknown) => {
    throw new Error(`git commit failed: ${safeErrorMessage(err)}`, { cause: err });
  });
  const notes = [...leftOutNotes(leftOut), ...warnings];
  if (names.length === 0) return { ...none, notes };
  const sha = await gitRun(worktree, ['rev-parse', 'HEAD']);
  return { committed: true, commitSha: sha.code === 0 ? sha.stdout.trim() : null, notes };
}

export const skillSyncStep: StepDefinition<SkillSyncDetect, SkillSyncApply> = {
  metadata: {
    id: STEP_ID,
    workflowType: 'workflow',
    index: 11.4,
    title: 'Skill sync',
    description:
      'Regenerates or updates the project skills the learning phase decided this task built or changed, and deletes skills for removed capabilities the reviewer approved. Reuses the onboarding skill generator; runs unattended (the review already happened in the learning form).',
    requiresCli: true,
    providerSensitive: true,
    // Same corruption risk as 09_5: a weak local model can produce a malformed skill.
    unsafeForLocalModels: true,
    allowSkip: true,
  },

  // Run only when the learning phase persisted approved skill-sync ops.
  async shouldRun(ctx: StepContext): Promise<boolean> {
    const { newUpdate, remove } = await loadLearningSkillSync(ctx);
    return newUpdate.length > 0 || remove.length > 0;
  },

  async detect(ctx: StepContext): Promise<SkillSyncDetect> {
    const { newUpdate, remove } = await loadLearningSkillSync(ctx);
    const worktreePath = await resolveWorktree(ctx);
    const skillTargetDirs = await resolveTaskSkillTargetDirs(ctx, [DEFAULT_PROJECT_SKILLS_DIR]);
    const bundleSkillIds = await loadBundleSkillIds(ctx);
    const cap = await resolveParallelCap();

    // Existing skill ids across every mirror (ground truth) — for new/update collision
    // resolution and to drop an op that names a skill no longer on disk.
    const idsByDir = await mapWithConcurrency(skillTargetDirs, cap, (dir) =>
      listSkillDirs(worktreePath, dir),
    );
    const existingIds = new Set(idsByDir.flat());

    const wa = workspaceAnchor(worktreePath);
    const readExcerpt = async (skillId: string): Promise<string | null> => {
      for (const dir of skillTargetDirs) {
        const parts = dir.split('/').filter((p) => p.length > 0);
        // Capped at the excerpt length rather than read whole and sliced: these bytes go into the
        // sync prompt, from a tree the agents write.
        const text = await readTextNoFollow(
          wa.anchor,
          `${wa.prefix}${[...parts, skillId, 'SKILL.md'].join('/')}`,
          { maxBytes: 2000 },
        );
        if (text !== null) return text;
      }
      return null;
    };

    const notWritten: { skillId: string; reason: string }[] = [];
    const keep = async (skillId: string): Promise<boolean> => {
      if (!isSkillPathId(skillId)) return false;
      const reason = await whyNotWritableByRecords(
        ctx.db,
        ctx.taskId,
        worktreePath,
        skillTargetDirs,
        skillId,
      );
      if (reason !== null) notWritten.push({ skillId, reason });
      return reason !== null;
    };

    const targets: SkillSyncTarget[] = [];
    const seen = new Set<string>();
    for (const op of newUpdate) {
      let skillId: string;
      let kind: 'new' | 'update';
      let capability = '';
      if (op.op === 'feature_update') {
        skillId = (op.skillId ?? '').trim();
        if (!skillId || !existingIds.has(skillId)) continue; // guard: must exist
        kind = 'update';
      } else {
        // new_feature: id from the capability. A collision with an existing skill is an update.
        capability = (op.capability ?? '').trim();
        skillId = sanitizeSkillId(capability) ?? '';
        if (!skillId) continue;
        kind = existingIds.has(skillId) ? 'update' : 'new';
      }
      // Never auto-touch a user-supplied bundle skill, and de-dup ops targeting the same id.
      if (bundleSkillIds.has(skillId) || seen.has(skillId)) continue;
      seen.add(skillId);
      if (await keep(skillId)) continue;
      targets.push({
        kind,
        skillId,
        capability,
        rationale: op.rationale ?? '',
        skillMdExcerpt: kind === 'update' ? await readExcerpt(skillId) : null,
      });
    }

    // Gone from disk but still in HEAD: an earlier attempt removed it and its commit was refused.
    const uncommittedRemoval = async (skillId: string): Promise<boolean> => {
      if (!isSkillPathId(skillId) || !(await requireUsableGit(worktreePath))) return false;
      const paths = skillTargetDirs.map((dir) => `${dir}/${skillId}`);
      const held = await gitRun(worktreePath, ['ls-tree', '--name-only', 'HEAD', '--', ...paths]);
      return held.code === 0 && held.stdout.length > 0;
    };

    const removals: string[] = [];
    for (const op of remove) {
      const skillId = (op.skillId ?? '').trim();
      if (!skillId || bundleSkillIds.has(skillId)) continue;
      if (!existingIds.has(skillId) && !(await uncommittedRemoval(skillId))) continue;
      if (removals.includes(skillId) || seen.has(skillId)) continue;
      if (!(await keep(skillId))) removals.push(skillId);
    }

    // Generation grounding context (same sources as 09_5b.detect).
    const envPrev = await loadPreviousStepOutput(ctx.db, ctx.taskId, '01-env-detect');
    const envData = (envPrev?.detect as DetectResult | null)?.data as
      { project?: { framework?: string; primaryLanguage?: string } } | undefined;
    const framework = envData?.project?.framework ?? null;
    const language = envData?.project?.primaryLanguage ?? null;
    const kbFiles = await listKbFiles(worktreePath);
    const scopeExclude = await loadMiningScopeExcludeGlobs(ctx.db, ctx.taskId);
    const fileTree =
      targets.length > 0 ? await collectShortFileTree(worktreePath, scopeExclude) : '';

    ctx.logger.info(
      { targets: targets.length, removals: removals.length, targetDirs: skillTargetDirs },
      'skill sync detect complete',
    );
    return {
      targets,
      removals,
      ...(notWritten.length > 0 ? { notWritten } : {}),
      skillTargetDirs,
      worktreePath,
      framework,
      language,
      kbFiles,
      __fileTree: fileTree,
      __scopeExclude: scopeExclude,
    };
  },

  // One generation agent per new/update target (parallel, capped by the runner). agentId
  // = skillId so apply maps each result back to its skill. Empty under test bypass or a
  // removals-only run → no dispatch, apply still handles removals + the commit.
  agentMining: {
    requiredCapabilities: ['tool_use', 'file_write'],
    // Writes skill files from what the task already learned; never exercises the app.
    toolProfile: 'rag_only',
    timeoutMs: 60 * 60 * 1000,
    // One agent per skill, so a terminal killed by infrastructure loses that skill for the
    // whole run — the step has no second pass. Same budget and classifier as 08c/08d.
    retry: { maxAttempts: 2, retryOnInvocationFailure: shouldRetryMiningTerminalFailure },
    async selectAgents({ detected }): Promise<AgentMiningDispatch[]> {
      if (process.env.HAIVE_TEST_BYPASS_LLM === '1') return [];
      const det = detected as SkillSyncDetect;
      const primary = filterCatalogSkillDirs(
        det.skillTargetDirs ?? [DEFAULT_PROJECT_SKILLS_DIR],
      )[0];
      if (primary === undefined) return [];
      const fileTree = det.__fileTree ?? '';
      return det.targets
        .filter((entry) => isSkillPathId(entry.skillId) && isSingleLine(entry.skillId))
        .map((target) => ({
          agentId: target.skillId.slice(0, 120),
          agentTitle: target.skillId,
          prompt: buildSkillSyncPrompt({
            target,
            framework: det.framework,
            language: det.language,
            kbFiles: det.kbFiles,
            fileTree,
            scopeExclude: det.__scopeExclude ?? [],
            skillsDir: primary,
          }),
        }));
    },
  },

  async apply(ctx, args): Promise<SkillSyncApply> {
    const detected = args.detected as SkillSyncDetect;
    const worktree = detected.worktreePath;
    const storedDirs = detected.skillTargetDirs ?? [DEFAULT_PROJECT_SKILLS_DIR];
    const storedIds = [...detected.targets.map((t) => t.skillId), ...detected.removals];
    const targetDirs = filterCatalogSkillDirs(storedDirs, ctx.logger);
    withoutUnsafeSkillIds(storedIds, ctx.logger);
    const refusalNote = skillTargetRefusalNote(storedDirs, storedIds);
    if (targetDirs.length === 0)
      return {
        generated: [],
        removed: [],
        indexRemovedDirs: [],
        skipped: storedDirs.length > 0 ? detected.targets.map((t) => t.skillId) : [],
        ...(refusalNote ? { degradedNote: refusalNote } : {}),
        committed: false,
        commitSha: null,
      };
    const results = args.agentMiningResults ?? [];
    // Before the first write or removal: what each index must hold to have nobody's edit in it.
    const diskIndexes = new Map<string, string | undefined>();
    for (const dir of targetDirs) diskIndexes.set(dir, await diskIndexHash(worktree, dir));

    const generated: string[] = [];
    const notWritten = [...(detected.notWritten ?? [])];
    const skipped: string[] = [];
    // The files this pass wrote, as it wrote them, and the skill dirs it changed: the commit holds
    // these and no other.
    const wrote = new Map<string, string>();
    const roots: string[] = [];
    const savedNotes: string[] = [];
    // Per-target view for the loss note: a target is lost whether its agent DIED or ran and
    // returned nothing usable — both leave the skill unwritten, and `skipped` alone is a
    // list on an output nobody reads back.
    const outcomes: MinedAgentOutcome[] = [];

    for (const target of detected.targets) {
      // The id is a directory name below, removed and rewritten: a stored one may name git data.
      if (!isSkillPathId(target.skillId)) {
        skipped.push(target.skillId);
        outcomes.push({
          agentId: target.skillId,
          agentTitle: null,
          status: 'failed',
          errorMessage: 'its ID is not a single non-git-data path segment',
        });
        continue;
      }
      const res = results.find((r) => r.agentId === target.skillId.slice(0, 120));
      const entries =
        res && res.status === 'done' ? parseSkillEntries(res.output ?? res.rawOutput) : [];
      const match =
        entries.find((e) => sanitizeSkillId(e.id) === target.skillId) ?? entries[0] ?? null;
      // No valid, sub-skill-bearing result → skip (an update keeps the prior skill on disk;
      // a new one is simply not created). We only touch disk once we have a good skill.
      if (!match || !hasSubSkills(match)) {
        skipped.push(target.skillId);
        outcomes.push({
          agentId: target.skillId,
          agentTitle: null,
          status: 'failed',
          errorMessage:
            res?.errorMessage ?? (res ? 'no usable skill in the reply' : 'not dispatched'),
        });
        continue;
      }
      outcomes.push({
        agentId: target.skillId,
        agentTitle: null,
        status: 'done',
        errorMessage: null,
      });
      const entry: SkillEntry = { ...match, id: target.skillId };
      const skillMd = skillToMarkdown(entry);
      const subs = sanitizeSubSkills(entry).map((sub) => ({
        slug: sub.slug,
        content: subSkillToMarkdown(entry.id, sub),
      }));
      // Judged again here, on the trees moved aside: a person may have edited while the agent ran.
      const { written, left } = await replaceHaiveSkill(
        ctx,
        targetDirs,
        await skillHashesFor(ctx.db, ctx.taskId, worktree, targetDirs, entry.id),
        { id: entry.id, description: entry.description, skillMd, subs },
        { root: worktree, writer: 'skill sync', needsRecord: false, recordWrites: false },
      );
      if (left !== null && written.length === 0) {
        notWritten.push({ skillId: entry.id, reason: left });
        continue;
      }
      if (left !== null) savedNotes.push(`${codeSpan(entry.id)}: ${left}.`);
      for (const dir of written) {
        const root = `${dir}/${entry.id}`;
        roots.push(root);
        wrote.set(`${root}/SKILL.md`, skillMd);
        for (const sub of subs) wrote.set(`${root}/sub-skills/${sub.slug}.md`, sub.content);
      }
      generated.push(target.skillId);
    }

    const removed: string[] = [];
    for (const skillId of detected.removals) {
      // Same reason as the targets above: the id is removed recursively as a directory name.
      if (!isSkillPathId(skillId)) {
        continue;
      }
      const { removed: taken, left } = await removeHaiveSkill(
        ctx,
        targetDirs,
        await skillHashesFor(ctx.db, ctx.taskId, worktree, targetDirs, skillId),
        skillId,
        { root: worktree, writer: 'skill sync', needsRecord: false },
      );
      if (left !== null && taken.length === 0) {
        notWritten.push({ skillId, reason: left });
        continue;
      }
      if (left !== null) savedNotes.push(`${codeSpan(skillId)}: ${left}.`);
      roots.push(...taken.map((dir) => `${dir}/${skillId}`));
      removed.push(skillId);
    }

    // Rebuild the README index from the current on-disk set so it reflects adds/removes.
    const indexRemovedDirs: string[] = [];
    const keptReadmeDirs: string[] = [];
    let readmeRecords: ReturnType<typeof loadHaiveReadmeHashes> | undefined;
    const knownReadmes = () => (readmeRecords ??= loadHaiveReadmeHashes(ctx.db, ctx.taskId));
    if (generated.length > 0 || removed.length > 0) {
      for (const dir of targetDirs) {
        const summaries = await readDiskSkillSummaries(worktree, dir);
        const readme = summaries.length === 0 ? null : skillsReadmeMarkdown(summaries, dir);
        const previous = [diskIndexes.get(dir)];
        if (!(await mayReplaceReadme(worktree, dir, readme, knownReadmes, previous))) {
          keptReadmeDirs.push(dir);
          continue;
        }
        if (readme === null) {
          // Judged again on the file removed: one saved since the check stays.
          if (await removeHaiveReadme(worktree, dir, knownReadmes, previous)) {
            indexRemovedDirs.push(dir);
          } else keptReadmeDirs.push(dir);
          continue;
        }
        await recordSkillIndexWrite(ctx, dir, sha256Hex(normalizeContent(readme)));
        // Judged again on the file replaced: one saved since the check stays.
        if (!(await replaceHaiveReadme(worktree, dir, readme, knownReadmes, previous))) {
          keptReadmeDirs.push(dir);
          continue;
        }
        wrote.set(`${dir}/README.md`, readme);
      }
    }

    // Self-commit what this apply wrote or removed onto the feature branch (the learning form already gated
    // this, so no separate confirmation). Mirrors 11b-kb-commit; a separate commit from the
    // KB one keeps 11b's KB-scoped gating untouched.
    const changed = generated.length > 0 || removed.length > 0;
    // Only probed when there is something to commit; throws on a corrupt repo so the
    // generated skills are not silently left uncommitted.
    const commit =
      changed && (await requireUsableGit(worktree))
        ? await commitSkillSync(ctx, worktree, {
            targetDirs,
            wrote,
            roots,
            removedIndexDirs: indexRemovedDirs,
          })
        : { committed: false, commitSha: null, notes: [] };
    const { committed, commitSha } = commit;

    ctx.logger.info(
      { generated: generated.length, removed: removed.length, skipped: skipped.length, committed },
      'skill sync apply complete',
    );
    const keptNote =
      notWritten.length > 0
        ? `Skills left as they are, not written by Haive: ${notWritten
            .map((n) => `${codeSpan(n.skillId)} (${n.reason})`)
            .join('; ')}.`
        : '';
    const degradedNote =
      [
        refusalNote,
        miningLossNote('skill', outcomes),
        keptNote,
        ...savedNotes,
        keptReadmeNote(keptReadmeDirs),
        ...commit.notes,
      ]
        .filter(Boolean)
        .join(' ') || undefined;
    return {
      generated,
      removed,
      indexRemovedDirs,
      ...(keptReadmeDirs.length > 0 ? { keptReadmeDirs } : {}),
      ...(notWritten.length > 0 ? { notWritten } : {}),
      skipped,
      committed,
      commitSha,
      ...(degradedNote ? { degradedNote } : {}),
    };
  },
};

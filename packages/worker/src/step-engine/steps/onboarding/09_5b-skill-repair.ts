import { readTextNoFollow } from '@haive/shared/fs-safe';
import { and, eq } from 'drizzle-orm';
import { schema } from '@haive/database';
import type { DetectResult, SkillEntry } from '@haive/shared';
import { mapWithConcurrency, normalizeContent, sha256Hex } from '@haive/shared';
import type { KbFileSummary } from './09-qa.js';
import type { AgentMiningDispatch, StepContext, StepDefinition } from '../../step-definition.js';
import { resolveParallelCap } from '../../_parallel-cap.js';
import {
  miningLossNote,
  shouldRetryMiningTerminalFailure,
  type MinedAgentOutcome,
} from '../../mining-failure.js';
import {
  loadPreviousStepOutput,
  resolveTaskSkillTargetDirs,
  filterCatalogSkillDirs,
  isSkillPathId,
  withoutUnsafeSkillIds,
  skillTargetRefusalNote,
} from './_helpers.js';
import { loadSkillWrites, recordSkillIndexWrite, writeNoted } from './_stage-record.js';
import {
  codeSpan,
  keptReadmeNote,
  loadHaiveReadmeHashes,
  loadHaiveSkillHashes,
  mayReplaceReadme,
  replaceHaiveSkill,
  whyNotHaives,
} from './_skill-ownership.js';
import { literal, writtenSkillPaths } from './_stage-paths.js';
import { gitGaveNoAnswer, gitRun } from '../../../repo/git-exec.js';
import { gitWorkspaceStatus } from '../../../repo/git-workspace.js';
import { workspaceAnchor } from '../../../repo/worktree-paths.js';
import { buildSkillContractBlocks } from './_skill-prompt.js';
import {
  loadMiningScopeExcludeGlobs,
  noSubagentInstructionLines,
  scopeInstructionLines,
} from './_scope.js';
import {
  collectShortFileTree,
  hasSubSkills,
  listKbFiles,
  loadBundleSkills,
  parseSkillEntries,
  sanitizeSkillId,
  sanitizeSubSkills,
  skillsReadmeMarkdown,
  skillToMarkdown,
  subSkillToMarkdown,
} from './09_5-skill-generation.js';
import {
  checkSkill,
  listSkillDirs,
  loadBundleSkillIds,
  parseSkillMarkdown,
} from './09_6-skill-verification.js';

const DEFAULT_PROJECT_SKILLS_DIR = '.claude/skills';
const STEP_ID = '09_5b-skill-repair';

/** task_event the revise handler appends when a review step routes to an earlier step
 *  (task-queue.ts, the `revise` case). Its payload carries `{ targetStepId, round }` — the
 *  routing decision IS the run signal, so shouldRun matches on it instead of maintaining a
 *  separate requested/consumed marker (which could desync if apply throws). */
const STEP_REVISE_EVENT = 'step.revise';

/** Baseline (shrink level 0) repair size — one 09_5 loop-pass worth of output. A large
 *  domain (many services) can still overflow the model's output ceiling at this size and
 *  truncate mid-JSON, which surfaces as "no sub-skills". So a skill whose verification
 *  signals truncation is repaired SMALLER, and shrinks further each repair round it
 *  survives — mirroring 09_5's truncationRetries — so it converges instead of re-truncating
 *  at the same size forever. */
const REPAIR_MAX_SUB = 8;
const REPAIR_BODY_LEN = '100-250';

/** A truncation-type verification failure: the checkSkill signals that mean the prior
 *  (re)generation was cut off before a complete skill was emitted (its JSON never closed,
 *  so no valid sub-skills survived). */
function isTruncationFailure(issues: string[]): boolean {
  return issues.some((i) => /truncat|no sub-skills/i.test(i));
}

/** Per-skill repair size. A truncation failure starts one shrink level down; every repair
 *  round the skill survives shrinks it further (8 -> 6 -> 4 -> floor 3 sub-skills, shorter
 *  bodies), so a stubborn large skill converges to a small-but-COMPLETE skill. */
function computeRepairSize(
  issues: string[],
  round: number,
): { maxSub: number; bodyLen: string; shrunk: boolean } {
  const shrink = (isTruncationFailure(issues) ? 1 : 0) + Math.max(0, round - 1);
  const maxSub = Math.max(3, REPAIR_MAX_SUB - 2 * shrink);
  const bodyLen = shrink > 0 ? '80-150' : REPAIR_BODY_LEN;
  return { maxSub, bodyLen, shrunk: shrink > 0 };
}

interface FailingSkill {
  skillId: string;
  /** Union of verification issues across every mirror dir the skill failed in. */
  issues: string[];
  /** First ~2000 chars of the current (broken) SKILL.md, or null when it is missing/
   *  unreadable. Handed to the agent so a structural fix can preserve the correct parts. */
  skillMdExcerpt: string | null;
  /** Repair-request size for this skill (computeRepairSize) — shrinks for a truncation
   *  failure and each round the skill survives, so a large skill re-repairs SMALLER. */
  maxSub: number;
  bodyLen: string;
  /** True when maxSub/bodyLen were shrunk below baseline — drives the "emit smaller" note. */
  shrunk: boolean;
  /** Restored from its bundle spec, never by an agent. */
  bundle?: boolean;
}

/** A failing skill that is not, or no longer, only what Haive wrote: left as it is. */
interface NotRepairedSkill {
  skillId: string;
  reason: string;
  issues: string[];
}

interface SkillRepairDetect {
  failingSkills: FailingSkill[];
  /** Optional: detected payloads are persisted. */
  notRepaired?: NotRepairedSkill[];
  /** Every enabled provider's skills dir; a repaired skill is rewritten into ALL of them so
   *  divergent mirrors converge (a skill can fail in one mirror and pass in another). */
  skillTargetDirs: string[];
  framework: string | null;
  language: string | null;
  kbFiles: KbFileSummary[];
  /** Transient file tree for agent orientation; mirrors 09_5's __fileTree. */
  __fileTree?: string;
  /** Transient per-task mining deny list; drives the hard-scope prompt section. */
  __scopeExclude?: string[];
}

interface SkillRepairApply {
  /** Lifted verbatim into the step's "What the agent did" panel by `resolveCuratedSummary`, so
   *  this recap costs no CLI call. */
  summary: string;
  /** Skill ids that produced a valid corrected skill and were rewritten. */
  repaired: string[];
  /** Slugs of the `sub-skills/<slug>.md` files rewritten beside each repaired SKILL.md, by
   *  skill id. Recorded so the onboarding-artifact reset can name them: the repair CLEARS the
   *  skill dir first, so 09_5's slugs for it are stale, and a directory claimed without naming
   *  what is inside reads as wholly Haive's — which would delete a file a person put there.
   *  OPTIONAL: an output persisted before this existed must still be readable. */
  repairedSubSkillSlugs?: Record<string, string[]>;
  /** Failing skill ids whose agent returned nothing usable — left on disk as-is so 09_6
   *  re-surfaces them (the user can repair again, accept, or regenerate). */
  stillFailing: string[];
  /** Total failing skills this pass attempted to repair. */
  attempted: number;
  /** Set when a repair this step attempted did not land. Lifted verbatim by
   *  computeDegradedNote. Optional: apply outputs are persisted. */
  degradedNote?: string;
  /** Failing skills left untouched because Haive cannot show it wrote everything in them. */
  notRepaired?: NotRepairedSkill[];
  /** Target dirs whose `README.md` was left because it is not Haive's. */
  keptReadmeDirs?: string[];
  /* --- Content hashes of what this pass REWROTE, so the onboarding-artifact reset can tell a
   *  repaired file the user has since edited from one still holding what Haive put there, and
   *  move it aside instead of deleting it. These supersede 09_5's hashes for the same skill, the
   *  way `repairedSubSkillSlugs` already supersedes its slugs — the repair CLEARS the skill dir
   *  before rewriting, so 09_5's record for it is stale in both respects.
   *
   *  ONE hash serves every target dir: `skillMd` and the sub-skill bodies are rendered ABOVE the
   *  dir loop and neither renderer takes a directory. The README is keyed BY dir, because it
   *  interpolates its own path and is rebuilt from that dir's own on-disk set.
   *
   *  Declared LAST because the step summariser is handed `JSON.stringify(output).slice(0, 4000)`,
   *  and a hash is noise to a recap where `degradedNote` above it is not. All OPTIONAL — an
   *  output persisted before these existed must still be readable, and the reset then claims by
   *  path alone, exactly as it did before hashes. --- */
  /** Skill id -> hash of its rewritten `SKILL.md`. */
  repairedHashes?: Record<string, string>;
  /** Skill id -> sub-skill slug -> hash of the rewritten `sub-skills/<slug>.md`. */
  repairedSubSkillHashes?: Record<string, Record<string, string>>;
  /** Target dir -> hash of the `README.md` index rebuilt in it. */
  repairedReadmeHashes?: Record<string, string>;
}

/* ------------------------------------------------------------------ */
/* Prompt                                                              */
/* ------------------------------------------------------------------ */

function formatKbList(kbFiles: KbFileSummary[]): string {
  if (kbFiles.length === 0) return '(no knowledge base files yet)';
  return kbFiles
    .map(
      (f) =>
        `- ${f.relPath} — ${f.title}` +
        (f.sectionHeadings.length > 0
          ? `\n    sections: ${f.sectionHeadings.slice(0, 8).join('; ')}`
          : ''),
    )
    .join('\n');
}

/** Build one failing skill's repair prompt. Reuses the shared JSON contract blocks
 *  (buildSkillContractBlocks) so the emitted shape is identical to generation; the framing
 *  differs — the agent is CORRECTING a named, existing skill, not discovering a new one, so
 *  the id is pinned and the empty-array "done" escape is explicitly forbidden. */
function buildSkillRepairPrompt(opts: {
  skillId: string;
  issues: string[];
  skillMdExcerpt: string | null;
  framework: string | null;
  language: string | null;
  kbFiles: KbFileSummary[];
  fileTree: string;
  scopeExclude: string[];
  skillsDir: string;
  maxSub: number;
  bodyLen: string;
  shrunk: boolean;
}): string {
  const shrinkNote = opts.shrunk
    ? `## A previous attempt was cut off — produce a SMALLER, COMPLETE skill\n\nThe prior (re)generation of this skill was truncated before it finished (its JSON never closed, so no valid sub-skills survived). This time emit at MOST ${opts.maxSub} sub-skills with ${opts.bodyLen}-line bodies and be concise — a COMPLETE smaller skill is required; another cut-off response fails the same way. Emit ONLY the JSON, with at most a one-sentence preface.\n`
    : '';
  const issuesBlock = opts.issues.map((i) => `- ${i}`).join('\n');
  const existingBlock = opts.skillMdExcerpt
    ? [
        '## Current (broken) SKILL.md',
        '',
        'This is what is on disk now. Keep the parts that are correct, fix every issue above,',
        'and regenerate any missing sub-skills so the required structure below is fully satisfied.',
        '',
        '```markdown',
        opts.skillMdExcerpt,
        '```',
        '',
      ].join('\n')
    : 'The SKILL.md is missing or unreadable — regenerate the whole skill from scratch for this capability.\n';

  return [
    'You are a senior software engineer REPAIRING one existing Claude Code SKILL for this',
    'specific codebase. The skill failed automated verification and must be corrected.',
    '',
    shrinkNote,
    `## Skill to repair: \`${opts.skillId}\``,
    '',
    `Keep this id EXACTLY — it is the on-disk directory name under \`${opts.skillsDir}/\`. Do NOT rename it`,
    'and do NOT produce a skill for any other capability.',
    '',
    '## Verification failures to fix',
    '',
    issuesBlock,
    '',
    existingBlock,
    '## Project context',
    '',
    `Framework: ${opts.framework ?? 'unknown'}`,
    `Language: ${opts.language ?? 'unknown'}`,
    '',
    '## Existing knowledge base (consult these for domain understanding)',
    '',
    formatKbList(opts.kbFiles),
    '',
    '## Repository overview (partial file tree)',
    '',
    '```',
    opts.fileTree || '(no file tree available)',
    '```',
    '',
    ...scopeInstructionLines(opts.scopeExclude),
    ...noSubagentInstructionLines(),
    '## Your task',
    '',
    'Work grep-first — do NOT read whole files up front. The knowledge base above and the',
    `current SKILL.md already describe this capability; use them as your map. Then, ${
      opts.scopeExclude.length > 0 ? 'within the in-scope directories,' : ''
    } confirm`,
    'specifics with TARGETED searches only:',
    `- \`grep\`/\`Glob\` for the exact symbols, routes, or config keys the \`${opts.skillId}\` capability names.`,
    '- Read ONLY the specific lines a grep hit points to (use ranges), never a whole file to "get oriented".',
    'Skip re-reading anything the knowledge base or the broken SKILL.md already states — trust it and',
    'move on. Then emit a corrected, COMPLETE skill as JSON.',
    'You MUST return the corrected skill (a `skills` array of length 1). Do NOT return an empty',
    'array — this is a repair, the skill is required.',
    '',
    ...buildSkillContractBlocks(opts.maxSub, opts.bodyLen),
  ].join('\n');
}

/* ------------------------------------------------------------------ */
/* README rebuild                                                      */
/* ------------------------------------------------------------------ */

/** Read every skill dir under `dir` and return {id, description} for the README index.
 *  `skillsReadmeMarkdown` only renders id + description in the table, so title is passed as
 *  the id (unused). Keeps the index consistent after a repair rewrites descriptions. */
export async function readDiskSkillSummaries(
  repoPath: string,
  dir: string,
): Promise<{ id: string; title: string; description: string }[]> {
  const ids = await listSkillDirs(repoPath, dir);
  const wa = workspaceAnchor(repoPath);
  const parts = dir.split('/').filter((p) => p.length > 0);
  const out: { id: string; title: string; description: string }[] = [];
  for (const id of ids) {
    // One anchored read: null covers absent, unreadable and reached-through-a-link alike, which is
    // what the guard-plus-catch pair it replaces already treated as "skip this skill".
    const text = await readTextNoFollow(
      wa.anchor,
      `${wa.prefix}${[...parts, id, 'SKILL.md'].join('/')}`,
    );
    if (text === null) continue;
    const parsed = parseSkillMarkdown(text);
    out.push({ id, title: id, description: parsed.description ?? id });
  }
  return out;
}

/** The `SKILL.md` paths 12-post-onboarding's commit will hold, by which the index lists skills:
 *  what HEAD tracks and what this task's 09_5 and 09_5b runs wrote. A skill of the person's that is
 *  neither would be linked by the committed index and missing from the commit. Null where the commit
 *  takes the whole tree (no usable repository) or HEAD gave no answer: every skill on disk. */
async function indexableSkillFiles(
  ctx: StepContext,
  dirs: readonly string[],
  repaired: readonly string[],
): Promise<Set<string> | null> {
  if ((await gitWorkspaceStatus(ctx.repoPath)) !== 'ok') return null;
  const roots = literal(dirs.map((dir) => `${dir}/`));
  const tree = await gitRun(ctx.repoPath, [
    'ls-tree',
    '-r',
    '-z',
    '--name-only',
    'HEAD',
    '--',
    ...roots,
  ]);
  if (gitGaveNoAnswer(tree)) return null;
  // A repository with no commit yet tracks nothing.
  const files = new Set(tree.code === 0 ? tree.stdout.split('\0') : []);
  const generated = await loadPreviousStepOutput(ctx.db, ctx.taskId, '09_5-skill-generation');
  for (const rel of writtenSkillPaths(generated?.output, null).files) files.add(rel);
  const recorded = await loadSkillWrites(ctx.db, ctx.taskId).catch((err) => {
    ctx.logger.warn({ err }, 'earlier skill writes could not be read for the index');
    return [];
  });
  for (const { id, dirs: written } of recorded) {
    for (const dir of written) files.add(`${dir}/${id}/SKILL.md`);
  }
  // This run's own, whether or not their record landed.
  for (const dir of dirs) for (const id of repaired) files.add(`${dir}/${id}/SKILL.md`);
  return files;
}

/* ------------------------------------------------------------------ */
/* Step definition                                                     */
/* ------------------------------------------------------------------ */

export const skillRepairStep: StepDefinition<SkillRepairDetect, SkillRepairApply> = {
  metadata: {
    id: STEP_ID,
    workflowType: 'onboarding',
    index: 11.5,
    title: 'Skill repair',
    description:
      'Re-runs only the skills that failed verification and that Haive wrote and nobody edited since: one repair agent per such skill regenerates a corrected SKILL.md and its sub-skills, then hands back to verification — without re-running the full skill-generation step. Other failing skills are listed as not repaired.',
    requiresCli: true,
    providerSensitive: true,
    // Same corruption risk as 09_5: a weak local model can produce a malformed skill.
    unsafeForLocalModels: true,
  },

  // Gate: run ONLY when 09_6 routed here via reviseLoop for THIS round. The revise handler
  // forks a new round (target != source) and appends a `step.revise` event stamped with the
  // target step id + forked round BEFORE enqueuing this step, so matching that event is the
  // signal. On the round-0 forward pass (right after 09_5) no such event exists → skipped, so
  // the step never auto-repairs; the `regenerate` route stamps 09_5's id, never matching here.
  async shouldRun(ctx: StepContext): Promise<boolean> {
    if (ctx.round <= 0) return false;
    const rows = await ctx.db
      .select({ payload: schema.taskEvents.payload })
      .from(schema.taskEvents)
      .where(
        and(
          eq(schema.taskEvents.taskId, ctx.taskId),
          eq(schema.taskEvents.eventType, STEP_REVISE_EVENT),
        ),
      );
    return rows.some((r) => {
      const p = r.payload as { targetStepId?: string; round?: number } | null;
      return p?.targetStepId === STEP_ID && p?.round === ctx.round;
    });
  },

  async detect(ctx: StepContext): Promise<SkillRepairDetect> {
    const skillTargetDirs = await resolveTaskSkillTargetDirs(ctx, [DEFAULT_PROJECT_SKILLS_DIR]);
    const bundleSkillIds = await loadBundleSkillIds(ctx);
    const cap = await resolveParallelCap();

    // Re-scan disk (ground truth) with 09_6's own per-skill checker across every mirror, so
    // the failing set is exactly what verification would compute — independent of any step row.
    const idsByDir = await mapWithConcurrency(skillTargetDirs, cap, (dir) =>
      listSkillDirs(ctx.repoPath, dir),
    );
    const allIds = Array.from(new Set(idsByDir.flat())).sort();
    const pairs: { dir: string; id: string }[] = [];
    for (const dir of skillTargetDirs) {
      for (const id of allIds) pairs.push({ dir, id });
    }
    const checks = await mapWithConcurrency(pairs, cap, ({ dir, id }) =>
      checkSkill(ctx.repoPath, dir, id, bundleSkillIds.has(id)),
    );

    // Aggregate failing checks by skillId, unioning issues across mirror dirs.
    const failingMap = new Map<string, Set<string>>();
    for (const c of checks) {
      if (c.passed) continue;
      const set = failingMap.get(c.skillId) ?? new Set<string>();
      for (const issue of c.issues) set.add(issue);
      failingMap.set(c.skillId, set);
    }

    const failingSkills: FailingSkill[] = [];
    const notRepaired: NotRepairedSkill[] = [];
    const known = failingMap.size > 0 ? await loadHaiveSkillHashes(ctx.db, ctx.taskId) : new Map();
    for (const [skillId, issueSet] of failingMap) {
      const reason = await whyNotHaives(ctx.repoPath, skillTargetDirs, skillId, known);
      if (reason !== null) {
        notRepaired.push({ skillId, reason, issues: Array.from(issueSet) });
        continue;
      }
      let excerpt: string | null = null;
      for (const dir of skillTargetDirs) {
        const parts = dir.split('/').filter((p) => p.length > 0);
        const text = await readTextNoFollow(
          ctx.repoPath,
          [...parts, skillId, 'SKILL.md'].join('/'),
          { maxBytes: 2000 },
        );
        if (text !== null) {
          excerpt = text;
          if (excerpt) break;
        }
      }
      const issues = Array.from(issueSet);
      failingSkills.push({
        skillId,
        issues,
        skillMdExcerpt: excerpt,
        ...computeRepairSize(issues, ctx.round),
        ...(bundleSkillIds.has(skillId) ? { bundle: true } : {}),
      });
    }
    failingSkills.sort((a, b) => a.skillId.localeCompare(b.skillId));
    notRepaired.sort((a, b) => a.skillId.localeCompare(b.skillId));

    // Generation context for grounding (same sources as 09_5.detect). loadPreviousStepOutput
    // returns the latest round, so 01-env-detect (round 0) resolves on this forked round.
    const envPrev = await loadPreviousStepOutput(ctx.db, ctx.taskId, '01-env-detect');
    const envData = (envPrev?.detect as DetectResult | null)?.data as
      { project?: { framework?: string; primaryLanguage?: string } } | undefined;
    const framework = envData?.project?.framework ?? null;
    const language = envData?.project?.primaryLanguage ?? null;
    const kbFiles = await listKbFiles(ctx.repoPath);
    const scopeExclude = await loadMiningScopeExcludeGlobs(ctx.db, ctx.taskId);
    const fileTree =
      failingSkills.length > 0 ? await collectShortFileTree(ctx.repoPath, scopeExclude) : '';

    ctx.logger.info(
      {
        targetDirs: skillTargetDirs,
        failing: failingSkills.length,
        notRepaired: notRepaired.length,
      },
      'skill repair detect complete',
    );
    return {
      failingSkills,
      ...(notRepaired.length > 0 ? { notRepaired } : {}),
      skillTargetDirs,
      framework,
      language,
      kbFiles,
      __fileTree: fileTree,
      __scopeExclude: scopeExclude,
    };
  },

  // One repair agent per failing skill (parallel, capped by the runner). agentId = skillId so
  // apply maps each result straight back to its target dir. Empty on a clean disk or under
  // test bypass → no dispatch, apply no-ops.
  agentMining: {
    requiredCapabilities: ['tool_use', 'file_write'],
    // Repairs skill files in place from their own content; no runtime involved.
    toolProfile: 'rag_only',
    timeoutMs: 60 * 60 * 1000,
    // One agent per failing skill; a terminal killed by infrastructure leaves that skill
    // broken for the rest of onboarding. Same budget and classifier as 08c/08d.
    retry: { maxAttempts: 2, retryOnInvocationFailure: shouldRetryMiningTerminalFailure },
    async selectAgents({ detected }): Promise<AgentMiningDispatch[]> {
      if (process.env.HAIVE_TEST_BYPASS_LLM === '1') return [];
      const det = detected as SkillRepairDetect;
      const primary = filterCatalogSkillDirs(
        det.skillTargetDirs ?? [DEFAULT_PROJECT_SKILLS_DIR],
      )[0];
      if (primary === undefined) return [];
      const fileTree = det.__fileTree ?? '';
      return det.failingSkills
        .filter((entry) => isSkillPathId(entry.skillId) && !entry.bundle)
        .map((f) => ({
          agentId: f.skillId.slice(0, 120),
          agentTitle: f.skillId,
          prompt: buildSkillRepairPrompt({
            skillId: f.skillId,
            issues: f.issues,
            skillMdExcerpt: f.skillMdExcerpt,
            framework: det.framework,
            language: det.language,
            kbFiles: det.kbFiles,
            fileTree,
            scopeExclude: det.__scopeExclude ?? [],
            skillsDir: primary,
            maxSub: f.maxSub,
            bodyLen: f.bodyLen,
            shrunk: f.shrunk,
          }),
        }));
    },
  },

  async apply(ctx, args): Promise<SkillRepairApply> {
    const detected = args.detected as SkillRepairDetect;
    const storedDirs = detected.skillTargetDirs ?? [DEFAULT_PROJECT_SKILLS_DIR];
    const storedIds = detected.failingSkills.map((f) => f.skillId);
    const targetDirs = filterCatalogSkillDirs(storedDirs, ctx.logger);
    withoutUnsafeSkillIds(storedIds, ctx.logger);
    const refusalNote = skillTargetRefusalNote(storedDirs, storedIds);
    if (targetDirs.length === 0)
      return {
        summary:
          storedDirs.length > 0
            ? 'Every stored skill destination was refused; no skills were applied.'
            : 'The repository maintains no skill destinations.',
        repaired: [],
        stillFailing: storedDirs.length > 0 ? storedIds : [],
        attempted: 0,
        ...(refusalNote ? { degradedNote: refusalNote } : {}),
      };
    const results = args.agentMiningResults ?? [];

    const repaired: string[] = [];
    const repairedSubSkillSlugs: Record<string, string[]> = {};
    const repairedHashes: Record<string, string> = {};
    const repairedSubSkillHashes: Record<string, Record<string, string>> = {};
    const repairedReadmeHashes: Record<string, string> = {};
    const stillFailing: string[] = [];
    const refused: NotRepairedSkill[] = [];
    const savedNotes: string[] = [];
    // Per-skill view for the loss note. `stillFailing` is carried to 09_6 for the user to
    // act on, but the step itself still ends green — the note is what says so on the step.
    const outcomes: MinedAgentOutcome[] = [];
    // Read now, not at detect: the bundle may have changed since. The last spec of an id wins,
    // as in 09_5.
    const bundleIds = await loadBundleSkillIds(ctx);
    const bundleSpecs = new Map((await loadBundleSkills(ctx)).map((s) => [s.id, s]));
    const restored: string[] = [];
    const unreadable: string[] = [];

    for (const failing of detected.failingSkills) {
      // The id is a directory name below, removed and rewritten: a stored one may name git data.
      if (!isSkillPathId(failing.skillId)) {
        stillFailing.push(failing.skillId);
        outcomes.push({
          agentId: failing.skillId,
          agentTitle: null,
          status: 'failed',
          errorMessage: 'its ID is not a single non-git-data path segment',
        });
        continue;
      }
      const isBundle = failing.bundle === true || bundleIds.has(failing.skillId);
      let entry: SkillEntry;
      if (isBundle) {
        const spec = bundleSpecs.get(failing.skillId);
        if (!spec) {
          const reason = await whyNotHaives(
            ctx.repoPath,
            targetDirs,
            failing.skillId,
            await loadHaiveSkillHashes(ctx.db, ctx.taskId),
          );
          if (reason !== null) {
            refused.push({ skillId: failing.skillId, reason, issues: failing.issues });
          } else {
            stillFailing.push(failing.skillId);
            unreadable.push(failing.skillId);
          }
          continue;
        }
        entry = spec;
      } else {
        const res = results.find((r) => r.agentId === failing.skillId.slice(0, 120));
        const entries =
          res && res.status === 'done' ? parseSkillEntries(res.output ?? res.rawOutput) : [];
        // Prefer the entry whose id matches; fall back to the single returned skill.
        const match =
          entries.find((e) => sanitizeSkillId(e.id) === failing.skillId) ?? entries[0] ?? null;
        // No valid, sub-skill-bearing repair → leave the broken skill in place for 09_6.
        if (!match || !hasSubSkills(match)) {
          stillFailing.push(failing.skillId);
          outcomes.push({
            agentId: failing.skillId,
            agentTitle: null,
            status: 'failed',
            errorMessage:
              res?.errorMessage ?? (res ? 'no usable repair in the reply' : 'not dispatched'),
          });
          continue;
        }
        outcomes.push({
          agentId: failing.skillId,
          agentTitle: null,
          status: 'done',
          errorMessage: null,
        });
        // Force the id to the on-disk dir name so a stray agent rename can't misplace the write.
        entry = { ...match, id: failing.skillId };
      }
      const skillMd = skillToMarkdown(entry);
      const subs = sanitizeSubSkills(entry);
      // Rendered ONCE, above the dir loop, in the same shape 09_5 uses. It used to be built
      // inline per directory, which threw the bytes away and left nothing to hash. Rendering it
      // here is byte-identical because `subSkillToMarkdown` takes no directory — which is also
      // what lets one hash stand for every mirror.
      const renderedSubs = subs.map((sub) => ({
        slug: sub.slug,
        content: subSkillToMarkdown(entry.id, sub),
      }));

      const skillHash = sha256Hex(normalizeContent(skillMd));
      const subHashes = Object.fromEntries(
        renderedSubs.map((rs) => [rs.slug, sha256Hex(normalizeContent(rs.content))]),
      );
      // Asked again here, with fresh records: a person may have edited while the agent ran.
      const { written, left } = await replaceHaiveSkill(
        ctx,
        targetDirs,
        await loadHaiveSkillHashes(ctx.db, ctx.taskId),
        { id: failing.skillId, description: entry.description, skillMd, subs: renderedSubs },
      );
      if (left !== null && written.length === 0) {
        refused.push({ skillId: failing.skillId, reason: left, issues: failing.issues });
        continue;
      }
      // A save that landed while the new trees went in: repaired elsewhere, so only a caveat.
      if (left !== null) savedNotes.push(`${codeSpan(failing.skillId)}: ${left}.`);
      repaired.push(failing.skillId);
      if (isBundle) restored.push(failing.skillId);
      repairedSubSkillSlugs[failing.skillId] = renderedSubs.map((rs) => rs.slug);
      repairedHashes[failing.skillId] = skillHash;
      if (renderedSubs.length > 0) repairedSubSkillHashes[failing.skillId] = subHashes;
    }

    // Rebuild the README index from the current on-disk set so descriptions stay in sync.
    const keptReadmeDirs: string[] = [];
    if (repaired.length > 0) {
      const indexable = await indexableSkillFiles(ctx, targetDirs, repaired);
      for (const dir of targetDirs) {
        const summaries = (await readDiskSkillSummaries(ctx.repoPath, dir)).filter(
          (s) =>
            indexable === null ||
            indexable.has(`${dir}/${s.id}/SKILL.md`) ||
            // A submodule: HEAD tracks the skill's directory itself.
            indexable.has(`${dir}/${s.id}`),
        );
        if (summaries.length === 0) continue;
        const parts = dir.split('/').filter((p) => p.length > 0);
        // Bound rather than passed inline, so the bytes that go to disk are the bytes hashed.
        // Per dir on BOTH counts: the render interpolates the directory, and `summaries` is
        // re-read from that directory's own tree.
        const readme = skillsReadmeMarkdown(summaries, dir);
        const mayWrite = await mayReplaceReadme(ctx.repoPath, dir, readme, () =>
          loadHaiveReadmeHashes(ctx.db, ctx.taskId),
        );
        if (!mayWrite) {
          keptReadmeDirs.push(dir);
          continue;
        }
        const readmeHash = sha256Hex(normalizeContent(readme));
        await recordSkillIndexWrite(ctx, dir, readmeHash);
        await writeNoted(ctx, [...parts, 'README.md'].join('/'), readme, '09_5b');
        repairedReadmeHashes[dir] = readmeHash;
      }
    }

    ctx.logger.info(
      {
        attempted: detected.failingSkills.length,
        repaired: repaired.length,
        stillFailing: stillFailing.length,
        refused: refused.length,
      },
      'skill repair apply complete',
    );
    const detectedNotRepaired = detected.notRepaired ?? [];
    const notRepaired = [...detectedNotRepaired, ...refused];
    const notRepairedNote =
      notRepaired.length > 0
        ? `Not written by Haive: not repaired: ${notRepaired
            .map((n) => `${codeSpan(n.skillId)} (${n.reason})`)
            .join('; ')}`
        : '';
    const degradedNote =
      [
        refusalNote,
        miningLossNote('skill repair', outcomes),
        notRepairedNote,
        ...savedNotes,
        unreadable.length > 0
          ? `Not restored: ${unreadable
              .map((id) => `${codeSpan(id)} (its bundle source cannot be read)`)
              .join('; ')}.`
          : '',
        keptReadmeNote(keptReadmeDirs),
      ]
        .filter(Boolean)
        .join(' ') || undefined;
    // Lifted verbatim into the step's "What the agent did" panel by `resolveCuratedSummary`, so
    // this recap costs no CLI call. `degradedNote` is a separate column written beside it on the
    // same finalize, so the caveat is deliberately not repeated here — what this says is what the
    // pass DID, and a repair that landed nothing is a sentence worth reading on its own.
    const attempted = detected.failingSkills.length;
    const summary =
      `Repaired ${repaired.length} of ${attempted + detectedNotRepaired.length} failing skill(s).` +
      (notRepaired.length > 0 ? ` ${notRepaired.length} not written by Haive: not repaired.` : '') +
      (restored.length > 0 ? ` ${restored.length} restored from their bundle source.` : '') +
      (stillFailing.length > 0
        ? ` ${stillFailing.length} still need attention and are left on disk as they were.`
        : '');

    return {
      summary,
      repaired,
      repairedSubSkillSlugs,
      stillFailing,
      attempted,
      ...(degradedNote ? { degradedNote } : {}),
      ...(notRepaired.length > 0 ? { notRepaired } : {}),
      ...(keptReadmeDirs.length > 0 ? { keptReadmeDirs } : {}),
      // After `degradedNote`, so the summariser's 4000-char slice cuts the hashes and keeps the
      // note a person actually reads.
      ...(Object.keys(repairedHashes).length > 0 ? { repairedHashes } : {}),
      ...(Object.keys(repairedSubSkillHashes).length > 0 ? { repairedSubSkillHashes } : {}),
      ...(Object.keys(repairedReadmeHashes).length > 0 ? { repairedReadmeHashes } : {}),
    };
  },
};

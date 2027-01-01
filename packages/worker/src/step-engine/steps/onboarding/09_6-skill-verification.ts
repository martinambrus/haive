import {
  ComposedLspProviderDisabledError,
  withComposedLspTransaction,
  writeLockedStepCliChoice,
} from '@haive/shared/composed-lsp-provider-lock';
import {
  RESOURCE_LIMITS,
  lstatNoFollow,
  readdirNoFollow,
  readTextNoFollow,
} from '@haive/shared/fs-safe';
import path from 'node:path';
import { and, eq } from 'drizzle-orm';
import { schema, type Database } from '@haive/database';
import type { FormSchema, InfoSection } from '@haive/shared';
import {
  canUseMuseCode,
  configService,
  mapWithConcurrency,
  orderByDefaultPriority,
} from '@haive/shared';
import {
  ReopenStepFormError,
  type StepContext,
  type StepDefinition,
} from '../../step-definition.js';
import { resolveParallelCap } from '../../_parallel-cap.js';
import { readFrontmatterFields } from '../_yaml-scalar.js';
import { isSkillPathId, loadPreviousStepOutput, resolveTaskSkillTargetDirs } from './_helpers.js';
import { loadSkillWrites } from './_stage-record.js';
import {
  codeSpan,
  isRepairStagingName,
  loadHaiveSkillHashes,
  whyNotHaives,
} from './_skill-ownership.js';
import { workspaceAnchor } from '../../../repo/worktree-paths.js';

/** Fallback skills dir when no enabled CLI declares one — passed explicitly to
 *  resolveTaskSkillTargetDirs so verification always has somewhere to look. */
const DEFAULT_PROJECT_SKILLS_DIR = '.claude/skills';

const VERIFICATION_STEP_ID = '09_6-skill-verification';

/** Generator step this verification re-runs when the user opts to regenerate
 *  broken/deficient skills (reviseLoop target). */
const SKILL_GENERATION_STEP_ID = '09_5-skill-generation';

/** Targeted-repair step this verification routes to when the user opts to repair only the
 *  failing skills (reviseLoop target — cheap alternative to a full 09_5 regeneration). */
const SKILL_REPAIR_STEP_ID = '09_5b-skill-repair';

/** Issue text recorded for a skill whose SKILL.md is valid but has no sub-skill
 *  leaf docs — the disk-side signal of a truncated 09_5 generation. Only added for
 *  NON-bundle skills (a user-supplied bundle skill may legitimately be flat). */
const SUBSKILL_DEFICIENCY_ISSUE = 'no sub-skills (likely truncated generation — re-run 09_5)';

function skillsDirParts(skillsDir: string): string[] {
  return skillsDir.split('/').filter((p) => p.length > 0);
}

function dedupe(ids: string[]): string[] {
  return Array.from(new Set(ids));
}

/** Repo-relative skill ids that came from custom bundles (06_3). They are
 *  user-supplied and may legitimately be flat (no sub-skills), so the sub-skill
 *  deficiency check skips them. Mirrors loadBundleSkills' query in 09_5. */
export async function loadBundleSkillIds(ctx: StepContext): Promise<Set<string>> {
  const out = new Set<string>();
  const taskRow = await ctx.db
    .select({ repositoryId: schema.tasks.repositoryId })
    .from(schema.tasks)
    .where(eq(schema.tasks.id, ctx.taskId))
    .limit(1);
  const repositoryId = taskRow[0]?.repositoryId ?? null;
  if (!repositoryId) return out;
  const items = await ctx.db
    .select({ normalizedSpec: schema.customBundleItems.normalizedSpec })
    .from(schema.customBundleItems)
    .innerJoin(schema.customBundles, eq(schema.customBundleItems.bundleId, schema.customBundles.id))
    .where(
      and(
        eq(schema.customBundles.repositoryId, repositoryId),
        eq(schema.customBundleItems.kind, 'skill'),
      ),
    );
  for (const item of items) {
    const spec = item.normalizedSpec as { id?: unknown } | null;
    if (spec && typeof spec.id === 'string' && spec.id.trim().length > 0) {
      out.add(spec.id.trim());
    }
  }
  return out;
}

export interface SkillCheck {
  skillId: string;
  /** Repo-relative skills dir (mirror) this check ran against. With multiple
   *  enabled CLIs the same skill is checked once per dir, so a mirror that
   *  diverged from the others surfaces as its own failing check. */
  skillsDir: string;
  skillPath: string;
  passed: boolean;
  issues: string[];
  /** Number of *.md files under the skill's sub-skills/ dir. 0 is the truncated-
   *  generation signal (a valid SKILL.md with no leaf docs). */
  subSkillCount: number;
}

export interface SkillVerificationDetect {
  checks: SkillCheck[];
  missingFileIds: string[];
  /** Skills with no directory in any mirror: 09_5b's disk scan cannot discover them.
   *  Optional for detected payloads persisted before this field was added. */
  absentSkillIds?: string[];
  /** Failing skills with a directory that 09_5b will not rewrite, and why. Optional for the
   *  same reason. */
  notHaiveSkills?: { skillId: string; reason: string }[];
  brokenStructureIds: string[];
  /** Skills whose SKILL.md exists and is readable but have zero sub-skill files —
   *  the disk-side signal of a truncated/partial 09_5 generation. */
  deficientSubSkillIds: string[];
  /** Every enabled provider's skills dir. Each skill is verified in ALL of them so
   *  a mirror that 09_5 failed to write (or that diverged) is caught, not just the
   *  active CLI's copy. */
  skillTargetDirs: string[];
  /** The user's enabled CLI providers, for the gate's optional "CLI for the fix"
   *  dropdown ({id, label}). 0–1 providers hides the dropdown (nothing to choose). */
  cliOptions: { id: string; label: string }[];
  /** The task's current/resolved provider (ctx.cliProviderId) — the dropdown's
   *  pre-selected default so leaving it unchanged keeps today's behavior. */
  currentCliId: string | null;
}

export interface SkillVerificationApply {
  checks: SkillCheck[];
  passed: boolean;
  /** The user's gate decision when issues were found: 'accept' ships the skills
   *  as-is, 'repair' re-runs only the failing skills via 09_5b, 'regenerate' re-runs
   *  the full 09_5. All routed via reviseLoop. 'none' when there were no issues and
   *  the form auto-skipped. */
  decision: 'none' | 'accept' | 'repair' | 'regenerate';
}

export interface ParsedSkill {
  name: string | null;
  description: string | null;
  hasTitle: boolean;
  hasOverviewSection: boolean;
}

const FRONTMATTER_RE = /^---\n([\s\S]*?)\n---/;

export function parseSkillMarkdown(text: string): ParsedSkill {
  const fm = text.match(FRONTMATTER_RE);
  let name: string | null = null;
  let description: string | null = null;
  if (fm && fm[1]) {
    const fields = readFrontmatterFields(fm[1]);
    name = fields.name?.trim() || null;
    description = fields.description?.trim() || null;
  }
  return {
    name,
    description,
    hasTitle: /^#\s+\S/m.test(text),
    hasOverviewSection: /^##\s+Overview\b/m.test(text),
  };
}

export async function listSkillDirs(repo: string, skillsDir: string): Promise<string[]> {
  const wa = workspaceAnchor(repo);
  const entries = await readdirNoFollow(
    wa.anchor,
    `${wa.prefix}${skillsDirParts(skillsDir).join('/')}`,
  );
  if (entries === null) return [];
  // A nested repository's own `.git` is no skill, and 09_5b would delete it to repair it.
  return entries
    .filter((e) => e.isDirectory() && isSkillPathId(e.name) && !isRepairStagingName(e.name))
    .map((e) => e.name)
    .sort();
}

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

/** List *.md leaf docs under <skillsDir>/<id>/sub-skills/. Returns [] when the dir
 *  is absent (→ the deficiency signal). Sorted for stable check ordering. */
async function listSubSkillFiles(
  repo: string,
  skillsDir: string,
  skillId: string,
): Promise<string[]> {
  const entries = await readdirNoFollow(
    repo,
    [...skillsDirParts(skillsDir), skillId, 'sub-skills'].join('/'),
  );
  // No try: `readdirNoFollow` already answers null for an absent directory, an unreadable one, or
  // one reached through a link — the three cases this used to catch and flatten to an empty list.
  if (entries === null) return [];
  return entries
    .filter((e) => e.isFile() && e.name.endsWith('.md'))
    .map((e) => e.name)
    .sort();
}

/** Structural validation of a single sub-skill leaf doc against the invariants
 *  09_5's subSkillToMarkdown always emits: frontmatter name+description, an H1
 *  title, a `## Identification` block, and a non-empty body. Catches a present-but-
 *  truncated/empty/corrupt leaf file that listSubSkillFiles' count alone passes.
 *  Returns issue strings prefixed with the filename, empty when valid. */
async function checkSubSkillFile(repo: string, rel: string, fileName: string): Promise<string[]> {
  const text = await readTextNoFollow(repo, rel);
  if (text === null) {
    const name = codeSpan(`sub-skills/${fileName}`);
    return [`${name}: read failed (absent, unreadable, or reached through a link)`];
  }
  return subSkillIssues(text, fileName);
}

/** The issues of a leaf doc's own text. */
function subSkillIssues(text: string, fileName: string): string[] {
  const name = codeSpan(`sub-skills/${fileName}`);
  if (text.trim().length === 0) return [`${name}: empty`];
  const issues: string[] = [];
  const parsed = parseSkillMarkdown(text);
  if (!parsed.name) issues.push(`${name}: frontmatter missing name`);
  if (!parsed.description) issues.push(`${name}: frontmatter missing description`);
  if (!parsed.hasTitle) issues.push(`${name}: missing level-1 title heading`);
  if (!/^##\s+Identification\b/m.test(text)) {
    issues.push(`${name}: missing ## Identification section`);
  }
  // Body floor: everything after the frontmatter (title + Identification + body)
  // must carry real content. A stub/truncated leaf collapses well under this; a
  // real 100-250 line sub-skill is far above it, so no false positives.
  const afterFrontmatter = text.replace(FRONTMATTER_RE, '').trim();
  if (afterFrontmatter.length < 80) {
    issues.push(`${name}: body is empty or truncated`);
  }
  return issues;
}

/** The issues of a SKILL.md's own text. */
function skillMdIssues(text: string): string[] {
  const issues: string[] = [];
  const parsed = parseSkillMarkdown(text);
  if (!parsed.name) issues.push('frontmatter missing name');
  if (!parsed.description) issues.push('frontmatter missing description');
  if (!parsed.hasTitle) issues.push('missing level-1 title heading');
  if (!parsed.hasOverviewSection) issues.push('missing ## Overview section');
  return issues;
}

/** What `checkSkill` would find in a bundle skill holding exactly these bytes. */
export function renderedSkillIssues(
  skillMd: string,
  subSkills: readonly { slug: string; content: string }[],
): string[] {
  return [
    ...skillMdIssues(skillMd),
    ...subSkills.flatMap((s) => subSkillIssues(s.content, `${s.slug}.md`)),
  ];
}

export async function checkSkill(
  repo: string,
  skillsDir: string,
  skillId: string,
  isBundle = false,
): Promise<SkillCheck> {
  const skillRel = [...skillsDirParts(skillsDir), skillId, 'SKILL.md'].join('/');
  // `skillPath` stays in the result, so callers and the UI keep the absolute path they had; the
  // READ goes through the anchored walk.
  const skillPath = path.join(repo, skillRel);
  const text = await readTextNoFollow(repo, skillRel);
  if (text === null) {
    // `'SKILL.md missing'` is a KEY, not prose: detect() partitions its checks on exactly this
    // string (missingSkillIds versus broken), so an absent file has to keep saying it. A file that
    // IS there but could not be read — unreadable, or reached through a link — is a different
    // verdict and says so, which also keeps it out of the "regenerate this skill" bucket.
    const present = (await lstatNoFollow(repo, skillRel, { rethrow: RESOURCE_LIMITS })) !== null;
    return {
      skillId,
      skillsDir,
      skillPath,
      passed: false,
      issues: [present ? 'SKILL.md unreadable, or reached through a link' : 'SKILL.md missing'],
      subSkillCount: 0,
    };
  }
  if (text.trim().length === 0) {
    return {
      skillId,
      skillsDir,
      skillPath,
      passed: false,
      issues: ['SKILL.md empty'],
      subSkillCount: 0,
    };
  }
  const issues = skillMdIssues(text);

  const subSkillFiles = await listSubSkillFiles(repo, skillsDir, skillId);
  const subSkillCount = subSkillFiles.length;
  // Bundle skills are user-supplied and may legitimately be flat — only flag a
  // missing sub-skills set for skills 09_5 was meant to generate.
  if (subSkillCount === 0 && !isBundle) {
    issues.push(SUBSKILL_DEFICIENCY_ISSUE);
  }
  // Validate the leaf docs themselves. Sequential (a skill carries 3-8 sub-skills,
  // trivial I/O) so we don't nest a concurrency fan-out inside detect's per-skill one.
  for (const name of subSkillFiles) {
    const subRel = [...skillsDirParts(skillsDir), skillId, 'sub-skills', name].join('/');
    issues.push(...(await checkSubSkillFile(repo, subRel, name)));
  }

  return {
    skillId,
    skillsDir,
    skillPath,
    passed: issues.length === 0,
    issues,
    subSkillCount,
  };
}

/** Provider the fix should run on, or null when there is no fix to run. Pure so the
 *  gate → target-step routing is unit-tested without a DB. A repair/regenerate records the
 *  provider the form showed, the default included, since the target step would otherwise
 *  resolve its own (a CLIs-tab pick or a saved preference) and run on something else. */
export interface GateCliChoice {
  targetStepId: string;
  cliProviderId: string;
}

export function resolveGateCliChoice(args: {
  decision: SkillVerificationApply['decision'];
  repairCli: string | undefined;
  enabledIds: string[];
}): GateCliChoice | null {
  const { decision, repairCli, enabledIds } = args;
  if (decision !== 'repair' && decision !== 'regenerate') return null;
  if (!repairCli) return null;
  if (!enabledIds.includes(repairCli)) return null;
  return {
    targetStepId: decision === 'repair' ? SKILL_REPAIR_STEP_ID : SKILL_GENERATION_STEP_ID,
    cliProviderId: repairCli,
  };
}

/** When the last Regenerate chosen at this step ended, or undefined for a task with none. */
async function lastRegenerateAt(db: Database, taskId: string): Promise<Date | undefined> {
  const rounds = await db
    .select({ output: schema.taskSteps.output, endedAt: schema.taskSteps.endedAt })
    .from(schema.taskSteps)
    .where(
      and(eq(schema.taskSteps.taskId, taskId), eq(schema.taskSteps.stepId, VERIFICATION_STEP_ID)),
    );
  const at = rounds.flatMap((row) =>
    (row.output as { decision?: unknown } | null)?.decision === 'regenerate' && row.endedAt
      ? [row.endedAt.getTime()]
      : [],
  );
  return at.length > 0 ? new Date(Math.max(...at)) : undefined;
}

export const skillVerificationStep: StepDefinition<
  SkillVerificationDetect,
  SkillVerificationApply
> = {
  metadata: {
    id: VERIFICATION_STEP_ID,
    workflowType: 'onboarding',
    index: 12,
    title: 'Skill verification',
    description:
      'Walks every enabled CLI’s project skills directory, verifies each SKILL.md and its sub-skill leaf docs have the expected frontmatter and structure, and offers to re-run skill generation when any skill is missing, broken, or under-generated.',
    requiresCli: true,
    providerSensitive: true,
  },

  async detect(ctx: StepContext): Promise<SkillVerificationDetect> {
    const skillTargetDirs = await resolveTaskSkillTargetDirs(ctx, [DEFAULT_PROJECT_SKILLS_DIR]);
    const bundleSkillIds = await loadBundleSkillIds(ctx);
    const generated = await loadPreviousStepOutput(ctx.db, ctx.taskId, SKILL_GENERATION_STEP_ID);
    const written = (generated?.output as { written?: { id: string }[] } | null)?.written;
    const generatedIds = Array.isArray(written)
      ? written.map((skill) => skill.id).filter(isSkillPathId)
      : [];
    // A Retry nulls that output, so the skills an earlier run wrote are known only by record. A
    // Regenerate replaced the library, so what was written before one is not asked about again.
    const recordedIds = (
      await loadSkillWrites(ctx.db, ctx.taskId, await lastRegenerateAt(ctx.db, ctx.taskId))
    )
      .filter((record) => record.dirs.some((dir) => skillTargetDirs.includes(dir)))
      .map((record) => record.id)
      .filter(isSkillPathId);
    const cap = await resolveParallelCap();

    // Generation's final output is cumulative. Include its IDs, and the recorded ones, even
    // when every mirror has disappeared; discovering only from disk would silently pass an
    // empty library.
    // Disk IDs also retain verification of pre-existing skills and legacy runs with no output.
    const idsByDir = await mapWithConcurrency(skillTargetDirs, cap, (dir) =>
      listSkillDirs(ctx.repoPath, dir),
    );
    const diskIds = new Set(idsByDir.flat());
    const allIds = dedupe([...generatedIds, ...recordedIds, ...diskIds]).sort();
    const absentSkillIds = allIds.filter((id) => !diskIds.has(id));

    const pairs: { dir: string; id: string }[] = [];
    for (const dir of skillTargetDirs) {
      for (const id of allIds) pairs.push({ dir, id });
    }
    const checks = await mapWithConcurrency(pairs, cap, ({ dir, id }) =>
      checkSkill(ctx.repoPath, dir, id, bundleSkillIds.has(id)),
    );

    const missingFileIds = dedupe(
      checks.filter((c) => c.issues.includes('SKILL.md missing')).map((c) => c.skillId),
    );
    const brokenStructureIds = dedupe(
      checks
        .filter((c) => !c.passed && !c.issues.includes('SKILL.md missing'))
        .map((c) => c.skillId),
    );
    // SKILL.md present and readable but no sub-skills on disk — the truncated/partial
    // 09_5 case. Keys on the deficiency issue, which checkSkill only adds for
    // non-bundle skills, so user-supplied flat bundle skills are excluded.
    const deficientSubSkillIds = dedupe(
      checks.filter((c) => c.issues.includes(SUBSKILL_DEFICIENCY_ISSUE)).map((c) => c.skillId),
    );
    const failingIds = dedupe(checks.filter((c) => !c.passed).map((c) => c.skillId)).filter((id) =>
      diskIds.has(id),
    );
    const notHaiveSkills: { skillId: string; reason: string }[] = [];
    if (failingIds.length > 0) {
      const known = await loadHaiveSkillHashes(ctx.db, ctx.taskId);
      for (const skillId of failingIds) {
        const reason = await whyNotHaives(ctx.repoPath, skillTargetDirs, skillId, known);
        if (reason !== null) notHaiveSkills.push({ skillId, reason });
      }
    }
    ctx.logger.info(
      {
        targetDirs: skillTargetDirs,
        total: checks.length,
        passed: checks.filter((c) => c.passed).length,
        missing: missingFileIds.length,
        broken: brokenStructureIds.length,
        deficientSubSkills: deficientSubSkillIds.length,
      },
      'skill verification detect complete',
    );
    // Enabled CLI providers for the gate's optional "CLI for the fix" dropdown. The
    // chosen provider is recorded (in apply) as the target step's choice in this task so the
    // forked repair/regenerate round runs on it. Mirrors 12-post-onboarding's enumeration.
    const providerRows = await ctx.db.query.cliProviders.findMany({
      where: and(eq(schema.cliProviders.userId, ctx.userId), eq(schema.cliProviders.enabled, true)),
      columns: { id: true, name: true, label: true, enabled: true, createdAt: true },
    });
    // Shared priority compares Date milliseconds, including SQL timestamps finer than that.
    const museAllowed =
      providerRows.some((p) => p.name === 'muse-code') &&
      (await canUseMuseCode(ctx.userId, (key) => configService.getFresh(key)));
    const cliOptions = orderByDefaultPriority(
      providerRows.filter((p) => p.name !== 'muse-code' || museAllowed),
    ).map((p) => ({
      id: p.id,
      label: p.label,
    }));

    return {
      checks,
      missingFileIds,
      absentSkillIds,
      ...(notHaiveSkills.length > 0 ? { notHaiveSkills } : {}),
      brokenStructureIds,
      deficientSubSkillIds,
      skillTargetDirs,
      cliOptions,
      currentCliId: ctx.cliProviderId,
    };
  },

  // No issues → null form → the step auto-advances (clean libraries never gate).
  // Issues → a human review gate listing them: Accept ships as-is, Regenerate routes
  // back to 09_5 (reviseLoop below). 'accept' is the default so an auto-continue task
  // finalizes by default and the uncapped revise route is never auto-selected.
  form(_ctx, detected): FormSchema | null {
    const failing = detected.checks.filter((c) => !c.passed);
    if (failing.length === 0) return null;

    const absentIds = new Set(detected.absentSkillIds ?? []);
    const notHaive = detected.notHaiveSkills ?? [];
    const keptIds = new Set(notHaive.map((skill) => skill.skillId));
    const canRepair = failing.some(
      (check) => !absentIds.has(check.skillId) && !keptIds.has(check.skillId),
    );
    const body = failing
      .map((c) => `- ${codeSpan(`${c.skillsDir}/${c.skillId}`)} — ${c.issues.join('; ')}`)
      .join('\n');
    const infoSections: InfoSection[] = [
      {
        title: `${failing.length} skill issue(s) found`,
        preview: [
          detected.missingFileIds.length > 0 ? `${detected.missingFileIds.length} missing` : '',
          detected.brokenStructureIds.length > 0
            ? `${detected.brokenStructureIds.length} broken`
            : '',
        ]
          .filter(Boolean)
          .join(', '),
        body,
        defaultOpen: true,
      },
    ];
    if (notHaive.length > 0) {
      infoSections.push({
        title: `${notHaive.length} failing skill(s) Repair will not touch`,
        body: [
          ...notHaive.map(({ skillId, reason }) => {
            const issues = dedupe(
              failing.filter((c) => c.skillId === skillId).flatMap((c) => c.issues),
            );
            return `- ${codeSpan(skillId)}: not written by Haive: not repaired (${reason}). Fails: ${issues.join('; ')}`;
          }),
          '',
          'Regenerate leaves them as they are.',
        ].join('\n'),
        defaultOpen: true,
      });
    }
    // Decision radio + an optional "CLI for the fix" picker shown only for the two fix
    // routes (visibleWhen decision != accept). Offered only when the user has more than one
    // enabled provider — with 0–1 there is nothing to choose.
    const fields: FormSchema['fields'] = [
      {
        type: 'radio',
        id: 'decision',
        label: 'How should these skill issues be handled?',
        options: [
          { value: 'accept', label: 'Accept as-is — keep the skills despite the issues' },
          ...(canRepair
            ? [{ value: 'repair', label: 'Repair — re-run only the failing skills (fast)' }]
            : []),
          { value: 'regenerate', label: 'Regenerate — re-run the full skill library (slow)' },
        ],
        default: 'accept',
        required: true,
      },
    ];
    if (detected.cliOptions.length > 1) {
      const options = detected.cliOptions.map((o) => ({ value: o.id, label: o.label }));
      const hasCurrent =
        detected.currentCliId !== null && options.some((o) => o.value === detected.currentCliId);
      fields.push({
        type: 'select',
        id: 'repairCli',
        label: 'CLI for the fix',
        description:
          'Which CLI/model runs the repair or regeneration. Defaults to the task’s current model.',
        options,
        // With no current CLI among the options there is no default: an automatic pre-answer records
        // no repairCli, so the target step resolves its own CLI rather than taking the first listed one.
        default: hasCurrent ? (detected.currentCliId as string) : undefined,
        visibleWhen: { field: 'decision', notEquals: 'accept' },
      });
    }
    return {
      title: 'Skill verification found issues',
      description: [
        'One or more generated skills are missing, structurally broken, or have no',
        'sub-skill leaf docs. Accept them as-is or regenerate the whole library (slow).',
        canRepair
          ? 'Repair fixes only skills with an existing directory that Haive wrote and nobody edited since (one agent each — fast).'
          : '',
        absentIds.size > 0 ? 'Skills absent from every mirror need Regenerate.' : '',
        'After a fix, verification runs again.',
      ]
        .filter(Boolean)
        .join(' '),
      infoSections,
      fields,
      submitLabel: 'Apply decision',
    };
  },

  // Repair routes to 09_5b (fixes only the failing skills); Regenerate re-enters 09_5 (full
  // re-run). Both fork a new round and come back through this step for another verification.
  // Accept / no-issues returns null and the step finalizes. Human-gated and uncapped — the
  // user breaks the cycle by choosing Accept.
  reviseLoop: {
    evaluate: (out) =>
      out.decision === 'repair'
        ? { targetStepId: SKILL_REPAIR_STEP_ID }
        : out.decision === 'regenerate'
          ? { targetStepId: SKILL_GENERATION_STEP_ID }
          : null,
  },

  async apply(ctx, args): Promise<SkillVerificationApply> {
    const detected = args.detected as SkillVerificationDetect;
    const values = args.formValues as { decision?: string; repairCli?: string };
    const passed = detected.checks.every((c) => c.passed);
    const decision: SkillVerificationApply['decision'] = passed
      ? 'none'
      : values.decision === 'regenerate'
        ? 'regenerate'
        : values.decision === 'repair'
          ? 'repair'
          : 'accept';

    // This task's own choice for the target step, which resolvePreferredCli reads first, so the
    // fix runs on it even over an earlier pick from the CLIs tab, and no later task inherits it.
    const cliChoice = resolveGateCliChoice({
      decision,
      repairCli: typeof values.repairCli === 'string' ? values.repairCli : undefined,
      enabledIds: detected.cliOptions.map((o) => o.id),
    });
    if (cliChoice) {
      const provider = await ctx.db.query.cliProviders.findFirst({
        where: and(
          eq(schema.cliProviders.id, cliChoice.cliProviderId),
          eq(schema.cliProviders.userId, ctx.userId),
        ),
        columns: { name: true },
      });
      if (
        provider?.name === 'muse-code' &&
        !(await canUseMuseCode(ctx.userId, (key) => configService.getFresh(key)))
      )
        throw new ReopenStepFormError(
          'Muse Code is not available for this account; choose another CLI.',
          { notice: true, reuseFormValues: true },
        );
      try {
        await withComposedLspTransaction(ctx.db, (tx) =>
          writeLockedStepCliChoice(tx, {
            userId: ctx.userId,
            taskId: ctx.taskId,
            stepId: cliChoice.targetStepId,
            role: 'default',
            cliProviderId: cliChoice.cliProviderId,
            effortLevel: null,
          }),
        );
      } catch (error) {
        if (
          error instanceof ComposedLspProviderDisabledError &&
          error.code === 'cli_provider_disabled'
        ) {
          throw new ReopenStepFormError(error.message, { notice: true, reuseFormValues: true });
        }
        throw error;
      }
    }

    ctx.logger.info(
      {
        passed,
        decision,
        missing: detected.missingFileIds.length,
        broken: detected.brokenStructureIds.length,
        fixCli: cliChoice?.cliProviderId ?? null,
        fixCliStep: cliChoice?.targetStepId ?? null,
      },
      'skill verification apply complete',
    );
    return { checks: detected.checks, passed, decision };
  },
};

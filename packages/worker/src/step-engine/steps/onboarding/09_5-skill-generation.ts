import {
  RESOURCE_LIMITS,
  lstatNoFollow,
  readdirNoFollow,
  readTextNoFollow,
} from '@haive/shared/fs-safe';
import path from 'node:path';
import { and, eq } from 'drizzle-orm';
import { schema } from '@haive/database';
import type { DetectResult, FormSchema } from '@haive/shared';
import { KB_DIR } from '@haive/shared/knowledge-paths';
import { normalizeContent, sha256Hex, skillEntrySchema } from '@haive/shared';
import type { AgentMiningDispatch, StepContext, StepDefinition } from '../../step-definition.js';
import {
  listFilesMatching,
  loadPreviousStepOutput,
  resolveTaskSkillTargetDirs,
  filterCatalogSkillDirs,
  isSkillPathId,
  withoutUnsafeSkillIds,
  skillTargetRefusalNote,
} from './_helpers.js';
import {
  loadSkillWrites,
  recordSkillIndexWrite,
  recordSkillOwnership,
  commitBytesOf,
  recordCommitBytes,
  writeSkillMirror,
} from './_stage-record.js';
import {
  codeSpan,
  keptReadmeNote,
  loadHaiveReadmeHashes,
  mayReplaceReadme,
  replaceHaiveReadme,
  skillFileAccept,
  skillHashesFor,
  whyNotWritable,
  writeHashes,
} from './_skill-ownership.js';
import { workspaceAnchor } from '../../../repo/worktree-paths.js';
import { extractFencedJsonObjects, parseJsonLoose } from '../_fenced-json.js';
import { yamlScalar } from '../_yaml-scalar.js';
import { markdownTableCell } from './_markdown-table-cell.js';
import { jsonrepair } from 'jsonrepair';
import type { KbFileSummary } from './09-qa.js';
import { buildSkillContractBlocks } from './_skill-prompt.js';
import { readDiskSkillSummaries } from './09_6-skill-verification.js';
import { indexableSkillFiles } from './_stage-paths.js';
import {
  isDeniedFile,
  loadMiningScopeExcludeGlobs,
  noSubagentInstructionLines,
  scopeInstructionLines,
} from './_scope.js';

const DEFAULT_PROJECT_SKILLS_DIR = '.claude/skills';

interface SkillGenDetect {
  framework: string | null;
  language: string | null;
  kbFiles: KbFileSummary[];
  /** Business-capability names derived deterministically from BUSINESS_LOGIC.md
   *  H2 sections. Fed to the prompt as a coverage checklist and used to enforce
   *  a minimum skill count so a single under-producing LLM pass cannot collapse
   *  to one skill. Empty when no BUSINESS_LOGIC.md exists. */
  requiredDomains: string[];
  /** Repo-relative directories where skills should be written. One entry per
   *  unique `projectSkillsDir` across all *enabled* CLI providers (claude/zai/amp
   *  collapse to `.claude/skills`; gemini has `.gemini/skills`; codex has
   *  `.agents/skills`). Apply writes each skill + sub-skills to every target. */
  skillTargetDirs: string[];
  /** Skills imported from custom bundles for this repo. Written to disk first
   *  in apply(); their IDs are also passed to the LLM so it can avoid
   *  regenerating any of them. */
  bundleSkills: SkillEntry[];
  /** Transient — file tree handed to the LLM prompt; stripped before persisting. */
  __fileTree?: string;
  /** Transient — per-repo scope deny list; drives the soft-scope prompt section. */
  __scopeExclude?: string[];
  /** Transient — per-capability BUSINESS_LOGIC.md section bodies, keyed by the exact
   *  capability name (an H2 heading). Inlined into that capability's parallel skill
   *  agent prompt so the agent gets its precise domain description without re-reading
   *  the KB from disk. Only present for capabilities that have a section. */
  __capabilitySections?: Record<string, string>;
}

interface SkillGenApply {
  /** Lifted verbatim into the step's "What the agent did" panel by `resolveCuratedSummary`, so
   *  this recap costs no CLI call. */
  summary: string;
  written: {
    id: string;
    /** Carried so the README index can be rebuilt from the cumulative set on
     *  every loop iteration without re-reading the prior skill files. */
    title: string;
    description: string;
    /** Canonical path inside the first target dir (kept for backwards compat
     *  with log/UI consumers). */
    filePath: string;
    /** Every target dir this skill was mirrored into. */
    mirroredDirs: string[];
    subSkillCount: number;
    /** Slugs of the `sub-skills/<slug>.md` files rendered beside SKILL.md. Recorded so the
     *  onboarding-artifact reset can name them: without it that directory is claimed only as a
     *  whole, and a file a person put there is deleted with it rather than moved aside.
     *  OPTIONAL — an output persisted before this existed must still be readable. */
    subSkillSlugs?: string[];
  }[];
  totalSubSkills: number;
  droppedFromCap: number;
  rejectedIds: string[];
  /** LLM skills dropped because they carried zero sub-skills (the truncation
   *  signal). Empty on a clean pass; surfaced for visibility in the step output. */
  droppedForSubSkills: string[];
  /* --- Loop control state (carried across iterations; read by loop.shouldContinue,
   *  which has no access to formValues). Each apply() returns the CUMULATIVE result
   *  so the loop's final pass output is the complete library. --- */
  /** Clamped skill cap from the form (caps the cumulative LLM-skill count). */
  maxSkills: number;
  /** deterministic = iterate the BUSINESS_LOGIC.md capability list (>=3 known);
   *  discovery = generate-next-until-the-model-signals-done (small/no BL.md). */
  mode: 'deterministic' | 'discovery';
  /** Deterministic target skill count (capability-list length, capped). 0 in
   *  discovery mode (bounded by maxSkills instead). */
  targetCount: number;
  /** Count of NEW valid LLM skills produced by the most recent pass. 0 = dry. */
  lastBatchCount: number;
  /** Cumulative LLM-generated skill count (excludes bundle skills); capped by maxSkills. */
  llmSkillCount: number;
  /** Consecutive dry passes. Bounds in-loop re-rolls before the loop gives up. */
  consecutiveEmpty: number;
  /** Set when stored targets are refused, or the loop stops short of `targetCount` above its failure floor.
   *  Lifted verbatim by computeDegradedNote. Optional: apply outputs are persisted. */
  degradedNote?: string;
  /** Cumulative skills left as they are on disk because Haive cannot show it wrote them.
   *  Optional: apply outputs are persisted. */
  notWritten?: { skillId: string; reason: string }[];
  /** Target dirs whose `README.md` was left because it is not Haive's. */
  keptReadmeDirs?: string[];
  /* --- Content hashes of what this step WROTE, so the onboarding-artifact reset can tell a
   *  generated file the user has since edited from one still holding what Haive put there, and
   *  move it aside instead of deleting it. Keyed by skill id / target dir rather than nested in
   *  `written[]`, and declared LAST, for one reason each:
   *
   *  - `written[]` round-trips through `task_steps.iterations`, which is `jsonb` and normalises
   *    object key order, so a hash nested there would land mid-element on every entry carried
   *    from a prior pass and defeat the ordering below.
   *  - the step summariser is handed `JSON.stringify(output).slice(0, 4000)`, so whatever is last
   *    is what the slice cuts. These are noise to a recap; the fields above are not.
   *
   *  ONE hash serves every mirror dir: `skillMd` and the sub-skill bodies are rendered ABOVE the
   *  target-dir loop and neither renderer takes a directory, so every mirror gets identical bytes.
   *  The README is the exception and is keyed by dir, because it interpolates its own path.
   *
   *  All OPTIONAL — an output persisted before these existed must still be readable, and the
   *  reset then falls back to claiming by path alone, exactly as it did before hashes. --- */
  /** Skill id -> hash of its `SKILL.md`. */
  skillHashes?: Record<string, string>;
  /** Skill id -> sub-skill slug -> hash of `sub-skills/<slug>.md`. */
  skillSubSkillHashes?: Record<string, Record<string, string>>;
  /** Target dir -> hash of the `README.md` index written into it. */
  skillReadmeHashes?: Record<string, string>;
}

// Skill IR types (SkillEntry, SkillSubSkill, supporting shapes) live in
// @haive/shared so the bundle parser, web UI, and worker share one source
// of truth. Re-exported here so existing worker imports keep resolving.
import type {
  SkillCodeLocation,
  SkillEntry,
  SkillKeyConcept,
  SkillNamedBlock,
  SkillPitfall,
  SkillRelated,
  SkillSubSkill,
} from '@haive/shared';
export type {
  SkillCodeLocation,
  SkillEntry,
  SkillKeyConcept,
  SkillNamedBlock,
  SkillPitfall,
  SkillRelated,
  SkillSubSkill,
};

const DEFAULT_MAX_SKILLS = 15;
const HARD_MAX_SKILLS = 30;
// Defensive cap on the BUSINESS_LOGIC.md section body inlined into a per-capability
// skill agent's prompt. A single capability's section is small by design; this only
// guards against a pathologically long section bloating the prompt.
const MAX_INLINE_SECTION_CHARS = 8000;
/** Consecutive dry (zero-new-skill) loop passes tolerated before the skill-gen
 *  loop gives up — bounds in-loop re-rolls of a flaky/empty single-skill pass. */
const MAX_EMPTY_PASSES = 2;
const IGNORE_DIRS = new Set([
  'node_modules',
  '.git',
  'vendor',
  '__pycache__',
  '.next',
  'dist',
  'build',
  '.ddev',
  '.claude',
]);

/* ------------------------------------------------------------------ */
/* Detect helpers                                                      */
/* ------------------------------------------------------------------ */

function parseKbFile(text: string): { title: string; sectionHeadings: string[] } {
  const lines = text.split('\n');
  let title = '';
  const sectionHeadings: string[] = [];
  for (const raw of lines) {
    const line = raw.trimEnd();
    if (!title) {
      const h1 = /^#\s+(.+)$/.exec(line);
      if (h1 && h1[1]) {
        title = h1[1].trim();
        continue;
      }
    }
    const h2 = /^##\s+(.+)$/.exec(line);
    if (h2 && h2[1]) sectionHeadings.push(h2[1].trim());
  }
  return { title, sectionHeadings };
}

/** Split a KB markdown document into its H2 sections WITH bodies, keyed by the
 *  exact (trimmed) heading text — the same string deriveRequiredDomains yields as
 *  a capability name. A section body is every line after its `## heading` up to the
 *  next `## ` (H3+ stay inside the body), trimmed. Used to inline one capability's
 *  already-mined domain description into that capability's skill-agent prompt so the
 *  agent need not re-read the KB from disk. */
function parseKbSectionBodies(text: string): Record<string, string> {
  const sections: Record<string, string> = {};
  let heading: string | null = null;
  let buf: string[] = [];
  const flush = () => {
    if (heading !== null) sections[heading] = buf.join('\n').trim();
  };
  for (const raw of text.split('\n')) {
    const h2 = /^##\s+(.+)$/.exec(raw.trimEnd());
    if (h2 && h2[1]) {
      flush();
      heading = h2[1].trim();
      buf = [];
      continue;
    }
    if (heading !== null) buf.push(raw);
  }
  flush();
  return sections;
}

export async function listKbFiles(repoRoot: string): Promise<KbFileSummary[]> {
  const out: KbFileSummary[] = [];
  await collectKbDir(workspaceAnchor(repoRoot), '', out);
  out.sort((a, b) => a.relPath.localeCompare(b.relPath));
  return out;
}

// Section headings that are document scaffolding rather than business
// capabilities — excluded when deriving required skill domains.
const NON_DOMAIN_SECTION_RE =
  /^(overview|index|introduction|intro|summary|table of contents|contents|notes?|references?|see also|glossary|source files?|files?|file list|directory (layout|structure)|structure)$/i;

/** Deterministically derive the project's business-capability domains from the
 *  knowledge base — the H2 sections of BUSINESS_LOGIC.md. Each section is a
 *  capability that should map to a skill. Returns [] when BUSINESS_LOGIC.md is
 *  absent, so callers degrade gracefully. */
function findBusinessLogicKb(kbFiles: KbFileSummary[]): KbFileSummary | undefined {
  return kbFiles.find(
    (f) => /(^|\/)business[_-]?logic\.md$/i.test(f.relPath) || /business[_-]?logic/i.test(f.id),
  );
}

export function deriveRequiredDomains(kbFiles: KbFileSummary[]): string[] {
  const biz = findBusinessLogicKb(kbFiles);
  const seen = new Set<string>();
  const out: string[] = [];
  for (const heading of biz?.sectionHeadings ?? []) {
    const name = heading.trim();
    if (!name || NON_DOMAIN_SECTION_RE.test(name)) continue;
    const key = name.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(name);
  }
  return out;
}

/** Read BUSINESS_LOGIC.md once and return, per required capability, its H2 section
 *  body — the precise, already-mined domain description that capability's skill
 *  agent needs to grep-target code WITHOUT re-reading the KB. Only required
 *  capabilities are kept, to bound the detect payload; each body is capped. Returns
 *  {} when BUSINESS_LOGIC.md is absent or unreadable, so callers degrade to the
 *  read-the-KB-from-disk path. */
async function loadCapabilitySections(
  repoRoot: string,
  kbFiles: KbFileSummary[],
  requiredDomains: string[],
): Promise<Record<string, string>> {
  if (requiredDomains.length === 0) return {};
  const biz = findBusinessLogicKb(kbFiles);
  if (!biz) return {};
  const text = await readTextNoFollow(repoRoot, biz.relPath);
  if (text === null) return {};
  const all = parseKbSectionBodies(text);
  const out: Record<string, string> = {};
  for (const cap of requiredDomains) {
    const body = all[cap];
    if (!body) continue;
    out[cap] =
      body.length > MAX_INLINE_SECTION_CHARS
        ? body.slice(0, MAX_INLINE_SECTION_CHARS) + '\n[...section truncated]'
        : body;
  }
  return out;
}

/** Walks the KB tree anchored at the REPOSITORY, carrying `KB_DIR` in the rel: a linked directory
 *  below it is refused rather than descended, and a linked `.md` is never read. */
async function collectKbDir(
  wa: { anchor: string; prefix: string },
  dirRel: string,
  out: KbFileSummary[],
): Promise<void> {
  const entries = await readdirNoFollow(
    wa.anchor,
    `${wa.prefix}${dirRel ? `${KB_DIR}/${dirRel}` : KB_DIR}`,
  );
  if (entries === null) return;
  for (const entry of entries) {
    const childRel = dirRel ? `${dirRel}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      await collectKbDir(wa, childRel, out);
      continue;
    }
    if (!entry.isFile() || !entry.name.endsWith('.md')) continue;
    const text = await readTextNoFollow(wa.anchor, `${wa.prefix}${KB_DIR}/${childRel}`);
    if (text === null) continue;
    const parsed = parseKbFile(text);
    const relInsideKb = childRel;
    out.push({
      id: relInsideKb.replace(/\.md$/, ''),
      title: parsed.title || relInsideKb,
      relPath: path.join(KB_DIR, relInsideKb),
      sectionHeadings: parsed.sectionHeadings,
    });
  }
}

export async function collectShortFileTree(
  repoPath: string,
  exclude: readonly string[] = [],
): Promise<string> {
  const files = await listFilesMatching(
    repoPath,
    (rel, isDir) => {
      const parts = rel.split('/');
      if (parts.some((p) => IGNORE_DIRS.has(p))) return false;
      if (isDeniedFile(rel, isDir, exclude)) return false;
      if (isDir) return false;
      return true;
    },
    4,
  );
  const capped = files.slice(0, 150);
  const tree = capped.join('\n');
  return capped.length < files.length
    ? tree + `\n[...truncated, ${files.length - capped.length} more files]`
    : tree;
}

/** Load every skill surfaced by an active custom bundle bound to this repo.
 *  Bundle skills are written to disk first in apply() and their IDs are
 *  passed to the LLM so it can avoid regenerating any of them (bundle wins
 *  on collision). */
export async function loadBundleSkills(ctx: StepContext): Promise<SkillEntry[]> {
  const taskRow = await ctx.db
    .select({ repositoryId: schema.tasks.repositoryId })
    .from(schema.tasks)
    .where(eq(schema.tasks.id, ctx.taskId))
    .limit(1);
  const repositoryId = taskRow[0]?.repositoryId ?? null;
  if (!repositoryId) return [];

  const items = await ctx.db
    .select({
      sourcePath: schema.customBundleItems.sourcePath,
      normalizedSpec: schema.customBundleItems.normalizedSpec,
    })
    .from(schema.customBundleItems)
    .innerJoin(schema.customBundles, eq(schema.customBundleItems.bundleId, schema.customBundles.id))
    .where(
      and(
        eq(schema.customBundles.repositoryId, repositoryId),
        eq(schema.customBundleItems.kind, 'skill'),
      ),
    );

  const out: SkillEntry[] = [];
  for (const item of items) {
    const parsed = skillEntrySchema.safeParse(item.normalizedSpec);
    if (!parsed.success) {
      // Never a bare `continue`: the id grammar makes a malformed id the likeliest reason a skill
      // disappears here, and it is the one cause a bundle author can fix — so name it, as
      // `06_5-agent-discovery` and `_custom-bundle-loader` already do for their own drops.
      ctx.logger.warn(
        { sourcePath: item.sourcePath, issues: parsed.error.issues },
        'skill-generation: bundle skill failed schema validation, skipping',
      );
      continue;
    }
    out.push(parsed.data);
  }
  return out;
}

/* ------------------------------------------------------------------ */
/* ID sanitization                                                     */
/* ------------------------------------------------------------------ */

/** Coerce an LLM-proposed skill id into a safe kebab-case directory name.
 *  Strips a trailing `-skill` artefact (heritage from earlier prompts that
 *  appended it to KB filenames) and rejects empty results. */
export function sanitizeSkillId(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  let id = raw
    .trim()
    .toLowerCase()
    .replace(/[_\s/\\.]+/g, '-')
    .replace(/[^a-z0-9-]+/g, '')
    .replace(/-+/g, '-')
    .replace(/^-+|-+$/g, '');
  if (id.endsWith('-skill')) id = id.slice(0, -'-skill'.length).replace(/-+$/g, '');
  if (id.length === 0) return null;
  if (id.length > 64) id = id.slice(0, 64).replace(/-+$/g, '');
  return id;
}

/* ------------------------------------------------------------------ */
/* LLM output parsing                                                  */
/* ------------------------------------------------------------------ */

export class SkillGenParseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SkillGenParseError';
  }
}

/** True only for a reply that is readable JSON holding an empty `skills` array. */
function isEmptySkillsReply(raw: unknown): boolean {
  const source =
    typeof raw === 'object' && raw !== null && 'result' in raw ? raw.result : (raw ?? null);
  let values: unknown[] = [source];
  if (typeof source === 'string') {
    values = extractFencedJsonObjects(source).map((slice) => {
      try {
        return JSON.parse(slice) as unknown;
      } catch {
        return null;
      }
    });
  }
  const skills = values
    .map((value) => (value as { skills?: unknown } | null)?.skills)
    .filter(Array.isArray);
  return skills.at(-1)?.length === 0;
}

/** Push every valid SkillEntry found in a parsed JSON value into `out`. Accepts a
 *  bare array, a single skill object, or a `{ skills: [...] }` wrapper. */
function collectSkillsFrom(parsed: unknown, out: SkillEntry[]): void {
  if (Array.isArray(parsed)) {
    for (const item of parsed) if (isValidSkill(item)) out.push(item);
  } else if (isValidSkill(parsed)) {
    out.push(parsed);
  } else if (
    typeof parsed === 'object' &&
    parsed !== null &&
    Array.isArray((parsed as Record<string, unknown>).skills)
  ) {
    for (const item of (parsed as Record<string, unknown>).skills as unknown[]) {
      if (isValidSkill(item)) out.push(item);
    }
  }
}

export function parseSkillEntries(raw: unknown): SkillEntry[] {
  if (!raw) return [];
  let source: unknown = raw;
  if (typeof raw === 'object' && raw !== null && 'result' in (raw as Record<string, unknown>)) {
    source = (raw as Record<string, unknown>).result;
  }
  if (Array.isArray(source)) {
    return source.filter(isValidSkill);
  }
  if (typeof source === 'object' && source !== null) {
    const asObj = source as Record<string, unknown>;
    if (Array.isArray(asObj.skills)) {
      return (asObj.skills as unknown[]).filter(isValidSkill);
    }
    return [];
  }
  if (typeof source !== 'string') return [];
  const out: SkillEntry[] = [];
  const fenceRe = /```json\s*([\s\S]*?)```/g;
  let match: RegExpExecArray | null;
  const bodies: string[] = [];
  while ((match = fenceRe.exec(source)) !== null) {
    if (match[1]) bodies.push(match[1]);
  }
  if (bodies.length === 0) bodies.push(source);
  for (const body of bodies) {
    try {
      collectSkillsFrom(JSON.parse(body), out);
    } catch {
      // fall through to salvage scan below
    }
  }
  if (out.length === 0) {
    // Fall back to scanning the entire source — fences inside sub-skill bodies
    // (e.g. ```javascript) can trip up the non-greedy outer fence regex.
    const scanTargets = bodies.includes(source) ? bodies : [...bodies, source];
    for (const body of scanTargets) {
      for (const candidate of extractFencedJsonObjects(body)) {
        try {
          collectSkillsFrom(JSON.parse(candidate), out);
        } catch {
          // strict parse failed; try a jsonrepair pass on this object candidate
          try {
            collectSkillsFrom(JSON.parse(jsonrepair(candidate)), out);
          } catch {
            continue;
          }
        }
      }
    }
  }
  // Final salvage tier: jsonrepair the whole source via parseJsonLoose. The only
  // tier that recovers an unterminated string / dropped comma / truncated tail the
  // balance-scan above cannot slice (e.g. an unescaped quote inside a sub-skill
  // body). Mirrors the salvage used by 09-qa / 09_1 / 09_2.
  if (out.length === 0) {
    const loose = parseJsonLoose(source);
    if (loose) collectSkillsFrom(loose, out);
  }
  return dedupeById(out);
}

function dedupeById(entries: SkillEntry[]): SkillEntry[] {
  const seen = new Set<string>();
  const out: SkillEntry[] = [];
  for (const e of entries) {
    const key = typeof e.id === 'string' ? e.id.trim().toLowerCase() : '';
    if (!key || seen.has(key)) continue;
    seen.add(key);
    out.push(e);
  }
  return out;
}

function isValidSkill(val: unknown): val is SkillEntry {
  if (!val || typeof val !== 'object') return false;
  const v = val as Record<string, unknown>;
  if (typeof v.id !== 'string' || v.id.trim().length === 0) return false;
  if (typeof v.title !== 'string' || v.title.trim().length === 0) return false;
  if (typeof v.description !== 'string' || v.description.trim().length === 0) return false;
  const hasBody =
    typeof v.instructions === 'string' ||
    typeof v.quickStart === 'string' ||
    typeof v.overview === 'string' ||
    Array.isArray(v.keyConcepts) ||
    typeof v.decisionTree === 'string' ||
    Array.isArray(v.implementationPatterns) ||
    Array.isArray(v.pitfalls) ||
    Array.isArray(v.codeLocations) ||
    (Array.isArray(v.subSkills) && (v.subSkills as unknown[]).length > 0);
  return hasBody;
}

function isValidSubSkill(val: unknown): val is SkillSubSkill {
  if (!val || typeof val !== 'object') return false;
  const v = val as Record<string, unknown>;
  return (
    typeof v.slug === 'string' &&
    v.slug.trim().length > 0 &&
    typeof v.name === 'string' &&
    v.name.trim().length > 0 &&
    typeof v.title === 'string' &&
    v.title.trim().length > 0 &&
    typeof v.description === 'string' &&
    v.description.trim().length > 0 &&
    typeof v.summary === 'string' &&
    v.summary.trim().length > 0 &&
    typeof v.body === 'string' &&
    v.body.trim().length > 0
  );
}

export function sanitizeSubSkills(entry: SkillEntry): SkillSubSkill[] {
  if (!entry.subSkills) return [];
  const seen = new Set<string>();
  const out: SkillSubSkill[] = [];
  for (const raw of entry.subSkills) {
    if (!isValidSubSkill(raw)) continue;
    const slug = raw.slug
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9-]+/g, '-')
      .replace(/-+/g, '-')
      .replace(/^-+|-+$/g, '');
    if (!slug || seen.has(slug)) continue;
    seen.add(slug);
    out.push({ ...raw, slug });
  }
  return out;
}

/** True when the entry has at least one valid sub-skill after sanitization.
 *  A truncated LLM pass often yields a skill that passes isValidSkill but
 *  carries zero sub-skills; apply() drops those (the prompt mandates >=3) so a
 *  partial pass cannot ship a half-written skill library. */
export function hasSubSkills(entry: SkillEntry): boolean {
  return sanitizeSubSkills(entry).length > 0;
}

/* ------------------------------------------------------------------ */
/* Markdown rendering                                                  */
/* ------------------------------------------------------------------ */

function renderKeyConcepts(items: SkillKeyConcept[]): string[] {
  return items
    .filter((c) => c && typeof c.term === 'string' && typeof c.definition === 'string')
    .map((c) => `- **${c.term.trim()}** — ${c.definition.trim()}`);
}

function renderNamedBlocks(items: SkillNamedBlock[]): string[] {
  const out: string[] = [];
  for (const item of items) {
    if (!item || typeof item.name !== 'string' || typeof item.body !== 'string') continue;
    out.push(`### ${item.name.trim()}`, '', item.body.trim(), '');
  }
  return out;
}

function renderPitfalls(items: SkillPitfall[]): string[] {
  const out: string[] = [];
  for (const item of items) {
    if (!item || typeof item.title !== 'string' || typeof item.body !== 'string') continue;
    out.push(`### ${item.title.trim()}`, '', item.body.trim(), '');
  }
  return out;
}

function renderCodeLocations(items: SkillCodeLocation[]): string[] {
  return items
    .filter((c) => c && typeof c.label === 'string' && typeof c.path === 'string')
    .map((c) => `- **${c.label.trim()}** — \`${c.path.trim()}\``);
}

function renderSubSkillsBlock(subs: SkillSubSkill[]): string[] {
  if (subs.length === 0) return [];
  const groups = new Map<string, SkillSubSkill[]>();
  for (const s of subs) {
    const key = s.category && s.category.trim().length > 0 ? s.category.trim() : 'Topics';
    const arr = groups.get(key) ?? [];
    arr.push(s);
    groups.set(key, arr);
  }
  const out: string[] = ['## Sub-Skills', ''];
  for (const [cat, list] of groups) {
    if (groups.size > 1) out.push(`### ${cat}`, '');
    for (const s of list) {
      out.push(`- [sub-skills/${s.slug}.md](./sub-skills/${s.slug}.md) - ${s.summary.trim()}`);
    }
    out.push('');
  }
  return out;
}

function decisionTreeFromSubSkills(subs: SkillSubSkill[]): string {
  const lines = ['```', 'Working in this domain?'];
  for (const s of subs) lines.push(`|-- ${s.title}? -> See sub-skills/${s.slug}.md`);
  lines.push('```');
  return lines.join('\n');
}

function renderRelatedSkills(items: SkillRelated[]): string[] {
  return items
    .filter((r) => r && typeof r.path === 'string' && typeof r.summary === 'string')
    .map((r) => `- [${r.path.trim()}](${r.path.trim()}) - ${r.summary.trim()}`);
}

function yamlDescription(desc: string): string {
  return `description: ${yamlScalar(desc.trim())}`;
}

export function skillToMarkdown(entry: SkillEntry): string {
  const subs = sanitizeSubSkills(entry);
  const fm = [
    '---',
    `name: ${yamlScalar(entry.id)}`,
    yamlDescription(entry.description),
    '---',
    '',
  ].join('\n');
  const body: string[] = [`# ${entry.title}`, ''];

  if (entry.quickStart && entry.quickStart.trim().length > 0) {
    body.push('## Quick Start', '', entry.quickStart.trim(), '');
  }

  body.push('## Overview', '');
  body.push((entry.overview ?? entry.description).trim(), '');

  if (entry.keyConcepts && entry.keyConcepts.length > 0) {
    const rendered = renderKeyConcepts(entry.keyConcepts);
    if (rendered.length > 0) {
      body.push('## Key Concepts', '', ...rendered, '');
    }
  }

  if (entry.quickReference && entry.quickReference.trim().length > 0) {
    body.push('## Quick Reference', '', entry.quickReference.trim(), '');
  }

  if (entry.decisionTree && entry.decisionTree.trim().length > 0) {
    body.push('## Decision Tree', '', entry.decisionTree.trim(), '');
  } else if (subs.length > 0) {
    body.push('## Decision Tree', '', decisionTreeFromSubSkills(subs), '');
  }

  body.push(...renderSubSkillsBlock(subs));

  if (entry.relatedSkills && entry.relatedSkills.length > 0) {
    const rendered = renderRelatedSkills(entry.relatedSkills);
    if (rendered.length > 0) {
      body.push('## Related Skills', '', ...rendered, '');
    }
  }

  if (entry.implementationPatterns && entry.implementationPatterns.length > 0) {
    const rendered = renderNamedBlocks(entry.implementationPatterns);
    if (rendered.length > 0) {
      body.push('## Implementation Patterns', '', ...rendered);
    }
  }

  if (entry.commonPatterns && entry.commonPatterns.length > 0) {
    const rendered = renderNamedBlocks(entry.commonPatterns);
    if (rendered.length > 0) {
      body.push('## Common Patterns', '', ...rendered);
    }
  }

  if (entry.pitfalls && entry.pitfalls.length > 0) {
    const rendered = renderPitfalls(entry.pitfalls);
    if (rendered.length > 0) {
      body.push('## Pitfalls and Edge Cases', '', ...rendered);
    }
  }

  if (entry.codeLocations && entry.codeLocations.length > 0) {
    const rendered = renderCodeLocations(entry.codeLocations);
    if (rendered.length > 0) {
      body.push('## Code Locations', '', ...rendered, '');
    }
  }

  if (entry.instructions && entry.instructions.trim().length > 0) {
    body.push('## Additional Notes', '', entry.instructions.trim(), '');
  }

  if (entry.usage && entry.usage.trim().length > 0) {
    body.push('## Usage', '', entry.usage.trim(), '');
  }

  return fm + body.join('\n');
}

export function subSkillToMarkdown(parentId: string, sub: SkillSubSkill): string {
  const fm = [
    '---',
    `name: ${yamlScalar(sub.name)}`,
    yamlDescription(sub.description),
    '---',
    '',
  ].join('\n');
  const ident: string[] = ['## Identification', ''];
  if (sub.identification) {
    for (const row of sub.identification) {
      if (!row || typeof row.label !== 'string' || typeof row.value !== 'string') continue;
      ident.push(`- **${row.label.trim()}**: ${row.value.trim()}`);
    }
  }
  ident.push(`- **Parent**: [${parentId}/SKILL.md](../SKILL.md)`);
  ident.push('');

  return [fm, `# ${sub.title}`, '', ...ident, sub.body.trim(), ''].join('\n');
}

export function skillsReadmeMarkdown(
  written: { id: string; title: string; description: string }[],
  skillsDir: string = DEFAULT_PROJECT_SKILLS_DIR,
): string {
  const rows = [...written].sort((a, b) => a.id.localeCompare(b.id));
  const lines: string[] = [
    '# Skills Index',
    '',
    'Domain-specific knowledge for this codebase. Agents load a SKILL.md when working on the matching domain, then drill down into `sub-skills/` as needed.',
    '',
    '## Skill Architecture',
    '',
    '- **SKILLS**: business/domain knowledge (WHAT to build). Live here.',
    '- **Progressive disclosure**: metadata (always) -> SKILL.md (when triggered) -> sub-skills (when specific topic needed).',
    '',
    '## Domains',
    '',
    '| Skill | Summary |',
    '|-------|---------|',
  ];
  for (const r of rows) {
    const desc = markdownTableCell(r.description);
    lines.push(`| [${r.id}](./${r.id}/SKILL.md) | ${desc} |`);
  }
  lines.push('');
  lines.push('## Directory Layout');
  lines.push('');
  lines.push('```');
  lines.push(`${skillsDir}/`);
  lines.push('  {domain}/');
  lines.push('    SKILL.md                 # domain overview with YAML frontmatter');
  lines.push('    sub-skills/');
  lines.push('      {topic}.md             # drill-down docs (one per topic)');
  lines.push('```');
  lines.push('');
  return lines.join('\n');
}

/** The hash of the index that lists the skills on disk in `dir` as they are: a README holding it has
 *  no edit of anybody's to lose. Undefined where there is no skill. Ask before writing one. */
export async function diskIndexHash(repoPath: string, dir: string): Promise<string | undefined> {
  const summaries = await readDiskSkillSummaries(repoPath, dir);
  if (summaries.length === 0) return undefined;
  return sha256Hex(normalizeContent(skillsReadmeMarkdown(summaries, dir)));
}

/* ------------------------------------------------------------------ */
/* LLM prompt                                                          */
/* ------------------------------------------------------------------ */

/** Loop chunking plan. deterministic = the BUSINESS_LOGIC.md capability list is
 *  large enough (>=3) to drive an exact per-capability iteration count; discovery
 *  = let the model surface capabilities until it signals done. See the step loop. */
function computeDomainPlan(
  detected: SkillGenDetect,
  maxSkills: number,
): { mode: 'deterministic' | 'discovery'; domains: string[] } {
  const required = detected.requiredDomains ?? [];
  if (required.length >= 3) {
    return { mode: 'deterministic', domains: required.slice(0, maxSkills) };
  }
  return { mode: 'discovery', domains: required };
}

/** Skill ids already on disk (bundle + every prior loop pass). The newest loop
 *  pass's cumulative `written` already folds in the bundle skills, so on
 *  iteration 0 (no prior passes) fall back to the bundle ids directly. */
function coveredSkillIds(
  previousIterations: { applyOutput: unknown }[],
  bundleSkills: SkillEntry[],
): string[] {
  const last = previousIterations.at(-1)?.applyOutput as SkillGenApply | undefined;
  const ids = [
    ...(last?.written ?? []).map((w) => w.id),
    ...(last?.notWritten ?? []).map((n) => n.skillId),
  ];
  if (ids.length > 0) return ids.filter(isSkillPathId);
  return bundleSkills.map((s) => s.id).filter(isSkillPathId);
}

/** Per-skill prompt. Each loop pass asks for EXACTLY ONE new skill so the output
 *  of any single CLI invocation stays small — the fix for output-token truncation
 *  on CLIs (e.g. Amp) whose single-response ceiling we cannot raise. Deterministic
 *  mode walks the capability checklist; discovery mode asks for the next uncovered
 *  capability and lets the model return an empty array to signal done. */
function buildSkillPrompt(
  detected: SkillGenDetect,
  formValues: Record<string, unknown>,
  previousIterations: { applyOutput: unknown }[],
  truncationRetries = 0,
  targetCapability?: string,
): string {
  const targetDirs = filterCatalogSkillDirs(
    detected.skillTargetDirs ?? [DEFAULT_PROJECT_SKILLS_DIR],
  );
  if (targetDirs.length === 0)
    return 'The repository maintains no skill destinations. Do not generate or write skills.';
  const values = formValues as { maxSkills?: number; domainHints?: string };
  const maxSkills = clampMaxSkills(values.maxSkills);
  const hints = typeof values.domainHints === 'string' ? values.domainHints.trim() : '';
  const plan = computeDomainPlan(detected, maxSkills);
  const covered = coveredSkillIds(previousIterations, detected.bundleSkills ?? []);
  const requiredDomains = detected.requiredDomains ?? [];
  // Shrink the request on a re-dispatch after the model hit its output cap, so the
  // retry fits. truncationRetries=0 reproduces the normal 8 / 100-250 mandate.
  const maxSub = Math.max(3, 8 - 2 * truncationRetries); // 8, 6, 4, then floor 3
  const bodyLen = truncationRetries > 0 ? '80-150' : '100-250';
  const shrinkNote =
    truncationRetries > 0
      ? `## A previous attempt was cut off — produce a SMALLER skill\n\nThe last attempt at this skill exceeded the model's output-token limit and was truncated. This time emit at most ${maxSub} sub-skills with ${bodyLen}-line bodies and be concise. A COMPLETE smaller skill is required; a cut-off response fails again.\n`
      : '';

  const fileTree = detected.__fileTree ?? '(no file tree available)';
  const scopeExclude = detected.__scopeExclude ?? [];
  // When a parallel dispatch pins one capability, inline THAT capability's
  // already-mined BUSINESS_LOGIC.md section so the agent gets its precise domain
  // description without re-reading the KB from disk — the whole point of the
  // per-capability fan-out is one narrow slice of context, not a KB re-scan.
  const inlinedSection = targetCapability
    ? detected.__capabilitySections?.[targetCapability]
    : undefined;
  const inlinedSectionBlock = inlinedSection
    ? [
        `## Domain knowledge for "${targetCapability}" (from BUSINESS_LOGIC.md — already mined; do NOT re-read the KB for this)`,
        '',
        'This is the exact, already-mined description of the ONE capability you are producing a skill for.',
        'Treat it as ground truth for terminology and for the module / service / class / route / hook /',
        'field names to grep for. You do NOT need to open BUSINESS_LOGIC.md or any other KB file for this',
        'capability — the relevant text is right here.',
        '',
        inlinedSection,
        '',
      ].join('\n')
    : '';
  const kbList =
    detected.kbFiles.length > 0
      ? detected.kbFiles
          .map(
            (f) =>
              `- ${f.relPath} — ${f.title}` +
              (f.sectionHeadings.length > 0
                ? `\n    sections: ${f.sectionHeadings.slice(0, 8).join('; ')}`
                : ''),
          )
          .join('\n')
      : '(no knowledge base files yet)';

  const primarySkillsDir = targetDirs[0]!;
  const mirroredDirsNote =
    targetDirs.length > 1
      ? ` (mirrored to ${targetDirs.map((d) => `\`${d}/\``).join(', ')} so every enabled CLI sees the same skills)`
      : '';
  const bundleSkillIds = (detected.bundleSkills ?? []).map((s) => s.id).filter(isSkillPathId);
  const reservedSection =
    bundleSkillIds.length > 0
      ? [
          '## Reserved skill ids (already imported from custom bundles — DO NOT regenerate)',
          '',
          ...bundleSkillIds.map((id) => `- ${id}`),
          '',
        ].join('\n')
      : '';
  const coveredSection =
    covered.length > 0
      ? [
          '## Skills ALREADY generated (do NOT regenerate or duplicate any of these)',
          '',
          ...covered.map((id) => `- ${id}`),
          '',
          'Pick a DIFFERENT, not-yet-covered capability. You MAY reference these by id in `relatedSkills`.',
          '',
        ].join('\n')
      : '';
  const listedSection = [
    '## Skills your session lists from this repository',
    '',
    'Your session may list skills of this repository, left by an earlier run or written by a person. They neither cover a capability nor count toward the limit: only the ids this prompt lists as already generated or reserved do. A capability that a listed skill matches is still to be produced, under that same id.',
    '',
  ].join('\n');
  const checklistSection =
    requiredDomains.length > 0
      ? [
          '## Business capabilities to cover (from BUSINESS_LOGIC.md)',
          '',
          'These ARE capability domains (not documentation chapters). Name the skill for the capability',
          'and ground it in the relevant code, not just the KB text.',
          '',
          ...requiredDomains.map((d) => `- ${d}`),
          '',
        ].join('\n')
      : '';

  // Single-skill task line. When targetCapability is set (a parallel agentMining
  // dispatch pins one capability), generate exactly that one. Otherwise the
  // sequential modes pick the next uncovered capability / discover one.
  const taskLine = targetCapability
    ? `Produce EXACTLY ONE skill for this specific capability: "${targetCapability}". Name the skill for this capability and ground it in the relevant code, not just the KB text.`
    : plan.mode === 'deterministic'
      ? 'From the capability checklist above, pick the FIRST capability NOT yet represented by an already-generated skill, and produce EXACTLY ONE skill for it. The orchestrator calls you once per capability until all are covered.'
      : `Produce EXACTLY ONE skill for the next distinct capability NOT already covered. The orchestrator calls you repeatedly. When every distinct capability this codebase exposes is already covered, or this run has produced ${maxSkills}, return an empty array: \`{ "skills": [] }\` — do NOT pad with generic filler.`;

  return [
    'You are a senior software engineer generating ONE Claude Code SKILL for this specific codebase.',
    '',
    shrinkNote,
    '## Critical definitions',
    '',
    '- **AGENTS** capture technical expertise (HOW to use a framework). They live in `.claude/agents/`. NOT your concern here.',
    '- **SKILLS** capture business/domain capabilities of THIS project — discrete features the code',
    `  exposes that an agent might need to understand or modify. They live in \`${primarySkillsDir}/\`${mirroredDirsNote}.`,
    '- A skill is a CAPABILITY DOMAIN, NOT a documentation chapter.',
    '',
    '## What a good skill looks like',
    '',
    'GOOD skill ids (kebab-case, name a discrete capability):',
    '  parallel-detection, pty-wrapping, hook-installation, rate-limit-detection,',
    '  session-timing, settings-management, sound-notifications, stall-detection,',
    '  task-tracking, timing-log, statistics, update-checking',
    '',
    'BAD skill ids (DO NOT EMIT THESE — they mirror documentation taxonomies, not capabilities):',
    '  api-reference, architecture, business-logic, coding-standards, deployment,',
    '  index, security-standards, anything ending in `-skill`, anything matching a',
    '  knowledge-base filename verbatim.',
    '',
    'Note: KB files like `BUSINESS_LOGIC.md`, `ARCHITECTURE.md` are REFERENCE MATERIAL you CONSULT to',
    'understand the project — do not NAME a skill after a KB file (api-reference, architecture).',
    '',
    '## Project context',
    '',
    `Framework: ${detected.framework ?? 'unknown'}`,
    `Language: ${detected.language ?? 'unknown'}`,
    '',
    '## Existing knowledge base (consult these for domain understanding)',
    '',
    kbList,
    '',
    reservedSection,
    coveredSection,
    listedSection,
    checklistSection,
    inlinedSectionBlock,
    '## Repository overview (partial file tree)',
    '',
    '```',
    fileTree,
    '```',
    '',
    ...scopeInstructionLines(scopeExclude),
    ...noSubagentInstructionLines(),
    hints.length > 0 ? `## User-supplied hints about likely skill domains\n\n${hints}\n` : '',
    '## Your task',
    '',
    'You are producing ONE skill for ONE capability, so you need only the NARROW SLICE of code that',
    'implements THAT capability — not a survey of the project. Reading many files just to "explore"',
    'is the single biggest token cost here and is NOT wanted: a dozen well-chosen files is plenty;',
    'reading dozens means you are over-exploring. Work in a targeted way:',
    '',
    inlinedSection
      ? '1. The domain description for this capability is inlined above under "Domain knowledge for ..." — read THAT, do not re-open BUSINESS_LOGIC.md or any other KB file. From it, fix the capability\'s exact terminology and the module / service / class / route / hook / field names it likely uses.'
      : "1. Use the knowledge base above (especially BUSINESS_LOGIC.md) to fix this capability's exact terminology and the module / service / class / route / hook / field names it likely uses.",
    scopeExclude.length > 0
      ? '2. GREP the in-scope directories for those terms (never the out-of-scope dirs listed under "Mining scope") to LOCATE the few files that implement this capability. Lead with Grep/Glob to find the right files — do NOT read files one by one just to discover what is where.'
      : '2. GREP the repository for those terms to LOCATE the few files that implement this capability. Lead with Grep/Glob to find the right files — do NOT read files one by one just to discover what is where.',
    '3. Read ONLY the located files and their DIRECT dependencies (a parent class, an injected service, a helper an in-scope file imports). Stop as soon as you understand THIS capability — do not open unrelated files or walk the whole tree.',
    '4. Then:',
    taskLine,
    '',
    '## Required structure for the skill',
    '',
    'DO NOT write, create, edit, or install any files on disk. You are NOT the installer.',
    'The orchestrator that called you will create the file tree from your JSON response;',
    'attempts to invoke `write_file`, `edit_file`, shell `cat > ...`, `mkdir`, `cp`, `mv`,',
    'or any other file-modifying tool will cause the whole step to fail. Use only',
    'read-only exploration tools (Read, Grep, Glob, Bash for read-only commands).',
    '',
    `Conceptually the skill maps to a directory \`${primarySkillsDir}/<id>/\` containing:`,
    '  - `SKILL.md` — concise overview with YAML frontmatter (the loader)',
    `  - \`sub-skills/<slug>.md\` — 3 to ${maxSub} leaf documents covering distinct facets of the domain`,
    '',
    'This is the SHAPE the orchestrator will materialise from your JSON, not a',
    'set of files you create yourself. Your only output is the JSON below.',
    '',
    'SKILL.md MUST be lightweight (under ~1000 tokens of body). It indexes the sub-skills.',
    `Sub-skills carry the detail. Each sub-skill is a focused leaf doc and SHOULD be ${bodyLen} lines.`,
    '',
    ...buildSkillContractBlocks(maxSub, bodyLen),
  ]
    .filter((line) => line !== '')
    .concat([''])
    .join('\n');
}

function clampMaxSkills(raw: unknown): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return DEFAULT_MAX_SKILLS;
  const n = Math.floor(raw);
  if (n < 1) return 1;
  if (n > HARD_MAX_SKILLS) return HARD_MAX_SKILLS;
  return n;
}

/* ------------------------------------------------------------------ */
/* Step definition                                                     */
/* ------------------------------------------------------------------ */

export const skillGenerationStep: StepDefinition<SkillGenDetect, SkillGenApply> = {
  metadata: {
    id: '09_5-skill-generation',
    workflowType: 'onboarding',
    index: 11,
    title: 'Skill generation',
    description:
      'LLM scans the repository and the knowledge base, identifies capability-based domain skills, and writes .claude/skills/<id>/SKILL.md plus sub-skills/<slug>.md files for each.',
    requiresCli: true,
    providerSensitive: true,
    // A weak local model can corrupt the generated skill library (mann1x's
    // caliber case); block local Ollama here by default.
    unsafeForLocalModels: true,
  },

  async detect(ctx: StepContext): Promise<SkillGenDetect> {
    await ctx.emitProgress('Loading project metadata...');
    const envPrev = await loadPreviousStepOutput(ctx.db, ctx.taskId, '01-env-detect');
    const envData = (envPrev?.detect as DetectResult | null)?.data as
      { project?: { framework?: string; primaryLanguage?: string } } | undefined;
    const framework = envData?.project?.framework ?? null;
    const language = envData?.project?.primaryLanguage ?? null;

    const skillTargetDirs = await resolveTaskSkillTargetDirs(ctx, [DEFAULT_PROJECT_SKILLS_DIR]);

    await ctx.emitProgress('Listing existing knowledge base...');
    const kbFiles = await listKbFiles(ctx.repoPath);
    const requiredDomains = deriveRequiredDomains(kbFiles);
    const capabilitySections = await loadCapabilitySections(ctx.repoPath, kbFiles, requiredDomains);

    await ctx.emitProgress('Loading bundle skills...');
    const bundleSkills = await loadBundleSkills(ctx);

    const scopeExclude = await loadMiningScopeExcludeGlobs(ctx.db, ctx.taskId);
    await ctx.emitProgress('Collecting file tree for LLM orientation...');
    const fileTree = await collectShortFileTree(ctx.repoPath, scopeExclude);

    ctx.logger.info(
      {
        framework,
        language,
        kbFileCount: kbFiles.length,
        requiredDomainCount: requiredDomains.length,
        skillTargetDirs,
        bundleSkillCount: bundleSkills.length,
      },
      'skill-generation detect complete',
    );
    return {
      framework,
      language,
      kbFiles,
      requiredDomains,
      skillTargetDirs,
      bundleSkills,
      __fileTree: fileTree,
      __scopeExclude: scopeExclude,
      __capabilitySections: capabilitySections,
    };
  },

  form(_ctx, _detected): FormSchema {
    return {
      title: 'Generate domain skills',
      description: [
        'The LLM will scan the repository and the knowledge base, then propose CAPABILITY-based domain skills',
        '(e.g. "parallel-detection", "pty-wrapping" — never "API_REFERENCE-skill" or "ARCHITECTURE-skill").',
        'Each skill is written as `.claude/skills/<id>/SKILL.md` plus 3-8 sub-skill files under `sub-skills/`.',
      ].join(' '),
      fields: [
        {
          type: 'number',
          id: 'maxSkills',
          label: 'Maximum number of skills to generate',
          description:
            'Cap on top-level skills. The LLM may produce fewer if the codebase is small.',
          default: DEFAULT_MAX_SKILLS,
          min: 1,
          max: HARD_MAX_SKILLS,
          step: 1,
        },
        {
          type: 'textarea',
          id: 'domainHints',
          label: 'Domain hints for the LLM (optional)',
          description: [
            'List capabilities you know exist in this codebase, one per line — the LLM treats them as hints,',
            'not requirements. Leave blank to let the LLM discover everything.',
            '',
            'Examples (for a CLI wrapper project):',
            '- parallel session detection',
            '- PTY child process management',
            '- rate-limit warnings from upstream',
          ].join('\n'),
          rows: 6,
          placeholder: 'one domain hint per line, or leave blank',
        },
      ],
      submitLabel: 'Generate skills',
    };
  },

  llm: {
    requiredCapabilities: ['tool_use', 'file_write'],
    // Deterministic mode runs the bulk generation in PARALLEL via agentMining at
    // iteration 0, so skip the sequential bulk llm call there. Iterations > 0 are the
    // loop's gap-fill for any capability the parallel batch missed — let llm run then.
    // Discovery mode (no fixed list to parallelize) always runs llm.
    skipIf: ({ detected, formValues, iteration }) =>
      filterCatalogSkillDirs(
        (detected as SkillGenDetect).skillTargetDirs ?? [DEFAULT_PROJECT_SKILLS_DIR],
      ).length === 0 ||
      (computeDomainPlan(
        detected as SkillGenDetect,
        clampMaxSkills((formValues as { maxSkills?: number }).maxSkills),
      ).mode === 'deterministic' &&
        (iteration ?? 0) === 0),
    // Iteration 0 prompt; iterations > 0 use loop.buildIterationPrompt below. Each
    // pass asks for ONE skill so a single CLI invocation never blows the model's
    // output-token ceiling (the Amp max_tokens failure this step is chunked to fix).
    buildPrompt: (args) =>
      buildSkillPrompt(
        args.detected as SkillGenDetect,
        (args.formValues ?? {}) as Record<string, unknown>,
        [],
      ),
    timeoutMs: 60 * 60 * 1000,
    // No llm.retry: step-runner skips llm.retry for loop steps (they own their
    // re-dispatch counting). Flaky/empty passes are re-rolled inside the loop via
    // the consecutive-empty counter — see loop.shouldContinue + apply() below.
    bypassStub: () => ({
      skills: [
        {
          id: 'fixture-skill',
          title: 'Fixture skill',
          description:
            'Synthetic skill emitted by the bypass stub so smoke tests can exercise the full skill-write pipeline without a real CLI provider.',
          overview:
            'Smoke-test placeholder. Real skill generation is gated on a live LLM with file-reading tools.',
          subSkills: [
            {
              slug: 'fixture-leaf-a',
              name: 'fixture-skill-fixture-leaf-a',
              title: 'Fixture leaf A',
              description: 'Synthetic sub-skill A for smoke coverage.',
              summary: 'first sub-skill',
              body: '## Purpose\n\nSmoke-test sub-skill A.',
            },
            {
              slug: 'fixture-leaf-b',
              name: 'fixture-skill-fixture-leaf-b',
              title: 'Fixture leaf B',
              description: 'Synthetic sub-skill B for smoke coverage.',
              summary: 'second sub-skill',
              body: '## Purpose\n\nSmoke-test sub-skill B.',
            },
            {
              slug: 'fixture-leaf-c',
              name: 'fixture-skill-fixture-leaf-c',
              title: 'Fixture leaf C',
              description: 'Synthetic sub-skill C for smoke coverage.',
              summary: 'third sub-skill',
              body: '## Purpose\n\nSmoke-test sub-skill C.',
            },
          ],
        },
      ],
    }),
  },

  // Parallel bulk (deterministic only): one cli-exec per BUSINESS_LOGIC capability,
  // fanned out via the agent-mining barrier (read-only, no worktrees, capped by
  // MAX_PARALLEL_AGENTS). apply() ingests these at iteration 0; any capability whose
  // parallel call failed is gap-filled by the loop's sequential shrink-retry below.
  // Returns [] for discovery (no fixed list) and under test bypass, leaving the
  // llm + loop path to run unchanged.
  agentMining: {
    requiredCapabilities: ['tool_use', 'file_write'],
    // Onboarding authors skills from the repo's source; no runtime exists at this point.
    toolProfile: 'rag_only',
    timeoutMs: 60 * 60 * 1000,
    async selectAgents({ detected, formValues }): Promise<AgentMiningDispatch[]> {
      if (process.env.HAIVE_TEST_BYPASS_LLM === '1') return [];
      const det = detected as SkillGenDetect;
      if (filterCatalogSkillDirs(det.skillTargetDirs ?? [DEFAULT_PROJECT_SKILLS_DIR]).length === 0)
        return [];
      const fv = formValues as Record<string, unknown>;
      const maxSkills = clampMaxSkills((fv as { maxSkills?: number }).maxSkills);
      const plan = computeDomainPlan(det, maxSkills);
      if (plan.mode !== 'deterministic') return [];
      return plan.domains.map((capability, i) => ({
        // Unique per capability (task_step_agent_minings is keyed by (step, agentId)).
        agentId: `cap-${i}-${sanitizeSkillId(capability) ?? 'x'}`.slice(0, 120),
        agentTitle: capability,
        prompt: buildSkillPrompt(det, fv, [], 0, capability),
      }));
    },
  },

  // Chunked generation: one skill per LLM pass so a single CLI invocation never
  // exceeds the model's output-token ceiling (the Amp max_tokens failure). apply()
  // returns the CUMULATIVE library each pass, so the loop's final output is whole.
  loop: {
    // Generous ceiling; shouldContinue drives the real count. Allows up to the hard
    // skill cap plus in-loop re-rolls of flaky/empty passes. (resolveLoopBudget
    // falls through to this because the form field is `maxSkills`, not maxIterations.)
    maxIterations: HARD_MAX_SKILLS * 2 + 4,
    iterationPromptCoversFirstPass: true,
    buildIterationPrompt: ({ detected, formValues, previousIterations, truncationRetries }) =>
      buildSkillPrompt(
        detected as SkillGenDetect,
        formValues as Record<string, unknown>,
        previousIterations,
        truncationRetries ?? 0,
      ),
    shouldContinue: ({ applyOutput }) => {
      const out = applyOutput as SkillGenApply;
      if (out.mode === 'deterministic') {
        // One skill per capability; stop once every capability is covered.
        if (out.llmSkillCount >= out.targetCount) return false;
        if (out.lastBatchCount > 0) return true;
        // Dry pass with capabilities still uncovered: re-roll within budget.
        return out.consecutiveEmpty < MAX_EMPTY_PASSES;
      }
      // Discovery: bounded by maxSkills. The model signals done with an empty array.
      if (out.llmSkillCount >= out.maxSkills) return false;
      if (out.lastBatchCount > 0) return true;
      if (out.llmSkillCount >= 1) return false; // model says done and we have skills
      return out.consecutiveEmpty < MAX_EMPTY_PASSES; // nothing yet → re-roll
    },
  },

  async apply(ctx, args): Promise<SkillGenApply> {
    const values = args.formValues as { maxSkills?: number };
    const maxSkills = clampMaxSkills(values.maxSkills);

    const detected = args.detected as SkillGenDetect;
    const storedDirs = detected.skillTargetDirs ?? [DEFAULT_PROJECT_SKILLS_DIR];
    // Iteration is structural loop state: the same persisted targets are read on every pass.
    const refusalLogger = args.iteration === 0 ? ctx.logger : undefined;
    const targetDirs = filterCatalogSkillDirs(storedDirs, refusalLogger);
    const prior =
      (args.previousIterations.at(-1)?.applyOutput as SkillGenApply | undefined) ?? null;
    const storedIds = [
      ...(detected.bundleSkills ?? []).map((s) => s.id),
      ...(prior?.written ?? []).map((w) => w.id),
    ];
    const allowedIds = new Set(withoutUnsafeSkillIds(storedIds, refusalLogger));
    const refusalNote = skillTargetRefusalNote(storedDirs, storedIds);
    if (targetDirs.length === 0)
      return {
        summary:
          storedDirs.length > 0
            ? 'Every stored skill destination was refused; no skills were applied.'
            : 'The repository maintains no skill destinations.',
        ...(refusalNote ? { degradedNote: refusalNote } : {}),
        written: [],
        totalSubSkills: 0,
        droppedFromCap: 0,
        rejectedIds: [],
        droppedForSubSkills: [],
        maxSkills,
        mode: 'deterministic',
        targetCount: 0,
        lastBatchCount: 0,
        llmSkillCount: 0,
        consecutiveEmpty: 0,
      };

    // Deduped by id, keeping the LAST occurrence. `loadBundleSkills` does not deduplicate and
    // `custom_bundle_items` enforces uniqueness only per (bundle, source path), so two items can
    // declare one skill id. Both used to be written — the second overwriting the first — and both
    // landed in `written`, so every count derived from it was wrong: the skill total, the
    // sub-skill total, the log line, and the README index, which showed the skill as a repeated
    // row. Fixing them one at a time is what this replaced; this is the one place that makes a
    // duplicate impossible for all of them.
    //
    // LAST, not first, is what keeps it behaviour-preserving on disk: the later write is the one
    // whose bytes survived the overwrite, so the tree is byte-identical and the index now names
    // the entry that is actually there.
    const bundleSkills = [
      ...new Map(
        (detected.bundleSkills ?? []).filter((s) => allowedIds.has(s.id)).map((s) => [s.id, s]),
      ).values(),
    ];
    const plan = computeDomainPlan(detected, maxSkills);

    // Prior cumulative state — each loop pass extends the previous one so the
    // loop's final output is the complete library. Iteration 0 has no prior.
    const priorWritten = (prior?.written ?? []).filter((w) => allowedIds.has(w.id));

    const priorNotWritten = prior?.notWritten ?? [];

    // Ids already on disk: bundle ids + everything prior passes wrote or left.
    const seenIds = new Set<string>([
      ...bundleSkills.map((s) => s.id),
      ...priorWritten.map((w) => w.id),
      ...priorNotWritten.map((n) => n.skillId),
    ]);

    // This pass asked for ONE new skill. Accept it only if new, valid, sub-skill-
    // bearing, and under the LLM cap. Empty/duplicate/zero-sub-skill output is a
    // dry pass — the loop re-rolls or stops (shouldContinue + give-up check below)
    // instead of throwing, since loop steps get no llm.retry.
    let llmSkillCount = prior?.llmSkillCount ?? 0;
    let droppedFromCap = prior?.droppedFromCap ?? 0;
    const rejectedThisPass: string[] = [];
    const droppedForSubSkillsThisPass: string[] = [];
    const accepted: SkillEntry[] = [];
    // Candidate skills for this pass. Iteration 0 in deterministic mode comes from the
    // parallel agentMining batch (one result per capability); the loop's sequential
    // gap-fill (iterations > 0) and discovery mode come from llmOutput. Mining results
    // are ingested only at iteration 0 — on later passes they are already in
    // prior.written and would just dedup-reject.
    const candidates: SkillEntry[] = [];
    if (args.iteration === 0) {
      for (const r of args.agentMiningResults ?? []) {
        if (r.status === 'done') candidates.push(...parseSkillEntries(r.output ?? r.rawOutput));
      }
    }
    candidates.push(...parseSkillEntries(args.llmOutput ?? null));
    for (const entry of candidates) {
      const cleanId = sanitizeSkillId(entry.id);
      if (!cleanId) {
        rejectedThisPass.push(String(entry.id));
        continue;
      }
      if (seenIds.has(cleanId)) {
        rejectedThisPass.push(`${entry.id} (duplicate of ${cleanId})`);
        continue;
      }
      // Zero sub-skills = the truncation/under-production signal the prompt forbids.
      if (!hasSubSkills(entry)) {
        droppedForSubSkillsThisPass.push(cleanId);
        continue;
      }
      if (llmSkillCount >= maxSkills) {
        droppedFromCap += 1;
        rejectedThisPass.push(`${entry.id} (over maxSkills cap of ${maxSkills})`);
        continue;
      }
      seenIds.add(cleanId);
      accepted.push({ ...entry, id: cleanId });
      llmSkillCount += 1;
    }

    // Bundle skills are user-supplied and written once, on the first pass.
    const toWrite: SkillEntry[] = args.iteration === 0 ? [...bundleSkills, ...accepted] : accepted;

    // Render + write each new skill (and the bundle on pass 0) to every target dir.
    const newWritten: SkillGenApply['written'] = [];
    // Seeded from the prior pass for the same reason `written` is: each pass returns the
    // CUMULATIVE library, and a skill an earlier pass wrote is never rewritten by a later one
    // (`toWrite` holds only newly accepted ids), so its hash stays valid and must survive.
    const skillHashes: Record<string, string> = { ...(prior?.skillHashes ?? {}) };
    const skillSubSkillHashes: Record<string, Record<string, string>> = {
      ...(prior?.skillSubSkillHashes ?? {}),
    };
    let newSubSkills = 0;
    const notWritten = [...priorNotWritten];
    // Before the first write: what each index must hold to have nobody's edit in it.
    const diskIndexes = new Map<string, string | undefined>();
    for (const dir of targetDirs) diskIndexes.set(dir, await diskIndexHash(ctx.repoPath, dir));
    for (const entry of toWrite) {
      const skillMd = skillToMarkdown(entry);
      const subs = sanitizeSubSkills(entry);
      const renderedSubs = subs.map((sub) => ({
        slug: sub.slug,
        content: subSkillToMarkdown(entry.id, sub),
      }));
      // Hashed from the strings that are written, which every mirror dir receives identically.
      const skillHash = sha256Hex(normalizeContent(skillMd));
      const subHashes = Object.fromEntries(
        renderedSubs.map((rs) => [rs.slug, sha256Hex(normalizeContent(rs.content))]),
      );
      const aboutToWrite = writeHashes(entry.id, skillHash, subHashes);
      const known = await skillHashesFor(ctx.db, ctx.taskId, ctx.repoPath, targetDirs, entry.id);
      const reason = await whyNotWritable(ctx.repoPath, targetDirs, entry.id, known, aboutToWrite);
      if (reason !== null) {
        notWritten.push({ skillId: entry.id, reason });
        continue;
      }

      const record = {
        dirs: targetDirs,
        id: entry.id,
        slugs: renderedSubs.map((rs) => rs.slug),
        description: entry.description,
        skillHash,
        subSkillHashes: subHashes,
      };
      // Recorded first, so a write cut short is still provably Haive's.
      await recordSkillOwnership(ctx, record);

      // Judged again on each file replaced: one saved since the check stays.
      const accept = skillFileAccept(known, aboutToWrite);
      const mirrored: string[] = [];
      const saved: string[] = [];
      let primaryPath = '';
      for (const targetDir of targetDirs) {
        const parts = targetDir.split('/').filter((p) => p.length > 0);
        const { wrote, left } = await writeSkillMirror(
          ctx,
          targetDir,
          { id: entry.id, description: entry.description, skillMd, subs: renderedSubs },
          accept,
        );
        saved.push(...left);
        if (!wrote) continue;
        mirrored.push(targetDir);
        if (!primaryPath) primaryPath = path.join(ctx.repoPath, ...parts, entry.id, 'SKILL.md');
      }
      if (saved.length > 0) {
        notWritten.push({
          skillId: entry.id,
          reason: `saved while generation ran: ${saved.map(codeSpan).join(', ')}`,
        });
      }
      if (mirrored.length === 0) continue;

      newSubSkills += renderedSubs.length;
      skillHashes[entry.id] = skillHash;
      if (renderedSubs.length > 0) skillSubSkillHashes[entry.id] = subHashes;
      newWritten.push({
        id: entry.id,
        title: entry.title,
        description: entry.description,
        filePath: primaryPath,
        mirroredDirs: mirrored,
        subSkillCount: renderedSubs.length,
        subSkillSlugs: renderedSubs.map((rs) => rs.slug),
      });
    }

    const written = [...priorWritten, ...newWritten];

    // Rebuild the README index from the cumulative set every pass (deterministic,
    // code-only, no tokens) so it stays complete as skills accrue.
    // Keyed by dir and NOT seeded from the prior pass: unlike a skill file, this one is rewritten
    // from the cumulative set on every pass, so only the last pass's bytes are on disk. An earlier
    // hash would name content that no longer exists.
    const skillReadmeHashes: Record<string, string> = {};
    const keptReadmeDirs: string[] = [];
    // A skill left as it is belongs in the index too, where the commit will hold it: a committed
    // index must not link a file the commit leaves out.
    const unlisted = new Set<string>();
    let readmeRecords: ReturnType<typeof loadHaiveReadmeHashes> | undefined;
    const knownReadmes = () => (readmeRecords ??= loadHaiveReadmeHashes(ctx.db, ctx.taskId));
    if (written.length > 0) {
      // A Retry nulls the output, so the skills an earlier run wrote are known only by record.
      const recorded = await loadSkillWrites(ctx.db, ctx.taskId).catch((err) => {
        ctx.logger.warn({ err }, 'earlier skill writes could not be read for the index');
        return [];
      });
      const writtenIds = new Set(written.map((w) => w.id));
      const kept = new Set(notWritten.map((n) => n.skillId).filter((id) => !writtenIds.has(id)));
      const indexable =
        kept.size > 0 ? await indexableSkillFiles(ctx, targetDirs, [...writtenIds]) : null;
      for (const targetDir of targetDirs) {
        const parts = targetDir.split('/').filter((p) => p.length > 0);
        // Bound rather than passed inline, so the bytes that go to disk are the bytes hashed.
        const rows = written.map((w) => ({
          id: w.id,
          title: w.title,
          description: w.description,
        }));
        const earlier = new Map(
          recorded
            .filter((r) => r.dirs.includes(targetDir) && !writtenIds.has(r.id))
            .map((r) => [r.id, r.description]),
        );
        for (const [id, description] of earlier) {
          if (!isSkillPathId(id)) continue;
          const skillMdRel = [...parts, id, 'SKILL.md'].join('/');
          const entry = await lstatNoFollow(ctx.repoPath, skillMdRel, { rethrow: RESOURCE_LIMITS });
          if (entry?.kind === 'file') rows.push({ id, title: id, description });
        }
        const uncommitted: string[] = [];
        const disk = kept.size > 0 ? await readDiskSkillSummaries(ctx.repoPath, targetDir) : [];
        for (const skill of disk) {
          if (!kept.has(skill.id) || rows.some((r) => r.id === skill.id)) continue;
          const held =
            indexable === null ||
            indexable.has(`${targetDir}/${skill.id}/SKILL.md`) ||
            // A submodule: HEAD tracks the skill's directory itself.
            indexable.has(`${targetDir}/${skill.id}`);
          if (held) rows.push(skill);
          else uncommitted.push(skill.id);
        }
        const readme = skillsReadmeMarkdown(rows, targetDir);
        const previous = [prior?.skillReadmeHashes?.[targetDir], diskIndexes.get(targetDir)];
        if (!(await mayReplaceReadme(ctx.repoPath, targetDir, readme, knownReadmes, previous))) {
          keptReadmeDirs.push(targetDir);
          continue;
        }
        const readmeHash = sha256Hex(normalizeContent(readme));
        await recordSkillIndexWrite(ctx, targetDir, readmeHash);
        if (!(await replaceHaiveReadme(ctx.repoPath, targetDir, readme, knownReadmes, previous))) {
          keptReadmeDirs.push(targetDir);
          continue;
        }
        const readmeRel = [...parts, 'README.md'].join('/');
        await recordCommitBytes(ctx, readmeRel, commitBytesOf(readme), '09_5');
        skillReadmeHashes[targetDir] = readmeHash;
        for (const id of uncommitted) unlisted.add(id);
      }
    }

    const lastBatchCount = accepted.length;
    const consecutiveEmpty = lastBatchCount > 0 ? 0 : (prior?.consecutiveEmpty ?? 0) + 1;
    const droppedForSubSkills = [
      ...(prior?.droppedForSubSkills ?? []),
      ...droppedForSubSkillsThisPass,
    ];
    const rejectedIds = [...(prior?.rejectedIds ?? []), ...rejectedThisPass];
    const totalSubSkills = (prior?.totalSubSkills ?? 0) + newSubSkills;

    // Give-up / floor enforcement: a dry pass after the re-roll budget is spent.
    // Loop steps get no llm.retry, so throwing here fails the step (the desired
    // terminal outcome) only when nothing usable was produced, or the
    // BUSINESS_LOGIC.md coverage floor (>=3 capabilities -> >=3 skills) is unmet.
    // Otherwise return the cumulative library and let shouldContinue stop the loop.
    //
    // "Otherwise" is where the silence was. A run that clears the floor of 3 but stops well
    // short of the capability list ends `done` with nothing said, and the shortfall was
    // readable only by comparing two numbers in the persisted output that nothing compares.
    // The note is computed only on this terminal branch, never mid-loop, because a pass that
    // is merely not finished yet is not a degradation.
    let coverageNote: string | undefined;
    if (lastBatchCount === 0 && consecutiveEmpty >= MAX_EMPTY_PASSES) {
      const targetCount = plan.mode === 'deterministic' ? plan.domains.length : 0;
      if (targetCount > 0 && llmSkillCount < targetCount) {
        coverageNote =
          `Skill generation stopped after ${consecutiveEmpty} empty passes with ` +
          `${llmSkillCount} of ${targetCount} business capabilities covered. The uncovered ` +
          `ones have no skill — treat them as un-documented rather than simple.`;
      }
      if (written.length === 0 && notWritten.length === 0) {
        const onDisk = new Set<string>();
        if (isEmptySkillsReply(args.llmOutput)) {
          for (const dir of targetDirs) {
            for (const s of await readDiskSkillSummaries(ctx.repoPath, dir)) onDisk.add(s.id);
          }
        }
        if (onDisk.size === 0) {
          throw new SkillGenParseError(
            'Skill generation produced no skills after repeated empty passes — surface failure.',
          );
        }
        coverageNote = `No new skill was proposed. Kept the skills already on disk: ${[...onDisk]
          .map(codeSpan)
          .join(', ')}.`;
      }
      const minSkills = plan.mode === 'deterministic' ? Math.min(3, plan.domains.length) : 0;
      if (minSkills > 0 && llmSkillCount < minSkills) {
        throw new SkillGenParseError(
          `Only ${llmSkillCount} skill(s) generated but the project has ` +
            `${(detected.requiredDomains ?? []).length} business capabilities ` +
            `(minimum ${minSkills}) — surface failure for fuller coverage.`,
        );
      }
    }

    const keptNote =
      notWritten.length > 0
        ? `Left as they are, not written by Haive: ${notWritten
            .map((n) => `${codeSpan(n.skillId)} (${n.reason})`)
            .join('; ')}.`
        : '';
    const unlistedNote =
      unlisted.size > 0
        ? `Not in the skills index, as the onboarding commit does not hold them: ${[...unlisted]
            .map(codeSpan)
            .join(', ')}.`
        : '';
    const degradedNote =
      [refusalNote, coverageNote, keptNote, unlistedNote, keptReadmeNote(keptReadmeDirs)]
        .filter(Boolean)
        .join(' ') || undefined;

    ctx.logger.info(
      {
        iteration: args.iteration,
        mode: plan.mode,
        newThisPass: lastBatchCount,
        totalWritten: written.length,
        llmSkillCount,
        totalSubSkills,
        consecutiveEmpty,
        droppedFromCap,
      },
      'skill-generation loop pass written',
    );

    // Lifted verbatim into the step's "What the agent did" panel by `resolveCuratedSummary`, so
    // this recap costs no CLI call — the runner skips `maybeEnqueueStepSummary` entirely once a
    // step emits one. Computed from the CUMULATIVE output, which is what makes it correct on a
    // loop step: the runner returns before the curated-summary block on any pass that requested
    // continuation, so only the final pass ever writes `task_steps.summary`.
    //
    // The caveat channel is separate and deliberately NOT repeated here: `degradedNote` is its
    // own column, written beside `summary` on the same finalize.
    // `droppedFromCap` is deliberately NOT added: an over-cap candidate increments it AND is
    // pushed to `rejectedThisPass`, which `rejectedIds` carries — so summing both counts every
    // capped skill twice. `droppedForSubSkills` has no such overlap; it is built from its own
    // list and those candidates never reach the rejected branch.
    const droppedCount = droppedForSubSkills.length + rejectedIds.length;
    // "Wrote", not "Generated", and the split named whenever bundles contributed: iteration 0
    // prepends the repository's own `bundleSkills` to `toWrite`, so `written` holds imported
    // skills as well as model-made ones and calling the total "generated" credits the model with
    // the user's own library. `llmSkillCount` is the generated subset, cumulative and excluding
    // bundles. The parenthetical is omitted when nothing was imported, so the ordinary run reads
    // as plainly as it did.
    // Plain `written.length`, deliberately, now that `bundleSkills` is deduped at the top: a
    // second guard here would keep this number right while the README index and the sub-skill
    // total went wrong, which hides a broken dedupe behind the most visible surface. One
    // structural fix, and the duplicate-id case asserts all of these together.
    const writtenCount = written.length;
    const bundleIds = new Set(bundleSkills.map((s) => s.id));
    const importedCount = written.filter((w) => bundleIds.has(w.id)).length;
    const composition =
      importedCount > 0
        ? ` (${writtenCount - importedCount} generated, ${importedCount} imported)`
        : '';
    const summary =
      `Wrote ${writtenCount} skill(s)${composition} with ${totalSubSkills} sub-skill(s), ` +
      `mirrored into ${targetDirs.length} CLI skills ` +
      `${targetDirs.length === 1 ? 'directory' : 'directories'}.` +
      (droppedCount > 0 ? ` ${droppedCount} candidate(s) were dropped.` : '') +
      (keptNote ? ` ${keptNote}` : '');

    return {
      summary,
      totalSubSkills,
      droppedFromCap,
      rejectedIds,
      droppedForSubSkills,
      maxSkills,
      mode: plan.mode,
      targetCount: plan.mode === 'deterministic' ? plan.domains.length : 0,
      lastBatchCount,
      llmSkillCount,
      consecutiveEmpty,
      ...(degradedNote ? { degradedNote } : {}),
      ...(notWritten.length > 0 ? { notWritten } : {}),
      ...(keptReadmeDirs.length > 0 ? { keptReadmeDirs } : {}),
      // `written` and the hash tables still come LAST, though the pressure that put them there is
      // gone: with a curated `summary` above, `maybeEnqueueStepSummary` never runs for this step
      // and nothing slices this object to 4,000 characters any more. Left in place because the
      // order costs nothing and the day someone removes the summary it matters again.
      written,
      ...(Object.keys(skillHashes).length > 0 ? { skillHashes } : {}),
      ...(Object.keys(skillSubSkillHashes).length > 0 ? { skillSubSkillHashes } : {}),
      ...(Object.keys(skillReadmeHashes).length > 0 ? { skillReadmeHashes } : {}),
    };
  },
};

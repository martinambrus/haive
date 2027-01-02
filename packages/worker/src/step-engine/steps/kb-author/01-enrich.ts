import { globalKbCallOptions } from '@haive/shared/global-kb';
import { LOG_DETAILS_ONLY, safeErrorDetails } from '@haive/shared/logger';
import { and, desc, eq, inArray, isNull, ne, sql } from 'drizzle-orm';
import { schema } from '@haive/database';
import {
  FACET_DIMENSIONS,
  normalizeFacets,
  normalizeGlobalKbDescription,
  globalKbEntries,
  resolveGlobalKbSettings,
  withGlobalKb,
  type GlobalKbFacets,
} from '@haive/shared/global-kb';
import type { StepContext, StepDefinition } from '../../step-definition.js';
import { RetryableParseError } from '../../step-definition.js';
import { parseJsonLoose } from '../_fenced-json.js';
import { collapseToLine } from '../_untrusted-repo.js';
import {
  confirmSupersedeByEmbedding,
  SUPERSEDE_CANDIDATE_LIMIT,
} from '../_global-kb-similarity.js';
import {
  GLOBAL_KB_STEP_DEADLINE_MS,
  globalKbTopicKey,
  inheritDescription,
} from '../_global-kb-promote.js';
import {
  bodyUsesRepoSymbol,
  collectRepoBasenames,
  collectRepoSymbols,
} from '../onboarding/08-knowledge-acquisition.js';
import { scrubCitations, type ScrubbedBlock } from './_citation-scrub.js';
import { retrievalGuidanceLines } from '../_retrieval-guidance.js';

// Global-KB authoring. The task is created by the global-kb enrich endpoint with a
// cliProviderId and metadata.globalKbEntryId pointing at a `skeleton` entry whose body is the
// author's free-text notes; the model turns those notes into a reusable house standard and
// decides whether the rule already exists (update) or is new (insert). Form-less:
// detect -> llm -> apply.
//
// A repository is OPTIONAL and is only ever a place to SEE the rule obeyed or broken. It is
// not the subject: the article is retrieved by other projects, so it must carry no file paths,
// symbols, line numbers or counts from the codebase that happened to be open. MEASURED on
// entry b15eebfb — authored against a Drupal 7 repo from notes about a Drupal 8+ rule, it came
// out as an audit of that one repo (`sites/all/themes/.../img/`, "the 122 PNG icons",
// "currently 2 hits") scoped `frameworkMajor: ["7"]`, which is precisely the set of projects
// the rule does NOT apply to.
//
// Facets describe the RULE. The author may state them up front, and what they state wins:
// asking the prompt was already tried and produced the "7" above. Every result is a DRAFT —
// the shared store is not a place for unreviewed writing.

const CATEGORIES = [
  'general',
  'tech_pattern',
  'anti_pattern',
  'best_practice',
  'quick_reference',
] as const;
type Category = (typeof CATEGORIES)[number];

/** The dimensions this step may write. The SAME list retrieval filters on — a dimension written
 *  here but absent there would scope an entry by something nothing reads. */
const FACET_DIMS = FACET_DIMENSIONS;

/** Cap on existing entries fed to the model for de-dup. House standards are a
 *  small corpus; if it ever grows past this we log rather than silently drop. */
const EXISTING_LIMIT = 200;

interface ExistingEntry {
  id: string;
  title: string;
  category: string;
  facets: GlobalKbFacets;
  excerpt: string;
}

export interface KbAuthorDetect {
  entryId: string | null;
  namespace: string;
  // User-set title — authoritative, the LLM does not derive its own.
  title: string;
  seedText: string;
  existing: ExistingEntry[];
  /** Whether a repository is checked out for this run. ANCHORED mode reads one to see the
   *  pattern in practice; repo-less writes from the notes alone. Decides which preamble the
   *  prompt gets and whether the retrieval block is spliced at all — with nothing on disk,
   *  telling the model to search a repo sends it after files that do not exist. */
  hasRepo: boolean;
  /** Scope the AUTHOR stated when creating the entry. Authoritative: these dimensions are
   *  merged over whatever the model returns, because asking a prompt nicely is exactly what
   *  produced a Drupal-8+ rule scoped to `frameworkMajor: ["7"]`. */
  authorFacets: GlobalKbFacets;
  /** The one-line description the AUTHOR stated, which wins over the model's. Absent on a payload
   *  persisted before descriptions existed, which reads as none stated. */
  authorDescription?: string | null;
}

interface KbAuthorApply {
  entryId: string | null;
  /** Never 'active': every article is reviewed before it reaches the shared store. */
  status: 'draft' | 'skipped';
  mode: 'new' | 'update';
  sections: number;
  /** Blocks removed for citing a real codebase. Reported so the removal is VISIBLE at review —
   *  a draft that silently lost its evidence reads as a thin article, not as a stripped one. */
  scrubbed?: ScrubbedBlock[];
}

interface Enrichment {
  mode?: string;
  targetId?: string;
  title?: string;
  category?: string;
  facets?: GlobalKbFacets;
  description?: unknown;
  body?: string;
}

async function loadTaskAnchor(ctx: StepContext): Promise<{
  entryId: string | null;
  hasRepo: boolean;
  authorFacets: GlobalKbFacets | null;
  authorDescription: string | null;
}> {
  const task = await ctx.db.query.tasks.findFirst({
    where: eq(schema.tasks.id, ctx.taskId),
    columns: { metadata: true, repositoryId: true },
  });
  const md = task?.metadata as {
    globalKbEntryId?: string;
    authorFacets?: GlobalKbFacets;
    authorDescription?: string | null;
  } | null;
  // ANCHORED vs repo-less is the task's own repositoryId, not `ctx.repoPath`: a repo-less task
  // still has a repoPath — an empty scratch workspace — so the path cannot answer this.
  // The author's OWN scope, recorded at creation. Read from the task and NOT from the entry,
  // because apply() overwrites the entry's facets with the MERGED result — so on a retry the
  // entry reports the model's inferred scope as if the author had stated it, `mergeAuthorFacets`
  // then forces those values over the new answer, and retrying to correct a wrong inferred scope
  // is the one thing that cannot work. The task row is immutable here; the entry is not.
  //
  // `null` means the task predates the record, where reading the entry is exactly the behaviour
  // it had. No backfill: for an entry that has already been enriched the author's original values
  // are gone, and recording the merged ones would assert something false.
  return {
    entryId: md?.globalKbEntryId ?? null,
    hasRepo: task?.repositoryId != null,
    authorFacets: md?.authorFacets ?? null,
    authorDescription: md?.authorDescription ?? null,
  };
}

export function buildEnrichPrompt(detected: KbAuthorDetect): string {
  const existing = detected.existing.length
    ? detected.existing
        .map((e) => {
          const stack = [...(e.facets.framework ?? []), ...(e.facets.frameworkMajor ?? [])].join(
            ' ',
          );
          // One entry per LINE, and every field is stored text: a line break in any of
          // them forges an entry as well as breaking the shape.
          return [
            `- id: ${e.id}`,
            `  title: ${collapseToLine(e.title)}`,
            `  category: ${e.category}`,
            stack ? `  stack: ${collapseToLine(stack)}` : '',
            `  excerpt: ${collapseToLine(e.excerpt)}`,
          ]
            .filter(Boolean)
            .join('\n');
        })
        .join('\n')
    : '(none yet)';
  const scope = Object.entries(detected.authorFacets)
    .filter(([, v]) => Array.isArray(v) && v.length > 0)
    .map(([dim, v]) => `- ${dim}: ${(v as string[]).join(', ')}`);
  return [
    'You document reusable house standards for a global, cross-project knowledge base.',
    'The article you write is retrieved by OTHER projects — different frameworks, different',
    'layouts, different file names from anything you can see from here.',
    '',
    ...(detected.hasRepo
      ? [
          'A repository is checked out at the working directory. It is where you can SEE this rule',
          'obeyed or broken — it is NOT the subject of the article. Read it to understand how the',
          'pattern is used, then write a rule that holds for a project sharing none of its files.',
          'Web access only if network egress is permitted; if a fetch fails, do not assume it.',
        ]
      : [
          'NO repository is checked out, because this rule is not about any one codebase. Write it',
          "from the author's notes below. Web access only if network egress is permitted.",
        ]),
    '',
    '## The title (user-set — write the article under THIS exact title; do not change it)',
    detected.title || '(untitled)',
    '',
    "## The author's notes (free text — the house rule to capture)",
    detected.seedText || '(empty)',
    '',
    ...(scope.length
      ? [
          '## The scope the author set (AUTHORITATIVE — do not narrow or widen it)',
          ...scope,
          'These dimensions are already decided. Fill in only the ones missing below — and where',
          'the author named a technology without pinning its version, the rule covers EVERY',
          'version of it, so leave that version dimension out rather than inferring one.',
          '',
        ]
      : []),
    '## Existing house rules (for de-duplication)',
    existing,
    '',
    ...(detected.hasRepo
      ? ['## How to find the code — follow this order', ...retrievalGuidanceLines(), '']
      : []),
    '## What the article must look like',
    '- A reader who cannot see any repository must be able to apply it.',
    '- NEVER cite a file path, a file name, a symbol from a real codebase, a line number or a',
    '  count of occurrences. Those belong to ONE project at ONE moment: they mean nothing in the',
    '  next project and they are wrong in this one as soon as a file is renamed.',
    '  This bans MEASURING the repository, not using numbers. "This codebase has 122 inline',
    '  icons" is a fact about one checkout and is forbidden; "eight icons per card at ~800 bytes',
    '  each is ~2.4 KB per cached copy" is reasoning any reader can apply to their own project',
    '  and is exactly what makes a rule land. When a figure is illustrative, say so.',
    '- Show the pattern with SHORT, self-contained code examples, abstracted or invented. An',
    '  example carries HOW the pattern looks, never WHERE it was seen.',
    '- Give both sides, in this order: a `## The wrong way` section, then `## The right way`.',
    '  The wrong way is what a reader must recognise in their own code before the rule means',
    '  anything, so put a `// ANTI-PATTERN — do not copy` comment INSIDE its code fence.',
    '  Ending on the right way leaves the correct form as the last thing read.',
    '- The one-line DESCRIPTION says what the rule states and when it applies, so a model can',
    '  decide from a list of titles whether to read the article. It is shown to every project the',
    '  rule matches, so the same ban holds: no file path, file name, symbol, line number, project',
    '  name or count taken from a real codebase.',
    '',
    '## Your task',
    ...(detected.hasRepo
      ? [
          '1. Read the code the notes point at — to understand the pattern and how it is misused,',
          '   not to quote it. Nothing you read gets cited in the article.',
        ]
      : ['1. Work the rule out from the notes and from what you know of the technology.']),
    '2. Decide the SCOPE: which technologies does this rule actually apply to? Name the base',
    // "postgres", not "postgresql": the example has to be the token a PROJECT reports, or the
    // prompt teaches the one spelling `buildFacetClause` can never overlap (`01-env-detect.ts`
    // canonicalises it). `normalizeFacets` now aliases it too, so this is belt AND braces.
    '   technology (e.g. "drupal", "postgres", "php"). Add a MAJOR version ONLY when the rule',
    '   is genuinely specific to it — a rule that holds across majors must NOT name one, because',
    '   naming a dimension RESTRICTS the entry to it and an omitted dimension applies to all.',
    '   `drupal` with no major covers every Drupal major, 7 included; a rule that does not hold on 7',
    '   must list the majors it does hold on.',
    ...(detected.hasRepo
      ? [
          '   Do NOT read the scope off the repository in front of you. What it happens to have',
          '   installed is not what the rule applies to — a rule about Drupal 8+ seen in a Drupal 7',
          '   codebase is still a Drupal 8+ rule.',
        ]
      : []),
    '3. If web access is available, consult official docs to fill gaps.',
    '4. Decide whether this rule already exists above. If it is the SAME rule (same topic / module /',
    '   scope) as one listed, set mode="update" and targetId to that id — you will REPLACE it with a',
    '   complete, improved article that incorporates the new notes. Otherwise set mode="new".',
    `5. Pick the best CATEGORY (one of: ${CATEGORIES.join(', ')}), the FACETS and a one-line`,
    '   DESCRIPTION, then write the full, self-contained markdown article BODY under the user-set',
    '   title above.',
    '',
    '## Output — emit EXACTLY ONE fenced ```json block and nothing else:',
    '```json',
    '{',
    '  "mode": "new" | "update",',
    '  "targetId": "<the existing id when mode=update; omit otherwise>",',
    '  "category": "<one of the categories listed above>",',
    '  "facets": {',
    '    "framework": ["<e.g. drupal — omit the major unless the rule needs it>"],',
    '    "frameworkMajor": ["<e.g. 11 — ONLY for a rule that is specific to that major>"],',
    '    "language": ["<e.g. php>"],',
    '    "phpMajor": ["<e.g. 8 — only for a rule specific to it>"],',
    '    "nodeMajor": ["<e.g. 22 — only for a rule specific to it>"],',
    '    "database": ["<e.g. mysql or mariadb — for datastore-only rules>"],',
    '    "dbMajor": ["<e.g. 10 — only for a rule specific to it>"],',
    '    "packages": ["<name@major, e.g. drupal/paragraphs@8>"],',
    '    "tags": ["<free-form, e.g. performance>"]',
    '  },',
    '  "description": "<ONE line, at most 300 characters: what the rule says and when it applies>",',
    '  "body": "<the full markdown article>"',
    '}',
    '```',
    'Facets describe the RULE, not any codebase. Omit every dimension the rule does not depend',
    'on — an omitted dimension means it applies to all values of that dimension, which is what',
    'makes an entry reachable from the projects that need it. Major versions only.',
  ].join('\n');
}

export function parseEnrichment(raw: unknown): Enrichment | null {
  let text: string | null = null;
  if (typeof raw === 'string') {
    text = raw;
  } else if (raw && typeof raw === 'object') {
    const o = raw as Record<string, unknown>;
    // Already-structured output (e.g. the bypass stub) — take it as-is.
    if (typeof o.body === 'string') return o as Enrichment;
    if (typeof o.result === 'string') text = o.result;
    else if (typeof o.text === 'string') text = o.text;
    else text = JSON.stringify(o);
  }
  if (!text) return null;
  const parsed = parseJsonLoose(text);
  if (parsed == null) return null;
  return parsed as Enrichment;
}

/** Sanitize the LLM's facets to clean string sets per known dimension. */
/** The author's stated scope overlaid on the model's, dimension by dimension.
 *
 *  A REPLACE per dimension, not a union: the author saying "drupal" and the model saying
 *  "drupal 7" must not become "drupal, 7" — that is the over-scoping this exists to stop, and
 *  naming a dimension RESTRICTS the entry to it. Dimensions the author left blank are the
 *  model's to fill, which is the whole point of asking it.
 *
 *  Enforced HERE rather than in the prompt because the prompt already asked, politely, and got
 *  `frameworkMajor: ["7"]` on a rule the author wrote for Drupal 8+. */
/** Version dimensions that a broader dimension already covers.
 *
 *  Naming a technology and leaving its version blank is how the form says "every version of it"
 *  — an omitted dimension is exactly what retrieval reads as "applies to all". Without this the
 *  model's own guess survived in the subordinate slot, so an author who scoped `framework:
 *  ['drupal']` against a Drupal 7 checkout still got `frameworkMajor: ['7']` — the precise
 *  regression this whole step exists to stop, arriving through the field meant to prevent it.
 *
 *  Only a dimension the author actually stated clears its children, and an author who wants a
 *  version-specific rule still gets one by filling the version box themselves. */
const FACET_VERSION_CHILDREN: Partial<Record<keyof GlobalKbFacets, (keyof GlobalKbFacets)[]>> = {
  framework: ['frameworkMajor'],
  language: ['phpMajor', 'nodeMajor'],
  database: ['dbMajor'],
};

export function mergeAuthorFacets(
  authorFacets: GlobalKbFacets,
  modelFacets: GlobalKbFacets,
): GlobalKbFacets {
  const merged: GlobalKbFacets = { ...modelFacets };
  const stated = (dim: keyof GlobalKbFacets): boolean => {
    const v = authorFacets[dim];
    return Array.isArray(v) && v.length > 0;
  };
  for (const dim of FACET_DIMS) {
    if (stated(dim)) merged[dim] = [...(authorFacets[dim] as string[])];
  }
  for (const [parent, children] of Object.entries(FACET_VERSION_CHILDREN)) {
    if (!stated(parent as keyof GlobalKbFacets)) continue;
    for (const child of children) {
      if (!stated(child)) delete merged[child];
    }
  }
  return merged;
}

/** Keep only the known dimensions, and store them the way retrieval compares them.
 *  `normalizeFacets` owns that rule — jsonb `?|` is exact, so a model answering `Drupal` would
 *  be advertised by the digest and filtered out of rag_search. */
export function cleanFacets(llm?: GlobalKbFacets): GlobalKbFacets {
  return normalizeFacets(llm);
}

export function normCategory(c?: string): Category {
  return (CATEGORIES as readonly string[]).includes(c ?? '') ? (c as Category) : 'general';
}

/** What the author stated, else the model's proposal, which gets the body's citation scrub and is
 *  removed whole when it fails: a one-line block has nothing to keep. */
export async function resolveEnrichDescription(
  authored: string | null | undefined,
  proposed: unknown,
  scrubOptions: Parameters<typeof scrubCitations>[1],
): Promise<{ description: string | null; removed: ScrubbedBlock[] }> {
  const stated = normalizeGlobalKbDescription(authored);
  if (stated !== null) return { description: stated, removed: [] };
  const line = normalizeGlobalKbDescription(proposed);
  if (line === null) return { description: null, removed: [] };
  const { removed } = await scrubCitations(line, scrubOptions);
  return removed.length > 0 ? { description: null, removed } : { description: line, removed };
}

/** Decide where the article is written: an existing entry the model matched
 *  (honored only when its targetId is one we actually showed it) or the fresh
 *  skeleton. */
export function resolveWriteTarget(
  parsed: Enrichment | null,
  skeletonId: string,
  existingIds: ReadonlySet<string>,
): { isUpdate: boolean; targetId: string } {
  const isUpdate =
    parsed?.mode === 'update' && !!parsed.targetId && existingIds.has(parsed.targetId);
  return { isUpdate, targetId: isUpdate ? parsed!.targetId! : skeletonId };
}

export const kbAuthorEnrichStep: StepDefinition<KbAuthorDetect, KbAuthorApply> = {
  metadata: {
    id: '01-kb-enrich',
    workflowType: 'kb_author',
    index: 0,
    title: 'Knowledge base enrichment',
    description:
      'Reads the chosen repository to turn free-text house-rule notes into a version-scoped global KB entry — deriving the title, category, facets and description, then inserting a new entry or updating a matching one and activating it.',
    requiresCli: true,
  },

  async detect(ctx): Promise<KbAuthorDetect> {
    const { entryId, hasRepo, authorFacets, authorDescription } = await loadTaskAnchor(ctx);
    if (!entryId) throw new Error('kb_author task is missing metadata.globalKbEntryId');
    return withGlobalKb(
      ctx.db,
      async ({ db }) => {
        const entry = await db.query.globalKbEntries.findFirst({
          where: eq(globalKbEntries.id, entryId),
        });
        if (!entry) throw new Error(`global KB entry ${entryId} not found`);
        // An approval stops this: a retry would demote the entry, and a cancel would then delete it.
        const [demoted] = await db
          .update(globalKbEntries)
          .set({ status: 'enriching', updatedAt: new Date() })
          .where(and(eq(globalKbEntries.id, entryId), isNull(globalKbEntries.enforcedHash)))
          .returning({ id: globalKbEntries.id });
        if (!demoted) {
          throw new Error(
            `global KB entry ${entryId} carries an admin's approval as a house rule; enriching it again would demote it, so an admin has to remove that approval first`,
          );
        }
        const rows = await db
          .select({
            id: globalKbEntries.id,
            title: globalKbEntries.title,
            category: globalKbEntries.category,
            facets: globalKbEntries.facets,
            body: globalKbEntries.body,
          })
          .from(globalKbEntries)
          .where(
            and(
              eq(globalKbEntries.namespace, entry.namespace),
              inArray(globalKbEntries.status, ['active', 'draft']),
              ne(globalKbEntries.id, entryId),
            ),
          )
          .orderBy(desc(globalKbEntries.updatedAt), desc(globalKbEntries.id))
          .limit(EXISTING_LIMIT + 1);
        if (rows.length > EXISTING_LIMIT) {
          ctx.logger.warn(
            { count: rows.length },
            `global KB de-dup context capped at ${EXISTING_LIMIT} entries`,
          );
        }
        const existing: ExistingEntry[] = rows.slice(0, EXISTING_LIMIT).map((r) => ({
          id: r.id,
          title: r.title,
          category: r.category,
          facets: r.facets ?? {},
          excerpt: (r.body ?? '').slice(0, 400),
        }));
        return {
          entryId,
          namespace: entry.namespace,
          title: entry.title,
          seedText: entry.seedText ?? entry.body,
          existing,
          hasRepo,
          // Whatever the author stated when creating the entry. The skeleton is inserted with
          // `facets: {}` when they state nothing, so this is empty in that case and the model
          // decides every dimension. Taken from the TASK, which never changes; the entry's own
          // column is rewritten by apply() and so reports the model's scope on a retry.
          authorFacets: authorFacets ?? entry.facets ?? {},
          authorDescription,
        };
      },
      globalKbCallOptions({ signal: ctx.signal }, GLOBAL_KB_STEP_DEADLINE_MS),
    );
  },

  llm: {
    requiredCapabilities: ['tool_use'],
    buildPrompt: (args) => buildEnrichPrompt(args.detected as KbAuthorDetect),
    timeoutMs: 30 * 60 * 1000,
    bypassStub: (args) => {
      const d = args.detected as KbAuthorDetect;
      const title = d.title.trim() || 'Untitled house rule';
      return {
        mode: 'new',
        title,
        category: 'general',
        facets: {},
        body: `# ${title}\n\n${d.seedText}`,
      };
    },
    retry: { maxAttempts: 3, retryOn: (e) => e instanceof RetryableParseError },
  },

  async apply(ctx, args): Promise<KbAuthorApply> {
    const detected = args.detected as KbAuthorDetect;
    if (!detected.entryId) return { entryId: null, status: 'skipped', mode: 'new', sections: 0 };
    const skeletonId = detected.entryId;

    const parsed = parseEnrichment(args.llmOutput ?? null);
    if (!parsed && !args.isFinalLlmAttempt) {
      throw new RetryableParseError('kb enrichment output unparseable — retrying');
    }
    const title = detected.title.trim() || 'Untitled house rule';
    const category = normCategory(parsed?.category);
    const facets = mergeAuthorFacets(
      cleanFacets(detected.authorFacets),
      cleanFacets(parsed?.facets),
    );
    const body =
      parsed?.body && parsed.body.trim().length > 0
        ? parsed.body
        : `# ${title}\n\n${detected.seedText}`;

    // Last line of defence on "evidence is examples, never sources". The prompt asks for it;
    // this enforces it, because a leaked path is not a style slip — the article is retrieved by
    // every other project, where one repo's geography is noise at best.
    //
    // Anchored runs additionally check symbols DEFINED in that repo: a copied helper name is a
    // citation the path rules cannot see. Repo-less has neither a repo to resolve paths against
    // nor symbols to compare, so it scrubs line references only.
    let repoSymbols: Set<string> | undefined;
    let repoBasenames: Set<string> | undefined;
    if (detected.hasRepo) {
      try {
        repoSymbols = await collectRepoSymbols(ctx.repoPath, null);
        repoBasenames = await collectRepoBasenames(ctx.repoPath);
      } catch (err) {
        const details = safeErrorDetails(err);
        ctx.logger.warn({ entryId: skeletonId, ...details }, 'kb enrich: citation scan failed');
        const message = `KB enrichment could not scan the repository's own files for citations (${details.code ?? details.name}).`;
        const error = args.isFinalLlmAttempt
          ? new Error(`${message} Check repository access and retry.`)
          : new RetryableParseError(`${message} Retrying.`);
        // The runner logs the wrapper too. Keep the original cause out of its serialized message.
        throw Object.assign(error, { cause: err, [LOG_DETAILS_ONLY]: true });
      }
    }
    const scrubOptions = {
      repoPath: detected.hasRepo ? ctx.repoPath : null,
      repoSymbols,
      findSymbol: bodyUsesRepoSymbol,
      repoBasenames,
    };
    const scrub = await scrubCitations(body, scrubOptions);
    if (scrub.removed.length > 0) {
      ctx.logger.warn(
        {
          entryId: skeletonId,
          removed: scrub.removed.length,
          reasons: scrub.removed.map((r) => r.reason),
        },
        'kb enrich: removed blocks that cited a real codebase',
      );
    }
    // Scrubbing everything means the answer was a repo audit rather than a house rule — there
    // is no generic article under the citations. Restoring the raw text here is the one case
    // that must NOT happen: the guard would fail open exactly when the violation is total,
    // handing the shared store a draft that is nothing but citations, and its `scrubbed` list
    // would contradict the body the reviewer is shown.
    //
    // Retried first, on the same ladder the unparseable case uses a few lines up: the prompt
    // already asks for an abstracted rule, so another pass is a real chance rather than a
    // formality. On the final attempt it fails, the way a declared-but-missing KB body does —
    // publishing the wrong thing under a canonical name is worse than publishing nothing.
    if (scrub.body.trim().length === 0) {
      if (!args.isFinalLlmAttempt) {
        throw new RetryableParseError(
          'kb enrichment scrubbed to nothing — every block cited the anchor repo, retrying',
        );
      }
      throw new Error(
        'kb enrichment produced no publishable article: every block cited the anchor repository ' +
          `(${scrub.removed.length} removed, e.g. ${scrub.removed[0]?.reason ?? 'n/a'})`,
      );
    }
    const finalBody = scrub.body;
    const described = await resolveEnrichDescription(
      detected.authorDescription,
      parsed?.description,
      scrubOptions,
    );
    const scrubbed = [...scrub.removed, ...described.removed];

    // The model may flag this as an update of an existing rule; only honor a
    // targetId we actually showed it (else treat it as a new entry).
    const existingIds = new Set(detected.existing.map((e) => e.id));
    const intent = resolveWriteTarget(parsed, skeletonId, existingIds);
    const settings = await resolveGlobalKbSettings();

    // Decide supersede-vs-new under one transaction + a topic-scoped advisory lock
    // (mirrors promoteToGlobalKbDraft) so concurrent enriches for the same topic
    // serialize instead of each writing a blind duplicate. The dedup candidate set is
    // the model's proposed update target PLUS any entry that APPEARED SINCE this task's
    // detect snapshot (created by a concurrent enrich) — so the second of two racing
    // tasks sees the first's committed entry. Real embeddings (not the coarse lock key)
    // decide identity: a confirmed same-article match (>=0.72) records what it supersedes so
    // review can show the diff (the target is left untouched until the user activates);
    // anything else — or ollama unavailable — is simply a new entry, so a wrong match can
    // never overwrite a good article. topicKey is the lock key ONLY, never stored on
    // the entry, so enrich stays isolated from the promote path's topicKey dedup.
    const lockTopic = globalKbTopicKey(category, facets) ?? `kbauthor:${category}`;
    const { confirmedUpdate } = await withGlobalKb(
      ctx.db,
      async ({ db }) =>
        db.transaction(async (tx) => {
          const lockKey = `${detected.namespace}:${lockTopic}`;
          await tx.execute(
            sql`SELECT pg_advisory_xact_lock(hashtext('gkb_enrich'), hashtext(${lockKey}))`,
          );
          // Live entries newer than this task's detect snapshot (not already shown to the
          // model); capped for the embed batch. These catch a concurrent enrich's result.
          const appeared = await tx
            .select({
              id: globalKbEntries.id,
              status: globalKbEntries.status,
              title: globalKbEntries.title,
              body: globalKbEntries.body,
              description: globalKbEntries.description,
            })
            .from(globalKbEntries)
            .where(
              and(
                eq(globalKbEntries.namespace, detected.namespace),
                inArray(globalKbEntries.status, ['active', 'draft']),
                ne(globalKbEntries.id, skeletonId),
              ),
            )
            .orderBy(desc(globalKbEntries.updatedAt), desc(globalKbEntries.id))
            .limit(SUPERSEDE_CANDIDATE_LIMIT);
          const candidates = appeared.filter((c) => !existingIds.has(c.id));
          // Keep the model's proposed target in the running even if it's an older entry
          // outside the recent-window query above.
          if (intent.isUpdate && !candidates.some((c) => c.id === intent.targetId)) {
            const [tgt] = await tx
              .select({
                id: globalKbEntries.id,
                status: globalKbEntries.status,
                title: globalKbEntries.title,
                body: globalKbEntries.body,
                description: globalKbEntries.description,
              })
              .from(globalKbEntries)
              .where(
                and(
                  eq(globalKbEntries.id, intent.targetId),
                  eq(globalKbEntries.namespace, detected.namespace),
                ),
              )
              .limit(1);
            if (tgt) candidates.push(tgt);
          }
          // Confirm identity with real embeddings BEFORE letting anything supersede: the
          // coarse lock key groups a whole tech, so it can't decide the SAME article.
          const matchId =
            candidates.length > 0
              ? await confirmSupersedeByEmbedding(
                  { ollamaUrl: settings.ollamaUrl, embedModel: settings.embedModel },
                  // The SCRUBBED article, not the model's raw answer. `finalBody` is what gets
                  // saved and reviewed, and if scrubbing removed repo-specific material that
                  // dominated the original text, superseding on that text archives an existing
                  // entry over content nobody will ever see published.
                  `${title}\n\n${finalBody}`,
                  candidates.map((c) => ({
                    id: c.id,
                    status: c.status,
                    text: `${c.title}\n\n${c.body}`,
                  })),
                )
              : null;
          const isUpdate = matchId != null;
          // The SKELETON row carries the article either way. A confirmed match additionally
          // records what it supersedes, so review can show the diff; the target itself is left
          // untouched until the user activates.
          await tx
            .update(globalKbEntries)
            .set({
              title,
              category,
              facets,
              description: inheritDescription(
                described.description,
                candidates.find((c) => c.id === matchId)?.description,
              ),
              body: finalBody,
              // ALWAYS a draft. A brand-new article is the riskiest thing that enters a store
              // shared by every project, and it used to be the one case that skipped review
              // while an UPDATE — a change to something already reviewed — was held. That is
              // backwards, and it is what the endpoint's own contract says ("the user reviews +
              // activates the draft"). Activation embeds it, through the API's enqueueSync.
              status: 'draft',
              supersedesEntryId: matchId,
              embedStatus: 'pending',
              updatedAt: new Date(),
            })
            .where(eq(globalKbEntries.id, skeletonId));
          // Drop any vectors this entry still owns, IN THE SAME TRANSACTION as the demotion.
          //
          // "Drafts hold no vectors" is an invariant, and an invariant asserted in a comment is
          // how the retry path came to violate it. A NEW entry was never embedded, but a RETRIED
          // one was: a step that completed under the old auto-activate behaviour left its entry
          // `active` WITH chunks, and this update rewrites the body and demotes the row while
          // those chunks stay. Retrieval has no status predicate — `ragHybridSearch` filters on
          // namespace and facets, and the body expansion joins a chunk to its entry and returns
          // the entry's CURRENT body — so a survivor serves the new, explicitly unreviewed text
          // to every project.
          //
          // Atomic rather than enqueued or called afterwards, and that is the point: the body
          // change and the chunk removal commit together or not at all, so there is no window in
          // which the new text is live against old vectors, and no failure mode that leaves the
          // two disagreeing. A queue would have both. Both tables live on this connection, so the
          // transaction already spans them. Cheap and a no-op for a new entry, which owns none.
          await tx.execute(
            sql`DELETE FROM ai_rag_embeddings
               WHERE namespace = ${detected.namespace} AND entry_id = ${skeletonId}`,
          );
          return { confirmedUpdate: isUpdate };
        }),
      globalKbCallOptions({ signal: ctx.signal }, GLOBAL_KB_STEP_DEADLINE_MS),
    );

    if (intent.isUpdate && !confirmedUpdate) {
      ctx.logger.info(
        { skeletonId, proposedTargetId: intent.targetId },
        'kb enrich: update target not similarity-confirmed → writing as a new entry',
      );
    }

    // No embed here any more, and no reconciliation to chase either: the demotion above
    // removed this entry's chunks in the same transaction that wrote the draft. Activation
    // re-embeds through the API's enqueueSync.
    ctx.logger.info(
      { entryId: skeletonId, mode: confirmedUpdate ? 'update' : 'new', enriched: !!parsed?.body },
      'kb enrichment complete → draft (awaiting review)',
    );
    return {
      entryId: skeletonId,
      status: 'draft',
      mode: confirmedUpdate ? 'update' : 'new',
      sections: (finalBody.match(/^##\s/gm) ?? []).length,
      ...(scrubbed.length > 0 ? { scrubbed } : {}),
    };
  },
};

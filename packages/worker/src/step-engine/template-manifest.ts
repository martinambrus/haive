import { and, eq, notInArray } from 'drizzle-orm';
import { schema, type Database, type DbTx } from '@haive/database';
import {
  AGENT_RENDERER_VERSION,
  buildManifest,
  bundleAgentTemplateHash,
  CLI_PROVIDER_LIST,
  computeSetHash,
  hashRenderings,
  logger,
  normalizeContent,
  sha256Hex,
  type CliProviderName,
  type ManifestItem,
  type TemplateItem,
  type TemplateManifest,
  type TemplateRendering,
} from '@haive/shared';
import { agentFilePath, bundleItemRenders } from '@haive/shared/project-state';
import {
  type AgentSpec,
  type AgentRenderTarget,
  BASELINE_AGENT_SPECS,
  buildAgentFileForTarget,
  FRAMEWORK_AGENT_SPECS,
  shouldEmitAgentsReadme,
  stubCustomAgent,
} from './steps/onboarding/_agent-templates.js';
import {
  agentsIndexMarkdown,
  DRUPAL_LSP_FILES,
  wantsLocalPhpLsp,
  type ProjectInfo,
  workflowConfigJson,
} from './steps/onboarding/07-generate-files.js';
import {
  skillToMarkdown,
  sanitizeSubSkills,
  subSkillToMarkdown,
  type SkillEntry,
} from './steps/onboarding/09_5-skill-generation.js';
import { buildRtkTemplateItems } from './steps/onboarding/_rtk-templates.js';

/**
 * Everything needed to render any deterministic template. Heterogeneous
 * templates coexist by reading only the fields they care about; unused fields
 * are ignored per-template. For the manifest's reference hash we build a
 * canonical minimal context; for an actual onboarding we build the full
 * per-repo context.
 */
export interface TemplateRenderContext {
  projectInfo: ProjectInfo;
  framework: string | null;
  acceptedAgentIds: string[];
  customAgentSpecs: AgentSpec[];
  cliTargets?: string[];
  legacyAgentFallback?: boolean;
  agentTargets: AgentRenderTarget[];
  lspLanguages: string[];
  /** Per-repo opt-in for the RTK token-saving proxy. Read from
   *  `repositories.rtk_enabled`. Drives whether the rtk-config items in
   *  `_rtk-templates.ts` emit anything. */
  rtkEnabled: boolean;
  /** CLI providers the user currently has enabled. rtk-config items fan out
   *  per CLI family (claude-code/zai share .claude/, gemini owns .gemini/,
   *  codex/amp share AGENTS.md). Only the `name` is read today; carrying
   *  the rules-file metadata too lets future items target other adapters. */
  enabledCliProviders: Array<{
    name: CliProviderName;
    rulesFile: string;
    rulesFileMode: 'native' | 'import' | 'copy';
  }>;
}

const REFERENCE_PROJECT_INFO: ProjectInfo = {
  name: null,
  framework: null,
  primaryLanguage: null,
  description: null,
  localUrl: null,
  databaseType: null,
  databaseVersion: null,
  webserver: null,
  docroot: null,
  runtimeVersions: {},
  testFrameworks: [],
  testPaths: [],
  buildTool: null,
  commands: [],
  containerType: null,
};

/**
 * Canonical reference context used only to compute stable content hashes. Must
 * be deterministic across worker restarts and deployments — no timestamps, no
 * random values, no environment-derived data. Any change to this object
 * invalidates every template hash, so treat it as API-stable.
 */
export const REFERENCE_CONTEXT: TemplateRenderContext = {
  projectInfo: REFERENCE_PROJECT_INFO,
  framework: null,
  acceptedAgentIds: [],
  customAgentSpecs: [],
  agentTargets: [{ dir: '.claude/agents', format: 'markdown', supportsLsp: true }],
  lspLanguages: [],
  rtkEnabled: false,
  enabledCliProviders: [],
};

/** Reference contexts for the items REFERENCE_CONTEXT renders empty: each selects what its item
 *  needs to render. As API-stable as REFERENCE_CONTEXT itself, since a change moves those hashes. */
const PHP_LSP_REFERENCE_CONTEXT: TemplateRenderContext = {
  ...REFERENCE_CONTEXT,
  lspLanguages: ['php'],
};
const RTK_REFERENCE_CONTEXT: TemplateRenderContext = {
  ...REFERENCE_CONTEXT,
  rtkEnabled: true,
  enabledCliProviders: CLI_PROVIDER_LIST.map((p) => ({
    name: p.name,
    rulesFile: p.rulesFile,
    rulesFileMode: p.rulesFileMode,
  })),
};

export function findAgentSpec(id: string, framework: string | null): AgentSpec | null {
  for (const spec of BASELINE_AGENT_SPECS) {
    if (spec.id === id) return spec;
  }
  if (framework && FRAMEWORK_AGENT_SPECS[framework]) {
    for (const spec of FRAMEWORK_AGENT_SPECS[framework]!) {
      if (spec.id === id) return spec;
    }
  }
  return null;
}

function agentTemplateId(spec: AgentSpec): string {
  return `agent.${spec.id}`;
}

function buildAgentTemplateItem(spec: AgentSpec): TemplateItem<TemplateRenderContext> {
  return {
    id: agentTemplateId(spec),
    kind: 'agent',
    schemaVersion: AGENT_RENDERER_VERSION,
    render(ctx: TemplateRenderContext): TemplateRendering[] {
      if (ctx.agentTargets.length === 0) return [];
      const out: TemplateRendering[] = [];
      for (const target of ctx.agentTargets) {
        const content = buildAgentFileForTarget(spec, target);
        out.push({ diskPath: agentFilePath(target, spec.id), content });
      }
      return out;
    },
    // Only render agents the repo actually accepted at onboarding. Without this
    // gate the framework-blind manifest emits every baseline + framework agent
    // (e.g. django/node/react into a PHP repo), creating phantom
    // onboarding_artifacts rows for files that were never written. An empty
    // acceptedAgentIds means "no snapshot" (the lazy-backfill default in
    // 01-upgrade-plan), so fall back to applicable to avoid gating out every
    // agent on legacy repos. Kept off `render` so contentHash still covers the
    // body (REFERENCE_CONTEXT.acceptedAgentIds is []).
    applies: (ctx: TemplateRenderContext): boolean =>
      ctx.acceptedAgentIds.length === 0 || ctx.acceptedAgentIds.includes(spec.id),
  };
}

function buildAgentsIndexItem(): TemplateItem<TemplateRenderContext> {
  return {
    id: 'agents-index',
    kind: 'agents-index',
    schemaVersion: 1,
    render(ctx: TemplateRenderContext): TemplateRendering[] {
      const agents = resolveAgentsForIndex(ctx);
      if (agents.length === 0 || ctx.agentTargets.length === 0) return [];
      const out: TemplateRendering[] = [];
      for (const target of ctx.agentTargets) {
        if (!shouldEmitAgentsReadme(target)) continue;
        const content = agentsIndexMarkdown(agents, target.format === 'toml' ? 'toml' : 'md');
        out.push({ diskPath: `${target.dir}/README.md`, content });
      }
      return out;
    },
  };
}

function resolveAgentsForIndex(ctx: TemplateRenderContext): AgentSpec[] {
  const customById = new Map(ctx.customAgentSpecs.map((s) => [s.id, s]));
  const out: AgentSpec[] = [];
  const seen = new Set<string>();
  for (const id of ctx.acceptedAgentIds) {
    if (seen.has(id)) continue;
    seen.add(id);
    // The same precedence as 07's `resolveAgents`, so the index lists what 07's README lists.
    out.push(findAgentSpec(id, ctx.framework) ?? customById.get(id) ?? stubCustomAgent(id));
  }
  return out;
}

function buildWorkflowConfigItem(): TemplateItem<TemplateRenderContext> {
  return {
    id: 'workflow-config',
    kind: 'workflow-config',
    // schemaVersion 2: dropped verification_level / auto_commit / max_iterations,
    // leaving only { framework } (a shape change to workflow-config.json).
    schemaVersion: 2,
    render(ctx: TemplateRenderContext): TemplateRendering[] {
      return [
        {
          diskPath: '.claude/workflow-config.json',
          content: workflowConfigJson(ctx.framework),
        },
      ];
    },
  };
}

function buildPluginFileItem(
  id: string,
  diskPath: string,
  content: string,
): TemplateItem<TemplateRenderContext> {
  return {
    id,
    kind: 'plugin-file',
    schemaVersion: 1,
    render(ctx: TemplateRenderContext): TemplateRendering[] {
      // Local PHP LSP plugin files are emitted whenever PHP LSP is selected
      // (plain php or php-extended — see wantsLocalPhpLsp). Keeping the gating
      // here means a template removal (PHP LSP disabled) surfaces as `obsolete`
      // at upgrade time rather than silently.
      if (!wantsLocalPhpLsp(ctx.lspLanguages)) return [];
      return [{ diskPath, content: `${content}\n` }];
    },
    referenceCtx: PHP_LSP_REFERENCE_CONTEXT,
  };
}

const DRUPAL_LSP_ITEMS: TemplateItem<TemplateRenderContext>[] = DRUPAL_LSP_FILES.map((f) =>
  buildPluginFileItem(`plugin.drupal-php-lsp.${f.rel}`, f.rel, f.content),
);

function collectKnownAgentSpecs(): AgentSpec[] {
  const out: AgentSpec[] = [...BASELINE_AGENT_SPECS];
  for (const frameworkAgents of Object.values(FRAMEWORK_AGENT_SPECS)) {
    for (const spec of frameworkAgents) {
      out.push(spec);
    }
  }
  return out;
}

/** All deterministic template items. For hash-stability reasons, the
 *  reference context used to compute `contentHash` targets a single canonical
 *  agent directory and no LSP languages; per-repo rendering uses real ctx. */
function buildTemplateItems(): TemplateItem<TemplateRenderContext>[] {
  const items: TemplateItem<TemplateRenderContext>[] = [];
  items.push(buildWorkflowConfigItem());
  items.push(buildAgentsIndexItem());
  for (const spec of collectKnownAgentSpecs()) {
    items.push(buildAgentTemplateItem(spec));
  }
  for (const item of DRUPAL_LSP_ITEMS) {
    items.push(item);
  }
  for (const item of buildRtkTemplateItems<TemplateRenderContext>()) {
    items.push({ ...item, referenceCtx: RTK_REFERENCE_CONTEXT });
  }
  return items;
}

let cachedManifest: TemplateManifest<TemplateRenderContext> | null = null;

/** Idempotent accessor for the singleton manifest. Hashes are computed on
 *  first call against REFERENCE_CONTEXT; subsequent calls return the cached
 *  instance. Worker boot should call this once so a stable hash is logged. */
export function getTemplateManifest(): TemplateManifest<TemplateRenderContext> {
  if (cachedManifest) return cachedManifest;
  cachedManifest = buildManifest(buildTemplateItems(), REFERENCE_CONTEXT);
  return cachedManifest;
}

/** Force recomputation — used in unit tests that mutate the item list. */
export function resetTemplateManifestCache(): void {
  cachedManifest = null;
}

export interface ExpandedRendering {
  templateId: string;
  templateKind: ManifestItem<TemplateRenderContext>['kind'];
  templateSchemaVersion: number;
  templateContentHash: string;
  diskPath: string;
  content: string;
  writtenHash: string;
}

/** Expand every manifest item against a real per-repo context and return one
 *  record per concrete file output — each with enough metadata to write an
 *  `onboarding_artifacts` row. Used by onboarding's post-apply hook and by
 *  the upgrade-plan step's "what would we render now" computation. */
export function expandManifestFor(
  ctx: TemplateRenderContext,
  manifest: TemplateManifest<TemplateRenderContext> = getTemplateManifest(),
): ExpandedRendering[] {
  const out: ExpandedRendering[] = [];
  for (const item of manifest.items) {
    if (item.applies && !item.applies(ctx)) continue;
    const renderings = item.render(ctx);
    for (const r of renderings) {
      const normalized = normalizeContent(r.content);
      out.push({
        templateId: item.id,
        templateKind: item.kind,
        templateSchemaVersion: item.schemaVersion,
        templateContentHash: item.contentHash,
        diskPath: r.diskPath,
        content: r.content,
        writtenHash: sha256Hex(normalized),
      });
    }
  }
  return out;
}

export { computeSetHash, hashRenderings, normalizeContent, sha256Hex };

/** What an item's contentHash was while its reference context rendered it empty. */
const EMPTY_RENDER_HASH = hashRenderings([]);

/** Rows recorded while an item's reference context rendered it empty carry the hash of nothing.
 *  Those holding today's body are brought to the item's contentHash, so they read as current; one
 *  holding an older body keeps it, so the upgrade banner offers the newer one. */
export async function convergeReferenceHashes(
  db: Database | DbTx,
  manifest: TemplateManifest<TemplateRenderContext> = getTemplateManifest(),
): Promise<void> {
  for (const item of manifest.items) {
    if (!item.referenceCtx) continue;
    for (const r of item.render(item.referenceCtx)) {
      await db
        .update(schema.onboardingArtifacts)
        .set({ templateContentHash: item.contentHash })
        .where(
          and(
            eq(schema.onboardingArtifacts.templateId, item.id),
            eq(schema.onboardingArtifacts.diskPath, r.diskPath),
            eq(schema.onboardingArtifacts.templateSchemaVersion, item.schemaVersion),
            eq(schema.onboardingArtifacts.templateContentHash, EMPTY_RENDER_HASH),
            eq(schema.onboardingArtifacts.writtenHash, sha256Hex(normalizeContent(r.content))),
          ),
        );
    }
  }
}

/** Upsert every manifest item into `template_manifest_cache` and delete rows
 *  for template ids that no longer exist. Called from worker bootstrap so the
 *  API can read the current manifest without spawning worker-side generators. */
export async function syncTemplateManifestCache(db: Database): Promise<void> {
  const manifest = getTemplateManifest();
  const now = new Date();
  const liveIds = manifest.items.map((i) => i.id);

  // One transaction with the rows it converges, so upgrade-status never compares them against
  // the other side's hashes. A convergence that fails costs only a spurious offer, not the boot.
  await db.transaction(async (tx) => {
    await tx
      .transaction((sp) => convergeReferenceHashes(sp, manifest))
      .catch((err: unknown) => {
        logger.error({ err }, 'could not converge reference hashes');
      });
    await writeManifestCache(tx, manifest, liveIds, now);
  });
}

async function writeManifestCache(
  db: DbTx,
  manifest: TemplateManifest<TemplateRenderContext>,
  liveIds: string[],
  now: Date,
): Promise<void> {
  if (liveIds.length === 0) {
    await db.delete(schema.templateManifestCache);
    return;
  }

  for (const item of manifest.items) {
    await db
      .insert(schema.templateManifestCache)
      .values({
        templateId: item.id,
        templateKind: item.kind,
        schemaVersion: item.schemaVersion,
        contentHash: item.contentHash,
        setHash: manifest.setHash,
        updatedAt: now,
      })
      .onConflictDoUpdate({
        target: schema.templateManifestCache.templateId,
        set: {
          templateKind: item.kind,
          schemaVersion: item.schemaVersion,
          contentHash: item.contentHash,
          setHash: manifest.setHash,
          updatedAt: now,
        },
      });
  }

  await db
    .delete(schema.templateManifestCache)
    .where(notInArray(schema.templateManifestCache.templateId, liveIds));
}

/** Bundle item shape consumed by `expandCustomBundlesFor`. The orchestrator
 *  loads `custom_bundle_items` rows for the repo, parses `normalizedSpec` via
 *  the canonical zod schema, and assembles these structures. Decoupling the
 *  expansion API from the DB row shape keeps tests cheap and avoids
 *  importing Drizzle types into the manifest module. */
export interface BundleAgentItem {
  id: string;
  kind: 'agent';
  schemaVersion: number;
  contentHash: string;
  spec: AgentSpec;
}

export interface BundleSkillItem {
  id: string;
  kind: 'skill';
  schemaVersion: number;
  contentHash: string;
  spec: SkillEntry;
}

export type BundleItemForExpansion = BundleAgentItem | BundleSkillItem;

export interface BundleForExpansion {
  id: string;
  items: BundleItemForExpansion[];
}

/** Expand custom-bundle items into one `ExpandedRendering` per `(item, target)`
 *  tuple. Mirrors `expandManifestFor` so onboarding/upgrade callers can union
 *  Haive-template renderings with bundle renderings without branching on
 *  shape. Bundle agents fan out across `agentTargets` exactly like Haive
 *  agent templates; bundle skills fan out across `skillTargets` and emit one
 *  rendering for the parent SKILL.md plus one per sub-skill.
 *
 *  `templateId` is `custom.<bundleId>.<itemId>` — globally unique across
 *  bundles, stable across re-parses (item id is the DB row id, not a derived
 *  slug). `templateContentHash` is the IR hash from `bundle_items.contentHash`
 *  — same value across all of one item's renderings, so upgrade-status drift
 *  detection works the same way it does for Haive items. */
export function expandCustomBundlesFor(
  bundles: ReadonlyArray<BundleForExpansion>,
  agentTargets: TemplateRenderContext['agentTargets'],
  skillTargets: ReadonlyArray<string>,
): ExpandedRendering[] {
  const out: ExpandedRendering[] = [];
  const targets = { agentTargets, skillDirs: skillTargets };
  for (const bundle of bundles) {
    for (const item of bundle.items) {
      const templateId = `custom.${bundle.id}.${item.id}`;
      if (item.kind === 'agent') {
        if (!bundleItemRenders('agent', targets)) continue;
        const rendererAwareContentHash = bundleAgentTemplateHash(item.contentHash);
        for (const target of agentTargets) {
          const content = buildAgentFileForTarget(item.spec, target);
          out.push({
            templateId,
            templateKind: 'custom-agent',
            templateSchemaVersion: item.schemaVersion,
            templateContentHash: rendererAwareContentHash,
            diskPath: agentFilePath(target, item.spec.id),
            content,
            writtenHash: sha256Hex(normalizeContent(content)),
          });
        }
        continue;
      }
      // skill
      if (!bundleItemRenders('skill', targets)) continue;
      const skillContent = skillToMarkdown(item.spec);
      // `sanitizeSubSkills`, not the raw list, because every actual WRITER uses it (09_5, 09_5b,
      // 11d, and `skillToMarkdown` itself) and a rendering is what becomes an
      // `onboarding_artifacts` row. `skillSubSkillSchema` types `summary` and `body` as bare
      // `z.string()`, so a sub-skill file that is frontmatter-only parses, persists, and is then
      // dropped at write time — leaving a row for a path onboarding never wrote, and an UPGRADE
      // that writes the file onboarding refused. One bundle, two different trees depending on
      // which path installed it.
      //
      // Deliberately NOT fixed by adding `.min(1)` to the schema: a parse failure drops the whole
      // skill entry (`bundle-parser/index.ts`), so one frontmatter-only sub-skill file would cost
      // the user its entire parent skill, where today it costs only that sub-skill. Nothing else
      // about this call changes a path — `bundleIdSchema` already enforces exactly the slug shape
      // the sanitizer normalises to, and basenames within one `sub-skills/` dir are unique.
      const subRenderings = sanitizeSubSkills(item.spec).map((sub) => ({
        slug: sub.slug,
        content: subSkillToMarkdown(item.spec.id, sub),
      }));
      for (const targetDir of skillTargets) {
        out.push({
          templateId,
          templateKind: 'custom-skill',
          templateSchemaVersion: item.schemaVersion,
          templateContentHash: item.contentHash,
          diskPath: `${targetDir}/${item.spec.id}/SKILL.md`,
          content: skillContent,
          writtenHash: sha256Hex(normalizeContent(skillContent)),
        });
        for (const sub of subRenderings) {
          out.push({
            templateId,
            templateKind: 'custom-skill',
            templateSchemaVersion: item.schemaVersion,
            templateContentHash: item.contentHash,
            diskPath: `${targetDir}/${item.spec.id}/sub-skills/${sub.slug}.md`,
            content: sub.content,
            writtenHash: sha256Hex(normalizeContent(sub.content)),
          });
        }
      }
    }
  }
  return out;
}

/** Persist the set of template_ids that expanded to non-empty renderings for
 *  a specific repo. The API uses this to limit upgrade-status comparisons to
 *  templates that are actually applicable to the repo's gating context (e.g.
 *  drupal-php-lsp items only when the user opted into php-extended LSP). */
export async function updateApplicableTemplateIds(
  db: Database | DbTx,
  repositoryId: string,
  expanded: Pick<ExpandedRendering, 'templateId'>[],
): Promise<void> {
  const ids = Array.from(new Set(expanded.map((e) => e.templateId))).sort();
  await db
    .update(schema.repositories)
    .set({ applicableTemplateIds: ids, updatedAt: new Date() })
    .where(eq(schema.repositories.id, repositoryId));
}

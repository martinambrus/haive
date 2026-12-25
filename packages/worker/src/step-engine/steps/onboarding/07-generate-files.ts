import { importRulesFilesFor } from '@haive/shared/rules-files';
import {
  deriveRenderTargets,
  hasLegacyAgentFallback,
  sameValue,
  readRenderContextColumn,
  recordedCliTargets,
  completeRecordedCliMembership,
  recoverCliMembership,
  namesGitData,
} from '@haive/shared/project-state';
import { and, eq, isNull } from 'drizzle-orm';
import { schema } from '@haive/database';
import type { DetectResult, FormSchema } from '@haive/shared';
import {
  isNotUtf8Error,
  isPathContainmentError,
  RESOURCE_LIMITS,
  lstatNoFollow,
  readFileNoFollow,
  readTextNoFollow,
  readdirNoFollow,
  renameNoFollow,
  updateFileNoFollow,
  writeFileNoFollow,
} from '@haive/shared/fs-safe';
import {
  CLI_RULES_START,
  CLI_RULES_END,
  PROJECT_INFO_START,
  PROJECT_INFO_END,
  normalizeContent,
  unmanagedAgentsDir,
  CLI_PROVIDER_CATALOG,
} from '@haive/shared';
import { agentFilePath } from '@haive/shared/project-state';
import { cliAdapterRegistry } from '../../../cli-adapters/registry.js';
import type { CliProviderName } from '../../../cli-adapters/types.js';
import { mcpSettingsFileContent } from '../../../sandbox/mcp-config.js';
import { readAgentRulesOverrideRaw } from '../../_agent-rules-override.js';
import { FALLBACK_AGENT_TARGET } from '../../_render-targets.js';
import type { StepContext, StepDefinition } from '../../step-definition.js';
import { markdownTableCell } from './_markdown-table-cell.js';
import {
  type AgentSpec,
  type AgentRenderTarget,
  BASELINE_AGENT_SPECS,
  buildAgentFileForTarget,
  FRAMEWORK_AGENT_SPECS,
  shouldEmitAgentsReadme,
  stubCustomAgent,
} from './_agent-templates.js';
import {
  isAgentTargetDir,
  isSkillPathId,
  loadCliProviderMetadata,
  loadPreviousStepOutput,
} from './_helpers.js';
import {
  buildRtkAwarenessBlock,
  buildRtkTemplateItems,
  RTK_REF_MARKER_END,
  RTK_REF_MARKER_START,
  type RtkRenderInputs,
} from './_rtk-templates.js';
import {
  ensureRulesImportStub,
  isLinkToAgentsMd,
  planRulesFiles,
  RULES_IMPORT_LINE,
} from './_rules-files.js';
import {
  diskHashes,
  loadGeneratedWrites,
  recordAgentMoves,
  recordGeneratedWrite,
  textHashes,
  commitBytesOf,
  holdsContent,
  loadCommitBytes,
  readCommitBytes,
  recordCommitBytes,
  type CommitBytes,
} from './_stage-record.js';
import { gitRun } from '../../../repo/git-exec.js';

export { planRulesFiles, type RulesPlan } from './_rules-files.js';

export interface ProjectInfo {
  name: string | null;
  framework: string | null;
  primaryLanguage: string | null;
  description: string | null;
  localUrl: string | null;
  databaseType: string | null;
  databaseVersion: string | null;
  webserver: string | null;
  docroot: string | null;
  runtimeVersions: Record<string, string>;
  testFrameworks: string[];
  testPaths: string[];
  buildTool: string | null;
  /** Commands parsed from the repo's own manifests during detection. */
  commands: string[];
  containerType: string | null;
}

export interface GenerateFilesDetect {
  framework: string | null;
  language: string | null;
  projectName: string | null;
  projectInfo: ProjectInfo;
  acceptedAgentIds: string[];
  customAgentSpecs: AgentSpec[];
  lspLanguages: string[];
  mcpSettingsJson: string;
  cliProviders: { name: CliProviderName }[];
  /** Per-enabled-CLI target for agent file writes. One entry per unique
   *  `projectAgentsDir` — claude-code and zai share `.claude/agents` so
   *  collapse to a single entry. Amp has no file-based agents so it is
   *  omitted. Empty when no enabled provider has a file-based agent
   *  directory (only Amp enabled) — apply() falls back to a single
   *  markdown write under `.claude/agents` so the user still gets files,
   *  and logs a warning. */
  cliTargets?: string[];
  legacyAgentFallback?: boolean;
  renderContextColumn?: unknown;
  agentTargets: AgentRenderTarget[];
  plannedAgents: string[];
  existingFiles: string[];
  /** Files already sitting in an agent target dir that this run does not manage and
   *  that no live `onboarding_artifacts` row claims — agent definitions an older
   *  workflow left behind. The CLI's own sub-agent pick list reads them, so they
   *  compete with the agent Haive wrote for the same job. OPTIONAL: a detect output
   *  persisted before this existed must still apply. */
  unmanagedAgentFiles?: { dir: string; files: string[] }[];
  /** Per-repo RTK opt-in. Read from `repositories.rtk_enabled` in detect();
   *  drives the rtk-config template items in the manifest expansion. */
  rtkEnabled: boolean;
  /** Enabled CLI providers with the metadata rtk-config items need to gate
   *  their fan-out. Only the names are read by current items, but rules-file
   *  metadata is carried for future per-CLI templates. */
  enabledCliProviders: Array<{
    name: CliProviderName;
    rulesFile: string;
    rulesFileMode: 'native' | 'import' | 'copy';
  }>;
}

type EnvDetectShape = {
  project?: {
    name?: string;
    framework?: string;
    primaryLanguage?: string;
    description?: string | null;
  };
  container?: {
    type?: string;
    databaseType?: string | null;
    databaseVersion?: string | null;
    webserver?: string | null;
    docroot?: string | null;
    runtimeVersions?: Record<string, string>;
  };
  stack?: {
    database?: { type?: string | null; version?: string | null };
    runtimeVersions?: Record<string, string>;
  };
  paths?: { testPaths?: string[] };
  localUrl?: string | null;
  testFrameworks?: string[];
  buildTool?: string | null;
  commands?: string[];
};

function pickString(v: unknown): string | null {
  if (typeof v !== 'string') return null;
  const trimmed = v.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function extractProjectInfo(
  envData: EnvDetectShape | null,
  confirmed: Record<string, unknown> | null,
): ProjectInfo {
  const c = confirmed ?? {};
  const base = envData ?? {};

  const testFwConfirmed = pickString(c.testFrameworks);
  const testFrameworks: string[] = testFwConfirmed
    ? testFwConfirmed
        .split(',')
        .map((s) => s.trim())
        .filter((s) => s.length > 0)
    : Array.isArray(base.testFrameworks)
      ? base.testFrameworks
      : [];

  return {
    name: pickString(c.projectName) ?? base.project?.name ?? null,
    framework: pickString(c.framework) ?? base.project?.framework ?? null,
    primaryLanguage: pickString(c.primaryLanguage) ?? base.project?.primaryLanguage ?? null,
    description: pickString(c.projectDescription) ?? base.project?.description ?? null,
    localUrl: pickString(c.localUrl) ?? base.localUrl ?? null,
    databaseType:
      pickString(c.databaseType) ??
      base.container?.databaseType ??
      base.stack?.database?.type ??
      null,
    databaseVersion:
      pickString(c.databaseVersion) ??
      base.container?.databaseVersion ??
      base.stack?.database?.version ??
      null,
    webserver: pickString(c.webserver) ?? base.container?.webserver ?? null,
    docroot: base.container?.docroot ?? null,
    runtimeVersions: base.stack?.runtimeVersions ?? base.container?.runtimeVersions ?? {},
    testFrameworks,
    testPaths: Array.isArray(base.paths?.testPaths) ? base.paths!.testPaths! : [],
    buildTool: pickString(c.buildTool) ?? base.buildTool ?? null,
    commands: Array.isArray(base.commands) ? base.commands : [],
    containerType: base.container?.type ?? null,
  };
}

// The region markers live in @haive/shared so the API can recompute and strip the same
// blocks; re-exported here for back-compat with existing importers.
export { CLI_RULES_START, CLI_RULES_END, PROJECT_INFO_START, PROJECT_INFO_END };

export function projectInfoMarkdown(info: ProjectInfo): string {
  const lines: string[] = [
    PROJECT_INFO_START,
    '# Project',
    '',
    'Auto-generated by Haive onboarding. Content between the haive:project-info markers is rewritten on re-run when overwrite is enabled.',
    '',
  ];
  if (info.name) lines.push(`- **Name**: ${info.name}`);
  if (info.description) lines.push(`- **Description**: ${info.description}`);
  if (info.framework) lines.push(`- **Framework**: ${info.framework}`);
  if (info.primaryLanguage) lines.push(`- **Primary language**: ${info.primaryLanguage}`);
  if (info.containerType && info.containerType !== 'none') {
    lines.push(`- **Container**: ${info.containerType}`);
  }
  if (info.localUrl) lines.push(`- **Local URL**: ${info.localUrl}`);
  if (info.databaseType) {
    const dbVer = info.databaseVersion ? ` ${info.databaseVersion}` : '';
    lines.push(`- **Database**: ${info.databaseType}${dbVer}`);
  }
  if (info.webserver) lines.push(`- **Webserver**: ${info.webserver}`);
  if (info.docroot) lines.push(`- **Docroot**: ${info.docroot}`);
  const runtimes = Object.entries(info.runtimeVersions);
  if (runtimes.length > 0) {
    lines.push(`- **Runtimes**: ${runtimes.map(([k, v]) => `${k} ${v}`).join(', ')}`);
  }
  if (info.buildTool) lines.push(`- **Build tool**: ${info.buildTool}`);
  if (info.testFrameworks.length > 0) {
    lines.push(`- **Test frameworks**: ${info.testFrameworks.join(', ')}`);
  }
  if (info.testPaths.length > 0) {
    lines.push(`- **Test paths**: ${info.testPaths.join(', ')}`);
  }
  // The rest of this block is metadata; these are the only lines an agent can act
  // on directly, so they get their own heading rather than another bullet.
  if (info.commands.length > 0) {
    lines.push('');
    lines.push('## Commands');
    lines.push('');
    lines.push('Parsed from the manifests in this repository. Use these to verify your work.');
    lines.push('');
    for (const command of info.commands) lines.push(`- \`${command}\``);
  }
  lines.push('');
  lines.push(PROJECT_INFO_END);
  lines.push('');
  return lines.join('\n');
}

export interface GenerateFilesApply {
  wroteFiles: string[];
  skippedFiles: string[];
  /** The person's own files this run left untouched, a subset of `skippedFiles`: one that already
   *  existed where a template would go, and a rules file that is not UTF-8. 12 never stages them.
   *  Optional: outputs written before this existed must still parse. */
  leftAsIs?: string[];
  /** Files this run skipped because they already held what it renders, or what an earlier run
   *  recorded writing (12 commits them). Never in `wroteFiles`. */
  alreadyCurrent?: string[];
  /** The part of `alreadyCurrent` holding what an earlier run wrote rather than this render, so 12
   *  records what is there. */
  olderWrites?: string[];
  agentCount: number;
  /** Unmanaged agent definitions moved out of the pick list, when the user asked.
   *  Present only when something moved — a step output is what a later reader has,
   *  and an empty array is indistinguishable from a run that never offered it. */
  quarantinedAgentFiles?: { from: string; to: string }[];
  /** `normalizeContent`-hash of the bytes this run WROTE, per path, for the paths in
   *  `wroteFiles`. The onboarding reset uses it to tell a generated file the user has since
   *  edited from one still holding what Haive put there, so the former is moved aside instead
   *  of deleted (`resetOnboardingArtifacts`, api). Manifest-backed files already get that from
   *  their `onboarding_artifacts` row; this is what covers the ones with no row — the
   *  LLM-discovered agents and the fallback write.
   *
   *  A hash is recorded only for a path this run actually wrote. A pre-existing file that
   *  `writeIfAllowed` SKIPPED is deliberately absent: that absence is what makes a recorded
   *  hash proof of authorship rather than merely of rendering, so do not "fix" the skip path
   *  to record one.
   *
   *  OPTIONAL — step output is persisted and replayed, so an output written before this
   *  existed must still be readable. It then carries no hash and the reset falls back to the
   *  path claim, which is exactly the behaviour that shipped before this field. */
  wroteFileHashes?: Record<string, string>;
  /** What earlier runs recorded writing at paths this run did not; the reset claims them. */
  earlierWrites?: Record<string, string>;
  /** The repository's rules override this run rendered the AGENTS.md region from: read live when it
   *  wrote it, null for none (the default rules), '' for an empty one (no region). 12 records the
   *  region from it, so what it records is what was written even if the override moved since.
   *  OPTIONAL: outputs written before it must still parse, and absent reads as the default. */
  agentRulesOverride?: string | null;
}

/** Table-style index listing every agent by `name` and `description`. Mirrors the
 *  original orchestration output. `ext` is the agent file extension in this
 *  directory — `md` for claude/gemini/zai, `toml` for codex. Index itself is
 *  always markdown. */
export function agentsIndexMarkdown(agents: AgentSpec[], ext: 'md' | 'toml' = 'md'): string {
  const sorted = [...agents].sort((a, b) => a.id.localeCompare(b.id));
  const source = ext === 'toml' ? 'TOML top-level keys' : 'the YAML frontmatter';
  const lines: string[] = [
    '# Agents Index',
    '',
    'Auto-generated by Haive onboarding. Re-run onboarding to refresh this file after editing agent definitions.',
    '',
    `Each agent has its own file in this directory. Name and description are extracted from ${source}.`,
    '',
    '| Agent | Description |',
    '|-------|-------------|',
  ];
  for (const a of sorted) {
    const desc = markdownTableCell(a.description);
    lines.push(`| [${a.id}](${a.id}.${ext}) | ${desc} |`);
  }
  lines.push('');
  return lines.join('\n');
}

/** The deterministic `.claude/workflow-config.json`. Reduced to the framework
 *  stamp: the legacy verification_level / auto_commit / max_iterations fields
 *  were collected by the (now-removed) workflow-prefs step but never consumed —
 *  in the legacy orchestration or here. */
export function workflowConfigJson(framework: string | null): string {
  const config = {
    framework: framework ?? null,
  };
  return `${JSON.stringify(config, null, 2)}\n`;
}

/* ------------------------------------------------------------------ */
/* drupal-php-lsp Claude Code plugin generation                       */
/* ------------------------------------------------------------------ */

const DRUPAL_LSP_MARKETPLACE = JSON.stringify(
  {
    name: 'drupal-lsp-marketplace',
    description: 'Local marketplace for Drupal PHP LSP plugin',
    owner: { name: 'haive' },
    plugins: [
      {
        name: 'drupal-php-lsp',
        source: './.claude-plugin/drupal-php-lsp',
        description: 'PHP LSP with CMS extensions (Intelephense)',
        version: '1.0.0',
      },
    ],
  },
  null,
  2,
);

const DRUPAL_LSP_PLUGIN = JSON.stringify(
  {
    name: 'drupal-php-lsp',
    version: '1.0.0',
    description: 'PHP LSP with CMS extensions (Intelephense)',
    author: { name: 'haive' },
  },
  null,
  2,
);

const DRUPAL_LSP_CONFIG = JSON.stringify(
  {
    php: {
      command: 'intelephense',
      args: ['--stdio'],
      extensionToLanguage: {
        '.php': 'php',
        '.inc': 'php',
        '.module': 'php',
        '.install': 'php',
        '.theme': 'php',
        '.profile': 'php',
      },
      transport: 'stdio',
      initializationOptions: {},
      settings: {},
      maxRestarts: 3,
    },
  },
  null,
  2,
);

/** Plugin base directories per CLI plugin protocol. claude-code/zai use
 *  `.claude/plugins`; codex/gemini/amp have different plugin formats not yet
 *  packaged here. */
const DRUPAL_LSP_TARGET_BASES = ['.claude/plugins/drupal-php-lsp'];

export const DRUPAL_LSP_FILES: { rel: string; content: string }[] = DRUPAL_LSP_TARGET_BASES.flatMap(
  (base) => [
    { rel: `${base}/.claude-plugin/marketplace.json`, content: DRUPAL_LSP_MARKETPLACE },
    {
      rel: `${base}/.claude-plugin/drupal-php-lsp/.claude-plugin/plugin.json`,
      content: DRUPAL_LSP_PLUGIN,
    },
    { rel: `${base}/.claude-plugin/drupal-php-lsp/.lsp.json`, content: DRUPAL_LSP_CONFIG },
  ],
);

/** Whether a repo's selected LSP languages want Haive's local PHP LSP plugin
 *  (drupal-php-lsp: intelephense via `.lsp.json`). Covers BOTH plain `php` and
 *  `php-extended` — the Piebald-AI/claude-code-lsps marketplace has no
 *  intelephense plugin, so ALL PHP LSP goes through this local plugin rather
 *  than the marketplace. Shared by the file generator (this step), the template
 *  manifest (artifact tracking), and 01b-install-plugins (plugin install) so the
 *  three gates never drift out of sync. */
export function wantsLocalPhpLsp(lspLanguages: readonly string[]): boolean {
  return lspLanguages.includes('php') || lspLanguages.includes('php-extended');
}

/** All known agent specs: baselines + framework extras. */
function allKnownAgents(framework: string | null): Map<string, AgentSpec> {
  const map = new Map<string, AgentSpec>();
  for (const a of BASELINE_AGENT_SPECS) map.set(a.id, a);
  if (framework && FRAMEWORK_AGENT_SPECS[framework]) {
    for (const a of FRAMEWORK_AGENT_SPECS[framework]!) map.set(a.id, a);
  }
  return map;
}

function resolveAgents(
  framework: string | null,
  acceptedIds: string[],
  customBodies: Map<string, AgentSpec>,
): AgentSpec[] {
  const known = allKnownAgents(framework);
  const out: AgentSpec[] = [];
  const seen = new Set<string>();
  for (const id of acceptedIds) {
    if (seen.has(id)) continue;
    seen.add(id);
    const spec = known.get(id) ?? customBodies.get(id) ?? stubCustomAgent(id);
    out.push(spec);
  }
  return out;
}

/** Agent files in a target dir that this run does not manage.
 *
 *  Only files whose extension that target's CLI actually READS are reported — being in
 *  the pick list is the whole reason they matter, so a stray `.md` in a TOML dir is
 *  inert and left alone — and only regular files, so a subdirectory someone made stays
 *  where it is. A path carrying a live `onboarding_artifacts` row is never reported:
 *  that row is the upgrade path's claim on the file, and moving it would leave the row
 *  pointing at nothing. */
export async function findUnmanagedAgentFiles(
  repoPath: string,
  targets: AgentRenderTarget[],
  agents: AgentSpec[],
  claimedPaths: ReadonlySet<string>,
): Promise<{ dir: string; files: string[] }[]> {
  const out: { dir: string; files: string[] }[] = [];
  for (const target of targets) {
    const ext = target.format === 'toml' ? 'toml' : 'md';
    const managed = new Set<string>(agents.map((a) => `${a.id}.${ext}`));
    managed.add('README.md');
    // null covers absence — the ordinary case on a first onboarding — and a directory reached
    // through a link, which is refused: a linked agents dir is handled at its own path, not followed
    // from here.
    const entries = await readdirNoFollow(repoPath, target.dir);
    if (entries === null) continue;
    const files = entries
      .filter((e) => e.isFile())
      .map((e) => e.name)
      .filter((name) => name.endsWith(`.${ext}`))
      .filter((name) => !managed.has(name))
      .filter((name) => !claimedPaths.has(`${target.dir}/${name}`))
      .sort();
    if (files.length > 0) out.push({ dir: target.dir, files });
  }
  return out;
}

// A stored group's names must have the shape detect can list for that directory.
// Resolve the extension from the catalog, never from the untrusted stored target's format.
const AGENT_EXTENSIONS_BY_DIR = new Map(
  deriveRenderTargets(Object.keys(CLI_PROVIDER_CATALOG), []).agentTargets.map((target) => [
    target.dir,
    target.format === 'toml' ? '.toml' : '.md',
  ]),
);

function isUnmanagedAgentFileName(dir: string, name: string): boolean {
  const ext = AGENT_EXTENSIONS_BY_DIR.get(dir);
  return ext !== undefined && isSkillPathId(name) && name.endsWith(ext);
}

/** Names are shown, not just counted: the choice is "are these still wanted", which
 *  nobody can answer from a number. */
const UNMANAGED_NAMES_SHOWN = 12;

function unmanagedFilesDescription(groups: { dir: string; files: string[] }[]): string {
  const parts = groups.map((g) => {
    const shown = g.files.slice(0, UNMANAGED_NAMES_SHOWN);
    const rest = g.files.length - shown.length;
    const names = shown.map((n) => `\`${n}\``).join(', ');
    const tail = rest > 0 ? `, and ${rest} more` : '';
    return `\`${g.dir}/\` to \`${unmanagedAgentsDir(g.dir)}/\`: ${names}${tail}`;
  });
  parts.push(
    'Nothing is deleted and one `git mv` undoes it. Leave this off to keep them where ' +
      'they are: an agent you wrote yourself lands in this list too, because Haive ' +
      'cannot tell it apart from one an older workflow left behind.',
  );
  return parts.join('\n\n');
}

/** Whether HEAD already holds `text` at `rel`, as git would store it. */
async function headHolds(repoPath: string, rel: string, text: string): Promise<boolean> {
  const head = await gitRun(repoPath, ['rev-parse', '-q', '--verify', `HEAD:${rel}`]);
  if (head.code !== 0) return false;
  const oid = await gitRun(repoPath, ['hash-object', `--path=${rel}`, '--stdin'], undefined, {
    input: Buffer.from(text, 'utf8'),
  });
  return oid.code === 0 && oid.stdout.trim() === head.stdout.trim();
}

/** The one file Haive writes into the quarantine dir. Somebody finding a new folder in
 *  their repo has to be able to tell what it is and how to undo it. Carries no manifest
 *  of what moved, so a second run rewrites it identically. */
function legacyAgentsReadme(agentsDir: string, legacyDir: string): string {
  return [
    '# Legacy agent definitions',
    '',
    `These agent definitions were in \`${agentsDir}/\` before onboarding and Haive does not`,
    'manage them: no template renders them and no upgrade reconciles them. Your CLI reads',
    `every definition in \`${agentsDir}/\`, so while they sat there they competed with the`,
    'agents Haive wrote for the same jobs.',
    '',
    'They are kept, not deleted. To put one back:',
    '',
    '```sh',
    `git mv ${legacyDir}/<name> ${agentsDir}/<name>`,
    '```',
    '',
    `A restored definition may again be picked over the \`${agentsDir}/\` agent covering the`,
    'same ground, which is the situation this directory exists to end.',
    '',
  ].join('\n');
}

export const generateFilesStep: StepDefinition<GenerateFilesDetect, GenerateFilesApply> = {
  metadata: {
    id: '07-generate-files',
    workflowType: 'onboarding',
    index: 7,
    title: 'Generate workflow files',
    description:
      'Writes provider-native subagent files and .claude/workflow-config.json. All content is template-driven; no CLI invocation required.',
    requiresCli: false,
    providerSensitive: true,
  },

  async detect(ctx: StepContext): Promise<GenerateFilesDetect> {
    const envPrev = await loadPreviousStepOutput(ctx.db, ctx.taskId, '01-env-detect');
    const envApplyData = (envPrev?.output as { enrichedData?: EnvDetectShape } | null)
      ?.enrichedData;
    const envDetectData = (envPrev?.detect as DetectResult | null)?.data as
      EnvDetectShape | undefined;
    const envData: EnvDetectShape | null = envApplyData ?? envDetectData ?? null;

    const confirmPrev = await loadPreviousStepOutput(
      ctx.db,
      ctx.taskId,
      '02-detection-confirmation',
    );
    const confirmedValues =
      (confirmPrev?.output as { values?: Record<string, unknown> } | null)?.values ?? null;

    const projectInfo = extractProjectInfo(envData, confirmedValues);
    const framework = projectInfo.framework;
    const language = projectInfo.primaryLanguage;
    const projectName = projectInfo.name;

    const toolingPrev = await loadPreviousStepOutput(
      ctx.db,
      ctx.taskId,
      '04-tooling-infrastructure',
    );
    const toolingOutput = toolingPrev?.output as {
      tooling?: { lspLanguages?: unknown; mcpSettingsJson?: string };
    } | null;
    const cliMeta = await loadCliProviderMetadata(ctx.db, ctx.cliProviderId);
    const lspLanguages =
      cliMeta?.supportsLsp && Array.isArray(toolingOutput?.tooling?.lspLanguages)
        ? (toolingOutput!.tooling!.lspLanguages as unknown[]).filter(
            (v): v is string => typeof v === 'string',
          )
        : [];
    const mcpSettingsJson =
      typeof toolingOutput?.tooling?.mcpSettingsJson === 'string'
        ? toolingOutput.tooling.mcpSettingsJson
        : '';

    const discoveryPrev = await loadPreviousStepOutput(ctx.db, ctx.taskId, '06_5-agent-discovery');
    const discoveryOutput = discoveryPrev?.output as {
      accepted?: { id: string; body?: AgentSpec }[];
    } | null;
    const acceptedList = discoveryOutput?.accepted ?? [];
    const acceptedAgentIds = acceptedList.map((a) => a.id);
    const customAgentSpecs: AgentSpec[] = acceptedList
      .filter((a): a is { id: string; body: AgentSpec } => !!a.body && typeof a.body === 'object')
      .map((a) => a.body);
    const customBodies = new Map(customAgentSpecs.map((s) => [s.id, s]));

    const agents = resolveAgents(framework, acceptedAgentIds, customBodies);
    const plannedAgents = agents.map((a) => a.id);

    const providerRows = await ctx.db
      .select({
        name: schema.cliProviders.name,
        enabled: schema.cliProviders.enabled,
      })
      .from(schema.cliProviders)
      .where(eq(schema.cliProviders.userId, ctx.userId));
    // The names only: the AGENTS.md rules are the repository's, read live when apply writes them,
    // never the rules of a provider. Sorted so the output does not depend on cli_providers row order.
    const cliProviders = providerRows
      .filter((p) => p.enabled)
      .map((p) => ({ name: p.name }))
      .sort((a, b) => a.name.localeCompare(b.name));

    const rulesFiles = new Set<string>();
    for (const p of cliProviders) {
      const adapter = cliAdapterRegistry.get(p.name);
      rulesFiles.add(adapter.rulesFile);
      if (adapter.rulesFileMode === 'import') {
        rulesFiles.add(adapter.rulesFile);
      }
    }

    // RTK opt-in is per-repo; pull from `repositories.rtk_enabled`. Snapshotting
    // the value into detect output also lets the lazy-backfill path in
    // 01-upgrade-plan replay against repos that have since had the row deleted.
    const rtkTaskRow = await ctx.db
      .select({ repositoryId: schema.tasks.repositoryId })
      .from(schema.tasks)
      .where(eq(schema.tasks.id, ctx.taskId))
      .limit(1);
    let rtkEnabled = false;
    let priorCli: string[] = [];
    let priorTargets: AgentRenderTarget[] | undefined;
    let inheritedFallback = false;
    let renderContextColumn: unknown = undefined;
    const rtkRepoId = rtkTaskRow[0]?.repositoryId ?? null;
    if (rtkRepoId) {
      const repoRow = await ctx.db
        .select({
          rtkEnabled: schema.repositories.rtkEnabled,
          renderContext: schema.repositories.renderContext,
        })
        .from(schema.repositories)
        .where(eq(schema.repositories.id, rtkRepoId))
        .limit(1);
      if (repoRow[0]) {
        rtkEnabled = repoRow[0].rtkEnabled;
        renderContextColumn = repoRow[0].renderContext ?? null;
        const read = readRenderContextColumn(repoRow[0].renderContext);
        const snapshots =
          read.kind !== 'column' || read.column.cliTargets === undefined
            ? await ctx.db
                .select({
                  id: schema.onboardingArtifacts.id,
                  generatedAt: schema.onboardingArtifacts.generatedAt,
                  formValuesSnapshot: schema.onboardingArtifacts.formValuesSnapshot,
                })
                .from(schema.onboardingArtifacts)
                .where(
                  and(
                    eq(schema.onboardingArtifacts.repositoryId, rtkRepoId),
                    eq(schema.onboardingArtifacts.userId, ctx.userId),
                    isNull(schema.onboardingArtifacts.supersededAt),
                  ),
                )
            : [];
        const recovered = recoverCliMembership(snapshots);
        const context = read.kind === 'column' ? read.column : recovered?.snapshot;
        if (context) {
          // Only membership/fallback is inherited. This onboarding keeps its own detected project
          // and the live repository RTK choice; the raw column above remains 12's CAS fence.
          const completed = completeRecordedCliMembership(context, recovered);
          priorCli = recordedCliTargets(completed) ?? [];
          priorTargets = completed.agentTargets;
          inheritedFallback = hasLegacyAgentFallback(completed);
        }
      }
    }

    const cliTargets = [
      ...new Set([...priorCli, ...providerRows.filter((p) => p.enabled).map((p) => p.name)]),
    ];
    const keepFallback =
      inheritedFallback &&
      sameValue([...new Set(priorCli)].sort(), [...new Set(cliTargets)].sort());
    const { enabledCliProviders, agentTargets } = deriveRenderTargets(
      cliTargets,
      lspLanguages,
      priorTargets,
      keepFallback,
    );

    const candidates = [
      '.claude/workflow-config.json',
      ...agentTargets.flatMap((t) => [
        `${t.dir}/README.md`,
        ...agents.map((a) => agentFilePath(t, a.id)),
      ]),
      ...(wantsLocalPhpLsp(lspLanguages) ? DRUPAL_LSP_FILES.map((f) => f.rel) : []),
      '.claude/mcp_settings.json',
      'AGENTS.md',
      ...Array.from(rulesFiles),
    ];
    const existingFiles: string[] = [];
    for (const rel of candidates) {
      if ((await lstatNoFollow(ctx.repoPath, rel, { rethrow: RESOURCE_LIMITS })) !== null)
        existingFiles.push(rel);
    }

    const taskRows = await ctx.db
      .select({ repositoryId: schema.tasks.repositoryId })
      .from(schema.tasks)
      .where(eq(schema.tasks.id, ctx.taskId))
      .limit(1);
    const repositoryId = taskRows[0]?.repositoryId ?? null;
    const claimedPaths = new Set<string>();
    if (repositoryId) {
      const claimed = await ctx.db
        .select({ diskPath: schema.onboardingArtifacts.diskPath })
        .from(schema.onboardingArtifacts)
        .where(
          and(
            eq(schema.onboardingArtifacts.repositoryId, repositoryId),
            isNull(schema.onboardingArtifacts.supersededAt),
          ),
        );
      for (const row of claimed) claimedPaths.add(row.diskPath);
    }
    const unmanagedAgentFiles = await findUnmanagedAgentFiles(
      ctx.repoPath,
      agentTargets,
      agents,
      claimedPaths,
    );

    ctx.logger.info(
      {
        framework,
        language,
        plannedAgents: plannedAgents.length,
        existingFiles: existingFiles.length,
        unmanagedAgentFiles: unmanagedAgentFiles.reduce((n, g) => n + g.files.length, 0),
      },
      'generate-files detect complete',
    );
    return {
      framework,
      language,
      projectName,
      projectInfo,
      acceptedAgentIds,
      customAgentSpecs,
      lspLanguages,
      mcpSettingsJson,
      cliProviders,
      agentTargets,
      plannedAgents,
      existingFiles,
      unmanagedAgentFiles,
      rtkEnabled,
      enabledCliProviders,
      cliTargets,
      ...(keepFallback ? { legacyAgentFallback: true } : {}),
      renderContextColumn,
    };
  },

  form(_ctx, detected): FormSchema {
    const existingSummary =
      detected.existingFiles.length > 0
        ? ` ${detected.existingFiles.length} existing file(s) may be overwritten if you enable overwrite.`
        : '';
    const unmanaged = (detected.unmanagedAgentFiles ?? [])
      .filter((group) => isAgentTargetDir(group.dir))
      .map((group) => ({
        ...group,
        files: group.files.filter((name) => isUnmanagedAgentFileName(group.dir, name)),
      }))
      .filter((group) => group.files.length > 0);
    const unmanagedCount = unmanaged.reduce((n, g) => n + g.files.length, 0);
    const fields: FormSchema['fields'] = [
      {
        type: 'checkbox',
        id: 'overwrite',
        label: 'Overwrite existing files',
        default: false,
      },
    ];
    // Default OFF, like its neighbour: the move is reversible but it is the user's
    // tree, and an agent they wrote by hand is indistinguishable here from one an
    // older workflow left behind.
    if (unmanagedCount > 0) {
      fields.push({
        type: 'checkbox',
        id: 'quarantineUnmanagedAgents',
        label: `Move ${unmanagedCount} unmanaged agent definition(s) out of the agent director${unmanaged.length === 1 ? 'y' : 'ies'}`,
        description: unmanagedFilesDescription(unmanaged),
        default: false,
      });
    }
    return {
      title: 'Generate workflow files',
      description: `Plans to write ${detected.plannedAgents.length} agent file(s) plus .claude/workflow-config.json.${existingSummary}`,
      fields,
      submitLabel: 'Generate files',
    };
  },

  async apply(ctx, args): Promise<GenerateFilesApply> {
    const detected = args.detected as GenerateFilesDetect;
    const values = args.formValues as { overwrite?: boolean; quarantineUnmanagedAgents?: boolean };
    const overwrite = values.overwrite === true;
    const customBodies = new Map((detected.customAgentSpecs ?? []).map((s) => [s.id, s]));
    const agents = resolveAgents(detected.framework, detected.acceptedAgentIds, customBodies);

    const wroteFiles: string[] = [];
    const skippedFiles: string[] = [];
    const leftAsIs: string[] = [];
    const alreadyCurrent: string[] = [];
    const olderWrites: string[] = [];
    const appendedFiles: string[] = [];
    const quarantinedAgentFiles: { from: string; to: string }[] = [];
    const wroteFileHashes: Record<string, string> = {};

    // Loaded before any write, so it holds only what earlier runs wrote.
    const earlier = await loadGeneratedWrites(ctx.db, ctx.taskId);
    const noted = await loadCommitBytes(ctx.db, ctx.taskId);

    /** The bytes left at a path, which 12 checks before committing it. */
    const note = async (rel: string, value: CommitBytes | null): Promise<void> => {
      if (value === null) return;
      noted.set(rel, value);
      await recordCommitBytes(ctx, rel, value);
    };

    /** A file found current, not written. An earlier record stands, so a person's edit made since
     *  stays theirs, unless the disk is exactly this render or what an earlier run wrote. */
    const noteFound = async (rel: string, render?: string): Promise<void> => {
      const held = await readCommitBytes(ctx.repoPath, rel);
      if (held === null) return;
      const ours =
        (render !== undefined && held.raw === commitBytesOf(render).raw) ||
        held.raw === earlier.get(rel)?.raw;
      if (!noted.has(rel) || ours) await note(rel, held);
    };

    /** Whether a write over `before` leaves only onboarding's own there: a file no run noted, one
     *  holding what was noted, or one whose changes since are committed. Otherwise the older note
     *  stands, and 12 leaves the person's edit to them. */
    const oursToNote = async (rel: string, before: string | null): Promise<boolean> => {
      const left = noted.get(rel);
      if (!left || before === null || holdsContent(before, left)) return true;
      return headHolds(ctx.repoPath, rel, before);
    };

    /** Record a path as written, with the hash of the bytes that went to disk. One helper so
     *  the two write sites cannot disagree about normalisation — the reset compares against
     *  `normalizeContent` too, and a hash taken any other way silently never matches. */
    const recordWrite = async (rel: string, contents: string): Promise<void> => {
      wroteFiles.push(rel);
      const hashes = textHashes(contents);
      wroteFileHashes[rel] = hashes.normalized;
      await recordGeneratedWrite(ctx, rel, hashes);
      await note(rel, commitBytesOf(contents));
    };

    const holdsRender = async (rel: string, contents: string): Promise<boolean> => {
      const cap = Buffer.byteLength(contents, 'utf8') + 1;
      const read = await readFileNoFollow(ctx.repoPath, rel, { maxBytes: cap }).catch(() => null);
      if (read === null || read.data.length >= cap) return false;
      return normalizeContent(read.data.toString('utf8')) === normalizeContent(contents);
    };

    const holdsEarlierWrite = async (rel: string): Promise<boolean> =>
      earlier.has(rel) && (await diskHashes(ctx.repoPath, rel))?.raw === earlier.get(rel)?.raw;

    /** Whether the disk holds this render, or what an earlier run recorded writing. */
    const holdsOurs = async (rel: string, contents: string): Promise<boolean> =>
      (await holdsRender(rel, contents)) || (await holdsEarlierWrite(rel));

    const writeIfAllowed = async (rel: string, contents: string): Promise<void> => {
      // A target dir comes from the stored detect payload, which nothing validated.
      if (namesGitData(rel)) {
        ctx.logger.warn({ rel }, 'did not write a file because its path names git data');
        skippedFiles.push(rel);
        return;
      }
      // `lstatNoFollow` rather than the old `stat` probe: `stat` follows a link, and reports a
      // DANGLING one as absent — so the exists check could pass and the write then land on whatever
      // the link names. replace-atomic (the default) because every file here is machine-parsed.
      if (
        (await lstatNoFollow(ctx.repoPath, rel, { rethrow: RESOURCE_LIMITS })) !== null &&
        !overwrite
      ) {
        skippedFiles.push(rel);
        // A file holding this render or an earlier run's write is not the person's.
        if (await holdsRender(rel, contents)) alreadyCurrent.push(rel);
        else if (await holdsEarlierWrite(rel)) {
          alreadyCurrent.push(rel);
          olderWrites.push(rel);
        } else {
          leftAsIs.push(rel);
          return;
        }
        await noteFound(rel, contents);
        return;
      }
      await writeFileNoFollow(ctx.repoPath, rel, contents, { createParents: true });
      await recordWrite(rel, contents);
    };

    /** A rules file that is not UTF-8 is left byte for byte: reported skipped, never rewritten. */
    const refuseNotUtf8 = (rel: string) => (err: unknown) => {
      if (!isNotUtf8Error(err)) throw err;
      ctx.logger.warn({ rel }, 'left a file that is not valid UTF-8 as it is');
      skippedFiles.push(rel);
      leftAsIs.push(rel);
      return 'refused' as const;
    };

    /** Append text to file if not already present, or create if missing.
     *  With paired markers ("<!-- haive:X -->" ... "<!-- /haive:X -->") and the
     *  step's `overwrite` flag, the content between the markers is replaced in
     *  place so re-runs refresh the block. Without the end marker, behaviour is
     *  the legacy "never overwrite" append. */
    const appendOrCreate = async (
      rel: string,
      block: string,
      marker: string,
      endMarker?: string,
    ): Promise<void> => {
      // One descriptor for the read AND the write: reading a path and then writing it are two
      // resolutions, and the file can become a link in between.
      let appended = false;
      let before: string | null = null;
      let next: string | null = null;
      const result = await updateFileNoFollow(
        ctx.repoPath,
        rel,
        (current) => {
          before = current;
          if (current === null) return (next = block);
          if (!current.includes(marker)) {
            const sep = current.length === 0 || current.endsWith('\n') ? '' : '\n';
            appended = true;
            return (next = current + sep + block);
          }
          const start = current.indexOf(marker);
          const endAt = endMarker === undefined ? -1 : current.indexOf(endMarker, start);
          // `endAt === -1` covers both "no end marker" (the legacy never-overwrite append) and an
          // end marker sitting BEFORE the start one. The old code tested `includes(endMarker)`,
          // which is true in that second case, then took `indexOf(endMarker, start)` of -1 as a
          // position and sliced from `endMarker.length - 1` — silently mangling the file.
          if (!overwrite || endMarker === undefined || endAt === -1) return null;
          return (next =
            current.slice(0, start) + block.trimEnd() + current.slice(endAt + endMarker.length));
        },
        { create: true, createParents: true },
      ).catch(refuseNotUtf8(rel));
      if (result === 'refused') return;
      if (result !== 'unchanged') {
        if (next !== null && (await oursToNote(rel, before))) await note(rel, commitBytesOf(next));
      } else if (!noted.has(rel)) {
        await noteFound(rel);
      }
      // `wroteFiles.push`, never `recordWrite`, and that is deliberate. These are the root rules
      // files, which hold the user's own text around a Haive marker block: hashing `block` under
      // the FILE's path would record a digest that can never match the file, the same trap
      // `12-post-onboarding` already carries for its `AGENTS.md` row. It costs nothing, because a
      // root path has no `/` and so is claimed by neither arm of the reset's `claimPath` — these
      // files are reconciled by `stripHaiveContent` instead, which reads the markers themselves.
      if (result === 'created') wroteFiles.push(rel);
      else if (result === 'unchanged') skippedFiles.push(rel);
      else if (appended) appendedFiles.push(rel);
      else wroteFiles.push(rel);
    };

    await writeIfAllowed('.claude/workflow-config.json', workflowConfigJson(detected.framework));

    // Write agents + index to each maintained native destination. An explicit agent-less set
    // (such as fresh Amp-only) writes none. Only older payloads without recorded membership
    // retain the legacy Claude fallback.
    const targets =
      detected.cliTargets !== undefined
        ? detected.agentTargets
        : detected.agentTargets && detected.agentTargets.length > 0
          ? detected.agentTargets
          : [FALLBACK_AGENT_TARGET];
    if (
      detected.cliTargets === undefined &&
      detected.agentTargets &&
      detected.agentTargets.length === 0
    ) {
      ctx.logger.warn(
        'no enabled CLI provider has a file-based agents directory; writing to .claude/agents as fallback',
      );
    }
    for (const target of targets) {
      if (!isAgentTargetDir(target.dir)) {
        const refused = agents.map((agent) => agentFilePath(target, agent.id));
        if (agents.length > 0 && shouldEmitAgentsReadme(target))
          refused.push(`${target.dir}/README.md`);
        for (const rel of refused) {
          ctx.logger.warn({ rel }, 'did not write an agent file: not a catalog agent destination');
          skippedFiles.push(rel);
        }
        continue;
      }
      for (const agent of agents) {
        const content = buildAgentFileForTarget(agent, target);
        await writeIfAllowed(agentFilePath(target, agent.id), content);
      }
      if (agents.length > 0 && shouldEmitAgentsReadme(target)) {
        const indexExt = target.format === 'toml' ? 'toml' : 'md';
        await writeIfAllowed(`${target.dir}/README.md`, agentsIndexMarkdown(agents, indexExt));
      }
    }

    // Unmanaged definitions out of the pick list, only when asked. Moved rather than
    // deleted, and to a SIBLING dir rather than a subdirectory — see unmanagedAgentsDir.
    if (values.quarantineUnmanagedAgents === true) {
      for (const group of detected.unmanagedAgentFiles ?? []) {
        if (!isAgentTargetDir(group.dir)) {
          for (const name of group.files) {
            const rel = `${group.dir}/${name}`;
            ctx.logger.warn({ rel }, 'did not move an agent file: not a catalog agent destination');
            skippedFiles.push(rel);
          }
          continue;
        }
        const destDir = unmanagedAgentsDir(group.dir);
        for (const name of group.files) {
          const from = `${group.dir}/${name}`;
          if (!isUnmanagedAgentFileName(group.dir, name)) {
            ctx.logger.warn({ rel: from }, 'did not move an agent file: invalid agent filename');
            skippedFiles.push(from);
            continue;
          }
          const to = `${destDir}/${name}`;
          // The group dir is from the stored detect payload too, and `to` is where the move lands.
          if (namesGitData(from) || namesGitData(to)) {
            ctx.logger.warn({ rel: from }, 'did not move a file because its path names git data');
            skippedFiles.push(from);
            continue;
          }
          // Never clobber: a name already quarantined is an earlier run's file, and which of the
          // two a person wants is not ours to decide. `noReplace` makes that decision RACE-FREE,
          // where the `pathExists` check it replaces could pass and the name be taken before the
          // move landed — and it treats a planted link at the destination as taken rather than
          // moving the file through it.
          try {
            await renameNoFollow(ctx.repoPath, from, to, {
              noReplace: true,
              createParents: true,
            });
          } catch (err) {
            // Already quarantined, or a source that became a link between detect() and apply():
            // reported per file, because one unmovable definition must not discard the rest.
            if ((err as NodeJS.ErrnoException).code === 'EEXIST' || isPathContainmentError(err)) {
              skippedFiles.push(from);
              continue;
            }
            throw err;
          }
          quarantinedAgentFiles.push({ from, to });
          await recordAgentMoves(ctx, { moved: [{ from, to }] });
          await note(to, await readCommitBytes(ctx.repoPath, to));
        }
        if (quarantinedAgentFiles.some((q) => q.to.startsWith(`${destDir}/`))) {
          const readmeRel = `${destDir}/README.md`;
          // Not through `writeIfAllowed` — this one always overwrites — so it records its own
          // hash. Inert today, because `keptSweepReason` keeps any `*-legacy` name before the
          // claim is consulted; recorded anyway so it does not become a hole the day that changes.
          const readmeBody = legacyAgentsReadme(group.dir, destDir);
          await writeFileNoFollow(ctx.repoPath, readmeRel, readmeBody, {
            createParents: true,
          });
          await recordWrite(readmeRel, readmeBody);
          await recordAgentMoves(ctx, { wrote: [readmeRel] });
        }
      }
    }

    if (wantsLocalPhpLsp(detected.lspLanguages)) {
      for (const f of DRUPAL_LSP_FILES) {
        await writeIfAllowed(f.rel, f.content + '\n');
      }
    }

    await writeIfAllowed(
      '.claude/mcp_settings.json',
      mcpSettingsFileContent(detected.mcpSettingsJson),
    );

    // Project info block written to AGENTS.md under the haive:project-info
    // markers. AGENTS.md is the canonical home for project metadata and is
    // imported by claude-code/zai (CLAUDE.md) and gemini (GEMINI.md) via the
    // `@AGENTS.md` line; codex/amp consume AGENTS.md natively. Written
    // unconditionally so import-mode CLIs always have a target to import.
    await appendOrCreate(
      'AGENTS.md',
      projectInfoMarkdown(detected.projectInfo),
      PROJECT_INFO_START,
      PROJECT_INFO_END,
    );

    // Agent rules are consolidated into AGENTS.md — the single source of truth
    // every supported CLI reaches: codex/amp/antigravity read AGENTS.md
    // natively, and claude-code/zai/gemini import it via `@AGENTS.md`. The
    // haive:cli-rules block appended after the project-info block above is the
    // REPOSITORY's rules (its override, else the default rules), read live here so
    // what is written is current by definition, and the same for everyone who
    // onboards it; each import-mode rules file (CLAUDE.md, GEMINI.md) becomes a
    // lone `@AGENTS.md`.
    const rulesRepository = await ctx.db
      .select({ repositoryId: schema.tasks.repositoryId })
      .from(schema.tasks)
      .where(eq(schema.tasks.id, ctx.taskId))
      .limit(1);
    const rulesRepositoryId = rulesRepository[0]?.repositoryId ?? null;
    const agentRulesOverride = rulesRepositoryId
      ? await readAgentRulesOverrideRaw(ctx.db, rulesRepositoryId)
      : null;
    const rulesPlan = planRulesFiles(
      detected.cliProviders.map((p) => {
        const adapter = cliAdapterRegistry.get(p.name);
        return { rulesFile: adapter.rulesFile, rulesFileMode: adapter.rulesFileMode };
      }),
      agentRulesOverride,
    );
    if (rulesPlan.agentsRulesBlock) {
      await appendOrCreate('AGENTS.md', rulesPlan.agentsRulesBlock, CLI_RULES_START, CLI_RULES_END);
    }
    for (const rf of new Set([
      ...rulesPlan.importFiles,
      ...importRulesFilesFor(detected.cliTargets ?? []),
    ])) {
      const before = await readTextNoFollow(ctx.repoPath, rf).catch(() => null);
      const stub = await ensureRulesImportStub(ctx.repoPath, rf).catch(refuseNotUtf8(rf));
      if (stub === 'refused') continue;
      if (stub === 'created' || stub === 'appended') {
        (stub === 'created' ? wroteFiles : appendedFiles).push(rf);
        // A file holding the person's edits is not recorded as Haive's writing either.
        if (await oursToNote(rf, before)) {
          const hashes = await diskHashes(ctx.repoPath, rf);
          if (hashes !== null) await recordGeneratedWrite(ctx, rf, hashes);
          await note(rf, await readCommitBytes(ctx.repoPath, rf));
        }
      } else {
        skippedFiles.push(rf);
        if (stub === 'skipped-link' || !(await holdsOurs(rf, `${RULES_IMPORT_LINE}\n`))) {
          leftAsIs.push(rf);
        } else {
          await noteFound(rf, `${RULES_IMPORT_LINE}\n`);
        }
      }
    }
    for (const rf of rulesPlan.copyFiles) {
      if (await isLinkToAgentsMd(ctx.repoPath, rf)) {
        skippedFiles.push(rf);
        leftAsIs.push(rf);
        continue;
      }
      await appendOrCreate(
        rf,
        projectInfoMarkdown(detected.projectInfo),
        PROJECT_INFO_START,
        PROJECT_INFO_END,
      );
      if (rulesPlan.agentsRulesBlock) {
        await appendOrCreate(rf, rulesPlan.agentsRulesBlock, CLI_RULES_START, CLI_RULES_END);
      }
    }

    // RTK opt-in. The per-CLI hook settings files (.claude/settings.json,
    // .gemini/settings.json) are the only manifest-tracked RTK artifacts —
    // dedicated single-purpose files, so the upgrade path's whole-file
    // overwrite/delete is safe. They are the rtk-config TemplateItems' own
    // renderings (`_rtk-templates.ts`), so step 12 records them and toggling
    // rtk off makes the next upgrade offer them for removal. The RTK
    // awareness markdown is inlined into AGENTS.md (non-manifest, like
    // project-info and cli-rules; that upgrade strips it by its markers) so
    // every CLI reads it — native AGENTS.md readers do not expand `@` refs, and
    // CLAUDE.md/GEMINI.md stay a lone `@AGENTS.md` import.
    if (detected.rtkEnabled) {
      const enabled = detected.enabledCliProviders ?? [];
      const rtkCtx: RtkRenderInputs = {
        rtkEnabled: detected.rtkEnabled,
        enabledCliProviders: enabled,
      };
      for (const item of buildRtkTemplateItems<RtkRenderInputs>()) {
        for (const rendering of item.render(rtkCtx)) {
          await writeIfAllowed(rendering.diskPath, rendering.content);
        }
      }
      if (enabled.length > 0) {
        await appendOrCreate(
          'AGENTS.md',
          buildRtkAwarenessBlock(),
          RTK_REF_MARKER_START,
          RTK_REF_MARKER_END,
        );
      }
    }

    ctx.logger.info(
      {
        wrote: wroteFiles.length,
        appended: appendedFiles.length,
        skipped: skippedFiles.length,
        agents: agents.length,
        quarantined: quarantinedAgentFiles.length,
      },
      'generate-files apply complete',
    );
    const earlierWrites = Object.fromEntries(
      [...earlier]
        .filter(([rel]) => !(rel in wroteFileHashes))
        .map(([rel, hashes]) => [rel, hashes.normalized]),
    );
    return {
      wroteFiles: [...wroteFiles, ...appendedFiles],
      skippedFiles,
      leftAsIs,
      agentCount: agents.length,
      ...(quarantinedAgentFiles.length > 0 ? { quarantinedAgentFiles } : {}),
      agentRulesOverride,
      ...(alreadyCurrent.length > 0 ? { alreadyCurrent } : {}),
      ...(olderWrites.length > 0 ? { olderWrites } : {}),
      // LAST on purpose. `maybeEnqueueStepSummary` hands the step-summary model
      // `JSON.stringify(output, null, 2).slice(0, 4000)`, and ~90 paths against a 64-char digest
      // is more than twice that budget on its own — declared last, the slice cuts the hashes and
      // keeps the fields the recap is actually about.
      ...(Object.keys(wroteFileHashes).length > 0 ? { wroteFileHashes } : {}),
      ...(Object.keys(earlierWrites).length > 0 ? { earlierWrites } : {}),
    };
  },
};

import { appendStepWarning, StepSupersededError, taskWriteTarget } from '../../step-ownership.js';
import { assertDependencyTokens } from './_dependency-tokens.js';
import { lstatNoFollow, readTextNoFollow } from '@haive/shared/fs-safe';
import { and, desc, eq, isNull, notInArray } from 'drizzle-orm';
import { schema, type Database, type DbTx } from '@haive/database';
import {
  assertVersionToken,
  resolveTaskCliProviderId,
  canUseMuseCode,
  configService,
  getCliProviderMetadata,
  isVersionToken,
  ONBOARDING_ENVIRONMENT_SCHEMA_VERSION,
  ONBOARDING_TOOLING_SCHEMA_VERSION,
  type FormSchema,
  type FormValues,
  type OnboardingEnvironmentMirror,
  type OnboardingToolingMirror,
  type CliProviderName,
} from '@haive/shared';
import {
  ReopenStepFormError,
  type StepContext,
  type StepDefinition,
} from '../../step-definition.js';
import {
  DEFAULT_GO_VERSION,
  DEFAULT_RUST_VERSION,
  deriveEnvTemplateName,
  getTaskEnvTemplate,
  linkTaskToEnvTemplate,
  liveTasksSharingEnvTemplate,
} from './_shared.js';
import { lockTaskForComposedLsp } from '@haive/shared/composed-lsp-provider-lock';
import { loadCliProviderMetadata } from '../onboarding/_helpers.js';
import { assertKnownLspInstallContract } from '../../../sandbox/lsp-install-contract.js';
import { normalizeLspSelection } from '../../../sandbox/lsp-layer.js';
import { serenaMcpProviderEligible } from '../../../sandbox/serena-mcp-pin.js';
import {
  COMPOSED_LSP_NEW_ENVIRONMENT_ADOPTION,
  ComposedLspReplacementRefusedError,
  composedLspAdoptable,
  decideLegacyLspReplacement,
  isComposedLspSelection,
} from '../../../lsp/composed-adoption.js';
import {
  DDEV_DB_TYPES,
  matchYamlField,
  parseDdevConfig,
  type DdevConfigFields,
} from '../_ddev-config.js';
import { hasDdevConfig, resolveDdevWorkspace } from '../workflow/_task-meta.js';

/** The CLI of this decision's task default, including the current implicit default. */
async function taskCliName(
  db: Pick<Database, 'select'>,
  userId: string,
  own: string | null,
): Promise<CliProviderName | undefined> {
  const providers = await db
    .select({
      id: schema.cliProviders.id,
      name: schema.cliProviders.name,
      enabled: schema.cliProviders.enabled,
      createdAt: schema.cliProviders.createdAt,
    })
    .from(schema.cliProviders)
    .where(eq(schema.cliProviders.userId, userId));
  const providerId = resolveTaskCliProviderId(
    own,
    providers,
    !providers.some((p) => p.name === 'muse-code') ||
      (await canUseMuseCode(userId, (key) => configService.getFresh(key))),
  );
  return providers.find((p) => p.id === providerId)?.name;
}

/** Resolve capability from this decision's task default, including the current implicit default. */
async function taskCliSupportsLsp(
  db: Pick<Database, 'select'>,
  userId: string,
  own: string | null,
): Promise<boolean> {
  const name = await taskCliName(db, userId, own);
  return name ? getCliProviderMetadata(name).supportsLsp : false;
}

/** Why a repository's language servers did not reach the environment image. */
function droppedLspNote(servers: string[], cli: CliProviderName | undefined): string {
  const label = cli ? getCliProviderMetadata(cli).displayName : "the task's CLI";
  let php = false;
  try {
    php = normalizeLspSelection(servers).some(({ server }) => server === 'intelephense');
  } catch {
    // A selection nothing can read holds no server to speak for.
  }
  const covered =
    cli && php && serenaMcpProviderEligible(cli)
      ? ' PHP navigation is added to its sandbox image through the Serena server instead.'
      : '';
  return `The repository selects language servers (${servers.join(', ')}), but ${label} has no language-server plugin, so they were not installed in the environment image.${covered}`;
}

/** Step first, then task: Retry/Stop must win before a template can be linked.
 * The epoch is absent only for callers outside a fenced engine pass. */
async function fenceTemplateLink(ctx: StepContext, tx: DbTx): Promise<void> {
  if (ctx.epoch == null) return;
  const [step] = await tx
    .select({ id: schema.taskSteps.id })
    .from(schema.taskSteps)
    .where(
      and(
        eq(schema.taskSteps.id, ctx.taskStepId),
        eq(schema.taskSteps.taskId, ctx.taskId),
        notInArray(schema.taskSteps.status, ['pending', 'skipped', 'failed']),
        ctx.rerunGeneration === undefined
          ? undefined
          : eq(schema.taskSteps.rerunGeneration, ctx.rerunGeneration),
      ),
    )
    .for('no key update');
  if (!step) throw new StepSupersededError(ctx.taskStepId);
}

async function assertTemplateTaskFence(ctx: StepContext, tx: DbTx): Promise<void> {
  if (ctx.epoch == null) return;
  const [task] = await tx
    .select({ id: schema.tasks.id })
    .from(schema.tasks)
    .where(
      and(
        taskWriteTarget(ctx.taskId, { epoch: ctx.epoch }),
        eq(schema.tasks.userId, ctx.userId),
        isNull(schema.tasks.deadAt),
        eq(schema.tasks.currentStepId, '01-declare-deps'),
        eq(schema.tasks.currentRound, ctx.round),
      ),
    );
  if (!task) throw new StepSupersededError(ctx.taskStepId);
}

function refuseReplacement(
  reason: import('../../../lsp/composed-adoption.js').ComposedLspReplacementReason,
): never {
  if (reason === 'selection')
    throw new ReopenStepFormError(
      'The selected language servers cannot use the composed installation. Review the dependencies and leave replacement unchecked, or choose only supported PHP language servers. Your other answers are kept; the replacement checkbox has been reset.',
      { notice: true, reuseFormValues: true },
    );
  throw new ComposedLspReplacementRefusedError(reason);
}

// Both PHP language keys map to the single surviving env key (intelephense-extended):
// after the PHP-LSP consolidation plain php and php-extended are the same server
// (intelephense + drupal-php-lsp with CMS extensions). Legacy `php` selections
// therefore converge to the survivor here too.
const ONBOARDING_LSP_TO_ENV_KEY: Record<string, LspKey> = {
  typescript: 'vtsls',
  python: 'pyright',
  go: 'gopls',
  rust: 'rust-analyzer',
  php: 'intelephense-extended',
  'php-extended': 'intelephense-extended',
  java: 'jdtls',
};

async function loadOnboardingLspKeys(db: Database, repositoryId: string | null): Promise<LspKey[]> {
  if (!repositoryId) return [];
  const toLspKeys = (langs: unknown): LspKey[] => {
    if (!Array.isArray(langs)) return [];
    return langs
      .filter((v): v is string => typeof v === 'string')
      .map((l) => ONBOARDING_LSP_TO_ENV_KEY[l])
      .filter((v): v is LspKey => !!v);
  };

  // Prefer the repo-level onboarding mirror (survives a clone to another
  // machine); fall back to the onboarding task's 04-tooling step output for
  // repos onboarded before the mirror column existed (no backfill).
  const repo = await db.query.repositories.findFirst({
    where: eq(schema.repositories.id, repositoryId),
    columns: { onboardingTooling: true },
  });
  const mirror = repo?.onboardingTooling as OnboardingToolingMirror | null | undefined;
  if (mirror?.schemaVersion === ONBOARDING_TOOLING_SCHEMA_VERSION && mirror.tooling) {
    return toLspKeys((mirror.tooling as { lspLanguages?: unknown }).lspLanguages);
  }

  const rows = await db
    .select({ output: schema.taskSteps.output })
    .from(schema.taskSteps)
    .innerJoin(schema.tasks, eq(schema.taskSteps.taskId, schema.tasks.id))
    .where(
      and(
        eq(schema.tasks.repositoryId, repositoryId),
        eq(schema.tasks.type, 'onboarding'),
        eq(schema.taskSteps.stepId, '04-tooling-infrastructure'),
        eq(schema.taskSteps.status, 'done'),
      ),
    )
    .orderBy(desc(schema.taskSteps.endedAt))
    .limit(1);
  const out = rows[0]?.output as { tooling?: { lspLanguages?: unknown } } | null;
  return toLspKeys(out?.tooling?.lspLanguages);
}

// Map an onboarding-confirmed primaryLanguage / framework to the env-replicate
// LanguageKeys, so a stack the user already confirmed pre-fills the right runtimes
// here even when the in-repo scan comes up empty.
const ONBOARDING_LANGUAGE_TO_KEY: Record<string, LanguageKey> = {
  php: 'php',
  javascript: 'node',
  typescript: 'node',
  node: 'node',
  python: 'python',
  ruby: 'ruby',
  go: 'go',
  rust: 'rust',
  java: 'java',
};

const ONBOARDING_FRAMEWORK_TO_KEY: Record<string, LanguageKey> = {
  drupal: 'php',
  drupal7: 'php',
  laravel: 'php',
  wordpress: 'php',
  symfony: 'php',
  nodejs: 'node',
  nextjs: 'node',
  django: 'python',
  rails: 'ruby',
};

const ONBOARDING_VERSION_KEYS: { field: string; language: LanguageKey }[] = [
  { field: 'phpVersion', language: 'php' },
  { field: 'nodeVersion', language: 'node' },
  { field: 'pythonVersion', language: 'python' },
  { field: 'rubyVersion', language: 'ruby' },
  { field: 'goVersion', language: 'go' },
  { field: 'rustVersion', language: 'rust' },
  { field: 'javaVersion', language: 'java' },
];

/** Coerce a free-text onboarding database type into an env-replicate DatabaseKind. */
function normalizeDbKind(raw: string | null | undefined): DatabaseKind {
  const v = (raw ?? '').toLowerCase().trim();
  if (v === 'mariadb') return 'mariadb';
  if (v === 'postgres' || v === 'postgresql' || v === 'pgsql') return 'postgres';
  if (v === 'mysql') return 'mysql';
  if (v === 'sqlite' || v === 'sqlite3') return 'sqlite';
  return 'none';
}

/** Coerce a free-text webserver name into a DDEV `webserver_type`. Onboarding and
 *  `.ddev/config.yaml` both name it loosely ("apache", "httpd", "apache-fpm"),
 *  while the selector here is an enum. Apache is matched first so a proxy stack
 *  ("nginx in front of apache") resolves to the server that actually runs the app.
 *  Unrecognized names (lighttpd, caddy, generic) return null so the in-repo scan
 *  default stands rather than a guess. Delimited on letters rather than a word
 *  boundary or a substring test: a substring test reads "lighttpd" as "httpd" and
 *  answers Apache for it, and \\b counts "_" as a word char so it misses
 *  "apache_fpm". */
const webserverNamed = (name: string, v: string): boolean =>
  new RegExp(`(^|[^a-z])${name}\\d*([^a-z]|$)`).test(v);
export function normalizeWebserverType(raw: string | null | undefined): WebserverType | null {
  const v = (raw ?? '').toLowerCase();
  if (webserverNamed('apache', v) || webserverNamed('httpd', v)) return 'apache-fpm';
  if (webserverNamed('nginx', v)) return 'nginx-fpm';
  return null;
}

interface OnboardingDetection {
  databaseType: string | null;
  databaseVersion: string | null;
  /** Raw free-text webserver as typed at onboarding ("apache", "nginx", "httpd"),
   *  normalized to a DDEV webserver_type at the use site. */
  webserver: string | null;
  languages: LanguageKey[];
  runtimeVersions: Partial<Record<LanguageKey, string>>;
}

/** The stack the user confirmed during onboarding (02-detection-confirmation):
 *  database, per-language runtime versions, and the languages implied by the
 *  primary language / framework. Reused here so an env-replicate task pre-fills
 *  what the in-repo scan can miss (e.g. a DB version only declared in onboarding).
 *  Returns null when the repo was never onboarded. */
export async function loadOnboardingDetection(
  db: Database,
  repositoryId: string | null,
): Promise<OnboardingDetection | null> {
  if (!repositoryId) return null;

  // Prefer the repo-level onboarding mirror (survives a clone to another
  // machine); fall back to the onboarding task's 02-detection-confirmation
  // output for repos onboarded before the mirror column existed.
  const repo = await db.query.repositories.findFirst({
    where: eq(schema.repositories.id, repositoryId),
    columns: { onboardingEnvironment: true },
  });
  const mirror = repo?.onboardingEnvironment as OnboardingEnvironmentMirror | null | undefined;
  let values: Record<string, unknown> | undefined;
  if (mirror?.schemaVersion === ONBOARDING_ENVIRONMENT_SCHEMA_VERSION) {
    values = mirror.confirmedValues;
  } else {
    const rows = await db
      .select({ output: schema.taskSteps.output })
      .from(schema.taskSteps)
      .innerJoin(schema.tasks, eq(schema.taskSteps.taskId, schema.tasks.id))
      .where(
        and(
          eq(schema.tasks.repositoryId, repositoryId),
          eq(schema.tasks.type, 'onboarding'),
          eq(schema.taskSteps.stepId, '02-detection-confirmation'),
          eq(schema.taskSteps.status, 'done'),
        ),
      )
      .orderBy(desc(schema.taskSteps.endedAt))
      .limit(1);
    values = (rows[0]?.output as { values?: Record<string, unknown> } | null)?.values;
  }
  if (!values) return null;

  const str = (k: string): string | null => {
    const v = values[k];
    return typeof v === 'string' && v.trim().length > 0 ? v.trim() : null;
  };

  const languages = new Set<LanguageKey>();
  const lang = str('primaryLanguage')?.toLowerCase();
  if (lang && ONBOARDING_LANGUAGE_TO_KEY[lang]) languages.add(ONBOARDING_LANGUAGE_TO_KEY[lang]);
  const framework = str('framework')?.toLowerCase();
  if (framework && ONBOARDING_FRAMEWORK_TO_KEY[framework]) {
    languages.add(ONBOARDING_FRAMEWORK_TO_KEY[framework]);
  }
  const runtimeVersions: Partial<Record<LanguageKey, string>> = {};
  for (const { field, language } of ONBOARDING_VERSION_KEYS) {
    const v = str(field);
    if (v) {
      if (isVersionToken(v)) runtimeVersions[language] = v;
      languages.add(language);
    }
  }

  return {
    databaseType: str('databaseType'),
    databaseVersion: isVersionToken(str('databaseVersion')) ? str('databaseVersion') : null,
    webserver: str('webserver'),
    languages: Array.from(languages),
    runtimeVersions,
  };
}

type ContainerTool = 'ddev' | 'docker-compose' | 'docker' | 'none';
type WebserverType = 'apache-fpm' | 'nginx-fpm';
type DatabaseKind = 'postgres' | 'mysql' | 'mariadb' | 'sqlite' | 'none';
type LanguageKey = 'node' | 'php' | 'python' | 'ruby' | 'go' | 'rust' | 'java';
type LspKey =
  | 'intelephense'
  | 'intelephense-extended'
  | 'vtsls'
  | 'pyright'
  | 'gopls'
  | 'rust-analyzer'
  | 'solargraph'
  | 'jdtls';
export type PackageManager =
  | 'npm'
  | 'pnpm'
  | 'yarn'
  | 'bun'
  | 'composer'
  | 'pip'
  | 'poetry'
  | 'uv'
  | 'pdm'
  | 'pipenv'
  | 'bundler'
  | 'gomod'
  | 'cargo';

interface DetectedRuntime {
  language: LanguageKey;
  version: string | null;
  source: string;
  packageManager: PackageManager | null;
}

export interface DeclareDepsDetect {
  runtimes: DetectedRuntime[];
  /** Apt package suffixes required by Composer's production database extensions. */
  phpDatabaseExtensions?: string[];
  containerTool: ContainerTool;
  /** DDEV webserver_type default for the config 01c generates. apache-fpm when a
   *  .htaccess is found (honors Apache rewrite/SAPI behavior), else nginx-fpm. */
  webserver: WebserverType;
  ddevProjectName: string | null;
  needsDdevConfig?: boolean;
  database: { kind: DatabaseKind; version: string | null };
  suggestedLsp: LspKey[];
  /** Whether the selected CLI can use Haive's LSP integration. */
  cliSupportsLsp: boolean;
  /** This task's repository id, for the bottom tooling-page link. */
  repositoryId?: string | null;
  /** Per-LSP-option version badge (env key → "version (latest)"); absent for the
   *  unpinnable servers (rust-analyzer, jdtls). */
  lspVersionByOption?: Record<string, string>;
  /** "version (latest)" label for the chrome-devtools-mcp browser-testing line. */
  chromeVersionLabel?: string;
  /** Cached Chrome for Testing milestones for the version picker. Empty when the catalog has
   *  never been refreshed or its feed is down, which collapses the picker to system default
   *  rather than blocking the form — the cache is never a gate. */
  browserVersions?: Record<string, { version: string; label: string }[]>;
  /** The declared Ruby version resolved to one the sandbox image can actually install, or
   *  null when it cannot be (no catalog yet, its feed is down, or no prebuilt interpreter
   *  exists for that version). Null renders the apt install path, which is what shipped
   *  before this existed and is therefore the rollback. */
  rubyResolvedVersion?: string | null;
  /** True when this task would declare a new environment that may install its language
   *  servers in the composed layer. Absent in detect output cached before the field existed. */
  composedLspAdoptable?: boolean;
  /** True when the linked legacy environment could be replaced by a contract-2 one on this form. */
  legacyLspReplaceable?: boolean;
}

export interface DeclareDepsApply {
  envTemplateId: string;
  baseImage: string;
}

const CONTAINER_OPTIONS: { value: ContainerTool; label: string }[] = [
  { value: 'ddev', label: 'ddev (managed LAMP/LEMP stack)' },
  { value: 'docker-compose', label: 'docker compose' },
  { value: 'docker', label: 'plain docker' },
  { value: 'none', label: 'none' },
];

const WEBSERVER_OPTIONS: { value: WebserverType; label: string }[] = [
  { value: 'nginx-fpm', label: 'nginx (nginx-fpm) — DDEV default' },
  { value: 'apache-fpm', label: 'Apache (apache-fpm) — honors .htaccess, mod_php behavior' },
];

const DB_OPTIONS: { value: DatabaseKind; label: string }[] = [
  { value: 'postgres', label: 'PostgreSQL' },
  { value: 'mariadb', label: 'MariaDB' },
  { value: 'mysql', label: 'MySQL' },
  { value: 'sqlite', label: 'SQLite' },
  { value: 'none', label: 'none' },
];

const LSP_OPTIONS: { value: LspKey; label: string }[] = [
  // Single PHP LSP option — plain `intelephense` dropped (duplicate of the
  // extended one after the PHP-LSP consolidation). Legacy key still installs
  // fine; migration 0084 normalizes stored repo values.
  { value: 'intelephense-extended', label: 'Intelephense (PHP)' },
  { value: 'vtsls', label: 'vtsls (TypeScript/JavaScript)' },
  { value: 'pyright', label: 'Pyright (Python)' },
  { value: 'gopls', label: 'gopls (Go)' },
  { value: 'rust-analyzer', label: 'rust-analyzer (Rust)' },
  { value: 'solargraph', label: 'Solargraph (Ruby)' },
  { value: 'jdtls', label: 'jdtls (Java)' },
];

const RUNTIME_OPTIONS: { value: LanguageKey; label: string }[] = [
  { value: 'node', label: 'Node.js' },
  { value: 'php', label: 'PHP' },
  { value: 'python', label: 'Python' },
  { value: 'ruby', label: 'Ruby' },
  { value: 'go', label: 'Go' },
  { value: 'rust', label: 'Rust' },
  { value: 'java', label: 'Java' },
];

// Per-language runtime version fields. Each renders only when its language is
// relevant to the project (detected in-repo or carried over from onboarding), so
// irrelevant version boxes are hidden entirely.
const VERSION_FIELDS: {
  id: string;
  label: string;
  language: LanguageKey;
  fallback: string;
  description?: string;
}[] = [
  { id: 'nodeVersion', label: 'Node.js version', language: 'node', fallback: '22' },
  { id: 'phpVersion', label: 'PHP version', language: 'php', fallback: '8.3' },
  { id: 'pythonVersion', label: 'Python version', language: 'python', fallback: '3.12' },
  { id: 'javaVersion', label: 'Java version', language: 'java', fallback: '17' },
  { id: 'goVersion', label: 'Go version', language: 'go', fallback: DEFAULT_GO_VERSION },
  { id: 'rustVersion', label: 'Rust version', language: 'rust', fallback: DEFAULT_RUST_VERSION },
  // Ruby carries no fallback because there is no pin to offer: with nothing declared the
  // image takes apt's interpreter, whatever the base suite ships. A DECLARED version is
  // honoured when a prebuilt interpreter exists for it, which is what the cached catalog
  // decides — see resolveRubyVersion.
  {
    id: 'rubyVersion',
    label: 'Ruby version',
    language: 'ruby',
    fallback: '',
    description:
      'Installed from a prebuilt interpreter when one exists for this version. Leave empty to take whatever the base image ships. A two-part version (3.1) resolves to the newest patch on that line.',
  },
];

// 01c boots the worktree once one exists. Recheck at apply in case it changed
// while the form was open or this task has an older persisted form.
async function needsDdevConfig(ctx: StepContext): Promise<boolean> {
  const workspace = await resolveDdevWorkspace(ctx.db, ctx.taskId, ctx.repoPath);
  return workspace !== null && !(await hasDdevConfig(workspace));
}

export const declareDepsStep: StepDefinition<DeclareDepsDetect, DeclareDepsApply> = {
  metadata: {
    id: '01-declare-deps',
    workflowType: 'env_replicate',
    index: 1,
    title: 'Declare dependencies',
    description:
      'Detects runtimes, container tools, database and provider-supported development tooling needed by the project.',
    requiresCli: false,
    reuseLastCompletedFormValues: true,
    providerSensitive: true,
  },
  humanOnlyFormFields: ['replaceLegacyLspInstall'],

  async detect(ctx) {
    const result = await scanRepoForDeps(ctx.repoPath);
    const cliMeta = await loadCliProviderMetadata(ctx.db, ctx.cliProviderId);
    const cliSupportsLsp = cliMeta?.supportsLsp ?? false;
    const taskRow = await ctx.db.query.tasks.findFirst({
      where: eq(schema.tasks.id, ctx.taskId),
      columns: { repositoryId: true, title: true, description: true },
    });
    const repositoryId = taskRow?.repositoryId ?? null;

    // A legacy project that is ADDING a container tool has no marker file on disk
    // yet, so scanRepoForDeps returns 'none'. Honor an explicit intent in the task
    // title/description ("add ddev", "docker compose", …) so the Container tool is
    // pre-selected — otherwise 01a-app-boot tries to boot an app that cannot run
    // yet and 01c-ddev-env never generates the .ddev config. An on-disk marker
    // (ddev/compose already present) always wins; intent only fills the 'none' case.
    if (result.containerTool === 'none') {
      const intent = detectContainerToolIntent(
        `${taskRow?.title ?? ''}\n${taskRow?.description ?? ''}`,
      );
      if (intent) result.containerTool = intent;
    }

    if (cliSupportsLsp) {
      const onboardingLsp = await loadOnboardingLspKeys(ctx.db, repositoryId);
      if (onboardingLsp.length > 0) {
        result.suggestedLsp = Array.from(new Set([...result.suggestedLsp, ...onboardingLsp]));
      }
    } else {
      // Do not carry a repository/onboarding selection into an environment
      // whose selected CLI cannot expose language-server tools.
      result.suggestedLsp = [];
    }
    // Reuse the stack confirmed during onboarding to fill what the in-repo scan
    // missed: the database, and any runtimes (with versions) not found on disk —
    // a non-standard repo layout can otherwise leave the form blank.
    const onboarding = await loadOnboardingDetection(ctx.db, repositoryId);
    if (onboarding) {
      if (result.database.kind === 'none' && normalizeDbKind(onboarding.databaseType) !== 'none') {
        result.database = {
          kind: normalizeDbKind(onboarding.databaseType),
          version: onboarding.databaseVersion,
        };
      } else if (!result.database.version && onboarding.databaseVersion) {
        result.database.version = onboarding.databaseVersion;
      }
      for (const language of onboarding.languages) {
        const existing = result.runtimes.find((r) => r.language === language);
        if (existing) {
          if (!existing.version && onboarding.runtimeVersions[language]) {
            existing.version = onboarding.runtimeVersions[language]!;
          }
        } else {
          result.runtimes.push({
            language,
            version: onboarding.runtimeVersions[language] ?? null,
            source: 'onboarding',
            packageManager: null,
          });
        }
      }
    }

    // Webserver precedence, weakest first — each override below beats the one above
    // it. The base is the scan's .htaccess inference, which answers nginx-fpm for a
    // markerless legacy app because it has no marker to key on, NOT because nginx
    // was detected. Above it:
    //   1. the stack confirmed at onboarding (02-detection-confirmation), which for
    //      a markerless app is the only evidence there is — the user answering
    //      "apache" there was silently ignored here and the form offered nginx;
    //   2. an existing .ddev/config.yaml, the project's own answer. Display-only:
    //      01c-ddev-env reads deps.webserver solely to GENERATE a config that is
    //      missing, so a configured project never consumes this value;
    //   3. a webserver THIS task previously declared, so re-running never reverts a
    //      choice. Read only from a template row this task owns: 02-generate-dockerfile
    //      relinks tasks onto each other's rows, so the linked row can belong to another
    //      task — another repository, even — and reading its webserver back would
    //      re-assert a value this task never chose, over everything else here. Ownership
    //      is the row's name, which `deriveEnvTemplateName` stamps from the task id at
    //      insert and no later write changes. Observed: a task declared apache-fpm, was
    //      relinked to a row carrying nginx-fpm, and every re-run of this step read
    //      nginx-fpm back out of it.
    const onboardingWebserver = normalizeWebserverType(onboarding?.webserver);
    if (onboardingWebserver) result.webserver = onboardingWebserver;

    const ddevWebserver = normalizeWebserverType((await readDdevConfig(ctx.repoPath)).webserver);
    if (ddevWebserver) result.webserver = ddevWebserver;

    const existingTpl = await getTaskEnvTemplate(ctx.db, ctx.taskId);
    const ownTpl = existingTpl?.name === deriveEnvTemplateName(ctx.taskId) ? existingTpl : null;
    const savedWebserver = (ownTpl?.declaredDeps as Record<string, unknown> | null)?.webserver;
    if (savedWebserver === 'apache-fpm' || savedWebserver === 'nginx-fpm') {
      result.webserver = savedWebserver;
    }

    // Version labels for the LSP badges + the browser-testing (chrome-devtools-mcp)
    // line, mirroring onboarding step 04. Newest = head of the sorted-desc cache
    // list (falls back to the dist-tag latest).
    const toolRows = await ctx.db
      .select({
        name: schema.toolPackageVersions.name,
        versions: schema.toolPackageVersions.versions,
        latestVersion: schema.toolPackageVersions.latestVersion,
      })
      .from(schema.toolPackageVersions);
    const newestByTool = new Map<string, string | null>();
    for (const r of toolRows) newestByTool.set(r.name, r.versions?.[0] ?? r.latestVersion ?? null);
    const lspVersionByOption: Record<string, string> = {};
    for (const opt of LSP_OPTIONS) {
      const tool = opt.value === 'intelephense-extended' ? 'intelephense' : opt.value;
      const v = newestByTool.get(tool);
      if (v) lspVersionByOption[opt.value] = `${v} (latest)`;
    }
    const chromeNewest = newestByTool.get('chrome-devtools-mcp');
    // Browser version catalog. A missing row, an empty list or a failed refresh all land the
    // same way: no options, so the picker offers system default only.
    // Defensive on BOTH axes, because this must never be able to break environment
    // declaration: `?.` covers a client whose schema predates the table (a test double, or a
    // worker running against an older @haive/database dist), and `.catch` covers the read
    // itself failing. Either way the picker collapses to system default, which is the same
    // outcome as an empty catalog and renders the pre-picker Dockerfile.
    const browserRows = await ctx.db.query.browserVersionCache
      ?.findMany({ columns: { browser: true, versions: true } })
      .catch(() => []);
    result.browserVersions = Object.fromEntries(
      (browserRows ?? []).map((r) => [r.browser, r.versions ?? []]),
    );
    // Ruby interpreter catalog, read exactly as defensively and for exactly the same reason
    // as the browser one above: a missing row, an empty list, a failed refresh, a client
    // whose schema predates the table, or a failing read must all land as "unresolved" and
    // render the apt install path, never break environment declaration.
    const rubyRow = await ctx.db.query.runtimeVersionCache
      ?.findFirst({
        where: eq(schema.runtimeVersionCache.runtime, 'ruby'),
        columns: { versions: true },
      })
      .catch(() => null);
    result.rubyResolvedVersion = resolveRubyVersion(
      findVersion(result.runtimes, 'ruby'),
      rubyRow?.versions ?? [],
    );
    const repoLspRow = repositoryId
      ? await ctx.db
          .select({ lspServers: schema.repositories.lspServers })
          .from(schema.repositories)
          .where(eq(schema.repositories.id, repositoryId))
          .limit(1)
      : [];
    const repoLspServers = repoLspRow[0]?.lspServers;
    const effectiveLsp = repoLspServers ?? result.suggestedLsp;
    if (
      COMPOSED_LSP_NEW_ENVIRONMENT_ADOPTION &&
      cliSupportsLsp &&
      existingTpl === null &&
      // Without a repository override the editable picker can turn any suggestion into a
      // PHP-only selection. Offer the opt-out before that submit can enable adoption.
      (repoLspServers == null || isComposedLspSelection(effectiveLsp)) &&
      (
        await composedLspAdoptable(ctx.db, {
          taskId: ctx.taskId,
          userId: ctx.userId,
          defaultProviderId: ctx.cliProviderId,
        })
      ).ok
    ) {
      result.composedLspAdoptable = true;
    }
    if (
      COMPOSED_LSP_NEW_ENVIRONMENT_ADOPTION &&
      cliSupportsLsp &&
      existingTpl !== null &&
      isLegacyLspContract(existingTpl.declaredDeps)
    ) {
      const decision = await decideLegacyLspReplacement(ctx.db, {
        taskId: ctx.taskId,
        userId: ctx.userId,
        defaultProviderId: ctx.cliProviderId,
        rolloutOn: COMPOSED_LSP_NEW_ENVIRONMENT_ADOPTION,
        cliSupportsLsp,
        lspServers: effectiveLsp,
      });
      if (decision.ok) result.legacyLspReplaceable = true;
    }
    result.needsDdevConfig = await needsDdevConfig(ctx);
    result.repositoryId = repositoryId;
    result.cliSupportsLsp = cliSupportsLsp;
    result.lspVersionByOption = lspVersionByOption;
    result.chromeVersionLabel = chromeNewest ? `${chromeNewest} (latest)` : 'latest';

    return result;
  },

  form(_ctx, detected) {
    const defaultContainer = detected.containerTool;
    const defaultDb = detected.database.kind;
    const defaultRuntimes = detected.runtimes.map((r) => r.language);
    const relevantLanguages = new Set<LanguageKey>(defaultRuntimes);

    // Show each LSP server's version as a badge (absent for the unpinnable
    // servers). Versions are pinned on the tooling page (linked at the bottom).
    const lspVersionByOption = detected.lspVersionByOption ?? {};
    const lspOptions = LSP_OPTIONS.map((o) =>
      lspVersionByOption[o.value]
        ? { ...o, badge: lspVersionByOption[o.value], badgeColor: 'green' as const }
        : o,
    );

    // Only offer a browser whose install path is verified AND whose catalog has entries. A
    // type with no versions would be a select whose only option is the default, and with no
    // catalog at all the whole picker disappears -- the cache is never a gate.
    const catalogs = detected.browserVersions ?? {};
    const BROWSER_TYPES: { value: string; label: string }[] = [
      { value: 'chrome', label: 'Google Chrome' },
      { value: 'edge', label: 'Microsoft Edge' },
    ];
    const offerable = BROWSER_TYPES.filter((t) => (catalogs[t.value] ?? []).length > 0);
    const browserTypeOptions = [
      { value: '', label: 'System default (whatever the base image provides)' },
      ...offerable,
    ];
    const browserVersionFields = offerable.map((t) => ({
      type: 'select' as const,
      id: `browserVersion_${t.value}`,
      label: `${t.label} version`,
      description:
        'Latest at build time takes whatever the package source serves that day. A pinned version is reproducible.',
      visibleWhen: { field: 'browserType', equals: t.value },
      options: [
        { value: '', label: 'Latest at build time' },
        ...(catalogs[t.value] ?? []).map((v) => ({ value: v.version, label: v.label })),
      ],
      default: '',
    }));

    const fields: FormSchema['fields'] = [
      {
        type: 'multi-select',
        id: 'runtimes',
        label: 'Language runtimes',
        required: true,
        options: RUNTIME_OPTIONS,
        defaults: defaultRuntimes,
      },
      // Runtime version fields render only for languages relevant to this project
      // (found in-repo or carried over from the confirmed onboarding stack), so a
      // PHP project is not asked for Node / Python / Java versions.
      ...VERSION_FIELDS.filter((vf) => relevantLanguages.has(vf.language)).map(
        (vf): FormSchema['fields'][number] => ({
          type: 'text',
          id: vf.id,
          label: vf.label,
          ...(vf.description ? { description: vf.description } : {}),
          default: findVersion(detected.runtimes, vf.language) ?? vf.fallback,
          placeholder: vf.fallback,
        }),
      ),
      {
        type: 'select',
        id: 'containerTool',
        label: 'Container tool',
        options: CONTAINER_OPTIONS,
        default: defaultContainer,
      },
      // Only DDEV consumes webserver_type, so this is hidden unless DDEV is the
      // selected container tool (evaluated live against the select above). apache-fpm
      // matches a legacy Apache/mod_php app and honors .htaccess; nginx-fpm is DDEV's
      // default. Prefilled to apache-fpm when a .htaccess was detected in the repo.
      {
        type: 'select',
        id: 'webserver',
        label: 'DDEV web server',
        description:
          'apache-fpm matches an Apache/mod_php project (honors .htaccess and the $_SERVER vars Apache populates); nginx-fpm is DDEV’s default. Only used when the container tool is DDEV.',
        options: WEBSERVER_OPTIONS,
        default: detected.webserver,
        visibleWhen: { field: 'containerTool', equals: 'ddev' },
      },
      {
        type: 'select',
        id: 'databaseKind',
        label: 'Database',
        options: DB_OPTIONS,
        default: defaultDb,
      },
      {
        type: 'text',
        id: 'databaseVersion',
        label: 'Database version',
        requiredWhen: detected.needsDdevConfig
          ? [
              { field: 'containerTool', equals: 'ddev' },
              { field: 'databaseKind', in: [...DDEV_DB_TYPES] },
            ]
          : undefined,
        default: detected.database.version ?? '',
        placeholder: 'e.g. 15 or 10.11',
      },
      ...(detected.cliSupportsLsp
        ? [
            {
              type: 'multi-select' as const,
              id: 'lspServers',
              label: 'Language servers to preinstall',
              options: lspOptions,
              defaults: detected.suggestedLsp,
            },
          ]
        : []),
      ...(detected.composedLspAdoptable === true
        ? [
            {
              type: 'checkbox' as const,
              id: 'keepLegacyLspInstall',
              label: 'Install language servers in the environment image',
              description:
                'A selection containing only supported PHP language servers uses a separate image layer by default; Haive verifies it after the environment is built, and only Claude Code can run it. Tick this to install them in the environment image and keep other CLIs usable. Other selections already use the environment image. This choice applies when this task first declares its environment and cannot be changed afterwards.',
              default: false,
            },
          ]
        : []),
      ...(detected.legacyLspReplaceable === true
        ? [
            {
              type: 'checkbox' as const,
              id: 'replaceLegacyLspInstall',
              label: 'Replace the environment with one that installs language servers separately',
              description:
                'Creates a new environment for this task only. Language servers go in a separate image layer that Haive verifies after the build, and only Claude Code can run it. Every later step of this task runs again. Dockerfile edits of the current environment are not carried over. The current environment stays for other tasks and for undoing this.',
              default: false,
            },
          ]
        : []),
      {
        type: 'checkbox',
        id: 'preinstallDeps',
        label: 'Install project dependencies at image build time',
        description:
          'Bakes the package-manager install (npm/pnpm/composer/pip/etc.) into the Docker image so tasks start with vendored dependencies already in place. Trade-off: the image rebuilds whenever a lockfile changes. Leave off if you prefer a smaller, faster-to-build image and are happy to install deps on each task run.',
        default: detected.runtimes.length > 0,
      },
      {
        type: 'checkbox',
        id: 'browserTesting',
        label: 'Install Chrome + chrome-devtools-mcp for browser testing',
        description: `Installs headed Chromium + chrome-devtools-mcp (currently ${detected.chromeVersionLabel ?? 'latest'}) for the browser-verification steps.`,
        default: true,
      },
      // Browser + version pickers. Both are gated with a SINGLE condition each, because
      // visibleWhen supports one: the type select keys off browserTesting, and each version
      // select keys off the type. The type default is '' (system default) precisely so this
      // composes -- with browser testing off the type stays '', so neither version select
      // appears, and no second condition is needed.
      ...(browserTypeOptions.length > 1
        ? [
            {
              type: 'select' as const,
              id: 'browserType',
              label: 'Browser',
              description:
                'Which browser the verification steps drive. Chromium-family only: the agent uses chrome-devtools-mcp, which speaks the Chrome DevTools Protocol.',
              visibleWhen: { field: 'browserTesting', equals: true },
              options: browserTypeOptions,
              default: '',
            },
          ]
        : []),
      // One version select per type rather than one shared select whose options change:
      // options are static per field, and this keeps each list honest about its own source.
      ...browserVersionFields,
      {
        type: 'textarea',
        id: 'extraPackages',
        label: 'Extra system packages (one per line)',
        rows: 4,
        placeholder: 'vim\ncurl\njq',
      },
      // Only when the project actually asks for a Ruby the image cannot install. Says so
      // here as well as in the generated Dockerfile, because a silently ignored version is
      // the whole defect this resolution exists to close.
      ...(relevantLanguages.has('ruby') &&
      findVersion(detected.runtimes, 'ruby') &&
      !detected.rubyResolvedVersion
        ? [
            {
              type: 'note' as const,
              id: 'rubyVersionUnavailable',
              label: 'Ruby version',
              body: `No prebuilt Ruby ${findVersion(detected.runtimes, 'ruby')} interpreter is available for this base image, so the sandbox will install Ruby from apt instead and this version will not be applied. Edit the generated Dockerfile in the next step if you need this exact version.`,
            },
          ]
        : []),
      ...(detected.repositoryId
        ? [
            {
              type: 'note' as const,
              id: 'toolingLink',
              label: 'Tooling page',
              body: `${detected.cliSupportsLsp ? 'Pin LSP server and ' : 'Manage '}Chrome DevTools MCP versions for this repository on the [tooling page](/repos/${detected.repositoryId}/tooling) (opens in a new tab).`,
            },
          ]
        : []),
    ];

    return {
      title: 'Environment dependencies',
      description:
        'Confirm the languages, services and tooling the sandboxed environment should include.',
      fields,
      submitLabel: 'Save dependencies',
    };
  },

  reconcileReusedFormValues(_ctx, detected, reused) {
    return reconcileStaleDeps(detected, reused as DeclareDepsFormValues);
  },

  async apply(ctx, args) {
    const values = args.formValues as DeclareDepsFormValues;
    const task = await ctx.db.query.tasks.findFirst({
      where: eq(schema.tasks.id, ctx.taskId),
      columns: { repositoryId: true, cliProviderId: true },
    });
    const currentProviderId = task?.cliProviderId ?? null;
    const cliName = await taskCliName(ctx.db, ctx.userId, currentProviderId);
    const cliSupportsLsp = cliName ? getCliProviderMetadata(cliName).supportsLsp : false;
    const baseImage = computeBaseImage(values.containerTool);

    const templateName = deriveEnvTemplateName(ctx.taskId);
    const existing = await getTaskEnvTemplate(ctx.db, ctx.taskId);
    assertKnownLspInstallContract(existing?.declaredDeps ?? {});

    // Repo-level component version pins (set via the tooling-upgrade / management
    // UI). Injected into declaredDeps below so renderDockerfile + the MCP launcher
    // honor them. They live on the repo (not only in declaredDeps) because this
    // step rebuilds declaredDeps from the form every task and would otherwise wipe
    // them — including for a brand-new task that has no prior template to inherit.
    let repoLspVersions: Record<string, string | null> | null = null;
    let repoChromeMcpVersion: string | null = null;
    let repoLspServers: string[] | null = null;
    if (task?.repositoryId) {
      const repoRow = await ctx.db
        .select({
          lspServerVersions: schema.repositories.lspServerVersions,
          chromeDevtoolsMcpVersion: schema.repositories.chromeDevtoolsMcpVersion,
          lspServers: schema.repositories.lspServers,
        })
        .from(schema.repositories)
        .where(eq(schema.repositories.id, task.repositoryId))
        .limit(1);
      repoLspVersions = repoRow[0]?.lspServerVersions ?? null;
      repoChromeMcpVersion = repoRow[0]?.chromeDevtoolsMcpVersion ?? null;
      repoLspServers = repoRow[0]?.lspServers ?? null;
    }

    if (
      values.containerTool === 'ddev' &&
      DDEV_DB_TYPES.has(values.databaseKind) &&
      !values.databaseVersion?.trim() &&
      (await needsDdevConfig(ctx))
    ) {
      throw new Error(
        `Database version (databaseVersion; edit the declared dependencies) is blank: DDEV needs a version for ${values.databaseKind} when Haive writes the DDEV config`,
      );
    }

    if (values.databaseVersion)
      assertVersionToken(
        values.databaseVersion,
        'Database version (databaseVersion; edit the declared dependencies)',
      );
    assertDependencyTokens({
      lspServerVersions: repoLspVersions ?? undefined,
      chromeDevtoolsMcpVersion: repoChromeMcpVersion,
      versions: {
        node: values.nodeVersion || null,
        php: values.phpVersion || null,
        python: values.pythonVersion || null,
        java: values.javaVersion || null,
        go: values.goVersion || null,
        rust: values.rustVersion || null,
        ruby: values.rubyVersion || null,
      },
      database: { kind: values.databaseKind, version: values.databaseVersion },
    });

    for (const field of ['browserVersion_chrome', 'browserVersion_edge'] as const) {
      const value = values[field];
      if (value !== undefined && value !== null && value !== '') assertVersionToken(value, field);
    }

    const packageManagers: Partial<Record<LanguageKey, PackageManager | null>> = {};
    for (const detected of args.detected.runtimes) {
      if (values.runtimes.includes(detected.language)) {
        packageManagers[detected.language] = detected.packageManager;
      }
    }

    const lspServers = cliSupportsLsp ? (repoLspServers ?? values.lspServers ?? []) : [];

    // Re-resolve from scratch rather than trusting detect(): detect's output is cached across
    // retries, and the user can edit the version field after it ran, so the SUBMITTED value is
    // the only authoritative one. Unresolvable (or unresolved because the catalog is cold)
    // leaves the key off below, which renders the apt install path.
    const rubyCatalog = await ctx.db.query.runtimeVersionCache
      ?.findFirst({
        where: eq(schema.runtimeVersionCache.runtime, 'ruby'),
        columns: { versions: true },
      })
      .catch(() => null);
    const resolvedRuby = resolveRubyVersion(values.rubyVersion, rubyCatalog?.versions ?? []);
    // Say so out loud when a declared version is dropped. The form carries a note for the
    // same case, but form values are REUSED from the last completed task and auto-submitted,
    // so on that path nobody ever sees the form — and a silently ignored version is the exact
    // defect this resolution exists to close. A progress line costs no declaredDeps key, and
    // therefore no envTemplateHash change and no rebuild.
    if (values.rubyVersion && !resolvedRuby) {
      await ctx.emitProgress(
        `No prebuilt Ruby ${values.rubyVersion} interpreter is available for this base image — ` +
          'installing Ruby from apt instead. Edit the generated Dockerfile if you need that exact version.',
      );
    }
    let lspContract: 1 | 2 | undefined;
    let replacing = false;
    if (
      existing &&
      isLegacyLspContract(existing.declaredDeps) &&
      values.replaceLegacyLspInstall === true
    ) {
      const decision = await decideLegacyLspReplacement(ctx.db, {
        taskId: ctx.taskId,
        userId: ctx.userId,
        defaultProviderId: currentProviderId,
        rolloutOn: COMPOSED_LSP_NEW_ENVIRONMENT_ADOPTION,
        cliSupportsLsp,
        lspServers,
      });
      if (!decision.ok) refuseReplacement(decision.reason);
      lspContract = 2;
      replacing = true;
    } else if (existing) {
      lspContract = (existing.declaredDeps as { lspInstallContractVersion?: 1 | 2 } | null)
        ?.lspInstallContractVersion;
    } else if (
      COMPOSED_LSP_NEW_ENVIRONMENT_ADOPTION &&
      cliSupportsLsp &&
      isComposedLspSelection(lspServers) &&
      values.keepLegacyLspInstall !== true
    ) {
      const decision = await composedLspAdoptable(ctx.db, {
        taskId: ctx.taskId,
        userId: ctx.userId,
        defaultProviderId: currentProviderId,
      });
      if (decision.ok) lspContract = 2;
      ctx.logger.info(
        {
          taskId: ctx.taskId,
          lspInstallContract: decision.ok ? 2 : null,
          reason: decision.ok ? null : decision.reason,
        },
        'composed LSP adoption decided for a new environment',
      );
    }
    const declaredDeps: Record<string, unknown> = {
      runtimes: values.runtimes,
      versions: {
        node: values.nodeVersion || null,
        php: values.phpVersion || null,
        python: values.pythonVersion || null,
        java: values.javaVersion || null,
        // Written only when declared, unlike the four above. declaredDeps is folded into
        // `envTemplateHash`, so adding three always-present nulls would change the hash of
        // EVERY existing environment and force each one to fork a template row and rebuild
        // its image for no change at all. Absent keys leave the hash byte-identical for a
        // project that declares none of these — the same reason `browser` is conditional.
        ...(values.goVersion ? { go: values.goVersion } : {}),
        ...(values.rustVersion ? { rust: values.rustVersion } : {}),
        // Only the RESOLVED version, never the raw one: everything downstream reads this key
        // as "a prebuilt interpreter exists for this", and writing an unbuildable version
        // would have the generator emit a download URL that 404s the image build.
        ...(resolvedRuby ? { ruby: resolvedRuby } : {}),
      },
      packageManagers,
      // Only persist requirements that this image installs. DDEV owns its PHP
      // extensions; absent requirements keep existing template identities intact.
      ...(values.runtimes.includes('php') &&
      values.containerTool !== 'ddev' &&
      args.detected.phpDatabaseExtensions?.length
        ? { phpDatabaseExtensions: args.detected.phpDatabaseExtensions }
        : {}),
      preinstallDeps: values.preinstallDeps ?? true,
      containerTool: values.containerTool,
      // DDEV is the only consumer of webserver_type (01c-ddev-env reads this when it
      // generates .ddev/config.yaml). Store it only for DDEV so non-DDEV deps stay
      // clean; the select is hidden for other container tools, so default defensively.
      ...(values.containerTool === 'ddev' ? { webserver: values.webserver ?? 'nginx-fpm' } : {}),
      database: {
        kind: values.databaseKind,
        version: values.databaseVersion || null,
      },
      // Repo-level LSP override (tooling management page) wins over the
      // form/onboarding-derived set so enable/disable survives the per-task rebuild.
      // Unsupported CLIs deliberately receive an empty set even when a repo
      // retains settings for a different CLI.
      lspServers,
      ...(lspContract !== undefined ? { lspInstallContractVersion: lspContract } : {}),
      ...(cliSupportsLsp && repoLspVersions ? { lspServerVersions: repoLspVersions } : {}),
      browserTesting: values.browserTesting,
      // Absent when nothing is pinned, so the generator renders its pre-picker output and the
      // declared-deps hash is unchanged for every environment that does not use this.
      // Written only when it changes what gets installed, so the common case leaves
      // declaredDeps.browser ABSENT and the generator renders its pre-picker output --
      // which keeps the declared-deps hash stable for every environment not using this.
      //
      // Edge always needs the key (it is not the default browser), Chrome only when a
      // version is actually pinned (Chrome at latest IS the default).
      ...(() => {
        if (!values.browserTesting) return {};
        const type = (values.browserType ?? '').trim();
        if (type !== 'chrome' && type !== 'edge') return {};
        const version =
          (type === 'chrome' ? values.browserVersion_chrome : values.browserVersion_edge) ?? '';
        const pinned = version;
        if (type === 'chrome' && !pinned) return {};
        return { browser: { type, version: pinned || null } };
      })(),
      ...(repoChromeMcpVersion ? { chromeDevtoolsMcpVersion: repoChromeMcpVersion } : {}),
      extraPackages: parseExtraPackages(values.extraPackages ?? ''),
    };

    assertDependencyTokens(declaredDeps);

    if (replacing && existing) {
      const replacement = await ctx.db.transaction(async (tx) => {
        const [created] = await tx
          .insert(schema.envTemplates)
          .values({
            userId: ctx.userId,
            repositoryId: task?.repositoryId ?? null,
            name: templateName,
            baseImage,
            declaredDeps,
            status: 'pending',
          })
          .returning();
        if (!created) throw new Error('failed to insert env_template row');
        // The insert precedes the lock (it takes KEY SHARE on the repository row); see
        // lockTaskForComposedLsp for the lock order. The refusal rolls the insert back.
        await fenceTemplateLink(ctx, tx);
        const locked = await lockTaskForComposedLsp(tx, {
          userId: ctx.userId,
          taskId: ctx.taskId,
        });
        if (!locked) throw new Error('task not found');
        await assertTemplateTaskFence(ctx, tx);
        const decision = await decideLegacyLspReplacement(tx, {
          taskId: ctx.taskId,
          userId: ctx.userId,
          defaultProviderId: locked.cliProviderId,
          rolloutOn: COMPOSED_LSP_NEW_ENVIRONMENT_ADOPTION,
          cliSupportsLsp: await taskCliSupportsLsp(tx, ctx.userId, locked.cliProviderId),
          lspServers,
        });
        if (!decision.ok) refuseReplacement(decision.reason);
        await linkTaskToEnvTemplate(tx, ctx.taskId, created.id);
        await tx.insert(schema.taskEvents).values({
          taskId: ctx.taskId,
          taskStepId: ctx.taskStepId,
          eventType: 'env_template.replaced',
          payload: { sourceTemplateId: existing.id, candidateTemplateId: created.id },
        });
        return created;
      });
      ctx.logger.info(
        { envTemplateId: replacement.id, sourceTemplateId: existing.id, baseImage, templateName },
        'legacy env template replaced by a composed LSP template',
      );
      return { envTemplateId: replacement.id, baseImage };
    }

    // The form offers no server field to a CLI without the plugin, so a repository's own selection
    // would otherwise vanish with nothing saying it did. After the replacement above, which only a
    // CLI with the plugin passes: no refusal can follow and leave a note about an unwritten row.
    if (!cliSupportsLsp && repoLspServers?.length) {
      await appendStepWarning(ctx.db, ctx.taskStepId, droppedLspNote(repoLspServers, cliName));
    }

    // A changed base image or declared-deps set makes the previously saved
    // Dockerfile (and any image built from it) stale — it was rendered from
    // the OLD inputs. Drop both so step 02 re-renders from the new deps and
    // step 03 rebuilds, instead of 02's reuse path silently keeping the old
    // Dockerfile (e.g. a PHP 8.3 -> 5.6 change, which the unbuildable-PHP
    // self-heal does NOT catch). An unchanged re-run keeps any hand-edits.
    const staleDockerfile =
      !!existing &&
      (baseImage !== existing.baseImage ||
        stableStringify(declaredDeps) !== stableStringify(existing.declaredDeps ?? {}));

    // The linked row can be SHARED: 02-generate-dockerfile relinks tasks onto each
    // other's templates, so one row can define the environment of many tasks. Writing
    // a CHANGED definition into it would redefine theirs — everything that reads
    // declaredDeps (01c-ddev-env, 01a-app-boot, 01d-browser-access, the browserTesting
    // 09-gate-2 derives) would switch under them with no event, and the status/hash
    // reset below would force each of them to rebuild. Fork instead: this task takes a
    // row of its own and the sharers keep theirs. 02 then merges the fork straight
    // back onto a matching row when one exists, so forking cannot multiply rows for one
    // environment — only separate rows for environments that genuinely differ.
    const sharedWith = existing
      ? await liveTasksSharingEnvTemplate(ctx.db, existing.id, ctx.taskId)
      : [];
    if (existing && sharedWith.length > 0) {
      // Even an identical update would clear the other tasks' ready status, hash and tag.
      if (!staleDockerfile) return { envTemplateId: existing.id, baseImage };
      ctx.logger.info(
        { envTemplateId: existing.id, sharedWith, baseImage, templateName },
        'declared deps changed on a shared env template; forking a row for this task',
      );
    }

    if (existing && sharedWith.length === 0) {
      await ctx.db
        .update(schema.envTemplates)
        .set({
          baseImage,
          declaredDeps,
          repositoryId: task?.repositoryId ?? existing.repositoryId,
          status: 'pending',
          dockerfileHash: null,
          imageTag: null,
          ...(staleDockerfile
            ? { generatedDockerfile: null, builtImageId: null, lastBuiltAt: null }
            : {}),
          updatedAt: new Date(),
        })
        .where(eq(schema.envTemplates.id, existing.id));
      ctx.logger.info(
        { envTemplateId: existing.id, baseImage, templateName, staleDockerfile },
        'env template updated',
      );
      return { envTemplateId: existing.id, baseImage };
    }

    const insertTemplate = (handle: Pick<Database, 'insert'>, deps: Record<string, unknown>) =>
      handle
        .insert(schema.envTemplates)
        .values({
          userId: ctx.userId,
          repositoryId: task?.repositoryId ?? null,
          name: templateName,
          baseImage,
          declaredDeps: deps,
          status: 'pending',
        })
        .returning();
    let row: typeof schema.envTemplates.$inferSelect | undefined;
    // Only a new environment adopts. A fork carries the contract of the row it was forked from, which
    // the task already runs under, so it needs no decision.
    if (!existing && lspContract === 2) {
      row = await ctx.db.transaction(async (tx) => {
        const [created] = await insertTemplate(tx, declaredDeps);
        if (!created) throw new Error('failed to insert env_template row');
        // The insert precedes the lock (it takes KEY SHARE on the repository row); see
        // lockTaskForComposedLsp for the lock order.
        await fenceTemplateLink(ctx, tx);
        const locked = await lockTaskForComposedLsp(tx, {
          userId: ctx.userId,
          taskId: ctx.taskId,
        });
        if (!locked) throw new Error('task not found');
        await assertTemplateTaskFence(ctx, tx);
        const decision = await composedLspAdoptable(tx, {
          taskId: ctx.taskId,
          userId: ctx.userId,
          defaultProviderId: locked.cliProviderId,
        });
        if (!decision.ok) {
          // Demote: store exactly what the non-adopting path stores, no contract key.
          const { lspInstallContractVersion: _contract, ...legacyDeps } = declaredDeps;
          await tx
            .update(schema.envTemplates)
            .set({ declaredDeps: legacyDeps })
            .where(eq(schema.envTemplates.id, created.id));
          await appendStepWarning(
            tx,
            ctx.taskStepId,
            'The CLI choices changed while the environment was being saved. Language servers will be installed in the environment image using the legacy variant.',
          );
          ctx.logger.info(
            { taskId: ctx.taskId, lspInstallContract: null, reason: decision.reason },
            'composed LSP adoption refused under the task lock; storing a legacy template',
          );
        }
        await linkTaskToEnvTemplate(tx, ctx.taskId, created.id);
        return created;
      });
    } else {
      [row] = await insertTemplate(ctx.db, declaredDeps);
      if (!row) throw new Error('failed to insert env_template row');
      await linkTaskToEnvTemplate(ctx.db, ctx.taskId, row.id);
    }
    ctx.logger.info({ envTemplateId: row.id, baseImage, templateName }, 'env template declared');
    return { envTemplateId: row.id, baseImage };
  },
};

/** Prior-task reuse (metadata.reuseLastCompletedFormValues) auto-submits the last
 *  completed task's answers verbatim. Those answers can be stale: a repo with no
 *  container tool and no database when that task ran may have gained a DDEV project
 *  since — which is exactly what an "add ddev" task does. Replayed unchanged, the
 *  stale `containerTool: 'none'` lands in declaredDeps and 01c-ddev-env's shouldRun
 *  never fires, so the DDEV stack the repo now carries is never brought up.
 *
 *  Only a reused 'none' — the "nothing found" sentinel of either select — is
 *  refreshed from this task's detection. A tool or database kind the user picked
 *  is never overwritten, including when it has since disappeared from the repo.
 *  Non-token versions from older answers take safe form defaults.
 *  Manual mode never reaches here (reuse is auto-continue-gated) and already shows
 *  the freshly detected values as its form defaults. */
export function reconcileStaleDeps(
  detected: DeclareDepsDetect,
  reused: DeclareDepsFormValues,
): DeclareDepsFormValues {
  const patch: Partial<DeclareDepsFormValues> = {};
  // Blanking old manifest constraints lets validation supply safe runtime defaults.
  for (const { id } of VERSION_FIELDS) {
    if (reused[id] && !isVersionToken(reused[id])) patch[id] = '';
  }
  // DDEV checks the raw field before defaulting, so replace a stale Compose pin here.
  if (reused.databaseVersion && !isVersionToken(reused.databaseVersion)) {
    patch.databaseVersion = detected.database.version ?? '';
  }

  if (reused.containerTool === 'none' && detected.containerTool !== 'none') {
    patch.containerTool = detected.containerTool;
    // The webserver select is hidden while the container tool is not DDEV, so the
    // prior task's value for it carries no user intent — take the .htaccess-derived
    // default rather than letting apply() fall back to nginx for an Apache app.
    if (detected.containerTool === 'ddev') patch.webserver = detected.webserver;
  }

  if (reused.databaseKind === 'none' && detected.database.kind !== 'none') {
    patch.databaseKind = detected.database.kind;
    if (!(patch.databaseVersion ?? reused.databaseVersion) && detected.database.version) {
      patch.databaseVersion = detected.database.version;
    }
  }

  if (Object.hasOwn(reused, 'keepLegacyLspInstall')) {
    const { keepLegacyLspInstall: _otherTask, ...rest } = reused;
    return { ...rest, ...patch };
  }

  return Object.keys(patch).length > 0 ? { ...reused, ...patch } : reused;
}

/** Stable, key-sorted JSON serialization for comparing two declared-deps
 *  objects regardless of property order (arrays keep their order, which is
 *  semantically meaningful). Used to decide whether a re-declared dependency
 *  set actually changed, so the saved Dockerfile is only invalidated on a real
 *  change rather than on every step-01 re-run. */
export function stableStringify(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  if (value && typeof value === 'object') {
    const obj = value as Record<string, unknown>;
    return `{${Object.keys(obj)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${stableStringify(obj[k])}`)
      .join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

export interface DeclareDepsFormValues extends FormValues {
  runtimes: LanguageKey[];
  nodeVersion?: string;
  phpVersion?: string;
  pythonVersion?: string;
  javaVersion?: string;
  goVersion?: string;
  rustVersion?: string;
  rubyVersion?: string;
  containerTool: ContainerTool;
  webserver?: WebserverType;
  databaseKind: DatabaseKind;
  databaseVersion: string;
  lspServers?: LspKey[];
  /** Opt out of composed installation for a new environment; a frozen parked form lacks it. */
  keepLegacyLspInstall?: boolean;
  /** Human-only tick: replace the linked legacy environment with a composed-LSP one. */
  replaceLegacyLspInstall?: boolean;
  preinstallDeps: boolean;
  browserTesting: boolean;
  /** '' = system default, else a verified Chromium-family type. */
  browserType?: string;
  /** Per-type pinned version, '' = latest at build time. One field per type because a
   *  select's options are static, so a shared field could not switch lists. */
  browserVersion_chrome?: string;
  browserVersion_edge?: string;
  extraPackages: string;
}

/** True when a stored template's LSP install contract is absent or 1. */
function isLegacyLspContract(declaredDeps: unknown): boolean {
  const v = (declaredDeps as { lspInstallContractVersion?: number } | null)
    ?.lspInstallContractVersion;
  return v === undefined || v === 1;
}

export function computeBaseImage(containerTool: ContainerTool): string {
  switch (containerTool) {
    case 'ddev':
      // DDEV provides the app runtime (php/db/web) itself in its own nested-Docker
      // env (01c-ddev-env). The env-replicate image is only the CLI-agent sandbox,
      // so a lightweight ubuntu base + tools/LSPs is enough — and it avoids trying
      // to apt-install legacy PHP (e.g. 5.6) onto the ddev-webserver/debian base.
      return 'ubuntu:24.04';
    case 'docker-compose':
    case 'docker':
    case 'none':
      return 'ubuntu:24.04';
  }
}

function findVersion(runtimes: DetectedRuntime[], language: LanguageKey): string | null {
  return runtimes.find((r) => r.language === language)?.version ?? null;
}

/**
 * A declared Ruby version resolved to one that has a prebuilt interpreter, or null.
 *
 * Ruby is the only runtime needing this. Go and Rust publish every version at a predictable
 * URL, so their declared value is used directly; Ruby's comes from `ruby/ruby-builder`, which
 * builds a SUBSET, so a version has to be checked against the catalog before a Dockerfile
 * names a URL for it. Null is not a failure — it renders the apt install path that shipped
 * before this, so a cold cache, a downed feed and an unbuilt version all degrade the same way.
 *
 * Two-part input resolves to the newest patch on that line, because `.ruby-version` and a
 * Gemfile disagree about form: a Gemfile commonly says `ruby "3.1"` and no such artifact
 * exists. `catalog` is assumed newest-first, which is what the refresher writes.
 */
export function resolveRubyVersion(
  declared: string | null | undefined,
  catalog: { version: string }[],
): string | null {
  const want = (declared ?? '').trim().replace(/^ruby-/i, '');
  if (!want || catalog.length === 0) return null;
  if (catalog.some((c) => c.version === want)) return want;
  // Only a bare `major.minor` is widened. A three-part version that is not in the catalog is
  // a specific request that cannot be met, and quietly serving a different patch would be a
  // worse answer than falling back visibly to apt.
  if (!/^\d+\.\d+$/.test(want)) return null;
  return catalog.find((c) => c.version.startsWith(`${want}.`))?.version ?? null;
}

function parseExtraPackages(raw: string): string[] {
  return raw
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !line.startsWith('#'));
}

// A `.htaccess` (repo root or a common docroot) means the app relies on Apache
// rewrite/SAPI behavior — DDEV's apache-fpm honors it, nginx-fpm does not — so the
// generated DDEV config should default to apache-fpm. Markerless legacy apps (no
// .htaccess) fall back to nginx-fpm and the user flips the selector if needed.
const APACHE_DOCROOT_CANDIDATES = ['', 'web', 'docroot', 'public', 'html'];
async function detectWebserver(repoPath: string): Promise<WebserverType> {
  for (const sub of APACHE_DOCROOT_CANDIDATES) {
    if (await fileExists(repoPath, sub ? `${sub}/.htaccess` : '.htaccess')) return 'apache-fpm';
  }
  return 'nginx-fpm';
}

// Container-tool intent parsed from the task title/description. Pre-selects the
// Container tool when no marker is on disk yet (a legacy project ADDING a tool).
// Matched most-specific-first so "docker compose" and "ddev" win over bare
// "docker"; the word boundaries keep "dockerize"/"Dockerfile" from matching.
// Returns null when nothing is mentioned (containerTool stays whatever the scan
// found). The select is user-editable, so a false positive is one click to undo.
function detectContainerToolIntent(text: string): ContainerTool | null {
  const t = text.toLowerCase();
  if (/\bddev\b/.test(t)) return 'ddev';
  if (/\bdocker[-\s]?compose\b/.test(t)) return 'docker-compose';
  if (/\bdocker\b/.test(t)) return 'docker';
  return null;
}

export async function scanRepoForDeps(repoPath: string): Promise<DeclareDepsDetect> {
  const runtimes: DetectedRuntime[] = [];
  const suggestedLsp = new Set<LspKey>();
  const phpDatabaseExtensions = new Set<string>();

  const packageJson = await readJsonIfExists(repoPath, 'package.json');
  if (packageJson) {
    const engines = (packageJson as Record<string, unknown>).engines as
      Record<string, string> | undefined;
    const nodeVersion = engines?.node ?? null;
    runtimes.push({
      language: 'node',
      version: nodeVersion ? sanitizeVersion(nodeVersion) : null,
      source: 'package.json',
      packageManager: await detectNodePackageManager(repoPath),
    });
    suggestedLsp.add('vtsls');
  }

  const composerJson = await readJsonIfExists(repoPath, 'composer.json');
  if (composerJson) {
    const requireField = (composerJson as Record<string, unknown>).require as
      Record<string, string> | undefined;
    const phpSpec = requireField?.['php'];
    runtimes.push({
      language: 'php',
      version: phpSpec ? sanitizeVersion(phpSpec) : null,
      source: 'composer.json',
      packageManager: 'composer',
    });
    const allDeps = Object.keys(requireField ?? {});
    // These apt packages provide both the native and PDO modules. Keep this
    // allowlist in the existing manifest reader rather than scanning again.
    const databaseExtensions: Record<string, string> = {
      'ext-pdo_sqlite': 'sqlite3',
      'ext-sqlite3': 'sqlite3',
      'ext-pdo_pgsql': 'pgsql',
      'ext-pgsql': 'pgsql',
      'ext-pdo_mysql': 'mysql',
      'ext-mysqli': 'mysql',
    };
    for (const dep of allDeps) {
      if (!Object.hasOwn(databaseExtensions, dep)) continue;
      const extension = databaseExtensions[dep];
      if (extension) phpDatabaseExtensions.add(extension);
    }
    suggestedLsp.add('intelephense-extended');
  }

  const requirementsTxt = await fileExists(repoPath, 'requirements.txt');
  const pyprojectToml = await fileExists(repoPath, 'pyproject.toml');
  if (requirementsTxt || pyprojectToml) {
    const pythonVersionFile = await readTextIfExists(repoPath, '.python-version');
    runtimes.push({
      language: 'python',
      version: pythonVersionFile?.trim() || null,
      source: pyprojectToml ? 'pyproject.toml' : 'requirements.txt',
      packageManager: await detectPythonPackageManager(repoPath),
    });
    suggestedLsp.add('pyright');
  }

  const goMod = await readTextIfExists(repoPath, 'go.mod');
  if (goMod) {
    const match = goMod.match(/^go\s+(\S+)/m);
    runtimes.push({
      language: 'go',
      version: match?.[1] ?? null,
      source: 'go.mod',
      packageManager: 'gomod',
    });
    suggestedLsp.add('gopls');
  }

  const cargoToml = await readTextIfExists(repoPath, 'Cargo.toml');
  if (cargoToml) {
    const match = cargoToml.match(/rust-version\s*=\s*"([^"]+)"/);
    runtimes.push({
      language: 'rust',
      version: match?.[1] ?? null,
      source: 'Cargo.toml',
      packageManager: 'cargo',
    });
    suggestedLsp.add('rust-analyzer');
  }

  const pomXml = await readTextIfExists(repoPath, 'pom.xml');
  const buildGradle = await readTextIfExists(repoPath, 'build.gradle');
  const buildGradleKts = await readTextIfExists(repoPath, 'build.gradle.kts');
  if (pomXml || buildGradle || buildGradleKts) {
    let version: string | null = null;
    if (pomXml) {
      const m =
        pomXml.match(/<maven\.compiler\.(?:source|release)>([^<]+)</) ??
        pomXml.match(/<java\.version>([^<]+)</);
      version = m?.[1]?.trim() ?? null;
    }
    if (!version && buildGradle) {
      const m =
        buildGradle.match(/sourceCompatibility\s*=?\s*['"]?(?:JavaVersion\.VERSION_)?([\d_.]+)/) ??
        buildGradle.match(/targetCompatibility\s*=?\s*['"]?(?:JavaVersion\.VERSION_)?([\d_.]+)/);
      version = m?.[1]?.replace(/_/g, '.') ?? null;
    }
    if (!version && buildGradleKts) {
      const m = buildGradleKts.match(/JavaVersion\.VERSION_([\d_]+)/);
      version = m?.[1]?.replace(/_/g, '.') ?? null;
    }
    runtimes.push({
      language: 'java',
      version: normalizeJavaVersion(version),
      source: pomXml ? 'pom.xml' : buildGradle ? 'build.gradle' : 'build.gradle.kts',
      packageManager: null,
    });
    suggestedLsp.add('jdtls');
  }

  const gemfile = await readTextIfExists(repoPath, 'Gemfile');
  if (gemfile) {
    // `.ruby-version` wins over the Gemfile directive: it is the more specific declaration
    // and it carries a FULL version, which is what the interpreter catalog is keyed on,
    // while a Gemfile commonly says `ruby "3.1"`. It also covers the modern
    // `ruby file: ".ruby-version"` form, which the regex below correctly captures nothing
    // from (VERIFIED — it does not mis-capture, it simply yields null).
    const rubyVersionFile = await readTextIfExists(repoPath, '.ruby-version');
    const pinned = rubyVersionFile
      ?.trim()
      .split(/\r?\n/)[0]
      ?.trim()
      .replace(/^ruby-/i, '');
    const match = gemfile.match(/ruby\s+['"]([^'"]+)['"]/);
    runtimes.push({
      language: 'ruby',
      version: pinned || match?.[1] || null,
      source: pinned ? '.ruby-version' : 'Gemfile',
      packageManager: 'bundler',
    });
    suggestedLsp.add('solargraph');
  }

  const ddev = await readDdevConfig(repoPath);
  const dockerCompose = await fileExists(repoPath, 'docker-compose.yml');
  const dockerComposeAlt = await fileExists(repoPath, 'compose.yml');

  const containerTool: ContainerTool = ddev.present
    ? 'ddev'
    : dockerCompose || dockerComposeAlt
      ? 'docker-compose'
      : 'none';

  const database =
    ddev.database.kind !== 'none' ? ddev.database : await inferDatabaseFromCompose(repoPath);

  if (ddev.phpVersion) {
    const phpEntry = runtimes.find((r) => r.language === 'php');
    if (phpEntry && !phpEntry.version) phpEntry.version = ddev.phpVersion;
    if (!phpEntry) {
      runtimes.push({
        language: 'php',
        version: ddev.phpVersion,
        source: '.ddev/config.yaml',
        packageManager: null,
      });
      suggestedLsp.add('intelephense-extended');
    }
  }

  const webserver = await detectWebserver(repoPath);

  return {
    // Manifests describe constraints as well as pins. Non-tokens carry no usable pin;
    // leave the language detected so the form offers its established fallback.
    runtimes: runtimes.map((r) => {
      // The renderer historically used the first dotted component when numeric,
      // e.g. engines ">=18.17.0 <21" (already stripped to "18.17.0 <21") chose 18.
      const major = r.language === 'node' ? r.version?.split('.')[0] : null;
      if (isVersionToken(r.version)) return r;
      return { ...r, version: isVersionToken(major) && !/\D/.test(major) ? major : null };
    }),
    containerTool,
    webserver,
    ...(phpDatabaseExtensions.size > 0
      ? { phpDatabaseExtensions: [...phpDatabaseExtensions].sort() }
      : {}),
    ddevProjectName: ddev.projectName,
    database: { ...database, version: isVersionToken(database.version) ? database.version : null },
    suggestedLsp: Array.from(suggestedLsp),
    // scanRepoForDeps is also exported for callers without a task/CLI context;
    // the step's detect() fills the authoritative value from the selected CLI.
    cliSupportsLsp: false,
  };
}

interface DdevInfo {
  present: boolean;
  phpVersion: string | null;
  projectName: string | null;
  webserver: string | null;
  database: { kind: DatabaseKind; version: string | null };
}

async function readDdevConfig(repoPath: string): Promise<DdevInfo> {
  // The FIFTH reader of this one file, and it now agrees with the other four (01c-ddev-env,
  // 07c-ddev-reconcile, classifyRuntime, _browser-runtime): a config reached through a link is
  // not this project's config, so it reads as absent and DDEV is reported not present.
  const text = await readTextIfExists(repoPath, '.ddev/config.yaml');
  if (!text) {
    return {
      present: false,
      phpVersion: null,
      projectName: null,
      webserver: null,
      database: { kind: 'none', version: null },
    };
  }
  const ddev = parseDdevConfig(text);
  return {
    present: true,
    phpVersion: ddev.phpVersion,
    projectName: matchYamlField(text, 'name'),
    webserver: ddev.webserver,
    database: parseDdevDatabase(ddev),
  };
}

function parseDdevDatabase({ dbType, dbVersion }: DdevConfigFields): {
  kind: DatabaseKind;
  version: string | null;
} {
  const rawType = dbType?.toLowerCase().match(/^[a-z]+/)?.[0] ?? 'none';
  const kind: DatabaseKind =
    rawType === 'mariadb'
      ? 'mariadb'
      : rawType === 'mysql'
        ? 'mysql'
        : rawType === 'postgres' || rawType === 'postgresql'
          ? 'postgres'
          : 'none';
  return { kind, version: dbVersion };
}

async function inferDatabaseFromCompose(
  repoPath: string,
): Promise<{ kind: DatabaseKind; version: string | null }> {
  const candidates = ['docker-compose.yml', 'compose.yml'];
  for (const file of candidates) {
    const text = await readTextIfExists(repoPath, file);
    if (!text) continue;
    if (/image:\s*postgres(?::|\s)/i.test(text)) {
      const version = text.match(/image:\s*postgres:(\S+)/i)?.[1] ?? null;
      return { kind: 'postgres', version };
    }
    if (/image:\s*mariadb(?::|\s)/i.test(text)) {
      const version = text.match(/image:\s*mariadb:(\S+)/i)?.[1] ?? null;
      return { kind: 'mariadb', version };
    }
    if (/image:\s*mysql(?::|\s)/i.test(text)) {
      const version = text.match(/image:\s*mysql:(\S+)/i)?.[1] ?? null;
      return { kind: 'mysql', version };
    }
  }
  return { kind: 'none', version: null };
}

function sanitizeVersion(raw: string): string {
  return raw.replace(/^[\^~><=!]+/, '').trim();
}

function normalizeJavaVersion(raw: string | null): string | null {
  if (!raw) return raw;
  const trimmed = raw.trim();
  const parts = trimmed.split('.');
  if (parts[0] === '1' && parts[1]) return parts[1];
  return trimmed;
}

async function detectNodePackageManager(repoPath: string): Promise<PackageManager> {
  // bun.lock is Bun's text lockfile, the default since Bun 1.2; bun.lockb is the older binary one.
  if ((await fileExists(repoPath, 'bun.lockb')) || (await fileExists(repoPath, 'bun.lock')))
    return 'bun';
  if (await fileExists(repoPath, 'pnpm-lock.yaml')) return 'pnpm';
  if (await fileExists(repoPath, 'yarn.lock')) return 'yarn';
  return 'npm';
}

async function detectPythonPackageManager(repoPath: string): Promise<PackageManager> {
  if (await fileExists(repoPath, 'uv.lock')) return 'uv';
  if (await fileExists(repoPath, 'poetry.lock')) return 'poetry';
  if (await fileExists(repoPath, 'pdm.lock')) return 'pdm';
  if (await fileExists(repoPath, 'Pipfile.lock')) return 'pipenv';
  return 'pip';
}

async function readJsonIfExists(repoPath: string, rel: string): Promise<unknown | null> {
  const text = await readTextIfExists(repoPath, rel);
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

/** `repoPath` is `ctx.repoPath`, which `resolveTaskContext` sets to the repository's
 *  `storagePath ?? localPath` — the root, never a worktree — so it is a valid anchor and every
 *  marker below is a rel walked one component at a time.
 *
 *  Lenient: null already covers absent, unreadable AND refused, which is exactly what the
 *  `catch` these replaced folded together. Under-detection is the safe direction here — a
 *  marker reached through a link is not this project's marker. */
async function readTextIfExists(repoPath: string, rel: string): Promise<string | null> {
  return readTextNoFollow(repoPath, rel);
}

async function fileExists(repoPath: string, rel: string): Promise<boolean> {
  // Every caller probes a FILE — lock files, manifests, compose files, `.htaccess` — so a
  // directory of that name was never a marker, and `stat` would have followed a link here.
  return (await lstatNoFollow(repoPath, rel))?.kind === 'file';
}

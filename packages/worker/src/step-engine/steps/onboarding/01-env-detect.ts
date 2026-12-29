import { isProjectStateJournalPath } from '@haive/shared/project-state';
import path from 'node:path';
import { eq } from 'drizzle-orm';
import { schema, type Database } from '@haive/database';
import { FRAMEWORK_PATTERNS, type FrameworkName, type DetectResult } from '@haive/shared';
import {
  ensureDirNoFollow,
  lstatNoFollow,
  readdirNoFollow,
  readTextNoFollow,
} from '@haive/shared/fs-safe';
import { KB_DIR } from '@haive/shared/knowledge-paths';
import type { StepContext, StepDefinition, LlmBuildArgs } from '../../step-definition.js';
import { RetryableParseError } from '../../step-definition.js';
import {
  buildTechInventory,
  renderTechInventoryTable,
  type TechInventory,
} from './_tech-inventory.js';
import { parseJsonLoose } from '../_fenced-json.js';
import { matchYamlField, matchYamlBlockField } from '../_ddev-config.js';
import { buildFileTree, detectLanguages } from '../../../repo/framework-detect.js';
import {
  collectExtraManifestDeps,
  detectLanguageRuntimes,
  firstMajor,
  manifestPackages,
  numericVersion,
} from './_manifest-deps.js';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const GENERIC_NAMES = new Set([
  '',
  'unnamed-repo',
  'unnamed',
  'archive',
  'repo',
  'project',
  'unknown',
]);

function looksLikeBadName(name: string | null | undefined): boolean {
  if (!name) return true;
  const trimmed = name.trim().toLowerCase();
  if (GENERIC_NAMES.has(trimmed)) return true;
  if (UUID_RE.test(trimmed)) return true;
  return false;
}

function deriveNameFromGitUrl(url: string): string | null {
  const trimmed = url.trim();
  if (!trimmed) return null;
  const cleaned = trimmed.replace(/\.git\/?$/i, '').replace(/\/+$/, '');
  const lastSegment = cleaned.split(/[/:]/).pop();
  return lastSegment ? lastSegment.trim() : null;
}

/** A git config value as git reads it: quotes removed, `\\` escapes decoded and an
 *  unquoted `;` or `#` comment dropped. The upload sanitizer writes the url quoted
 *  (`import-git-config.ts` `quote()`), so the raw text would keep the quotes. */
function gitConfigValue(raw: string): string {
  let out = '';
  let quoted = false;
  for (let i = 0; i < raw.length; i++) {
    const c = raw[i]!;
    if (c === '\\') {
      const next = raw[++i];
      if (next === undefined) break;
      out += next === 'n' ? '\n' : next === 't' ? '\t' : next === 'b' ? '\b' : next;
    } else if (c === '"') quoted = !quoted;
    else if (!quoted && (c === ';' || c === '#')) break;
    else out += c;
  }
  return out.trim();
}

async function detectGitRemoteName(repoPath: string): Promise<string | null> {
  // `.git` is a directory in the repository root and a FILE in a worktree; either way the walk
  // refuses a link planted at or below it, so a repository cannot point this read elsewhere.
  const text = await readTextNoFollow(repoPath, '.git/config');
  if (!text) return null;
  const originBlockMatch = text.match(/\[remote\s+"origin"\][\s\S]*?(?=\n\[|$)/);
  const block = originBlockMatch?.[0];
  if (!block) return null;
  const urlMatch = block.match(/^\s*url\s*=\s*(.+)$/m);
  const url = urlMatch?.[1] ? gitConfigValue(urlMatch[1]) : undefined;
  if (!url) return null;
  return deriveNameFromGitUrl(url);
}

interface RepoMeta {
  name: string | null;
  detectedLanguages: Record<string, number> | null;
  fileTree: string[] | null;
}

async function loadRepoMetaForTask(
  db: Database | undefined,
  taskId: string,
): Promise<RepoMeta | null> {
  // Tests construct StepContext with `db: undefined as never`, so guard
  // before touching the query proxy.
  if (!db) return null;
  try {
    const taskRow = await db.query.tasks.findFirst({
      where: eq(schema.tasks.id, taskId),
      columns: { repositoryId: true },
    });
    if (!taskRow?.repositoryId) return null;
    const repo = await db.query.repositories.findFirst({
      where: eq(schema.repositories.id, taskRow.repositoryId),
      columns: { name: true, detectedLanguages: true, fileTree: true },
    });
    if (!repo) return null;
    return {
      name: repo.name ?? null,
      detectedLanguages: repo.detectedLanguages ?? null,
      fileTree: repo.fileTree ?? null,
    };
  } catch {
    return null;
  }
}

type ContainerType = 'ddev' | 'docker-compose' | 'lando' | 'vagrant' | 'none';

interface ContainerDetection {
  type: ContainerType;
  configFile: string | null;
  projectName: string | null;
  frameworkHint: string | null;
  databaseType: string | null;
  databaseVersion: string | null;
  webserver: string | null;
  docroot: string | null;
  runtimeVersions: Record<string, string>;
}

interface StackDetection {
  language: string | null;
  framework: FrameworkName | null;
  /** Major version of the framework, parsed deterministically from the manifest
   *  (composer drupal/core, package.json next, ...). Distinguishes same-family
   *  majors (Drupal 11 vs 12) that `framework` alone cannot. Null when unknown. */
  frameworkMajor: string | null;
  database: { type: string | null; version: string | null };
  runtimeVersions: Record<string, string>;
  indicators: string[];
  /** Direct manifest dependencies as `name@major` (composer + npm). Generic,
   *  deterministic per-package version scoping for the global KB — no per-package
   *  code, works for any dependency in a parsed manifest. */
  packages: string[];
}

interface PathsDetection {
  testPaths: string[];
  envFiles: string[];
  customCodePaths: { include: readonly string[]; exclude: readonly string[] };
}

interface EnvDetectData {
  project: {
    name: string;
    framework: FrameworkName;
    /** Major version of the framework (e.g. "11" for Drupal 11). Drives the
     *  global KB `frameworkMajor` facet at query time. */
    frameworkMajor?: string | null;
    /** Direct manifest dependencies as `name@major`; drives the `packages` facet. */
    packages?: string[];
    primaryLanguage: string;
    description: string | null;
  };
  container: ContainerDetection;
  stack: StackDetection;
  paths: PathsDetection;
  localUrl: string | null;
  testFrameworks: string[];
  buildTool: string | null;
  /** Runnable commands parsed straight out of the repo's manifests (npm/composer
   *  scripts, Makefile targets). Deterministic — never LLM-enriched, so the list
   *  only ever contains commands that genuinely exist. */
  commands: string[];
  source: 'llm' | 'deterministic';
}

/** Exported so `repo-symbols-language.test.ts` can hold `SYMBOL_SCAN_EXT` to this list: a
 *  language this recognises but that scan cannot read is a repository whose own identifiers are
 *  invisible to the citation scrub, which is how Rust, Java and Elixir each went missing. */
export const STACK_INDICATORS: { file: string; language: string }[] = [
  { file: 'package.json', language: 'javascript' },
  { file: 'composer.json', language: 'php' },
  { file: 'requirements.txt', language: 'python' },
  { file: 'pyproject.toml', language: 'python' },
  { file: 'Gemfile', language: 'ruby' },
  { file: 'Cargo.toml', language: 'rust' },
  { file: 'go.mod', language: 'go' },
  { file: 'pom.xml', language: 'java' },
  { file: 'build.gradle', language: 'java' },
  { file: 'mix.exs', language: 'elixir' },
];

// Languages that are rarely a project's "primary" language on their own —
// markup, styling and data formats. Excluded when inferring primaryLanguage
// from the file-count histogram so a CSS/HTML-heavy app isn't mislabelled.
const NON_PRIMARY_LANGUAGES = new Set([
  'CSS',
  'SCSS',
  'LESS',
  'HTML',
  'JSON',
  'YAML',
  'Markdown',
  'SQL',
  'Shell',
  'XML',
]);

// Server-side languages preferred over JS/TS when both are present, so a PHP
// backend with a vendored JavaScript frontend (whose file count can dominate)
// is still reported as PHP.
/** Exported for the same reason as `STACK_INDICATORS`: `pickPrimaryLanguage` returns these
 *  lowercased, so a name here that `SYMBOL_SCAN_EXT` cannot read is a repository whose own
 *  identifiers are invisible to the citation scrub. */
export const SERVER_LANGUAGES = new Set([
  'PHP',
  'Python',
  'Ruby',
  'Go',
  'Rust',
  'Java',
  'Kotlin',
  'C#',
  'Elixir',
  'Scala',
  'Swift',
  'C',
  'C++',
]);

/** Infer a lowercase primary language from a linguist-style
 *  {languageName: fileCount} histogram (as produced at repo ingest). Returns
 *  null when the histogram carries no usable signal. Used as a fallback when
 *  no root manifest (composer.json, package.json, ...) reveals the language. */
export function pickPrimaryLanguage(
  histogram: Record<string, number> | null | undefined,
): string | null {
  if (!histogram) return null;
  const entries = Object.entries(histogram).filter(
    ([lang, count]) => count > 0 && !NON_PRIMARY_LANGUAGES.has(lang),
  );
  if (entries.length === 0) return null;
  const servers = entries.filter(([lang]) => SERVER_LANGUAGES.has(lang));
  const pool = servers.length > 0 ? servers : entries;
  pool.sort((a, b) => b[1] - a[1]);
  const winner = pool[0]?.[0];
  return winner ? winner.toLowerCase() : null;
}

// Map the tech-inventory catalog db slug onto the vocabulary the container
// detector and the confirmation form already use.
const DB_NAME_TO_TYPE: Record<string, string> = {
  postgresql: 'postgres',
  mysql: 'mysql',
  sqlite: 'sqlite',
  mongodb: 'mongodb',
  redis: 'redis',
};

/** Pick a database type from a tech inventory (source + manifest scan).
 *  Prefers a real database over redis (a cache), ranked by file usage. Returns
 *  null when no db tech was found. Used when container orchestration config
 *  (docker-compose / ddev / lando) did not reveal a database. */
export function pickDatabaseFromInventory(inventory: TechInventory | null): string | null {
  if (!inventory) return null;
  const dbItems = inventory.items.filter((it) => it.category === 'db');
  if (dbItems.length === 0) return null;
  const nonRedis = dbItems.filter((it) => it.name !== 'redis');
  const pool = nonRedis.length > 0 ? nonRedis : dbItems;
  pool.sort((a, b) => b.fileCount - a.fileCount);
  const top = pool[0];
  return top ? (DB_NAME_TO_TYPE[top.name] ?? top.name) : null;
}

const TEST_DIR_CANDIDATES = [
  'test',
  'tests',
  'spec',
  'cypress',
  'e2e',
  '__tests__',
  'integration',
  'test-playwright',
  'playwright',
  'features',
];

/** Whether `rel` is a real file in the repository — a LINK is not one.
 *
 *  The `stat`-based check this replaces reported a dangling link as present, and a live one as
 *  whatever it pointed at, so a planted `manage.py -> …` could put the detector on the wrong
 *  framework and every later step on the wrong runtime. */
async function repoFileExists(repoPath: string, rel: string): Promise<boolean> {
  return (await lstatNoFollow(repoPath, rel))?.kind === 'file';
}

/** Whether `rel` is a real directory in the repository — a LINK to one is not.
 *
 *  Same reason as {@link repoFileExists}: the `stat` this replaces answered for a link's target,
 *  so a planted `tests -> /somewhere` put an outside path into the detected test paths, and from
 *  there into the scope pickers and the RAG index. */
async function repoDirExists(repoPath: string, rel: string): Promise<boolean> {
  return (await lstatNoFollow(repoPath, rel))?.kind === 'directory';
}

async function detectContainer(repoPath: string): Promise<ContainerDetection> {
  const empty: ContainerDetection = {
    type: 'none',
    configFile: null,
    projectName: null,
    frameworkHint: null,
    databaseType: null,
    databaseVersion: null,
    webserver: null,
    docroot: null,
    runtimeVersions: {},
  };

  const ddevText = await readTextNoFollow(repoPath, '.ddev/config.yaml');
  if (ddevText !== null) {
    const text = ddevText;
    const result: ContainerDetection = {
      type: 'ddev',
      configFile: '.ddev/config.yaml',
      projectName: matchYamlField(text, 'name'),
      frameworkHint: matchYamlField(text, 'type'),
      databaseType: matchYamlBlockField(text, 'database', 'type'),
      databaseVersion: matchYamlBlockField(text, 'database', 'version'),
      webserver: matchYamlField(text, 'webserver_type'),
      docroot: matchYamlField(text, 'docroot'),
      runtimeVersions: {},
    };
    const php = matchYamlField(text, 'php_version');
    if (php) result.runtimeVersions.php = php;
    const node = matchYamlField(text, 'nodejs_version');
    if (node) result.runtimeVersions.node = node;
    return result;
  }

  for (const compose of [
    'docker-compose.yml',
    'docker-compose.yaml',
    'compose.yml',
    'compose.yaml',
  ]) {
    const text = await readTextNoFollow(repoPath, compose);
    if (text === null) continue;
    let dbType: string | null = null;
    if (/\b(postgres|postgresql)\b/i.test(text)) dbType = 'postgres';
    else if (/\bmariadb\b/i.test(text)) dbType = 'mariadb';
    else if (/\bmysql\b/i.test(text)) dbType = 'mysql';
    else if (/\bmongo(?:db)?\b/i.test(text)) dbType = 'mongodb';
    return {
      type: 'docker-compose',
      configFile: compose,
      projectName: null,
      frameworkHint: null,
      databaseType: dbType,
      databaseVersion: null,
      webserver: null,
      docroot: null,
      runtimeVersions: {},
    };
  }

  const landoText = await readTextNoFollow(repoPath, '.lando.yml');
  if (landoText !== null) {
    const text = landoText;
    return {
      type: 'lando',
      configFile: '.lando.yml',
      projectName: matchYamlField(text, 'name'),
      frameworkHint: matchYamlField(text, 'recipe'),
      databaseType: null,
      databaseVersion: null,
      webserver: null,
      docroot: null,
      runtimeVersions: {},
    };
  }

  if (await repoFileExists(repoPath, 'Vagrantfile')) {
    return { ...empty, type: 'vagrant', configFile: 'Vagrantfile' };
  }

  return empty;
}

interface PackageJsonShape {
  name?: string;
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
  engines?: { node?: string };
  volta?: { node?: string };
}

interface ComposerJsonShape {
  name?: string;
  require?: Record<string, string>;
  ['require-dev']?: Record<string, string>;
  config?: { platform?: Record<string, string> };
}

function detectNodeFramework(pkg: PackageJsonShape): FrameworkName {
  const deps = { ...(pkg.dependencies ?? {}), ...(pkg.devDependencies ?? {}) };
  if ('next' in deps) return 'nextjs';
  if ('react' in deps || 'vue' in deps || '@angular/core' in deps) return 'nodejs';
  return 'nodejs';
}

function detectPhpFramework(composer: ComposerJsonShape): FrameworkName {
  const deps = { ...(composer.require ?? {}), ...(composer['require-dev'] ?? {}) };
  if (
    'drupal/core' in deps ||
    'drupal/core-recommended' in deps ||
    'drupal/recommended-project' in deps
  ) {
    return 'drupal';
  }
  if ('laravel/framework' in deps) return 'laravel';
  return 'general';
}

/** Manifest dependency keys that hold each framework's version, keyed by the
 *  FrameworkName env-detect classifies into. Deterministic coverage is BOUNDED
 *  by the frameworks we recognize — not arbitrary user input — so each line maps
 *  one known framework to its version dep, looked up across the union of every
 *  parsed manifest (composer, npm + workspaces, Gemfile, requirements/pyproject,
 *  ...). Frameworks not listed (general / nodejs / python / wordpress / ...) get
 *  no frameworkMajor; the kb-author LLM fills the major for arbitrary stacks at
 *  authoring time. Extend by adding a line. */
const FRAMEWORK_VERSION_KEYS: Partial<Record<FrameworkName, string[]>> = {
  drupal: ['drupal/core', 'drupal/core-recommended', 'drupal/recommended-project'],
  laravel: ['laravel/framework'],
  nextjs: ['next'],
  rails: ['rails'],
  django: ['Django', 'django'],
};

/** Deterministic framework MAJOR from the merged manifest deps. drupal7 is
 *  implicit; otherwise look up the framework's version dep(s) and take its leading
 *  integer. Null for frameworks without a registered key (the LLM handles those
 *  when authoring an entry against a specific repo). */
function extractFrameworkMajor(
  framework: FrameworkName,
  deps: Record<string, string>,
): string | null {
  if (framework === 'drupal7') return '7';
  const keys = FRAMEWORK_VERSION_KEYS[framework];
  if (!keys) return null;
  for (const key of keys) {
    const major = firstMajor(deps[key]);
    if (major) return major;
  }
  return null;
}

/** Node runtime version from the repo's own pins, in precedence order: .nvmrc,
 *  .node-version, package.json volta.node, then engines.node (a range — used
 *  last). Null when none yields a number. Lets the global KB scope by Node major
 *  WITHOUT a DDEV container (a Node project never has one). */
async function detectNodeVersion(
  repoPath: string,
  pkg: PackageJsonShape | null,
): Promise<string | null> {
  const fromFile = async (name: string): Promise<string | null> =>
    numericVersion((await readTextNoFollow(repoPath, name))?.trim() ?? null);
  return (
    (await fromFile('.nvmrc')) ??
    (await fromFile('.node-version')) ??
    numericVersion(pkg?.volta?.node) ??
    numericVersion(pkg?.engines?.node)
  );
}

/** PHP runtime version from composer.json: the pinned config.platform.php wins
 *  over the require.php constraint. Null when neither is set. Decouples PHP
 *  version-scoping from DDEV. */
function detectPhpVersion(composer: ComposerJsonShape | null): string | null {
  if (!composer) return null;
  return numericVersion(composer.config?.platform?.php) ?? numericVersion(composer.require?.php);
}

async function detectStack(
  repoPath: string,
  container: ContainerDetection,
): Promise<StackDetection> {
  const indicators: string[] = [];
  const runtimeVersions: Record<string, string> = { ...container.runtimeVersions };
  let language: string | null = null;
  let framework: FrameworkName | null = null;
  let packageDeps: Record<string, string> = {};
  let composerDeps: Record<string, string> = {};
  let pkg: PackageJsonShape | null = null;
  let composer: ComposerJsonShape | null = null;

  for (const { file, language: lang } of STACK_INDICATORS) {
    if (await repoFileExists(repoPath, file)) {
      indicators.push(file);
      if (!language) language = lang;
    }
  }

  if (indicators.includes('package.json')) {
    const text = await readTextNoFollow(repoPath, 'package.json');
    if (text) {
      try {
        pkg = JSON.parse(text) as PackageJsonShape;
        packageDeps = { ...(pkg.dependencies ?? {}), ...(pkg.devDependencies ?? {}) };
        framework = detectNodeFramework(pkg);
      } catch {
        framework = 'nodejs';
      }
    } else {
      framework = 'nodejs';
    }
  }

  if (indicators.includes('composer.json')) {
    const text = await readTextNoFollow(repoPath, 'composer.json');
    let phpFramework: FrameworkName = 'general';
    if (text) {
      try {
        composer = JSON.parse(text) as ComposerJsonShape;
        composerDeps = { ...(composer.require ?? {}), ...(composer['require-dev'] ?? {}) };
        phpFramework = detectPhpFramework(composer);
      } catch {
        /* ignore parse error */
      }
    }
    if (phpFramework === 'drupal') {
      framework = (await repoFileExists(repoPath, 'includes/bootstrap.inc')) ? 'drupal7' : 'drupal';
    } else if (phpFramework === 'laravel') {
      framework = 'laravel';
    } else if (!framework) {
      framework = 'general';
    }
    language = 'php';
  }

  if (indicators.includes('pyproject.toml') || indicators.includes('requirements.txt')) {
    if (await repoFileExists(repoPath, 'manage.py')) {
      framework = 'django';
    } else if (!framework) {
      framework = 'python';
    }
    language = 'python';
  }

  if (indicators.includes('go.mod') && !framework) {
    framework = 'go';
    language = 'go';
  }
  if (indicators.includes('Cargo.toml') && !framework) {
    framework = 'rust';
    language = 'rust';
  }
  if (indicators.includes('Gemfile') && !framework) {
    framework = 'rails';
    language = 'ruby';
  }

  // Keyed on a file WordPress SHIPS, not on one the site writes. `wp-config.php` holds the
  // DB credentials and salts and is gitignored by essentially every WordPress project, so
  // it is absent exactly when the deterministic path has to carry the detection. MEASURED
  // on two live sites: one commits it and one does not, and the one that does not was
  // classified `general` — losing the framework's whole exclude list and custom-path
  // handling — after the LLM pass failed. `06a-db-migrate` already settled on this marker
  // for the same reason; see its note on markers having to be TRACKED files.
  //
  // `wp-config.php` is kept as a FALLBACK rather than replaced, because the two markers are
  // absent on different projects: a plain install gitignores the config and tracks core,
  // while a composer-managed one (bedrock and friends) tracks a root config and DOWNLOADS
  // core at deploy, so it ships no `wp-includes/` at all. Dropping it outright turned that
  // second layout into `general` — and `paths` is computed from the framework in the same
  // pass, so a later LLM correction does not get the exclude list or the extension scan
  // back. Ordered strong-marker-first: a repo carrying both is WordPress either way.
  for (const marker of ['wp-includes/version.php', 'wp-config.php']) {
    for (const root of DOCROOT_CANDIDATES) {
      const rel = root ? `${root}/${marker}` : marker;
      if (await repoFileExists(repoPath, rel)) {
        framework = 'wordpress';
        language = 'php';
        break;
      }
    }
    if (framework === 'wordpress') break;
  }

  // Not every framework has a manifest to be named in. Drupal 7's core ships no
  // composer.json at all, and a D7 site that carries one for libraries alone names no
  // `drupal/*` in it either — both land here unrecognised. `includes/bootstrap.inc` is
  // where D7 boots and D8+ moved it under `core/`, so its presence at the root is D7
  // and nothing else. MEASURED on a live repo (9,245 files, no composer.json, that file
  // present): classified `general`, which cost the scope pickers their entire framework
  // seed — `includes/`, `sites/all/libraries/` and `sites/default/files/` are the D7
  // excludes, all three exist there, and none was offered, leaving 1,941 files of core
  // and vendored libraries to be picked as custom code and indexed for RAG.
  //
  // `general` counts as unrecognised here, not as an answer: it is what the composer
  // branch above writes when it parsed a manifest and recognised nothing in it.
  if (!framework || framework === 'general') {
    if (await repoFileExists(repoPath, 'includes/bootstrap.inc')) {
      framework = 'drupal7';
      language = 'php';
    }
  }

  // Last resort: the project owner's own declaration. DDEV's `type:` (and Lando's
  // `recipe:`) has been captured as `frameworkHint` since this step was written and
  // read by nothing — MEASURED on the same repo, `drupal7` sat in the detect output
  // beside a `general` verdict. Accepted only when it names a framework we already
  // model, because that vocabulary is DDEV's own: `magento2`, `typo3` and `backdrop`
  // have no pattern here, and its generic `php` must never become a claim.
  if ((!framework || framework === 'general') && container.frameworkHint) {
    if (container.frameworkHint in FRAMEWORK_PATTERNS) {
      framework = container.frameworkHint as FrameworkName;
    }
  }

  if (!framework) framework = 'general';

  // Runtime language majors from the repo's own manifests, so version-scoping the
  // global KB does not depend on a DDEV container. A container value (if any)
  // already sits in runtimeVersions and wins — only fill the gaps.
  if (!runtimeVersions.node) {
    const node = await detectNodeVersion(repoPath, pkg);
    if (node) runtimeVersions.node = node;
  }
  if (!runtimeVersions.php) {
    const php = detectPhpVersion(composer);
    if (php) runtimeVersions.php = php;
  }
  // Other supported languages (python/ruby/go/rust) from their own version files
  // / manifests — captured so the confirmation step can show and confirm them.
  const langRuntimes = await detectLanguageRuntimes(repoPath);
  for (const [lang, version] of Object.entries(langRuntimes)) {
    if (!runtimeVersions[lang]) runtimeVersions[lang] = version;
  }

  // Root composer.json / package.json deps (already parsed) PLUS every other
  // supported manifest (npm workspaces, Gemfile, requirements/pyproject, go.mod,
  // Cargo.toml) so a monorepo or non-JS/PHP stack still yields `name@major`
  // anchors for the global KB and a rails/django framework major.
  const extraDeps = await collectExtraManifestDeps(repoPath);
  const allDeps: Record<string, string> = {
    ...composerDeps,
    ...packageDeps,
    ...Object.fromEntries(extraDeps),
  };
  const frameworkMajor = extractFrameworkMajor(framework, allDeps);
  const packages = manifestPackages([
    ...Object.entries(composerDeps),
    ...Object.entries(packageDeps),
    ...extraDeps,
  ]);

  const dbType = container.databaseType;
  const dbVersion = container.databaseVersion;

  return {
    language,
    framework,
    frameworkMajor,
    database: { type: dbType, version: dbVersion },
    runtimeVersions,
    indicators,
    packages,
  };
}

/** Where a project may put its web root. A framework's `customPaths` are written relative
 *  to the DOCROOT, and composer templates (`web/`) and Acquia (`docroot/`) both nest it, so
 *  stat-ing the bare convention at the repo root reports "not present" for a layout where it
 *  is present one level down. Empty string first: the common case is no nesting. */
const DOCROOT_CANDIDATES = ['', 'web', 'docroot', 'public', 'html', 'public_html'] as const;

/** The WordPress extension header, read from the first file in the directory that carries
 *  one — `style.css` for a theme, the main `.php` for a plugin. Not recursive: a header in
 *  a bundled sub-library is not this extension's. */
async function wpFileHeader(repoPath: string, rel: string): Promise<string> {
  // Capped and link-refusing: these bytes decide whether an extension counts as this repo's own
  // code, which the scope pickers and the knowledge miner then act on.
  const text = await readTextNoFollow(repoPath, rel, { maxBytes: 4000 });
  if (text === null) return ''; // absent, unreadable, or reached through a link
  return /^\s*\*?\s*(Plugin Name|Theme Name)\s*:/im.test(text) ? text : '';
}

async function wpExtensionHeader(repoPath: string, rel: string): Promise<string> {
  const entries = await readdirNoFollow(repoPath, rel);
  if (entries === null) return '';
  for (const entry of entries.map((e) => e.name).sort()) {
    if (!entry.endsWith('.php') && !entry.endsWith('.css')) continue;
    const header = await wpFileHeader(repoPath, `${rel}/${entry}`);
    if (header) return header;
  }
  return '';
}

/** A second distribution marker, needed because a URI alone is not one.
 *
 *  A published extension carries release machinery a one-site plugin has no use for: an i18n
 *  `Text Domain`, a declared `License`, or the `readme.txt` `Stable tag` wordpress.org
 *  requires of everything it hosts. A bespoke plugin's header is usually Name/URI/Description/
 *  Version/Author and nothing else. MEASURED across 71 extensions on two live sites, every one
 *  of the ~60 that declares a URI also carries at least one of these three, so requiring the
 *  pair costs NO correct rejection while covering the plugin an agency publishes under its own
 *  domain — the case a URI on its own gets wrong, and gets wrong in the leaking direction.
 *
 *  `Stable tag` on its OWN was tried first and rejected on measurement: a real custom plugin
 *  ships one (`Stable tag: 1.0.0`), so as a sole marker it excluded exactly the code this
 *  guard protects. As the second half of an AND it is harmless — that plugin declares no URI. */
async function hasDistributionMarker(
  repoPath: string,
  dir: string | null,
  header: string,
): Promise<boolean> {
  if (/^\s*\*?\s*(?:Text Domain|License)\s*:\s*\S+/im.test(header)) return true;
  // A single-file plugin has no directory of its own, so the header is all there is.
  if (!dir) return false;
  // `dir` IS REPO-RELATIVE — `looksDistributed` hands over the same `rel` it scanned — and the read
  // this replaces was `readFile(path.join(dir, name))`, a relative path, which Node resolves against
  // the WORKER'S CWD rather than the repository. So the `Stable tag` half of this guard was looking
  // for the file somewhere it could never be, and only the header half was doing any work. Anchored,
  // it reads the file the caller meant; `null` still means "absent or unreadable — try the other
  // casing", which is what the `catch` it replaces meant.
  for (const name of ['readme.txt', 'README.txt']) {
    const text = await readTextNoFollow(repoPath, `${dir}/${name}`);
    if (text !== null && /^\s*Stable tag\s*:\s*\S+/im.test(text)) return true;
  }
  return false;
}

/** Whether a theme or plugin came from a distributor rather than from this project.
 *
 *  A declared `Plugin URI`/`Theme URI` is the first marker: somebody publishing an extension
 *  names where it lives. It is not sufficient on its own — an agency writing for one client
 *  points the URI at the agency — so a rejection also needs a `hasDistributionMarker`.
 *
 *  The one blanket exception is a CHILD THEME, which copies its parent's header wholesale —
 *  MEASURED, a site's own `kalium-child` carries `Theme URI: laborator.co` from the commercial
 *  parent, so the URI there says nothing about who wrote it. `Template:` is what makes it a
 *  child.
 *
 *  Used only to REJECT. Anything unmarked is treated as the project's own, which is the
 *  safe direction: a wrongly-included directory keeps knowledge local, a wrongly-excluded
 *  one lets repo-private knowledge reach the shared KB. MEASURED across two live sites (71
 *  extensions): no custom code missed, 5 third-party extensions kept.
 *
 *  KNOWN LIMIT, so nobody re-derives it: a bespoke plugin generated from the WordPress plugin
 *  boilerplate carries a URI, a Text Domain AND a license, and this classifies it distributed.
 *  No on-disk signal separates "an agency published nothing and wrote this for one client"
 *  from "a vendor published this", and every candidate was measured against those 71: a
 *  required `readme.txt` `Stable tag` loses 13 of ~60 correct rejections (every theme and most
 *  commercial plugins ship none), and requiring the extension slug to appear in the URI loses
 *  16. Both trade a rare leak for vendor directories reported to the knowledge miner as the
 *  project's own code on EVERY WordPress repo, which is the failure `d50a18aa` fixed. The
 *  residual exposure is narrowed, not covered, by 08's second promotion guard
 *  (`bodyUsesRepoSymbol`), which scans the whole tree rather than these paths and so is
 *  independent of this verdict — though its 4,000-file cap means a large WordPress repo can
 *  exhaust it before reaching a bespoke plugin. */
async function isDistributedHeader(
  repoPath: string,
  header: string,
  /** The extension's own directory RELATIVE TO THE REPOSITORY, or null for a single-file plugin. */
  dir: string | null,
  kind: 'themes' | 'plugins',
): Promise<boolean> {
  if (!/^\s*\*?\s*(?:Plugin|Theme) URI\s*:\s*https?:\/\/\S+/im.test(header)) return false;
  if (kind === 'themes' && /^\s*\*?\s*Template\s*:\s*\S+/im.test(header)) return false;
  return hasDistributionMarker(repoPath, dir, header);
}

async function looksDistributed(
  repoPath: string,
  rel: string,
  kind: 'themes' | 'plugins',
): Promise<boolean> {
  return isDistributedHeader(repoPath, await wpExtensionHeader(repoPath, rel), rel, kind);
}

/** What one framework-specific scan concluded about a repo's own code.
 *
 *  `exhaustive` decides whether the framework's CONVENTION still gets its turn afterwards,
 *  and the two scans differ on it: a `wp-content` that was read has seen every theme and
 *  plugin there is, while the Drupal walk only sees extensions sitting DIRECTLY under a
 *  parent and is blind to the common `modules/custom/<name>` nesting. `null` from a scan is
 *  the third state — nothing was determined at all. */
interface CustomPathScan {
  paths: string[];
  exhaustive: boolean;
}

/** WordPress themes and plugins this project WROTE.
 *
 *  `wp-content/themes/` is the framework's declared custom path, but unlike Drupal's
 *  `modules/custom/` it is a MIXED directory — core ships its Twenty* themes into the same
 *  place. MEASURED, naming the parent told the knowledge miner that three bundled core
 *  themes were "this repo's OWN custom code".
 *
 *  Plugins are scanned too even though `wp-content/plugins/` is an excludePath, because a
 *  site's own plugin is the case that leaks: the include is one segment deeper, so
 *  `isRepoOwnPath`'s specificity rule lets it win over the broader exclude. */
async function detectWordPressCustomPaths(repoPath: string): Promise<CustomPathScan | null> {
  const found: string[] = [];
  let scanned = false;
  for (const root of DOCROOT_CANDIDATES) {
    const base = root ? `${root}/wp-content` : 'wp-content';
    for (const kind of ['themes', 'plugins'] as const) {
      const rel = `${base}/${kind}`;
      const entries = await readdirNoFollow(repoPath, rel);
      if (entries === null) continue;
      scanned = true;
      for (const entry of entries) {
        if (entry.isDirectory()) {
          if (await looksDistributed(repoPath, `${rel}/${entry.name}`, kind)) continue;
          found.push(`${rel}/${entry.name}/`);
          continue;
        }
        // A plugin can be ONE FILE — core ships `hello.php` that way — and a bespoke one is
        // exactly the shape that leaks, since `wp-content/plugins/` is an excludePath and a
        // directory-only scan leaves nothing more specific to outrank it. Plugins only: a
        // theme needs a `style.css` and is therefore always a directory. `index.php`'s
        // silence-is-golden stub is dropped by the HEADER test rather than by its name, so
        // any other headerless file goes with it.
        if (kind !== 'plugins' || !entry.isFile() || !entry.name.endsWith('.php')) continue;
        const header = await wpFileHeader(repoPath, `${rel}/${entry.name}`);
        if (!header) continue;
        if (await isDistributedHeader(repoPath, header, null, kind)) continue;
        found.push(`${rel}/${entry.name}`);
      }
    }
    // Scanning a real wp-content is conclusive even when it yields NOTHING: every extension
    // came from a distributor. An empty `paths` here is a determination, not a shrug, which
    // is what `exhaustive` carries — the convention `wp-content/themes/` must NOT be added
    // back afterwards, or the parent of the core Twenty* themes is reported as custom code.
    if (scanned) return { paths: found, exhaustive: true };
  }
  return null;
}

/** D8+ keeps core under `core/`, so the root parents hold contrib and custom. */
const DRUPAL8_EXTENSION_PARENTS = ['modules', 'themes'] as const;

/** Where this Drupal tree can keep extensions. The answer differs by MAJOR, and on D7 it is
 *  read from disk rather than fixed.
 *
 *  D7 separates core from everything else by LOCATION: root `modules/`, `themes/` and
 *  `profiles/` are core, and contrib and custom live under `sites/`. That is already what
 *  `FRAMEWORK_PATTERNS.drupal7.excludePaths` declares, and scanning the core roots would
 *  contradict it — a core tree whose `.info` files carry no drupal.org packaging stamp
 *  (core tracked from git rather than unpacked from a release tarball) reads as 40
 *  hand-written extensions, and the deep include paths then outrank the broad core exclude
 *  in `isRepoOwnPath`. MEASURED on a live tarball-installed D7, all 40 core modules and all
 *  4 core themes ARE stamped, so that install was never affected; the stamp is a property
 *  of how core was OBTAINED, not of Drupal, which is why location decides instead.
 *
 *  Which `sites/` directory is likewise not fixed: a multisite install puts a site's own
 *  modules under `sites/<hostname>/modules` and a single-site one uses
 *  `sites/default/modules`, neither of which a `sites/all` literal covers — and the miss
 *  fails in the leaking direction, because the broad `modules/` exclude matches that path
 *  segment anyway, so an extension nobody listed reads as vendor code. One readdir of
 *  `sites/` covers `all`, `default` and every hostname directory; a site with no `modules/`
 *  or `themes/` simply fails the caller's readdir and costs nothing. */
async function drupalExtensionParents(
  repoPath: string,
  framework: FrameworkName,
): Promise<string[]> {
  if (framework !== 'drupal7') {
    return DOCROOT_CANDIDATES.flatMap((root) =>
      DRUPAL8_EXTENSION_PARENTS.map((p) => (root ? `${root}/${p}` : p)),
    );
  }
  const parents: string[] = [];
  for (const root of DOCROOT_CANDIDATES) {
    const sitesRel = root ? `${root}/sites` : 'sites';
    const entries = await readdirNoFollow(repoPath, sitesRel);
    if (entries === null) continue;
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      parents.push(`${sitesRel}/${entry.name}/modules`, `${sitesRel}/${entry.name}/themes`);
    }
  }
  return parents;
}

/** Directories under those parents that this site WROTE, rather than installed.
 *
 *  Drupal keeps contrib and custom side by side under one parent, so no path rule separates
 *  them — but drupal.org's packaging script stamps `project` and `datestamp` into every
 *  contrib `.info`/`.info.yml`, and a hand-written extension has neither. MEASURED on a live
 *  Drupal 7 site: 40 modules carry a `.info`, exactly ONE lacks `project`, and that one is
 *  the site's own. Without this the convention `sites/all/modules/custom/` was reported for
 *  a site that has no such directory, which is worse than saying nothing — see the caller.
 *
 *  A directory with no info file at all is NOT claimed: that is how `modules/contrib` and
 *  other grouping dirs look, and guessing there would re-introduce the problem. */
async function detectDrupalCustomPaths(
  repoPath: string,
  framework: FrameworkName,
): Promise<CustomPathScan> {
  const found: string[] = [];
  for (const parent of await drupalExtensionParents(repoPath, framework)) {
    const entries = await readdirNoFollow(repoPath, parent);
    if (entries === null) continue;
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.name === 'contrib') continue;
      const extRel = `${parent}/${entry.name}`;
      const names = await readdirNoFollow(repoPath, extRel);
      if (names === null) continue;
      const info =
        names.map((e) => e.name).find((n) => n.endsWith('.info') || n.endsWith('.info.yml')) ??
        null;
      if (!info) continue;
      const text = await readTextNoFollow(repoPath, `${extRel}/${info}`);
      if (text === null) continue;
      if (/^\s*project\s*[:=]/m.test(text)) continue; // packaged by drupal.org => contrib
      found.push(`${extRel}/`);
    }
  }
  // Never exhaustive, and that holds even when this DID find something: the common D8 layout
  // nests custom modules one level deeper inside `modules/custom/`, where this walk sees a
  // directory carrying no info file of its own and claims nothing. A repo with both an
  // unstamped extension directly under `modules/` and a populated `modules/custom/` is one
  // scan that finds half the answer, so the convention is unioned in rather than skipped.
  return { paths: found, exhaustive: false };
}

async function detectPaths(repoPath: string, framework: FrameworkName): Promise<PathsDetection> {
  const testPaths: string[] = [];
  for (const candidate of TEST_DIR_CANDIDATES) {
    if (await repoDirExists(repoPath, candidate)) testPaths.push(candidate);
  }

  const envFiles: string[] = [];
  await collectEnvFiles(repoPath, '', 0, envFiles);

  const pattern = FRAMEWORK_PATTERNS[framework] ?? FRAMEWORK_PATTERNS.general;
  // Filtered the same way testPaths is above, and for the same reason: a pattern's
  // customPaths are the framework's CONVENTION, not a reading of this repo. MEASURED
  // across nine onboarding runs of one Drupal 7 repo — identical on every CLI, because
  // this never reaches a model — `sites/all/modules/custom/` was reported while the
  // repo's own module sits at `sites/all/modules/activit/` beside contrib.
  //
  // Reporting it anyway is worse than reporting nothing: `repoOwnRef` (08) treats a
  // non-empty include as authoritative, so no file matched it, the "does this knowledge
  // depend on repo-private code" guard never fired, and a repo-specific page reached the
  // SHARED global KB. An empty list is the honest answer and routes that guard to its
  // `isLikelyRepoOwnPath` fallback, which works off excludePaths and gets this right.
  // Real extensions first where we can read them; the convention only fills the gap.
  // `null` means nothing was determined and the convention still gets its chance; an empty
  // ARRAY is a determination that this project has no custom code of that kind.
  const scan: CustomPathScan | null = framework.startsWith('drupal')
    ? await detectDrupalCustomPaths(repoPath, framework)
    : framework === 'wordpress'
      ? await detectWordPressCustomPaths(repoPath)
      : null;
  const customPaths: string[] = scan ? [...scan.paths] : [];
  for (const candidate of scan?.exhaustive ? [] : pattern.customPaths) {
    for (const root of DOCROOT_CANDIDATES) {
      const rel = root ? `${root}/${candidate}` : candidate;
      // None matching means the convention is not this repo's — and a link is not a match, or a
      // planted one would put the framework's convention path on an outside tree.
      if (await repoDirExists(repoPath, rel)) {
        if (!customPaths.includes(rel)) customPaths.push(rel);
        break;
      }
    }
  }
  return {
    testPaths,
    envFiles,
    customCodePaths: {
      include: customPaths,
      exclude: pattern.excludePaths,
    },
  };
}

async function collectEnvFiles(
  root: string,
  rel: string,
  depth: number,
  out: string[],
): Promise<void> {
  if (depth > 2 || out.length >= 10) return;
  const entries = (await readdirNoFollow(root, rel.split(path.sep).join('/'))) ?? [];
  for (const entry of entries) {
    if (entry.name === 'node_modules' || entry.name === '.git' || entry.name === 'vendor') continue;
    const childRel = rel ? path.join(rel, entry.name) : entry.name;
    if (isProjectStateJournalPath(childRel)) continue;
    if (entry.isFile() && entry.name.startsWith('.env')) {
      out.push(childRel);
      if (out.length >= 10) return;
    } else if (entry.isDirectory() && depth < 2) {
      await collectEnvFiles(root, childRel, depth + 1, out);
      if (out.length >= 10) return;
    }
  }
}

/* ------------------------------------------------------------------ */
/* LLM enrichment types + helpers                                      */
/* ------------------------------------------------------------------ */

interface LlmEnrichment {
  projectName: string | null;
  framework: string | null;
  primaryLanguage: string | null;
  localUrl: string | null;
  databaseType: string | null;
  databaseVersion: string | null;
  webserver: string | null;
  docroot: string | null;
  runtimeVersions: Record<string, string>;
  testFrameworks: string[];
  buildTool: string | null;
  projectDescription: string | null;
}

function parseEnrichment(raw: unknown): LlmEnrichment | null {
  if (!raw) return null;
  let text: string;
  if (typeof raw === 'string') {
    text = raw;
  } else if (typeof raw === 'object' && !Array.isArray(raw)) {
    // Already parsed object from the dispatcher
    return isValidEnrichment(raw as Record<string, unknown>)
      ? (raw as unknown as LlmEnrichment)
      : null;
  } else {
    return null;
  }
  const parsed = parseJsonLoose(text);
  if (parsed == null) return null;
  const obj = parsed as Record<string, unknown>;
  return isValidEnrichment(obj) ? (obj as unknown as LlmEnrichment) : null;
}

function isValidEnrichment(v: Record<string, unknown>): boolean {
  // Minimal shape check: at least one enriched field present
  return (
    typeof v === 'object' &&
    v !== null &&
    (typeof v.projectName === 'string' ||
      typeof v.framework === 'string' ||
      typeof v.primaryLanguage === 'string' ||
      typeof v.databaseType === 'string' ||
      typeof v.localUrl === 'string' ||
      typeof v.projectDescription === 'string' ||
      typeof v.buildTool === 'string' ||
      Array.isArray(v.testFrameworks))
  );
}

function mergeEnrichment(base: EnvDetectData, enrichment: LlmEnrichment): EnvDetectData {
  const merged = { ...base, source: 'llm' as const };

  if (enrichment.projectName && enrichment.projectName.trim().length > 0) {
    const cleaned = enrichment.projectName.trim();
    // Only override when the deterministic name is bad (UUID-shaped or
    // generic placeholder). Otherwise keep the deterministic pick — the
    // user will see and can edit it in the confirmation form anyway.
    if (looksLikeBadName(merged.project.name) && !looksLikeBadName(cleaned)) {
      merged.project = { ...merged.project, name: cleaned };
    }
  }

  if (enrichment.framework) {
    const fw = enrichment.framework as FrameworkName;
    if (fw in FRAMEWORK_PATTERNS) {
      merged.project = { ...merged.project, framework: fw };
    }
  }
  if (enrichment.primaryLanguage) {
    merged.project = { ...merged.project, primaryLanguage: enrichment.primaryLanguage };
  }
  if (enrichment.projectDescription) {
    merged.project = { ...merged.project, description: enrichment.projectDescription };
  }
  if (enrichment.localUrl) {
    merged.localUrl = enrichment.localUrl;
  }
  if (enrichment.databaseType) {
    const dbVersion = enrichment.databaseVersion ?? merged.stack.database.version;
    merged.stack = {
      ...merged.stack,
      database: { type: enrichment.databaseType, version: dbVersion },
    };
    // The confirmation form (02) and file generation (07) read the db from
    // container.databaseType, so keep it in sync or the value never surfaces.
    merged.container = {
      ...merged.container,
      databaseType: enrichment.databaseType,
      databaseVersion: enrichment.databaseVersion ?? merged.container.databaseVersion,
    };
  }
  if (enrichment.webserver) {
    merged.container = { ...merged.container, webserver: enrichment.webserver };
  }
  if (enrichment.docroot) {
    merged.container = { ...merged.container, docroot: enrichment.docroot };
  }
  if (enrichment.runtimeVersions && typeof enrichment.runtimeVersions === 'object') {
    merged.stack = {
      ...merged.stack,
      runtimeVersions: { ...merged.stack.runtimeVersions, ...enrichment.runtimeVersions },
    };
  }
  if (Array.isArray(enrichment.testFrameworks) && enrichment.testFrameworks.length > 0) {
    merged.testFrameworks = enrichment.testFrameworks;
  }
  if (enrichment.buildTool) {
    merged.buildTool = enrichment.buildTool;
  }
  return merged;
}

/* ------------------------------------------------------------------ */
/* Runnable project commands                                           */
/* ------------------------------------------------------------------ */

/** Script/target names worth writing into AGENTS.md. A repo can declare dozens
 *  of scripts; these are the ones an agent needs to build, test and check its
 *  own work, and keeping the list short is the point — the file is read on every
 *  invocation. Matched case-insensitively against the exact name and against the
 *  common namespaced form (`test:unit`, `lint:fix`). */
const COMMAND_NAMES = [
  'build',
  'test',
  'lint',
  'format',
  'typecheck',
  'check',
  'dev',
  'start',
  'e2e',
] as const;

function isInterestingCommandName(name: string): boolean {
  const lower = name.toLowerCase();
  return COMMAND_NAMES.some((known) => lower === known || lower.startsWith(`${known}:`));
}

/** Package manager a developer would actually use, from the committed lockfile.
 *  Falls back to npm — the script still runs, it is just not the repo's habit. */
async function detectNodeRunner(repoPath: string): Promise<string> {
  const byLockfile: [string, string][] = [
    ['pnpm-lock.yaml', 'pnpm'],
    ['yarn.lock', 'yarn'],
    ['bun.lockb', 'bun'],
    ['bun.lock', 'bun'],
  ];
  for (const [lockfile, runner] of byLockfile) {
    if (await repoFileExists(repoPath, lockfile)) return runner;
  }
  return 'npm';
}

/** Makefile target names — a line starting at column 0 with `name:` that is not a
 *  variable assignment (`name := ...`) or a special target (`.PHONY`). Pattern
 *  targets (`%.o:`) are skipped: they are rules, not things a developer runs. */
function parseMakefileTargets(text: string): string[] {
  const out: string[] = [];
  for (const line of text.split('\n')) {
    const m = /^([A-Za-z0-9][A-Za-z0-9_.\-:]*)\s*:(?!=)/.exec(line);
    if (m?.[1] && !m[1].includes(':')) out.push(m[1]);
  }
  return out;
}

/** Deterministic scan for the commands a developer runs in this repo. Reads only
 *  declarative manifests already present — no LLM inference, because a guessed
 *  command that does not exist is worse than no command at all. */
async function detectCommands(repoPath: string): Promise<string[]> {
  const commands: string[] = [];

  const pkgText = await readTextNoFollow(repoPath, 'package.json');
  if (pkgText) {
    try {
      const scripts = (JSON.parse(pkgText) as { scripts?: Record<string, string> }).scripts ?? {};
      const runner = await detectNodeRunner(repoPath);
      for (const name of Object.keys(scripts).filter(isInterestingCommandName)) {
        commands.push(`${runner} run ${name}`);
      }
    } catch {
      /* unparseable manifest — no commands from it */
    }
  }

  const composerText = await readTextNoFollow(repoPath, 'composer.json');
  if (composerText) {
    try {
      const scripts =
        (JSON.parse(composerText) as { scripts?: Record<string, unknown> }).scripts ?? {};
      for (const name of Object.keys(scripts).filter(isInterestingCommandName)) {
        commands.push(`composer ${name}`);
      }
    } catch {
      /* unparseable manifest */
    }
  }

  const makefileText = await readTextNoFollow(repoPath, 'Makefile');
  if (makefileText) {
    for (const target of parseMakefileTargets(makefileText).filter(isInterestingCommandName)) {
      commands.push(`make ${target}`);
    }
  }

  return [...new Set(commands)];
}

/** Test seam for detectCommands, which is otherwise reachable only through a
 *  full detect() run against a real repository. */
export const detectCommandsForTest = detectCommands;

/** Test seam for detectStack, same reason. */
export const detectStackForTest = detectStack;
export const detectPathsForTest = detectPaths;

async function collectConfigFileContents(repoPath: string): Promise<string> {
  const candidates = [
    'package.json',
    'composer.json',
    '.ddev/config.yaml',
    'docker-compose.yml',
    'docker-compose.yaml',
    '.lando.yml',
    'README.md',
    'README',
    'README.txt',
    '.env.example',
    '.env.dist',
    'Makefile',
    'Taskfile.yml',
    'turbo.json',
    'nx.json',
  ];
  const parts: string[] = [];
  for (const name of candidates) {
    const content = await readTextNoFollow(repoPath, name);
    if (content !== null) {
      // Truncate large files (README etc.) to keep prompt reasonable
      const truncated =
        content.length > 4000 ? content.slice(0, 4000) + '\n[...truncated]' : content;
      parts.push(`--- ${name} ---\n${truncated}`);
    }
  }
  return parts.join('\n\n');
}

// Source files whose names suggest database wiring or schema — surfaced to the
// LLM so it can pin down db type/version even when no manifest/container config
// exists. Matches e.g. database.php, db.inc, wp-config.php, settings.py, *.sql.
const DB_HINT_FILE_RE =
  /(?:^|\/)(?:database|db|config|configuration|connect(?:ion)?|settings|wp-config)[^/]*\.(?:php|inc|module|install|py|rb|js|ts|env)$|\.sql$/i;

async function collectSourceSamples(repoPath: string, fileTree: string[]): Promise<string> {
  const hits = fileTree.filter((p) => DB_HINT_FILE_RE.test(p)).slice(0, 2);
  const parts: string[] = [];
  for (const rel of hits) {
    // These bytes go straight into the detection prompt, and the tree they were chosen from is a
    // repository nobody vets — the reason this whole series exists.
    const content = await readTextNoFollow(repoPath, rel);
    if (content !== null) {
      const truncated =
        content.length > 2500 ? content.slice(0, 2500) + '\n[...truncated]' : content;
      parts.push(`--- ${rel} ---\n${truncated}`);
    }
  }
  return parts.join('\n\n');
}

function renderLanguageHistogram(histogram: Record<string, number> | null): string {
  if (!histogram) return '(unknown)';
  const entries = Object.entries(histogram)
    .filter(([, count]) => count > 0)
    .sort((a, b) => b[1] - a[1]);
  if (entries.length === 0) return '(none)';
  return entries.map(([lang, count]) => `${lang}: ${count}`).join(', ');
}

function renderFileTreeSummary(fileTree: string[], limit = 200): string {
  if (fileTree.length === 0) return '(empty)';
  const shown = fileTree.slice(0, limit);
  const suffix = fileTree.length > limit ? `\n[...${fileTree.length - limit} more files]` : '';
  return shown.join('\n') + suffix;
}

interface RepoIntel {
  histogram: Record<string, number> | null;
  fileTree: string[];
  techInventory: TechInventory | null;
  sourceSamples: string;
}

function buildRepoIntelSection(intel: RepoIntel): string {
  return [
    '## Repository intelligence',
    '',
    '### Detected languages (file counts)',
    renderLanguageHistogram(intel.histogram),
    '',
    '### Secondary technologies (source + manifest scan)',
    intel.techInventory ? renderTechInventoryTable(intel.techInventory) : '(none)',
    '',
    '### File tree (truncated)',
    renderFileTreeSummary(intel.fileTree),
    '',
    '### Key source samples',
    intel.sourceSamples || '(none)',
  ].join('\n');
}

function buildEnvDetectPrompt(args: LlmBuildArgs): string {
  const detected = args.detected as DetectResult;
  const data = detected.data as unknown as EnvDetectData;
  const configContents =
    ((detected.data as Record<string, unknown>).__configContents as string) ?? '';
  const repoIntel = ((detected.data as Record<string, unknown>).__repoIntel as string) ?? '';

  return [
    'You are analysing a software repository to detect its development environment.',
    'Below is what deterministic file scanning already found, plus the raw contents of key config files.',
    'Your job: confirm or correct the detection, and fill in fields that file scanning cannot determine.',
    '',
    '## Deterministic detection results',
    '```json',
    JSON.stringify(
      {
        project: data.project,
        container: { type: data.container.type, configFile: data.container.configFile },
        stack: data.stack,
        paths: data.paths,
      },
      null,
      2,
    ),
    '```',
    '',
    '## Config file contents',
    configContents || '(no config files found)',
    '',
    repoIntel,
    '',
    '## Instructions',
    `1. Project name: the deterministic guess is "${data.project.name}". If that looks like a UUID, random hex, or a generic placeholder (unnamed-repo, archive, repo, project, unknown), derive a better human-readable name from the README title, package.json "name", composer.json "name" (use the part after the slash), or similar metadata. Otherwise emit null to keep the deterministic name.`,
    '2. Confirm or correct: framework, primaryLanguage. Use the "Detected languages" file counts and the file tree above — the dominant server-side language is usually the primary language even when there is no manifest (e.g. a PHP app with no composer.json). Emit primaryLanguage as a lowercase token (php, javascript, python, ...).',
    '3. Detect the local development URL (from DDEV config, docker-compose port mappings, .env files, etc.)',
    '4. Detect database type and version. Infer from the secondary-technologies table and the key source samples (e.g. mysqli_*/mysql_* or PDO mysql -> mysql; pg_* -> postgres) even when no container config declares a database.',
    '5. Identify the webserver (nginx, apache, etc.) and document root',
    '6. Identify test frameworks (jest, vitest, phpunit, playwright, cypress, pytest, etc.) from config files or dependencies',
    '7. Identify build tooling (vite, webpack, esbuild, turbo, nx, etc.)',
    '8. Write a 1-2 sentence project description based on README or project structure',
    '9. Detect runtime versions (PHP, Node, Python, etc.) from config files',
    '',
    '## Required output format',
    'Emit exactly ONE JSON object inside a ```json fenced code block with this shape:',
    '```',
    '{',
    '  "projectName": "<human-readable name or null to keep the deterministic guess>",',
    '  "framework": "<FrameworkName or null if deterministic was correct>",',
    '  "primaryLanguage": "<language or null>",',
    '  "localUrl": "<url or null>",',
    '  "databaseType": "<type or null>",',
    '  "databaseVersion": "<version or null>",',
    '  "webserver": "<nginx|apache|... or null>",',
    '  "docroot": "<relative path or null>",',
    '  "runtimeVersions": { "php": "8.3", "node": "22" },',
    '  "testFrameworks": ["phpunit", "playwright"],',
    '  "buildTool": "<vite|webpack|... or null>",',
    '  "projectDescription": "<1-2 sentence description or null>"',
    '}',
    '```',
    'Only emit fields you can determine from the provided data. Use null for unknowns.',
    'Do not emit any prose outside the fenced block.',
  ].join('\n');
}

function buildSummary(data: EnvDetectData): string {
  const parts: string[] = [];
  parts.push(`framework=${data.project.framework}`);
  parts.push(`language=${data.project.primaryLanguage}`);
  if (data.container.type !== 'none') parts.push(`container=${data.container.type}`);
  if (data.stack.database.type) {
    parts.push(
      `db=${data.stack.database.type}${data.stack.database.version ? `@${data.stack.database.version}` : ''}`,
    );
  }
  if (data.paths.testPaths.length > 0) parts.push(`tests=${data.paths.testPaths.length}`);
  if (data.localUrl) parts.push(`url=${data.localUrl}`);
  if (data.testFrameworks.length > 0) parts.push(`testfw=${data.testFrameworks.join(',')}`);
  if (data.buildTool) parts.push(`build=${data.buildTool}`);
  parts.push(`source=${data.source}`);
  return parts.join(' ');
}

export type EnvDetectApply = {
  directoriesCreated: string[];
  enrichedData: EnvDetectData;
  source: 'llm' | 'deterministic';
  /** True when the LLM ran and produced output but it could not be parsed into
   *  enrichment, so only deterministic detection was used. Drives the non-fatal
   *  "degraded" note in the UI (the runner reads this flag). */
  degraded?: boolean;
};

export const envDetectStep: StepDefinition<DetectResult, EnvDetectApply> = {
  metadata: {
    id: '01-env-detect',
    workflowType: 'onboarding',
    index: 1,
    title: 'Environment detection',
    description:
      'Scans the repository for container config, language and framework indicators, test directories and env files, then optionally enriches via LLM analysis.',
    requiresCli: true,
  },

  async detect(ctx: StepContext): Promise<DetectResult> {
    const container = await detectContainer(ctx.repoPath);

    // Shared repo intelligence: reuse the language histogram + file tree
    // computed at ingest (fall back to scanning disk when absent), plus a
    // source/manifest tech scan. Drives the deterministic fallbacks below and
    // is embedded into the LLM prompt.
    const meta = await loadRepoMetaForTask(ctx.db, ctx.taskId);
    const fileTree = meta?.fileTree ?? (await buildFileTree(ctx.repoPath).catch(() => []));
    const histogram =
      meta?.detectedLanguages ?? (fileTree.length > 0 ? detectLanguages(fileTree) : null);
    const techInventory = await buildTechInventory(ctx.repoPath).catch(() => null);

    // DB fallback: when container orchestration config revealed no database,
    // infer it from source/manifest usage. Setting it on container.databaseType
    // lets detectStack derive stack.database and the confirmation form show it.
    if (!container.databaseType) {
      const dbFromSource = pickDatabaseFromInventory(techInventory);
      if (dbFromSource) container.databaseType = dbFromSource;
    }

    const stack = await detectStack(ctx.repoPath, container);

    // Language fallback: when no root manifest revealed a language, infer the
    // primary language from the file-count histogram.
    if (!stack.language) {
      const langFromHistogram = pickPrimaryLanguage(histogram);
      if (langFromHistogram) stack.language = langFromHistogram;
    }

    const gitRemoteName = await detectGitRemoteName(ctx.repoPath);
    const dbRepoName = meta?.name ?? null;
    const dirBasename = path.basename(path.resolve(ctx.repoPath));
    const projectName =
      container.projectName ??
      (gitRemoteName && !looksLikeBadName(gitRemoteName) ? gitRemoteName : null) ??
      (dbRepoName && !looksLikeBadName(dbRepoName) ? dbRepoName : null) ??
      (looksLikeBadName(dirBasename) ? 'unnamed-repo' : dirBasename);
    const data: EnvDetectData = {
      project: {
        name: projectName,
        framework: stack.framework ?? 'general',
        frameworkMajor: stack.frameworkMajor,
        packages: stack.packages,
        primaryLanguage: stack.language ?? 'unknown',
        description: null,
      },
      container,
      stack,
      paths: await detectPaths(ctx.repoPath, stack.framework ?? 'general'),
      localUrl: null,
      testFrameworks: [],
      buildTool: null,
      commands: await detectCommands(ctx.repoPath),
      source: 'deterministic',
    };

    // Collect config file contents + repo intelligence for the LLM prompt.
    const configContents = await collectConfigFileContents(ctx.repoPath);
    const sourceSamples = await collectSourceSamples(ctx.repoPath, fileTree);
    const repoIntel = buildRepoIntelSection({ histogram, fileTree, techInventory, sourceSamples });

    const warnings: string[] = [];
    if (!stack.language) {
      warnings.push('no language indicators detected');
    }
    return {
      summary: buildSummary(data),
      data: {
        ...(data as unknown as Record<string, unknown>),
        __configContents: configContents,
        __repoIntel: repoIntel,
      },
      warnings,
    };
  },

  llm: {
    requiredCapabilities: [],
    // Everything env-detect needs is already embedded in the prompt (deterministic
    // detection, config file contents, tech inventory, file tree, source samples).
    // Give the model no built-in tools so a high-effort run answers in one shot
    // instead of crawling the repo until the sandbox timeout SIGKILLs it.
    disableTools: true,
    // With the built-in tools gone there is nothing an MCP server could serve here.
    toolProfile: 'none',
    skipAgentRules: true,
    buildPrompt: buildEnvDetectPrompt,
    parseOutput: (raw: string, _parsed: unknown) => parseEnrichment(raw),
    retry: { maxAttempts: 3, retryOn: (e) => e instanceof RetryableParseError },
  },

  async apply(ctx, args): Promise<EnvDetectApply> {
    const detectResult = args.detected as DetectResult;
    const rawData = { ...detectResult.data } as Record<string, unknown>;
    // Remove the transient prompt-only fields before persisting
    delete rawData.__configContents;
    delete rawData.__repoIntel;
    let data = rawData as unknown as EnvDetectData;

    // Merge LLM enrichment if available
    const enrichment = parseEnrichment(args.llmOutput ?? null);
    if (enrichment) {
      data = mergeEnrichment(data, enrichment);
      ctx.logger.info({ source: 'llm' }, 'env-detect enriched by LLM');
    } else {
      ctx.logger.info({ source: 'deterministic' }, 'env-detect using deterministic results only');
    }

    // The LLM ran but its output could not be parsed into enrichment → only the
    // deterministic detection was used. Flag it (non-fatal) so the silent fallback is
    // visible. Empty/absent LLM output is not "degraded" — there was nothing to parse.
    const rawLlm = args.llmOutput;
    const llmProduced = typeof rawLlm === 'string' ? rawLlm.trim() !== '' : rawLlm != null;
    const degraded = llmProduced && !enrichment;
    if (degraded && !args.isFinalLlmAttempt) {
      throw new RetryableParseError('env-detect enrichment output unparseable — retrying');
    }

    const created: string[] = [];
    for (const dir of ['.claude', KB_DIR]) {
      // `mkdir -p` created the whole chain INCLUDING the repository root; `createParents` walks the
      // parents UNDER an anchor and the anchor must already exist — which it does, `ctx.repoPath`
      // being a real clone. Inventing a repository root as a side effect of a detect step is
      // precisely what this series forbids.
      await ensureDirNoFollow(ctx.repoPath, dir, { mode: 0o755 });
      created.push(dir);
    }
    ctx.logger.info(
      { detected: detectResult.summary, created, source: data.source },
      'env-detect apply complete',
    );
    return { directoriesCreated: created, enrichedData: data, source: data.source, degraded };
  },
};

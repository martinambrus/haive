import {
  assertKnownLspInstallContract,
  type LspInstallContract,
} from '../../../sandbox/lsp-install-contract.js';
import { assertDependencyTokens } from './_dependency-tokens.js';
import { eq } from 'drizzle-orm';
import { schema } from '@haive/database';
import { assertVersionToken, type FormSchema } from '@haive/shared';
import type { StepContext, StepDefinition } from '../../step-definition.js';
import { stableStringify } from './01-declare-deps.js';
import {
  DEFAULT_GO_VERSION,
  DEFAULT_RUST_VERSION,
  deriveEnvTemplateName,
  findEnvTemplateByHash,
  getTaskEnvTemplate,
  hashDockerfile,
  linkTaskToEnvTemplate,
  liveTasksSharingEnvTemplate,
  phpDatabaseDriver,
} from './_shared.js';

/** Identity of an env template: its Dockerfile text AND the deps it was declared
 *  from. Stored in `dockerfile_hash`, which `env_templates_user_hash_idx` keeps
 *  UNIQUE per user — so what goes into this hash decides which environments are
 *  allowed to be the same row.
 *
 *  The text alone will not do. renderDockerfile never reads `deps.webserver`, and it
 *  skips the php and database blocks entirely when containerTool is 'ddev', so php
 *  5.6 vs 8.3, mariadb vs postgres and apache-fpm vs nginx-fpm all render BYTE
 *  IDENTICAL Dockerfiles. Hashing the text alone therefore merged environments that
 *  only looked alike — across repositories — and the survivor's declaredDeps then
 *  spoke for every task relinked to it: 01c-ddev-env generated
 *  `webserver_type: nginx-fpm` for a project whose form said apache-fpm.
 *
 *  Folding the deps in makes those distinct rows again while leaving the unique
 *  index (and the single-row lookup it guarantees) intact. Rows written before this
 *  carry a text-only hash; they simply stop matching, which costs one extra template
 *  row per environment and no correctness. */
export function envTemplateHash(dockerfile: string, declaredDeps: unknown): string {
  return hashDockerfile(`${dockerfile}\n\u0000${stableStringify(declaredDeps ?? {})}`);
}

export interface GenerateDockerfileDetect {
  envTemplateId: string;
  baseImage: string;
  declaredDeps: Record<string, unknown>;
  currentDockerfile: string;
}

export interface GenerateDockerfileApply {
  envTemplateId: string;
  dockerfileLength: number;
}

export const generateDockerfileStep: StepDefinition<
  GenerateDockerfileDetect,
  GenerateDockerfileApply
> = {
  metadata: {
    id: '02-generate-dockerfile',
    workflowType: 'env_replicate',
    index: 2,
    title: 'Generate Dockerfile',
    description:
      'Renders a Dockerfile from declared dependencies. The user can edit the result before building.',
    requiresCli: false,
    reuseLastCompletedFormValues: true,
  },

  async detect(ctx) {
    const row = await getTaskEnvTemplate(ctx.db, ctx.taskId);
    if (!row) {
      throw new Error(
        `env template for task ${ctx.taskId} not found; declare-deps step must run first`,
      );
    }
    const declaredDeps = (row.declaredDeps ?? {}) as Record<string, unknown>;
    assertDependencyTokens(declaredDeps);
    assertKnownLspInstallContract(declaredDeps);
    // Retry repairs old generator output that cannot build or pass verification.
    // Preserve hand edits when the saved body is still usable.
    const saved = row.generatedDockerfile;
    const dockerfile =
      saved && !dockerfileTargetsUnbuildablePhp(saved) && !dockerfileEnablesMissingCorepack(saved)
        ? addMissingPhpDriver(ctx, row.id, saved, declaredDeps)
        : renderDockerfile(row.baseImage, declaredDeps);
    return {
      envTemplateId: row.id,
      baseImage: row.baseImage,
      declaredDeps,
      currentDockerfile: dockerfile,
    };
  },

  /** Prior-task reuse replays the last completed task's Dockerfile text, which is how a
   *  hand-edit carries forward across tasks. But that text was rendered from THAT task's
   *  declared deps: when 01-declare-deps has since picked up a change (a DDEV project the
   *  repo gained, a database it now declares), replaying it silently reverts the whole
   *  environment — apply() hashes the stale text, finds the prior task's env template, and
   *  relinks this task to it, discarding the row 01 just wrote. Everything downstream that
   *  reads declaredDeps (01c-ddev-env, 01a-app-boot, 01d-browser-access) then sees the old
   *  environment.
   *
   *  Compare the reused bytes and current deps against the stored hash. Even an
   *  exact match can predate PHP driver installation, so check that before reuse. */
  async reconcileReusedFormValues(ctx, detected, reused) {
    const dockerfile = String(reused.dockerfile ?? '');
    if (!dockerfile.trim()) return reused;
    // A row keyed on (these bytes, THIS task's deps) means the reused text still
    // speaks for this environment, so the difference is a hand-edit worth keeping.
    const source = await findEnvTemplateByHash(
      ctx.db,
      ctx.userId,
      envTemplateHash(dockerfile.trim(), detected.declaredDeps),
    );
    if (source) {
      const updated = addMissingPhpDriver(
        ctx,
        detected.envTemplateId,
        dockerfile,
        detected.declaredDeps,
      );
      return updated === dockerfile ? reused : { ...reused, dockerfile: updated };
    }
    ctx.logger.info(
      { envTemplateId: detected.envTemplateId },
      'reused dockerfile predates a declared-deps change; re-rendering from current deps',
    );
    return { ...reused, dockerfile: detected.currentDockerfile };
  },

  form(_ctx, detected): FormSchema {
    return {
      title: 'Dockerfile',
      description: `Review and edit the generated Dockerfile based on ${detected.baseImage}.`,
      fields: [
        {
          type: 'textarea',
          id: 'dockerfile',
          label: 'Dockerfile',
          rows: 24,
          default: detected.currentDockerfile,
          required: true,
        },
      ],
      submitLabel: 'Save Dockerfile',
    };
  },

  async apply(ctx, args) {
    const dockerfile = String(args.formValues.dockerfile ?? '').trim();
    if (!dockerfile) throw new Error('dockerfile cannot be empty');
    // apply hashes the persisted detect output, so refuse when the row's LSP owner moved since.
    const owner = await ctx.db.query.envTemplates.findFirst({
      where: eq(schema.envTemplates.id, args.detected.envTemplateId),
      columns: { declaredDeps: true, dockerfileHash: true, generatedDockerfile: true },
    });
    const ownerVersion = (owner?.declaredDeps as Record<string, unknown> | null | undefined)
      ?.lspInstallContractVersion;
    if (ownerVersion !== args.detected.declaredDeps.lspInstallContractVersion) {
      throw new Error(
        'LSP install owner changed since this Dockerfile was generated; re-run the Generate Dockerfile step',
      );
    }
    // Keyed on the Dockerfile AND the declared deps (see envTemplateHash), so a merge
    // means the two tasks really do share one environment — not merely one rendering
    // of it.
    const dockerfileHash = envTemplateHash(dockerfile, args.detected.declaredDeps);
    const currentId = args.detected.envTemplateId;

    const existingByHash = await findEnvTemplateByHash(ctx.db, ctx.userId, dockerfileHash);
    if (existingByHash && existingByHash.id !== currentId) {
      await linkTaskToEnvTemplate(ctx.db, ctx.taskId, existingByHash.id);
      const sharedWith = await liveTasksSharingEnvTemplate(ctx.db, currentId, ctx.taskId);
      if (sharedWith.length === 0) {
        await ctx.db.delete(schema.envTemplates).where(eq(schema.envTemplates.id, currentId));
      }
      ctx.logger.info(
        {
          dedupedFrom: currentId,
          envTemplateId: existingByHash.id,
          dockerfileHash,
          ...(sharedWith.length > 0 ? { keptForTasks: sharedWith } : {}),
        },
        sharedWith.length > 0
          ? 'env template deduped to existing hash; superseded row kept (live tasks reference it)'
          : 'env template deduped to existing hash',
      );
      return {
        envTemplateId: existingByHash.id,
        dockerfileLength: dockerfile.length,
      };
    }

    // The row's image was built from the body its saved hash names; 01 clears the stored hash when
    // it re-declares a row, and the text it keeps still names it. Another body is not that build,
    // and 03 reuses any ready row whose image still exists: take the row back to 'pending' (what
    // 01 does when it re-declares) so 03 builds it. builtImageId stays, so that build can remove
    // the image it supersedes. The same body keeps the row ready.
    const savedHash =
      owner?.dockerfileHash ??
      (owner?.generatedDockerfile
        ? envTemplateHash(owner.generatedDockerfile, args.detected.declaredDeps)
        : null);
    const buildInvalidated = savedHash !== null && savedHash !== dockerfileHash;

    // Other live tasks can link this row (the relink above puts tasks onto one another's rows), so
    // it defines their environment too: a changed body written into it would hand them a
    // Dockerfile they did not choose and, with the reset, take their image away until this task's
    // build ends. Fork instead, as 01 does for a changed definition. The fork carries the declared
    // deps the body was hashed with (the LSP contract included) and holds no image: 03 builds it
    // under a tag of its own. The row is inserted before the task row is written, as 01 orders its
    // inserts, and no task lock is taken because the contract does not change.
    const sharedWith = buildInvalidated
      ? await liveTasksSharingEnvTemplate(ctx.db, currentId, ctx.taskId)
      : [];
    if (sharedWith.length > 0) {
      const task = await ctx.db.query.tasks.findFirst({
        where: eq(schema.tasks.id, ctx.taskId),
        columns: { repositoryId: true },
      });
      const fork = await ctx.db.transaction(async (tx) => {
        const [created] = await tx
          .insert(schema.envTemplates)
          .values({
            userId: ctx.userId,
            repositoryId: task?.repositoryId ?? null,
            name: deriveEnvTemplateName(ctx.taskId),
            baseImage: args.detected.baseImage,
            declaredDeps: args.detected.declaredDeps,
            generatedDockerfile: dockerfile,
            dockerfileHash,
            status: 'pending',
          })
          .returning();
        if (!created) throw new Error('failed to insert env_template row');
        await linkTaskToEnvTemplate(tx, ctx.taskId, created.id);
        return created;
      });
      ctx.logger.info(
        {
          envTemplateId: fork.id,
          forkedFrom: currentId,
          keptForTasks: sharedWith,
          dockerfileLength: dockerfile.length,
          dockerfileHash,
        },
        'dockerfile changed on a shared env template; forked a row for this task',
      );
      return {
        envTemplateId: fork.id,
        dockerfileLength: dockerfile.length,
      };
    }

    await ctx.db
      .update(schema.envTemplates)
      .set({
        generatedDockerfile: dockerfile,
        dockerfileHash,
        ...(buildInvalidated ? { status: 'pending' as const } : {}),
        updatedAt: new Date(),
      })
      .where(eq(schema.envTemplates.id, currentId));
    ctx.logger.info(
      {
        envTemplateId: currentId,
        dockerfileLength: dockerfile.length,
        dockerfileHash,
        buildInvalidated,
      },
      'dockerfile saved',
    );
    return {
      envTemplateId: currentId,
      dockerfileLength: dockerfile.length,
    };
  },
};

type PackageManager =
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

interface DeclaredDepsShape extends LspInstallContract {
  runtimes?: string[];
  versions?: {
    node?: string | null;
    php?: string | null;
    python?: string | null;
    java?: string | null;
    go?: string | null;
    rust?: string | null;
    ruby?: string | null;
  };
  packageManagers?: Partial<Record<string, PackageManager | null>>;
  preinstallDeps?: boolean;
  containerTool?: string;
  database?: { kind?: string; version?: string | null };
  phpDatabaseExtensions?: string[];
  lspServers?: string[];
  /** Per-LSP version pins, keyed by lsp key (e.g. intelephense, vtsls, pyright,
   *  gopls, solargraph). Bare version string; absent/empty = latest/unpinned.
   *  rust-analyzer and jdtls are not pinnable and ignore any value here. */
  lspServerVersions?: Record<string, string | null>;
  browserTesting?: boolean;
  /** Which browser the environment is tested in, and at which version.
   *
   *  `version` is a FULL Chrome for Testing version (e.g. 140.0.7339.207), not a milestone
   *  number — the download URL needs all four parts. Null/absent means system default, which
   *  renders exactly what it rendered before this existed and is therefore the rollback.
   *
   *  `type` is Chromium-family only. The agent browser path is chrome-devtools-mcp, which
   *  speaks CDP, so a non-Chromium browser would leave 08a reporting a pass with no agent
   *  browser at all. See docs/plans/nimble-browsing-lovelace.md. */
  browser?: { type?: string; version?: string | null };
  /** chrome-devtools-mcp npm version pin baked into the env image (warm cache).
   *  Absent/empty = latest. The operative runtime pin is applied separately when
   *  the MCP server is launched (resolveMcpExtraFiles → buildDefaultMcpServers). */
  chromeDevtoolsMcpVersion?: string | null;
  extraPackages?: string[];
}

/**
 * BuildKit cache mounts, emitted ahead of every apt RUN below.
 *
 * Each apt block used to end with `rm -rf /var/lib/apt/lists/*`, so the NEXT block re-fetched
 * the whole package index. MEASURED 32.3 MB per `apt-get update`, three to five times in a
 * browserTesting build -- 96.9 MB of a 344 MB build spent re-downloading one file.
 *
 * A cache mount removes that without the usual trade-off. The lists live in the mount rather
 * than the layer, so they are shared across every block AND every env image on the host, and
 * they are not baked in -- the image is SMALLER than the `rm -rf` version this replaces, not
 * larger. MEASURED on a second build: 4 `Hit:` lines, 0.42 MB fetched against 32.3 MB cold.
 *
 * `sharing=locked` because env images can build concurrently and apt's lists are not safe to
 * write from two builds at once.
 *
 * Requires BuildKit. VERIFIED to need no `# syntax=` directive on Docker 29.7.2 -- the embedded
 * frontend understands `RUN --mount` -- which matters because a directive would itself pull a
 * frontend image. On the legacy builder `RUN --mount` is a hard parse error, not a silent
 * fallback, so a build without BuildKit fails loudly rather than quietly ignoring the cache.
 */
function aptRun(): string[] {
  return [
    'RUN --mount=type=cache,target=/var/cache/apt,sharing=locked \\',
    '    --mount=type=cache,target=/var/lib/apt/lists,sharing=locked \\',
  ];
}

/** Ubuntu bases need different package sources than Debian ones in two places: the PHP
 *  sury PPA, and the browser (Ubuntu ships no chromium deb at all). One predicate so the
 *  two cannot drift apart. */
function isUbuntuBase(baseImage: string): boolean {
  return /^ubuntu:/i.test(baseImage);
}

/** A declared version safe to interpolate into a RUN line or a comment: digits and dots
 *  only, at most three parts.
 *
 *  Not cosmetic. These values default to a REPO-DERIVED capture — `rust-version = "..."`
 *  from Cargo.toml, `ruby '...'` from a Gemfile — and a JS negated character class matches
 *  a newline, so a crafted `Gemfile` can close the quote on a later line and carry its own
 *  `RUN` into the generated Dockerfile. assertDependencyTokens now refuses unsafe raw
 *  tokens first. Safe but unresolvable versions still use the recorded runtime fallback.
 *  normalizeGoVersion rebuilds the release filename from numeric parts. */
function isPlainVersion(raw: string): boolean {
  return /^\d+(\.\d+){0,2}$/.test(raw);
}

/** Lowest Ruby that can install solargraph at all.
 *
 *  MEASURED, and it is NOT a solargraph version constraint — pinning solargraph does not help.
 *  Its rubocop chain pulls `parallel`, whose current release requires Ruby >= 3.3, and
 *  RubyGems can back off to a compatible set from Ruby 3.0 up but not below it:
 *
 *    ruby 2.7.8 -> unpinned, 0.47.2 and 0.44.3 ALL fail
 *                  ("parallel requires Ruby version >= 3.3")
 *    ruby 3.0.7 -> solargraph 0.58.3  ok      (RubyGems backed off)
 *    ruby 3.1.7 / 3.2.9 / 3.3.9 -> solargraph 0.60.3  ok
 *
 *  This only became reachable once a declared Ruby was actually honoured: before that a
 *  legacy project silently got apt's 3.2.3 and solargraph installed against an interpreter
 *  the project does not use. Below the floor the install is SKIPPED rather than allowed to
 *  fail the build — a legacy app is precisely what the prebuilt interpreters are for — and
 *  the generated Dockerfile says so where the install would have been. */
const SOLARGRAPH_MIN_RUBY = [3, 0];

/** True when `version` is at or above SOLARGRAPH_MIN_RUBY. Unknown/absent counts as ABOVE:
 *  no declared version means apt's interpreter, which is well past the floor. */
function rubySupportsSolargraph(version: string): boolean {
  if (!version) return true;
  const parts = (version.split('-p')[0] ?? '').split('.').map(Number);
  const [major = 0, minor = 0] = parts;
  const [minMajor = 0, minMinor = 0] = SOLARGRAPH_MIN_RUBY;
  return major > minMajor || (major === minMajor && minor >= minMinor);
}

/** Where a prebuilt Ruby MUST be extracted. Not a choice: `ruby/ruby-builder` tarballs are
 *  built against this prefix and are not relocatable — anywhere else, ruby fails to start
 *  with "error while loading shared libraries: libruby.so.X.Y". ruby/setup-ruby extracts to
 *  the same path for the same reason. */
const RUBY_TOOLCACHE_ROOT = '/opt/hostedtoolcache/Ruby';

/** A derived MAJOR safe to interpolate: digits only. Node and Java name their install
 *  sources by major alone (`setup_${n}.x`, `openjdk-${n}-jdk-headless`), so what reaches
 *  the line is one part of a split — never a dotted version. Same threat as
 *  isPlainVersion: `engines.node` and pom.xml's `<maven.compiler.source>` are both
 *  repo-supplied, and pom.xml's `([^<]+)` capture spans a newline. */
function isPlainMajor(raw: string): boolean {
  return /^\d+$/.test(raw);
}

/** A declared Go version as it must appear in a go.dev release filename, or null when the
 *  input carries no usable version (caller falls back to DEFAULT_GO_VERSION).
 *
 *  go.mod states `go 1.26`, and `go1.26.linux-amd64.tar.gz` DOES NOT EXIST — that name would
 *  404 the build. MEASURED against go.dev 2026-08-23: the bare `X.Y` filename stops at 1.20
 *  and the `X.Y.0` filename starts at 1.21 (go1.20 200 / go1.20.0 404 / go1.21 404 /
 *  go1.21.0 200), so the ".0" is appended only from 1.21 up. A version that already names a
 *  patch is passed through untouched. */
function normalizeGoVersion(raw: string): string | null {
  const cleaned = raw.trim().replace(/^go/i, '');
  const parts = cleaned.split('.').filter((p) => /^\d+$/.test(p));
  if (parts.length >= 3) return parts.slice(0, 3).join('.');
  if (parts.length < 2) return null;
  const major = Number(parts[0]);
  const minor = Number(parts[1]);
  const needsPatch = major > 1 || (major === 1 && minor >= 21);
  return needsPatch ? `${major}.${minor}.0` : `${major}.${minor}`;
}

export function renderDockerfile(baseImage: string, rawDeps: Record<string, unknown>): string {
  const deps = rawDeps as DeclaredDepsShape;
  assertDependencyTokens(deps);
  assertKnownLspInstallContract(deps);
  // Docker references need separators a version token cannot contain. Check every
  // name/tag/digest component with the same token policy before writing FROM.
  for (const component of baseImage.split(/[/:@]/))
    assertVersionToken(component, 'Base image name');
  const lines: string[] = [];
  lines.push(`FROM ${baseImage}`);
  lines.push('');
  lines.push('ENV DEBIAN_FRONTEND=noninteractive');
  lines.push('');
  // The official Debian/Ubuntu images ship /etc/apt/apt.conf.d/docker-clean, which deletes
  // every downloaded .deb in a post-invoke hook. Right for a layer, wrong for a cache mount:
  // leave it in place and the /var/cache/apt mount stays empty, so only the index half of the
  // caching works. Chrome alone is ~164 MB of .debs worth keeping across rebuilds.
  lines.push('RUN rm -f /etc/apt/apt.conf.d/docker-clean \\');
  lines.push(
    '    && echo \'Binary::apt::APT::Keep-Downloaded-Packages "true";\' > /etc/apt/apt.conf.d/keep-cache',
  );
  lines.push('');
  // Make every apt install below fully non-interactive on conffile conflicts by
  // auto-keeping the currently-installed conffile. DEBIAN_FRONTEND alone does
  // NOT answer the dpkg "modified conffile" prompt, so a base that ships a
  // package whose conffile differs from the new one (e.g. ddev-webserver's
  // php*-fpm and its php-fpm.conf) aborts the build at the Y/I/N/O/D/Z prompt
  // with "end of file on stdin at conffile prompt".
  lines.push('# Auto-keep existing conffiles so apt never blocks the build on a prompt');
  lines.push(
    'RUN echo \'Dpkg::Options { "--force-confold"; "--force-confdef"; };\' > /etc/apt/apt.conf.d/99haive-noninteractive',
  );
  lines.push('');

  if (isDdevWebserverBase(baseImage)) {
    // ddev-webserver bundles the deb.sury.org PHP repo; sury rotates its
    // signing key periodically and the FIRST apt-get update aborts with
    // EXPKEYSIG until the bundled key is replaced. dpkg-installing sury's
    // official keyring deb refreshes the key and rewrites the source list
    // to use signed-by, fixing this in-place before any apt-get runs.
    lines.push('# Refresh sury.org PHP repo signing key (ddev-webserver ships sury preconfigured)');
    lines.push('RUN curl -fsSL https://packages.sury.org/debsuryorg-archive-keyring.deb \\');
    lines.push('        -o /tmp/sury-keyring.deb \\');
    lines.push('    && dpkg -i /tmp/sury-keyring.deb \\');
    lines.push('    && rm /tmp/sury-keyring.deb');
    lines.push('');
  }

  const basePackages = ['ca-certificates', 'curl', 'git', 'gnupg', 'bash', 'jq', 'ripgrep'];
  const extras = deps.extraPackages ?? [];
  const allPkgs = Array.from(new Set([...basePackages, ...extras]));
  lines.push(...aptRun());
  lines.push('    apt-get update \\');
  lines.push(`    && apt-get install -y --no-install-recommends ${allPkgs.join(' ')}`);
  lines.push('');

  const declaredRuntimes = deps.runtimes ?? [];
  const versions = deps.versions ?? {};
  const lspServers = deps.lspServers ?? [];

  const lspNeedsNode = lspServers.some(
    (l) => l === 'intelephense' || l === 'intelephense-extended' || l === 'vtsls',
  );
  const browserNeedsNode = !!deps.browserTesting;
  const lspNeedsPython = lspServers.includes('pyright');
  const lspNeedsGo = lspServers.includes('gopls');
  const lspNeedsRust = lspServers.includes('rust-analyzer');
  const lspNeedsRuby = lspServers.includes('solargraph');

  const runtimes = new Set<string>(declaredRuntimes);
  if (lspNeedsNode || browserNeedsNode) runtimes.add('node');
  if (lspNeedsPython) runtimes.add('python');
  if (lspNeedsGo) runtimes.add('go');
  if (lspNeedsRust) runtimes.add('rust');
  if (lspNeedsRuby) runtimes.add('ruby');

  // Resolved Ruby, needed in TWO places: the interpreter block below and the solargraph
  // decision in the LSP block, which must know which Ruby it would be installing against.
  // 01-declare-deps only ever writes this key after resolveRubyVersion matched it against
  // the cached catalog, so a value here means a prebuilt interpreter exists for it; an
  // unresolvable version, a cold catalog and no declaration all arrive as an absent key.
  const rubyVersion = isPlainVersion((versions.ruby ?? '').trim())
    ? (versions.ruby ?? '').trim()
    : '';

  if (runtimes.has('node')) {
    const declaredNodeMajor = (versions.node ?? '').split('.')[0] ?? '';
    const nodeMajor = isPlainMajor(declaredNodeMajor) ? declaredNodeMajor : '22';
    lines.push(
      `# Node.js ${nodeMajor} (build-essential + python3 needed by node-gyp for native modules)`,
    );
    lines.push(...aptRun());
    lines.push(`    curl -fsSL https://deb.nodesource.com/setup_${nodeMajor}.x | bash - \\`);
    lines.push(
      '    && apt-get install -y --no-install-recommends nodejs build-essential python3 pkg-config \\',
    );
    // Node 25 and later ship without corepack.
    lines.push('    && (command -v corepack >/dev/null || npm install -g corepack) \\');
    lines.push('    && corepack enable');
    lines.push('');
  }

  // For DDEV projects the PHP runtime comes from DDEV itself (01c-ddev-env), not
  // this sandbox image — so skip the apt install entirely (DDEV serves php 5.6/7/8
  // from its own images; apt-installing legacy PHP on the base would just fail).
  if (runtimes.has('php') && deps.containerTool !== 'ddev') {
    const requestedPhp = normalizePhpVersion(versions.php ?? '8.3');
    const phpVersion = clampPhpToInstallable(requestedPhp);
    const bumped = phpVersion !== requestedPhp;
    const needsSuryPpa = isUbuntuBase(baseImage) && phpVersion !== '8.3';
    // Install drivers beside the interpreter, after the same source setup and
    // with the same normalized/floored version. A database client alone cannot
    // serve PDO. Composer may require more than the declared database's driver.
    const driver = phpDatabaseDriver(deps.database?.kind);
    const extensions = new Set(deps.phpDatabaseExtensions ?? []);
    if (driver) extensions.add(driver.packageSuffix);
    // Only fixed package suffixes reach the shell, including for stored deps.
    const databasePackages = ['mysql', 'pgsql', 'sqlite3']
      .filter((extension) => extensions.has(extension))
      .map((extension) => `php${phpVersion}-${extension}`);
    if (bumped) {
      // PHP < 5.6 is EOL and carried by no maintained apt repo (ondrej/sury
      // both floor at 5.6, as does DDEV), so the apt install would fail. Floor
      // to 5.6 — a near-perfectly-compatible bump for 5.5-era code — and leave
      // a visible note so the user can switch to a legacy base image if they
      // truly need the exact version.
      lines.push(`# WARNING: PHP ${requestedPhp} is end-of-life and unavailable from any apt repo`);
      lines.push('#          (ondrej/sury and DDEV both floor at PHP 5.6). Using PHP 5.6 instead.');
      lines.push('#          For an exact legacy build, replace the FROM line above with a');
      lines.push(
        `#          legacy PHP image (e.g. FROM php:${requestedPhp}-cli) and adjust extensions.`,
      );
    }
    lines.push(`# PHP ${phpVersion}`);
    lines.push(...aptRun());
    lines.push('    apt-get update \\');
    if (needsSuryPpa) {
      lines.push(
        '    && apt-get install -y --no-install-recommends software-properties-common ca-certificates \\',
      );
      lines.push('    && add-apt-repository -y ppa:ondrej/php \\');
      lines.push('    && apt-get update \\');
    }
    lines.push(
      `    && apt-get install -y --no-install-recommends ${[
        `php${phpVersion}-cli`,
        `php${phpVersion}-xml`,
        `php${phpVersion}-mbstring`,
        `php${phpVersion}-zip`,
        ...databasePackages,
      ].join(' ')}`,
    );
    lines.push('COPY --from=composer:2 /usr/bin/composer /usr/bin/composer');
    lines.push('');
  }

  if (runtimes.has('python')) {
    const pythonVersion = versions.python ?? '3.12';
    lines.push(`# Python ${pythonVersion}`);
    lines.push(...aptRun());
    lines.push('    apt-get update \\');
    lines.push(
      '    && apt-get install -y --no-install-recommends python3 python3-pip python3-venv',
    );
    lines.push('');
  }

  if (runtimes.has('go')) {
    const goVersion = normalizeGoVersion(versions.go ?? '') ?? DEFAULT_GO_VERSION;
    lines.push(`# Go ${goVersion}`);
    lines.push(
      `RUN curl -fsSL https://go.dev/dl/go${goVersion}.linux-amd64.tar.gz | tar -C /usr/local -xz`,
    );
    lines.push('ENV PATH="/usr/local/go/bin:${PATH}"');
    lines.push('');
  }

  if (runtimes.has('rust')) {
    // rustup resolves a two- or three-part version as a toolchain name, so a
    // `rust-version = "1.98"` from Cargo.toml needs no normalizing (VERIFIED:
    // channel-rust-1.98.toml and channel-rust-1.98.0.toml both resolve).
    const declaredRust = (versions.rust ?? '').trim();
    const rustVersion = isPlainVersion(declaredRust) ? declaredRust : DEFAULT_RUST_VERSION;
    lines.push(`# Rust ${rustVersion}`);
    lines.push(
      `RUN curl -fsSL https://sh.rustup.rs | sh -s -- -y --default-toolchain ${rustVersion} --profile minimal`,
    );
    lines.push('ENV PATH="/root/.cargo/bin:${PATH}"');
    lines.push('');
  }

  if (runtimes.has('ruby')) {
    // Ruby is the one runtime whose version cannot come from the base image's own package
    // source: apt ships exactly one interpreter per suite (ubuntu:24.04 -> ruby3.2), so a
    // declared version has to arrive as a prebuilt `ruby/ruby-builder` tarball instead --
    // the same artifacts ruby/setup-ruby installs. See docs/plans/smooth-sleeping-flute.md.
    //
    // `versions.ruby` is only ever written by 01-declare-deps AFTER resolveRubyVersion
    // matched it against the cached catalog, so reaching here means a build for it exists.
    // An unresolvable version, a cold catalog and no declaration at all all arrive as an
    // absent key and take the apt path below, which is what shipped before this.
    if (rubyVersion) {
      lines.push(`# Ruby ${rubyVersion} (prebuilt interpreter; apt ships only one per suite)`);
      lines.push(...aptRun());
      // libyaml because the tarball's psych links against it and the base image does not
      // carry it on its own -- MEASURED: without it `require "psych"` fails, which breaks
      // `gem install` itself, not merely YAML. build-essential for native gem extensions.
      lines.push(
        '    apt-get update && apt-get install -y --no-install-recommends libyaml-0-2 build-essential',
      );
      // The prefix is NOT arbitrary. These builds are not relocatable: extracted anywhere
      // else, ruby dies with "error while loading shared libraries: libruby.so.X.Y"
      // (MEASURED). /opt/hostedtoolcache/Ruby/<version>/x64 is the path they were built
      // against, which is why ruby/setup-ruby uses it too. The tarball's own top-level
      // directory is `x64`, so it extracts into the version directory.
      lines.push(`RUN mkdir -p ${RUBY_TOOLCACHE_ROOT}/${rubyVersion} \\`);
      lines.push(
        `    && curl -fsSL https://github.com/ruby/ruby-builder/releases/download/toolcache/ruby-${rubyVersion}-ubuntu-24.04.tar.gz \\`,
      );
      lines.push(`       | tar -xz -C ${RUBY_TOOLCACHE_ROOT}/${rubyVersion}`);
      // Ahead of the system path so this interpreter wins, and ahead of the LSP block below
      // so `gem install solargraph` installs into it. No GEM_HOME is needed -- VERIFIED that
      // gem writes inside the prefix and `gem install` works as-is.
      lines.push(`ENV PATH="${RUBY_TOOLCACHE_ROOT}/${rubyVersion}/x64/bin:\${PATH}"`);
      lines.push('');
    } else {
      lines.push('# Ruby (whatever the base suite ships)');
      lines.push(...aptRun());
      // build-essential, because a native gem extension needs a compiler and
      // --no-install-recommends drops one. MEASURED on ubuntu:24.04 with exactly the apt line
      // below: `cc`, `gcc` and `make` are all absent while ruby-dev's headers ARE present, so
      // every native build dies in extconf -- `gem install bigdecimal` exits 1, and so does
      // `gem install solargraph` (it needs prism), which FAILS THE IMAGE BUILD on the LSP line
      // this generator emits a few blocks below.
      //
      // It did not fail for everyone, and the reason was worse than the bug: build-essential
      // came from the NODE block, and node is pulled in by browserTesting, which defaults on.
      // So Ruby worked as a side effect of an unrelated block and broke the moment a Ruby-only
      // project turned browser testing off. Installing it here makes the block self-sufficient;
      // a second apt install of an already-present package is a no-op, and both blocks share
      // the same BuildKit cache mounts.
      //
      // libyaml is NOT listed here: apt's ruby3.2 already depends on it (VERIFIED -- psych
      // loads and rubygems works on this path once a compiler exists). The tarball path above
      // does need it.
      lines.push(
        '    apt-get update && apt-get install -y --no-install-recommends ruby ruby-dev build-essential',
      );
      lines.push('');
    }
  }

  if (runtimes.has('java')) {
    const javaParts = (versions.java ?? '').split('.');
    // Java 8 and older are named "1.8" in pom.xml/gradle but "openjdk-8-*" in apt.
    const derivedJavaMajor =
      javaParts[0] === '1' && javaParts[1] ? javaParts[1] : (javaParts[0] ?? '');
    const javaMajor = isPlainMajor(derivedJavaMajor) ? derivedJavaMajor : '17';
    lines.push(`# Java ${javaMajor}`);
    lines.push(...aptRun());
    lines.push('    apt-get update \\');
    lines.push(
      `    && apt-get install -y --no-install-recommends openjdk-${javaMajor}-jdk-headless maven gradle`,
    );
    lines.push(
      `ENV JAVA_HOME="/usr/lib/jvm/java-${javaMajor}-openjdk-amd64" PATH="/usr/lib/jvm/java-${javaMajor}-openjdk-amd64/bin:\${PATH}"`,
    );
    lines.push('');
  }

  // DDEV runs the database service itself; the CLI sandbox needs no client for it.
  const database = deps.database;
  if (database && database.kind && database.kind !== 'none' && deps.containerTool !== 'ddev') {
    lines.push(`# Database client: ${database.kind}`);
    const dbPackage =
      database.kind === 'postgres'
        ? 'postgresql-client'
        : database.kind === 'sqlite'
          ? 'sqlite3'
          : 'default-mysql-client';
    lines.push(...aptRun());
    lines.push(`    apt-get update && apt-get install -y --no-install-recommends ${dbPackage}`);
    lines.push('');
  }

  // A composed layer installs the servers for contract 2.
  if (lspServers.length > 0 && deps.lspInstallContractVersion !== 2) {
    const lspVersions = deps.lspServerVersions ?? {};
    lines.push('# Language servers');
    for (const lsp of lspServers) {
      // Bare version pin for this server; empty/absent = latest/unpinned.
      const v = lspVersions[lsp] ?? '';
      switch (lsp) {
        case 'intelephense':
          lines.push(`RUN npm install -g intelephense${v ? `@${v}` : ''}`);
          break;
        case 'intelephense-extended':
          lines.push(`RUN npm install -g intelephense${v ? `@${v}` : ''}`);
          break;
        case 'vtsls':
          lines.push(`RUN npm install -g @vtsls/language-server${v ? `@${v}` : ''} typescript`);
          break;
        case 'pyright':
          lines.push(`RUN pip install --break-system-packages pyright${v ? `==${v}` : ''}`);
          break;
        case 'gopls':
          // gopls module tags are vX.Y.Z; the cache stores the bare version.
          lines.push(`RUN go install golang.org/x/tools/gopls@${v ? `v${v}` : 'latest'}`);
          break;
        case 'rust-analyzer':
          // Not independently pinnable (tied to the rustup toolchain).
          lines.push('RUN rustup component add rust-analyzer');
          break;
        case 'solargraph':
          if (rubySupportsSolargraph(rubyVersion)) {
            lines.push(`RUN gem install solargraph${v ? ` -v ${v}` : ''}`);
          } else {
            lines.push(
              `# solargraph SKIPPED: no version of it installs on Ruby ${rubyVersion} (its rubocop`,
            );
            lines.push(
              `#   chain pulls \`parallel\`, which requires Ruby >= 3.3). MEASURED floor: Ruby ${SOLARGRAPH_MIN_RUBY.join('.')}.`,
            );
          }
          break;
        case 'jdtls':
          lines.push(
            'RUN curl -fsSL https://download.eclipse.org/jdtls/snapshots/jdt-language-server-latest.tar.gz -o /tmp/jdtls.tar.gz \\',
          );
          lines.push('    && mkdir -p /opt/jdtls \\');
          lines.push('    && tar -xzf /tmp/jdtls.tar.gz -C /opt/jdtls \\');
          lines.push('    && rm /tmp/jdtls.tar.gz \\');
          lines.push('    && ln -s /opt/jdtls/bin/jdtls /usr/local/bin/jdtls');
          break;
      }
    }
    lines.push('');
  }

  if (deps.browserTesting) {
    // Headed-browser desktop stack so the per-task app-runner can run the app
    // AND serve a live noVNC view (08a-browser-verify + Gate 2), the same way
    // the DDEV runner does: Chromium on an Xvfb display, x11vnc for the VNC
    // bridge, socat to expose the localhost-only CDP port, puppeteer-core for
    // the probe scripts. chrome-devtools-mcp powers the agent (mcp) mode. The
    // worker injects the desktop launcher + probe scripts into the running
    // container via `docker cp` (they can't be COPYed here — the env-image build
    // context is the repo, not the worker's docker assets).
    const ubuntu = isUbuntuBase(baseImage);
    // Chromium-family only: the agent path is chrome-devtools-mcp, which speaks CDP.
    const browserType = (deps.browser?.type ?? 'chrome').trim().toLowerCase();
    const pinnedVersion = deps.browser?.version ?? '';
    // A FULL Chrome for Testing version (e.g. 140.0.7339.207); empty = system default.
    const pinnedChrome = browserType === 'chrome' ? pinnedVersion : '';
    const xStack = 'xvfb x11vnc socat procps fonts-dejavu';
    // ONE apt block, repo setup included. Each block ends by deleting
    // /var/lib/apt/lists, so a second block re-fetches the whole package index: MEASURED
    // 32.3 MB per `apt-get update`, three times over in a browserTesting build (96.9 MB of
    // a 344 MB total). Adding a repo as its own step would pay that again.
    lines.push('# Browser testing: headed browser + Xvfb/x11vnc/socat + puppeteer-core');
    if (browserType === 'edge') {
      // Edge is the ONLY one of the three that apt can pin directly: MEASURED, its index
      // carries 184 debs across 39 majors (95 to 151), where Google publishes exactly one
      // google-chrome-stable and keeps no archive. So no zip overlay and no separate
      // dependency step -- apt resolves the graph from the deb, on Debian and Ubuntu alike,
      // which is why this branch needs no base check.
      //
      // VERIFIED before being offered, which the plan requires of every type: Edge 149
      // pinned via `=<version>` installs and reports that version rather than the newest,
      // chrome-devtools-mcp completes navigate_page against it over CDP, and the credential
      // controls still hold through it (body diverted to /tmp/haive-net-..., set-cookie
      // rendered as <redacted>).
      lines.push(
        `# Microsoft Edge${pinnedVersion ? ` pinned to ${pinnedVersion}` : ''} (Chromium-based, CDP)`,
      );
      lines.push(...aptRun());
      lines.push('    install -m 0755 -d /etc/apt/keyrings \\');
      lines.push(
        '    && curl -fsSL https://packages.microsoft.com/keys/microsoft.asc | gpg --dearmor -o /etc/apt/keyrings/microsoft-edge.gpg \\',
      );
      lines.push('    && chmod a+r /etc/apt/keyrings/microsoft-edge.gpg \\');
      lines.push(
        '    && echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/microsoft-edge.gpg] https://packages.microsoft.com/repos/edge stable main" > /etc/apt/sources.list.d/microsoft-edge.list \\',
      );
      lines.push('    && apt-get update \\');
      lines.push(
        `    && apt-get install -y --no-install-recommends microsoft-edge-stable${pinnedVersion ? `=${pinnedVersion}` : ''} ${xStack} \\`,
      );
      // Same symlink contract as every other type: SANDBOX_CHROME_PATH, CHROME_PATH,
      // browser-check.js and 08a-browser-verify all name /usr/bin/chromium and none of them
      // should learn which browser provided it.
      lines.push('    && ln -sf /usr/bin/microsoft-edge /usr/bin/chromium');
    } else if (pinnedChrome) {
      // A pinned version cannot come from apt: MEASURED, Google's repo publishes exactly ONE
      // google-chrome-stable and keeps no archive, so `=<version>` resolves today and fails
      // the day upstream ships the next release. Chrome for Testing is the only source that
      // archives every build.
      //
      // But a CfT zip carries NO system libraries and this image has none. So take Chrome's
      // dependency graph from its own package metadata and hand it to `apt-get satisfy`,
      // which is constraint-aware. MEASURED: installing the names Chrome declares directly
      // FAILS on Ubuntu 24.04 ("Package 'libasound2' has no installation candidate" -- two
      // packages Provide that name, so apt refuses to choose), while satisfy resolves the
      // same string to libasound2t64 and installs 121 packages WITHOUT google-chrome itself.
      //
      // Deps without the browser is the whole point. Installing google-chrome-stable merely
      // for its dependencies would put a second browser on the wire: MEASURED 80 MB of deps
      // here against ~164 MB for a deb that is then overwritten anyway.
      //
      // The repo is still added, because `apt-cache show` needs it for that metadata.
      lines.push(`# Chrome pinned to ${pinnedChrome} (Chrome for Testing)`);
      lines.push(...aptRun());
      lines.push('    install -m 0755 -d /etc/apt/keyrings \\');
      lines.push(
        '    && curl -fsSL https://dl.google.com/linux/linux_signing_key.pub | gpg --dearmor -o /etc/apt/keyrings/google-chrome.gpg \\',
      );
      lines.push('    && chmod a+r /etc/apt/keyrings/google-chrome.gpg \\');
      lines.push(
        '    && echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/google-chrome.gpg] https://dl.google.com/linux/chrome/deb/ stable main" > /etc/apt/sources.list.d/google-chrome.list \\',
      );
      lines.push('    && apt-get update \\');
      lines.push(`    && apt-get install -y --no-install-recommends unzip ${xStack} \\`);
      lines.push(
        '    && DEPS=$(apt-cache show google-chrome-stable | awk \'/^Depends:/{sub(/^Depends: /,""); print; exit}\') \\',
      );
      lines.push('    && apt-get satisfy -y --no-install-recommends "$DEPS"');
      // Its own cache mount so a version is fetched once per HOST, not once per template:
      // the zip is 168 MB and every browserTesting template would otherwise re-pull it.
      lines.push('RUN --mount=type=cache,target=/opt/cft-cache,sharing=locked \\');
      lines.push(`    f=/opt/cft-cache/chrome-linux64-${pinnedChrome}.zip; \\`);
      lines.push(
        `    [ -s "$f" ] || curl -fsSL -o "$f" "https://storage.googleapis.com/chrome-for-testing-public/${pinnedChrome}/linux64/chrome-linux64.zip"; \\`,
      );
      lines.push('    mkdir -p /opt/chrome && unzip -q -o "$f" -d /opt/chrome \\');
      lines.push('    && ln -sf /opt/chrome/chrome-linux64/chrome /usr/bin/chromium');
    } else if (ubuntu) {
      // Ubuntu ships NO chromium deb: `chromium` has no candidate at all and
      // `chromium-browser` is a snap redirect stub that exits 1 (MEASURED on ubuntu:24.04).
      // Google's apt repo instead, which also resolves the ~15 system libraries the image
      // lacks; a hand-written list would be release-specific (24.04's t64 renames) and break
      // silently on the next base.
      //
      // Symlinked to /usr/bin/chromium so the path every consumer already assumes becomes
      // true -- SANDBOX_CHROME_PATH, CHROME_PATH, browser-check.js and 08a-browser-verify all
      // name it, and none of them need to know what provided it.
      lines.push('# Ubuntu has no chromium deb (snap only) — take the browser from Google apt');
      lines.push(...aptRun());
      lines.push('    install -m 0755 -d /etc/apt/keyrings \\');
      lines.push(
        '    && curl -fsSL https://dl.google.com/linux/linux_signing_key.pub | gpg --dearmor -o /etc/apt/keyrings/google-chrome.gpg \\',
      );
      lines.push('    && chmod a+r /etc/apt/keyrings/google-chrome.gpg \\');
      lines.push(
        '    && echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/google-chrome.gpg] https://dl.google.com/linux/chrome/deb/ stable main" > /etc/apt/sources.list.d/google-chrome.list \\',
      );
      lines.push('    && apt-get update \\');
      lines.push(
        `    && apt-get install -y --no-install-recommends google-chrome-stable ${xStack} \\`,
      );
      lines.push('    && ln -sf /usr/bin/google-chrome /usr/bin/chromium');
    } else {
      lines.push(...aptRun());
      lines.push('    apt-get update \\');
      lines.push(`    && apt-get install -y --no-install-recommends chromium ${xStack}`);
    }
    const cdmVersion = deps.chromeDevtoolsMcpVersion ?? '';
    lines.push(`RUN npm install -g chrome-devtools-mcp${cdmVersion ? `@${cdmVersion}` : ''}`);
    lines.push(
      'RUN mkdir -p /opt/browser && cd /opt/browser && npm init -y >/dev/null 2>&1 && npm install puppeteer-core@22 >/dev/null 2>&1',
    );
    lines.push('ENV CHROME_PATH=/usr/bin/chromium');
    // Fail the BUILD if the base could not produce a working browser, rather than shipping
    // an image whose browser only fails hours later inside an MCP tool call. That silence is
    // what hid the Ubuntu gap: the MCP answered "Browser was not found at the configured
    // executablePath (/usr/bin/chromium)" during a verification step, far from the cause.
    // Records WHICH browser this image got, as well as asserting one exists.
    //
    // The version cannot be pinned. MEASURED against the live index: Google's apt repo
    // publishes exactly ONE google-chrome-stable (no archive), and Debian carries one
    // chromium per suite, so `=<version>` would resolve today and start FAILING builds the
    // day upstream publishes the next one -- a build that breaks on someone else's schedule,
    // which is worse than drift. Real pinning needs the Chrome for Testing overlay described
    // in docs/plans/nimble-browsing-lovelace.md; CfT is the only source that archives.
    //
    // Until then the drift is at least legible: read /etc/haive-browser-version to see what a
    // given image actually has, instead of inferring it from the build date.
    lines.push('RUN /usr/bin/chromium --version | tee /etc/haive-browser-version');
    lines.push('');
  }

  lines.push('WORKDIR /workspace');
  lines.push('');

  // For DDEV projects the app and its dependencies live inside DDEV, not this
  // sandbox image: the app runtimes are deliberately not apt-installed here (see
  // the PHP and database-client skips above), so a preinstall block would run
  // `composer install` / `npm ci` against a missing runtime and abort the build
  // (`composer: not found`, exit 127). DDEV installs the deps itself — app-boot
  // runs `composer install` inside the DDEV runner — and the built sandbox image
  // bind-mounts the repo at SANDBOX_WORKDIR, not /workspace, so anything baked
  // here is orphaned anyway. Skip the bake entirely for DDEV.
  if (deps.preinstallDeps && deps.packageManagers && deps.containerTool !== 'ddev') {
    for (const [language, manager] of Object.entries(deps.packageManagers)) {
      if (!manager) continue;
      const block = renderDepInstallBlock(language, manager);
      if (block.length === 0) continue;
      lines.push(`# Project dependencies (${language} via ${manager})`);
      lines.push(...block);
      lines.push('');
    }
  }

  lines.push('CMD ["bash"]');

  return lines.join('\n') + '\n';
}

function isDdevWebserverBase(baseImage: string): boolean {
  return /^ddev\/ddev-webserver(:|$)/i.test(baseImage);
}

function normalizePhpVersion(raw: string): string {
  const cleaned = raw.replace(/[^\d.]/g, '').trim();
  const parts = cleaned.split('.').filter(Boolean);
  if (parts.length >= 2) return `${parts[0]}.${parts[1]}`;
  if (parts.length === 1 && parts[0]) return parts[0];
  return '8.3';
}

// PHP 5.6 is the lowest version any maintained apt repo provides (ondrej PPA
// and deb.sury.org both floor at 5.6, matching DDEV's own minimum), so anything
// older cannot be apt-installed onto the Ubuntu or ddev-webserver bases. Floor
// to 5.6 so the generated Dockerfile actually builds; the caller emits a
// warning comment when this kicks in. Expects a normalized "maj" or "maj.min".
function clampPhpToInstallable(version: string): string {
  const parts = version.split('.');
  const major = Number.parseInt(parts[0] ?? '', 10);
  const minor = Number.parseInt(parts[1] ?? '', 10);
  if (!Number.isFinite(major)) return version;
  const belowFloor = major < 5 || (major === 5 && (!Number.isFinite(minor) || minor < 6));
  return belowFloor ? '5.6' : version;
}

// Keep offsets into the original text. Docker removes whole comment lines in a
// continuation, but a hash within RUN belongs to the shell (e.g. a quoted URL).
function* aptInstallPackages(dockerfile: string) {
  const body = dockerfile
    .replace(/^[ \t]*#[^\r\n]*/gm, (line) => ' '.repeat(line.length))
    .replace(/\\[ \t]*\r?\n(?:[ \t]*\r?\n)*/g, (join) => ' '.repeat(join.length));
  for (const run of body.matchAll(/^[ \t]*RUN[ \t]+.*/gim)) {
    // Only literal arguments of a shell-form install command are safe to edit.
    // Keep quotes together so echoed commands and separators in strings are inert.
    let state: 'command' | 'apt' | 'install' | 'other' = 'command';
    let redirect = false;
    const words = /[;&|()]|(?:[^\s;&|()'"\\]|'[^']*'|"(?:[^"\\]|\\.)*"|\\.)+/g;
    for (const token of run[0].matchAll(words)) {
      const word = token[0];
      if (word.startsWith('#')) break;
      if (redirect) {
        redirect = false;
        continue;
      }
      if (/^\d*[<>]+$/.test(word)) {
        redirect = true;
      } else if (/^[;&|()]$/.test(word)) {
        state = 'command';
      } else if (state === 'command') {
        if (/^(?:RUN$|--|\w+=|sudo$)/i.test(word)) continue;
        state = word === 'apt' || word === 'apt-get' ? 'apt' : 'other';
      } else if (state === 'apt') {
        if (!word.startsWith('-')) state = word === 'install' ? 'install' : 'other';
      } else if (state === 'install') {
        const name = word.replace(/^(['"])(.*)\1$/, '$2');
        yield { name, end: run.index + token.index + word.length };
      }
    }
  }
}

function addMissingPhpDriver(
  ctx: StepContext,
  envTemplateId: string,
  dockerfile: string,
  deps: DeclaredDepsShape,
): string {
  if (deps.containerTool === 'ddev' || !deps.runtimes?.includes('php')) return dockerfile;
  const driver = phpDatabaseDriver(deps.database?.kind);
  if (!driver || /^\s*FROM\s+php:/im.test(dockerfile)) return dockerfile;
  const version = clampPhpToInstallable(normalizePhpVersion(deps.versions?.php ?? '8.3'));
  const packageName = `php${version}-${driver.packageSuffix}`;
  let insertAt: number | undefined;
  for (const { name, end } of aptInstallPackages(dockerfile)) {
    if (name === packageName || name === `php-${driver.packageSuffix}`) return dockerfile;
    if (name === `php${version}-cli`) insertAt ??= end;
  }
  if (insertAt === undefined) return dockerfile;
  ctx.logger.info(
    { envTemplateId, packageName },
    'adding missing PHP database driver to saved Dockerfile',
  );
  return `${dockerfile.slice(0, insertAt)} ${packageName}${dockerfile.slice(insertAt)}`;
}

// True when a Dockerfile asks apt to install a PHP package below the 5.6 floor
// (e.g. "php5.5-cli", "php5.4-mbstring") — the pre-fix generator output that no
// repo can resolve. Drives self-healing re-render in detect(). Deliberately
// matches only the apt package form "phpX.Y-<ext>": the colon form
// "php:5.5-cli" used in the warning comment's legacy escape hatch is NOT
// matched, so a re-rendered (already-floored) Dockerfile is never flagged and
// the re-render cannot loop.
export function dockerfileTargetsUnbuildablePhp(dockerfile: string): boolean {
  return /\bphp(5\.[0-5]|[0-4]\.\d+)-[a-z]/.test(dockerfile);
}

/** True for the generator's old Node block on 25 and later: `corepack enable` with nothing that
 *  installs corepack, so the build stops with exit 127. The current block is never flagged. */
export function dockerfileEnablesMissingCorepack(dockerfile: string): boolean {
  return /\/setup_(?:2[5-9]|[3-9]\d)\.x \| bash - \\\n.* nodejs .*\\\n\s*&& corepack enable/.test(
    dockerfile,
  );
}

function renderDepInstallBlock(language: string, manager: PackageManager): string[] {
  switch (manager) {
    case 'npm':
      // A lockfile wildcard here and below allows a repository that has none.
      return [
        'COPY package.json package-lock.json* ./',
        'RUN if [ -f package-lock.json ]; then npm ci --omit=dev; else npm install --omit=dev; fi',
      ];
    case 'pnpm':
      // An install also needs the workspace file and any .pnpmfile, which are not copied; fetch
      // reads the lockfile alone.
      return ['COPY package.json pnpm-lock.yaml ./', 'RUN pnpm fetch --prod'];
    case 'yarn':
      return ['COPY package.json yarn.lock ./', 'RUN yarn install --frozen-lockfile --production'];
    case 'bun':
      return [
        'RUN curl -fsSL https://bun.sh/install | bash && ln -s /root/.bun/bin/bun /usr/local/bin/bun',
        // Matches the text bun.lock and the binary bun.lockb; detection saw at least one.
        'COPY package.json bun.lock* ./',
        'RUN bun install --frozen-lockfile --production',
      ];
    case 'composer':
      return [
        'COPY composer.json composer.lock* ./',
        'RUN composer install --no-dev --prefer-dist --no-scripts --no-progress',
      ];
    case 'pip':
      return [
        // pip is also the fallback for a pyproject.toml project with no requirements.txt. Detection
        // saw one of the two, and the classic builder refuses a COPY that matches nothing.
        'COPY requirements.txt* pyproject.toml* ./',
        'RUN if [ -f requirements.txt ]; then pip install --break-system-packages --no-cache-dir -r requirements.txt; fi',
      ];
    case 'poetry':
      return [
        'RUN pip install --break-system-packages --no-cache-dir poetry',
        'COPY pyproject.toml poetry.lock ./',
        'RUN poetry config virtualenvs.create false && poetry install --no-root --only main',
      ];
    case 'uv':
      return [
        'RUN pip install --break-system-packages --no-cache-dir uv',
        'COPY pyproject.toml uv.lock ./',
        'RUN uv sync --no-dev --frozen',
      ];
    case 'pdm':
      return [
        'RUN pip install --break-system-packages --no-cache-dir pdm',
        'COPY pyproject.toml pdm.lock ./',
        'RUN pdm install --prod --no-lock',
      ];
    case 'pipenv':
      return [
        'RUN pip install --break-system-packages --no-cache-dir pipenv',
        'COPY Pipfile Pipfile.lock ./',
        'RUN pipenv install --deploy --system',
      ];
    case 'bundler':
      return [
        'COPY Gemfile Gemfile.lock* ./',
        'RUN bundle config set --local without "development test" && bundle install',
      ];
    case 'gomod':
      return ['COPY go.mod go.sum* ./', 'RUN go mod download'];
    case 'cargo':
      return [
        'COPY Cargo.toml Cargo.lock* ./',
        'RUN mkdir -p src && echo "fn main() {}" > src/main.rs && cargo fetch && rm -rf src',
      ];
    default:
      void language;
      return [];
  }
}

import { createHash } from 'node:crypto';
import {
  assertVersionToken,
  DEFAULT_RTK_VERSION,
  imageRepo,
  type CliProviderName,
} from '@haive/shared';
import { buildProviderInstallLines } from '../cli-versions/codegen.js';
import { buildSerenaMcpLayer } from './serena-mcp-pin.js';
import { buildGitMcpLayer } from './git-mcp-pin.js';
import { buildLspLayer } from './lsp-layer.js';
import { resolveComposedLspInstallContract } from './lsp-install-contract.js';

export const SANDBOX_CORE_IMAGE = `${imageRepo('cli-sandbox')}:latest`;

/** Docker repository for per-task COMPOSED sandbox images (`haive-sandbox:<hash>`),
 *  distinct from the SANDBOX_CORE_IMAGE base. Each unique (env-template, provider,
 *  rtk) combination yields one hash-tagged image, reused across tasks. The
 *  composed-image reaper filters on this repo to evict stale tags. */
export const COMPOSED_IMAGE_REPO = imageRepo('sandbox');

export interface SandboxImageComposition {
  /** Application-owned COPY inputs needed by the optional Serena layer. */
  requiresSerenaMcpContext?: true;
  tag: string;
  hash: string;
  dockerfileBody: string;
  hasEnvTemplate: boolean;
  hasCliInstall: boolean;
  hasExtras: boolean;
}

export interface EnvironmentImageRef {
  ref: string;
  imageId: string;
}

const ENV_REF_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._/:@-]*$/;
const ENV_IMAGE_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9:._-]*$/;

function assertEnvironmentImageField(field: string, value: unknown, pattern: RegExp): void {
  if (typeof value !== 'string' || !pattern.test(value))
    throw new Error(
      `Invalid environment image ${field}: ${JSON.stringify(String(value).slice(0, 80))}`,
    );
}

export interface ComposeInput {
  envTemplateDockerfile: string | null;
  provider: {
    name: CliProviderName;
    cliVersion: string | null;
    sandboxDockerfileExtra: string | null;
  };
  /**
   * Current image ID (sha256:...) of the SANDBOX_CORE_IMAGE base. When a
   * dockerfile body references the base by tag (`haive-cli-sandbox:latest`),
   * the tag itself is mutable — rebuilding the base produces a new image but
   * keeps the same tag, so a hash over the dockerfile body alone fails to
   * invalidate composed image tags. Mixing the base ID into the hash forces
   * a fresh tag on base rebuild. Caller passes `null` (or omits) when the
   * base image isn't yet built or the env-template doesn't reference it.
   */
  baseImageId?: string | null;
  /**
   * Per-repo RTK version pin (bare semver, e.g. "0.42.4"). Null/undefined uses
   * DEFAULT_RTK_VERSION. The value is embedded in the runtime-tools layer, so a
   * different pin yields a different dockerfile body and composition hash —
   * which forces a fresh composed-image build when the repo's rtk pin changes.
   */
  rtkVersion?: string | null;
  /** Saved declaredDeps contract. Absent/1 keeps environment-owned installation
   * and ignores composed selection/pins. Unknown persisted versions fail closed. */
  lspInstallContractVersion?: unknown;
  /** Opt-in composed LSP installer. Only contract 2 selects recipes; legacy
   * templates retain their environment installer.
   * Accepts persisted language or server keys; unsupported selections fail explicitly. */
  lspServers?: readonly string[] | null;
  lspServerVersions?: Readonly<Record<string, string | null>> | null;
  /** Build FROM this already-built environment image instead of pasting the template body;
   * contract 2 requires it, a legacy composition passes it when the row's environment image is
   * usable. The id is part of the Dockerfile text, hence of the tag. */
  environmentImage?: EnvironmentImageRef | null;
  /** Current repository selection, supplied only for an enabled, owned non-LSP MCP provider.
   * Independent of the Claude installation contract; P1 installs assets but wires no server. */
  serenaLspServers?: readonly string[] | null;
}

function renderComposition(input: ComposeInput): {
  dockerfileBody: string;
  referencesSandboxBase: boolean;
  hasCliInstall: boolean;
  hasExtras: boolean;
  requiresSerenaMcpContext?: true;
} {
  const contract = resolveComposedLspInstallContract(
    input.lspInstallContractVersion,
    input.provider.name,
  );
  const lspLayer = contract === 2 ? buildLspLayer(input.lspServers, input.lspServerVersions) : '';
  const extra = (input.provider.sandboxDockerfileExtra ?? '').trim();
  const codegen = buildProviderInstallLines(input.provider.name, input.provider.cliVersion);
  const installLines = codegen.supported ? codegen.lines : [];

  const environmentImage = input.environmentImage;
  if (environmentImage) {
    assertEnvironmentImageField('ref', environmentImage.ref, ENV_REF_PATTERN);
    assertEnvironmentImageField('imageId', environmentImage.imageId, ENV_IMAGE_ID_PATTERN);
  }
  const base = environmentImage
    ? `FROM ${environmentImage.ref}\n# haive-environment-image: ${environmentImage.imageId}`
    : resolveBase(input.envTemplateDockerfile);
  const parts: string[] = [base];
  // Haive-required runtime tools that the user CLI session relies on,
  // independent of the env-template's project deps. Currently: `uv`/`uvx`
  // for agents and repositories that use them. The env-template ships
  // `apt-get` (debian/ubuntu) most of the time but doesn't know about
  // haive-side requirements; the sandbox-core base (haive-cli-sandbox)
  // installs `uv` from apk but only applies when there is no env-template.
  // Inject the install here so composed images built on top of
  // env-templates get it too.
  const rtkVersion = input.rtkVersion || DEFAULT_RTK_VERSION;
  parts.push(buildHaiveRuntimeToolsLayer(rtkVersion));
  // The git MCP server is baked rather than fetched per run. It goes right after the runtime
  // layer because its installer needs that layer's curl, runs as root before any later USER
  // switch, and the layer's context digest moves the tag whenever the lock is bumped.
  parts.push(buildGitMcpLayer());
  // Selected servers supply Node/npm before a provider's npm installer needs them.
  // Even an empty selection has a distinct install owner. Recipe/selection bytes
  // below supply the rest of this identity without changing any legacy body.
  if (contract === 2) parts.push('# haive-lsp-install-contract: 2');
  if (lspLayer) parts.push(lspLayer);
  const serenaLayer = buildSerenaMcpLayer(input.provider.name, input.serenaLspServers);
  if (serenaLayer) parts.push(serenaLayer);
  if (installLines.length > 0) parts.push(installLines.join('\n'));
  if (extra.length > 0) parts.push(extra);

  const dockerfileBody = `${parts.join('\n\n')}\n`;

  const referencesSandboxBase =
    input.envTemplateDockerfile === null || dockerfileBody.includes(SANDBOX_CORE_IMAGE);
  return {
    dockerfileBody,
    referencesSandboxBase,
    hasCliInstall: installLines.length > 0,
    hasExtras: extra.length > 0,
    ...(serenaLayer ? { requiresSerenaMcpContext: true as const } : {}),
  };
}

/** The rule that lets the core image id into the hash; it also decides whether a launch needs
 *  the core image at all. */
export function composedImageReferencesSandboxBase(input: ComposeInput): boolean {
  return renderComposition(input).referencesSandboxBase;
}

export function composeSandboxImage(input: ComposeInput): SandboxImageComposition {
  const {
    dockerfileBody,
    referencesSandboxBase,
    hasCliInstall,
    hasExtras,
    requiresSerenaMcpContext,
  } = renderComposition(input);
  const baseIdForHash = referencesSandboxBase && input.baseImageId ? input.baseImageId : '';
  const hashInput =
    baseIdForHash.length > 0 ? `${baseIdForHash}\n${dockerfileBody}` : dockerfileBody;
  const hash = createHash('sha256').update(hashInput, 'utf8').digest('hex').slice(0, 16);

  return {
    tag: `${COMPOSED_IMAGE_REPO}:${hash}`,
    hash,
    dockerfileBody,
    hasEnvTemplate: input.envTemplateDockerfile !== null,
    hasCliInstall,
    hasExtras,
    ...(requiresSerenaMcpContext ? { requiresSerenaMcpContext } : {}),
  };
}

function resolveBase(envTemplateDockerfile: string | null): string {
  if (!envTemplateDockerfile) return `FROM ${SANDBOX_CORE_IMAGE}`;
  return envTemplateDockerfile.trimEnd();
}

// DEFAULT_RTK_VERSION is imported from @haive/shared (kept in sync with the ARG
// in sandbox-image/Dockerfile, the sandbox-core base's baked rtk used on the
// no-env-template path). Per-repo pins override it in the composed layer. The
// musl binary is statically linked, so the same artifact works on Alpine and on
// Debian/Ubuntu env-templates; integrity is verified at build time against the
// release's checksums.txt, so no per-version sha is vendored here.

/** Idempotent install layer for the haive-side runtime tools the CLI session
 *  needs but that the env-template won't necessarily ship. Currently:
 *   - `uv`/`uvx`: for agents and repositories that use them.
 *   - `ripgrep`/`rg`: gemini's GrepTool falls back to a slower built-in
 *     scanner when `rg` is absent and emits a "Ripgrep is not available.
 *     Falling back to GrepTool" line on every search.
 *   - `nano`: default editor for the interactive Terminal tab so users can
 *     edit files directly in the shell. Without it the env-template often
 *     ships only `vi`/`vim` (or nothing), which is a worse default.
 *   - `tmux`: every Terminal WS attaches to a single per-container tmux
 *     session ("haive-task") instead of spawning a fresh `bash -l`. That's
 *     what gives "navigate-away-and-back" true persistence — env vars,
 *     cwd, running foreground process, and pane buffer all survive the
 *     reconnect because the bash + tmux server live independent of any WS.
 *   - `rtk`: token-killer hook binary referenced by every project-level
 *     `.claude/settings.json` rendered with `rtk_enabled=true`. Without
 *     it claude/zai run a PreToolUse hook that fails with
 *     `rtk: not found` on every Bash invocation. Installed at the repo's
 *     pinned `rtkVersion` (or DEFAULT_RTK_VERSION), verified against the
 *     release's checksums.txt.
 *  Auto-detects the package manager so the same line works on alpine (apk)
 *  and debian/ubuntu (apt). Falls back to the official uv installer when
 *  neither is present (rg / nano / tmux have no upstream tarball install
 *  path here, so they are skipped silently on bespoke base images). The
 *  `command -v` short-circuits make re-runs cheap; ALL tools must be
 *  present for the early exit. Idempotent on its own line so a change
 *  here forces a clean cache miss across all composed images. */
function buildHaiveRuntimeToolsLayer(rtkVersion: string): string {
  assertVersionToken(rtkVersion, 'RTK version (edit the repository Tooling settings)');
  const asset = 'rtk-x86_64-unknown-linux-musl.tar.gz';
  const releaseBase = `https://github.com/rtk-ai/rtk/releases/download/v${rtkVersion}`;
  return [
    'RUN set -eux; \\',
    '    if command -v uvx >/dev/null 2>&1 && command -v rg >/dev/null 2>&1 && command -v nano >/dev/null 2>&1 && command -v tmux >/dev/null 2>&1 && command -v rtk >/dev/null 2>&1; then exit 0; fi; \\',
    '    if command -v apk >/dev/null 2>&1; then \\',
    '        apk add --no-cache uv ripgrep nano tmux curl ca-certificates; \\',
    '    elif command -v apt-get >/dev/null 2>&1; then \\',
    '        apt-get update; \\',
    '        apt-get install -y --no-install-recommends curl ca-certificates ripgrep nano tmux; \\',
    '        if ! command -v uvx >/dev/null 2>&1; then \\',
    '            curl -LsSf https://astral.sh/uv/install.sh | env UV_INSTALL_DIR=/usr/local/bin sh; \\',
    '        fi; \\',
    '        rm -rf /var/lib/apt/lists/*; \\',
    '    else \\',
    '        echo "haive-runtime-tools: no apk/apt — uv/ripgrep/nano/tmux install skipped" >&2; \\',
    '    fi; \\',
    '    if ! command -v rtk >/dev/null 2>&1; then \\',
    '        arch="$(uname -m)"; \\',
    '        case "$arch" in \\',
    '          x86_64) \\',
    '            cd /tmp; \\',
    `            curl -fsSL "${releaseBase}/${asset}" -o "${asset}"; \\`,
    `            curl -fsSL "${releaseBase}/checksums.txt" -o checksums.txt; \\`,
    // Verify against the release's checksums.txt (cargo-dist format: "<sha>  <file>").
    // awk-match our asset's line and feed exactly that to `sha256sum -c`; bail if the
    // asset is absent so an empty match can't silently pass the check.
    `            sum_line="$(awk -v f="${asset}" '$2==f' checksums.txt)"; \\`,
    `            test -n "$sum_line" || { echo "rtk: ${asset} not in checksums.txt for v${rtkVersion}" >&2; exit 1; }; \\`,
    '            echo "$sum_line" | sha256sum -c -; \\',
    `            tar -xzf "${asset}" -C /tmp; \\`,
    '            install -m 0755 "$(find /tmp -maxdepth 3 -type f -name rtk -perm -u+x | head -n1)" /usr/local/bin/rtk; \\',
    `            rm -rf "/tmp/${asset}" /tmp/checksums.txt /tmp/rtk-*; \\`,
    '            /usr/local/bin/rtk --version; \\',
    '            ;; \\',
    '          *) \\',
    `            echo "rtk: skipping install on unsupported arch '$arch' (no musl asset upstream)" >&2; \\`,
    '            ;; \\',
    '        esac; \\',
    '    fi',
  ].join('\n');
}

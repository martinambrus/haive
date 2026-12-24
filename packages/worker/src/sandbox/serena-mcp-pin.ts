import { createHash } from 'node:crypto';
import { copyFileSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { getCliProviderMetadata, type CliProviderName } from '@haive/shared';
import { buildLspNodeSetup, normalizeLspSelection } from './lsp-layer.js';
import { sandboxImageContextDir } from './sandbox-image-context.js';

/** Release, source and toolchain are pinned by sandbox-image/serena-mcp-requirements.txt. */
export const SERENA_MCP_VERSION = '2.1.0';
export const SERENA_MCP_ROOT = `/opt/haive-serena-${SERENA_MCP_VERSION}`;
export const SERENA_MCP_PYTHON = `${SERENA_MCP_ROOT}/venv/bin/python`;
export const SERENA_MCP_LAUNCHER = `${SERENA_MCP_ROOT}/bin/haive-serena`;
export const SERENA_MCP_IMAGE_LABEL = 'haive.serena-mcp';
export const SERENA_MCP_TOOLS = [
  'find_declaration',
  'find_referencing_symbols',
  'find_symbol',
  'get_diagnostics_for_file',
  'get_symbols_overview',
] as const;
export const SERENA_MCP_OFF_MARKER = '/haive/serena-off';

const CONTEXT_FILES = [
  'serena-mcp-requirements.txt',
  'serena-mcp-build-requirements.txt',
  'install-serena-mcp.sh',
  'serena-launch.sh',
  'serena-config.json',
  'serena-project.json',
  'serena-context.json',
  'serena-mode.json',
  'serena-system-prompt.json',
] as const;

/** Installation eligibility only. This never changes supportsLsp or advertises a live bridge. */
export function serenaMcpProviderEligible(name: CliProviderName): boolean {
  const metadata = getCliProviderMetadata(name);
  return metadata?.name === name && metadata.supportsMcp && !metadata.supportsLsp;
}

/** Caller supplies the repository selection only for an enabled provider owned by the task user.
 * No project path is accepted: the baked trust-pattern list is always empty. */
export function buildSerenaMcpLayer(
  name: CliProviderName,
  servers?: readonly string[] | null,
): string {
  if (!serenaMcpProviderEligible(name) || !servers?.length) return '';
  // The baked server is PHP only, so a selection without intelephense gets no layer.
  if (!normalizeLspSelection(servers).some(({ server }) => server === 'intelephense')) return '';
  const dir = sandboxImageContextDir();
  const hash = createHash('sha256');
  for (const file of CONTEXT_FILES) {
    hash
      .update(file + '\0')
      .update(readFileSync(path.join(dir, file)))
      .update('\0');
  }
  const lines = [`# haive-serena-mcp-context: sha256:${hash.digest('hex')}`, buildLspNodeSetup()];
  // Reuse the environment/plugin path's server, including its selected version. Only a missing
  // binary gets the measured fallback pin; never replace the Claude path's installed server.
  lines.push(
    'RUN if getconf GNU_LIBC_VERSION >/dev/null 2>&1 && [ ! -x /usr/local/bin/intelephense ]; then set -eu; cache="$(mktemp -d)"; trap \'rm -rf "$cache"\' EXIT; npm_config_cache="$cache" npm_config_engine_strict=true npm install -g --prefix /usr/local --ignore-scripts --no-audit --no-fund intelephense@1.18.5; fi',
  );
  lines.push(
    `COPY ${CONTEXT_FILES.join(' ')} /tmp/haive-serena-mcp/`,
    'RUN sh /tmp/haive-serena-mcp/install-serena-mcp.sh && rm -rf /tmp/haive-serena-mcp',
    'ENV SERENA_USAGE_REPORTING=false',
    `LABEL ${SERENA_MCP_IMAGE_LABEL}="${SERENA_MCP_VERSION}"`,
    'LABEL haive.serena-mcp.libc="glibc"',
  );
  return lines.join('\n');
}

/** Trusted application build assets, copied into a worker-owned temporary build directory. */
export function writeSerenaMcpContext(buildDir: string): void {
  const dir = sandboxImageContextDir();
  for (const file of CONTEXT_FILES) copyFileSync(path.join(dir, file), path.join(buildDir, file));
}

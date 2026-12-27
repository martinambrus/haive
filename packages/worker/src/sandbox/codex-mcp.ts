import { VOLUME_TEXT_READER, MCP_MARKER_READER } from './volume-file-reader.js';
import { SECRET_LIKE_ENV_NAME } from '@haive/shared';
import {
  buildMcpAddArgv,
  buildMcpConfigForCli,
  managedMcpServerNames,
  type McpServerSpec,
} from './mcp-config.js';
import { shellQuote } from './shell-quote.js';

/** Outside the auth home: one read-only inventory per invocation, including empty ones. */
export const CODEX_MCP_PRELUDE_FAILED = 98;
export const CODEX_MCP_INVENTORY_PATH = '/haive/codex-mcp.json';

export function codexMcpInventory(
  servers: McpServerSpec[],
  required: Record<string, string> = {},
): { containerPath: string; content: string } {
  return {
    containerPath: CODEX_MCP_INVENTORY_PATH,
    content: JSON.stringify(
      servers.map((server) => ({
        name: server.name,
        argv: buildMcpAddArgv('codex', server),
        toml: buildMcpConfigForCli('codex', [server])!.content,
        requiredCause: required[server.name],
      })),
    ),
  };
}

/** Production bounds of the whole preparation and of one Codex MCP command. */
export const CODEX_MCP_PREPARATION_MS = 60_000;
export const CODEX_MCP_COMMAND_TIMEOUT_MS = 15_000;

/** Runs only in the private home after login admission and before the model starts. `command`
 *  is the run's resolved Codex executable (configured path or wrapper), as credential refresh uses. */
export function codexMcpPrelude(
  home: string,
  admitted = false,
  command = 'codex',
  limits: { preparationMs?: number; commandTimeoutMs?: number } = {},
): string {
  const preparationMs = limits.preparationMs ?? CODEX_MCP_PREPARATION_MS;
  const commandTimeoutMs = limits.commandTimeoutMs ?? CODEX_MCP_COMMAND_TIMEOUT_MS;
  const script = `
const fs = require('node:fs');
const { readFileSync, appendFileSync } = fs;
${VOLUME_TEXT_READER}
${MCP_MARKER_READER}
const { spawnSync } = require('node:child_process');
const env = { ...process.env, CODEX_HOME: ${JSON.stringify(home)} };
const secretName = ${SECRET_LIKE_ENV_NAME.toString()};
let secrets = Object.entries(process.env).filter(([name]) => secretName.test(name)).map(([,value]) => value).filter(Boolean);
function redact(value) {
  for (const secret of secrets) value = value.split(secret).join('[redacted]');
  return value;
}
const started = Date.now();
function cli(args, name, requiredCause, optional = false) {
  const remaining = ${preparationMs} - (Date.now() - started);
  if (remaining <= 0) throw new Error('Codex MCP preparation deadline exceeded');
  const result = spawnSync(${JSON.stringify(command)}, args, {
    env, cwd: '/tmp', encoding: 'utf8', timeout: Math.min(${commandTimeoutMs}, remaining),
    stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 1024 * 1024,
  });
  if (result.error || result.status !== 0) {
    let tail = result.stderr || '';
    tail = redact(tail);
    const message = 'haive: codex mcp ' + args[1] + ' server ' + JSON.stringify(name) +
      ' exited ' + result.status + ': ' + tail.slice(-500);
    process.stderr.write(redact(message) + '\\n');
    if (!optional || requiredCause) throw new Error(requiredCause || 'Codex MCP configuration failed');
    return null;
  }
  return result.stdout;
}
// A parser exception can quote a credential from the inventory or native stdout.
function parseInventory(text) {
  try { return JSON.parse(text); }
  catch { throw new Error('Invalid Codex MCP inventory'); }
}
try {
  const inventory = parseInventory(readFileSync(${JSON.stringify(CODEX_MCP_INVENTORY_PATH)}, 'utf8'));
  for (const server of inventory) {
    // Only the leading \`--env K=V\` options are Codex's; arguments after the name belong to the server.
    for (let i = 2; server.argv[i] === '--env' && typeof server.argv[i + 1] === 'string'; i += 2) {
      const pair = server.argv[i + 1];
      const separator = pair.indexOf('=');
      if (secretName.test(pair.slice(0, separator))) secrets.push(pair.slice(separator + 1));
    }
  }
  secrets = secrets.filter(Boolean).sort((a, b) => b.length - a.length);
  const reserved = new Set(${JSON.stringify(managedMcpServerNames())});
  const managed = new Set(reserved);
  const marker = ${JSON.stringify(home + '/.haive-mcp-managed')};
  for (const name of readManagedMarker(marker).split('\\n').filter(Boolean)) managed.add(name);
  if (${JSON.stringify(admitted)}) {
    const inherited = parseInventory(cli(['mcp', 'list', '--json'], '<inventory>'));
    if (!Array.isArray(inherited)) throw new Error('Invalid Codex MCP inventory');
    for (const server of inherited) {
      if (typeof server.name !== 'string') throw new Error('Invalid Codex MCP name');
      if (managed.has(server.name)) cli(['mcp', 'remove', server.name], server.name);
    }
    for (const server of inventory) cli(server.argv, server.name, server.requiredCause, true);
  } else {
    // Native remove never refreshes. It owns TOML parsing and preserves unrelated settings.
    // Include incoming names so appending their worker-rendered tables cannot duplicate one.
    const required = new Map(inventory.map((server) => [server.name, server.requiredCause]));
    for (const name of reserved) cli(['mcp', 'remove', name], name, required.get(name));
    const failedMarkerNames = new Set();
    for (const name of managed) {
      if (!reserved.has(name) &&
          cli(['mcp', 'remove', name], name, required.get(name), true) === null) failedMarkerNames.add(name);
    }
    for (const server of inventory) {
      if (failedMarkerNames.has(server.name)) continue;
      if (!managed.has(server.name) &&
          cli(['mcp', 'remove', server.name], server.name, server.requiredCause, true) === null) continue;
      try {
        appendFileSync(${JSON.stringify(home + '/config.toml')}, '\\n' + server.toml);
      } catch (error) {
        throw new Error(server.requiredCause || 'Codex MCP configuration write failed', { cause: error });
      }
    }
  }
} catch (error) {
  process.stderr.write('haive: could not configure private Codex MCP inventory: ' + redact(error.message) + '\\n');
  process.exit(${CODEX_MCP_PRELUDE_FAILED});
}
`;
  return `[ ! -f ${shellQuote(CODEX_MCP_INVENTORY_PATH)} ] || node -e ${shellQuote(script)} || exit ${CODEX_MCP_PRELUDE_FAILED}; `;
}

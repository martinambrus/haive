import { GIT_MCP_PYTHON } from './git-mcp-pin.js';
import { buildMcpAddArgv, managedMcpServerNames, type McpServerSpec } from './mcp-config.js';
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
        requiredCause: required[server.name],
      })),
    ),
  };
}

/** Runs only in the private home after login admission and before the model starts. */
export function codexMcpPrelude(home: string, admitted = false): string {
  const script = `
const { readFileSync, existsSync } = require('node:fs');
const { spawnSync } = require('node:child_process');
const env = { ...process.env, CODEX_HOME: ${JSON.stringify(home)} };
let secrets = [];
const started = Date.now();
function cli(args, name, requiredCause, optional = false) {
  const remaining = 60000 - (Date.now() - started);
  if (remaining <= 0) throw new Error('Codex MCP preparation deadline exceeded');
  const result = spawnSync('codex', args, {
    env, cwd: '/tmp', encoding: 'utf8', timeout: Math.min(15000, remaining),
    stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 1024 * 1024,
  });
  if (result.error || result.status !== 0) {
    let tail = result.stderr || '';
    for (const secret of secrets) tail = tail.split(secret).join('[redacted]');
    const message = 'haive: codex mcp ' + args[1] + ' server ' + JSON.stringify(name) +
      ' exited ' + result.status + ': ' + tail.slice(-500);
    process.stderr.write(message + '\\n');
    if (!optional || requiredCause) throw new Error(requiredCause || 'Codex MCP configuration failed');
  }
  return result.stdout;
}
try {
  const inventory = JSON.parse(readFileSync(${JSON.stringify(CODEX_MCP_INVENTORY_PATH)}, 'utf8'));
  secrets = Object.values(process.env).filter(Boolean);
  for (const server of inventory) {
    for (let i = 0; i < server.argv.length; i++) {
      if (server.argv[i] === '--env') secrets.push(server.argv[i + 1].split('=').slice(1).join('='));
    }
  }
  secrets = secrets.filter(Boolean).sort((a, b) => b.length - a.length);
  const managed = new Set(${JSON.stringify(managedMcpServerNames())});
  const marker = ${JSON.stringify(home + '/.haive-mcp-managed')};
  if (existsSync(marker)) for (const name of readFileSync(marker, 'utf8').split('\\n').filter(Boolean)) managed.add(name);
  let inherited;
  if (${JSON.stringify(admitted)}) {
    inherited = JSON.parse(cli(['mcp', 'list', '--json'], '<inventory>'));
  } else {
    // mcp remove cannot refresh. Read only the private config with the baked TOML
    // parser; list and add must never run when admission could not verify the login.
    const parsed = spawnSync(${JSON.stringify(GIT_MCP_PYTHON)}, ['-I', '-c',
      'import json,os,sys,tomllib; p=sys.argv[1]; c=tomllib.load(open(p,"rb")) if os.path.exists(p) else {}; print(json.dumps([{"name":n} for n in c.get("mcp_servers",{})]))',
      ${JSON.stringify(home + '/config.toml')}], {encoding: 'utf8', timeout: 15000});
    if (parsed.error || parsed.status !== 0) throw new Error('Codex login admission unavailable; private TOML read failed');
    inherited = JSON.parse(parsed.stdout);
  }
  if (!Array.isArray(inherited)) throw new Error('Invalid Codex MCP inventory');
  for (const server of inherited) {
    if (typeof server.name !== 'string') throw new Error('Invalid Codex MCP name');
    if (managed.has(server.name)) cli(['mcp', 'remove', server.name], server.name);
  }
  if (${JSON.stringify(admitted)}) {
    for (const server of inventory) cli(server.argv, server.name, server.requiredCause, true);
  } else if (inventory.length) {
    throw new Error(inventory.find(s => s.requiredCause)?.requiredCause || 'Codex login admission required');
  }
} catch (error) {
  process.stderr.write('haive: could not configure private Codex MCP inventory: ' + error.message + '\\n');
  process.exit(${CODEX_MCP_PRELUDE_FAILED});
}
`;
  return `[ ! -f ${shellQuote(CODEX_MCP_INVENTORY_PATH)} ] || node -e ${shellQuote(script)} || exit ${CODEX_MCP_PRELUDE_FAILED}; `;
}

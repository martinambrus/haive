import { buildMcpAddArgv, type McpServerSpec } from './mcp-config.js';
import { shellQuote } from './shell-quote.js';

/** Outside the auth home: this inventory belongs to one invocation, including an empty one. */
export const CODEX_MCP_INVENTORY_PATH = '/haive/codex-mcp.json';

export function codexMcpInventory(servers: McpServerSpec[]): {
  containerPath: string;
  content: string;
} {
  return {
    containerPath: CODEX_MCP_INVENTORY_PATH,
    content: JSON.stringify(servers.map((server) => buildMcpAddArgv('codex', server))),
  };
}

/** Runs inside the sandbox, AFTER copying the home and linking the shared login. Use Codex's
 * own config reader/writer so user settings survive without a second TOML implementation.
 * Never run these commands against the task or permanent home: different invocations can
 * have different inventories, and the terminal's unmarked servers must not become defaults.
 * Raw maintenance commands without an invocation inventory keep their existing config. */
export function codexMcpPrelude(home: string): string {
  const script = `
const { readFileSync } = require('node:fs');
const { spawnSync } = require('node:child_process');
const env = { ...process.env, CODEX_HOME: ${JSON.stringify(home)} };
function cli(args) {
  const result = spawnSync('codex', args, {
    env, cwd: '/tmp', encoding: 'utf8', timeout: 15000,
    stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 1024 * 1024,
  });
  if (result.error || result.status !== 0) throw new Error('Codex MCP configuration failed');
  return result.stdout;
}
try {
  const inventory = JSON.parse(readFileSync(${JSON.stringify(CODEX_MCP_INVENTORY_PATH)}, 'utf8'));
  const inherited = JSON.parse(cli(['mcp', 'list', '--json']));
  if (!Array.isArray(inherited)) throw new Error('Invalid Codex MCP inventory');
  for (const server of inherited) {
    if (typeof server.name !== 'string') throw new Error('Invalid Codex MCP name');
    cli(['mcp', 'remove', server.name]);
  }
  for (const args of inventory) cli(args);
} catch {
  process.stderr.write('haive: could not configure private Codex MCP inventory\\n');
  process.exit(97);
}
`;
  return `[ ! -f ${shellQuote(CODEX_MCP_INVENTORY_PATH)} ] || node -e ${shellQuote(script)} || exit 97; `;
}

import { HAIVE_MCP_NAME_PREFIX } from '@haive/shared/stats';

/** Run as the shell user in the container. Codex shares config.toml with settings
 * and plugins. Keep unrelated statements verbatim, including comments and quoting.
 * Never invoke a provider command here: even a configuration command can renew OAuth. */
export function terminalMcpTomlScript(path: string, incoming: string, names: string[]): string {
  return String.raw`
const fs = require('fs');
// Only an absolute CODEX_HOME: a relative one would land in the checkout (the cwd).
const home = require('path').isAbsolute(process.env.CODEX_HOME || '') ? process.env.CODEX_HOME : '';
const config = home ? require('path').join(home, 'config.toml') : ${JSON.stringify(path)};
if (home) fs.mkdirSync(home, { recursive: true, mode: 0o700 });
const replacing = new Set(${JSON.stringify(names)});
function read(path) {
  const { O_RDONLY, O_NOFOLLOW, O_NONBLOCK } = fs.constants;
  let fd;
  try {
    fd = fs.openSync(path, O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
    if (!fs.fstatSync(fd).isFile()) throw Error('Expected regular file');
    return fs.readFileSync(fd, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return '';
    throw error;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

function remove(name) {
  return replacing.has(name) || name?.startsWith(${JSON.stringify(HAIVE_MCP_NAME_PREFIX)}) || name === 'ddev-control';
}

// Recognise statement boundaries, not lines. A bracket in a string, a comment
// or a nested array cannot start or finish a server table.
function* statements(text, separator = '\n') {
  let start = 0, depth = 0, quote = '';
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quote) {
      if (c === '\\' && quote[0] === '"') i++;
      else if (text.startsWith(quote, i)) {
        i += quote.length - 1;
        if (quote.length === 3) while (text[i+1] === c) i++;
        quote = '';
      } else if (c === '\n' && quote.length === 1) throw Error('Unclosed string');
    } else if (c === '"' || c === "'") {
      quote = text.startsWith(c.repeat(3), i) ? c.repeat(3) : c;
      i += quote.length - 1;
    } else if (c === '#') {
      while (i+1 < text.length && text[i+1] !== '\n') i++;
    } else if (c === '[' || c === '{') depth++;
    else if (c === ']' || c === '}') {
      if (--depth < 0) throw Error('Unexpected closing bracket');
    } else if (c === separator && !depth) {
      yield text.slice(start, separator === ',' ? i : i+1);
      start = i+1;
    }
  }
  if (quote || depth) throw Error('Incomplete TOML');
  if (start < text.length) yield text.slice(start);
}

// A TOML basic string is JSON but for \UXXXXXXXX. Walk the escapes in pairs, so an
// escaped backslash before a U stays literal, and hand JSON the character itself.
function basic(part) {
  return JSON.parse(part.replace(/\\(U[0-9A-Fa-f]{8}|.)/g, (all, escape) =>
    escape.length === 9 ? JSON.stringify(String.fromCodePoint(parseInt(escape.slice(1), 16))).slice(1, -1) : all));
}

// Read bare and quoted dotted keys without interpreting the values.
function keys(line) {
  const result = [];
  const key = /\s*("(?:[^"\\]|\\.)*"|'[^']*'|[\w-]+)\s*(\.|=|\])/y;
  while (true) {
    const match = key.exec(line);
    if (!match) throw Error('Unsupported TOML key');
    const part = match[1];
    result.push(part[0] === '"' ? basic(part) : part[0] === "'" ? part.slice(1,-1) : part);
    if (match[2] !== '.') return result;
  }
}

let table = [], kept = '';
for (const statement of statements(read(config))) {
  const line = statement.trimStart();
  if (!line && table[0] === 'mcp_servers' && remove(table[1])) continue;
  if (!line || line.startsWith('#')) { kept += statement; continue; }
  const header = line.startsWith('[');
  if (header) table = keys(line.slice(line.startsWith('[[') ? 2 : 1));
  const path = header ? table : table.concat(keys(line));
  if (path[0] === 'mcp_servers') {
    // An inline parent is closed to later additions. Expand its entries to
    // dotted keys here so subsequent root settings stay at the root.
    if (!header && path.length === 1) {
      const match = /^[^=]+=\s*\{(.*)\}\s*(#.*)?$/s.exec(line.trimEnd());
      if (!match) throw Error('Unsupported MCP inventory');
      for (const entry of statements(match[1], ',')) {
        if (entry.trim() && !remove(keys(entry)[0]))
          kept += 'mcp_servers.' + entry.trim() + '\n';
      }
      if (match[2]) kept += match[2] + '\n';
      continue;
    }
    if (remove(path[1])) continue;
  }
  kept += statement;
}
const next = kept + (kept && !kept.endsWith('\n') ? '\n' : '') + ${JSON.stringify(incoming)};
const tmp = config + '.haive-' + require('crypto').randomBytes(16).toString('hex');
try {
  fs.writeFileSync(tmp, next, { flag: 'wx', mode: 0o600 });
  fs.renameSync(tmp, config);
} finally {
  fs.rmSync(tmp, { force: true });
}
`;
}

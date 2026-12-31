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
fs.mkdirSync(require('path').dirname(config), { recursive: true, mode: 0o700 });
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

// The index of the last character of the string or comment that starts at i,
// or -1 when none starts there.
function skipQuoted(text, i) {
  const c = text[i];
  if (c === '#') {
    while (i+1 < text.length && text[i+1] !== '\n') i++;
    return i;
  }
  if (c !== '"' && c !== "'") return -1;
  const quote = text.startsWith(c.repeat(3), i) ? c.repeat(3) : c;
  for (i += quote.length; i < text.length; i++) {
    if (text[i] === '\\' && c === '"') i++;
    else if (text.startsWith(quote, i)) {
      i += quote.length - 1;
      if (quote.length === 3) while (text[i+1] === c) i++;
      return i;
    } else if (text[i] === '\n' && quote.length === 1) throw Error('Unclosed string');
  }
  throw Error('Incomplete TOML');
}

// Recognise statement boundaries, not lines. A bracket in a string, a comment
// or a nested array cannot start or finish a server table.
function* statements(text, separator = '\n') {
  let start = 0, depth = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    const skipped = skipQuoted(text, i);
    if (skipped >= 0) i = skipped;
    else if (c === '[' || c === '{') depth++;
    else if (c === ']' || c === '}') {
      if (--depth < 0) throw Error('Unexpected closing bracket');
    } else if (c === separator && !depth) {
      yield text.slice(start, separator === ',' ? i : i+1);
      start = i+1;
    }
  }
  if (depth) throw Error('Incomplete TOML');
  if (start < text.length) yield text.slice(start);
}

// An inline mcp_servers table: its body and any trailing comment. The closing
// brace is found by the same rules, so one in a string or the comment is text.
function inlineTable(line) {
  const open = /^[^=]+=\s*\{/.exec(line)?.[0].length;
  if (!open) return null;
  for (let i = open - 1, depth = 0; i < line.length; i++) {
    const skipped = skipQuoted(line, i);
    if (skipped >= 0) i = skipped;
    else if (line[i] === '[' || line[i] === '{') depth++;
    else if ((line[i] === ']' || line[i] === '}') && --depth === 0) {
      const rest = line.slice(i + 1).trim();
      return rest && !rest.startsWith('#') ? null : { body: line.slice(open, i), comment: rest };
    }
  }
  return null;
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
      const inline = inlineTable(line.trimEnd());
      if (!inline) throw Error('Unsupported MCP inventory');
      for (const entry of statements(inline.body, ',')) {
        if (entry.trim() && !remove(keys(entry)[0]))
          kept += 'mcp_servers.' + entry.trim() + '\n';
      }
      if (inline.comment) kept += inline.comment + '\n';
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

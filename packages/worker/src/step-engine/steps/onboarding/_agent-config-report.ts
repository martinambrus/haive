import { posix } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import type { FormSchema } from '@haive/shared';
import { pendingImportedMcpServers } from '@haive/shared';
import { redactCredentialText } from '@haive/shared/credential-scan';
import { decodeUtf8Strict, lstatNoFollow, readFileNoFollow } from '@haive/shared/fs-safe';
import {
  captureProjectTooling,
  parseClaudeSettings,
  projectGeminiSettings,
  toolingCode,
  TOOLING_LIMITS,
  ToolingCaptureError,
  type ToolingInput,
} from '@haive/shared/project-tooling';
import { trackedPaths } from './_credential-scan.js';

export const AGENT_CONFIG_REPORT_LIMITS = {
  fileBytes: TOOLING_LIMITS.fileBytes,
  totalBytes: TOOLING_LIMITS.totalBytes,
  depth: TOOLING_LIMITS.depth,
  maxEntries: TOOLING_LIMITS.entries,
  maxPreviewChars: 2048,
  maxFiles: 256,
  maxPathBytes: 32 * 1024 * 1024,
  timeoutMs: 120_000,
  maxEnvReplacementWork: 20_000_000,
};
type Limits = typeof AGENT_CONFIG_REPORT_LIMITS;
export const MCP_HOLD_UNAVAILABLE = Symbol('MCP hold unavailable');
const WITHHELD = '[withheld]';
const TRUNCATED = ' [preview truncated]';
const KINDS = ['hooks', 'env', 'permissions', 'mcp', 'rules', 'notParsed'] as const;
type Kind = (typeof KINDS)[number];
const REASONS = [
  'malformed',
  'oversized',
  'unreadable',
  'unsupported-shape',
  'depth',
  'hold-unavailable',
  'inventory-unavailable',
  'inventory-limited',
  'env-replacement-budget',
] as const;
type Reason = (typeof REASONS)[number];
export interface AgentConfigReport {
  state: 'repository' | 'not-a-repository';
  entries: Array<{ kind: Kind; source: string; detail: string }>;
  notes: Array<{ source: string; reason: Reason }>;
  partial: boolean;
  files: number;
  held: number;
  omittedFiles: number;
  omittedEntries: number;
  truncatedPreviews: number;
}
function emptyReport(): AgentConfigReport {
  return {
    state: 'repository',
    entries: [],
    notes: [],
    partial: false,
    files: 0,
    held: 0,
    omittedFiles: 0,
    omittedEntries: 0,
    truncatedPreviews: 0,
  };
}
function limitsWith(overrides: Partial<Limits>): Limits {
  const limits = { ...AGENT_CONFIG_REPORT_LIMITS, ...overrides };
  if (Object.values(limits).some((n) => !Number.isSafeInteger(n) || n < 0))
    throw new RangeError('Invalid agent-config report limits');
  return limits;
}
function object(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}
function candidate(path: string): Kind | 'claude' | 'gemini' | null {
  const name = posix.basename(path);
  if (
    [
      'AGENTS.md',
      'AGENTS.override.md',
      'CLAUDE.md',
      'CLAUDE.local.md',
      'GEMINI.md',
      '.cursorrules',
    ].includes(name)
  )
    return 'rules';
  if (/(?:^|\/)\.claude\/settings(?:\.local)?\.json$/.test(path)) return 'claude';
  if (/(?:^|\/)\.gemini\/settings(?:\.local)?\.json$/.test(path)) return 'gemini';
  if (['.mcp.json', '.claude/mcp_settings.json', '.cursor/mcp.json'].includes(path)) return 'mcp';
  if (/(?:^|\/)\.codex\/config\.toml$/.test(path) || /(?:^|\/)\.cursor\/rules\/.+/.test(path))
    return 'notParsed';
  return null;
}
// Listed by path, never read.
function pathOnly(kind: ReturnType<typeof candidate>): boolean {
  return kind === 'rules' || kind === 'notParsed';
}
function note(report: AgentConfigReport, reason: Reason, source = '') {
  report.partial = true;
  // One fixed reason per bounded source, never exception or parser text.
  if (!report.notes.some((n) => n.reason === reason && n.source === source))
    report.notes.push({ source, reason });
}
function boundedJson(bytes: Buffer, limits: Limits): Record<string, unknown> {
  if (bytes.length > limits.fileBytes) throw new ToolingCaptureError('bounds');
  const text = decodeUtf8Strict(bytes);
  if (text === null) throw new ToolingCaptureError('malformed');
  const raw: unknown = JSON.parse(text);
  if (!object(raw)) throw new ToolingCaptureError('malformed');
  const stack: Array<[unknown, number]> = [[raw, 0]];
  while (stack.length) {
    const [value, depth] = stack.pop()!;
    if (depth > limits.depth) throw new ToolingCaptureError('bounds');
    if (value && typeof value === 'object')
      for (const child of Object.values(value)) stack.push([child, depth + 1]);
  }
  return raw;
}
// Which CLI reads a config source; env values are shared across one CLI's sources.
function cliOf(path: string): 'claude' | 'cursor' | 'gemini' {
  if (path === '.cursor/mcp.json') return 'cursor';
  return /(?:^|\/)\.gemini\//.test(path) ? 'gemini' : 'claude';
}
/** Env values stay transient, including hook-local and MCP env. Never serialize this set. */
function envValues(raw: Record<string, unknown>): string[] {
  const values = new Set<string>();
  const stack: unknown[] = [raw];
  while (stack.length) {
    const value = stack.pop();
    if (!object(value) && !Array.isArray(value)) continue;
    if (object(value) && object(value.env))
      for (const item of Object.values(value.env))
        if (typeof item === 'string' && item.length >= 8) values.add(item);
    for (const child of Object.values(value)) stack.push(child);
  }
  return [...values];
}
interface EnvReplacementBudget {
  remaining: number;
  exhausted: () => void;
}
/** Text to add after a position in a URL-cut preview: what a withheld URL swallowed. */
type Glued = Array<[number, string]>;
/** Writes `[env value]` over each match and adds each glued text after its position. A position inside
 * a match, or at its end, goes with the match. So env values are replaced as if nothing were glued. */
function mark(text: string, matches: Array<[number, number]>, glued: Glued = []): string {
  let out = '';
  let cursor = 0;
  let next = 0;
  // text[cursor, to), with the glued texts that fall in it.
  const copy = (to: number) => {
    for (; next < glued.length && glued[next]![0] <= to; next++) {
      const [at, add] = glued[next]!;
      if (at <= cursor) continue;
      out += text.slice(cursor, at) + add;
      cursor = at;
    }
    out += text.slice(cursor, to);
  };
  for (const [start, end] of matches) {
    copy(start);
    out += '[env value]';
    cursor = end;
  }
  copy(text.length);
  return out;
}
function envReplacer(values: string[], budget?: EnvReplacementBudget) {
  function exhausted() {
    if (!budget || budget.remaining > 0) return false;
    budget.exhausted();
    return true;
  }
  function intervals(text: string): Array<[number, number]> | null {
    if (!values.length) return [];
    if (exhausted()) return null;
    if (!text.length) return [];
    // Both text and values come from bounded source bytes. Keep memory linear in text
    // length even when many values match at the same positions. Search raw text only.
    // This array and the merge loop below stay outside the work budget: both are linear in the
    // previewed text and run a few times per preview, so the source-byte caps bound them. The
    // budget bounds what multiplies, one search per env value.
    const ends = new Uint32Array(text.length);
    for (const value of values) {
      let from = 0;
      while (true) {
        if (exhausted()) return null;
        const start = text.indexOf(value, from);
        // Charge hits and final misses. A single native search can overrun the
        // shared report budget; never start another search or expose a partial result.
        if (budget)
          budget.remaining -= start === -1 ? text.length - from : start - from + value.length;
        if (exhausted()) return null;
        if (start === -1) break;
        ends[start] = Math.max(ends[start]!, start + value.length);
        from = start + 1; // Include overlapping occurrences.
      }
    }
    const merged: Array<[number, number]> = [];
    for (let start = 0; start < ends.length; start++) {
      if (!ends[start]) continue;
      const last = merged.at(-1);
      if (last && start <= last[1]) last[1] = Math.max(last[1], ends[start]!);
      else merged.push([start, ends[start]!]);
    }
    return merged;
  }
  function replace(value: string, glued?: Glued) {
    const matches = intervals(value);
    return matches === null ? WITHHELD : mark(value, matches, glued);
  }
  return {
    replace,
    // Whether an env value touches text[from, to). A spent budget reads as yes.
    covers(text: string, from: number, to: number): boolean {
      for (const value of values) {
        if (exhausted()) return true;
        // Every match that touches the range lies in this window, so a long path is not searched.
        const window = text.slice(Math.max(0, from - value.length + 1), to + value.length - 1);
        if (budget) budget.remaining -= window.length;
        if (window.includes(value)) return true;
      }
      return false;
    },
    // Preserve field boundaries even when a multiline value crosses command + args.
    parts(parts: string[], glued: Glued[] = []): string[] {
      const matches = intervals(parts.join('\n'));
      if (matches === null) return parts.map(() => WITHHELD);
      let offset = 0;
      return parts.map((part, i) => {
        const inside: Array<[number, number]> = [];
        for (const [matchStart, matchEnd] of matches) {
          const start = Math.max(0, matchStart - offset);
          const end = Math.min(part.length, matchEnd - offset);
          if (start < end) inside.push([start, end]);
        }
        offset += part.length + 1;
        return mark(part, inside, glued[i]);
      });
    },
  };
}
/** Replace env copies and redact each original string BEFORE JSON quoting or truncation. */
function sanitizer(
  report: AgentConfigReport,
  limits: Limits,
  values: string[],
  replay = false,
  budget?: EnvReplacementBudget,
) {
  const replaceEnv = envReplacer(values, budget);
  return (value: string): string => {
    const replaced = replaceEnv.replace(value);
    if (replaced === WITHHELD) return WITHHELD;
    let safe = redactCredentialText(replaced);
    safe = safe.replace(
      /[\u0000-\u001f\u007f-\u009f\u061c\u200b-\u200f\u2028\u2029\u202a-\u202e\u2060-\u206f]/g,
      (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`,
    );
    // Replaying a preview must preserve its existing trusted suffix and omission count.
    const alreadyCut =
      replay &&
      safe.endsWith(TRUNCATED) &&
      safe.length <= limits.maxPreviewChars + TRUNCATED.length;
    if (safe.length > limits.maxPreviewChars && !alreadyCut) {
      safe = safe.slice(0, limits.maxPreviewChars) + TRUNCATED;
      report.truncatedPreviews++;
      report.partial = true;
    }
    return safe;
  };
}
/** Match Gemini endpoint disclosure: HTTP(S) origin only, never URL suffixes. */
function endpointPreview(value: string): string {
  try {
    const url = new URL(value);
    return ['http:', 'https:'].includes(url.protocol) && url.origin !== 'null'
      ? url.origin
      : WITHHELD;
  } catch {
    return WITHHELD;
  }
}
/** The `url` field: the origin with env values replaced. The origin drops a default port and userinfo
 * and IDNA-encodes the host, so an env value written there is matched in the written text too. */
function urlPreview(
  value: string,
  env: ReturnType<typeof envReplacer>,
  written: ReturnType<typeof envReplacer>,
): string {
  const origin = endpointPreview(value);
  if (origin === WITHHELD) return WITHHELD;
  // As written, less what the parser strips. A URL host is case-insensitive.
  const text = value
    .replace(/[\t\n\r]/g, '')
    .replace(/^[\u0000- ]+|(?<![\u0000- ])[\u0000- ]+$/g, '')
    .toLowerCase();
  const [, start = '', userinfo = '', host = ''] = /^([^:]*:[/\\]*)([^/\\?#]*@)?([^/\\?#]*)/.exec(
    text,
  )!;
  const hidden = `${origin.split('//')[0]}//[env value]`;
  let shown = env.replace(origin);
  const from = start.length + userinfo.length;
  if (shown !== WITHHELD && written.covers(text, from, from + host.length)) {
    const marked = written.replace(start + host);
    // The origin kept the value, so show the written text with it marked.
    if (shown === origin && marked !== start + host) shown = marked;
    // Else both must mark it, the same way but for a default port.
    else if (shown === origin || marked.replace(/:(?:80|443)$/, '') !== shown) shown = hidden;
  }
  // A replay keeps a marked url only in this form, and reads any other one as `[withheld]`.
  return shown.includes('[env value]') && !MARKED_URL.test(shown) ? hidden : shown;
}
// A URL inside an argument keeps only its scheme and authority: path, query and userinfo can carry a
// token. A scheme-less `host/path` stays, since Go modules and container images are named that way.
const SLASHES = String.raw`(?:\\*\/){2}`; // `//`, also JSON-escaped `\/\/`
const HOST = String.raw`(?:(?:[a-z0-9-]{1,63}\.){1,8}[a-z]{2,24}|(?:\d{1,3}\.){3}\d{1,3}|localhost|\[[0-9a-f:.]{2,45}\])(?::\d{1,5})?`;
const REST = String.raw`(?:\[env value\]|\S)*`;
// Where a URL written without a scheme can start.
const WORD_START = String.raw`(?<![^\s"'\x60=(){}\[\],;|&<>])`;
const URL_LIKE = new RegExp(
  [
    String.raw`(?<![a-z0-9+.-])[a-z0-9+.-]*:${SLASHES}${REST}`,
    // stops at shell syntax, so a pipe glued to the address stays visible
    String.raw`(?<![a-z0-9+.-])mailto:(?:\[env value\]|(?!&&|\$\()[^\s|;<>\x60])*`,
    String.raw`${WORD_START}${SLASHES}(?:[^\s/\\@"'=]{1,256}@)?${HOST}(?![\w.-])${REST}`,
    // userinfo without a scheme: with a password, or before a path (an email or `pkg@1.2.3` is neither)
    String.raw`${WORD_START}[^\s/\\@:"'=(){}\[\],;|&<>\x60]{1,256}(?::[^\s/\\@"']{0,256}@${HOST}(?![\w.-])|@${HOST}(?=[/?#]))${REST}`,
    // a path with a query and no scheme
    String.raw`${WORD_START}${HOST}\/[^\s?#"']{0,2048}\?[\w.%~-]{1,256}=${REST}`,
  ].join('|'),
  'gi',
);
const SCHEME = new RegExp(String.raw`^[a-z0-9+.-]*:${SLASHES}`, 'i');
const RELATIVE = new RegExp(`^${SLASHES}`);
// A host and port, where a replayed preview can hold `[env value]`, which does not parse.
const MARKED_HOST = String.raw`(?:\[env value\]|\[(?:\[env value\]|[0-9a-f:.])+\]|[^/\\?#@:[\]\s])*(?::(?:\d+|\[env value\]))?`;
// Already just scheme and authority.
const BARE_ORIGIN = new RegExp(String.raw`^https?:${SLASHES}${MARKED_HOST}$`, 'i');
// A `url` preview with env values marked: an http(s) origin, or a host without its `//`.
const MARKED_URL = new RegExp(String.raw`^(?:https?:[/\\]*)?${MARKED_HOST}$`);
const SHELL_SYNTAX = /[|;<>\x60]|&&|\$\(/;
const OPERATOR = /(\|[|&]?|&&|;|\$\()/;
const COMMAND =
  /^(?:(?:ba|da|z|k|c|a|tc|fi)?sh|pwsh|powershell|cmd|iex|python[23]?|perl|ruby|php|node|deno|bun|lua|awk|sed|tee|xargs|sudo|env|exec|eval|source|nc|ncat|socat|curl|wget|cat|id|base64|openssl|tar|unzip|gunzip|chmod|rm)[)'"]*$/i;
/** A withheld URL swallows shell syntax glued to it. Nothing tells a command there from the tail of a
 * password, so only a trailing chain into a known command shows, and other syntax is marked. */
function swallowed(url: string): string {
  const parts = url.split(OPERATOR);
  let end = parts.length;
  while (end > 2 && COMMAND.test(parts[end - 1]!)) end -= 2;
  const rest = parts.slice(0, end).join('');
  let tail = parts.slice(end).join('');
  // Keep quotes that close around the URL, or `'url'|sh` reads as a quoted pipe.
  if (tail) tail = /(?<![)'"])[)'"]*$/.exec(rest)![0] + tail;
  return `${SHELL_SYNTAX.test(rest) ? ` ${WITHHELD}` : ''}${tail}`;
}
/** Cuts each URL. What a withheld one swallowed goes to `glued`, to be added after env replacement. */
function originsOnly(value: string, glued?: Glued): string {
  let shift = 0;
  return value.replace(URL_LIKE, (url, offset: number) => {
    const [cut, gluedText] = cutUrl(url);
    if (gluedText) glued?.push([offset + shift + cut.length, gluedText]);
    shift += cut.length - url.length;
    return cut;
  });
}
/** One URL as shown, and what of it shows only after env replacement. */
function cutUrl(url: string): [string, string] {
  if (BARE_ORIGIN.test(url)) return [url, ''];
  // The mailto pattern stops at shell syntax, so it swallows none.
  if (/^mailto:/i.test(url)) return [WITHHELD, ''];
  const scheme = SCHEME.exec(url)?.[0];
  if (scheme && endpointPreview(url) === WITHHELD) return [WITHHELD, swallowed(url)];
  const start = (scheme ?? RELATIVE.exec(url)?.[0] ?? '').length;
  const authority = url.slice(start).split(/[/\\?#]/, 1)[0]!;
  // Cut the written text, not `URL.origin`: that lowercases the host and env replacement would miss it.
  const at = authority.lastIndexOf('@') + 1;
  const origin = url.slice(0, start) + authority.slice(at);
  // `\S*` also takes shell syntax glued to a URL. Mark such a cut, or a pipe into a shell goes unseen.
  // The space keeps a replay on the origin.
  const removed = authority.slice(0, at) + url.slice(start + authority.length);
  return [SHELL_SYNTAX.test(removed) ? `${origin} ${WITHHELD}` : origin, ''];
}
/** `originsOnly` with what the withheld URLs swallowed, where no env value is replaced. */
function shownUrls(value: string): string {
  const glued: Glued = [];
  return mark(originsOnly(value, glued), [], glued);
}
function pendingDefinitions(mirror: unknown, limits: Limits): Record<string, unknown> | null {
  if (mirror === MCP_HOLD_UNAVAILABLE || (mirror != null && !object(mirror))) return null;
  if (object(mirror) && mirror.tooling != null && !object(mirror.tooling)) return null;
  const tooling = object(mirror) && object(mirror.tooling) ? mirror.tooling : undefined;
  if (!tooling || !Object.hasOwn(tooling, 'importedMcpSettingsJson')) return {};
  const json = tooling.importedMcpSettingsJson;
  if (
    typeof json !== 'string' ||
    Buffer.byteLength(json) > limits.fileBytes ||
    !Array.isArray(tooling.importedMcpServerNames) ||
    tooling.importedMcpServerNames.length > limits.maxEntries ||
    tooling.importedMcpServerNames.some((n) => typeof n !== 'string')
  )
    return null;
  try {
    const held = boundedJson(Buffer.from(json), limits);
    if (!object(held.mcpServers)) return null;
    const names = pendingImportedMcpServers(mirror) ?? [];
    const out: Record<string, unknown> = Object.create(null);
    for (const name of names) {
      if (!object(held.mcpServers[name])) return null;
      out[name] = held.mcpServers[name];
    }
    return out;
  } catch {
    return null;
  }
}

/** Report-only extraction. Launch projection/consent behavior is deliberately unchanged. */
export function extractAgentConfigReport(
  inputs: ToolingInput[],
  mirror?: unknown,
  overrides: Partial<Limits> = {},
  unread: AgentConfigReport['notes'] = [],
): AgentConfigReport {
  const limits = limitsWith(overrides);
  const report = emptyReport();
  const envBudget: EnvReplacementBudget = {
    remaining: limits.maxEnvReplacementWork,
    exhausted: () => note(report, 'env-replacement-budget'),
  };
  // The url field also reads the text its origin drops. That has its own budget, so a long url cannot
  // starve the previews that follow.
  const urlBudget: EnvReplacementBudget = {
    remaining: limits.maxEnvReplacementWork,
    exhausted: envBudget.exhausted,
  };
  const held = pendingDefinitions(mirror, limits);
  if (held === null) note(report, 'hold-unavailable');
  let totalBytes = 0;
  const fallbackSafe = sanitizer(report, limits, []);
  // Noted after the entries, once every env value is known and previews had the budget first.
  const skipped: AgentConfigReport['notes'] = [];
  // Parse every source before emitting any: a preview must see the env values of its whole CLI.
  const sources: Array<{
    input: ToolingInput;
    kind: Kind | 'claude' | 'gemini';
    raw?: Record<string, unknown>;
  }> = [];
  const cliValues = {
    claude: new Set<string>(),
    cursor: new Set<string>(),
    gemini: new Set<string>(),
  };
  // Config sources spend the file and entry caps before path-only ones (stable sort).
  const ordered = [...inputs].sort(
    (a, b) => Number(pathOnly(candidate(a.path))) - Number(pathOnly(candidate(b.path))),
  );
  for (const input of ordered) {
    const kind = candidate(input.path);
    if (!kind) continue;
    if (report.files >= limits.maxFiles) {
      report.omittedFiles++;
      report.partial = true;
      continue;
    }
    report.files++;
    if (kind === 'rules' || kind === 'notParsed') {
      sources.push({ input, kind });
      continue;
    }
    if (input.bytes === null) {
      skipped.push({ source: input.path, reason: 'unreadable' });
      continue;
    }
    if (
      input.bytes.length > limits.fileBytes ||
      input.bytes.length > limits.totalBytes - totalBytes
    ) {
      skipped.push({ source: input.path, reason: 'oversized' });
      continue;
    }
    totalBytes += input.bytes.length;
    let raw: Record<string, unknown>;
    try {
      raw = boundedJson(input.bytes, limits);
    } catch (error) {
      const tooDeep = error instanceof ToolingCaptureError && error.reason === 'bounds';
      skipped.push({ source: input.path, reason: tooDeep ? 'depth' : 'malformed' });
      continue;
    }
    for (const value of envValues(raw)) cliValues[cliOf(input.path)].add(value);
    sources.push({ input, kind, raw });
  }
  // A path belongs to no CLI, so it loses the env values of all of them.
  const allValues = new Set(Object.values(cliValues).flatMap((set) => [...set]));
  const pathSafe = sanitizer(report, limits, [...allValues], false, envBudget);
  // Env forms are derived once per CLI: every source of a CLI shares them, and deriving them again
  // for each source of a repository with many values and sources blocks the worker for seconds.
  const envForms = new Map<string, { values: string[]; execution: string[]; url: string[] }>();
  const envFormsOf = (cli: keyof typeof cliValues) => {
    const known = envForms.get(cli);
    if (known) return known;
    const values = [...cliValues[cli]];
    // MCP command/args are URL-cut before env replacement, so an env URL repeated there arrives
    // cut. Match that form too, or its host shows.
    const cuts = values
      .map((value) => originsOnly(value))
      .filter((cut, i) => cut !== values[i] && cut !== WITHHELD && cut.length >= 8);
    // The url field shows an origin with a lowercased host, so match env values in those forms too.
    const urlForms = values
      .flatMap((v) => [v.toLowerCase(), endpointPreview(v)])
      .filter((form) => form !== WITHHELD && form.length >= 8);
    const url = [...new Set([...values, ...urlForms])];
    const forms = { values, execution: [...values, ...cuts], url };
    envForms.set(cli, forms);
    return forms;
  };
  for (const { input, kind, raw } of sources) {
    if (!raw) {
      if (report.entries.length >= limits.maxEntries) {
        report.omittedEntries++;
        report.partial = true;
      } else report.entries.push({ kind: kind as Kind, source: pathSafe(input.path), detail: '' });
      continue;
    }
    const forms = envFormsOf(cliOf(input.path));
    const sanitize = sanitizer(report, limits, forms.values, false, envBudget);
    const replaceEnv = envReplacer(forms.values, envBudget);
    const replaceExecution = envReplacer(forms.execution, envBudget);
    const replaceUrl = envReplacer(forms.url, envBudget);
    const replaceWritten = envReplacer(forms.url, urlBudget);
    const source = pathSafe(input.path);
    // An entry the cap drops spends no replacement work and counts no truncation.
    const full = () => report.entries.length >= limits.maxEntries;
    const safe = (value: string) => (full() ? '' : sanitize(value));
    const add = (entryKind: Kind, detail: Record<string, string | number>) => {
      if (report.entries.length >= limits.maxEntries) {
        report.omittedEntries++;
        report.partial = true;
        return;
      }
      report.entries.push({ kind: entryKind, source, detail: JSON.stringify(detail) });
    };
    const unsupported = () => note(report, 'unsupported-shape', source);
    const env = (value: unknown, scope: Record<string, string | number>) => {
      if (value === undefined) return;
      if (!object(value)) {
        unsupported();
        return;
      }
      for (const [key, val] of Object.entries(value)) {
        add('env', { ...scope, key: safe(key) });
        if (typeof val !== 'string') unsupported();
      }
    };
    if (kind === 'claude' || kind === 'gemini') {
      // Reuse PR3 validation, but not its deliberately narrowed launch projection as inventory.
      // Only this settings buffer is passed to Gemini: dotenv is outside this report's scope.
      try {
        if (kind === 'claude') parseClaudeSettings([input], { depth: limits.depth });
        else projectGeminiSettings([input], {}, { depth: limits.depth });
      } catch {
        unsupported();
      }
      env(raw.env, { scope: 'settings' });
      if (raw.hooks !== undefined) {
        if (!object(raw.hooks)) unsupported();
        else
          for (const [event, groups] of Object.entries(raw.hooks)) {
            if (!Array.isArray(groups)) {
              unsupported();
              continue;
            }
            const safeEvent = safe(event);
            groups.forEach((group: unknown, groupIndex) => {
              if (!object(group) || !Array.isArray(group.hooks)) {
                unsupported();
                return;
              }
              const matcher = typeof group.matcher === 'string' ? safe(group.matcher) : '';
              group.hooks.forEach((hook: unknown, index: number) => {
                if (!object(hook)) {
                  unsupported();
                  return;
                }
                if (typeof hook.command === 'string')
                  add('hooks', {
                    event: safeEvent,
                    matcher,
                    group: groupIndex,
                    index,
                    command: safe(hook.command),
                  });
                else if (hook.type === 'prompt' || hook.type === 'agent')
                  add('hooks', { event: safeEvent, matcher, type: hook.type });
                else unsupported();
                env(hook.env, { scope: 'hook', event: safeEvent, group: groupIndex, index });
              });
            });
          }
      }
      const allows = (container: unknown, key: string, scope: string) => {
        if (container === undefined) return;
        if (!object(container)) {
          unsupported();
          return;
        }
        if (container[key] === undefined) return;
        if (!Array.isArray(container[key])) {
          unsupported();
          return;
        }
        container[key].forEach((value: unknown, index: number) => {
          if (typeof value === 'string') add('permissions', { scope, index, allow: safe(value) });
          else unsupported();
        });
      };
      allows(raw.permissions, 'allow', 'permissions.allow');
      if (kind === 'gemini') allows(raw.tools, 'allowed', 'tools.allowed');
    }
    if (raw.mcpServers !== undefined) {
      if (!object(raw.mcpServers)) unsupported();
      else
        for (const [name, definition] of Object.entries(raw.mcpServers)) {
          if (!object(definition)) {
            unsupported();
            continue;
          }
          if (held && Object.hasOwn(held, name) && isDeepStrictEqual(definition, held[name])) {
            report.held++;
            continue;
          }
          const detail: Record<string, string | number> = { name: safe(name) };
          for (const field of ['command', 'url', 'type', 'transport', 'cwd']) {
            if (typeof definition[field] === 'string')
              detail[field] =
                field === 'url' ? endpointPreview(definition[field]) : definition[field];
            else if (definition[field] !== undefined) unsupported();
          }
          // Check command+args together for credentials split across arguments.
          const args = definition.args;
          let executionReplaced = false;
          if (
            args !== undefined &&
            (!Array.isArray(args) || args.some((a) => typeof a !== 'string'))
          )
            unsupported();
          else if (Array.isArray(args) && !full()) {
            const execution = replaceEnv.replace([detail.command ?? '', ...args].join('\n'));
            // Also as one argv line, so a flag and its value in separate args are read as a pair.
            const argv = replaceEnv.replace([detail.command ?? '', ...args].join(' '));
            if (
              redactCredentialText(execution) !== execution ||
              redactCredentialText(argv) !== argv
            ) {
              detail.command = WITHHELD;
              detail.args = WITHHELD;
            } else {
              // Display only: the checks above keep reading the raw strings.
              // No URL pattern crosses a newline, so the joined args cut as each one would.
              const glued: Glued[] = [[], []];
              const [command, argumentsPreview] = replaceExecution.parts(
                [
                  originsOnly(String(detail.command ?? ''), glued[0]),
                  originsOnly(args.join('\n'), glued[1]),
                ],
                glued,
              );
              if (detail.command !== undefined) detail.command = command!;
              detail.args = argumentsPreview!;
              executionReplaced = true;
            }
          }
          for (const field of ['command', 'url', 'type', 'transport', 'cwd', 'args'])
            if (typeof detail[field] === 'string') {
              // The args path already cut the URLs in command and args, before env replacement.
              const cut = executionReplaced && (field === 'command' || field === 'args');
              let shown = detail[field];
              if (field === 'url')
                shown = full()
                  ? ''
                  : urlPreview(String(definition.url), replaceUrl, replaceWritten);
              else if (field !== 'args' && !cut) {
                const glued: Glued = [];
                shown = full() ? '' : replaceExecution.replace(originsOnly(shown, glued), glued);
              }
              detail[field] = (cut ? fallbackSafe : safe)(shown);
            }
          add('mcp', detail);
          env(definition.env, { scope: 'mcp', name: detail.name! });
        }
    }
  }
  for (const { source, reason } of [...skipped, ...unread])
    note(report, reason, source && pathSafe(source));
  return report;
}

/** Same tracked-working-tree convention and Git iterator as the credential aid. */
export async function scanAgentConfigReport(
  repoPath: string,
  mirror?: unknown,
  options: { limits?: Partial<Limits>; checkCancelled?: () => void } = {},
): Promise<AgentConfigReport> {
  const limits = limitsWith(options.limits ?? {});
  const checkCancelled = options.checkCancelled ?? (() => {});
  checkCancelled();
  let external = false;
  try {
    if ((await lstatNoFollow(repoPath, '', { strict: true })) === null) {
      checkCancelled();
      const report = emptyReport();
      note(report, 'inventory-unavailable');
      return report;
    }
    const git = await lstatNoFollow(repoPath, '.git', { strict: true });
    if (git === null) {
      checkCancelled();
      return { ...emptyReport(), state: 'not-a-repository' };
    }
    // A gitfile (submodule, linked worktree) is followed, but its index is outside the root.
    external = git.kind !== 'directory';
  } catch {
    checkCancelled();
    const report = emptyReport();
    note(report, 'inventory-unavailable');
    return report;
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), limits.timeoutMs);
  timer.unref();
  if (!limits.timeoutMs) controller.abort();
  const inputs: ToolingInput[] = [];
  // Held apart so that paths sorting first cannot take a config file's place under maxFiles.
  const listed: ToolingInput[] = [];
  const failures: Array<{ source: string; reason: Reason }> = [];
  let omittedFiles = 0;
  let bytes = 0;
  let pathBytes = 0;
  let limited = false;
  try {
    for await (const path of trackedPaths(repoPath, checkCancelled, controller.signal, (n) => {
      if (pathBytes + n > limits.maxPathBytes) {
        limited = true;
        return false;
      }
      pathBytes += n;
      return true;
    })) {
      checkCancelled();
      if (controller.signal.aborted) {
        limited = true;
        break;
      }
      if (path === null) {
        limited = true;
        continue;
      }
      const kind = candidate(path);
      if (!kind) continue;
      // Path-only entries are never read, so an outside index must not name one the root lacks.
      // A path the root refuses (a link in it) is not absent: the report stays partial, with no
      // name, since that name came from the outside index.
      if (external) {
        try {
          if ((await lstatNoFollow(repoPath, path, { strict: true })) === null) continue;
        } catch {
          if (!failures.some((f) => f.source === ''))
            failures.push({ source: '', reason: 'unreadable' });
          continue;
        }
      }
      if (pathOnly(kind)) {
        if (listed.length < limits.maxFiles) listed.push({ path, bytes: null });
        else omittedFiles++;
        continue;
      }
      if (inputs.length + failures.length >= limits.maxFiles) {
        omittedFiles++;
        continue;
      }
      const cap = Math.min(limits.fileBytes, limits.totalBytes - bytes);
      let captured: Buffer | null = null;
      let reason: Reason = 'unreadable';
      try {
        if (/(?:^|\/)\.claude\/settings\.json$/.test(path)) {
          // Claude's canonical capture reads exactly this one tracked file. Gemini capture
          // also reads dotenv, so its settings use fs-safe and the pure PR3 parser instead.
          const cwdRel = posix.dirname(posix.dirname(path));
          const read = await captureProjectTooling(
            repoPath,
            '',
            {
              ownerId: '',
              repositoryId: '',
              family: 'claude',
              cwdRel,
              loaderContract: '',
            },
            { limits: { fileBytes: cap, totalBytes: cap } },
          );
          captured = read[0]?.bytes ?? null;
        } else {
          const read = await readFileNoFollow(repoPath, path, { maxBytes: cap });
          if (read?.truncated) {
            reason = 'oversized';
            bytes += read.data.length;
          } else captured = read?.data ?? null;
        }
      } catch (error) {
        if (error instanceof ToolingCaptureError && error.reason === 'bounds') reason = 'oversized';
      }
      if (captured) {
        bytes += captured.length;
        inputs.push({ path, bytes: captured });
      } else failures.push({ source: path, reason });
    }
  } catch {
    checkCancelled();
    failures.push({ source: '', reason: 'inventory-unavailable' });
  } finally {
    clearTimeout(timer);
  }
  checkCancelled();
  const room = Math.max(0, limits.maxFiles - inputs.length - failures.length);
  omittedFiles += Math.max(0, listed.length - room);
  inputs.push(...listed.slice(0, room));
  const report = extractAgentConfigReport(inputs, mirror, limits, failures);
  report.files += failures.filter((f) => f.source !== '').length;
  report.omittedFiles += omittedFiles;
  if (omittedFiles) report.partial = true;
  if (limited || controller.signal.aborted) note(report, 'inventory-limited');
  return report;
}

/** Recheck persisted data at each presentation/apply boundary. No raw fallback. */
export function sanitizeAgentConfigReport(
  report: AgentConfigReport,
  overrides: Partial<Limits> = {},
): AgentConfigReport {
  const limits = limitsWith(overrides);
  const out = emptyReport();
  if (report.state === 'not-a-repository') out.state = 'not-a-repository';
  const safe = sanitizer(out, limits, [], true);
  for (const key of [
    'files',
    'held',
    'omittedFiles',
    'omittedEntries',
    'truncatedPreviews',
  ] as const)
    out[key] = Number.isSafeInteger(report[key]) && report[key] >= 0 ? report[key] : 0;
  out.partial = report.partial === true;
  for (const entry of report.entries.slice(0, limits.maxEntries)) {
    if (!KINDS.includes(entry.kind)) {
      note(out, 'unsupported-shape');
      continue;
    }
    let detail = '';
    if (entry.detail) {
      try {
        const parsed = boundedJson(Buffer.from(entry.detail), limits);
        // Only report fields, never env maps or arbitrary persisted extensions.
        const fields: Record<string, string | number> = {};
        const allowed = new Set([
          'event',
          'matcher',
          'group',
          'index',
          'command',
          'scope',
          'key',
          'allow',
          'name',
          'args',
          'url',
          'type',
          'transport',
          'cwd',
        ]);
        for (const [key, value] of Object.entries(parsed)) {
          if (!allowed.has(key)) continue;
          if (key === 'scope') {
            if (
              typeof value === 'string' &&
              ['settings', 'hook', 'mcp', 'permissions.allow', 'tools.allowed'].includes(value)
            )
              fields[key] = value;
            else note(out, 'unsupported-shape');
          } else if (typeof value === 'string') {
            const marked = value.includes('[env value]') && MARKED_URL.test(value);
            let shown = key === 'url' && !marked ? endpointPreview(value) : value;
            // Stored args are joined by escaped whitespace, which would otherwise read as URL text.
            if (
              entry.kind === 'mcp' &&
              ['command', 'args', 'cwd', 'type', 'transport'].includes(key)
            )
              shown = shown
                .split(/(\\u(?:000[9a-d]|202[89]))/)
                .map((part, i) => (i % 2 ? part : shownUrls(part)))
                .join('');
            fields[key] = safe(shown);
          } else if (typeof value === 'number' && Number.isSafeInteger(value)) fields[key] = value;
        }
        detail = JSON.stringify(fields);
      } catch {
        detail = WITHHELD;
        note(out, 'malformed');
      }
    }
    out.entries.push({ kind: entry.kind, source: safe(entry.source), detail });
  }
  if (report.entries.length > limits.maxEntries) {
    out.omittedEntries += report.entries.length - limits.maxEntries;
    out.partial = true;
  }
  for (const n of report.notes.slice(0, limits.maxFiles * REASONS.length))
    if (REASONS.includes(n.reason)) note(out, n.reason, safe(n.source));
  return out;
}
const NOTE_TEXT: Record<Reason, string> = {
  malformed: 'Malformed JSON; source was not parsed.',
  oversized: 'Oversized source or total-byte limit; source was not parsed.',
  unreadable: 'Source could not be read safely.',
  'unsupported-shape':
    'Some settings shapes are unsupported; recognizable sibling entries are retained.',
  depth: 'JSON depth limit exceeded; source was not parsed.',
  'hold-unavailable': 'Imported-MCP hold comparison was unavailable; all declarations are shown.',
  'inventory-unavailable': 'Tracked-file inventory was unavailable; coverage is partial.',
  'inventory-limited': 'Tracked-file inventory was limited; further omitted file count is unknown.',
  'env-replacement-budget':
    'Environment-value replacement work limit reached; unfinished previews from sources of a CLI with captured env values, and unfinished paths, are withheld.',
};
export function agentConfigReportForm(detected: AgentConfigReport): FormSchema | null {
  const report = sanitizeAgentConfigReport(detected);
  if (!report.entries.length && !report.partial) return null;
  const titles: Record<Kind, string> = {
    hooks: 'Hooks by event',
    env: 'Environment key names',
    permissions: 'Permission allows',
    mcp: 'MCP declarations outside the imported hold',
    rules: 'Rules files present',
    notParsed: 'Present, not parsed',
  };
  return {
    title: 'Agent configuration report',
    description:
      'This read-only report authorises nothing. Onboarding continues with or without acknowledgment. Tracked working-tree files only; previews may be redacted. Redaction is not a guarantee of secret-free source. Rules prose and transitive scripts are not interpreted. Re-onboarding can include files previously generated by Haive.',
    infoSections: [
      ...KINDS.flatMap((kind) => {
        const entries = report.entries.filter((e) => e.kind === kind);
        return entries.length
          ? [
              {
                title: titles[kind],
                preview: `${entries.length} entries`,
                body: entries.map((e) => toolingCode(`${e.source}\n${e.detail}`)).join('\n\n'),
              },
            ]
          : [];
      }),
      ...(report.partial
        ? [
            {
              title: 'Partial coverage',
              body: [
                `Partial report: ${report.omittedFiles} omitted files; ${report.omittedEntries} omitted entries; ${report.truncatedPreviews} truncated previews.`,
                ...report.notes.map(
                  (n) => `${NOTE_TEXT[n.reason]}${n.source ? '\n' + toolingCode(n.source) : ''}`,
                ),
              ].join('\n\n'),
              defaultOpen: true,
            },
          ]
        : []),
    ],
    fields: [
      { id: 'acknowledged', type: 'checkbox', label: 'I have read this report', default: false },
    ],
  };
}

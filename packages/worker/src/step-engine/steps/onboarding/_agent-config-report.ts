import { posix } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import type { FormSchema } from '@haive/shared';
import { pendingImportedMcpServers } from '@haive/shared';
import { hasAmbiguousGitUserinfo, redactGitUrl } from '@haive/shared/schemas';
import { CREDENTIAL_WITHHELD, credentialRedactionLines } from '@haive/shared/credential-scan';
import { decodeUtf8Strict, lstatNoFollow, readFileNoFollow } from '@haive/shared/fs-safe';
import {
  captureProjectTooling,
  escapeToolingDisplayText,
  parseGrokHooks,
  projectGeminiSettings,
  toolingCode,
  TOOLING_LIMITS,
  ToolingCaptureError,
  validateClaudeSettingsForReport,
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
const KINDS = ['hooks', 'grok', 'env', 'permissions', 'mcp', 'rules', 'notParsed'] as const;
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
  /** Absent on older reports whose combined source count cannot be split. */
  omittedDirectories?: number;
  omittedPaths: { named: number; cursor: number; plugins: number };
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
    omittedDirectories: 0,
    omittedPaths: { named: 0, cursor: 0, plugins: 0 },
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
function pluginPath(path: string): string | undefined {
  const match = /(?:^|\/)\.grok\/plugins(?:\/[^/]+)?(?=\/|$)/.exec(path);
  return match ? path.slice(0, match.index + match[0].length) : undefined;
}
function candidate(path: string): Kind | 'claude' | 'gemini' | null {
  // Plugin contents stay path-only even if a nested file resembles another CLI's settings.
  if (pluginPath(path)) return 'notParsed';
  if (/(?:^|\/)\.grok\/hooks\/[^/]*\.json$/.test(path)) return 'grok';
  if (
    /(?:^|\/)\.grok\/(?:config\.toml|lsp\.json)$/.test(path) ||
    /(?:^|\/)\.(?:cursor|codex)\/hooks\.json$/.test(path) ||
    /\/(?:\.mcp\.json|\.cursor\/mcp\.json)$/.test(path)
  )
    return 'notParsed';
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
function pathOnly(kind: ReturnType<typeof candidate>): kind is 'rules' | 'notParsed' {
  return kind === 'rules' || kind === 'notParsed';
}
// Keep a bounded sample per group until we know how much room settings leave under both caps.
// Only the fixed set of root filenames can arrive late and still take a nested file's place.
function pathInventory(maxFiles: number) {
  type Listed = { path: string; kind: 'rules' | 'notParsed' };
  const groups = { named: [] as Listed[], cursor: [] as Listed[], plugins: [] as Listed[] };
  const counts = { named: 0, cursor: 0, plugins: 0 };
  const root = ({ path, kind }: Listed) =>
    kind === 'rules' ? !path.includes('/') : /^\.(?:grok|cursor|codex)\/[^/]+$/.test(path);
  const rootRule = (item: Listed) => item.kind === 'rules' && root(item);
  return {
    rootRules: () => groups.named.filter(rootRule).length,
    add(path: string, kind: Listed['kind'], plugin: string | undefined) {
      const item = { path: plugin ?? path, kind };
      const key = plugin ? 'plugins' : /(?:^|\/)\.cursor\/rules\//.test(path) ? 'cursor' : 'named';
      counts[key]++;
      if (groups[key].length < maxFiles || (key === 'named' && root(item))) groups[key].push(item);
    },
    append(report: AgentConfigReport, limits: Limits, safe: (path: string) => string) {
      let room = maxFiles - report.files;
      const { named } = groups;
      const available = Math.min(room, limits.maxEntries - report.entries.length);
      if (named.length > available) {
        const prioritizeRules = named.filter(root).length > available;
        const rank = (item: Listed) =>
          Number(root(item)) + Number(prioritizeRules && rootRule(item));
        named.sort((a, b) => rank(b) - rank(a));
      }
      for (const key of ['named', 'cursor', 'plugins'] as const) {
        const files = Math.min(room, counts[key]);
        const shown = Math.min(files, limits.maxEntries - report.entries.length);
        for (const { path, kind } of groups[key].slice(0, shown))
          report.entries.push({ kind, source: safe(path), detail: '' });
        room -= files;
        report.files += files;
        // The entry cap can hide a directory already counted under the file cap.
        // Only paths outside the file cap belong in the source omission totals.
        if (key === 'plugins') report.omittedDirectories = counts[key] - files;
        else report.omittedFiles += counts[key] - files;
        report.omittedEntries += files - shown;
        report.omittedPaths[key] = counts[key] - shown;
        if (counts[key] > shown) report.partial = true;
      }
    },
  };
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
function cliOf(
  path: string,
  kind: ReturnType<typeof candidate>,
): 'claude' | 'cursor' | 'gemini' | 'grok' {
  if (kind === 'grok') return 'grok';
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
/** Text to add after a position in a URL-cut preview, for what a cut URL swallowed: a fixed marker,
 * then a chain, which is config text found at `from` in the field as written. */
interface Glued {
  at: number;
  marker: string;
  tail: string;
  from: number;
  /** Env values in the tail are replaced. */
  hides: boolean;
  /** The marker stays where an env value ends at `at`: nothing of the value is in it. */
  stays: boolean;
}
type Range = [from: number, to: number];
/** A URL-cut field. `kept` holds what it still has of the written field, as [from, to, at in text]. */
interface Cut {
  text: string;
  kept: Array<[from: number, to: number, at: number]>;
  glued: Glued[];
}
/** Writes `[env value]` over each match and adds each glued text after its position. A position inside
 * a match, or at its end, goes with the match, but for a marker that stays at an end. So env values are
 * replaced as if nothing were glued. */
function mark(text: string, matches: Range[], glued: Glued[] = []): string {
  let out = '';
  let cursor = 0;
  let next = 0;
  // text[cursor, to), with the glued texts that fall in it.
  const copy = (to: number) => {
    for (; next < glued.length && glued[next]!.at <= to; next++) {
      const { at, marker, tail, stays } = glued[next]!;
      if (at < cursor || (at === cursor && !stays)) continue;
      out += text.slice(cursor, at) + marker + (at === cursor ? '' : tail);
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
/** The matches in a joined text that fall in its part at [offset, offset + length), relative to it. */
function clip(matches: Range[], offset: number, length: number): Range[] {
  const inside: Range[] = [];
  for (const [start, end] of matches) {
    const from = Math.max(0, start - offset);
    const to = Math.min(length, end - offset);
    if (from < to) inside.push([from, to]);
  }
  return inside;
}
function union(some: Range[], more: Range[]): Range[] {
  if (!more.length) return some;
  const merged: Range[] = [];
  for (const [start, end] of [...some, ...more].sort((a, b) => a[0] - b[0])) {
    const last = merged.at(-1);
    if (last && start <= last[1]) last[1] = Math.max(last[1], end);
    else merged.push([start, end]);
  }
  return merged;
}
function envReplacer(values: string[], budget?: EnvReplacementBudget) {
  function exhausted() {
    if (!budget || budget.remaining > 0) return false;
    budget.exhausted();
    return true;
  }
  function scan(text: string): Range[] | null {
    if (!values.length) return [];
    if (exhausted()) return null;
    if (!text.length) return [];
    // Both text and values come from bounded source bytes. Keep memory linear in text
    // length even when many values match at the same positions. Callers supply each spelling.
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
    const merged: Range[] = [];
    for (let start = 0; start < ends.length; start++) {
      if (!ends[start]) continue;
      const last = merged.at(-1);
      if (last && start <= last[1]) last[1] = Math.max(last[1], ends[start]!);
      else merged.push([start, ends[start]!]);
    }
    return merged;
  }
  // Backslash and slash have the same width. Merge both readings before marking
  // so a raw match cannot hide an overlapping match or shift its offsets.
  function intervals(text: string): Range[] | null {
    const raw = scan(text);
    if (!raw || !text.includes('\\')) return raw;
    const normalized = scan(text.replaceAll('\\', '/'));
    return normalized && union(raw, normalized);
  }
  return {
    replace(value: string) {
      const matches = intervals(value);
      return matches === null ? WITHHELD : redactPreview(value, matches);
    },
    find: intervals,
    /** `replace` of the value, and the same with the ranges of `also` replaced too. */
    widened(value: string, also: Range[]): [string, string] {
      const matches = intervals(value);
      if (matches === null) return [WITHHELD, WITHHELD];
      const shown = redactPreview(value, matches);
      return [shown, also.length ? redactPreview(value, union(matches, also)) : shown];
    },
    /** `intervals` of the text, searched only where a match can cross one of the ranges. */
    near(text: string, ranges: Range[]): Range[] | null {
      if (!values.length) return [];
      const reach = values.reduce((longest, value) => Math.max(longest, value.length), 0) - 1;
      const windows = union(
        [],
        ranges.map(([from, to]) => [Math.max(0, from - reach), Math.min(text.length, to + reach)]),
      );
      const found: Range[] = [];
      for (const [from, to] of windows) {
        const inside = intervals(text.slice(from, to));
        if (inside === null) return null;
        for (const [start, end] of inside) found.push([start + from, end + from]);
      }
      return found;
    },
    // Whether an env value touches text[from, to). A spent budget reads as yes.
    covers(text: string, from: number, to: number): boolean {
      for (const value of values) {
        if (exhausted()) return true;
        // Every match that touches the range lies in this window, so a long path is not searched.
        const window = text.slice(Math.max(0, from - value.length + 1), to + value.length - 1);
        if (budget) budget.remaining -= window.length;
        if (window.includes(value)) return true;
        // A backslash can split the host from the rest of the same env
        // value. Charge the second reading within the same bounded window.
        if (window.includes('\\')) {
          if (exhausted()) return true;
          if (budget) budget.remaining -= window.length;
          if (window.replaceAll('\\', '/').includes(value)) return true;
        }
      }
      return false;
    },
    // Preserve field boundaries even when a multiline value crosses command + args.
    parts(parts: string[], glued: Glued[][] = [], also: Range[][] = []): string[] {
      const matches = intervals(parts.join('\n'));
      if (matches === null) return parts.map(() => WITHHELD);
      let offset = 0;
      return parts.map((part, i) => {
        const inside = clip(matches, offset, part.length);
        offset += part.length + 1;
        const ranges = union(inside, also[i] ?? []);
        // Check the projected text too. A cut can join previously separate fragments.
        if (!glued[i]?.length) return redactPreview(part, ranges);
        if (hasCredential(part, ranges)) return WITHHELD;
        return mark(part, ranges, glued[i]);
      });
    },
  };
}
// Replay has lost the original value's length and digits. Test a visible
// continuation as a token even when only one character survived. Leave the
// assignment operator and scheme separator intact for the scanner.
function continuedMarkers(text: string): string {
  const token = 'a'.repeat(19) + '1';
  return text.replace(
    /([A-Za-z0-9._~%+/=-]?)\[env value\]([A-Za-z0-9._~%+/=-]?)/g,
    (whole, before: string, after: string, at: number) => {
      const delimiter =
        (before === '=' && /[\w-]/.test(text[at - 1] ?? '')) ||
        (before === '/' && text.slice(at - 2, at) === ':/');
      const prefix = delimiter ? before : '';
      // Keep bare markers so covered Composer values remain identifiable.
      return after || (before && !delimiter) ? prefix + token : whole;
    },
  );
}

// A covered password does not excuse a second match on the line, or even
// one visible character of the same password.
function credentialHits(text: string, matches: Range[]): Set<number> {
  const hits = scanCopies(text, matches);
  const continued = continuedMarkers(text);
  if (continued !== text) {
    for (const line of scanCopies(continued, [])) hits.add(line);
  }
  return hits;
}

function scanCopies(text: string, matches: Range[]): Set<number> {
  // A slash inside an env copy can look like the end of URL userinfo.
  // Read each copy as a single word too, preserving offsets and line breaks.
  // Keep a digit so the secret-looking value rules still see a short tail.
  // Stored rows carry only the marker, which needs the same treatment.
  const markers: Range[] = [];
  for (const match of text.matchAll(/\[env value\]/g))
    markers.push([match.index, match.index + match[0].length]);
  matches = union(matches, markers);
  let reading = '';
  let cursor = 0;
  for (const [from, to] of matches) {
    reading +=
      text.slice(cursor, from) +
      text.slice(from, to).replace(/[^\r\n]/g, (_, i: number) => (i % 2 ? '1' : 'e'));
    cursor = to;
  }
  reading += text.slice(cursor);
  const starts = [0];
  const ends = new Uint32Array(matches.length ? text.length : 0);
  if (matches.length) {
    for (const [from, to] of matches) ends.fill(to, from, to);
    for (const newline of text.matchAll(/\n/g)) starts.push(newline.index + 1);
  }
  const covered = (line: number, from: number, to: number) => {
    const start = starts[line - 1]!;
    return ends[start + from]! >= start + to;
  };
  const scan = (reading: string, original?: string) =>
    credentialRedactionLines(reading, matches.length ? covered : undefined, original);
  const hits = scan(text);
  for (const spelling of new Set([text, reading])) {
    if (spelling !== text) for (const line of scan(spelling)) hits.add(line);
    if (spelling.includes('\\')) {
      // A continuation is shell syntax. Turning it into a slash would
      // invent a literal Composer password before the covered argument.
      const normalized = spelling.replace(/\\/g, (slash, at: number) => {
        const standalone = /[ \t]/.test(spelling[at - 1] ?? '');
        const newline = spelling[at + 1] === '\n' || spelling.startsWith('\r\n', at + 1);
        return standalone && newline ? slash : '/';
      });
      if (normalized !== spelling) for (const line of scan(normalized, spelling)) hits.add(line);
    }
  }
  return hits;
}

function hasCredential(text: string, matches: Range[]): boolean {
  return credentialHits(text, matches).size > 0;
}

// An env prefix needs a following word. Supply one without borrowing a
// credential from args. A variable reference is also a placeholder when
// Composer reads this word as its password argument.
function commandPrefixHit(command: string, matches: Range[]): boolean {
  return hasCredential(command + ' $x', matches);
}

// A quoted credential can open in `command` and close in `args`. The joined
// reading then withholds the command's own lines, and the command must go too.
function commandJoinsCredential(command: string, execution: string, matches: Range[]): boolean {
  const lines = command.split('\n').length;
  for (const line of credentialHits(execution, matches)) if (line <= lines) return true;
  return false;
}

// Stored previews spell newlines as the six characters `\u000a`.
function unescapeNewlines(text: string): string {
  return text.replace(/\\u000a/g, '\n');
}

function redactPreview(text: string, matches: Range[] = []): string {
  if (text.includes('\0')) return CREDENTIAL_WITHHELD;
  const hits = credentialHits(text, matches);
  if (!hits.size) return mark(text, matches);
  // A multiline env copy can cross a withheld line. Clip it at the line
  // boundaries so that neither end leaks and line numbers stay aligned.
  let line = 0;
  let next = 0;
  return text.replace(/[^\n]*(?:\n|$)/g, (part, at: number) => {
    if (!part) return part;
    const ending = part.endsWith('\r\n') ? '\r\n' : part.endsWith('\n') ? '\n' : '';
    if (hits.has(++line)) return CREDENTIAL_WITHHELD + ending;
    while (next < matches.length && matches[next]![1] <= at) next++;
    let last = next;
    while (last < matches.length && matches[last]![0] < at + part.length) last++;
    const body = part.slice(0, part.length - ending.length);
    return mark(body, clip(matches.slice(next, last), at, body.length)) + ending;
  });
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
  return (value: string, redact = redactPreview): string => {
    // A stored preview has escaped physical lines. Restore their boundaries
    // for the scanner and escape them again below, preserving neighboring lines.
    if (replay && redact === redactPreview)
      value = value
        .replaceAll('\\u000a', '\n')
        .replaceAll('\\u000d', '\r')
        .replaceAll('\\u0009', '\t');
    const matches = replaceEnv.find(value);
    if (!matches || value === WITHHELD) return WITHHELD;
    // These are raw strings, so C0 characters still need escaping before truncation.
    let safe = escapeToolingDisplayText(redact(value, matches)).replace(
      /[\u0000-\u001f]/g,
      (c) => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0'),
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
// A query-style credential needs the scheme. An assignment can instead
// start at the beginning of the path, so check both contexts.
function sensitiveHookPath(origin: string, path: string, matches: Range[]): boolean {
  const offset = origin.length + 1;
  return (
    hasCredential(path, matches) ||
    hasCredential(
      origin + '/' + path,
      matches.map(([from, to]) => [offset + from, offset + to]),
    )
  );
}

// The credential scanner withholds a whole line. Only the path of a parsed hook
// should disappear when it contains a credential, including on stored-report replay.
function redactHookPath(preview: string): string {
  const origin = /^https?:\/\/[^/]+/.exec(preview)?.[0];
  if (!origin) return redactPreview(preview);
  if (hasCredential(origin, [])) return CREDENTIAL_WITHHELD;
  const path = preview.slice(origin.length);
  // Query-style credentials need the URL scheme to trigger the scanner. Stored
  // previews can already have display escapes for the controls HTTP parsing drops.
  const sensitive = (part: string) => sensitiveHookPath(origin, part.slice(1), []);
  const clean = path.replace(/[\t\n\r]|\\u000[9ad]/g, '').replaceAll('\\', '/');
  // A stored row has no env map to recheck a split value in a discarded segment.
  const ambiguous = /[\t\n\r]|\\u000[9ad]/.test(path) && /\/(?:\.|%2e){2}(?:\/|$)/i.test(clean);
  return ambiguous || sensitive(path) || (clean !== path && sensitive(clean))
    ? origin + '/[withheld]'
    : preview;
}

// HTTP parsing drops these characters before resolving dot segments. Both readings
// need the original offsets to check which written characters a marker covers.
function hookOffsets(text: string): number[] {
  const offsets: number[] = [];
  for (let i = 0; i < text.length; i++) {
    if (!/[\t\n\r]/.test(text[i]!)) offsets.push(i);
  }
  return offsets;
}

// URL parsing can remove characters before or inside a match. Map its endpoints back
// to the written path before merging, and withhold the path if the spellings don't align.
function writtenHookRanges(path: string, shown: string, matches: Range[]): Range[] | null {
  if (!matches.length || path === shown) return matches;
  const offsets = hookOffsets(path);
  const clean = path.replace(/[\t\n\r]/g, '').replaceAll('\\', '/');
  // Keep the start of each surviving segment so that ".." removes its offsets too.
  const segments: number[] = [];
  const positions: number[] = [];
  let start = 0;
  for (const segment of clean.split('/')) {
    const dots = segment.replace(/%2e/gi, '.');
    if (dots === '..') positions.length = segments.pop() ?? 0;
    else if (dots !== '.') {
      segments.push(positions.length);
      const end = Math.min(start + segment.length + 1, clean.length);
      for (let i = start; i < end; i++) positions.push(i);
    }
    start += segment.length + 1;
  }
  // An encoded character can occupy several positions in the parsed URL. A match
  // touching any of them must cover the whole character in the written path.
  const starts: number[] = [];
  const ends: number[] = [];
  for (let i = 0; i < positions.length;) {
    const at = positions[i]!;
    const char = String.fromCodePoint(clean.codePointAt(at)!).toWellFormed();
    const encoded = shown.startsWith(char, starts.length) ? char : encodeURIComponent(char);
    if (!shown.startsWith(encoded, starts.length)) return null;
    for (let j = 0; j < encoded.length; j++) {
      starts.push(offsets[at]!);
      ends.push(offsets[at + char.length - 1]! + 1);
    }
    i += char.length;
  }
  if (starts.length !== shown.length) return null;
  return matches.map(([from, to]) => [starts[from]!, ends[to - 1]!]);
}

// Keep HTTP hook paths so the owner can identify the receiver. Check the original spelling
// first because URL normalization can turn a split token into an ordinary-looking host.
function hookUrlPreview(
  value: string,
  env?: { raw: ReturnType<typeof envReplacer>; shown: ReturnType<typeof envReplacer> },
): string {
  // On replay the trusted suffix is display copy. Parsing it as a path would encode its spaces
  // and count a second truncation.
  const suffix = !env && value.endsWith(TRUNCATED) ? TRUNCATED : '';
  const text = suffix ? value.slice(0, -suffix.length) : value;
  if (hasAmbiguousGitUserinfo(text)) return WITHHELD;
  if (!env && text === CREDENTIAL_WITHHELD) return value;
  if (!env && (suffix || text.includes('[env value]'))) {
    // Stored paths are display text. Recheck the authority separately so the parser cannot
    // encode a marker's space. Older reports can also have a marker in the host itself.
    const parts = /^(https?:\/\/[^/\\?#]+)(\/[^?#]*)?/.exec(text);
    if (parts) {
      const [, authority = '', path = ''] = parts;
      if (authority.includes('[env value]') && BARE_ORIGIN.test(authority))
        return authority + path + suffix;
      const origin = endpointPreview(authority);
      if (origin !== WITHHELD) return origin + path + suffix;
    }
  }
  const url = URL.parse(text);
  if (!url || !['http:', 'https:'].includes(url.protocol)) return WITHHELD;
  if (!env) return redactGitUrl(url.href) + suffix;

  // The owner needs the destination even when the host itself is an env value. Only
  // mark the path, but search the whole spelling so a cut at ? or # cannot expose a prefix.
  const matches = env.raw.find(value);
  const hidden = url.origin + '/[withheld]';
  if (!matches) return hidden;
  const shown = redactGitUrl(url.href);
  const normalized = env.shown.find(shown);
  if (!normalized) return hidden;
  const offset = url.origin.length + 1;
  const shownPath = shown.slice(offset);
  const visible = clip(normalized, offset, shownPath.length);
  // Check the parsed spelling before a marker can break a credential into fragments.
  if ((matches.length || visible.length) && sensitiveHookPath(url.origin, shownPath, visible))
    return hidden;
  if (matches.length) {
    // HTTP parsing ignores tabs and newlines and accepts backslashes as separators.
    const start = /^[^:]*:[/\\\t\n\r]*[^/\\?#]*/.exec(value)![0].length;
    const cut = value.search(/[?#]/);
    // The parser strips trailing C0 controls and spaces only at the end of the URL.
    let end = cut < 0 ? value.length : cut;
    if (cut < 0) {
      while (end > start + 1 && value.charCodeAt(end - 1) <= 0x20) end--;
    }
    const path = value.slice(start + 1, end);
    const inside = clip(matches, start + 1, path.length);
    // Keep a marked path as written so a literal [env%20value] stays distinct from a marker.
    if (inside.length) {
      const mapped = writtenHookRanges(path, shownPath, visible);
      if (!mapped) return hidden;
      const marked = union(inside, mapped);
      // A split value can disappear from the parsed URL with a ".." segment but
      // still be visible as written. Check before dot removal, including matches
      // that cross the authority or query boundary, and keep only covered matches.
      if (/[\t\n\r]/.test(value)) {
        const clean = value.replace(/[\t\n\r]/g, '');
        const split = env.raw.find(clean);
        if (!split) return hidden;
        const offsets = hookOffsets(value);
        const written = split.map<Range>(([from, to]) => [offsets[from]!, offsets[to - 1]! + 1]);
        const extra = clip(written, start + 1, path.length);
        if (!isDeepStrictEqual(marked, union(marked, extra))) return hidden;
      }
      if (sensitiveHookPath(url.origin, path, marked)) return hidden;
      return url.origin + '/' + mark(path, marked);
    }
  }
  return visible.length ? url.origin + '/' + mark(shownPath, visible) : shown;
}

/** Match Gemini endpoint disclosure: HTTP(S) origin only, never URL suffixes. */
function endpointPreview(value: string): string {
  if (hasAmbiguousGitUserinfo(value)) return WITHHELD;
  try {
    const url = new URL(value);
    return ['http:', 'https:'].includes(url.protocol) && url.origin !== 'null'
      ? url.origin
      : WITHHELD;
  } catch {
    return WITHHELD;
  }
}
/** A host value as a URL origin shows it: IDNA-encoded and lowercased, without a default port. */
function hostForm(value: string): string {
  if (/[\s/\\?#@]/.test(value)) return WITHHELD;
  return endpointPreview(`http://${value.replace(/:(?:80|443)$/, '')}`).replace(/^http:\/\//, '');
}
/** The `url` field: the origin with env values replaced. The origin drops a default port and userinfo
 * and IDNA-encodes the host, so an env value written there is matched in the written text too. */
function urlPreview(
  value: string,
  env: ReturnType<typeof envReplacer>,
  written: ReturnType<typeof envReplacer>,
  hosts: ReturnType<typeof envReplacer>,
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
  // A value with a default port or a non-ASCII host also names the origin that omits or encodes it.
  // Only those forms are searched for besides: a second search for every value spends the budget.
  const also = hosts.find(origin);
  if (also === null) return WITHHELD;
  // `wide` is the origin with those forms marked too.
  const [found, wide] = env.widened(origin, also);
  let shown = found;
  const from = start.length + userinfo.length;
  if (shown !== WITHHELD && written.covers(text, from, from + host.length)) {
    const marked = written.replace(start + host);
    // The origin kept the value, so show the written text with it marked. When a host form marks part
    // of the origin too, the written host shows only if it reads the same as the marked origin's but
    // for a default port: a label count cannot tell which labels show (a `%2e` is a dot to the parser
    // only), so any other difference hides the whole host.
    if (shown === origin && marked !== start + host)
      shown =
        wide === origin ||
        marked.slice(start.length).replace(/:(?:80|443)$/, '') ===
          wide.slice(wide.indexOf('//') + 2)
          ? marked
          : hidden;
    // Else both must mark it, the same way but for a default port.
    else if (shown === origin || marked.replace(/:(?:80|443)$/, '') !== shown) shown = hidden;
    else shown = wide;
  } else if (shown !== WITHHELD) shown = wide;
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
// A host and port, where a replayed preview can hold `[env value]`, which does not parse. Such a host
// may end in a bare colon.
const MARKED_HOST = String.raw`(?:\[env value\]|\[(?:\[env value\]|[0-9a-f:.])+\]|[^/\\?#@:[\]\s])*(?::(?:\d+|\[env value\])|(?<=\[env value\][^/\\?#@:[\]\s]*):)?`;
// Already just scheme and authority.
const BARE_ORIGIN = new RegExp(String.raw`^https?:${SLASHES}${MARKED_HOST}$`, 'i');
// A `url` preview with env values marked: an http(s) origin, or a host without its `//`.
const MARKED_URL = new RegExp(String.raw`^(?:https?:[/\\]*)?${MARKED_HOST}$`);
const SHELL_SYNTAX = /[|;<>\x60]|&&|\$\(/;
// A single `&` sends what comes before it to the background; in a query a `name=` follows it.
const LONE_AMP = /&(?![\w.%~[\]-]*=)/;
const OPERATOR = /(\|[|&]?|&&|;|\$\()/;
const COMMAND =
  /^(?:(?:ba|da|z|k|c|a|tc|fi)?sh|pwsh|powershell|cmd|iex|python[23]?|perl|ruby|php|node|deno|bun|lua|awk|sed|tee|xargs|sudo|env|exec|eval|source|nc|ncat|socat|curl|wget|cat|id|base64|openssl|tar|unzip|gunzip|chmod|rm)[)'"]*$/i;
/** Splits a URL before a trailing chain into a known command. */
function chain(url: string): [rest: string, tail: string] {
  const parts = url.split(OPERATOR);
  let end = parts.length;
  while (end > 2 && COMMAND.test(parts[end - 1]!)) end -= 2;
  const rest = parts.slice(0, end).join('');
  let tail = parts.slice(end).join('');
  // Keep quotes that close around the URL, or `'url'|sh` reads as a quoted pipe.
  if (tail) tail = /(?<![)'"])[)'"]*$/.exec(rest)![0] + tail;
  return [rest, tail];
}
/** What a cut URL adds after itself. */
type Added = Pick<Glued, 'marker' | 'tail' | 'hides' | 'stays'>;
const NOTHING: Added = { marker: '', tail: '', hides: false, stays: false };
/** A withheld URL swallows shell syntax glued to it. Nothing tells a command there from the tail of a
 * password, so only a trailing chain into a known command shows, and other syntax is marked. */
function swallowed(url: string): Added {
  const [rest, tail] = chain(url);
  const syntax = SHELL_SYNTAX.test(rest);
  const marker = syntax || LONE_AMP.test(rest) ? ` ${WITHHELD}` : '';
  // A command an env value holds still shows here: the repository writes that block, and a value
  // must not take a command off the preview.
  return { marker, tail, hides: false, stays: !syntax };
}
/** The marker for a single `&` in what a cut removed, where it removed no other shell syntax. */
function ampersand(removed: string): Added {
  const marker = LONE_AMP.test(removed) ? ` ${WITHHELD}` : '';
  return { marker, tail: '', hides: false, stays: true };
}
/** Cuts each URL. What a cut one swallowed is glued on after env replacement. */
function originsOnly(value: string): Cut {
  const kept: Cut['kept'] = [];
  const glued: Glued[] = [];
  let copied = 0;
  let shift = 0;
  const text = value.replace(URL_LIKE, (url, offset: number) => {
    const [cut, keep, added] = cutUrl(url);
    kept.push([copied, offset, copied + shift]);
    let at = offset + shift;
    for (const [from, to] of keep) {
      kept.push([offset + from, offset + to, at]);
      at += to - from;
    }
    const from = offset + url.length - added.tail.length;
    if (added.marker || added.tail) glued.push({ at: offset + shift + cut.length, from, ...added });
    copied = offset + url.length;
    shift += cut.length - url.length;
    return cut;
  });
  kept.push([copied, value.length, copied + shift]);
  return { text, kept, glued };
}
/** One URL as shown, the ranges of it that the shown text starts with, and what to glue after it. */
function cutUrl(url: string): [cut: string, keep: Range[], added: Added] {
  if (BARE_ORIGIN.test(url)) return [url, [[0, url.length]], NOTHING];
  // The mailto pattern stops at shell syntax, so it swallows only a single `&`.
  if (/^mailto:/i.test(url)) return [WITHHELD, [], ampersand(url)];
  const scheme = SCHEME.exec(url)?.[0];
  if (scheme && endpointPreview(url) === WITHHELD) return [WITHHELD, [], swallowed(url)];
  const start = (scheme ?? RELATIVE.exec(url)?.[0] ?? '').length;
  const authority = url.slice(start).split(/[/\\?#]/, 1)[0]!;
  // Cut the written text, not `URL.origin`: that lowercases the host and env replacement would miss it.
  const at = authority.lastIndexOf('@') + 1;
  const origin = url.slice(0, start) + authority.slice(at);
  const keep: Range[] = [
    [0, start],
    [start + at, start + authority.length],
  ];
  const rest = url.slice(start + authority.length);
  const removed = authority.slice(0, at) + rest;
  // `\S*` also takes shell syntax glued to a URL. Mark such a cut, or a pipe into a shell goes unseen.
  // The space keeps a replay on the origin.
  if (SHELL_SYNTAX.test(removed))
    return [`${origin} ${WITHHELD}`, keep, { ...NOTHING, tail: chain(rest)[1], hides: true }];
  return [origin, keep, ampersand(removed)];
}
/** A cut that runs through an env value leaves part of it, which no longer matches. Returns those
 * parts as ranges of each cut text, and replaces values in the chains that ask for it. Null: no budget. */
function leftovers(
  fields: string[],
  cuts: Cut[],
  env: ReturnType<typeof envReplacer>,
): Range[][] | null {
  // A value is split only where a cut keeps text on one side of a point, or in a glued chain.
  const points: Range[] = [];
  let offset = 0;
  fields.forEach((field, i) => {
    const { text, kept, glued } = cuts[i]!;
    if (text !== field) {
      for (const [from, to] of kept)
        points.push([offset + from, offset + from], [offset + to, offset + to]);
      for (const { from, tail, hides } of glued)
        if (hides) points.push([offset + from, offset + from + tail.length]);
    }
    offset += field.length + 1;
  });
  const matches = env.near(fields.join('\n'), points);
  if (matches === null) return null;
  offset = 0;
  return fields.map((field, i) => {
    const inside = clip(matches, offset, field.length);
    offset += field.length + 1;
    const { kept, glued } = cuts[i]!;
    // The matches, the glued chains and the kept ranges all run in the order of the field.
    let k = 0;
    for (const added of glued) {
      if (!added.hides) continue;
      while (k < inside.length && inside[k]![1] <= added.from) k++;
      let end = k;
      while (end < inside.length && inside[end]![0] < added.from + added.tail.length) end++;
      added.tail = mark(added.tail, clip(inside.slice(k, end), added.from, added.tail.length));
    }
    const left: Range[] = [];
    k = 0;
    for (const [start, end] of inside) {
      while (k < kept.length && kept[k]![1] <= start) k++;
      for (let j = k; j < kept.length && kept[j]![0] < end; j++) {
        const [from, to, at] = kept[j]!;
        let a = Math.max(start, from);
        let b = Math.min(end, to);
        // Blanks stay, or the marker reads as part of the URL before it.
        while (a < b && /\s/.test(field[a]!)) a++;
        while (b > a && /\s/.test(field[b - 1]!)) b--;
        if (a < b) left.push([at + a - from, at + b - from]);
      }
    }
    return left;
  });
}
/** Cuts the URLs in each field, then replaces env values, also where a cut left part of one. */
function shownCut(
  fields: string[],
  env: ReturnType<typeof envReplacer>,
  raw: ReturnType<typeof envReplacer>,
): string[] {
  const cuts = fields.map((field) => originsOnly(field));
  const left = leftovers(fields, cuts, raw);
  if (left === null) return fields.map(() => WITHHELD);
  return env.parts(
    cuts.map((cut) => cut.text),
    cuts.map((cut) => cut.glued),
    left,
  );
}
/** `originsOnly` with what the cut URLs swallowed, where no env value is replaced. */
function shownUrls(value: string): string {
  const { text, glued } = originsOnly(value);
  return mark(text, [], glued);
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
  return buildReport(inputs, mirror, limitsWith(overrides), unread);
}

function buildReport(
  inputs: ToolingInput[],
  mirror: unknown,
  limits: Limits,
  unread: AgentConfigReport['notes'],
  paths = pathInventory(limits.maxFiles),
): AgentConfigReport {
  const report = emptyReport();
  const envBudget: EnvReplacementBudget = {
    remaining: limits.maxEnvReplacementWork,
    exhausted: () => note(report, 'env-replacement-budget'),
  };
  // The url field also reads the text its origin drops and searches for other forms of a host, and a
  // URL cut reads the field as written. Each has its own budget, so none starves the rest.
  const urlBudget: EnvReplacementBudget = {
    remaining: limits.maxEnvReplacementWork,
    exhausted: envBudget.exhausted,
  };
  const hostBudget: EnvReplacementBudget = {
    remaining: limits.maxEnvReplacementWork,
    exhausted: envBudget.exhausted,
  };
  const rawBudget: EnvReplacementBudget = {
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
    raw: Record<string, unknown>;
  }> = [];
  const cliValues = {
    claude: new Set<string>(),
    cursor: new Set<string>(),
    gemini: new Set<string>(),
    grok: new Set<string>(),
  };
  // A vendored plugin must not displace rules files.
  let capturedFiles = 0;
  const plugins = new Set<string>();
  for (const input of inputs) {
    const kind = candidate(input.path);
    if (!kind) continue;
    if (pathOnly(kind)) {
      // A buffer at the plugin path identifies a loose file in the in-memory inventory.
      const prefix = pluginPath(input.path);
      const plugin = prefix === input.path && input.bytes !== null ? undefined : prefix;
      if (plugin && plugins.has(plugin)) continue;
      if (plugin) plugins.add(plugin);
      paths.add(input.path, kind, plugin);
      continue;
    }
    if (capturedFiles >= limits.maxFiles) {
      report.omittedFiles++;
      continue;
    }
    capturedFiles++;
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
    const values = cliValues[cliOf(input.path, kind)];
    for (const value of envValues(raw)) values.add(value);
    sources.push({ input, kind, raw });
  }
  // Root rules can sort after the last captured settings file. Reserve both slots
  // before making previews, but keep even displaced settings' env values for redaction.
  const reserved = Math.min(paths.rootRules(), limits.maxFiles, limits.maxEntries);
  const configFiles = limits.maxFiles - reserved;
  const configEntries = limits.maxEntries - reserved;
  const retainedSources = sources.slice(0, configFiles);
  report.files = retainedSources.length;
  report.omittedFiles += sources.length - retainedSources.length;
  const retainedNotes: AgentConfigReport['notes'] = [];
  for (const failure of [...skipped, ...unread]) {
    // An inventory-wide failure has no source and consumes no file slot.
    if (failure.source) {
      if (report.files >= configFiles) {
        report.omittedFiles++;
        continue;
      }
      report.files++;
    }
    retainedNotes.push(failure);
  }
  if (report.omittedFiles) report.partial = true;
  // Grok also reads Claude settings and compatible MCP sources. Keep the union one-way.
  for (const values of [cliValues.claude, cliValues.cursor])
    for (const value of values) cliValues.grok.add(value);
  // A path belongs to no CLI, so it loses the env values of all of them.
  const allValues = new Set(Object.values(cliValues).flatMap((set) => [...set]));
  const pathSafe = sanitizer(report, limits, [...allValues], false, envBudget);
  // Env forms are derived once per CLI: every source of a CLI shares them, and deriving them again
  // for each source of a repository with many values and sources blocks the worker for seconds.
  const envForms = new Map<
    string,
    { values: string[]; execution: string[]; url: string[]; hosts: string[] }
  >();
  const envFormsOf = (cli: keyof typeof cliValues) => {
    const known = envForms.get(cli);
    if (known) return known;
    const values = [...cliValues[cli]];
    // MCP command/args are URL-cut before env replacement, so an env URL repeated there arrives
    // cut. Match that form too, or its host shows.
    const cuts = values
      .map((value) => originsOnly(value).text)
      .filter((cut, i) => cut !== values[i] && cut !== WITHHELD && cut.length >= 8);
    // The url field shows an origin with a lowercased host, so match env values in those forms too.
    const urlForms = values
      .flatMap((v) => [v.toLowerCase(), endpointPreview(v)])
      .filter((form) => form !== WITHHELD && form.length >= 8);
    const url = new Set([...values, ...urlForms]);
    // Each value's host as an origin writes it, where that differs from the forms above. The value
    // already passed the length cutoff, so its host is kept however short dropping the port leaves it.
    const hosts = [...new Set(values.map(hostForm))].filter(
      (form) => form !== WITHHELD && form !== '' && !url.has(form),
    );
    const forms = { values, execution: [...values, ...cuts], url: [...url], hosts };
    envForms.set(cli, forms);
    return forms;
  };
  for (const { input, kind, raw } of retainedSources) {
    const forms = envFormsOf(cliOf(input.path, kind));
    const sanitize = sanitizer(report, limits, forms.values, false, envBudget);
    const replaceEnv = envReplacer(forms.values, envBudget);
    const replaceExecution = envReplacer(forms.execution, envBudget);
    const replaceRaw = envReplacer(forms.values, rawBudget);
    const replaceUrl = envReplacer(forms.url, envBudget);
    const replaceWritten = envReplacer(forms.url, urlBudget);
    const replaceHosts = envReplacer(forms.hosts, hostBudget);
    const source = pathSafe(input.path);
    // An entry the cap drops spends no replacement work and counts no truncation.
    const full = () => report.entries.length >= configEntries;
    const safe = (value: string) => (full() ? '' : sanitize(value));
    const add = (entryKind: Kind, detail: Record<string, string | number>) => {
      if (full()) {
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
    if (kind === 'claude' || kind === 'gemini' || kind === 'grok') {
      // Reuse PR3 validation, but not its deliberately narrowed launch projection as inventory.
      // Only this settings buffer is passed to Gemini: dotenv is outside this report's scope.
      try {
        if (kind === 'claude') validateClaudeSettingsForReport([input], { depth: limits.depth });
        else if (kind === 'gemini') projectGeminiSettings([input], {}, { depth: limits.depth });
        else
          parseGrokHooks([input], {
            depth: limits.depth,
            fileBytes: limits.fileBytes,
            totalBytes: limits.totalBytes,
          });
      } catch {
        unsupported();
      }
      if (kind !== 'grok') env(raw.env, { scope: 'settings' });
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
                // Grok files contribute command hooks only, even when a sibling is unsupported.
                if (kind === 'grok' && hook.type !== 'command') return;
                if (kind === 'claude' && hook.type === 'http' && typeof hook.url === 'string') {
                  add('hooks', {
                    event: safeEvent,
                    matcher,
                    group: groupIndex,
                    index,
                    type: 'http',
                    url: full()
                      ? ''
                      : fallbackSafe(
                          hookUrlPreview(hook.url, { raw: replaceRaw, shown: replaceEnv }),
                          redactHookPath,
                        ),
                  });
                } else if (typeof hook.command === 'string') {
                  const detail: Record<string, string | number> = {
                    event: safeEvent,
                    matcher,
                    group: groupIndex,
                    index,
                    command: safe(hook.command),
                  };
                  if (
                    kind === 'grok' &&
                    typeof hook.timeout === 'number' &&
                    Number.isSafeInteger(hook.timeout) &&
                    hook.timeout > 0
                  )
                    detail.timeout = hook.timeout;
                  add(kind === 'grok' ? 'grok' : 'hooks', detail);
                } else if (hook.type === 'prompt' || hook.type === 'agent')
                  add('hooks', { event: safeEvent, matcher, type: hook.type });
                else unsupported();
                if (kind !== 'grok')
                  env(hook.env, { scope: 'hook', event: safeEvent, group: groupIndex, index });
              });
            });
          }
      }
      if (kind === 'grok') continue;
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
            const command = String(detail.command ?? '');
            const execution = [command, ...args].join('\n');
            // Also as one argv line, so a flag and its value in separate args are read as a pair.
            const argv = [command, ...args].join(' ');
            const lines = replaceEnv.find(execution);
            const words = replaceEnv.find(argv);
            if (!lines || !words) {
              if (detail.command !== undefined) detail.command = WITHHELD;
              detail.args = WITHHELD;
            } else {
              const commandRanges = clip(lines, 0, command.length);
              const commandHit =
                hasCredential(command, commandRanges) ||
                (args.length > 0 && commandPrefixHit(command, commandRanges)) ||
                commandJoinsCredential(command, execution, lines);
              const sensitive = hasCredential(execution, lines) || hasCredential(argv, words);
              // Cut the fields together even if args will be withheld. An env copy
              // can straddle the join and leave a prefix in the command.
              const [program, argumentsPreview] = shownCut(
                [command, args.join('\n')],
                replaceExecution,
                replaceRaw,
              );
              if (detail.command !== undefined) detail.command = commandHit ? WITHHELD : program!;
              detail.args = sensitive ? WITHHELD : argumentsPreview!;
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
                  : urlPreview(String(definition.url), replaceUrl, replaceWritten, replaceHosts);
              else if (field !== 'args' && !cut)
                shown = full() ? '' : shownCut([shown], replaceExecution, replaceRaw)[0]!;
              detail[field] = (cut ? fallbackSafe : safe)(shown);
            }
          add('mcp', detail);
          env(definition.env, { scope: 'mcp', name: detail.name! });
        }
    }
  }
  paths.append(report, limits, pathSafe);
  for (const { source, reason } of retainedNotes) note(report, reason, source && pathSafe(source));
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
  // Hold paths apart until the full inventory tells us how many root rules to reserve.
  const paths = pathInventory(limits.maxFiles);
  let lastPlugin: string | undefined;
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
      let plugin = pluginPath(path);
      if (external || plugin === path) {
        try {
          // Git lists submodules and symlinks without descendants. Only a regular file
          // belongs with the other path-only entries instead of the plugin directories.
          const entry = await lstatNoFollow(repoPath, path, { strict: external });
          if (external && entry === null) continue;
          if (plugin === path && entry?.kind === 'file') plugin = undefined;
        } catch {
          if (!failures.some((f) => f.source === ''))
            failures.push({ source: '', reason: 'unreadable' });
          continue;
        }
      }
      if (pathOnly(kind)) {
        // Git emits each directory's files together. Remember even an omitted plugin only once.
        if (plugin && plugin === lastPlugin) continue;
        lastPlugin = plugin;
        paths.add(path, kind, plugin);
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
  const report = buildReport(inputs, mirror, limits, failures, paths);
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
  for (const key of ['named', 'cursor', 'plugins'] as const) {
    const count = report.omittedPaths?.[key];
    if (Number.isSafeInteger(count) && count > 0) out.omittedPaths[key] = count;
  }
  // Older reports combined both counts. With no entry omissions, every
  // missing plugin directory necessarily fell outside the file cap.
  const dirs = report.omittedDirectories;
  if (dirs !== undefined) {
    if (Number.isSafeInteger(dirs) && dirs >= 0) out.omittedDirectories = dirs;
  } else if (out.omittedPaths.plugins && out.omittedFiles) {
    if (out.omittedEntries) delete out.omittedDirectories;
    else {
      out.omittedDirectories = Math.min(out.omittedPaths.plugins, out.omittedFiles);
      out.omittedFiles -= out.omittedDirectories;
    }
  }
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
          if (entry.kind === 'grok') {
            if (['group', 'index', 'timeout'].includes(key)) {
              if (
                typeof value === 'number' &&
                Number.isSafeInteger(value) &&
                value >= (key === 'timeout' ? 1 : 0)
              )
                fields[key] = value;
              else note(out, 'unsupported-shape');
            } else if (['event', 'matcher', 'command'].includes(key) && typeof value === 'string')
              fields[key] = safe(value);
            continue;
          }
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
            let shown = value;
            if (key === 'url') {
              if (entry.kind === 'hooks' && parsed.type === 'http') {
                fields[key] = safe(hookUrlPreview(value), redactHookPath);
                continue;
              }
              if (!marked) shown = endpointPreview(value);
            }
            if (
              entry.kind === 'mcp' &&
              key === 'command' &&
              typeof parsed.args === 'string' &&
              parsed.args &&
              (commandPrefixHit(value, []) ||
                commandJoinsCredential(
                  unescapeNewlines(value),
                  unescapeNewlines(value) + '\n' + unescapeNewlines(parsed.args),
                  [],
                ))
            ) {
              fields[key] = WITHHELD;
              continue;
            }
            // Older rows can still hold a flag and its marked value in
            // separate arguments. Rebuild the argv reading before cutting URLs.
            if (entry.kind === 'mcp' && key === 'args') {
              const command = typeof parsed.command === 'string' ? parsed.command : '';
              const argv = (command + ' ' + value).replace(/\\u(?:000[9a-d]|202[89])|\s/g, ' ');
              if (hasCredential(argv, [])) {
                fields[key] = WITHHELD;
                continue;
              }
            }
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
  'inventory-limited': 'Tracked-file inventory was limited; further omissions are unknown.',
  'env-replacement-budget':
    'Environment-value replacement work limit reached; unfinished previews from sources of a CLI with captured env values, and unfinished paths, are withheld.',
};
function omissionSummary(report: AgentConfigReport): string {
  const {
    omittedFiles: files,
    omittedDirectories: dirs,
    omittedEntries: entries,
    truncatedPreviews: previews,
  } = report;
  const sources =
    dirs === undefined
      ? `${files} ${files === 1 ? 'path' : 'paths'}`
      : [
          files || !dirs ? `${files} ${files === 1 ? 'file' : 'files'}` : '',
          dirs ? `${dirs} ${dirs === 1 ? 'directory' : 'directories'}` : '',
        ]
          .filter(Boolean)
          .join(' and ');
  return `${sources} omitted. ${entries} ${entries === 1 ? 'entry' : 'entries'} omitted. ${previews} ${previews === 1 ? 'preview' : 'previews'} truncated.`;
}

export function agentConfigReportForm(detected: AgentConfigReport): FormSchema | null {
  const report = sanitizeAgentConfigReport(detected);
  if (!report.entries.length && !report.partial) return null;
  const titles: Record<Kind, string> = {
    hooks: 'Hooks by event',
    grok: 'Grok command hooks',
    env: 'Environment key names',
    permissions: 'Permission allows',
    mcp: 'MCP declarations outside the imported hold',
    rules: 'Rules files present',
    notParsed: 'Present, not parsed',
  };
  return {
    title: 'Agent configuration report',
    description:
      'This read-only report authorises nothing. Onboarding continues with or without acknowledgment. Tracked working-tree files only; previews may be redacted. Grok compatibility sources include the Claude settings and MCP files listed in their own sections. Redaction is not a guarantee of secret-free source. Rules prose and transitive scripts are not interpreted. Re-onboarding can include files previously generated by Haive.',
    infoSections: [
      ...KINDS.flatMap((kind) => {
        const entries = report.entries.filter((e) => e.kind === kind);
        return entries.length
          ? [
              {
                title: titles[kind],
                preview: `${entries.length} ${entries.length === 1 ? 'entry' : 'entries'}`,
                body: pathOnly(kind)
                  ? toolingCode(entries.map((e) => e.source).join('\n'))
                  : entries.map((e) => toolingCode(`${e.source}\n${e.detail}`)).join('\n\n'),
              },
            ]
          : [];
      }),
      ...(report.partial
        ? [
            {
              title: 'Partial coverage',
              body: [
                omissionSummary(report),
                ...(report.omittedPaths.cursor
                  ? [
                      `Files omitted from root or nested .cursor/rules/ directories: ${report.omittedPaths.cursor}.`,
                    ]
                  : []),
                ...(report.omittedPaths.plugins
                  ? [
                      `Plugin directories omitted from root or nested .grok/plugins/ directories: ${report.omittedPaths.plugins}.`,
                    ]
                  : []),
                ...(report.omittedPaths.named
                  ? [
                      `${report.omittedPaths.named} other rules or configuration ${report.omittedPaths.named === 1 ? 'path' : 'paths'} omitted.`,
                    ]
                  : []),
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

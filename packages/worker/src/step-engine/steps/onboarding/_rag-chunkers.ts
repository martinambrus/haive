import { createHash } from 'node:crypto';
import path from 'node:path';
import { LEARNINGS_DIR } from '@haive/shared/knowledge-paths';
import { learningContent } from '@haive/shared/learning-provenance';

/* ------------------------------------------------------------------ */
/* Types                                                               */
/* ------------------------------------------------------------------ */

export interface RagSection {
  sectionId: string;
  content: string;
  /** Structural ancestry, outermost first: ['Deployment','DDEV','Ports'] for a
   *  markdown H3, ['class Foo','function bar'] for a PHP method. Empty for gap
   *  sections. Callers turn it into the chunk context header. */
  breadcrumb: string[];
}

export interface RagChunk {
  sectionId: string;
  chunkIndex: number;
  content: string;
  chunkHash: string;
}

/** A matched syntactic construct, as offsets into the file. Extractors return
 *  offsets rather than pre-sliced text so `assembleSections` can also see the
 *  spans BETWEEN matches and index those instead of discarding them. */
interface SectionRange {
  sectionId: string;
  start: number;
  /** Where the comment run directly above the construct starts, taken into the section when it is free. */
  commentStart?: number;
  end: number;
  breadcrumb: string[];
}

/* ------------------------------------------------------------------ */
/* Code extension map                                                  */
/* ------------------------------------------------------------------ */

export const CODE_EXTENSIONS: Record<string, string> = {
  '.php': 'php',
  '.inc': 'php',
  '.module': 'php',
  '.install': 'php',
  '.theme': 'php',
  '.profile': 'php',
  '.js': 'javascript',
  '.mjs': 'javascript',
  '.cjs': 'javascript',
  '.ts': 'typescript',
  '.tsx': 'tsx',
  '.jsx': 'javascript',
  '.vue': 'javascript',
  '.svelte': 'javascript',
  '.py': 'python',
  '.pyi': 'python',
  '.go': 'go',
  '.rs': 'rust',
  '.rb': 'ruby',
  '.java': 'java',
};

/** .ts permits angle assertions; JSX is read only in the JS/JSX and TSX formats.
 *  Vue/Svelte keep their established script reader. */
const JSX_EXTENSIONS = new Set(['.js', '.mjs', '.cjs', '.jsx', '.tsx']);

/** Minified / generated bundle files. These are machine-generated, single-line,
 *  and semantically useless to embed — they pollute the RAG index with false
 *  hits and waste embedding budget. Skipped at collection time even when their
 *  extension is in CODE_EXTENSIONS. */
const MINIFIED_RE = /(\.min\.(js|mjs|css)|\.bundle\.(js|css)|[.-]min\.(js|css))$/i;

export function isMinifiedPath(rel: string): boolean {
  return MINIFIED_RE.test(rel);
}

/* ------------------------------------------------------------------ */
/* Budgets                                                             */
/* ------------------------------------------------------------------ */

/** Files bigger than this are skipped whole rather than indexed in part. Real
 *  hand-written source never reaches it; past this size the cost is embedding
 *  time, not retrieval value. Callers log the skip — never drop a file quietly.
 *  Applies outside the repository's own code and KB, see `fileBudget`. */
export const MAX_FILE_BYTES = 512_000;

/** The size limit for a repository's own code and KB: a backstop against a generated file. */
export const MAX_OWN_FILE_BYTES = 2_000_000;

/** Per-file chunk budget (~160 KB of covered text at DEFAULT_MAX_SIZE). This is
 *  the real constraint the old 3000/5000-char slices were groping at: peak
 *  memory is bounded by the file itself either way, but every extra chunk is
 *  another embedding call. Over-budget files keep the first N chunks and report
 *  the remainder so the loss is logged rather than silent. Applies outside the
 *  repository's own code and KB, see `fileBudget`. */
export const MAX_CHUNKS_PER_FILE = 80;

/** True when `relPath` is the own entry (a directory, with or without a trailing slash, or a
 *  single file) or lives under it. */
export function isOwnPath(relPath: string, entry: string): boolean {
  const base = entry.replace(/\/+$/, '');
  return relPath === base || relPath.startsWith(`${base}/`);
}

export function fileBudget(
  relPath: string,
  kind: 'kb' | 'code',
  ownPaths: readonly string[],
): { maxBytes: number; maxChunks: number } {
  const own = kind === 'kb' || ownPaths.some((entry) => isOwnPath(relPath, entry));
  return own
    ? { maxBytes: MAX_OWN_FILE_BYTES, maxChunks: Infinity }
    : { maxBytes: MAX_FILE_BYTES, maxChunks: MAX_CHUNKS_PER_FILE };
}

/** A span between sections is a section of its own when its trimmed length reaches this; a
 *  shorter span that is not blank joins a neighbouring section, see `assembleSections`. */
const MIN_GAP_CHARS = 120;

/** The lines a span starts with that hold nothing but closing brackets, semicolons or commas. */
const CLOSING_LINES = /^(?:[ \t]*(?:[)\]};,]+[ \t]*)?(?:\r\n|[\r\n\u2028\u2029]))*/;

/* ------------------------------------------------------------------ */
/* Hashing / slugify                                                   */
/* ------------------------------------------------------------------ */

export function computeChunkHash(content: string): string {
  return createHash('sha256').update(content, 'utf8').digest('hex');
}

export function slugifyHeading(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48);
}

/** Section ids are encoded into stale-reconcile keys as `${sectionId}:${chunkIndex}`
 *  and parsed back on the FIRST colon (steps/workflow/_rag-index.ts), so an id
 *  containing ':' would split at the wrong place and orphan the row. Normalise
 *  here rather than relying on every extractor to remember. */
function safeSectionId(id: string): string {
  return clipName(id.replace(/:/g, '-'), MAX_SECTION_ID_CHARS);
}

/** Make section ids unique within one file. Extractors name a section after its
 *  construct (`function-_Replace`, a heading slug), which is NOT unique: a file
 *  declaring the same name twice, or repeating a heading, produced two sections
 *  sharing one `(section_id, chunk_index)` row key.
 *
 *  That key is the RAG dedup key, so the collision was silently destructive:
 *  the unique index kept whichever chunk landed last, the sibling's row never
 *  existed, and the next sync compared the sibling's hash against the survivor's
 *  and re-embedded it. Every run, forever. MEASURED on one repo: 25 such keys,
 *  3 of them re-embedding on a sync whose other 3091 chunks were correctly
 *  skipped.
 *
 *  The nth repeat becomes `${id}~${n}`. '~' is used because no extractor and no
 *  slug can emit it, so a suffixed id can never collide with a real one that
 *  happens to end in a digit — and it is not ':' , which safeSectionId reserves
 *  as the stale-key separator. */
function uniqueSectionIds(sections: RagSection[]): RagSection[] {
  const seen = new Map<string, number>();
  return sections.map((section) => {
    const n = (seen.get(section.sectionId) ?? 0) + 1;
    seen.set(section.sectionId, n);
    return n === 1 ? section : { ...section, sectionId: `${section.sectionId}~${n}` };
  });
}

/* ------------------------------------------------------------------ */
/* Markdown section extraction                                         */
/* ------------------------------------------------------------------ */

/** A name or heading title past this is cut: every chunk of its section repeats it, in its header
 *  and its id, so one long name turned a 120 KB file into 100 MB of chunks. MEASURED: README
 *  headings with badge links reach 627 characters. */
const MAX_NAME_CHARS = 4000;

/** A section id is part of the RAG table's unique index, whose rows end at 2,704 bytes: a longer id is
 *  cut. MEASURED: an incompressible id of 3,000 characters fails its insert; the longest id over
 *  204,424 real sections is 130. */
const MAX_SECTION_ID_CHARS = 500;

/** `name` cut to `max` characters, never between the halves of a surrogate pair. */
function clipName(name: string, max = MAX_NAME_CHARS): string {
  if (name.length <= max) return name;
  const split = /[\uD800-\uDBFF]/.test(name[max - 1]!);
  return name.slice(0, split ? max - 1 : max);
}

/** A heading line of level 1 to 3: the marks, a space, then a title with no U+2028 or U+2029. Read
 *  by hand, as a pattern for it backtracks over every split of a long space run before one. */
function headingOf(line: string): { level: number; title: string } | null {
  const level = /^#{1,3}/.exec(line)?.[0].length ?? 0;
  const rest = line.slice(level);
  const space = rest.length - rest.trimStart().length;
  const separator = Math.max(rest.lastIndexOf('\u2028'), rest.lastIndexOf('\u2029'));
  // The title starts after the separators, within the space run, and keeps at least one character.
  if (level === 0 || Math.max(1, separator + 1) > Math.min(space, rest.length - 1)) return null;
  return { level, title: clipName(rest.trim()) };
}

/** True when a block of markdown holds nothing but its own heading — an H1 whose
 *  first child is an H2, or a heading at EOF.
 *
 *  Such a section chunks into pure title text, which is the worst possible shape
 *  for this index: it embeds sharply, so on the title-shaped query the global KB
 *  digest instructs agents to make ("call `rag_search` with a title to read the
 *  entry behind it") it OUTRANKS the entry's own body chunks and then spends the
 *  entry's single merge slot on zero information. MEASURED before this guard:
 *  37 of 370 global KB chunks were these, and one beat its own body at
 *  dense=0.903 on a query naming that entry's own subject matter.
 *
 *  Nothing is lost by dropping it — every child section already carries the
 *  parent heading in its breadcrumb, and therefore in its chunk context header. */
export function isHeadingOnlyMarkdown(text: string): boolean {
  const lines = text.split(/\r\n|[\r\n]/).filter((l) => l.trim().length > 0);
  return lines.length === 1 && headingOf(lines[0]!.trim()) !== null;
}

/** Chunk-level counterpart: a STORED chunk carries the `[context header]` line
 *  `chunkSection` prepends, so strip that before applying the section-level
 *  rule. Conservative by construction — content whose first line is not a
 *  bracketed header keeps that line, so it reads as two lines and is never
 *  reported as heading-only. */
export function isHeadingOnlyChunk(content: string): boolean {
  const body = /^\[[^\n]*\]\n/.test(content) ? content.slice(content.indexOf('\n') + 1) : content;
  return isHeadingOnlyMarkdown(body);
}

export function extractMarkdownSections(content: string, filePath: string): RagSection[] {
  // Strip before extracting headings, hashing chunks or embedding, in both ingestion paths.
  if (filePath.startsWith(`${LEARNINGS_DIR}/`)) content = learningContent(content);
  const { lines, offsets } = sourceLines(content);
  const sections: RagSection[] = [];
  // Heading-only sections are dropped, but held aside: a document that is
  // NOTHING but headings would otherwise index to zero chunks and become
  // unretrievable, which is worse than one weak chunk.
  const headingOnly: RagSection[] = [];
  // Heading text per level (1-3). A heading clears every deeper level, so an H3
  // under a fresh H2 never inherits the previous H2's ancestry.
  const stack: Array<string | undefined> = [undefined, undefined, undefined];
  let currentId = 'intro';
  let currentBreadcrumb: string[] = [];
  let currentStart = 0;

  const flush = (end: number): void => {
    const text = content.slice(currentStart, end).trim();
    if (!text) return;
    const section = { sectionId: currentId, content: text, breadcrumb: currentBreadcrumb };
    if (isHeadingOnlyMarkdown(text)) headingOnly.push(section);
    else sections.push(section);
  };

  for (const [index, line] of lines.entries()) {
    const heading = headingOf(line);
    if (heading) {
      flush(offsets[index]!);
      const { level, title } = heading;
      stack[level - 1] = title;
      for (let deeper = level; deeper < stack.length; deeper += 1) stack[deeper] = undefined;
      currentId = safeSectionId(slugifyHeading(title));
      currentBreadcrumb = stack.slice(0, level).filter((s): s is string => !!s);
      currentStart = offsets[index]!;
    }
  }

  flush(content.length);

  return uniqueSectionIds(sections.length > 0 ? sections : headingOnly);
}

/* ------------------------------------------------------------------ */
/* Comment and string masking                                          */
/* ------------------------------------------------------------------ */

type Span = [from: number, to: number];

/** A short `<?` needs no space after it; `<?xml` stays markup, as most installs turn short tags off. */
const PHP_OPEN_TAG = /<\?(?:php(?=\s|$)|=|(?!xml\b))/gi;
/** PHP reads any byte from 0x80 up as a label character, so every non-ASCII code unit is one. */
const PHP_LABEL = String.raw`[A-Za-z_\u0080-\uFFFF][\w\u0080-\uFFFF]*`;
const PHP_LABEL_CHAR = /[\w\u0080-\uFFFF]/;
const PHP_HEREDOC = new RegExp(
  String.raw`<<<[ \t]*(?:'(${PHP_LABEL})'|"(${PHP_LABEL})"|(${PHP_LABEL}))(?:\r\n?|\n)`,
  'y',
);
const REGEX_AFTER_WORD = /^(?:return|typeof|instanceof|in|new|delete|void|throw|case|do|else)$/;
/** Keywords only in their own syntax: an identifier anywhere else, so a slash after one divides. */
const CONTEXTUAL_WORDS = new Set(['of', 'yield', 'await']);
const BARE_NAME = /^[$_\p{ID_Start}][$\u200C\u200D\p{ID_Continue}]*$/u;
const WORD_START = /^[\p{ID_Start}_$]/u;
const WORD_CHAR = /^[\p{ID_Continue}$\u200C\u200D]/u;

/** The whole code point at `at`, so an identifier character outside the BMP is read as one. */
function codePointAt(text: string, at: number): string {
  return String.fromCodePoint(text.codePointAt(at) ?? 0);
}

/** A '/' that opens no regex literal would otherwise scan to the end of its line from every call: a
 *  literal longer than MAX_REGEX_CHARS is not read as one, and a line gives up on regex literals after
 *  MAX_REGEX_MISSES slashes that closed none. */
const MAX_REGEX_CHARS = 20_000;
const MAX_REGEX_MISSES = 8;

/** How many unclosed template literals or block comments one file may give back as plain text before the rest masks to EOF. */
const MAX_STRAY_TICKS = 8;

/** `//` right after `scheme:` is a URL in markup text, not a line comment. */
const URL_SCHEME = /[A-Za-z][A-Za-z0-9+.-]*:$/;

/** `scheme://` where a statement may start is a label before a comment, not a URL. */
function isUrlScheme(text: string, slash: number): boolean {
  const head = text.slice(Math.max(0, slash - 40), slash);
  const m = URL_SCHEME.exec(head);
  if (!m) return false;
  const before = head.slice(0, m.index).trimEnd();
  return !(before === '' && slash <= 40) && !/[{};)]$/.test(before);
}

/** Java and PHP end a line at LF or CR; ECMAScript also at U+2028 and U+2029. */
function isLineTerminator(c: string, lfCrOnly: boolean): boolean {
  return c === '\n' || c === '\r' || (!lfCrOnly && (c === '\u2028' || c === '\u2029'));
}

/** Whether only spaces and tabs stand between the start of `at`'s line and `at`. */
function atLineStart(text: string, at: number): boolean {
  let j = at - 1;
  while (j >= 0 && (text[j] === ' ' || text[j] === '\t')) j -= 1;
  return j < 0 || isLineTerminator(text[j]!, false);
}

/** Index of the first line terminator at or after `from`, else -1. */
function lineEnd(text: string, from: number, lfCrOnly: boolean): number {
  for (let i = from; i < text.length; i += 1) if (isLineTerminator(text[i]!, lfCrOnly)) return i;
  return -1;
}

/** Original line bodies and offsets; CRLF counts once and is never normalised. */
function sourceLines(text: string): { lines: string[]; offsets: number[] } {
  const lines: string[] = [];
  const offsets: number[] = [];
  let from = 0;
  for (const match of text.matchAll(/\r\n|[\r\n]/g)) {
    offsets.push(from);
    lines.push(text.slice(from, match.index));
    from = match.index + match[0].length;
  }
  offsets.push(from);
  lines.push(text.slice(from));
  return { lines, offsets };
}

/** Index just past the quote that closes the string opening at `open`, else the end of the text. */
function quotedEnd(text: string, open: number): number {
  for (let i = open + 1; i < text.length; i += 1) {
    if (text[i] === '\\') i += 1;
    else if (text[i] === text[open]) return i + 1;
  }
  return text.length;
}

/** `quotedEnd` for a JS string, which is -1 when its line ends first: such a quote is text, as an
 *  apostrophe is in markup. A quote that reaches the line end leaves every later quote of its kind on
 *  that stretch escaped, so they scan the same way: they are answered from that one scan. */
function lineStringReader(text: string, java: boolean): (open: number) => number {
  const unclosed = new Map<string, Span>();
  return (open) => {
    const quote = text[open]!;
    const last = unclosed.get(quote);
    if (last && open > last[0] && open < last[1]) return -1;
    let i = open + 1;
    for (; i < text.length; i += 1) {
      if (text[i] === '\\') i += text[i + 1] === '\r' && text[i + 2] === '\n' ? 2 : 1;
      else if (text[i] === quote) return i + 1;
      else if (isLineTerminator(text[i]!, java)) break;
    }
    unclosed.set(quote, [open, Math.min(i, text.length)]);
    return -1;
  };
}

/** Index just past the `"""` that closes the Java text block opening at `open`, else -1. */
function textBlockEnd(text: string, open: number): number {
  for (let i = open + 3; i < text.length; i += 1) {
    if (text[i] === '\\') i += 1;
    else if (text.startsWith('"""', i)) return i + 3;
  }
  return -1;
}

/** `textBlockEnd`, not rescanned past the first block that never closes: no later one can close. */
function textBlockReader(text: string): (open: number) => number {
  let unclosedFrom = text.length;
  return (open) => {
    if (open >= unclosedFrom) return -1;
    const end = textBlockEnd(text, open);
    if (end < 0) unclosedFrom = open;
    return end;
  };
}

/** Index just past the '}' that closes the '{' at `open`; a quoted string inside is skipped. */
function interpolationEnd(text: string, open: number): number {
  let depth = 0;
  for (let i = open; i < text.length; i += 1) {
    if (text[i] === '"' || text[i] === "'") i = quotedEnd(text, i) - 1;
    else if (text[i] === '{') depth += 1;
    else if (text[i] === '}') {
      depth -= 1;
      if (depth === 0) return i + 1;
    }
  }
  return text.length;
}

function phpDoubleQuotedEnd(text: string, open: number): number {
  for (let i = open + 1; i < text.length; i += 1) {
    if (text[i] === '\\') i += 1;
    else if (text[i] === '"') return i + 1;
    else if (text[i] === '{' && text[i + 1] === '$') i = interpolationEnd(text, i) - 1;
    else if (text[i] === '$' && text[i + 1] === '{') i = interpolationEnd(text, i + 1) - 1;
  }
  return text.length;
}

/** The body of the string that opens at `open` and ends at `end`, quotes out. */
function stringBody(text: string, open: number, end: number): Span {
  return [open + 1, end - 1 > open && text[end - 1] === text[open] ? end - 1 : end];
}

/** The body and the end (just past the closing label) of the heredoc or nowdoc opening at `open`. */
function heredocAt(text: string, open: number): { body: Span; end: number } | null {
  PHP_HEREDOC.lastIndex = open;
  const m = PHP_HEREDOC.exec(text);
  if (!m) return null;
  const label = (m[1] ?? m[2] ?? m[3])!;
  const bodyStart = open + m[0].length;
  for (let line = bodyStart; line < text.length;) {
    let at = line;
    while (text[at] === ' ' || text[at] === '\t') at += 1;
    if (text.startsWith(label, at) && !PHP_LABEL_CHAR.test(text[at + label.length] ?? ' ')) {
      return { body: [bodyStart, line], end: at + label.length };
    }
    const newline = lineEnd(text, line, true);
    if (newline < 0) break;
    line = newline + (text[newline] === '\r' && text[newline + 1] === '\n' ? 2 : 1);
  }
  return { body: [bodyStart, text.length], end: text.length };
}

/** The spans of a PHP file that are not code: inline HTML, comments, strings and heredocs. A file
 *  with no open tag, such as a template, is inline HTML throughout. */
function phpNonCode(text: string): Span[] {
  const spans: Span[] = [];
  const openAfter = (from: number): RegExpExecArray | null => {
    PHP_OPEN_TAG.lastIndex = from;
    return PHP_OPEN_TAG.exec(text);
  };
  let tag = openAfter(0);
  spans.push([0, tag ? tag.index : text.length]);
  let i = tag ? tag.index + tag[0].length : text.length;
  while (i < text.length) {
    const c = text[i];
    const next = text[i + 1];
    const heredoc = c === '<' ? heredocAt(text, i) : null;
    if (c === '?' && next === '>') {
      tag = openAfter(i + 2);
      spans.push([i + 2, tag ? tag.index : text.length]);
      i = tag ? tag.index + tag[0].length : text.length;
    } else if ((c === '/' && next === '/') || (c === '#' && next !== '[')) {
      const from = i + (c === '#' ? 1 : 2);
      i = from;
      while (
        i < text.length &&
        !isLineTerminator(text[i]!, true) &&
        !(text[i] === '?' && text[i + 1] === '>')
      )
        i += 1;
      spans.push([from, i]);
    } else if (c === '/' && next === '*') {
      const close = text.indexOf('*/', i + 2);
      spans.push([
        i + (text.startsWith('/**', i) && text[i + 3] !== '/' ? 3 : 2),
        close < 0 ? text.length : close,
      ]);
      i = close < 0 ? text.length : close + 2;
    } else if (c === "'" || c === '"' || c === '`') {
      const end = c === '"' ? phpDoubleQuotedEnd(text, i) : quotedEnd(text, i);
      spans.push(stringBody(text, i, end));
      i = end;
    } else if (heredoc) {
      spans.push(heredoc.body);
      i = heredoc.end;
    } else i += 1;
  }
  return spans;
}

/** Index of the '/' that closes a regex on its line, or -1 when it cannot close within the bound. */
function regexClose(text: string, open: number, java: boolean): number {
  let inClass = false;
  const limit = Math.min(text.length, open + MAX_REGEX_CHARS);
  for (let i = open + 1; i < limit; i += 1) {
    if (isLineTerminator(text[i]!, java)) return -1;
    if (text[i] === '\\') i += 1;
    else if (text[i] === '[') inClass = true;
    else if (text[i] === ']') inClass = false;
    else if (text[i] === '/' && !inClass) return i;
  }
  return -1;
}

/** Whether a '/' after the token `prev` opens a regex literal rather than divides: `prev` is a word,
 *  '' after a literal or a number, its punctuation otherwise, and null at the start of the text. */
function regexMayStart(prev: string | null): boolean {
  if (prev === null) return true;
  if (WORD_START.test(prev)) return REGEX_AFTER_WORD.test(prev);
  return prev !== '' && ![')', ']', '}', '>', '<', '.'].includes(prev);
}

/** Whether the `<` or `>` run before the slash at `slash` is a spaced operator (`a > /re/`), not the
 *  end of a JSX tag (`<p>/x`) or the start of a closing one (`</p>`): spaces on both sides of it. */
function spacedOperatorBefore(text: string, slash: number): boolean {
  let j = slash - 1;
  while (j >= 0 && (text[j] === ' ' || text[j] === '\t')) j -= 1;
  if (j === slash - 1 || j < 0 || (text[j] !== '<' && text[j] !== '>')) return false;
  let k = j;
  while (k > 0 && (text[k - 1] === '<' || text[k - 1] === '>')) k -= 1;
  return k > 0 && (text[k - 1] === ' ' || text[k - 1] === '\t');
}

interface JsxFrame {
  mode: 'tag' | 'text' | 'expression';
  depth: number;
  closing: boolean;
  braces: number;
  resume: 'tag' | 'text';
}

/** One token from a bounded JSX lookahead, skipping JS trivia and comments. */
function jsxHeadToken(text: string, from: number): { text: string; word: boolean; end: number } {
  let i = from;
  while (i < text.length) {
    if (/\s/.test(text[i]!)) i += 1;
    else if (text.startsWith('//', i)) {
      const end = lineEnd(text, i + 2, false);
      i = end < 0 ? text.length : end;
    } else if (text.startsWith('/*', i)) {
      const end = text.indexOf('*/', i + 2);
      i = end < 0 ? text.length : end + 2;
    } else break;
  }
  const start = i;
  const word = i < text.length && WORD_START.test(codePointAt(text, i));
  if (word) {
    i += codePointAt(text, i).length;
    while (i < text.length && WORD_CHAR.test(codePointAt(text, i)))
      i += codePointAt(text, i).length;
  } else if (text[i] === '"' || text[i] === "'" || text[i] === '`') i = quotedEnd(text, i);
  else if (text.startsWith('=>', i)) i += 2;
  else if (i < text.length) i += 1;
  return { text: text.slice(start, i), word, end: i };
}

// TypeScript's hard reserved words cannot name a type parameter, but may name a JSX tag.
const TS_RESERVED_NAME =
  /^(?:break|case|catch|class|const|continue|debugger|default|delete|do|else|enum|export|extends|false|finally|for|function|if|import|in|instanceof|new|null|return|super|switch|this|throw|true|try|typeof|var|void|while|with)$/;

/** A possible generic prefix. Contextual identifiers alone cannot distinguish a tag. */
function tsxGenericHead(header: string): boolean {
  let name = jsxHeadToken(header, 1);
  if (name.text === 'const') name = jsxHeadToken(header, name.end);
  if (!name.word || TS_RESERVED_NAME.test(name.text)) return false;
  const next = jsxHeadToken(header, name.end);
  if (next.text === ',' || next.text === '=') return true;
  if (next.text !== 'extends') return false;
  const constraint = jsxHeadToken(header, next.end).text;
  return constraint !== '' && !['=', '>', '/'].includes(constraint);
}

/** A JSX or generic-arrow probe reads up to MAX_PARAMS_CHARS past its '<', so a file of '<' that no
 *  probe can close would pay that window at each one. All probes of a file share a budget of read
 *  characters; once it is spent, '<' is an operator. MEASURED on 11,257 JS, JSX and TSX files (61 M
 *  characters), the highest need was 0.45 per character. */
export const JSX_PROBE_CHARS_PER_CHAR = 8;
export const JSX_PROBE_CHARS_BASE = 262_144;

export function jsxProbeBudget(length: number): number {
  return JSX_PROBE_CHARS_BASE + JSX_PROBE_CHARS_PER_CHAR * length;
}

interface ProbeBudget {
  left: number;
}

/** Require structural arrow evidence instead of guessing await/yield function scope.
 *  Each type-parameter, parameter and annotation window uses the signature reader's bound. */
function tsxGenericArrow(text: string, at: number, budget: ProbeBudget): boolean {
  const head = text.slice(at, at + MAX_PARAMS_CHARS);
  if (!tsxGenericHead(head)) return false;
  let cursor = 1;
  let angles = 1;
  while (angles > 0) {
    const token = jsxHeadToken(head, cursor);
    if (token.text === '') {
      budget.left -= head.length;
      return false;
    }
    cursor = token.end;
    if (token.text === '<') angles += 1;
    else if (token.text === '>') angles -= 1;
  }
  budget.left -= cursor;
  const parameters = text.slice(at + cursor, at + cursor + MAX_PARAMS_CHARS);
  const first = jsxHeadToken(parameters, 0);
  if (first.text !== '(') return false;
  let name = jsxHeadToken(head, 1);
  if (name.text === 'const') name = jsxHeadToken(head, name.end);
  const end = tsxParametersEnd(parameters, first.end, name.text, budget);
  if (end === null) return false;
  const tail = text.slice(at + cursor + end, at + cursor + end + MAX_PARAMS_CHARS);
  let token: ReturnType<typeof jsxHeadToken>;
  token = jsxHeadToken(tail, 0);
  if (token.text === '=>') return true;
  if (token.text !== ':') return false;
  const closes = new Map([
    ['(', ')'],
    ['[', ']'],
    ['{', '}'],
    ['<', '>'],
  ]);
  const stack: string[] = [];
  while (true) {
    const from = token.end;
    token = jsxHeadToken(tail, from);
    budget.left -= token.end - from;
    if (token.text === '' || (stack.length === 0 && token.text === ';')) return false;
    if (token.text === '<' && jsxHeadToken(tail, token.end).text === '/') return false;
    if (token.text === '=>' && stack.length === 0) return true;
    const close = closes.get(token.text);
    if (close) stack.push(close);
    else if ([')', ']', '}', '>'].includes(token.text)) {
      if (stack.pop() !== token.text) return false;
    }
  }
}

/** The existing bounded ordinary-JSX opening header, shared by both walks. */
function jsxTagHeader(
  text: string,
  at: number,
  budget: ProbeBudget,
): { name: string; end: number; selfClosing: boolean } | null {
  const header = text.slice(at, at + MAX_PARAMS_CHARS);
  const head = /^<(?:([A-Za-z][\w.:-]*)(?=[\s/>])|(?=>))/.exec(header.slice(0, 256));
  if (!head) return null;
  let braces = 0;
  let close = -1;
  let i = head[0].length;
  for (; i < header.length; i += 1) {
    const c = header[i];
    if ((c === '"' || c === "'") && braces === 0) {
      const quote = header.indexOf(c, i + 1);
      i = quote < 0 ? header.length : quote;
    } else if (c === '"' || c === "'" || c === '`') i = quotedEnd(header, i) - 1;
    else if (c === '{') braces += 1;
    else if (c === '}') braces -= 1;
    else if (c === '>' && braces === 0) {
      close = i;
      break;
    }
  }
  budget.left -= Math.min(i, header.length);
  return close < 0
    ? null
    : { name: head[1] ?? '', end: at + close + 1, selfClosing: header[close - 1] === '/' };
}

function jsxClosingTag(text: string, at: number): { name: string; end: number } | null {
  const match = /^<\/(?:([A-Za-z][\w.:-]*))?\s*>/.exec(text.slice(at, at + MAX_PARAMS_CHARS));
  return match ? { name: match[1] ?? '', end: at + match[0].length } : null;
}

/** Read a bounded opening tag after testing structural generic-arrow evidence. */
function jsxOpeningAt(text: string, at: number, tsx: boolean, budget: ProbeBudget): boolean {
  if (budget.left <= 0) return false;
  return !(tsx && tsxGenericArrow(text, at, budget)) && jsxTagHeader(text, at, budget) !== null;
}

/** A bounded parameter walk reuses the real JS lexer's opaque literal spans. JSX is
 *  disabled in that inner pass, so it cannot re-enter this generic-arrow guard. */
function tsxParametersEnd(
  text: string,
  from: number,
  candidateName: string,
  budget: ProbeBudget,
): number | null {
  // Lexed only as far as the walk asks. The walk moves forward, so a new pass replaces the last one.
  let literalAt: (at: number) => number | undefined = () => undefined;
  const readLiterals = (from: number, afterValue = false): void => {
    // A JSX text apostrophe/backtick must not determine how a later JS child is lexed.
    // Seed resumed code after a JSX value as an operand, so a slash still divides.
    const prefix = afterValue ? '0 ' : '';
    const code = prefix + text.slice(from);
    const base = from - prefix.length;
    const lexer = jsLexer(code, false);
    const literals = new Map<number, number>();
    let seen = 0;
    let read = 0;
    literalAt = (at) => {
      lexer.lex(at - base);
      if (lexer.position() > read) {
        budget.left -= lexer.position() - read;
        read = lexer.position();
      }
      for (; seen < lexer.spans.length; seen += 1) {
        const [start, end] = lexer.spans[seen]!;
        const delimiter = code[start - 1];
        if (delimiter && '"\'`/'.includes(delimiter) && code[end] === delimiter) {
          let after = end + 1;
          if (delimiter === '/') while (/[a-z]/.test(code[after] ?? '')) after += 1;
          literals.set(base + start - 1, base + after);
        }
      }
      return literals.get(at);
    };
  };
  readLiterals(0);
  let cursor = from;
  let charged = from;
  let parens = 1;
  let braces = 0;
  let prev: string | null = '(';
  let arrowInCode = false;
  let jsxText = false;
  const elements: Array<{ name: string; resumeText: boolean }> = [];
  const expressionEnds: number[] = [];
  while (cursor < text.length) {
    budget.left -= cursor - charged;
    charged = cursor;
    if (jsxText) {
      if (text[cursor] === '{') {
        expressionEnds.push(braces);
        braces += 1;
        jsxText = false;
        prev = '{';
        cursor += 1;
        readLiterals(cursor);
      } else if (text[cursor] === '<') {
        const close = jsxClosingTag(text, cursor);
        if (close) {
          const element = elements.pop();
          if (!element || close.name !== element.name) return null;
          cursor = close.end;
          jsxText = element.resumeText;
          if (!jsxText) readLiterals(cursor, true);
          prev = '';
        } else {
          const open = jsxTagHeader(text, cursor, budget);
          if (!open) return null;
          if (!open.selfClosing) elements.push({ name: open.name, resumeText: true });
          cursor = open.end;
        }
      } else cursor += 1;
      continue;
    }
    const token = jsxHeadToken(text, cursor);
    if (token.text === '') return null;
    const start = token.end - token.text.length;
    cursor = token.end;
    const literalEnd = literalAt(start);
    if (literalEnd !== undefined) {
      cursor = literalEnd;
      prev = '';
      continue;
    }
    if (token.text === '<') {
      const close = jsxClosingTag(text, start);
      if (close) {
        // A candidate's own unmatched close cannot belong to its parameter list.
        // Function bodies/concise-arrow values can contain their own JSX instead.
        if (close.name === candidateName && elements.length === 0 && braces === 0 && !arrowInCode)
          return null;
        cursor = close.end;
        prev = '';
        continue;
      }
      const open = jsxTagHeader(text, start, budget);
      if (
        open &&
        regexMayStart(prev) &&
        !tsxGenericHead(text.slice(start, start + MAX_PARAMS_CHARS))
      ) {
        if (!open.selfClosing) {
          elements.push({ name: open.name, resumeText: false });
          jsxText = true;
        }
        cursor = open.end;
        if (open.selfClosing) readLiterals(cursor, true);
        prev = '';
        continue;
      }
    }
    if (token.text === '(' && elements.length === 0) parens += 1;
    else if (token.text === ')' && elements.length === 0) {
      parens -= 1;
      if (parens === 0) return cursor;
    } else if (token.text === '{') braces += 1;
    else if (token.text === '}') {
      braces -= 1;
      if (expressionEnds[expressionEnds.length - 1] === braces) {
        expressionEnds.pop();
        jsxText = true;
      }
    }
    if (token.text === '=>' && braces === 0 && elements.length === 0) arrowInCode = true;
    if ((token.text === '+' || token.text === '-') && text[cursor] === token.text) {
      cursor += 1;
      prev = regexMayStart(prev) ? token.text : '';
    } else if (token.text === '!' && text[cursor] !== '=' && !regexMayStart(prev)) prev = '';
    else if (token.word) prev = prev === '.' ? '' : token.text;
    else if (/^[0-9"'`]/.test(token.text)) prev = '';
    else prev = token.text;
  }
  return null;
}

/** The spans of a JS, TS or Java file that are not code: comments, strings, template literals (their
 *  `${}` expressions too) and regex literals. A string that is a bare name stays: it may be a key.
 *  `lex(upTo)` reads on until every span of a literal that starts at or before `upTo` is in `spans`,
 *  so a probe reads no further than it needs; `lex(Infinity)` reads the whole text. */
function jsLexer(
  text: string,
  java: boolean,
  htmlComments = false,
  module = false,
  jsxMode: boolean | 'tsx' = false,
  budget: ProbeBudget = { left: jsxProbeBudget(text.length) },
): { spans: Span[]; lex: (upTo: number) => void; position: () => number } {
  const spans: Span[] = [];
  const lineString = lineStringReader(text, java);
  const textBlock = textBlockReader(text);
  // The open template literals and `${` expressions, innermost last: -1 is template text, n >= 1
  // the braces open in an expression. Spans are recorded for the outermost template only.
  const frames: number[] = [];
  let templateOpen = 0;
  const jsx: JsxFrame[] = [];
  let prev: string | null = null;
  let regexMisses = 0;
  let strayTicks = 0;
  let sawGenerator = false;
  let sawAsync = module;
  let i = 0;
  if (!java && text.startsWith('#!')) {
    const close = lineEnd(text, 2, false);
    i = close < 0 ? text.length : close;
    spans.push([2, i]);
  }
  let done = false;
  const lex = (upTo: number): void => {
    while (!done) {
      // A span is final once the lexer is past its start and outside every template.
      if (frames.length === 0 && i > upTo) return;
      if (i >= text.length) {
        if (frames.length === 0 || strayTicks >= MAX_STRAY_TICKS) {
          if (frames.length > 0) spans.push([templateOpen + 1, text.length]);
          done = true;
          return;
        }
        // A template that never closes is a stray backtick (JSX text, a comment's prose): lex on as text.
        strayTicks += 1;
        frames.length = 0;
        i = templateOpen + 1;
        prev = '';
        continue;
      }
      const c = text[i]!;
      const next = text[i + 1];
      const top = frames[frames.length - 1];
      const markup = jsx[jsx.length - 1];
      if (top === undefined && markup && markup.mode !== 'expression') {
        if (c === '{') {
          markup.resume = markup.mode;
          markup.mode = 'expression';
          markup.braces = 1;
          prev = '{';
          i += 1;
        } else if (markup.mode === 'text' && c === '<') {
          markup.mode = 'tag';
          markup.closing = next === '/';
          i += next === '/' ? 2 : 1;
        } else if (markup.mode === 'tag' && (c === '"' || c === "'")) {
          const close = text.indexOf(c, i + 1);
          const end = close < 0 ? text.length : close + 1;
          spans.push([i, end]);
          i = end;
        } else if (markup.mode === 'tag' && c === '>') {
          if (markup.closing) markup.depth -= 1;
          else if (text[i - 1] !== '/') markup.depth += 1;
          i += 1;
          if (markup.depth === 0) {
            jsx.pop();
            prev = '';
          } else markup.mode = 'text';
        } else {
          const from = i++;
          while (
            i < text.length &&
            (markup.mode === 'text' ? text[i] !== '<' && text[i] !== '{' : !/[>{"']/.test(text[i]!))
          )
            i += 1;
          spans.push([from, i]);
        }
        continue;
      }
      if (
        jsxMode &&
        !java &&
        top === undefined &&
        c === '<' &&
        regexMayStart(prev) &&
        jsxOpeningAt(text, i, jsxMode === 'tsx', budget)
      ) {
        jsx.push({ mode: 'tag', depth: 0, closing: false, braces: 0, resume: 'text' });
        i += 1;
        continue;
      }
      if (top === -1) {
        if (c === '\\') i += 2;
        else if (c === '$' && next === '{') {
          frames.push(1);
          prev = '{';
          i += 2;
        } else {
          i += 1;
          if (c === '`') {
            frames.pop();
            if (frames.length === 0) {
              spans.push([templateOpen + 1, i - 1]);
              prev = '';
            }
          }
        }
      } else if (/\s/.test(c)) {
        i += 1;
        if (isLineTerminator(c, java)) regexMisses = 0;
      } else if (
        htmlComments &&
        ((c === '<' && text.startsWith('<!--', i)) ||
          (c === '-' && text.startsWith('-->', i) && atLineStart(text, i)))
      ) {
        const from = i + (c === '<' ? 4 : 3);
        const close = lineEnd(text, from, false);
        const bodyEnd = close < 0 ? text.length : close;
        if (frames.length === 0) spans.push([from, bodyEnd]);
        i = bodyEnd;
      } else if (c === '/' && next === '/' && isUrlScheme(text, i)) {
        prev = '';
        i += 2;
      } else if (c === '/' && (next === '/' || next === '*')) {
        const close = next === '/' ? lineEnd(text, i + 2, java) : text.indexOf('*/', i + 2);
        if (close < 0 && next === '*' && frames.length === 0 && strayTicks < MAX_STRAY_TICKS) {
          // An unclosed block comment is a regex like /[/*]/ read as one: lex on as code.
          strayTicks += 1;
          prev = '';
          i += 2;
          continue;
        }
        const bodyEnd = close < 0 ? text.length : close;
        if (frames.length === 0) spans.push([i + 2, bodyEnd]);
        i = next === '*' && close >= 0 ? close + 2 : bodyEnd;
      } else if (c === '/') {
        const mayStart =
          regexMayStart(prev) || ((prev === '<' || prev === '>') && spacedOperatorBefore(text, i));
        const close = mayStart && regexMisses < MAX_REGEX_MISSES ? regexClose(text, i, java) : -1;
        if (close < 0) {
          if (mayStart) regexMisses += 1;
          prev = c;
          i += 1;
        } else {
          if (frames.length === 0) spans.push([i + 1, close]);
          i = close + 1;
          while (/[a-z]/.test(text[i] ?? '')) i += 1;
          prev = '';
        }
      } else if (java && text.startsWith('"""', i) && textBlock(i) >= 0) {
        const end = textBlock(i);
        if (frames.length === 0) spans.push([i + 3, end - 3]);
        prev = '';
        i = end;
      } else if (c === "'" || c === '"') {
        const end = lineString(i);
        if (end < 0) {
          prev = c;
          i += 1;
        } else {
          const body = stringBody(text, i, end);
          if (frames.length === 0 && !BARE_NAME.test(text.slice(body[0], body[1])))
            spans.push(body);
          prev = '';
          i = end;
        }
      } else if (c === '`') {
        if (frames.length === 0) templateOpen = i;
        frames.push(-1);
        i += 1;
      } else if (c === '{' || c === '}') {
        if (top === undefined && markup?.mode === 'expression') {
          markup.braces += c === '{' ? 1 : -1;
          if (markup.braces === 0) markup.mode = markup.resume;
        }
        if (top !== undefined) {
          frames[frames.length - 1] = top + (c === '{' ? 1 : -1);
          if (frames[frames.length - 1] === 0) frames.pop();
        }
        prev = c;
        i += 1;
      } else if (WORD_START.test(codePointAt(text, i))) {
        let end = i + codePointAt(text, i).length;
        while (end < text.length && WORD_CHAR.test(codePointAt(text, end))) {
          end += codePointAt(text, end).length;
        }
        const word = text.slice(i, end);
        if (word === 'async' || word === 'import' || word === 'export') sawAsync = true;
        const operandBefore: boolean = prev !== null && !regexMayStart(prev);
        if (prev === '.' || (prev === '#' && text[i - 1] === '#')) prev = '';
        else if (CONTEXTUAL_WORDS.has(word)) {
          const keyword: boolean =
            word === 'of'
              ? operandBefore
              : !operandBefore && (word === 'yield' ? sawGenerator : sawAsync);
          prev = keyword ? '/' : '';
        } else if (word === 'default' && prev === 'export') prev = ';';
        else prev = word;
        i = end;
      } else if (c >= '0' && c <= '9') {
        let end = i + 1;
        while (end < text.length && /[\w.]/.test(text[end]!)) end += 1;
        prev = '';
        i = end;
      } else if (c === '=' && next === '>') {
        prev = '=>';
        i += 2;
      } else if (c === '.' && next === '.' && text[i + 2] === '.') {
        prev = '...';
        i += 3;
      } else if ((c === '+' || c === '-') && next === c && prev !== null && !regexMayStart(prev)) {
        prev = '';
        i += 2;
      } else if (c === '!' && next !== '=' && prev !== null && !regexMayStart(prev)) {
        i += 1;
      } else {
        if (
          c === '*' &&
          (prev === 'function' || prev === null || ['{', '}', ',', ';'].includes(prev))
        ) {
          sawGenerator = true;
        }
        prev = c;
        i += 1;
      }
    }
  };
  return { spans, lex, position: () => i };
}

function jsNonCode(
  text: string,
  java: boolean,
  htmlComments = false,
  module = false,
  jsxMode: boolean | 'tsx' = false,
  probeLimit = jsxProbeBudget(text.length),
): Span[] {
  const lexer = jsLexer(text, java, htmlComments, module, jsxMode, { left: probeLimit });
  lexer.lex(Number.POSITIVE_INFINITY);
  return lexer.spans;
}

/** Lexical spans for the small brace/indentation readers. Rust raw strings and nested
 *  comments differ from Go; a Rust lifetime is deliberately not a character literal. */
function simpleNonCode(text: string, syntax: 'go' | 'rust' | 'python'): Span[] {
  const spans: Span[] = [];
  let i = 0;
  while (i < text.length) {
    const c = text[i]!;
    if ((syntax === 'python' && c === '#') || (syntax !== 'python' && text.startsWith('//', i))) {
      const end = lineEnd(text, i, true);
      const to = end < 0 ? text.length : end;
      spans.push([i + (syntax === 'python' ? 1 : 0), to]);
      i = to;
    } else if (syntax !== 'python' && text.startsWith('/*', i)) {
      const from = i;
      let depth = 1;
      i += 2;
      while (i < text.length && depth > 0) {
        if (syntax === 'rust' && text.startsWith('/*', i)) {
          depth += 1;
          i += 2;
        } else if (text.startsWith('*/', i)) {
          depth -= 1;
          i += 2;
        } else i += 1;
      }
      spans.push([from, i]);
    } else if (syntax === 'rust' && (c === 'r' || (c === 'b' && text[i + 1] === 'r'))) {
      const raw = /^(?:b)?r(#{0,255})"/.exec(text.slice(i, i + 260));
      if (!raw) {
        i += 1;
        continue;
      }
      const close = text.indexOf('"' + raw[1]!, i + raw[0].length);
      const end = close < 0 ? text.length : close + 1 + raw[1]!.length;
      spans.push([i, end]);
      i = end;
    } else if (syntax === 'go' && c === '`') {
      const close = text.indexOf('`', i + 1);
      const end = close < 0 ? text.length : close + 1;
      spans.push([i, end]);
      i = end;
    } else if (c === '"' || c === "'") {
      const triple = syntax === 'python' && text.startsWith(c.repeat(3), i);
      let end: number;
      if (triple) {
        end = i + 3;
        while (end < text.length && !text.startsWith(c.repeat(3), end)) {
          end += text[end] === '\\' ? 2 : 1;
        }
        end = Math.min(text.length, end + 3);
      } else if (syntax === 'rust' && c === "'") {
        // One character (or an escape) followed immediately by a quote; otherwise this is 'a.
        const character =
          /^'(?:\\(?:u\{[0-9a-fA-F_]+\}|x[0-9a-fA-F]{2}|[^\r\n])|[^'\\\r\n])'/u.exec(
            text.slice(i, i + 32),
          );
        if (!character) {
          i += 1;
          continue;
        }
        end = i + character[0].length;
      } else end = quotedEnd(text, i);
      spans.push([i, end]);
      i = end;
    } else i += 1;
  }
  return spans;
}

/** `content` with the body of every comment and string blanked, so that a pattern or a brace count
 *  cannot match inside one: PHP loses its inline HTML and heredocs too, JS its template and regex
 *  literals. Same length and line ends. The established PHP/JS modes keep delimiters;
 *  Go/Rust and Python strings mask delimiters too; JSX text/tag masking is opt-in, and its lookahead
 *  is bounded by `jsxProbeLimit` characters for the whole file (see `jsxProbeBudget`). */
export function maskNonCode(
  content: string,
  syntax: 'php' | 'js' | 'script' | 'module' | 'java' | 'go' | 'rust' | 'python',
  jsx: boolean | 'tsx' = false,
  jsxProbeLimit = jsxProbeBudget(content.length),
): string {
  let masked = '';
  let cursor = 0;
  for (const [from, to] of syntax === 'php'
    ? phpNonCode(content)
    : syntax === 'go' || syntax === 'rust' || syntax === 'python'
      ? simpleNonCode(content, syntax)
      : jsNonCode(
          content,
          syntax === 'java',
          syntax === 'script',
          syntax === 'module',
          jsx,
          jsxProbeLimit,
        )) {
    masked +=
      content.slice(cursor, from) + content.slice(from, to).replace(/[^\r\n\u2028\u2029]/g, ' ');
    cursor = to;
  }
  return masked + content.slice(cursor);
}

/* ------------------------------------------------------------------ */
/* Code section extraction (regex fallback)                            */
/* ------------------------------------------------------------------ */

/** For a '{' in `code`, the index just past the '}' that closes it, or the end of the text when
 *  none does: the section is then emitted whole rather than cut at an arbitrary offset. Null when
 *  `start` is no '{'. One pass, so a file of unclosed blocks is not rescanned from each. */
function braceBlocks(code: string): (start: number) => number | null {
  const ends = new Map<number, number>();
  const open: number[] = [];
  for (let i = 0; i < code.length; i += 1) {
    if (code[i] === '{') open.push(i);
    else if (code[i] === '}' && open.length > 0) ends.set(open.pop()!, i + 1);
  }
  return (start) => (code[start] === '{' ? (ends.get(start) ?? code.length) : null);
}

/** Index of the first of the ascending `sorted` that is at least `at`, else its length. */
function lowerBound(sorted: readonly number[], at: number): number {
  let lo = 0;
  let hi = sorted.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (sorted[mid]! < at) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/** `text.indexOf(ch, from)` from positions collected once, so a stretch with no `ch` ahead is not
 *  searched again from every position in it. */
function indexesOf(text: string, ch: string): (from: number) => number {
  const at: number[] = [];
  for (let i = text.indexOf(ch); i >= 0; i = text.indexOf(ch, i + 1)) at.push(i);
  return (from) => at[lowerBound(at, from)] ?? -1;
}

/** `find` keeping its last answer: heads that reach one '>' ask again from the same place. */
function lastOnly<T>(find: (at: number) => T): (at: number) => T {
  let last: { at: number; found: T } | undefined;
  return (at) => {
    if (last?.at !== at) last = { at, found: find(at) };
    return last.found;
  };
}

/** A longer parameter list is not read as a signature: a '(' inside a string would otherwise
 *  send the scan to the end of the file from every call. */
const MAX_PARAMS_CHARS = 4000;

/** Index just past the ')' that closes the '(' at `open`, or null. A quoted string is skipped, so
 *  `advance("(")` does not leave a parenthesis open. */
function parenEnd(content: string, open: number): number | null {
  const limit = Math.min(content.length, open + MAX_PARAMS_CHARS);
  let depth = 0;
  for (let i = open; i < limit; i += 1) {
    const ch = content[i]!;
    if (ch === '(') depth += 1;
    else if (ch === ')') {
      depth -= 1;
      if (depth === 0) return i + 1;
    } else if (ch === '"' || ch === "'" || ch === '`') {
      for (i += 1; i < limit && content[i] !== ch; i += 1) if (content[i] === '\\') i += 1;
    }
  }
  return null;
}

// An optional ': Type' that ends in a name, a bracket or a quote. A '{' after one of the excluded
// last characters opens a type literal, so such a signature is skipped rather than cut short. No
// parenthesis: after a call, ': function (a)' is the else branch of a ternary, not a return type.
// The space after the type is inside the group: outside, a run of spaces would be split every way.
const RETURN_TYPE = String.raw`(?::[^;{}=()]*[^\s;{}=:<,()|&?]\s*)?`;
const BLOCK_TAIL = new RegExp(String.raw`\s*${RETURN_TYPE}\{`, 'y');
const ARROW_TAIL = new RegExp(String.raw`\s*${RETURN_TYPE}=>\s*\{`, 'y');

/** Index of the '{' that opens the body of the function whose parameter list opens at `open`, with
 *  `tail` saying what may sit between the list and the brace. Null for a declaration with no body. */
function bodyAfterParams(content: string, open: number, tail: RegExp): number | null {
  const close = parenEnd(content, open);
  if (close === null) return null;
  tail.lastIndex = close;
  const m = tail.exec(content);
  return m ? close + m[0].length - 1 : null;
}

// A docblock attaches to the construct it is directly followed by. '/**/' opens nothing.
const PHP_MODIFIERS = ['public', 'protected', 'private', 'static', 'abstract', 'final'];
// A function name takes no Unicode space: a name and the `\s` around it could else split a run of
// them every way.
const PHP_NAME = String.raw`(?!\s)[A-Za-z_\u0080-\uFFFF](?:(?!\s)[\w\u0080-\uFFFF])*`;
const PHP_FUNCTION_CORE = String.raw`function\s+(?:&\s*)?(${PHP_NAME})\s*\(`;
const PHP_FUNCTION_HEAD = String.raw`(\/\*\*(?!\/)(?:(?!\*\/)[\s\S])*\*\/\s*)?(?:(?:${PHP_MODIFIERS.join('|')})\s+)*${PHP_FUNCTION_CORE}`;

/** Where the leftmost match of PHP_FUNCTION_HEAD starts for the `function` at `at`: over the modifiers
 *  before it and the docblock before those, never back past `floor`. Walked backwards, as searching
 *  forward tries every position of a long modifier run. */
function phpHeadStart(code: string, at: number, floor: number): number {
  const spaceBefore = (end: number): number => {
    while (end > floor && /\s/.test(code[end - 1]!)) end -= 1;
    return end;
  };
  let start = at;
  while (true) {
    const end = spaceBefore(start);
    if (end === start) break;
    const word = PHP_MODIFIERS.find(
      (w) => end - w.length >= floor && code.slice(end - w.length, end).toLowerCase() === w,
    );
    if (!word) break;
    start = end - word.length;
  }
  const close = spaceBefore(start) - 2;
  if (close < floor || !code.startsWith('*/', close)) return start;
  // The docblock is the first '/**' (not '/**/') after the previous '*/' that this one closes.
  const from = Math.max(floor, code.lastIndexOf('*/', close - 1) - 2);
  const within = code.slice(from, close);
  for (let open = within.indexOf('/**'); open >= 0; open = within.indexOf('/**', open + 1)) {
    if (code[from + open + 3] !== '/') return from + open;
  }
  return start;
}

interface Extent {
  start: number;
  end: number;
}

/** The latest-starting of `classes` (in start order) holding [start, end], for queries in start
 *  order. Kept: the ones whose end no later class reaches, ends falling from bottom to top. */
function innermostHolding<T extends Extent>(
  classes: T[],
): (start: number, end: number) => T | undefined {
  const stack: T[] = [];
  let next = 0;
  return (start, end) => {
    while (next < classes.length && classes[next]!.start < start) {
      const added = classes[next++]!;
      while (stack.length > 0 && stack[stack.length - 1]!.end <= added.end) stack.pop();
      stack.push(added);
    }
    let lo = 0;
    let hi = stack.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (stack[mid]!.end >= end) lo = mid + 1;
      else hi = mid;
    }
    return stack[lo - 1];
  };
}

/** The earliest-starting of `classes` (in start order) holding [start, end]. */
function outermostHolding<T extends Extent>(
  classes: T[],
): (start: number, end: number) => T | undefined {
  const reach: number[] = [];
  for (const c of classes) reach.push(Math.max(reach[reach.length - 1] ?? 0, c.end));
  return (start, end) => {
    const found = classes[lowerBound(reach, end)];
    return found && found.start < start ? found : undefined;
  };
}

function phpRanges(content: string): SectionRange[] {
  const ranges: SectionRange[] = [];
  const code = maskNonCode(content, 'php');

  // File docblock
  const docMatch = /^<\?php\s*(\/\*\*[\s\S]*?\*\/)/.exec(content);
  if (docMatch) {
    const start = content.indexOf(docMatch[1]!);
    ranges.push({
      sectionId: 'file-docblock',
      start,
      end: start + docMatch[1]!.length,
      breadcrumb: [],
    });
  }

  // Class extents are NOT emitted as sections of their own — that would
  // duplicate every method inside them. They exist only to name the method that
  // sits within, so a chunk can say which class it belongs to.
  const classes: Array<{ name?: string; kind: string; start: number; end: number }> = [];
  // An anonymous class is an owner boundary too, but contributes no invented name.
  // A block opens where the next of '{' '}' ';' after a keyword is '{': one forward search, where
  // a pattern would scan from every keyword.
  const classRe = new RegExp(
    String.raw`\b(class|trait|interface|enum)\b(?:\s+(${PHP_LABEL}))?`,
    'gi',
  );
  const stopRe = /[{};]/g;
  const blockEnd = braceBlocks(code);
  let match: RegExpExecArray | null;
  while ((match = classRe.exec(code)) !== null) {
    stopRe.lastIndex = classRe.lastIndex;
    const stop = stopRe.exec(code)?.index ?? code.length;
    const end = blockEnd(stop);
    if (end !== null) {
      const name = match[2];
      classes.push({
        name: name && !/^(?:extends|implements)$/i.test(name) ? clipName(name) : undefined,
        kind: match[1]!.toLowerCase(),
        start: match.index,
        end,
      });
    }
    // No keyword before `stop` opens another block.
    classRe.lastIndex = stop + 1;
  }

  // Functions (standalone and methods)
  const fileDoc = ranges.find((r) => r.sectionId === 'file-docblock');
  const ownerOf = innermostHolding(classes);
  const coreRe = new RegExp(PHP_FUNCTION_CORE, 'gi');
  const funcRe = new RegExp(PHP_FUNCTION_HEAD, 'giy');
  let floor = 0;
  let core: RegExpExecArray | null;
  while ((core = coreRe.exec(code)) !== null) {
    funcRe.lastIndex = phpHeadStart(code, core.index, floor);
    match = funcRe.exec(code)!;
    floor = funcRe.lastIndex;
    const brace = bodyAfterParams(code, match.index + match[0].length - 1, BLOCK_TAIL);
    // Interface methods have signatures ending at ';', without a body.
    const close = parenEnd(code, match.index + match[0].length - 1);
    const declaration = close === null ? null : new RegExp(String.raw`\s*${RETURN_TYPE};`, 'y');
    if (declaration && close !== null) declaration.lastIndex = close;
    const signature = declaration?.exec(code);
    const end =
      brace !== null
        ? blockEnd(brace)
        : signature && close !== null
          ? close + signature[0].length
          : null;
    if (end === null) continue;
    const name = clipName(match[2]!);
    // The file docblock stays its own section even when the function follows it directly.
    const start = match.index === fileDoc?.start ? match.index + match[1]!.length : match.index;
    const owner = ownerOf(start, end);
    if (brace === null && owner?.kind !== 'interface') continue;
    ranges.push({
      // The class name is in the id of each of its methods: cut before the parts are joined, or every
      // id first copies all of it.
      sectionId: owner?.name ? `method-${clipName(owner.name, 200)}-${name}` : `function-${name}`,
      start,
      end,
      breadcrumb: owner?.name
        ? [`${owner.kind} ${owner.name}`, `function ${name}`]
        : [`function ${name}`],
    });
  }

  return ranges;
}

const JS_NAME = String.raw`[$_\p{ID_Start}][$\u200C\u200D\p{ID_Continue}]*`;
// A list or annotation past MAX_PARAMS_CHARS is not read, as a parameter list is not: each '<' or
// ':' would otherwise send the scan on to its next stop character from every match.
const JS_GENERICS = String.raw`(?:<[^(){};]{0,${MAX_PARAMS_CHARS}}>\s*)?`;
const JS_MEMBER_START = String.raw`(?:^|(?<=[{,;}]))[ \t]*`;
// A member key: a name, bare or in matching quotes. Any other quoted key ("my-key") is not read.
const JS_KEY = String.raw`(?:"(?=${JS_NAME}"\s*:)|'(?=${JS_NAME}'\s*:)|(?=${JS_NAME}\s*:))(${JS_NAME})["']?`;
const JS_CONTROL_NAMES = new Set([
  'if',
  'for',
  'while',
  'switch',
  'catch',
  'function',
  'return',
  'with',
]);

// After '=>', '{ key: Type' is an object type, not a function body.
const TYPE_MEMBER = /\s*(?:readonly\s+)?(?:[A-Za-z_$][\w$]*|'[^'\n]*'|"[^"\n]*")\s*(?:\?\s*)?:/y;

// Every pattern captures the name first and ends at the '(' of the parameter list, or at the '{' of
// an arrow with one bare parameter. The last three read a member of an object literal or a class.
const JS_FORMS: Array<{ source: string; arrow: boolean; member: boolean }> = [
  {
    // function [*] name(...) {
    source: String.raw`function(?:\s*\*\s*|\s+)(${JS_NAME})\s*${JS_GENERICS}\(`,
    arrow: false,
    member: false,
  },
  {
    // const|let|var name[: Type] = [async] (...) => {
    source: String.raw`(?:const|let|var)\s+(${JS_NAME})\s*(?::[^=;{}\n]{1,${MAX_PARAMS_CHARS}})?=\s*(?:async\s+)?${JS_GENERICS}(?:\(|${JS_NAME}\s*=>\s*\{)`,
    arrow: true,
    member: false,
  },
  {
    // [modifiers] name(...) {
    // Bounded: unbounded, a run of modifier lines was read again from each line in it.
    source: String.raw`${JS_MEMBER_START}(?:(?:static|async|get|set|public|private|protected|readonly|abstract|override)\s+){0,16}(?:\*\s*)?(${JS_NAME})\s*${JS_GENERICS}\(`,
    arrow: false,
    member: true,
  },
  {
    // name: [async] function [*] [id](...) {
    source: String.raw`${JS_MEMBER_START}${JS_KEY}\s*:\s*(?:async\s+)?function\b\s*(?:\*\s*)?(?:${JS_NAME}\s*)?${JS_GENERICS}\(`,
    arrow: false,
    member: true,
  },
  {
    // name: [async] (...) => {
    source: String.raw`${JS_MEMBER_START}${JS_KEY}\s*:\s*(?:async\s+)?${JS_GENERICS}(?:\(|${JS_NAME}\s*=>\s*\{)`,
    arrow: true,
    member: true,
  },
];

const DECLARATION_PREFIX = /(?:\b(?:export|default|async|declare|abstract)[ \t]+)+$/;
const LINE_COMMENT = /[ \t]*\/\//y;

function lineCommentAt(content: string, lineStart: number): number {
  LINE_COMMENT.lastIndex = lineStart;
  const m = LINE_COMMENT.exec(content);
  return m ? lineStart + m[0].length - 2 : -1;
}

/** Line starts and block-comment delimiters of a file, so the comment above a construct is found
 *  without walking back to the start of its line, or of the file, from each one. */
function commentIndex(content: string) {
  const lines = [0];
  const opens: number[] = [];
  const closes: number[] = [];
  for (let i = 0; i < content.length; i += 1) {
    const c = content[i]!;
    if (isLineTerminator(c, false)) lines.push(i + 1);
    else if (c === '/' && content[i + 1] === '*') opens.push(i);
    else if (c === '*' && content[i + 1] === '/') closes.push(i);
  }
  /** Start of the physical line containing the position just before `at`. */
  const lineStart = (at: number): number => lines[lowerBound(lines, at + 1) - 1]!;
  const runs = new Map<number, number>();
  return {
    lineStart,
    /** The first `//` of the run of comment lines that ends with the line starting at `lineAt`, or -1
     *  when that line is none. A line is read once, as many constructs can ask about the same one. */
    lineRunStart: (lineAt: number): number => {
      const walked: number[] = [];
      let top = -1;
      for (let at = lineAt; ;) {
        const known = runs.get(at);
        if (known !== undefined) {
          if (known >= 0) top = known;
          break;
        }
        const here = lineCommentAt(content, at);
        if (here < 0) {
          runs.set(at, -1);
          break;
        }
        walked.push(at);
        top = here;
        if (at < 2) break;
        at = lineStart(at - (content[at - 2] === '\r' && content[at - 1] === '\n' ? 2 : 1));
      }
      for (const at of walked) runs.set(at, top);
      return top;
    },
    /** `content.lastIndexOf('/*', at)` */
    openAtOrBefore: (at: number): number => opens[lowerBound(opens, at + 1) - 1] ?? -1,
    /** `content.indexOf('*\/', at)` */
    closeAtOrAfter: (at: number): number => closes[lowerBound(closes, at)] ?? -1,
  };
}

/** Start of the comment run directly above the construct at `start` (consecutive `//` lines, or one block
 *  that opens its line), or `start`. The run that opens the file is its header and stays out. */
function commentRunStart(
  content: string,
  index: ReturnType<typeof commentIndex>,
  start: number,
  headerAt: number,
): number {
  const prefix = DECLARATION_PREFIX.exec(content.slice(Math.max(0, start - 64), start));
  let end = start - (prefix ? prefix[0].length : 0);
  while (end > 0 && /\s/.test(content[end - 1]!)) end -= 1;

  let runStart = -1;
  if (end >= 2 && content.startsWith('*/', end - 2)) {
    const open = index.openAtOrBefore(end - 2);
    if (open >= 0 && index.closeAtOrAfter(open + 2) === end - 2) {
      const lineStart = index.lineStart(open);
      let before = open - 1;
      while (before >= lineStart && /\s/.test(content[before]!)) before -= 1;
      if (before < lineStart) runStart = open;
    }
  } else if (end > 0) runStart = index.lineRunStart(index.lineStart(end));
  return runStart < 0 || runStart === headerAt ? start : runStart;
}

function jsRanges(
  content: string,
  members: boolean,
  flavour: 'js' | 'script' | 'module' = 'js',
  jsx: boolean | 'tsx' = members,
): SectionRange[] {
  const ranges: SectionRange[] = [];
  const code = maskNonCode(content, members ? flavour : 'java', jsx);
  let match: RegExpExecArray | null;
  const headerAt = content.search(/\S/);
  const comments = commentIndex(content);
  const blockEnd = braceBlocks(code);
  // Java shares this reader but is read as before: no members, no comment join.
  const withComments = (start: number): number =>
    members ? commentRunStart(content, comments, start, headerAt) : start;

  // Classes. Their extents also name the class a member sits in.
  const classes: Array<{ name: string; start: number; end: number }> = [];
  const classRe = new RegExp(
    String.raw`\bclass\s+(${JS_NAME})(?:\s+extends\s+${JS_NAME})?\s*\{`,
    'gu',
  );
  while ((match = classRe.exec(code)) !== null) {
    const end = blockEnd(match.index + match[0].length - 1);
    if (end !== null) {
      const name = clipName(match[1]!);
      classes.push({ name, start: match.index, end });
      ranges.push({
        sectionId: `class-${name}`,
        start: match.index,
        commentStart: withComments(match.index),
        end,
        breadcrumb: [`class ${name}`],
      });
    }
  }

  const ownerOf = outermostHolding(classes);
  for (const { source, arrow, member } of JS_FORMS) {
    if (member && !members) continue;
    const formRe = new RegExp(source, 'gmu');
    while ((match = formRe.exec(code)) !== null) {
      const name = clipName(match[1]!);
      if (JS_CONTROL_NAMES.has(name)) continue;
      const last = match.index + match[0].length - 1;
      const brace =
        code[last] === '{' ? last : bodyAfterParams(code, last, arrow ? ARROW_TAIL : BLOCK_TAIL);
      if (brace === null) continue;
      if (arrow) {
        TYPE_MEMBER.lastIndex = brace + 1;
        if (TYPE_MEMBER.test(code)) continue;
      }
      const end = blockEnd(brace);
      if (end === null) continue;
      const start = match.index + match[0].search(/\S/);
      const owner = member ? ownerOf(start, end) : undefined;
      ranges.push({
        sectionId: `function-${name}`,
        start,
        commentStart: withComments(start),
        end,
        breadcrumb: owner ? [`class ${owner.name}`, `function ${name}`] : [`function ${name}`],
      });
    }
  }

  return ranges;
}

const RUBY_END = /^end\b/;
const RUBY_CLAUSE = /^(?:rescue|ensure|else)\b/;

function pythonRanges(content: string): SectionRange[] {
  const ranges: SectionRange[] = [];
  const { lines: codeLines, offsets } = sourceLines(maskNonCode(content, 'python'));
  const defRe = /^([ \t]*)(?:async[ \t]+)?(def|class)[ \t]+(\w+)/;
  let i = 0;
  while (i < codeLines.length) {
    const m = defRe.exec(codeLines[i]!);
    if (!m) {
      i += 1;
      continue;
    }
    const indent = m[1]!.length;
    const kind = m[2] === 'class' ? 'class' : 'function';
    const name = clipName(m[3]!);
    const startLine = i++;
    while (i < codeLines.length) {
      const line = codeLines[i]!;
      if (line.trim() !== '' && line.length - line.trimStart().length <= indent) break;
      i += 1;
    }
    ranges.push({
      sectionId: `${kind}-${name}`,
      start: offsets[startLine]!,
      end: offsets[i] ?? content.length,
      breadcrumb: [`${kind} ${name}`],
    });
  }
  return ranges;
}

/** Whether the '/' at `open` closes within the bound. Ruby permits a multiline regexp value, so a
 *  scan from every '/' reads far past its line: the closers are instead decided once, right to
 *  left, for a scan outside a character class and inside one. */
function regexClosers(text: string): (open: number) => boolean {
  let outside: Int32Array | undefined;
  return (open) => {
    if (!outside) {
      outside = new Int32Array(text.length + 2).fill(-1);
      const inside = new Int32Array(text.length + 2).fill(-1);
      for (let i = text.length - 1; i >= 0; i -= 1) {
        const c = text[i];
        if (c === '\\') {
          outside[i] = outside[i + 2]!;
          inside[i] = inside[i + 2]!;
        } else if (c === '[') outside[i] = inside[i] = inside[i + 1]!;
        else if (c === ']') outside[i] = inside[i] = outside[i + 1]!;
        else {
          outside[i] = c === '/' ? i : outside[i + 1]!;
          inside[i] = inside[i + 1]!;
        }
      }
    }
    const close = outside[open + 1]!;
    return close >= 0 && close < open + MAX_REGEX_CHARS;
  };
}

interface NameTree {
  name: string;
  height: number;
  left: NameTree | null;
  right: NameTree | null;
}

const treeHeight = (tree: NameTree | null): number => tree?.height ?? 0;

function nameNode(name: string, left: NameTree | null, right: NameTree | null): NameTree {
  return { name, left, right, height: 1 + Math.max(treeHeight(left), treeHeight(right)) };
}

/** `nameNode` with an AVL rotation where one side is two levels taller. */
function balanced(name: string, left: NameTree | null, right: NameTree | null): NameTree {
  if (treeHeight(left) > treeHeight(right) + 1) {
    const l = left!;
    if (treeHeight(l.left) >= treeHeight(l.right)) {
      return nameNode(l.name, l.left, nameNode(name, l.right, right));
    }
    const m = l.right!;
    return nameNode(m.name, nameNode(l.name, l.left, m.left), nameNode(name, m.right, right));
  }
  if (treeHeight(right) > treeHeight(left) + 1) {
    const r = right!;
    if (treeHeight(r.right) >= treeHeight(r.left)) {
      return nameNode(r.name, nameNode(name, left, r.left), r.right);
    }
    const m = r.left!;
    return nameNode(m.name, nameNode(name, left, m.left), nameNode(r.name, m.right, r.right));
  }
  return nameNode(name, left, right);
}

function withName(tree: NameTree | null, name: string): NameTree {
  if (!tree) return nameNode(name, null, null);
  if (name === tree.name) return tree;
  return name < tree.name
    ? balanced(tree.name, withName(tree.left, name), tree.right)
    : balanced(tree.name, tree.left, withName(tree.right, name));
}

/** The local names of a Ruby scope. A block starts from its outer ones, and copying a set for each
 *  block is quadratic, so the names sit in a persistent tree that a copy shares. */
class RubyLocals {
  constructor(private tree: NameTree | null = null) {}
  copy(): RubyLocals {
    return new RubyLocals(this.tree);
  }
  add(name: string): void {
    this.tree = withName(this.tree, name);
  }
  has(name: string): boolean {
    let at = this.tree;
    while (at && at.name !== name) at = name < at.name ? at.left : at.right;
    return at !== null;
  }
}

/** Ruby names allow extended bytes and optional method punctuation. */
const RUBY_NAME_START = /[A-Za-z_\u0080-\uFFFF]/;
const RUBY_NAME_CHAR = /[\w\u0080-\uFFFF]/;
const RUBY_PREFIX_OPERATORS = new Set(['not', 'and', 'or', 'defined?']);

interface RubyCodeState {
  depth: number;
  continues: boolean;
  operandExpected: boolean;
  nameContext: 'bare' | 'receiver' | 'constant' | 'value';
  commandName: boolean;
  parameterBinding: boolean;
}

function rubyCodeState(parameters = false): RubyCodeState {
  return {
    depth: 0,
    continues: false,
    operandExpected: true,
    nameContext: 'bare',
    commandName: false,
    parameterBinding: parameters,
  };
}

function rubyValue(state: RubyCodeState): void {
  state.continues = false;
  state.operandExpected = false;
  state.nameContext = 'bare';
  state.commandName = false;
}

function rubyCommandArgument(content: string, at: number, state: RubyCodeState): boolean {
  return (
    state.commandName &&
    /[ \t]/.test(content[at - 1] ?? '') &&
    !/[=\s]/.test(content[at + 1] ?? ' ')
  );
}

/** One code token, shared by endless expressions and code inside literal interpolation.
 *  The caller handles literals before their punctuation can reach this depth counter. */
function rubyCodeToken(
  content: string,
  at: number,
  state: RubyCodeState,
  locals: RubyLocals,
  parameters = false,
): number {
  const c = content[at]!;
  if (c === '?' && state.operandExpected && content[at + 1] && !/\s/.test(content[at + 1]!)) {
    let end = at + 1;
    for (
      let prefix = /^\\(?:[CM]-|c)/.exec(content.slice(end));
      prefix;
      prefix = /^\\(?:[CM]-|c)/.exec(content.slice(end))
    )
      end += prefix[0].length;
    if (content[end] === '\\') end += 1;
    rubyValue(state);
    return end + codePointAt(content, end).length;
  }
  if (RUBY_NAME_START.test(c)) {
    let end = at + 1;
    while (end < content.length && RUBY_NAME_CHAR.test(content[end]!)) end += 1;
    const suffix = content[end];
    if (suffix === '?' || (suffix === '!' && !['=', '~'].includes(content[end + 1] ?? '')))
      end += 1;
    const word = content.slice(at, end);
    state.continues = state.nameContext === 'bare' && RUBY_PREFIX_OPERATORS.has(word);
    if (state.parameterBinding) locals.add(word);
    if (
      state.nameContext === 'bare' &&
      /^[ \t]*(?:=(?!=|~|>)|(?:[-+*/%&|^]|<<|>>|\*\*|&&|\|\|)=)/.test(content.slice(end))
    )
      locals.add(word);
    state.commandName =
      !state.continues &&
      (state.nameContext === 'receiver' ||
        (state.nameContext !== 'value' &&
          !/[0-9]/.test(content[at - 1] ?? '') &&
          !/^\p{Lu}/u.test(word) &&
          (state.nameContext === 'constant' || !locals.has(word)) &&
          !/^(?:true|false|nil|self|__FILE__|__LINE__|__ENCODING__|_[1-9])$/.test(word)));
    state.operandExpected = state.continues;
    state.nameContext = 'bare';
    return end;
  }
  if (c === '#') {
    const end = lineEnd(content, at, true);
    return end < 0 ? content.length : end;
  }
  if ('([{'.includes(c)) {
    state.depth += 1;
    rubyValue(state);
    state.operandExpected = true;
  } else if (')]}'.includes(c)) {
    state.depth = Math.max(0, state.depth - 1);
    rubyValue(state);
  } else if (c === '.' || c === ':' || c === '@' || c === '$') {
    state.nameContext =
      c === '.'
        ? 'receiver'
        : c === ':' && (content[at - 1] === ':' || content[at + 1] === ':')
          ? 'constant'
          : 'value';
    if (parameters && state.depth === 0 && c === ':') state.parameterBinding = false;
    state.commandName = false;
    state.continues = c === '.' || c === ':';
    state.operandExpected = c !== '.';
  } else if (!/\s/.test(c)) {
    if (parameters && state.depth === 0) {
      if (c === ',' || c === ';') state.parameterBinding = true;
      else if (c === '=') state.parameterBinding = false;
    }
    state.continues = /[-+*/%&|^,?=<>!~\\]/.test(c);
    state.operandExpected = state.continues;
    state.nameContext = 'bare';
    state.commandName = false;
  }
  return at + 1;
}

interface RubyLiteralFrame {
  mode: 'literal';
  open: string;
  close: string;
  paired: boolean;
  interpolates: boolean;
  regexp: boolean;
  options: boolean;
  depth: number;
  inClass: boolean;
  body: number;
  locals: RubyLocals;
}

function rubyPercentAt(content: string, at: number, locals: RubyLocals): RubyLiteralFrame | null {
  let open = at + 1;
  const type = /[qQwWiIrxs]/.test(content[open] ?? '') ? content[open++]! : '';
  const delimiter = content[open];
  if (!delimiter || /[A-Za-z0-9\u0080-\uFFFF]/.test(delimiter) || (!type && /\s/.test(delimiter)))
    return null;
  const close =
    ({ '(': ')', '[': ']', '{': '}', '<': '>' } as Record<string, string>)[delimiter] ?? delimiter;
  return {
    mode: 'literal',
    open: delimiter,
    close,
    paired: close !== delimiter,
    interpolates: !['q', 'w', 'i', 's'].includes(type),
    regexp: false,
    options: type === 'r',
    depth: 1,
    inClass: false,
    body: open + 1,
    locals,
  };
}

interface RubyBlockScope {
  close: '}' | 'end' | 'statement';
  depth: number;
  locals: RubyLocals;
  awaitingParameters: boolean;
  method?: {
    header: 'name' | 'receiver-name' | 'signature' | 'signature-done' | 'body';
    receiverLocals: RubyLocals;
    endingBase: number;
  };
}
interface RubyCodeFrame {
  mode: 'code';
  end: '}' | ')' | '|' | 'lambda-body' | 'method-body' | 'expression';
  state: RubyCodeState;
  locals: RubyLocals;
  scopes: RubyBlockScope[];
  endings: Array<{
    kind: 'block' | 'loop' | 'keyword' | 'method';
    depth: number;
    scope?: RubyBlockScope;
    header?: boolean;
  }>;
  lambda?: { depth: number; locals: RubyLocals; headerRead: boolean };
  parameters: boolean;
  statementStart: boolean;
  argumentlessControl: boolean;
}
function rubyCodeFrame(
  locals: RubyLocals,
  end: RubyCodeFrame['end'] = '}',
  parameters = end !== '}' && end !== 'expression',
): RubyCodeFrame {
  return {
    mode: 'code',
    end,
    state: rubyCodeState(parameters),
    locals,
    scopes: [],
    endings: [],
    parameters,
    statementStart: true,
    argumentlessControl: false,
  };
}
function rubyFrameLocals(frame: RubyCodeFrame): RubyLocals {
  return frame.scopes[frame.scopes.length - 1]?.locals ?? frame.locals;
}
function rubyCodeStart(frame: RubyCodeFrame): void {
  frame.state = { ...rubyCodeState(), depth: frame.state.depth };
  frame.statementStart = true;
  frame.argumentlessControl = false;
}

/** One advancing Ruby walk for endless expressions, literals and interpolation.
 *  Closures capture local names; method frames start with their own binding set. */
function rubyExpressionEnd(
  content: string,
  at: number,
  locals: RubyLocals,
  closesRegex: (open: number) => boolean,
  parameters = false,
): number {
  const frames: Array<RubyLiteralFrame | RubyCodeFrame> = [
    rubyCodeFrame(locals, 'expression', parameters),
  ];
  let cursor = at;
  while (cursor < content.length) {
    const frame = frames[frames.length - 1]!;
    const c = content[cursor]!;
    if (frame.mode === 'literal') {
      if (c === '\\') cursor = Math.min(content.length, cursor + 2);
      else if (frame.interpolates && content.startsWith('#{', cursor)) {
        frames.push(rubyCodeFrame(frame.locals));
        cursor += 2;
      } else {
        if (frame.regexp && c === '[') frame.inClass = true;
        else if (frame.regexp && c === ']') frame.inClass = false;
        if (frame.paired && c === frame.open) frame.depth += 1;
        else if (c === frame.close && !frame.inClass && --frame.depth === 0) {
          cursor += 1;
          if (frame.options) while (/[imoxnesu]/.test(content[cursor] ?? '')) cursor += 1;
          frames.pop();
          if (!frames.length) return cursor;
          const parent = frames[frames.length - 1]!;
          if (parent.mode === 'code') rubyValue(parent.state);
          continue;
        }
        cursor += 1;
      }
      continue;
    }
    const wordAt = RUBY_NAME_START.test(c)
      ? /^[\w\u0080-\uFFFF]+[!?]?/.exec(content.slice(cursor))?.[0]
      : undefined;
    let activeScope = frame.scopes[frame.scopes.length - 1];
    const statementBoundary =
      isLineTerminator(c, true) ||
      ';)]}'.includes(c) ||
      (wordAt === 'end' && frame.state.nameContext === 'bare');
    while (
      activeScope?.close === 'statement' &&
      activeScope.depth === frame.state.depth &&
      !frame.state.continues &&
      frame.endings.length === activeScope.method!.endingBase &&
      statementBoundary
    ) {
      frame.scopes.pop();
      activeScope = frame.scopes[frame.scopes.length - 1];
    }
    if (
      frame.end === 'expression' &&
      frame.state.depth === 0 &&
      !frame.state.continues &&
      frame.endings.length === 0 &&
      !frame.lambda &&
      isLineTerminator(c, true)
    )
      return cursor + (c === '\r' && content[cursor + 1] === '\n' ? 2 : 1);
    const methodBody =
      frame.end === 'method-body' &&
      frame.state.depth === 0 &&
      (c === ';' || (isLineTerminator(c, true) && !frame.state.continues));
    const lambdaBody =
      frame.end === 'lambda-body' &&
      frame.state.depth === 0 &&
      !frame.state.operandExpected &&
      (c === '{' || wordAt === 'do');
    if ((frame.state.depth === 0 && c === frame.end) || lambdaBody || methodBody) {
      frames.pop();
      if (!lambdaBody && !methodBody) cursor += 1;
      const parent = frames[frames.length - 1]!;
      if (parent.mode === 'code' && frame.parameters) {
        parent.state.operandExpected = true;
        parent.state.continues = false;
        parent.state.commandName = false;
      }
      continue;
    }
    const trivia = /\s/.test(c) || c === '#';
    // Optional control arguments may end before a postfix modifier. A real operand
    // (including a parenthesis/begin) or a hard newline ends that possibility.
    const controlModifier =
      frame.argumentlessControl &&
      frame.state.nameContext === 'bare' &&
      /^(?:if|unless|while|until)$/.test(wordAt ?? '');
    if (
      (isLineTerminator(c, true) && !frame.state.continues) ||
      (!trivia && !(c === '\\' && isLineTerminator(content[cursor + 1] ?? '', true)))
    )
      frame.argumentlessControl = false;
    const scope = frame.scopes[frame.scopes.length - 1];
    const method = scope?.method;
    if (scope && method && method.header !== 'body') {
      if ((method.header === 'name' || method.header === 'receiver-name') && !trivia) {
        if (method.header === 'name' && c === '(') {
          method.header = 'receiver-name';
          frames.push(rubyCodeFrame(method.receiverLocals, ')', false));
          cursor += 1;
          continue;
        }
        if (method.header === 'receiver-name' && c === '.') {
          cursor += 1;
          continue;
        }
        const head =
          /^(?:(?:self|[A-Za-z_\u0080-\uFFFF][\w\u0080-\uFFFF]*)[ \t]*(?:\.|::)[ \t]*)*(?:[A-Za-z_\u0080-\uFFFF][\w\u0080-\uFFFF]*[!?=]?|\[\]=?|<=>|===|==|!=|=~|!~|<=|>=|<<|>>|\*\*|[+\-*/%&|^~<>!]@?)/.exec(
            content.slice(cursor, cursor + MAX_PARAMS_CHARS),
          );
        method.header = 'signature';
        if (head) {
          cursor += head[0].length;
          rubyCodeStart(frame);
          continue;
        }
      } else if (method.header === 'signature' || method.header === 'signature-done') {
        if (isLineTerminator(c, true) || c === ';') method.header = 'body';
        else if (!trivia) {
          if (c === '(' && method.header === 'signature') {
            method.header = 'signature-done';
            frames.push(rubyCodeFrame(scope.locals, ')'));
            cursor += 1;
            continue;
          }
          const parenthesized = method.header === 'signature-done';
          method.header = 'body';
          if (c === '=' && !['=', '>'].includes(content[cursor + 1] ?? '')) {
            scope.close = 'statement';
            const ending = frame.endings.findLastIndex((ending) => ending.scope === scope);
            if (ending >= 0) frame.endings.splice(ending, 1);
            method.endingBase = frame.endings.length;
            cursor += 1;
            rubyCodeStart(frame);
            frame.state.continues = true;
            continue;
          }
          if (!parenthesized && c !== ';' && c !== '{' && wordAt !== 'end') {
            frames.push(rubyCodeFrame(scope.locals, 'method-body'));
            continue;
          }
        }
      }
    }
    if (scope?.awaitingParameters && !trivia) {
      scope.awaitingParameters = false;
      if (c === '|') {
        cursor += 1;
        if (content[cursor] === '|') {
          cursor += 1;
          rubyCodeStart(frame);
        } else frames.push(rubyCodeFrame(scope.locals, '|'));
        continue;
      }
    }
    if (frame.lambda && !frame.lambda.headerRead && !trivia) {
      frame.lambda.headerRead = true;
      if (c === '(') {
        frames.push(rubyCodeFrame(frame.lambda.locals, ')'));
        cursor += 1;
        continue;
      }
      if (c !== '{' && wordAt !== 'do') {
        frames.push(rubyCodeFrame(frame.lambda.locals, 'lambda-body'));
        continue;
      }
    }
    if (content.startsWith('->', cursor)) {
      frame.lambda = {
        depth: frame.state.depth,
        locals: rubyFrameLocals(frame).copy(),
        headerRead: false,
      };
      cursor += 2;
      frame.state.operandExpected = true;
      frame.state.continues = true;
      frame.state.commandName = false;
      frame.statementStart = false;
      continue;
    }
    const currentLocals = rubyFrameLocals(frame);
    const valueExpected =
      frame.state.operandExpected || rubyCommandArgument(content, cursor, frame.state);
    const percent =
      c === '%' && valueExpected ? rubyPercentAt(content, cursor, currentLocals) : null;
    const regexp = c === '/' && valueExpected && closesRegex(cursor);
    if (percent || c === "'" || c === '"' || c === '`' || regexp) {
      const literal: RubyLiteralFrame = percent ?? {
        mode: 'literal',
        open: c,
        close: c,
        paired: false,
        interpolates: c !== "'",
        regexp,
        options: regexp,
        depth: 1,
        inClass: false,
        body: cursor + 1,
        locals: currentLocals,
      };
      frames.push(literal);
      cursor = literal.body;
      frame.statementStart = false;
      continue;
    }
    const pending = frame.lambda?.depth === frame.state.depth ? frame.lambda : undefined;
    if (c === '{' && (pending || !frame.state.operandExpected)) {
      frame.scopes.push({
        close: '}',
        depth: frame.state.depth + 1,
        locals: pending?.locals ?? currentLocals.copy(),
        awaitingParameters: !pending,
      });
      if (pending) frame.lambda = undefined;
    }
    const previousDepth = frame.state.depth;
    const previousOperand = frame.state.operandExpected;
    const previousContext = frame.state.nameContext;
    const statementStart = frame.statementStart;
    cursor = rubyCodeToken(content, cursor, frame.state, rubyFrameLocals(frame), frame.parameters);
    if (c === '}' && scope?.close === '}' && scope.depth === previousDepth) frame.scopes.pop();
    const label = content[cursor] === ':' && content[cursor + 1] !== ':';
    if (wordAt && previousContext === 'bare' && !label) {
      const top = frame.endings[frame.endings.length - 1];
      if (wordAt === 'do') {
        if (top?.kind === 'loop' && top.header && top.depth === previousDepth) top.header = false;
        else {
          const block: RubyBlockScope = {
            close: 'end',
            depth: previousDepth,
            locals: pending?.locals ?? rubyFrameLocals(frame).copy(),
            awaitingParameters: !pending,
          };
          frame.scopes.push(block);
          frame.endings.push({ kind: 'block', depth: previousDepth, scope: block });
          if (pending) frame.lambda = undefined;
        }
        rubyCodeStart(frame);
      } else if (wordAt === 'end') {
        const ending = frame.endings.pop();
        if (ending?.scope) frame.scopes.splice(frame.scopes.lastIndexOf(ending.scope), 1);
        rubyValue(frame.state);
      } else if (/^(?:if|unless|while|until)$/.test(wordAt)) {
        if (!controlModifier && (previousOperand || statementStart))
          frame.endings.push({
            kind: /^(?:while|until)$/.test(wordAt) ? 'loop' : 'keyword',
            depth: previousDepth,
            header: true,
          });
        frame.state.operandExpected = true;
        frame.state.continues = true;
        frame.state.commandName = false;
      } else if (wordAt === 'def') {
        const method: RubyBlockScope = {
          close: 'end',
          depth: previousDepth,
          locals: new RubyLocals(),
          awaitingParameters: false,
          method: {
            header: 'name',
            endingBase: frame.endings.length,
            receiverLocals: rubyFrameLocals(frame),
          },
        };
        frame.scopes.push(method);
        frame.endings.push({ kind: 'method', depth: previousDepth, scope: method, header: true });
        rubyCodeStart(frame);
      } else if (/^(?:case|begin|for|class|module)$/.test(wordAt)) {
        frame.endings.push({
          kind: wordAt === 'for' ? 'loop' : 'keyword',
          depth: previousDepth,
          header: true,
        });
        rubyCodeStart(frame);
      } else if (/^(?:return|break|next|yield|redo|retry)$/.test(wordAt)) {
        rubyCodeStart(frame);
        frame.argumentlessControl = true;
        frame.statementStart = false;
      } else if (/^(?:then|else|elsif|when|rescue|ensure|in)$/.test(wordAt)) rubyCodeStart(frame);
    }
    if (isLineTerminator(c, true) && !frame.state.continues) {
      const top = frame.endings[frame.endings.length - 1];
      if (top?.header && top.depth === frame.state.depth) top.header = false;
      const statementDepth = frame.scopes[frame.scopes.length - 1]?.depth ?? 0;
      if (!frame.parameters && frame.state.depth === statementDepth) rubyCodeStart(frame);
    } else if (c === ';' && !frame.parameters) rubyCodeStart(frame);
    else if (
      !trivia &&
      !/^(?:do|begin|then|else|elsif|when|rescue|ensure|in|return|break|next|yield)$/.test(
        wordAt ?? '',
      )
    )
      frame.statementStart = false;
  }
  return content.length;
}

/** Modules named in a breadcrumb, the innermost kept: modules that never close would otherwise put
 *  every one of them on every method. */
const MAX_MODULE_DEPTH = 32;

/** Ruby's module is ancestry, while classes keep their established whole-class section.
 *  Indentation bounds these heuristic ranges; an endless def has no closing end of its own. */
function rubyRanges(content: string): SectionRange[] {
  const ranges: SectionRange[] = [];
  const { lines, offsets } = sourceLines(content);
  const closesRegex = regexClosers(content);
  const modules: Array<{ indent: number; name: string }> = [];
  for (let i = 0; i < lines.length;) {
    const line = lines[i]!;
    const indent = line.length - line.trimStart().length;
    if (
      RUBY_END.test(line.trim()) &&
      modules.length &&
      indent <= modules[modules.length - 1]!.indent
    ) {
      modules.pop();
      i += 1;
      continue;
    }
    const module = /^[ \t]*module[ \t]+([\w:]+)/.exec(line);
    if (module) {
      modules.push({ indent, name: clipName(module[1]!) });
      i += 1;
      continue;
    }
    const m = /^[ \t]*(def|class)[ \t]+((?:self\.)?\w+[!?=]?)/.exec(line);
    if (!m) {
      i += 1;
      continue;
    }
    const kind = m[1] === 'class' ? 'class' : 'function';
    const name = clipName(m[2]!);
    const tail = line.slice(m[0].length).trimStart();
    const close = tail.startsWith('(') ? parenEnd(tail, 0) : 0;
    const endless = kind === 'function' && close !== null && /^\s*=(?!=|>)/.test(tail.slice(close));
    const startLine = i++;
    if (endless) {
      const expressionStart =
        offsets[startLine]! +
        line.length -
        tail.length +
        close! +
        tail.slice(close!).indexOf('=') +
        1;
      const parameters = tail.startsWith('(') ? tail.slice(1, close! - 1) : '';
      const locals = new RubyLocals();
      rubyExpressionEnd(parameters, 0, locals, regexClosers(parameters), true);
      const end = rubyExpressionEnd(content, expressionStart, locals, closesRegex);
      while (i < lines.length && offsets[i]! < end) i += 1;
    }
    while (!endless && i < lines.length) {
      const body = lines[i]!;
      if (!body.trim()) {
        i += 1;
        continue;
      }
      const bodyIndent = body.length - body.trimStart().length;
      const clause = !endless && bodyIndent === indent && RUBY_CLAUSE.test(body.trim());
      if (bodyIndent <= indent && !clause) break;
      i += 1;
    }
    if (
      !endless &&
      lines[i] !== undefined &&
      RUBY_END.test(lines[i]!.trim()) &&
      lines[i]!.length - lines[i]!.trimStart().length === indent
    )
      i += 1;
    ranges.push({
      sectionId: `${kind}-${name}`,
      start: offsets[startLine]!,
      end: offsets[i] ?? content.length,
      breadcrumb: [
        ...modules.slice(-MAX_MODULE_DEPTH).map((owner) => `module ${owner.name}`),
        `${kind} ${name}`,
      ],
    });
  }
  return ranges;
}

function goRanges(content: string): SectionRange[] {
  const code = maskNonCode(content, 'go');
  const ranges: SectionRange[] = [];
  const blockEnd = braceBlocks(code);
  // A signature is `\([^)]*\)[^{]*\{`: the next ')' and the next '{' after it, found by position,
  // as matching that from every head scans to the next of each.
  const funcRe = /func\s+(?:\(\w+\s+\*?\w+\)\s+)?(\w+)\s*\(/g;
  const closeParen = indexesOf(code, ')');
  const openBrace = indexesOf(code, '{');
  let match: RegExpExecArray | null;
  while ((match = funcRe.exec(code)) !== null) {
    const close = closeParen(funcRe.lastIndex);
    const brace = close < 0 ? -1 : openBrace(close + 1);
    // No later head can close either.
    if (brace < 0) break;
    const name = clipName(match[1]!);
    ranges.push({
      sectionId: `function-${name}`,
      start: match.index,
      end: blockEnd(brace)!,
      breadcrumb: [`function ${name}`],
    });
    funcRe.lastIndex = brace + 1;
  }
  return ranges;
}

/** Where a `fn` head with its optional `pub ` and `async ` starts, never back past `floor`. */
function rustFnStart(code: string, at: number, floor: number): number {
  let start = at;
  for (const word of ['async', 'pub']) {
    let end = start;
    while (end > floor && /\s/.test(code[end - 1]!)) end -= 1;
    if (end < start && end - word.length >= floor && code.startsWith(word, end - word.length)) {
      start = end - word.length;
    }
  }
  return start;
}

/** Index after the whitespace that starts at `at`. */
function skipSpace(code: string, at: number): number {
  while (/\s/.test(code[at] ?? '')) at += 1;
  return at;
}

function rustRanges(content: string): SectionRange[] {
  const code = maskNonCode(content, 'rust');
  const ranges: SectionRange[] = [];
  const blockEnd = braceBlocks(code);
  let match: RegExpExecArray | null;

  // `fn name<..>(..)..{`, read by position for the reason given in goRanges.
  const fnRe = /fn\s+(\w+)\s*/g;
  const closeAngle = indexesOf(code, '>');
  const closeParen = indexesOf(code, ')');
  const openBrace = indexesOf(code, '{');
  const afterSpace = lastOnly((at: number) => skipSpace(code, at));
  let floor = 0;
  while ((match = fnRe.exec(code)) !== null) {
    let at = fnRe.lastIndex;
    if (code[at] === '<') {
      const angle = closeAngle(at + 1);
      if (angle >= 0) at = afterSpace(angle + 1);
    }
    const close = code[at] === '(' ? closeParen(at + 1) : -1;
    const brace = close < 0 ? -1 : openBrace(close + 1);
    if (brace < 0) {
      // A later head may start inside this one, and its generics end before this one's do.
      fnRe.lastIndex = match.index + 1;
      continue;
    }
    const name = clipName(match[1]!);
    ranges.push({
      sectionId: `function-${name}`,
      start: rustFnStart(code, match.index, floor),
      end: blockEnd(brace)!,
      breadcrumb: [`function ${name}`],
    });
    floor = brace + 1;
    fnRe.lastIndex = floor;
  }

  const implRe = /impl\s+/g;
  const tailRe = /(\w+)(?:\s+for\s+\w+)?\s*\{/y;
  const implTail = lastOnly((at: number) => {
    tailRe.lastIndex = at;
    const tail = tailRe.exec(code);
    return tail ? { name: tail[1]!, end: tailRe.lastIndex } : null;
  });
  while ((match = implRe.exec(code)) !== null) {
    let at = implRe.lastIndex;
    if (code[at] === '<') {
      const angle = closeAngle(at + 1);
      if (angle >= 0 && /\s/.test(code[angle + 1] ?? '')) at = afterSpace(angle + 1);
    }
    const tail = implTail(at);
    if (!tail) {
      implRe.lastIndex = match.index + 1;
      continue;
    }
    const name = clipName(tail.name);
    ranges.push({
      sectionId: `impl-${name}`,
      start: match.index,
      end: blockEnd(tail.end - 1)!,
      breadcrumb: [`impl ${name}`],
    });
    implRe.lastIndex = tail.end;
  }

  return ranges;
}

/** The ranges holding a finer one: a range starting later that ends no later, or one from the same
 *  start that ends sooner. Sorted once, as comparing every pair is quadratic in the matches. */
function holdingRanges(ranges: SectionRange[]): Set<SectionRange> {
  const sorted = [...ranges].sort((a, b) => a.start - b.start);
  const holding = new Set<SectionRange>();
  let laterEnd = Infinity;
  for (let hi = sorted.length; hi > 0;) {
    let lo = hi - 1;
    while (lo > 0 && sorted[lo - 1]!.start === sorted[lo]!.start) lo -= 1;
    let sameEnd = Infinity;
    for (let i = lo; i < hi; i += 1) sameEnd = Math.min(sameEnd, sorted[i]!.end);
    for (let i = lo; i < hi; i += 1) {
      if (laterEnd <= sorted[i]!.end || sameEnd < sorted[i]!.end) holding.add(sorted[i]!);
    }
    laterEnd = Math.min(laterEnd, sameEnd);
    hi = lo;
  }
  return holding;
}

/** Turn matched ranges into a section list that COVERS the whole file: matched
 *  constructs keep their own ids, and every span between them is emitted as a
 *  `chunk-<n>` gap section. This is what stops a file whose regexes matched
 *  nothing (73% of legacy .js in the measured index) from being cut at a fixed
 *  offset — such a file is simply one big gap section that `chunkSection` splits
 *  normally.
 *
 *  A range that strictly contains another is dropped in favour of the finer one,
 *  so a class yields its methods rather than one duplicate copy of both.
 *
 *  A short span joins the section before it when it continues that section's last
 *  line, holds no word character or ends the file, else the section after it, bar
 *  the closing lines it starts with, which stay with the section they close. */
export function assembleSections(content: string, ranges: SectionRange[]): RagSection[] {
  const holding = holdingRanges(ranges);
  const kept = ranges.filter((r) => !holding.has(r));
  kept.sort((a, b) => a.start - b.start || a.end - b.end);

  const slices: Array<{ sectionId: string; breadcrumb: string[]; from: number; to: number }> = [];
  let cursor = 0;
  let gapIndex = 0;

  const placeGap = (from: number, to: number, hasNext: boolean): number => {
    const text = content.slice(from, to);
    const length = text.trim().length;
    if (length === 0) return to;
    if (length >= MIN_GAP_CHARS) {
      slices.push({ sectionId: `chunk-${gapIndex}`, breadcrumb: [], from, to });
      gapIndex += 1;
      return to;
    }
    const previous = slices[slices.length - 1];
    const continuesLine =
      !isLineTerminator(content[from - 1] ?? '', false) &&
      !/^[ \t]*(?:\r\n|[\r\n\u2028\u2029])/.test(text);
    if (previous && (!hasNext || continuesLine || !/[\p{L}\p{N}_]/u.test(text))) {
      previous.to = from + text.trimEnd().length;
      return to;
    }
    const closing = previous ? CLOSING_LINES.exec(text)![0] : '';
    if (previous && closing.trim() !== '') previous.to = from + closing.trimEnd().length;
    return from + text.length - text.slice(closing.length).trimStart().length;
  };

  for (const r of kept) {
    // A comment run that reaches back into the previous section stays out of this one.
    const from =
      r.commentStart !== undefined && r.commentStart >= cursor ? r.commentStart : r.start;
    // Partial overlaps (a regex that ran past its construct) would double-index
    // the shared bytes; skip the later range rather than emit them twice.
    if (from < cursor) continue;
    const start = placeGap(cursor, from, true);
    slices.push({
      sectionId: safeSectionId(r.sectionId),
      breadcrumb: r.breadcrumb,
      from: start,
      to: r.end,
    });
    cursor = r.end;
  }
  placeGap(cursor, content.length, false);

  return uniqueSectionIds(
    slices.map(({ sectionId, breadcrumb, from, to }) => ({
      sectionId,
      content: content.slice(from, to),
      breadcrumb,
    })),
  );
}

export function extractCodeSections(content: string, filePath: string): RagSection[] {
  const ext = path.extname(filePath).toLowerCase();
  const lang = CODE_EXTENSIONS[ext];
  let ranges: SectionRange[];
  switch (lang) {
    case 'php':
      ranges = phpRanges(content);
      break;
    case 'javascript':
    case 'typescript':
    case 'tsx':
    case 'java':
      // Java shares this reader, but its constructors and synchronized blocks are not object members.
      // .js/.cjs are scripts (Annex B `<!--` comments); .mjs is a module (top-level await).
      // Vue/Svelte keep their existing script reader: the whole file is not JSX.
      ranges = jsRanges(
        content,
        lang !== 'java',
        ext === '.js' || ext === '.cjs' ? 'script' : ext === '.mjs' ? 'module' : 'js',
        ext === '.tsx' ? 'tsx' : JSX_EXTENSIONS.has(ext),
      );
      break;
    case 'python':
      ranges = pythonRanges(content);
      break;
    case 'ruby':
      ranges = rubyRanges(content);
      break;
    case 'go':
      ranges = goRanges(content);
      break;
    case 'rust':
      ranges = rustRanges(content);
      break;
    default:
      ranges = [];
  }
  return assembleSections(content, ranges);
}

/* ------------------------------------------------------------------ */
/* Section → chunks                                                    */
/* ------------------------------------------------------------------ */

const DEFAULT_MAX_SIZE = 2000;
const DEFAULT_OVERLAP = 200;

export interface ChunkOptions {
  /** Context line prepended to EVERY chunk, e.g.
   *  "modules/foo/foo.module > class Foo > function bar". Omitting it produces
   *  output byte-identical to the header-less form. */
  header?: string;
  maxSize?: number;
  overlap?: number;
}

const headerLine = (header: string | undefined): string => (header ? `[${header}]\n\n` : '');

/** The text of a section's chunks, without headers: windows of `maxSize` that overlap. */
function sectionBodies(section: RagSection, maxSize: number, overlap: number): string[] {
  const trimmed = section.content.trim();
  if (trimmed.length === 0) return [];
  if (trimmed.length <= maxSize) return [trimmed];

  const bodies: string[] = [];
  const lineBreaks: Span[] = [];
  const paragraphBreaks: Span[] = [];
  let previous: Span | undefined;
  for (const match of trimmed.matchAll(/\r\n|[\r\n\u2028\u2029]/g)) {
    const span: Span = [match.index, match.index + match[0].length];
    lineBreaks.push(span);
    if (previous?.[1] === span[0]) paragraphBreaks.push([previous[0], span[1]]);
    previous = span;
  }
  const lastBreak = (breaks: Span[], limit: number): Span | undefined => {
    let lo = 0;
    let hi = breaks.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (breaks[mid]![0] <= limit) lo = mid + 1;
      else hi = mid;
    }
    return breaks[lo - 1];
  };
  let start = 0;
  while (start < trimmed.length) {
    const end = Math.min(trimmed.length, start + maxSize);
    let splitAt = end;
    // Prefer splitting at paragraph break
    if (end < trimmed.length) {
      const paragraph = lastBreak(paragraphBreaks, end);
      const line = lastBreak(lineBreaks, end);
      if (paragraph && paragraph[0] > start + maxSize / 2) splitAt = paragraph[1];
      else if (line && line[0] > start + maxSize / 2) splitAt = line[1];
      else {
        // Searched only where it may cut: a backward search of the whole text from each chunk is
        // quadratic on one long line.
        const from = Math.floor(start + maxSize / 2) + 1;
        const sentBreak = trimmed.slice(from, end + 2).lastIndexOf('. ');
        if (sentBreak >= 0) splitAt = from + sentBreak + 2;
      }
      // Never put half of a CRLF on either side of a cut.
      if (trimmed[splitAt - 1] === '\r' && trimmed[splitAt] === '\n') splitAt -= 1;
    }

    bodies.push(trimmed.slice(start, splitAt));

    if (splitAt >= trimmed.length) break;
    // Step back by `overlap`, but never to or before the current start. The old
    // guard compared an absolute offset against a chunk LENGTH, which silently
    // dropped the overlap on the first chunk and only avoided looping by luck.
    // Multi-chunk sections are the norm now, so the guard has to actually hold.
    start = Math.max(splitAt - overlap, start + 1);
    if (trimmed[start - 1] === '\r' && trimmed[start] === '\n') start += 1;
  }

  return bodies;
}

// The header rides INSIDE content: it is what the agent reads in a hit, and it
// is indexed into content_tsv, so the lexical half of the RRF fusion can match
// a heading or path term the body itself never spells out.
function toChunks(sectionId: string, header: string, bodies: string[]): RagChunk[] {
  return bodies.map((body, chunkIndex) => {
    const content = header + body;
    return { sectionId, chunkIndex, content, chunkHash: computeChunkHash(content) };
  });
}

export function chunkSection(section: RagSection, opts: ChunkOptions = {}): RagChunk[] {
  const bodies = sectionBodies(
    section,
    opts.maxSize ?? DEFAULT_MAX_SIZE,
    opts.overlap ?? DEFAULT_OVERLAP,
  );
  return toChunks(section.sectionId, headerLine(opts.header), bodies);
}

/** A file's chunks each repeat their section's header, so one long name over many small sections is
 *  far more text than the file: what a file's headers may add is capped, and the sections past the
 *  cap are chunked without one. MEASURED: of 25,364 source and markdown files, none had headers of 8
 *  characters for each of its own, so real files do not reach the base. */
const HEADER_CHARS_BASE = 1_000_000;
const HEADER_CHARS_PER_CHAR = 8;

/** The chunks of one file's sections, each under its context header rooted at `root`. */
export function chunkSections(root: string, sections: RagSection[]): RagChunk[] {
  let spare = HEADER_CHARS_BASE;
  for (const section of sections) spare += HEADER_CHARS_PER_CHAR * section.content.length;
  const chunks: RagChunk[] = [];
  for (const section of sections) {
    const bodies = sectionBodies(section, DEFAULT_MAX_SIZE, DEFAULT_OVERLAP);
    let header = '';
    if (spare > 0) {
      const line = headerLine(contextHeader(root, section.breadcrumb));
      spare -= line.length * bodies.length;
      if (spare >= 0) header = line;
    }
    chunks.push(...toChunks(section.sectionId, header, bodies));
  }
  return chunks;
}

/* ------------------------------------------------------------------ */
/* Per-file budget                                                     */
/* ------------------------------------------------------------------ */

/** Context header for a chunk: the source root (a repo-relative path, or a
 *  global KB entry's title — never that store's synthetic filename) followed by
 *  the section's structural ancestry. */
export function contextHeader(root: string, breadcrumb: string[]): string {
  const parts = [root, ...breadcrumb];
  // A global KB entry's H1 is usually its title verbatim, which would render as
  // "[Foo > Foo]" — no signal, and it eats the one context line a chunk gets.
  // Collapse any consecutive repeat rather than only the title/H1 pair.
  return parts.filter((p, i) => i === 0 || p !== parts[i - 1]).join(' > ');
}

export interface CappedChunks {
  chunks: RagChunk[];
  /** Chunks dropped by the per-file budget. Non-zero obliges the caller to log
   *  it: a silent cap is indistinguishable from full coverage. */
  dropped: number;
}

export function capChunks(chunks: RagChunk[], max = MAX_CHUNKS_PER_FILE): CappedChunks {
  if (chunks.length <= max) return { chunks, dropped: 0 };
  return { chunks: chunks.slice(0, max), dropped: chunks.length - max };
}

/** The production composition of one file's chunks, or null when the file exceeds its byte budget. */
export function chunkFileText(
  rel: string,
  text: string,
  kind: 'kb' | 'code',
  ownPaths: readonly string[],
): CappedChunks | null {
  const budget = fileBudget(rel, kind, ownPaths);
  if (Buffer.byteLength(text, 'utf8') > budget.maxBytes) return null;
  const sections =
    kind === 'kb' ? extractMarkdownSections(text, rel) : extractCodeSections(text, rel);
  return capChunks(chunkSections(rel, sections), budget.maxChunks);
}

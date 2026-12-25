/** Text that has to reach a markdown body as it is: paths, refs, command output. A leaf, so any
 *  writer can use it. */

/** `text` as an inline code span, so a form label can set a node title or a path
 *  apart from the prose around it. The fence is sized to the content because
 *  titles are written by people and agents: a one-backtick fence around a title
 *  that contains one ends the span early and spills markdown into the label. */
export function code(text: string): string {
  const fence = '`'.repeat(Math.max(0, ...[...text.matchAll(/`+/g)].map((m) => m[0].length)) + 1);
  const pad = text.startsWith('`') || text.endsWith('`') ? ' ' : '';
  return `${fence}${pad}${text}${pad}${fence}`;
}

/** `text` as a fenced block for a form body, sized like `code()`: command output and specs
 *  hold ``` lines of their own, which end a fixed fence and render the rest as markdown. */
export function codeBlock(text: string, lang = ''): string {
  let longest = 0;
  for (const m of text.matchAll(/`+/g)) longest = Math.max(longest, m[0].length);
  const fence = '`'.repeat(Math.max(3, longest + 1));
  return `${fence}${lang}\n${text}\n${fence}`;
}

/** `code()` for text that may hold line breaks, shown on one line. Blank text gives ''. */
export function codeLine(text: string): string {
  const line = text.replace(/\s+/g, ' ').trim();
  return line ? code(line) : '';
}

/** `codeLine()` for one line, else a fenced block with a blank line on both sides, so that nothing
 *  written after it lands inside the fence. */
export function literal(text: string): string {
  const trimmed = text.trim();
  return /[\r\n]/.test(trimmed) ? `\n\n${codeBlock(trimmed)}\n\n` : codeLine(trimmed);
}

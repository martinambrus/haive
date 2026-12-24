/** Past this many added plus removed lines the search for a minimal diff stops, since it costs the
 * square of the distance: the changed middle is then listed as removed and added whole. */
export const MAX_EDIT_DISTANCE = 4096;
/** The same stop on matched-line steps over all diagonals: repetitive files make each one as long as
 * the file. */
export const MAX_SNAKE_STEPS = 64 * 1024 * 1024;

const CONTEXT = 5;
/** Changes separated by at most this many unchanged lines share a hunk. */
const MERGE_GAP = 2 * CONTEXT;

export type DiffBounds = { maxEditDistance?: number; maxSnakeSteps?: number };

type Tag = ' ' | '-' | '+';
type Op = { tag: Tag; line: string };

/** The terminator stays part of its line, so CRLF and a missing final newline are differences. */
const toLines = (text: string): string[] => (text === '' ? [] : text.split(/(?<=\n)/));

/** Myers' shortest edit script over line ids, or null past a bound. */
function editScript(a: Int32Array, b: Int32Array, bounds: DiffBounds): Tag[] | null {
  const n = a.length;
  const m = b.length;
  if (Math.abs(n - m) > (bounds.maxEditDistance ?? MAX_EDIT_DISTANCE)) return null;
  const max = Math.min(n + m, bounds.maxEditDistance ?? MAX_EDIT_DISTANCE);
  let steps = bounds.maxSnakeSteps ?? MAX_SNAKE_STEPS;
  const offset = max + 1;
  const v = new Int32Array(2 * max + 3);
  // trace[d][(k + d) / 2] is the furthest x reached on diagonal k with d edits.
  const trace: Int32Array[] = [];
  let distance = -1;
  for (let d = 0; d <= max && distance < 0; d++) {
    const row = new Int32Array(d + 1);
    for (let k = -d; k <= d; k += 2) {
      const down = k === -d || (k !== d && v[offset + k - 1]! < v[offset + k + 1]!);
      let x = d === 0 ? 0 : down ? v[offset + k + 1]! : v[offset + k - 1]! + 1;
      let y = x - k;
      const from = x;
      while (x < n && y < m && a[x] === b[y]) {
        x++;
        y++;
      }
      steps -= x - from;
      if (steps < 0) return null;
      v[offset + k] = x;
      row[(k + d) / 2] = x;
      if (x >= n && y >= m) {
        distance = d;
        break;
      }
    }
    trace.push(row);
  }
  if (distance < 0) return null;
  const tags: Tag[] = [];
  let x = n;
  let y = m;
  for (let d = distance; d > 0; d--) {
    const k = x - y;
    const prev = trace[d - 1]!;
    const at = (diagonal: number) => prev[(diagonal + d - 1) / 2]!;
    const down = k === -d || (k !== d && at(k - 1) < at(k + 1));
    const prevX = at(down ? k + 1 : k - 1);
    const startX = down ? prevX : prevX + 1;
    for (; x > startX; x--, y--) tags.push(' ');
    tags.push(down ? '+' : '-');
    if (down) y--;
    else x--;
  }
  for (; x > 0; x--) tags.push(' ');
  return tags.reverse();
}

/** The whole file as context, removed and added lines; within a change, removals come first. */
function lineOps(base: string[], result: string[], bounds: DiffBounds): Op[] {
  let head = 0;
  while (head < base.length && head < result.length && base[head] === result[head]) head++;
  let tail = 0;
  while (
    tail < base.length - head &&
    tail < result.length - head &&
    base[base.length - 1 - tail] === result[result.length - 1 - tail]
  )
    tail++;
  const ids = new Map<string, number>();
  const idsOf = (lines: string[]) =>
    Int32Array.from(lines, (line) => {
      let id = ids.get(line);
      if (id === undefined) ids.set(line, (id = ids.size));
      return id;
    });
  const a = base.slice(head, base.length - tail);
  const b = result.slice(head, result.length - tail);
  // Past a bound the diff is still valid, only not minimal.
  const tags = editScript(idsOf(a), idsOf(b), bounds) ?? [
    ...a.map((): Tag => '-'),
    ...b.map((): Tag => '+'),
  ];
  const ops: Op[] = [];
  for (let i = 0; i < head; i++) ops.push({ tag: ' ', line: base[i]! });
  let removed: Op[] = [];
  let added: Op[] = [];
  const flush = () => {
    for (const op of removed) ops.push(op);
    for (const op of added) ops.push(op);
    removed = [];
    added = [];
  };
  let x = 0;
  let y = 0;
  for (const tag of tags) {
    if (tag === '-') removed.push({ tag, line: a[x++]! });
    else if (tag === '+') added.push({ tag, line: b[y++]! });
    else {
      flush();
      ops.push({ tag, line: a[x++]! });
      y++;
    }
  }
  flush();
  for (let i = base.length - tail; i < base.length; i++) ops.push({ tag: ' ', line: base[i]! });
  return ops;
}

/** git's form of a hunk range: an empty side names the line before it. */
const range = (before: number, count: number): string =>
  count === 1 ? `${before + 1}` : `${count === 0 ? before : before + 1},${count}`;

/** Unified diff of one file (`base: null` is an added file). */
export function unifiedDiff(
  path: string,
  base: string | null,
  result: string,
  bounds: DiffBounds = {},
): string {
  const ops = lineOps(toLines(base ?? ''), toLines(result), bounds);
  const out = [`--- ${base === null ? '/dev/null' : `a/${path}`}\n+++ b/${path}\n`];
  const changes: number[] = [];
  ops.forEach((op, i) => {
    if (op.tag !== ' ') changes.push(i);
  });
  let at = 0;
  let oldBefore = 0;
  let newBefore = 0;
  const skipTo = (end: number) => {
    for (; at < end; at++) {
      if (ops[at]!.tag !== '+') oldBefore++;
      if (ops[at]!.tag !== '-') newBefore++;
    }
  };
  for (let i = 0; i < changes.length; i++) {
    const first = changes[i]!;
    while (i + 1 < changes.length && changes[i + 1]! - changes[i]! - 1 <= MERGE_GAP) i++;
    skipTo(Math.max(at, first - CONTEXT));
    const hunk = ops.slice(at, changes[i]! + CONTEXT + 1);
    const oldCount = hunk.filter((op) => op.tag !== '+').length;
    const newCount = hunk.filter((op) => op.tag !== '-').length;
    out.push(`@@ -${range(oldBefore, oldCount)} +${range(newBefore, newCount)} @@\n`);
    for (const { tag, line } of hunk)
      out.push(line.endsWith('\n') ? tag + line : `${tag}${line}\n\\ No newline at end of file\n`);
  }
  return out.join('');
}

export type ReportInvalidCode = 'malformed' | 'unsupported' | 'limit' | 'incomplete';

/** The message never carries report text: the report is written by contestant-influenced code. */
export class ReportInvalid extends Error {
  readonly code: ReportInvalidCode;
  constructor(code: ReportInvalidCode) {
    super(`Report invalid: ${code}`);
    this.name = 'ReportInvalid';
    this.code = code;
  }
}

export type JunitStatus = 'passed' | 'failed' | 'skipped';
export type JunitCase = {
  file: string | null;
  name: string;
  status: JunitStatus;
  /** The case's file lies outside the mount, as an inherited or trait test method's can. */
  outside?: true;
};
export type JunitOptions = {
  mountRoot: string;
  maxBytes?: number;
  maxCases?: number;
  maxDepth?: number;
};

const DEFAULT_MAX_BYTES = 4 * 1024 * 1024;
const DEFAULT_MAX_CASES = 20_000;
const DEFAULT_MAX_DEPTH = 32;
const SUITE_PARENTS = new Set(['testsuites', 'testsuite']);
const IGNORED_CHILDREN = new Set(['system-out', 'system-err', 'properties']);
const NAME = /[A-Za-z_][A-Za-z0-9_.:-]*/y;
const SPACE = /[ \t\r\n]+/y;
const ENTITY = /&(?:(amp|lt|gt|quot|apos)|#([0-9]{1,7})|#x([0-9a-fA-F]{1,6}));/y;
const NAMED: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
const BAD_CHARS = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/;

const fail = (code: ReportInvalidCode): never => {
  throw new ReportInvalid(code);
};

function validCodePoint(cp: number): boolean {
  return (
    cp === 0x9 ||
    cp === 0xa ||
    cp === 0xd ||
    (cp >= 0x20 && cp <= 0xd7ff) ||
    (cp >= 0xe000 && cp <= 0xfffd) ||
    (cp >= 0x10000 && cp <= 0x10ffff)
  );
}

function decode(text: string): string {
  let out = '';
  let from = 0;
  for (let at = text.indexOf('&'); at >= 0; at = text.indexOf('&', from)) {
    out += text.slice(from, at);
    ENTITY.lastIndex = at;
    const m = ENTITY.exec(text);
    if (!m) return fail('malformed');
    if (m[1]) out += NAMED[m[1]]!;
    else {
      const cp = m[2] !== undefined ? Number(m[2]) : parseInt(m[3]!, 16);
      if (!validCodePoint(cp)) return fail('malformed');
      out += String.fromCodePoint(cp);
    }
    from = at + m[0].length;
  }
  return out + text.slice(from);
}

type Frame = {
  name: string;
  attrs: Map<string, string>;
  children: string[];
  cases: number;
};

function matchAt(re: RegExp, xml: string, pos: number): string | null {
  re.lastIndex = pos;
  const m = re.exec(xml);
  return m ? m[0] : null;
}

function readAttrs(
  xml: string,
  start: number,
  stop: (pos: number) => boolean,
): {
  attrs: Map<string, string>;
  pos: number;
} {
  const attrs = new Map<string, string>();
  let pos = start;
  for (;;) {
    const space = matchAt(SPACE, xml, pos);
    if (stop(pos + (space?.length ?? 0))) return { attrs, pos: pos + (space?.length ?? 0) };
    if (space === null) return fail('malformed');
    pos += space.length;
    const key = matchAt(NAME, xml, pos);
    if (key === null) return fail('malformed');
    pos += key.length;
    pos += matchAt(SPACE, xml, pos)?.length ?? 0;
    if (xml[pos] !== '=') return fail('malformed');
    pos += 1;
    pos += matchAt(SPACE, xml, pos)?.length ?? 0;
    const quote = xml[pos];
    if (quote !== '"' && quote !== "'") return fail('malformed');
    const end = xml.indexOf(quote, pos + 1);
    if (end < 0) return fail('malformed');
    const raw = xml.slice(pos + 1, end);
    if (raw.includes('<')) return fail('malformed');
    if (attrs.has(key)) return fail('malformed');
    attrs.set(key, decode(raw));
    pos = end + 1;
  }
}

/** The path under the mount, or null for a well-formed absolute path outside it. */
function relativeFile(file: string, mountRoot: string): string | null {
  const mount = mountRoot.replace(/\/+$/, '');
  const inside = file.startsWith(`${mount}/`);
  if (!inside && (!file.startsWith('/') || file === mount)) return fail('malformed');
  const rel = file.slice(inside ? mount.length + 1 : 1);
  if (rel.split('/').some((part) => part === '' || part === '.' || part === '..'))
    return fail('malformed');
  return inside ? rel : null;
}

function statusOf(children: readonly string[]): JunitStatus {
  let skipped = false;
  for (const child of children) {
    if (IGNORED_CHILDREN.has(child)) continue;
    if (child === 'skipped') skipped = true;
    else return 'failed';
  }
  return skipped ? 'skipped' : 'passed';
}

export function parseJunit(xml: string, opts: JunitOptions): JunitCase[] {
  const maxBytes = opts.maxBytes ?? DEFAULT_MAX_BYTES;
  const maxCases = opts.maxCases ?? DEFAULT_MAX_CASES;
  const maxDepth = opts.maxDepth ?? DEFAULT_MAX_DEPTH;
  if (xml.length > maxBytes || Buffer.byteLength(xml) > maxBytes) fail('limit');
  if (BAD_CHARS.test(xml) || !xml.isWellFormed()) fail('malformed');

  const cases: JunitCase[] = [];
  const stack: Frame[] = [];
  let rootSeen = false;
  let pos = 0;

  if (xml.startsWith('<?xml') && /^<\?xml[ \t\r\n?]/.test(xml)) {
    const end = xml.indexOf('?>');
    if (end < 0) fail('malformed');
    const { attrs } = readAttrs(xml, 5, (at) => at >= end);
    const encoding = attrs.get('encoding');
    if (encoding !== undefined && encoding.toLowerCase() !== 'utf-8') fail('unsupported');
    pos = end + 2;
  }

  while (pos < xml.length) {
    const lt = xml.indexOf('<', pos);
    const text = xml.slice(pos, lt < 0 ? xml.length : lt);
    if (stack.length === 0) {
      if (/[^ \t\r\n]/.test(text)) fail('malformed');
    } else decode(text);
    if (lt < 0) break;
    pos = lt;

    if (xml.startsWith('<!--', pos)) {
      const end = xml.indexOf('-->', pos + 4);
      if (end < 0 || xml.slice(pos + 4, end).includes('--')) fail('malformed');
      pos = end + 3;
    } else if (xml.startsWith('<![CDATA[', pos)) {
      const end = xml.indexOf(']]>', pos + 9);
      if (end < 0 || stack.length === 0) fail('malformed');
      pos = end + 3;
    } else if (xml.startsWith('<!', pos) || xml.startsWith('<?', pos)) {
      fail('unsupported');
    } else if (xml.startsWith('</', pos)) {
      const name = matchAt(NAME, xml, pos + 2);
      const frame = stack[stack.length - 1];
      if (name === null || !frame || frame.name !== name) fail('malformed');
      let at = pos + 2 + name!.length;
      at += matchAt(SPACE, xml, at)?.length ?? 0;
      if (xml[at] !== '>') fail('malformed');
      pos = at + 1;
      stack.pop();
      finish(frame!);
    } else {
      const name = matchAt(NAME, xml, pos + 1);
      if (name === null) fail('malformed');
      const { attrs, pos: after } = readAttrs(
        xml,
        pos + 1 + name!.length,
        (at) => xml[at] === '>' || xml.startsWith('/>', at),
      );
      const selfClosing = xml[after] === '/';
      pos = after + (selfClosing ? 2 : 1);
      if (stack.length === 0) {
        if (rootSeen) fail('malformed');
        rootSeen = true;
      }
      // A suite counts only at the root or under another suite, `testsuites` only as the root:
      // in output or properties either is text.
      const parent = stack[stack.length - 1]?.name;
      if (name === 'testsuites' && stack.length > 0) fail('malformed');
      if (name === 'testsuite' && parent !== undefined && !SUITE_PARENTS.has(parent))
        fail('malformed');
      if (stack.length + 1 > maxDepth) fail('limit');
      stack[stack.length - 1]?.children.push(name!);
      stack.push({ name: name!, attrs, children: [], cases: 0 });
      if (selfClosing) finish(stack.pop()!);
    }
  }
  if (stack.length > 0 || !rootSeen) fail('malformed');
  if (cases.length === 0) fail('incomplete');
  return cases;

  function finish(frame: Frame): void {
    if (frame.name === 'testcase') {
      // A testcase counts only under a testsuite: nested in output or properties it is text.
      if (stack[stack.length - 1]?.name !== 'testsuite') fail('malformed');
      const name = frame.attrs.get('name');
      if (name === undefined) fail('malformed');
      if (cases.length >= maxCases) fail('limit');
      const file = frame.attrs.get('file');
      const rel = file === undefined ? null : relativeFile(file, opts.mountRoot);
      cases.push({
        file: rel,
        name: name!,
        status: statusOf(frame.children),
        ...(file !== undefined && rel === null ? { outside: true as const } : {}),
      });
      for (const outer of stack) outer.cases += 1;
    } else if (frame.name === 'testsuite' || frame.name === 'testsuites') {
      // The root's aggregate count is checked like a suite's: both frames count every nested case.
      const declared = frame.attrs.get('tests');
      if (declared !== undefined) {
        if (!/^[0-9]{1,9}$/.test(declared)) fail('malformed');
        if (Number(declared) !== frame.cases) fail('incomplete');
      }
    }
  }
}

export type TestOutcome = { id: string; status: JunitStatus };

const RANK: Record<JunitStatus, number> = { passed: 0, skipped: 1, failed: 2 };

export function outcomesFor(
  expected: readonly string[],
  cases: readonly JunitCase[],
): { tests: TestOutcome[]; missing: string[]; duplicated: string[] } {
  const tests: TestOutcome[] = [];
  const missing: string[] = [];
  const duplicated: string[] = [];
  const outside = cases.filter((c) => c.outside);
  for (const id of expected) {
    const at = id.indexOf('::');
    if (at < 0) {
      const inFile = cases.filter((c) => c.file === id);
      if (inFile.length === 0) missing.push(id);
      else
        tests.push({
          id,
          // An inherited or trait method may be this file's own: its failure fails the file.
          status: [...inFile, ...outside].reduce<JunitStatus>(
            (worst, c) => (RANK[c.status] > RANK[worst] ? c.status : worst),
            'passed',
          ),
        });
      continue;
    }
    const file = id.slice(0, at);
    const name = id.slice(at + 2);
    const hits = cases.filter((c) => c.file === file && c.name === name);
    if (hits.length === 0) missing.push(id);
    for (const hit of hits) tests.push({ id, status: hit.status });
    if (hits.length > 1) duplicated.push(id);
  }
  return { tests, missing, duplicated };
}

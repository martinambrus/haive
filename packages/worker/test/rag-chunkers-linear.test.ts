import { performance } from 'node:perf_hooks';
import { describe, expect, it } from 'vitest';
import {
  JSX_PROBE_CHARS_BASE,
  JSX_PROBE_CHARS_PER_CHAR,
  jsxProbeBudget,
  maskNonCode,
} from '../src/step-engine/steps/onboarding/_rag-chunkers.js';

const rep = (unit: string, chars: number): string =>
  unit.repeat(Math.ceil(chars / unit.length)).slice(0, chars);

/** The least of three runs, in ms: the work itself, not the pauses around it. */
function best(run: () => void): number {
  let least = Infinity;
  for (let i = 0; i < 3; i += 1) {
    const from = performance.now();
    run();
    least = Math.min(least, performance.now() - from);
  }
  return least;
}

/** Four times the input takes about four times as long when linear and sixteen when quadratic. A
 *  ratio of two runs, so a loaded runner slows both sides alike. */
function expectLinear(chars: number, run: (chars: number) => void): void {
  run(chars);
  const small = best(() => run(chars));
  const large = best(() => run(4 * chars));
  expect(large).toBeLessThan(10 * Math.max(small, 5));
}

describe('maskNonCode on text that once took quadratic time', () => {
  it.each([
    ['escaped single quotes', "\\'", 'js'],
    ['escaped double quotes', '\\"', 'js'],
    ['text blocks that never close', 'a\\"""\n', 'java'],
  ] as const)('scales linearly over %s', (_name, unit, syntax) => {
    expectLinear(20_000, (chars) => void maskNonCode(rep(unit, chars), syntax));
  });

  // A probe that never closes reads a whole window, so this cost is a constant per '<', not a power
  // of the file: the budget caps it, and plain text of the same size is the yardstick.
  it.each([
    ['generic arrows that never close', '=<T,>('],
    ['tags that never close', '=<a '],
    ['generic arrows followed by JSX', `=<T,>(<a>${'{0}'.repeat(1_300)}</a>`],
  ])('keeps %s within a constant factor of plain TSX', (_name, unit) => {
    const plain = rep('const a = 1;\n', 40_000);
    const hostile = rep(unit, 40_000);
    maskNonCode(plain, 'js', 'tsx');
    const benign = best(() => void maskNonCode(plain, 'js', 'tsx'));
    const worst = best(() => void maskNonCode(hostile, 'js', 'tsx'));
    expect(worst).toBeLessThan(100 * Math.max(benign, 5));
  });
});

describe('the JSX probe budget', () => {
  it('is the named constants', () => {
    expect(JSX_PROBE_CHARS_BASE).toBe(262_144);
    expect(JSX_PROBE_CHARS_PER_CHAR).toBe(8);
    expect(jsxProbeBudget(1_000)).toBe(262_144 + 8_000);
  });

  it('reads a "<" as an operator once it is spent', () => {
    const src = "const a = <p>it's</p>;";
    expect(maskNonCode(src, 'js', 'tsx')).toBe('const a = < >    </ >;');
    expect(maskNonCode(src, 'js', 'tsx', 0)).toBe(src);
  });

  it('is shared by every probe of a file', () => {
    const src = 'const a = <p>x y</p>;\nconst b = <p>y z</p>;';
    expect(maskNonCode(src, 'js', 'tsx', 1)).toBe('const a = < >   </ >;\nconst b = <p>y z</p>;');
  });
});

// Expected values are what the quadratic lexer produced for the same text.
describe('maskNonCode on adversarial text', () => {
  it.each<[string, string, 'js' | 'java', boolean | 'tsx', string]>([
    [
      'an escaped quote inside a string',
      "var a = 'x\\' y;\nvar b = 'ok';",
      'js',
      false,
      "var a = 'x\\' y;\nvar b = 'ok';",
    ],
    [
      'strings that never close on their lines',
      'var a = "no end\\" { \\"\n{ x("q") }',
      'js',
      false,
      'var a = "no end\\" { \\"\n{ x("q") }',
    ],
    [
      'escaped quotes before a later string',
      "\\' \\' \\'\n'a b' \\' {",
      'js',
      false,
      "\\' \\' \\'\n'   ' \\' {",
    ],
    [
      'nested template literals',
      'var t = `a ${ `b ${ "}" } c` } d`; f({ });',
      'js',
      false,
      'var t = `                       `; f({ });',
    ],
    [
      'a division next to a regex',
      'x = a /2/ 3; y = /[/]{2}/.test(s); z = b++ / 4;',
      'js',
      false,
      'x = a /2/ 3; y = /      /.test(s); z = b++ / 4;',
    ],
    [
      'a generic arrow with a default over JSX',
      'const f = <T,>(x: T = "}" as T) => { return <p>it\'s</p>; };',
      'js',
      'tsx',
      'const f = <T,>(x: T = " " as T) => { return < >    </ >; };',
    ],
    [
      'a constrained generic with a type predicate',
      'const g = <T extends object>(a: T): a is T => (a as any) < b;',
      'js',
      'tsx',
      'const g = <T extends object>(a: T): a is T => (a as any) < b;',
    ],
    [
      'generic arrows that never close, then literals',
      "=<T,>(=<T,>(=<T,>( 'x y' `z`",
      'js',
      'tsx',
      "=<T,>(=<T,>(=<T,>( '   ' ` `",
    ],
    [
      'JSX with an apostrophe in its text',
      '<a b={"}"}>don\'t {x /* } */} </a>;\nfoo("a b")',
      'js',
      'tsx',
      '<    {" "}>      {x /*   */} </ >;\nfoo("   ")',
    ],
    [
      'a Java text block with an escaped delimiter',
      'class A { String s = """\n a { \\""" b """; char c = \'\\\'\'; }',
      'java',
      false,
      'class A { String s = """\n            """; char c = \'  \'; }',
    ],
    [
      'Java text blocks that never close',
      'String t = """ x \\""" \\""" y { "z w" }',
      'java',
      false,
      'String t = """     ""   ""     "z w" }',
    ],
  ])('masks %s as before', (_name, src, syntax, jsx, expected) => {
    expect(maskNonCode(src, syntax, jsx)).toBe(expected);
  });
});

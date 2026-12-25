import { performance } from 'node:perf_hooks';
import { describe, expect, it } from 'vitest';
import {
  JSX_PROBE_CHARS_BASE,
  JSX_PROBE_CHARS_PER_CHAR,
  chunkFileText,
  chunkSection,
  extractCodeSections,
  extractMarkdownSections,
  jsxProbeBudget,
  maskNonCode,
} from '../src/step-engine/steps/onboarding/_rag-chunkers.js';

const rep = (unit: string, chars: number): string =>
  unit.repeat(Math.ceil(chars / unit.length)).slice(0, chars);
const pad = (head: string, unit: string, chars: number): string =>
  head + rep(unit, chars - head.length);
/** Sections as [id, breadcrumb, content] rows. */
const sections = (src: string, file: string) =>
  extractCodeSections(src, file).map((s) => [s.sectionId, s.breadcrumb.join(' > '), s.content]);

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

/** `growth` times the input takes about `growth` times as long when linear and `growth` squared times
 *  when quadratic. A ratio of two runs, so a loaded runner slows both sides alike. */
function expectLinear(chars: number, run: (chars: number) => void, growth = 4): void {
  run(chars);
  const small = best(() => run(chars));
  const large = best(() => run(growth * chars));
  expect(large).toBeLessThan(2.5 * growth * Math.max(small, 5));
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

describe('section readers on text that once took quadratic time', () => {
  it.each<[string, string, (chars: number) => string]>([
    ['blocks that never close', 'a.ts', (n) => rep('function a(){\n', n)],
    ['classes that never close', 'a.ts', (n) => rep('class A {\n', n)],
    ['a space run after a signature', 'a.ts', (n) => pad('function f()', ' ', n)],
    ['annotations that reach no =', 'a.ts', (n) => rep('const a:', n)],
    ['generics that reach no (', 'a.ts', (n) => rep('function a<', n)],
    ['a space run after a member key', 'a.ts', (n) => pad('{a: function', ' ', n)],
    ['a space run after an arrow brace', 'a.ts', (n) => pad('const f = () => {a', ' ', n)],
    ['a run of modifier lines', 'a.ts', (n) => rep('public\n', n)],
    ['many functions on one line', 'a.ts', (n) => rep('/*x*/function a(){}', n)],
    ['PHP blocks that never close', 'a.php', (n) => pad('<?php ', 'function a(){\n', n)],
    ['PHP class keywords', 'a.php', (n) => pad('<?php ', 'class ', n)],
    ['a PHP modifier run', 'a.php', (n) => pad('<?php ', 'public ', n)],
    ['a space run after a PHP function keyword', 'a.php', (n) => pad('<?php function', ' ', n)],
    ['line separators after a PHP name', 'a.php', (n) => pad('<?php function f', '\u2028', n)],
    ['Go heads that never close', 'a.go', (n) => rep('func a(', n)],
    ['Go blocks that never close', 'a.go', (n) => rep('func a(){\n', n)],
    ['Rust generics that never close', 'a.rs', (n) => rep('fn a<', n)],
    ['Rust impl blocks that never open', 'a.rs', (n) => rep('impl <', n)],
  ])('scales linearly over %s', (_name, file, build) => {
    expectLinear(20_000, (chars) => void extractCodeSections(build(chars), file));
  });
});

// Expected values are what the quadratic readers produced for the same text.
describe('section readers on adversarial text', () => {
  it('reads PHP heads, docblocks, modifiers and anonymous classes as before', () => {
    const src =
      '<?php\n/** File */\nnamespace X;\n\n/** Doc */\npublic static function & foo($a) {\n  return 1;\n}\n/**/ function g() {}\nclass A extends B {\n  /** m */\n  private\n  function bar(): ?string {\n    return 1;\n  }\n  abstract protected function baz();\n}\n$x = new class { function q() {} };\n';
    expect(sections(src, 'a.php')).toEqual([
      ['file-docblock', '', '<?php\n/** File */'],
      [
        'function-foo',
        'function foo',
        'namespace X;\n\n/** Doc */\npublic static function & foo($a) {\n  return 1;\n}\n/**/',
      ],
      ['function-g', 'function g', 'function g() {}'],
      [
        'method-A-bar',
        'class A > function bar',
        'class A extends B {\n  /** m */\n  private\n  function bar(): ?string {\n    return 1;\n  }',
      ],
      [
        'function-q',
        'function q',
        'abstract protected function baz();\n}\n$x = new class { function q() {} };',
      ],
    ]);
  });

  it('reads Rust heads, generics and impl blocks as before', () => {
    const src =
      'pub async fn a<T: Into<U>>(x: T) -> U {\n}\nimpl<T> Trait for S<T> {\n    fn b(&self) {}\n}\nfn x<fn c(){>(\n';
    expect(sections(src, 'a.rs')).toEqual([
      [
        'function-b',
        'function b',
        'pub async fn a<T: Into<U>>(x: T) -> U {\n}\nimpl<T> Trait for S<T> {\n    fn b(&self) {}\n}',
      ],
      // A head whose generics run past a later head does not swallow it.
      ['function-c', 'function c', 'fn x<fn c(){>(\n'],
    ]);
  });

  it('reads Go receivers and unfinished heads as before', () => {
    const src = 'func (a *B) Foo(x int) (int, error) {\n}\nfunc bar(){}\nfunc baz(\n';
    expect(sections(src, 'a.go')).toEqual([
      ['function-Foo', 'function Foo', 'func (a *B) Foo(x int) (int, error) {\n}'],
      ['function-bar', 'function bar', 'func bar(){}\nfunc baz('],
    ]);
  });

  it('reads comment runs, members and owners as before', () => {
    const src =
      "// header\n\n// one\n// two\nexport async function a() {}\n/** doc */\nclass K {\n  static async *gen(): Promise<void> {}\n  prop: function () { return 1 },\n  'q': (x) => { return x }\n}\n/* b */ const f = <T,>(x: T): x is T => { return x };\n";
    expect(sections(src, 'a.ts')).toEqual([
      ['function-a', 'function a', '// header\n\n// one\n// two\nexport async function a() {}'],
      [
        'function-gen',
        'class K > function gen',
        '/** doc */\nclass K {\n  static async *gen(): Promise<void> {}',
      ],
      ['function-prop', 'class K > function prop', 'prop: function () { return 1 },'],
      ['function-q', 'class K > function q', "'q': (x) => { return x }\n}"],
      ['function-f', 'function f', '/* b */ const f = <T,>(x: T): x is T => { return x };'],
    ]);
  });

  it('keeps the finest of nested sections and names the outermost class', () => {
    const src =
      'class Outer {\n  class Inner {\n    m() {}\n  }\n  n() {\n    function deep() {}\n  }\n}\nfunction open() {\n';
    expect(sections(src, 'a.ts')).toEqual([
      ['function-m', 'class Outer > function m', 'class Outer {\n  class Inner {\n    m() {}\n  }'],
      ['function-deep', 'function deep', 'n() {\n    function deep() {}\n  }\n}'],
      ['function-open', 'function open', 'function open() {\n'],
    ]);
  });
});

describe('a PHP function name', () => {
  it('ends at a Unicode space, which PHP would read as part of the name', () => {
    expect(sections('<?php function f\u00a0() { return 1; }', 'a.php')).toEqual([
      ['function-f', 'function f', '<?php function f\u00a0() { return 1; }'],
    ]);
  });
});

describe('the Ruby endless-method walk', () => {
  it('scales linearly over regexes that never close', () => {
    const build = (n: number) => pad('def a = ', '/[', n);
    // Each scan stops after 20,000 characters, so the growth is measured below that.
    expectLinear(2_500, (chars) => void extractCodeSections(build(chars), 'a.rb'), 8);
  });

  // Every block takes its outer locals, so copying them per block is quadratic.
  it('scales linearly over blocks after many locals', () => {
    const build = (n: number) => {
      let src = 'def a = begin\n';
      for (let i = 0; src.length < n / 2; i += 1) src += `v${i}=1\n`;
      return src + rep('f{}\n', n / 2) + 'end\n';
    };
    expectLinear(80_000, (chars) => void extractCodeSections(build(chars), 'a.rb'));
  });

  it.each([
    [
      'a local that a block kept to itself',
      'def a = begin\n  f { v1 = 1 }\n  v1 %w[\nend\n]\nend\ndef b = 2\n',
      [
        ['function-a', 'function a', 'def a = begin\n  f { v1 = 1 }\n  v1 %w[\nend\n]\nend\n'],
        ['function-b', 'function b', 'def b = 2\n'],
      ],
    ],
    [
      'a regex after a command name',
      'def a = begin\n  f { v1 = 1 }\n  v1 /\nend\n/\nend\ndef b = 2\n',
      [
        ['function-a', 'function a', 'def a = begin\n  f { v1 = 1 }\n  v1 /\nend\n'],
        ['function-b', 'function b', '/\nend\ndef b = 2\n'],
      ],
    ],
    [
      'lambdas, blocks and a def inside a module',
      'module M\n  def self.f? = [1].map { |x| y = x; y /2 }\n  def g = begin\n    h = -> z { z /3 }\n    puts /x\ny/\n    def i = h\n  end\nend\n',
      [
        [
          'function-self.f?',
          'module M > function self.f?',
          'module M\n  def self.f? = [1].map { |x| y = x; y /2 }\n',
        ],
        [
          'function-g',
          'module M > function g',
          '  def g = begin\n    h = -> z { z /3 }\n    puts /x\ny/\n    def i = h\n  end\nend',
        ],
      ],
    ],
  ])('reads %s as before', (_name, src, expected) => {
    expect(sections(src, 'a.rb')).toEqual(expected);
  });
});

describe('the chunking stage on text that once took quadratic time', () => {
  it('scales linearly over a heading with a long space run before a line separator', () => {
    expectLinear(
      5_000,
      (chars) => void extractMarkdownSections('# ' + ' '.repeat(chars) + 'x\u2028y', 'a.md'),
      8,
    );
  });

  it('scales linearly over one long line with no sentence break', () => {
    const run = (chars: number) =>
      void chunkSection({ sectionId: 's', content: rep('ab', chars), breadcrumb: [] });
    expectLinear(250_000, run, 8);
  });

  it('scales linearly over Ruby modules that never close', () => {
    const build = (n: number) => rep('module A\n', n / 2) + rep('def a\nend\n', n / 2);
    expectLinear(10_000, (chars) => void extractCodeSections(build(chars), 'a.rb'), 8);
  });

  it('names the innermost 32 modules around a Ruby method', () => {
    const names = Array.from({ length: 33 }, (_, i) => `M${i}`);
    const src = `${names.map((name) => `module ${name}`).join('\n')}\ndef a\nend\n`;
    const section = extractCodeSections(src, 'a.rb').find((s) => s.sectionId === 'function-a');
    expect(section?.breadcrumb).toEqual([
      ...names.slice(1).map((name) => `module ${name}`),
      'function a',
    ]);
  });

  // Expected values are what the pattern these headings were read with produced.
  it.each<[string, string, string[][]]>([
    ['a line separator in a title', '# a\u2028b\ntext', [['intro', '']]],
    ['a heading of spaces only', '##   \nbody', [['', '']]],
    ['a separator within the space run', '# \u2028 x\nbody', [['x', 'x']]],
    ['a separator right after the mark', '#\u2029x', [['x', 'x']]],
    ['a trailing separator', '# x\u2028', [['intro', '']]],
    ['a fourth-level heading', '#### deep\nb', [['intro', '']]],
    ['a title with inner spaces', '## Two  words ', [['two-words', 'Two  words']]],
  ])('reads %s as before', (_name, md, expected) => {
    const read = extractMarkdownSections(md, 'a.md').map((s) => [
      s.sectionId,
      s.breadcrumb.join(' > '),
    ]);
    expect(read).toEqual(expected);
  });
});

// Every chunk of a section repeats its names in the header, so an unbounded one multiplies the file.
describe('the names a chunk repeats', () => {
  const long = 'A'.repeat(100_000);

  it('are cut at 4,000 characters, so one long name cannot inflate every chunk', () => {
    const src = `class ${long} {\n${'  m() { return 1; }\n'.repeat(200)}}\n`;
    const chunks = chunkFileText('a.ts', src, 'code', ['a.ts'])!.chunks;
    expect(chunks.length).toBeGreaterThan(100);
    expect(Math.max(...chunks.map((c) => c.content.length))).toBeLessThan(7_000);
    expect(Math.max(...chunks.map((c) => c.sectionId.length))).toBeLessThan(4_100);
  });

  it.each([
    ['a heading', 'a.md', (name: string) => `# ${name}\nbody`],
    ['a PHP function', 'a.php', (name: string) => `<?php function ${name}() { return 1; }`],
    ['a Ruby module', 'a.rb', (name: string) => `module ${name}\n  def a\n  end\nend\n`],
  ])('keeps %s name of 4,000 characters and cuts a longer one', (_what, file, build) => {
    const named = (name: string) => {
      const found =
        file === 'a.md'
          ? extractMarkdownSections(build(name), file)
          : extractCodeSections(build(name), file);
      return found.flatMap((s) => s.breadcrumb).join('\n');
    };
    expect(named('n'.repeat(4_000))).toContain('n'.repeat(4_000));
    expect(named('n'.repeat(4_001))).not.toContain('n'.repeat(4_001));
    expect(named('n'.repeat(4_001))).toContain('n'.repeat(4_000));
  });

  it('never cuts between the halves of a surrogate pair', () => {
    const [section] = extractMarkdownSections(`# ${'a'.repeat(3_999)}\u{1f600}b\nbody`, 'a.md');
    expect(section?.breadcrumb).toEqual(['a'.repeat(3_999)]);
  });
});

describe('the comment above a construct', () => {
  // Every construct asks what stands above its line, so a line's indentation, or a run of '//' lines
  // above it, must be read once and not once for each construct on the line.
  it('scales linearly over many functions on one indented line', () => {
    expectLinear(
      20_000,
      (chars) =>
        void extractCodeSections(' '.repeat(chars / 2) + rep('function a(){}', chars / 2), 'a.js'),
      8,
    );
  });

  it("scales linearly over many functions after a run of '//' lines in a block comment", () => {
    expectLinear(
      5_000,
      (chars) =>
        void extractCodeSections(
          `/*\n${rep('//\n', chars / 2)}// */ ${rep('function a(){}', chars / 2)}`,
          'a.ts',
        ),
      8,
    );
  });
});

// Each chunk repeats its section's header, so the headers of one file share an allowance.
describe('the headers of one file', () => {
  const title = 'A'.repeat(4_000);
  const src = `# ${title}\n${'## a\nb\n'.repeat(10_000)}`;

  it('add 1,000,000 characters and 8 per character, and a section past that has none', () => {
    const chunks = chunkFileText('doc.md', src, 'kb', [])!.chunks;
    const added = chunks.reduce(
      (sum, c) => sum + (c.content.startsWith('[') ? c.content.indexOf('\n\n') + 2 : 0),
      0,
    );
    // Both sides of the allowance: it grows with the file, and it ends.
    expect(added).toBeGreaterThan(1_000_000 + 6 * src.length);
    expect(added).toBeLessThan(1_000_000 + 8 * src.length);
    expect(chunks[0]!.content.startsWith(`[doc.md > ${title} > a]\n\n`)).toBe(true);
    expect(chunks.at(-1)!.content.startsWith('[')).toBe(false);
  });
});

// A section id is part of the RAG table's unique index, so an id past its row limit fails the insert.
describe('section ids', () => {
  const ids = (src: string, file: string) => extractCodeSections(src, file).map((s) => s.sectionId);

  it('are cut at 500 characters, and two that then match are told apart', () => {
    const head = 'n'.repeat(600);
    const src = `def ${head}a\nend\ndef ${head}b\nend\n`;
    expect(ids(src, 'a.rb')).toEqual([
      `function-${head}`.slice(0, 500),
      `${`function-${head}`.slice(0, 500)}~2`,
    ]);
  });

  it('take no more than 200 characters of a PHP class name, which each method id repeats', () => {
    const owner = 'C'.repeat(4_000);
    const src = `<?php class ${owner} {\n  function a() {}\n  function b() {}\n}\n`;
    // The class head before the first method is long enough to be a section of its own.
    expect(ids(src, 'a.php').filter((id) => id.startsWith('method-'))).toEqual([
      `method-${'C'.repeat(200)}-a`,
      `method-${'C'.repeat(200)}-b`,
    ]);
  });
});

// The patterns that could scan to the end of the file are capped, as a parameter list is.
describe('the lengths a signature is read to', () => {
  const named = (src: string) => sections(src, 'a.ts').map(([id]) => id);

  it.each([
    ['a type annotation', (len: number) => `const f:${'a'.repeat(len)}= () => { return 1; };`],
    ['generic parameters', (len: number) => `function f<${'a'.repeat(len)}>() { return 1; }`],
  ])('reads %s of 4,000 characters and no more', (_name, build) => {
    expect(named(build(4_000))).toContain('function-f');
    expect(named(build(4_001))).not.toContain('function-f');
  });

  it('reads 16 modifiers before a member name and no more', () => {
    const src = (count: number) => `class A {\n  ${'static '.repeat(count)}m() { return 1; }\n}`;
    expect(named(src(16))).toContain('function-m');
    expect(named(src(17))).not.toContain('function-m');
  });
});

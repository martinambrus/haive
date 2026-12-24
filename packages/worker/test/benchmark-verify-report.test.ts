import { describe, expect, it } from 'vitest';
import {
  ReportInvalid,
  outcomesFor,
  parseJunit,
  type JunitCase,
} from '../src/benchmark/verify-report.js';

const ROOT = '/candidate';
const DECL = '<?xml version="1.0" encoding="UTF-8"?>\n';
const tc = (name: string, body = '', file = `${ROOT}/tests/FooTest.php`, attrs = '') =>
  body === ''
    ? `<testcase name="${name}" file="${file}"${attrs}/>`
    : `<testcase name="${name}" file="${file}"${attrs}>${body}</testcase>`;
const suite = (inner: string, attrs = '') => `<testsuite name="s"${attrs}>${inner}</testsuite>`;
const doc = (inner: string) => `${DECL}<testsuites>${inner}</testsuites>`;
const parse = (xml: string, opts: Partial<Parameters<typeof parseJunit>[1]> = {}) =>
  parseJunit(xml, { mountRoot: ROOT, ...opts });
function code(xml: string, opts: Partial<Parameters<typeof parseJunit>[1]> = {}): string {
  try {
    parse(xml, opts);
  } catch (err) {
    expect(err).toBeInstanceOf(ReportInvalid);
    return (err as ReportInvalid).code;
  }
  return 'passed';
}

describe('status mapping', () => {
  it('maps pass, fail, error, skip, warning and risky', () => {
    const xml = doc(
      suite(
        [
          tc('pass'),
          tc('failed', '<failure type="x">boom</failure>'),
          tc('errored', '<error type="x">boom</error>'),
          tc('skip', '<skipped/>'),
          tc('warn', '<warning type="w">careful</warning>'),
          tc('risky', '<risky>nothing asserted</risky>'),
          tc('noisy', '<system-out>hi</system-out><system-err>e</system-err><properties/>'),
          tc('skipAndWarn', '<skipped/><warning/>'),
          tc('skipAndFail', '<skipped/><failure/>'),
        ].join(''),
        ' tests="9"',
      ),
    );
    const byName = Object.fromEntries(parse(xml).map((c) => [c.name, c.status]));
    expect(byName).toEqual({
      pass: 'passed',
      failed: 'failed',
      errored: 'failed',
      skip: 'skipped',
      warn: 'failed',
      risky: 'failed',
      noisy: 'passed',
      skipAndWarn: 'failed',
      skipAndFail: 'failed',
    });
  });
  it('returns files relative to the mount root and null when absent', () => {
    const xml = doc(
      suite(
        tc('a') + '<testcase name="nofile"/>' + tc('b', '', `${ROOT}/tests/sub/BarTest.php`),
        ' tests="3"',
      ),
    );
    expect(parse(xml).map((c) => c.file)).toEqual([
      'tests/FooTest.php',
      null,
      'tests/sub/BarTest.php',
    ]);
  });
  it('collects testcases at any suite depth and counts nested ones against the outer testsuite', () => {
    const xml = doc(suite(suite(tc('a') + tc('b'), ' tests="2"') + tc('c'), ' tests="3"'));
    expect(parse(xml)).toHaveLength(3);
  });
  it('checks a declared count on the root testsuites like on a testsuite', () => {
    const root = (inner: string, attrs: string) =>
      `${DECL}<testsuites${attrs}>${inner}</testsuites>`;
    const one = suite(tc('a'), ' tests="1"');
    expect(code(root(one, ' tests="2"'))).toBe('incomplete');
    expect(code(root(one, ' tests="x"'))).toBe('malformed');
    expect(parse(root(one, ' tests="1"'))).toHaveLength(1);
    expect(parse(root(one, ''))).toHaveLength(1);
  });
  it('accepts a testcase only as a direct child of a testsuite', () => {
    const inner = tc('inner');
    expect(parse(doc(suite(tc('a') + suite(inner, ' tests="1"'), ' tests="2"')))).toHaveLength(2);
    for (const wrapped of [
      `<testcase name="outer">${inner}</testcase>`,
      `<testcase name="outer"><system-out>${inner}</system-out></testcase>`,
      `<properties>${inner}</properties>`,
      `<system-out>${inner}</system-out>`,
      `<other>${inner}</other>`,
    ])
      expect(code(doc(suite(wrapped)))).toBe('malformed');
    expect(code(`<testsuites>${inner}</testsuites>`)).toBe('malformed');
    expect(code(inner)).toBe('malformed');
  });
  it('accepts a testsuite only under testsuites or testsuite, or as the root', () => {
    const inner = tc('y');
    const nested = (wrapper: string) =>
      doc(
        suite(
          tc('a') +
            `<testcase name="x"><${wrapper}>${suite(inner, ' tests="1"')}</${wrapper}></testcase>`,
          ' tests="2"',
        ),
      );
    for (const wrapper of ['system-out', 'system-err', 'properties', 'other'])
      expect(code(nested(wrapper))).toBe('malformed');
    expect(code(doc(`<other>${suite(inner)}</other>`))).toBe('malformed');
    for (const wrapper of ['system-out', 'properties'])
      expect(
        code(
          doc(
            suite(
              tc('a') + `<${wrapper}><testsuites>${suite(inner)}</testsuites></${wrapper}>`,
              ' tests="1"',
            ),
          ),
        ),
      ).toBe('malformed');
    expect(code(doc(`<testsuites>${suite(inner)}</testsuites>`))).toBe('malformed');
    expect(parse(doc(suite(suite(inner, ' tests="1"'), ' tests="1"')))).toHaveLength(1);
    expect(parse(doc(suite(inner) + suite(inner)))).toHaveLength(2);
    expect(parse(suite(inner))).toHaveLength(1);
  });
  it('accepts a bare testsuite root, single quotes, comments and CDATA', () => {
    const xml = `<!-- c --><testsuite name='s' tests='1'><!-- x --><testcase name='n' file='${ROOT}/a.php'><system-out><![CDATA[<raw & text>]]></system-out></testcase></testsuite>`;
    expect(parse(xml)).toEqual([{ file: 'a.php', name: 'n', status: 'passed' }]);
  });
  it('negative: the same document without a declaration or with a trailing newline parses', () => {
    expect(parse(`<testsuites>${suite(tc('a'))}</testsuites>\n`)).toHaveLength(1);
  });
});

describe('entities', () => {
  it('decodes the five named entities and numeric references in names', () => {
    const xml = doc(
      suite(
        tc('a &amp; b &lt;c&gt; &quot;d&quot; &apos;e&apos; &#65;&#x42;&#x1F600;'),
        ' tests="1"',
      ),
    );
    expect(parse(xml)[0]!.name).toBe('a & b <c> "d" \'e\' AB\u{1F600}');
  });
  it.each([
    ['unknown entity', tc('a &nbsp; b')],
    ['bare ampersand', tc('a & b')],
    ['unterminated reference', tc('a &amp b')],
    ['NUL reference', tc('a &#0; b')],
    ['control reference', tc('a &#x1; b')],
    ['surrogate reference', tc('a &#xD800; b')],
    ['out of range reference', tc('a &#x110000; b')],
  ])('refuses %s', (_n, inner) => {
    expect(code(doc(suite(inner)))).toBe('malformed');
  });
  it('refuses an unknown entity in text as well', () => {
    expect(code(doc(suite(tc('a', '<system-out>&foo;</system-out>'))))).toBe('malformed');
  });
});

describe('strictness', () => {
  const ok = doc(suite(tc('a'), ' tests="1"'));
  it('negative: the plain document parses', () => {
    expect(code(ok)).toBe('passed');
  });
  it('refuses DOCTYPE and ENTITY declarations as unsupported', () => {
    expect(code(`<!DOCTYPE x><testsuite name="s">${tc('a')}</testsuite>`)).toBe('unsupported');
    expect(
      code(
        `<?xml version="1.0"?><!DOCTYPE x [<!ENTITY a "aaaa"><!ENTITY b "&a;&a;">]><testsuite name="s">${tc('&b;')}</testsuite>`,
      ),
    ).toBe('unsupported');
    expect(code(doc(suite(`<!ENTITY a "b">${tc('a')}`)))).toBe('unsupported');
  });
  it('refuses processing instructions after the declaration as unsupported', () => {
    expect(code(`${DECL}<?php x ?><testsuite name="s">${tc('a')}</testsuite>`)).toBe('unsupported');
    expect(code(`<testsuite name="s"><?pi x?>${tc('a')}</testsuite>`)).toBe('unsupported');
    expect(code(`<testsuites/>${DECL}`)).toBe('unsupported');
  });
  it('refuses a non-UTF-8 declaration as unsupported', () => {
    expect(
      code(`<?xml version="1.0" encoding="UTF-16"?><testsuite name="s">${tc('a')}</testsuite>`),
    ).toBe('unsupported');
  });
  it.each([
    ['truncated', ok.slice(0, ok.length - 20)],
    ['truncated mid tag', ok.slice(0, ok.indexOf('<testcase') + 10)],
    ['mismatched close', doc(suite(tc('a')).replace('</testsuite>', '</testsuiteX>'))],
    ['unclosed element', `<testsuite name="s">${tc('a')}`],
    ['duplicate attribute', doc(suite('<testcase name="a" name="b"/>'))],
    ['unquoted attribute', doc(suite('<testcase name=a/>'))],
    ['attribute without space', doc(suite('<testcase name="a"file="x"/>'))],
    ['lt in attribute', doc(suite('<testcase name="a<b"/>'))],
    ['text outside root', `junk${ok}`],
    ['text after root', `${ok}junk`],
    ['second root', `${ok}<testsuites/>`],
    ['empty input', ''],
    ['no root', DECL],
    ['unterminated comment', `<testsuite name="s"><!-- x ${tc('a')}</testsuite>`],
    ['double dash comment', `<testsuite name="s"><!-- a -- b -->${tc('a')}</testsuite>`],
    ['unterminated cdata', `<testsuite name="s"><![CDATA[ x ${tc('a')}</testsuite>`],
    ['cdata outside root', `<![CDATA[x]]>${ok}`],
    ['NUL character', ok.replace('name="a"', 'name="a\0b"')],
    ['control character', ok.replace('name="a"', 'name="a\u0001b"')],
    ['lone surrogate', ok.replace('name="a"', 'name="a\ud800b"')],
    ['testcase without name', doc(suite('<testcase file="/candidate/a.php"/>', ' tests="1"'))],
  ])('refuses %s as malformed', (_n, xml) => {
    expect(code(xml)).toBe('malformed');
  });
});

describe('limits', () => {
  const ok = doc(suite(tc('a') + tc('b'), ' tests="2"'));
  it('refuses oversized input, too many cases and too deep nesting as limit', () => {
    expect(code(ok, { maxBytes: 50 })).toBe('limit');
    expect(code(ok, { maxCases: 1 })).toBe('limit');
    expect(code(ok, { maxDepth: 2 })).toBe('limit');
  });
  it('negative: at the exact boundaries it parses', () => {
    expect(code(ok, { maxBytes: Buffer.byteLength(ok), maxCases: 2, maxDepth: 3 })).toBe('passed');
  });
  it('counts bytes, not code units', () => {
    const xml = doc(suite(tc('€€'), ' tests="1"'));
    expect(code(xml, { maxBytes: xml.length })).toBe('limit');
    expect(code(xml, { maxBytes: Buffer.byteLength(xml) })).toBe('passed');
  });
});

describe('completeness and files', () => {
  it('refuses a report with no testcases as incomplete', () => {
    expect(code(doc(suite('', ' tests="0"')))).toBe('incomplete');
    expect(code(doc(''))).toBe('incomplete');
  });
  it('refuses a tests attribute that disagrees with the testcase count as incomplete', () => {
    expect(code(doc(suite(tc('a') + tc('b'), ' tests="3"')))).toBe('incomplete');
    expect(code(doc(suite(tc('a') + tc('b'), ' tests="1"')))).toBe('incomplete');
    expect(code(doc(suite(suite(tc('a'), ' tests="2"'), ' tests="1"')))).toBe('incomplete');
  });
  it('negative: matching counts, or no tests attribute, pass', () => {
    expect(code(doc(suite(tc('a') + tc('b'), ' tests="2"')))).toBe('passed');
    expect(code(doc(suite(tc('a') + tc('b'))))).toBe('passed');
  });
  it('refuses a non-numeric tests attribute as malformed', () => {
    expect(code(doc(suite(tc('a'), ' tests="x"')))).toBe('malformed');
  });
  it.each([
    ['the mount itself', ROOT],
    ['a parent segment outside the mount', '/other/../tests/FooTest.php'],
    ['a dot segment outside the mount', '/other/./FooTest.php'],
    ['an empty segment outside the mount', '/other//FooTest.php'],
    ['a parent segment', `${ROOT}/tests/../../etc/passwd`],
    ['a dot segment', `${ROOT}/./tests/FooTest.php`],
    ['an empty segment', `${ROOT}//tests/FooTest.php`],
    ['a relative path', 'tests/FooTest.php'],
  ])('refuses a file %s as malformed', (_n, file) => {
    expect(code(doc(suite(tc('a', '', file), ' tests="1"')))).toBe('malformed');
  });
  it('negative: a file inside the mount passes, with a trailing slash on the root too', () => {
    const xml = doc(suite(tc('a', '', `${ROOT}/tests/..x/FooTest.php`), ' tests="1"'));
    expect(code(xml)).toBe('passed');
    expect(parse(xml, { mountRoot: `${ROOT}/` })[0]!.file).toBe('tests/..x/FooTest.php');
  });
});

describe('a testcase file outside the mount', () => {
  const parent = '/candidate/vendor/x/AbstractTest.php';
  const report = (body: string) =>
    parseJunit(
      doc(
        suite(
          tc('own', '', '/grading/hidden/BarTest.php') + tc('inherited', body, parent),
          ' tests="2"',
        ),
      ),
      { mountRoot: '/grading' },
    );
  const wholeFile = (body: string) =>
    outcomesFor(['hidden/BarTest.php'], report(body)).tests.map((t) => t.status);

  it('keeps the report, with the case marked outside and without a file', () => {
    expect(report('')[1]).toEqual({
      file: null,
      outside: true,
      name: 'inherited',
      status: 'passed',
    });
  });
  it('a failed outside case fails a bare-file id; a passed one leaves it passed', () => {
    expect(wholeFile('<failure/>')).toEqual(['failed']);
    expect(wholeFile('')).toEqual(['passed']);
  });
  it('a bare-file id with no case of its own stays missing', () => {
    expect(outcomesFor(['hidden/Other.php'], report('<failure/>')).missing).toEqual([
      'hidden/Other.php',
    ]);
  });
});

describe('outcomesFor', () => {
  const cases: JunitCase[] = [
    { file: 'tests/A.php', name: 'testOne', status: 'passed' },
    { file: 'tests/A.php', name: 'testTwo', status: 'failed' },
    { file: 'tests/A.php', name: 'testThree', status: 'skipped' },
    { file: 'tests/B.php', name: 'testOne', status: 'passed' },
    { file: 'tests/B.php', name: 'testSkip', status: 'skipped' },
    { file: 'tests/C.php', name: 'testDup', status: 'passed' },
    { file: 'tests/C.php', name: 'testDup', status: 'failed' },
    { file: null, name: 'testNoFile', status: 'passed' },
  ];
  it('matches an exact id by file and name only', () => {
    expect(outcomesFor(['tests/A.php::testOne', 'tests/B.php::testOne'], cases)).toEqual({
      tests: [
        { id: 'tests/A.php::testOne', status: 'passed' },
        { id: 'tests/B.php::testOne', status: 'passed' },
      ],
      missing: [],
      duplicated: [],
    });
  });
  it('reports an absent id as missing with no entry, never a pass', () => {
    const out = outcomesFor(
      ['tests/A.php::testGone', 'tests/Z.php', 'tests/A.php::testOne'],
      cases,
    );
    expect(out.missing).toEqual(['tests/A.php::testGone', 'tests/Z.php']);
    expect(out.tests.map((t) => t.id)).toEqual(['tests/A.php::testOne']);
  });
  it('does not match by name alone or across files', () => {
    expect(outcomesFor(['tests/Z.php::testOne', 'tests/A.php::testNoFile'], cases).missing).toEqual(
      ['tests/Z.php::testOne', 'tests/A.php::testNoFile'],
    );
  });
  it('shows a duplicated testcase twice and lists the id as duplicated', () => {
    const out = outcomesFor(['tests/C.php::testDup'], cases);
    expect(out.tests).toEqual([
      { id: 'tests/C.php::testDup', status: 'passed' },
      { id: 'tests/C.php::testDup', status: 'failed' },
    ]);
    expect(out.duplicated).toEqual(['tests/C.php::testDup']);
    expect(out.missing).toEqual([]);
  });
  it('aggregates a file-level id: failed over skipped over passed', () => {
    expect(outcomesFor(['tests/A.php'], cases).tests).toEqual([
      { id: 'tests/A.php', status: 'failed' },
    ]);
    expect(outcomesFor(['tests/B.php'], cases).tests).toEqual([
      { id: 'tests/B.php', status: 'skipped' },
    ]);
    const onlyPass = cases.filter((c) => c.file === 'tests/A.php' && c.status === 'passed');
    expect(outcomesFor(['tests/A.php'], onlyPass).tests).toEqual([
      { id: 'tests/A.php', status: 'passed' },
    ]);
  });
  it('a file-level id over a file with repeated cases is one entry and not duplicated', () => {
    const out = outcomesFor(['tests/C.php'], cases);
    expect(out.tests).toEqual([{ id: 'tests/C.php', status: 'failed' }]);
    expect(out.duplicated).toEqual([]);
  });
  it('keeps a name containing :: intact', () => {
    const odd: JunitCase[] = [{ file: 'tests/A.php', name: 'a::b', status: 'passed' }];
    expect(outcomesFor(['tests/A.php::a::b'], odd).tests).toHaveLength(1);
  });
  it('end to end: skipped and absent required tests never turn into a pass', () => {
    const xml = doc(suite(tc('testA', '<skipped/>') + tc('testB'), ' tests="2"'));
    const out = outcomesFor(
      ['tests/FooTest.php::testA', 'tests/FooTest.php::testB', 'tests/FooTest.php::testC'],
      parse(xml),
    );
    expect(out.tests.map((t) => t.status)).toEqual(['skipped', 'passed']);
    expect(out.missing).toEqual(['tests/FooTest.php::testC']);
  });
});

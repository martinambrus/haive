import { describe, it, expect } from 'vitest';
import {
  MAX_UNBALANCED_CHECKS,
  MAX_UNBALANCED_TAIL,
  parseJsonLoose,
  parseJsonLooseValidated,
} from './_fenced-json.js';

describe('parseJsonLoose', () => {
  it('parses a clean ```json fenced block', () => {
    expect(parseJsonLoose('```json\n{"a": 1, "b": [2, 3]}\n```')).toEqual({ a: 1, b: [2, 3] });
  });

  it('parses fence-less raw JSON', () => {
    expect(parseJsonLoose('{"x": true}')).toEqual({ x: true });
  });

  it('parses a top-level array', () => {
    expect(parseJsonLoose('```json\n[1, 2, 3]\n```')).toEqual([1, 2, 3]);
  });

  it('ignores prose before and after the fenced JSON', () => {
    const text =
      'Now I have enough information. Here is the result:\n```json\n{"agentQuestions": [], "explicitNoQuestions": true}\n```\nDone.';
    expect(parseJsonLoose(text)).toEqual({ agentQuestions: [], explicitNoQuestions: true });
  });

  it('handles nested ``` fences inside a string value (balanced scan, not greedy/lazy regex)', () => {
    const text =
      '```json\n{"content": "Example:\\n```js\\nconst x = 1;\\n```\\nend", "ok": true}\n```';
    expect(parseJsonLoose(text)).toEqual({
      content: 'Example:\n```js\nconst x = 1;\n```\nend',
      ok: true,
    });
  });

  it('salvages a trailing comma via jsonrepair', () => {
    expect(parseJsonLoose('```json\n{"a": 1, "b": 2,}\n```')).toEqual({ a: 1, b: 2 });
  });

  it('salvages a truncated stream (no closing brace, no closing fence)', () => {
    const parsed = parseJsonLoose(
      '```json\n{"agentQuestions": [{"id": "x", "topic": "t"',
    ) as Record<string, unknown> | null;
    expect(parsed).not.toBeNull();
    expect(Array.isArray(parsed?.agentQuestions)).toBe(true);
  });

  // The exact 98-char output that failed step 09-qa in production (model narrated its
  // intent then ended the turn with no JSON). Must return null so the retry path fires.
  it('returns null for the real narration-only failure', () => {
    expect(
      parseJsonLoose(
        'Let me check the TODO file to understand what aspects of the system might be ambiguous or unclear.',
      ),
    ).toBeNull();
  });

  it('salvages an unescaped inner double-quote left by a weak model', () => {
    // A literal `"` inside a value, left unescaped, desyncs the balanced scanner
    // AND jsonrepair (both read it as a string boundary); the inner-quote escape
    // tier recovers it. This is the deepseek `... and `"` to `&quot;` ...` failure.
    const text = '{"note": "press the " key to continue", "ok": true}';
    expect(parseJsonLoose(text)).toEqual({ note: 'press the " key to continue', ok: true });
  });

  it('parses valid JSON with properly escaped inner quotes (no false re-escape)', () => {
    expect(parseJsonLoose('{"a": "say \\"hi\\" ok", "b": 1}')).toEqual({
      a: 'say "hi" ok',
      b: 1,
    });
  });

  it('returns null for an empty string', () => {
    expect(parseJsonLoose('')).toBeNull();
  });
});

describe('parseJsonLooseValidated', () => {
  // Accept only objects that name a verdict — the reviewer-shape gate in miniature.
  const wantVerdict = (c: unknown): { verdict: unknown } | null =>
    typeof c === 'object' && c !== null && 'verdict' in c ? (c as { verdict: unknown }) : null;

  it('skips an evidence fence and returns the agent’s own JSON', () => {
    // parseJsonLoose alone anchors on the FIRST fence and would return the evidence.
    const text = [
      'The change pins an outdated core:',
      '```json',
      '{"require": {"drupal/core": "^10.0.0"}}',
      '```',
      'Verdict:',
      '```json',
      '{"verdict": "REQUEST_CHANGES"}',
      '```',
    ].join('\n');
    expect(parseJsonLoose(text)).toEqual({ require: { 'drupal/core': '^10.0.0' } });
    expect(parseJsonLooseValidated(text, wantVerdict)).toEqual({ verdict: 'REQUEST_CHANGES' });
  });

  it('takes the LAST accepted candidate — the agent finishes with its answer', () => {
    const text = '{"verdict": "APPROVE"}\nlater:\n{"verdict": "DISCUSS"}';
    expect(parseJsonLooseValidated(text, wantVerdict)).toEqual({ verdict: 'DISCUSS' });
  });

  it('does not let an inline example in narration outrank the fenced answer', () => {
    // First-accepted-wins would report APPROVE here: a silent approval, entered through
    // a different door than the evidence fence above.
    const text = [
      'I will not simply emit {"verdict": "APPROVE"} without checking.',
      '```json',
      '{"verdict": "REQUEST_CHANGES"}',
      '```',
    ].join('\n');
    expect(parseJsonLooseValidated(text, wantVerdict)).toEqual({ verdict: 'REQUEST_CHANGES' });
  });

  it('ignores a brace that is only prose', () => {
    // `src/{a,b}.ts` is not a candidate (no quoted key), so the real JSON is found.
    // parseJsonLoose balance-scans that brace and gives up.
    const text = 'Checked src/{a,b}.ts.\n\n{"verdict": "APPROVE"}';
    expect(parseJsonLoose(text)).toBeNull();
    expect(parseJsonLooseValidated(text, wantVerdict)).toEqual({ verdict: 'APPROVE' });
  });

  it('falls back to the deep salvage when no scanned candidate is accepted', () => {
    // Single quotes: no `{"` to scan, so only jsonrepair (via parseJsonLoose) recovers it.
    expect(parseJsonLooseValidated("```json\n{'verdict': 'APPROVE'}\n```", wantVerdict)).toEqual({
      verdict: 'APPROVE',
    });
    // Truncated: no balanced close, so again only the fallback tier reaches it.
    const truncated = '```json\n{"verdict": "DISCUSS", "findings": [{"issue": "x"';
    expect(parseJsonLooseValidated(truncated, wantVerdict)).not.toBeNull();
  });

  it('returns null when every candidate is rejected', () => {
    expect(parseJsonLooseValidated('```json\n{"require": {"a": 1}}\n```', wantVerdict)).toBeNull();
    expect(parseJsonLooseValidated('no json at all', wantVerdict)).toBeNull();
  });
});

describe('agent report selection', () => {
  const draft = '{"verdict":"APPROVE","findings":[]}';
  const cut = '{"verdict":"REQUEST_CHANGES","findings":[{"path":"a.ts","issue":"x"';
  const accept = (value: unknown, repaired: boolean) =>
    value && typeof value === 'object' && ('verdict' in value || 'findings' in value)
      ? { value, repaired }
      : null;
  const report = (text: string) => parseJsonLooseValidated(text, accept, { agentReport: true });
  const clean = { value: JSON.parse(draft), repaired: false };

  it.each([
    'Returns `{"findings":[]}` when empty.',
    'Use ``a ` and {"findings":[]}`` here.',
    'Example: `returns\n{"findings":[]}\nwhen empty`.',
    '```ts\nreturn {"findings":[]};\n```',
    '~~~~text\n```json\n{"findings":[]}\n```\n~~~~',
    '```\n{"findings":[]}\n```',
    '~~~js\n{"findings":[]}',
  ])('ignores a quoted report even during loose recovery (%#)', (example) => {
    const real = { findings: [{ issue: 'lost update' }] };
    const text = JSON.stringify(real) + '\n' + example;
    for (const select of [report, (s: string) => parseJsonLooseValidated(s, accept)]) {
      expect(select(text)).toEqual({ value: real, repaired: false });
      expect(select(example)).toBeNull();
    }
  });

  it('reads bare and JSON-fenced answers after examples without editing strings', () => {
    const final = { findings: [{ issue: 'bad `call`', snippet: '~~~ts\ncode\n~~~' }] };
    const raw = JSON.stringify(final);
    for (const answer of [raw, '```json\n' + raw + '\n```', '~~~JSON\n' + raw + '\n~~~']) {
      expect(report([draft, 'Example: `{"findings":[`', answer].join('\n'))).toEqual({
        value: final,
        repaired: false,
      });
    }
  });

  it('does not admit quoted single-key repairs or let a report string open a span', () => {
    expect(report("Returns `{'findings':[]}` when empty.")).toBeNull();
    const real = { findings: [{ issue: 'stray `' }] };
    expect(report(JSON.stringify(real) + '\nReturns `{"findings":[]}` when empty.')).toEqual({
      value: real,
      repaired: false,
    });
  });

  it.each([
    ["{'findings':[{'issue':'bad `call`'}]}", false],
    ["{'findings':[{'issue':'bad `array[0]`'}]}", false],
    ["{'findings':[{'issue':'bad `call`'}]", true],
    ["{'findings':[{'issue':'bad call'}]} See `x`.", false],
    ['{"findings":[{"issue":"bad call"}]\n~~~ts\nexample\n~~~', true],
  ] as const)(
    'keeps the original repair when code is part of the issue or follows it (%#)',
    (text, cut) => {
      const selected = parseJsonLooseValidated(text, (value, _, cut = false) => ({ value, cut }), {
        agentReport: true,
      });
      expect(selected).toEqual({ value: parseJsonLoose(text), cut });
      expect(selected?.value).toMatchObject({
        findings: [{ issue: expect.stringContaining('bad') }],
      });
    },
  );

  it('only returns the default selection or null across seeded combinations', () => {
    const final = '{"verdict":"REQUEST_CHANGES","findings":[{"issue":"x"}]}';
    const fragments = [
      draft,
      final,
      cut,
      'Example: {"verdict":',
      'Example: {"path":',
      '{"findings":[{"verdict":"APPROVE"}',
      '```json\n' + final + '\n```',
      '```ts\nreturn {"verdict":"APPROVE"};\n```',
      '{"config":true}',
      '}',
    ];
    let seed = 1041;
    const random = (limit: number) => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return Math.floor((seed / 2 ** 32) * limit);
    };
    for (let i = 0; i < 4000; i++) {
      const text = Array.from(
        { length: 1 + random(8) },
        () => fragments[random(fragments.length)],
      ).join('\n');
      const selected = report(text);
      const expected = parseJsonLooseValidated(text, accept);
      if (selected !== null) expect(selected, text).toStrictEqual(expected);
    }
  });

  it('keeps the fenced report after a quoted fragment without a draft', () => {
    const final = '{"verdict":"REQUEST_CHANGES","findings":[{"severity":"critical"}]}';
    const text = [
      'The handler sends `{"verdict":"APPROVE",` before the guard.',
      '```json',
      final,
      '```',
    ].join('\n');
    expect(parseJsonLooseValidated(text, accept)).toEqual({
      value: JSON.parse(final),
      repaired: false,
    });
    expect(report(text)).toEqual(parseJsonLooseValidated(text, accept));
  });

  it('never promotes an approval inside an unrepairable cut report', () => {
    const blocking = '{"verdict":"REQUEST_CHANGES","findings":[{"severity":"critical"}]}';
    const broken =
      '{"verdict":"REQUEST_CHANGES","findings":[{"issue":"bad","snippet":"if (a) { send({"verdict": "APPROVE"})';
    expect(report([blocking, broken].join('\n'))).toBeNull();
    expect(report(broken)).toEqual(parseJsonLooseValidated(broken, accept));
  });

  it('does not anchor a cut report on a later config fence during quote repair', () => {
    const broken = '{"verdict":"REQUEST_CHANGES","findings":[{"issue":"the "{" char"}]';
    const text = [draft, broken, '```json', '{"config":true}', '```'].join('\n');
    expect(parseJsonLooseValidated(text, accept)).toEqual(clean);
    expect(report(text)).toBeNull();
  });

  it('rejects a draft even when an unrepairable tail contains no complete report', () => {
    const broken = '{"path":"bad","snippet":"if (a) { send({"other": "x"})';
    expect(parseJsonLoose(broken)).toBeNull();
    expect(report([draft, broken].join('\n'))).toBeNull();
  });

  it('treats a cut final report after a draft as unreadable only on opt-in', () => {
    const text = [draft, cut].join('\n');
    expect(parseJsonLooseValidated(text, accept)).toEqual(clean);
    expect(report(text)).toBeNull();
  });

  it.each([
    ['{"verdict":"APPROVE","findings":[', true],
    ['```json\n{"verdict":"APPROVE","findings":[\n```', true],
    ['{"verdict":"APPROVE",}', false],
    [`{'verdict':'APPROVE','findings':[],'note':'a 12" pipe'}`, true],
    ['{"verdict":"APPROVE","findings":[],"note":"a 12" pipe"}', true],
    ['```json\n{"verdict":"APPROVE","findings":[],"note":"a 12" pipe"}\n```', true],
    ['{"verdict":"APPROVE","summary":"the "{" char","findings":[]}', true],
    ['{"verdict":"APPROVE" /* covers { */,"findings":[]}', true],
    ['{"verdict":"APPROVE", // covers {\n"findings":[]}', true],
    ['{"verdict":"APPROVE","note":"don\'t close } yet","findings":[', true],
    ["{'verdict':'APPROVE'}", false],
    [draft, false],
  ] as const)('distinguishes an unclosed repair from a balanced candidate (%#)', (text, cut) => {
    expect(
      parseJsonLooseValidated(text, (_, repaired, truncated = false) => ({ repaired, truncated }), {
        agentReport: true,
      }),
    ).toEqual({ repaired: text !== draft, truncated: cut });
    expect(parseJsonLooseValidated(text, (...args) => args.length)).toBe(2);
  });

  it.each([
    `{"verdict":"APPROVE","summary":"the "user's" page","findings":[{"severity":"low","issue":"the "admin's" box"}],"note":"cu`,
    '{"verdict":"APPROVE","summary":"glob "src/*" is wide","findings":[{"severity":"low","issue":"use "**/x" instead"}],"note":"cu',
    '{"verdict":"APPROVE","findings":[],"data":["ok" {"x":1}],"note":"cu',
    '{"verdict":"APPROVE","summary":"ok" /* yes */,data:{msg:"hi"}',
    '{"verdict":"APPROVE","note":"a 12" pipe","more": // }',
    '{"verdict":"APPROVE","note":"hi" // here "}',
    '{"verdict":"APPROVE","note":"hi" /* "}',
  ])('keeps an approval cut when quote or comment handling hides a bracket (%#)', (text) => {
    expect(
      parseJsonLooseValidated(text, (value, _, cut = false) => ({ value, cut }), {
        agentReport: true,
      }),
    ).toMatchObject({ value: { verdict: 'APPROVE' }, cut: true });
  });

  it('keeps the original repair path for a cut report without a draft', () => {
    const text = '{"verdict":"APPROVE","findings":[';
    expect(report(text)).toEqual(parseJsonLooseValidated(text, accept));
    expect(report(text)).toEqual({ value: JSON.parse(draft), repaired: true });
  });

  it('still accepts a balanced final report that needs repair', () => {
    const text = [draft, '{"verdict":"DISCUSS",}'].join('\n');
    expect(report(text)).toEqual({ value: { verdict: 'DISCUSS' }, repaired: true });
  });

  it.each(['{"notes":"cut', '{"notes":"supplement"}'])(
    'keeps the accepted report when the guard rejects %s',
    (suffix) => {
      const text = [draft, suffix].join('\n');
      expect(parseJsonLooseValidated(text, accept)).toEqual(clean);
      expect(report(text)).toEqual(clean);
    },
  );

  it.each(['Example: {"path":', 'Example: {"path":\n{"notes":['])(
    'rejects a draft when a complete report follows unbalanced narration (%#)',
    (example) => {
      const final = '{"verdict":"REQUEST_CHANGES"}';
      const text = [draft, example, final].join('\n');
      expect(parseJsonLooseValidated(text, accept)).toEqual(clean);
      expect(report(text)).toBeNull();
    },
  );

  it('reads unbalanced narration that names a report key as a cut report (fails safe)', () => {
    // A cut report and a report that follows unfinished narration cannot be told apart
    // once the narration names an identifying key, so neither is trusted.
    const text = [draft, 'Example: {"verdict":', '{"verdict":"REQUEST_CHANGES"}'].join('\n');
    expect(report(text)).toBeNull();
  });

  it('rejects a draft when a second cut follows a rejected repair', () => {
    const text = [draft, '{"notes":[', cut].join('\n');
    expect(parseJsonLooseValidated(text, accept)).toEqual(clean);
    expect(report(text)).toBeNull();
  });

  it('rejects a draft when a cut report is followed by another value on a new line', () => {
    const final = '{"verdict":"REQUEST_CHANGES","findings":[{"issue":"x"}]';
    for (const after of ['{"config":true}', '["a.ts"]']) {
      const text = [draft, final, after].join('\n');
      expect(parseJsonLooseValidated(text, accept)).toEqual(clean);
      expect(report(text)).toBeNull();
    }
  });

  it('pins the production limits for unbalanced objects after a draft', () => {
    expect(MAX_UNBALANCED_CHECKS).toBe(8);
    expect(MAX_UNBALANCED_TAIL).toBe(64 * 1024);
  });

  it('stops checking unbalanced objects after a draft past the cap', () => {
    // Each line repairs, with the lines after it nested inside, into one rejected object.
    const lines = (n: number) => Array.from({ length: n }, (_, i) => `{"notes":[${i},`);
    const capped = (text: string) =>
      parseJsonLooseValidated(text, accept, { agentReport: true, maxUnbalancedChecks: 2 });
    expect(capped([draft, ...lines(2)].join('\n'))).toEqual(clean);
    const many = [draft, ...lines(3)].join('\n');
    expect(parseJsonLooseValidated(many, accept)).toEqual(clean);
    expect(report(many)).toEqual(clean);
    expect(capped(many)).toBeNull();
  });

  it('does not repair an unbalanced tail after a draft past the length cap', () => {
    const tail = (n: number) => '{"notes":"' + 'x'.repeat(n - '{"notes":"'.length);
    const capped = (text: string) =>
      parseJsonLooseValidated(text, accept, { agentReport: true, maxUnbalancedTail: 64 });
    expect(capped([draft, tail(64)].join('\n'))).toEqual(clean);
    const long = [draft, tail(65)].join('\n');
    expect(parseJsonLooseValidated(long, accept)).toEqual(clean);
    expect(report(long)).toEqual(clean);
    expect(capped(long)).toBeNull();
  });

  it('rejects a draft when a cut report contains a complete nested finding', () => {
    expect(report([draft, cut + '}'].join('\n'))).toBeNull();
  });

  it('never reads an object nested in a cut report as a later report', () => {
    const nested = '{"verdict":"REQUEST_CHANGES","findings":[{"verdict":"APPROVE"}';
    expect(report([draft, nested].join('\n'))).toBeNull();
    expect(report(nested)).toEqual(parseJsonLooseValidated(nested, accept));
  });

  it('keeps the default fallback to an earlier config fence (known limit)', () => {
    const text = ['```json', '{"config":true}', '```', '```json', cut].join('\n');
    expect(parseJsonLooseValidated(text, accept)).toBeNull();
    expect(report(text)).toEqual(parseJsonLooseValidated(text, accept));
  });

  it('keeps the draft when the final report starts with a bare key (known limit)', () => {
    const text = [draft, '{verdict: "REQUEST_CHANGES", findings: []}'].join('\n');
    expect(parseJsonLooseValidated(text, accept)).toEqual(clean);
    expect(report(text)).toEqual(clean);
  });

  it('does not offer prose braces to the guard', () => {
    const text = [draft, 'src/{a,b}.ts and ${x}'].join('\n');
    expect(parseJsonLooseValidated(text, accept)).toEqual(clean);
    const seen: unknown[] = [];
    parseJsonLooseValidated(text, (value) => seen.push(value), { agentReport: true });
    expect(seen).toEqual([clean.value]);
  });
});

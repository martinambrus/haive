import { describe, it, expect } from 'vitest';
import {
  CLI_RULES_START,
  CLI_RULES_END,
  dedupLines,
  buildCliRulesBlock,
  buildRepoCliRulesBlock,
  resolveEffectiveRules,
  inheritsDefaultRules,
  extractRegion,
  upsertRegion,
  LEGACY_RTK_MD_BODY,
  LEGACY_RTK_MD_SHA256,
} from '../src/templates/cli-rules.js';
import { promptNamesAgentPath } from '../src/cli-providers/catalog.js';
import { normalizeAgentRulesOverride } from '../src/project-state/settings.js';
import { normalizeContent, sha256Hex } from '../src/templates/manifest.js';
import {
  DEFAULT_AGENT_RULES,
  KNOWN_DEFAULT_RULES_HASHES,
} from '../src/constants/default-agent-rules.js';

const PI_START = '<!-- haive:project-info -->';
const PI_END = '<!-- /haive:project-info -->';

// A representative AGENTS.md with a project-info region and trailing user text,
// but no cli-rules region yet.
const HOST_NO_RULES = `# AGENTS.md

${PI_START}
name: demo
${PI_END}

User-owned notes below.
`;

const hash = (s: string) => sha256Hex(normalizeContent(s));

describe('dedupLines', () => {
  it('dedupes on trimmed content, first occurrence wins', () => {
    const out = dedupLines(['- a\n- b', '  - a  \n- c']);
    expect(out).toBe('- a\n- b\n- c\n');
  });

  it('keeps every paragraph break, rule and code fence', () => {
    const block = '# A\n\none\n\ntwo\n\n---\n\n```\nx\n```\n\nthree';
    expect(dedupLines([block])).toBe(`${block}\n`);
  });

  it('keeps a repeated fence that carries a language tag', () => {
    const block = '```json\n{"a":1}\n```\n\n```json\n{"b":2}\n```';
    expect(dedupLines([block])).toBe(`${block}\n`);
  });

  it('keeps a fenced example whole when an earlier block shares one of its lines', () => {
    const a = 'Schema A:\n```json\n{\n  "type": "object",\n  "a": 1\n}\n```';
    const b = 'Schema B:\n```json\n{\n  "type": "object",\n  "b": 2\n}\n```';
    expect(dedupLines([a, b])).toBe(`${a}\n${b}\n`);
  });

  it('drops a fence identical to one already emitted, delimiters and all', () => {
    const fence = '```\nreport\n```';
    expect(dedupLines([`one\n${fence}`, `two\n${fence}`])).toBe(`one\n${fence}\ntwo\n`);
  });

  it('adds nothing for a block identical to an earlier one', () => {
    const block = 'one\n\n```\nx\n```\n';
    expect(dedupLines([block, block, `  ${block}`])).toBe(dedupLines([block]));
  });

  it('renders the shipped default without losing a line', () => {
    expect(dedupLines([DEFAULT_AGENT_RULES])).toBe(`${DEFAULT_AGENT_RULES.trim()}\n`);
  });
});

describe('buildCliRulesBlock', () => {
  it('returns null when no provider has non-empty rules', () => {
    expect(buildCliRulesBlock([])).toBeNull();
    expect(buildCliRulesBlock(['', '   ', '\n'])).toBeNull();
  });

  it('wraps the deduped merge in the cli-rules markers', () => {
    const block = buildCliRulesBlock(['- a\n- b', '- b\n- c']);
    expect(block).toBe(`${CLI_RULES_START}\n- a\n- b\n- c\n${CLI_RULES_END}\n`);
  });

  it('is order-sensitive across differing provider rules (caller must sort)', () => {
    const ab = buildCliRulesBlock(['- a', '- b']);
    const ba = buildCliRulesBlock(['- b', '- a']);
    expect(ab).not.toBe(ba);
  });
});

describe('resolveEffectiveRules', () => {
  it('inherits the live default when rules are empty or whitespace', () => {
    expect(resolveEffectiveRules('')).toBe(DEFAULT_AGENT_RULES);
    expect(resolveEffectiveRules('   \n\t')).toBe(DEFAULT_AGENT_RULES);
  });

  it('inherits the live default for a verbatim copy of a shipped default', () => {
    // DEFAULT_AGENT_RULES's own hash is in KNOWN_DEFAULT_RULES_HASHES.
    expect(resolveEffectiveRules(DEFAULT_AGENT_RULES)).toBe(DEFAULT_AGENT_RULES);
  });

  it('keeps an explicit override as-is', () => {
    expect(resolveEffectiveRules('- my custom rule')).toBe('- my custom rule');
  });

  it('names no agent directory, which would end agent isolation wherever it is read', () => {
    expect(promptNamesAgentPath(DEFAULT_AGENT_RULES, '/haive/workdir')).toBe(false);
  });

  it("keeps the shipped default's own hash in KNOWN_DEFAULT_RULES_HASHES", () => {
    // The test above cannot catch a missing hash: an unknown hash returns the
    // input, which there IS the default. Editing the rules needs this to fail.
    expect(KNOWN_DEFAULT_RULES_HASHES.has(sha256Hex(DEFAULT_AGENT_RULES))).toBe(true);
  });
});

describe('inheritsDefaultRules', () => {
  it('explains both worktree masks and keeps the previous default inheriting', () => {
    expect(DEFAULT_AGENT_RULES).toContain('read-only pointer to an empty directory');
    expect(DEFAULT_AGENT_RULES).toContain('zero-byte');
    expect(DEFAULT_AGENT_RULES).toContain('do not run git commands');
    expect(
      KNOWN_DEFAULT_RULES_HASHES.has(
        '9befba7c46292aad839b7ee397bc1687d4822f53f9da7471b43cab87feeb8bc7',
      ),
    ).toBe(true);
  });

  it('reads empty rules and a copy of a shipped default as inheriting', () => {
    expect(inheritsDefaultRules('')).toBe(true);
    expect(inheritsDefaultRules('  \n')).toBe(true);
    expect(inheritsDefaultRules(DEFAULT_AGENT_RULES)).toBe(true);
  });

  it('reads anything else as an override, a one-character edit of the default included', () => {
    expect(inheritsDefaultRules('- my custom rule')).toBe(false);
    expect(inheritsDefaultRules(`${DEFAULT_AGENT_RULES}x`)).toBe(false);
  });
});

describe('buildRepoCliRulesBlock', () => {
  it('follows the live default while the repository holds no override', () => {
    expect(buildRepoCliRulesBlock(null)).toBe(buildCliRulesBlock([DEFAULT_AGENT_RULES]));
    expect(buildRepoCliRulesBlock(undefined)).toBe(buildRepoCliRulesBlock(null));
  });

  it('renders an override as written and nothing of the default', () => {
    const block = buildRepoCliRulesBlock('- only this rule\n');
    expect(block).toBe(buildCliRulesBlock(['- only this rule\n']));
    expect(block).not.toContain(DEFAULT_AGENT_RULES.split('\n')[0]!);
  });

  it('reads an empty or whitespace-only override as no block, where a provider would inherit', () => {
    expect(buildRepoCliRulesBlock('')).toBeNull();
    expect(buildRepoCliRulesBlock('  \n')).toBeNull();
    expect(buildRepoCliRulesBlock('  \n\t')).toBeNull();
    expect(resolveEffectiveRules('')).toBe(DEFAULT_AGENT_RULES);
  });

  it('keeps the override on the default when it is a copy of the default', () => {
    expect(buildRepoCliRulesBlock(DEFAULT_AGENT_RULES)).toBe(buildRepoCliRulesBlock(null));
  });

  // The override is the repository's own text, and the region is what its agents read: a line it
  // repeats is an instruction written twice (under two headings, in two command lists), never a
  // duplicate to drop.
  const inRegion = (text: string) => `${CLI_RULES_START}\n${text}${CLI_RULES_END}\n`;

  it('keeps a prose line the override repeats', () => {
    const override =
      '# Rules\n\nRun the tests before you finish.\n\n## Web\n\nRun the tests before you finish.\n';
    expect(buildRepoCliRulesBlock(override)).toBe(inRegion(override));
  });

  it('keeps the commands of an indented code block that repeat', () => {
    const override =
      '# Testing\n\n    cd packages/api\n    pnpm test\n    cd ../web\n    pnpm test\n';
    expect(buildRepoCliRulesBlock(override)).toBe(inRegion(override));
  });

  it('keeps a fenced block the override repeats', () => {
    const fence = '```sh\npnpm test\n```';
    const override = `# API\n\n${fence}\n\n# Web\n\n${fence}\n`;
    expect(buildRepoCliRulesBlock(override)).toBe(inRegion(override));
  });

  it('shapes an override that repeats nothing exactly as the merge shapes it', () => {
    const override = '\n\n# Rules\n\n- one\n- two\n\n\n\n```sh\npnpm test\n```\n\n\n\nlast\n\n\n';
    expect(buildRepoCliRulesBlock(override)).toBe(buildCliRulesBlock([override]));
    expect(buildRepoCliRulesBlock(override)).toBe(
      inRegion('# Rules\n\n- one\n- two\n\n```sh\npnpm test\n```\n\nlast\n'),
    );
  });

  // The indent of an override's first line is part of what it says: without it an indented code
  // block opens as a paragraph, and the first item of an indented list becomes the parent of the next.
  it.each([
    ['an indented code block', '    cd packages/api\n    pnpm test\n'],
    ['an indented list', '  - rule one\n  - rule two\n'],
    ['a tab-indented block', '\tpnpm test\n'],
  ])('keeps the indent of a first line that opens %s', (_what, override) => {
    expect(buildRepoCliRulesBlock(override)).toBe(inRegion(override));
  });

  it('drops the blank lines before an indented first line, and only those', () => {
    expect(buildRepoCliRulesBlock('\n\n    pnpm test\n')).toBe(inRegion('    pnpm test\n'));
    expect(buildRepoCliRulesBlock('  \n\t\n\n\n    pnpm test\n')).toBe(inRegion('    pnpm test\n'));
  });

  it('still ends an indented override on exactly one newline', () => {
    expect(buildRepoCliRulesBlock('    pnpm test')).toBe(inRegion('    pnpm test\n'));
    expect(buildRepoCliRulesBlock('    pnpm test  \n\n\n  \n')).toBe(inRegion('    pnpm test\n'));
  });

  it('keeps whatever whitespace opens the first line, as it keeps it on every other line', () => {
    expect(buildRepoCliRulesBlock('\n\u3000\u3000first\n\u3000\u3000second\n')).toBe(
      inRegion('\u3000\u3000first\n\u3000\u3000second\n'),
    );
  });

  it('leaves the default and the merge of provider rules trimmed as they were', () => {
    expect(buildRepoCliRulesBlock(null)).toBe(inRegion(`${DEFAULT_AGENT_RULES.trim()}\n`));
    expect(buildCliRulesBlock(['    pnpm test\n- b'])).toBe(inRegion('pnpm test\n- b\n'));
  });
});

describe('extractRegion', () => {
  it('returns the marker-inclusive span', () => {
    const block = buildCliRulesBlock(['- a'])!;
    const file = upsertRegion(HOST_NO_RULES, block, CLI_RULES_START, CLI_RULES_END);
    const span = extractRegion(file, CLI_RULES_START, CLI_RULES_END);
    expect(span).not.toBeNull();
    expect(span!.startsWith(CLI_RULES_START)).toBe(true);
    expect(span!.endsWith(CLI_RULES_END)).toBe(true);
  });

  it('returns null when markers are absent', () => {
    expect(extractRegion(HOST_NO_RULES, CLI_RULES_START, CLI_RULES_END)).toBeNull();
  });
});

describe('upsertRegion + round-trip hash invariant', () => {
  it('appends when markers absent, and the written region re-extracts to the same hash', () => {
    const block = buildCliRulesBlock(['- a\n- b'])!;
    const written = upsertRegion(HOST_NO_RULES, block, CLI_RULES_START, CLI_RULES_END);
    const extracted = extractRegion(written, CLI_RULES_START, CLI_RULES_END)!;
    // The drift comparison hashes normalizeContent(block) vs normalizeContent(disk region).
    expect(hash(extracted)).toBe(hash(block));
  });

  it("keeps the indent of an override's first line from the stored text to the file and its hash", () => {
    const stored = normalizeAgentRulesOverride('\r\n    cd packages/api\r\n    pnpm test  \r\n');
    expect(stored).toEqual({ ok: true, value: '\n    cd packages/api\n    pnpm test\n' });
    const block = buildRepoCliRulesBlock(stored.ok ? stored.value : null)!;
    const written = upsertRegion(HOST_NO_RULES, block, CLI_RULES_START, CLI_RULES_END);
    const extracted = extractRegion(written, CLI_RULES_START, CLI_RULES_END)!;
    expect(extracted).toBe(
      `${CLI_RULES_START}\n    cd packages/api\n    pnpm test\n${CLI_RULES_END}`,
    );
    expect(hash(extracted)).toBe(hash(block));
  });

  it('replaces the region in place on re-apply and leaves other regions intact', () => {
    const v1 = upsertRegion(
      HOST_NO_RULES,
      buildCliRulesBlock(['- a'])!,
      CLI_RULES_START,
      CLI_RULES_END,
    );
    const newBlock = buildCliRulesBlock(['- a\n- b\n- c'])!;
    const v2 = upsertRegion(v1, newBlock, CLI_RULES_START, CLI_RULES_END);
    // cli-rules region updated...
    expect(hash(extractRegion(v2, CLI_RULES_START, CLI_RULES_END)!)).toBe(hash(newBlock));
    // ...project-info region and user text untouched, no duplicated cli-rules markers.
    expect(extractRegion(v2, PI_START, PI_END)).toBe(`${PI_START}\nname: demo\n${PI_END}`);
    expect(v2).toContain('User-owned notes below.');
    expect(v2.match(new RegExp(CLI_RULES_START, 'g'))!.length).toBe(1);
  });

  it('removes the region (markers and all) when given an empty block', () => {
    const v1 = upsertRegion(
      HOST_NO_RULES,
      buildCliRulesBlock(['- a'])!,
      CLI_RULES_START,
      CLI_RULES_END,
    );
    const removed = upsertRegion(v1, '', CLI_RULES_START, CLI_RULES_END);
    expect(extractRegion(removed, CLI_RULES_START, CLI_RULES_END)).toBeNull();
    expect(removed).not.toContain(CLI_RULES_START);
    // project-info survives the removal.
    expect(extractRegion(removed, PI_START, PI_END)).toBe(`${PI_START}\nname: demo\n${PI_END}`);
  });
});

describe('LEGACY_RTK_MD_SHA256', () => {
  it('names the RTK body the legacy RTK.md files were written with', () => {
    // Both are frozen: they name bytes already on disk, whatever RTK_SLIM says now.
    expect(sha256Hex(normalizeContent(LEGACY_RTK_MD_BODY))).toBe(LEGACY_RTK_MD_SHA256);
  });
});

it('keeps duplicate indented fence and code lines in separate list items', () => {
  const text =
    '- First\n\n    ```sh\n    echo same\n    ```\n\n- Second\n\n    ```sh\n    echo same\n    echo other\n    ```';
  expect(dedupLines([text]).trimEnd()).toBe(text);
});

import { stripVTControlCharacters } from 'node:util';
import type { TestFramework } from './08b-test-management.js';
import { checkOutputExcerpt } from './_fix-loop.js';

export type TestRerun =
  | { framework: TestFramework | null; classification: 'not-rerun'; reason: string }
  | {
      framework: TestFramework;
      classification: 'flaky' | 'failed' | 'inconclusive';
      ids: string[];
      durationMs: number;
      firstOutput: string;
      rerunOutput: string;
    };

interface TestFilter {
  args: string[];
  /** A positional selector must replace the original file list or those files run in full. */
  replaceFiles?: boolean;
}

interface Selection extends TestFilter {
  ids: string[];
  passed: (summary: string) => number;
}

export const RERUN_LIMITS = { ids: 50, idChars: 512 };
const plain = (s: string) => stripVTControlCharacters(s).replace(/\r/g, '');
const count = (text: string, pattern: RegExp) => Number(pattern.exec(text)?.[1] ?? 0);
const names = (text: string, pattern: RegExp) =>
  Array.from(text.matchAll(pattern), (m) => m[1]!.trim());
const complete = (ids: string[], failed: number) =>
  failed > 0 &&
  ids.length === failed &&
  new Set(ids).size === failed &&
  ids.every((id) => id.length > 0 && !/\p{Cc}/u.test(id));

// Use the group's own framework. Only accept a complete failure summary, since
// rerunning one visible failure from a clipped report could hide another.
function selectFailures(framework: TestFramework, text: string): Selection | null {
  switch (framework) {
    case 'vitest': {
      const ids = names(text, /^ FAIL +(.+)$/gm);
      if (
        !complete(ids, count(text, /^ +Tests +([0-9]+) failed\b/m)) ||
        !ids.every((id) => id.includes(' > ')) ||
        /^ +Errors +[1-9]/m.test(text)
      )
        return null;
      return {
        ids,
        args: ['--last-failed'],
        passed: (s) => count(s, /^ +Tests +([0-9]+) passed\b/m),
      };
    }
    case 'playwright': {
      const summary = /^  (\d+) failed\n((?:    [^\n]+(?:\n|$))+)/m.exec(text);
      if (
        !summary ||
        /^  \d+ (?:did not run|interrupted|errors? (?:was|were) not a part)/m.test(text)
      )
        return null;
      const ids = names(summary[2]!, /^    (.+)$/gm);
      if (!complete(ids, Number(summary[1])) || !ids.every((id) => id.includes(' › '))) return null;
      return { ids, args: ['--last-failed'], passed: (s) => count(s, /^  (\d+) passed\b/m) };
    }
    case 'pytest': {
      const ids = names(text, /^FAILED (\S+)(?: - |$)/gm);
      // A node id is a path argument even when printed by a test. Keep it
      // relative and safe across both shells used by DDEV.
      if (
        !complete(ids, count(text, /^=+ (\d+) failed\b/m)) ||
        !ids.every(
          (id) => /^[\w.][\w./-]*\.py::\w+(?:::\w+)*$/.test(id) && !id.split('/').includes('..'),
        ) ||
        /\b\d+ errors?\b/i.test(text)
      )
        return null;
      return { ids, args: ids, replaceFiles: true, passed: (s) => count(s, /^=+ (\d+) passed\b/m) };
    }
    case 'phpunit': {
      const ids = names(text, /^\d+\) (.+)$/gm);
      const failures = count(text, /^Tests: .*Failures: (\d+)/m);
      const errors = count(text, /^Tests: .*Errors: (\d+)/m);
      if (
        !complete(ids, failures + errors) ||
        !ids.every((id) => /^[\w\\]+::\w+$/.test(id)) ||
        /^Tests: .*(?:Warnings|Risky|Incomplete):/m.test(text)
      )
        return null;
      const pattern = ids.map((id) => id.replaceAll('\\', '\\\\')).join('|');
      return {
        ids,
        args: ['--filter', `/^(?:${pattern})$/`],
        passed: (s) => count(s, /^OK \((\d+) tests?[,)]/m),
      };
    }
    case 'jest': {
      // A name filter applies to every selected suite. Only one failing
      // suite makes the association between file and full titles unambiguous.
      const files = names(text, /^FAIL +([^ \n]+)$/gm);
      const titles = names(text, /^  ● (.+)$/gm);
      const file = files[0];
      if (
        files.length !== 1 ||
        !file ||
        !/^[\w.][\w./-]*$/.test(file) ||
        file.split('/').includes('..') ||
        !complete(titles, count(text, /^Tests: +(\d+) failed\b/m))
      )
        return null;
      const pattern = titles
        .map((t) => t.replaceAll(' › ', ' ').replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
        .join('|');
      return {
        ids: titles.map((t) => `${file} > ${t}`),
        replaceFiles: true,
        args: ['--runTestsByPath', file, '--testNamePattern', `^(?:${pattern})$`],
        passed: (s) => count(s, /^Tests: +(?:\d+ skipped, )?(\d+) passed\b/m),
      };
    }
    default:
      return null;
  }
}

export async function rerunFailures(
  framework: TestFramework | null,
  output: string,
  execute: (filter: TestFilter) => Promise<{ ran: boolean; passed: boolean; output: string }>,
  files?: string[],
  limits = RERUN_LIMITS,
): Promise<TestRerun> {
  const skip = (reason: string): TestRerun => ({ framework, classification: 'not-rerun', reason });
  if (
    !framework ||
    framework === 'pkg-script' ||
    framework === 'composer-script' ||
    framework === 'cypress'
  )
    return skip('No reliable failing-test filter for this command.');
  const selection = selectFailures(framework, plain(output));
  if (
    !selection ||
    selection.ids.length > limits.ids ||
    selection.ids.some((id) => id.length > limits.idChars)
  )
    return skip('Could not read a complete, bounded set of failing test IDs.');
  // Never let a reported path expand a selective run beyond its original files.
  if (files && selection.replaceFiles) {
    const paths = new Set(files.map((file) => file.replace(/^\.\//, '')));
    const selected =
      framework === 'pytest'
        ? selection.args.map((id) => id.split('::')[0]!)
        : [selection.args[1]!];
    if (!selected.every((file) => paths.has(file.replace(/^\.\//, ''))))
      return skip('Failing test IDs do not match the selected files.');
  }
  const started = performance.now();
  const result = await execute({ args: selection.args, replaceFiles: selection.replaceFiles });
  const durationMs = Math.round(performance.now() - started);
  const confirmed =
    result.ran && result.passed && selection.passed(plain(result.output)) === selection.ids.length;
  return {
    framework,
    ids: selection.ids,
    durationMs,
    classification: confirmed ? 'flaky' : result.ran && !result.passed ? 'failed' : 'inconclusive',
    firstOutput: checkOutputExcerpt(output),
    rerunOutput: checkOutputExcerpt(result.output),
  };
}

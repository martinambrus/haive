import { stripVTControlCharacters } from 'node:util';
import type { StepContext } from '../../step-definition.js';
import { readValidationSnapshot, validationSnapshotDigest } from './_validation-snapshot.js';
import type { TestFramework } from './08b-test-management.js';
import { checkOutputExcerpt } from './_fix-loop.js';

export type TestRerun =
  | {
      framework: TestFramework | null;
      classification: 'not-rerun' | 'inconclusive';
      reason: string;
    }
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
      if (!summary || /^  \d+ errors? (?:was|were) not a part/m.test(text)) return null;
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
      const files = names(text, /^FAIL +([^ \n]+)(?: +\(\d+(?:\.\d+)? s\))?$/gm);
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

// A matching failure count says nothing about tests the runner never reached.
function earlyStop(framework: TestFramework, text: string, command: string): string | null {
  if (framework === 'pytest' && /\bstopping after\b/i.test(text)) return 'pytest stopped early.';
  if (framework === 'vitest' || framework === 'jest') {
    if (/--bail\b/.test(command) || /\bbail['"]?\s*[:=]\s*['"]?(?:true|[1-9]\d*)\b/i.test(text))
      return 'Bail was enabled. The first run may have stopped early.';
    if (framework === 'vitest') {
      // A bail set in a config file can leave an unreported remainder in
      // either total, even when the runner never prints its configuration.
      for (const [, counts, total] of text.matchAll(
        /^ +(?:Test Files|Tests) +(\d.*) \((\d+)\) *$/gm,
      )) {
        const ran = count(counts!, /\b(\d+) failed\b/) + count(counts!, /\b(\d+) passed\b/);
        if (ran !== Number(total)) return 'Vitest reported incomplete test or file counts.';
      }
      if (!/^ +Tests +\d.* \(\d+\) *$/m.test(text)) return 'Vitest reported incomplete totals.';
    }
    if (framework === 'jest') {
      for (const [, ran, total] of text.matchAll(/\b(\d+) of (\d+) total\b/g))
        if (Number(ran) < Number(total)) return 'Jest stopped before running the full selection.';
    }
  }
  if (framework === 'phpunit') {
    const progress = Array.from(text.matchAll(/\b(\d+) *\/ *(\d+) *\(\s*\d+%\)/g)).at(-1);
    if (
      /\bstop-?on-?failure\b/i.test(command + '\n' + text) ||
      !progress ||
      Number(progress[1]) !== Number(progress[2]) ||
      Number(progress[2]) !== count(text, /^Tests: (\d+)/m)
    )
      return 'PHPUnit stopped early or reported incomplete progress.';
  }
  if (framework === 'playwright' && /^  \d+ (?:did not run|interrupted)/m.test(text))
    return 'Playwright stopped before running the full selection.';
  return null;
}

// The filtered tests cannot clear a separate reason for the process to fail.
function otherFailure(text: string, exitCode: number): string | null {
  if (
    exitCode !== 1 ||
    /ended without an exit status|\bSIG(?:KILL|TERM|SEGV|ABRT|INT)\b/i.test(text)
  )
    return 'The process did not finish with a normal test failure exit.';
  for (const line of text.split('\n')) {
    if (/\bcoverage\b/i.test(line) && /threshold|not reached|below|fail-under|not met/i.test(line))
      return 'The run reported a coverage threshold problem.';
    if (/open handles?|did not exit|failed to exit|still running after/i.test(line))
      return 'The runner reported open handles or failed to exit.';
    if (/tear[ -]?down|afterAll hook|after each hook/i.test(line))
      return 'The run reported a teardown problem.';
    if (/unhandled|uncaught|^\s*Errors +[1-9]|\b[1-9]\d* errors?\b/i.test(line))
      return 'The run reported errors outside the named failures.';
  }
  return null;
}

// A partial digest cannot establish equality. Take the baseline per group because
// a previous group or dependency installation may already have written files.
export async function captureTestTree(ctx: StepContext) {
  const fingerprint = async () =>
    validationSnapshotDigest(await readValidationSnapshot(ctx, { requireComplete: true })).sha256;
  const before = await fingerprint();
  return async () => {
    const after = await fingerprint();
    if (!before || !after) return 'Could not verify the test tree before and after the first run.';
    return before === after ? null : 'The test tree changed during the first run.';
  };
}

export async function rerunFailures(
  framework: TestFramework | null,
  output: string,
  execute: (filter: TestFilter) => Promise<{ ran: boolean; passed: boolean; output: string }>,
  {
    checkTree,
    exitCode = 1,
    files,
    limits = RERUN_LIMITS,
    command = '',
  }: {
    checkTree: () => Promise<string | null>;
    exitCode?: number;
    files?: string[];
    limits?: typeof RERUN_LIMITS;
    command?: string;
  },
): Promise<TestRerun> {
  const skip = (reason: string): TestRerun => ({ framework, classification: 'not-rerun', reason });
  if (
    !framework ||
    framework === 'pkg-script' ||
    framework === 'composer-script' ||
    framework === 'cypress'
  )
    return skip('No reliable failing-test filter for this command.');
  const text = plain(output);
  const inconclusive = (reason: string): TestRerun => ({
    framework,
    classification: 'inconclusive',
    reason,
  });
  if (framework === 'playwright' && /writing actual/i.test(text))
    return inconclusive('Playwright wrote a snapshot during the first run.');
  const other = otherFailure(text, exitCode);
  if (other) return inconclusive(other);
  const stop = earlyStop(framework, text, command);
  if (stop) return inconclusive(stop);
  if (framework === 'jest' && count(text, /^Test Suites: +(\d+) failed\b/m) !== 1)
    return inconclusive('Jest did not confirm exactly one failing suite.');
  const selection = selectFailures(framework, text);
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
  const changed = await checkTree();
  if (changed) return inconclusive(changed);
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

import { stripVTControlCharacters } from 'node:util';
import type { StepContext } from '../../step-definition.js';
import { readValidationSnapshot, validationSnapshotDigest } from './_validation-snapshot.js';
import type { CommandExit } from './_node-deps.js';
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
      reason?: string;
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
  failed: (summary: string) => number;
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
function selectFailures(
  framework: TestFramework,
  text: string,
): Selection | { reason: string } | null {
  switch (framework) {
    case 'vitest': {
      const failed = (s: string) => count(s, /^ +Tests +([0-9]+) failed\b/m);
      const ids = names(text, /^ FAIL +(.+)$/gm);
      if (
        !complete(ids, failed(text)) ||
        !ids.every((id) => id.includes(' > ')) ||
        /^ +Errors +[1-9]/m.test(text)
      )
        return null;
      return {
        ids,
        failed,
        args: ['--last-failed'],
        passed: (s) => count(s, /^ +Tests +([0-9]+) passed\b/m),
      };
    }
    case 'playwright': {
      const summary = /^  (\d+) failed\n((?:    [^\n]+(?:\n|$))+)/m.exec(text);
      if (!summary || /^  \d+ errors? (?:was|were) not a part/m.test(text)) return null;
      const ids = names(summary[2]!, /^    (.+)$/gm);
      if (!complete(ids, Number(summary[1])) || !ids.every((id) => id.includes(' › '))) return null;
      return {
        ids,
        failed: (s) => count(s, /^  (\d+) failed\b/m),
        args: ['--last-failed'],
        passed: (s) => count(s, /^  (\d+) passed\b/m),
      };
    }
    case 'pytest': {
      const failed = (s: string) => count(s, /^=+ (\d+) failed\b/m);
      // With -rN a test can print a FAILED line even though pytest lists no IDs.
      const header = /^=+ short test summary info =+ *$/m.exec(text);
      if (!header) return { reason: 'pytest did not report a short test summary.' };
      const summary = text.slice(header.index + header[0].length);
      const ids = names(summary, /^FAILED (\S+)(?: - |$)/gm);
      // A node id is a path argument even when printed by a test. Keep it
      // relative and safe across both shells used by DDEV.
      if (
        !complete(ids, failed(summary)) ||
        !ids.every(
          (id) => /^[\w.][\w./-]*\.py::\w+(?:::\w+)*$/.test(id) && !id.split('/').includes('..'),
        ) ||
        /\b\d+ errors?\b/i.test(text)
      )
        return null;
      return {
        ids,
        failed,
        args: ids,
        replaceFiles: true,
        passed: (s) => count(s, /^=+ (\d+) passed\b/m),
      };
    }
    case 'phpunit': {
      const ids = names(text, /^\d+\) (.+)$/gm);
      const failed = (s: string) =>
        count(s, /^Tests: .*Failures: (\d+)/m) + count(s, /^Tests: .*Errors: (\d+)/m);
      if (
        !complete(ids, failed(text)) ||
        !ids.every((id) => /^[\w\\]+::\w+$/.test(id)) ||
        /^Tests: .*(?:Warnings|Risky|Incomplete):/m.test(text)
      )
        return null;
      const pattern = ids.map((id) => id.replaceAll('\\', '\\\\')).join('|');
      return {
        ids,
        failed,
        args: ['--filter', `/^(?:${pattern})$/`],
        passed: (s) => count(s, /^OK \((\d+) tests?[,)]/m),
      };
    }
    case 'jest': {
      const failed = (s: string) => count(s, /^Tests: +(\d+) failed\b/m);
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
        !complete(titles, failed(text))
      )
        return null;
      // Jest joins nested names with a space, and a test's own name can hold ` › `.
      // Select both readings: an extra match fails the exact pass count below.
      const pattern = titles
        .map((t) =>
          t
            .split(' › ')
            .map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
            .join('(?: | › )'),
        )
        .join('|');
      return {
        failed,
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
    if (/^Tests: .*(?:Deprecations|Notices):/i.test(line))
      return 'PHPUnit reported deprecations or notices that may independently fail the run.';
    // Symfony's PHPUnit bridge (Drupal among others) can fail the run on a deprecation threshold
    // while its Tests line counts only the named failures.
    if (
      /^(?:Remaining (?:direct |indirect |self )?|Other |Unsilenced )?deprecation notices \(\d+\)/i.test(
        line.trim(),
      )
    )
      return 'The Symfony PHPUnit bridge reported deprecation notices that may independently fail the run.';
    if (
      (/\bcoverage\b/i.test(line) &&
        /threshold|not reached|below|fail-under|not met/i.test(line)) ||
      /ERROR: Uncovered \w+ \(\d+\) exceed .*threshold/i.test(line) ||
      (/Uncovered count for /i.test(line) && /\bexceeds\b/i.test(line))
    )
      return 'The run reported a coverage threshold problem.';
    // Obsolete snapshots can fail a CI run on their own, in a suite the filter never selects.
    if (/\bsnapshots?\b.*\bobsolete\b|\bobsolete\b.*\bsnapshots?\b/i.test(line))
      return 'The run reported obsolete snapshots, which can fail it on their own.';
    if (/open handles?|did not exit|failed to exit|still running after/i.test(line))
      return 'The runner reported open handles or failed to exit.';
    if (/error during close|tear[ -]?down|afterAll hook|after each hook/i.test(line))
      return 'The run reported a teardown problem.';
    if (/unhandled|uncaught|^\s*Errors +[1-9]|\b[1-9]\d* errors?\b/i.test(line))
      return 'The run reported errors outside the named failures.';
  }
  return null;
}

// Any positional word after the runner is read as a file selector; a flag's value also counts,
// which only declines a rerun.
function namesOwnFiles(command: string): boolean {
  const words = command.trim().split(/\s+/).filter(Boolean);
  const runner = words.findIndex((word) =>
    /(?:^|\/)(?:jest|vitest|pytest|phpunit|playwright)$/.test(word),
  );
  if (runner < 0) return false;
  const rest = words.slice(runner + 1);
  if (words[runner]!.endsWith('playwright') && rest[0] === 'test') rest.shift();
  return rest.some((word) => !word.startsWith('-'));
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
    playwrightFilter,
    exitCode = 1,
    timedOut,
    signal,
    files,
    limits = RERUN_LIMITS,
    command = '',
  }: Partial<CommandExit> & {
    checkTree: () => Promise<string | null>;
    playwrightFilter?: () => Promise<boolean>;
    files?: string[];
    limits?: typeof RERUN_LIMITS;
    command?: string;
  },
): Promise<TestRerun> {
  const skip = (reason: string): TestRerun => ({ framework, classification: 'not-rerun', reason });
  const text = plain(output);
  const inconclusive = (reason: string): TestRerun => ({
    framework,
    classification: 'inconclusive',
    reason,
  });
  if (timedOut) return inconclusive('The test process timed out on the host.');
  if (signal) return inconclusive('The test process ended on a signal.');
  if (/Property failed after|Counterexample:|Falsifying example|minimal failing input/i.test(text))
    return inconclusive('A filtered rerun may not replay the property test counterexample.');
  if (
    !framework ||
    framework === 'pkg-script' ||
    framework === 'composer-script' ||
    framework === 'cypress'
  )
    return skip('No reliable failing-test filter for this command.');
  if (framework === 'playwright' && /writing actual/i.test(text))
    return inconclusive('Playwright wrote a snapshot during the first run.');
  const other = otherFailure(text, exitCode);
  if (other) return inconclusive(other);
  const stop = earlyStop(framework, text, command);
  if (stop) return inconclusive(stop);
  if (framework === 'jest' && count(text, /^Test Suites: +(\d+) failed\b/m) !== 1)
    return inconclusive('Jest did not confirm exactly one failing suite.');
  const selection = selectFailures(framework, text);
  if (selection && 'reason' in selection) return inconclusive(selection.reason);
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
  // A command that names its own test files keeps them beside the filter, so passing tests in
  // those files would run again. Only a selective group, whose files are replaced, is safe.
  if (selection.replaceFiles && !files && namesOwnFiles(command))
    return skip('The command names its own test files, which a filtered rerun cannot replace.');
  if (framework === 'vitest' && count(text, /^ *RUN +v(\d+)\./m) < 5)
    return inconclusive('Could not confirm Vitest 5 or later for --last-failed.');
  if (framework === 'playwright' && !(await playwrightFilter?.()))
    return inconclusive('Could not confirm Playwright 1.44 or later for --last-failed.');
  const changed = await checkTree();
  if (changed) return inconclusive(changed);
  const started = performance.now();
  const result = await execute({ args: selection.args, replaceFiles: selection.replaceFiles });
  const durationMs = Math.round(performance.now() - started);
  const summary = plain(result.output);
  const failed = result.ran && selection.failed(summary) > 0;
  const passed = selection.passed(summary);
  const empty =
    /no (?:failed )?tests? (?:ran|found|collected)|unknown (?:option|flag)|collected 0 items/i.test(
      summary,
    );
  const counted =
    result.ran && result.passed && !empty && !failed && passed === selection.ids.length;
  // A rerun that writes a snapshot or another file can pass only because of that write.
  const rerunChanged = counted ? await checkTree() : null;
  const confirmed = counted && !rerunChanged;
  const reason = rerunChanged
    ? 'The test tree changed during the filtered rerun, or could not be verified.'
    : !result.ran
      ? 'The filtered rerun could not start.'
      : empty || !passed
        ? 'The rerun reported no matching test results.'
        : !result.passed
          ? 'The rerun exited unsuccessfully without a failed test.'
          : 'The rerun pass count did not match the first failure count.';
  return {
    framework,
    ids: selection.ids,
    durationMs,
    classification: confirmed ? 'flaky' : failed ? 'failed' : 'inconclusive',
    ...(!confirmed && !failed ? { reason } : {}),
    firstOutput: checkOutputExcerpt(output),
    rerunOutput: checkOutputExcerpt(result.output),
  };
}

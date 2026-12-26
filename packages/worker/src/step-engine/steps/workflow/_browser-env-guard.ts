import type { BROWSER_VERIFICATION_OUTPUT_CONTRACT, OutputFor } from '@haive/shared/step-outputs';
import { isDocsOnlyChange, MAX_LISTED_FILES, type BrowserFileSet } from './_impl-changes.js';

export interface BrowserObservation {
  httpStatus: number | null;
  referencesProse: boolean;
}

export type BrowserEnvironmentFailure = NonNullable<
  OutputFor<typeof BROWSER_VERIFICATION_OUTPUT_CONTRACT>['environmentFailure']
>;

interface FailureHint {
  description: string;
  evidence?: string;
  kind?: 'navigation_blocked' | 'assertion';
  requested_page?: string;
  status?: number;
}

type Evidence = { observation?: BrowserObservation } & (
  | { source: 'health'; failureCount: number }
  | { source: 'prepare'; appUrl: string | null; failures: FailureHint[] }
);

const ROOT_PROSE = /^(?:readme|changelog)(?:[-_][a-z0-9_-]+)?(?:\.(?:md|txt|rst))?$/i;

function ordinaryProse(files: BrowserFileSet | undefined): boolean {
  if (
    !files ||
    files.browserScan?.version !== 1 ||
    files.browserScan.ordinaryEdits !== true ||
    files.scanError !== null ||
    files.truncated !== false ||
    !Array.isArray(files.files) ||
    files.total !== files.files.length ||
    files.total > MAX_LISTED_FILES ||
    new Set(files.files).size !== files.total ||
    Object.keys(files.nestedRepositories ?? {}).length > 0
  )
    return false;
  return (
    files.files.every(
      (path) =>
        typeof path === 'string' &&
        ROOT_PROSE.test(path) &&
        !/generated|[-_]site\b/i.test(path) &&
        typeof files.changedLines?.[path] === 'string',
    ) && isDocsOnlyChange(files, { allowExtensionlessProse: true })
  );
}

/** Only the worker measures a response. Neither an installer path, a trace
 * nor the tester's interpretation can establish an environment failure. */
export function classifyBrowserEnvFailure(
  files: BrowserFileSet | undefined,
  evidence: Evidence,
): BrowserEnvironmentFailure | null {
  const { observation, source } = evidence;
  const status = observation?.httpStatus;
  if (
    status == null ||
    !Number.isInteger(status) ||
    status < 500 ||
    status > 599 ||
    observation?.referencesProse !== false ||
    !ordinaryProse(files)
  )
    return null;

  let failureIndices: number[];
  if (evidence.source === 'health') {
    // All entries come from this one health check (status, error page, fatal log).
    failureIndices = Array.from({ length: evidence.failureCount }, (_, i) => i);
  } else {
    const { appUrl, failures } = evidence;
    // Only the observed page, errors and logs can implicate the file. The
    // tester can name it as the subject of a test or a screenshot.
    const selected = appUrl && URL.parse(appUrl)?.href;
    if (!selected) return null;
    failureIndices = [];
    for (const [i, failure] of failures.entries()) {
      if (
        failure.kind === 'navigation_blocked' &&
        failure.status === status &&
        failure.requested_page &&
        URL.parse(failure.requested_page)?.href === selected &&
        failure.description.trim()
      )
        failureIndices.push(i);
    }
  }
  return failureIndices.length
    ? { reason: 'prose_only_5xx', source, httpStatus: status, failureIndices }
    : null;
}

/** A partial match reduces the repair list only. A complete one stops both loops. */
export function fullyExplained(
  failure: BrowserEnvironmentFailure | null | undefined,
  count: number,
): failure is BrowserEnvironmentFailure {
  return (
    failure?.reason === 'prose_only_5xx' &&
    (failure.source === 'prepare' || failure.source === 'health') &&
    Number.isInteger(failure.httpStatus) &&
    failure.httpStatus >= 500 &&
    failure.httpStatus <= 599 &&
    count > 0 &&
    Array.isArray(failure.failureIndices) &&
    failure.failureIndices.length === count &&
    failure.failureIndices.every((index, i) => index === i)
  );
}

export function browserEnvironmentNote(failure: BrowserEnvironmentFailure): string {
  return `The selected page returned HTTP ${failure.httpStatus}. The change only edits README or CHANGELOG prose, so the server failure appears unrelated. Automatic repair stopped.`;
}

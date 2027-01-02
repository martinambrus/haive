import type { schema } from '@haive/database';

/** Host-written refusal prefix, shared by invocation writers and structural readers. */
export const PROVIDER_CONTENT_FILTER_HEADLINE = 'Provider refused the prompt (content filter)';

// Reserved host provenance in concerns. Agent-written concerns are stripped at ingest.
export const DAG_NO_CHANGE_MARKER = 'DAG_HOST_NO_CHANGE';
export const DAG_BLOCKED_BY_MARKER = 'DAG_HOST_BLOCKED_BY:';
export const DAG_DISPATCH_REFUSED_MARKER = 'DAG_HOST_DISPATCH_REFUSED:';
export const DAG_FINAL_FAILURE_MARKER = 'DAG_HOST_FINAL_FAILURE';

/** Only display copy is decoded. The stored concerns still identify a blocked issue on retry. */
export function dagBlockerReason(reason: string): string {
  if (!reason.startsWith(DAG_BLOCKED_BY_MARKER)) return reason;
  try {
    const keys: unknown = JSON.parse(reason.slice(DAG_BLOCKED_BY_MARKER.length));
    if (
      Array.isArray(keys) &&
      keys.length > 0 &&
      keys.every((key) => typeof key === 'string' && key.trim())
    ) {
      return `blocked by ${keys.length === 1 ? 'issue' : 'issues'} ${keys.join(', ')}`.replace(
        /\s+/g,
        ' ',
      );
    }
  } catch {
    // Older delivery notes could truncate the JSON before its closing bracket.
  }
  return 'blocked by a prerequisite';
}

export type DagIssueState = Pick<
  typeof schema.taskDagIssues.$inferSelect,
  | 'outcome'
  | 'resolution'
  | 'concerns'
  | 'mergeStatus'
  | 'mergedAt'
  | 'cliInvocationId'
  | 'errorMessage'
>;

type Issue = Omit<DagIssueState, 'errorMessage'>;

const unmerged = (i: Issue) => i.mergeStatus === null && i.mergedAt === null;
const completed = (i: Issue) => i.outcome === 'completed' || i.outcome === 'completed_with_debt';
export function issueNoChange(i: Issue): boolean {
  return (
    unmerged(i) &&
    completed(i) &&
    (i.resolution === null ||
      i.resolution === 'approved' ||
      i.resolution === 'completed_with_debt') &&
    (i.concerns === DAG_NO_CHANGE_MARKER ||
      i.concerns?.startsWith(`${DAG_NO_CHANGE_MARKER}\n`) === true)
  );
}
export function issueBlocked(i: Issue): boolean {
  return (
    unmerged(i) &&
    i.outcome === 'failed_unrecoverable' &&
    i.resolution === 'failed_unrecoverable' &&
    i.cliInvocationId === null &&
    i.concerns?.startsWith(DAG_BLOCKED_BY_MARKER) === true
  );
}
export function issueDispatchRefused(i: Issue): boolean {
  return (
    unmerged(i) &&
    i.outcome === 'failed_unrecoverable' &&
    i.resolution === 'failed_unrecoverable' &&
    i.cliInvocationId === null &&
    i.concerns?.startsWith(DAG_DISPATCH_REFUSED_MARKER) === true
  );
}
export function issueFinalFailure(i: Issue): boolean {
  return (
    unmerged(i) &&
    i.resolution === 'failed_unrecoverable' &&
    (i.concerns === DAG_FINAL_FAILURE_MARKER ||
      i.concerns?.startsWith(`${DAG_FINAL_FAILURE_MARKER}\n`) === true)
  );
}

export type DagIssueReason =
  | 'split'
  | 'merged'
  | 'dispatchRefused'
  | 'blocked'
  | 'noChange'
  | 'skipped'
  | 'refused'
  | 'failed'
  | 'unconfirmed';

/** Classify persisted structural state and host provenance, never agent-written prose. */
export function classifyDagIssue(i: DagIssueState): DagIssueReason {
  if (i.resolution === 'split') return 'split';
  if ((i.mergeStatus === 'clean' || i.mergeStatus === 'resolved') && i.mergedAt !== null)
    return 'merged';
  if (issueDispatchRefused(i)) return 'dispatchRefused';
  if (issueBlocked(i)) return 'blocked';
  if (issueNoChange(i)) return 'noChange';
  if (i.resolution === 'skipped') return 'skipped';
  if (i.outcome === 'failed_unrecoverable' || i.resolution === 'failed_unrecoverable') {
    return i.errorMessage?.startsWith(PROVIDER_CONTENT_FILTER_HEADLINE) ? 'refused' : 'failed';
  }
  return 'unconfirmed';
}

/** Reconcile, guidance, verification and fix-attempt measurements and insight journals remain available through the events API.
 * Keep them out of the human Activity feed, including future payload versions. */
export function activityEvents<T extends { eventType: string }>(events: readonly T[]): T[] {
  return events.filter(
    (event) =>
      event.eventType !== 'learning.reconciled' &&
      event.eventType !== 'guidance.injected' &&
      event.eventType !== 'guidance.recurred' &&
      event.eventType !== 'guidance.injection_missed' &&
      event.eventType !== 'fix_loop.attempt' &&
      event.eventType !== 'fix_loop.attempt_scored' &&
      event.eventType !== 'insight.batch' &&
      event.eventType !== 'insight.page' &&
      event.eventType !== 'task.markdown_report' &&
      event.eventType !== 'verification.tree' &&
      event.eventType !== 'verification.check_tamper' &&
      event.eventType !== 'task.claim_overlap_observed' &&
      event.eventType !== 'task.pr_merged',
  );
}

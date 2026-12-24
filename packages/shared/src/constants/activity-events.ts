/** Task event types kept out of the human Activity feed; `?type=` still returns them. */
export const HIDDEN_ACTIVITY_EVENT_TYPES: readonly string[] = [
  'learning.reconciled',
  'guidance.injected',
  'guidance.recurred',
  'guidance.injection_missed',
  'change_size.measured',
  'change_size.delivered',
  'fix_loop.attempt',
  'fix_loop.attempt_scored',
  'insight.batch',
  'insight.page',
  'task.markdown_report',
  'verification.tree',
  'verification.check_tamper',
  'verification.gate_observed',
  'task.claim_overlap_observed',
  'task.pr_merged',
];

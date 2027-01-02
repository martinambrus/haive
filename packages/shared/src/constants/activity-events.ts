/** A KB page an onboarding step wrote or removed, kept for the onboarding commit. */
export const KB_WRITES_EVENT = 'onboarding.kb_writes';

/** A skill 09_5 or 09_5b wrote, kept for the onboarding commit and the skills README. */
export const SKILL_WRITES_EVENT = 'onboarding.skill_writes';

/** A skill a step is about to write, read only by the ownership check. */
export const SKILL_OWNERSHIP_EVENT = 'skill.ownership';

/** The hash of a skills README index a step was about to write. */
export const SKILL_INDEX_WRITES_EVENT = 'onboarding.skill_index_writes';

/** A quarantine move or its README written by 07, kept for the onboarding commit. */
export const AGENT_MOVES_EVENT = 'onboarding.agent_moves';

/** A file 07 wrote and its hash, kept so a Retry can tell it from the person's. */
export const GENERATED_WRITES_EVENT = 'onboarding.generated_writes';

/** The KB page hashes before a 09_3 agent run, kept for the onboarding commit. */
export const KB_REVIEW_BASELINE_EVENT = 'onboarding.kb_review_baseline';

/** A path the upgrade apply wrote (hash) or removed (null), kept for the upgrade commit. */
export const UPGRADE_APPLY_PATHS_EVENT = 'upgrade.apply_paths';

/** The bytes 07 left at a path, which 12 checks before committing it. */
export const COMMIT_BYTES_EVENT = 'onboarding.commit_bytes';

/** What the upgrade apply did to one entry (null once undone), which a Retry starts from. */
export const UPGRADE_APPLY_CHOICE_EVENT = 'upgrade.apply_choice';

/** The rows an upgrade apply attempt retired, which undoing one of its choices makes live again. */
export const UPGRADE_APPLY_RETIRED_EVENT = 'upgrade.apply_retired';

/** An optional call that could not start in this generation has no invocation to replay. */
export const OPTIONAL_CALL_UNAVAILABLE_EVENT = 'step.optional_call_unavailable';

export const TASK_OUTCOMES = {
  merged: 'outcome.merged',
  closedUnmerged: 'outcome.closed_unmerged',
  reverted: 'outcome.reverted',
  reapplied: 'outcome.reapplied',
} as const;

/** Task event types kept out of the human Activity feed; `?type=` still returns them.
 * Host records of what a pass changed or a check observed are hidden here
 * (the gate rows show them to people). */
export const HIDDEN_ACTIVITY_EVENT_TYPES: readonly string[] = [
  'step.cleanup_defaults',
  'step.app_session_commit',
  'step.ai_fix_consumed',
  OPTIONAL_CALL_UNAVAILABLE_EVENT,
  'learning.reconciled',
  'guidance.injected',
  'guidance.recurred',
  'guidance.injection_missed',
  'change_size.measured',
  'change_size.delivered',
  'change_size.delivery_invalidated',
  'fix_loop.attempt',
  'fix_loop.attempt_scored',
  'insight.batch',
  'insight.page',
  'task.markdown_report',
  'verification.tree',
  'verification.check_tamper',
  'fix_tests.before',
  'fix_tests.after',
  'verification.gate_observed',
  'task.claim_overlap_observed',
  'task.pr_merged',
  ...Object.values(TASK_OUTCOMES),
  KB_WRITES_EVENT,
  AGENT_MOVES_EVENT,
  GENERATED_WRITES_EVENT,
  KB_REVIEW_BASELINE_EVENT,
  UPGRADE_APPLY_PATHS_EVENT,
  SKILL_WRITES_EVENT,
  COMMIT_BYTES_EVENT,
  UPGRADE_APPLY_CHOICE_EVENT,
  UPGRADE_APPLY_RETIRED_EVENT,
  SKILL_OWNERSHIP_EVENT,
  SKILL_INDEX_WRITES_EVENT,
];

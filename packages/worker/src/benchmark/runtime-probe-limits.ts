export const ROOT_CHECK_LIMITS = {
  totalMs: 20_000,
  commandTimeoutMs: 10_000,
  cleanup: { commandTimeoutMs: 10_000, totalMs: 30_000 },
};

export const ROOT_CHECK_FORGET_MS = ROOT_CHECK_LIMITS.commandTimeoutMs;
// The owned call and its containing scope each clean up before the index is forgotten.
export const ROOT_CHECK_TEARDOWN_MS = 2 * ROOT_CHECK_LIMITS.cleanup.totalMs + ROOT_CHECK_FORGET_MS;
export const ROOT_CHECK_BOUND_MS = ROOT_CHECK_LIMITS.totalMs + ROOT_CHECK_TEARDOWN_MS;
export const RUNTIME_PROBE_LIFETIME_MS = ROOT_CHECK_BOUND_MS + ROOT_CHECK_TEARDOWN_MS;

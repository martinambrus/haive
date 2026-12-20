export const RUN_WAITS = { openMs: 30_000, closeMs: 65_000 } as const;

export type RunWaits = { openMs?: number; closeMs?: number };

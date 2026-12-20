import type { JudgeCleanupCode } from './judge-exec.js';
export type ChildExecutionCode = 'runtime_mismatch' | 'child_refused' | 'child_ready_timeout';
const PATHS = new Set([
  'process.node',
  'process.platform',
  'process.arch',
  ...['recipeVersion', 'recipeHash', 'executionMode', 'worker', 'libraries', 'module'].map(
    (key) => `runtime.inventory.${key}`,
  ),
]);
/** Only fixed codes and whitelisted pin names cross this boundary. */
export class ChildExecutionRefusal extends Error {
  readonly paths: string[];
  constructor(
    readonly code: ChildExecutionCode,
    paths: readonly string[] = [],
    readonly cleanupCode?: JudgeCleanupCode,
  ) {
    super(code);
    this.paths = [...new Set(paths.filter((p) => PATHS.has(p)))].sort();
  }
}
export function childExecutionRefusal(error: unknown): ChildExecutionRefusal | null {
  if (error instanceof ChildExecutionRefusal) return error;
  if (!(error instanceof Error)) return null;
  const { code, paths, cleanupCode } = error as Error & {
    code?: unknown;
    paths?: unknown;
    cleanupCode?: unknown;
  };
  if (code !== 'runtime_mismatch' && code !== 'child_refused' && code !== 'child_ready_timeout')
    return null;
  return new ChildExecutionRefusal(
    code,
    Array.isArray(paths) ? paths.filter((p): p is string => typeof p === 'string') : [],
    cleanupCode === 'recover_required' || cleanupCode === 'lease_finish_unverified'
      ? cleanupCode
      : undefined,
  );
}

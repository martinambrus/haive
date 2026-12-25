/** 07b stores {listed, total} and no `truncated` flag: a list shorter than the change was capped.
 *  A record without a number for both says nothing. */
export function isCappedCoverage(coverage: unknown): boolean {
  const c =
    coverage !== null && typeof coverage === 'object' && !Array.isArray(coverage)
      ? (coverage as Record<string, unknown>)
      : {};
  return typeof c.listed === 'number' && typeof c.total === 'number' && c.listed < c.total;
}

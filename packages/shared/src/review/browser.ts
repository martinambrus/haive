/** A browser run reported as passed that lists failures, or rendered unstyled, is not a pass. */
export function isContradictoryBrowserPass(output: unknown): boolean {
  const o = (output ?? {}) as { passed?: unknown; failures?: unknown; visualVerdict?: unknown };
  return (
    o.passed === true &&
    ((Array.isArray(o.failures) && o.failures.length > 0) || o.visualVerdict === 'UNSTYLED')
  );
}

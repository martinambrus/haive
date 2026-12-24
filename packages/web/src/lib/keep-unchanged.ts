/** Structural equality for plain JSON values, which is all a parsed API response holds. */
function sameJson(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (typeof a !== 'object' || typeof b !== 'object' || a === null || b === null) return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  const keys = Object.keys(a);
  return (
    keys.length === Object.keys(b).length &&
    keys.every(
      (key) =>
        Object.hasOwn(b, key) &&
        sameJson((a as Record<string, unknown>)[key], (b as Record<string, unknown>)[key]),
    )
  );
}

/** `prev` when `next` holds the same data, so memo and effect dependencies see no change. */
export function keepEqual<T>(prev: T | undefined, next: T): T {
  return prev !== undefined && sameJson(prev, next) ? prev : next;
}

/** `keepEqual` per row, matched by id; the previous array itself when no row moved or changed. */
export function keepUnchangedRows<T extends { id: string }>(prev: T[], next: T[]): T[] {
  const byId = new Map(prev.map((row) => [row.id, row]));
  const rows = next.map((row) => keepEqual(byId.get(row.id), row));
  const unchanged = rows.length === prev.length && rows.every((row, i) => row === prev[i]);
  return unchanged ? prev : rows;
}

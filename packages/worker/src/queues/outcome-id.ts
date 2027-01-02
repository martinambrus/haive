import { createHash } from 'node:crypto';

/** A PR has one terminal observation even if two polls disagree. A later revert
 * is a separate observation of the landed commit. Successors key on the event
 * they replace, so a replay cannot fork that history. */
export function outcomeId(
  taskId: string,
  kind: 'pr' | 'revert' | 'supersede',
  identity: string,
): string {
  const hex = createHash('sha256')
    .update(JSON.stringify(['outcome', taskId, kind, identity]))
    .digest('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-8${hex.slice(13, 16)}-a${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

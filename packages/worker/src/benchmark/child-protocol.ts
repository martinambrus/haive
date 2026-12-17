/** Frame protocol between the observation controller and its child. Dependency-free: the child entry imports it before any preflight. */

export const CHILD_READY_KIND = 'haive.benchmark.child.ready';
export const CHILD_REFUSED_KIND = 'haive.benchmark.child.refused';

export interface ReadyFrame {
  kind: typeof CHILD_READY_KIND;
  installId: string;
  pid: number;
  node: { version: string; platform: string; arch: string };
  [extra: string]: unknown;
}

export interface RefusedFrame {
  kind: typeof CHILD_REFUSED_KIND;
  code: string;
  [extra: string]: unknown;
}

export type ChildFrame = { kind: string; [key: string]: unknown };

/** A frame is a line holding a JSON object of one of the two kinds; every other line (pino included) is not one. */
export function parseFrameLine(line: string): ChildFrame | undefined {
  const text = line.trim();
  if (!text.startsWith('{')) return undefined;
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined;
  const kind = (value as { kind?: unknown }).kind;
  return kind === CHILD_READY_KIND || kind === CHILD_REFUSED_KIND
    ? (value as ChildFrame)
    : undefined;
}

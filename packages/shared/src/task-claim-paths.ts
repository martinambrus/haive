import { z } from 'zod';
/** Read-only claims use exact repository paths, with no filesystem access in the browser. */
export const DEFAULT_CLAIM_HOTSPOTS = [
  'pnpm-lock.yaml',
  'package-lock.json',
  'yarn.lock',
  'composer.lock',
  'Cargo.lock',
  'go.sum',
  'poetry.lock',
  'Gemfile.lock',
] as const;

// A component id is a lookup key. Only the resolved name crosses users.
export const CLAIM_COMPONENT_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Written on both tasks when a file becomes changed by both of them. */
export const CLAIM_NEW_OVERLAP_EVENT = 'task.claim_new_overlap';

/** Same per-list budget as tasks.changed_paths; omissions remain explicit to readers. */
export const MAX_TASK_CLAIM_FILES = 200;
/** A claim stops being live on failure too, although a failed task may be retried. */
export const TASK_CLAIM_TERMINAL_STATUSES = ['completed', 'cancelled', 'failed'] as const;
export function boundClaimPaths(paths: readonly string[], maxFiles = MAX_TASK_CLAIM_FILES) {
  const files = normalizeClaimPaths(paths);
  return { files: files.slice(0, maxFiles), truncated: files.length > maxFiles };
}

/** Normalize once at ingestion. Never turn an absolute or escaping path into a claim. */
export function normalizeClaimPaths(paths: readonly string[]): string[] {
  const normalized = new Set<string>();
  for (const value of paths) {
    const path = value.replaceAll('\\', '/');
    if (!path || path.startsWith('/') || /^[a-z]:/i.test(path) || /[\x00-\x1f\x7f]/.test(path))
      continue;
    const parts: string[] = [];
    let escapes = false;
    for (const part of path.split('/')) {
      if (!part || part === '.') continue;
      if (part === '..') {
        if (parts.length === 0) {
          escapes = true;
          break;
        }
        parts.pop();
      } else parts.push(part);
    }
    if (!escapes && parts.length) normalized.add(parts.join('/'));
  }
  return [...normalized].sort();
}

export function isClaimHotspot(path: string, extra: readonly string[]): boolean {
  const name = path.slice(path.lastIndexOf('/') + 1);
  return (
    (DEFAULT_CLAIM_HOTSPOTS as readonly string[]).includes(name) ||
    (/^changelog(?:[._-].*)?$/i.test(name) &&
      (!name.includes('.') || /\.(?:md|mdx|rst|txt)$/i.test(name))) ||
    extra.includes(path)
  );
}

/** Inputs are normalized at their write boundary; checking never reinterprets a path. */
export function claimOverlap(
  expected: readonly string[],
  held: readonly string[],
  hotspots: readonly string[],
): string[] {
  const files = new Set(held);
  return [
    ...new Set(expected.filter((path) => files.has(path) && !isClaimHotspot(path, hotspots))),
  ].sort();
}

/** Type-only protocol exports keep this browser-safe claims entry point free of server runtime. */
export type {
  TaskClaimEventView,
  TaskClaimDependencyState,
  TaskClaimUnitKind,
  TaskClaimReleaseOutcome,
  TaskClaimParkState,
} from './task-claims.js';

export interface TaskClaimView {
  task?: { id: string; title: string };
  expectedFiles: string[];
  actualFiles: string[];
  expectedFilesTruncated: boolean;
  actualFilesTruncated: boolean;
  overlapIncomplete: boolean;
  components: string[];
  overlappingFiles: string[];
  sharedComponents: string[];
  priority: 'earlier' | 'later' | 'unclaimed';
}

export const CLAIM_HOTSPOT_LIMITS = { maxPaths: 256, maxPathLength: 1024 } as const;
/** Settings accept exact paths, with bounded input and no wildcard interpretation. */
export function createClaimHotspotsSchema(
  limits: { maxPaths: number; maxPathLength: number } = CLAIM_HOTSPOT_LIMITS,
) {
  return z
    .array(
      z
        .string()
        .trim()
        .min(1)
        .max(limits.maxPathLength)
        .transform((path, ctx) => {
          const [normalized] = normalizeClaimPaths([path]);
          if (normalized !== undefined) return normalized;
          ctx.addIssue({ code: 'custom', message: 'Expected a repository-relative path' });
          return z.NEVER;
        }),
    )
    .max(limits.maxPaths)
    .transform((paths) => [...new Set(paths)].sort());
}
export const claimHotspotsSchema = createClaimHotspotsSchema();

/** Default display copy for a claim park, shared by its writer and UI. */
export const CLAIM_PARK_MESSAGE = 'Waiting for another task';

/** Privacy-bounded park projection. Foreign holders have no task identity or clock. */
export interface TaskClaimParkView {
  id: string;
  taskStepId: string;
  state: 'waiting' | 'resuming';
  units: { kind: 'dag_issue' | 'single'; key: string }[];
  waitStartedAt: string;
  holders: {
    task?: { id: string; title: string; notRunning?: boolean };
    overlappingFiles: string[];
    overlappingFilesTruncated: boolean;
    components: string[];
    waitingOnPerson: boolean;
  }[];
  thresholdMinutes: number;
  proceedAvailable: boolean;
}

import { ToolOutputError } from '../../../tool-output-error.js';
import path from 'node:path';
import {
  readTextNoFollow,
  lstatNoFollow,
  isResourceLimitError,
  RESOURCE_LIMITS,
} from '@haive/shared/fs-safe';
import { gitGaveNoAnswer, gitRun, type GitRunResult } from '../../../repo/git-exec.js';
import { resolveForkPoint } from '../../../orchestrator/fork-point-personas.js';
import { workspaceAnchor } from '../../../repo/worktree-paths.js';
import { forkBaseOf } from '../../../repo/task-worktree.js';
import { STORED_OBJECTS_GIT_ENV } from '../../../repo/stored-objects.js';
import type { StepContext } from '../../step-definition.js';
import { loadPreviousStepOutput } from '../onboarding/_helpers.js';
import { parsePorcelainZ } from './_commit-diff.js';

/** Unknown ownership is report-only just like upstream source; it never means owned. */
export type UpstreamKind = 'infrastructure' | 'dependency' | 'unknown';
export interface DependencyPolicy {
  withheldPaths?: string[];
  baselineRef?: string;
  workspaceRoots?: string[];
  drupal: boolean;
  drupal7?: boolean;
  drupal7Roots?: string[];
  drupalRoots: string[];
  ownedPaths: string[];
}

export const OWNERSHIP_POLICY_PATH = '.haive-data/dependency-ownership.json';
const DEFAULT_ROOTS = ['', 'web', 'docroot', 'public', 'html'];

function relativePath(value: string, allowGitControls = false): string | null {
  const raw = value.replace(/:\d+(?::\d+)?$/, '').replaceAll('\\', '/');
  // Git accepts tabs and newlines in filenames. Refusing a policy declaration is safe;
  // refusing to classify such a changed path would let upstream source through the guard.
  if (!allowGitControls && /[\x00-\x1f\x7f-\x9f\u2028\u2029]/.test(raw)) return null;
  if (path.posix.isAbsolute(raw)) return null;
  const normalized = path.posix.normalize(raw).replace(/^\.\//, '').replace(/\/$/, '');
  if (!normalized || normalized === '.' || normalized === '..' || normalized.startsWith('../'))
    return null;
  return normalized;
}

export function parseDependencyOwnership(raw: string | null): string[] {
  if (raw === null) return [];
  const data = JSON.parse(raw) as { ownedPaths?: unknown };
  if (!data || !Array.isArray(data.ownedPaths)) {
    throw new Error(`${OWNERSHIP_POLICY_PATH} must contain an ownedPaths array.`);
  }
  return data.ownedPaths.map((entry: unknown) => {
    const rel = typeof entry === 'string' ? relativePath(entry) : null;
    if (!rel || entry !== rel || !rel.includes('/')) {
      throw new Error(`Ownership entries must name exact package directories, not roots or globs.`);
    }
    if (/[?*{}[\]]/.test(rel)) throw new Error('Ownership entries cannot contain globs.');
    if (
      /(^|\/)(vendor|node_modules|contrib)$/.test(rel) ||
      /(^|\/)vendor\/[^/]+$/.test(rel) ||
      /(^|\/)node_modules\/@[^/]+$/.test(rel)
    )
      throw new Error(
        'Ownership entries must name individual packages, not dependency containers.',
      );
    return rel;
  });
}

export function upstreamKind(
  file: string | undefined,
  policy?: DependencyPolicy,
): UpstreamKind | null {
  if (!file?.trim()) return 'unknown';
  // Reviewers sometimes supply an absolute sandbox path instead of a repository-relative one.
  const workspaceRoot = policy?.workspaceRoots
    ?.filter((root) => file.startsWith(`${root}/`))
    .sort((a, b) => b.length - a.length)[0];
  const rel = relativePath(
    workspaceRoot ? file.slice(workspaceRoot.length + 1) : file.replace(/^\/haive\/workdir\//, ''),
    true,
  );
  if (!rel || /^[a-z]:\//i.test(rel)) return 'unknown';
  const roots = policy?.drupalRoots ?? DEFAULT_ROOTS;
  for (const root of roots) {
    const prefix = root ? `${root}/` : '';
    if (
      (policy ? policy.drupal : root !== '') &&
      (rel === `${prefix}core` || rel.startsWith(`${prefix}core/`))
    )
      return 'infrastructure';
    if (
      (policy?.drupal7Roots ?? (policy?.drupal7 ? roots : [])).includes(root) &&
      /^(includes|modules|profiles|themes|misc)(\/|$)/.test(rel.slice(prefix.length)) &&
      rel.startsWith(prefix)
    ) {
      // Drupal 7's core modules live directly under modules; project extensions live in sites/.
      if (!/^(modules|themes|profiles)\/(contrib|custom)(\/|$)/.test(rel.slice(prefix.length)))
        return 'infrastructure';
    }
  }
  if (/(^|\/)vendor\/drupal\/core(?:\/|$)/.test(rel)) return 'infrastructure';
  // Project patch artifacts can mirror package paths without being installed source.
  // Restrict the exemption to the project's patch directory, never a package's own patches
  // or framework core under a configured web root that happens to be named patches.
  if (rel.startsWith('patches/') && /\.(patch|diff)$/.test(rel)) return null;
  const installed =
    /(^|\/)(vendor|node_modules)(\/|$)/.test(rel) ||
    /(^|\/)(modules|themes|profiles)\/contrib(?:\/|$)/.test(rel) ||
    /(^|\/)sites\/[^/]+\/(modules|themes)\/(?!custom(?:\/|$))/.test(rel);
  if (!installed) return null;
  if (
    policy?.ownedPaths.some((owned) => {
      if (rel === owned) return true;
      if (!rel.startsWith(`${owned}/`)) return false;
      // Owning a package does not establish ownership of its installed dependencies.
      return !/(^|\/)(vendor|node_modules|contrib)(\/|$)/.test(rel.slice(owned.length + 1));
    })
  )
    return null;
  return 'dependency';
}

/** A trace has no repository policy. A conventional Drupal root might contain
 * project code, while an installed package is noise even under an unknown root. */
export function browserFrameKind(relative: string): 'installed' | 'ambiguous' | 'project' {
  const exact = installedFrameKind(relative);
  if (exact === 'installed') return 'installed';
  // Linux paths are case-sensitive: src/Vendor/ is not vendor/, but not provably project code either.
  const folded = installedFrameKind(relative.toLowerCase());
  if (folded === 'installed') return 'ambiguous';
  return exact === 'ambiguous' || folded === 'ambiguous' ? 'ambiguous' : 'project';
}

function installedFrameKind(file: string): 'installed' | 'ambiguous' | 'project' {
  if (
    /^(?:web|docroot)\/libraries\//.test(file) ||
    /(?:^|\/)sites\/[^/]+\/libraries\//.test(file) ||
    /(?:^|\/)(?:vendor|node_modules|contrib|wp-admin|wp-includes|site-packages|dist-packages|\.?venv|bower_components|\.pnpm|\.yarn|gems)\//.test(
      file,
    )
  )
    return 'installed';
  if (file.startsWith('libraries/')) return 'ambiguous';
  // A site may keep its own modules and themes directly alongside custom/.
  // Explicit contrib/ and installed packages were handled above.
  if (/(?:^|\/)sites\/[^/]+\/(?:modules|themes)\/(?!custom\/)/.test(file)) return 'ambiguous';
  const kind = upstreamKind(file, {
    drupal: true,
    drupal7: true,
    drupalRoots: DEFAULT_ROOTS,
    ownedPaths: [],
  });
  if (kind === 'dependency') return 'installed';
  return kind === null ? 'project' : 'ambiguous';
}

/** Only host-assigned upstream metadata is accepted; reviewer schemas discard this field. */
export function findingUpstream(f: {
  path?: string;
  file?: string;
  upstream?: UpstreamKind | null;
}): UpstreamKind | null {
  if (!(f.path ?? f.file)?.trim()) return 'unknown';
  return f.upstream === undefined ? upstreamKind(f.path ?? f.file) : f.upstream;
}

function preserveResourceError(result: GitRunResult, propagate = false): void {
  if (propagate && isResourceLimitError({ code: result.noExit }))
    throw Object.assign(new Error('Git could not start due to a resource limit.'), {
      code: result.noExit,
    });
}

/** show/cat-file use the same failure status for absent entries and unreadable blobs.
 * Only a separate quiet presence probe answering 1 establishes absence. */
async function readBaseline(
  workspace: string,
  refPath: string,
  existenceOnly = false,
  signal?: AbortSignal,
  propagateResourceErrors = false,
): Promise<string | null> {
  const result = await gitRun(
    workspace,
    ['--no-optional-locks', ...(existenceOnly ? ['cat-file', '-e', refPath] : ['show', refPath])],
    STORED_OBJECTS_GIT_ENV,
    { signal },
  );
  preserveResourceError(result, propagateResourceErrors);
  if (result.code === 0) return result.stdout;
  const description = existenceOnly ? `the Drupal 7 marker ${refPath}` : refPath;
  if (gitGaveNoAnswer(result)) {
    throw new Error(`Cannot read ${description} at the repository baseline: git gave no answer.`);
  }
  const presence = await gitRun(
    workspace,
    ['--no-optional-locks', 'rev-parse', '-q', '--verify', refPath],
    STORED_OBJECTS_GIT_ENV,
    {
      signal,
    },
  );
  preserveResourceError(presence, propagateResourceErrors);
  if (presence.code === 1) return null;
  throw new Error(`Cannot read ${description} at the repository baseline: git read failed.`);
}

/** Ownership is read from the task's fork point, never from an agent's edited working copy. */
export async function loadDependencyPolicy(
  ctx: StepContext,
  workspace: string,
  options: {
    maxRound?: number;
    signal?: AbortSignal;
    denyContent?: (path: string) => boolean;
    propagateResourceErrors?: boolean;
    gitCwd?: string;
  } = {},
): Promise<DependencyPolicy> {
  const previous = await loadPreviousStepOutput(
    ctx.db,
    ctx.taskId,
    '01-worktree-setup',
    options.maxRound,
  );
  const worktree = previous?.output as { sandboxWorktreePath?: string } | null;
  const base = forkBaseOf(worktree);
  const gitCwd = options.gitCwd ?? workspace;
  const onResult = (result: GitRunResult): void =>
    preserveResourceError(result, options.propagateResourceErrors);
  let baseline: string | null = null;
  if (base) {
    baseline = await resolveForkPoint(gitCwd, base, { signal: options.signal, onResult });
  } else {
    // The task's own commits can be in HEAD, so it grants no ownership.
    const head = await gitRun(
      gitCwd,
      ['--no-optional-locks', 'rev-parse', '--verify', 'HEAD'],
      STORED_OBJECTS_GIT_ENV,
      { signal: options.signal },
    );
    onResult(head);
    if (head.code === 0) baseline = head.stdout.trim();
  }
  if (baseline === null) {
    throw new Error('Cannot establish the repository baseline for dependency ownership.');
  }
  const withheldPaths = [OWNERSHIP_POLICY_PATH, 'composer.json'].filter((p) =>
    options.denyContent?.(p),
  );
  const ownership =
    !base || withheldPaths.includes(OWNERSHIP_POLICY_PATH)
      ? null
      : await readBaseline(
          gitCwd,
          `${baseline}:${OWNERSHIP_POLICY_PATH}`,
          false,
          options.signal,
          options.propagateResourceErrors,
        );
  const baselineComposer = withheldPaths.includes('composer.json')
    ? null
    : await readBaseline(
        gitCwd,
        `${baseline}:composer.json`,
        false,
        options.signal,
        options.propagateResourceErrors,
      );
  const { anchor, prefix } = workspaceAnchor(workspace);
  const composer = withheldPaths.includes('composer.json')
    ? null
    : await readTextNoFollow(
        anchor,
        `${prefix}composer.json`,
        options.propagateResourceErrors ? { rethrow: RESOURCE_LIMITS } : undefined,
      );
  let drupal = false;
  const roots = [...DEFAULT_ROOTS];
  // Removing the framework from the working manifest cannot remove its protection.
  for (const raw of [baselineComposer, composer]) {
    if (!raw) continue;
    let manifest: {
      type?: string;
      require?: Record<string, unknown>;
      extra?: { 'drupal-scaffold'?: { locations?: { 'web-root'?: string } } };
    };
    try {
      manifest = JSON.parse(raw) as typeof manifest;
    } catch {
      // A task may be repairing a broken manifest. The other copy can still establish
      // framework protection, so parse baseline and current evidence independently.
      continue;
    }
    if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) continue;
    drupal ||=
      !['drupal-module', 'drupal-theme', 'drupal-profile'].includes(manifest.type ?? '') &&
      Object.keys(manifest.require ?? {}).some((name) => name.startsWith('drupal/core'));
    const root = manifest.extra?.['drupal-scaffold']?.locations?.['web-root'];
    if (typeof root === 'string') {
      const rel = relativePath(root);
      if (rel) roots.push(rel);
    }
  }
  const drupal7Roots: string[] = [];
  for (const root of new Set(roots)) {
    const marker = `${root ? `${root}/` : ''}includes/bootstrap.inc`;
    if (options.denyContent?.(marker)) {
      withheldPaths.push(marker);
      continue;
    }
    const baselineDrupal7 = await readBaseline(
      gitCwd,
      `${baseline}:${marker}`,
      true,
      options.signal,
      options.propagateResourceErrors,
    );
    if (
      baselineDrupal7 !== null ||
      (await lstatNoFollow(
        anchor,
        `${prefix}${marker}`,
        options.propagateResourceErrors ? { rethrow: RESOURCE_LIMITS } : undefined,
      )) !== null
    ) {
      drupal7Roots.push(root);
    }
  }
  const drupal7 = drupal7Roots.length > 0;
  drupal ||= drupal7;
  return {
    ...(withheldPaths.length ? { withheldPaths } : {}),
    baselineRef: baseline,
    workspaceRoots: [workspace, worktree?.sandboxWorktreePath, ctx.sandboxWorkdir]
      .filter((root): root is string => !!root)
      .map((root) => root.replace(/\/$/, '')),
    drupal,
    drupal7,
    drupal7Roots,
    drupalRoots: [...new Set(roots)],
    ownedPaths: parseDependencyOwnership(ownership),
  };
}

/** Rehydrate pre-policy detect output before deciding which findings can cause edits. */
export async function loadReviewDependencyPolicy(
  ctx: StepContext,
  detected: { dependencyPolicy?: DependencyPolicy; worktreePath?: string },
): Promise<DependencyPolicy> {
  if (detected.dependencyPolicy) return detected.dependencyPolicy;
  const previous = await loadPreviousStepOutput(ctx.db, ctx.taskId, '01-worktree-setup');
  const worktree = previous?.output as { worktreePath?: string } | null;
  const workspace = detected.worktreePath ?? worktree?.worktreePath;
  if (!workspace)
    throw new Error('Cannot establish the workspace for review dependency ownership.');
  return loadDependencyPolicy(ctx, workspace);
}

/** No changed upstream source may enter either a workflow or DAG issue commit. */
export async function assertDependencyCommitSafe(
  ctx: StepContext,
  workspace: string,
  // Caller must independently prove these unborn checkout boundaries at submission
  // and exclude the same paths from staging. Never exempt tracked baseline changes.
  excludedUntrackedRepositories: readonly string[] = [],
): Promise<void> {
  const policy = await loadDependencyPolicy(ctx, workspace);
  const status = await gitRun(workspace, [
    '--no-optional-locks',
    'status',
    '--porcelain',
    '-z',
    '-uall',
  ]);
  if (status.code !== 0)
    throw new ToolOutputError(`Cannot check dependency changes: ${status.stderr}`);
  // Compare the final tracked tree with the fork point, including previous issue commits.
  // Restoring an accidentally committed upstream file to its baseline is permitted.
  const changes = await gitRun(
    workspace,
    ['diff', '--name-only', '-z', '--no-renames', policy.baselineRef!, '--'],
    STORED_OBJECTS_GIT_ENV,
  );
  if (changes.code !== 0)
    throw new ToolOutputError(
      `Cannot check dependency changes against the baseline: ${changes.stderr}`,
    );
  const denied = [
    ...parsePorcelainZ(status.stdout)
      .filter((entry) => entry.x === '?')
      .filter(
        (entry) =>
          entry.y !== '?' ||
          !entry.path.endsWith('/') ||
          !excludedUntrackedRepositories.includes(entry.path),
      )
      .map((entry) => entry.path),
    ...changes.stdout.split('\0'),
  ].filter((file): file is string => !!file && upstreamKind(file, policy) !== null);
  if (denied.length > 0) {
    throw new Error(
      `Refusing to commit changed upstream source: ${[...new Set(denied)].join(', ')}. ` +
        'Report infrastructure defects to the user. For a reproduced third-party module blocker, ' +
        'commit a package-manager-applied patch and restore the upstream source before committing. ' +
        `Declare genuinely project-owned packages in ${OWNERSHIP_POLICY_PATH} on the base branch. ` +
        'A task with no recorded base branch owns none.',
    );
  }
}

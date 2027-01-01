import path from 'node:path';
import { TaskCancelledError } from '@haive/shared/step';
import { isBranchName } from '@haive/shared/git-args';
import {
  isAllowedGitTransportUrl,
  hasAmbiguousGitUserinfo,
  gitRemoteIdentity,
} from '@haive/shared/schemas';
import { buildCredentialHelper, scrubSecret } from './git-push.js';
import { storedFetchSource } from './git-fetch.js';
import { gitRemoteGuardArgs, type GitRemoteOwner } from './git-remote-guard.js';
import { gitGaveNoAnswer, GIT_TIMED_OUT, type GitRunResult } from './git-exec.js';
import { ScanGitRefusalError, type ScanGitWorkspace } from './scan-git-workspace.js';

export class ScanGitTimeoutError extends ScanGitRefusalError {}

export const SCAN_FETCH_TIMEOUT_MS = 30_000;
export const SCAN_FETCH_DEEPEN_STEP = 50;
export const SCAN_FETCH_MAX_DEPTH = 1001;
export const SCAN_FETCH_OUTPUT_BYTES = 1024 * 1024;
export const SCAN_FETCH_REF_LIMIT = 32;
export const SCAN_FETCH_MERGE_BASE_CHECK_LIMIT = 64;
export const SHA = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

export interface ScanFetchRef {
  kind: 'branch' | 'tag';
  name: string;
}
export interface ScanFetchOptions {
  /** Stored repository fields, never values read from the checkout's Git config. */
  source: string;
  localPath?: string | null;
  remoteUrl?: string | null;
  credentialsId?: string | null;
  /** Managed checkout, or the person's own clone for a read-only import. */
  repositoryRoot: string;
  owner: GitRemoteOwner;
  refs: readonly ScanFetchRef[];
  /** A commit is satisfied by reachability from any fetched tip, including its own ref.
   * Range callers pass only `to` or use mergeBase. No bare-SHA fetches. */
  until?:
    | { commit: string; firstParent?: true }
    | { mergeBase: readonly [number | string, number | string] }
    | { ancestry: readonly [string, string] };
  signal?: AbortSignal;
  /** Worker-internal progress for aggregate timeout refusals. */
  onDepth?: (depth: number) => void;
  maxDepth?: number;
  deepenStep?: number;
  timeoutMs?: number;
  maxOutputBytes?: number;
  maxMergeBaseChecks?: number;
}

export function checkedRef(ref: ScanFetchRef) {
  // In-code validation precedes ALL Git commands, including the first fetch.
  // Prefix tags before reusing the shared ref-component rules: HEAD and @ are
  // legal tag components. Branch-only special-name restrictions stay unchanged.
  const valid =
    ref.kind === 'branch'
      ? isBranchName(ref.name)
      : ref.kind === 'tag' && !ref.name.startsWith('-') && isBranchName(`tags/${ref.name}`);
  if (!valid) throw new ScanGitRefusalError('Scan fetch refused invalid ref name');
  const category = ref.kind === 'branch' ? 'heads' : 'tags';
  return {
    ...ref,
    source: `refs/${category}/${ref.name}`,
    destination: `refs/scan/${category}/${ref.name}`,
  };
}

export function limit(value: number | undefined, maximum: number) {
  const n = value ?? maximum;
  if (!Number.isSafeInteger(n) || n < 1 || n > maximum)
    throw new ScanGitRefusalError('Scan fetch refused invalid bound');
  return n;
}

/** Host-only service; call inside withScanGitWorkspace's held task section.
 * Fetch writes only the scratch store. Borrowed objects can be freshened by Git
 * (mtime only), as accepted for R2; source refs/config/worktree are never written.
 * Raw transport text, URLs and helper secrets never leave this service. */
export async function fetchScanRefs(workspace: ScanGitWorkspace, options: ScanFetchOptions) {
  if (options.signal?.aborted) throw new TaskCancelledError();
  if (!options.refs.length || options.refs.length > SCAN_FETCH_REF_LIMIT)
    throw new ScanGitRefusalError(
      'Scan fetch requires a bounded list of named refs; bare SHA fetch is unsupported',
    );
  const refs = options.refs.map(checkedRef);
  const until = options.until;
  if (until && 'commit' in until && !SHA.test(until.commit))
    throw new ScanGitRefusalError('Scan fetch refused invalid commit SHA');
  if (until && 'mergeBase' in until) {
    for (const operand of until.mergeBase) {
      if (typeof operand === 'string') {
        if (!SHA.test(operand))
          throw new ScanGitRefusalError('Scan fetch refused invalid commit SHA');
      } else if (!Number.isInteger(operand) || operand < 0 || operand >= refs.length)
        throw new ScanGitRefusalError('Scan fetch refused invalid merge-base refs');
    }
  }
  if (until && 'ancestry' in until && until.ancestry.some((oid) => !SHA.test(oid)))
    throw new ScanGitRefusalError('Scan ancestry refused invalid commit SHA');
  const maxDepth = limit(options.maxDepth, SCAN_FETCH_MAX_DEPTH);
  const step = limit(options.deepenStep, SCAN_FETCH_DEEPEN_STEP);
  const baseChecks = limit(options.maxMergeBaseChecks, SCAN_FETCH_MERGE_BASE_CHECK_LIMIT);
  return withScanGitSource(workspace, options, async ({ run, guard, credential, source }) => {
    const fetch = async (depthArg: string, depth: number) => {
      const result = await run(
        [
          ...guard.argv,
          ...(credential?.argv ?? []),
          'fetch',
          depthArg,
          '--no-tags',
          '--refmap=',
          '--no-recurse-submodules',
          '--no-write-fetch-head',
          '--end-of-options',
          source.address,
          ...refs.map((r) => `+${r.source}:${r.destination}`),
        ],
        true,
      );
      if (result.code !== 0) {
        for (const ref of refs) {
          const probe = await run(
            [
              ...guard.argv,
              ...(credential?.argv ?? []),
              'ls-remote',
              '--exit-code',
              '--',
              source.address,
              ref.source,
            ],
            true,
          );
          if (probe.code === 2)
            throw new ScanGitRefusalError(`Scan fetch refused missing ref ${ref.name}`);
          if (probe.code !== 0) break;
        }
        throw new ScanGitRefusalError(
          `Scan fetch failed for refs ${refs.map((r) => r.name).join(', ')} at depth ${depth}`,
        );
      }
    };
    const resolve = async () =>
      Promise.all(
        refs.map(async (r) => {
          const verify = async (revision: string) => {
            const result = await run(['rev-parse', '--verify', '--end-of-options', revision]);
            const oid = result.stdout.trim();
            if (result.code !== 0 || !SHA.test(oid))
              throw new ScanGitRefusalError(`Scan fetch refused ref ${r.name}: not a commit`);
            return oid;
          };
          // Peel the fetched tag by its direct oid so both identities come from one ref read.
          const tag = r.kind === 'tag' ? await verify(r.destination) : undefined;
          const sha = await verify(`${tag ?? r.destination}^{commit}`);
          return { kind: r.kind, name: r.name, sha, oid: tag ?? sha };
        }),
      );
    const retained = await run(['for-each-ref', '--format=%(refname)', 'refs/scan/']);
    if (retained.code !== 0)
      throw new ScanGitRefusalError('Scan fetch could not inspect retained refs');
    const destinations = [
      ...retained.stdout.trim().split('\n').filter(Boolean),
      ...refs.map((r) => r.destination),
    ];
    for (const ref of refs) {
      const conflict = destinations.find(
        (name) =>
          name !== ref.destination &&
          (name.startsWith(`${ref.destination}/`) || ref.destination.startsWith(`${name}/`)),
      );
      if (conflict)
        throw new ScanGitRefusalError(
          `Scan fetch refused conflicting refs ${ref.destination} and ${conflict}`,
        );
    }
    await fetch('--depth=1', 1);
    options.onDepth?.(1);
    const tips = await resolve();
    let depth = 1;
    let base: string | undefined;
    let ancestry: boolean | undefined;
    let firstParent: { parent: string | null; root: boolean; merge: boolean } | undefined;
    let missingObject: string | undefined;
    const isShallow = async () => {
      const result = await run(['rev-parse', '--is-shallow-repository']);
      if (result.code !== 0 || !['true', 'false'].includes(result.stdout.trim()))
        throw new ScanGitRefusalError('Scan history could not inspect shallow state');
      return result.stdout.trim() === 'true';
    };
    const walk = async (args: string[]) => {
      const result = await run(args);
      // Some Git versions also exit 1 on missing parents. Only a clean negative proves absence.
      if (result.code !== 0 && (result.code !== 1 || result.stderr)) {
        const object = scrubSecret(result.stderr, credential?.secret ?? null).match(
          /\b(?:[0-9a-f]{64}|[0-9a-f]{40})\b/,
        )?.[0];
        if (result.code === 1 && !object) return result;
        missingObject =
          object ??
          missingObject ??
          (until && 'commit' in until
            ? until.commit
            : until && 'ancestry' in until
              ? until.ancestry[0]
              : undefined);
        if (!(await isShallow()))
          throw new ScanGitRefusalError(
            `Scan history refused ${missingObject ? `missing object ${missingObject}` : 'incomplete walk'} at depth ${depth}`,
          );
      }
      return result;
    };
    // `^{commit}` peels an annotated tag, so a present object is also required to be a commit.
    const hasCommit = async (oid: string) => {
      const type = await run(['cat-file', '-t', '--end-of-options', oid]);
      if (type.code !== 0) {
        missingObject = oid;
        return false;
      }
      if (type.stdout.trim() !== 'commit')
        throw new ScanGitRefusalError(`Scan history refused non-commit object ${oid}`);
      return true;
    };
    // A history walk stops at a shallow graft. The stored headers still describe every
    // real parent in order, even when the fetch has yet to supply the first one.
    const readParents = async (oid: string) => {
      const raw = await run(['cat-file', 'commit', oid]);
      if (raw.code !== 0) {
        missingObject = oid;
        return undefined;
      }
      const headers = raw.stdout.split('\n\n', 1)[0]!.split('\n');
      const parents: string[] = [];
      for (const line of headers) {
        if (!/^parent(?:\s|$)/.test(line)) continue;
        const parent = line.slice(7);
        if (!line.startsWith('parent ') || !SHA.test(parent) || parent.length !== oid.length)
          throw new ScanGitRefusalError(`Scan history refused malformed parent in ${oid}`);
        parents.push(parent);
      }
      return parents;
    };
    let unreached: string | undefined;
    const reachable = async (oid: string) => {
      if (!(await hasCommit(oid))) return false;
      for (const tip of tips) {
        const proof = await walk(['merge-base', '--is-ancestor', '--end-of-options', oid, tip.sha]);
        if (proof.code === 0) return true;
      }
      unreached = oid;
      return false;
    };
    let unproven = false;
    const reached = async () => {
      missingObject = undefined;
      unreached = undefined;
      unproven = false;
      if (!until) return true;
      if ('commit' in until) {
        if (
          (await run(['cat-file', '-e', '--end-of-options', `${until.commit}^{commit}`])).code !== 0
        ) {
          if (until.firstParent) missingObject = until.commit;
          return false;
        }
        if (!(await reachable(until.commit))) return false;
        if (!until.firstParent) return true;
        const parents = await readParents(until.commit);
        if (!parents) return false;
        const parent = parents[0] ?? null;
        if (parent && !(await hasCommit(parent))) return false;
        firstParent = { parent, root: parent === null, merge: parents.length > 1 };
        return true;
      }
      if ('ancestry' in until) {
        const [ancestor, descendant] = until.ancestry;
        for (const oid of until.ancestry) {
          if ((await run(['cat-file', '-e', `${oid}^{commit}`])).code !== 0) return false;
        }
        for (const oid of until.ancestry) if (!(await hasCommit(oid))) return false;
        const result = await walk([
          'merge-base',
          '--is-ancestor',
          '--end-of-options',
          ancestor,
          descendant,
        ]);
        if (result.code === 0) {
          ancestry = true;
          return true;
        }
        const shallow = await run(['rev-parse', '--is-shallow-repository']);
        if (shallow.code !== 0 || !['true', 'false'].includes(shallow.stdout.trim()))
          throw new ScanGitRefusalError('Scan ancestry could not inspect shallow state');
        if (result.code !== 1 || missingObject) {
          unproven = true;
          return false;
        }
        if (shallow.stdout.trim() === 'false') {
          ancestry = false;
          return true;
        }
        // A negative answer is final only if every reachable root is natural.
        const frontier = await walk([
          'rev-list',
          '--max-parents=0',
          `--max-count=${baseChecks + 1}`,
          '--end-of-options',
          descendant,
        ]);
        const roots = frontier.stdout.trim().split('\n').filter(Boolean);
        if (frontier.code !== 0) {
          unproven = true;
          return false;
        }
        if (!roots.length || roots.some((oid) => !SHA.test(oid)))
          throw new ScanGitRefusalError('Scan ancestry could not inspect frontier');
        unproven = roots.length > baseChecks;
        for (const root of roots.slice(0, baseChecks)) {
          const parents = await readParents(root);
          if (!parents) {
            unproven = true;
            return false;
          }
          if (parents.length) unproven = true;
        }
        if (!unproven) ancestry = false;
        return !unproven;
      }
      // A borrowed or retained commit can be present without belonging to any requested ref.
      for (const operand of until.mergeBase) {
        if (typeof operand !== 'string') continue;
        if (operand.length !== tips[0]!.sha.length)
          throw new ScanGitRefusalError('Scan fetch refused invalid commit SHA for repository');
        if (!(await reachable(operand))) return false;
      }
      const commits = until.mergeBase.map((operand) =>
        typeof operand === 'string' ? operand : tips[operand]!.sha,
      );
      const result = await walk(['merge-base', '--end-of-options', ...commits]);
      if (result.code !== 0) return false;
      const candidate = result.stdout.trim();
      if (!SHA.test(candidate))
        throw new ScanGitRefusalError('Scan history refused ambiguous merge base');
      const shallow = await run(['rev-parse', '--is-shallow-repository']);
      if (shallow.code !== 0 || !['true', 'false'].includes(shallow.stdout.trim()))
        throw new ScanGitRefusalError('Scan history could not inspect shallow state');
      if (shallow.stdout.trim() === 'true') {
        // Git treats shallow boundaries as roots. This bounded superset includes
        // natural roots too, avoiding any path-based read of scratch metadata.
        // If every reachable boundary is <= candidate, every hidden parent is too;
        // no hidden common ancestor can improve on candidate. A natural root hides
        // nothing, so one that is not <= candidate is skipped.
        const frontier = await walk([
          'rev-list',
          '--max-parents=0',
          `--max-count=${baseChecks + 1}`,
          '--end-of-options',
          ...commits,
        ]);
        const roots = frontier.stdout.trim().split('\n').filter(Boolean);
        if (frontier.code !== 0) {
          unproven = true;
          return false;
        }
        if (roots.length === 0 || roots.some((sha) => !SHA.test(sha)))
          throw new ScanGitRefusalError('Scan history could not inspect shallow frontier');
        // At most baseChecks ancestor commands per round (maxDepth rounds).
        // An oversized frontier remains unproven and follows the bounded deepen loop.
        if (roots.length > baseChecks) {
          unproven = true;
          return false;
        }
        for (const root of roots) {
          if (root === candidate) continue;
          const proof = await walk([
            'merge-base',
            '--is-ancestor',
            '--end-of-options',
            root,
            candidate,
          ]);
          if (proof.code === 0) continue;
          if (proof.code !== 1 || missingObject) {
            unproven = true;
            return false;
          }
          // The stored object keeps its parent lines whatever the shallow list says,
          // so a root whose object names no parent is natural, not a boundary.
          const parents = await readParents(root);
          if (!parents || parents.length) {
            unproven = true;
            return false;
          }
        }
      }
      base = candidate;
      return true;
    };
    const historyState = async () => {
      const shallow = await run(['rev-parse', '--is-shallow-repository']);
      if (shallow.code !== 0 || !['true', 'false'].includes(shallow.stdout.trim()))
        throw new ScanGitRefusalError('Scan history could not inspect shallow state');
      const counts = await Promise.all(
        tips.map(async (tip) => {
          const result = await walk(['rev-list', '--count', '--end-of-options', tip.sha]);
          const count = Number(result.stdout.trim());
          if (result.code !== 0 && shallow.stdout.trim() === 'true') return undefined;
          if (result.code !== 0 || !Number.isSafeInteger(count) || count < 1)
            throw new ScanGitRefusalError('Scan history could not count commits');
          return count;
        }),
      );
      return { shallow: shallow.stdout.trim() === 'true', counts };
    };
    let noProgress = false;
    while (!(await reached())) {
      const state = await historyState();
      if (!state.shallow) depth = Math.min(depth, Math.max(...state.counts.map((n) => n ?? 1)));
      if (depth >= maxDepth || !state.shallow || noProgress) {
        if (missingObject)
          throw new ScanGitRefusalError(
            `Scan history refused missing object ${missingObject} at depth ${depth}${state.shallow ? ': not proven across shallow history' : ''}`,
          );
        if (
          unreached &&
          until &&
          ('mergeBase' in until || ('commit' in until && until.firstParent))
        )
          throw new ScanGitRefusalError(
            `Scan history refused at depth ${depth}: commit ${unreached} ${state.shallow ? 'reachability not proven across shallow history' : 'not reachable from named refs'}`,
          );
        if (until && 'ancestry' in until) {
          for (const oid of until.ancestry)
            if ((await run(['cat-file', '-e', `${oid}^{commit}`])).code !== 0)
              throw new ScanGitRefusalError(
                `Scan history refused missing object ${oid} at depth ${depth}`,
              );
          throw new ScanGitRefusalError(
            `Scan ancestry refused at depth ${depth}: not proven across shallow history`,
          );
        }
        throw new ScanGitRefusalError(
          `Scan history refused at depth ${depth}: ${
            until && 'mergeBase' in until
              ? unproven
                ? 'merge base not proven across shallow history'
                : 'merge base not reachable from named refs'
              : 'base not reachable from named refs; bare SHA fetch is unsupported'
          }`,
        );
      }
      const increment = Math.min(step, maxDepth - depth);
      await fetch(`--deepen=${increment}`, depth + increment);
      const current = await resolve();
      if (current.some((t, i) => t.oid !== tips[i]!.oid || t.sha !== tips[i]!.sha))
        throw new ScanGitRefusalError(
          `Scan history refused: named ref moved at depth ${depth + increment}`,
        );
      const after = await historyState();
      noProgress = after.counts.every(
        (count, i) => count !== undefined && count === state.counts[i],
      );
      if (!noProgress) depth += increment;
      if (!after.shallow) depth = Math.min(depth, Math.max(...after.counts.map((n) => n ?? 1)));
      options.onDepth?.(depth);
    }
    return {
      tips,
      depth,
      ...(base ? { base } : {}),
      ...(firstParent ? { firstParent } : {}),
      ...(ancestry !== undefined ? { ancestry } : {}),
    };
  });
}

export type ScanSourceOptions = Omit<ScanFetchOptions, 'refs' | 'until'>;

/** Shared R3 transport preparation: stored address, credential helper, pins and bounded runner. */
export async function withScanGitSource<T>(
  workspace: ScanGitWorkspace,
  options: ScanSourceOptions,
  use: (source: {
    run: (args: string[], transport?: boolean) => Promise<GitRunResult>;
    guard: Awaited<ReturnType<typeof gitRemoteGuardArgs>>;
    credential: Awaited<ReturnType<typeof buildCredentialHelper>> | undefined;
    source: { kind: 'folder' | 'remote'; address: string };
  }) => Promise<T>,
): Promise<T> {
  const io = {
    timeout: limit(options.timeoutMs, SCAN_FETCH_TIMEOUT_MS),
    maxBuffer: limit(options.maxOutputBytes, SCAN_FETCH_OUTPUT_BYTES),
    signal: options.signal,
  };
  const selected = storedFetchSource(options);
  if (options.source === 'local_path' && !selected)
    throw new ScanGitRefusalError('Scan fetch refused missing folder source');
  const source = selected ?? { kind: 'folder' as const, address: options.repositoryRoot };
  const local = source.kind === 'folder';
  if (
    local
      ? !path.isAbsolute(source.address)
      : !isAllowedGitTransportUrl(source.address) ||
        hasAmbiguousGitUserinfo(source.address) ||
        gitRemoteIdentity(source.address) !== source.address
  )
    throw new ScanGitRefusalError('Scan fetch refused source address');

  let credential: Awaited<ReturnType<typeof buildCredentialHelper>> | undefined;
  let guard: Awaited<ReturnType<typeof gitRemoteGuardArgs>> = { argv: [], env: {} };
  try {
    if (!local) {
      guard = await gitRemoteGuardArgs(options.owner, [source.address]);
      if (options.credentialsId) {
        if (!('db' in options.owner)) throw new ScanGitRefusalError('Credential owner required');
        credential = await buildCredentialHelper(
          options.owner.db,
          options.credentialsId,
          options.owner.userId,
          options.remoteUrl,
        );
      }
    }
  } catch {
    if (options.signal?.aborted) throw new TaskCancelledError();
    throw new ScanGitRefusalError('Scan fetch could not prepare the stored source or credential');
  }
  const run = async (args: string[], transport = false): Promise<GitRunResult> => {
    if (options.signal?.aborted) throw new TaskCancelledError();
    let result: GitRunResult;
    try {
      result = await workspace.run(args, {
        ...io,
        ...(transport
          ? {
              allowFileTransport: local,
              guardedRemote: guard.argv.length > 0,
              env: { ...credential?.env, GIT_TERMINAL_PROMPT: '0' },
            }
          : {}),
      });
    } catch (error) {
      if (options.signal?.aborted || error instanceof TaskCancelledError)
        throw new TaskCancelledError();
      if (error instanceof ScanGitRefusalError) throw error;
      // Neither raw causes nor child output may expose a URL, password or local path.
      throw new ScanGitRefusalError('Scan git command could not complete');
    }
    if (options.signal?.aborted) throw new TaskCancelledError();
    if (
      gitGaveNoAnswer(result) &&
      (!transport || (result.code === GIT_TIMED_OUT && args.some((arg) => arg === 'fetch')))
    ) {
      if (result.code === GIT_TIMED_OUT) throw new ScanGitTimeoutError('Scan fetch timed out');
      throw new ScanGitRefusalError('Scan git gave no answer');
    }
    return result;
  };
  return use({ run, guard, credential, source });
}

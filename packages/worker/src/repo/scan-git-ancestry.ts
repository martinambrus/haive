import type {
  ScanRef,
  ScanResolvedRef,
  ScanSourceRef,
  ScanSourceRefs,
  ScanMergeBase,
  ScanMergeOperand,
  ScanMergeTip,
  ScanFirstParent,
  ScanAncestry,
} from '@haive/shared/step';
import {
  checkedRef,
  fetchScanRefs,
  limit,
  SHA,
  withScanGitSource,
  type ScanFetchOptions,
  type ScanSourceOptions,
} from './scan-git-fetch.js';
import { ScanGitRefusalError, type ScanGitWorkspace } from './scan-git-workspace.js';

export const SCAN_SOURCE_REF_LIMIT = 4096;

/** Worker-only; caller holds withScanGitWorkspace throughout. No checkout remote config. */
async function readRefs(
  workspace: ScanGitWorkspace,
  options: ScanSourceOptions & { maxEntries?: number },
  branch?: string,
): Promise<ScanSourceRefs> {
  const maxEntries = limit(options.maxEntries, SCAN_SOURCE_REF_LIMIT);
  const ref = branch === undefined ? undefined : checkedRef({ kind: 'branch', name: branch });
  return withScanGitSource(workspace, options, async ({ run, guard, credential, source }) => {
    const result = await run(
      [
        ...guard.argv,
        ...(credential?.argv ?? []),
        'ls-remote',
        '--exit-code',
        '--refs',
        ...(ref ? [] : ['--heads', '--tags']),
        '--',
        source.address,
        ...(ref ? [ref.source] : []),
      ],
      true,
    );
    if (result.code === 2) {
      if (ref) throw new ScanGitRefusalError(`Scan source refused missing ref ${ref.name}`);
      return { refs: [], skipped: 0 };
    }
    if (result.code !== 0)
      throw new ScanGitRefusalError('Scan source listing failed or exceeded its time/byte bound');
    const lines = result.stdout.trim().split('\n').filter(Boolean);
    if (lines.length > maxEntries)
      throw new ScanGitRefusalError('Scan source listing exceeded entry bound');
    let skipped = 0;
    const refs: ScanSourceRef[] = [];
    for (const line of lines) {
      // ls-remote selectors are patterns matched at slash boundaries in every namespace, so a
      // selector for one branch also returns e.g. refs/original/refs/heads/<name>: keep only the
      // exact branch.
      const tab = line.indexOf('\t');
      if (ref && tab > 0 && line.slice(tab + 1) !== ref.source) continue;
      const match = /^([0-9a-f]{40}|[0-9a-f]{64})\trefs\/(heads|tags)\/(.+)$/.exec(line);
      if (!match) throw new ScanGitRefusalError('Scan source listing refused malformed entry');
      const kind = match[2] === 'heads' ? ('branch' as const) : ('tag' as const);
      const name = match[3]!;
      try {
        checkedRef({ kind, name });
      } catch (error) {
        if (!(error instanceof ScanGitRefusalError)) throw error;
        skipped++;
        continue;
      }
      refs.push({ kind, name, oid: match[1]! });
    }
    return { refs, skipped };
  });
}

export function listSourceRefs(
  workspace: ScanGitWorkspace,
  options: ScanSourceOptions & { maxEntries?: number },
) {
  return readRefs(workspace, options);
}
export async function resolveSourceTip(
  workspace: ScanGitWorkspace,
  options: ScanSourceOptions,
  branch: string,
) {
  checkedRef({ kind: 'branch', name: branch });
  const { refs } = await readRefs(workspace, options, branch);
  if (refs.length !== 1) throw new ScanGitRefusalError(`Scan source refused missing ref ${branch}`);
  return refs[0]!;
}
export async function isAncestor(
  workspace: ScanGitWorkspace,
  options: ScanFetchOptions,
  ancestor: string,
  descendant: string,
): Promise<ScanAncestry> {
  if (!SHA.test(ancestor) || !SHA.test(descendant))
    throw new ScanGitRefusalError('Scan ancestry refused invalid commit SHA');
  const { depth, ancestry } = await fetchScanRefs(workspace, {
    ...options,
    until: { ancestry: [ancestor, descendant] },
  });
  if (ancestry === undefined) throw new ScanGitRefusalError('Scan ancestry proof did not complete');
  return { ancestor, descendant, isAncestor: ancestry, depth };
}

function resolvedRef({
  kind,
  name,
  oid,
  sha,
}: Awaited<ReturnType<typeof fetchScanRefs>>['tips'][number]): ScanResolvedRef {
  return { kind, name, oid, commit: sha };
}

export async function resolveMergeBase(
  workspace: ScanGitWorkspace,
  options: ScanFetchOptions,
  operands: readonly ScanMergeOperand[] = options.refs,
): Promise<ScanMergeBase> {
  if (operands.length !== 2) throw new ScanGitRefusalError('Scan merge base requires two operands');
  const refs = [...options.refs];
  // A named operand can also supply history for a SHA. Fetch its destination only once.
  const select = (operand: ScanMergeOperand) => {
    if (typeof operand === 'string') return operand;
    const index = refs.findIndex((ref) => ref.kind === operand.kind && ref.name === operand.name);
    return index < 0 ? refs.push(operand) - 1 : index;
  };
  const pair = [select(operands[0]!), select(operands[1]!)] as const;
  const { tips, base, depth } = await fetchScanRefs(workspace, {
    ...options,
    refs,
    until: { mergeBase: pair },
  });
  if (!base) throw new ScanGitRefusalError('Scan merge base proof did not complete');
  const tip = (operand: number | string): ScanMergeTip =>
    typeof operand === 'string'
      ? { kind: 'sha', oid: operand, commit: operand }
      : resolvedRef(tips[operand]!);
  return { tips: [tip(pair[0]), tip(pair[1])], base, depth };
}

export async function readFirstParent(
  workspace: ScanGitWorkspace,
  options: ScanFetchOptions,
  commit: string,
): Promise<ScanFirstParent> {
  const { depth, firstParent } = await fetchScanRefs(workspace, {
    ...options,
    until: { commit, firstParent: true },
  });
  if (!firstParent) throw new ScanGitRefusalError('Scan first parent read did not complete');
  return { commit, ...firstParent, depth };
}

export async function resolveSourceRef(
  workspace: ScanGitWorkspace,
  options: ScanSourceOptions,
  ref: ScanRef,
): Promise<ScanResolvedRef> {
  const { tips } = await fetchScanRefs(workspace, { ...options, refs: [ref] });
  return resolvedRef(tips[0]!);
}

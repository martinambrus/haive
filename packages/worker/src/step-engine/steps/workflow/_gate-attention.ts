import { CLI_PROVIDER_LIST, type StatusSummaryItem } from '@haive/shared';
import {
  compileSecretMaskPolicy,
  secretMaskPolicy,
  type SecretMaskPolicy,
} from '../../../queues/cli-exec/secret-mask-policy.js';
import { taskSecretMaskPolicy } from '../../../queues/cli-exec/secret-mask.js';
import { TaskCancelledError } from '../../step-definition.js';
import { StepSupersededError } from '../../step-ownership.js';
import { readChangedFiles } from '../../../orchestrator/house-rules-dispatch.js';
import type { StepContext } from '../../step-definition.js';
import { loadPreviousStepOutput } from '../onboarding/_helpers.js';
import { code } from './_plan-ops.js';

export const ATTENTION_MAX_FILES = 30;
export const ATTENTION_PATH_CHARS = 500;
const CATEGORIES = [
  'CI workflows',
  'Agent configuration and skills',
  'Database migrations',
  'Secret-pattern paths',
] as const;
type Category = (typeof CATEGORIES)[number];
export interface GateAttention {
  groups: { category: Category; files: string[] }[];
  omitted: number;
  omittedCategories?: Category[];
  incomplete: boolean;
}

const agentDirectories = [
  ...new Set(
    CLI_PROVIDER_LIST.flatMap((p) => [
      p.projectSkillsDir,
      ...(p.projectAgentsDir ? [p.projectAgentsDir] : []),
    ]),
  ),
];
const beneath = (file: string, dir: string): boolean =>
  file.startsWith(`${dir}/`) || file.includes(`/${dir}/`);
function categories(file: string, secretPath: (file: string) => boolean): Category[] {
  const parts = file.split('/');
  const name = parts.at(-1)!;
  const dirs = parts.slice(0, -1);
  return [
    ...(beneath(file, '.github/workflows') ? [CATEGORIES[0]] : []),
    ...(dirs.includes('.codex') ||
    dirs.includes('.gemini') ||
    (dirs.includes('.claude') &&
      (/^settings.*\.json$/.test(name) ||
        name === 'mcp_settings.json' ||
        ['hooks', 'commands'].some((d) => beneath(file, `.claude/${d}`)))) ||
    name === '.mcp.json' ||
    ['AGENTS.md', 'CLAUDE.md', 'GEMINI.md'].includes(name) ||
    agentDirectories.some((dir) => beneath(file, dir))
      ? [CATEGORIES[1]]
      : []),
    ...(dirs.some((d) => d === 'migrations' || d === 'migrate') ? [CATEGORIES[2]] : []),
    ...(secretPath(file) ? [CATEGORIES[3]] : []),
  ];
}

/** Classify literal paths, never git's prose. Only bounded display data is persisted. */
export function collectGateAttention(
  files: readonly string[] | null,
  {
    maxFiles = ATTENTION_MAX_FILES,
    policy = secretMaskPolicy({}),
  }: { maxFiles?: number; policy?: SecretMaskPolicy } = {},
): GateAttention {
  // Attention includes tracked paths; the sandbox's untracked-only exemption is irrelevant here.
  const secretPath = compileSecretMaskPolicy({ ...policy, tracked: null });
  const grouped = new Map<Category, string[]>();
  for (const raw of new Set(files ?? [])) {
    const file = raw.startsWith('./') ? raw.slice(2) : raw;
    for (const category of categories(file, secretPath)) {
      const list = grouped.get(category) ?? [];
      list.push(file);
      grouped.set(category, list);
    }
  }
  return {
    ...boundGroups(
      CATEGORIES.flatMap((category) =>
        grouped.has(category) ? [{ category, files: grouped.get(category)! }] : [],
      ),
      maxFiles,
    ),
    incomplete: files === null,
  };
}

/** Reserve the first slot in each category, then fill the remaining slots in category order. */
function boundGroups(groups: GateAttention['groups'], maxFiles: number) {
  let remaining = Math.max(0, maxFiles);
  const kept = groups.map((group) => {
    const files = remaining > 0 && group.files.length ? [group.files[0]!] : [];
    remaining -= files.length;
    return { category: group.category, files };
  });
  for (let i = 0; i < groups.length; i++) {
    const more = groups[i]!.files.slice(kept[i]!.files.length, kept[i]!.files.length + remaining);
    kept[i]!.files.push(...more);
    remaining -= more.length;
  }
  return {
    groups: kept
      .filter((g) => g.files.length)
      .map((g) => ({ ...g, files: g.files.map(truncateAttentionPath) })),
    omitted: groups.reduce((n, g, i) => n + g.files.length - kept[i]!.files.length, 0),
    omittedCategories: groups
      .filter((g, i) => g.files.length > kept[i]!.files.length)
      .map((g) => g.category),
  };
}

/** Same fork-point + dirty inventory as the gates' House rules fingerprint;
 * it includes deletions and both sides of renames, including clean DAG commits. */
export async function loadGateAttention(
  ctx: Pick<StepContext, 'db' | 'taskId' | 'workspacePath' | 'logger'>,
  knownSetup?: { worktreePath?: string; baseBranch?: string } | null,
  options: { policy?: SecretMaskPolicy | null; resolvedBase?: string | null } = {},
): Promise<GateAttention> {
  const setup =
    knownSetup === undefined
      ? ((await loadPreviousStepOutput(ctx.db, ctx.taskId, '01-worktree-setup'))?.output as {
          worktreePath?: string;
          baseBranch?: string;
        } | null)
      : knownSetup;
  try {
    let policy = options.policy;
    let policyUnreadable = policy === null;
    if (policy === undefined) {
      try {
        policy = (await taskSecretMaskPolicy(ctx.db, ctx.taskId)) ?? secretMaskPolicy({});
      } catch (error) {
        if (error instanceof TaskCancelledError || error instanceof StepSupersededError)
          throw error;
        policyUnreadable = true;
      }
    }
    const args = [setup?.worktreePath ?? ctx.workspacePath, setup?.baseBranch ?? null] as const;
    // A submodule move status is told to ignore is still committed, so it is listed too.
    const files = await readChangedFiles(...args, undefined, {
      ignoreSubmodules: 'none',
      ...(options.resolvedBase === undefined ? {} : { resolvedBase: options.resolvedBase }),
    });
    const data = collectGateAttention(files, { policy: policy ?? secretMaskPolicy({}) });
    if (policyUnreadable) data.incomplete = true;
    return data;
  } catch (error) {
    if (error instanceof TaskCancelledError || error instanceof StepSupersededError) throw error;
    // Do not store git stderr, which can quote repository data.
    return collectGateAttention(null);
  }
}

/** JSON-quote line breaks, escape markdown, and repeat the bound for persisted data. */
export function truncateAttentionPath(file: string): string {
  const points = Array.from(file);
  return points.length > ATTENTION_PATH_CHARS
    ? `${points.slice(0, ATTENTION_PATH_CHARS).join('')}… [path truncated]`
    : file;
}

export function attentionPathText(file: string): string {
  return JSON.stringify(truncateAttentionPath(file)).replace(
    /[\u0085\u2028\u2029\u202a-\u202e\u2066-\u2069]/g,
    (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`,
  );
}

export function attentionPath(file: string): string {
  return code(attentionPathText(file));
}

export function gateAttentionRow(data: GateAttention | undefined): StatusSummaryItem | null {
  if (!data) return null;
  const bounded = boundGroups(data.groups, ATTENTION_MAX_FILES);
  const omitted = data.omitted + bounded.omitted;
  const omittedCategories = [
    ...new Set([...(data.omittedCategories ?? []), ...bounded.omittedCategories]),
  ];
  const lines = bounded.groups.map(
    (group) => `- **${group.category}:** ${group.files.map(attentionPath).join(', ')}`,
  );
  if (!lines.length && !omitted && !data.incomplete) return null;
  return {
    label: 'Sensitive paths',
    status: 'warn',
    statusLabel: data.incomplete ? 'INCOMPLETE' : 'ATTENTION',
    detail: 'Attention only; review these paths before continuing. Approval is unchanged.',
    body: [
      ...lines,
      ...(omitted
        ? [
            `${omitted} more category/file entries omitted (list limit: ${ATTENTION_MAX_FILES}).${omittedCategories.length ? ` Omitted categories: ${omittedCategories.join(', ')}.` : ''}`,
          ]
        : []),
      ...(data.incomplete
        ? ['The changed-path scan was incomplete; additional sensitive paths may be missing.']
        : []),
    ].join('\n\n'),
    defaultOpen: true,
  };
}

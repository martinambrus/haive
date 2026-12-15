import {
  CLI_PROVIDER_LIST,
  DEFAULT_SECRET_DENY_GLOBS,
  type StatusSummaryItem,
} from '@haive/shared';
import picomatch from 'picomatch';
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
  incomplete: boolean;
}

// The scanner has content rules, not path patterns. Use the existing secret-mask
// deny list, including tracked paths and examples: this is attention, not masking.
const secretPath = picomatch(DEFAULT_SECRET_DENY_GLOBS, { dot: true });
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
function categories(file: string): Category[] {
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
  { maxFiles = ATTENTION_MAX_FILES }: { maxFiles?: number } = {},
): GateAttention {
  const grouped = new Map<Category, string[]>();
  let kept = 0;
  let omitted = 0;
  for (const raw of new Set(files ?? [])) {
    const file = raw.startsWith('./') ? raw.slice(2) : raw;
    for (const category of categories(file)) {
      if (kept >= maxFiles) {
        omitted++;
        continue;
      }
      const list = grouped.get(category) ?? [];
      list.push(
        file.length > ATTENTION_PATH_CHARS
          ? `${file.slice(0, ATTENTION_PATH_CHARS)}… [path truncated]`
          : file,
      );
      grouped.set(category, list);
      kept++;
    }
  }
  return {
    groups: CATEGORIES.flatMap((category) =>
      grouped.has(category) ? [{ category, files: grouped.get(category)! }] : [],
    ),
    omitted,
    incomplete: files === null,
  };
}

/** Same fork-point + dirty inventory as the gates' House rules fingerprint;
 * it includes deletions and both sides of renames, including clean DAG commits. */
export async function loadGateAttention(
  ctx: Pick<StepContext, 'db' | 'taskId' | 'workspacePath' | 'logger'>,
  knownSetup?: { worktreePath?: string; baseBranch?: string } | null,
): Promise<GateAttention> {
  const setup =
    knownSetup === undefined
      ? ((await loadPreviousStepOutput(ctx.db, ctx.taskId, '01-worktree-setup'))?.output as {
          worktreePath?: string;
          baseBranch?: string;
        } | null)
      : knownSetup;
  try {
    return collectGateAttention(
      await readChangedFiles(setup?.worktreePath ?? ctx.workspacePath, setup?.baseBranch ?? null),
    );
  } catch {
    // Do not store git stderr, which can quote repository data.
    return collectGateAttention(null);
  }
}

/** JSON-quote line breaks, escape markdown, and repeat the bound for persisted data. */
export function attentionPath(file: string): string {
  const value =
    file.length > ATTENTION_PATH_CHARS
      ? `${file.slice(0, ATTENTION_PATH_CHARS)}… [path truncated]`
      : file;
  return code(
    JSON.stringify(value).replace(
      /[\u0085\u2028\u2029]/g,
      (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`,
    ),
  );
}

export function gateAttentionRow(data: GateAttention | undefined): StatusSummaryItem | null {
  if (!data) return null;
  let remaining = ATTENTION_MAX_FILES;
  let omitted = data.omitted;
  const lines = data.groups.flatMap((group) => {
    const files = group.files.slice(0, remaining);
    remaining -= files.length;
    omitted += group.files.length - files.length;
    return files.length ? [`- **${group.category}:** ${files.map(attentionPath).join(', ')}`] : [];
  });
  if (!lines.length && !omitted && !data.incomplete) return null;
  return {
    label: 'Sensitive paths',
    status: 'warn',
    statusLabel: data.incomplete ? 'INCOMPLETE' : 'ATTENTION',
    detail: 'Attention only; review these paths before continuing. Approval is unchanged.',
    body: [
      ...lines,
      ...(omitted
        ? [`${omitted} more category/file entries omitted (list limit: ${ATTENTION_MAX_FILES}).`]
        : []),
      ...(data.incomplete
        ? ['The changed-path scan was incomplete; additional sensitive paths may be missing.']
        : []),
    ].join('\n\n'),
    defaultOpen: true,
  };
}

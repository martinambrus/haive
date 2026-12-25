import {
  CLI_RULES_DISK_PATH,
  CLI_RULES_END,
  CLI_RULES_START,
  extractRegion,
  normalizeContent,
  RTK_SETTINGS_PATHS,
} from '@haive/shared';
import { RTK_BLOCK_FILES, RULES_FILE_READ_CAP } from '@haive/shared/rules-files';
import { eq } from 'drizzle-orm';
import { schema } from '@haive/database';
import type { StepContext, StepDefinition } from '../../step-definition.js';
import { diskHashes, loadAppliedPaths, loadRestoredPaths } from '../onboarding/_stage-record.js';
import { gitWorkspaceStatus } from '../../../repo/git-workspace.js';
import { loadPreviousStepOutput } from '../onboarding/_helpers.js';
import {
  forgetResetRemovals,
  resetRemovalsToStage,
  type ResetRemovalPlan,
} from '../onboarding/_reset-removals.js';
import {
  RULES_IMPORT_LINE,
  isLinkToAgentsMd,
  readAgentsRulesRegion,
} from '../onboarding/_rules-files.js';
import { safeDiskRel } from './02-upgrade-apply.js';
import { clearSavedCopies } from './_retry-choices.js';
import { gitExec, gitGaveNoAnswer, gitRun } from '../../../repo/git-exec.js';
import { provesUnbornHead } from '../../../repo/unborn-head.js';
import {
  commitForm,
  commitPaths,
  detectCommitRepo,
  presentPaths,
  provenGone,
  repoPathsOf,
  type CommitTexts,
  type UpgradeCommitDetect,
  type UpgradeCommitOutput,
} from './_upgrade-commit.js';

const DEFAULT_COMMIT_MESSAGE = [
  'chore: apply Haive onboarding upgrade',
  '',
  'Applies selected template updates from the onboarding-upgrade workflow.',
].join('\n');

/** Default for the no-git case, where the commit is also the repository's first and
 *  therefore holds the pre-existing project files as well as the upgraded ones. */
const INIT_COMMIT_MESSAGE = [
  'chore: initial commit with Haive onboarding upgrade',
  '',
  'Initializes the repository with the existing project files plus the selected',
  'template updates from the onboarding-upgrade workflow.',
].join('\n');

/** The paths 02 reports writing, as repository-relative ones. They come from a persisted step
 *  output — one written before the field existed has none — so each is validated again. */
export function appliedWrittenPaths(applyOutput: unknown): string[] {
  return repoPathsOf((applyOutput as { writtenPaths?: unknown } | null)?.writtenPaths);
}

/** The paths 02 reports removing, validated the same way. */
export function appliedDeletedPaths(applyOutput: unknown): string[] {
  return repoPathsOf((applyOutput as { deletedPaths?: unknown } | null)?.deletedPaths);
}

/** What 02 recorded across every attempt, a written path only while it still holds that write,
 *  except the updates the person has since unticked. `leftOut` names those whose earlier write is
 *  still on disk, and every path put back, whatever it holds, so no other route stages them. */
async function recordedApplied(
  ctx: StepContext,
  unticked: ReadonlySet<string>,
): Promise<{ written: string[]; removed: string[]; leftOut: Set<string> }> {
  const written: string[] = [];
  const removed: string[] = [];
  const leftOut = await loadRestoredPaths(ctx.db, ctx.taskId);
  for (const [path, hash] of await loadAppliedPaths(ctx.db, ctx.taskId)) {
    const rel = safeDiskRel(path);
    if (rel === null) continue;
    const held = hash !== null && (await diskHashes(ctx.repoPath, rel))?.raw === hash;
    if (unticked.has(rel)) {
      if (held) leftOut.add(rel);
    } else if (hash === null) removed.push(rel);
    else if (held) written.push(rel);
  }
  return { written, removed, leftOut };
}

/** The rules files 02 left delivering AGENTS.md: a stub holding the import, whether or not it
 *  had to write it, or a link to AGENTS.md it left alone. */
export function appliedImportStubs(applyOutput: unknown): { file: string; link: boolean }[] {
  const raw = (applyOutput as { rulesImportStubs?: unknown } | null)?.rulesImportStubs;
  if (!Array.isArray(raw)) return [];
  const out: { file: string; link: boolean }[] = [];
  for (const s of raw) {
    const o = s as { file?: unknown; result?: unknown } | null;
    if (typeof o?.file !== 'string') continue;
    const file = safeDiskRel(o.file);
    if (file === null) continue;
    if (o.result === 'created' || o.result === 'appended' || o.result === 'unchanged') {
      out.push({ file, link: false });
    } else if (o.result === 'skipped-link') {
      out.push({ file, link: true });
    }
  }
  return out;
}

/** A worktree sees a stub only through HEAD. 02 reports `unchanged` for one an earlier attempt
 *  wrote, or one onboarding left uncommitted, so its own write list cannot answer this. With no
 *  HEAD the line is missing; a grep failing any other way proves nothing, so it answers false,
 *  which leaves the file and any unrelated edits in it unstaged. */
export async function headLacksImport(repoPath: string, rel: string): Promise<boolean> {
  const head = await gitRun(repoPath, ['rev-parse', '--verify', '-q', 'HEAD']);
  if (gitGaveNoAnswer(head)) return false;
  // Exit 1 also comes from a broken branch ref, so it needs the positive unborn proof.
  if (head.code === 1) return provesUnbornHead(repoPath);
  if (head.code !== 0) return false;
  try {
    await gitExec(['grep', '-q', '-F', '-e', RULES_IMPORT_LINE, 'HEAD', '--', rel], {
      cwd: repoPath,
    });
    return false;
  } catch (err) {
    return (err as { code?: unknown }).code === 1;
  }
}

export type AgentsRulesVerdict =
  { verdict: 'stage' | 'current' } | { verdict: 'unknown'; reason: string };

/** Whether a workflow task would check out a stale rules block: `stage` when AGENTS.md's cli-rules
 *  region on disk is absent from HEAD or differs from HEAD's, `current` when it matches or there is
 *  none, `unknown` when that cannot be told. Only the region is compared; staging is whole-file. */
export async function agentsRulesVerdict(repoPath: string): Promise<AgentsRulesVerdict> {
  const disk = await readAgentsRulesRegion(repoPath);
  if ('unreadable' in disk) return { verdict: 'unknown', reason: disk.unreadable };
  if (disk.region === null) return { verdict: 'current' };
  const probe = await gitRun(repoPath, ['rev-parse', '--verify', '-q', 'HEAD']);
  if (gitGaveNoAnswer(probe)) return { verdict: 'unknown', reason: probe.noExit ?? 'timed out' };
  if (probe.code === 1) {
    return (await provesUnbornHead(repoPath))
      ? { verdict: 'stage' }
      : { verdict: 'unknown', reason: 'HEAD could not be resolved and is not proven unborn' };
  }
  if (probe.code !== 0) return { verdict: 'unknown', reason: `git exited ${probe.code}` };
  try {
    const { stdout: entry } = await gitExec(['ls-tree', '-z', 'HEAD', '--', CLI_RULES_DISK_PATH], {
      cwd: repoPath,
    });
    if (entry === '') return { verdict: 'stage' };
    const tree = /^(\d{6}) \w+ ([0-9a-f]+)\t/.exec(entry);
    if (!tree) return { verdict: 'unknown', reason: 'unexpected git ls-tree output' };
    // A link (120000) or a submodule (160000) in HEAD is replaced by the regular file on disk.
    if (tree[1] !== '100644' && tree[1] !== '100755') return { verdict: 'stage' };
    const { stdout: size } = await gitExec(['cat-file', '-s', tree[2]!], {
      cwd: repoPath,
    });
    if (Number(size.trim()) > RULES_FILE_READ_CAP) {
      return {
        verdict: 'unknown',
        reason: `HEAD's copy is larger than ${RULES_FILE_READ_CAP} bytes`,
      };
    }
    const { stdout: blob } = await gitExec(['cat-file', 'blob', tree[2]!], {
      cwd: repoPath,
      maxBuffer: RULES_FILE_READ_CAP + 1024,
    });
    const head = extractRegion(blob, CLI_RULES_START, CLI_RULES_END);
    if (head === null) return { verdict: 'stage' };
    return {
      verdict: normalizeContent(head) === normalizeContent(disk.region) ? 'current' : 'stage',
    };
  } catch (err) {
    return { verdict: 'unknown', reason: err instanceof Error ? err.message : String(err) };
  }
}

const TEXTS: CommitTexts = {
  title: 'Commit upgrade changes',
  description: 'Stage and commit the files the upgrade wrote, or skip and commit later.',
  submitLabel: 'Finish upgrade',
  commitLabel: 'Stage and commit upgrade changes',
  initNoteFiles: 'upgraded',
  defaultMessage: DEFAULT_COMMIT_MESSAGE,
  initMessage: INIT_COMMIT_MESSAGE,
};

export const upgradeCommitStep: StepDefinition<UpgradeCommitDetect, UpgradeCommitOutput> = {
  metadata: {
    id: '03-upgrade-commit',
    workflowType: 'onboarding_upgrade',
    index: 3,
    title: 'Commit upgrade',
    description: 'Optionally stage and commit the applied upgrade changes.',
    requiresCli: false,
  },

  async shouldRun(ctx) {
    const { shouldRunUpgrade } = await import('./04-upgrade-rollback.js');
    return shouldRunUpgrade(ctx);
  },

  async detect(ctx): Promise<UpgradeCommitDetect> {
    return detectCommitRepo(ctx);
  },

  form(_ctx, detected) {
    return commitForm(detected, TEXTS);
  },

  async apply(ctx, args): Promise<UpgradeCommitOutput> {
    const values = args.formValues;
    const warnings: string[] = [];
    const nothing: UpgradeCommitOutput = {
      commitPerformed: false,
      commitSha: null,
      stagedPaths: [],
      warnings,
    };

    // Only a step that ends well finishes the upgrade: a failed commit keeps the copies for a Retry.
    const finished = async (out: UpgradeCommitOutput) => {
      await clearSavedCopies(ctx, ctx.taskId);
      return out;
    };
    if (values.commit !== true) return finished(nothing);

    const applied = await loadPreviousStepOutput(ctx.db, ctx.taskId, '02-upgrade-apply');
    // A missing .git is proved independently of a failed HEAD read. This supported
    // initial-commit path intentionally includes the existing project files.
    const noGit = (await gitWorkspaceStatus(ctx.repoPath)) === 'absent';
    const stubPaths: string[] = [];
    // `hasWorkspaceEntry` refuses every link, so a link to AGENTS.md is re-checked and staged
    // on its own; adding an already committed one changes nothing.
    const linkPaths: string[] = [];
    const stubs = appliedImportStubs(applied?.output);
    for (const stub of stubs) {
      if (stub.link) {
        if (await isLinkToAgentsMd(ctx.repoPath, stub.file)) linkPaths.push(stub.file);
      } else if (noGit || (await headLacksImport(ctx.repoPath, stub.file))) {
        stubPaths.push(stub.file);
      }
    }
    const agentsRules: AgentsRulesVerdict = noGit
      ? { verdict: 'stage' }
      : await agentsRulesVerdict(ctx.repoPath);
    if (agentsRules.verdict === 'unknown') {
      warnings.push(
        `AGENTS.md was not compared with HEAD (${agentsRules.reason}), so it is staged only if the upgrade wrote it`,
      );
    }
    const recorded = await recordedApplied(
      ctx,
      new Set(repoPathsOf((applied?.output as { untickedPaths?: unknown } | null)?.untickedPaths)),
    );
    // What this apply wrote itself is the person's current choice, even in the file of an update
    // they unticked (a selected RTK restore in AGENTS.md); staging is whole-file.
    const writtenNow = appliedWrittenPaths(applied?.output);
    // A first commit takes the whole tree, so it holds nothing back.
    const heldBack = (applied?.output as { heldBackPaths?: unknown } | null)?.heldBackPaths;
    for (const rel of noGit ? [] : repoPathsOf(heldBack)) {
      if (writtenNow.includes(rel)) continue;
      warnings.push(
        `${rel} was put back on a Retry, so the upgrade's remaining change in it stays out of this commit; commit it by hand`,
      );
    }
    const stagePaths = [
      ...new Set([
        ...writtenNow,
        ...recorded.written,
        ...stubPaths,
        ...(agentsRules.verdict === 'stage' ? [CLI_RULES_DISK_PATH] : []),
      ]),
    ].filter((rel) => writtenNow.includes(rel) || !recorded.leftOut.has(rel));
    const existingPaths = await presentPaths(ctx.repoPath, stagePaths);
    existingPaths.push(...linkPaths);
    const removedPaths = await provenGone(
      ctx.repoPath,
      [...new Set([...appliedDeletedPaths(applied?.output), ...recorded.removed])],
      warnings,
    );
    const [task] = await ctx.db
      .select({ repositoryId: schema.tasks.repositoryId })
      .from(schema.tasks)
      .where(eq(schema.tasks.id, ctx.taskId))
      .limit(1);
    const repositoryId = task?.repositoryId ?? null;
    const reset: ResetRemovalPlan = repositoryId
      ? await resetRemovalsToStage(ctx.repoPath, ctx.db, repositoryId, warnings)
      : { remove: [], keep: [], stored: null };
    for (const rel of reset.remove) {
      if (!removedPaths.includes(rel)) removedPaths.push(rel);
    }
    if (reset.remove.length > 0) {
      ctx.logger.info(
        { count: reset.remove.length },
        'upgrade-commit: staging files an onboarding reset removed',
      );
    }
    if (existingPaths.length === 0 && removedPaths.length === 0) {
      warnings.push('no upgrade files found to stage');
      return finished(nothing);
    }

    const committed = await commitPaths(ctx, {
      values,
      add: existingPaths,
      remove: removedPaths,
      // 02's RTK strip can write a disabled provider's rules file, which no stub names.
      checked: new Set([
        CLI_RULES_DISK_PATH,
        ...RTK_BLOCK_FILES,
        ...RTK_SETTINGS_PATHS,
        ...stubs.map((s) => s.file),
      ]),
      texts: TEXTS,
      warnings,
      logTag: 'upgrade-commit',
      errorPrefix: 'Staging or committing the upgrade changes failed: ',
      expectedHead: reset.head,
      onSettled: async () => {
        if (repositoryId) {
          await forgetResetRemovals(ctx.db, repositoryId, reset, warnings, ctx.logger);
        }
      },
    });
    return finished(committed);
  },
};

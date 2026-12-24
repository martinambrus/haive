import { stageAllArgs } from '../../../repo/git-stage.js';
import { initialGitlinkWarnings } from '../workflow/_gitlink-registration.js';
import { hasWorkspaceEntry } from '../../workspace-probe.js';
import type { FormField, FormSchema } from '@haive/shared';
import {
  CLI_RULES_DISK_PATH,
  CLI_RULES_END,
  CLI_RULES_START,
  extractRegion,
  normalizeContent,
  RTK_SETTINGS_PATHS,
} from '@haive/shared';
import { RTK_BLOCK_FILES, RULES_FILE_READ_CAP } from '@haive/shared/rules-files';
import { lstatNoFollow } from '@haive/shared/fs-safe';
import { eq } from 'drizzle-orm';
import { schema } from '@haive/database';
import { safeErrorMessage } from '@haive/shared/logger';
import type { StepDefinition } from '../../step-definition.js';
import { resolveGitEnv } from '../../../secrets/user-git-identity.js';
import { initGitWorkspace } from '../../../repo/git-init.js';
import { gitWorkspaceStatus, requireUsableGit } from '../../../repo/git-workspace.js';
import { loadPreviousStepOutput } from '../onboarding/_helpers.js';
import {
  forgetResetRemovals,
  resetRemovalsToStage,
  type ResetRemovalPlan,
} from '../onboarding/_reset-removals.js';
import { commitRecorded, stageNamed, stagedChanges } from '../onboarding/_stage-paths.js';
import {
  RULES_IMPORT_LINE,
  dropIgnoredRulesFiles,
  isLinkToAgentsMd,
  readAgentsRulesRegion,
} from '../onboarding/_rules-files.js';
import { safeDiskRel } from './02-upgrade-apply.js';
import { detectOrigin } from '../../../repo/git-push.js';
import { GIT_MAX_BUFFER } from '../../../repo/git-push.js';
import { gitExec, gitGaveNoAnswer, gitRun } from '../../../repo/git-exec.js';
import { provesUnbornHead } from '../../../repo/unborn-head.js';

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

function repoPathsOf(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((p): p is string => typeof p === 'string')
    .map((p) => safeDiskRel(p))
    .filter((p): p is string => p !== null);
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

/** Used only when neither the repo's bound credential nor the user carries an identity,
 *  preserving the bot attribution these commits have always had. */
const FALLBACK_GIT_IDENTITY = {
  GIT_AUTHOR_NAME: 'Haive Worker',
  GIT_AUTHOR_EMAIL: 'haive@local',
  GIT_COMMITTER_NAME: 'Haive Worker',
  GIT_COMMITTER_EMAIL: 'haive@local',
};

interface UpgradeCommitDetect {
  /** False when the repo carries no git history — an uploaded / in-place repo whose
   *  onboarding never committed. The commit path then runs `git init` first; without
   *  it `git add` dies with "fatal: not a git repository". */
  hasGit: boolean;
  hasOrigin?: boolean;
  originError?: string;
}

interface UpgradeCommitOutput {
  commitPerformed: boolean;
  commitSha: string | null;
  stagedPaths: string[];
  warnings: string[];
}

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
    // Classify rather than requireUsableGit: a corrupt `.git` must not fail this step
    // for a user who only wants to skip the commit and finish the upgrade. The commit
    // path re-checks and throws there.
    const hasGit = (await gitWorkspaceStatus(ctx.repoPath)) === 'ok';
    try {
      return { hasGit, hasOrigin: hasGit && (await detectOrigin(ctx.repoPath)) };
    } catch (err) {
      return { hasGit, hasOrigin: false, originError: safeErrorMessage(err) };
    }
  },

  form(_ctx, detected): FormSchema {
    const fields: FormField[] = [];
    if (detected.originError)
      fields.push({
        type: 'note',
        id: 'originError',
        label: 'Origin unavailable',
        body: detected.originError,
        variant: 'warning',
      });

    // No git history (onboarding never committed): committing has to create the
    // repository first. The initial commit deliberately holds the WHOLE working tree,
    // not only the upgraded files — `git worktree add` checks out tracked files only,
    // so a first commit carrying just `.claude/` would hand every later workflow task
    // an empty project.
    if (!detected.hasGit) {
      fields.push(
        {
          type: 'note',
          id: 'noGitNote',
          label: 'No git repository',
          body:
            'This repository has no git history. Committing will run `git init` in the ' +
            'repository root and create an initial commit containing every current file ' +
            '(honouring .gitignore), not only the upgraded ones. Use the Terminal tab if ' +
            'you need a different setup (existing remote, custom .gitignore) and Retry afterwards.',
          variant: 'warning',
        },
        {
          type: 'checkbox',
          id: 'commit',
          label: 'Initialize git, then stage and commit',
          default: detected.hasOrigin === true,
        },
        {
          type: 'text',
          id: 'initBranch',
          label: 'Initial branch name',
          default: 'main',
          description: 'The branch `git init` creates.',
          visibleWhen: { field: 'commit', equals: true },
        },
      );
    } else {
      fields.push({
        type: 'checkbox',
        id: 'commit',
        label: 'Stage and commit upgrade changes',
        default: detected.hasOrigin === true,
      });
    }

    fields.push({
      type: 'textarea',
      id: 'commitMessage',
      label: 'Commit message',
      default: detected.hasGit ? DEFAULT_COMMIT_MESSAGE : INIT_COMMIT_MESSAGE,
      rows: 6,
    });

    return {
      title: 'Commit upgrade changes',
      description: 'Stage and commit the files the upgrade wrote, or skip and commit later.',
      fields,
      submitLabel: 'Finish upgrade',
    };
  },

  async apply(ctx, args): Promise<UpgradeCommitOutput> {
    const values = args.formValues;
    const warnings: string[] = [];
    let commitPerformed = false;
    let commitSha: string | null = null;
    const stagedPaths: string[] = [];

    if (values.commit !== true) {
      return { commitPerformed, commitSha, stagedPaths, warnings };
    }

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
    const stagePaths = [
      ...new Set([
        ...appliedWrittenPaths(applied?.output),
        ...stubPaths,
        ...(agentsRules.verdict === 'stage' ? [CLI_RULES_DISK_PATH] : []),
      ]),
    ];
    const existingPaths: string[] = [];
    for (const rel of stagePaths) {
      if (await hasWorkspaceEntry(ctx.repoPath, rel)) existingPaths.push(rel);
    }
    existingPaths.push(...linkPaths);
    // A removal has nothing on disk to name; `git rm --cached` records it, and skips what git never
    // tracked. Only while the path is proven absent: one that cannot be read is not a removal.
    const removedPaths: string[] = [];
    for (const rel of appliedDeletedPaths(applied?.output)) {
      const gone = await lstatNoFollow(ctx.repoPath, rel, { strict: true }).then(
        (entry) => entry === null,
        (err: unknown) => {
          const cause = err instanceof Error ? err.message : String(err);
          warnings.push(`${rel} was not staged as removed: it could not be checked: ${cause}`);
          return false;
        },
      );
      if (gone) removedPaths.push(rel);
    }
    const [task] = await ctx.db
      .select({ repositoryId: schema.tasks.repositoryId })
      .from(schema.tasks)
      .where(eq(schema.tasks.id, ctx.taskId))
      .limit(1);
    const repositoryId = task?.repositoryId ?? null;
    const reset: ResetRemovalPlan = repositoryId
      ? await resetRemovalsToStage(ctx.repoPath, ctx.db, repositoryId, warnings)
      : { remove: [], keep: [], pending: false };
    for (const rel of reset.remove) {
      if (!removedPaths.includes(rel)) removedPaths.push(rel);
    }
    if (reset.remove.length > 0) {
      ctx.logger.info(
        { count: reset.remove.length },
        'upgrade-commit: staging files an onboarding reset removed',
      );
    }
    const forgetResetRecord = async (): Promise<void> => {
      if (reset.pending && repositoryId) {
        await forgetResetRemovals(ctx.db, repositoryId, reset.keep, warnings, ctx.logger);
      }
    };
    if (existingPaths.length === 0 && removedPaths.length === 0) {
      warnings.push('no upgrade files found to stage');
      return { commitPerformed, commitSha, stagedPaths, warnings };
    }

    try {
      // A repo whose onboarding never committed carries no git history, so `git add`
      // dies with "fatal: not a git repository". Create the repo first, then stage the
      // WHOLE working tree: `git worktree add` checks out tracked files only, so a first
      // commit holding just the upgraded files would hand every later workflow task an
      // empty project. A .gitignore already on disk is honoured by `add -A`.
      // requireUsableGit rather than detect.hasGit: it throws on a `.git` git refuses
      // (corruption gets reported, never initialized over) and it re-reads state detect
      // may have missed, e.g. a Terminal-tab `git init`.
      let didInit = false;
      if (!(await requireUsableGit(ctx.repoPath))) {
        const initBranch =
          (typeof values.initBranch === 'string' ? values.initBranch : '').trim() || 'main';
        await initGitWorkspace(ctx.repoPath, initBranch);
        didInit = true;
        warnings.push(...(await initialGitlinkWarnings(ctx)));
        await gitExec(stageAllArgs(), { cwd: ctx.repoPath, maxBuffer: GIT_MAX_BUFFER });
        ctx.logger.info({ initBranch }, 'upgrade-commit: initialized git repository');
      }
      // After any init, so a repository that had no git yet is checked against its .gitignore too.
      const { keep: toStage, warnings: ignored } = await dropIgnoredRulesFiles(
        ctx.repoPath,
        existingPaths,
        // 02's RTK strip can write a disabled provider's rules file, which no stub names.
        new Set([
          CLI_RULES_DISK_PATH,
          ...RTK_BLOCK_FILES,
          ...RTK_SETTINGS_PATHS,
          ...stubs.map((s) => s.file),
        ]),
      );
      warnings.push(...ignored);
      const message =
        typeof values.commitMessage === 'string' && values.commitMessage.trim().length > 0
          ? values.commitMessage
          : didInit
            ? INIT_COMMIT_MESSAGE
            : DEFAULT_COMMIT_MESSAGE;
      const resolved = await resolveGitEnv(ctx.db, { userId: ctx.userId, taskId: ctx.taskId });
      const identity = Object.keys(resolved).length > 0 ? resolved : FALLBACK_GIT_IDENTITY;
      const commitEnv = { ...process.env, ...identity };
      let staged: string[];
      if (didInit) {
        // The first commit of a new repository holds the whole index on purpose.
        await stageNamed(ctx.repoPath, toStage, removedPaths);
        staged = await stagedChanges(ctx.repoPath);
        if (staged.length > 0) {
          await gitExec(['commit', '-m', message], {
            cwd: ctx.repoPath,
            env: commitEnv,
            maxBuffer: GIT_MAX_BUFFER,
          });
        }
      } else {
        // Any other commit is built in a private index, so what the person staged stays theirs.
        const plan = { add: toStage, remove: removedPaths };
        staged = await commitRecorded(ctx.repoPath, plan, message, commitEnv, warnings, undefined, {
          expectedHead: reset.head,
        });
      }
      stagedPaths.push(...staged);

      if (staged.length === 0) {
        warnings.push('no changes to commit (files already committed or identical)');
        await forgetResetRecord();
        return { commitPerformed, commitSha, stagedPaths, warnings };
      }

      const { stdout } = await gitExec(['rev-parse', 'HEAD'], { cwd: ctx.repoPath });
      commitSha = stdout.trim();
      commitPerformed = true;
      await forgetResetRecord();
    } catch (err) {
      const message = safeErrorMessage(err);
      ctx.logger.warn({ err }, 'upgrade-commit failed');
      // The user explicitly asked to commit; a git failure must be loud, not a silent
      // `done` with a buried warning. 02-upgrade-apply already wrote the files and the
      // artifact rows, so a Retry re-attempts the stage + commit safely. The two no-op
      // paths above (nothing to stage, nothing staged) stay warnings — they are
      // legitimate outcomes, not failures.
      // Keep the cause so the runner and queue boundary still recognize bound queries.
      throw new Error(`Staging or committing the upgrade changes failed: ${message}`, {
        cause: err,
      });
    }

    return { commitPerformed, commitSha, stagedPaths, warnings };
  },
};

import { ToolOutputError, withToolOutput } from '../../../tool-output-error.js';
import { and, desc, eq, sql } from 'drizzle-orm';
import { schema } from '@haive/database';
import type { FormSchema } from '@haive/shared';
import { CONFIG_KEYS, configService } from '@haive/shared';
import { bootFailureDetails } from '../../../sandbox/boot-failure.js';
import { safeErrorDetails, safeErrorMessage } from '@haive/shared/logger';
import {
  TaskCancelledError,
  ReopenStepFormError,
  type StepContext,
  type StepDefinition,
} from '../../step-definition.js';
import { loadPreviousStepOutput } from '../onboarding/_helpers.js';
import {
  deferRuntimeRefusal,
  RuntimeAdmissionDeferredError,
} from '../../../sandbox/runtime-wait.js';
import { ensureAppServing, type ServingRuntime } from '../workflow/_app-runtime.js';
import {
  DdevRestoreRefused,
  ddevMailpitUrls,
  runnerExec,
  startBrowserDesktop,
} from '../../../sandbox/ddev-runner.js';
import {
  appRunnerExec,
  startBrowserDesktop as startAppBrowserDesktop,
} from '../../../sandbox/app-runner.js';
import { resolveTaskDirectAccess } from '../../../sandbox/_browser-access.js';
import { shellQuote } from '../../../sandbox/shell-quote.js';
import { buildCommitDiffArtifact } from '../workflow/_commit-diff.js';
import { resolveGitEnv } from '../../../secrets/user-git-identity.js';
import { readCheckoutBranch, recordedBranch } from '../../../repo/checkout-head.js';
import { pushOriginNote, pushDestination } from '../../push-preview.js';
import {
  approvedOrigin,
  PushMismatchError,
  pushOriginSnapshot,
  savedTaskRemote,
  type PushOriginSnapshot,
  gitRun,
  pushBranch,
} from '../../../repo/git-push.js';
import {
  unregisteredGitlinks,
  unregisteredGitlinksMessage,
} from '../workflow/_gitlink-registration.js';
import {
  gitPreview,
  GitPreviewHiddenEntriesError,
  GitPreviewUnbornHeadError,
  gitPreviewWasCommitted,
  commitGitPreview,
  refreshGitPreviewIndex,
  assertGitPreviewBranch,
  gitPreviewBranchMatches,
  RUN_APP_PATHSPECS,
  type GitPreview,
} from '../../../repo/git-preview.js';
import { gitWorkspaceStatus } from '../../../repo/git-workspace.js';
import {
  commitBeforeProjectionPutBack,
  putBackProjections,
  warnStep,
} from '../../../project-state/branch-revert.js';
import { literal } from '../../markdown-literal.js';

// Git identity fallback when the user has no name/email on file — mirrors
// 10-gate-3-commit so a commit-back never fails for a missing identity.
const FALLBACK_GIT_IDENTITY = {
  GIT_AUTHOR_NAME: 'Haive',
  GIT_AUTHOR_EMAIL: 'worker@haive.local',
  GIT_COMMITTER_NAME: 'Haive',
  GIT_COMMITTER_EMAIL: 'worker@haive.local',
};

export interface AppSessionDetectContext extends StepContext {
  /** A preview refresh stays in the same session, even after a runtime deferral. */
  appSessionReopen?: boolean;
  /** Older reopen events have no record of the desktop start. */
  previousBrowserAvailable?: boolean;
}

const SESSION_COMMIT_EVENT = 'step.app_session_commit';
const SESSION_COMMIT_LIMIT = 20;

interface SessionCommit extends GitPreview {
  commit: string;
  indexRefreshed?: boolean;
}

// A reset clears both the form and the apply receipt. The event predates the ref move,
// so it proves intent only. A lost compare-and-swap must never authorize an index write.
async function matchSessionCommit(
  ctx: StepContext,
  workspace: string,
  branch: string | null,
  candidates: readonly SessionCommit[],
): Promise<{ recorded: SessionCommit; tip: string } | null> {
  if (!candidates.length) return null;
  const head = await gitRun(workspace, ['rev-parse', '--verify', '--quiet', 'HEAD']);
  if (head.code === 1) return null;
  if (head.code !== 0)
    throw new ToolOutputError(`git preview HEAD read failed: ${head.stderr || head.stdout}`);
  const tip = head.stdout.trim();
  // Several failed ref moves can follow a landed commit. Check the same tip and
  // look up its projection put-back at most once across those attempts.
  let beforePutBack: string | null | undefined;
  for (const recorded of candidates) {
    if (tip !== recorded.commit) {
      if (beforePutBack === undefined)
        beforePutBack = branch ? await commitBeforeProjectionPutBack(ctx, branch, tip) : null;
      if (beforePutBack !== recorded.commit) continue;
    }
    if (!(await gitPreviewBranchMatches(workspace, recorded, false))) continue;
    if (await gitPreviewWasCommitted(workspace, recorded, recorded.commit))
      return { recorded, tip };
  }
  return null;
}

function sessionCommitWhere(ctx: StepContext) {
  return and(
    eq(schema.taskEvents.taskId, ctx.taskId),
    eq(schema.taskEvents.taskStepId, ctx.taskStepId),
    eq(schema.taskEvents.eventType, SESSION_COMMIT_EVENT),
  );
}

async function recentSessionCommits(
  ctx: StepContext,
  limit = SESSION_COMMIT_LIMIT,
): Promise<SessionCommit[]> {
  const events = await ctx.db.query.taskEvents.findMany({
    where: sessionCommitWhere(ctx),
    orderBy: desc(schema.taskEvents.createdAt),
    limit,
    columns: { payload: true },
  });
  return events.flatMap(({ payload }) => (payload ? [payload as unknown as SessionCommit] : []));
}

// Once refreshed, an index entry matching the parent can be a deliberate staged revert.
async function markIndexRefreshed(ctx: StepContext, commit: string): Promise<void> {
  await ctx.db
    .update(schema.taskEvents)
    .set({
      payload: sql`${schema.taskEvents.payload} || ${JSON.stringify({ indexRefreshed: true })}::jsonb`,
    })
    .where(and(sessionCommitWhere(ctx), sql`${schema.taskEvents.payload}->>'commit' = ${commit}`));
}

async function recoverSessionCommit(
  ctx: StepContext,
  workspace: string,
  branch: string | null,
): Promise<SessionCommit | undefined> {
  const match = await matchSessionCommit(ctx, workspace, branch, await recentSessionCommits(ctx));
  if (!match) return;
  const { recorded, tip } = match;
  if (!recorded.indexRefreshed) {
    await refreshGitPreviewIndex(workspace, recorded, tip);
    await markIndexRefreshed(ctx, recorded.commit);
  }
  return recorded;
}
const PUSH_BY_HAND =
  'To push by hand, open the repository terminal, check the current branch and inspect all origin addresses with `git remote -v`, correct any unexpected addresses, then run `git push origin HEAD` from the intended branch.';
const RUN_APP_MISMATCH =
  'Every fetch and push address of origin must match the approved destination.';

export interface RunAppReadyDetect extends Partial<PushOriginSnapshot> {
  /** Runtime mode + URL the app is serving on (resolved via ensureAppServing). */
  mode: 'ddev' | 'app-runner' | 'host' | 'none';
  appUrl: string | null;
  /** A failed ensure also leaves mode 'none'. Older parked forms lack this distinction. */
  runtimeFailed?: boolean;
  restoreRefusal?: string;
  /** A failed runtime ensure hides the panel but must preserve a pending desktop retry. */
  browserAvailable?: boolean;
  /** Drives the in-app VNC panel (BrowserVncPanel); offered when direct access is not in use.
   *  `mailpitUrl` is the DDEV project's mail catcher; OPTIONAL because detect_output is
   *  persisted and only rebuilt when null, so a step parked before the field existed
   *  replays a payload without it. Absent/null off DDEV or with no Mailpit reported. */
  liveBrowser: { available: boolean; appUrl: string | null; mailpitUrl?: string | null } | null;
  /** The 98 choice survives a temporary loss of permission on an open form. */
  directChosen?: boolean;
  /** Effective permission at detect time decides whether to start the desktop. */
  directAccess: boolean;
  /** Drives the DB connection panel (DatabaseAccessPanel) when the task opted into direct
   *  database access and the global switch is on. Independent of the viewing mode. */
  dbAccess: boolean;
  // Commit-back preview of the per-task worktree the runtime serves.
  workspacePath: string;
  hasGit: boolean;
  branch: string | null;
  hasOrigin: boolean;
  /** Why the origin could not be read, so the push is not offered. Optional: a parked step replays a payload without it. */
  originError?: string | null;
  /** Why the branch could not be read, so the push is not offered. Optional: a parked step replays a payload without it. */
  branchError?: string | null;
  dirtyFiles: number;
  diffArtifactPath: string | null;
  /** Absent on older parked forms or when the preview could not be read safely. */
  commitPreview?: GitPreview | null;
  /** A fresh Finish form can offer another commit only for edits since this one. */
  landedCommit?: SessionCommit;
  /** Optional for forms parked before preview availability was recorded. */
  commitPreviewError?: string | null;
  changedFileCount: number;
  /** The branch 01 forked the worktree from; absent where 01 did not run or the output predates it. */
  baseBranch?: string | null;
}

async function chromiumRunning(runtime: ServingRuntime): Promise<boolean> {
  if (runtime.mode !== 'ddev' && runtime.mode !== 'app-runner') return false;
  // Replace the runner shell so its own command line cannot match the probe. The port is the
  // start script's own guard, so another Chromium with a debugging port does not count.
  const command = "exec pgrep -f 'chromium.*remote-debugging-port=9222'";
  const options = { timeoutMs: 5_000 };
  try {
    const result =
      runtime.mode === 'ddev'
        ? await runnerExec(runtime.handle, command, options)
        : await appRunnerExec(runtime.handle, command, options);
    return result.exitCode === 0;
  } catch (err) {
    if (err instanceof TaskCancelledError || err instanceof RuntimeAdmissionDeferredError)
      throw err;
    return false;
  }
}

// Older setup outputs recorded the worktree path before they recorded its base branch.
// The workspace path also survives on forms already parked when the worker restarts.
function usesTaskWorktree(ctx: StepContext, workspacePath: string): boolean {
  return !!workspacePath && workspacePath !== ctx.repoPath;
}

function reopenChangedPreview(): never {
  throw new ReopenStepFormError(
    'The edits changed since the commit preview. Review the refreshed preview before finishing.',
    { notice: true },
  );
}

async function recheckPreview(workspace: string, preview: GitPreview): Promise<GitPreview> {
  // Rebuild against the reviewed parent, including deletions already committed.
  // This also ignores the projection-only tree changes put-back may have made.
  // An initially clean session needs an unscoped read to offer later edits for review.
  try {
    return await gitPreview(
      workspace,
      preview.paths.length ? preview.paths : undefined,
      preview.head,
    );
  } catch (err) {
    if (err instanceof GitPreviewHiddenEntriesError || err instanceof GitPreviewUnbornHeadError)
      reopenChangedPreview();
    // Let the runner sanitize read failures while it still has the original error.
    throw err;
  }
}

interface RunAppReadyApply {
  finished: true;
  committed: boolean;
  commitSha: string | null;
  pushed: boolean;
  message: string;
}

/** Terminal "hold" gate for a run_app task: the runtime is up, so park here with
 *  the live app (VNC + own-browser) and the Terminal tab while the user browses,
 *  tests, and edits. On submit the user optionally commits the session edits back
 *  to the worktree branch (and pushes), then the step finishes — and because this
 *  is the LAST step, markTaskCompleted tears the whole runtime down. */
export const runAppReadyStep: StepDefinition<RunAppReadyDetect, RunAppReadyApply> = {
  needsRuntime: 'if-serving',
  metadata: {
    id: '99-run-app-ready',
    workflowType: 'run_app',
    index: 1,
    title: 'App session',
    description:
      'Check the app in the browser or edit it from the Terminal tab. Finish to optionally commit your edits and tear down the environment.',
    requiresCli: false,
  },

  async detect(ctx: AppSessionDetectContext): Promise<RunAppReadyDetect> {
    // Keep the VNC default for legacy tasks. A direct choice still needs the same
    // current permission the workflow gates and both runners use.
    const viewChoice = await loadPreviousStepOutput(ctx.db, ctx.taskId, '98-choose-view');
    const directChosen =
      (viewChoice?.output as { viewMode?: string } | null)?.viewMode === 'direct';
    const directAccess =
      directChosen && (await resolveTaskDirectAccess(ctx.taskId).catch(deferRuntimeRefusal));

    // The preceding runtime step (01c-ddev-env / 01a-app-boot) brought the app up;
    // re-ensure here so a worker reload between steps can't leave the user staring
    // at a dead app. Admission refusals defer the gate. Other failures still render it.
    let mode: RunAppReadyDetect['mode'] = 'none';
    let runtimeFailed = false;
    let restoreRefusal: string | undefined;
    let desktopReady = ctx.appSessionReopen === true && ctx.previousBrowserAvailable !== false;
    let appUrl: string | null = null;
    let mailpitUrl: string | null = null;
    try {
      const runtime = await ensureAppServing(ctx, deferRuntimeRefusal);
      mode = runtime.mode;
      appUrl = runtime.url;
      // http, not https: opened in the runner's own Chromium, whose trust store is separate
      // from the system one, so https would risk an interstitial instead of the mailbox.
      if (runtime.mode === 'ddev')
        mailpitUrl = (await ddevMailpitUrls(runtime.handle))?.http ?? null;
      // VNC can still answer after the user closes Chromium between reviews.
      if (!directAccess && desktopReady) desktopReady = await chromiumRunning(runtime);
      // Navigate the in-runner headed browser to the app so the VNC view opens ON
      // the running app instead of a blank browser (mirrors 08a/gate-2). VNC mode
      // only — own-browser mode skips the desktop entirely. Best-effort: a
      // navigation failure must not block the gate from rendering.
      // A failed start can leave VNC reachable without Chromium. A retry opens
      // the app in the new browser, while a working browser keeps the user's page.
      const openDesktop = !directAccess && !desktopReady;
      if (openDesktop && runtime.mode === 'ddev') {
        await startBrowserDesktop(runtime.handle);
        desktopReady = true;
        await runnerExec(
          runtime.handle,
          `node /opt/browser-probe-connect.js ${shellQuote(String(appUrl))}`,
          { timeoutMs: 60_000 },
        );
      } else if (openDesktop && runtime.mode === 'app-runner') {
        await startAppBrowserDesktop(runtime.handle);
        desktopReady = true;
        await appRunnerExec(
          runtime.handle,
          `node /opt/browser/browser-probe-connect.js ${shellQuote(String(appUrl))}`,
          { timeoutMs: 60_000 },
        );
      }
    } catch (err) {
      if (err instanceof TaskCancelledError || err instanceof RuntimeAdmissionDeferredError)
        throw err;
      runtimeFailed = mode === 'none';
      if (runtimeFailed && err instanceof DdevRestoreRefused && err.reason === 'restore_failed')
        restoreRefusal = safeErrorMessage(err);
      ctx.logger.warn(
        { errorClass: safeErrorDetails(err).name, taskId: ctx.taskId, ...bootFailureDetails(err) },
        'run-app-ready: runtime/browser bring-up failed',
      );
    }

    // Direct database access is independent of the viewing mode: show the DB panel whenever
    // the task opted in and the global switch is on.
    const dbTaskRow = await ctx.db.query.tasks.findFirst({
      where: eq(schema.tasks.id, ctx.taskId),
      columns: { exposeDbPort: true },
    });
    const dbAccess =
      (dbTaskRow?.exposeDbPort ?? false) &&
      (await configService
        .getBoolean(CONFIG_KEYS.DB_DIRECT_ACCESS, true)
        .catch(deferRuntimeRefusal));

    // The runtime live-binds the per-task worktree; commit-back acts on it.
    const prev = await loadPreviousStepOutput(ctx.db, ctx.taskId, '01-worktree-setup');
    const worktreeOutput = prev?.output as { worktreePath?: string; baseBranch?: string } | null;
    const workspacePath = worktreeOutput?.worktreePath ?? ctx.workspacePath;
    // Finishing removes a worktree with its edits; a task at the repository root keeps them.
    const discardNote = usesTaskWorktree(ctx, workspacePath)
      ? ' Finishing discards uncommitted edits in the task worktree.'
      : '';
    // The runtime must keep serving, so a corrupt repo degrades to "no git" (the
    // commit-back affordance hides) rather than failing the readiness step.
    const gitStatus = await gitWorkspaceStatus(workspacePath);
    if (gitStatus === 'broken') {
      ctx.logger.warn({ workspacePath }, 'worktree git is unusable; commit-back disabled');
    }
    const hasGit = gitStatus === 'ok';

    let branch: string | null = null;
    let origin: PushOriginSnapshot = { originUrl: null };
    let originError: string | null = null;
    let branchError: string | null = null;
    let dirtyFiles = 0;
    let diffArtifactPath: string | null = null;
    let changedFileCount = 0;
    let commitPreview: GitPreview | null = null;
    let landedCommit: SessionCommit | undefined;
    let commitPreviewError: string | null = null;
    if (hasGit) {
      const current = await readCheckoutBranch(workspacePath);
      branch = current.branch;
      if (!branch) {
        branchError = `could not read the checkout's current branch: ${current.error ?? 'unborn HEAD'}`;
        ctx.logger.warn(
          { taskId: ctx.taskId, stepId: ctx.taskStepId },
          'run-app-ready: branch unreadable; push not offered',
        );
      }
      try {
        origin = await pushOriginSnapshot(workspacePath, await savedTaskRemote(ctx));
      } catch (err) {
        originError = safeErrorMessage(err);
        ctx.logger.warn(
          { ...safeErrorDetails(err), taskId: ctx.taskId },
          'run-app-ready: origin remote unreadable; push not offered',
        );
      }
      // Recovery must fail the step if the index is still stale, even though the viewer is optional.
      landedCommit = await recoverSessionCommit(ctx, workspacePath, branch);
      // Never fail the gate on a diff-build error — the viewer is simply hidden.
      try {
        const status = await gitRun(workspacePath, [
          '--no-optional-locks',
          'status',
          '--porcelain',
          '--untracked-files=all',
        ]);
        if (status.code !== 0) {
          throw withToolOutput(
            new Error(
              `git status failed in ${workspacePath}: ${status.stderr.trim() || status.stdout.trim()}`,
            ),
          );
        }
        dirtyFiles = status.stdout.split('\n').filter((l) => l.trim().length > 0).length;
        if (dirtyFiles > 0) {
          const before = await gitPreview(workspacePath);
          const res = await buildCommitDiffArtifact(workspacePath, (cwd, argv) =>
            gitRun(cwd, argv.includes('status') ? [...argv, '--', ...RUN_APP_PATHSPECS] : argv),
          );
          const after = await gitPreview(workspacePath);
          if (res.truncated) {
            commitPreviewError = `The commit preview is unavailable because not all changed files can be shown, so these edits cannot be committed here.${discardNote}`;
            throw new Error(commitPreviewError);
          }
          if (
            before.head !== after.head ||
            before.ref !== after.ref ||
            before.tree !== after.tree
          ) {
            throw new Error(
              'The commit preview changed while it was being read; reopen it to review the current edits.',
            );
          }
          diffArtifactPath = res.artifactPath;
          changedFileCount = res.changedFileCount;
          commitPreview = before;
        } else {
          commitPreview = await gitPreview(workspacePath, []);
        }
      } catch (err) {
        if (err instanceof GitPreviewHiddenEntriesError)
          commitPreviewError ??= `The commit preview is unavailable because some changed files are marked assume-unchanged or skip-worktree, so their staged contents cannot be shown and these edits cannot be committed here.${discardNote}`;
        commitPreviewError ??= `The commit preview is unavailable because the edits could not be read safely, so they cannot be committed here.${discardNote}`;
        ctx.logger.warn(
          {
            err,
            ...(err instanceof GitPreviewHiddenEntriesError
              ? { hiddenPathCount: err.paths.length, hiddenPaths: err.paths.slice(0, 3) }
              : {}),
          },
          'run-app-ready: failed to build commit diff artifact',
        );
      }
    }

    const browserAvailable = directAccess || mode === 'host' || desktopReady;
    return {
      mode,
      appUrl,
      runtimeFailed,
      restoreRefusal,
      browserAvailable: mode === 'none' ? ctx.previousBrowserAvailable : browserAvailable,
      // A parked direct form can switch to VNC without another detect.
      liveBrowser:
        mode !== 'none' && (!directAccess || mode !== 'host')
          ? { available: browserAvailable, appUrl, mailpitUrl }
          : null,
      directChosen,
      directAccess,
      dbAccess,
      workspacePath,
      hasGit,
      branch,
      ...origin,
      hasOrigin: origin.originUrl !== null,
      originError,
      branchError,
      dirtyFiles,
      diffArtifactPath,
      commitPreview,
      landedCommit,
      commitPreviewError,
      changedFileCount,
      baseBranch: worktreeOutput?.baseBranch ?? null,
    };
  },

  form(ctx, detected): FormSchema {
    // A successful ensure with mode 'none' found nothing to boot (no DDEV config and no
    // dev script/Dockerfile). Say so plainly + how to make it runnable, instead of
    // the misleading "starting" text that would otherwise strand the user here.
    const lines =
      detected.mode === 'none' && !detected.runtimeFailed
        ? [
            'No runnable runtime was detected for this project — there is nothing to browse, test, or edit here.',
            'To make it runnable: choose DDEV in the dependency step (Haive generates a .ddev config from the detected versions and boots it), or add a dev script / Dockerfile so the app-runner can start it — then Retry from the runtime step.',
            '',
            'You can finish now to tear everything down.',
          ]
        : [
            // No address: a parked step's form is stored once, while a browser-access change replaces
            // the runner on other ports. The direct panel below reads the live links.
            ...(detected.runtimeFailed
              ? [detected.restoreRefusal ?? 'The app runtime failed to start.']
              : [
                  detected.appUrl ? 'The app is running.' : 'The app runtime is starting.',
                  detected.liveBrowser?.available === false
                    ? 'The in-app browser could not start. Retry this step or use the Terminal tab.'
                    : 'Browse or test it in the panels below, or edit it from the Terminal tab — your edits are live in the running app.',
                ]),
            '',
            detected.landedCommit
              ? 'When you are done, finish to tear down the environment.'
              : 'When you are done, finish to tear down the environment. Optionally commit your session edits back to this task’s branch first.',
          ];
    const fields: FormSchema['fields'] = [];
    if (detected.landedCommit) {
      // Auto-continue submits an empty form, which would tear down the session without Finish.
      fields.push({
        type: 'note',
        id: 'landedCommit',
        label: 'Session commit',
        body: `Your reviewed session edits were already committed as ${detected.landedCommit.commit}.`,
      });
      lines.push('');
      if (!usesTaskWorktree(ctx, detected.workspacePath)) {
        lines.push('Finishing keeps any uncommitted edits in the repository.');
      } else if (detected.commitPreview?.paths.length === 0) {
        lines.push(
          'If you make new edits, select Finish to review them and choose whether to commit them.',
        );
      } else if (detected.commitPreview) {
        lines.push('Finishing discards the edits shown below unless you select Commit.');
      } else {
        lines.push('Commit any edits you want to keep in the Terminal tab before finishing.');
      }
    }
    const offerCommit = detected.landedCommit
      ? !!detected.commitPreview?.paths.length
      : !detected.hasGit || !!detected.commitPreview;
    if (offerCommit) {
      lines.push(
        '',
        'Only the edits shown below are committed. If they change, review the refreshed preview and finish again.',
      );
      fields.push(
        {
          type: 'checkbox',
          id: 'commit',
          label: 'Commit my session edits before finishing',
          default: false,
        },
        {
          type: 'textarea',
          id: 'commitMessage',
          label: 'Commit message',
          rows: 3,
          default: 'chore: run-app session edits',
        },
      );
    }
    if (detected.hasGit && !detected.commitPreview) {
      fields.push({
        type: 'note',
        id: 'commitPreviewUnavailable',
        label: 'Commit preview unavailable',
        body:
          detected.commitPreviewError ??
          'The commit preview is unavailable, so these edits cannot be committed here.',
        variant: 'warning',
      });
    }
    if (detected.hasOrigin && !detected.branchError) {
      fields.push(...pushOriginNote(detected, RUN_APP_MISMATCH), {
        type: 'checkbox',
        id: 'push',
        label: `Push ${detected.branch ?? 'this branch'} to origin${pushDestination(detected)} before finishing`,
        default: false,
      });
    }
    if (detected.hasOrigin && detected.branchError) {
      fields.push({
        type: 'note',
        id: 'branchUnreadable',
        label: 'Branch not read',
        body: `Pushing is not offered: ${detected.branchError}. Retry this step to read it again.`,
        variant: 'warning',
      });
    }
    if (detected.originError) {
      fields.push({
        type: 'note',
        id: 'originUnreadable',
        label: 'Origin remote not read',
        body: `Pushing is not offered: ${detected.originError}. Fix the git configuration and Retry this step to see it.`,
        variant: 'warning',
      });
    }
    return {
      title: 'App session',
      description: lines.join('\n'),
      fields,
      submitLabel: 'Finish and tear down',
    };
  },

  async apply(ctx: StepContext, args): Promise<RunAppReadyApply> {
    const values = args.formValues as {
      commit?: boolean;
      commitMessage?: string;
      push?: boolean;
    };
    const detected = args.detected;

    const recovered = detected.landedCommit;
    if ((!recovered && !values.commit && !values.push) || !detected.hasGit) {
      return {
        finished: true,
        committed: false,
        commitSha: null,
        pushed: false,
        message: values.commit ? 'no git repo' : 'finished without committing',
      };
    }

    const workspace = detected.workspacePath;
    const commitEdits = values.commit && (!recovered || !!detected.commitPreview?.paths.length);
    const reviewed = commitEdits ? detected.commitPreview : recovered;
    let commitSha: string | null = null;
    // A push can publish commits already on the branch. Leaving commit unticked
    // must keep the user's index and uncommitted session edits untouched.
    if (recovered && !commitEdits) {
      if (!(await matchSessionCommit(ctx, workspace, detected.branch, [recovered])))
        reopenChangedPreview();
      // An empty recovered form offered no Commit choice before worktree teardown.
      const preview = detected.commitPreview;
      if (usesTaskWorktree(ctx, workspace) && preview?.paths.length === 0) {
        const current = await recheckPreview(workspace, preview);
        if (current.tree !== preview.tree) reopenChangedPreview();
      }
      commitSha = recovered.commit;
    } else if (commitEdits) {
      const status = await gitRun(workspace, [
        '--no-optional-locks',
        'status',
        '--porcelain',
        '-z',
        '-uall',
      ]);
      if (status.code !== 0)
        throw new ToolOutputError(`git status failed: ${status.stderr || status.stdout}`);
      const orphans = await unregisteredGitlinks(
        workspace,
        status.stdout,
        [],
        detected.commitPreview?.paths,
        detected.commitPreview ?? undefined,
      );
      if (orphans.length) throw new Error(unregisteredGitlinksMessage(orphans));
      const preview = detected.commitPreview;
      if (!preview?.ref) {
        throw new ReopenStepFormError(
          'The edits need a fresh commit preview. Review the refreshed preview before finishing.',
          { notice: true },
        );
      }
      const current = await recheckPreview(workspace, preview);
      if (current.head !== preview.head && current.ref === preview.ref) {
        if (await gitPreviewWasCommitted(workspace, preview, current.head)) {
          commitSha = current.head;
        } else if (detected.branch) {
          const beforePutBack = await commitBeforeProjectionPutBack(
            ctx,
            detected.branch,
            current.head,
          );
          if (beforePutBack && (await gitPreviewWasCommitted(workspace, preview, beforePutBack)))
            commitSha = beforePutBack;
        }
      }
      if (
        (current.head !== preview.head && !commitSha) ||
        current.ref !== preview.ref ||
        current.tree !== preview.tree
      ) {
        reopenChangedPreview();
      }
      if (commitSha) {
        const recorded = (await recentSessionCommits(ctx)).find(
          (event) => event.commit === commitSha && event.ref === current.ref,
        );
        if (!recorded?.indexRefreshed) {
          await refreshGitPreviewIndex(workspace, preview, current.head);
          await markIndexRefreshed(ctx, commitSha);
        }
      } else {
        const message = (values.commitMessage ?? '').trim() || 'chore: run-app session edits';
        const userEnv = await resolveGitEnv(ctx.db, { userId: ctx.userId, taskId: ctx.taskId });
        const commitEnv = Object.keys(userEnv).length > 0 ? userEnv : FALLBACK_GIT_IDENTITY;
        await commitGitPreview(workspace, preview, message, commitEnv, async (commit) => {
          await ctx.db.insert(schema.taskEvents).values({
            taskId: ctx.taskId,
            taskStepId: ctx.taskStepId,
            eventType: SESSION_COMMIT_EVENT,
            payload: { ...preview, commit },
          });
          commitSha = commit;
        });
        if (commitSha) await markIndexRefreshed(ctx, commitSha);
      }
    }
    const committed = commitSha !== null;
    const commitNote = committed
      ? 'committed'
      : values.commit
        ? 'nothing to commit'
        : 'finished without committing';
    const pushTo =
      values.push && detected.hasOrigin ? await recordedBranch(workspace, detected.branch) : null;
    if (values.push && detected.hasOrigin && !pushTo) {
      await warnStep(ctx, [
        `The push you asked for was not made: ${detected.branchError ? literal(detected.branchError) : "the checkout's current branch was not read."}`,
      ]);
    }
    // With a push asked for, a Retry after a failed put-back finds its commit made and still pushes.
    if (!committed && !pushTo) {
      return {
        finished: true,
        committed: false,
        commitSha: null,
        pushed: false,
        message: commitNote,
      };
    }

    // Optional best-effort push: existing commits are safe on the branch, so a
    // push failure must never block teardown. Uses the repo's bound credential.
    let pushed = false;
    let pushNote = '';
    if (pushTo && !detected.originUrl) {
      // A session parked before destination previews has no approved address.
      const message = `The push was skipped because this session predates the destination check. ${PUSH_BY_HAND}`;
      pushNote = ` (${message})`;
      await warnStep(ctx, [message]);
    } else if (pushTo) {
      // Not best effort: a put-back that fails fails the step, and its Retry finishes it.
      if (detected.baseBranch) {
        const target = await recordedBranch(workspace, detected.baseBranch);
        if (reviewed) await assertGitPreviewBranch(workspace, reviewed, committed);
        await warnStep(
          ctx,
          await putBackProjections({ ctx, worktree: workspace, branch: pushTo, target }),
        );
      }
      try {
        const task = await ctx.db.query.tasks.findFirst({
          where: eq(schema.tasks.id, ctx.taskId),
          columns: { repositoryId: true },
        });
        const repo = task?.repositoryId
          ? await ctx.db.query.repositories.findFirst({
              where: eq(schema.repositories.id, task.repositoryId),
              columns: { credentialsSecretId: true, remoteUrl: true },
            })
          : null;
        if (reviewed && !(await gitPreviewBranchMatches(workspace, reviewed, committed))) {
          // The session finishes here, so there is no Retry and any put-back has already run.
          const landed = !committed ? '' : `The reviewed commit landed on ${reviewed.ref}. `;
          const checked = detected.baseBranch ? ' after projection put-back' : '';
          pushNote = ` (${landed}The checked-out branch changed. The push was skipped${checked}.)`;
          ctx.logger.warn({ taskId: ctx.taskId }, 'run-app-ready: branch changed before push');
        } else {
          await pushBranch({
            approvedOrigin: await approvedOrigin(detected),
            cwd: workspace,
            branch: pushTo,
            setUpstream: true,
            credentialId: repo?.credentialsSecretId ?? undefined,
            remoteUrl: repo?.remoteUrl,
            db: ctx.db,
            userId: ctx.userId,
          });
          pushed = true;
        }
      } catch (err) {
        if (err instanceof PushMismatchError) {
          const message = `The push was skipped. ${RUN_APP_MISMATCH} ${PUSH_BY_HAND}`;
          pushNote = ` (${message})`;
          await warnStep(ctx, [message]);
        } else {
          pushNote = ` (push failed: ${safeErrorMessage(err)})`;
        }
        ctx.logger.warn(
          { ...safeErrorDetails(err), taskId: ctx.taskId },
          'run-app-ready: push failed',
        );
      }
    }

    ctx.logger.info({ committed, commitSha, pushed }, 'run-app session finished');
    return {
      finished: true,
      committed,
      commitSha,
      pushed,
      message: `${commitNote}${pushed ? ' and pushed' : ''}${pushNote}`,
    };
  },
};

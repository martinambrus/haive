import { withScanGitWorkspace, ScanGitRefusalError } from '../repo/scan-git-workspace.js';
import { listSourceRefs, resolveSourceTip, isAncestor } from '../repo/scan-git-ancestry.js';
import { SCAN_FETCH_TIMEOUT_MS, type ScanFetchOptions } from '../repo/scan-git-fetch.js';
import type { ScanGitRead } from '@haive/shared/step';
import { loadModuleRoleOutput } from './module-role-read.js';
import path from 'node:path';
import { parseCommittedSnapshotRef } from '@haive/shared';
import type { FileHandle } from 'node:fs/promises';
import { eq } from 'drizzle-orm';
import { safeErrorMessage, scrubErrorPaths } from '@haive/shared/logger';
import { schema } from '@haive/database';
import {
  isResourceLimitError,
  lstatNoFollow,
  openDirNoFollow,
  relUnder,
} from '@haive/shared/fs-safe';
import { type StepContext, type StepHostServices } from '@haive/shared/step';
import { loadPreviousStepOutput } from './steps/onboarding/_helpers.js';
import {
  collectImplementationFiles,
  collectSnapshotRootChanges,
  snapshotRootChanges,
} from './steps/workflow/_impl-changes.js';
import { loadTaskWorktreeDecision, decidedWorktreePath } from '../repo/task-worktree.js';
import { checkHostCancellation, hostCall } from './host-call.js';
import { assertPassOwnsStep } from './step-ownership.js';
import { stepRegistry, type StepRegistry } from './registry.js';
import { pinnedFixTarget, resolvePinnedFixConsumer } from './fix-consumer.js';
import { loadFixLoopRead } from './steps/workflow/_fix-loop.js';
import { readReviewDiff } from './review-diff.js';
import { loadUnactedInsights, validateInsightLimit } from './steps/workflow/_insight-loader.js';
import { gitGaveNoAnswer, gitRun } from '../repo/git-exec.js';
import { STORED_OBJECTS_GIT_ENV } from '../repo/stored-objects.js';
import {
  issueTaskCommittedSnapshot,
  readTaskSnapshotFile,
  SNAPSHOT_LIMITS,
} from '../repo/committed-snapshot.js';

export class StepHostBindingError extends Error {
  constructor(reason: string) {
    super(reason);
    this.name = 'StepHostBindingError';
  }
}

export function createStepHostServices(
  context: StepContext,
  registry: Pick<StepRegistry, 'get'> = stepRegistry,
): StepHostServices {
  // Capture identity: mutating a consumer's context cannot retarget these capabilities.
  const ctx = { ...context };
  let boundWorktree: string | undefined;
  async function verifyIdentity() {
    checkHostCancellation(ctx);
    if (!Number.isSafeInteger(ctx.round) || ctx.round < 0)
      throw new StepHostBindingError('Invalid context round.');
    const [task, step] = await Promise.all([
      ctx.db.query.tasks.findFirst({ where: eq(schema.tasks.id, ctx.taskId) }),
      ctx.db.query.taskSteps.findFirst({ where: eq(schema.taskSteps.id, ctx.taskStepId) }),
    ]);
    checkHostCancellation(ctx);
    if (!task || task.userId !== ctx.userId)
      throw new StepHostBindingError('Task ownership does not match the context.');
    if (
      !step ||
      step.taskId !== ctx.taskId ||
      step.round !== ctx.round ||
      task.currentRound < ctx.round
    )
      throw new StepHostBindingError('Task step or round does not match the context.');
    return { task, step };
  }
  async function scanRead<T>(
    use: (
      workspace: import('../repo/scan-git-workspace.js').ScanGitWorkspace,
      source: Omit<ScanFetchOptions, 'refs'>,
    ) => Promise<T>,
  ): Promise<ScanGitRead<T>> {
    return hostCall(ctx, async () => {
      const { task } = await verifyIdentity();
      if (!task.repositoryId)
        throw new StepHostBindingError('The task has no repository for scan git.');
      const repo = await ctx.db.query.repositories.findFirst({
        where: eq(schema.repositories.id, task.repositoryId),
      });
      checkHostCancellation(ctx);
      if (!repo || repo.userId !== ctx.userId)
        throw new StepHostBindingError('Scan repository ownership does not match.');
      const repositoryRoot =
        repo.storagePath ??
        repo.localPath ??
        path.join(
          process.env.REPO_STORAGE_ROOT ?? '/var/lib/haive/repos',
          ctx.userId,
          task.repositoryId,
        );
      // One deadline for the entire call, including waiting for the task scratch section.
      const clock = new AbortController();
      const timer = setTimeout(() => clock.abort(), SCAN_FETCH_TIMEOUT_MS);
      timer.unref();
      const deadline = clock.signal;
      const signal = AbortSignal.any([ctx.signal, deadline]);
      let expire: () => void = () => {};
      const expired = new Promise<never>((_, reject) => {
        expire = () => reject(new ScanGitRefusalError('Scan git read timed out'));
        deadline.addEventListener('abort', expire, { once: true });
      });
      try {
        const value = await Promise.race([
          expired,
          withScanGitWorkspace(
            { userId: ctx.userId, taskId: ctx.taskId, repositoryRoot },
            (workspace) => {
              if (deadline.aborted) throw new ScanGitRefusalError('Scan git read timed out');
              return use(workspace, {
                source: repo.source,
                localPath: repo.localPath,
                remoteUrl: repo.remoteUrl,
                credentialsId: repo.credentialsSecretId,
                repositoryRoot,
                owner: { db: ctx.db, userId: ctx.userId },
                signal,
              });
            },
          ),
        ]);
        return { ok: true, value };
      } catch (error) {
        checkHostCancellation(ctx);
        return {
          ok: false,
          reason: deadline.aborted
            ? 'Scan git read timed out'
            : error instanceof ScanGitRefusalError
              ? error.message
              : 'Scan git read could not complete',
        };
      } finally {
        clearTimeout(timer);
        deadline.removeEventListener('abort', expire);
      }
    });
  }
  async function bind(requestedPath?: string): Promise<{ resolved: string; held?: FileHandle }> {
    const { task } = await verifyIdentity();
    const decision = await loadTaskWorktreeDecision(ctx.db, {
      taskId: ctx.taskId,
      columnBranch: task.worktreeBranch,
      columnPath: task.worktreePath,
    });
    checkHostCancellation(ctx);
    const worktree = decidedWorktreePath(decision, ctx.repoPath) ?? ctx.repoPath;
    const resolved = path.resolve(worktree);
    if (boundWorktree !== undefined && boundWorktree !== resolved)
      throw new StepHostBindingError('The context worktree changed after binding.');
    boundWorktree = resolved;
    if (requestedPath !== undefined && requestedPath !== resolved)
      throw new StepHostBindingError('worktreePath does not match the context worktree.');
    let rel: string;
    try {
      rel = relUnder(ctx.repoPath, resolved);
    } catch {
      throw new StepHostBindingError('Context worktree is outside its repository.');
    }
    let held: FileHandle | undefined;
    try {
      if (rel) {
        held = await openDirNoFollow(ctx.repoPath, rel);
      } else if ((await lstatNoFollow(ctx.repoPath, '', { strict: true }))?.kind !== 'directory') {
        throw new StepHostBindingError('Context repository directory is unavailable.');
      }
    } catch (error) {
      if (isResourceLimitError(error)) throw error;
      throw new StepHostBindingError('Context worktree directory is unavailable or refused.');
    }
    try {
      checkHostCancellation(ctx);
      return { resolved, held };
    } catch (error) {
      await held?.close();
      throw error;
    }
  }
  async function readHead(resolved: string, held?: FileHandle): Promise<string> {
    const result = await gitRun(
      held ? `/proc/self/fd/${held.fd}` : resolved,
      ['rev-parse', '--verify', '--quiet', 'HEAD^{commit}'],
      // A tree whose .git is gone must not resolve to the repository around it.
      { ...STORED_OBJECTS_GIT_ENV, GIT_CEILING_DIRECTORIES: path.dirname(resolved) },
      { signal: ctx.signal },
    );
    if (gitGaveNoAnswer(result))
      throw new Error(`Reading HEAD failed: git gave no answer (code ${result.code}).`);
    if (result.code === 1) throw new StepHostBindingError('The task tree has no committed HEAD.');
    if (result.code !== 0)
      throw new Error(`Reading HEAD failed: git exited with code ${result.code}.`);
    return result.stdout.trim();
  }
  return {
    listSourceRefs() {
      return scanRead((w, source) => listSourceRefs(w, source));
    },
    resolveSourceTip(branch) {
      const name = branch;
      return scanRead((w, source) => resolveSourceTip(w, source, name));
    },
    isAncestor(ancestor, descendant, refs) {
      const captured = refs.map((r) => ({ kind: r.kind, name: r.name }));
      return scanRead((w, source) =>
        isAncestor(w, { ...source, refs: captured }, ancestor, descendant),
      );
    },
    loadFixLoopDiagnosis() {
      return hostCall(ctx, async () => {
        const { task, step } = await verifyIdentity();
        const target = pinnedFixTarget(task.executionContract);
        if (
          !target ||
          target.stepId !== step.stepId ||
          !resolvePinnedFixConsumer(target, registry).ok
        )
          throw new StepHostBindingError('Step is not the pinned fix consumer of this task.');
        return loadFixLoopRead(ctx);
      });
    },
    async assertStepOwnership(tx) {
      // Not hostCall: an abort must not abandon a query running on the module's transaction.
      checkHostCancellation(ctx);
      // The runner moves the generation mid-pass (the claim, a reopened form's new attempt), so it
      // is read live; the rest of the pass's identity stays as captured. A consumer that cleared it
      // gets the captured one back rather than no generation fence.
      await assertPassOwnsStep(tx, {
        ...ctx,
        rerunGeneration: context.rerunGeneration ?? ctx.rerunGeneration,
      });
      checkHostCancellation(ctx);
    },
    loadRoleOutput(input) {
      return hostCall(ctx, async () => {
        await verifyIdentity();
        return loadModuleRoleOutput(ctx, input);
      });
    },
    loadUnactedInsights(options) {
      // Capture only supported options before awaiting; callers cannot retarget this capability.
      const captured = { limit: options?.limit, includePicked: options?.includePicked };
      validateInsightLimit(captured.limit);
      return hostCall(ctx, async () => {
        await verifyIdentity();
        return loadUnactedInsights(ctx.db, ctx.taskId, captured);
      });
    },
    loadPreviousStepOutput(stepId) {
      return hostCall(ctx, async () => {
        await verifyIdentity();
        const previous = await loadPreviousStepOutput(ctx.db, ctx.taskId, stepId, ctx.round);
        return previous === null
          ? null
          : {
              detect: previous.detect,
              output: previous.output,
              iterations: previous.iterations,
            };
      });
    },
    collectImplementationFiles(worktreePath) {
      return hostCall(ctx, async () => {
        const { resolved, held } = await bind(worktreePath);
        try {
          const scope = await collectImplementationFiles(ctx, resolved, {
            maxRound: ctx.round,
            signal: ctx.signal,
            propagateResourceErrors: true,
            gitCwd: held ? `/proc/self/fd/${held.fd}` : resolved,
          });
          return {
            ...scope,
            scanError: scope.scanError
              ? scrubErrorPaths(safeErrorMessage(scope.scanError))
              : scope.scanError,
          };
        } finally {
          await held?.close();
        }
      });
    },
    readReviewDiff(options) {
      return hostCall(ctx, async () => {
        const { resolved, held } = await bind(options.worktreePath);
        try {
          return await readReviewDiff(ctx, resolved, options, {
            gitCwd: held ? `/proc/self/fd/${held.fd}` : resolved,
          });
        } finally {
          await held?.close();
        }
      });
    },
    issueHeadSnapshot() {
      return hostCall(ctx, async () => {
        const { task } = await verifyIdentity();
        if (!task.repositoryId)
          throw new StepHostBindingError('The task has no repository to snapshot.');
        const { resolved, held } = await bind();
        try {
          let scan!: Awaited<ReturnType<typeof collectSnapshotRootChanges>>;
          const { ref, data } = await issueTaskCommittedSnapshot(ctx.db, ctx.taskId, async () => {
            const head = await readHead(resolved, held);
            scan = await collectSnapshotRootChanges(
              resolved,
              ctx.signal,
              held ? `/proc/self/fd/${held.fd}` : resolved,
              { ...STORED_OBJECTS_GIT_ENV, GIT_CEILING_DIRECTORIES: path.dirname(resolved) },
            );
            checkHostCancellation(ctx);
            return head;
          });
          const tracked = data.entries.map((e) => e.path);
          const changed = snapshotRootChanges(scan, new Set(tracked));
          return {
            ref,
            tracked,
            omissions: data.omissions,
            changed: {
              ...changed,
              scanError: changed.scanError
                ? scrubErrorPaths(safeErrorMessage(changed.scanError))
                : changed.scanError,
            },
          };
        } finally {
          await held?.close();
        }
      });
    },
    readSnapshotFile(input) {
      // Capture before awaiting; callers cannot retarget the read.
      const captured = {
        ref: parseCommittedSnapshotRef(input?.ref),
        path: input?.path,
        maxBytes: input?.maxBytes,
      };
      if (
        !Number.isSafeInteger(captured.maxBytes) ||
        captured.maxBytes <= 0 ||
        captured.maxBytes > SNAPSHOT_LIMITS.maxReadBytes
      )
        throw new RangeError(
          `maxBytes must be a positive integer of at most ${SNAPSHOT_LIMITS.maxReadBytes}.`,
        );
      return hostCall(ctx, async () => {
        await verifyIdentity();
        return readTaskSnapshotFile(ctx.db, ctx.taskId, captured);
      });
    },
  };
}

/**
 * The two predicates the onboarding-artifact reset trusts, exercised against a real database.
 *
 * `loadProvenanceSteps` decides which runs' records may be read as evidence of what Haive wrote,
 * and everything downstream — what is removed, what is quarantined, what is left — rests on its
 * answer. Both predicates are SQL, so the unit suite (which runs against no database) cannot
 * reach either:
 *
 *   - `status = 'done'`, because 07 persists its detect payload BEFORE the form is shown, so a
 *     run cancelled or failed while parked there names directories nothing was written to;
 *   - `tasks.created_at > onboarding_reset_at`, because a reset supersedes artifact rows but
 *     CANNOT touch `task_steps`, so a pre-reset run's record still names paths the reset deleted.
 *
 * It then runs the reset itself over a temporary tree, from a real record of the legacy RTK.md
 * files 07 wrote, through the same provenance chain the route uses.
 *
 * Safe against a populated install: it creates ONE throwaway user with its own repository and
 * asserts only about that repository, then deletes the user in a `finally` — the cascade takes
 * its repository, tasks and steps with it. Nothing else in the database is read or written.
 */
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { and, eq, isNull } from 'drizzle-orm';
import { schema } from '@haive/database';
import {
  LEGACY_RTK_MD_BODY,
  LEGACY_RTK_MD_PATHS,
  SKILL_WRITES_EVENT,
  logger,
  sha256Hex,
} from '@haive/shared';
import { initDatabase, getDb } from '../src/db.js';
import { loadOnboardingTaskFacts, resolveOnboardingVerdict } from '../src/lib/onboarding-state.js';
import { KB_DIR } from '@haive/shared/knowledge-paths';
import {
  collectWrittenCliContent,
  loadLiveRootWriters,
  loadProvenanceSteps,
  loadSkillWriteRows,
  resetOnboardingArtifacts,
  resolveMergedTasks,
  supersedeResetArtifacts,
} from '../src/routes/repos.js';

const log = logger.child({ module: 'onboarding-reset-provenance-smoke' });

if (!process.env.DATABASE_URL) {
  console.error('[smoke] missing env DATABASE_URL');
  process.exit(2);
}

const RESET_AT = new Date('2026-01-10T00:00:00Z');
const BEFORE_RESET = new Date('2026-01-01T00:00:00Z');
const AFTER_RESET = new Date('2026-01-20T00:00:00Z');

let failures = 0;
function check(name: string, ok: boolean, detail?: unknown): void {
  if (ok) {
    log.info({ check: name }, 'ok');
    return;
  }
  failures += 1;
  log.error({ check: name, detail }, 'FAILED');
}

async function main(): Promise<void> {
  initDatabase(process.env.DATABASE_URL!);
  const db = getDb();

  const userId = randomUUID();
  const repoId = randomUUID();
  const otherRepoId = randomUUID();
  const rtkRepoId = randomUUID();
  const now = new Date();
  const rtkRoot = await mkdtemp(join(tmpdir(), 'reset-provenance-rtk-'));

  try {
    await db.insert(schema.users).values({
      id: userId,
      emailEncrypted: 'reset-provenance-smoke',
      emailBlindIndex: `reset-provenance-smoke-${randomBytes(6).toString('hex')}`,
      passwordHash: 'smoke-not-real',
      role: 'user',
      status: 'active',
      tokenVersion: 0,
      createdAt: now,
      updatedAt: now,
    });
    for (const id of [repoId, otherRepoId, rtkRepoId]) {
      await db.insert(schema.repositories).values({
        id,
        userId,
        name: `reset-provenance-smoke-${id.slice(0, 8)}`,
        source: 'blank',
        createdAt: now,
        updatedAt: now,
      });
    }

    /** One task with one step, at a chosen start time. Returns nothing — the step id and status
     *  are what the assertions key on. */
    const seed = async (opts: {
      repositoryId: string;
      startedAt: Date;
      stepId: string;
      status: 'done' | 'waiting_form' | 'failed';
      marker: string;
      /** 09_5b emits `{ repaired, ... }` rather than `wroteFiles`; the marker rides whichever
       *  field that step really uses, so no row here teaches a shape the code never sees. */
      shape?: 'wrote' | 'skill-repair';
      /** The merge phase's durable record, for a `12-worktree-cleanup` row. */
      mergeResolveState?: unknown;
      /** When the step finished, if later than the task's start — a retry. */
      endedAt?: Date;
    }): Promise<void> => {
      const taskId = randomUUID();
      await db.insert(schema.tasks).values({
        id: taskId,
        userId,
        repositoryId: opts.repositoryId,
        type: 'onboarding',
        title: `smoke ${opts.marker}`,
        // Terminal, so these runs do not themselves count as LIVE — the live-task check below
        // must see only the task it plants.
        status: 'completed',
        createdAt: opts.startedAt,
        updatedAt: opts.startedAt,
      });
      await db.insert(schema.taskSteps).values({
        id: randomUUID(),
        taskId,
        stepId: opts.stepId,
        stepIndex: 7,
        title: opts.marker,
        status: opts.status,
        ...(opts.mergeResolveState === undefined
          ? {}
          : { mergeResolveState: opts.mergeResolveState as never }),
        output:
          opts.shape === 'skill-repair'
            ? { repaired: [opts.marker], stillFailing: [], attempted: 1 }
            : { wroteFiles: [opts.marker] },
        createdAt: opts.startedAt,
        updatedAt: opts.startedAt,
        // When the step actually WROTE — the clock the epoch filters on. Defaults to the task's
        // own start, so a RETRY is modelled by handing a later one.
        endedAt: opts.endedAt ?? opts.startedAt,
      });
    };

    await seed({
      repositoryId: repoId,
      startedAt: BEFORE_RESET,
      stepId: '07-generate-files',
      status: 'done',
      marker: 'pre-reset-done',
    });
    await seed({
      repositoryId: repoId,
      startedAt: AFTER_RESET,
      stepId: '07-generate-files',
      status: 'done',
      marker: 'post-reset-done',
    });
    await seed({
      repositoryId: repoId,
      startedAt: AFTER_RESET,
      stepId: '07-generate-files',
      status: 'waiting_form',
      marker: 'post-reset-parked',
    });
    await seed({
      repositoryId: repoId,
      startedAt: AFTER_RESET,
      stepId: '09_5b-skill-repair',
      status: 'done',
      marker: 'post-reset-skill-repair',
      shape: 'skill-repair',
    });
    // 11d writes in a task WORKTREE. Its row IS loaded — the merge verdict decides whether it
    // counts — so the query returns it and `collectWrittenCliContent` gates on `12`.
    await seed({
      repositoryId: repoId,
      startedAt: AFTER_RESET,
      stepId: '11d-skill-sync',
      status: 'done',
      marker: 'post-reset-worktree-skill-sync',
    });
    await seed({
      repositoryId: repoId,
      startedAt: AFTER_RESET,
      stepId: '08-knowledge-acquisition',
      status: 'done',
      marker: 'post-reset-other-step',
    });
    await seed({
      repositoryId: otherRepoId,
      startedAt: AFTER_RESET,
      stepId: '07-generate-files',
      status: 'done',
      marker: 'other-repo-done',
    });

    const markersOf = (rows: Array<{ output: unknown }>): string[] =>
      rows
        .flatMap((row) => {
          const out = row.output as { wroteFiles?: string[]; repaired?: string[] } | null;
          return [...(out?.wroteFiles ?? []), ...(out?.repaired ?? [])];
        })
        .sort();

    // NULL epoch: every repo that has never been reset, which must read exactly as it did before
    // the column existed.
    const unscoped = markersOf(await loadProvenanceSteps(db, repoId, null));
    check(
      'a parked run is never read — its detect payload predates the form',
      !unscoped.includes('post-reset-parked'),
      unscoped,
    );
    check(
      'a step outside the provenance set is never read',
      !unscoped.includes('post-reset-other-step'),
      unscoped,
    );
    check('another repository never leaks in', !unscoped.includes('other-repo-done'), unscoped);
    check(
      'a worktree-scoped skill sync is loaded, for the merge verdict to rule on',
      unscoped.includes('post-reset-worktree-skill-sync'),
      unscoped,
    );
    check(
      'a null epoch reads every run of this repo',
      unscoped.join(',') ===
        [
          'post-reset-done',
          'post-reset-skill-repair',
          'post-reset-worktree-skill-sync',
          'pre-reset-done',
        ].join(','),
      unscoped,
    );

    // With the stamp set, the pre-reset run is the one whose record names paths the reset already
    // deleted — reading it is what would claim a file the user recreated by hand.
    const scoped = markersOf(await loadProvenanceSteps(db, repoId, RESET_AT));
    check(
      'a run that started before the reset is dropped',
      !scoped.includes('pre-reset-done'),
      scoped,
    );
    check(
      'runs after the reset are kept, skill repair included',
      scoped.join(',') ===
        ['post-reset-done', 'post-reset-skill-repair', 'post-reset-worktree-skill-sync'].join(','),
      scoped,
    );

    // The stamp the route actually writes must be readable back as a Date, or the scoping above
    // never engages in production however well it behaves here.
    await db
      .update(schema.repositories)
      .set({ onboardedAt: null, onboardingResetAt: RESET_AT, updatedAt: new Date() })
      .where(eq(schema.repositories.id, repoId));
    const row = await db.query.repositories.findFirst({
      where: eq(schema.repositories.id, repoId),
      columns: { onboardingResetAt: true, onboardedAt: true },
    });
    // A step RETRIED after the reset wrote after it, however old its task is. Keying on
    // `tasks.created_at` excluded this for good while the files sat on disk.
    await seed({
      repositoryId: repoId,
      startedAt: BEFORE_RESET,
      endedAt: AFTER_RESET,
      stepId: '07-generate-files',
      status: 'done',
      marker: 'pre-reset-task-retried-after',
    });
    const retried = markersOf(await loadProvenanceSteps(db, repoId, RESET_AT));
    check(
      'a step retried after the reset is read, however old its task is',
      retried.includes('pre-reset-task-retried-after'),
      retried,
    );

    // A skill-write record is read by its own clock and repository, whatever became of its step.
    const record = async (repositoryId: string, id: string, at: Date): Promise<void> => {
      const taskId = randomUUID();
      await db.insert(schema.tasks).values({
        id: taskId,
        userId,
        repositoryId,
        type: 'onboarding',
        title: `smoke record ${id}`,
        status: 'cancelled',
        createdAt: BEFORE_RESET,
        updatedAt: BEFORE_RESET,
      });
      await db.insert(schema.taskEvents).values({
        taskId,
        eventType: SKILL_WRITES_EVENT,
        payload: { dirs: ['.claude/skills'], id, slugs: [], description: id, skillHash: 'hash' },
        createdAt: at,
      });
    };
    await record(repoId, 'before-reset', BEFORE_RESET);
    await record(repoId, 'after-reset', AFTER_RESET);
    await record(otherRepoId, 'other-repo', AFTER_RESET);
    const recordIds = async (epoch: Date | null): Promise<string[]> =>
      (await loadSkillWriteRows(db, repoId, epoch)).map((row) => (row.output as { id: string }).id);
    check(
      'every skill-write record of the repository is read, oldest first, before any reset',
      (await recordIds(null)).join() === 'before-reset,after-reset',
      await recordIds(null),
    );
    check(
      'a record written before the reset claims nothing after it',
      (await recordIds(RESET_AT)).join() === 'after-reset',
      await recordIds(RESET_AT),
    );
    const fromRecord = collectWrittenCliContent(await loadSkillWriteRows(db, repoId, RESET_AT), []);
    check(
      'a record read from the database claims the skill by its hash',
      fromRecord.entries.get('.claude/skills/after-reset/SKILL.md') === 'hash',
      [...fromRecord.entries],
    );

    // `12-worktree-cleanup` throws when `removeWorktreeDir` fails AFTER the merge is committed,
    // so the step is FAILED while the merge is real. The row must still be loaded, or the merge
    // verdict is lost and the sync's changes are never credited. This predicate is SQL, so the
    // unit suite cannot reach it — a mutation that drops `'failed'` fails nothing there.
    await seed({
      repositoryId: repoId,
      startedAt: AFTER_RESET,
      stepId: '12-worktree-cleanup',
      status: 'failed',
      marker: 'post-reset-failed-cleanup',
      mergeResolveState: { merged: true },
    });
    const withCleanup = await loadProvenanceSteps(db, repoId, RESET_AT);
    check(
      'a cleanup step that failed after a durable merge is still loaded',
      withCleanup.some(
        (r) =>
          r.stepId === '12-worktree-cleanup' &&
          (r.mergeResolveState as { merged?: unknown } | null)?.merged === true,
      ),
      withCleanup.map((r) => r.stepId),
    );

    // Cancellation before reachDone leaves merged:false; the task journal survives a step reset.
    const cancelledMergeId = randomUUID();
    await db.insert(schema.tasks).values({
      id: cancelledMergeId,
      userId,
      repositoryId: repoId,
      type: 'workflow',
      title: 'cancel-left merge',
      status: 'cancelled',
    });
    await db.insert(schema.taskSteps).values({
      taskId: cancelledMergeId,
      stepId: '11d-skill-sync',
      stepIndex: 11,
      title: 'sync',
      status: 'done',
      endedAt: BEFORE_RESET,
    });
    await db.insert(schema.taskSteps).values({
      taskId: cancelledMergeId,
      stepId: '12-worktree-cleanup',
      stepIndex: 12,
      title: 'cleanup',
      status: 'pending',
      mergeResolveState: null,
    });
    await db.insert(schema.taskEvents).values({
      taskId: cancelledMergeId,
      eventType: 'merge.landed',
      payload: {
        baseShaBefore: 'a'.repeat(40),
        baseShaAfter: 'b'.repeat(40),
        landedOn: 'main',
        landedAt: AFTER_RESET.toISOString(),
        repoPath: '/repo',
        dir: '/repo',
      },
    });
    const cancelledSteps = await loadProvenanceSteps(db, repoId, RESET_AT);
    check(
      'a durable cancel-left merge counts with no cleanup state and a pre-reset sync',
      resolveMergedTasks(cancelledSteps, RESET_AT).get(cancelledMergeId)?.getTime() ===
        AFTER_RESET.getTime(),
      cancelledSteps.filter((r) => r.taskId === cancelledMergeId),
    );
    check(
      'a cancel-left merge before the reset is excluded',
      !resolveMergedTasks(cancelledSteps, new Date(AFTER_RESET.getTime() + 1)).has(
        cancelledMergeId,
      ),
      null,
    );
    await db.delete(schema.tasks).where(eq(schema.tasks.id, cancelledMergeId));

    // The branch comes from the worker's durable observation, never repositories.branch.
    for (const scenario of [
      { kind: 'event', checkout: 'main', landing: 'feature-x', count: false },
      { kind: 'event', checkout: 'main', landing: 'main', count: true },
      { kind: 'event', checkout: null, landing: 'feature-x', count: true },
      { kind: 'legacy', checkout: 'main', landing: 'feature-x', count: false },
      { kind: 'legacy', checkout: 'main', landing: 'main', count: true },
      { kind: 'legacy', checkout: null, landing: 'feature-x', count: true },
      { kind: 'legacy', checkout: 'main', landing: null, count: true },
    ]) {
      const branchRepoId = randomUUID();
      const branchTaskId = randomUUID();
      const branchRoot = await mkdtemp(join(tmpdir(), 'reset-provenance-branch-'));
      const label = `${scenario.kind}: ${scenario.landing} -> ${scenario.checkout}`;
      try {
        await db.insert(schema.repositories).values({
          id: branchRepoId,
          userId,
          source: 'blank',
          name: label,
          branch: 'configured-is-not-checked-out',
          checkoutBranch: scenario.checkout,
        });
        await db.insert(schema.tasks).values({
          id: branchTaskId,
          userId,
          repositoryId: branchRepoId,
          type: 'workflow',
          title: label,
          status: 'completed',
        });
        await db.insert(schema.taskSteps).values([
          {
            taskId: branchTaskId,
            stepId: '11d-skill-sync',
            stepIndex: 11,
            title: 'sync',
            status: 'done',
            endedAt: BEFORE_RESET,
            detectOutput: { skillTargetDirs: ['.claude/skills'] },
            output: { generated: ['personal'], removed: [], skipped: [], indexRemovedDirs: [] },
          },
          {
            taskId: branchTaskId,
            stepId: '12-worktree-cleanup',
            stepIndex: 12,
            title: 'cleanup',
            status: 'done',
            endedAt: AFTER_RESET,
            mergeResolveState: {
              merged: true,
              mergedAt: AFTER_RESET.toISOString(),
              // A contrary event must not fall back to a matching state.
              ...(scenario.landing === null
                ? {}
                : {
                    baseBranch: scenario.kind === 'event' ? 'main' : scenario.landing,
                  }),
            } as never,
          },
        ]);
        if (scenario.kind === 'event') {
          await db.insert(schema.taskEvents).values({
            taskId: branchTaskId,
            eventType: 'merge.landed',
            payload: {
              baseShaBefore: 'a'.repeat(40),
              baseShaAfter: 'b'.repeat(40),
              landedOn: scenario.landing,
              landedAt: AFTER_RESET.toISOString(),
              repoPath: branchRoot,
              dir: branchRoot,
            },
          });
        }
        const observed = await db.query.repositories.findFirst({
          where: eq(schema.repositories.id, branchRepoId),
          columns: { checkoutBranch: true },
        });
        const branchSteps = await loadProvenanceSteps(db, branchRepoId, RESET_AT);
        const merged = resolveMergedTasks(branchSteps, RESET_AT, observed!.checkoutBranch);
        check(`branch provenance ${label}`, merged.has(branchTaskId) === scenario.count);
        const written = collectWrittenCliContent(branchSteps, [], merged);
        const skill = join(branchRoot, '.claude/skills/personal/SKILL.md');
        await mkdir(join(branchRoot, '.claude/skills/personal'), { recursive: true });
        await writeFile(skill, 'untouched personal skill');
        await resetOnboardingArtifacts(branchRoot, {
          writtenHashes: new Map(),
          haiveDirs: written.dirs,
          haiveEntries: written.entries,
        });
        const remaining = await readFile(skill, 'utf8').catch(() => null);
        check(
          `reset respects landing branch ${label}`,
          scenario.count ? remaining === null : remaining === 'untouched personal skill',
          remaining,
        );
      } finally {
        await rm(branchRoot, { recursive: true, force: true });
      }
    }

    // A live WORKFLOW merges its worktree at `12-worktree-cleanup`, landing 11d's skills in the
    // root — so a reset must refuse while one is running, or a merge completing mid-sweep leaves
    // that workflow without the artifacts it just merged. Another query the unit suite cannot
    // reach: dropping `workflow` from the type list fails nothing there.
    const workflowId = randomUUID();
    await db.insert(schema.tasks).values({
      id: workflowId,
      userId,
      repositoryId: repoId,
      type: 'workflow',
      title: 'smoke live workflow',
      status: 'running',
      createdAt: AFTER_RESET,
      updatedAt: AFTER_RESET,
    });
    check(
      'a live workflow blocks the reset, because it can merge into the root',
      (await loadLiveRootWriters(db, userId, repoId)).length === 1,
      null,
    );
    await db.delete(schema.tasks).where(eq(schema.tasks.id, workflowId));
    check(
      'with no root writer live, the reset may proceed',
      (await loadLiveRootWriters(db, userId, repoId)).length === 0,
      null,
    );

    // A reset must be REFUSED while an onboarding run is live: it writes into the tree the
    // reset deletes, and its later steps would carry a `created_at` older than the epoch.
    const liveTaskId = randomUUID();
    await db.insert(schema.tasks).values({
      id: liveTaskId,
      userId,
      repositoryId: repoId,
      type: 'onboarding',
      title: 'smoke live onboarding',
      status: 'waiting_user',
      createdAt: AFTER_RESET,
      updatedAt: AFTER_RESET,
    });
    const live = (await loadOnboardingTaskFacts(db, userId, [repoId])).get(repoId);
    check(
      'a parked onboarding run counts as live, so the reset is refused',
      live?.liveTaskId === liveTaskId,
      live,
    );
    await db.delete(schema.tasks).where(eq(schema.tasks.id, liveTaskId));
    const afterLive = (await loadOnboardingTaskFacts(db, userId, [repoId])).get(repoId);
    check(
      'completed runs alone leave nothing live, so the reset may proceed',
      afterLive?.liveTaskId === null && afterLive?.hasCompleted === true,
      afterLive,
    );

    // The first greenfield workflow can finish without a KB. Exercise the actual SQL reader:
    // failed/parked workflows and plan builds must not become completion evidence, and adding
    // a workflow must not set the onboarding-history fields used by the reset guards.
    const blankId = randomUUID();
    await db
      .insert(schema.repositories)
      .values({ id: blankId, userId, name: 'greenfield', source: 'blank' });
    for (const status of ['failed', 'cancelled', 'waiting_user'] as const) {
      await db.insert(schema.tasks).values({
        userId,
        repositoryId: blankId,
        type: 'workflow',
        title: `setup ${status}`,
        status,
        completedAt: AFTER_RESET,
      });
    }
    await db.insert(schema.tasks).values({
      userId,
      repositoryId: blankId,
      type: 'plan_build',
      title: 'greenfield plan',
      status: 'completed',
      completedAt: AFTER_RESET,
    });
    check(
      'unfinished workflows and plan builds supply no onboarding evidence',
      !(await loadOnboardingTaskFacts(db, userId, [blankId], [blankId])).has(blankId),
    );
    await db.insert(schema.tasks).values({
      userId,
      repositoryId: blankId,
      type: 'workflow',
      title: 'DDEV setup',
      executionPath: 'quick_bugfix',
      status: 'completed',
      completedAt: AFTER_RESET,
    });
    // Created later but completed earlier: SQL must choose by completion date, not row order.
    await db.insert(schema.tasks).values({
      userId,
      repositoryId: blankId,
      type: 'workflow',
      title: 'older completion',
      status: 'completed',
      completedAt: BEFORE_RESET,
      createdAt: new Date(),
    });
    const importedId = randomUUID();
    await db.insert(schema.repositories).values({
      id: importedId,
      userId,
      name: 'imported',
      source: 'git_https',
    });
    await db.insert(schema.tasks).values({
      userId,
      repositoryId: importedId,
      type: 'workflow',
      title: 'imported workflow',
      status: 'completed',
      completedAt: AFTER_RESET,
    });
    const completionFacts = await loadOnboardingTaskFacts(
      db,
      userId,
      [blankId, importedId],
      [blankId, importedId],
    );
    check(
      'the workflow aggregate excludes imported repositories even if requested',
      !completionFacts.has(importedId),
    );
    const blankFacts = completionFacts.get(blankId)!;
    check(
      'a setup-only completion is read without becoming an onboarding run',
      blankFacts.newestCompletedWorkflowAt?.getTime() === AFTER_RESET.getTime() &&
        !blankFacts.hasAny &&
        !blankFacts.hasCompleted &&
        blankFacts.liveTaskId === null,
      blankFacts,
    );
    check(
      'the next task is admitted without a KB, skills, agents or completion stamp',
      resolveOnboardingVerdict({
        source: 'blank',
        missing: [KB_DIR, '.claude/skills', '.claude/agents', '.claude/workflow-config.json'],
        onboardedAt: null,
        facts: blankFacts,
      }).onboarded,
    );
    await db.insert(schema.tasks).values({
      userId,
      repositoryId: blankId,
      type: 'onboarding',
      title: 'abandoned onboarding',
      status: 'cancelled',
    });
    const mixedFacts = (await loadOnboardingTaskFacts(db, userId, [blankId], [blankId])).get(
      blankId,
    )!;
    check(
      'mixed history cannot cover for abandoned onboarding',
      !resolveOnboardingVerdict({
        source: 'blank',
        missing: [],
        onboardedAt: null,
        facts: mixedFacts,
      }).onboarded,
    );

    check(
      'the reset stamp round-trips and clears the onboarded stamp',
      row?.onboardingResetAt?.getTime() === RESET_AT.getTime() && row?.onboardedAt === null,
      row,
    );

    // A partial reset must keep the evidence for what it could NOT remove. Superseding those rows
    // drops the `written_hash` that is the only proof Haive wrote the surviving file, and with the
    // epoch excluding the old step provenance no later reset can claim it — the file stays on disk
    // for good, and `writeIfAllowed` skips an existing file, so a re-onboarding never refreshes it.
    // The rows need a task to hang off; any terminal one on this repository will do.
    const supersedeTaskId = randomUUID();
    await db.insert(schema.tasks).values({
      id: supersedeTaskId,
      userId,
      repositoryId: repoId,
      type: 'onboarding',
      title: 'smoke supersede anchor',
      status: 'completed',
      createdAt: AFTER_RESET,
      updatedAt: AFTER_RESET,
    });
    const artifactRow = async (diskPath: string, hash: string): Promise<string> => {
      const inserted = await db
        .insert(schema.onboardingArtifacts)
        .values({
          userId,
          repositoryId: repoId,
          taskId: supersedeTaskId,
          diskPath,
          templateId: `agent.${diskPath}`,
          templateKind: 'agent',
          templateSchemaVersion: 1,
          templateContentHash: hash,
          writtenHash: hash,
          sourceStepId: '07-generate-files',
        })
        .returning({ id: schema.onboardingArtifacts.id });
      return inserted[0]!.id;
    };
    const goneId = await artifactRow('.claude/agents/removed.md', 'hash-gone');
    const keptId = await artifactRow('.claude/settings.json', 'hash-kept');

    await supersedeResetArtifacts(db, repoId, ['.claude/settings.json']);

    const liveNow = await db
      .select({ id: schema.onboardingArtifacts.id })
      .from(schema.onboardingArtifacts)
      .where(
        and(
          eq(schema.onboardingArtifacts.repositoryId, repoId),
          isNull(schema.onboardingArtifacts.supersededAt),
        ),
      );
    const liveIds = liveNow.map((r) => r.id);
    check('a row for a path the reset removed is retired', !liveIds.includes(goneId), liveIds);
    check('a row for a path it could not touch stays live', liveIds.includes(keptId), liveIds);

    // And with nothing kept, it must still retire everything — an empty list becoming `NOT IN ()`
    // would match no rows and supersede none, the exact inverse of the intent.
    await supersedeResetArtifacts(db, repoId, []);
    const afterBlanket = await db
      .select({ id: schema.onboardingArtifacts.id })
      .from(schema.onboardingArtifacts)
      .where(
        and(
          eq(schema.onboardingArtifacts.repositoryId, repoId),
          isNull(schema.onboardingArtifacts.supersededAt),
        ),
      );
    check(
      'an empty kept-list retires every remaining row',
      afterBlanket.length === 0,
      afterBlanket,
    );

    // A row written WHILE the walk ran belongs to the new epoch and must survive. Task creation
    // does not honour the root claim, so a fresh onboarding run can reach `12-post-onboarding`
    // during a long reset; retiring its rows would leave a just-onboarded tree with no
    // provenance at all. The reset therefore retires only the ids it saw before it started.
    const snapshotId = await artifactRow('.claude/agents/before.md', 'hash-before');
    const snapshot = [snapshotId];
    const duringWalkId = await artifactRow('.claude/agents/during.md', 'hash-during');

    await supersedeResetArtifacts(db, repoId, [], snapshot);

    const afterScoped = await db
      .select({ id: schema.onboardingArtifacts.id })
      .from(schema.onboardingArtifacts)
      .where(
        and(
          eq(schema.onboardingArtifacts.repositoryId, repoId),
          isNull(schema.onboardingArtifacts.supersededAt),
        ),
      );
    const scopedLive = afterScoped.map((r) => r.id);
    check(
      'a row that existed before the walk is retired',
      !scopedLive.includes(snapshotId),
      scopedLive,
    );
    check(
      'a row written during the walk is NOT retired',
      scopedLive.includes(duringWalkId),
      scopedLive,
    );

    // ---- the legacy RTK.md files 07 wrote, reset from the run's own record --------------------
    const rtkTaskId = randomUUID();
    await db.insert(schema.tasks).values({
      id: rtkTaskId,
      userId,
      repositoryId: rtkRepoId,
      type: 'onboarding',
      title: 'smoke legacy RTK.md',
      status: 'completed',
      createdAt: AFTER_RESET,
      updatedAt: AFTER_RESET,
    });
    await db.insert(schema.taskSteps).values({
      id: randomUUID(),
      taskId: rtkTaskId,
      stepId: '07-generate-files',
      stepIndex: 7,
      title: 'legacy RTK.md',
      status: 'done',
      output: { wroteFiles: [...LEGACY_RTK_MD_PATHS] },
      createdAt: AFTER_RESET,
      updatedAt: AFTER_RESET,
      endedAt: AFTER_RESET,
    });
    await mkdir(join(rtkRoot, '.gemini'), { recursive: true });
    await mkdir(join(rtkRoot, '.claude'), { recursive: true });
    await writeFile(join(rtkRoot, 'RTK.md'), LEGACY_RTK_MD_BODY, 'utf8');
    await writeFile(join(rtkRoot, '.gemini/RTK.md'), LEGACY_RTK_MD_BODY, 'utf8');
    const editedRtk = `${LEGACY_RTK_MD_BODY}\nOur own note.\n`;
    await writeFile(join(rtkRoot, '.claude/RTK.md'), editedRtk, 'utf8');

    const review = '.claude/onboarding-review.md';
    const reviewBody = '# Final review\n';
    const reviewPath = join(rtkRoot, review);
    await writeFile(reviewPath, reviewBody);
    await db.insert(schema.taskSteps).values({
      taskId: rtkTaskId,
      stepId: '11-final-review',
      stepIndex: 15,
      title: 'Final review',
      status: 'done',
      output: { reviewPath, reviewHash: sha256Hex(reviewBody) },
      endedAt: AFTER_RESET,
    });

    const rtkSteps = await loadProvenanceSteps(db, rtkRepoId, null);
    const rtkWritten = collectWrittenCliContent(rtkSteps, [], resolveMergedTasks(rtkSteps, null));
    const rtkReset = await resetOnboardingArtifacts(rtkRoot, {
      writtenHashes: new Map(),
      haiveDirs: rtkWritten.dirs,
      haiveEntries: rtkWritten.entries,
    });
    const present = async (rel: string) =>
      readFile(join(rtkRoot, rel), 'utf8').then(
        (text) => text,
        () => null,
      );
    check(
      'the provenance query loads the completed final review for reset',
      rtkReset.removed.includes(review) && (await present(review)) === null,
      rtkReset.removed,
    );
    check(
      'a legacy RTK.md still holding what 07 wrote is taken back',
      (await present('RTK.md')) === null && (await present('.gemini/RTK.md')) === null,
      rtkReset.removed,
    );
    check(
      'one edited since is kept and reported',
      (await present('.claude/RTK.md')) === editedRtk &&
        rtkReset.skipped.some(
          (s) => s.path === '.claude/RTK.md' && s.reason === 'edited since Haive wrote it',
        ),
      rtkReset.skipped,
    );
  } finally {
    // Cascade takes the repositories, tasks and steps with it.
    await db.delete(schema.users).where(eq(schema.users.id, userId));
    await rm(rtkRoot, { recursive: true, force: true });
  }

  if (failures > 0) {
    log.error({ failures }, 'smoke FAILED');
    process.exit(1);
  }
  log.info('smoke passed');
}

main().then(
  () => process.exit(0),
  (err) => {
    log.error({ err }, 'smoke crashed');
    process.exit(1);
  },
);

import { schema } from '@haive/database';
import { CONFIG_KEYS } from '@haive/shared';
import { updateFileNoFollow } from '@haive/shared/fs-safe';
import { ALL_REVIEW_DIMENSION_IDS } from '@haive/shared/review';
import { canonicalJson } from '@haive/module-benchmarks/pack-codec';
import { ensureGitExcludeEntry } from '../../repo/git-init.js';
import { condenseDocument } from '../../step-engine/steps/_doc-view.js';
import { loadHistoricalFixTargetStepId } from '../../step-engine/fix-consumer.js';
import { resolveTaskReviewDimensions } from '../../step-engine/review-dimension-context.js';
import {
  codeReviewStep,
  readReviewDagPlanMode,
  readReviewQaLevel,
  REFUTE_LENSES,
} from '../../step-engine/steps/workflow/08c-code-review.js';
import { readDagIssueFiles } from '../../step-engine/steps/workflow/_impl-changes.js';
import { loadTamperHistory } from '../../step-engine/steps/workflow/_check-tamper-store.js';
import {
  readFixTestStarts,
  readUnfinishedCaptureRefs,
} from '../../step-engine/steps/workflow/_fix-test-store.js';
import {
  readVerificationEvents,
  VERIFICATION_TREE_EVENT,
} from '../../step-engine/steps/workflow/_verification-stamps.js';
import { assertBenchmarkUnit } from '../capabilities.js';
import { withFrozenConfig } from '../frozen-config.js';
import { WORKSPACE_SENTINEL } from '../preparation-payload.js';
import { createSeedReader } from '../seed-reader.js';
import {
  deterministicId,
  jsonDetect,
  registerSpecStages,
  registerStepOutput,
  registerTaskMeta,
  SPEC_DRAFT_STEP,
  WORKTREE_SETUP_STEP,
} from './seed-common.js';
import { detectContext, type UnitDerivation } from './types.js';

/** The production defaults of the settings detect reads, with the step guidance gate closed so
 * it reads no database. A key outside this set fails the derivation. */
export const PEER_FROZEN_CONFIG: Record<string, string> = {
  [CONFIG_KEYS.SPEC_VIEW_MODE]: 'toc',
  [CONFIG_KEYS.STEP_GUIDANCE_ENABLED]: 'false',
  [CONFIG_KEYS.REVIEW_REFUTE_LENSES]: String(REFUTE_LENSES.length),
  [CONFIG_KEYS.REVIEW_REFUTE_ENABLED]: 'true',
};
const IMPLEMENT_STEP = '07-phase-2-implement';
const PEER_STEP = '08c-code-review';
/** Production keeps `.haive/` out of the index through `.git/info/exclude` and commits `.haive-data/`;
 * the restored checkout holds both as untracked overlay, so neither may read as a changed file. */
const OVERLAY_EXCLUDE = '.haive-data/';

async function excludeOverlay(anchor: string): Promise<void> {
  await ensureGitExcludeEntry(anchor);
  await updateFileNoFollow(
    anchor,
    '.git/info/exclude',
    (current) => {
      const content = current ?? '';
      if (content.split('\n').some((line) => line.trim() === OVERLAY_EXCLUDE)) return null;
      return `${content}${content && !content.endsWith('\n') ? '\n' : ''}${OVERLAY_EXCLUDE}\n`;
    },
    { create: true, createParents: true },
  );
}

export const derivePeer: UnitDerivation = async (input) => {
  const { seeds, repositoryAnchor: anchor, authored: all } = input;
  const authored = all.units[input.unitId];
  const { taskId, taskStepId } = seeds.identity;
  const initialCommit = all.repository.initial.commit;
  const approved = authored.spec.stage === 'approved';
  if (!approved && authored.summary !== '') throw new Error('Peer summary needs an approved spec');
  const draft = approved ? { spec: authored.spec.body ?? '', summary: authored.summary } : null;
  if (draft && condenseDocument(draft.spec).dropped)
    throw new Error('Peer spec section too long for the benchmark cohort (limit 8 body lines)');
  const setup = { baseBranch: initialCommit, sandboxWorktreePath: '/haive/workdir' };
  await excludeOverlay(anchor);

  const reader = await createSeedReader(seeds);
  const names = [
    await registerStepOutput(reader, taskId, WORKTREE_SETUP_STEP, {
      ...setup,
      worktreePath: anchor,
    }),
    ...(await registerSpecStages(reader, seeds, draft)),
    await registerStepOutput(reader, taskId, IMPLEMENT_STEP, null),
    await registerTaskMeta(reader, seeds),
  ];
  const { repositoryId } = seeds.task;
  const rest = [
    ['dag-plan', schema.taskDagPlans, [], () => readReviewDagPlanMode(reader.db, taskId)],
    [
      'qa-level',
      schema.tasks,
      [{ adversarialQaLevel: null }],
      () => readReviewQaLevel(reader.db, taskId),
    ],
    [
      'fix-target',
      schema.tasks,
      [seeds.task],
      () => loadHistoricalFixTargetStepId(reader.db, taskId),
    ],
    ['dag-issue-files', schema.taskDagIssues, [], () => readDagIssueFiles(reader.db, taskId)],
    [
      // An explicit full list resolves to the same selection as a null policy without the
      // second repository read a null would issue.
      'review-dimensions',
      schema.tasks,
      [{ repositoryId, reviewDimensions: [...ALL_REVIEW_DIMENSION_IDS] }],
      () => resolveTaskReviewDimensions(reader.db, taskId),
    ],
  ] as const;
  for (const [name, table, rows, query] of rest) {
    await reader.register(name, { table, rows }, query);
    names.push(name);
  }

  const detected = await withFrozenConfig(PEER_FROZEN_CONFIG, () =>
    codeReviewStep.detect!(detectContext(seeds, anchor, reader.db)),
  );
  reader.assertComplete(names);
  const detect = jsonDetect(detected);
  if (detect.worktreePath !== anchor) throw new Error('Peer detect names a different worktree');
  detect.worktreePath = WORKSPACE_SENTINEL;
  // The one other place production writes the host workspace: apply-time path matching only,
  // never a prompt, and not a key a binding can name. The sandbox roots stay.
  const policy = detect.dependencyPolicy as { workspaceRoots?: string[] };
  policy.workspaceRoots = policy.workspaceRoots?.filter((root) => root !== anchor);
  const { title, description, metadata } = seeds.task;
  const upstream = {
    worktreeSetup: setup,
    specStage: approved
      ? { stage: 'approved', step: SPEC_DRAFT_STEP, spec: draft!.spec, summary: draft!.summary }
      : { stage: 'absent' },
    taskMeta: { title, description, metadata },
    qaLevel: null,
    dagPlan: null,
    reviewDimensionIds: [...ALL_REVIEW_DIMENSION_IDS],
    fixTestHistory: [],
    tamperHistory: null,
    review: { commit: input.commit, initialCommit },
    config: PEER_FROZEN_CONFIG,
  };
  if (canonicalJson([detect, upstream]).includes(JSON.stringify(anchor).slice(1, -1)))
    throw new Error('Peer derivation leaked the host path outside its binding');
  const files = detect.implementationFiles as { files: string[]; scanError?: string };
  if (files.scanError) throw new Error('Peer change scan failed');
  const identity = { shape: 'mining', agentId: 'peer-reviewer', seat: 'peer-reviewer' } as const;
  assertBenchmarkUnit({ stepId: PEER_STEP, ...identity }, detect);
  return {
    identity,
    detect,
    form: {},
    upstream,
    plan: { nodes: [], targetId: null, expectedVersion: null },
    hostPathBindings: ['/detect/worktreePath'],
    preparationReads: [
      'peer-verification-stamp',
      'peer-open-captures',
      'peer-fix-starts',
      'peer-tamper',
    ],
    async registerPreparationReads(prep) {
      const stamp = {
        version: 1,
        phase: 'read',
        stepId: PEER_STEP,
        round: 0,
        rerunGeneration: 0,
        iteration: 0,
        changeFingerprint: null,
        readAt: all.clock,
      };
      await prep.register(
        'peer-verification-stamp',
        {
          table: schema.taskEvents,
          rows: [
            {
              id: deterministicId(`${taskId}:${VERIFICATION_TREE_EVENT}`),
              taskStepId,
              payload: stamp,
            },
          ],
        },
        () => readVerificationEvents(detectContext(seeds, anchor, prep.db)),
      );
      await prep.register('peer-open-captures', { table: schema.taskEvents, rows: [] }, () =>
        readUnfinishedCaptureRefs(prep.db, taskId),
      );
      await prep.register('peer-fix-starts', { table: schema.taskEvents, rows: [] }, () =>
        readFixTestStarts(prep.db, taskId, 30),
      );
      await prep.register('peer-tamper', { table: schema.taskEvents, rows: [] }, () =>
        loadTamperHistory(prep.db, taskId),
      );
    },
  };
};

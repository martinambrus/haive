import { schema } from '@haive/database';
import { CONFIG_KEYS } from '@haive/shared';
import { condenseDocument } from '../../step-engine/steps/_doc-view.js';
import { phase2ImplementStep } from '../../step-engine/steps/workflow/07-phase-2-implement.js';
import {
  readPlanImpactTask,
  readPlanNodeLinks,
  readTaskEnvTemplateId,
} from '../../step-engine/steps/workflow/_task-reads.js';
import { assertBenchmarkUnit, IMPLEMENTATION_UNIT_STEP_ID } from '../capabilities.js';
import { withFrozenConfig } from '../frozen-config.js';
import { createSeedReader } from '../seed-reader.js';
import {
  jsonDetect,
  registerSpecStages,
  registerStepOutput,
  registerTaskMeta,
  SPEC_DRAFT_STEP,
  WORKTREE_SETUP_STEP,
} from './seed-common.js';
import { detectContext, type UnitDerivation } from './types.js';

/** The production defaults of the two settings detect reads (config.service.ts defaults table). */
const FROZEN_CONFIG = {
  [CONFIG_KEYS.SPEC_VIEW_MODE]: 'toc',
  [CONFIG_KEYS.PLAN_CANVAS_ENABLED]: 'true',
};
const GATE_STEP = '06-gate-1-spec-approval';

export const deriveImplement: UnitDerivation = async (input) => {
  const { seeds, repositoryAnchor } = input;
  const authored = input.authored.units[input.unitId];
  const taskId = seeds.identity.taskId;
  const approved = authored.spec.stage === 'approved';
  if (!approved && authored.summary !== '')
    throw new Error('Implement summary needs an approved spec');
  const draft = approved ? { spec: authored.spec.body ?? '', summary: authored.summary } : null;
  if (draft && condenseDocument(draft.spec).dropped)
    throw new Error(
      'Implement spec section too long for the benchmark cohort (limit 8 body lines)',
    );
  const setup = { sandboxWorktreePath: '/haive/workdir', baseBranch: input.commit };

  const reader = await createSeedReader(seeds);
  const names = [
    await registerStepOutput(reader, taskId, WORKTREE_SETUP_STEP, {
      ...setup,
      worktreePath: repositoryAnchor,
    }),
    await registerStepOutput(
      reader,
      taskId,
      GATE_STEP,
      authored.feedback === '' ? null : { feedback: authored.feedback },
    ),
    ...(await registerSpecStages(reader, seeds, draft)),
    await registerTaskMeta(reader, seeds),
  ];
  const rest = [
    [
      'env-template-id',
      schema.tasks,
      [{ envTemplateId: null }],
      () => readTaskEnvTemplateId(reader.db, taskId),
    ],
    [
      'plan-impact-task',
      schema.tasks,
      [{ repositoryId: seeds.task.repositoryId }],
      () => readPlanImpactTask(reader.db, taskId),
    ],
    ['plan-node-links', schema.planNodeTasks, [], () => readPlanNodeLinks(reader.db, taskId)],
  ] as const;
  for (const [name, table, rows, query] of rest) {
    await reader.register(name, { table, rows }, query);
    names.push(name);
  }

  const detected = await withFrozenConfig(FROZEN_CONFIG, () =>
    phase2ImplementStep.detect!(detectContext(seeds, repositoryAnchor, reader.db)),
  );
  reader.assertComplete(names);
  const detect = jsonDetect(detected);
  const identity = { shape: 'llm', agentId: null, seat: null } as const;
  assertBenchmarkUnit({ stepId: IMPLEMENTATION_UNIT_STEP_ID, ...identity }, detect);
  const { title, description, metadata } = seeds.task;
  return {
    identity,
    detect,
    form: { ...authored.form },
    upstream: {
      worktreeSetup: setup,
      specStage: approved
        ? { stage: 'approved', step: SPEC_DRAFT_STEP, spec: draft!.spec, summary: draft!.summary }
        : { stage: 'absent' },
      approval: { feedback: authored.feedback },
      taskMeta: { title, description, metadata },
      envTemplate: null,
      planImpact: '',
      fixHistory: { diagnosis: null, sameCheckRepeat: null, priorFixContext: '' },
      config: FROZEN_CONFIG,
    },
    plan: { nodes: [], targetId: null, expectedVersion: null },
    hostPathBindings: [],
    preparationReads: ['task-repository', 'implementation-checks'],
  };
};

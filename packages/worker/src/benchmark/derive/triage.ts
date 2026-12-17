import { canonicalJson } from '@haive/module-benchmarks/pack-codec';
import { triageStep } from '../../step-engine/steps/workflow/00-triage.js';
import { assertBenchmarkUnit } from '../capabilities.js';
import { createSeedReader } from '../seed-reader.js';
import { detectContext, type UnitDerivation } from './types.js';

export const deriveTriage: UnitDerivation = async (input) => {
  const reader = await createSeedReader(input.seeds);
  const detected = await triageStep.detect!(
    detectContext(input.seeds, input.repositoryAnchor, reader.db),
  );
  reader.assertComplete(['triage-task']);
  const detect = JSON.parse(
    canonicalJson(Object.fromEntries(Object.entries(detected).filter(([, v]) => v !== undefined))),
  ) as Record<string, unknown>;
  const identity = { shape: 'llm', agentId: null, seat: null } as const;
  assertBenchmarkUnit({ stepId: '00-triage', ...identity }, detect);
  const { title, description, metadata, repositoryId, derivedRunPlan, executionPath, broadAudit } =
    input.seeds.task;
  return {
    identity,
    detect,
    form: { ...input.authored.units[input.unitId].form },
    upstream: {
      task: {
        title,
        description,
        metadata,
        repositoryId,
        derivedRunPlan,
        executionPath,
        broadAudit,
      },
    },
    plan: { nodes: [], targetId: null, expectedVersion: null },
    hostPathBindings: [],
    preparationReads: [],
  };
};

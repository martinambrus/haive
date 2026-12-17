import { createHash } from 'node:crypto';
import { schema } from '@haive/database';
import { canonicalJson } from '@haive/module-benchmarks/pack-codec';
import { loadPreviousStepOutput } from '../../step-engine/steps/onboarding/_helpers.js';
import { loadTaskMeta } from '../../step-engine/steps/workflow/_task-meta.js';
import { readRoleTaskColumns } from '../../step-engine/steps/workflow/_task-reads.js';
import type { SeedReader, UnitSeeds } from '../seed-reader.js';

export const WORKTREE_SETUP_STEP = '01-worktree-setup';
export const SPEC_DRAFT_STEP = '04-phase-0b-pre-planning';
const SPEC_STAGE_STEPS = [
  '05a-resolve-spec-warnings',
  '05-phase-0b5-spec-quality',
  SPEC_DRAFT_STEP,
];
const STEP_ROW_CONSUMED = [
  'id',
  'stepId',
  'status',
  'round',
  'detectOutput',
  'output',
  'iterations',
];

/** A uuid-shaped id that is a pure function of `key`. */
export function deterministicId(key: string): string {
  const h = createHash('sha256').update(key).digest('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-8${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

function stepRow(taskId: string, stepId: string, output: unknown) {
  const id = deterministicId(`${taskId}:${stepId}`);
  return { id, stepId, status: 'done', round: 0, detectOutput: null, output, iterations: [] };
}

/** One `loadPreviousStepOutput` read; a null output is the absent-row answer. Returns the read name. */
export async function registerStepOutput(
  reader: SeedReader,
  taskId: string,
  stepId: string,
  output: unknown,
): Promise<string> {
  const name = `step:${stepId}`;
  await reader.register(
    name,
    {
      table: schema.taskSteps,
      rows: output === null ? [] : [stepRow(taskId, stepId, output)],
      consumed: STEP_ROW_CONSUMED,
    },
    () => loadPreviousStepOutput(reader.db, taskId, stepId),
  );
  return name;
}

/** The three spec-stage reads of `resolveSpecView` plus the role pin read every one of them issues.
 * Only the 04 draft stage may carry a spec. */
export async function registerSpecStages(
  reader: SeedReader,
  seeds: UnitSeeds,
  draft: { spec: string; summary: string } | null,
): Promise<string[]> {
  const taskId = seeds.identity.taskId;
  const names = ['role-task-columns'];
  await reader.register(names[0]!, { table: schema.tasks, rows: [seeds.task] }, () =>
    readRoleTaskColumns(reader.db, taskId),
  );
  for (const step of SPEC_STAGE_STEPS)
    names.push(
      await registerStepOutput(reader, taskId, step, step === SPEC_DRAFT_STEP ? draft : null),
    );
  return names;
}

export async function registerTaskMeta(reader: SeedReader, seeds: UnitSeeds): Promise<string> {
  await reader.register(
    'task-meta',
    { table: schema.tasks, rows: [seeds.task], consumed: ['title', 'description', 'metadata'] },
    () => loadTaskMeta(reader.db, seeds.identity.taskId),
  );
  return 'task-meta';
}

/** Detect output as the JSON the pack stores: undefined members dropped, key order canonical. */
export function jsonDetect(detected: object): Record<string, unknown> {
  return JSON.parse(
    canonicalJson(Object.fromEntries(Object.entries(detected).filter(([, v]) => v !== undefined))),
  ) as Record<string, unknown>;
}

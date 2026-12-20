import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { schema } from '@haive/database';
import { createFakeDb } from '@haive/database/testing';
import { CONFIG_KEYS, configService } from '@haive/shared';
import { sprintPlanningStep } from '../src/step-engine/steps/workflow/06b-sprint-planning.js';
import * as taskClaims from '../src/step-engine/task-claims.js';
import type { StepContext } from '../src/step-engine/step-definition.js';

vi.mock('../src/step-engine/steps/workflow/_spec-artifact.js', async (original) => ({
  ...(await original<typeof import('../src/step-engine/steps/workflow/_spec-artifact.js')>()),
  resolveSpecView: async () => ({ text: 'approved spec', spec: 'approved spec', condensed: false }),
}));
afterEach(() => vi.restoreAllMocks());

describe('planner observation with constructed contexts', () => {
  it('keeps peer context out of detection checkpoints while refreshing every dispatch', async () => {
    const peer = { files: ['foreign-private.ts'], components: ['Foreign component'] };
    const load = vi.spyOn(taskClaims, 'loadPlannerClaims').mockResolvedValue(peer);
    const fake = createFakeDb({ tasks: schema.tasks, taskSteps: schema.taskSteps });
    const taskId = randomUUID();
    fake.insert(schema.tasks, { id: taskId, title: 'own request', repositoryId: null });
    const ctx = {
      db: fake.db,
      taskId,
      logger: { warn: vi.fn() },
    } as unknown as StepContext;
    const detected = await sprintPlanningStep.detect!(ctx);
    expect(JSON.stringify(detected)).not.toContain('foreign-private.ts');
    expect(JSON.stringify(detected)).not.toContain('Foreign component');
    // A resumed dispatch reads JSONB, including rows written before this fix.
    const replay = JSON.parse(JSON.stringify({ ...detected, claimContext: peer }));
    const prepare = () =>
      sprintPlanningStep.llm!.prepare!({ ctx, detected: replay, formValues: {} });
    const prompt = () => sprintPlanningStep.llm!.buildPrompt({ detected: replay, formValues: {} });
    await prepare();
    const checkpoint = JSON.stringify(replay);
    expect(checkpoint).not.toContain('foreign-private.ts');
    expect(checkpoint).not.toContain('Foreign component');
    expect(prompt()).toContain('foreign-private.ts');
    expect(prompt()).toContain('Foreign component');
    // Building again (e.g. for a prompt budget) keeps the same prepared snapshot.
    expect(prompt()).toContain('foreign-private.ts');
    expect(
      sprintPlanningStep.llm!.buildPrompt({ detected: JSON.parse(checkpoint), formValues: {} }),
    ).not.toContain('foreign-private.ts');
    load.mockResolvedValue({ files: ['fresh-peer.ts'], components: [] });
    await prepare();
    expect(prompt()).toContain('fresh-peer.ts');
    expect(prompt()).not.toContain('foreign-private.ts');
    load.mockResolvedValue(undefined);
    await prepare();
    expect(prompt()).not.toContain('fresh-peer.ts');
    expect(prompt()).not.toContain('Foreign component');
  });
  it.each(['logger', 'cancellation', 'both'] as const)(
    'detect and prepare tolerate absent %s on a config read failure',
    async (missing) => {
      vi.spyOn(configService, 'getBoolean').mockImplementation(async (key) => {
        if (key === CONFIG_KEYS.CROSS_TASK_PARK_ENABLED) throw new Error('config unavailable');
        return true;
      });
      const fake = createFakeDb({ tasks: schema.tasks, taskSteps: schema.taskSteps });
      const taskId = randomUUID();
      fake.insert(schema.tasks, {
        id: taskId,
        title: 'original request',
        description: 'own scope',
        repositoryId: null,
      });
      const warn = vi.fn(),
        cancelled = vi.fn();
      const ctx = {
        db: fake.db,
        taskId,
        ...(missing === 'cancellation' ? { logger: { warn } } : {}),
        ...(missing === 'logger' ? { throwIfCancelled: cancelled } : {}),
      } as unknown as StepContext;
      const detected = await sprintPlanningStep.detect!(ctx);
      expect(detected).not.toHaveProperty('claimContext');
      Object.assign(detected, { claimContext: { files: ['stale.ts'], components: [] } });
      await sprintPlanningStep.llm!.prepare!({ ctx, detected, formValues: {} });
      expect(detected).not.toHaveProperty('claimContext');
      expect(sprintPlanningStep.llm!.buildPrompt({ detected, formValues: {} })).toContain(
        'original request',
      );
      if (missing === 'cancellation') expect(warn).toHaveBeenCalledTimes(1);
      if (missing === 'logger') expect(cancelled).toHaveBeenCalledTimes(1);
    },
  );
  it('still observes cancellation in complete production contexts', async () => {
    vi.spyOn(configService, 'getBoolean').mockRejectedValue(new Error('config unavailable'));
    const reason = new Error('cancelled');
    const ctx = {
      throwIfCancelled() {
        throw reason;
      },
      logger: { warn: vi.fn() },
    } as unknown as StepContext;
    await expect(
      sprintPlanningStep.llm!.prepare!({
        ctx,
        detected: { taskBrief: 'own request' },
        formValues: {},
      } as never),
    ).rejects.toBe(reason);
  });
});

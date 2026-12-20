import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { schema } from '@haive/database';
import { createFakeDb } from '@haive/database/testing';
import { CONFIG_KEYS, configService } from '@haive/shared';
import { sprintPlanningStep } from '../src/step-engine/steps/workflow/06b-sprint-planning.js';
import type { StepContext } from '../src/step-engine/step-definition.js';

vi.mock('../src/step-engine/steps/workflow/_spec-artifact.js', async (original) => ({
  ...(await original<typeof import('../src/step-engine/steps/workflow/_spec-artifact.js')>()),
  resolveSpecView: async () => ({ text: 'approved spec', spec: 'approved spec', condensed: false }),
}));
afterEach(() => vi.restoreAllMocks());

describe('planner observation with constructed contexts', () => {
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
      expect(detected.claimContext).toBeUndefined();
      detected.claimContext = { files: ['stale.ts'], components: [] };
      await sprintPlanningStep.llm!.prepare!({ ctx, detected, formValues: {} });
      expect(detected.claimContext).toBeUndefined();
      expect(sprintPlanningStep.llm!.buildPrompt({ detected, formValues: {} })).toContain(
        'original request',
      );
      if (missing === 'cancellation') expect(warn).toHaveBeenCalledTimes(2);
      if (missing === 'logger') expect(cancelled).toHaveBeenCalledTimes(2);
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

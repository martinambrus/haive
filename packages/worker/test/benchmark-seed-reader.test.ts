import { describe, expect, it, vi } from 'vitest';
import { eq } from 'drizzle-orm';
import { schema } from '@haive/database';
import { logger } from '@haive/shared';
import { createSeedReader, deriveUnitSeeds } from '../src/benchmark/seed-reader.js';
import { decodeAuthoring, CAPTURE_UNIT_IDS } from '../src/benchmark/authored-inputs.js';
import { frozenDatabase } from '../src/benchmark/manifest-inputs.js';
import { triageStep } from '../src/step-engine/steps/workflow/00-triage.js';
import { readTriageTask } from '../src/step-engine/steps/workflow/_task-reads.js';
import { implementationChecks } from '../src/step-engine/steps/workflow/_impl-checks.js';
import { loadRoleTaskPin } from '../src/step-engine/role-task-pin.js';
import { authoredPacket } from './support/benchmark-authoring.js';
import type { StepContext } from '../src/step-engine/step-definition.js';

function seeds(unit: (typeof CAPTURE_UNIT_IDS)[number] = 'implement-a') {
  const p = authoredPacket();
  return deriveUnitSeeds(decodeAuthoring(p.authoring, p), unit);
}
async function context(seed = seeds()) {
  const reader = await createSeedReader(seed);
  const ctx = {
    ...seed.identity,
    db: reader.db,
    repoPath: '/scratch',
    workspacePath: '/scratch',
    sandboxWorkdir: '/haive/workdir',
    signal: new AbortController().signal,
    throwIfCancelled() {},
    emitProgress: vi.fn(),
    logger,
  } as unknown as StepContext;
  return { reader, ctx, seed };
}
describe('production-query typed seed recorder', () => {
  it('derives triage with the real detector and records detection separately from preparation', async () => {
    const { reader, ctx, seed } = await context(seeds('triage-a'));
    expect(await triageStep.detect!(ctx)).toMatchObject({
      title: seed.task.title,
      description: seed.task.description,
      fromPlanChat: false,
      pinnedPath: null,
    });
    const detectLog = reader.reads();
    expect(detectLog).toHaveLength(1);
    reader.assertComplete(['triage-task']);
    expect((await createSeedReader(seed)).reads()).toEqual([]);
    const replay = frozenDatabase(detectLog);
    expect(await readTriageTask(replay.db, seed.identity.taskId)).toMatchObject({
      title: seed.task.title,
    });
    replay.assertComplete();
  });
  it('records exact by-name wire projections through real production helpers', async () => {
    const { reader, ctx, seed } = await context();
    expect(await implementationChecks(ctx, false)).toEqual({
      included: false,
      slots: 0,
      lines: [],
    });
    reader.assertComplete(['task-repository', 'implementation-checks']);
    const reads = reader.reads();
    expect(reads.map((r) => r.rows)).toEqual([[[seed.repository.id]], [[false]]]);
    const replay = frozenDatabase(reads);
    expect(await implementationChecks({ ...ctx, db: replay.db }, false)).toEqual({
      included: false,
      slots: 0,
      lines: [],
    });
    replay.assertComplete();
    expect(await loadRoleTaskPin(reader.db, seed.identity.taskId)).toMatchObject({
      dataEdgePlan: null,
      derivedRunPlan: null,
      type: 'workflow',
    });
  });
  it('refuses unknown SELECT, wrong identity, writes and transactions, even after errors are caught', async () => {
    const attempts = [
      async (r: Awaited<ReturnType<typeof createSeedReader>>) => r.db.select().from(schema.tasks),
      async (r: Awaited<ReturnType<typeof createSeedReader>>) =>
        readTriageTask(r.db, 'ffffffff-ffff-4fff-8fff-ffffffffffff'),
      async (r: Awaited<ReturnType<typeof createSeedReader>>) =>
        r.db
          .update(schema.tasks)
          .set({ title: 'write' })
          .where(eq(schema.tasks.id, seeds().identity.taskId)),
      async (r: Awaited<ReturnType<typeof createSeedReader>>) =>
        r.db.transaction(async () => undefined),
    ];
    for (const attempt of attempts) {
      const reader = await createSeedReader(seeds());
      await attempt(reader).catch(() => undefined);
      expect(() => reader.assertComplete()).toThrow('poisoned');
      expect(() => reader.reads()).toThrow('poisoned');
    }
  });
  it('poisons a caught read failure in a production best-effort helper', async () => {
    const seed = seeds();
    const { reader, ctx } = await context(seed);
    ctx.taskId = 'ffffffff-ffff-4fff-8fff-ffffffffffff';
    expect(await implementationChecks(ctx, false)).toMatchObject({ included: false });
    expect(() => reader.assertComplete()).toThrow('poisoned');
  });
  it('rejects missing required and extra expected projections, and refuses unused replay reads', async () => {
    const { reader, ctx } = await context();
    expect(() => reader.assertComplete(['task-repository'])).toThrow('Missing');
    await implementationChecks(ctx, false);
    expect(() => reader.assertComplete(['task-repository'])).toThrow('Extra');
    const frozen = frozenDatabase(reader.reads());
    expect(() => frozen.assertComplete()).toThrow('Unused');
  });
  it('derives both boundary values from the production mount predicate per unit (carry 53)', () => {
    for (const id of CAPTURE_UNIT_IDS) {
      const seed = seeds(id);
      expect(seed.mount.worktreeGitBoundary).toBe(
        id.startsWith('implement-') || id === 'peer-review-c',
      );
      expect(seed.mount.repoSubpath).toContain(`${seed.identity.userId}/${seed.repository.id}`);
      expect(seed.mount.repoSubpath.includes('.haive/worktrees/')).toBe(
        seed.mount.worktreeGitBoundary,
      );
    }
  });
  it('rejects unsupported pins/checks-on rather than using a generic SQL emulator', async () => {
    await expect(
      createSeedReader({
        ...seeds(),
        repository: { ...seeds().repository, checksInImplementation: true },
      } as never),
    ).rejects.toThrow('Unsupported');
    await expect(
      createSeedReader({ ...seeds(), task: { ...seeds().task, dataEdgePlan: {} } } as never),
    ).rejects.toThrow('Unsupported');
  });
});

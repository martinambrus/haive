import { createFakeDb } from '@haive/database/testing';
import { schema, type Database } from '@haive/database';
import { proceedClaimPark } from '../src/lib/task-claim-proceed.js';
import { describe, expect, it, vi } from 'vitest';
vi.mock('@haive/shared', async (original) => ({
  ...(await original<typeof import('@haive/shared')>()),
  configService: { get: async () => null, getBoolean: async () => true },
}));
vi.mock('../src/db.js', () => ({
  getDb: () => {
    throw new Error('must authenticate first');
  },
}));
const { createApiApp } = await import('../src/index.js');
describe('Proceed anyway admission', () => {
  const app = createApiApp('http://localhost:3000');
  const path = '/tasks/00000000-0000-4000-8000-000000000001/claims/proceed';
  const post = (origin?: string) =>
    app.request(path, {
      method: 'POST',
      headers: {
        host: 'localhost:3001',
        'content-type': 'application/json',
        ...(origin ? { origin } : {}),
      },
      body: JSON.stringify({ parkId: '00000000-0000-4000-8000-000000000002' }),
    });
  it('is mounted behind requireAuth and absent from PUBLIC', async () => {
    expect(
      app.routes.some((r) => r.method === 'POST' && r.path === '/tasks/:id/claims/proceed'),
    ).toBe(true);
    expect((await post('http://localhost:3000')).status).toBe(401);
    expect((await post()).status).toBe(401);
  });
  it('authenticates claim history before accessing the database', async () => {
    expect(
      app.routes.some((r) => r.method === 'GET' && r.path === '/tasks/:id/claims/events'),
    ).toBe(true);
    expect((await app.request(path.replace('/proceed', '/events'))).status).toBe(401);
  });
  it('rejects foreign pages before reading state', async () => {
    for (const origin of ['http://localhost:5173', 'null'])
      expect((await post(origin)).status).toBe(403);
  });
});

it('refuses Proceed without guessing why file recovery is pending', async () => {
  const taskId = crypto.randomUUID(),
    userId = crypto.randomUUID(),
    parkId = crypto.randomUUID();
  const plannerStepId = crypto.randomUUID(),
    taskStepId = crypto.randomUUID(),
    planningGeneration = crypto.randomUUID();
  const stepId = '07-phase-2-implement';
  const fake = createFakeDb({
    tasks: schema.tasks,
    taskSteps: schema.taskSteps,
    taskClaimParks: schema.taskClaimParks,
  });
  fake.insert(schema.tasks, {
    id: taskId,
    userId,
    type: 'workflow',
    status: 'running',
    currentStepId: stepId,
    currentRound: 0,
  });
  fake.insert(schema.taskSteps, {
    id: plannerStepId,
    taskId,
    stepId: '06b-sprint-planning',
    status: 'done',
    rerunGeneration: 0,
    round: 0,
    output: {
      claimAdmission: {
        version: 1,
        state: 'verified',
        claimWritten: true,
        planningGeneration,
        sourceGeneration: 0,
      },
    },
  });
  fake.insert(schema.taskSteps, {
    id: taskStepId,
    taskId,
    stepId,
    status: 'running',
    round: 0,
    claimWaitId: parkId,
    rerunGeneration: 0,
  });
  fake.insert(schema.taskClaimParks, {
    id: parkId,
    waiterTaskId: taskId,
    taskStepId,
    planningGeneration,
    state: 'waiting',
    resumeState: {
      version: 1,
      phase: 'parked',
      source: { plannerStepId, plannerGeneration: 0, stepGeneration: 0 },
      units: [{ kind: 'single', key: 'spec', description: 'waiter', estimatedFiles: ['file'] }],
      landingMove: { base: 'main', before: 'a'.repeat(40), tip: 'b'.repeat(40) },
    },
  });
  // The fake does not project the timestamp comparison.
  const transaction = fake.db.transaction;
  fake.db.transaction = (work) =>
    transaction((tx) => {
      const select = tx.select;
      tx.select = (fields) =>
        select(fields?.matches ? { matches: schema.taskSteps.claimWaitId } : fields);
      return work(tx);
    });
  await expect(
    proceedClaimPark(fake.db as unknown as Database, taskId, userId, parkId),
  ).rejects.toMatchObject({
    status: 409,
    code: 'claim_park_recovering',
    message: 'Wait for file recovery to finish before proceeding.',
  });
});

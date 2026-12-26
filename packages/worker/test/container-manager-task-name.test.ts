import { expect, it, vi } from 'vitest';
import type Docker from 'dockerode';
import { schema, type Database } from '@haive/database';
import { createFakeDb } from '@haive/database/testing';
import type { ClawkerClient } from '../src/sandbox/clawker-client.js';
import { ContainerManager } from '../src/sandbox/container-manager.js';

it('gives two tasks with the same prefix distinct default clawker agents', async () => {
  const tasks = ['abcdeabc-0000-4000-8000-000000000001', 'abcdeabc-0000-4000-8000-000000000002'];
  const fake = createFakeDb({ containers: schema.containers });
  const run = vi.fn(async ({ agent }: { agent: string }) => ({
    containerName: `clawker.test.${agent}`,
  }));
  const manager = new ContainerManager({
    db: fake.db as unknown as Database,
    clawker: { project: 'test', run } as unknown as ClawkerClient,
    docker: { listContainers: async () => [] } as unknown as Docker,
  });
  for (const taskId of tasks) await manager.create({ taskId, image: 'test' });
  expect(run.mock.calls.map(([params]) => params.agent)).toEqual(tasks.map((id) => `task-${id}`));
});

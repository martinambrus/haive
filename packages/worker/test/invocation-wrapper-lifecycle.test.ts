import { EventEmitter } from 'node:events';
import { beforeEach, expect, it, vi } from 'vitest';
import { configService } from '@haive/shared';

const boundary = vi.hoisted(() => ({
  subscribe: vi.fn(),
  unsubscribe: vi.fn(async () => {}),
  quit: vi.fn(async () => {}),
  run: vi.fn(),
}));
vi.mock('../src/db.js', () => ({
  getDb: () => {
    throw new Error('unexpected database');
  },
}));
vi.mock('../src/redis.js', () => ({
  getPatientRedis: () => ({
    duplicate: () =>
      Object.assign(new EventEmitter(), {
        subscribe: boundary.subscribe,
        unsubscribe: boundary.unsubscribe,
        quit: boundary.quit,
      }),
  }),
}));
vi.mock('../src/sandbox/sandbox-runner.js', async (original) => ({
  ...(await original<typeof import('../src/sandbox/sandbox-runner.js')>()),
  runInSandbox: boundary.run,
}));

import { executeCliSpec } from '../src/queues/cli-exec/exec-core.js';
import { defaultDeps } from '../src/queues/cli-exec/_shared.js';

beforeEach(() => {
  vi.clearAllMocks();
  vi.spyOn(configService, 'getBoolean').mockResolvedValue(false);
});

it('tears down the duplicated subscriber when subscribe rejects before spawn', async () => {
  const refusal = new Error('subscribe refused');
  boundary.subscribe.mockRejectedValueOnce(refusal);
  await expect(
    executeCliSpec(
      { command: 'claude', args: [], env: {}, steerable: true },
      defaultDeps,
      100,
      {},
      null,
      null,
      null,
      '/haive/workdir',
      null,
      [],
      [],
      [],
      undefined,
      null,
      'inv-fixture',
    ),
  ).rejects.toBe(refusal);
  expect(boundary.unsubscribe).toHaveBeenCalledOnce();
  expect(boundary.quit).toHaveBeenCalledOnce();
  expect(boundary.run).not.toHaveBeenCalled();
});

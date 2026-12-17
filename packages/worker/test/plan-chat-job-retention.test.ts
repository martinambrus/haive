import type { Database } from '@haive/database';
import {
  CLI_POLLABLE_JOB_OPTS,
  CLI_EXEC_JOB_NAMES,
  configService,
  type CliExecJobPayload,
} from '@haive/shared';
import { expect, it, vi } from 'vitest';
import { enqueueCliInvocation } from '../src/queues/cli-invocation-jobs.js';

const add = vi.hoisted(() => vi.fn());
vi.mock('../src/queues/cli-exec/_shared.js', () => ({ getCliExecQueue: () => ({ add }) }));

it('removes snapshot-bearing jobs on either outcome while preserving ordinary retention', async () => {
  const setting = vi.spyOn(configService, 'getBoolean').mockResolvedValue(false);
  try {
    await enqueueCliInvocation({} as Database, { spec: {} } as CliExecJobPayload);
    expect(add.mock.calls[0]![0]).toBe(CLI_EXEC_JOB_NAMES.INVOKE);
    expect(add.mock.calls[0]![2]).toMatchObject(CLI_POLLABLE_JOB_OPTS);
    await enqueueCliInvocation(
      {} as Database,
      {
        spec: { planSnapshot: { nodes: [], edges: [] } },
      } as CliExecJobPayload,
    );
    expect(add.mock.calls[1]![2]).toMatchObject({ removeOnComplete: true, removeOnFail: true });
  } finally {
    setting.mockRestore();
  }
});

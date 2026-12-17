import { Queue } from 'bullmq';
import { logger } from '@haive/shared';
import type { CliExecQueuePayload } from '@haive/shared';
import { QUEUE_NAMES } from '@haive/shared';
import { defaultCliSpawner, type CliSpawner } from '../../cli-executor/index.js';
import { getBullRedis } from '../../redis.js';
import type { CliExecDeps } from './invocation-contracts.js';
export type { CliExecDeps, ExecutionOutcome } from './invocation-contracts.js';

export const log: ReturnType<typeof logger.child> = logger.child({ module: 'cli-exec-queue' });

export type { CliExecQueuePayload } from '@haive/shared';

let cliExecQueueInstance: Queue<CliExecQueuePayload> | null = null;

export function getCliExecQueue(): Queue<CliExecQueuePayload> {
  if (!cliExecQueueInstance) {
    cliExecQueueInstance = new Queue<CliExecQueuePayload>(QUEUE_NAMES.CLI_EXEC, {
      connection: getBullRedis(),
    });
  }
  return cliExecQueueInstance;
}

export async function closeCliExecQueue(): Promise<void> {
  if (cliExecQueueInstance) {
    await cliExecQueueInstance.close();
    cliExecQueueInstance = null;
  }
}

export const defaultDeps: CliExecDeps = {
  spawner: defaultCliSpawner,
};

export { CliLoginRequiredError } from '../../sandbox/cli-auth-errors.js';

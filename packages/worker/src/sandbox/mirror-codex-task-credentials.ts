/** Rollback aid (release worker, pause dispatch and drain runs first):
 * node /app/packages/worker/dist/sandbox/mirror-codex-task-credentials.js
 * Never prints credentials. A failed listing fails the command.
 */
import { pathToFileURL } from 'node:url';
import { cliAuthTaskVolumePrefix, cliAuthVolumeOwner, logger } from '@haive/shared';
import { mirrorCodexCredentials } from './codex-credentials.js';
import { defaultDockerRunner } from './docker-runner.js';

async function list(): Promise<string[]> {
  if (!defaultDockerRunner.volumeList) throw new Error('Docker volume listing unavailable');
  return defaultDockerRunner.volumeList(cliAuthTaskVolumePrefix());
}
export async function mirrorCodexTaskCredentials(
  listVolumes = list,
  mirror = mirrorCodexCredentials,
): Promise<{ count: number; failed: boolean }> {
  const volumes = (await listVolumes()).filter(
    (volume) => cliAuthVolumeOwner(volume)?.kind === 'task' && volume.endsWith('_codex_0'),
  );
  let failed = false;
  for (const volume of volumes) if ((await mirror(volume)) !== true) failed = true;
  logger.info({ count: volumes.length, failed }, 'Codex task credential mirror sweep complete');
  return { count: volumes.length, failed };
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    process.exitCode = (await mirrorCodexTaskCredentials()).failed ? 1 : 0;
  } catch (err) {
    logger.error({ err }, 'Codex task credential mirror sweep failed');
    process.exitCode = 1;
  }
}

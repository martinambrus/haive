/** Rollback aid: pause dispatch and drain runs before invoking with tsx. Never prints credentials. */
import { cliAuthVolumeOwner, logger } from '@haive/shared';
import { defaultDockerRunner } from '../src/sandbox/docker-runner.js';
import { listTaskAuthVolumes } from '../src/sandbox/auth-volume-reaper.js';
import { mirrorCodexCredentials } from '../src/sandbox/codex-credentials.js';

let failed = false;
for (const volume of await listTaskAuthVolumes()) {
  const owner = cliAuthVolumeOwner(volume);
  if (owner?.kind !== 'task' || !volume.endsWith('_codex_0')) continue;
  if (!(await mirrorCodexCredentials(volume, defaultDockerRunner))) failed = true;
}
logger.info({ failed }, 'Codex task credential mirror sweep complete');
process.exitCode = failed ? 1 : 0;

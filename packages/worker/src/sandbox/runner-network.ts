import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { appRunnerName, ddevRunnerName, ideRunnerName, logger } from '@haive/shared';
import { safeErrorDetails, safeErrorMessage } from '@haive/shared/logger';
import { markBrowserDesktopDown } from './runtime-admission.js';
import { findTaskRunner } from './runner-probe.js';

const exec = promisify(execFile);

/** Debug forwards in a live editor or runtime resolve the other end again on
 * each connection. Check both directions after Docker has reserved our name,
 * before exposing it to an existing forward, even on a concurrent cold boot. */
export async function connectNewRunner(
  kind: 'app' | 'ddev' | 'ide',
  taskId: string,
  id: string,
): Promise<void> {
  if (!id) throw new Error('Missing container ID after runner launch');
  // Docker has granted the name to a new container. A predecessor may have disappeared
  // outside the worker. No desktop can be up yet, even if network setup fails below.
  if (kind !== 'ide') {
    await markBrowserDesktopDown(kind === 'app' ? appRunnerName(taskId) : ddevRunnerName(taskId));
  }
  const sandboxNetwork = process.env.SANDBOX_NETWORK;
  if (!sandboxNetwork) return;
  if (!taskId.startsWith('repo-')) {
    try {
      if (kind === 'ide') {
        await findTaskRunner(ddevRunnerName(taskId), taskId);
        await findTaskRunner(appRunnerName(taskId), taskId);
      } else {
        await findTaskRunner(ideRunnerName(taskId), taskId);
      }
    } catch (error) {
      // Only our newly created container is disposable. It has never served this task.
      await exec('docker', ['rm', '-f', '-v', id], { timeout: 30_000 }).catch(() => {});
      throw error;
    }
  }
  try {
    await exec('docker', ['network', 'connect', sandboxNetwork, id], { timeout: 15_000 });
  } catch (err) {
    if (/already exists in network/.test(safeErrorMessage(err))) return;
    // The DDEV boot still owns this new runner and can remove it before the
    // project starts. Without this network the browser bridge cannot reach it.
    if (kind === 'ddev') throw err;
    logger.warn(
      { cause: safeErrorDetails(err), kind, id, sandboxNetwork },
      'runner network connect failed',
    );
  }
}

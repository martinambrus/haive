import { CONTAINER_FAMILY, containerPrefix, logger } from '@haive/shared';
import { listContainerBatch, removeContainerBatch } from './container-batch-removal.js';

/** Sandboxes that are running or about to: the runner creates, connects networks, then
 *  starts, and `docker ps` alone lists only running ones. */
function sandboxListArgs(filters: string[]): string[] {
  return [
    '-aq',
    ...filters.flatMap((filter) => ['--filter', filter]),
    '--filter',
    'status=created',
    '--filter',
    'status=running',
    '--filter',
    'status=restarting',
  ];
}

/** A task's cli sandboxes, never its DDEV runtime or app runner. */
function cliSandboxListArgs(taskId: string): string[] {
  return sandboxListArgs([
    `label=haive.task.id=${taskId}`,
    `name=^${containerPrefix(CONTAINER_FAMILY.cli)}`,
  ]);
}

/** Force-remove the per-task cli-exec sandbox containers (named `haive-cli-…`,
 *  docker-runner.ts) for a task, WITHOUT touching the DDEV runtime (`haive-ddev-…`)
 *  or the app runner. The cli sandboxes carry only `haive.task.id`, the SAME label
 *  the DDEV runner carries (plus `haive.ddev=1`), so a label-only sweep would nuke
 *  the live runtime — the `name=^haive-cli-` filter is what keeps this DDEV-safe.
 *
 *  Used to cancel sibling coders still burning calls against a dead provider when a
 *  DAG step fails fast on a fatal provider error. At that point the only live cli
 *  sandboxes for the task are that step's coders; any best-effort mining/summary
 *  sandbox caught alongside is harmless (those runs are non-essential). Best-effort:
 *  docker errors are swallowed. Returns the number of containers removed. */
export async function killCliSandboxesForTask(taskId: string): Promise<number> {
  const ids = await listCliSandboxesForTask(taskId);
  // listSandboxes already logged the failure with the task id and the docker cause.
  if (ids === null) return 0;
  if (!ids.length) return 0;
  const result = await removeContainerBatch(ids, { volumes: false });
  if (result.cause !== null) logger.warn({ taskId, ...result }, 'task CLI sandbox removal failed');
  return result.removed;
}

/** The cli sandboxes still running for a task, or null when docker could not say (a listing that
 *  fails, exits non-zero or times out is not an empty one). */
export async function listCliSandboxesForTask(taskId: string): Promise<string[] | null> {
  return listSandboxes(cliSandboxListArgs(taskId), { taskId });
}

/** The sandboxes still running for one cli invocation, with the same null contract. */
export async function listSandboxesForInvocation(invocationId: string): Promise<string[] | null> {
  return listSandboxes(sandboxListArgs([`label=haive.invocation.id=${invocationId}`]), {
    invocationId,
  });
}

async function listSandboxes(
  args: string[],
  context: { taskId?: string; invocationId?: string },
): Promise<string[] | null> {
  const { stdout, cause } = await listContainerBatch(args);
  if (stdout !== null) return stdout.split(/\s+/).filter(Boolean);
  // The cause is a short docker status ("timed out", an exit code), never output.
  logger.warn({ ...context, cause }, 'CLI sandbox listing failed');
  return null;
}

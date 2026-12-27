import { CONTAINER_FAMILY, containerName } from '@haive/shared/naming';

export const REPLAY_LABEL = 'haive.replay.attempt';
export const EXPIRES_LABEL = 'haive.replay.expires';

// No hostname comes from the name (Docker names the host by container id), so a 32-character
// install id needs no 63-character bound.
export function replayName(taskId: string, attempt: string) {
  if (
    !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(taskId) ||
    !/^[a-f0-9]{8}$/.test(attempt)
  )
    throw new Error('Invalid replay identity');
  return containerName(CONTAINER_FAMILY.replay, taskId.replaceAll('-', ''), attempt);
}

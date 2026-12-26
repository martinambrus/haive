export const REPLAY_LABEL = 'haive.replay.attempt';
export const EXPIRES_LABEL = 'haive.replay.expires';

export function replayName(taskId: string, attempt: string) {
  const name = 'haive-replay-' + taskId.replaceAll('-', '') + '-' + attempt;
  if (
    !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(taskId) ||
    !/^[a-f0-9]{8}$/.test(attempt) ||
    name.length > 63
  )
    throw new Error('Invalid replay identity');
  return name;
}

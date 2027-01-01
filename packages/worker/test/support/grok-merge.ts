import { spawnSync } from 'node:child_process';
import type { DockerRunOpts } from '../../src/sandbox/docker-runner.js';

/** The fixture home has the same byte length as the sandbox home so the helper checks the original count. */
export function runGrokMerge(
  call: DockerRunOpts,
  root: string,
  env: NodeJS.ProcessEnv,
  deliver = (payload: string) => payload,
) {
  const local = (text: string) => text.replaceAll('/home/node', './cli-home');
  return spawnSync('/bin/sh', ['-c', local(call.cmd[2]!).replaceAll('/tmp/', root + '/')], {
    cwd: root,
    env: { ...env, TMPDIR: root },
    input: deliver(local(call.stdinPrompt ?? '')),
    encoding: 'utf8',
  });
}

import { randomUUID } from 'node:crypto';
import { writeFileNoFollow } from '@haive/shared/fs-safe';
import { SANDBOX_UID, SANDBOX_GID } from '../sandbox/sandbox-identity.js';
import { ownedCall, type OwnedCallLimits } from './owned-call.js';
import { observationIdentity } from './observation-identity.js';
import { withObservationScope } from './observation-scope.js';
import { ownershipLabels, type DockerPort } from './resource-owner.js';
import { within } from './bounded-wait.js';
import {
  forgetRuntimeProbe,
  runtimeProbeFile,
  type RuntimeProbe,
} from './runtime-probe-journal.js';

export const ROOT_CHECK_LIMITS = {
  totalMs: 20_000,
  commandTimeoutMs: 10_000,
  cleanup: { commandTimeoutMs: 10_000, totalMs: 30_000 },
};

export class RuntimeRootRefusal extends Error {
  constructor(readonly code: 'bind_unavailable' | 'cleanup_unverified') {
    super(code);
    this.name = 'RuntimeRootRefusal';
  }
}

/** Prove the daemon reads our bytes, rather than a different directory with the same spelling. */
export async function assertDaemonVisibleRoot(input: {
  root: string;
  docker: DockerPort;
  image: string;
  liveInstallId: string;
  signal?: AbortSignal;
  limits?: OwnedCallLimits;
}): Promise<void> {
  if (/[,"\r\n]/.test(input.root)) throw new RuntimeRootRefusal('bind_unavailable');
  const identity = observationIdentity(
    { experiment: randomUUID(), observation: randomUUID() },
    input.liveInstallId,
  );
  const probe: RuntimeProbe = {
    experimentId: identity.experiment,
    observationId: identity.observation,
    startedAt: new Date().toISOString(),
  };
  const result = await withObservationScope(
    {
      parent: input.root,
      identity,
      docker: input.docker,
      cleanup: input.limits?.cleanup ?? ROOT_CHECK_LIMITS.cleanup,
    },
    async (scope) => {
      const call = ownedCall({
        docker: input.docker,
        journal: scope.journal,
        signal: input.signal,
        limits: input.limits ?? ROOT_CHECK_LIMITS,
      });
      try {
        await call.stage(() =>
          writeFileNoFollow(
            input.root,
            runtimeProbeFile(probe.observationId),
            JSON.stringify(probe),
            {
              mode: 'create-exclusive',
              fileMode: 0o600,
            },
          ),
        );
        const marker = randomUUID();
        await call.stage(() =>
          writeFileNoFollow(scope.dir, 'visible', marker, {
            mode: 'create-exclusive',
            fileMode: 0o600,
          }),
        );
        const name = await call.stage(() => scope.containers.reserve('probe'));
        const labels = Object.entries(ownershipLabels(identity, 'probe')).flatMap(([k, v]) => [
          '--label',
          `${k}=${v}`,
        ]);
        const created = await call.docker([
          'create',
          '--pull',
          'never',
          '--name',
          name,
          ...labels,
          '--network',
          'none',
          '--read-only',
          '--user',
          `${SANDBOX_UID}:${SANDBOX_GID}`,
          '--cap-drop',
          'ALL',
          '--security-opt',
          'no-new-privileges',
          '--memory',
          '64m',
          '--cpus',
          '1',
          '--pids-limit',
          '32',
          '--mount',
          `type=bind,src=${scope.dir}/visible,dst=/probe,readonly`,
          '--entrypoint',
          '/bin/bash',
          input.image,
          '-c',
          'cat /probe',
        ]);
        const id = created.stdout.trim();
        if (created.exitCode !== 0 || created.timedOut || !/^[a-f0-9]{64}$/.test(id))
          throw new RuntimeRootRefusal('bind_unavailable');
        scope.containers.created(name, id);
        const read = await call.docker(['start', '-a', id]);
        if (read.exitCode !== 0 || read.timedOut || read.stdout !== marker)
          throw new RuntimeRootRefusal('bind_unavailable');
      } finally {
        call.end();
        const cleanup = await call.teardown();
        if (cleanup.status !== 'verified-absent')
          throw new RuntimeRootRefusal('cleanup_unverified');
      }
    },
  );
  if (result.cleanup.scratch !== 'removed') throw new RuntimeRootRefusal('cleanup_unverified');
  const forgotten = await within(
    () => forgetRuntimeProbe(input.root, probe),
    input.limits?.commandTimeoutMs ?? ROOT_CHECK_LIMITS.commandTimeoutMs,
  );
  if (!forgotten.ok) throw new RuntimeRootRefusal('cleanup_unverified');
  if (!result.ok)
    throw result.error instanceof RuntimeRootRefusal
      ? result.error
      : new RuntimeRootRefusal('bind_unavailable');
}

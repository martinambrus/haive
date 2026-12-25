import type { ExecutionSupervision, MonotonicDeadline } from '../cli-executor/execution-control.js';
import { ResourceRefusal, assertMounts } from '../benchmark/resource-guards.js';
import { defaultDockerRunner, type DockerRunOpts, type DockerRunner } from './docker-runner.js';
import { runOwnedHook, type OwnedSandboxResources } from './owned-resources.js';

const foreign = async (): Promise<never> => {
  throw new ResourceRefusal(
    'resource_foreign',
    'an owned helper never builds images or touches volumes',
  );
};

/** Exactly what the helper callers pass (image probes, gemini settings, auth-volume seeds). */
const HELPER_OPTIONS: ReadonlySet<string> = new Set([
  'image',
  'cmd',
  'mounts',
  'entrypoint',
  'user',
  'env',
  'timeoutMs',
  'maxOutputBytes',
  'pull',
  'logDriver',
  'network',
  'signal',
  'onLifecycle',
]);
const HELPER_MOUNT_FIELDS: ReadonlySet<string> = new Set(['source', 'target', 'readOnly', 'kind']);

function assertHelperOptions(opts: DockerRunOpts): void {
  for (const [key, value] of Object.entries(opts)) {
    if (value !== undefined && !HELPER_OPTIONS.has(key)) {
      throw new ResourceRefusal('resource_foreign', `an owned helper takes no ${key} option`);
    }
  }
  for (const mount of opts.mounts ?? []) {
    const extra = Object.entries(mount).some(
      ([key, value]) => value !== undefined && !HELPER_MOUNT_FIELDS.has(key),
    );
    if (extra || /[:,]/.test(mount.target)) {
      throw new ResourceRefusal('resource_foreign', 'an owned helper takes only plain mounts');
    }
  }
}

/**
 * A DockerRunner for the preparation helpers of an owned run: every container is offline,
 * capped, labelled, supervised and named by the owner before docker create. Nothing else.
 */
export function ownedHelperRunner(
  resources: OwnedSandboxResources,
  ctx: { supervision?: ExecutionSupervision; deadline?: MonotonicDeadline; signal?: AbortSignal },
  base: DockerRunner = defaultDockerRunner,
): DockerRunner {
  return {
    async run(opts) {
      if (!ctx.supervision) {
        throw new ResourceRefusal('label_conflict', 'an owned helper needs a supervised run');
      }
      assertHelperOptions(opts);
      assertMounts(opts.mounts ?? [], {
        ownedVolumes: new Set(resources.owned.volumes),
        bindRoots: resources.owned.bindRoots,
      });
      if (opts.network !== undefined && opts.network !== 'none') {
        throw new ResourceRefusal('network_unowned', 'an owned helper runs only with network none');
      }
      const name = await resources.containers.reserve('helper');
      const { caps } = resources;
      const result = await base.run({
        image: opts.image,
        cmd: opts.cmd,
        ...(opts.mounts && { mounts: opts.mounts }),
        ...(opts.entrypoint !== undefined && { entrypoint: opts.entrypoint }),
        ...(opts.user !== undefined && { user: opts.user }),
        ...(opts.env && { env: opts.env }),
        ...(opts.timeoutMs !== undefined && { timeoutMs: opts.timeoutMs }),
        ...(opts.maxOutputBytes !== undefined && { maxOutputBytes: opts.maxOutputBytes }),
        ...(opts.logDriver && { logDriver: opts.logDriver }),
        network: 'none',
        pull: 'never',
        labels: { ...resources.labels, 'haive.benchmark.role': 'helper' },
        memoryLimitMb: caps.memoryMb,
        cpuLimitMilli: Math.round(caps.cpus * 1000),
        pidsLimit: caps.pidsLimit,
        supervision: { ...ctx.supervision, containerName: name },
        deadline: ctx.deadline,
        signal: ctx.signal ?? opts.signal,
        onLifecycle: (event) => {
          if (event.type === 'created')
            void runOwnedHook(() => resources.containers.created(event.name, event.id));
          opts.onLifecycle?.(event);
        },
      });
      if (result.cleanup) await runOwnedHook(() => resources.containers.cleaned(result.cleanup!));
      return result;
    },
    inspect: (tag) => base.inspect(tag),
    build: foreign,
    remove: foreign,
    volumeCreate: foreign,
    volumeExists: foreign,
    volumeRemove: foreign,
  };
}

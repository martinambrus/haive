import { ToolOutputError } from '../tool-output-error.js';
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { logger } from '@haive/shared';
import { defaultDockerRunner, type DockerRunner } from './docker-runner.js';
import { SANDBOX_CORE_IMAGE } from './image-composer.js';
import { sandboxImageContextDir } from './sandbox-image-context.js';

const log = logger.child({ module: 'sandbox-core-image' });

/** Matches the per-CLI and composed builds, which layer onto this same base. */
const BUILD_TIMEOUT_MS = 20 * 60 * 1000;

/** Stable headline for "the base every sandbox derives from is not on this host".
 *
 *  Written here and never matched anywhere — deliberately NOT in failure-class.ts with
 *  CLI_TIMEOUT_HEADLINE and friends, which exist so an inverse lookup can recover a class
 *  from a stored message and pick a retry strategy. Nothing branches on this one: it is a
 *  precondition failure with a single manual remedy, so it needs words, not a class. */
export const SANDBOX_CORE_IMAGE_HEADLINE = 'Sandbox base image could not be built';

/** Only forwarded when the operator actually pinned them, so an unset environment builds
 *  exactly what the Dockerfile's own ARG defaults produce — which is byte-for-byte what
 *  `pnpm docker sandbox-build` produces, since compose declares the same defaults. Compose
 *  hands the worker the same two variables it hands that build, empty when unset: without
 *  them the worker built and stamped the defaults, so an image built under an operator's pin
 *  read as out of date and was rebuilt without it. */
function resolveBuildArgs(): Record<string, string> {
  const args: Record<string, string> = {};
  const version = process.env.RTK_RELEASE_VERSION?.trim();
  const sha = process.env.RTK_X86_64_MUSL_SHA256?.trim();
  if (version) args.RTK_RELEASE_VERSION = version;
  if (sha) args.RTK_X86_64_MUSL_SHA256 = sha;
  return args;
}

/** The label a build of SANDBOX_CORE_IMAGE stamps with `sandboxCoreIdentity()`. */
export const CORE_IDENTITY_LABEL = 'haive.core-identity';

/** What SANDBOX_CORE_IMAGE is built from: core files of its build context, by relative path,
 *  and the build args an operator pinned. A build stamps it on the image (CORE_IDENTITY_LABEL)
 *  and every per-CLI Dockerfile carries it (image-cache.ts), so a changed definition, a release
 *  moving a pin or an edited Dockerfile, rebuilds the base and moves the per-CLI tags built on
 *  it. Read on every call: the context is a few small files, and a cached value would keep a
 *  Dockerfile edit from taking effect until the worker restarted. */
export function sandboxCoreIdentity(): string {
  const dir = sandboxImageContextDir();
  const files = readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => path.relative(dir, path.join(entry.parentPath, entry.name)))
    // These worker-shipped assets belong only to the optional composed Serena layer.
    // Keep them available for COPY without invalidating the core or per-provider images.
    // sandbox-core-image.test.ts fails if the core Dockerfile copies a file named like this.
    .filter((rel) => !rel.startsWith('serena-') && rel !== 'install-serena-mcp.sh')
    .sort();
  const hash = createHash('sha256');
  for (const rel of files) {
    hash
      .update(`${rel}\0`)
      .update(readFileSync(path.join(dir, rel)))
      .update('\0');
  }
  return hash.update(JSON.stringify(resolveBuildArgs())).digest('hex');
}

/** In-flight build shared by every caller.
 *
 *  A promise rather than the boolean-set-on-success flag ddev-runner uses: cli-exec runs at
 *  concurrency 5-7 and several unrelated paths need this image, so a flag lets every one of
 *  them miss the check and shell out to the same multi-minute build. Same idiom as
 *  coalesceAuthPreparation in task-auth-volume.ts. */
interface CoreEnsure {
  result: Promise<void>;
  // Callers joining during inspect wait for the verdict. Null means the build has started.
  listeners: Array<() => void> | null;
}
let inFlight: CoreEnsure | null = null;

async function ensureUnlocked(runner: DockerRunner, onBuilding: () => void): Promise<void> {
  const identity = sandboxCoreIdentity();
  const current = await runner.inspect(SANDBOX_CORE_IMAGE);
  const built = current.labels?.[CORE_IDENTITY_LABEL];
  if (current.exists && built === identity) return;

  onBuilding();
  const dir = sandboxImageContextDir();
  log.info(
    { image: SANDBOX_CORE_IMAGE, dir, identity, built: built ?? null },
    current.exists
      ? 'sandbox base image out of date, rebuilding'
      : 'sandbox base image missing, building',
  );
  const result = await runner.build({
    contextDir: dir,
    tag: SANDBOX_CORE_IMAGE,
    buildArgs: { ...resolveBuildArgs(), HAIVE_CORE_IDENTITY: identity },
    timeoutMs: BUILD_TIMEOUT_MS,
  });

  if (result.exitCode !== 0) {
    const detail = (result.error ?? result.stderr ?? `exit ${result.exitCode}`).trim().slice(-4000);
    log.error(
      { image: SANDBOX_CORE_IMAGE, dir, exitCode: result.exitCode },
      'sandbox base image build failed',
    );
    throw new ToolOutputError(
      `${SANDBOX_CORE_IMAGE_HEADLINE} — ${SANDBOX_CORE_IMAGE} is built locally from ${dir} ` +
        `and is published to no registry, so "docker image prune" or a fresh checkout removes ` +
        `it and Docker then tries to pull a repository that does not exist, and a release that ` +
        `changes that directory leaves it out of date. Haive tried to rebuild it and the build ` +
        `itself failed. Run "pnpm docker sandbox-build" on the host, then retry this step. ` +
        `Build output:\n${detail}`,
    );
  }

  log.info(
    { image: SANDBOX_CORE_IMAGE, imageId: result.imageId, durationMs: result.durationMs },
    'sandbox base image built',
  );
}

/**
 * Guarantee `haive-cli-sandbox:latest` exists on this host and was built from the current
 * definition (`sandboxCoreIdentity`), building it if not.
 *
 * Pass the image a caller is about to run so a host that pins its own base via
 * SANDBOX_IMAGE is left alone: building ours over an operator's tag would silently replace
 * their image. Callers that need the base by name (a `FROM` line, which ignores
 * SANDBOX_IMAGE) take the default.
 *
 * Present-image callers pay one `docker image inspect` and a read of the build context;
 * nothing is cached across calls because the image can be pruned at any moment, which is
 * the case this exists for.
 */
export function ensureSandboxCoreImage(
  image: string = SANDBOX_CORE_IMAGE,
  runner: DockerRunner = defaultDockerRunner,
  onBuilding?: () => void,
): Promise<void> {
  if (image !== SANDBOX_CORE_IMAGE) return Promise.resolve();
  if (!inFlight) {
    const flight: CoreEnsure = {
      listeners: [],
      result: ensureUnlocked(runner, () => {
        const listeners = flight.listeners;
        flight.listeners = null;
        for (const notify of listeners ?? []) notify();
      }).finally(() => {
        if (inFlight === flight) inFlight = null;
      }),
    };
    inFlight = flight;
  }
  if (onBuilding) {
    if (inFlight.listeners) inFlight.listeners.push(onBuilding);
    else onBuilding();
  }
  return inFlight.result;
}

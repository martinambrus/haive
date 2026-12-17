import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { SHARED_VOLUME, logger, volumeName } from '@haive/shared';
import type { DockerVolumeMount } from './docker-runner.js';
import { SANDBOX_GID, SANDBOX_UID } from './sandbox-identity.js';

const exec = promisify(execFile);
const log = logger.child({ module: 'npm-cache' });

/** Shared npm cache for per-invocation sandboxes.
 *
 *  A cli-exec sandbox is `--rm`, so anything `npx` downloads dies with it and the next
 *  invocation pays the full fetch again. That is not merely slow — it silently broke
 *  browser verification: chrome-devtools-mcp is launched as `npx -y chrome-devtools-mcp@X`,
 *  a cold fetch MEASURED at 111-146s, while the agent gave up looking for its tools at
 *  ~50s and fell back to static analysis while reporting a pass (task de2b313d).
 *
 *  Deliberately a CACHE, not a baked-in version: the chrome-devtools-mcp version is chosen
 *  per repository (`repositories.chrome_devtools_mcp_version`), so pinning one into the
 *  image would take that choice away. Caching keeps every version selectable and makes
 *  each one fast after its first fetch — MEASURED 146s cold, 4s warm. */
export const NPM_CACHE_VOLUME = volumeName(SHARED_VOLUME.npmCache);

/** Where the cache lives inside a container: the warm and purge containers mount the volume
 *  here, and a sandbox keeps its PRIVATE copy here (see `NPM_CACHE_BASE_DIR`). One path for
 *  both, so a tree installed by the warm run is read back from the path it was installed at.
 *
 *  Under /tmp, not at the container root: `/` is root-owned and the sandbox runs as uid 1000,
 *  so it cannot create a directory there (the volume mount used to create it). /tmp is 1777 on
 *  the image's writable layer, which `--rm` reaps with the container. Not under the sandbox
 *  user's home either: the auth-volume machinery already owns paths there, and a bind over
 *  part of it is destructive (see mergeCliMcpIntoTaskVolume). */
export const NPM_CACHE_DIR = '/tmp/haive-npm-cache';

/** Where a sandbox mounts the shared volume, read-only: only the worker's warm path writes
 *  the volume. `NPM_CACHE_SEED_PRELUDE` copies it into `NPM_CACHE_DIR` before the real command
 *  execs, so each invocation gets a private writable cache that dies with its container. */
export const NPM_CACHE_BASE_DIR = '/haive-npm-cache-base';

/** npm reads this env var for its cache location; `npx` inherits it. */
export const NPM_CACHE_ENV = { npm_config_cache: NPM_CACHE_DIR } as const;

export function npmCacheMount(volume: string = NPM_CACHE_VOLUME): DockerVolumeMount {
  return { source: volume, target: NPM_CACHE_BASE_DIR, readOnly: true };
}

/** Shell prelude that seeds the private `NPM_CACHE_DIR` from the read-only base. No `set -e`:
 *  a failed or absent base warns on stderr and the command still runs on an empty private
 *  cache, never on the shared one. MUST end in `; ` so callers can append their own prelude
 *  text. */
export const NPM_CACHE_SEED_PRELUDE = `mkdir -p ${NPM_CACHE_DIR} && cp -a ${NPM_CACHE_BASE_DIR}/. ${NPM_CACHE_DIR}/ 2>/dev/null || echo 'haive: npm cache seed skipped; using an empty private cache' >&2; `;

let ensured = false;

/** Marker recording that the volume has been chowned to the sandbox identity. Keyed on the
 *  uid so changing SANDBOX_UID re-runs the alignment instead of trusting a stale marker. */
const OWNERSHIP_MARKER = `${NPM_CACHE_DIR}/.haive-cache-owner-${SANDBOX_UID}`;

/** An existing base may already hold content a sandbox planted while the volume was still
 *  mounted read-write. The first align after the upgrade empties the volume of everything but
 *  the markers, in the align container; the warm that every invocation already runs then
 *  refills it. Written after the wipe, so a wipe that dies midway runs again next boot. */
const RO_MIGRATION_MARKER = `${NPM_CACHE_DIR}/.haive-cache-ro-migrated`;

/**
 * Give the cache to the uid that actually consumes it.
 *
 * Docker creates a named volume's root as root:root 755, and this volume was previously
 * also POPULATED as root, because the warm run below carried no `--user`. The cli-exec
 * sandbox runs as `node` (SANDBOX_USER, uid 1000, see sandbox-runner), so every `npx` in
 * a real invocation hit `npm error code EACCES` opening `_cacache/tmp` and exited 1.
 *
 * That is not a slow path, it is a dead one: the MCP server never starts, and the CLI
 * reports it as `"status":"failed"` while the two bind-mounted `node` servers next to it
 * connect fine. MEASURED in a live 07 invocation: chrome-devtools failed, filesystem
 * failed (also npx), git pending (uvx), haive-rag and ddev-control connected. The shared
 * cache was introduced to make the browser MCP load in time; unowned, it stopped it
 * loading at all, which is why the original symptom looked unchanged.
 *
 * Runs as root (no `--user`) because chown is what we are here to do, and is skipped after
 * the first success via a marker file, so this costs one container per volume rather than
 * one per worker boot. The same container empties pre-read-only cache content once
 * (RO_MIGRATION_MARKER). Best-effort like everything else here: a failure leaves the old
 * behaviour rather than failing the invocation, and the unwritten marker retries the wipe at
 * the next boot.
 */
async function alignNpmCacheOwnership(image: string): Promise<void> {
  try {
    await exec(
      'docker',
      [
        'run',
        '--rm',
        '-v',
        `${NPM_CACHE_VOLUME}:${NPM_CACHE_DIR}`,
        '--entrypoint',
        'sh',
        image,
        '-c',
        `test -f ${RO_MIGRATION_MARKER} || { find ${NPM_CACHE_DIR} -mindepth 1 -maxdepth 1 ! -path ${OWNERSHIP_MARKER} ! -path ${RO_MIGRATION_MARKER} -exec rm -rf -- {} + && touch ${RO_MIGRATION_MARKER}; }; test -f ${OWNERSHIP_MARKER} || { chown -R ${SANDBOX_UID}:${SANDBOX_GID} ${NPM_CACHE_DIR} && touch ${OWNERSHIP_MARKER}; }`,
      ],
      { timeout: 120_000 },
    );
  } catch (err) {
    log.warn(
      { err },
      'could not align npm cache ownership or empty its pre-read-only content; npx may fail as the sandbox user',
    );
  }
}

/** Create the volume if it does not exist. `docker volume create` is idempotent, so this
 *  is safe to call repeatedly; the flag just avoids the process spawn after the first. */
export async function ensureNpmCacheVolume(image: string): Promise<void> {
  if (ensured) return;
  try {
    await exec('docker', ['volume', 'create', NPM_CACHE_VOLUME], { timeout: 15_000 });
    await alignNpmCacheOwnership(image);
    ensured = true;
  } catch (err) {
    // Not fatal: without the volume the mount below fails and npx falls back to an
    // in-container cache — the old behaviour, slow but working.
    log.warn({ err }, 'could not ensure the shared npm cache volume');
  }
}

/** Package name from an npx spec, i.e. the spec minus any version suffix. Scoped names
 *  keep their leading `@` — only a LATER `@` is a version separator, which is why this
 *  keys on `lastIndexOf` guarded by `> 0` rather than splitting on the first one. */
export function packageNameFromSpec(spec: string): string {
  const at = spec.lastIndexOf('@');
  return at > 0 ? spec.slice(0, at) : spec;
}

/**
 * Drop this package's `_npx` install trees so the next attempt reinstalls from scratch.
 *
 * A truncated install otherwise persists forever: the cache is never validated or expired,
 * so one interrupted fetch poisons every later invocation. MEASURED on the dev cache —
 * `_npx/a3241bba59c344f5` held `@modelcontextprotocol/server-filesystem` with no `zod`
 * installed at all, so the server died with `ERR_MODULE_NOT_FOUND ... zod/v3` on every
 * invocation while a fresh install worked fine.
 *
 * Targeted at trees that actually contain this package rather than wiping all of `_npx`:
 * evicting the chrome-devtools entry as collateral would cost a ~146s cold refetch on the
 * next browser step. Runs as the sandbox identity, which owns the cache since the
 * ownership fix, so no root container is needed.
 */
async function purgeNpxTrees(image: string, pkgSpec: string): Promise<void> {
  const name = packageNameFromSpec(pkgSpec);
  try {
    await exec(
      'docker',
      [
        'run',
        '--rm',
        '--user',
        `${SANDBOX_UID}:${SANDBOX_GID}`,
        '-v',
        `${NPM_CACHE_VOLUME}:${NPM_CACHE_DIR}`,
        '--entrypoint',
        'sh',
        image,
        '-c',
        `for d in ${NPM_CACHE_DIR}/_npx/*/; do [ -e "$d/node_modules/${name}" ] && rm -rf "$d"; done; true`,
      ],
      { timeout: 60_000 },
    );
  } catch (err) {
    log.warn({ err, pkgSpec }, 'could not purge the npx cache tree');
  }
}

/** Populate the shared cache with `pkgSpec` so the sandbox's own `npx` resolves it from
 *  disk instead of the network.
 *
 *  Runs unconditionally rather than tracking what is already cached: warm is ~4s, and a
 *  cache-state check would be a second source of truth to get wrong. The first fetch of
 *  any given version pays the full cost once, then every later invocation is fast.
 *
 *  Best-effort by design. A failure here must never fail the invocation: the agent can
 *  still run, and the MCP server may still start (just slowly) exactly as it did before
 *  this existed. Returns whether the warm succeeded, for logging only. */
export async function warmNpmPackage(
  image: string,
  pkgSpec: string,
  probeArgs: string[] = ['--version'],
  timeoutMs = 240_000,
): Promise<boolean> {
  await ensureNpmCacheVolume(image);
  const started = Date.now();
  const attempt = () =>
    exec(
      'docker',
      [
        'run',
        '--rm',
        // Warm as the identity that will READ this cache. Without it the warm ran as root
        // and left every entry root-owned, which is what made the sandbox's own npx fail.
        '--user',
        `${SANDBOX_UID}:${SANDBOX_GID}`,
        '-v',
        `${NPM_CACHE_VOLUME}:${NPM_CACHE_DIR}`,
        '-e',
        `npm_config_cache=${NPM_CACHE_DIR}`,
        '--entrypoint',
        'npx',
        image,
        '-y',
        pkgSpec,
        ...probeArgs,
      ],
      { timeout: timeoutMs },
    );
  try {
    await attempt();
    log.info({ pkgSpec, ms: Date.now() - started }, 'npm cache warmed');
    return true;
  } catch (firstErr) {
    // The probe RUNS the package, so a failure means either the download failed or the
    // cached tree is unusable — and the second is invisible to any check that only asks
    // whether files exist. Purge and try once more; a genuinely broken package then fails
    // twice and falls through to the old behaviour rather than looping.
    log.warn({ err: firstErr, pkgSpec }, 'npm cache warm failed; purging the tree and retrying');
    await purgeNpxTrees(image, pkgSpec);
    try {
      await attempt();
      log.info({ pkgSpec, ms: Date.now() - started }, 'npm cache warmed after purge');
      return true;
    } catch (err) {
      log.warn(
        { err, pkgSpec, ms: Date.now() - started },
        'npm cache warm failed; the sandbox will fetch on demand',
      );
      return false;
    }
  }
}

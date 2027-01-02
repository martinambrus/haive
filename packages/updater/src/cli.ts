#!/usr/bin/env node
import { readFile, realpath } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import postgres from 'postgres';
import { scrubErrorPaths } from '@haive/shared/logger';
import { configService, encryptionKeyBootDatabase, networkName } from '@haive/shared';
import { CHANNEL_PATTERN, parseReleaseManifest, type ReleaseManifest } from '@haive/shared/release';
import { installId } from '@haive/shared/naming';
import * as dk from './docker.js';
import { readComposeContext } from './compose-context.js';
import {
  addForkRepo,
  classifyBundle,
  inspectScripts,
  requireUnmodifiedBundle,
  stageBundle,
  type InstalledScript,
} from './bundle.js';
import { recogniseLegacyScript } from './legacy-scripts.js';
import { ensureEnvKeys } from './envkeys.js';
import { BundleBackupError, readBundleState } from './bundle-swap.js';
import { UpgradeRefusal } from './refusal.js';
import {
  assertStackLease,
  bindStackLease,
  isLeaseLoss,
  isLeaseUnproven,
  withStackLeaseRecovery,
  withStackLease,
} from './lease-fence.js';
import { cleanupInstallTemps, inInstall, requireRegularInstallFiles } from './install-files.js';
import {
  acquireStackLock,
  describeBusy,
  releaseOnSignal,
  type StackLock,
  type StackLockOptions,
} from './stack-lock.js';
import { attemptVersion, readAttemptInstallFields } from './attempt-fields.js';
import {
  ensureJournal,
  formatAttemptError,
  findLiveRun,
  lastDoneChannel,
  recordRunError,
  recordAttempt,
  startRun,
  tryLock,
} from './journal.js';
import { preflight } from './preflight.js';
import {
  phaseCommit,
  phaseDraining,
  phaseMaintenance,
  phaseMigrate,
  phaseSnapshot,
  phaseVerify,
  readEnvVar,
  recordSnapshot,
  recordBundleBackup,
  resume,
  rollback,
  type UpgradeContext,
} from './run.js';
import { decideResume } from './phases.js';
import {
  channelImagePlan,
  imageFor,
  journalImages,
  prepareImages,
  readImageOverrides,
  readImageSettings,
  requireChannelRegistry,
  type ImageSettings,
} from './images.js';

/**
 * `haive upgrade`.
 *
 * Runs as a ONE-SHOT container that is not part of the compose project it swaps — a process cannot
 * `compose up -d` itself out of existence and survive to verify the result. Two entry points reach
 * this same code: the admin UI (the worker spawns it detached) and a host-side invocation, which is
 * the one that still works when the stack is down.
 */

const EXIT = {
  ok: 0,
  failed: 1,
  usage: 2,
  refused: 3,
  busy: 4,
  rolledBack: 5,
  rollbackFailed: 6,
} as const;

function arg(name: string, fallback?: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  if (i === -1) return fallback;
  const v = process.argv[i + 1];
  return v && !v.startsWith('--') ? v : fallback;
}
const flag = (name: string): boolean => process.argv.includes(`--${name}`);

function emit(event: string, fields: Record<string, unknown> = {}): void {
  console.log(JSON.stringify({ t: new Date().toISOString(), event, ...fields }));
}

/** The closing lines for the person who ran the upgrade. On stderr: stdout stays one JSON object
 *  per line. Names and paths only, never a value from `.env`. */
async function summarize(
  ctx: UpgradeContext,
  outcome: 'done' | 'rolled-back',
  envAdded: string[] = [],
  snapshot?: string,
): Promise<void> {
  // Printed after the outcome is settled, so nothing here may turn a finished run into a failed one.
  try {
    await writeSummary(ctx, outcome, envAdded, snapshot);
  } catch {
    // The JSON lines above already carry the outcome.
  }
}

async function writeSummary(
  ctx: UpgradeContext,
  outcome: 'done' | 'rolled-back',
  envAdded: string[],
  snapshot: string | undefined,
): Promise<void> {
  const { fromVersion: from, target } = ctx;
  if (outcome === 'rolled-back') {
    console.error(
      `\nUpgrade to ${target.version} did not complete and was rolled back: this install runs ${from}.\n` +
        'The reason is in the lines above. Run the upgrade again once it is dealt with.',
    );
    return;
  }
  const changed = [
    'images',
    'database',
    ...(ctx.bundle ? ['compose files'] : []),
    ...(envAdded.length ? [`new .env keys (${envAdded.join(', ')})`] : []),
  ];
  const lines = [
    `\nUpgrade complete: ${from} -> ${target.version}.`,
    `Updated: ${changed.join(', ')}.`,
  ];
  if (ctx.keptScripts?.length)
    lines.push(
      `Left as they are (edited, not recognised or not a regular file): ${ctx.keptScripts.join(', ')}. ` +
        '--replace-modified-bundle replaces an edited one on the NEXT upgrade; re-running this version is refused.',
    );
  if (snapshot)
    lines.push(`Database snapshot from before the upgrade: ${snapshot} (readable by root only).`);
  if (envAdded.includes('MAILPIT_UI_PASSWORD')) {
    // The host path, since /install means nothing outside this container. A summary never fails
    // a finished upgrade, so an unreadable key only loses the directory.
    let hostDir: string | null = null;
    try {
      hostDir = await readEnvVar(ctx.envFile, 'HAIVE_INSTALL_DIR_HOST');
    } catch {
      hostDir = null;
    }
    const envPath = hostDir ? `${hostDir}/.env` : "the install directory's .env";
    lines.push(
      `The mail UI now needs a login: user haive, password is MAILPIT_UI_PASSWORD in ${envPath}`,
    );
  }
  console.error(lines.join('\n'));
}

export function resolveChannel(requested: string | undefined, installed: string): string {
  const channel = installed || 'public';
  if (!CHANNEL_PATTERN.test(channel)) throw new Error('invalid install channel');
  if (requested !== undefined && requested !== channel)
    throw new Error('--channel disagrees with install HAIVE_CHANNEL');
  return channel;
}

/** Set under the lock before recovery and manifest pulls; every Docker subprocess inherits it. */
export function applyInstallDockerConfig(
  settings: Pick<ImageSettings, 'HAIVE_CHANNEL' | 'DOCKER_CONFIG'>,
  installDir: string,
  // Required, never defaulted: a default would re-read the env a previous call overwrote.
  launchDockerConfig: string | undefined,
): void {
  if (!settings.HAIVE_CHANNEL || settings.HAIVE_CHANNEL === 'public') return;
  if (!settings.DOCKER_CONFIG?.startsWith('/') || settings.DOCKER_CONFIG.includes(','))
    throw new Error('channel install requires an absolute DOCKER_CONFIG in .env');
  // The API mounts the host install at /install and explicitly supplies this translation. Judged by
  // the value this process was launched with, since a previous call overwrites the env.
  const mounted = installDir === '/install' && launchDockerConfig === '/install/.docker';
  const hostInstallDir = mounted ? process.env.HAIVE_INSTALL_DIR_HOST : installDir;
  if (!hostInstallDir?.startsWith('/') || hostInstallDir.includes(','))
    throw new Error('channel updater requires an absolute HAIVE_INSTALL_DIR_HOST');
  if (settings.DOCKER_CONFIG !== join(hostInstallDir, '.docker'))
    throw new Error(
      'channel install DOCKER_CONFIG must be the .docker folder inside the host install dir',
    );
  process.env.DOCKER_CONFIG = mounted ? join(installDir, '.docker') : settings.DOCKER_CONFIG;
}

export async function loadManifest(options: {
  manifest?: string;
  manifestImage?: string;
  channelRegistry?: string;
  channel: string;
  version?: string;
  releaseImage?: string;
  registry?: string;
  onBundle?: (payload: Map<string, Buffer>, scripts?: Map<string, Buffer>) => void;
}): Promise<ReleaseManifest> {
  const { manifest: source, manifestImage: image, channel, version } = options;
  if (source && image) throw new Error('--manifest and --manifest-image are mutually exclusive');
  if (channel !== 'public' && !image) throw new Error('channel installs require --manifest-image');
  if (image && !version) throw new Error('--manifest-image requires --version <target>');
  if (!source && !image)
    throw new Error('--manifest <url|path> or --manifest-image <ref> is required');
  if (channel !== 'public') {
    const registry = requireChannelRegistry(options.channelRegistry ?? '');
    if (!image!.startsWith(`${registry}/haive-${channel}-release:`))
      throw new Error('manifest image release repository differs from install channel registry');
  }
  const cleanup = (container: string, error: unknown) => {
    emit('warning', {
      container,
      message: `could not remove release manifest container ${container}: ${scrubErrorPaths(error)}`,
    });
  };
  const loaded = image ? await dk.readReleaseManifestImage(image, cleanup) : undefined;
  let response: Response | undefined;
  const text =
    loaded?.text ??
    (/^https?:\/\//.test(source!)
      ? await (response = await fetch(source!)).text()
      : await readFile(source!, 'utf8'));
  const target = parseReleaseManifest(JSON.parse(text));
  if (target.channel !== channel) throw new Error('manifest channel differs from install channel');
  if (version !== undefined && target.version !== version)
    throw new Error('manifest version differs from requested target version');
  if (target.bundle) {
    if (
      response &&
      (!source?.startsWith('https://') || (response.url && !response.url.startsWith('https://')))
    )
      throw new UpgradeRefusal(
        'bundle-manifest-insecure',
        'release bundle requires an HTTPS manifest URL',
      );
    const payload =
      loaded ??
      (await dk.readReleaseManifestImage(
        options.releaseImage ??
          `${options.registry ?? 'ghcr.io/martinambrus'}/haive-release:${target.version}`,
        cleanup,
        { manifest: target },
      ));
    if (!payload.bundle)
      throw new UpgradeRefusal('bundle-invalid', 'release bundle payload is missing');
    options.onBundle?.(payload.bundle, ...(payload.scripts ? [payload.scripts] : []));
  } else emit('bundle-absent');
  return target;
}

/** A rollback that throws has not undone the upgrade, so the run stays `running` for the next
 *  updater to find and finish. */
async function undo(ctx: UpgradeContext, reason: string): Promise<number> {
  return withStackLeaseRecovery(async () => {
    try {
      await assertStackLease();
      await rollback(ctx, reason);
      return EXIT.rolledBack;
    } catch (err) {
      if (isLeaseLoss(err)) throw err;
      return await rollbackFailed(ctx, err);
    }
  });
}

async function rollbackFailed(ctx: UpgradeContext, err: unknown): Promise<number> {
  return withStackLeaseRecovery(async () => {
    await assertStackLease();
    const message = scrubErrorPaths(err);
    await recordRunError(ctx.sql, ctx.runId, `rollback failed: ${message}`).catch((error) => {
      if (isLeaseLoss(error)) throw error;
    });
    emit('rollback-failed', {
      message,
      next:
        err instanceof BundleBackupError
          ? `restore the missing or invalid bundle backup at ${err.backupDir}, then run \`haive upgrade\` again to finish the rollback`
          : 'run `haive upgrade` again to finish the rollback',
    });
    return EXIT.rollbackFailed;
  });
}

function isChildCleanupRefusal(err: unknown): err is UpgradeRefusal {
  return err instanceof UpgradeRefusal && err.refusal === 'updater-child-cleanup-failed';
}

function installDirectory(): string {
  return arg('install-dir', process.env.HAIVE_INSTALL_DIR ?? '/install')!;
}

/** Before the normal journal client exists, only try an existing table. A connection or
 * insert failure must not replace the original configuration diagnosis or usage exit. */
async function recordStartupFailure(databaseUrl: string, error: unknown): Promise<void> {
  if (flag('check') || flag('dry-plan')) return;
  let sql: ReturnType<typeof postgres> | undefined;
  try {
    sql = postgres(databaseUrl, { max: 1, max_lifetime: 0 });
    const fields = await readAttemptInstallFields(installDirectory());
    // Check and write under the upgrade lock: an updater that starts its run between the two
    // would otherwise be followed by this older failure, and the admin page would show it. A
    // busy lock means another updater is working, so its result is the one to keep. The lock is
    // session-scoped and ends with this connection.
    if (!(await tryLock(sql))) return;
    if (await findLiveRun(sql)) return;
    await recordAttempt(sql, {
      status: 'failed',
      fromVersion: fields.fromVersion,
      channel: fields.channel,
      toVersion: attemptVersion(arg('version')),
      metadata: {},
      error: formatAttemptError(scrubErrorPaths(error), fields.note),
    });
  } catch (err) {
    emit('attempt-record-failed', { message: scrubErrorPaths(err) });
  } finally {
    await sql?.end({ timeout: 5 }).catch(() => {});
  }
}

export async function main(options: { stackLock?: StackLockOptions } = {}): Promise<number> {
  if (flag('manifest') && flag('manifest-image')) {
    emit('error', { message: '--manifest and --manifest-image are mutually exclusive' });
    return EXIT.usage;
  }
  if (arg('manifest-image') && !arg('version')) {
    emit('error', { message: '--manifest-image requires --version <target>' });
    return EXIT.usage;
  }
  const databaseUrl = process.env.DATABASE_URL;
  const redisUrl = process.env.REDIS_URL;
  if ((!databaseUrl || !redisUrl) && !flag('dry-plan')) {
    const message = 'DATABASE_URL and REDIS_URL are required';
    emit('error', { message });
    if (databaseUrl) await recordStartupFailure(databaseUrl, message);
    return EXIT.usage;
  }

  let id: string;
  try {
    id = installId();
  } catch {
    // The naming error quotes the rejected setting.
    const message =
      'Invalid HAIVE_INSTALL_ID. Use 1-32 lowercase letters, digits or underscores, starting with a letter or digit.';
    if (databaseUrl) await recordStartupFailure(databaseUrl, message);
    throw new Error(message);
  }
  try {
    return await withStackLease(() =>
      dk.withOneShotOwner(id, () => upgradeOwned(options), installDirectory()),
    );
  } catch (err) {
    // A lease can also be lost in the final, otherwise best-effort attempt write.
    if (!isLeaseLoss(err)) throw err;
    emit('refused', { refusal: err.refusal, message: scrubErrorPaths(err) });
    return EXIT.refused;
  }
}

async function upgradeOwned(options: { stackLock?: StackLockOptions }): Promise<number> {
  const databaseUrl = process.env.DATABASE_URL;
  const redisUrl = process.env.REDIS_URL;
  const installDir = installDirectory();
  const registry = arg('registry', process.env.HAIVE_REGISTRY ?? 'ghcr.io/martinambrus')!;
  const apiUrl = arg('api-url', process.env.HAIVE_API_URL ?? 'http://api:3001')!;
  // The one-shot containers this updater runs (migrate, destructive data migrations) join this
  // network to reach postgres by name. A literal `haive-network` here made them join the DEFAULT
  // install's network on a namespaced install — MEASURED: the migrate container resolved `postgres`
  // to a different install's database and died on `password authentication failed`, which the
  // health gate then correctly rolled back. The install id reaches this process as an env var set
  // by whoever launched it.
  const network = arg('network', process.env.HAIVE_NETWORK ?? networkName('network'))!;
  // As the DAEMON sees it. Defaults to the container-side path only because a host-run updater has
  // one view; a containerised one must be told, or the snapshot lands somewhere nobody looks.
  const snapshotDir = arg(
    'snapshot-host-dir',
    process.env.HAIVE_SNAPSHOT_HOST_DIR ?? arg('snapshot-dir', '/snapshots'),
  )!;
  const pgVolume = arg('postgres-volume', process.env.HAIVE_POSTGRES_VOLUME ?? '')!;
  const envFile = `${installDir}/.env`;
  const compose = await readComposeContext(installDir).catch(async (error: unknown) => {
    if (databaseUrl) await recordStartupFailure(databaseUrl, error);
    throw error;
  });

  let channel = 'public';
  const launchDockerConfig = process.env.DOCKER_CONFIG;
  const readInstall = async () => {
    const imageSettings = await readImageSettings(envFile);
    channel = resolveChannel(undefined, imageSettings.HAIVE_CHANNEL);
    resolveChannel(arg('channel'), channel);
    const manifestOptions = {
      manifest: arg('manifest'),
      manifestImage: arg('manifest-image'),
      channelRegistry: imageSettings.HAIVE_CHANNEL_REGISTRY,
      channel,
      version: arg('version'),
      releaseImage: arg('release-image'),
      registry,
    };
    // Recovery needs no target, so a missing one is refused only where a target is read.
    const missingTarget = (): string | undefined =>
      channel !== 'public' && !manifestOptions.manifestImage
        ? 'channel installs require --manifest-image'
        : !manifestOptions.manifest && !manifestOptions.manifestImage
          ? '--manifest <url|path> or --manifest-image <ref> is required'
          : undefined;
    applyInstallDockerConfig(imageSettings, installDir, launchDockerConfig);

    return { imageSettings, manifestOptions, missingTarget };
  };

  // The dry plan reads no journal. Normal starts recover an interrupted run before fetching a target.
  if (flag('dry-plan')) {
    const { imageSettings, manifestOptions, missingTarget } = await readInstall();
    if (channel === 'public') {
      emit('error', { message: '--dry-plan requires a channel install' });
      return EXIT.usage;
    }
    const usage = missingTarget();
    if (usage) {
      emit('error', { message: usage });
      return EXIT.usage;
    }
    const channelTarget = await loadManifest(manifestOptions);
    emit('image-plan', {
      channel,
      version: channelTarget.version,
      ...channelImagePlan(channelTarget.version, imageSettings, channelTarget.images),
    });
    return EXIT.ok;
  }

  // A history-only insert can use an existing table even if configuration boot or
  // lock acquisition fails. A failed journal bootstrap itself must not be retried.
  let journalFailed = false;
  let stackLock: StackLock | undefined;
  let stopSignals: (() => Promise<void> | undefined) | undefined;
  // A failure before the first live-run read must not look like a confirmed idle journal.
  let hasRun: boolean | undefined;
  let errorRunId: string | undefined;
  let fromVersion = 'unknown';
  let installFieldsStarted = false;
  let toVersion = attemptVersion(arg('version'));
  let envAdded: string[] = [];
  let terminal:
    | {
        status: 'refused' | 'failed';
        error: string;
        metadata: { refusal?: string; envAdded?: string[] };
      }
    | undefined;
  const report = (event: string, fields: Record<string, unknown> = {}) => {
    if (event === 'refused' || event === 'error') {
      const message = scrubErrorPaths(fields.message ?? 'unknown error');
      fields = { ...fields, message };
      terminal = {
        status: event === 'refused' ? 'refused' : 'failed',
        error: message,
        metadata: {
          ...(typeof fields.refusal === 'string' ? { refusal: fields.refusal } : {}),
          ...(envAdded.length ? { envAdded } : {}),
        },
      };
    }
    emit(event, fields);
  };
  const sql = postgres(databaseUrl!, { max: 1, max_lifetime: 0 });
  try {
    // Drizzle rewires postgres.js codecs; keep boot's client separate from the journal's.
    let bootSql: ReturnType<typeof postgres> | undefined;
    try {
      await configService.initialize(redisUrl!, () =>
        encryptionKeyBootDatabase(
          (bootSql ??= postgres(databaseUrl!, { max: 1, max_lifetime: 0 })),
        ),
      );
    } finally {
      await bootSql?.end({ timeout: 5 });
    }
    try {
      await ensureJournal(sql);
    } catch (err) {
      journalFailed = true;
      // A killed snapshot can leave PostgreSQL stopped before either lock or the child check.
      // Classify by stable codes only; key-boot and other journal diagnoses must pass through.
      const code = (err as NodeJS.ErrnoException | null)?.code;
      if (
        err instanceof UpgradeRefusal ||
        typeof code !== 'string' ||
        !/^(?:ECONNREFUSED|ENOTFOUND|EAI_AGAIN|ETIMEDOUT|CONNECT_TIMEOUT|CONNECTION_[A-Z_]+|08[0-9A-Z]{3}|57P0[0-9])$/.test(
          code,
        )
      )
        throw err;
      throw new UpgradeRefusal(
        'updater-bootstrap-failed',
        `could not bootstrap updater journal (${code}); an interrupted snapshot may have left PostgreSQL stopped; ` +
          'check for and remove surviving updater one-shot containers for this install ' +
          '(labels org.haive.updater.attempt and org.haive.updater.role) before starting PostgreSQL again; ' +
          'then check PostgreSQL availability and retry',
      );
    }

    // One upgrade at a time. The lock guards concurrency; the journal's partial unique index is
    // what survives a crashed updater, and is why an interrupted run is FOUND rather than raced.
    if (!(await tryLock(sql))) {
      emit('error', { message: 'another upgrade holds the lock' });
      return EXIT.busy;
    }

    // This first read only decides whether the stack lock applies: a read-only check with no live
    // run changes nothing and never contends for it.
    let live = await findLiveRun(sql);
    hasRun = live !== null;
    if (live || !flag('check')) {
      const outcome = await acquireStackLock(installDir, { onEvent: emit, ...options.stackLock });
      if (outcome.status === 'busy')
        throw new UpgradeRefusal('install-locked', describeBusy(outcome));
      if (outcome.status === 'held') {
        stackLock = outcome.lock;
        bindStackLease(() => outcome.lock.assertOwned());
        stopSignals = releaseOnSignal(stackLock, process.exit, ['SIGTERM'], {
          beforeRelease: dk.oneShotSignalCleanup(),
          onError: (err) => emit('updater-child-cleanup-failed', { message: scrubErrorPaths(err) }),
        });
      }
      // Waiting for the lock can outlast what the first read saw: the snapshot's database restart
      // ends the first updater's session lock, so a second updater can pass it and wait while the
      // first finishes its run. Only a read under the lock is current. Recovery and the cleanup
      // below use it alone, so a finished run is never resumed or rolled back.
      live = await findLiveRun(sql);
      hasRun = live !== null;
    }
    errorRunId = live?.id;
    await requireRegularInstallFiles(installDir);
    if (live || !flag('check')) {
      await assertStackLease();
      await cleanupInstallTemps(installDir);
    }
    fromVersion = (await readEnvVar(envFile, 'HAIVE_VERSION')) ?? 'unknown';
    const { imageSettings, manifestOptions, missingTarget } = await readInstall();
    installFieldsStarted = true;
    // Use the same Docker config as the children we are about to launch, while still under the
    // install lock and before recovery, image preparation or any volume/database upgrade work.
    if (live || !flag('check')) await dk.requireNoRunningOneShots();

    // An interrupted run is finished or undone before anything new is considered. Starting a
    // second upgrade over a half-finished one is the one thing that must never happen.
    if (live) {
      const ctx: UpgradeContext = {
        sql,
        runId: live.id,
        compose,
        envFile,
        snapshotHostDir: snapshotDir,
        fromVersion: live.fromVersion,
        // Recovery only rolls back or finishes commit; neither repeats the health gate.
        // This journal-derived context is not a fetched manifest: recovery never reads its head,
        // so a missing one must not block a rollback.
        target: {
          manifestVersion: 1,
          version: live.toVersion,
          channel: live.channel,
          builtAt: live.startedAt.toISOString(),
          minFrom: '0.0.0',
          migrationHead: String(live.metadata.migrationHead ?? ''),
          contracts: false,
          images: {},
        },
        registry:
          typeof live.metadata.imageRegistry === 'string' ? live.metadata.imageRegistry : registry,
        previousImages: journalImages(live.metadata.previousImages),
        targetImages: journalImages(live.metadata.targetImages),
        bundle: readBundleState(live.metadata.bundle),
        keptScripts: Array.isArray(live.metadata.keptScripts)
          ? live.metadata.keptScripts.map(String)
          : [],
        apiUrl,
        postgresVolume: pgVolume,
        network,
        drainDeadlineMs: 0,
        forceDrain: true,
        log: emit,
      };
      try {
        const recover = async () => {
          await assertStackLease();
          await resume(ctx, live.phase);
        };
        if (decideResume(live.phase).action === 'reverse') await withStackLeaseRecovery(recover);
        else await recover();
        const { envAdded: added, snapshot } = live.metadata;
        await summarize(
          ctx,
          decideResume(live.phase).action === 'reverse' ? 'rolled-back' : 'done',
          Array.isArray(added) ? added.map(String) : [],
          typeof snapshot === 'string' ? snapshot : undefined,
        );
      } catch (err) {
        await withStackLeaseRecovery(assertStackLease);
        if (
          isLeaseLoss(err) ||
          isChildCleanupRefusal(err) ||
          decideResume(live.phase).action !== 'reverse'
        )
          throw err;
        return await rollbackFailed(ctx, err);
      }
      return EXIT.ok;
    }

    const recordedChannel = await lastDoneChannel(sql);
    const changeChannel = arg('change-channel');
    if (flag('change-channel')) {
      if (!changeChannel || !CHANNEL_PATTERN.test(changeChannel)) {
        report('error', { message: '--change-channel requires a valid recorded channel name' });
        return EXIT.usage;
      }
      if (recordedChannel === null || recordedChannel === channel) {
        report('error', {
          message:
            '--change-channel requires a recorded channel different from the current channel',
        });
        return EXIT.usage;
      }
    }
    if (
      recordedChannel !== null &&
      recordedChannel !== channel &&
      changeChannel !== recordedChannel
    ) {
      report('refused', {
        refusal: 'channel-changed',
        message:
          `upgrade journal records channel ${recordedChannel}, but the resolved channel is ${channel}; ` +
          `use --change-channel ${recordedChannel} to acknowledge the move`,
      });
      return EXIT.refused;
    }

    const usage = missingTarget();
    if (usage) {
      report('error', { message: usage });
      return EXIT.usage;
    }
    let payload: Map<string, Buffer> | undefined;
    let scriptPayload: Map<string, Buffer> | undefined;
    const target = await loadManifest({
      ...manifestOptions,
      onBundle: (files, scripts) => {
        payload = files;
        scriptPayload = scripts;
      },
    });
    toVersion = attemptVersion(target.version);

    if (channel !== 'public') channelImagePlan(target.version, imageSettings, target.images);

    const previousImages = await readImageOverrides(envFile, imageSettings);
    if (channel !== 'public' && Object.values(previousImages).some((ref) => !ref)) {
      report('refused', {
        refusal: 'rollback-images-missing',
        message: 'channel install has no pinned current images',
      });
      return EXIT.refused;
    }
    const currentImages = (['api', 'worker', 'web'] as const).map((s) =>
      imageFor(s, fromVersion, registry, previousImages),
    );
    const check = preflight({
      currentVersion: fromVersion,
      target,
      localImages: await dk.localImages(
        channel !== 'public' || Object.values(previousImages).some((ref) => ref.includes('@')),
      ),
      currentImages,
      freeBytes: Number(arg('free-bytes', String(Number.MAX_SAFE_INTEGER))),
      snapshotBytes: Number(arg('snapshot-bytes', '0')),
    });
    if (!check.ok) {
      report('refused', { refusal: check.refusal, message: check.message });
      return EXIT.refused;
    }
    let scripts: InstalledScript[] = [];
    if (target.bundle) {
      const classification = await classifyBundle(compose, target.bundle);
      requireUnmodifiedBundle(classification, flag('replace-modified-bundle'));
      const release = target.bundle.scripts;
      if (release)
        scripts = await inInstall(compose.dir, async (root) => {
          const record = await root.read('.haive-bundle.json');
          return inspectScripts(root, release, record?.bytes.toString('utf8'));
        });
      report('bundle-classified', {
        ...classification,
        replaceModifiedBundle: flag('replace-modified-bundle'),
        ...(scripts.length
          ? { scripts: Object.fromEntries(scripts.map((s) => [s.name, s.verdict])) }
          : {}),
      });
      // Check all required keys now, without generating or changing files. Actual additions follow
      // the --check return, and still precede startRun and the first hold.
      await ensureEnvKeys(envFile, target.bundle.env, { check: true });
    }
    report('preflight-ok', { from: fromVersion, to: target.version });

    // `--check` stops here, having changed nothing. This is also where a support conversation
    // should begin.
    if (flag('check')) {
      if (channel !== 'public')
        report('image-plan', channelImagePlan(target.version, imageSettings, target.images));
      return EXIT.ok;
    }

    let pullCompose = compose;
    if (target.bundle) {
      await assertStackLease();
      pullCompose = await stageBundle(compose, target.bundle, payload!, scriptPayload);
      await assertStackLease();
      envAdded = await ensureEnvKeys(envFile, target.bundle.env, { emit: report });
      const haive = scripts.find((s) => s.name === 'haive')?.file;
      const repo = haive && recogniseLegacyScript('haive', haive.bytes).repo;
      if (repo && (await addForkRepo(compose.dir, repo))) {
        envAdded = [...envAdded, 'HAIVE_REPO'];
        report('env-added', { envAdded: ['HAIVE_REPO'] });
      }
    }
    // Pull BEFORE any hold is applied. Generated keys intentionally remain after a later failure.
    await assertStackLease();
    const targetImages = await prepareImages(
      pullCompose,
      envFile,
      target.version,
      registry,
      imageSettings,
      channel !== 'public' ? target.images : undefined,
    );
    if (target.bundle)
      await dk.validateCompose(pullCompose, {
        ...process.env,
        HAIVE_VERSION: target.version,
        HAIVE_REGISTRY: registry,
        ...targetImages,
      });
    report('pulled', { version: target.version });

    const keptScripts = scripts
      .filter(
        (s) =>
          s.verdict === 'not-regular' ||
          (s.verdict === 'modified' && !flag('replace-modified-bundle')),
      )
      .map((s) => s.name);
    await assertStackLease();
    const runId = await startRun(sql, {
      fromVersion,
      toVersion: target.version,
      channel: target.channel,
      metadata: {
        migrationHead: target.migrationHead,
        imageRegistry: registry,
        previousImages,
        targetImages,
        ...(target.bundle
          ? { envAdded, replaceModifiedBundle: flag('replace-modified-bundle') }
          : {}),
        ...(keptScripts.length ? { keptScripts } : {}),
      },
    });

    hasRun = true;
    errorRunId = runId;
    const ctx: UpgradeContext = {
      sql,
      runId,
      compose,
      envFile,
      snapshotHostDir: snapshotDir,
      fromVersion,
      target,
      registry,
      previousImages,
      targetImages,
      replaceModified: flag('replace-modified-bundle'),
      keptScripts,
      apiUrl,
      postgresVolume: pgVolume,
      network,
      drainDeadlineMs: Number(arg('drain-timeout', '1800')) * 1000,
      forceDrain: flag('force'),
      log: emit,
    };

    let verifyFailed = false;
    let snapshot: string | undefined;
    const undoAndSummarize = async (reason: string) => {
      const result = await undo(ctx, reason);
      if (result === EXIT.rolledBack) await summarize(ctx, 'rolled-back');
      return result;
    };
    try {
      await assertStackLease();
      await recordBundleBackup(ctx);
      await assertStackLease();
      await phaseDraining(ctx);
      await assertStackLease();
      await phaseMaintenance(ctx);
      if (pgVolume) {
        await assertStackLease();
        const file = await phaseSnapshot(ctx);
        await assertStackLease();
        await recordSnapshot(ctx, file);
        snapshot = join(snapshotDir, file);
      } else {
        report('snapshot-skipped', { reason: 'no --postgres-volume given' });
      }
      await assertStackLease();
      await phaseMigrate(ctx);

      await assertStackLease();
      verifyFailed = !(await phaseVerify(ctx));
    } catch (err) {
      // A failed child cleanup leaves a possible writer alive: keep the run for recovery instead
      // of rolling back concurrently with it. The next holder checks its labels before recovery.
      await withStackLeaseRecovery(assertStackLease);
      if (isLeaseLoss(err) || isChildCleanupRefusal(err)) throw err;
      const message = scrubErrorPaths(err);
      report('error', { message });
      // Anything that throws before commit is reversible by construction; say so and undo it
      // rather than leaving the install held.
      const result = await undoAndSummarize(message);
      if (isLeaseUnproven(err) && result === EXIT.rolledBack) {
        report('refused', { refusal: err.refusal, message });
        return EXIT.refused;
      }
      return result;
    }
    if (verifyFailed) {
      return await undoAndSummarize('the new containers never reported the target version');
    }
    // Past the point of no return (`decideResume`): the run stays at `commit`, and the next run
    // resumes it forward rather than restoring old images onto data already changed.
    try {
      await assertStackLease();
      await phaseCommit(ctx);
      await summarize(ctx, 'done', envAdded, snapshot);
      return EXIT.ok;
    } catch (err) {
      await withStackLeaseRecovery(assertStackLease);
      if (isLeaseLoss(err) || isLeaseUnproven(err) || isChildCleanupRefusal(err)) throw err;
      const message = scrubErrorPaths(err);
      report('error', { message, phase: 'commit', next: 'run the updater again to finish it' });
      return EXIT.failed;
    }
  } catch (err) {
    try {
      await withStackLeaseRecovery(assertStackLease);
    } catch (loss) {
      err = loss;
    }
    const message = scrubErrorPaths(err);
    if (err instanceof UpgradeRefusal) {
      if (errorRunId && isChildCleanupRefusal(err)) {
        await recordRunError(sql, errorRunId, message).catch((error) => {
          if (isLeaseLoss(error)) throw error;
        });
      }
      report('refused', { refusal: err.refusal, message });
      return EXIT.refused;
    }
    terminal = {
      status: 'failed',
      error: message,
      metadata: envAdded.length ? { envAdded } : {},
    };
    throw err;
  } finally {
    try {
      // Keep a result already decided after the final mutation. A loss encountered by an
      // attempt writer still propagates below; release itself is a no-op for a lost holder.
      if (
        !journalFailed &&
        !hasRun &&
        !flag('check') &&
        terminal &&
        !stackLock?.lost &&
        terminal.metadata.refusal !== 'stack-lock-lost'
      ) {
        const attempt = terminal;
        try {
          const fields = installFieldsStarted
            ? { fromVersion, channel }
            : await readAttemptInstallFields(installDir);
          await withStackLeaseRecovery(async () => {
            await assertStackLease();
            // Without a run read, this updater may not hold the upgrade lock yet: take it (or skip
            // when busy) so a run started meanwhile is never followed by this older attempt.
            if (hasRun === undefined && (!(await tryLock(sql)) || (await findLiveRun(sql)))) return;
            await recordAttempt(sql, {
              fromVersion: fields.fromVersion,
              toVersion,
              channel: fields.channel,
              ...attempt,
              error: formatAttemptError(attempt.error, fields.note),
            });
          });
        } catch (err) {
          if (isLeaseLoss(err)) throw err;
          emit('attempt-record-failed', { message: scrubErrorPaths(err) });
        }
      }
    } finally {
      // A child can settle while SIGTERM cleanup is still running. Join it before releasing.
      await stopSignals?.();
      await stackLock?.release();
      await sql.end({ timeout: 5 }).catch(() => {});
    }
  }
}

if (
  process.argv[1] &&
  (await realpath(process.argv[1]).catch(() => undefined)) ===
    (await realpath(fileURLToPath(import.meta.url)))
) {
  try {
    process.exit(await main());
  } catch (err) {
    emit('error', { message: scrubErrorPaths(err) });
    process.exit(EXIT.failed);
  }
}

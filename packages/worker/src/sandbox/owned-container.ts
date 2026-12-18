import { randomUUID } from 'node:crypto';
import {
  CONTAINER_FAMILY,
  DEFAULT_INSTALL_ID,
  INSTALL_LABEL,
  dashPrefix,
  installId,
} from '@haive/shared';
import type { DockerRunOpts, DockerRunResult, spawnAndCollect } from './docker-runner.js';
import type {
  ExecutionLifecycleEvent,
  OwnedCleanupEvidence,
} from '../cli-executor/execution-control.js';

const CONTAINER_STATES = new Set([
  'created',
  'running',
  'paused',
  'restarting',
  'removing',
  'exited',
  'dead',
]);
const FULL_ID = /^[a-f0-9]{64}$/;
const OWNED_NAME = /^[a-z0-9][a-z0-9_-]{0,127}$/;

export const OWNED_CREATE_TIMEOUT_MS = 30_000;
export const OWNED_CONNECT_TIMEOUT_MS = 15_000;
export const OWNED_CLEANUP_TIMEOUT_MS = 15_000;
export const OWNED_KILL_GRACE_MS = 1000;
export const OWNED_LOCAL_DEADLINE_MS = 120_000;
const MAX_TIMER_MS = 2_147_483_647;
const FENCE_STOPPED = Symbol('fence-stopped');

export interface OwnedContainerLimits {
  createTimeoutMs?: number;
  connectTimeoutMs?: number;
  localDeadlineMs?: number;
}

/** Opt-in supervised branch of the shared Docker runner. No prefix cleanup, volume work or retry. */
export async function runOwnedContainer(
  opts: DockerRunOpts,
  flags: string[],
  collect: typeof spawnAndCollect,
  limits: OwnedContainerLimits = {},
): Promise<DockerRunResult> {
  const supervision = opts.supervision!;
  const owner = supervision.installId;
  if (!owner || owner === DEFAULT_INSTALL_ID || installId({ HAIVE_INSTALL_ID: owner }) !== owner)
    throw new Error('Owned invocation requires an explicit nondefault install label');
  if (opts.labels?.[INSTALL_LABEL] !== undefined && opts.labels[INSTALL_LABEL] !== owner)
    throw new Error('Conflicting owned invocation install label');
  const cleanupMs = supervision.cleanupTimeoutMs ?? OWNED_CLEANUP_TIMEOUT_MS;
  const graceMs = supervision.killGraceMs ?? OWNED_KILL_GRACE_MS;
  if (![cleanupMs, graceMs].every((n) => Number.isSafeInteger(n) && n > 0 && n <= MAX_TIMER_MS))
    throw new Error('Invalid owned invocation cleanup bound');
  // Duplicate identical ownership flags are unnecessary; conflicting ones were refused above.
  const installFlag = `${INSTALL_LABEL}=${owner}`;
  const labelIndex = flags.lastIndexOf(installFlag);
  if (labelIndex !== flags.indexOf(installFlag)) flags.splice(labelIndex - 1, 2);
  const prefix = dashPrefix({ HAIVE_INSTALL_ID: owner });
  const supplied = supervision.containerName;
  if (
    supplied !== undefined &&
    (!supplied.startsWith(prefix) || supplied === prefix || !OWNED_NAME.test(supplied))
  )
    throw new Error("Owned invocation container name is not the owner install's");
  const name = supplied ?? `${prefix}${CONTAINER_FAMILY.cli}-${randomUUID()}`;
  let id: string | undefined;
  let createIssued = false;
  let fenceGone = false;
  const setupLifecycle = (event: ExecutionLifecycleEvent) => {
    if (event.type === 'deadline' || event.type === 'cancel' || event.type === 'overflow')
      opts.onLifecycle?.(event);
  };
  const enclosing = opts.deadline;
  const now = () => (enclosing ? enclosing.now() : performance.now());
  const localBound =
    opts.timeoutMs === undefined
      ? enclosing
        ? Infinity
        : now() + (limits.localDeadlineMs ?? OWNED_LOCAL_DEADLINE_MS)
      : now() + opts.timeoutMs;
  const deadline = { atMs: Math.min(enclosing?.atMs ?? Infinity, localBound), now };
  if (
    !Number.isFinite(deadline.atMs) ||
    !Number.isFinite(now()) ||
    deadline.atMs - now() > MAX_TIMER_MS
  )
    throw new Error('Invalid owned invocation deadline');
  const stopped = () => opts.signal?.aborted || deadline.now() >= deadline.atMs;
  const empty = (): DockerRunResult => ({
    exitCode: null,
    stdout: '',
    stderr: '',
    durationMs: 0,
    timedOut: !opts.signal?.aborted && stopped() === true,
  });
  const metadata = () => ({ id, name, installId: owner });
  const command = (args: string[]) =>
    collect('docker', args, {
      timeoutMs: cleanupMs,
      supervision,
      maxOutputBytes: 1024 * 1024,
    });
  type Probe =
    | { state: 'absent' }
    | { state: 'unknown' }
    | { state: 'unowned' }
    | { state: 'owned'; id: string };
  const probe = async (): Promise<Probe> => {
    const filters = [`name=^/${name}$`, ...(id ? [`id=${id}`] : [])];
    let found: string | undefined;
    for (const filter of filters) {
      const listing = await command([
        'ps',
        '-a',
        '--no-trunc',
        '--filter',
        filter,
        '--format',
        `{{.ID}}\t{{.Names}}\t{{.Label "${INSTALL_LABEL}"}}\t{{.State}}`,
      ]);
      if (
        listing.exitCode !== 0 ||
        listing.timedOut ||
        listing.error ||
        listing.clientClosed === false
      )
        return { state: 'unknown' };
      for (const line of listing.stdout.split('\n').filter(Boolean)) {
        const parts = line.split('\t');
        const [listedId, listedName, label, state] = parts;
        if (
          parts.length !== 4 ||
          !listedId ||
          !FULL_ID.test(listedId) ||
          !state ||
          !CONTAINER_STATES.has(state)
        )
          return { state: 'unknown' };
        // Docker filters are not the authority: identity and owner must match exactly.
        if (listedId !== id && listedName !== name) return { state: 'unknown' };
        if (label !== owner || listedName !== name || (id && listedId !== id))
          return { state: 'unowned' };
        if (found && found !== listedId) return { state: 'unknown' };
        found = listedId;
      }
    }
    return found ? { state: 'owned', id: found } : { state: 'absent' };
  };
  let cleaning: Promise<OwnedCleanupEvidence> | undefined;
  const cleanup = () =>
    (cleaning ??= (async (): Promise<OwnedCleanupEvidence> => {
      try {
        const before = await probe();
        if (before.state === 'unknown')
          return { status: 'unknown', ...metadata(), reason: 'listing-unverifiable' };
        if (before.state === 'unowned')
          return { status: 'failed', ...metadata(), reason: 'ownership-refused' };
        if (before.state === 'absent')
          return {
            status: id ? 'verified-absent' : 'unknown',
            ...metadata(),
            ...(id ? {} : { reason: 'create-unacknowledged' }),
          };
        const ownedId = before.id;
        id = ownedId;
        await command(['kill', '--signal', 'SIGTERM', ownedId]);
        const removed = await command(['rm', '-f', ownedId]);
        if (removed.exitCode !== 0 || removed.timedOut || removed.clientClosed === false) {
          await command(['kill', '--signal', 'SIGKILL', ownedId]);
          await command(['rm', '-f', ownedId]);
        }
        const after = await probe();
        return {
          status:
            after.state === 'absent'
              ? 'verified-absent'
              : after.state === 'unknown'
                ? 'unknown'
                : 'failed',
          ...metadata(),
          ...(after.state === 'absent' ? {} : { reason: 'removal-unverified' }),
        };
      } catch {
        return { status: 'unknown', ...metadata(), reason: 'cleanup-rejected' };
      }
    })());
  if (stopped()) return empty();
  const setupFailed = (setup: DockerRunResult, phase: string): DockerRunResult => ({
    ...setup,
    stdout: '',
    error: setup.error ?? `Owned container ${phase} was not verified`,
  });
  let result: DockerRunResult = empty();
  let abortCleanup: (() => void) | undefined;
  try {
    const attach = opts.interactive === true || typeof opts.stdinPrompt === 'string';
    let issued: Promise<DockerRunResult> | undefined;
    const create = () => {
      if (fenceGone || stopped()) return Promise.resolve(empty());
      opts.onLifecycle?.({ type: 'creating' });
      if (fenceGone || stopped()) return Promise.resolve(empty());
      createIssued = true;
      return (issued = collect(
        'docker',
        ['create', ...(attach ? ['-i'] : []), '--name', name, ...flags, opts.image, ...opts.cmd],
        {
          timeoutMs: Math.min(
            limits.createTimeoutMs ?? OWNED_CREATE_TIMEOUT_MS,
            Math.max(0, deadline.atMs - deadline.now()),
          ),
          deadline,
          supervision,
          onLifecycle: setupLifecycle,
          env: Object.fromEntries(
            (opts.privateEnvNames ?? []).map((key) => [key, opts.env?.[key] ?? '']),
          ),
        },
      ));
    };
    // A fence that never grants must not outlive the deadline or a cancel. A late grant runs
    // `create`, which refuses once stopped, so it creates nothing. A grant that issued
    // `docker create` before the stop is settled (bounded by its own timeout), so cleanup sees
    // the container it made.
    let stopWaiting: (() => void) | undefined;
    let fenceTimer: ReturnType<typeof setTimeout> | undefined;
    const fenceStopped = new Promise<typeof FENCE_STOPPED>((resolve) => {
      stopWaiting = () => {
        fenceGone = true;
        resolve(FENCE_STOPPED);
      };
      opts.signal?.addEventListener('abort', stopWaiting, { once: true });
      fenceTimer = setTimeout(stopWaiting, Math.max(0, deadline.atMs - deadline.now()));
      if (opts.signal?.aborted) stopWaiting();
    });
    let created: DockerRunResult | null | typeof FENCE_STOPPED;
    try {
      if (opts.guardCreate) {
        const fence = opts.guardCreate(create);
        fence.catch(() => undefined);
        created = await Promise.race([fence, fenceStopped]);
      } else created = await create();
    } finally {
      clearTimeout(fenceTimer);
      if (stopWaiting) opts.signal?.removeEventListener('abort', stopWaiting);
    }
    if (created === FENCE_STOPPED) {
      if (!issued) return (result = { ...empty(), timedOut: !opts.signal?.aborted });
      created = await issued;
    }
    if (!created) return result;
    result = created;
    const returnedId = created.stdout.trim();
    if (FULL_ID.test(returnedId)) id = returnedId;
    if (
      created.exitCode !== 0 ||
      created.timedOut ||
      created.error ||
      created.clientClosed === false ||
      !id
    )
      return (result = setupFailed(created, 'create'));

    opts.onLifecycle?.({ type: 'created', id, name, installId: owner });
    if (stopped()) return (result = empty());
    for (const network of opts.connectNetworks ?? []) {
      if (stopped()) return (result = empty());
      const connected = await collect('docker', ['network', 'connect', network, id], {
        timeoutMs: Math.min(
          limits.connectTimeoutMs ?? OWNED_CONNECT_TIMEOUT_MS,
          Math.max(0, deadline.atMs - deadline.now()),
        ),
        deadline,
        supervision,
        signal: opts.signal,
        onLifecycle: setupLifecycle,
      });
      if (
        connected.exitCode !== 0 ||
        connected.timedOut ||
        connected.error ||
        connected.clientClosed === false
      )
        return (result = setupFailed(connected, 'network connect'));
    }
    if (stopped()) return (result = empty());
    abortCleanup = () => {
      void cleanup();
    };
    opts.signal?.addEventListener('abort', abortCleanup, { once: true });
    if (opts.beforeStart) {
      // Raced against the deadline and the abort like the create fence: a hook that never settles
      // must not hold the invocation past its deadline, and either stop reaches the cleanup below.
      const hook = (async () => opts.beforeStart!({ id: id!, name }))().then(
        () => 'ok' as const,
        () => 'failed' as const,
      );
      let stopHook: (() => void) | undefined;
      let hookTimer: ReturnType<typeof setTimeout> | undefined;
      const hookStopped = new Promise<typeof FENCE_STOPPED>((resolve) => {
        stopHook = () => resolve(FENCE_STOPPED);
        opts.signal?.addEventListener('abort', stopHook, { once: true });
        hookTimer = setTimeout(stopHook, Math.max(0, deadline.atMs - deadline.now()));
        if (opts.signal?.aborted) stopHook();
      });
      let outcome: 'ok' | 'failed' | typeof FENCE_STOPPED;
      try {
        outcome = await Promise.race([hook, hookStopped]);
      } finally {
        clearTimeout(hookTimer);
        if (stopHook) opts.signal?.removeEventListener('abort', stopHook);
      }
      if (outcome === FENCE_STOPPED)
        return (result = { ...empty(), timedOut: !opts.signal?.aborted });
      if (outcome === 'failed')
        return (result = { ...setupFailed(created, 'pre-start check'), exitCode: null });
      if (stopped()) return (result = empty());
    }
    result = await collect(
      'docker',
      ['start', '--attach', ...(attach ? ['--interactive'] : []), id],
      {
        timeoutMs: Math.max(0, deadline.atMs - deadline.now()),
        deadline,
        supervision,
        signal: opts.signal,
        maxOutputBytes: opts.maxOutputBytes,
        onOutputBytes: opts.onOutputBytes,
        onStdoutChunk: opts.onStdoutChunk,
        onStderrChunk: opts.onStderrChunk,
        onLifecycle: opts.onLifecycle,
        interactive: opts.interactive,
        stdinPrompt: opts.stdinPrompt,
        stdinInitial: opts.stdinInitial,
        onStdinWritable: opts.onStdinWritable,
      },
    );
    return result;
  } finally {
    if (abortCleanup) opts.signal?.removeEventListener('abort', abortCleanup);
    // Mutate the returned result only after the model outcome was captured. Never throw here.
    if (createIssued) result.cleanup = await cleanup();
    if (result.clientClosed === false)
      result.cleanup = {
        status: 'unknown',
        ...metadata(),
        reason: 'attached-client-death-unverified',
      };
  }
}

import { REPLAY_LABEL } from './replay-identity.js';
import { REDIS_UNAVAILABLE_CODE } from '@haive/shared/constants';
import { ReplyError, type Redis } from 'ioredis';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import {
  APP_RUNNER_LABEL,
  CONFIG_KEYS,
  CONFIG_RUNTIME_LIMITS_CHANNEL,
  DEFAULT_AGENT_RAMP_STEP,
  configService,
  createRedisConnection,
  deriveAgentConcurrency,
  deriveAgentSafetyMb,
  logger,
  readHostAvailableMb,
  rethrowIfConfigUnavailable,
  ConfigUnavailableError,
  type AgentPoolMeasurement,
  type RuntimeCaps,
} from '@haive/shared';
import { clampVoteScore, TASK_VOTE_MAX } from '@haive/shared/fair-priority';
import { eq } from 'drizzle-orm';
import { schema } from '@haive/database';
import { getDb } from '../db.js';
import { getRedis, RedisUnavailableError } from '../redis.js';
import {
  RUNTIME_WEIGHT_LABEL,
  RuntimeSizingError,
  hostCpuCount,
  hostTotalMemMb,
  replayWeightMb,
  resolveReplayCaps,
  resolveRuntimeCaps,
  resolveRuntimeWeightMb,
  resourceLimitsEnabled,
  type RuntimeKind,
} from './runtime-caps.js';

// In-process admission gate bounding how much MEMORY the LIVE runtime runners (DDEV DinD + app
// runner) commit at once, to the machine-aware runtime budget. The worker is a single process,
// so an in-process counter + a docker ps of live runners is authoritative. It wraps ONLY the
// cold-boot (new-container) path; reuse/warm-start never acquire, so steady-state calls are
// unaffected. When the governor is disabled the gate is a no-op. A waiter may overcommit a
// known full pool at its deadline. Unreadable capacity cannot authorize a boot.
//
// The budget is in MB rather than a slot count because a slot count prices every runtime at the
// heaviest one: a ~300 MB app-runner consumed the same slot as a nested dockerd hosting
// Chromium, so a 16 GB host admitted two runtimes of any kind. Weights are PLANNING values
// (see deriveRuntimeCaps), not the `--memory` ceilings the containers actually run with.

const exec = promisify(execFile);
const log = logger.child({ module: 'runtime-admission' });

/** How long a cold boot waits before overcommitting a known full pool. */
export const ADMISSION_TIMEOUT_MS = 8 * 60_000;
/** Re-evaluate waiters periodically so capacity freed OUTSIDE the gate (a runner reaped or
 *  torn down at task end) gets picked up without waiting for the full timeout. */
const REPUMP_INTERVAL_MS = 15_000;
/** How often a cold-boot re-reads an unreadable config store while it waits. */
export const CONFIG_RETRY_MS = 2_000;

type ReleaseFn = () => void;
const NOOP_RELEASE: ReleaseFn = () => {};

/** Thrown from acquireRuntimeSlot when the task was stopped/cancelled while it waited for a
 *  runtime slot, so the caller unwinds the bring-up instead of proceeding. */
export class RuntimeSlotAbortedError extends Error {
  constructor(taskId: string) {
    super(`runtime slot wait aborted: task ${taskId} was stopped`);
    this.name = 'RuntimeSlotAbortedError';
  }
}

interface Waiter {
  done: boolean;
  /** A timeout may override a known full pool, never an unreadable one. */
  lastRead?: Error | 'full';
  timer: ReturnType<typeof setTimeout> | null;
  /** This waiter's vote score, so the reclaimer's score tier knows who it is freeing capacity
   *  FOR — it may only take a runner from a strictly lower-voted task. */
  voteScore: number;
  /** What this waiter's runner will occupy, so the head of the queue is admitted against the
   *  budget it actually needs rather than a one-size slot. */
  weightMb: number;
  admit: (reason: 'slot' | 'timeout' | 'disabled' | 'aborted') => void;
  /** Called while this waiter is still queued behind a full pool, with the MB in use (live
   *  runners + in-flight boots) and the budget. Lets a caller surface "waiting for a runtime
   *  slot" instead of a misleading boot-progress line. Fires on the initial pump and each 15s
   *  repump, so the numbers stay fresh. An unavailable reading supplies a reason instead of MB figures. */
  onWait?: (
    busyMb: number,
    budgetMb: number,
    reason?: 'docker_unavailable' | 'sizing_failed',
  ) => void;
}

/** Boots this process has admitted but whose containers do not exist yet, so they are invisible
 *  to `docker ps`. Both dimensions are tracked: MB for the budget, count for a pinned count cap. */
const inFlight = { count: 0, weightMb: 0 };
const waiters: Waiter[] = [];
let pumping = false;
let pumpAgain = false;
let repumpTimer: ReturnType<typeof setInterval> | null = null;

/** Optional hook to reclaim runtime capacity when the pool is full: a runner whose task is no
 *  longer running (a failed/terminal task's grace-runner), one held by a settled pause, or — when
 *  runtime preemption is on — one held by a task the WAITER outscores. `waiterScore` is what makes
 *  that last tier possible; the reclaimer must never take a runner from an equal or higher score.
 *  Wired at boot to the runner reaper; left unset it is exactly today's park-and-wait behavior.
 *  Returns true iff it freed a runner. */
let reclaimer: ((waiterScore: number, waitedMs: number) => Promise<boolean>) | null = null;
export function setRuntimeReclaimer(
  fn: ((waiterScore: number, waitedMs: number) => Promise<boolean>) | null,
): void {
  reclaimer = fn;
}

export class RuntimeListingError extends Error {
  readonly retryable = true;
}

async function listRunning(args: string[]): Promise<string> {
  try {
    return (await exec('docker', ['ps', ...args], { timeout: 10_000 })).stdout;
  } catch (cause) {
    throw new RuntimeListingError('Cannot list running containers', { cause });
  }
}

function listRunningIdsByLabels(labels: string[]): Promise<string[]> {
  const filters = labels.flatMap((l) => ['--filter', `label=${l}`]);
  return listRunning(['-q', ...filters]).then((stdout) => stdout.split(/\s+/).filter(Boolean));
}

/** The browser desktop's surcharge for one runner, applied only while that desktop is actually
 *  running. Bounded by `capMb` (the kind's class weight plus the surcharge) so a runner whose
 *  LABEL already includes the surcharge — every runner created before it moved out of the label
 *  — is not charged for it twice. A label above the cap is a per-task memory pin, which already
 *  states exactly what the container may occupy, so it is left alone. */
export interface BrowserSurcharge {
  /** Runner container names whose headed desktop is up right now. */
  containers: Set<string>;
  weightMb: number;
  capMb: number;
}

function withBrowserSurcharge(
  weightMb: number,
  containerName: string | undefined,
  surcharge: BrowserSurcharge | undefined,
): number {
  if (!surcharge || !containerName || !surcharge.containers.has(containerName)) return weightMb;
  return Math.min(weightMb + surcharge.weightMb, Math.max(weightMb, surcharge.capMb));
}

/** Weight each live runner carrying `label` contributes, keyed by TASK rather than container
 *  because admission is per task — a task running both a DDEV and an app runner holds ONE
 *  environment, which is already how taskHasLiveRunner treats it, so it contributes the heavier
 *  of the two rather than their sum. A runner missing the task label falls back to its container
 *  id so it still occupies capacity; one missing the weight label (started before this existed,
 *  or with the governor off) falls back to the caller's class weight rather than to zero. */
export function parseRunnerWeights(
  stdout: string,
  fallbackWeightMb: number,
  surcharge?: BrowserSurcharge,
  replay = false,
): Map<string, number> {
  const weights = new Map<string, number>();
  for (const raw of stdout.split('\n')) {
    const line = raw.trim();
    if (line.length === 0) continue;
    const [taskId, containerId, weightRaw, containerName] = line.split('|');
    const key = replay
      ? replayKey(containerName || containerId!)
      : taskId && taskId.length > 0
        ? taskId
        : `container:${containerId}`;
    const parsed = Number.parseInt(weightRaw ?? '', 10);
    const base = Number.isFinite(parsed) && parsed > 0 ? parsed : fallbackWeightMb;
    const weightMb = withBrowserSurcharge(base, containerName, surcharge);
    weights.set(key, Math.max(weights.get(key) ?? 0, weightMb));
  }
  return weights;
}

async function listRunnerWeightsByLabel(
  label: string,
  fallbackWeightMb: number,
  surcharge?: BrowserSurcharge,
  strict = false,
): Promise<Map<string, number>> {
  const stdout = await listRunning([
    '--filter',
    `label=${label}`,
    '--format',
    `{{.Label "haive.task.id"}}|{{.ID}}|{{.Label "${RUNTIME_WEIGHT_LABEL}"}}|{{.Names}}`,
  ]);
  if (
    strict &&
    stdout
      .trim()
      .split('\n')
      .some((line) => line && !/^[^|]+\|[^|]+\|[1-9]\d*\|[^|]+$/.test(line))
  )
    throw new Error('Unreadable runtime listing');
  return parseRunnerWeights(stdout, fallbackWeightMb, surcharge, label === REPLAY_LABEL);
}

/** What an unknown weight counts as: the heaviest runner kind, browser desktop included.
 *  Used for runners started before the weight label existed and for reservations/tickets whose
 *  weight cannot be read. Over-counting delays one boot; under-counting overcommits the host,
 *  and it is exactly what the previous governor assumed every runtime cost. */
function heaviestWeightMb(caps: RuntimeCaps): number {
  return caps.ddevWeightMb + caps.browserWeightMb;
}

/** Tasks holding a live runtime runner, with the MB each occupies. Two label queries unioned —
 *  docker ANDs multiple --filter label flags, so a single call can't OR the two labels. Each
 *  runner is charged its stamped class weight plus the browser surcharge for as long as its
 *  headed desktop is up. */
async function liveRuntimeWeights(caps: RuntimeCaps, strict = false): Promise<Map<string, number>> {
  const browserContainers = await browserDesktopContainers(strict);
  const [ddev, app, replay] = await Promise.all([
    listRunnerWeightsByLabel(
      'haive.ddev',
      heaviestWeightMb(caps),
      {
        containers: browserContainers,
        weightMb: caps.browserWeightMb,
        capMb: heaviestWeightMb(caps),
      },
      strict,
    ),
    listRunnerWeightsByLabel(
      APP_RUNNER_LABEL,
      caps.appWeightMb + caps.browserWeightMb,
      {
        containers: browserContainers,
        weightMb: caps.browserWeightMb,
        capMb: caps.appWeightMb + caps.browserWeightMb,
      },
      strict,
    ),
    listRunnerWeightsByLabel(
      REPLAY_LABEL,
      Math.max(replayWeightMb(caps, 'ddev'), replayWeightMb(caps, 'app')),
      undefined,
      strict,
    ),
  ]);
  const merged = new Map([...ddev, ...replay]);
  for (const [taskId, weightMb] of app) {
    merged.set(taskId, Math.max(merged.get(taskId) ?? 0, weightMb));
  }
  return merged;
}

/** A disabled switch or an uninitialized service skips admission.
 * Strict reads propagate config outages and Redis refusals. */
async function governor(): Promise<RuntimeCaps | null> {
  return (await resourceLimitsEnabled({ strict: true })) ? sizeGovernor() : null;
}

/** The host is cached, but the operator's limits can change between reads. */
async function sizeGovernor(): Promise<RuntimeCaps> {
  try {
    return await resolveRuntimeCaps();
  } catch (cause) {
    rethrowIfConfigUnavailable(cause);
    throw new RuntimeSizingError('Could not calculate the runtime memory budget', { cause });
  }
}

/** True when the task already owns a LIVE (running) runtime runner — it reuses/warm-starts
 *  that one and needs NO new admission. Running-only (`docker ps -q`): a created/exited
 *  container is not a usable runtime. Both RUNTIME labels are required alongside the task id:
 *  `haive.task.id` on its own is stamped on cli sandboxes, IDE and terminal containers too
 *  (sandbox-kill.ts relies on exactly that), so matching it alone answered "has a runner" for
 *  any task merely running a CLI — and waved that task straight past the pool limit. */
async function taskHasLiveRunner(taskId: string): Promise<boolean> {
  const [ddev, app] = await Promise.all([
    listRunningIdsByLabels(['haive.ddev', `haive.task.id=${taskId}`]),
    listRunningIdsByLabels([APP_RUNNER_LABEL, `haive.task.id=${taskId}`]),
  ]);
  return ddev.length > 0 || app.length > 0;
}

/** Task ids that hold a live runtime runner right now. The agent-pool reserve
 *  (`queues/cli-exec/agent-reserve.ts`) needs the whole set rather than one task's answer: it has
 *  to decide both "does the job in my hand belong to a holder" and "does any QUEUED job", and one
 *  docker query answers both. Keyed by task, so a task running a DDEV and an app runner appears
 *  once — the same one-task-one-environment rule the rest of this module uses.
 *
 *  The weight is irrelevant here, so the fallback passed to the parser is a placeholder; runners
 *  with no task label (which the parser keys by container id) are dropped, because no invocation
 *  can ever belong to them. Either failed listing leaves the holder set unknown. */
export async function runnerHoldingTaskIds(): Promise<Set<string>> {
  const [ddev, app] = await Promise.all([
    listRunnerWeightsByLabel('haive.ddev', 1),
    listRunnerWeightsByLabel(APP_RUNNER_LABEL, 1),
  ]);
  const ids = new Set<string>();
  for (const key of [...ddev.keys(), ...app.keys()]) {
    if (!key.startsWith('container:')) ids.add(key);
  }
  return ids;
}

// --- Slot reservations -----------------------------------------------------------------
// A task admitted by the TASK-level gate does not create its container until the step's boot
// path runs, so between admit and `docker run` it occupied nothing: every task polling inside
// that window saw the same free capacity, and the surplus piled up inside acquireRuntimeSlot,
// each holding a worker job until ADMISSION_TIMEOUT_MS elapsed and then booting anyway — a
// budget for 2 running 4 runners. A reservation closes the window: written at admit, counted as
// busy until the boot either produced a runner (the container counts from then on) or gave up.
// Redis HASH field=taskId, value=`<expiryMs>|<weightMb>`; reads prune expired fields, so a
// reservation can never outlive its task by more than the TTL.
const RESERVE_KEY = 'haive:runtime-reserve';
/** Backstop only — the boot path releases on success or failure, the orchestrator releases when
 *  the reserving step ends, and worker boot wipes the hash. This bounds only a reservation
 *  whose worker died mid-boot, so it must sit well above a legitimate cold DDEV boot
 *  (image pulls plus two 15-minute `ddev start` attempts). */
const RESERVE_TTL_MS = 45 * 60_000;

/** Tasks holding a reservation and the MB each reserved, expired fields pruned. A Redis failure
 *  returns an empty map: reservations then stop counting and the gate falls back to live runners
 *  only — the pre-reservation behavior, never a block. */
async function reservedWeights(caps: RuntimeCaps, strict = false): Promise<Map<string, number>> {
  try {
    const redis = getRedis();
    const all = await redis.hgetall(RESERVE_KEY);
    const now = Date.now();
    const live = new Map<string, number>();
    const expired: string[] = [];
    for (const [taskId, value] of Object.entries(all)) {
      const [expiresAt, weightRaw] = value.split('|');
      if (
        strict &&
        (!expiresAt ||
          !/^[1-9]\d*$/.test(expiresAt) ||
          !Number.isSafeInteger(Number(expiresAt)) ||
          !weightRaw ||
          !/^[1-9]\d*$/.test(weightRaw))
      )
        throw new Error('Unreadable reservation');
      if (Number(expiresAt) > now) {
        const parsed = Number.parseInt(weightRaw ?? '', 10);
        // An unparseable weight (a reservation written by an older worker) counts as the
        // heaviest kind: over-counting delays a boot, under-counting overcommits the host.
        live.set(taskId, Number.isFinite(parsed) && parsed > 0 ? parsed : heaviestWeightMb(caps));
      } else {
        expired.push(taskId);
      }
    }
    if (expired.length > 0) await redis.hdel(RESERVE_KEY, ...expired);
    return live;
  } catch (err) {
    if (strict) throw err;
    log.warn({ err }, 'runtime reservation read failed; counting live runners only');
    return new Map();
  }
}

async function reserveRuntimeSlot(taskId: string, weightMb: number): Promise<void> {
  try {
    await getRedis().hset(RESERVE_KEY, taskId, `${Date.now() + RESERVE_TTL_MS}|${weightMb}`);
  } catch (err) {
    log.warn({ err, taskId }, 'runtime reservation write failed; slot uncounted until it boots');
  }
}

/** Unknown is not absence: a boot must not queue behind its own task-level reservation. */
async function hasReservation(taskId: string): Promise<{ held: boolean } | { error: unknown }> {
  try {
    return { held: (await getRedis().hexists(RESERVE_KEY, taskId)) === 1 };
  } catch (error) {
    // Even a server refusal leaves this gate input unreadable. Keep the client's ReplyError
    // identity contract elsewhere; this read retries it without parsing server wording.
    return { error: error instanceof ReplyError ? new RedisUnavailableError(error) : error };
  }
}

/** Drop a task's reservation — its boot finished (the container counts on its own now) or the
 *  step that reserved ended without booting one. Idempotent. */
export async function releaseRuntimeReservation(taskId: string): Promise<void> {
  try {
    await getRedis().hdel(RESERVE_KEY, taskId);
  } catch {
    // Soft state: the expiry prunes it on the next read.
  }
}

/** No boot from the previous worker is still in flight. Live runners count independently. */
export async function clearRuntimeReservations(redis?: Redis): Promise<void> {
  try {
    await (redis ?? getRedis()).del(RESERVE_KEY);
  } catch (err) {
    log.warn({ err }, 'clearing runtime reservations on boot failed');
  }
}

// --- Browser-desktop surcharge ----------------------------------------------------------
// The headed desktop (Xvfb + x11vnc + Chromium) runs INSIDE a runtime runner and shares its
// --memory cap, so it makes that one runner heavier rather than adding a pool entry. It used to
// be folded into the weight LABEL at container create for any task whose env template declared
// browserTesting — but the desktop does not start until step 07, so a runner spent the whole
// discovery/spec phase charged for a Chromium that did not exist. Labels are immutable after
// create, so the live half lives here: a Redis SET of runner CONTAINER NAMES, added by
// startBrowserDesktop and removed on desktop stop or runner teardown. A new runner clears
// the name before desktop startup in case its predecessor disappeared outside the worker.
//
// Soft state, and deliberately without a TTL: the surcharge is only ever applied to containers
// that `docker ps` returns in the same read, so an entry whose runner is gone contributes
// nothing and needs no periodic sweep. Losing the set costs one under-charged runner until its desktop
// is restarted, never correctness.
const BROWSER_KEY = 'haive:runtime-browser';

/** Runner containers whose headed desktop is up. Fails to an empty set — an unreadable set means
 *  the surcharge is not applied, which is the same under-count as a runner started before this
 *  existed, rather than a blocked boot. */
async function browserDesktopContainers(strict = false): Promise<Set<string>> {
  try {
    return new Set(await getRedis().smembers(BROWSER_KEY));
  } catch (err) {
    if (strict) throw err;
    log.warn({ err }, 'browser surcharge read failed; charging runners without it');
    return new Set();
  }
}

/** Start charging `container` the browser surcharge. Called by startBrowserDesktop after the
 *  desktop is confirmed up. Idempotent. */
export async function markBrowserDesktopUp(container: string): Promise<void> {
  try {
    await getRedis().sadd(BROWSER_KEY, container);
  } catch (err) {
    log.warn({ err, container }, 'browser surcharge write failed; runner counted without it');
  }
}

/** Stop charging `container`. Safe even if the runner never had a desktop or is already gone. */
export async function markBrowserDesktopDown(container: string): Promise<void> {
  try {
    await getRedis().srem(BROWSER_KEY, container);
  } catch (err) {
    log.warn({ err, container }, 'browser surcharge removal failed');
  }
}

/** Desktops can outlive the worker. Keep every surcharge if Docker cannot
 *  confirm which containers are still running. */
export async function clearBrowserSurcharges(redis?: Redis): Promise<void> {
  try {
    const client = redis ?? getRedis();
    const charged = await client.smembers(BROWSER_KEY);
    if (!charged.length) return;
    const { stdout } = await exec('docker', ['ps', '--format', '{{.Names}}'], { timeout: 10_000 });
    const running = new Set(stdout.split(/\s+/));
    const gone = charged.filter((name) => !running.has(name));
    if (gone.length) await client.srem(BROWSER_KEY, ...gone);
  } catch (err) {
    log.warn({ err }, 'clearing browser surcharges on boot failed');
  }
}

/** Capacity in use, split by whether the container EXISTS yet. Both halves count against the
 *  runtime budget identically, but the agent pool needs them apart: a live runner's RAM is
 *  already missing from the host's measured free memory, while a reservation's is not. One pair
 *  of docker/redis reads serves both, so nothing is queried twice. */
async function runtimeOccupancySplit(
  caps: RuntimeCaps,
  strict = false,
): Promise<{ merged: Map<string, number>; pendingMb: number }> {
  const [running, reserved] = await Promise.all([
    liveRuntimeWeights(caps, strict),
    reservedWeights(caps, strict),
  ]);
  // The same key moves from pending to live on the first successful listing.
  for (const [key, weight] of replayReservations) reserved.set(key, weight);
  const merged = new Map(running);
  let pendingMb = inFlight.weightMb;
  for (const [taskId, weightMb] of reserved) {
    // A reservation held by a task whose runner is already up describes no future allocation.
    if (!running.has(taskId)) pendingMb += weightMb;
    merged.set(taskId, Math.max(merged.get(taskId) ?? 0, weightMb));
  }
  return { merged, pendingMb };
}

/** Capacity in use: tasks holding a live runtime runner plus tasks holding a reservation for one
 *  they have not booted yet. Keyed by task id, so a task whose container already exists is not
 *  counted twice while its reservation is still open. */
async function runtimeOccupancy(caps: RuntimeCaps): Promise<Map<string, number>> {
  return (await runtimeOccupancySplit(caps)).merged;
}

function sumWeights(weights: Map<string, number>): number {
  let total = 0;
  for (const weightMb of weights.values()) total += weightMb;
  return total;
}

/** MB the runtime pool currently commits (live runners + reservations + in-flight boots), or 0
 *  when the governor is off. Exported for the cli-exec worker, which sizes agent concurrency
 *  from whatever the runtime pool is NOT holding — one implementation, one docker query shape. */
export async function runtimeOccupancyMb(): Promise<number> {
  const caps = await governor();
  if (!caps) return 0;
  return sumWeights(await runtimeOccupancy(caps)) + inFlight.weightMb;
}

/** Agent sandboxes running right now. `haive.invocation.id` is stamped on every cli-exec sandbox
 *  and on nothing else, so it counts exactly the containers whose RAM the measured pool is about
 *  to reason over — sub-agent sandboxes spawned inside one job included, since those consume the
 *  host the same way. A failed read prevents pool growth. */
async function liveAgentCount(): Promise<number> {
  return (await listRunningIdsByLabels(['haive.invocation.id'])).length;
}

/** The host measurement the agent pool grows into, or null when it is switched off or the host
 *  cannot be read (either way the planned sizing stands alone). */
async function agentPoolMeasurement(
  pendingRuntimeMb: number,
): Promise<AgentPoolMeasurement | null> {
  let enabled: boolean;
  let safetyOverride: number;
  try {
    [enabled, safetyOverride] = await Promise.all([
      configService.getBoolean(CONFIG_KEYS.AGENT_POOL_MEASURED_ENABLED, true),
      configService.getNumber(CONFIG_KEYS.AGENT_POOL_SAFETY_MB, 0),
    ]);
  } catch {
    return null; // config unavailable — never size the pool on a guess
  }
  if (!enabled) return null;
  const availableMb = readHostAvailableMb();
  if (availableMb === null) return null;
  return {
    availableMb,
    pendingRuntimeMb,
    liveAgents: await liveAgentCount(),
    safetyMb: deriveAgentSafetyMb(hostTotalMemMb(), safetyOverride),
    rampStep: DEFAULT_AGENT_RAMP_STEP,
  };
}

/** Concurrency the cli-exec queue should run at right now.
 *
 *  A positive MAX_PARALLEL_AGENTS is an admin pin and wins outright (that is the rollback to the
 *  fixed behavior). At 0 the count is sized from what the runtime pool leaves free, so agent
 *  throughput rises on an idle host and falls back to the floor while DDEV runners are up —
 *  the two pools finally spend one budget instead of two independent ones.
 *
 *  On top of that the host's own free memory is consulted when AGENT_POOL_MEASURED_ENABLED is on,
 *  because the planned subtraction is a difference of two peak-calibrated estimates and is wrong
 *  in both directions at once — see deriveAgentConcurrency. Only the reservations half of the
 *  occupancy is passed through: the live runners are already absent from the measurement.
 *
 *  With the governor off there is no budget to divide, so it falls back to the historical fixed
 *  default: "governor disabled" must mean pre-feature behavior everywhere. */
export async function resolveAgentConcurrency(fallback: number): Promise<number> {
  const pinned = await configService.getNumber(CONFIG_KEYS.MAX_PARALLEL_AGENTS, 0);
  if (pinned > 0) return Math.floor(pinned);
  let caps: RuntimeCaps | null;
  try {
    caps = await governor();
  } catch (err) {
    if (!(err instanceof RuntimeSizingError)) throw err;
    // The configured floor is itself unknown. A single agent can drain a holder.
    log.warn({ err }, 'agent pool: runtime sizing failed, limiting concurrency to one');
    return 1;
  }
  if (!caps) return fallback;
  try {
    const { merged, pendingMb } = await runtimeOccupancySplit(caps);
    return deriveAgentConcurrency({
      caps,
      liveRuntimeWeightMb: sumWeights(merged) + inFlight.weightMb,
      cpuCount: hostCpuCount(),
      measured: await agentPoolMeasurement(pendingMb),
    });
  } catch (err) {
    if (!(err instanceof RuntimeListingError)) throw err;
    log.warn({ err }, 'agent pool: container listing failed, using the agent floor');
    return Math.min(caps.agentFloor, hostCpuCount());
  }
}

// --- FIFO park queue -------------------------------------------------------------------
// Fairness for tasks parked at the TASK-level gate. Without it the pool is a lottery: every
// parked step re-polls on its own timer and freed capacity goes to whichever task polls first,
// not to the one that has waited longest. ZSET member = taskId, score = ms of that task's
// FIRST park. Each poll refreshes a short-lived liveness key; a member without one has stopped
// polling (admitted, cancelled, worker died) and is pruned on read, so a dead ticket can never
// head-of-line block the queue. A companion HASH carries each ticket's weight, because with a
// byte budget "am I next" is not enough — a waiter needs to know how much the tasks ahead of it
// will take before it can claim what is free. Redis-only soft state — losing it costs fairness
// for one round, never correctness.
/** Original join time per parked task, so re-polling every ~15s cannot reset a ticket's place.
 *  The ZSET score is recomputed on every poll (that is what lets a vote cast WHILE parked take
 *  effect), so the "when did you get here" half has to live somewhere the recompute reads rather
 *  than in the score it overwrites. Cleared in leaveParkQueue AND in the dead-ticket sweep — it
 *  carries no TTL of its own, unlike the liveness key, so nothing else would ever remove it. */
/** How long this task has held its park ticket, or 0 when it has none. Read from the join-time
 *  hash rather than the ZSET score, which is a composite the vote can move. Feeds the reclaimer's
 *  escape hatch: only a waiter that has genuinely been stuck earns the right to force a holder's
 *  agent out of the way. */
async function parkWaitedMs(taskId: string): Promise<number> {
  try {
    const raw = await getRedis().hget(PARK_JOINED_KEY, taskId);
    const joined = Number.parseInt(raw ?? '', 10);
    return Number.isFinite(joined) && joined > 0 ? Math.max(0, Date.now() - joined) : 0;
  } catch {
    return 0; // unknown wait counts as "just arrived" — never force a handover on a guess
  }
}

/** This task's vote score, for the park order and the reclaim tier. Its own tiny query rather
 *  than a join: the gate runs on a ~15s poll per parked task, and a stale-by-one-poll score only
 *  mis-orders a queue that is about to be re-read. Fails to 0 (neutral) so a DB hiccup degrades to
 *  the pre-feature FIFO instead of blocking admission. */
async function taskVoteScore(taskId: string): Promise<number> {
  try {
    const rows = await getDb()
      .select({ voteScore: schema.tasks.voteScore })
      .from(schema.tasks)
      .where(eq(schema.tasks.id, taskId))
      .limit(1);
    return clampVoteScore(rows[0]?.voteScore ?? 0);
  } catch (err) {
    log.warn({ err, taskId }, 'park vote-score read failed; treating as neutral');
    return 0;
  }
}

const PARK_JOINED_KEY = 'haive:runtime-park-joined';

/** Vote-score band width for the park order. `(TASK_VOTE_MAX - score)` spans 0..10, so the widest
 *  composite is ~1.0e14 — exact in the IEEE-754 double a Redis ZSET score is (integers are exact
 *  below 2^53 ≈ 9.0e15). Wide enough that a join time (~1.8e12 ms) can never bleed into the next
 *  band, which is the property that makes "higher vote first, then first-come" hold. */
const PARK_SCORE_BAND = 1e13;

/** Park-queue ordering: higher vote first, then first-come within a band. Pure and exported so
 *  the ordering is asserted rather than assumed — its failure mode is a silently mis-ordered
 *  queue, which looks like "votes do nothing" rather than like an error. At vote 0 every entry
 *  gets the same constant band, so an unvoted fleet keeps exactly the FIFO order this queue had
 *  before scores existed. */
export function parkQueueScore(voteScore: number, joinedMs: number): number {
  return (TASK_VOTE_MAX - clampVoteScore(voteScore)) * PARK_SCORE_BAND + joinedMs;
}

const PARK_QUEUE_KEY = 'haive:runtime-park';
const PARK_WEIGHT_KEY = 'haive:runtime-park-weight';
const PARK_ALIVE_PREFIX = 'haive:runtime-park-alive:';
/** Liveness TTL. Must outlast several park polls so a slow poll is not pruned as dead. */
const PARK_ALIVE_TTL_S = 60;

export interface ParkQueuePosition {
  /** 1-based position among live parked tasks; 1 = next in line. */
  position: number;
  /** Tasks parked on a runtime slot right now, this one included. */
  waiting: number;
  /** Weights of the live tasks queued strictly AHEAD of this one. */
  weightsAheadMb: number[];
}

async function parkTickets(redis: ReturnType<typeof getRedis>) {
  // `-1` is a STRING on purpose: every ioredis 6 zrange overload types `start` as
  // `string | Buffer | number` but `stop` as `string | Buffer` only. Redis takes either
  // (the wire protocol is all strings), so this is a typing asymmetry upstream, not a
  // behaviour change — do not "fix" the inconsistency by making stop a number again.
  const members = await redis.zrange(PARK_QUEUE_KEY, 0, '-1');
  if (!members.length) return { live: [], dead: [] };
  const alive = await redis.mget(...members.map((m) => `${PARK_ALIVE_PREFIX}${m}`));
  const live: string[] = [];
  const dead: string[] = [];
  members.forEach((m, i) => (alive[i] === null ? dead : live).push(m));
  return { live, dead };
}

/** Join the park queue (idempotent — the first park's score is kept) and read this task's live
 *  position plus the weights ahead of it. Best-effort: any Redis failure degrades to "I am next
 *  and nothing is ahead", i.e. the first-poll-wins behavior this queue replaces. */
async function joinParkQueue(
  taskId: string,
  weightMb: number,
  caps: RuntimeCaps,
  voteScore: number,
): Promise<ParkQueuePosition> {
  try {
    const redis = getRedis();
    const now = Date.now();
    // HSETNX: the first join wins and later polls read it back, so a ticket keeps its place in
    // line. The ZADD deliberately does NOT use NX any more — the score is a function of the task's
    // CURRENT vote, and re-scoring on each poll is how a vote cast while parked re-orders the
    // queue. At vote 0 every entry shifts by the same constant band, so an unvoted fleet keeps
    // exactly the FIFO order this queue had before scores existed.
    await redis.hsetnx(PARK_JOINED_KEY, taskId, String(now));
    const joinedRaw = await redis.hget(PARK_JOINED_KEY, taskId);
    const joinedMs = Number.parseInt(joinedRaw ?? '', 10);
    const joinedAt = Number.isFinite(joinedMs) && joinedMs > 0 ? joinedMs : now;
    const parkScore = parkQueueScore(voteScore, joinedAt);
    await redis
      .multi()
      .zadd(PARK_QUEUE_KEY, parkScore, taskId)
      .hset(PARK_WEIGHT_KEY, taskId, String(weightMb))
      .set(`${PARK_ALIVE_PREFIX}${taskId}`, '1', 'EX', PARK_ALIVE_TTL_S)
      .exec();
    const { live, dead } = await parkTickets(redis);
    if (dead.length > 0) {
      await redis
        .multi()
        .zrem(PARK_QUEUE_KEY, ...dead)
        .hdel(PARK_WEIGHT_KEY, ...dead)
        .hdel(PARK_JOINED_KEY, ...dead)
        .exec();
    }
    const idx = live.indexOf(taskId);
    if (idx < 0) return { position: 1, waiting: Math.max(live.length, 1), weightsAheadMb: [] };
    const ahead = live.slice(0, idx);
    const aheadWeights = ahead.length > 0 ? await redis.hmget(PARK_WEIGHT_KEY, ...ahead) : [];
    return {
      position: idx + 1,
      waiting: Math.max(live.length, 1),
      // A ticket with no recorded weight counts as the heaviest kind — see reservedWeights.
      weightsAheadMb: aheadWeights.map((v) => {
        const parsed = Number.parseInt(v ?? '', 10);
        return Number.isFinite(parsed) && parsed > 0 ? parsed : heaviestWeightMb(caps);
      }),
    };
  } catch (err) {
    log.warn({ err, taskId }, 'park-queue read failed; admitting first-come');
    return { position: 1, waiting: 1, weightsAheadMb: [] };
  }
}

/** Leave the park queue — called the moment a task is admitted (or never parked at all), so
 *  its ticket cannot hold back the tasks queued behind it. */
async function leaveParkQueue(taskId: string): Promise<void> {
  try {
    const redis = getRedis();
    await redis
      .multi()
      .zrem(PARK_QUEUE_KEY, taskId)
      .hdel(PARK_WEIGHT_KEY, taskId)
      .hdel(PARK_JOINED_KEY, taskId)
      .del(`${PARK_ALIVE_PREFIX}${taskId}`)
      .exec();
  } catch {
    // Soft state: the liveness key expires on its own, so a failed release self-heals.
  }
}

// Normal gates and the cold-boot pump can overlap, even during preemption.
// Only a replay needs an exclusive view. Decline if a decision is already
// running and invalidate the snapshot if one starts during any awaited read.
// The final check and reservation are synchronous in this single worker.
let normalDecisions = 0;
let replayCheck: { interrupted: boolean } | undefined;
async function duringNormalAdmission<T>(work: () => Promise<T>): Promise<T> {
  normalDecisions++;
  if (replayCheck) replayCheck.interrupted = true;
  try {
    return await work();
  } finally {
    normalDecisions--;
  }
}

const replayKey = (name: string) => 'replay:' + name;
const replayReservations = new Map<string, number>();

export class ReplayCapacityReadError extends Error {}

/** A refusal returns null. A failed read must reach the replay as a separate reason. */
export async function tryReserveReplay(
  taskId: string,
  name: string,
  kind: RuntimeKind,
  pins?: Parameters<typeof resolveReplayCaps>[3],
) {
  if (replayCheck || normalDecisions || waiters.length) return null;
  const check = { interrupted: false };
  replayCheck = check;
  try {
    const caps = await governor();
    if (!caps) return null;
    if ((await parkTickets(getRedis())).live.length) return null;
    const [{ merged }, allocation] = await Promise.all([
      runtimeOccupancySplit(caps, true),
      resolveReplayCaps(taskId, caps, kind, pins),
    ]);
    const key = replayKey(name);
    if (
      check.interrupted ||
      waiters.length ||
      merged.has(key) ||
      !(sumWeights(merged) + inFlight.weightMb + allocation.weightMb <= caps.runtimeBudgetMb) ||
      (caps.maxConcurrentRuntimes !== null &&
        merged.size + inFlight.count >= caps.maxConcurrentRuntimes)
    )
      return null;
    replayReservations.set(key, allocation.weightMb);
    let released = false;
    return {
      ...allocation,
      release: () => {
        if (released) return;
        released = true;
        replayReservations.delete(key);
        if (waiters.length) void pump();
      },
    };
  } catch (error) {
    const errorClass = error instanceof Error ? error.constructor.name : typeof error;
    log.warn({ taskId, errorClass }, 'Replay runtime capacity read failed');
    throw new ReplayCapacityReadError('runtime capacity read failed');
  } finally {
    replayCheck = undefined;
  }
}

export interface RuntimeAdmissionInput {
  /** Null when the governor is off — the gate is a no-op. */
  budgetMb: number | null;
  /** MB already committed (live runners + reservations + in-flight boots). */
  busyMb: number;
  /** What this task's runner will occupy. */
  myWeightMb: number;
  /** Weights of the live tasks queued strictly ahead of this one in the FIFO park queue. */
  weightsAheadMb: readonly number[];
  hasLiveRunner: boolean;
  /** Admin-pinned cap on the NUMBER of runners, or null when only the budget governs. */
  maxCount: number | null;
  /** Runners counted for the pinned count cap (live + reserved + in-flight). */
  busyCount: number;
}

/** Pure admission decision, split from the docker/config I/O so the rule is directly testable
 *  (mirrors reapDecision / pickPreemptibleRunner). `proceed` when the governor is off, the task
 *  already holds a runner (reuse/warm — no new capacity), the machine is idle, or what is free
 *  covers this task AND everything queued ahead of it; else `park`.
 *
 *  Counting the queue ahead is what keeps FIFO honest in bytes: a light app-runner may still
 *  backfill capacity a queued DDEV cannot use, but it can never claim capacity the tasks that
 *  have waited longer are about to need. */
export function runtimeAdmissionDecision(input: RuntimeAdmissionInput): 'proceed' | 'park' {
  if (input.budgetMb === null) return 'proceed';
  if (input.hasLiveRunner) return 'proceed';
  const aheadMb = input.weightsAheadMb.reduce((sum, w) => sum + w, 0);
  // Never block on an idle machine. A weight larger than the whole budget (a fat per-task
  // memory pin, or a mis-set weight) would otherwise park forever waiting for capacity that
  // cannot exist — the host is better served running it alone than running nothing.
  if (input.busyMb === 0 && aheadMb === 0 && input.busyCount === 0) return 'proceed';
  if (input.maxCount !== null && input.busyCount >= input.maxCount) return 'park';
  return input.busyMb + aheadMb + input.myWeightMb <= input.budgetMb ? 'proceed' : 'park';
}

export interface RuntimeAdmissionResult {
  decision: 'proceed' | 'park';
  busyMb: number;
  budgetMb: number;
  myWeightMb: number;
  position: number;
  waiting: number;
  /** Set when capacity could not be read: the park means "not admitted", not "pool full". */
  unreadable?: true;
  listingFailed?: true;
  sizingFailed?: true;
}

/** Non-blocking, TASK-level runtime admission — the pre-step gate the orchestrator consults
 *  BEFORE running a step that would bring up a runtime, so it can PARK the task (release the
 *  worker, re-drive later) instead of blocking in `acquireRuntimeSlot` and overcommitting the
 *  pool past the budget. Counts in-flight boots so a task mid-cold-boot also occupies capacity
 *  here, closing most of the pre-check -> cold-boot race. The docker count is skipped when the
 *  task already holds a runner (short-circuit to proceed). An unreadable capacity input parks the
 *  task (`unreadable: true`, park queue untouched): a readable "off" proceeds, an unknown state
 *  does not. */
export async function runtimeAdmission(
  taskId: string,
  kind: RuntimeKind,
): Promise<RuntimeAdmissionResult> {
  try {
    return await duringNormalAdmission(() => decideRuntimeAdmission(taskId, kind));
  } catch (err) {
    const listingFailed = err instanceof RuntimeListingError;
    const sizingFailed = err instanceof RuntimeSizingError;
    if (!listingFailed && !sizingFailed && !(err instanceof ConfigUnavailableError)) throw err;
    log.warn({ err, taskId, kind }, 'runtime admission: capacity unreadable, parking');
    return {
      decision: 'park',
      busyMb: 0,
      budgetMb: 0,
      myWeightMb: 0,
      position: 1,
      waiting: 0,
      unreadable: true,
      ...(listingFailed && { listingFailed: true }),
      ...(sizingFailed && { sizingFailed: true }),
    };
  }
}

async function decideRuntimeAdmission(
  taskId: string,
  kind: RuntimeKind,
): Promise<RuntimeAdmissionResult> {
  const idle = { decision: 'proceed' as const, busyMb: 0, budgetMb: 0, position: 1, waiting: 0 };
  // A holder needs no new capacity and can finish even if sizing is broken.
  if (!(await resourceLimitsEnabled({ strict: true })) || (await taskHasLiveRunner(taskId))) {
    await leaveParkQueue(taskId);
    return { ...idle, myWeightMb: 0 };
  }
  const caps = await sizeGovernor();
  const myWeightMb = await resolveRuntimeWeightMb(taskId, kind, caps);
  const myVoteScore = await taskVoteScore(taskId);
  let occupancy = await runtimeOccupancy(caps);
  let busyMb = sumWeights(occupancy) + inFlight.weightMb;
  // Pool full: before parking, try to preempt a runner from a task that is no longer running
  // (a failed/terminal task's grace-runner) — a live task's demand outranks a dead task's
  // retry-cache, and parking must NOT make the waiter sit out the full failed-grace. Uses the
  // same reclaimer the in-process gate calls (the pre-check bypasses that gate, so without this
  // preemption would never fire for a parked task). If it frees one, re-count and maybe admit.
  if (
    busyMb + myWeightMb > caps.runtimeBudgetMb &&
    reclaimer &&
    (await reclaimer(myVoteScore, await parkWaitedMs(taskId)).catch(() => false))
  ) {
    occupancy = await runtimeOccupancy(caps);
    busyMb = sumWeights(occupancy) + inFlight.weightMb;
  }
  // Take (or keep) the ticket BEFORE deciding — the decision needs this task's position and the
  // weights ahead of it, and an admitted task drops its ticket again right below. Ordered by vote
  // first and join time second, so a boosted task is handed the next runner that frees.
  const queue = await joinParkQueue(taskId, myWeightMb, caps, myVoteScore);
  const decision = runtimeAdmissionDecision({
    budgetMb: caps.runtimeBudgetMb,
    busyMb,
    myWeightMb,
    weightsAheadMb: queue.weightsAheadMb,
    hasLiveRunner: false,
    maxCount: caps.maxConcurrentRuntimes,
    busyCount: occupancy.size + inFlight.count,
  });
  if (decision === 'proceed') {
    // Reserve before returning. The step's boot is seconds away at best, and until its container
    // exists this reservation is the only thing between the next poller and a double-booked slot.
    await reserveRuntimeSlot(taskId, myWeightMb);
    await leaveParkQueue(taskId);
  }
  return {
    decision,
    busyMb,
    budgetMb: caps.runtimeBudgetMb,
    myWeightMb,
    position: queue.position,
    waiting: queue.waiting,
  };
}

function ensureRepumpTimer(): void {
  if (repumpTimer || waiters.length === 0) return;
  repumpTimer = setInterval(() => {
    if (waiters.length === 0) {
      if (repumpTimer) clearInterval(repumpTimer);
      repumpTimer = null;
      return;
    }
    void pump();
  }, REPUMP_INTERVAL_MS);
  if (repumpTimer.unref) repumpTimer.unref();
}

async function pump(): Promise<void> {
  if (pumping) {
    pumpAgain = true;
    return;
  }
  pumping = true;
  try {
    await duringNormalAdmission(async () => {
      do {
        pumpAgain = false;
        while (waiters.length > 0) {
          // A deadline during a read uses the last completed capacity decision.
          let caps: RuntimeCaps | null;
          let occupancy: Map<string, number>;
          try {
            caps = await governor();
            if (!caps) {
              for (const w of waiters.splice(0)) w.admit('disabled');
              break;
            }
            occupancy = await runtimeOccupancy(caps);
          } catch (err) {
            if (!(
              err instanceof ConfigUnavailableError ||
              err instanceof RuntimeListingError ||
              err instanceof RuntimeSizingError
            ))
              throw err;
            for (const w of waiters) {
              w.lastRead = err;
              if (err instanceof RuntimeListingError) w.onWait?.(0, 0, 'docker_unavailable');
              if (err instanceof RuntimeSizingError) w.onWait?.(0, 0, 'sizing_failed');
            }
            log.warn(
              { err, waiting: waiters.length },
              'runtime pump: capacity unreadable, waiters stay queued',
            );
            break;
          }
          const busyMb = sumWeights(occupancy) + inFlight.weightMb;
          const head = waiters[0];
          if (!head) break;
          const decision = runtimeAdmissionDecision({
            budgetMb: caps.runtimeBudgetMb,
            busyMb,
            myWeightMb: head.weightMb,
            // The in-process queue IS the order, so the head has nothing ahead of it.
            weightsAheadMb: [],
            hasLiveRunner: false,
            maxCount: caps.maxConcurrentRuntimes,
            busyCount: occupancy.size + inFlight.count,
          });
          // A completed read replaces every waiter's verdict, a follower's old error included.
          for (const w of waiters) w.lastRead = 'full';
          if (decision === 'proceed') {
            head.admit('slot');
          } else {
            // Pool full. Before parking the waiters, try to reclaim capacity by preempting a
            // runner whose task is no longer running (a dead task's grace-runner) — a live
            // waiter's demand outranks a retry-cache. A reclaim frees a running runner, so loop
            // again to re-count and admit. Best-effort: never let it fail the pump.
            // waitedMs 0: this is the in-process cold-boot queue, which holds no park ticket. The
            // escape hatch belongs to the task-level gate, where a wait is measured in minutes.
            if (reclaimer && (await reclaimer(head.voteScore, 0).catch(() => false))) continue;
            // Nothing to preempt: tell every still-queued waiter WHY it's blocked (a resource
            // queue, not a slow boot) so its caller's progress line can say so. Fires on the
            // initial pump and each repump, refreshing the numbers as runners come/go.
            for (const w of waiters) w.onWait?.(busyMb, caps.runtimeBudgetMb);
            break;
          }
        }
      } while (pumpAgain);
    });
  } finally {
    pumping = false;
  }
}

export interface RuntimeGateReadTuning {
  readWaitMs?: number;
  readPollMs?: number;
}

/** Wait for a readable gate input under the admission bound, then throw the typed outage.
 *  Unknown reservation state never becomes absence or admission. */
async function awaitReadableGate<T>(
  taskId: string,
  read: () => Promise<T>,
  signal?: AbortSignal,
  tuning: RuntimeGateReadTuning = {},
  onWait?: Waiter['onWait'],
): Promise<T> {
  const start = Date.now();
  let warned = false;
  let reportedSizing = false;
  for (;;) {
    try {
      if (signal?.aborted) throw new RuntimeSlotAbortedError(taskId);
      const value = await read();
      if (signal?.aborted) throw new RuntimeSlotAbortedError(taskId);
      if (warned) log.info({ taskId }, 'runtime slot: gate readable again');
      return value;
    } catch (err) {
      if (
        !(err instanceof ConfigUnavailableError) &&
        !(err instanceof RuntimeSizingError) &&
        (err as { code?: unknown } | null)?.code !== REDIS_UNAVAILABLE_CODE
      )
        throw err;
      if (signal?.aborted) throw new RuntimeSlotAbortedError(taskId);
      if (Date.now() >= start + (tuning.readWaitMs ?? ADMISSION_TIMEOUT_MS)) throw err;
      if (err instanceof RuntimeSizingError && !reportedSizing) {
        reportedSizing = true;
        onWait?.(0, 0, 'sizing_failed');
      }
      if (!warned) {
        warned = true;
        log.warn({ err, taskId }, 'runtime slot: gate unreadable; waiting');
      }
      await new Promise<void>((resolve) => {
        const onAbort = () => {
          clearTimeout(timer);
          resolve();
        };
        const timer = setTimeout(
          () => {
            signal?.removeEventListener('abort', onAbort);
            resolve();
          },
          Math.min(
            tuning.readPollMs ?? CONFIG_RETRY_MS,
            Math.max(0, start + (tuning.readWaitMs ?? ADMISSION_TIMEOUT_MS) - Date.now()),
          ),
        );
        signal?.addEventListener('abort', onAbort, { once: true });
      });
    }
  }
}

/** Acquire admission before booting a runtime runner. Resolves with a release function the
 *  caller MUST invoke (in a finally) once the runner is up or the boot failed. When the
 *  governor is readable and disabled, resolves immediately with a no-op release. While the config
 *  store is unreadable it waits (up to ADMISSION_TIMEOUT_MS, then rejects with the config error)
 *  instead of booting past a gate it cannot read. */
export async function acquireRuntimeSlot(
  taskId: string,
  kind: RuntimeKind,
  onWait?: Waiter['onWait'],
  signal?: AbortSignal,
  tuning: RuntimeGateReadTuning = {},
): Promise<ReleaseFn> {
  const caps = await awaitReadableGate(taskId, governor, signal, tuning, onWait);
  if (!caps) return NOOP_RELEASE;
  // Already stopped before we even queued — don't take capacity at all.
  if (signal?.aborted) throw new RuntimeSlotAbortedError(taskId);

  // The TASK-level gate already reserved this task's capacity, and that reservation counts
  // toward `busyMb` — queueing here would make the task wait on itself, which is the
  // double-gated stall this closes. Hand back a release that drops the reservation once the boot
  // is done: by then the container exists and counts on its own, or the boot failed and the
  // capacity is genuinely free. inFlight is deliberately NOT incremented — the reservation is
  // the count.
  const reservation = await awaitReadableGate(
    taskId,
    async () => {
      const reservation = await hasReservation(taskId);
      if ('error' in reservation) throw reservation.error;
      return reservation;
    },
    signal,
    tuning,
  );
  if (reservation.held) {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      void releaseRuntimeReservation(taskId).then(() => {
        void pump();
      });
    };
  }

  const weightMb = await resolveRuntimeWeightMb(taskId, kind, caps);
  const voteScore = await taskVoteScore(taskId);
  return new Promise<ReleaseFn>((resolve, reject) => {
    const waitMs = tuning.readWaitMs ?? ADMISSION_TIMEOUT_MS;
    const w: Waiter = { done: false, timer: null, weightMb, voteScore, admit: () => {}, onWait };
    let onAbort: (() => void) | null = null;
    w.admit = (reason) => {
      if (w.done) return;
      w.done = true;
      if (w.timer) clearTimeout(w.timer);
      if (onAbort) signal?.removeEventListener('abort', onAbort);
      const idx = waiters.indexOf(w);
      if (idx >= 0) waiters.splice(idx, 1);
      // The task was stopped/cancelled while queued — reject so the bring-up unwinds
      // instead of resuming and clobbering the Stopped step, and DON'T count an
      // in-flight boot (we never boot). The capacity goes to the next real waiter.
      if (reason === 'aborted') {
        log.info({ taskId, kind }, 'runtime admission aborted (task stopped while waiting)');
        reject(new RuntimeSlotAbortedError(taskId));
        return;
      }
      // 'disabled' means the governor was turned off while waiting — don't count it
      // against the budget; hand back a no-op release.
      if (reason === 'disabled') {
        resolve(NOOP_RELEASE);
        return;
      }
      if (reason === 'timeout' && w.lastRead !== 'full') {
        reject(
          w.lastRead ??
            new RuntimeListingError('Runtime capacity unreadable at the cold-boot deadline'),
        );
        return;
      }
      inFlight.count += 1;
      inFlight.weightMb += w.weightMb;
      if (reason === 'timeout') {
        log.warn(
          { taskId, kind, weightMb: w.weightMb, waitedMs: waitMs },
          'runtime admission timed out; proceeding (capped overcommit, not blocked)',
        );
      }
      let released = false;
      resolve(() => {
        if (released) return;
        released = true;
        if (inFlight.count > 0) inFlight.count -= 1;
        inFlight.weightMb = Math.max(0, inFlight.weightMb - w.weightMb);
        void pump();
      });
    };
    if (signal) {
      onAbort = () => w.admit('aborted');
      signal.addEventListener('abort', onAbort, { once: true });
    }
    w.timer = setTimeout(() => w.admit('timeout'), waitMs);
    waiters.push(w);
    ensureRepumpTimer();
    void pump();
  });
}

/** Subscribe to the runtime-limits config channel so a change to the budget, the weights or
 *  the master switch retunes the gate live: bust the config cache and re-evaluate waiters (more
 *  capacity releases some; less makes new boots wait). Best-effort; the ~30s config cache is the
 *  fallback. Returns an unsubscribe for shutdown. */
export function startRuntimeLimitsWatch(): () => void {
  const redisUrl = process.env.REDIS_URL;
  if (!redisUrl) return () => {};
  const sub = createRedisConnection(redisUrl);
  sub.on('message', () => {
    configService.clearCache();
    void pump();
  });
  sub.subscribe(CONFIG_RUNTIME_LIMITS_CHANNEL).catch((err) => {
    log.warn({ err }, 'runtime-limits watch subscribe failed');
  });
  return () => {
    void sub.quit().catch(() => {});
  };
}

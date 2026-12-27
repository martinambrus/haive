import {
  CONFIG_KEYS,
  configService,
  deriveRuntimeCaps,
  logger,
  readHostResources,
  rethrowIfConfigUnavailable,
  type HostResources,
  type RuntimeCaps,
} from '@haive/shared';
import { ReplyError } from 'ioredis';
import { getDb } from '../db.js';
import { loadTaskResourceLimits } from './container-manager.js';

// Resolves the effective Docker resource caps for a spawned container from three
// layers: host size (auto-derived), the admin RUNTIME_* config overrides, and a
// per-task tasks.memoryLimitMb/cpuLimitMilli override. Gated by the master
// RESOURCE_LIMITS_ENABLED switch — when off, callers spawn with no cap flags (the
// byte-for-byte pre-feature argv, the rollback).

const log = logger.child({ module: 'runtime-caps' });

// Host RAM/CPU are fixed for the worker's lifetime — read once.
let cachedHost: HostResources | null = null;
function host(): HostResources {
  if (!cachedHost) cachedHost = readHostResources();
  return cachedHost;
}

/** The host's total RAM (cached with the rest of the host read). Feeds the auto-derived agent
 *  safety reserve, which is a fraction of the machine rather than an absolute. */
export function hostTotalMemMb(): number {
  return host().totalMemMb;
}

/** The host's CPU count (cached with the rest of the host read). Used to bound auto-sized
 *  agent concurrency — RAM is not the only thing an agent consumes. */
export function hostCpuCount(): number {
  return host().cpuCount;
}

export interface EffectiveRuntimeCaps {
  memoryMb: number;
  cpus: number;
  pidsLimit: number;
}

/** `docker run` flag args for a cap set: --memory + --memory-swap (equal, so swap is
 *  disabled inside the container and it OOM-kills instead of driving the host into swap
 *  thrash) + --cpus + --pids-limit. */
export function buildResourceLimitArgs(caps: EffectiveRuntimeCaps): string[] {
  return [
    '--memory',
    `${caps.memoryMb}m`,
    '--memory-swap',
    `${caps.memoryMb}m`,
    '--cpus',
    formatCpus(caps.cpus),
    '--pids-limit',
    String(caps.pidsLimit),
  ];
}

/** docker --cpus wants a decimal; trim trailing zeros so an integer cap reads cleanly. */
function formatCpus(cpus: number): string {
  return Number.isInteger(cpus) ? String(cpus) : cpus.toFixed(3);
}

export class RuntimeSizingError extends Error {
  readonly retryable = true;
}

/** Master kill-switch. Fail-open to false (no caps) when config is unavailable — a
 *  focused smoke without Redis must still spawn. Strict callers propagate both config
 *  outages and Redis refusals, while an uninitialized service still disables limits. */
export async function resourceLimitsEnabled(opts: { strict?: boolean } = {}): Promise<boolean> {
  try {
    return await configService.getBoolean(CONFIG_KEYS.RESOURCE_LIMITS_ENABLED, true);
  } catch (err) {
    if (opts.strict) {
      rethrowIfConfigUnavailable(err);
      if (err instanceof ReplyError)
        throw new RuntimeSizingError('Could not read the runtime limits switch', { cause: err });
    }
    return false;
  }
}

/** Which pooled runner a task is bringing up — picks the admission planning weight. */
export type RuntimeKind = 'ddev' | 'app';

/** Docker label stamping the planning weight (MB) a runtime runner was admitted at, so the
 *  admission gate reads occupancy straight off `docker ps` with no `inspect` per container,
 *  and a runner keeps the weight it was budgeted at even if the config changes under it. */
export const RUNTIME_WEIGHT_LABEL = 'haive.runtime.weight.mb';

/** Host-derived caps folded with the admin runtime and agent overrides. Includes the byte
 *  budget and planning weights for the admission gate. Does NOT apply per-task overrides. */
export async function resolveRuntimeCaps(): Promise<RuntimeCaps> {
  const [
    memoryMb,
    cpus,
    maxConcurrent,
    ddevWeightMb,
    appWeightMb,
    agentWeightMb,
    browserWeightMb,
    agentFloor,
  ] = await Promise.all([
    configService.getNumber(CONFIG_KEYS.RUNTIME_MEMORY_MB, 0),
    configService.getNumber(CONFIG_KEYS.RUNTIME_CPUS, 0),
    configService.getNumber(CONFIG_KEYS.MAX_CONCURRENT_RUNTIMES, 0),
    configService.getNumber(CONFIG_KEYS.RUNTIME_DDEV_WEIGHT_MB, 0),
    configService.getNumber(CONFIG_KEYS.RUNTIME_APP_WEIGHT_MB, 0),
    configService.getNumber(CONFIG_KEYS.AGENT_WEIGHT_MB, 0),
    configService.getNumber(CONFIG_KEYS.RUNTIME_BROWSER_WEIGHT_MB, 0),
    configService.getNumber(CONFIG_KEYS.AGENT_FLOOR, 0),
  ]);
  const h = host();
  return deriveRuntimeCaps({
    totalMemMb: h.totalMemMb,
    cpuCount: h.cpuCount,
    overrides: {
      memoryMb,
      cpus,
      maxConcurrent,
      ddevWeightMb,
      appWeightMb,
      agentWeightMb,
      browserWeightMb,
      agentFloor,
    },
  });
}

// Spawn reads sizing for both the Docker caps and the weight label. A failed
// override read must not undo the fallback when the label is built next.
// Admission always supplies its own sizing and never uses this fallback.
async function spawnSizing(): Promise<RuntimeCaps> {
  try {
    return await resolveRuntimeCaps();
  } catch (err) {
    rethrowIfConfigUnavailable(err);
    log.warn({ err }, 'runtime cap resolve failed; using host defaults');
    return deriveRuntimeCaps(host());
  }
}

/** Planning weight (MB) for THIS task's runner of `kind`, stamped into the container label at
 *  create. A per-task memory pin wins outright: that is exactly what the container is allowed to
 *  occupy, so budgeting it at a class weight would under-count a deliberately fattened runner.
 *  Otherwise the kind's bare class weight. Falls back to that same class weight when the task
 *  rows cannot be read — never to 0, which would make the runner free.
 *
 *  The browser surcharge is deliberately NOT here. It used to be added for the whole lifetime of
 *  any task whose env template declared `browserTesting`, but the desktop does not start until
 *  step 07 (startBrowserDesktop), so a task sitting in discovery/spec steps was charged for a
 *  Chromium that did not exist — MEASURED: two of three live DDEV runners had zero
 *  Xvfb/x11vnc/chrome processes while each was charged 1536 MB for one, which is what parked
 *  other tasks against a budget that was not really spent. The surcharge is now applied for as
 *  long as the desktop is actually up, tracked per runner container in runtime-admission.ts
 *  (`markBrowserDesktopUp`/`Down`) and folded into occupancy there. A docker label cannot carry
 *  it because labels are immutable after create. */
export async function resolveRuntimeWeightMb(
  taskId: string,
  kind: RuntimeKind,
  sizing?: RuntimeCaps,
): Promise<number> {
  const caps = sizing ?? (await spawnSizing());
  const classWeight = kind === 'ddev' ? caps.ddevWeightMb : caps.appWeightMb;
  try {
    const t = await loadTaskResourceLimits(getDb(), taskId);
    if (t.memoryLimitMb != null && t.memoryLimitMb > 0) return t.memoryLimitMb;
    return classWeight;
  } catch {
    return classWeight;
  }
}

export function replayWeightMb(limits: RuntimeCaps, kind: RuntimeKind): number {
  const base = kind === 'ddev' ? limits.ddevWeightMb : limits.appWeightMb;
  return Math.min(limits.perRunnerMemoryMb, base + limits.browserWeightMb);
}

/** A replay cannot assume the default weight on a failed pin read. Its
 * desktop is mandatory, so reserve it now, clamped to the Docker ceiling. */
export async function resolveReplayCaps(
  taskId: string,
  limits: RuntimeCaps,
  kind: RuntimeKind,
  readPins = () => loadTaskResourceLimits(getDb(), taskId),
) {
  const pins = await readPins();
  const memoryMb = pins.memoryLimitMb ?? limits.perRunnerMemoryMb;
  return {
    caps: {
      memoryMb,
      cpus: pins.cpuLimitMilli == null ? limits.perRunnerCpus : pins.cpuLimitMilli / 1000,
      pidsLimit: limits.perRunnerPidsLimit,
    },
    weightMb: pins.memoryLimitMb ?? replayWeightMb(limits, kind),
  };
}

/** Effective per-container caps for a task's runner, or null when the governor is
 *  disabled (caller then spawns with no cap flags). Layers the per-task
 *  tasks.memoryLimitMb/cpuLimitMilli override on top of the derived caps. An unreadable config
 *  store rejects. A refused switch or sizing read uses host defaults under the task pins. */
export async function resolveRunnerCaps(taskId: string): Promise<EffectiveRuntimeCaps | null> {
  let caps: RuntimeCaps;
  try {
    if (!(await resourceLimitsEnabled({ strict: true }))) return null;
    caps = await spawnSizing();
  } catch (err) {
    if (!(err instanceof RuntimeSizingError)) throw err;
    log.warn({ err }, 'runtime limits switch read failed; using host defaults');
    caps = deriveRuntimeCaps(host());
  }
  let memoryMb = caps.perRunnerMemoryMb;
  let cpus = caps.perRunnerCpus;
  try {
    const t = await loadTaskResourceLimits(getDb(), taskId);
    if (t.memoryLimitMb != null) memoryMb = t.memoryLimitMb;
    if (t.cpuLimitMilli != null) cpus = t.cpuLimitMilli / 1000;
  } catch {
    /* no per-task override — keep the derived caps */
  }
  return { memoryMb, cpus, pidsLimit: caps.perRunnerPidsLimit };
}

// Support for benchmark-runner-db.test.ts: a fake observation port, crash hooks, a private artifact
// root and the lock-barrier helper for competing admissions. Synthetic data only.
import { randomBytes } from 'node:crypto';
import { chmodSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import postgres from 'postgres';
import { canonicalModelKey, type CliTokenUsage, type LivePriceRow } from '@haive/shared';
import type { InvocationEvidence } from '../../src/queues/cli-exec/invocation-evidence.js';
import type { SettledOutcome } from '../../src/benchmark/settlement.js';
import type {
  ObservationEvidence,
  ObservationPort,
  ObservationRequest,
  RunHookPoint,
} from '../../src/benchmark/run.js';
import { storePolicy, storeSnapshot } from './benchmark-judge-fixture.js';
import { waitForRowLock } from './benchmark-lock-barrier.js';

export const RUNNER_MODEL: string = storeSnapshot.requestedModel;

export class CrashError extends Error {}

const roots: string[] = [];
/** A private 0700 artifact root, removed by `removeRoots`. */
export function tempRoot(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'haive-runner-db-'));
  chmodSync(dir, 0o700);
  roots.push(dir);
  return dir;
}
export function removeRoots(): void {
  for (const d of roots.splice(0)) rmSync(d, { recursive: true, force: true });
}
export function walkFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const full = path.join(dir, name);
    return statSync(full).isDirectory() ? walkFiles(full) : [full];
  });
}
export const filesContaining = (dir: string, needle: string): string[] =>
  walkFiles(dir).filter((f) => readFileSync(f, 'latin1').includes(needle));

export const priceRow: LivePriceRow = {
  id: 'row-1',
  provider: 'claude-code',
  modelKey: canonicalModelKey(RUNNER_MODEL) ?? RUNNER_MODEL,
  source: 'litellm',
  rates: {
    inputRate: 0.000003,
    outputRate: 0.000015,
    cacheReadRate: 0.0000003,
    cacheWriteRate: 0.00000375,
    cacheWrite1hRate: 0.000006,
  },
  effectiveFrom: new Date('2026-01-01'),
};

const invocationEvidence = (over: Partial<InvocationEvidence> = {}): InvocationEvidence => ({
  raw: { frames: [], retainedBytes: 0, observedBytes: 0, complete: true },
  termination: { cause: 'exit', phase: 'after-create' },
  send: { stdinWritten: true, stdinClosed: true, turnSent: false, turnAccepted: false },
  models: [{ channel: 'served', model: RUNNER_MODEL, source: 'stream-json' }],
  cleanup: { status: 'verified-absent' },
  cleanupChecks: [],
  cleanupFailures: [],
  ...over,
});
const tokenUsage = (): CliTokenUsage => ({
  inputTokens: 100,
  outputTokens: 50,
  totalTokens: 150,
  cacheReadTokens: 10,
  cacheCreationTokens: 5,
});
export const settledOutcome = (over: Partial<SettledOutcome> = {}): SettledOutcome => ({
  exitCode: 0,
  rawOutput: 'answer',
  errorMessage: null,
  tokenUsage: tokenUsage(),
  modelIdentity: {
    requested: RUNNER_MODEL,
    served: RUNNER_MODEL,
    billed: [],
    source: 'stream-json',
    match: 'exact',
  },
  evidence: invocationEvidence(),
  ...over,
});
/** Terminal evidence of a cancelled run whose child was verified dead. */
export const cancelledOutcome = (): SettledOutcome =>
  settledOutcome({
    exitCode: null,
    rawOutput: '',
    tokenUsage: undefined,
    evidence: invocationEvidence({ termination: { cause: 'cancel', phase: 'after-create' } }),
  });
export const okEvidence = (over: Partial<ObservationEvidence> = {}): ObservationEvidence => ({
  outcome: settledOutcome(),
  observedCliVersion: null,
  effortDecision: null,
  prompts: { source: Buffer.from('source prompt'), final: Buffer.from('final prompt') },
  delivery: Buffer.from('delivery'),
  answer: Buffer.from('the answer'),
  parse: Buffer.from('{"ok":true}'),
  candidate: null,
  evidenceJson: { note: 'synthetic' },
  provider: { name: 'claude-code', authMode: 'api_key', cacheTtl: '5m', chosen: priceRow },
  postApplyHash: null,
  apply: null,
  ...over,
});

/** Strictly increasing and far from the database clock, so endedAt never precedes a dispatch stamp. */
export class Clock {
  private n = 0;
  private m = 0;
  readonly now = () => new Date(Date.UTC(2030, 0, 1, 0, 0, 0) + ++this.n * 1000);
  readonly monotonic = () => (this.m += 7);
}

export interface PortStats {
  executeCalls: number;
  preflightCalls: number;
}
export const newStats = (): PortStats => ({ executeCalls: 0, preflightCalls: 0 });

export class FakePort implements ObservationPort {
  constructor(
    readonly stats: PortStats = newStats(),
    private readonly onExecute: (
      req: ObservationRequest,
      opts: { signal?: AbortSignal },
    ) => Promise<ObservationEvidence> | ObservationEvidence = () => okEvidence(),
  ) {}
  async preflight() {
    this.stats.preflightCalls += 1;
    return { ok: true as const };
  }
  async execute(req: ObservationRequest, opts: { signal?: AbortSignal }) {
    this.stats.executeCalls += 1;
    return this.onExecute(req, opts);
  }
}

/** Throws a CrashError the first time the controller reaches `point`: a real crash leaves that state. */
export const crashAt = (point: RunHookPoint) => ({
  at(reached: RunHookPoint) {
    if (reached === point) throw new CrashError();
  },
});
export const recordHooks = () => {
  const reached: RunHookPoint[] = [];
  return { reached, hooks: { at: (p: RunHookPoint) => void reached.push(p) } };
};

export interface RunnerPolicyOptions {
  slots?: number;
  judgeSlots?: Parameters<typeof storePolicy>[0];
  aggregate?: { calls: number; tokens: number | null; usd: number | null };
}
/** The shared store policy with `slots` contestant slots (`contestant-1..n`) and chosen caps. */
export function runnerPolicy(opts: RunnerPolicyOptions = {}) {
  const n = opts.slots ?? 1;
  const p = storePolicy(opts.judgeSlots ?? []);
  return {
    ...p,
    slots: Array.from({ length: n }, (_, i) => ({
      id: `contestant-${i + 1}`,
      cellId: 'cell',
      phase: 'pilot',
      runIndex: i,
    })),
    limits: { ...p.limits, maxCalls: n },
    admission: { ...p.admission, aggregate: opts.aggregate ?? { ...p.admission.aggregate } },
  };
}

/** Starts each operation on its own connection and proves, through pg_locks, that it is queued
 *  behind the experiment row lock this function holds, in the given order, before releasing. */
export async function competingAdmissions<T>(
  url: string,
  pg: postgres.Sql,
  experimentId: string,
  operations: ((sql: postgres.Sql) => PromiseLike<T>)[],
): Promise<PromiseSettledResult<T>[]> {
  const clients = operations.map(() => postgres(url, { max: 1, onnotice: () => {} }));
  let claims: Promise<PromiseSettledResult<T>>[] = [];
  try {
    const backends = await Promise.all(clients.map((sql) => sql`SELECT pg_backend_pid() AS pid`));
    await pg.begin(async (tx) => {
      await tx`SELECT id FROM benchmark_experiments WHERE id = ${experimentId} FOR SHARE`;
      for (const [i, operation] of operations.entries()) {
        claims.push(
          Promise.resolve()
            .then(() => operation(clients[i]!))
            .then(
              (value) => ({ status: 'fulfilled', value }) as const,
              (reason: unknown) => ({ status: 'rejected', reason }) as const,
            ),
        );
        await waitForRowLock(
          pg,
          backends[i]![0]!.pid as number,
          'benchmark_experiments',
          experimentId,
        );
      }
    });
    return await Promise.all(claims);
  } finally {
    await Promise.allSettled(claims);
    await Promise.all(clients.map((sql) => sql.end({ timeout: 5 })));
  }
}

export const secretValue = (): string => ['sk', '-', randomBytes(24).toString('hex')].join('');

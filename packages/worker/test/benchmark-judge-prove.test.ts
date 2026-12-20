import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { runJudgeObservation } from '../src/benchmark/judge-admission.js';
import type { JudgePort } from '../src/benchmark/judge-exec.js';
import {
  judgeBuilt,
  judgeWorld,
  removeArtifactDirs,
} from './support/benchmark-judge-admission-fixture.js';

afterAll(removeArtifactDirs);
afterEach(() => vi.useRealTimers());

const world = () => judgeWorld(judgeBuilt());
const run = (w: Awaited<ReturnType<typeof world>>, signal?: AbortSignal) =>
  runJudgeObservation(w.deps, w.input({ signal }));
const rows = (w: Awaited<ReturnType<typeof world>>) => [...w.store.rows.values()];

describe('judge proof before the stamp', () => {
  it('T871-3 preserves cleanup codes in the admission refusal', async () => {
    const w = await world();
    Object.assign(w.port, {
      prove: async () => ({
        ok: false,
        code: 'lease_unavailable',
        cleanupCode: 'lease_finish_unverified',
      }),
    });
    expect(await run(w)).toMatchObject({
      status: 'refused',
      code: 'proof_refused',
      cleanupCode: 'lease_finish_unverified',
    });
    expect(w.port.executeCalls).toBe(0);
  });
  it('refuses without sending and resumes the same reservation and request', async () => {
    const w = await world();
    const release = vi.fn(async () => undefined);
    const prove = vi
      .fn()
      .mockResolvedValueOnce({ ok: false, code: 'image_mismatch' })
      .mockResolvedValue({ ok: true, proof: { release } });
    Object.assign(w.port, { prove });
    const first = await run(w);
    expect(first).toMatchObject({
      status: 'refused',
      code: 'proof_refused',
      detail: 'image_mismatch',
    });
    const saved = structuredClone(rows(w)[0]!);
    expect(saved.dispatchedAt).toBeNull();
    expect(saved.outcome).toBeNull();
    expect(w.port.executeCalls).toBe(0);
    expect(await run(w)).toMatchObject({ status: 'finalized', observationId: saved.id });
    expect(rows(w)).toHaveLength(1);
    expect(rows(w)[0]!.request).toEqual(saved.request);
    expect(w.log.filter((v) => v === 'reserve')).toHaveLength(1);
    expect(prove.mock.calls[0]![0]).toEqual(prove.mock.calls[1]![0]);
    expect(w.port.executeCalls).toBe(1);
    expect(release).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['judge_already_dispatched', 'lost_claim'],
    ['judge_already_finalized', 'already_finalized'],
    ['experiment_not_open', 'experiment_not_open'],
  ] as const)(
    'releases exactly once on %s, even when release rejects',
    async (failure, expected) => {
      const w = await world();
      const release = vi.fn(async () => {
        throw new Error('untrusted release');
      });
      Object.assign(w.port, { prove: async () => ({ ok: true, proof: { release } }) });
      w.store.failNext('dispatch', failure);
      const result = await run(w);
      expect(result.status === 'refused' ? result.code : result.status).toBe(expected);
      expect(release).toHaveBeenCalledTimes(1);
      expect(w.port.executeCalls).toBe(0);
    },
  );

  it('cancels unsent on a late abort and releases exactly once', async () => {
    const w = await world();
    const ac = new AbortController();
    const release = vi.fn(async () => undefined);
    Object.assign(w.port, {
      prove: async () => {
        ac.abort();
        return { ok: true, proof: { release } };
      },
    });
    expect(await run(w, ac.signal)).toMatchObject({
      status: 'finalized',
      result: {
        outcome: 'cancelled',
        admissionUsage: { tokens: 0, usd: 0 },
      },
    });
    expect(rows(w)[0]!.dispatchedAt).toBeNull();
    expect(w.port.executeCalls).toBe(0);
    expect(release).toHaveBeenCalledTimes(1);
  });

  it('passes the proof to execute after the stamp and never resends an execute throw', async () => {
    const w = await world();
    const proof = { release: vi.fn(async () => undefined) };
    const prove = vi.fn(async () => ({ ok: true, proof }));
    let observedDispatch: string | null | undefined;
    let observedProof: unknown;
    const execute = vi.fn(async (_req, opts) => {
      observedDispatch = rows(w)[0]!.dispatchedAt;
      observedProof = opts.proof;
      throw new Error('possibly sent');
    });
    w.deps.port = { preflight: w.port.preflight.bind(w.port), prove, execute } as JudgePort;
    expect(await run(w)).toMatchObject({ status: 'finalized', result: { outcome: 'unknown' } });
    expect(await run(w)).toMatchObject({ status: 'already_finalized' });
    expect(prove).toHaveBeenCalledTimes(1);
    expect(execute).toHaveBeenCalledTimes(1);
    expect(observedDispatch).toEqual(expect.any(String));
    expect(observedProof).toBe(proof);
    expect(proof.release).toHaveBeenCalledTimes(1);
  });

  it('bounds a faulty proof release without changing the lost-claim result', async () => {
    const w = await world();
    vi.useFakeTimers();
    const release = vi.fn(() => new Promise<void>(() => undefined));
    Object.assign(w.port, { prove: async () => ({ ok: true, proof: { release } }) });
    Object.assign(w.deps, { releaseMs: 7 });
    w.store.failNext('dispatch', 'judge_already_dispatched');
    const done = run(w);
    await vi.waitFor(() => expect(release).toHaveBeenCalledTimes(1));
    await vi.advanceTimersByTimeAsync(7);
    expect(await done).toMatchObject({ status: 'lost_claim' });
  });
});

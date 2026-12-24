import './support/benchmark-enforcement-fake.js';
import { randomBytes } from 'node:crypto';
import { sha256 } from '@haive/module-benchmarks/pack-codec';
import { describe, expect, it, vi } from 'vitest';
import { setupJudgedChain, world } from './support/benchmark-bench-judged-chain-fixture.js';
import { ReplayRefusal } from '../src/benchmark/replay.js';
import * as routing from '../src/benchmark/replay-routing.js';
vi.mock('@haive/module-benchmarks/graders', async (original) => ({
  ...(await original<typeof import('@haive/module-benchmarks/graders')>()),
  checkPackGraderReadiness: () => ({ graderReady: true }),
}));
vi.mock('@haive/module-benchmarks/pack-admission', async (original) => ({
  ...(await original<typeof import('@haive/module-benchmarks/pack-admission')>()),
  checkPackCaptureReadiness: () => ({ runnable: true }),
}));

setupJudgedChain();

describe('bench run terminal judged refusals', () => {
  it.each(['lease_finish_unverified', 'recover_required'] as const)(
    'T871-3 carries %s from a judge proof refusal to CLI output',
    async (cleanupCode) => {
      const w = await world();
      vi.mocked(w.judge.prove!).mockResolvedValue({
        ok: false,
        code: 'store_unreachable',
        cleanupCode,
      });
      const result = await w.invoke();
      expect(result.code).toBe(3);
      expect(result.lines).toContainEqual(
        expect.objectContaining({
          result: 'refused',
          code: 'proof_refused',
          detail: 'store_unreachable',
          cleanupCode,
        }),
      );
      expect(w.judge.execute).not.toHaveBeenCalled();
    },
  );
  it('refuses an unblinded candidate before constructing a judge port or reserving calibration', async () => {
    const w = await world();
    const execute = vi.mocked(w.port.execute).getMockImplementation()!;
    vi.mocked(w.port.execute).mockImplementation(async (req, opts) => {
      const evidence = await execute(req, opts);
      const answer = JSON.parse(evidence.answer!.toString());
      answer.rationale = 'The anthropic contestant supplies this rationale.';
      evidence.answer = Buffer.from(JSON.stringify(answer));
      return evidence;
    });
    const result = await w.invoke();
    expect(result.code).toBe(3);
    expect(result.lines).toContainEqual(
      expect.objectContaining({ code: 'prompt_refused', detail: 'unblinded' }),
    );
    expect(w.judgePort).not.toHaveBeenCalled();
    expect(w.judge.prove).not.toHaveBeenCalled();
    expect(w.judge.execute).not.toHaveBeenCalled();
    expect(w.judges.reserveObservation).not.toHaveBeenCalled();
    expect(w.judges.rows.size).toBe(0);
    expect(w.close).toHaveBeenCalledOnce();
  });

  it('prints the rule and place of a refused secret, never the text', async () => {
    const w = await world();
    const secret = ['ghp', '_', randomBytes(18).toString('hex')].join('');
    const execute = vi.mocked(w.port.execute).getMockImplementation()!;
    vi.mocked(w.port.execute).mockImplementation(async (req, opts) => {
      const evidence = await execute(req, opts);
      evidence.answer = Buffer.from(`answer ${secret}`);
      return evidence;
    });
    const result = await w.invoke();
    expect(result.lines).toContainEqual(
      expect.objectContaining({
        secretRefusal: { rule: 'provider key', member: 'answer', line: 1 },
      }),
    );
    expect(JSON.stringify(result.lines)).not.toContain(secret);
  });

  it('reports an unusable calibration observation as unqualified without candidate reservations', async () => {
    const w = await world();
    const execute = vi.mocked(w.judge.execute).getMockImplementation()!;
    vi.mocked(w.judge.execute).mockImplementation(async (req, opts) => {
      const evidence = await execute(req, opts);
      evidence.outcome!.exitCode = 1;
      return evidence;
    });
    const result = await w.invoke();
    expect(result.code).toBe(3);
    expect(result.lines).toContainEqual(
      expect.objectContaining({ code: 'unqualified', detail: 'failed' }),
    );
    expect(w.judge.execute).toHaveBeenCalledOnce();
    expect([...w.judges.rows.values()].every((r) => r.kind === 'calibration')).toBe(true);
  });
  it('names the exclusion that stopped a calibration observation', async () => {
    const w = await world();
    const execute = vi.mocked(w.judge.execute).getMockImplementation()!;
    vi.mocked(w.judge.execute).mockImplementation(async (req, opts) => {
      const evidence = await execute(req, opts);
      evidence.isolation!.delivered = { promptSha256: sha256('another prompt') };
      return evidence;
    });
    const result = await w.invoke();
    expect(result.code).toBe(3);
    expect(result.lines).toContainEqual(
      expect.objectContaining({ code: 'unqualified', detail: 'prompt_mismatch' }),
    );
  });
  it('names the preflight refusal of a calibration call', async () => {
    const w = await world();
    vi.mocked(w.judge.preflight).mockResolvedValue({ ok: false, code: 'runtime_mismatch' });
    const result = await w.invoke();
    expect(result.code).toBe(3);
    expect(result.lines).toContainEqual(
      expect.objectContaining({ code: 'preflight_refused', detail: 'runtime_mismatch' }),
    );
    expect(w.judge.execute).not.toHaveBeenCalled();
  });
  it.each([
    'corpus_invalid',
    'not_calibratable',
    'author_family_unavailable',
    'contestant_unknown',
    'identity_refused',
    'unqualified',
  ] as const)('does not send for terminal replay refusal %s', async (code) => {
    const w = await world();
    vi.spyOn(routing, 'replayStoredRun').mockRejectedValue(
      new ReplayRefusal(code, { state: 'needs_judge', code }),
    );
    const result = await w.invoke();
    expect(result.code).toBe(3);
    expect(result.lines).toContainEqual(expect.objectContaining({ code }));
    expect(w.judge.execute).not.toHaveBeenCalled();
    expect(w.judges.rows.size).toBe(0);
  });
});

import { randomUUID } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import * as contracts from '../src/contracts.js';
import * as storageContracts from '../src/judge/storage-contracts.js';
import * as stores from '../src/store.js';
import { storePolicy, judgeSlot, requestManifest, judgeResult } from './fixtures/judge-store.js';

describe('judge storage contracts', () => {
  it('accepts a versioned shared aggregate budget with explicit judge sub-budget', () => {
    expect(contracts.experimentPolicySchema.parse(storePolicy())).toEqual(storePolicy());
  });
  it('retains null unknown caps and envelopes, never substitutes zero', () => {
    const policy = storePolicy();
    policy.admission.aggregate.tokens = null;
    policy.admission.aggregate.usd = null;
    policy.admission.judge.tokens = null;
    policy.admission.judge.usd = null;
    policy.admission.judgeSlots[0]!.envelope = { tokens: null, usd: null };
    expect(contracts.experimentPolicySchema.parse(policy)).toEqual(policy);
  });
  it.each([
    'duplicate',
    'candidate-control',
    'calibration-target',
    'missing-target',
    'unit-mismatch',
  ])('refuses a declared judge binding: %s', (variant) => {
    const p = storePolicy([judgeSlot('judge-1', 'candidate')]);
    if (variant === 'duplicate') p.admission.judgeSlots.push(p.admission.judgeSlots[0]!);
    if (variant === 'candidate-control') p.admission.judgeSlots[0]!.controlId = 'ideal';
    if (variant === 'calibration-target') p.admission.judgeSlots[0]!.kind = 'calibration';
    if (variant === 'missing-target') p.admission.judgeSlots[0]!.targetSlotId = 'absent';
    if (variant === 'unit-mismatch') p.admission.judgeSlots[0]!.unitId = 'other';
    expect(contracts.experimentPolicySchema.safeParse(p).success).toBe(false);
  });
  it('bounds declared judge slots using the injected experiment limit', () => {
    const policy = storePolicy([judgeSlot('a'), judgeSlot('b')]);
    const schema = contracts.createExperimentPolicySchema(1);
    expect(schema.safeParse(policy).success).toBe(false);
  });
  it.each([
    'sourcePromptSha256',
    'finalPromptSha256',
    'factsSha256',
    'groundingSha256',
    'mappingSha256',
    'seed',
    'permutation',
    'protocolVersion',
    'rubricVersion',
    'excerptVersion',
    'excerpts',
  ])('requires immutable request constituent %s', (field) => {
    const request = requestManifest() as Record<string, unknown>;
    expect(storageContracts.judgeRequestManifestSchema.safeParse(request).success).toBe(true);
    delete request[field];
    expect(storageContracts.judgeRequestManifestSchema.safeParse(request).success).toBe(false);
  });
  it('requires ordered, complete excerpt/mapping identities', () => {
    const request = requestManifest();
    request.excerpts[0]!.spans[0]!.sourceEndByte = -1;
    expect(storageContracts.judgeRequestManifestSchema.safeParse(request).success).toBe(false);
    const mismatch = requestManifest();
    mismatch.excerpts[0]!.criterionId = 'other';
    expect(storageContracts.judgeRequestManifestSchema.safeParse(mismatch).success).toBe(false);
  });
  it('pins storage limits and proves item/span bounds with injected small limits', () => {
    expect(storageContracts.JUDGE_STORAGE_LIMITS).toEqual({ maxItems: 128, maxSpans: 128 });
    const schema = storageContracts.makeJudgeRequestManifestSchema({ maxItems: 1, maxSpans: 1 });
    const request = requestManifest();
    expect(schema.safeParse(request).success).toBe(true);
    request.excerpts[0]!.spans.push(request.excerpts[0]!.spans[0]!);
    expect(schema.safeParse(request).success).toBe(false);
    const more = requestManifest();
    more.permutation.push({ criterionId: 'fact-2', requestId: 'q0002' });
    more.excerpts.push({ ...more.excerpts[0]!, criterionId: 'fact-2' });
    expect(schema.safeParse(more).success).toBe(false);
    expect(() => storageContracts.makeJudgeRequestManifestSchema({ maxItems: 0 })).toThrow();
  });
  it('retains unknown result evidence and requires a raw response and votes for completed calls', () => {
    expect(storageContracts.judgeResultSchema.parse(judgeResult('unknown'))).toEqual(
      judgeResult('unknown'),
    );
    expect(
      storageContracts.judgeResultSchema.safeParse({ ...judgeResult(), votes: null }).success,
    ).toBe(false);
    expect(
      storageContracts.judgeResultSchema.safeParse({ ...judgeResult(), rawResponse: null }).success,
    ).toBe(false);
    expect(
      storageContracts.judgeResultSchema.safeParse({
        ...judgeResult(),
        admissionUsage: { tokens: -1, usd: 0 },
      }).success,
    ).toBe(false);
  });
  it('requires identity on a completed judge result', () => {
    expect(storageContracts.judgeResultSchema.safeParse(judgeResult()).success).toBe(true);
    expect(
      storageContracts.judgeResultSchema.safeParse({
        ...judgeResult(),
        identity: null,
      }).success,
    ).toBe(false);
  });
  it('returns exact ledger decimals without converting money to Number', async () => {
    const sql = vi.fn().mockResolvedValue([
      {
        reserved_tokens: '100',
        reserved_usd: '1.000000000000000001',
        charged_tokens: '20',
        charged_usd: '0.123456789012345678901',
      },
    ]);
    const ledger = await new stores.JudgeStore(sql as never).getAdmissionLedger(randomUUID());
    expect(ledger[0]).toMatchObject({
      reservedTokens: '100',
      reservedUsd: '1.000000000000000001',
      chargedTokens: '20',
      chargedUsd: '0.123456789012345678901',
    });
  });
  it('rejects secrets before SQL and invalid ids before pool access', async () => {
    const sql = vi.fn();
    const store = new stores.JudgeStore(sql as never);
    const request = requestManifest();
    request.dispatch.build = 'api_key=' + 'sk-' + 'A'.repeat(48);
    await expect(
      store.reserveObservation({
        experimentId: randomUUID(),
        slotId: 'judge-1',
        targetRunId: null,
        request,
      }),
    ).rejects.toThrow();
    await expect(store.getObservation('bad')).rejects.toThrow();
    expect(sql).not.toHaveBeenCalled();
  });
});

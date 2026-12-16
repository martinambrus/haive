import { hash } from './benchmark-fixture.js';

export const storeSnapshot = {
  stepId: '00-triage',
  fixtureId: 'triage-a',
  unitId: 'triage-a',
  agentId: null,
  seat: null,
  build: 'test-build',
  sourceHash: hash('source'),
  sourcePromptHash: hash('source-prompt'),
  finalPromptHash: hash('final-prompt'),
  fixtureHash: hash('fixture'),
  providerSnapshot: {},
  requestedModel: 'test-contestant',
  effort: 'none' as const,
  effortSource: 'step' as const,
  cliVersion: null,
  imageIdentity: null,
};
export const envelope: { tokens: number | null; usd: number | null } = { tokens: 100, usd: 1 };
export const caps: { calls: number; tokens: number | null; usd: number | null } = {
  calls: 10,
  tokens: 1000,
  usd: 10,
};
export const judgeSlot = (id = 'judge-1', kind: 'calibration' | 'candidate' = 'calibration') => ({
  id,
  kind,
  unitId: 'triage-a',
  targetSlotId: kind === 'candidate' ? 'contestant-1' : null,
  controlId: kind === 'calibration' ? 'ideal' : null,
  repeatIndex: 0 as const,
  order: 'seeded' as const,
  judgePolicyHash: hash('judge-policy'),
  calibrationIdentity: hash('calibration'),
  envelope,
});
export function storePolicy(slots = [judgeSlot()]) {
  return {
    cells: [{ id: 'cell', snapshot: storeSnapshot }],
    slots: [{ id: 'contestant-1', cellId: 'cell', phase: 'pilot', runIndex: 0 }],
    limits: { maxCalls: 1, wallMs: 1000 },
    graderVersion: 's5a-v4',
    admission: {
      schemaVersion: 1 as const,
      planHash: hash('dry-plan'),
      aggregate: { ...caps },
      judge: { ...caps },
      contestantEnvelope: { ...envelope },
      judgeSlots: slots,
    },
  };
}
export function requestManifest() {
  return {
    schemaVersion: 1,
    protocolVersion: 's5c-protocol-v1',
    rubricVersion: 's5a-v4',
    excerptVersion: 'excerpt-v1',
    sourcePromptSha256: hash('prompt'),
    finalPromptSha256: hash('prompt'),
    factsSha256: hash('facts'),
    groundingSha256: hash('grounding'),
    mappingSha256: hash('mapping'),
    seed: 'seed-1',
    permutation: [{ criterionId: 'fact-1', requestId: 'q0001' }],
    excerpts: [
      {
        criterionId: 'fact-1',
        sourceSha256: hash('output'),
        excerptSha256: hash('excerpt'),
        spans: [
          {
            field: '$.rationale',
            sourceSha256: hash('field'),
            originalChars: 10,
            originalBytes: 10,
            sourceStartByte: 0,
            sourceEndByte: 10,
            excerptStartByte: 0,
            excerptEndByte: 10,
          },
        ],
      },
    ],
    artifactRef: 'artifact:judge-request',
    dispatch: {
      requestedModel: 'synthetic-judge',
      cli: 'test',
      adapter: 'test',
      cliVersion: 'v1',
      imageIdentity: 'sha256:' + hash('image'),
      build: 'test-build',
      effort: 'none',
      effortSource: 'none',
      configSha256: hash('config'),
      toolsPolicySha256: hash('tools-off'),
      familyMapVersion: 'test-map',
      familyMapSha256: hash('map'),
    },
  };
}
export function judgeResult(
  outcome: 'completed' | 'failed' | 'timed_out' | 'cancelled' | 'unknown' = 'completed',
) {
  return {
    outcome,
    startedAt: null,
    endedAt: '2026-12-16T22:00:00.000Z',
    durationMs: null,
    rawResponse:
      outcome === 'completed' ? { artifactRef: 'artifact:reply', sha256: hash('reply') } : null,
    votes: outcome === 'completed' ? [{ criterionId: 'q0001', verdict: 'established' }] : null,
    exclusions: [],
    identity:
      outcome === 'completed'
        ? {
            servedModel: 'synthetic-judge',
            family: 'deepseek',
            familyMapVersion: 'test-map',
            familyMapSha256: hash('map'),
            cli: 'test',
            adapter: 'test',
            promptSha256: hash('prompt'),
            rubricVersion: 's5a-v4',
            repeatIndex: 0,
          }
        : null,
    billedModel: null,
    observedModels: null,
    effortDecision: null,
    tools: null,
    usage: null,
    cost: null,
    admissionUsage: { tokens: null, usd: null },
  };
}
export const contestantResult = {
  outcome: 'succeeded',
  exclusions: [],
  startedAt: null,
  endedAt: '2026-12-16T22:00:00.000Z',
  durationMs: null,
  effortDecision: null,
  servedModel: null,
  usage: null,
  cost: null,
  tools: null,
  touchedTests: [],
  artifactRef: null,
  preApplyHash: null,
  postApplyHash: null,
};

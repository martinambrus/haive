import { createHash, randomUUID } from 'node:crypto';
import type { CliTokenUsage, LivePriceRow } from '@haive/shared';
import {
  buildJudgePrompt,
  type BuiltJudgePrompt,
  type FamilyMap,
} from '@haive/module-benchmarks/judge';
import { canonicalJson, sha256 } from '@haive/module-benchmarks/pack-codec';
import type { InvocationEvidence } from '../../src/queues/cli-exec/invocation-evidence.js';
import type {
  JudgeExecEvidence,
  JudgeIsolationFacts,
  JudgeProfile,
  JudgeSettlementInput,
} from '../../src/benchmark/judge-exec.js';
import type { SettledOutcome } from '../../src/benchmark/settlement.js';

export const STAMP = '2026-01-01T00:00:00.000Z';
export const END = '2026-01-01T00:01:00.000Z';
export const SERVED = 'judge-served-a';
export const CONTESTANT = 'contestant-model-a';
export const CLI_VERSION = '2.1.0';
export const SHARED_VOLUME = 'cache-volume-ro';

/** A test-local family map: the hash is the module's own definition. */
export function buildFamilyMap(models: FamilyMap['models'], version = 'test-family-v1'): FamilyMap {
  return { version, models, sha256: sha256(canonicalJson({ version, models })) };
}
export const familyMap = buildFamilyMap({
  [SERVED]: 'zai',
  'judge-served-b': 'moonshot',
  'judge-anthropic': 'anthropic',
  'judge-same-family': 'zai',
  [CONTESTANT]: 'anthropic',
  'contestant-zai': 'zai',
});

export function judgeProfile(over: Partial<JudgeProfile> = {}): JudgeProfile {
  return {
    transport: 'claude-code',
    cli: 'claude',
    adapter: 'claude-code',
    requestedModel: 'judge-requested-a',
    servedModel: SERVED,
    effort: 'high',
    effortSource: 'step',
    cliVersion: CLI_VERSION,
    imageIdentity: `sha256:${'a'.repeat(64)}`,
    build: 'test-build',
    configSha256: 'b'.repeat(64),
    credentialRef: 'ref:judge-a',
    limits: { timeoutMs: 1000, maxOutputBytes: 1 << 20 },
    ...over,
  };
}

let built: BuiltJudgePrompt | undefined;
/** Built once: tiny synthetic items through the module's own prompt builder. */
export function builtPrompt(): BuiltJudgePrompt {
  built ??= buildJudgePrompt({
    context: 'synthetic context',
    seed: 'seed-1',
    identityEvidence: {
      contestant: { servedModel: 'claude-opus-5-5', family: 'anthropic' },
      packAuthorFamily: 'openai',
      runLabels: [],
    },
    items: ['c1', 'c2'].map((id) => ({
      criterionId: id,
      fact: `fact ${id}`,
      penalty: false,
      grounding: null,
      excerpt: `excerpt ${id}`,
      truncated: false,
      originalChars: 10,
      sourceSha256: 'c'.repeat(64),
      fields: [],
    })),
  });
  return built;
}
export const replyFor = (b: BuiltJudgePrompt, verdict = 'established'): string =>
  JSON.stringify({
    verdicts: b.permutation.map((p) => ({ criterionId: p.requestId, verdict })),
  });
export const responseOf = (raw: string) => {
  const digest = createHash('sha256').update(Buffer.from(raw)).digest('hex');
  return { artifactRef: `artifact:blob:sha256:${digest}`, sha256: digest };
};

export const row: LivePriceRow = {
  id: 'row-1',
  provider: 'claude-code',
  modelKey: SERVED,
  source: 'litellm',
  rates: {
    inputRate: 3,
    outputRate: 15,
    cacheReadRate: 0.3,
    cacheWriteRate: 3.75,
    cacheWrite1hRate: 6,
  },
  effectiveFrom: new Date('2026-01-01'),
};
export const usage = (over: Partial<CliTokenUsage> = {}): CliTokenUsage => ({
  inputTokens: 100,
  outputTokens: 50,
  totalTokens: 150,
  cacheReadTokens: 10,
  cacheCreationTokens: 5,
  ...over,
});

export function invocationEvidence(over: Partial<InvocationEvidence> = {}): InvocationEvidence {
  return {
    raw: { frames: [], retainedBytes: 0, observedBytes: 0, complete: true },
    termination: { cause: 'exit', phase: 'after-create' },
    send: { stdinWritten: true, stdinClosed: true, turnSent: false, turnAccepted: false },
    models: [{ channel: 'served', model: SERVED, source: 'stream-json' }],
    cleanup: { status: 'verified-absent', id: 'ctr-1' },
    cleanupChecks: [],
    cleanupFailures: [],
    ...over,
  };
}
export const verifiedPolicy = () =>
  ({
    version: 1,
    transport: 'claude-code',
    model: SERVED,
    effort: 'high',
    nativeWebDenials: ['WebSearch', 'WebFetch'],
    toolsOff: true,
    mcpInventory: [],
    enforcement: 'verified',
  }) as NonNullable<SettledOutcome['transportPolicy']>;
export const cleanToolUsage = () =>
  ({
    source: 'stream',
    coverage: 'full',
    tools: {},
    mcp: [],
    subagents: [],
    skills: { invoked: [], read: [] },
    agents: { assigned: [], read: [] },
    loaded: { agents: [], skills: [], mcpServers: [], toolCount: 0 },
  }) as NonNullable<SettledOutcome['toolUsage']>;

/** A clean tools-off judge call that exited on its own, reply = every verdict established. */
export function cleanOutcome(over: Partial<SettledOutcome> = {}): SettledOutcome {
  return {
    transportPolicy: verifiedPolicy(),
    toolUsage: cleanToolUsage(),
    exitCode: 0,
    rawOutput: replyFor(builtPrompt()),
    errorMessage: null,
    tokenUsage: usage(),
    modelIdentity: {
      requested: SERVED,
      served: SERVED,
      billed: [],
      source: 'stream-json',
      match: 'exact',
    },
    evidence: invocationEvidence(),
    ...over,
  };
}

export function isolationFacts(over: Partial<JudgeIsolationFacts> = {}): JudgeIsolationFacts {
  const id = randomUUID();
  return {
    scratch: { cwd: `cwd-${id}`, home: `home-${id}`, session: `session-${id}`, empty: true },
    steering: { steerable: false, stdinInitial: false, interactive: false },
    mcp: { configured: [] },
    network: { mode: 'none' },
    mounts: [
      { kind: 'tmpfs', source: null, target: '/tmp', readOnly: false },
      { kind: 'volume', source: 'lease-vol-1', target: '/home/judge', readOnly: false },
    ],
    delivered: { promptSha256: builtPrompt().promptSha256 },
    created: { containers: ['ctr-1'], volumes: ['lease-vol-1'] },
    removed: { containers: ['ctr-1'], volumes: ['lease-vol-1'] },
    image: { id: judgeProfile().imageIdentity, configSha256: judgeProfile().configSha256 },
    ...over,
  };
}

export function execEvidence(over: Partial<JudgeExecEvidence> = {}): JudgeExecEvidence {
  return {
    outcome: cleanOutcome(),
    observedCliVersion: CLI_VERSION,
    effortDecision: { level: 'high', source: 'step' },
    provider: { name: 'claude-code', authMode: 'api_key', cacheTtl: '5m', chosen: row },
    isolation: isolationFacts(),
    ...over,
  };
}

export function settlementInput(over: Partial<JudgeSettlementInput> = {}): JudgeSettlementInput {
  const b = builtPrompt();
  return {
    dispatchedAt: STAMP,
    endedAt: END,
    durationMs: 60_000,
    controllerLost: false,
    cancelRequested: false,
    evidence: execEvidence(),
    profile: judgeProfile(),
    built: { promptSha256: b.promptSha256, permutation: b.permutation },
    repeatIndex: 0,
    rubricVersion: 'rubric-1',
    eligibility: {
      contestant: { servedModel: CONTESTANT, cli: 'claude', observedModels: [CONTESTANT] },
      packAuthorFamily: 'openai',
    },
    familyMap,
    response: responseOf(replyFor(b)),
    secretRefused: false,
    outputRefused: false,
    usedScratch: new Set(),
    sharedReadOnlyVolumes: [SHARED_VOLUME],
    ...over,
  };
}
/** Input whose outcome, reply bytes and published response agree with each other. */
export function inputWithReply(
  raw: string,
  outcomeOver: Partial<SettledOutcome> = {},
): JudgeSettlementInput {
  return settlementInput({
    evidence: execEvidence({ outcome: cleanOutcome({ rawOutput: raw, ...outcomeOver }) }),
    response: responseOf(raw),
  });
}
/** Input with the outcome and evidence overridden, everything else perfect. */
export function inputWith(
  outcomeOver: Partial<SettledOutcome>,
  evidenceOver: Partial<JudgeExecEvidence> = {},
  over: Partial<JudgeSettlementInput> = {},
): JudgeSettlementInput {
  return settlementInput({
    evidence: execEvidence({ outcome: cleanOutcome(outcomeOver), ...evidenceOver }),
    ...over,
  });
}

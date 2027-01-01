import { resolveServedModel } from '@haive/shared';
import {
  assertJudgeEligible,
  familyOf,
  observationIdentitySchema,
  parseJudgeReplyWithMetadata,
  type FamilyMap,
  type JudgeOptions,
  type JudgeResult,
} from '@haive/module-benchmarks/judge';
import { assertSafeData, SecretRefusal, sha256 } from '@haive/module-benchmarks/pack-codec';
import {
  JUDGE_VIOLATIONS,
  type JudgeEligibilityInput,
  type JudgeIdentityVerdict,
  type JudgeIsolationFacts,
  type JudgeProfile,
  type JudgeSettlementInput,
  type JudgeViolation,
} from './judge-exec.js';
import { settle, type SettledOutcome } from './settlement.js';

/**
 * S5c C3: from one call's evidence to the one JudgeResult it finalizes. Pure: no store, no
 * process, no clock. Settlement reuses `settle()` for the CLI-level classification (exit,
 * deadline, cancel, overflow, cleanup, usage, cost) and adds the judge rules on top.
 */

type Data = NonNullable<JudgeResult['usage']>;
const json = (value: unknown): Data => JSON.parse(JSON.stringify(value)) as Data;
const NO_PROVIDER = { name: null, authMode: 'api_key', cacheTtl: '5m', chosen: null } as const;

/** Unique violations in the order JUDGE_VIOLATIONS declares them. */
const ordered = (found: Iterable<JudgeViolation>): JudgeViolation[] => {
  const set = new Set(found);
  return JUDGE_VIOLATIONS.filter((v) => set.has(v));
};

const HEX64 = /^[a-f0-9]{64}$/;
const isGatewayFact = (n: Record<string, unknown>): boolean => {
  const env = n.proxyEnv;
  return (
    typeof n.network === 'string' &&
    n.network.length > 0 &&
    typeof n.internal === 'boolean' &&
    (n.hostAddress === 'inhibited' || n.hostAddress === 'present') &&
    typeof n.gatewayContainerId === 'string' &&
    HEX64.test(n.gatewayContainerId) &&
    typeof n.allowlistHash === 'string' &&
    HEX64.test(n.allowlistHash) &&
    typeof env === 'object' &&
    env !== null &&
    !Array.isArray(env) &&
    Object.values(env).every((v) => typeof v === 'string')
  );
};

/** The network fact is untrusted data: anything but a valid fact is `network_open`. */
function networkViolations(network: unknown, egressHash: string | undefined): JudgeViolation[] {
  if (typeof network !== 'object' || network === null) return ['network_open'];
  const n = network as Record<string, unknown>;
  if (n.mode === 'none') return [];
  if (n.mode !== 'gateway' || !isGatewayFact(n)) return ['network_open'];
  const found: JudgeViolation[] = [];
  if (n.internal !== true) found.push('network_open');
  if (n.hostAddress !== 'inhibited') found.push('host_reachable');
  if (egressHash === undefined || n.allowlistHash !== egressHash) found.push('egress_mismatch');
  return found;
}

/** Pure check of the runtime's isolation facts; an empty result means isolated. Null facts are
 *  `isolation_missing`; an image id or config digest that is null or not the profile's is
 *  `image_mismatch` / `config_mismatch`. Mounts are an allow-list: only tmpfs, a volume the call created, or a
 *  shared cache volume mounted read-only; any bind or other volume is `mount_forbidden`. */
export function verifyJudgeIsolation(
  facts: JudgeIsolationFacts | null,
  ctx: {
    profile: Pick<JudgeProfile, 'imageIdentity' | 'configSha256' | 'egressHash'>;
    usedScratch: ReadonlySet<string>;
    sharedReadOnlyVolumes: readonly string[];
    promptSha256: string;
  },
): JudgeViolation[] {
  if (!facts) return ['isolation_missing'];
  const found = new Set<JudgeViolation>();
  const { steerable, stdinInitial, interactive } = facts.steering;
  if (steerable || stdinInitial || interactive) found.add('steering_present');
  if (facts.mcp.configured.length > 0) found.add('mcp_not_empty');
  for (const v of networkViolations(facts.network, ctx.profile.egressHash)) found.add(v);
  if (!facts.scratch.empty) found.add('scratch_not_empty');
  const { cwd, home, session } = facts.scratch;
  if ([cwd, home, session].some((id) => ctx.usedScratch.has(id))) found.add('scratch_reused');
  if (facts.delivered.promptSha256 !== ctx.promptSha256) found.add('prompt_mismatch');
  const sandboxes = facts.sandboxContainers ?? facts.created.containers;
  if (sandboxes.length !== 1 || sandboxes.some((id) => !facts.created.containers.includes(id)))
    found.add('not_single_call');
  if (facts.image.id === null || facts.image.id !== ctx.profile.imageIdentity)
    found.add('image_mismatch');
  if (facts.image.configSha256 === null || facts.image.configSha256 !== ctx.profile.configSha256)
    found.add('config_mismatch');
  for (const m of facts.mounts) {
    const ok =
      m.kind === 'tmpfs' ||
      (m.kind === 'volume' &&
        m.source !== null &&
        (facts.created.volumes.includes(m.source) ||
          (m.readOnly && ctx.sharedReadOnlyVolumes.includes(m.source))));
    if (!ok) found.add('mount_forbidden');
  }
  return ordered(found);
}

/** Distinct served ids across the whole transcript, including Antigravity's measured
 *  labels and unresolved label evidence, plus the completion identity. */
export function judgeServedModels(
  outcome: SettledOutcome | null,
  provider?: string | null,
): string[] {
  if (!outcome) return [];
  const models = (outcome.evidence?.models ?? [])
    .filter((m) => m.channel === 'served' || (provider === 'antigravity' && m.channel === 'label'))
    .map((m) => resolveServedModel(provider, m.model)!);
  const last = resolveServedModel(provider, outcome.modelIdentity?.served);
  if (last !== null) models.push(last);
  return [...new Set(models)];
}

/** The reviewed requested-to-served binding holds when the one observed served string, and the
 *  identity's served string when present, are the profile's servedModel: `match: differs` then
 *  only records that requested != served, which the profile pins on purpose. */
function bindingHonoured(profile: JudgeProfile, outcome: SettledOutcome): boolean {
  const models = judgeServedModels(outcome, profile.adapter);
  return models.length === 1 && models[0] === profile.servedModel;
}

/** Identity of one call, or the violations that refuse it. Never grants a family from a null
 *  or requested-only serving identity. */
export function verifyJudgeIdentity(input: {
  profile: JudgeProfile;
  outcome: SettledOutcome;
  map: FamilyMap;
  promptSha256: string;
  rubricVersion: string;
  repeatIndex: 0 | 1;
  eligibility: JudgeEligibilityInput;
}): JudgeIdentityVerdict {
  const { profile, outcome, map } = input;
  const observedModels = judgeServedModels(outcome, profile.adapter);
  const refuse = (...violations: JudgeViolation[]): JudgeIdentityVerdict => ({
    ok: false,
    violations: ordered(violations),
    observedModels,
  });
  if (observedModels.length === 0) return refuse('identity_unknown');
  if (observedModels.length > 1) return refuse('mixed_model');
  const s = observedModels[0]!;
  const found = new Set<JudgeViolation>();
  let family: ReturnType<typeof familyOf> | null = null;
  try {
    family = familyOf(s, map);
  } catch {
    found.add('unknown_model');
  }
  if (s !== profile.servedModel && family !== null) found.add('reroute');
  if (outcome.modelIdentity?.match === 'differs' && !bindingHonoured(profile, outcome))
    found.add('reroute');
  if (found.size > 0) return refuse(...found);
  try {
    assertJudgeEligible(
      {
        judge: { servedModel: s, cli: profile.cli, observedModels },
        contestant: input.eligibility.contestant,
        packAuthorFamily: input.eligibility.packAuthorFamily,
      },
      map,
    );
  } catch {
    return refuse('family_excluded');
  }
  return {
    ok: true,
    identity: observationIdentitySchema.parse({
      servedModel: s,
      family,
      familyMapVersion: map.version,
      familyMapSha256: map.sha256,
      cli: profile.cli,
      adapter: profile.adapter,
      promptSha256: input.promptSha256,
      rubricVersion: input.rubricVersion,
      repeatIndex: input.repeatIndex,
    }),
    observedModels,
  };
}

/** Tools-off proof from the delivered-policy record and the tool tally: any tool event, any
 *  loaded inventory, any MCP server, or anything unverifiable is a violation. */
export function verifyJudgeTools(outcome: SettledOutcome | null): JudgeViolation[] {
  if (!outcome) return ['tools_unverified'];
  const found = new Set<JudgeViolation>();
  const policy = outcome.transportPolicy;
  const usage = outcome.toolUsage;
  if (
    !policy ||
    policy.enforcement !== 'verified' ||
    policy.toolsOff !== true ||
    policy.mcpInventory === null ||
    policy.nativeWebDenials.length === 0 ||
    !usage ||
    usage.coverage !== 'full' ||
    usage.loaded === null
  )
    found.add('tools_unverified');
  if ((policy?.mcpInventory?.length ?? 0) > 0) found.add('mcp_not_empty');
  if (usage) {
    if (
      Object.keys(usage.tools).length > 0 ||
      usage.mcp.length > 0 ||
      usage.subagents.length > 0 ||
      usage.skills.invoked.length > 0 ||
      usage.skills.read.length > 0 ||
      usage.agents.assigned.length > 0 ||
      usage.agents.read.length > 0
    )
      found.add('tools_used');
    if (usage.mcp.length > 0 || (usage.loaded?.mcpServers.length ?? 0) > 0)
      found.add('mcp_not_empty');
    if ((usage.loaded?.toolCount ?? 0) > 0) found.add('tools_loaded');
  }
  return ordered(found);
}

/** Owned-only cleanup: the verified-absent container is one the call created, every created
 *  resource was removed, nothing else was. */
export function verifyJudgeCleanup(
  outcome: SettledOutcome | null,
  facts: JudgeIsolationFacts | null,
): JudgeViolation[] {
  if (!outcome) return [];
  const found = new Set<JudgeViolation>();
  const ev = outcome.evidence;
  if (ev?.cleanup?.status !== 'verified-absent' || ev.cleanupFailures.length > 0)
    found.add('cleanup_unverified');
  if (facts) {
    const { created, removed } = facts;
    const id = ev?.cleanup?.id;
    if (id === undefined) found.add('cleanup_unverified');
    else if (!created.containers.includes(id)) found.add('cleanup_foreign');
    if (
      removed.containers.some((c) => !created.containers.includes(c)) ||
      removed.volumes.some((v) => !created.volumes.includes(v)) ||
      (removed.networks ?? []).some((n) => !(created.networks ?? []).includes(n))
    )
      found.add('cleanup_foreign');
    if (
      created.containers.some((c) => !removed.containers.includes(c)) ||
      created.volumes.some((v) => !removed.volumes.includes(v)) ||
      (created.networks ?? []).some((n) => !(removed.networks ?? []).includes(n))
    )
      found.add('cleanup_unverified');
  }
  return ordered(found);
}

const positiveOrNull = (n: number | null): number | null =>
  n !== null && Number.isFinite(n) && n > 0 ? n : null;
const fits = (s: string): boolean => s.length >= 1 && s.length <= 256;

/** Call-less settlement: no profile, prompt, eligibility or family map is involved. */
function bareRun(dispatchedAt: string | null, endedAt: string, controllerLost: boolean) {
  return settle({
    dispatchedAt,
    endedAt,
    durationMs: null,
    controllerLost,
    cancelRequested: true,
    outcome: null,
    provider: { ...NO_PROVIDER },
    requested: { model: '', version: null, effort: null },
    effortDecision: null,
    observedCliVersion: null,
    secretRefused: false,
    outputRefused: false,
    artifact: { ref: null, preApplyHash: null, postApplyHash: null },
    touchedTests: [],
    postModelFailure: null,
  });
}
const empty = {
  rawResponse: null,
  votes: null,
  exclusions: [] as string[],
  identity: null,
  billedModel: null,
  observedModels: null,
  effortDecision: null,
  tools: null,
  usage: null,
  cost: null,
};

/** A reserved observation that was never stamped: always cancelled with {0,0}. */
export function settleJudgeUnsent(input: { endedAt: string }): JudgeResult {
  const run = bareRun(null, input.endedAt, false);
  return {
    ...empty,
    outcome: 'cancelled',
    startedAt: null,
    endedAt: run.endedAt,
    durationMs: null,
    admissionUsage: { tokens: 0, usd: 0 },
  };
}

/** A stamped observation whose call evidence was lost: unknown, the envelope is retained. */
export function settleJudgeLost(input: { dispatchedAt: string; endedAt: string }): JudgeResult {
  const run = bareRun(input.dispatchedAt, input.endedAt, true);
  return {
    ...empty,
    outcome: 'unknown',
    startedAt: run.startedAt,
    endedAt: run.endedAt,
    durationMs: null,
    admissionUsage: { tokens: null, usd: null },
  };
}

/** The one JudgeResult of this call. Unsent is always `cancelled` with {0,0} (the store refuses
 *  any other unsent outcome); a sent call never reports a zero, and a subscription call reports
 *  usd null. A paid call whose result is unusable is kept as failed with its response and usage. */
export function settleJudge(
  e: JudgeSettlementInput,
  opts: { reply?: JudgeOptions } = {},
): JudgeResult {
  const { profile } = e;
  const outcome = e.evidence?.outcome ?? null;
  // settle() reads `match: differs` as a reroute; an honoured reviewed binding is not one.
  const settledOutcome =
    outcome?.modelIdentity?.match === 'differs' && bindingHonoured(profile, outcome)
      ? { ...outcome, modelIdentity: { ...outcome.modelIdentity, match: 'exact' as const } }
      : outcome;
  const run = settle({
    dispatchedAt: e.dispatchedAt,
    endedAt: e.endedAt,
    durationMs: e.durationMs,
    controllerLost: e.controllerLost,
    // An unsent call can only be finalized as cancelled.
    cancelRequested: e.dispatchedAt === null ? true : e.cancelRequested,
    outcome: settledOutcome,
    provider: e.evidence?.provider ?? { ...NO_PROVIDER },
    requested: {
      model: profile.servedModel,
      version: profile.cliVersion,
      effort: profile.effort === 'none' ? null : profile.effort,
    },
    pricingRequestedModel: profile.requestedModel,
    effortDecision: e.evidence?.effortDecision ?? null,
    observedCliVersion: e.evidence?.observedCliVersion ?? null,
    secretRefused: e.secretRefused,
    secretRefusal: e.secretRefusal,
    outputRefused: e.outputRefused,
    artifact: { ref: null, preApplyHash: null, postApplyHash: null },
    touchedTests: [],
    postModelFailure: null,
  });
  if (e.dispatchedAt === null) return settleJudgeUnsent({ endedAt: e.endedAt });

  const refused = e.secretRefused || e.outputRefused;
  const violations = new Set<JudgeViolation>(
    verifyJudgeIsolation(e.evidence?.isolation ?? null, {
      profile: e.profile,
      usedScratch: e.usedScratch,
      sharedReadOnlyVolumes: e.sharedReadOnlyVolumes,
      promptSha256: e.built.promptSha256,
    }),
  );
  let identity: JudgeResult['identity'] = null;
  if (outcome) {
    for (const v of verifyJudgeTools(outcome)) violations.add(v);
    for (const v of verifyJudgeCleanup(outcome, e.evidence?.isolation ?? null)) violations.add(v);
    const verdict = verifyJudgeIdentity({
      profile,
      outcome,
      map: e.familyMap,
      promptSha256: e.built.promptSha256,
      rubricVersion: e.rubricVersion,
      repeatIndex: e.repeatIndex,
      eligibility: e.eligibility,
    });
    if (verdict.ok) identity = verdict.identity;
    else for (const v of verdict.violations) violations.add(v);
  }

  // The reply is judged only for a call that otherwise finished; a refused one has no response.
  let votes: JudgeResult['votes'] = null;
  let replyFenced: boolean | undefined;
  if (run.outcome === 'succeeded' && !refused) {
    const raw = outcome?.rawOutput ?? '';
    const response = e.response;
    const intact =
      response !== null &&
      response.artifactRef === `artifact:blob:sha256:${response.sha256}` &&
      sha256(Buffer.from(raw)) === response.sha256;
    try {
      const ids = e.built.permutation.map((p) => p.requestId);
      const parsed = parseJudgeReplyWithMetadata(raw, ids, opts.reply);
      replyFenced = parsed.replyFenced;
      const reply = parsed.reply;
      const byId = new Map(reply.verdicts.map((v) => [v.criterionId, v.verdict]));
      votes = ids.map((id) => ({ criterionId: id, verdict: byId.get(id)! }));
    } catch {
      violations.add('reply_invalid');
    }
    if (!intact) violations.add('reply_invalid');
  }

  const exclusions = [...new Set<string>([...run.exclusions, ...violations])].sort();
  const completed =
    run.outcome === 'succeeded' &&
    run.exclusions.length === 0 &&
    violations.size === 0 &&
    votes !== null &&
    identity !== null &&
    e.response !== null;
  const settled: JudgeResult['outcome'] =
    run.outcome === 'succeeded' ? (completed ? 'completed' : 'failed') : run.outcome;

  const models = judgeServedModels(outcome, profile.adapter);
  const billed = new Set([
    ...(outcome?.evidence?.models ?? []).filter((m) => m.channel === 'billed').map((m) => m.model),
    ...(outcome?.modelIdentity?.billed ?? []),
  ]);
  const [billedModel] = billed.size === 1 ? [...billed] : [];
  const adm = run.admissionUsage ?? { tokens: null, usd: null };

  return {
    outcome: settled,
    startedAt: run.startedAt,
    endedAt: run.endedAt,
    durationMs: run.durationMs,
    rawResponse: refused ? null : e.response,
    ...(replyFenced === undefined ? {} : { replyFenced }),
    votes: completed ? votes : null,
    exclusions,
    identity: completed ? identity : null,
    billedModel:
      billedModel !== undefined && !e.secretRefused && fits(billedModel) ? billedModel : null,
    observedModels: outcome && !e.secretRefused ? models.filter(fits) : null,
    effortDecision: run.effortDecision,
    tools:
      outcome && !refused
        ? {
            toolUsage: json(outcome.toolUsage ?? null),
            transportPolicy: json(outcome.transportPolicy ?? null),
          }
        : null,
    usage: run.usage,
    cost: run.cost,
    ...(run.secretRefusal ? { secretRefusal: run.secretRefusal } : {}),
    admissionUsage: { tokens: positiveOrNull(adm.tokens), usd: positiveOrNull(adm.usd) },
  };
}

/** settleJudge, degrading to the structural secret-refused result when the data is refused. */
export function settleJudgeSafely(
  e: JudgeSettlementInput,
  opts: { reply?: JudgeOptions } = {},
): JudgeResult {
  const result = settleJudge(e, opts);
  try {
    assertSafeData(result);
    return result;
  } catch (error) {
    const secretRefusal =
      e.secretRefusal ?? (error instanceof SecretRefusal ? error.secretRefusal : undefined);
    return settleJudge({ ...e, secretRefused: true, secretRefusal }, opts);
  }
}

import { GATEWAY_ACCESS_LOG_PATH } from '../sandbox/squid-config.js';
import { checkSquidConformance } from './egress-conformance.js';
import {
  probeIdentity,
  probeVerdict,
  standardPlan,
  type ProbeCheck,
  type ProbeVerdict,
} from './egress-probe.js';
import type { ProbeRunner } from './egress-probe-runner.js';
import { allowlistIdentity, type EgressProfile } from './egress-profile.js';
import {
  buildEvidenceRecord,
  gatewayNetworkFact,
  gatewayRefusal,
  summarizeAccessLog,
  verifyGatewayInspect,
  type EvidenceRecord,
  type GatewayFacts,
} from './egress-proof.js';
import { EgressRefusal } from './egress-refusal.js';
import {
  EgressBuildFailure,
  bounded,
  buildEgressScope,
  makeStop,
  type EgressScope,
  type EgressScopeInput,
  type EgressScopeLimits,
  type EgressTeardown,
} from './egress-scope.js';
import type { JudgeGatewayNetwork } from './judge-exec.js';

export const DEFAULT_PROOF_MS = 180_000;
export const DEFAULT_LOGS_MS = 5_000;
export const DEFAULT_LOGS_POLL_MS = 250;
/** How long a stopped proof waits for the probe's own container removal before it tears the scope down. */
export const DEFAULT_SETTLE_MS = 30_000;
const DEFAULT_COMMAND_TIMEOUT_MS = 30_000;

export interface ProvenEgressLimits extends EgressScopeLimits {
  proofMs?: number;
  logsMs?: number;
  logsPollMs?: number;
  settleMs?: number;
}

export interface ProvenEgressInput extends Omit<EgressScopeInput, 'config' | 'limits' | 'signal'> {
  profile: EgressProfile;
  plan: { allowedHost: string; forbidden?: Array<{ host: string; port: number }> };
  probe: ProbeRunner;
  limits?: ProvenEgressLimits;
  signal?: AbortSignal;
}

export interface ProvenEgressScope {
  scope: EgressScope;
  proof: {
    fact: JudgeGatewayNetwork;
    evidence: EvidenceRecord;
    accessLog: ReturnType<typeof summarizeAccessLog>;
    probe: Extract<ProbeVerdict, { ok: true }>;
  };
}

const rec = (v: unknown): Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : {};

const unavailable = (detail: string): EgressRefusal =>
  new EgressRefusal('egress_probe_unavailable', detail);

/** Resolves when `p` settles or after `ms`, whichever comes first; never rejects. */
async function settled(p: Promise<unknown>, ms: number): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  try {
    await Promise.race([
      p.then(
        () => undefined,
        () => undefined,
      ),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/** Build one observation's scope and prove it from docker's own report, a probe and the gateway's log, or tear it all down and throw. */
export async function provenEgressScope(input: ProvenEgressInput): Promise<ProvenEgressScope> {
  const limits = input.limits ?? {};
  const allowed = input.plan.allowedHost;
  const identity = allowlistIdentity(input.profile, input.gatewayImageId);
  const conformance = checkSquidConformance(identity.config);
  if (!conformance.ok) {
    throw new EgressRefusal('egress_config_nonconforming', conformance.violations[0]?.code);
  }
  const concrete = input.profile.domains.map((d) => d.toLowerCase());
  if (allowed.startsWith('*') || !concrete.includes(allowed.toLowerCase())) {
    throw new EgressRefusal('egress_allowlist_invalid', 'allowedHost');
  }

  const stop = makeStop();
  const controller = new AbortController();
  const expire = (reason: EgressRefusal): void => {
    stop.abort(reason);
    controller.abort();
  };
  const timer = setTimeout(
    () => expire(new EgressRefusal('egress_deadline', 'proof')),
    limits.proofMs ?? DEFAULT_PROOF_MS,
  );
  const onAbort = () => expire(new EgressRefusal('egress_deadline', 'aborted'));
  input.signal?.addEventListener('abort', onAbort, { once: true });
  try {
    if (input.signal?.aborted) onAbort();
    const { docker: rawDocker, plan, probe, profile: _profile, signal: _signal, ...rest } = input;
    const scope = await buildEgressScope({
      ...rest,
      docker: rawDocker,
      config: identity.config,
      signal: controller.signal,
      limits,
    });
    let cleanup: EgressTeardown | undefined;
    try {
      return await prove(scope);
    } catch (e) {
      const original = e instanceof EgressRefusal ? e : unavailable('proof');
      cleanup = await scope.teardown();
      throw new EgressBuildFailure(original, cleanup);
    }

    async function prove(s: EgressScope): Promise<ProvenEgressScope> {
      const stopped = stop.reason();
      if (stopped) throw stopped;
      const verified = verifyGatewayInspect({
        scope: {
          network: s.network,
          upstream: s.upstream,
          gateway: s.gateway,
          proxyEnv: s.proxyEnv,
        },
        inspect: s.inspect,
        identity: input.journal.identity,
        expected: {
          gatewayImageId: input.gatewayImageId,
          config: identity.config,
          configSha256: identity.configSha256,
          extraNoProxy: input.extraNoProxy ? [...input.extraNoProxy] : undefined,
        },
      });
      if (!verified.ok) throw gatewayRefusal(verified.violations);
      const facts: GatewayFacts = verified.facts;

      const checks = standardPlan({
        gatewayAddress: facts.gateway.address,
        networkGateway: facts.network.gatewayAddress,
        upstreamAddress: facts.gateway.upstreamAddress,
        allowedHost: allowed,
        forbidden: plan.forbidden,
      });
      const probing = Promise.resolve().then(() =>
        probe({
          network: s.network,
          proxyAddress: facts.gateway.address,
          proxyEnv: s.proxyEnv,
          checks,
          signal: controller.signal,
        }),
      );
      probing.catch(() => undefined);
      let ran: unknown;
      try {
        ran = await Promise.race([probing, stop.promise]);
      } catch (e) {
        // A stopped proof leaves the probe container to the runner's own cleanup: wait for it, bounded,
        // so the network is not removed under a container that is still on it.
        await settled(probing, limits.settleMs ?? DEFAULT_SETTLE_MS);
        throw e instanceof EgressRefusal ? e : unavailable('probe');
      }
      const out = rec(ran).stdout;
      if (typeof out !== 'string') throw unavailable('probe');
      const verdict = probeVerdict(checks, out);
      if (!verdict.ok) throw new EgressRefusal(verdict.code, verdict.failures[0]?.id);

      const accessLog = await readAccessLog(s, checks);
      const evidence = buildEvidenceRecord({
        allowlistHash: identity.hash,
        configSha256: identity.configSha256,
        gatewayImageId: input.gatewayImageId,
        facts,
        proxyEnv: s.proxyEnv,
        accessLog,
        probe: { ...probeIdentity(checks), rows: verdict.rows },
      });
      return {
        scope: s,
        proof: {
          fact: gatewayNetworkFact(facts, identity.hash, s.proxyEnv),
          evidence,
          accessLog,
          probe: verdict,
        },
      };
    }

    async function readAccessLog(
      s: EgressScope,
      checks: readonly ProbeCheck[],
    ): Promise<ReturnType<typeof summarizeAccessLog>> {
      const docker = bounded(
        rawDocker,
        limits.commandTimeoutMs ?? DEFAULT_COMMAND_TIMEOUT_MS,
        stop,
      );
      const pollMs = limits.logsPollMs ?? DEFAULT_LOGS_POLL_MS;
      let expired = false;
      const logsTimer = setTimeout(() => {
        expired = true;
      }, limits.logsMs ?? DEFAULT_LOGS_MS);
      const sleep = async (): Promise<void> => {
        if (limits.sleep) {
          await Promise.race([limits.sleep(pollMs), stop.promise]);
          return;
        }
        let t: NodeJS.Timeout | undefined;
        try {
          await Promise.race([new Promise<void>((r) => (t = setTimeout(r, pollMs))), stop.promise]);
        } finally {
          clearTimeout(t);
        }
      };
      let summary: ReturnType<typeof summarizeAccessLog>;
      let settled: string | undefined;
      try {
        for (;;) {
          let r: Awaited<ReturnType<typeof docker>>;
          try {
            r = await docker(['exec', s.gateway.id, 'cat', GATEWAY_ACCESS_LOG_PATH]);
          } catch (e) {
            throw e instanceof EgressRefusal ? e : unavailable('logs');
          }
          if (r.exitCode !== 0 || r.timedOut || typeof r.stdout !== 'string') {
            throw unavailable('logs');
          }
          summary = summarizeAccessLog(r.stdout);
          const hit = summary.rows.some(
            (row) => row.host === allowed && row.port === 443 && row.status === '200',
          );
          // After the allowed host's row, read until two reads agree: a late row for a denied target counts.
          if ((hit && summary.sha256 === settled) || expired) break;
          settled = hit ? summary.sha256 : undefined;
          await sleep();
        }
      } finally {
        clearTimeout(logsTimer);
      }
      const reached = (host: string, port: number): boolean =>
        summary.rows.some((row) => row.host === host && row.port === port && row.status === '200');
      const breach = checks.find(
        (c) =>
          c.polarity === 'negative' &&
          (c.kind === 'connect' || c.kind === 'get') &&
          reached(c.host, c.port),
      );
      if (breach) throw new EgressRefusal('egress_host_reachable', breach.id);
      if (!reached(allowed, 443)) throw unavailable('access_log');
      return summary;
    }
  } finally {
    clearTimeout(timer);
    input.signal?.removeEventListener('abort', onAbort);
  }
}

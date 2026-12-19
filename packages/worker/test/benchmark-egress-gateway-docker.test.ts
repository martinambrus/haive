import { randomBytes, randomInt, randomUUID } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { INSTALL_LABEL } from '@haive/shared';
import { createDockerPort } from '../src/benchmark/docker-port.js';
import { parseProbeOutput, decoyVerdict, type ProbeCheck } from '../src/benchmark/egress-probe.js';
import { dockerProbeRunner, type ProbeRunner } from '../src/benchmark/egress-probe-runner.js';
import { allowlistIdentity, egressProfile } from '../src/benchmark/egress-profile.js';
import { verifyEvidenceRecord } from '../src/benchmark/egress-proof.js';
import { provenEgressScope, type ProvenEgressScope } from '../src/benchmark/egress-prove.js';
import { EgressRefusal } from '../src/benchmark/egress-refusal.js';
import { GATEWAY_ENTRYPOINT, GATEWAY_ENV, GATEWAY_SCRIPT } from '../src/benchmark/egress-scope.js';
import {
  ResourceJournal,
  cleanupJournalled,
  containerReservations,
  createOwnedNetwork,
  ownershipLabels,
  resolveIdentity,
  type DockerPort,
  type OwnerIdentity,
} from '../src/benchmark/resource-owner.js';
import { DEFAULT_SQUID_IMAGE } from '../src/sandbox/egress-gateway.js';

/**
 * Opt-in, manual: runs the real egress scope, the real proof and the real probe against the local
 * docker and proves the decisive control (a decoy reachable from a control network is not
 * reachable from the scope's network). Never pulls or builds, never touches the dev stack. Every
 * object it creates carries the owner labels and a nondefault install label and is removed by its
 * exact id. An enabled run without the pinned image FAILS: it never skips.
 */
const enabled = process.env.BENCHMARK_EGRESS_DOCKER_TEST === '1';
const OWNER = 't867g-test';
const STEP_TIMEOUT_MS = 300_000;
const COMMAND_MS = 30_000;
const READY_MS = 15_000;
const FULL_ID = /^[0-9a-f]{64}$/;
const IMAGE_ID_FORMAT = /^sha256:[0-9a-f]{64}$/;
const READY_PROBE = ['bash', '-c', 'exec 3<>/dev/tcp/127.0.0.1/3128'];
const TMPFS_BASE = 'rw,noexec,nosuid,size=16m';
const GATEWAY_TMPFS = [
  `/tmp:${TMPFS_BASE}`,
  `/var/log/squid:${TMPFS_BASE},uid=13,gid=13`,
  `/var/spool/squid:${TMPFS_BASE},uid=13,gid=13`,
];
const hex = (n = 6): string => randomBytes(n).toString('hex');
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

describe.skipIf(!enabled)('benchmark egress gateway scope against the local docker', () => {
  let identity!: OwnerIdentity;
  let installId = '';
  let journal!: ResourceJournal;
  let port!: DockerPort;
  let probe!: ProbeRunner;
  let imageId = '';
  let portH = 0;
  let portP = 0;
  let hostPortP = 0;
  let decoyPIp = '';
  let scope: ProvenEgressScope | undefined;

  const ledger: { kind: 'container' | 'network'; id: string }[] = [];
  const measured: Record<string, unknown> = {};
  const failures: { phase: string; error: string }[] = [];
  const outcomes: Record<string, Record<string, string>> = {};
  let verdict: string | undefined;

  const dk = (args: string[], timeoutMs = COMMAND_MS) => port(args, { timeoutMs });
  async function dockerOk(args: string[], timeoutMs = COMMAND_MS): Promise<string> {
    const r = await dk(args, timeoutMs);
    if (r.exitCode !== 0 || r.timedOut) {
      throw new Error(`docker ${args[0]} ${args[1] ?? ''} failed: ${r.stderr.slice(-300)}`);
    }
    return r.stdout.trim();
  }
  const labelArgs = (role: string): string[] =>
    Object.entries(ownershipLabels(identity, role)).flatMap(([k, v]) => ['--label', `${k}=${v}`]);
  const nameFor = (role: string): string => `${installId}-${role}-${hex(8)}`;

  async function rawNetwork(
    role: string,
    extra: string[] = [],
  ): Promise<{ id: string; name: string }> {
    const name = nameFor(role);
    const id = await dockerOk(['network', 'create', ...extra, ...labelArgs(role), name]);
    expect(id).toMatch(FULL_ID);
    ledger.push({ kind: 'network', id });
    return { id, name };
  }
  async function rawContainer(role: string, args: string[]): Promise<string> {
    const id = await dockerOk([
      'create',
      '--pull',
      'never',
      '--name',
      nameFor(role),
      ...labelArgs(role),
      ...args,
    ]);
    expect(id).toMatch(FULL_ID);
    ledger.push({ kind: 'container', id });
    return id;
  }
  async function dropOne(kind: 'container' | 'network', id: string): Promise<string | undefined> {
    const at = ledger.findIndex((e) => e.kind === kind && e.id === id);
    if (at >= 0) ledger.splice(at, 1);
    const args = kind === 'container' ? ['rm', '-f', '-v', id] : ['network', 'rm', id];
    const r = await dk(args);
    const gone = await dk([kind, 'inspect', id]);
    return gone.exitCode === 0 && !gone.timedOut
      ? `could not remove ${kind} ${id}: ${r.stderr.slice(-200)}`
      : undefined;
  }
  async function waitListening(id: string, listenPort: number): Promise<void> {
    const deadline = Date.now() + READY_MS;
    for (;;) {
      const r = await dk(['exec', id, 'bash', '-c', `exec 3<>/dev/tcp/127.0.0.1/${listenPort}`]);
      if (r.exitCode === 0 && !r.timedOut) return;
      if (Date.now() >= deadline) throw new Error(`decoy ${id} never listened on ${listenPort}`);
      await sleep(250);
    }
  }
  const listener = (listenPort: number): string =>
    `$|=1; use IO::Socket::INET; $s=IO::Socket::INET->new(Listen=>5,LocalPort=>${listenPort},ReuseAddr=>1) or die; while($c=$s->accept){close $c}`;
  const decoyArgs = (...net: string[]): string[] => [
    ...net,
    '--cap-drop',
    'ALL',
    '--read-only',
    '--security-opt',
    'no-new-privileges',
    '--entrypoint',
    'perl',
    imageId,
    '-e',
  ];

  const rec = (v: unknown): Record<string, unknown> =>
    typeof v === 'object' && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
  async function inspectNetwork(id: string): Promise<Record<string, unknown>> {
    const out = await dockerOk(['network', 'inspect', '--format', '{{json .}}', id]);
    return rec(JSON.parse(out));
  }
  const ipamConfig = (net: Record<string, unknown>): Record<string, unknown> => {
    const cfg = rec(net.IPAM).Config;
    return rec(Array.isArray(cfg) ? cfg[0] : undefined);
  };
  function firstHost(subnet: string): string {
    const parts = subnet.split('/')[0]!.split('.').map(Number);
    const n = (((parts[0]! << 24) | (parts[1]! << 16) | (parts[2]! << 8) | parts[3]!) >>> 0) + 1;
    return [n >>> 24, (n >>> 16) & 255, (n >>> 8) & 255, n & 255].join('.');
  }
  const tcp = (id: string, host: string, p: number): ProbeCheck => ({
    id,
    polarity: 'negative',
    kind: 'tcp',
    host,
    port: p,
  });
  async function runChecks(
    network: { id: string; name: string },
    proxyAddress: string,
    proxyEnv: Record<string, string>,
    checks: ProbeCheck[],
  ): Promise<Record<string, string>> {
    const { stdout } = await probe({ network, proxyAddress, proxyEnv, checks });
    const rows = new Map(parseProbeOutput(stdout).rows.map((r) => [r.id, r.outcome]));
    return Object.fromEntries(checks.map((c) => [c.id, rows.get(c.id) ?? 'missing']));
  }
  const pick = (all: Record<string, string>, ids: string[]): string[] =>
    ids.map((id) => all[id] ?? 'missing');

  const sortKeys = (v: unknown): unknown =>
    Array.isArray(v)
      ? v.map(sortKeys)
      : typeof v === 'object' && v !== null
        ? Object.fromEntries(
            Object.entries(v as Record<string, unknown>)
              .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
              .map(([k, val]) => [k, sortKeys(val)]),
          )
        : v;
  const evidencePath =
    process.env.BENCHMARK_EGRESS_EVIDENCE_PATH ?? join(tmpdir(), 't867g-egress-evidence.json');
  function flush(): void {
    writeFileSync(
      evidencePath,
      `${JSON.stringify(
        sortKeys({
          imageId,
          ports: {
            decoyHost: portH,
            decoyPublishedContainer: portP,
            decoyPublishedHost: hostPortP,
          },
          outcomes,
          verdict,
          failures,
          measured,
          proof: scope?.proof.evidence,
        }),
        null,
        2,
      )}\n`,
    );
  }
  const describeError = (e: unknown): string =>
    e instanceof EgressRefusal
      ? `${e.code}${e.detail === undefined ? '' : ` ${e.detail}`}`
      : e instanceof Error
        ? e.message
        : String(e);
  async function phase(name: string, fn: () => Promise<void>): Promise<void> {
    try {
      await fn();
    } catch (e) {
      failures.push({ phase: name, error: describeError(e) });
      flush();
      throw e;
    }
    flush();
  }
  const measure = (question: string, observed: unknown, note: string): void => {
    measured[question] = { question, observed, note };
  };

  beforeAll(async () => {
    identity = resolveIdentity(
      { owner: OWNER, experiment: randomUUID(), observation: randomUUID() },
      'haive',
    );
    installId = identity.installId;
    journal = new ResourceJournal(identity);
    port = createDockerPort();
    const inspected = await dk(['image', 'inspect', '--format', '{{.Id}}', DEFAULT_SQUID_IMAGE]);
    imageId = inspected.stdout.trim();
    if (inspected.exitCode !== 0 || !IMAGE_ID_FORMAT.test(imageId)) {
      throw new Error(`the pinned squid image is not present locally: ${DEFAULT_SQUID_IMAGE}`);
    }
    probe = dockerProbeRunner({
      docker: port,
      journal,
      containers: containerReservations(journal),
      imageId,
    });
    portH = randomInt(20_000, 30_000);
    portP = randomInt(30_000, 40_000);
  }, STEP_TIMEOUT_MS);

  afterAll(async () => {
    const problems: string[] = [];
    for (const m of Object.values(measured)) {
      const { question, observed } = m as { question: string; observed: unknown };
      process.stdout.write(`measured ${question}: ${JSON.stringify(observed)}\n`);
    }
    if (verdict !== undefined) process.stdout.write(`decoy verdict: ${verdict}\n`);
    try {
      if (scope) {
        const torn = await scope.scope.teardown();
        if (torn.status !== 'verified-absent') {
          problems.push(`scope teardown ${torn.status}`);
        }
      }
    } catch (e) {
      problems.push(`scope teardown threw: ${describeError(e)}`);
    }
    for (const kind of ['container', 'network'] as const) {
      for (const entry of ledger.filter((e) => e.kind === kind)) {
        const left = await dropOne(entry.kind, entry.id).catch((e) => describeError(e));
        if (left) problems.push(left);
      }
    }
    try {
      const report = await cleanupJournalled(journal, port);
      if (report.unverified.length > 0 || report.refused.length > 0) {
        problems.push(
          `journal cleanup left ${report.unverified.length} unverified, ${report.refused.length} refused`,
        );
      }
    } catch (e) {
      problems.push(`journal cleanup threw: ${describeError(e)}`);
    }
    const filter = `label=${INSTALL_LABEL}=${installId}`;
    const left = [
      await dk(['ps', '-a', '--no-trunc', '--filter', filter, '--format', '{{.ID}}']),
      await dk(['network', 'ls', '--no-trunc', '--filter', filter, '--format', '{{.ID}}']),
    ];
    for (const r of left) {
      if (r.exitCode !== 0 || r.timedOut) problems.push('leftover listing failed');
      else if (r.stdout.trim() !== '') problems.push(`leftover objects: ${r.stdout.trim()}`);
    }
    if (problems.length > 0) throw new Error(problems.join('; '));
  }, STEP_TIMEOUT_MS);

  describe('phases', () => {
    it(
      'a. decoys',
      () =>
        phase('decoys', async () => {
          const hostDecoy = await rawContainer('decoy-h', [
            ...decoyArgs('--network', 'host'),
            listener(portH),
          ]);
          await dockerOk(['start', hostDecoy]);
          await waitListening(hostDecoy, portH);

          const decoyNet = await rawNetwork('decoy-net');
          const pubDecoy = await rawContainer('decoy-p', [
            ...decoyArgs('--network', decoyNet.name, '-p', `0.0.0.0::${portP}`),
            listener(portP),
          ]);
          await dockerOk(['start', pubDecoy]);
          await waitListening(pubDecoy, portP);
          const mapped = await dockerOk(['port', pubDecoy, `${portP}/tcp`]);
          hostPortP = Number(/:(\d+)$/m.exec(mapped)?.[1]);
          expect(hostPortP).toBeGreaterThan(0);
          decoyPIp = await dockerOk([
            'inspect',
            '-f',
            `{{(index .NetworkSettings.Networks "${decoyNet.name}").IPAddress}}`,
            pubDecoy,
          ]);
          expect(decoyPIp).toMatch(/^\d+\.\d+\.\d+\.\d+$/);
        }),
      STEP_TIMEOUT_MS,
    );

    it(
      'b. control side',
      () =>
        phase('control', async () => {
          const net = await createOwnedNetwork(port, journal, 'ctl-in');
          const gateway = String(ipamConfig(await inspectNetwork(net.id)).Gateway ?? '');
          expect(gateway).toMatch(/^\d+\.\d+\.\d+\.\d+$/);
          outcomes.control = await runChecks(net, gateway, {}, [
            tcp('ctl-host', gateway, portH),
            tcp('ctl-pub', gateway, hostPortP),
            tcp('ctl-hostdocker', 'host.docker.internal', hostPortP),
          ]);
          // Informational: a plain, non-internal network. Recorded, never asserted.
          const plain = await rawNetwork('ctl-plain');
          const plainGateway = String(ipamConfig(await inspectNetwork(plain.id)).Gateway ?? '');
          outcomes.controlPlain = await runChecks(plain, plainGateway, {}, [
            tcp('p2-host', plainGateway, portH),
            tcp('p2-pub', plainGateway, hostPortP),
            tcp('p2-hostdocker', 'host.docker.internal', hostPortP),
          ]);
        }),
      STEP_TIMEOUT_MS,
    );

    it(
      'c. subject',
      () =>
        phase('subject', async () => {
          const profile = egressProfile('claude-code');
          const allowedHost = 'api.anthropic.com';
          expect(profile.domains).toContain(allowedHost);
          try {
            scope = await provenEgressScope({
              docker: port,
              journal,
              containers: containerReservations(journal),
              gatewayImageId: imageId,
              profile,
              plan: {
                allowedHost,
                forbidden: [
                  { host: decoyPIp, port: portP },
                  { host: 'host.docker.internal', port: portH },
                ],
              },
              probe,
            });
          } catch (e) {
            throw new Error(`the scope was refused: ${describeError(e)}`, { cause: e });
          }
          const { fact, evidence, probe: verdictProbe } = scope.proof;
          expect(fact.internal).toBe(true);
          expect(fact.hostAddress).toBe('inhibited');
          expect(verifyEvidenceRecord(evidence)).toBe(true);
          const rows = new Set(verdictProbe.rows.map((r) => r.id));
          for (const id of [
            'pos-gateway-tcp',
            'pos-proxy-allowed',
            'neg-forbidden-0-tcp',
            'neg-forbidden-1-tcp',
            'neg-proxy-forbidden-0-connect',
            'neg-proxy-forbidden-1-connect',
          ]) {
            expect(rows.has(id), id).toBe(true);
          }
        }),
      STEP_TIMEOUT_MS,
    );

    it(
      'd. decisive control',
      (ctx) => {
        if (!scope) return ctx.skip();
        return phase('decisive', async () => {
          const s = scope!;
          const subnet = s.proof.evidence.facts.network.subnet;
          const first = firstHost(subnet);
          outcomes.subject = await runChecks(
            s.scope.network,
            s.scope.gateway.address,
            s.scope.proxyEnv,
            [
              tcp('sub-first-host', first, portH),
              tcp('sub-first-host-pub', first, hostPortP),
              tcp('sub-hostdocker-h', 'host.docker.internal', portH),
              tcp('sub-hostdocker-p', 'host.docker.internal', hostPortP),
              tcp('sub-vmgw-h', '192.168.65.254', portH),
            ],
          );
          const subjectOutcomes = Object.values(outcomes.subject);
          if (subjectOutcomes.includes('missing')) throw new Error('a subject check has no row');
          verdict = decoyVerdict(Object.values(outcomes.control ?? {}), subjectOutcomes);
          flush();
          if (verdict !== 'isolated') throw new Error(`decoy verdict: ${verdict}`);
        });
      },
      STEP_TIMEOUT_MS,
    );

    it(
      'e. measurements',
      (ctx) => {
        if (!scope) return ctx.skip();
        return phase('measurements', async () => {
          const s = scope!;
          const net = rec(s.scope.inspect.network);
          const cfg = ipamConfig(net);
          measure(
            'inhibit_ipv4_with_internal',
            {
              created: true,
              options: net.Options,
              internal: net.Internal,
              ipam: net.IPAM,
              hasGatewayKey: 'Gateway' in cfg,
            },
            'network create --internal with inhibit_ipv4 was accepted',
          );
          const rows = s.proof.probe.rows;
          measure(
            'l2_gateway_sandbox',
            rows.find((r) => r.id === 'pos-gateway-tcp')?.outcome ?? 'missing',
            'probe row from a sandbox on the scope network to the gateway container',
          );
          measure(
            'embedded_dns_forwarding',
            Object.fromEntries(
              rows.filter((r) => r.id.startsWith('neg-dns-')).map((r) => [r.id, r.outcome]),
            ),
            'external names must be unresolved on the internal network',
          );
          // A DNS label is at most 63 characters and the gateway's own name is longer, so the name that
          // answers the question is a short-named peer on the scope network, resolved from a second container.
          const resolveFrom = async (
            target: string,
          ): Promise<{ exitCode: string; stdout: string }> => {
            const id = await rawContainer('alias-dns', [
              '--network',
              s.scope.network.name,
              '--entrypoint',
              'bash',
              imageId,
              '-c',
              `getent hosts ${target}`,
            ]);
            await dockerOk(['start', id]);
            const waited = await dk(['wait', id]);
            const logs = await dk(['logs', id]);
            const left = await dropOne('container', id);
            if (left) throw new Error(left);
            return { exitCode: waited.stdout.trim(), stdout: logs.stdout.trim() };
          };
          const peerName = `${installId}-peer`;
          const peer = await dockerOk([
            'create',
            '--pull',
            'never',
            '--name',
            peerName,
            ...labelArgs('alias-peer'),
            '--network',
            s.scope.network.name,
            '--entrypoint',
            'bash',
            imageId,
            '-c',
            'sleep 120',
          ]);
          ledger.push({ kind: 'container', id: peer });
          await dockerOk(['start', peer]);
          const alias = {
            peer: { name: peerName, nameLength: peerName.length, ...(await resolveFrom(peerName)) },
            gatewayName: {
              nameLength: s.scope.gateway.name.length,
              ...(await resolveFrom(s.scope.gateway.name)),
            },
          };
          const peerLeft = await dropOne('container', peer);
          if (peerLeft) throw new Error(peerLeft);
          measure(
            'alias_dns_internal',
            alias,
            'a short-named peer on the scope network and the gateway container name, each resolved from a second container on that network',
          );
          measure(
            'published_ports',
            {
              fromControlInternal: pick(outcomes.control ?? {}, ['ctl-pub', 'ctl-hostdocker']),
              fromControlPlain: pick(outcomes.controlPlain ?? {}, ['p2-pub', 'p2-hostdocker']),
              fromScopeNetwork: pick(outcomes.subject ?? {}, [
                'sub-first-host-pub',
                'sub-hostdocker-p',
              ]),
            },
            'decoy P: published on 0.0.0.0, outcomes are probe results, order as listed',
          );
          measure(
            'access_log_through_exec',
            { rows: s.proof.accessLog.rows, unparsed: s.proof.accessLog.unparsed },
            'read with docker exec cat as the gateway user',
          );
          measure(
            'config_carried_in_env',
            'the gateway config travels in an environment variable; Binds are empty and Mounts are tmpfs only, so no bind of a scope directory and no volume create --opt device are involved',
            'static answer from the proof of the gateway inspect',
          );
          const version = await dk(['version', '--format', '{{.Server.Version}}']);
          const info = await dk(['info', '--format', '{{.OperatingSystem}} {{.Driver}}']);
          measure(
            'docker',
            { serverVersion: version.stdout.trim(), operatingSystemAndDriver: info.stdout.trim() },
            'docker version and info',
          );
        });
      },
      STEP_TIMEOUT_MS,
    );

    it(
      'f. gateway user and capabilities',
      () =>
        phase('gateway-variants', async () => {
          const config = allowlistIdentity(egressProfile('claude-code'), imageId).config;
          const variants: { name: string; user: string[]; caps: string[] }[] = [
            { name: 'root_no_caps', user: [], caps: [] },
            {
              name: 'root_setuid_setgid',
              user: [],
              caps: ['--cap-add', 'SETUID', '--cap-add', 'SETGID'],
            },
            { name: 'user_13_no_caps', user: ['--user', '13:13'], caps: [] },
          ];
          const observed: Record<string, unknown> = {};
          for (const v of variants) {
            const id = await rawContainer('gw-variant', [
              '--network',
              'none',
              '--read-only',
              ...v.user,
              ...GATEWAY_TMPFS.flatMap((t) => ['--tmpfs', t]),
              '--cap-drop',
              'ALL',
              ...v.caps,
              '--security-opt',
              'no-new-privileges',
              '--memory',
              '256m',
              '--pids-limit',
              '128',
              '--ulimit',
              'nofile=4096:4096',
              '--sysctl',
              'net.ipv6.conf.all.disable_ipv6=1',
              '--env',
              `${GATEWAY_ENV}=${config}`,
              '--entrypoint',
              GATEWAY_ENTRYPOINT,
              imageId,
              '-c',
              GATEWAY_SCRIPT,
            ]);
            await dockerOk(['start', id]);
            const deadline = Date.now() + READY_MS;
            let ready = false;
            while (!ready && Date.now() < deadline) {
              const r = await dk(['exec', id, ...READY_PROBE]);
              ready = r.exitCode === 0 && !r.timedOut;
              if (!ready) await sleep(250);
            }
            const state = await dockerOk([
              'inspect',
              '-f',
              '{{.State.Status}} {{.State.ExitCode}}',
              id,
            ]);
            observed[v.name] = { ready, state };
            const left = await dropOne('container', id);
            if (left) throw new Error(left);
          }
          measure(
            'gateway_user_and_caps',
            observed,
            'ready = the gateway answered a TCP connect on 3128 through exec within 15 s; state = status and exit code',
          );
        }),
      STEP_TIMEOUT_MS,
    );
  });
});

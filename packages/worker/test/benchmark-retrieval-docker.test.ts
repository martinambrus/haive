import { randomBytes, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { INSTALL_LABEL } from '@haive/shared';
import { DEFAULT_RAG_SEARCH_CONFIG } from '@haive/shared/rag';
import { createDockerPort } from '../src/benchmark/docker-port.js';
import { gatewayProxyEnv } from '../src/benchmark/egress-scope.js';
import { openSqlRunner } from '../src/benchmark/private-database.js';
import { startPrivatePostgres, type PrivatePostgres } from '../src/benchmark/private-postgres.js';
import {
  ResourceJournal,
  cleanupJournalled,
  createOwnedNetwork,
  ownershipLabels,
  resolveIdentity,
  type DockerPort,
  type OwnerIdentity,
} from '../src/benchmark/resource-owner.js';
import {
  RETRIEVAL_ALIAS,
  RETRIEVAL_STORE_ALIAS,
  retrievalEnv,
} from '../src/benchmark/retrieval-config.js';
import {
  RetrievalScopeFailure,
  buildRetrievalScope,
  type RetrievalScopeInput,
} from '../src/benchmark/retrieval-scope.js';

/**
 * Opt-in, manual: what the fake docker cannot show for the retrieval container, measured against
 * the local docker. Alias DNS and reach on an internal network, the store network wiring, and the
 * real `buildRetrievalScope` with its teardown, with an alpine stand-in for the service image.
 * Never pulls or builds, never touches the dev stack. Every object it creates carries the owner
 * labels and a nondefault install label and is removed by its exact id. An enabled run without the
 * images FAILS: it never skips. The last case needs the real image the owner builds with
 * scripts/build-benchmark-retrieval.mjs; it is skipped without BENCHMARK_RETRIEVAL_IMAGE_ID.
 */
const enabled = process.env.BENCHMARK_RETRIEVAL_DOCKER_TEST === '1';
const OWNER = 't867p6-test';
const POSTGRES_REF = 'pgvector/pgvector:pg18';
const PEER_REF = 'alpine:3';
const STEP_TIMEOUT_MS = 300_000;
const COMMAND_MS = 30_000;
const FULL_ID = /^[0-9a-f]{64}$/;
const IMAGE_ID_FORMAT = /^sha256:[0-9a-f]{64}$/;
// MEASURED: alpine:3 busybox has no httpd; this nc loop answers one HTTP request per connection.
const SERVE = [
  'sh',
  '-c',
  'while true; do printf "HTTP/1.1 200 OK\\r\\nContent-Length: 2\\r\\nConnection: close\\r\\n\\r\\nok" | nc -l -p 8080; done',
];
const FETCH = ['wget', '-q', '-T', '5', '-O', '-', `http://${RETRIEVAL_ALIAS}:8080/`];
const READY_ARGV = ['node', '/app/retrieval.mjs', '--ready'];

const sleep = (ms: number) => new Promise<void>((done) => setTimeout(done, ms));
const record = (v: unknown): Record<string, unknown> =>
  typeof v === 'object' && v !== null ? (v as Record<string, unknown>) : {};

describe.skipIf(!enabled)('benchmark retrieval container against the local docker', () => {
  let identity!: OwnerIdentity;
  let installId = '';
  let journal!: ResourceJournal;
  let port!: DockerPort;
  let postgresId = '';
  let alpineId = '';
  const ledger: { kind: 'container' | 'network'; id: string }[] = [];
  const measured: Record<string, unknown> = {};
  // shared by cases 1 to 3
  let netN!: { name: string; id: string };
  let netS!: { name: string; id: string };
  let standIn = '';
  let peerN = '';
  let pg!: PrivatePostgres;

  const dk = (args: string[]) => port(args, { timeoutMs: COMMAND_MS });
  const measure = (question: string, observed: unknown): void => {
    measured[question] = observed;
  };
  async function imageIdOf(ref: string): Promise<string> {
    const r = await dk(['image', 'inspect', '--format', '{{.Id}}', ref]);
    const id = r.stdout.trim();
    if (r.exitCode !== 0 || !IMAGE_ID_FORMAT.test(id)) {
      throw new Error(`the image is not present locally: ${ref}`);
    }
    return id;
  }
  async function inspectJson(args: string[]): Promise<Record<string, unknown>> {
    const r = await dk(args);
    expect(r.exitCode).toBe(0);
    return record((JSON.parse(r.stdout) as unknown[])[0]);
  }
  async function alpine(
    role: string,
    opts: { network: { name: string }; alias?: string; cmd: string[]; hardened?: boolean },
  ): Promise<string> {
    const labels = Object.entries(ownershipLabels(identity, role)).flatMap(([k, v]) => [
      '--label',
      `${k}=${v}`,
    ]);
    const created = await dk([
      'create',
      '--pull',
      'never',
      '--name',
      `${installId}-${role}-${randomBytes(8).toString('hex')}`,
      ...labels,
      '--network',
      opts.network.name,
      ...(opts.alias ? ['--network-alias', opts.alias] : []),
      '--cap-drop',
      'ALL',
      ...(opts.hardened ? ['--read-only', '--user', '65534:65534', '--tmpfs', '/tmp'] : []),
      alpineId,
      ...opts.cmd,
    ]);
    const id = created.stdout.trim();
    expect(id).toMatch(FULL_ID);
    ledger.push({ kind: 'container', id });
    expect((await dk(['start', id])).exitCode).toBe(0);
    return id;
  }
  const exec = (id: string, ...cmd: string[]) => dk(['exec', id, ...cmd]);
  const sh = (id: string, script: string) => exec(id, 'sh', '-c', script);
  async function until(probe: () => Promise<boolean>, what: string): Promise<void> {
    for (let i = 0; i < 20; i += 1) {
      if (await probe()) return;
      await sleep(500);
    }
    throw new Error(`never became true: ${what}`);
  }
  const served = (peer: string) => async () => (await exec(peer, ...FETCH)).stdout.trim() === 'ok';
  async function listing(): Promise<{ containers: string[]; networks: string[] }> {
    const filter = `label=${INSTALL_LABEL}=${installId}`;
    const c = await dk(['ps', '-a', '--no-trunc', '--filter', filter, '--format', '{{.ID}}']);
    const n = await dk(['network', 'ls', '--no-trunc', '--filter', filter, '--format', '{{.ID}}']);
    expect([c.exitCode, n.exitCode]).toEqual([0, 0]);
    const lines = (t: string) => t.split('\n').filter((l) => l !== '');
    return { containers: lines(c.stdout), networks: lines(n.stdout) };
  }

  beforeAll(async () => {
    identity = resolveIdentity(
      { owner: OWNER, experiment: randomUUID(), observation: randomUUID() },
      'haive',
    );
    installId = identity.installId;
    journal = new ResourceJournal(identity);
    port = createDockerPort();
    postgresId = await imageIdOf(POSTGRES_REF);
    alpineId = await imageIdOf(PEER_REF);
  }, STEP_TIMEOUT_MS);

  afterAll(async () => {
    const problems: string[] = [];
    for (const [question, observed] of Object.entries(measured)) {
      process.stdout.write(`measured ${question}: ${JSON.stringify(observed)}\n`);
    }
    // containers first: a network with an endpoint cannot be removed
    for (const kind of ['container', 'network'] as const) {
      for (const entry of ledger.filter((e) => e.kind === kind)) {
        const args =
          kind === 'container' ? ['rm', '-f', '-v', entry.id] : ['network', 'rm', entry.id];
        const r = await dk(args);
        const gone = await dk(
          kind === 'container'
            ? ['inspect', '--type', 'container', entry.id]
            : ['network', 'inspect', entry.id],
        );
        if (gone.exitCode === 0)
          problems.push(`could not remove ${kind} ${entry.id}: ${r.stderr.slice(-200)}`);
      }
    }
    try {
      const report = await cleanupJournalled(journal, port);
      if (report.unverified.length > 0 || report.refused.length > 0) {
        problems.push('journal cleanup left unverified or refused entries');
      }
    } catch (e) {
      problems.push(`journal cleanup threw: ${e instanceof Error ? e.message : String(e)}`);
    }
    const filter = `label=${INSTALL_LABEL}=${installId}`;
    const left = [
      await dk(['ps', '-a', '--no-trunc', '--filter', filter, '--format', '{{.ID}}']),
      await dk(['network', 'ls', '--no-trunc', '--filter', filter, '--format', '{{.ID}}']),
      await dk(['volume', 'ls', '--filter', filter, '--format', '{{.Name}}']),
    ];
    for (const r of left) {
      if (r.exitCode !== 0 || r.timedOut) problems.push('leftover listing failed');
      else if (r.stdout.trim() !== '') problems.push(`leftover objects: ${r.stdout.trim()}`);
    }
    if (problems.length > 0) throw new Error(problems.join('; '));
  }, STEP_TIMEOUT_MS);

  // MEASURED: on an internal network the alias resolves for a peer and the stand-in answers on 8080;
  // the container name also resolves (recorded only).
  it(
    'alias DNS and reach on the observation network',
    async () => {
      netN = await createOwnedNetwork(port, journal, 'egress', { inhibitHostAddress: true });
      ledger.push({ kind: 'network', id: netN.id });
      standIn = await alpine('rag-standin', {
        network: netN,
        alias: RETRIEVAL_ALIAS,
        cmd: SERVE,
        hardened: true,
      });
      peerN = await alpine('rag-peer-n', { network: netN, cmd: ['sleep', '600'] });
      await until(served(peerN), 'the stand-in answers through the alias');

      const lookup = await exec(peerN, 'nslookup', RETRIEVAL_ALIAS);
      const fetched = await exec(peerN, ...FETCH);
      const nc = await sh(peerN, `nc -w 3 ${RETRIEVAL_ALIAS} 8080 </dev/null`);
      measure('alias-nslookup-exit', lookup.exitCode);
      measure('alias-wget-body', fetched.stdout.trim());
      measure('alias-nc-exit', nc.exitCode);
      const name = (await inspectJson(['inspect', '--type', 'container', standIn])).Name;
      const byName = await exec(peerN, 'nslookup', String(name).replace(/^\//, ''));
      measure('container-name-resolves', byName.exitCode === 0);

      expect(lookup.exitCode).toBe(0);
      expect(fetched.stdout.trim()).toBe('ok');
      expect(nc.exitCode).toBe(0);
    },
    STEP_TIMEOUT_MS,
  );

  // MEASURED: a container on S resolves bench-rag-db and connects on 5432; an N-only peer gets
  // SERVFAIL and cannot connect to the PG's S address; an S-only peer cannot resolve bench-rag.
  it(
    'store network: reachable from the stand-in, not from the observation network',
    async () => {
      netS = await createOwnedNetwork(port, journal, 'rag-store', { inhibitHostAddress: true });
      ledger.push({ kind: 'network', id: netS.id });
      pg = await startPrivatePostgres({ docker: port, journal, image: postgresId });
      ledger.push({ kind: 'container', id: pg.id });
      expect((await dk(['network', 'connect', netS.name, standIn])).exitCode).toBe(0);
      expect(
        (await dk(['network', 'connect', '--alias', RETRIEVAL_STORE_ALIAS, netS.name, pg.id]))
          .exitCode,
      ).toBe(0);

      const lookup = await exec(standIn, 'nslookup', RETRIEVAL_STORE_ALIAS);
      const nc = await sh(standIn, `nc -w 3 ${RETRIEVAL_STORE_ALIAS} 5432 </dev/null`);
      const ncz = await sh(standIn, `nc -z -w 3 ${RETRIEVAL_STORE_ALIAS} 5432`);
      measure('store-nslookup-from-standin-exit', lookup.exitCode);
      measure('store-reach-from-standin', { tool: 'busybox nc -w 3', exit: nc.exitCode });
      measure('store-reach-from-standin-nc-z', ncz.exitCode);

      const ip = (
        await dk([
          'inspect',
          '--format',
          `{{(index .NetworkSettings.Networks "${netS.name}").IPAddress}}`,
          pg.id,
        ])
      ).stdout.trim();
      expect(ip).toMatch(/^\d+\.\d+\.\d+\.\d+$/);
      const peerLookup = await exec(peerN, 'nslookup', RETRIEVAL_STORE_ALIAS);
      const peerNc = await sh(peerN, `nc -w 3 ${ip} 5432 </dev/null`);
      measure('store-nslookup-from-n-peer-exit', peerLookup.exitCode);
      measure('store-reach-from-n-peer-exit', peerNc.exitCode);

      const net = await inspectJson(['network', 'inspect', netS.id]);
      const ports = JSON.parse(
        (await dk(['inspect', '--format', '{{json .NetworkSettings.Ports}}', pg.id])).stdout,
      ) as Record<string, { HostIp: string; HostPort: string }[] | null>;
      const bindings = ports['5432/tcp'] ?? [];

      const peerS = await alpine('rag-peer-s', { network: netS, cmd: ['sleep', '600'] });
      const sOnly = await exec(peerS, 'nslookup', RETRIEVAL_ALIAS);
      measure('alias-resolves-from-s-only-peer', sOnly.exitCode === 0);

      expect(lookup.exitCode).toBe(0);
      expect(nc.exitCode).toBe(0);
      expect(peerLookup.exitCode).not.toBe(0);
      expect(peerNc.exitCode).not.toBe(0);
      expect(net.Internal).toBe(true);
      expect(record(net.Options)['com.docker.network.bridge.inhibit_ipv4']).toBe('true');
      expect(Object.keys(record(net.Containers)).sort()).toEqual([standIn, pg.id].sort());
      expect(bindings).toHaveLength(1);
      expect(bindings[0]!.HostIp).toBe('127.0.0.1');
    },
    STEP_TIMEOUT_MS,
  );

  // MEASURED: network rm fails while any endpoint is attached and succeeds once every member is
  // disconnected with --force; the PG keeps running and answering on its published port.
  it(
    'detaching the members lets the store network go',
    async () => {
      const blocked = await dk(['network', 'rm', netS.id]);
      measure('network-rm-with-endpoints', {
        exit: blocked.exitCode,
        mentionsActiveEndpoints: /active endpoints/i.test(blocked.stderr),
      });
      expect(blocked.exitCode).not.toBe(0);

      const members = Object.keys(
        record((await inspectJson(['network', 'inspect', netS.id])).Containers),
      );
      for (const id of members) {
        expect((await dk(['network', 'disconnect', '--force', netS.id, id])).exitCode).toBe(0);
      }
      const removed = await dk(['network', 'rm', netS.id]);
      measure('network-rm-after-disconnect-exit', removed.exitCode);
      expect(removed.exitCode).toBe(0);

      const state = await dk(['inspect', '--format', '{{.State.Running}}', pg.id]);
      expect(state.stdout.trim()).toBe('true');
      const runner = await openSqlRunner(pg.adminUrl);
      try {
        await runner.unsafe('SELECT 1');
      } finally {
        await runner.end().catch(() => undefined);
      }
      const ports = JSON.parse(
        (await dk(['inspect', '--format', '{{json .NetworkSettings.Ports}}', pg.id])).stdout,
      ) as Record<string, { HostIp: string }[] | null>;
      expect(ports['5432/tcp']).toHaveLength(1);
      expect(ports['5432/tcp']![0]!.HostIp).toBe('127.0.0.1');
    },
    STEP_TIMEOUT_MS,
  );

  // The real buildRetrievalScope, with the alpine id as the image: the shim adds the serving
  // command to its create call and swaps the node readiness probe for a wget on loopback.
  it(
    'buildRetrievalScope builds, proves and tears down on real docker',
    async () => {
      const net = await createOwnedNetwork(port, journal, 'egress', { inhibitHostAddress: true });
      ledger.push({ kind: 'network', id: net.id });
      const pg2 = await startPrivatePostgres({ docker: port, journal, image: postgresId });
      ledger.push({ kind: 'container', id: pg2.id });

      const calls: string[][] = [];
      const shim: DockerPort = (args, opts) => {
        let out = args;
        const at = args.lastIndexOf(alpineId);
        if (args[0] === 'create' && at >= 0) out = [...args.slice(0, at + 1), ...SERVE];
        else if (
          args[0] === 'exec' &&
          READY_ARGV.every((part, i) => args[2 + i] === part) &&
          args.length === 2 + READY_ARGV.length
        ) {
          out = [
            'exec',
            args[1]!,
            'wget',
            '-q',
            '-T',
            '3',
            '-O',
            '/dev/null',
            'http://127.0.0.1:8080/',
          ];
        }
        calls.push(out);
        return port(out, opts);
      };
      const keys: string[] = [];
      const password = randomBytes(24).toString('hex');
      const input: RetrievalScopeInput = {
        docker: shim,
        journal,
        image: alpineId,
        network: net,
        // no gateway runs: the address only has to be a private IPv4 for the env shape
        proxyEnv: gatewayProxyEnv('10.255.255.1', [RETRIEVAL_ALIAS]),
        postgres: { id: pg2.id, name: pg2.name },
        provision: async () => ({
          password,
          storeUrl: ({ host, port: p }) => `postgres://rag_reader@${host}:${p}/rag_store`,
        }),
        repositoryId: randomUUID(),
        settings: { ...DEFAULT_RAG_SEARCH_CONFIG, lexicalOnly: true },
        taskId: randomUUID(),
        random: (n) => {
          const v = randomBytes(n).toString('hex');
          if (n === 32) keys.push(v);
          return v;
        },
      };
      const before = await listing();
      const scope = await buildRetrievalScope(input);
      const retrievalId = scope.container.id;
      const storeId = scope.network.id;
      ledger.push({ kind: 'container', id: retrievalId });
      ledger.push({ kind: 'network', id: storeId });

      const direct = await inspectJson(['inspect', '--type', 'container', retrievalId]);
      const config = record(direct.Config);
      const host = record(direct.HostConfig);
      const nets = record(record(direct.NetworkSettings).Networks);
      const seen = record(scope.inspect.container);
      expect(record(seen.Config).User).toBe(config.User);
      expect(config.User).toBe('65534:65534');
      expect(host.ReadonlyRootfs).toBe(true);
      expect(host.CapDrop).toEqual(['ALL']);
      expect(record(seen.HostConfig).CapDrop).toEqual(host.CapDrop);
      expect(Object.keys(nets).sort()).toEqual([net.name, scope.network.name].sort());
      expect(Object.keys(record(record(record(seen.NetworkSettings).Networks)))).toEqual(
        Object.keys(nets),
      );
      expect(record(nets[net.name]).Aliases).toContain(RETRIEVAL_ALIAS);
      expect(seen.Id).toBe(direct.Id);

      const peer = await alpine('rag-peer-scope', { network: net, cmd: ['sleep', '600'] });
      await until(served(peer), 'the retrieval container answers through its url');
      expect(scope.url).toBe(`http://${RETRIEVAL_ALIAS}:8080`);
      expect((await exec(peer, 'wget', '-q', '-T', '5', '-O', '-', scope.url)).stdout.trim()).toBe(
        'ok',
      );

      const argv = calls.map((c) => c.join(' ')).join('\n');
      expect(keys).toHaveLength(1);
      expect(argv).not.toContain(keys[0]!);
      expect(argv).not.toContain(password);

      const first = scope.teardown();
      expect(scope.teardown()).toBe(first);
      expect((await first).status).toBe('verified-absent');
      for (const args of [
        ['inspect', '--type', 'container', retrievalId],
        ['network', 'inspect', storeId],
      ]) {
        expect((await dk(args)).exitCode).not.toBe(0);
      }
      const after = await listing();
      const added = (kind: 'containers' | 'networks') =>
        after[kind].filter((id) => !before[kind].includes(id));
      measure('objects-added-after-teardown', {
        containers: added('containers').length,
        networks: added('networks').length,
      });
      // The test's own peer is the only container left after teardown.
      expect(added('containers')).toEqual([peer]);
      expect(added('networks')).toEqual([]);
      expect(after.containers).toContain(pg2.id);
      expect(after.networks).toContain(net.id);
      expect((await dk(['inspect', '--format', '{{.State.Running}}', pg2.id])).stdout.trim()).toBe(
        'true',
      );
      const pgNets = record(
        record((await inspectJson(['inspect', '--type', 'container', pg2.id])).NetworkSettings)
          .Networks,
      );
      expect(Object.keys(pgNets)).not.toContain(scope.network.name);

      // a proxy env without the alias is refused before the real port is touched
      let touched = 0;
      const counting: DockerPort = (args, opts) => {
        touched += 1;
        return port(args, opts);
      };
      const refused = await buildRetrievalScope({
        ...input,
        docker: counting,
        proxyEnv: gatewayProxyEnv('10.255.255.1'),
      }).then(
        () => undefined,
        (e: unknown) => e,
      );
      expect(refused).toBeInstanceOf(RetrievalScopeFailure);
      expect((refused as RetrievalScopeFailure).code).toBe('retrieval_proxy_env');
      expect(touched).toBe(0);
    },
    STEP_TIMEOUT_MS,
  );

  // Keep the image's declared user and entrypoint: root or a replacement command hides /app
  // traversal failures. Serve mode opens no database connection until a request arrives.
  it.skipIf(!process.env.BENCHMARK_RETRIEVAL_IMAGE_ID)(
    'real retrieval image serves as its declared user under production hardening',
    async () => {
      const image = process.env.BENCHMARK_RETRIEVAL_IMAGE_ID!;
      expect(image).toMatch(IMAGE_ID_FORMAT);
      const config = await inspectJson(['image', 'inspect', image]);
      expect(record(config.Config).User).toBe('65534:65534');
      const env = retrievalEnv({
        storeUrl: 'postgres://unused@127.0.0.1:5432/unused',
        storePassword: randomBytes(24).toString('hex'),
        signingKey: randomBytes(32).toString('hex'),
        taskId: randomUUID(),
        repositoryId: randomUUID(),
        settings: { ...DEFAULT_RAG_SEARCH_CONFIG, lexicalOnly: true },
      });
      const labels = Object.entries(ownershipLabels(identity, 'real-retrieval')).flatMap(
        ([k, v]) => ['--label', `${k}=${v}`],
      );
      const created = await port(
        [
          'create',
          '--pull',
          'never',
          '--network',
          'none',
          '--name',
          `${installId}-real-retrieval-${randomBytes(8).toString('hex')}`,
          ...labels,
          '--read-only',
          '--cap-drop',
          'ALL',
          '--security-opt',
          'no-new-privileges:true',
          '--memory',
          '512m',
          '--cpus',
          '1',
          '--pids-limit',
          '128',
          '--tmpfs',
          '/tmp:rw,noexec,nosuid,size=16m',
          '--sysctl',
          'net.ipv6.conf.all.disable_ipv6=1',
          '--log-driver',
          'json-file',
          '--log-opt',
          'max-size=1m',
          '--log-opt',
          'max-file=1',
          ...Object.keys(env).flatMap((key) => ['-e', key]),
          image,
        ],
        { env, timeoutMs: COMMAND_MS },
      );
      const id = created.stdout.trim();
      expect(created.exitCode).toBe(0);
      expect(id).toMatch(FULL_ID);
      ledger.push({ kind: 'container', id });
      expect((await dk(['start', id])).exitCode).toBe(0);
      await until(async () => {
        const logs = await dk(['logs', id]);
        const listening = logs.stdout.split('\n').some((line) => {
          try {
            return JSON.parse(line).event === 'listening';
          } catch {
            return false;
          }
        });
        if (listening) return true;
        expect((await dk(['inspect', '--format', '{{.State.Running}}', id])).stdout.trim()).toBe(
          'true',
        );
        return false;
      }, 'the real entrypoint listens as uid 65534');
      expect((await exec(id, 'id', '-u')).stdout.trim()).toBe('65534');
      expect((await exec(id, 'stat', '-c', '%a', '/app')).stdout.trim()).toBe('755');
      expect((await exec(id, 'stat', '-c', '%a', '/app/retrieval.mjs')).stdout.trim()).toBe('444');
      measure('real-image-listening-as-declared-user', image);
    },
    STEP_TIMEOUT_MS,
  );
});

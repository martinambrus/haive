import { randomBytes, randomUUID } from 'node:crypto';
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { INSTALL_LABEL } from '@haive/shared';
import { createDockerPort } from '../src/benchmark/docker-port.js';
import { productionDockerPort } from '../src/benchmark/docker-context.js';
import { recoverExperimentResources } from '../src/benchmark/observation-recovery.js';
import {
  recoverObservationScope,
  scratchName,
  withObservationScope,
} from '../src/benchmark/observation-scope.js';
import { openSqlRunner } from '../src/benchmark/private-database.js';
import { startPrivatePostgres, type PrivatePostgres } from '../src/benchmark/private-postgres.js';
import {
  ResourceJournal,
  cleanupJournalled,
  createOwnedNetwork,
  createOwnedVolume,
  ownershipLabels,
  resolveIdentity,
  type DockerPort,
  type OwnerIdentity,
} from '../src/benchmark/resource-owner.js';

/**
 * Opt-in, manual: the per-observation container shapes the contestant composition relies on,
 * measured against the local docker. Never pulls or builds, never touches the dev stack. Every
 * object it creates carries the owner labels and a nondefault install label and is removed by its
 * exact id. An enabled run without the images FAILS: it never skips.
 */
const enabled = process.env.BENCHMARK_OBSERVATION_DOCKER_TEST === '1';
const OWNER = 't867p5-test';
const POSTGRES_REF = 'pgvector/pgvector:pg18';
const PEER_REF = 'alpine:3';
// MEASURED: Docker Desktop binds a directory under the WSL home; the volume's device must be a path the daemon sees.
const BIND_PARENT = homedir();
const STEP_TIMEOUT_MS = 300_000;
const COMMAND_MS = 30_000;
const FULL_ID = /^[0-9a-f]{64}$/;
const IMAGE_ID_FORMAT = /^sha256:[0-9a-f]{64}$/;

describe.skipIf(!enabled)('benchmark observation shapes against the local docker', () => {
  let identity!: OwnerIdentity;
  let installId = '';
  let journal!: ResourceJournal;
  let port!: DockerPort;
  let postgresId = '';
  let peerId = '';
  const ledger: { kind: 'container' | 'network'; id: string }[] = [];
  const measured: Record<string, unknown> = {};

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

  beforeAll(async () => {
    identity = resolveIdentity(
      { owner: OWNER, experiment: randomUUID(), observation: randomUUID() },
      'haive',
    );
    installId = identity.installId;
    journal = new ResourceJournal(identity);
    port = createDockerPort();
    postgresId = await imageIdOf(POSTGRES_REF);
    peerId = await imageIdOf(PEER_REF);
  }, STEP_TIMEOUT_MS);

  afterAll(async () => {
    const problems: string[] = [];
    for (const [question, observed] of Object.entries(measured)) {
      process.stdout.write(`measured ${question}: ${JSON.stringify(observed)}\n`);
    }
    for (const kind of ['container', 'network'] as const) {
      for (const entry of ledger.filter((e) => e.kind === kind)) {
        const args =
          kind === 'container' ? ['rm', '-f', '-v', entry.id] : ['network', 'rm', entry.id];
        const r = await dk(args);
        const gone = await dk([kind, 'inspect', entry.id]);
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

  it(
    'two-leg port: a published postgres joined to an internal inhibit_ipv4 network',
    async () => {
      const pg: PrivatePostgres = await startPrivatePostgres({
        docker: port,
        journal,
        image: postgresId,
      });
      ledger.push({ kind: 'container', id: pg.id });
      expect(pg.id).toMatch(FULL_ID);
      const net = await createOwnedNetwork(port, journal, 'obs-n', { inhibitHostAddress: true });
      ledger.push({ kind: 'network', id: net.id });

      const connect = await dk(['network', 'connect', net.name, pg.id]);
      measure('network-connect-exit-code', connect.exitCode);

      const ports = await dk(['inspect', '--format', '{{json .NetworkSettings.Ports}}', pg.id]);
      const parsed = JSON.parse(ports.stdout) as Record<
        string,
        { HostIp: string; HostPort: string }[] | null
      >;
      measure('ports-after-connect', parsed);
      const bindings = parsed['5432/tcp'] ?? [];

      const loopback = await openSqlRunner(pg.adminUrl).then(
        async (runner) => {
          try {
            await runner.unsafe('SELECT 1');
            return true;
          } catch {
            return false;
          } finally {
            await runner.end().catch(() => undefined);
          }
        },
        () => false,
      );
      measure('loopback-select-after-connect', loopback);

      const ipOut = await dk([
        'inspect',
        '--format',
        `{{(index .NetworkSettings.Networks "${net.name}").IPAddress}}`,
        pg.id,
      ]);
      const ip = ipOut.stdout.trim();
      measure('postgres-ip-on-network', ip);
      if (/^\d+\.\d+\.\d+\.\d+$/.test(ip)) {
        const labels = Object.entries(ownershipLabels(identity, 'obs-peer')).flatMap(([k, v]) => [
          '--label',
          `${k}=${v}`,
        ]);
        const created = await dk([
          'create',
          '--pull',
          'never',
          '--name',
          `${installId}-obs-peer-${randomBytes(8).toString('hex')}`,
          ...labels,
          '--network',
          net.name,
          '--cap-drop',
          'ALL',
          peerId,
          'nc',
          '-z',
          '-w',
          '3',
          ip,
          '5432',
        ]);
        const peer = created.stdout.trim();
        expect(peer).toMatch(FULL_ID);
        ledger.push({ kind: 'container', id: peer });
        const ran = await dk(['start', '-a', peer]);
        measure('peer-nc-exit-code', ran.exitCode);
        measure('peer-reaches-postgres-5432', ran.exitCode === 0);
      } else {
        measure('peer-skipped', 'the postgres container has no address on the network');
      }

      expect(loopback).toBe(true);
      expect(bindings).toHaveLength(1);
      expect(bindings[0]!.HostIp).toBe('127.0.0.1');
      expect(Number.isInteger(Number(bindings[0]!.HostPort))).toBe(true);
    },
    STEP_TIMEOUT_MS,
  );

  it(
    'bind-backed owned volume through the product code',
    async () => {
      const root = await mkdtemp(path.join(BIND_PARENT, '.haive-bench-bind-'));
      try {
        const device = path.join(root, 'wrappers');
        await mkdir(device, { mode: 0o755 });
        await chmod(device, 0o755);
        const first = randomBytes(12).toString('hex');
        await writeFile(path.join(device, 'first.txt'), first, { mode: 0o644 });

        const volume = await createOwnedVolume(port, journal, 'wrappers', {
          bind: { device, root },
        });
        const inspected = await dk(['volume', 'inspect', volume, '--format', '{{json .Options}}']);
        measure('volume-options', JSON.parse(inspected.stdout));

        const cat = async (file: string): Promise<{ code: number | null; out: string }> => {
          const labels = Object.entries(ownershipLabels(identity, 'bind-peer')).flatMap(
            ([k, v]) => ['--label', `${k}=${v}`],
          );
          const created = await dk([
            'create',
            '--pull',
            'never',
            '--name',
            `${installId}-bind-${randomBytes(8).toString('hex')}`,
            ...labels,
            '--network',
            'none',
            '--cap-drop',
            'ALL',
            '--mount',
            `type=volume,source=${volume},target=/w,readonly,volume-subpath=${file},volume-nocopy=true`,
            peerId,
            'cat',
            '/w',
          ]);
          const id = created.stdout.trim();
          expect(id).toMatch(FULL_ID);
          ledger.push({ kind: 'container', id });
          const ran = await dk(['start', '-a', id]);
          // The volume cannot be removed while a stopped container still references it.
          await dk(['rm', '-f', '-v', id]);
          return { code: ran.exitCode, out: ran.stdout };
        };

        const a = await cat('first.txt');
        measure('bind-volume-reads-host-file', { code: a.code, matches: a.out === first });
        const second = randomBytes(12).toString('hex');
        await writeFile(path.join(device, 'second.txt'), second, { mode: 0o644 });
        const b = await cat('second.txt');
        measure('bind-volume-sees-file-written-after-create', {
          code: b.code,
          matches: b.out === second,
        });

        const rm1 = await dk(['volume', 'rm', volume]);
        measure('volume-rm-exit-code', rm1.exitCode);
        const kept = (await readdir(device)).sort();
        measure('host-dir-after-volume-rm', kept);
        expect(a).toEqual({ code: 0, out: first });
        expect(b).toEqual({ code: 0, out: second });
        expect(rm1.exitCode).toBe(0);
        expect(kept).toEqual(['first.txt', 'second.txt']);
        expect(await readFile(path.join(device, 'first.txt'), 'utf8')).toBe(first);
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    },
    STEP_TIMEOUT_MS,
  );
  it(
    'recover by journal id with real docker',
    async () => {
      const real = await productionDockerPort();
      const experiment = randomUUID();
      const observation = randomUUID();
      const scopeIdentity = resolveIdentity({ owner: OWNER, experiment, observation }, 'haive');
      const ownInstall = scopeIdentity.installId;
      const parent = await mkdtemp(path.join(BIND_PARENT, '.haive-bench-recover-'));
      await chmod(parent, 0o700);
      const made = {
        containers: [] as string[],
        networks: [] as string[],
        volumes: [] as string[],
      };
      const dead: DockerPort = async () => {
        throw new Error('the process is gone');
      };
      const listing = async (): Promise<string> => {
        const filter = `label=${INSTALL_LABEL}=${ownInstall}`;
        const rows = [
          await real(['ps', '-a', '--no-trunc', '--filter', filter, '--format', '{{.ID}}'], {
            timeoutMs: COMMAND_MS,
          }),
          await real(['network', 'ls', '--no-trunc', '--filter', filter, '--format', '{{.ID}}'], {
            timeoutMs: COMMAND_MS,
          }),
          await real(['volume', 'ls', '--filter', filter, '--format', '{{.Name}}'], {
            timeoutMs: COMMAND_MS,
          }),
        ];
        for (const r of rows) if (r.exitCode !== 0 || r.timedOut) throw new Error('listing failed');
        return rows.map((r) => r.stdout.trim()).join('');
      };
      try {
        // The cleanup docker is dead, so the scope ends exactly as a crashed process leaves it.
        const abandoned = await withObservationScope(
          {
            parent,
            identity: scopeIdentity,
            docker: dead,
            cleanup: { commandTimeoutMs: 1000, totalMs: 3000 },
          },
          async (scope) => {
            const net = await createOwnedNetwork(real, scope.journal, 'rec-n', { internal: true });
            made.networks.push(net.id);
            const device = path.join(scope.dir, 'wrappers');
            await mkdir(device, { mode: 0o755 });
            await chmod(device, 0o755);
            made.volumes.push(
              await createOwnedVolume(real, scope.journal, 'wrappers', {
                bind: { device, root: scope.dir },
              }),
            );
            const pg = await startPrivatePostgres({
              docker: real,
              journal: scope.journal,
              image: postgresId,
            });
            made.containers.push(pg.id);
            // journalled by intent only: recovery must find it by name and remove it by the listed id
            const name = await scope.containers.reserve('stub');
            const labels = Object.entries(ownershipLabels(scopeIdentity, 'stub')).flatMap(
              ([k, v]) => ['--label', `${k}=${v}`],
            );
            const stub = await real(
              [
                'create',
                '--pull',
                'never',
                '--name',
                name,
                ...labels,
                '--network',
                'none',
                '--cap-drop',
                'ALL',
                peerId,
                'true',
              ],
              { timeoutMs: COMMAND_MS },
            );
            made.containers.push(stub.stdout.trim());
            await mkdir(path.join(scope.dir, 'repos', 'replay-x'), { recursive: true });
          },
        );
        expect(abandoned.ok).toBe(true);
        expect(abandoned.cleanup.scratch).toBe('kept');
        const before = await listing();
        expect(before).not.toBe('');
        measure('recover-created-before', {
          containers: made.containers.length,
          networks: made.networks.length,
          volumes: made.volumes.length,
        });

        // The ledger owner is t867p5-test so every object keeps this suite's owner label.
        const report = await recoverExperimentResources({
          experimentId: experiment,
          runIds: [observation],
          scopesParent: parent,
          docker: real,
          liveInstallId: 'haive',
          recover: (o) => recoverObservationScope({ ...o, identity: scopeIdentity }),
        });
        measure('recover-report', report);
        expect(report).toEqual({
          complete: true,
          checked: 1,
          absent: 0,
          recovered: 1,
          problems: [],
          credential: null,
        });
        expect(await listing()).toBe('');
        for (const id of made.containers) {
          expect(
            (await real(['inspect', '--type', 'container', id], { timeoutMs: COMMAND_MS }))
              .exitCode,
          ).not.toBe(0);
        }
        for (const id of made.networks) {
          expect(
            (await real(['network', 'inspect', id], { timeoutMs: COMMAND_MS })).exitCode,
          ).not.toBe(0);
        }
        for (const name of made.volumes) {
          expect(
            (await real(['volume', 'inspect', name], { timeoutMs: COMMAND_MS })).exitCode,
          ).not.toBe(0);
        }
        expect(await readdir(parent)).not.toContain(scratchName(scopeIdentity));
      } finally {
        for (const id of made.containers)
          await real(['rm', '-f', '-v', id], { timeoutMs: COMMAND_MS });
        for (const id of made.networks)
          await real(['network', 'rm', id], { timeoutMs: COMMAND_MS });
        for (const name of made.volumes)
          await real(['volume', 'rm', name], { timeoutMs: COMMAND_MS });
        await rm(parent, { recursive: true, force: true });
      }
    },
    STEP_TIMEOUT_MS,
  );
});

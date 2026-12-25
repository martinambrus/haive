import {
  measureInstallation,
  type InstallationInventory,
} from '../src/benchmark/installation-measurement.js';
import { OBSERVATION_PORT_TIMEOUTS } from '../src/benchmark/observation-port.js';
import { randomUUID } from 'node:crypto';
import { chmodSync, mkdtempSync, readFileSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { INSTALL_LABEL } from '@haive/shared/naming';
import { createDockerPort } from '../src/benchmark/docker-port.js';
import { buildProductionJudgeOptions } from '../src/benchmark/production-judge-port.js';
import { withObservationScope } from '../src/benchmark/observation-scope.js';
import { observationIdentity } from '../src/benchmark/observation-identity.js';
import {
  createOwnedVolume,
  ownershipLabels,
  type DockerPort,
} from '../src/benchmark/resource-owner.js';
import { CHILD_RUN_KIND, type RunFrame } from '../src/benchmark/child-protocol.js';
import { buildJudgeSpec } from '../src/benchmark/judge-exec.js';
import { spawnAndCollect } from '../src/sandbox/docker-runner.js';
import { judgeWorld } from './support/benchmark-judge-port-support.js';
import { removeTempDirs } from './support/benchmark-bench-support.js';

const enabled = process.env.BENCHMARK_PRODUCTION_JUDGE_DOCKER_TEST === '1';
const OWNER = 'g3-4-judge-test';
const LIVE = 'live_a';
const IMAGE = /^sha256:[a-f0-9]{64}$/;
const docker = (args: string[], timeoutMs = 30_000) =>
  spawnAndCollect('docker', args, { timeoutMs });
const ledger: Array<{ kind: 'container' | 'volume'; id: string }> = [];
// Setup scans once; each real child has its own production readiness window plus run/cleanup.
const CHILD_LIFECYCLE_MS = OBSERVATION_PORT_TIMEOUTS.childReadyMs + 300_000;
let installation: InstallationInventory;
let parent = '';
let image = '';
const images = { postgres: '', redis: '' };
const STUB_DIR = fileURLToPath(new URL('./support/benchmark-judge-stub/', import.meta.url));
const buildStub = process.env.BENCHMARK_PRODUCTION_JUDGE_BUILD_STUB === '1';
let builtImage = '';

describe.skipIf(!enabled)(
  'production judge launcher with a real host child and offline stub CLI',
  () => {
    beforeAll(async () => {
      const wanted = {
        [buildStub ? 'node' : 'stub']: buildStub
          ? (process.env.BENCHMARK_PRODUCTION_JUDGE_NODE_IMAGE ?? 'node:26-bookworm-slim')
          : (process.env.BENCHMARK_PRODUCTION_JUDGE_IMAGE ?? 'benchmark-judge-stub:local'),
        postgres: 'pgvector/pgvector:pg18',
        redis: 'redis:8.4-alpine',
      };
      const ids: Record<string, string> = {};
      for (const [key, ref] of Object.entries(wanted)) {
        const r = await docker(['image', 'inspect', '--format', '{{.Id}}', ref]);
        if (r.exitCode !== 0 || !IMAGE.test(r.stdout.trim()))
          throw new Error('local_stub_base_or_store_image_missing');
        ids[key] = r.stdout.trim();
      }
      images.postgres = ids.postgres!;
      images.redis = ids.redis!;
      parent = mkdtempSync(path.join(tmpdir(), 'g3-4-judge-docker-'));
      chmodSync(parent, 0o700);
      // Sibling rows retain the caller's prebuilt image; an opt-in fixture build is ours to remove.
      if (!buildStub) {
        image = ids.stub!;
        return;
      }
      const iid = path.join(parent, 'image-id');
      const build = await docker(
        [
          'build',
          '--pull=false',
          '--network',
          'none',
          '--label',
          `haive.benchmark.owner=${OWNER}`,
          '--label',
          `haive.benchmark.build=${randomUUID()}`,
          '--build-arg',
          `NODE_IMAGE=${wanted.node}`,
          '--iidfile',
          iid,
          STUB_DIR,
        ],
        120_000,
      );
      if (existsSync(iid)) builtImage = readFileSync(iid, 'utf8').trim();
      if (build.exitCode !== 0)
        throw new Error(`local_stub_build_failed\n${build.stdout}\n${build.stderr}`);
      image = builtImage;
      expect(image).toMatch(IMAGE);
    }, 180_000);

    beforeAll(async () => {
      installation = await measureInstallation();
    }, OBSERVATION_PORT_TIMEOUTS.childReadyMs + 60_000);

    afterAll(async () => {
      const failures: unknown[] = [];
      try {
        for (const { kind, id } of ledger) {
          try {
            if ((await docker([kind, 'inspect', id])).exitCode === 0) {
              const r = await docker(
                kind === 'container' ? ['rm', '-f', '-v', id] : ['volume', 'rm', id],
              );
              expect(r.exitCode).toBe(0);
            }
            expect((await docker([kind, 'inspect', id])).exitCode).not.toBe(0);
            process.stdout.write(`${JSON.stringify({ kind, id, absent: true })}\n`);
          } catch (e) {
            failures.push(e);
          }
        }
        if (builtImage) {
          try {
            expect(builtImage).toMatch(IMAGE);
            expect((await docker(['image', 'rm', builtImage])).exitCode).toBe(0);
            expect((await docker(['image', 'inspect', builtImage])).exitCode).not.toBe(0);
            process.stdout.write(
              `${JSON.stringify({ kind: 'image', id: builtImage, absent: true })}\n`,
            );
          } catch (e) {
            failures.push(e);
          }
        }
      } finally {
        if (parent) rmSync(parent, { recursive: true, force: true });
        removeTempDirs();
      }
      if (failures.length) throw new AggregateError(failures, 'fixture_cleanup_failed');
    });

    it(
      'uses the factory wiring, private stores and one run/result frame through the production executor',
      async () => {
        const w = judgeWorld({ profile: { imageIdentity: image } });
        const identity = {
          ...observationIdentity({ experiment: randomUUID(), observation: randomUUID() }, LIVE),
          owner: OWNER,
        };
        const real = createDockerPort();
        const port: DockerPort = async (args, opts) => {
          const r = await real(args, opts);
          const id = r.stdout.trim();
          if (
            r.exitCode === 0 &&
            (args[0] === 'run' || args[0] === 'create') &&
            /^[a-f0-9]{64}$/.test(id)
          )
            ledger.push({ kind: 'container', id });
          if (r.exitCode === 0 && args[0] === 'volume' && args[1] === 'create')
            ledger.push({ kind: 'volume', id });
          return r;
        };
        const stdout: string[] = [];
        const launches: unknown[] = [];
        const options = buildProductionJudgeOptions(
          {
            ...w.options,
            docker: port,
            images,
            childRuntime: {
              process: {
                node: process.versions.node,
                platform: process.platform,
                arch: process.arch,
              },
              inventory: installation,
            },
          },
          {
            child: {
              collect: (cmd, args, opts) => {
                launches.push({
                  cmd,
                  args,
                  env: opts.supervision!.commandEnv,
                  initial: opts.stdinInitial,
                });
                return spawnAndCollect(cmd, args, {
                  ...opts,
                  onStdoutChunk: (chunk) => {
                    stdout.push(chunk);
                    opts.onStdoutChunk?.(chunk);
                  },
                });
              },
            },
          },
        );
        expect(options.startStores).toBeTypeOf('function');
        expect(options.runChild).toBeTypeOf('function');
        const scoped = await withObservationScope(
          { parent, identity, docker: port },
          async (scope) => {
            const stores = await options.startStores!({
              docker: port,
              journal: scope.journal,
              identity,
              signal: new AbortController().signal,
            });
            try {
              const wrappers = await createOwnedVolume(port, scope.journal, 'wrappers');
              const npm = await createOwnedVolume(port, scope.journal, 'npm');
              const auth = await createOwnedVolume(port, scope.journal, 'auth');
              const labels = ownershipLabels(identity, 'cli');
              delete labels[INSTALL_LABEL];
              const frame: RunFrame = {
                kind: CHILD_RUN_KIND,
                projectSettingsPolicy: 'benchmark-managed',
                spec: buildJudgeSpec({
                  built: { prompt: w.prompt, promptSha256: w.promptSha256 },
                  profile: w.profile,
                }) as unknown as RunFrame['spec'],
                image,
                names: { cli: await scope.containers.reserve('cli'), helpers: [] },
                leaseEnv: { T867_TEST_TOKEN: w.secret },
                leaseSeal: [],
                leaseSealRead: null,
                authMounts: [{ source: auth, target: '/home/node/.claude' }],
                limits: { timeoutMs: 30_000, maxRawBytes: 65_536 },
                resources: {
                  labels,
                  wrappers: {
                    volume: wrappers,
                    workerPath: path.join(scope.dir, 'wrappers'),
                    sandboxPath: '/haive/wrappers',
                  },
                  npmCacheVolume: npm,
                  networks: {},
                  caps: { memoryMb: 256, cpus: 1, pidsLimit: 128 },
                  tmpfsBytes: 16 << 20,
                  owned: {
                    volumes: [wrappers, npm, auth],
                    networks: [],
                    bindRoots: [path.join(scope.dir, 'wrappers')],
                  },
                },
              };
              const result = await options.runChild!(frame, {
                scopeDir: scope.dir,
                home: scope.home,
                identity,
                stores: stores.child,
                signal: new AbortController().signal,
                readyMs: OBSERVATION_PORT_TIMEOUTS.childReadyMs,
                cleanupMs: 30_000,
                deadlineMs: 90_000,
                onRunFrameSent: () => undefined,
              });
              for (const c of result.created) {
                ledger.push({ kind: 'container', id: c.id });
                scope.containers.created(c.name, c.id);
              }
              for (const c of result.cleaned) scope.containers.cleaned(c);
              expect(result).toMatchObject({
                status: 'executed',
                outcome: { exitCode: 0, termination: 'exit' },
              });
              expect(result.created).toHaveLength(1);
              const lines = stdout
                .join('')
                .trim()
                .split('\n')
                .map((line) => JSON.parse(line));
              expect(lines.map((line) => line.kind)).toEqual([
                'haive.benchmark.child.ready',
                'haive.benchmark.child.result',
              ]);
              expect(lines[1]).toEqual(result);
              expect(launches).toHaveLength(1);
              const raw = readFileSync(path.join(scope.dir, 'out/raw.bin'), 'utf8');
              const outcome = readFileSync(path.join(scope.dir, 'out/outcome.json'), 'utf8');
              expect(raw).toContain('offline stub judge result');
              for (const text of [
                raw,
                outcome,
                stdout.join(''),
                JSON.stringify(launches),
                JSON.stringify(result),
              ])
                expect(text).not.toContain(w.secret);
              return scope.dir;
            } finally {
              await stores.close();
            }
          },
        );
        expect(scoped.ok).toBe(true);
        if (!scoped.ok) throw scoped.error;
        expect(scoped.cleanup.report.unverified).toEqual([]);
        expect(scoped.cleanup.report.refused).toEqual([]);
        expect(scoped.cleanup.scratch).toBe('removed');
        expect(existsSync(scoped.value)).toBe(false);
      },
      CHILD_LIFECYCLE_MS,
    );
  },
);

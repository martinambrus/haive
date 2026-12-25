import { randomBytes, randomUUID } from 'node:crypto';
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import ts from 'typescript';
import type { LivePriceRow } from '@haive/shared';
import { executedFrame } from './support/benchmark-judge-port-support.js';
import type { ObservationPortOptions } from '../src/benchmark/observation-port.js';
import type { Pack } from '@haive/module-benchmarks/contracts';
import type { ExperimentRow, RunRow } from '@haive/module-benchmarks/store';
import { installId } from '@haive/shared/naming';
import { productionBenchDeps } from '../src/benchmark/bench-runtime.js';
import { ArtifactRefusal } from '../src/benchmark/artifacts.js';
import { BrokerRefusal, CredentialBroker, type Lease } from '../src/benchmark/credential-broker.js';
import { createContestant } from '../src/benchmark/contestant-composition.js';
import { allowlistIdentity, egressProfile } from '../src/benchmark/egress-profile.js';
import type { ProbeCheck } from '../src/benchmark/egress-probe.js';
import { createChildRunner } from '../src/benchmark/observation-child-runner.js';
import { limitsIdentity, type ObservationLimits } from '../src/benchmark/observation-limits.js';
import { createObservationPort } from '../src/benchmark/observation-port.js';
import { startObservationStores } from '../src/benchmark/observation-stores-production.js';
import {
  buildProductionOptions,
  createPackLoader,
  createProductionObservationPort,
  PackLoadError,
  PRODUCTION_PORT_REFUSAL_CODES,
  ProductionPortRefusal,
  type ProductionPortDeps,
  type ProductionPortInput,
} from '../src/benchmark/production-observation-port.js';
import { publishPack } from '../src/benchmark/publish-pack.js';
import type { ObservationRequest } from '../src/benchmark/run.js';
import { FakeEgressDocker, type FakeContainer } from './support/benchmark-egress-fake-docker.js';
import {
  makeCohort,
  makePack,
  removeTempDirs,
  tempDir,
} from './support/benchmark-bench-support.js';

vi.mock('../src/benchmark/credential-broker.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/benchmark/credential-broker.js')>();
  return { ...actual, CredentialBroker: vi.fn(actual.CredentialBroker) };
});
vi.mock('../src/benchmark/contestant-composition.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../src/benchmark/contestant-composition.js')>();
  return { ...actual, createContestant: vi.fn(actual.createContestant) };
});
vi.mock('../src/benchmark/observation-child-runner.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../src/benchmark/observation-child-runner.js')>();
  return { ...actual, createChildRunner: vi.fn(actual.createChildRunner) };
});
vi.mock('../src/benchmark/observation-stores-production.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../src/benchmark/observation-stores-production.js')>();
  return { ...actual, startObservationStores: vi.fn(actual.startObservationStores) };
});

afterEach(() => {
  removeTempDirs();
  vi.clearAllMocks();
});

const id = () => `sha256:${randomBytes(32).toString('hex')}`;
const IMAGES = {
  gateway: id(),
  sandbox: id(),
  retrieval: id(),
  helper: id(),
  postgres: id(),
  redis: id(),
};
const KEYS = Object.keys(IMAGES) as Array<keyof typeof IMAGES>;
const LIMITS: ObservationLimits = {
  timeoutMs: 600_000,
  maxRawBytes: 1 << 20,
  caps: { memoryMb: 512, cpus: 2, pidsLimit: 128 },
  tmpfsBytes: 64 << 20,
  helperCount: 2,
};
const ENV = { PATH: '/usr/bin:/bin', HAIVE_INSTALL_ID: 'live_a' } as NodeJS.ProcessEnv;

interface FakeCollect {
  fn: NonNullable<ProductionPortDeps['collect']>;
  calls: string[][];
}
/** Docker answered through the one process seam: `context show`, and `image inspect` per image. */
function fakeCollect(
  over: {
    context?: string;
    inspect?: (image: string) => { exitCode: number | null; stdout: string; timedOut?: boolean };
  } = {},
): FakeCollect {
  const calls: string[][] = [];
  const fn = (async (_cmd: string, args: string[]) => {
    calls.push(args);
    if (args[0] === 'context')
      return { exitCode: 0, stdout: over.context ?? 'default\n', stderr: '', timedOut: false };
    if (args[0] === 'image' && args[1] === 'inspect') {
      const image = args[4]!;
      const r = over.inspect?.(image) ?? { exitCode: 0, stdout: `${image}\n` };
      return { stderr: '', timedOut: false, ...r };
    }
    return { exitCode: 0, stdout: '', stderr: '', timedOut: false };
  }) as unknown as FakeCollect['fn'];
  return { fn, calls };
}

function input(over: Partial<ProductionPortInput> = {}): ProductionPortInput {
  return {
    childRuntime: {
      process: { node: process.versions.node, platform: process.platform, arch: process.arch },
      inventory: {
        executionMode: 'source',
        worker: 'a'.repeat(64),
        libraries: 'b'.repeat(64),
        module: 'c'.repeat(64),
      },
    },
    artifacts: {
      root: tempDir('prod-port-root-'),
      packLocation: () => ({ anchor: '/', rel: 'x' }),
    },
    store: { getPack: async () => null },
    registryDir: tempDir('prod-port-registry-'),
    transport: 'claude-code',
    images: { ...IMAGES },
    limits: LIMITS,
    contestant: async () => ({}) as never,
    pricing: { chosen: async () => null },
    env: ENV,
    ...over,
  };
}

const factoryDeps = (c: FakeCollect, extra: ProductionPortDeps = {}): ProductionPortDeps => ({
  collect: c.fn,
  ...extra,
});

async function refusal(
  inp: ProductionPortInput,
  deps: ProductionPortDeps,
): Promise<ProductionPortRefusal> {
  const err = await buildProductionOptions(inp, deps).then(
    () => undefined,
    (e: unknown) => e,
  );
  expect(err).toBeInstanceOf(ProductionPortRefusal);
  return err as ProductionPortRefusal;
}

describe('A1 refusals before any docker call', () => {
  const rows: Array<{ label: string; over: () => Partial<ProductionPortInput>; code: string }> = [
    {
      label: 'a relative artifact root',
      over: () => ({ artifacts: { root: 'relative/root', packLocation: () => null as never } }),
      code: 'artifact_root_invalid',
    },
    {
      label: 'the filesystem root as artifact root',
      over: () => ({ artifacts: { root: '/', packLocation: () => null as never } }),
      code: 'artifact_root_invalid',
    },
    {
      label: 'a relative registry dir',
      over: () => ({ registryDir: 'registry' }),
      code: 'registry_dir_invalid',
    },
    {
      label: 'a relative verification dir',
      over: () => ({ verification: { vendorDir: 'vendor' } }),
      code: 'verification_dir_invalid',
    },
    { label: 'unknown transport', over: () => ({ transport: 'nope' }), code: 'transport_unknown' },
    {
      label: 'invalid limits',
      over: () => ({ limits: { ...LIMITS, timeoutMs: 0 } }),
      code: 'limits_invalid',
    },
    {
      label: 'a malformed HAIVE_INSTALL_ID',
      over: () => ({ env: { ...ENV, HAIVE_INSTALL_ID: 'Bad-Id' } }),
      code: 'install_id_invalid',
    },
  ];
  it.each(rows)('$label is $code with zero docker calls', async ({ over, code }) => {
    const c = fakeCollect();
    const err = await refusal(input(over()), factoryDeps(c));
    expect(err.code).toBe(code);
    expect(err.message).toBe(code);
    expect(c.calls).toEqual([]);
  });

  it('does not echo a malformed install id, and an unset one still builds', async () => {
    const err = await refusal(
      input({ env: { ...ENV, HAIVE_INSTALL_ID: 'Bad-Id' } }),
      factoryDeps(fakeCollect()),
    );
    expect(err.message).not.toContain('Bad-Id');
    const { HAIVE_INSTALL_ID: _unset, ...bare } = ENV;
    const port = await createProductionObservationPort(
      input({ env: bare as NodeJS.ProcessEnv }),
      factoryDeps(fakeCollect()),
    );
    expect(typeof port.prove).toBe('function');
  });

  const bad: Array<[string, (v: string) => string | undefined]> = [
    ['a tag instead of an id', () => 'registry.test/img:latest'],
    // The first digest character becomes an uppercase hex letter: the id is otherwise well formed (64 digits).
    ['uppercase hex', (v) => `sha256:A${v.slice('sha256:'.length + 1)}`],
    ['a short id', (v) => v.slice(0, 40)],
    ['a missing key', () => undefined],
  ];
  for (const key of KEYS) {
    it.each(bad)(`${key}: %s is image_id_invalid`, async (_label, make) => {
      const c = fakeCollect();
      const images = { ...IMAGES } as Record<string, string | undefined>;
      images[key] = make(images[key] as string);
      const err = await refusal(input({ images: images as never }), factoryDeps(c));
      expect([err.code, err.detail]).toEqual(['image_id_invalid', key]);
      expect(c.calls).toEqual([]);
    });
  }
});

describe('A2 docker selection', () => {
  it.each(['DOCKER_HOST', 'DOCKER_CONTEXT', 'DOCKER_CONFIG'])(
    '%s is docker_unavailable with the resource refusal code and no spawn',
    async (name) => {
      const c = fakeCollect();
      const err = await refusal(input({ env: { ...ENV, [name]: 'somewhere' } }), factoryDeps(c));
      expect([err.code, err.detail]).toEqual(['docker_unavailable', 'docker_context_named']);
      expect(c.calls).toEqual([]);
    },
  );

  it('a context that is not default is docker_unavailable', async () => {
    const c = fakeCollect({ context: 'desktop-linux\n' });
    const err = await refusal(input(), factoryDeps(c));
    expect(err.code).toBe('docker_unavailable');
    expect(c.calls.every((a) => a[0] === 'context')).toBe(true);
  });
});

describe('A3 image presence', () => {
  it.each(KEYS)('an inspect that exits 1 for %s is image_missing with the key', async (key) => {
    const c = fakeCollect({
      inspect: (image) =>
        image === IMAGES[key] ? { exitCode: 1, stdout: '' } : { exitCode: 0, stdout: `${image}\n` },
    });
    const err = await refusal(input(), factoryDeps(c));
    expect([err.code, err.detail]).toEqual(['image_missing', key]);
    expect(vi.mocked(CredentialBroker)).not.toHaveBeenCalled();
  });

  it.each(KEYS)('%s answering a different id is image_missing', async (key) => {
    const c = fakeCollect({
      inspect: (image) => ({
        exitCode: 0,
        stdout: image === IMAGES[key] ? `${id()}\n` : `${image}\n`,
      }),
    });
    const err = await refusal(input(), factoryDeps(c));
    expect([err.code, err.detail]).toEqual(['image_missing', key]);
  });

  it('a timed out inspect is image_missing', async () => {
    const c = fakeCollect({
      inspect: (image) => ({ exitCode: 0, stdout: `${image}\n`, timedOut: true }),
    });
    expect((await refusal(input(), factoryDeps(c))).code).toBe('image_missing');
  });

  it('the broker and pricing are not touched when an image is missing', async () => {
    const c = fakeCollect({ inspect: () => ({ exitCode: 1, stdout: '' }) });
    const chosen = vi.fn(async () => null);
    await refusal(input({ pricing: { chosen } }), { collect: c.fn });
    expect(vi.mocked(CredentialBroker)).not.toHaveBeenCalled();
    expect(chosen).not.toHaveBeenCalled();
  });
});

describe('A4 every seam is production', () => {
  it('assembles the options out of production implementations', async () => {
    const c = fakeCollect();
    const inp = input();
    writeFileSync(
      path.join(inp.registryDir, 'registry.json'),
      JSON.stringify({ version: 1, entries: {} }),
      { mode: 0o600 },
    );
    const opts = await buildProductionOptions(inp, factoryDeps(c));
    expect(opts.broker).toBeInstanceOf(CredentialBroker);
    await expect(opts.broker.check('cred_abcdefgh')).rejects.toMatchObject({
      code: 'ref_unknown',
    } satisfies Partial<BrokerRefusal>);
    expect(vi.mocked(CredentialBroker).mock.calls[0]![0]).toMatchObject({
      registryDir: inp.registryDir,
      liveInstallId: 'live_a',
      helperImageId: IMAGES.helper,
    });
    const before = c.calls.length;
    await opts.docker(['version']);
    expect(c.calls.length).toBe(before + 1);
    expect(c.calls.at(-1)).toEqual(['version']);
    expect(opts.gatewayImageId).toBe(IMAGES.gateway);
    expect(opts.sandboxImage).toBe(IMAGES.sandbox);
    expect(opts.retrievalImageId).toBe(IMAGES.retrieval);
    expect(opts.probeImageId).toBe(IMAGES.sandbox);
    expect(opts.probeImageId).not.toBe(IMAGES.gateway);
    expect('probe' in opts).toBe(false);
    expect(opts.artifactRoot).toBe(inp.artifacts.root);
    expect(opts.liveInstallId).toBe('live_a');
    expect(opts.transport).toBe('claude-code');
    expect(opts.limits).toBe(inp.limits);
    expect(opts.restoreBase).toBeUndefined();
    for (const f of [opts.startStores, opts.runChild, opts.prepare, opts.finish, opts.priceLookup])
      expect(typeof f).toBe('function');
    expect(opts).not.toHaveProperty('priceGate');
    expect(opts).not.toHaveProperty('priceRows');
  });

  it('the factories are called with the production inputs', async () => {
    const c = fakeCollect();
    const inp = input();
    const opts = await buildProductionOptions(inp, factoryDeps(c));
    expect(vi.mocked(createChildRunner)).toHaveBeenCalledTimes(1);
    expect(vi.mocked(createChildRunner).mock.calls[0]![0]).toEqual({
      liveInstallId: installId(ENV),
      expectedRuntime: inp.childRuntime,
    });
    const contestantArgs = vi.mocked(createContestant).mock.calls[0]![0];
    expect(typeof contestantArgs.loadPack).toBe('function');
    expect(contestantArgs.contestant).toBe(inp.contestant);
    expect(opts.loadPack).toBe(contestantArgs.loadPack);

    const start = { docker: opts.docker, marker: randomUUID() } as never;
    vi.mocked(startObservationStores).mockImplementationOnce((async () => ({})) as never);
    await opts.startStores!(start);
    const got = vi.mocked(startObservationStores).mock.calls[0]![0];
    expect(got).toMatchObject({ marker: (start as { marker: string }).marker });
    expect(got.images).toEqual({ postgres: IMAGES.postgres, redis: IMAGES.redis });
  });

  it('a verification dir reaches createContestant with the port docker; absent adds no key', async () => {
    const vendorDir = tempDir('prod-port-vendor-');
    const opts = await buildProductionOptions(
      input({ verification: { vendorDir } }),
      factoryDeps(fakeCollect()),
    );
    const given = vi.mocked(createContestant).mock.calls[0]![0];
    expect(given.verification).toEqual({ vendorDir, docker: opts.docker });

    vi.mocked(createContestant).mockClear();
    await buildProductionOptions(input(), factoryDeps(fakeCollect()));
    expect('verification' in vi.mocked(createContestant).mock.calls[0]![0]).toBe(false);
  });

  it('pins the closed refusal codes', () => {
    expect([...PRODUCTION_PORT_REFUSAL_CODES]).toEqual([
      'artifact_root_invalid',
      'registry_dir_invalid',
      'verification_dir_invalid',
      'image_id_invalid',
      'image_missing',
      'transport_unknown',
      'limits_invalid',
      'install_id_invalid',
      'docker_unavailable',
      'prices_unavailable',
    ]);
  });

  it('deps.options are merged over the assembled options', async () => {
    const c = fakeCollect();
    const timeouts = { proveMs: 5 };
    const opts = await buildProductionOptions(
      input(),
      factoryDeps(c, { options: { timeouts, readLimits: { outcomeOverheadBytes: 7 } } }),
    );
    expect(opts.timeouts).toBe(timeouts);
    expect(opts.readLimits).toEqual({ outcomeOverheadBytes: 7 });
  });

  it('createProductionObservationPort returns a port', async () => {
    const c = fakeCollect();
    const port = await createProductionObservationPort(input(), factoryDeps(c));
    expect(typeof port.preflight).toBe('function');
    expect(typeof port.prove).toBe('function');
  });
});

describe('A5 prices', () => {
  it('uses only the runtime pricing handle, without fallback rows or a fabricated gate', async () => {
    const chosen = vi.fn(async () => ({ id: 'approved-row' }) as LivePriceRow);
    const opts = await buildProductionOptions(
      input({ pricing: { chosen } }),
      factoryDeps(fakeCollect()),
    );
    expect(opts).not.toHaveProperty('priceRows');
    expect(opts).not.toHaveProperty('priceGate');
    expect(await opts.priceLookup!('claude-code', 'model-x')).toEqual({ id: 'approved-row' });
    expect(chosen).toHaveBeenCalledWith('claude-code', 'model-x');
  });
});

describe('A6 the port builds the docker probe runner', () => {
  const GATEWAY = IMAGES.gateway;
  const SANDBOX = IMAGES.sandbox;
  const PROFILE = egressProfile('claude-code');
  const HOST = PROFILE.domains.find((d) => !d.startsWith('*'))!;
  const GOOD_LOG =
    [
      `1700000000.100 172.30.1.5 CONNECT ${HOST}:443 200 TCP_TUNNEL`,
      '1700000000.200 172.30.1.5 CONNECT example.com:443 403 TCP_TUNNEL',
    ].join('\n') + '\n';
  const outcomeOf = (c: { id: string; kind: string }): string =>
    c.id.startsWith('pos-')
      ? { tcp: 'open', dns: 'resolved', connect: 'http-200', get: 'http-200' }[c.kind]!
      : { tcp: 'closed', dns: 'unresolved', connect: 'http-403', get: 'http-403' }[c.kind]!;

  function world(extra: Record<string, unknown>) {
    const fake = new FakeEgressDocker();
    fake.addImage(GATEWAY);
    fake.addImage(SANDBOX);
    fake.logsOf = () => ({ stdout: GOOD_LOG });
    const probed: FakeContainer[] = [];
    fake.attach = (c: FakeContainer) => {
      probed.push(c);
      const env = c.flags.env.find((e) => e.startsWith('HAIVE_PROBE_CHECKS='))!.slice(19);
      const checks = env.split('\n').map((l) => {
        const [cid, kind] = l.split(' ');
        return { id: cid!, kind: kind! };
      });
      return { stdout: checks.map((k) => `${k.id}\t${outcomeOf(k)}`).join('\n') + '\n' };
    };
    const cohort = makeCohort(makePack()) as Record<string, any>;
    cohort.images.agent = SANDBOX;
    cohort.transport.egressHash = allowlistIdentity(PROFILE, GATEWAY).hash;
    cohort.implementation.limitsHash = limitsIdentity(LIMITS).hash;
    const run = { id: randomUUID(), snapshot: { unitId: 'triage-a' } } as unknown as RunRow;
    const req: ObservationRequest = {
      experiment: { id: randomUUID(), cohort } as unknown as ExperimentRow,
      run,
      snapshot: run.snapshot,
      accountRef: 'cred_abcdefgh',
      wallMs: 1000,
    };
    const lease = {
      credentialRef: 'cred_abcdefgh',
      leaseId: 'lease-1',
      ownedVolumes: [],
      mounts: [],
      delivery: () => ({ env: {}, privateEnvNames: [] }),
      sealValues: () => [],
      toJSON: () => ({ leaseId: 'lease-1' }),
    } as unknown as Lease;
    const opts = {
      artifactRoot: tempDir('prod-port-a6-'),
      liveInstallId: 'live_a',
      transport: 'claude-code',
      docker: fake.port,
      broker: { check: async () => undefined, acquire: async () => lease, finish: async () => {} },
      gatewayImageId: GATEWAY,
      sandboxImage: SANDBOX,
      limits: LIMITS,
      callLimits: { sleep: async () => undefined },
      loadPack: async () => ({}) as Pack,
      prepare: async () => ({
        spec: { env: {} },
        prompts: { source: Buffer.from('s'), final: Buffer.from('f') },
        delivery: null,
        effortDecision: null,
        provider: { name: null, authMode: 'api_key', cacheTtl: '5m', modelKey: null },
      }),
      restoreBase: async (_p: unknown, _u: unknown, parent: string) => {
        mkdirSync(path.join(parent, 'repo'));
        return { anchor: parent, directory: 'repo', release: async () => {} };
      },
      ...extra,
    };
    return { fake, probed, req, opts: opts as unknown as ObservationPortOptions };
  }

  it('probeImageId without probe runs the probe container from the sandbox image', async () => {
    const w = world({ probeImageId: SANDBOX });
    const port = createObservationPort(w.opts);
    const out = await port.prove!(w.req, {});
    expect(out.ok).toBe(true);
    expect(w.probed).toHaveLength(1);
    expect(w.probed[0]!.flags.image).toBe(SANDBOX);
    if (out.ok) await out.proof.release();
    expect(w.fake.isEmpty()).toBe(true);
  });

  it.each([false, true])(
    'production execute records runtime pricing (served key differs = %s)',
    async (differs) => {
      const w = world({});
      for (const id of Object.values(IMAGES)) w.fake.addImage(id);
      const pack = makePack();
      const root = tempDir('production-price-evidence-');
      await publishPack(pack, { parent: root, name: 'pack' }, { private: true });
      const row: LivePriceRow = {
        id: 'approved-contestant',
        modelKey: 'judge-served-a',
        provider: 'claude-code',
        source: 'manual',
        effectiveFrom: new Date(0),
        rates: {
          inputRate: 0.00001,
          outputRate: 0.00002,
          cacheReadRate: 0.00001,
          cacheWriteRate: 0.00001,
          cacheWrite1hRate: 0.00001,
        },
      };
      const chosen = vi.fn(async (_provider: string, key: string) =>
        key === row.modelKey ? row : null,
      );
      const close = vi.fn(async () => {});
      const opts = await buildProductionOptions(
        input({
          artifacts: { root, packLocation: () => ({ anchor: root, rel: 'pack' }) },
          store: {
            getPack: async () =>
              ({ manifest: pack.manifest, artifactRef: 'synthetic-pack' }) as never,
          },
          pricing: { chosen },
        }),
        {
          docker: (args, opts) =>
            w.fake.port(
              args[0] === 'image' && args[2] === '--format'
                ? [args[0], args[1]!, args[4]!, args[2], args[3]!]
                : args,
              opts,
            ),
          broker: w.opts.broker,
          createContestant: () => ({
            prepare: async (...args) => ({
              ...(await w.opts.prepare(...args)),
              provider: {
                name: 'claude-code',
                authMode: 'api_key',
                cacheTtl: '5m',
                modelKey: 'judge-served-a',
              },
            }),
            finish: async () => ({}),
          }),
          startObservationStores: async () => ({ close, child: {} }) as never,
          createChildRunner: () => async (frame, ctx) => {
            ctx.onRunFrameSent();
            if (!differs) return executedFrame(ctx.scopeDir, frame.names);
            const { childOutput } = await import('./support/benchmark-judge-port-support.js');
            const outcome = JSON.parse(childOutput('synthetic').doc);
            outcome.modelIdentity.served = 'rerouted-model';
            return executedFrame(ctx.scopeDir, frame.names, { doc: JSON.stringify(outcome) });
          },
          options: { restoreBase: w.opts.restoreBase, callLimits: { sleep: async () => {} } },
        },
      );
      const port = createObservationPort(opts);
      const proved = await port.prove!(w.req, {});
      expect(proved.ok).toBe(true);
      if (!proved.ok) throw new Error(proved.code);
      try {
        expect(chosen).not.toHaveBeenCalled();
        const evidence = await port.execute(w.req, { proof: proved.proof });
        expect(chosen).toHaveBeenCalledWith(
          'claude-code',
          differs ? 'rerouted-model' : 'judge-served-a',
        );
        expect(evidence.provider.chosen).toEqual(differs ? null : row);
      } finally {
        await proved.proof.release();
      }
      expect(close).toHaveBeenCalledTimes(1);
      expect(w.fake.isEmpty()).toBe(true);
    },
  );

  it('neither probe nor probeImageId throws probe_unwired', () => {
    const w = world({});
    expect(() => createObservationPort(w.opts)).toThrow('probe_unwired');
  });

  it('a given probe is used and no probe container is run', async () => {
    const probe = vi.fn(async (run: { checks: readonly ProbeCheck[] }) => ({
      stdout: run.checks.map((c) => `${c.id}\t${outcomeOf(c)}`).join('\n') + '\n',
    }));
    const w = world({ probe, probeImageId: SANDBOX });
    const out = await createObservationPort(w.opts).prove!(w.req, {});
    expect(out.ok).toBe(true);
    expect(probe).toHaveBeenCalledTimes(1);
    expect(w.probed).toHaveLength(0);
    if (out.ok) await out.proof.release();
  });
});

describe('A7 only the lazy command runtime composes execution', () => {
  const src = path.resolve(import.meta.dirname, '../src');
  function files(dir: string): string[] {
    return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
      const p = path.join(dir, e.name);
      return e.isDirectory() ? files(p) : p.endsWith('.ts') ? [p] : [];
    });
  }
  function names(file: string): Set<string> {
    const sf = ts.createSourceFile(file, readFileSync(file, 'utf8'), ts.ScriptTarget.ES2024, true);
    const out = new Set<string>();
    const visit = (n: ts.Node) => {
      if (ts.isIdentifier(n)) out.add(n.text);
      ts.forEachChild(n, visit);
    };
    visit(sf);
    return out;
  }

  it('only run-runtime names the factory outside its implementation', () => {
    const self = path.join(src, 'benchmark/production-observation-port.ts');
    const all = files(src);
    expect(all).toContain(self);
    expect(names(self).has('createProductionObservationPort')).toBe(true);
    const hits = all
      .filter((f) => f !== self)
      .filter((f) => {
        const n = names(f);
        return n.has('createProductionObservationPort') || n.has('buildProductionOptions');
      });
    expect(hits).toEqual([path.join(src, 'benchmark/run-runtime.ts')]);
  });

  it('productionBenchDeps exposes lazy run and source-read openers without a port', () => {
    const prod = productionBenchDeps();
    expect(Object.keys(prod).sort()).toEqual([
      'loadReplay',
      'openCalibrationStore',
      'openRunRuntime',
      'openStore',
      'readSecret',
      'recoverResources',
    ]);
    expect('port' in prod).toBe(false);
  });
});

describe('A8 pack loader', () => {
  async function loaderWorld() {
    const root = tempDir('prod-port-packs-');
    const pack = makePack();
    mkdirSync(path.join(root, 'packs'));
    const sha = randomBytes(32).toString('hex');
    await publishPack(pack, { parent: path.join(root, 'packs'), name: sha }, { private: true });
    const ref = `artifact:pack:sha256:${sha}`;
    const exp = { packId: 'p', inputHash: 'i', keyHash: 'k' };
    const req = { experiment: exp } as unknown as ObservationRequest;
    const artifacts = {
      packLocation: (r: string) => {
        if (r !== ref) throw new ArtifactRefusal('invalid_ref');
        return { anchor: root, rel: `packs/${sha}` };
      },
    };
    const row = (over: Record<string, unknown> = {}) => ({
      artifactRef: ref,
      manifest: pack.manifest,
      ...over,
    });
    return { root, pack, ref, req, artifacts, row };
  }
  const load = (
    w: Awaited<ReturnType<typeof loaderWorld>>,
    getPack: (...a: unknown[]) => unknown,
    artifacts: { packLocation(r: string): { anchor: string; rel: string } } = w.artifacts,
  ) => createPackLoader({ store: { getPack } as never, artifacts })(w.req);
  const code = async (p: Promise<unknown>): Promise<PackLoadError> => {
    const err = await p.then(
      () => undefined,
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(PackLoadError);
    return err as PackLoadError;
  };

  it('returns an equal pack and asks the store with the experiment pins', async () => {
    const w = await loaderWorld();
    const getPack = vi.fn(async () => w.row());
    const pack = await load(w, getPack);
    expect(pack.manifest).toEqual(w.pack.manifest);
    expect([...pack.objects.keys()].sort()).toEqual([...w.pack.objects.keys()].sort());
    expect(getPack).toHaveBeenCalledWith('p', 'i', 'k');
  });

  it('a null row is pack_unavailable', async () => {
    const w = await loaderWorld();
    expect((await code(load(w, async () => null))).code).toBe('pack_unavailable');
  });

  it('a missing directory is pack_unavailable and names no path', async () => {
    const w = await loaderWorld();
    const sha = randomBytes(32).toString('hex');
    const ref = `artifact:pack:sha256:${sha}`;
    const err = await code(
      load(w, async () => w.row({ artifactRef: ref }), {
        packLocation: () => ({ anchor: w.root, rel: `packs/${sha}` }),
      }),
    );
    expect([err.code, err.message]).toEqual(['pack_unavailable', 'pack_unavailable']);
    expect(err.message).not.toContain(w.root);
  });

  it('an ArtifactRefusal from packLocation is pack_unavailable', async () => {
    const w = await loaderWorld();
    const err = await code(load(w, async () => w.row({ artifactRef: 'not-a-ref' })));
    expect([err.code, err.message]).toEqual(['pack_unavailable', 'pack_unavailable']);
  });

  it('a stored manifest that differs is pack_mismatch', async () => {
    const w = await loaderWorld();
    const other = makePack((m) => {
      m.inputs.fixtures.pop();
    });
    const err = await code(load(w, async () => w.row({ manifest: other.manifest })));
    expect([err.code, err.message]).toEqual(['pack_mismatch', 'pack_mismatch']);
    expect(err.message).not.toContain(w.root);
  });
});

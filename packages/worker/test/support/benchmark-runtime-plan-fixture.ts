import { cp, mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { canonicalJson, sealManifest, sha256 } from '@haive/module-benchmarks/pack-codec';
import { getObject } from '../../src/benchmark/manifest-inputs.js';
import { calibrationPack } from './benchmark-judge-calibration-fixture.js';
import { CONTESTANT, familyMap, judgeProfile } from './benchmark-judge-evidence-fixture.js';
import { makeInput } from './benchmark-bench-support.js';
import { runtimeOf, vendorWithPlan, verificationPack } from './benchmark-verification-pack.js';

export const image = (n: string) => 'sha256:' + n.repeat(64);

// testing.md "Fixtures are built once": one vendor tree per test file, copied for each fixture.
let template: ReturnType<typeof vendorWithPlan> | undefined;

/** Removes the shared vendor tree; call it from the test file's `afterAll`. */
export async function removeRuntimeTemplate(): Promise<void> {
  const t = template;
  template = undefined;
  if (t) await rm((await t).vendorDir, { recursive: true, force: true });
}

export async function runtimeFixture() {
  template ??= vendorWithPlan();
  const { vendorDir: source, plan } = await template;
  const vendorDir = await mkdtemp(path.join(os.tmpdir(), 'bench-vsrc-vend-'));
  await cp(source, vendorDir, { recursive: true });
  const vendor = { vendorDir, plan };
  const base = calibrationPack();
  const pack = verificationPack(base, { plan: vendor.plan });
  const capturedRuntime = runtimeOf(vendor.plan.image, vendor.plan.vendor.treeSha256);
  capturedRuntime.capture.preparationImageId = image('b');
  capturedRuntime.capture.inspectedImageIds.push(image('b'));
  const runtimeBytes = Buffer.from(canonicalJson(capturedRuntime));
  const runtimeRef = { sha256: sha256(runtimeBytes), bytes: runtimeBytes.length };
  pack.objects.set(runtimeRef.sha256, runtimeBytes);
  pack.manifest = {
    ...pack.manifest,
    inputs: { ...pack.manifest.inputs, runtime: runtimeRef },
  };
  const tests = {
    ...(getObject(pack.objects, pack.manifest.key.tests) as Record<string, unknown>),
    controls: (getObject(base.objects, base.manifest.key.tests) as Record<string, unknown>)
      .controls,
  };
  const bytes = Buffer.from(canonicalJson(tests));
  const ref = { sha256: sha256(bytes), bytes: bytes.length };
  pack.objects.set(ref.sha256, bytes);
  pack.manifest = sealManifest({
    ...pack.manifest,
    generator: { kind: 'model', family: 'openai', model: 'synthetic-author' },
    key: { ...pack.manifest.key, tests: ref },
  });
  const referenced = new Set<string>();
  const visit = (v: unknown): void => {
    if (!v || typeof v !== 'object') return;
    if ('sha256' in v) {
      referenced.add((v as { sha256: string }).sha256);
      return;
    }
    Object.values(v).forEach(visit);
  };
  visit(pack.manifest);
  for (const hash of pack.objects.keys()) if (!referenced.has(hash)) pack.objects.delete(hash);
  const input = makeInput(pack, { requestedModel: CONTESTANT });
  input.cohort.images.agent = image('b');
  const runtime = {
    schemaVersion: 1,
    images: {
      gateway: image('a'),
      sandbox: image('b'),
      retrieval: image('c'),
      helper: image('d'),
      postgres: image('e'),
      redis: image('f'),
    },
    transport: 'claude-code',
    retrieval: false,
    limits: {
      timeoutMs: 1000,
      maxRawBytes: 4096,
      caps: { memoryMb: 256, cpus: 1, pidsLimit: 64 },
      tmpfsBytes: 4096,
      helperCount: 0,
    },
    contestant: {
      provider: {
        id: '00000000-0000-4000-8000-000000000001',
        userId: '00000000-0000-4000-8000-000000000002',
        name: 'claude-code',
        model: CONTESTANT,
        cliVersion: '2.1.0',
        effortLevel: 'high',
        rulesContent: '',
        authMode: 'subscription',
      },
      servedModel: CONTESTANT,
      effortLevel: 'high',
      transportPolicy: {
        model: CONTESTANT,
        effort: 'high',
        nativeWebDenied: true,
        toolsOff: false,
        mcp: 'none',
      },
      cacheTtl: '5m',
      steeringRequested: false,
    },
    judge: {
      profile: judgeProfile(),
      caps: { memoryMb: 256, cpus: 1, pidsLimit: 64 },
      tmpfsBytes: 4096,
    },
    judgingPolicy: {
      schemaVersion: 1,
      familyMap,
      judgeOptions: {},
      corpus: {},
      context: { recipe: 'calibration-neutral-v1' },
    },
    admission: {
      aggregate: { calls: 20, tokens: 20000, usd: 10 },
      judge: { calls: 18, tokens: 2000, usd: 5 },
      contestantEnvelope: { tokens: 5000, usd: 1 },
      calibrationEnvelope: { tokens: 100, usd: 0.1 },
      candidateEnvelope: { tokens: 100, usd: 0.1 },
    },
  };
  return { pack, input, runtime, ...vendor };
}

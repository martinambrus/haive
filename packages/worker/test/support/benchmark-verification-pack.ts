import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { ObjectRef, Pack } from '@haive/module-benchmarks/contracts';
import { GRADER_VERSION } from '@haive/module-benchmarks/graders';
import { canonicalJson, sealManifest, sha256 } from '@haive/module-benchmarks/pack-codec';
import { snapshotTree } from '../../src/benchmark/mutation.js';
import {
  validateVerificationPlan,
  type VerificationPlan,
} from '../../src/benchmark/verify-plan.js';
import { fixture } from './benchmark-fixture.js';
import {
  BOOT,
  BAR,
  FOO,
  GRADING_KEY,
  HIDDEN,
  hex,
  ID_A,
  ID_B,
  ID_H,
} from './benchmark-verify-kit.js';

const hash = sha256('runtime');
const dirs: string[] = [];

export async function verificationTempDir(label: string): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), `bench-vsrc-${label}-`));
  dirs.push(dir);
  return dir;
}

export async function removeVerificationTempDirs(): Promise<void> {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
}

const providerOf = () => ({
  id: randomUUID(),
  userId: randomUUID(),
  name: 'codex',
  model: 'synthetic',
  cliVersion: '1',
  effortLevel: null,
  rulesContent: '',
  authMode: 'subscription',
});

/** A runtime object `decodeCaptureRuntime` accepts, whose image (and verification image proof) is `image`. */
export function runtimeOf(image: string, vendorSha256 = hash) {
  return {
    image,
    php: '8.3.0',
    composerLockSha256: hash,
    vendorSha256,
    composerPharSha256: hash,
    packages: [],
    vendorBytesTracked: false,
    installPolicy: { networkDuringSamples: false, plugins: false, scripts: false },
    capture: {
      preparationImageId: image,
      verificationImageId: image,
      inspectedImageIds: [image],
      toolchain: null,
      baselineDispatch: {
        provider: providerOf(),
        effortLevel: null,
        steeringRequested: false,
        codexAppServer: null,
      },
      toolPolicy: { browser: false, ddev: false, integrations: [], customMcp: [], lsp: false },
    },
  };
}

/** A synthetic vendor tree (a file of random text) and a valid plan pinned to it. */
export async function vendorWithPlan(
  patch: Record<string, unknown> = {},
): Promise<{ vendorDir: string; plan: VerificationPlan }> {
  const vendorDir = await verificationTempDir('vend');
  await mkdir(path.join(vendorDir, 'phpunit'), { recursive: true });
  await writeFile(path.join(vendorDir, 'autoload.php'), `<?php // ${hex(8)}\n`);
  const tree = await snapshotTree(vendorDir);
  const plan = validateVerificationPlan({
    schemaVersion: 1,
    image: `sha256:${hex(32)}`,
    restore: { 'tests/FooTest.php': FOO, 'tests/BarTest.php': BAR, 'tests/bootstrap.php': BOOT },
    protectedDirs: ['tests'],
    hidden: { 'hidden/BarTest.php': HIDDEN },
    vendor: { path: 'vendor', treeSha256: tree.hash },
    runner: 'vendor/phpunit/phpunit/phpunit',
    lint: [],
    suites: [
      { id: 'public', mount: 'candidate', target: 'tests', expect: [ID_A, ID_B] },
      { id: 'hidden', mount: 'grading', target: 'hidden', expect: [ID_H] },
    ],
    commands: [],
    forbidden: {},
    ...patch,
  });
  return { vendorDir, plan };
}

export interface VerificationPackOptions {
  plan: unknown;
  reference?: unknown;
  /** `drop` leaves no `verification` key; otherwise a value replaces the whole section. */
  section?: 'drop' | { replace: unknown };
  /** Replaces `key.tests.hidden`; `'absent'` removes the key. Default: the plan's own hidden. */
  hidden?: 'absent' | { replace: unknown };
  /** Flip one byte of the first hidden text. */
  flipHiddenByte?: boolean;
  /** Replaces the whole `key.tests` object with these bytes (stored as given, past the canonical encoder's bounds). */
  rawTests?: Buffer;
  /** The runtime image; default the plan's image. */
  runtimeImage?: string;
}

const ref = (objects: Map<string, Buffer>, value: unknown): ObjectRef => {
  const data = Buffer.isBuffer(value) ? value : Buffer.from(canonicalJson(value));
  const digest = sha256(data);
  objects.set(digest, data);
  return { sha256: digest, bytes: data.length } as ObjectRef;
};

/** `base` extended with `key.tests` and `inputs.runtime` objects; the manifest is not resealed (its hashes are not read). */
export function verificationPack(base: Pack, opts: VerificationPackOptions): Pack {
  const objects = new Map(base.objects);
  const plan = opts.plan as {
    image: string;
    hidden: Record<string, string>;
    vendor?: { treeSha256: string };
  };
  let hidden: unknown = { ...plan.hidden };
  if (opts.flipHiddenByte) {
    const [first] = Object.keys(plan.hidden);
    hidden = { ...plan.hidden, [first!]: `${plan.hidden[first!]}x` };
  }
  const tests: Record<string, unknown> = { public: { 'tests/FooTest.php': FOO } };
  if (opts.hidden !== 'absent')
    tests.hidden = opts.hidden === undefined ? hidden : opts.hidden.replace;
  if (opts.section !== 'drop')
    tests.verification =
      opts.section === undefined
        ? { plan: opts.plan, reference: opts.reference ?? null }
        : opts.section.replace;
  const manifest = base.manifest as unknown as {
    inputs: Record<string, unknown>;
    key: Record<string, unknown>;
  };
  return {
    manifest: {
      ...base.manifest,
      inputs: {
        ...manifest.inputs,
        runtime: ref(objects, runtimeOf(opts.runtimeImage ?? plan.image, plan.vendor?.treeSha256)),
      },
      key: { ...manifest.key, tests: ref(objects, opts.rawTests ?? tests) },
    } as unknown as Pack['manifest'],
    objects,
  };
}

/** `pack` sealed with a grading key `readGradingKey` accepts, one implementation unit per fixture.
 *  Every other object stays reachable as a source file entry, so nothing is left unreferenced. */
export function withGradingKey(pack: Pack, lintExtensions: string[] = ['.php']): Pack {
  const base = fixture();
  const objects = new Map([...base.objects, ...pack.objects]);
  const inputs = pack.manifest.inputs;
  const units = inputs.fixtures.map((f) => f.unitId);
  const control = { answer: null, result: null, expectedCovered: [], expectedScore: 0 };
  const coverage = {
    ideal: control,
    empty: control,
    hardTrapMiss: { ...control, omitted: ['c-tests', 'c-files'] },
    weights: { 'c-tests': 40 },
    judgeEvidence: { 'c-tests': [{ field: '$.f', text: 't' }] },
  };
  const unit = { ...GRADING_KEY.units['impl-a']!, lintExtensions };
  const tests = JSON.parse(objects.get(pack.manifest.key.tests.sha256)!.toString('utf8')) as object;
  const key = {
    ...base.manifest.key,
    tests: ref(objects, {
      ...tests,
      controls: { coverage: Object.fromEntries(units.map((id) => [id, coverage])) },
    }),
    rubric: ref(objects, {
      grading: {
        version: GRADER_VERSION,
        allowedExtras: 'weight 0; no credit and no penalty',
        evidenceRule:
          'Structural evidence is deterministic; factual meaning requires explicit judge verdicts',
        units: Object.fromEntries(units.map((id) => [id, unit])),
      },
    }),
    correctionLog: ref(objects, []),
  };
  const body = {
    ...base.manifest,
    packId: pack.manifest.packId,
    inputs: { ...base.manifest.inputs, fixtures: inputs.fixtures, runtime: inputs.runtime },
    key,
  };
  const used = new Set<string>();
  const visit = (value: unknown): void => {
    if (!value || typeof value !== 'object') return;
    if ('sha256' in value) used.add((value as ObjectRef).sha256);
    else Object.values(value).forEach(visit);
  };
  visit(body);
  const extra = [...objects]
    .filter(([digest]) => !used.has(digest))
    .map(([digest, data]) => ({
      sha256: digest,
      bytes: data.length,
      path: `extra/${digest}`,
      mode: '100644' as const,
    }));
  const manifest = sealManifest({
    ...body,
    inputs: { ...body.inputs, files: [...body.inputs.files, ...extra] },
  });
  return { manifest, objects };
}

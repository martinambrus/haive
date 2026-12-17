import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { canonicalJson } from '@haive/module-benchmarks/pack-codec';
import {
  attestProducer,
  attestedEnvironment,
  buildCaptureRuntime,
  loadRuntimeEvidence,
  verifyRuntimeEvidence,
  type ImageInspector,
  type RuntimeEvidence,
} from '../src/benchmark/runtime-evidence.js';
import { decodeCaptureRuntime } from '../src/benchmark/payloads.js';

const PREP = `sha256:${'a'.repeat(64)}`;
const VERIFY = `sha256:${'b'.repeat(64)}`;
const COMMIT = `commit:${'c'.repeat(40)}`;
const evidence = (over: Record<string, unknown> = {}) => ({
  version: 's4b-runtime-evidence-v1',
  preparationImageId: PREP,
  verificationImageId: VERIFY,
  toolchain: { imageId: PREP, php: 'absent' },
  ...over,
});
const sha = (c: string) => c.repeat(64);
const pins = () => ({
  image: VERIFY,
  php: '8.3.1',
  composerLockSha256: sha('1'),
  composerPharSha256: sha('2'),
  vendorSha256: sha('3'),
  vendorBytesTracked: false,
  installPolicy: { networkDuringSamples: false, plugins: false, scripts: false },
  packages: [
    {
      package: 'a/b',
      version: '1.0.0',
      distReference: null,
      sourceReference: null,
      contentSha256: sha('4'),
    },
  ],
});
const dispatch = {
  provider: {
    id: '00000000-0000-4000-8000-000000000001',
    userId: '00000000-0000-4000-8000-000000000002',
    name: 'codex' as const,
    model: null,
    cliVersion: '1.0.0',
    effortLevel: null,
    rulesContent: '',
    authMode: 'subscription' as const,
  },
  effortLevel: null,
  steeringRequested: false,
  codexAppServer: null,
};
const toolPolicy = {
  browser: false as const,
  ddev: false as const,
  integrations: [] as [],
  customMcp: [] as [],
  lsp: false as const,
};
const okInspect = (): ImageInspector => vi.fn(async (id) => ({ exists: true, imageId: id }));

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), 'runtime-evidence-'));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});
const load = async (body: string) => {
  await writeFile(path.join(dir, 'e.json'), body, { mode: 0o644 });
  return loadRuntimeEvidence(dir, 'e.json');
};

describe('corrupt runtime proof', () => {
  it('loads a valid file', async () => {
    await expect(load(JSON.stringify(evidence()))).resolves.toEqual(evidence());
  });
  it.each([
    ['malformed JSON', '{"version":', /./],
    ['unknown member', JSON.stringify({ ...evidence(), extra: 1 }), /./],
    ['wrong version', JSON.stringify(evidence({ version: 'v2' })), /version/i],
    ['a tag', JSON.stringify(evidence({ preparationImageId: 'php:8.3' })), /image ID/i],
    [
      'a repository digest',
      JSON.stringify(evidence({ verificationImageId: `repo@sha256:${'a'.repeat(64)}` })),
      /image ID/i,
    ],
    [
      'an invented hash without the prefix',
      JSON.stringify(evidence({ verificationImageId: 'a'.repeat(64) })),
      /image ID/i,
    ],
    [
      'uppercase hex',
      JSON.stringify(evidence({ verificationImageId: `sha256:${'A'.repeat(64)}` })),
      /image ID/i,
    ],
    [
      'a toolchain naming another image',
      JSON.stringify(evidence({ toolchain: { imageId: VERIFY, php: 'absent' } })),
      /preparation image/i,
    ],
  ])('refuses %s', async (_name, body, reason) => {
    await expect(load(body)).rejects.toThrow(reason);
  });
  it('refuses an oversize file', async () => {
    await expect(load(JSON.stringify(evidence({ pad: 'x'.repeat(20000) })))).rejects.toThrow(
      /oversize/i,
    );
  });
});

describe('fresh inspection', () => {
  it('refuses a missing image', async () => {
    const inspect: ImageInspector = async () => ({ exists: false, imageId: null });
    await expect(verifyRuntimeEvidence(evidence() as RuntimeEvidence, inspect)).rejects.toThrow(
      /not present/,
    );
  });
  it('refuses an inspector that answers a different ID', async () => {
    const inspect: ImageInspector = async () => ({
      exists: true,
      imageId: `sha256:${'d'.repeat(64)}`,
    });
    await expect(verifyRuntimeEvidence(evidence() as RuntimeEvidence, inspect)).rejects.toThrow(
      /differs/,
    );
  });
  it('refuses an inspector that throws', async () => {
    const inspect: ImageInspector = async () => {
      throw new Error('daemon down');
    };
    await expect(verifyRuntimeEvidence(evidence() as RuntimeEvidence, inspect)).rejects.toThrow(
      /daemon down/,
    );
  });
  it('refuses evidence that was not schema-checked', async () => {
    await expect(
      verifyRuntimeEvidence(
        evidence({ preparationImageId: 'php:8.3' }) as RuntimeEvidence,
        okInspect(),
      ),
    ).rejects.toThrow(/image ID/i);
  });
  it('inspects one image once when both roles are equal', async () => {
    const inspect = okInspect();
    const same = evidence({ verificationImageId: PREP }) as RuntimeEvidence;
    await expect(verifyRuntimeEvidence(same, inspect)).resolves.toEqual([PREP]);
    expect(inspect).toHaveBeenCalledTimes(1);
  });
  it('inspects two ids and returns them sorted', async () => {
    const inspect = okInspect();
    const swapped = evidence({
      preparationImageId: VERIFY,
      verificationImageId: PREP,
      toolchain: null,
    }) as RuntimeEvidence;
    await expect(verifyRuntimeEvidence(swapped, inspect)).resolves.toEqual([PREP, VERIFY]);
    expect(inspect).toHaveBeenCalledTimes(2);
  });
});

describe('buildCaptureRuntime', () => {
  const ev = evidence() as RuntimeEvidence;
  const build = (existing: unknown, e = ev) =>
    buildCaptureRuntime(existing, e, [PREP, VERIFY], { baselineDispatch: dispatch, toolPolicy });
  it('keeps the pins and sets capture from the evidence', () => {
    const out = build({ ...pins(), extraMember: 1 });
    expect(decodeCaptureRuntime(out)).toEqual(out);
    expect(out.image).toBe(VERIFY);
    expect(out.capture.inspectedImageIds).toEqual([PREP, VERIFY]);
    expect(out).not.toHaveProperty('extraMember');
  });
  it('refuses a pin carrying the TODO marker', () => {
    expect(() => build({ ...pins(), php: 'TODO_S4b' })).toThrow(/Existing runtime pins incomplete/);
    expect(() => build({ ...pins(), packages: [{ x: 'TODO_S4b' }] })).toThrow(
      /Existing runtime pins incomplete/,
    );
  });
  it('drops a non-pin member that carries the marker', () => {
    const out = build({ ...pins(), note: { todo: 'TODO_S4b' } });
    expect(out).not.toHaveProperty('note');
  });
  it('refuses a missing pin and a non-object', () => {
    const { vendorSha256: _v, ...rest } = pins();
    expect(() => build(rest)).toThrow(/Existing runtime pins incomplete/);
    expect(() => build(null)).toThrow(/Existing runtime pins incomplete/);
  });
  it('refuses a moved verification image', () => {
    expect(() => build({ ...pins(), image: PREP })).toThrow(/Verification image/);
  });
  it('is deterministic', () => {
    expect(canonicalJson(build(pins()))).toBe(canonicalJson(build(pins())));
  });
});

describe('attestProducer', () => {
  const fake = { version: 'v26.0.0', platform: 'linux', arch: 'x64' } as const;
  const stamp = (s: string) => async () => s;
  it('takes every value from the running process', async () => {
    const out = await attestProducer(COMMIT, { computeStamp: stamp(COMMIT), process: fake });
    expect(out).toEqual({
      nodeVersion: 'v26.0.0',
      platform: 'linux',
      architecture: 'x64',
      build: COMMIT,
    });
  });
  it('has no caller-supplied node, platform or build slot', () => {
    expect(attestProducer.length).toBe(1);
  });
  it('refuses another platform or architecture', async () => {
    await expect(
      attestProducer(COMMIT, {
        computeStamp: stamp(COMMIT),
        process: { ...fake, platform: 'darwin' },
      }),
    ).rejects.toThrow(/platform/);
    await expect(
      attestProducer(COMMIT, { computeStamp: stamp(COMMIT), process: { ...fake, arch: 'ia32' } }),
    ).rejects.toThrow(/architecture/);
  });
  it.each([
    ['dirty tree stamp', `tree:${'c'.repeat(40)}`],
    ['unknown', 'unknown'],
    ['release stamp', 'release:1.2.3'],
  ])('refuses an expected build that is a %s', async (_n, expected) => {
    await expect(
      attestProducer(expected, { computeStamp: stamp(expected), process: fake }),
    ).rejects.toThrow(/clean commit/);
  });
  it('refuses when the computed stamp differs', async () => {
    await expect(
      attestProducer(COMMIT, { computeStamp: stamp(`tree:${'c'.repeat(40)}`), process: fake }),
    ).rejects.toThrow(/differs/);
    await expect(
      attestProducer(COMMIT, { computeStamp: stamp(`commit:${'d'.repeat(40)}`), process: fake }),
    ).rejects.toThrow(/differs/);
  });
  it('builds the environment with the preparation image', async () => {
    const a = await attestProducer(COMMIT, { computeStamp: stamp(COMMIT), process: fake });
    expect(attestedEnvironment(a, PREP, null)).toEqual({
      ...a,
      cliVersion: null,
      imageIdentity: PREP,
    });
    expect(() => attestedEnvironment(a, 'php:8.3', null)).toThrow();
  });
});

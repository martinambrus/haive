import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { canonicalJson, sha256 } from '@haive/module-benchmarks/pack-codec';
import { materializeVerification } from '../src/benchmark/protected-materialize.js';
import { getObject, putObject } from '../src/benchmark/manifest-inputs.js';
import { AUTHORING_REFUSAL_CODES } from '../src/benchmark/authoring-shared.js';
import { VERIFIER_BUILD } from '../src/benchmark/verifier-member.js';
import {
  loadVerificationSource,
  verifierHashOf,
  VerificationSourceRefusal,
  VERIFICATION_REFUSAL_CODES,
} from '../src/benchmark/verification-source.js';
import { makePack, removeTempDirs } from './support/benchmark-bench-support.js';
import { cleanupAll, BASE_CANDIDATE } from './support/benchmark-verify-kit.js';
import {
  removeVerificationTempDirs,
  vendorWithPlan,
  verificationPack,
  verificationTempDir,
} from './support/benchmark-verification-pack.js';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';

afterEach(removeVerificationTempDirs);
afterAll(async () => {
  removeTempDirs();
  await cleanupAll();
});

const codeOf = (work: () => unknown): string => {
  try {
    work();
  } catch (e) {
    expect(e).toBeInstanceOf(VerificationSourceRefusal);
    return (e as Error).message;
  }
  throw new Error('expected a refusal');
};

describe('loadVerificationSource', () => {
  it.each([
    'tests/FooTest.php',
    'TESTS/footest.php/child',
    'hidden/BarTest.php',
    'hidden',
    'HIDDEN/bartest.php/child',
    'tests/extra.php',
    'TeStS',
    'vendor',
    'VeNdOr/autoload.php',
  ])('T871-B3: refuses an overlay the materializer drops: %s', async (rel) => {
    const { plan } = await vendorWithPlan();
    const pack = verificationPack(makePack(), {
      plan,
      reference: { overlay: { [rel]: 'synthetic' } },
    });
    expect(() => loadVerificationSource(pack)).toThrowError(
      expect.objectContaining({ code: 'verification_overlay_conflict' }),
    );
  });

  it('T871-B4: refuses a plan vendor hash inconsistent with captured runtime', async () => {
    const { plan } = await vendorWithPlan();
    const pack = verificationPack(makePack(), { plan });
    const runtime = getObject(pack.objects, pack.manifest.inputs.runtime) as Record<
      string,
      unknown
    >;
    pack.manifest.inputs.runtime = putObject(pack.objects, {
      ...runtime,
      vendorSha256: sha256('different-vendor'),
    });
    expect(() => loadVerificationSource(pack)).toThrowError(
      expect.objectContaining({ code: 'verification_runtime_vendor_mismatch' }),
    );
  });

  it.each([
    ['invalid_plan', { schemaVersion: 2 }],
    ['unsafe_path', { runner: 'tests/run.php' }],
    ['path_collision', { restore: { 'a.php': 'a', 'A.php': 'b' } }],
    ['unsafe_name', { commands: [{ id: 'bad name', argv: ['vendor/run.php'] }] }],
    ['unknown_ref', { commands: [{ id: 'cmd', argv: ['missing.php'] }] }],
    ['limit', { lint: Array.from({ length: 65 }, (_, i) => `f${i}.php`) }],
  ] as const)('T871-B5: exposes fixed plan detail %s', async (detail, patch) => {
    const { plan } = await vendorWithPlan();
    const pack = verificationPack(makePack(), { plan: { ...plan, ...patch } });
    expect(() => loadVerificationSource(pack)).toThrowError(
      expect.objectContaining({ code: 'verification_invalid', detail }),
    );
  });

  it('T871-B5: distinguishes a non-strict runtime without exposing its contents', async () => {
    const { plan } = await vendorWithPlan();
    const pack = verificationPack(makePack(), { plan });
    pack.manifest.inputs.runtime = putObject(pack.objects, { image: plan.image });
    expect(() => loadVerificationSource(pack)).toThrowError(
      expect.objectContaining({ code: 'verification_invalid', detail: 'runtime_invalid' }),
    );
  });

  it('pins the closed code list', () => {
    expect(AUTHORING_REFUSAL_CODES).toContain('verification_runtime_vendor_mismatch');
    expect([...VERIFICATION_REFUSAL_CODES]).toEqual([
      'verification_missing',
      'verification_invalid',
      'verification_image_mismatch',
      'verification_hidden_mismatch',
      'verification_overlay_conflict',
      'verification_runtime_vendor_mismatch',
    ]);
  });

  it('keeps an overlay file named __proto__ as an own entry', async () => {
    const { plan } = await vendorWithPlan();
    // A JSON-parsed own key, as the pack reader yields it; an object literal would set the prototype instead.
    const overlay = JSON.parse('{"__proto__":"y","src/x.php":"z"}') as Record<string, string>;
    const source = loadVerificationSource(
      verificationPack(makePack(), { plan, reference: { overlay } }),
    );
    const read = source.reference!.overlay;
    expect(Object.keys(read).sort()).toEqual(['__proto__', 'src/x.php']);
    expect(Object.getOwnPropertyDescriptor(read, '__proto__')?.value).toBe('y');
  });

  it('loads a valid section; planSha256 equals a real materialization and the hash formula is pinned', async () => {
    const { vendorDir, plan } = await vendorWithPlan();
    const pack = verificationPack(makePack(), {
      plan,
      reference: { overlay: { 'src/x.php': 'y' } },
    });
    const source = loadVerificationSource(pack);
    expect(source.plan).toEqual(plan);
    expect(source.image).toBe(plan.image);
    expect(source.reference).toEqual({ overlay: { 'src/x.php': 'y' } });

    const candidate = await verificationTempDir('cand');
    for (const [rel, text] of Object.entries(BASE_CANDIDATE)) {
      await mkdir(path.dirname(path.join(candidate, rel)), { recursive: true });
      await writeFile(path.join(candidate, rel), text);
    }
    const mat = await materializeVerification({
      candidateAnchor: candidate,
      vendorAnchor: vendorDir,
      plan,
      scratchParent: await verificationTempDir('scr'),
    } as never);
    expect(source.planSha256).toBe(mat.planSha256);
    await mat.release();
    expect(source.verifierHash).toBe(
      sha256(canonicalJson({ build: VERIFIER_BUILD, planSha256: source.planSha256 })),
    );
    expect(verifierHashOf(source.planSha256)).toBe(source.verifierHash);
  });

  it('accepts a null reference', async () => {
    const { plan } = await vendorWithPlan();
    expect(loadVerificationSource(verificationPack(makePack(), { plan })).reference).toBeNull();
  });

  describe('refusals', () => {
    const planOf = async (patch: Record<string, unknown> = {}) =>
      (await vendorWithPlan(patch)).plan;
    const raw = async (mutate: (p: Record<string, unknown>) => void) => {
      const plan = { ...(await planOf()) } as Record<string, unknown>;
      mutate(plan);
      return plan;
    };
    const overlay = (o: Record<string, string>) => ({ overlay: o });

    it('missing section', async () => {
      const plan = await planOf();
      expect(
        codeOf(() =>
          loadVerificationSource(verificationPack(makePack(), { plan, section: 'drop' })),
        ),
      ).toBe('verification_missing');
    });

    it('a pack with no key.tests objects at all is not loadable as a section', () => {
      expect(codeOf(() => loadVerificationSource(makePack()))).toMatch(/^verification_/);
    });

    it.each([
      [
        'an extra key in the section',
        async () => ({ plan: await planOf(), reference: null, extra: 1 }),
      ],
      ['a missing reference', async () => ({ plan: await planOf() })],
      ['a non-object section', async () => 'nope'],
      [
        'an unknown plan field',
        async () => ({ plan: await raw((p) => (p.surprise = 1)), reference: null }),
      ],
      [
        'a runner outside vendor',
        async () => ({ plan: await raw((p) => (p.runner = 'tests/run.php')), reference: null }),
      ],
      [
        'an overlay path with ..',
        async () => ({ plan: await planOf(), reference: overlay({ '../x': 'a' }) }),
      ],
      [
        'an overlay path under .git',
        async () => ({ plan: await planOf(), reference: overlay({ '.git/x': 'a' }) }),
      ],
      [
        'an overlay path under .GIT',
        async () => ({ plan: await planOf(), reference: overlay({ '.GIT/x': 'a' }) }),
      ],
      [
        'an absolute overlay path',
        async () => ({ plan: await planOf(), reference: overlay({ '/etc/x': 'a' }) }),
      ],
      [
        'a non-string overlay text',
        async () => ({ plan: await planOf(), reference: overlay({ 'a.php': 1 as never }) }),
      ],
      [
        'an overlay that is not a record',
        async () => ({ plan: await planOf(), reference: { overlay: ['a'] } }),
      ],
      [
        'a reference with an extra key',
        async () => ({ plan: await planOf(), reference: { overlay: {}, more: 1 } }),
      ],
    ])('%s is verification_invalid', async (_name, make) => {
      const plan = await planOf();
      const section = await make();
      const pack = verificationPack(makePack(), { plan, section: { replace: section } });
      expect(codeOf(() => loadVerificationSource(pack))).toBe('verification_invalid');
    });

    it('an overlay of about 600 KiB stored as raw tests bytes is verification_invalid', async () => {
      const plan = await planOf();
      const overlayFiles = Object.fromEntries(
        Array.from({ length: 6 }, (_, i) => [`f${i}.php`, 'x'.repeat(100 * 1024)]),
      );
      const tests = {
        hidden: plan.hidden,
        verification: { plan, reference: { overlay: overlayFiles } },
      };
      const pack = verificationPack(makePack(), {
        plan,
        rawTests: Buffer.from(JSON.stringify(tests)),
      });
      expect(codeOf(() => loadVerificationSource(pack))).toBe('verification_invalid');
    });

    it('key.tests.hidden that is not a record of strings is verification_invalid', async () => {
      const plan = await planOf();
      for (const bad of [['a'], { 'hidden/x': 1 }, 'text', null]) {
        const pack = verificationPack(makePack(), { plan, hidden: { replace: bad } });
        expect(codeOf(() => loadVerificationSource(pack))).toBe('verification_invalid');
      }
    });

    it('the runtime image differs from the plan image', async () => {
      const plan = await planOf();
      const pack = verificationPack(makePack(), {
        plan,
        runtimeImage: `sha256:${sha256('other')}`,
      });
      expect(codeOf(() => loadVerificationSource(pack))).toBe('verification_image_mismatch');
    });

    it('one hidden byte differs', async () => {
      const plan = await planOf();
      const pack = verificationPack(makePack(), { plan, flipHiddenByte: true });
      expect(codeOf(() => loadVerificationSource(pack))).toBe('verification_hidden_mismatch');
    });

    it('a hidden key missing or extra', async () => {
      const plan = await planOf();
      const full = { ...plan.hidden };
      for (const hidden of [{}, { ...full, 'hidden/Extra.php': 'x' }]) {
        const pack = verificationPack(makePack(), { plan, hidden: { replace: hidden } });
        expect(codeOf(() => loadVerificationSource(pack))).toBe('verification_hidden_mismatch');
      }
    });

    it('key.tests.hidden absent with a non-empty plan.hidden', async () => {
      const plan = await planOf();
      const pack = verificationPack(makePack(), { plan, hidden: 'absent' });
      expect(codeOf(() => loadVerificationSource(pack))).toBe('verification_hidden_mismatch');
    });

    it('key.tests.hidden absent with an empty plan.hidden loads', async () => {
      const plan = await planOf({
        hidden: {},
        suites: [
          {
            id: 'public',
            mount: 'candidate',
            target: 'tests',
            expect: ['tests/FooTest.php::testA'],
          },
        ],
      });
      const pack = verificationPack(makePack(), { plan, hidden: 'absent' });
      expect(loadVerificationSource(pack).plan.hidden).toEqual({});
    });

    it('an error never carries plan or key text', async () => {
      const plan = await planOf();
      const pack = verificationPack(makePack(), { plan, flipHiddenByte: true });
      expect(codeOf(() => loadVerificationSource(pack))).not.toContain('hidden/');
    });
  });
});

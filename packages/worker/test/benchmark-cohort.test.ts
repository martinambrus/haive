import { describe, expect, it } from 'vitest';
import { randomBytes } from 'node:crypto';
import { canonicalJson, sha256, assertSafeData } from '@haive/module-benchmarks/pack-codec';
import {
  CohortRefusal,
  assertComparable,
  buildCohort,
  cellIdentity,
  cohortSchema,
  compareCohorts,
  isExportable,
  verifyChildRuntime,
  type Cohort,
} from '../src/benchmark/cohort.js';

const h = () => randomBytes(32).toString('hex');
const img = () => `sha256:${h()}`;
const base = (): Cohort => ({
  schemaVersion: 1,
  pack: { packId: 'pack-a', inputHash: h(), keyHash: h() },
  fixture: {
    unitId: 'u1',
    stepId: 's1',
    shape: 'mining',
    agentId: 'ag1',
    seat: 'seat1',
    fixtureHash: h(),
  },
  portable: {
    treeHash: h(),
    stateHash: h(),
    readSetHash: h(),
    sourcePromptHash: h(),
    finalPromptHash: h(),
  },
  producer: {
    build: `commit:${h().slice(0, 40)}`,
    sourceHash: h(),
    dependencyHash: h(),
    libraryHash: h(),
    moduleHash: h(),
    adapterHash: h(),
  },
  process: { node: '26.1.0', platform: 'linux', arch: 'x64' },
  images: { agent: img(), verifier: img() },
  frozen: {
    configHash: h(),
    rulesHash: h(),
    approvalsHash: h(),
    personasHash: h(),
    instructionScanHash: h(),
  },
  retrieval: { snapshotHash: h(), chunkerHash: h(), indexHash: h(), textConfig: 'simple' },
  implementation: {
    applyHash: h(),
    parserHash: h(),
    graderHash: h(),
    verifierHash: h(),
    limitsHash: h(),
  },
  transport: { toolPolicyHash: h(), egressHash: h(), acceptanceHash: h() },
  judge: { policyHash: h(), calibrationHash: h(), familyMapHash: h(), bindingHash: h() },
});

const leaves = (v: unknown, p: string[] = []): string[][] =>
  v !== null && typeof v === 'object'
    ? Object.entries(v).flatMap(([k, x]) => leaves(x, [...p, k]))
    : [p];
const setAt = (o: any, path: string[], value: unknown) => {
  const c = structuredClone(o);
  let t = c;
  for (const k of path.slice(0, -1)) t = t[k];
  t[path.at(-1)!] = value;
  return c;
};
const getAt = (o: any, path: string[]) => path.reduce((t, k) => t[k], o);
const mutate = (old: unknown, path: string[]): unknown => {
  if (path.join('.') === 'schemaVersion') return 2;
  if (typeof old === 'string' && /^[a-f0-9]{64}$/.test(old)) return h();
  if (typeof old === 'string' && old.startsWith('sha256:')) return img();
  if (path.join('.') === 'fixture.shape') return 'llm';
  if (path.join('.') === 'fixture.agentId' || path.join('.') === 'fixture.seat') return 'other';
  return `${String(old)}x`;
};

describe('buildCohort', () => {
  it('keeps new pins optional for legacy cohorts and hashes them when present', () => {
    const legacy = base();
    const before = buildCohort(legacy);
    expect(before.cohort).not.toHaveProperty('compositionHash');
    expect(before.cohort.images).not.toHaveProperty('retrieval');
    const current = {
      ...legacy,
      compositionHash: h(),
      images: { ...legacy.images, retrieval: img() },
    };
    expect(buildCohort(current).hash).not.toBe(before.hash);
    expect(compareCohorts(legacy, current).differing).toEqual([
      'compositionHash',
      'images.retrieval',
    ]);
    expect(() => buildCohort({ ...current, compositionHash: 'invalid' })).toThrow(CohortRefusal);
    expect(() =>
      buildCohort({ ...current, images: { ...current.images, retrieval: 'latest' } }),
    ).toThrow(CohortRefusal);
  });

  it('hashes exactly as the store does', () => {
    const c = base();
    const r = buildCohort(c);
    expect(r.hash).toBe(sha256(canonicalJson(r.cohort)));
    expect(r.hash).toBe(sha256(canonicalJson(c)));
  });
  it('ignores key order', () => {
    const c = base();
    const rev: any = {};
    for (const k of Object.keys(c).reverse()) {
      const v: any = (c as any)[k];
      rev[k] = v && typeof v === 'object' ? Object.fromEntries(Object.entries(v).reverse()) : v;
    }
    expect(buildCohort(rev).hash).toBe(buildCohort(c).hash);
  });
  it('negative: a different cohort has a different hash', () => {
    const c = base();
    expect(buildCohort(setAt(c, ['pack', 'packId'], 'pack-b')).hash).not.toBe(buildCohort(c).hash);
  });
  it('passes assertSafeData', () => {
    expect(() => assertSafeData(buildCohort(base()).cohort)).not.toThrow();
  });
  it('every single pin changes the hash and is the only named path', () => {
    const c = base();
    const { hash } = buildCohort(c);
    const paths = leaves(c).filter((p) => p[0] !== 'schemaVersion');
    expect(() => buildCohort(setAt(c, ['schemaVersion'], 2))).toThrow(CohortRefusal);
    expect(paths.length).toBeGreaterThan(40);
    for (const p of paths) {
      const m = setAt(c, p, mutate(getAt(c, p), p));
      expect(buildCohort(m).hash, p.join('.')).not.toBe(hash);
      expect(compareCohorts(c, m)).toEqual({ comparable: false, differing: [p.join('.')] });
    }
  });
  it('refuses run uuid, time and resource-name fields (strict)', () => {
    for (const extra of ['runId', 'runIndex', 'startedAt', 'containerName']) {
      const bad = { ...base(), [extra]: 'x' };
      expect(() => buildCohort(bad)).toThrow(CohortRefusal);
      const nested = { ...base(), pack: { ...base().pack, [extra]: 'x' } };
      expect(() => buildCohort(nested)).toThrow(CohortRefusal);
    }
  });
  it('refuses a mutable image tag, partial nulls and non-objects', () => {
    expect(() => buildCohort(setAt(base(), ['images', 'agent'], 'node:latest'))).toThrow(
      CohortRefusal,
    );
    expect(() => buildCohort(setAt(base(), ['judge', 'policyHash'], null))).toThrow(CohortRefusal);
    expect(() => buildCohort(setAt(base(), ['retrieval', 'textConfig'], null))).toThrow(
      CohortRefusal,
    );
    expect(() => buildCohort('x')).toThrow(CohortRefusal);
    const allNull = {
      ...base(),
      judge: { policyHash: null, calibrationHash: null, familyMapHash: null, bindingHash: null },
      retrieval: { snapshotHash: null, chunkerHash: null, indexHash: null, textConfig: null },
    };
    expect(() => buildCohort(allNull)).not.toThrow();
    try {
      buildCohort('x');
    } catch (e) {
      expect((e as CohortRefusal).code).toBe('invalid_cohort');
    }
  });
  it('schema is strict', () => {
    expect(cohortSchema.safeParse(base()).success).toBe(true);
    expect(cohortSchema.safeParse({ ...base(), extra: 1 }).success).toBe(false);
  });
});

describe('compare / assertComparable', () => {
  it('equal cohorts are comparable', () => {
    const a0 = base();
    expect(compareCohorts(a0, structuredClone(a0))).toEqual({
      comparable: true,
      differing: [],
    });
  });
  it('mixed pins refuse with sorted paths', () => {
    const a = base();
    let b = setAt(a, ['process', 'arch'], 'arm64');
    b = setAt(b, ['images', 'agent'], img());
    expect(compareCohorts(a, b).differing).toEqual(['images.agent', 'process.arch']);
    try {
      assertComparable(a, b);
      expect.unreachable();
    } catch (e) {
      expect(e).toBeInstanceOf(CohortRefusal);
      expect((e as CohortRefusal).code).toBe('mixed_pins');
      expect((e as CohortRefusal).paths).toEqual(['images.agent', 'process.arch']);
    }
  });
  it('negative: identical cohorts do not throw', () => {
    const a = base();
    expect(() => assertComparable(a, structuredClone(a))).not.toThrow();
  });
  it('an invalid cohort is invalid_cohort', () => {
    try {
      compareCohorts({} as Cohort, base());
      expect.unreachable();
    } catch (e) {
      expect((e as CohortRefusal).code).toBe('invalid_cohort');
    }
  });
});

describe('cellIdentity', () => {
  const cell = () => ({
    requestedModel: 'model-a',
    effort: { level: 'high' as const, source: 'step' as const },
    cli: { version: '1.2.3' as string | null, profileHash: 'a'.repeat(64) },
    deliveryHash: 'b'.repeat(64),
  });
  const ch = 'c'.repeat(64);
  it('hashes the canonical {cohortHash, cell}', () => {
    expect(cellIdentity(ch, cell())).toBe(sha256(canonicalJson({ cohortHash: ch, cell: cell() })));
  });
  it('each field changes it separately', () => {
    const id = cellIdentity(ch, cell());
    const variants = [
      { ...cell(), requestedModel: 'model-b' },
      { ...cell(), effort: { level: 'low' as const, source: 'step' as const } },
      { ...cell(), effort: { level: 'high' as const, source: 'provider' as const } },
      { ...cell(), cli: { ...cell().cli, version: '1.2.4' } },
      { ...cell(), cli: { ...cell().cli, profileHash: 'd'.repeat(64) } },
      { ...cell(), deliveryHash: 'e'.repeat(64) },
    ];
    const seen = new Set([id]);
    for (const v of variants) seen.add(cellIdentity(ch, v));
    expect(seen.size).toBe(variants.length + 1);
    expect(cellIdentity('f'.repeat(64), cell())).not.toBe(id);
  });
  it('negative: key order does not change it', () => {
    const c = cell();
    const reordered = {
      deliveryHash: c.deliveryHash,
      cli: { profileHash: c.cli.profileHash, version: c.cli.version },
      effort: { source: c.effort.source, level: c.effort.level },
      requestedModel: c.requestedModel,
    };
    expect(cellIdentity(ch, reordered)).toBe(cellIdentity(ch, c));
  });
  it('rejects extra fields and mismatched effort decisions', () => {
    expect(() => cellIdentity(ch, { ...cell(), runId: 'x' } as never)).toThrow(CohortRefusal);
    expect(() =>
      cellIdentity(ch, { ...cell(), effort: { level: null, source: 'step' } } as never),
    ).toThrow(CohortRefusal);
    expect(() => cellIdentity('zz', cell())).toThrow(CohortRefusal);
  });
});

describe('verifyChildRuntime', () => {
  const rec = { node: '26.1.0', platform: 'linux', arch: 'x64' };
  const ready = (o: Partial<{ version: string; platform: string; arch: string }> = {}) => ({
    node: { version: 'v26.1.0', platform: 'linux', arch: 'x64', ...o },
  });
  const code = (fn: () => void) => {
    try {
      fn();
    } catch (e) {
      return [(e as CohortRefusal).code, (e as CohortRefusal).paths] as const;
    }
    return null;
  };
  it('accepts v-prefixed against bare', () => {
    expect(() => verifyChildRuntime(rec, ready())).not.toThrow();
    expect(() =>
      verifyChildRuntime({ ...rec, node: 'v26.1.0' }, ready({ version: '26.1.0' })),
    ).not.toThrow();
  });
  it('refuses a different node, platform or arch', () => {
    expect(code(() => verifyChildRuntime(rec, ready({ version: 'v26.1.1' })))).toEqual([
      'runtime_mismatch',
      ['process.node'],
    ]);
    expect(code(() => verifyChildRuntime(rec, ready({ platform: 'darwin' })))).toEqual([
      'runtime_mismatch',
      ['process.platform'],
    ]);
    expect(code(() => verifyChildRuntime(rec, ready({ arch: 'arm64' })))).toEqual([
      'runtime_mismatch',
      ['process.arch'],
    ]);
  });
  it('strips only ONE leading v', () => {
    expect(code(() => verifyChildRuntime(rec, ready({ version: 'vv26.1.0' })))?.[0]).toBe(
      'runtime_mismatch',
    );
  });
  it('refuses missing fields', () => {
    expect(
      code(() =>
        verifyChildRuntime(rec, { node: { platform: 'linux', arch: 'x64' } } as never),
      )?.[0],
    ).toBe('runtime_mismatch');
    expect(code(() => verifyChildRuntime(rec, {} as never))?.[0]).toBe('runtime_mismatch');
    expect(
      code(() =>
        verifyChildRuntime(rec, { node: { version: 'v26.1.0', platform: 'linux' } } as never),
      )?.[1],
    ).toEqual(['process.arch']);
  });
});

describe('isExportable', () => {
  it('true for a commit build with immutable images', () => {
    expect(isExportable(base())).toBe(true);
    expect(isExportable(setAt(base(), ['images', 'verifier'], null))).toBe(true);
  });
  it('true for the commit: and release: forms haive_build writes', () => {
    for (const b of [`commit:${h().slice(0, 40)}`, 'release:1.2.3'])
      expect(isExportable(setAt(base(), ['producer', 'build'], b))).toBe(true);
  });
  it('false for tree:/unknown/unattested and every other spelling', () => {
    for (const b of [
      `tree:${h()}`,
      'tree:abc',
      'unknown',
      'unattested',
      'dev',
      'COMMIT:abc',
      'branch:x',
    ])
      expect(isExportable(setAt(base(), ['producer', 'build'], b))).toBe(false);
  });
  it('false for a mutable image id', () => {
    expect(isExportable(setAt(base(), ['images', 'agent'], 'node:latest'))).toBe(false);
    expect(isExportable(setAt(base(), ['images', 'verifier'], 'x:1'))).toBe(false);
  });
});

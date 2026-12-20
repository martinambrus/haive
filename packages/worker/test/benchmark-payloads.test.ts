import { describe, expect, it } from 'vitest';
import { canonicalJson, sha256 } from '@haive/module-benchmarks/pack-codec';
import { DEFAULT_RAG_SEARCH_CONFIG } from '@haive/shared/rag';
import {
  CAPTURE_LIMITS,
  decodeCaptureState,
  decodeLexicalCorpus,
  decodeLexicalSnapshot,
  readLexicalSnapshot,
  decodeCaptureRuntime,
  assertCorpusSnapshot,
} from '../src/benchmark/payloads.js';

const hash = sha256('synthetic');
const image = `sha256:${hash}`;
const files = [{ path: 'a.php', mode: '100644', sha256: hash, bytes: 9 }];
const clock = '2026-12-16T00:00:00.000Z';
const corpus = () => ({
  version: 2,
  recipe: {
    version: 's4b-lexical-v1',
    collectorSourceHash: hash,
    chunkerSourceHash: hash,
    textConfig: 'haive_english_verbatim_v1',
    postgresMajor: 18,
  },
  settings: { ...DEFAULT_RAG_SEARCH_CONFIG, lexicalOnly: true },
});
const snapshot = () => ({
  role: 'initial',
  commit: 'a'.repeat(40),
  gitTree: 'b'.repeat(40),
  sourceTreeHash: hash,
  files: [{ path: 'a.php', sha256: hash, bytes: 9, sourceType: 'code' }],
  chunks: [
    {
      id: 'chunk-0',
      sourcePath: 'a.php',
      sectionId: 'file',
      chunkIndex: 0,
      sourceType: 'code',
      content: 'synthetic',
      chunkHash: hash,
      metadata: {},
    },
  ],
});
const state = () => ({
  version: 's4b-state-v1',
  recipeVersion: 1,
  clock,
  seed: 'synthetic',
  authored: { tasks: { a: { title: 'Task', description: 'Request' } }, documents: {}, plan: [] },
  logicalIds: { task: '11111111-1111-4111-8111-111111111111' },
  units: {
    unit: {
      repository: { role: 'initial', commit: 'a'.repeat(40), gitTree: 'b'.repeat(40), files },
      overlay: [],
      upstream: {},
      detect: {},
      form: {},
      config: { terseness: 'off', checksInImplementation: false },
      spec: { stage: 'absent', body: null },
      summary: '',
      feedback: '',
    },
  },
});
const provider = {
  id: '11111111-1111-4111-8111-111111111111',
  userId: '22222222-2222-4222-8222-222222222222',
  name: 'codex',
  model: 'synthetic',
  cliVersion: '1',
  effortLevel: null,
  rulesContent: '',
  authMode: 'subscription',
};
const runtime = () => ({
  image,
  php: '8.3.0',
  composerLockSha256: hash,
  vendorSha256: hash,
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
      provider,
      effortLevel: null,
      steeringRequested: false,
      codexAppServer: null,
    },
    toolPolicy: { browser: false, ddev: false, integrations: [], customMcp: [], lsp: false },
  },
});

for (const [name, sample, decode, required] of [
  ['state', state, decodeCaptureState, 'authored'],
  ['corpus', corpus, decodeLexicalCorpus, 'recipe'],
  ['snapshot', snapshot, decodeLexicalSnapshot, 'chunks'],
  ['runtime', runtime, decodeCaptureRuntime, 'capture'],
] as const) {
  describe(`${name} bounded strict payload`, () => {
    it('accepts a valid example', () =>
      expect(decode(Buffer.from(canonicalJson(sample())))).toEqual(sample()));
    it('refuses unknown fields, wrong types and a missing required group', () => {
      expect(() => decode({ ...sample(), extra: true })).toThrow();
      expect(() => decode({ ...sample(), [required]: 3 })).toThrow();
      const missing: Record<string, unknown> = sample();
      delete missing[required];
      expect(() => decode(missing)).toThrow();
    });
    it('bounds bytes and depth before schema decoding', () => {
      expect(() => decode(Buffer.from(' '.repeat(33)), { jsonBytes: 32 })).toThrow('byte limit');
      expect(() => decode({ ...sample(), extra: [[[[[0]]]]] }, { depth: 4 })).toThrow(
        'depth limit',
      );
      expect(() => decode({ ...sample(), extra: 'x'.repeat(33) }, { jsonBytes: 32 })).toThrow(
        'byte limit',
      );
    });
  });
}

describe('capture-specific budgets and integrity', () => {
  it('pins conservative production bounds', () => {
    expect(CAPTURE_LIMITS).toMatchObject({
      authoringRawBytes: 32768,
      seedCanonicalBytes: 32768,
      overlayBytes: 8192,
      overlayFiles: 3,
      formCanonicalBytes: 2048,
      summaryBytes: 1024,
      planNodes: 8,
      sourceFiles: 40,
      sourceBytes: 131072,
    });
  });
  it('bounds overlay, forms, summaries and seed plan without truncation', () => {
    const s = state();
    s.units.unit.overlay = [{ path: '.haive/spec.md', mode: '100644', content: 'abcd' }] as never;
    expect(() => decodeCaptureState(s, { overlayBytes: 3 })).toThrow('overlay');
    expect(() => decodeCaptureState(s, { seedCanonicalBytes: 3 })).toThrow('seed byte');
    expect(() => decodeCaptureState(s, { overlayFiles: 0 })).toThrow('overlay');
    s.units.unit.form = { instructions: 'abcd' };
    expect(() => decodeCaptureState(s, { formCanonicalBytes: 3 })).toThrow('form');
    s.units.unit.summary = 'abcd';
    expect(() => decodeCaptureState(s, { summaryBytes: 3 })).toThrow('summary');
    s.authored.plan = [{}] as never;
    expect(() => decodeCaptureState(s, { planNodes: 0 })).toThrow('plan');
  });
  it('refuses snapshot hash and source corruption', () => {
    const c = snapshot();
    c.chunks[0]!.chunkHash = sha256('different');
    expect(() => decodeLexicalSnapshot(c)).toThrow('chunk');
    c.chunks[0]!.chunkHash = hash;
    c.chunks[0]!.sourcePath = 'missing.php';
    expect(() => decodeLexicalSnapshot(c)).toThrow('source');
  });
  it('refuses a v1 corpus and an index carrying snapshots', () => {
    expect(decodeLexicalCorpus(corpus()).version).toBe(2);
    expect(() => decodeLexicalCorpus({ ...corpus(), version: 1 })).toThrow();
    expect(() =>
      decodeLexicalCorpus({ ...corpus(), version: 1, snapshots: { unit: snapshot() } }),
    ).toThrow();
    expect(() => decodeLexicalCorpus({ ...corpus(), snapshots: { unit: snapshot() } })).toThrow(
      'snapshots',
    );
  });
  it.each(['php:8.3', `php@sha256:${hash}`, hash, `sha256:${sha256('invented')}`])(
    'refuses a runtime image without matching inspection proof: %s',
    (bad) => {
      const r = runtime();
      r.capture.preparationImageId = bad;
      expect(() => decodeCaptureRuntime(r)).toThrow();
    },
  );
  it('refuses nested unknown fields, wrong types and missing nested groups', () => {
    for (const [sample, decode, group] of [
      [state, decodeCaptureState, 'authored'],
      [corpus, decodeLexicalCorpus, 'recipe'],
      [runtime, decodeCaptureRuntime, 'capture'],
    ] as const) {
      const valid = sample() as Record<string, unknown>;
      expect(() =>
        decode({ ...valid, [group]: { ...(valid[group] as object), extra: true } }),
      ).toThrow();
      for (const required of Object.keys(valid[group] as object)) {
        const incomplete = { ...(valid[group] as object) } as Record<string, unknown>;
        delete incomplete[required];
        expect(() => decode({ ...valid, [group]: incomplete })).toThrow();
      }
    }
  });
  it('refuses duplicate snapshot chunks, missing chunks, mixed source types and invented metadata', () => {
    const c = snapshot();
    c.chunks.push(c.chunks[0]!);
    expect(() => decodeLexicalSnapshot(c)).toThrow('Duplicate');
    c.chunks = [];
    expect(() => decodeLexicalSnapshot(c)).toThrow('Missing');
    c.chunks = snapshot().chunks;
    c.chunks[0]!.sourceType = 'kb';
    expect(() => decodeLexicalSnapshot(c)).toThrow('mixed');
    c.chunks = snapshot().chunks;
    c.chunks[0]!.metadata = { fabricated: true } as never;
    expect(() => decodeLexicalSnapshot(c)).toThrow();
    const duplicateSource = snapshot();
    duplicateSource.files.push(duplicateSource.files[0]!);
    expect(() => decodeLexicalSnapshot(duplicateSource)).toThrow('Duplicate');
  });
  it('reads a snapshot through its ref and refuses an absent, corrupt or misshapen one', () => {
    const put = (objects: Map<string, Buffer>, value: unknown) => {
      const data = Buffer.from(canonicalJson(value));
      const ref = { sha256: sha256(data), bytes: data.length };
      objects.set(ref.sha256, data);
      return ref;
    };
    const objects = new Map<string, Buffer>();
    const ref = put(objects, snapshot());
    expect(readLexicalSnapshot(ref, objects)).toEqual(snapshot());
    expect(() => readLexicalSnapshot(undefined, objects)).toThrow('Missing corpus snapshot ref');
    expect(() => readLexicalSnapshot(ref, new Map())).toThrow('Missing/corrupt');
    expect(() => readLexicalSnapshot({ ...ref, bytes: ref.bytes + 1 }, objects)).toThrow(
      'Missing/corrupt',
    );
    objects.set(ref.sha256, Buffer.from(canonicalJson({ ...snapshot(), role: 'review' })));
    expect(() => readLexicalSnapshot(ref, objects)).toThrow('Missing/corrupt');
    expect(() => readLexicalSnapshot(put(objects, corpus()), objects)).toThrow();
    expect(() => readLexicalSnapshot(put(objects, { not: 'a snapshot' }), objects)).toThrow();
  });
  it('enforces assembled source count/bytes and overlay path collisions', () => {
    const s = state();
    expect(() => decodeCaptureState(s, { sourceFiles: 0 })).toThrow('source limit');
    expect(() => decodeCaptureState(s, { sourceBytes: 1 })).toThrow('source limit');
    s.units.unit.overlay = [
      { path: 'a/spec.md', mode: '100644', content: 'one' },
      { path: 'A/other.md', mode: '100644', content: 'two' },
    ] as never;
    expect(() => decodeCaptureState(s)).toThrow('Colliding');
    s.units.unit.overlay = [{ path: '../escape', mode: '100644', content: 'bad' }] as never;
    expect(() => decodeCaptureState(s)).toThrow('Unsafe');
  });
  it('accepts a strict seed plan and refuses unknown fields, answer children and missing targets', () => {
    const s = state();
    const node = {
      logicalId: 'target',
      parentLogicalId: null,
      title: 'Broad component',
      body: 'Requested scope',
      kind: 'component',
      taskable: false,
      ordinal: 0,
      target: true,
    };
    s.authored.plan = [node] as never;
    s.logicalIds = { task: s.logicalIds.task, target: s.logicalIds.task } as never;
    expect(() => decodeCaptureState(s)).not.toThrow();
    s.authored.plan = [{ ...node, unknown: true }] as never;
    expect(() => decodeCaptureState(s)).toThrow();
    s.authored.plan = [{ ...node, target: false }] as never;
    expect(() => decodeCaptureState(s)).toThrow('target');
    s.authored.plan = [
      node,
      { ...node, logicalId: 'child', parentLogicalId: 'target', target: false },
    ] as never;
    expect(() => decodeCaptureState(s)).toThrow('target');
  });
  it('binds the unit snapshot and refuses foreign source identity', () => {
    const c = decodeLexicalSnapshot(snapshot());
    const tree = { hash, files };
    expect(() => assertCorpusSnapshot(c, tree)).not.toThrow();
    expect(() => assertCorpusSnapshot(c, { hash: sha256('wrong'), files })).toThrow('snapshot');
    expect(() => assertCorpusSnapshot(c, { hash, files: [] })).toThrow('source');
  });
});

it('refuses decoded snapshot file bytes that disagree with the verified checkout', () => {
  const decoded = decodeLexicalSnapshot(snapshot());
  expect(() => assertCorpusSnapshot(decoded, { hash, files })).not.toThrow();
  const wrong = files.map((f) => ({ ...f, bytes: f.bytes + 1 }));
  expect(() => assertCorpusSnapshot(decoded, { hash, files: wrong })).toThrow(
    'Mixed/missing corpus snapshot or source',
  );
});

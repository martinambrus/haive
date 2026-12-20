import { describe, expect, it } from 'vitest';
import { canonicalJson, sha256 } from '@haive/module-benchmarks/pack-codec';
import { decodeAuthoring, deterministicCaptureId } from '../src/benchmark/authored-inputs.js';
import { CAPTURE_LIMITS } from '../src/benchmark/payloads.js';
import { authoredPacket } from './support/benchmark-authoring.js';
import { secret } from './support/benchmark-fixture.js';

describe('portable authored-input loader', () => {
  it('decodes only author fields, preserves original task bytes/hashes, and generates stable identities', () => {
    const packet = authoredPacket();
    const loaded = decodeAuthoring(Buffer.from(canonicalJson(packet.authoring)), packet);
    expect(loaded.tasks.c).toMatchObject({ title: 'Task C', description: 'Requested behavior C.' });
    expect(loaded.tasks.c.source).toEqual(packet.pack.manifest.inputs.tasks[2]);
    expect(loaded.logicalIds.target).toBe(
      deterministicCaptureId(packet.authoring.packId, 'target', 'synthetic'),
    );
    expect(loaded.logicalIds.target).toMatch(/^[a-f0-9-]{14}5[a-f0-9-]{21}$/);
    const copied = decodeAuthoring(structuredClone(packet.authoring), {
      ...packet,
      documents: new Map(packet.documents),
    });
    expect(canonicalJson(loaded)).toBe(canonicalJson(copied));
  });
  it('supports explicit raw Markdown mapping without guessing a shared task shape', () => {
    const p = authoredPacket();
    const text = Buffer.from('Original raw task request.');
    const ref = { sha256: sha256(text), bytes: text.length };
    p.pack.objects.set(ref.sha256, text);
    p.pack.manifest.inputs.tasks[0] = ref;
    Object.assign(p.authoring.tasks.a, {
      title: { kind: 'literal', value: 'Raw request' },
      description: { kind: 'utf8' },
    });
    expect(decodeAuthoring(p.authoring, p).tasks.a.description).toBe(text.toString());
  });
  it('refuses a replacement task description presented as a mapping', () => {
    const p = authoredPacket();
    Object.assign(p.authoring.tasks.c, {
      description: { kind: 'literal', value: 'A replacement request.' },
    });
    expect(() => decodeAuthoring(p.authoring, p)).toThrow('original input');
  });
  it.each(['sql', 'prompt', 'environment', 'detect', 'logicalIds', 'baselineDispatch'])(
    'refuses derived/unsafe author field %s',
    (field) => {
      const p = authoredPacket();
      expect(() => decodeAuthoring({ ...p.authoring, [field]: 'injected' }, p)).toThrow(
        /unrecognized|Unrecognized/,
      );
    },
  );
  it.each([
    '../outside.md',
    '/outside.md',
    '.git/config',
    '.env.local',
    'kb/link/../../x',
    '.haive/run.sh',
  ])('refuses unsafe or non-document overlay %s', (path) => {
    const p = authoredPacket();
    p.authoring.documents[path] = 'kb/background.md';
    p.authoring.units['implement-a']!.overlay.push(path);
    expect(() => decodeAuthoring(p.authoring, p)).toThrow(
      /invalid_key|Unsupported authored document path/,
    );
  });
  it.each([
    'Claude/Opus wrote this.',
    'Google authored it.',
    'Trap ID: planted-7',
    'hidden-test: expected result',
    'Read /private/holdout/answers.',
  ])('refuses contestant-visible leakage without echoing bodies: %s', (text) => {
    const p = authoredPacket();
    p.documents.set('kb/background.md', Buffer.from(text));
    expect(() => decodeAuthoring(p.authoring, p)).toThrow(/prose|leakage/);
    try {
      decodeAuthoring(p.authoring, p);
    } catch (e) {
      expect(String(e)).not.toContain(text);
    }
  });
  it('refuses verbatim protected object text without decoding or returning key objects', () => {
    const p = authoredPacket();
    const text = Buffer.from(
      'A sufficiently long synthetic ideal answer canary that must remain private.',
    );
    p.pack.objects.set(p.pack.manifest.key.ideals.sha256, text);
    p.documents.set('kb/background.md', text);
    expect(() => decodeAuthoring(p.authoring, p)).toThrow('Protected prose');
  });
  it('refuses a protected byte body embedded inside additional prose', () => {
    const p = authoredPacket();
    const text = Buffer.from(
      'A substantial synthetic private answer canary with exact opaque bytes.',
    );
    p.pack.objects.set(p.pack.manifest.key.ideals.sha256, text);
    p.documents.set(
      'kb/background.md',
      Buffer.from(`Background prefix ${text.toString()} trailing text.`),
    );
    expect(() => decodeAuthoring(p.authoring, p)).toThrow('Protected prose');
  });
  it.each([
    'trap-12',
    'trap-alpha',
    'Claude3.5 authored this.',
    'Gemini2.5 wrote this.',
    'GPT4o authored this.',
  ])('refuses joined identity or trap markers: %s', (body) => {
    const p = authoredPacket();
    p.documents.set('kb/background.md', Buffer.from(body));
    expect(() => decodeAuthoring(p.authoring, p)).toThrow(/prose|leakage/);
  });
  it('refuses an unintelligible or already-taskable expansion target', () => {
    for (const change of [{ title: '   ' }, { kind: 'task' }, { taskable: true }]) {
      const p = authoredPacket();
      Object.assign(p.authoring.plan[1]!, change);
      expect(() => decodeAuthoring(p.authoring, p)).toThrow(/plan|target/i);
    }
  });
  it('scans external document bytes for credentials before they enter the authored seed', () => {
    const p = authoredPacket();
    p.documents.set('kb/background.md', Buffer.from(`api_key = "${secret()}"`));
    expect(() => decodeAuthoring(p.authoring, p)).toThrow(/Credential|secret/i);
  });
  it('bounds external document bytes before UTF-8 decoding', () => {
    const p = authoredPacket();
    p.documents.set('kb/index-background.md', Buffer.alloc(20, 0xff));
    expect(() =>
      decodeAuthoring(p.authoring, p, {
        authoringRawBytes: Buffer.byteLength(canonicalJson(p.authoring)) + 4,
      }),
    ).toThrowError(new Error('Authored packet byte limit'));
  });
  it('refuses missing Task C requirements on a reachable planning document', () => {
    const p = authoredPacket();
    p.documents.set('kb/planning.md', Buffer.from('# Task C\n\nUnrelated background.'));
    expect(() => decodeAuthoring(p.authoring, p)).toThrow('reachable');
    p.documents.set('kb/planning.md', Buffer.from('# Task C\n\nRequested behavior C.'));
    p.documents.set('kb/index-planning.md', Buffer.from('No link to the planning document.'));
    expect(() => decodeAuthoring(p.authoring, p)).toThrow('index');
  });
  it('refuses wrong task mapping, family, repository, missing/extra units and invalid seed plans', () => {
    const mutations: [(p: ReturnType<typeof authoredPacket>) => void, RegExp][] = [
      [
        (p: ReturnType<typeof authoredPacket>) => {
          p.authoring.tasks.c.input = 0;
        },
        /Wrong task mapping/,
      ],
      [
        (p: ReturnType<typeof authoredPacket>) => {
          p.authoring.repository.initial.commit = 'f'.repeat(40);
        },
        /Wrong initial repository pin/,
      ],
      [
        (p: ReturnType<typeof authoredPacket>) => {
          p.authoring.plan[1]!.parentLogicalId = 'target';
        },
        /Invalid seed plan parent/,
      ],
      [
        (p: ReturnType<typeof authoredPacket>) => {
          p.authoring.plan[0]!.target = true;
        },
        /Invalid seed plan\/target/,
      ],
      [
        (p: ReturnType<typeof authoredPacket>) => {
          delete p.authoring.units['triage-a'];
        },
        /invalid_type/,
      ],
      [
        (p: ReturnType<typeof authoredPacket>) => {
          p.authoring.units['other'] = p.authoring.units['triage-b']!;
        },
        /unrecognized_keys/,
      ],
      [
        (p: ReturnType<typeof authoredPacket>) => {
          p.authoring.units['implement-a']!.task = 'c';
        },
        /Wrong task-to-unit mapping/,
      ],
    ];
    for (const [mutate, reason] of mutations) {
      const p = authoredPacket();
      mutate(p);
      expect(() => decodeAuthoring(p.authoring, p)).toThrow(reason);
    }
    const p = authoredPacket();
    expect(() => decodeAuthoring({ ...p.authoring, family: 'wrong' }, p)).toThrow('family');
  });
  it('keeps absent and approved-empty spec distinct', () => {
    const p = authoredPacket();
    p.authoring.documents['.haive/spec.md'] = 'empty.md';
    p.documents.set('empty.md', Buffer.from(''));
    Object.assign(p.authoring.units['implement-a']!, {
      spec: { stage: 'approved', path: '.haive/spec.md' },
    });
    p.authoring.units['implement-a']!.overlay.push('.haive/spec.md');
    expect(decodeAuthoring(p.authoring, p).units['implement-a']!.spec).toEqual({
      stage: 'approved',
      body: '',
    });
  });
  it('enforces injectable byte/file/form/summary/plan budgets before recursive decoding', () => {
    const p = authoredPacket();
    expect(CAPTURE_LIMITS).toMatchObject({
      authoringRawBytes: 32768,
      seedCanonicalBytes: 32768,
      overlayBytes: 8192,
      overlayFiles: 3,
      formCanonicalBytes: 2048,
      summaryBytes: 1024,
      planNodes: 8,
    });
    for (const limits of [
      { authoringRawBytes: 10 },
      { overlayBytes: 10 },
      { overlayFiles: 1 },
      { planNodes: 1 },
    ])
      expect(() => decodeAuthoring(p.authoring, p, limits)).toThrow(/limit/i);
    p.authoring.units['implement-a']!.form = { instructions: 'too long' };
    expect(() => decodeAuthoring(p.authoring, p, { formCanonicalBytes: 3 })).toThrow(
      /form.*limit/i,
    );
    p.authoring.units['implement-a']!.summary = 'too long';
    expect(() => decodeAuthoring(p.authoring, p, { summaryBytes: 3 })).toThrow(/summary.*limit/i);
    const deep: Record<string, unknown> = {};
    let cursor = deep;
    for (let n = 0; n < 20; n++) cursor = cursor.next = {} as Record<string, unknown>;
    expect(() => decodeAuthoring(deep, p)).toThrow(/depth/i);
  });
  describe('per-unit knowledge-base documents', () => {
    const INDEX = '.haive-data/knowledge_base/index.md';
    function perUnit() {
      const p = authoredPacket();
      p.documents.set('kb/index-background.md', Buffer.from('[Background](background.md)'));
      p.documents.set('kb/index-planning.md', Buffer.from('[Planning](planning.md)'));
      delete p.authoring.documents[INDEX];
      for (const [id, u] of Object.entries(p.authoring.units) as [
        string,
        { documents?: Record<string, string> },
      ][])
        u.documents = {
          [INDEX]: id === 'plan-expand-c' ? 'kb/index-planning.md' : 'kb/index-background.md',
        };
      return p;
    }
    it('gives each unit its own index body linking only its own documents', () => {
      const p = perUnit();
      const loaded = decodeAuthoring(p.authoring, p);
      const index = (id: 'triage-a' | 'plan-expand-c') =>
        loaded.units[id].overlay.find((f) => f.path === INDEX)!.content;
      expect(index('triage-a')).toContain('](background.md)');
      expect(index('triage-a')).not.toContain('planning.md');
      expect(index('plan-expand-c')).toContain('](planning.md)');
      expect(index('plan-expand-c')).not.toContain('background.md');
      expect(Object.keys(loaded.documents).sort()).toEqual([
        'kb/background.md',
        'kb/index-background.md',
        'kb/index-planning.md',
        'kb/planning.md',
      ]);
    });
    it('refuses an index that links a document the unit is not supplied', () => {
      const p = perUnit();
      p.documents.set(
        'kb/index-both.md',
        Buffer.from('[Background](background.md)\n[Planning](planning.md)'),
      );
      (p.authoring.units['triage-a'] as { documents: Record<string, string> }).documents[INDEX] =
        'kb/index-both.md';
      expect(() => decodeAuthoring(p.authoring, p)).toThrow(/links a document the unit is not/);
    });
    it('still refuses an index that omits a supplied document', () => {
      const p = perUnit();
      p.documents.set('kb/index-background.md', Buffer.from('Nothing linked.'));
      expect(() => decodeAuthoring(p.authoring, p)).toThrow(/must link every supplied/);
    });
    it('refuses a global mapping that no unit resolves to', () => {
      const p = perUnit();
      p.authoring.documents['.haive-data/knowledge_base/extra.md'] = 'kb/background.md';
      expect(() => decodeAuthoring(p.authoring, p)).toThrow(/unused/);
      const q = perUnit();
      q.authoring.documents[INDEX] = 'kb/index-background.md';
      expect(() => decodeAuthoring(q.authoring, q)).toThrow(/unused/);
    });
    it('refuses a unit document outside its overlay or without a source', () => {
      const p = perUnit();
      (p.authoring.units['triage-a'] as { documents: Record<string, string> }).documents[
        '.haive-data/knowledge_base/planning.md'
      ] = 'kb/planning.md';
      expect(() => decodeAuthoring(p.authoring, p)).toThrow(/outside its overlay/);
      const q = perUnit();
      delete (q.authoring.units['triage-a'] as { documents?: unknown }).documents;
      expect(() => decodeAuthoring(q.authoring, q)).toThrow(/Missing authored document/);
    });
    it('counts a source named globally and per unit once against the byte budget', () => {
      const p = perUnit();
      (p.authoring.units['triage-b'] as { documents: Record<string, string> }).documents[
        '.haive-data/knowledge_base/background.md'
      ] = 'kb/background.md';
      const sources = new Set([
        ...Object.values(p.authoring.documents),
        'kb/index-background.md',
        'kb/index-planning.md',
      ]);
      const exact =
        Buffer.byteLength(canonicalJson(p.authoring)) +
        [...sources].reduce((n, s) => n + p.documents.get(s)!.length, 0);
      expect(() => decodeAuthoring(p.authoring, p, { authoringRawBytes: exact })).not.toThrow();
      expect(() => decodeAuthoring(p.authoring, p, { authoringRawBytes: exact - 1 })).toThrow(
        new Error('Authored packet byte limit'),
      );
    });
    it('refuses a pack whose manifest names a key object that is absent', () => {
      const p = authoredPacket();
      p.pack.manifest.key.rubric = { sha256: 'e'.repeat(64), bytes: 1 };
      expect(() => decodeAuthoring(p.authoring, p)).toThrow('Missing protected key object');
    });
  });
});

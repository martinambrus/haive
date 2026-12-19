import { describe, expect, it } from 'vitest';
import {
  checkPackCaptureReadiness,
  UNCAPTURED_OBJECT_REF,
  UNCAPTURED_SOURCE_HASH,
} from '../src/pack-admission.js';
import { sealManifest, sha256 } from '../src/pack-codec.js';
import { fixture } from './fixture.js';
const captured = () => {
  const p = fixture();
  return { ...p, manifest: sealManifest(p.manifest) };
};

describe('capture admission independent of S1 transport/store validity', () => {
  it('pins source and content-addressable empty-object sentinels', () => {
    expect(UNCAPTURED_SOURCE_HASH).toBe('0'.repeat(64));
    expect(UNCAPTURED_OBJECT_REF).toEqual({ sha256: sha256(Buffer.alloc(0)), bytes: 0 });
    expect(checkPackCaptureReadiness(captured()).runnable).toBe(true);
    const p = captured();
    p.manifest.inputs.fixtures[0]!.stepSourceHash = UNCAPTURED_SOURCE_HASH;
    expect(checkPackCaptureReadiness(p).runnable).toBe(false);
  });
  it('refuses either sentinel in every fixture slot', () => {
    for (const field of [
      'detect',
      'form',
      'upstream',
      'preparation',
      'sourcePrompt',
      'finalPrompt',
      'environment',
    ] as const) {
      for (const ref of [UNCAPTURED_OBJECT_REF, { sha256: UNCAPTURED_SOURCE_HASH, bytes: 0 }]) {
        const p = captured();
        p.manifest.inputs.fixtures[0]![field] = ref;
        expect(checkPackCaptureReadiness(p).runnable).toBe(false);
      }
    }
  });
  it('refuses a content-addressed TODO payload even without a sentinel source hash', () => {
    const p = captured();
    const bytes = Buffer.from('{"nested":{"status":"TODO_S4b"}}');
    const ref = { sha256: sha256(bytes), bytes: bytes.length };
    p.objects.set(ref.sha256, bytes);
    p.manifest.inputs.fixtures[0]!.form = ref;
    expect(checkPackCaptureReadiness(p).runnable).toBe(false);
    p.objects.delete(ref.sha256);
    expect(checkPackCaptureReadiness(p).runnable).toBe(false);
  });
  describe('retrievalSnapshot', () => {
    it('is admitted when present and stored', () => {
      expect(checkPackCaptureReadiness(captured())).toEqual({ runnable: true, issues: [] });
    });
    it('is refused when the fixture lacks it', () => {
      const p = captured();
      delete p.manifest.inputs.fixtures[0]!.retrievalSnapshot;
      expect(checkPackCaptureReadiness(p)).toEqual({
        runnable: false,
        issues: [{ unitId: 'triage-a', field: 'retrievalSnapshot', reason: 'missing-object' }],
      });
    });
    it('is refused when its object is absent from the pack', () => {
      const p = captured();
      p.objects.delete(p.manifest.inputs.fixtures[0]!.retrievalSnapshot!.sha256);
      expect(checkPackCaptureReadiness(p)).toEqual({
        runnable: false,
        issues: [{ unitId: 'triage-a', field: 'retrievalSnapshot', reason: 'missing-object' }],
      });
    });
    it.each([UNCAPTURED_OBJECT_REF, { sha256: UNCAPTURED_SOURCE_HASH, bytes: 0 }])(
      'is refused at an uncaptured sentinel %j',
      (ref) => {
        const p = captured();
        p.manifest.inputs.fixtures[0]!.retrievalSnapshot = ref;
        expect(checkPackCaptureReadiness(p)).toEqual({
          runnable: false,
          issues: [{ unitId: 'triage-a', field: 'retrievalSnapshot', reason: 'sentinel' }],
        });
      },
    );
  });
  it.each(['{}', '[]', 'null'])('admits genuine absence encoded as nonempty JSON %s', (json) => {
    const p = captured();
    const bytes = Buffer.from(json);
    const ref = { sha256: sha256(bytes), bytes: bytes.length };
    p.objects.set(ref.sha256, bytes);
    for (const f of p.manifest.inputs.fixtures) {
      f.form = ref;
      f.upstream = ref;
    }
    p.manifest.inputs.state = ref;
    expect(checkPackCaptureReadiness(p).runnable).toBe(true);
    p.manifest.inputs.state = UNCAPTURED_OBJECT_REF;
    p.objects.set(UNCAPTURED_OBJECT_REF.sha256, Buffer.alloc(0));
    expect(checkPackCaptureReadiness(p).runnable).toBe(false);
  });
});

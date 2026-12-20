import { describe, expect, it } from 'vitest';
import { canonicalJson } from '@haive/module-benchmarks/pack-codec';
import { decodeAuthoring } from '../src/benchmark/authored-inputs.js';
import { authoredPacket } from './support/benchmark-authoring.js';

describe('authored budget measures', () => {
  it.each(['pretty', 'escaped'])(
    'counts exact %s packet bytes plus unique source bytes',
    (style) => {
      const p = authoredPacket();
      const text =
        style === 'pretty'
          ? JSON.stringify(p.authoring, null, 2)
          : JSON.stringify(p.authoring).replace('synthetic', '\\u0073ynthetic');
      const bytes = Buffer.from(text);
      expect(bytes.length).toBeGreaterThan(Buffer.byteLength(canonicalJson(p.authoring)));
      const sources = new Set([
        ...Object.values(p.authoring.documents),
        ...Object.values(p.authoring.units).flatMap((u) => Object.values(u.documents ?? {})),
      ]);
      const exact = bytes.length + [...sources].reduce((n, s) => n + p.documents.get(s)!.length, 0);
      expect(() => decodeAuthoring(bytes, p, { authoringRawBytes: exact })).not.toThrow();
      expect(() => decodeAuthoring(bytes, p, { authoringRawBytes: exact - 1 })).toThrow(
        new Error('Authored packet byte limit'),
      );
    },
  );
  it('separately bounds the canonical authored seed stored in capture state', () => {
    const p = authoredPacket();
    const a = decodeAuthoring(p.authoring, p);
    const seed = {
      tasks: Object.fromEntries(
        Object.entries(a.tasks).map(([k, t]) => [
          k,
          { title: t.title, description: t.description },
        ]),
      ),
      documents: a.documents,
      plan: a.plan,
    };
    const exact = Buffer.byteLength(canonicalJson(seed));
    expect(() => decodeAuthoring(p.authoring, p, { seedCanonicalBytes: exact })).not.toThrow();
    expect(() => decodeAuthoring(p.authoring, p, { seedCanonicalBytes: exact - 1 })).toThrow(
      new Error('Authored seed limit'),
    );
  });
  it('bounds forms by their canonical stored JSON bytes, including escapes', () => {
    const p = authoredPacket();
    const form = { instructions: '\n'.repeat(20) };
    p.authoring.units['implement-a']!.form = form;
    const exact = Buffer.byteLength(canonicalJson(form));
    expect(exact).toBeGreaterThan(Buffer.byteLength(form.instructions));
    expect(() => decodeAuthoring(p.authoring, p, { formCanonicalBytes: exact })).not.toThrow();
    expect(() => decodeAuthoring(p.authoring, p, { formCanonicalBytes: exact - 1 })).toThrow(
      /form.*limit/i,
    );
  });
});

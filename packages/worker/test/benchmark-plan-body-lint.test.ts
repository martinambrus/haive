import { expect, it } from 'vitest';
import { sha256 } from '@haive/module-benchmarks/pack-codec';
import { decodeAuthoring } from '../src/benchmark/authored-inputs.js';
import { authoredPacket } from './support/benchmark-authoring.js';

it('keeps controller-only plan bodies intact without contestant prose linting', () => {
  const p = authoredPacket();
  p.authoring.plan[0]!.body = 'Anthropic hidden-test controller note.';
  expect(() => decodeAuthoring(p.authoring, p)).not.toThrow();
  expect(decodeAuthoring(p.authoring, p).plan).toEqual(p.authoring.plan);
});
it('still lints the plan titles that the skeleton delivers', () => {
  const p = authoredPacket();
  p.authoring.plan[0]!.title = 'Anthropic controller note';
  expect(() => decodeAuthoring(p.authoring, p)).toThrow('Author-family prose leakage');
});

it.each(['full', 'excerpt'])('refuses %s protected key bytes in a stored plan body', (kind) => {
  const p = authoredPacket();
  const bytes = Buffer.from(
    'A substantial synthetic answer paragraph with enough ordinary text for an excerpt.',
  );
  const ref = { sha256: sha256(bytes), bytes: bytes.length };
  p.pack.objects.set(ref.sha256, bytes);
  p.pack.manifest.key.ideals = ref;
  p.authoring.plan[0]!.body = kind === 'full' ? bytes.toString() : bytes.toString().slice(10, 42);
  expect(() => decodeAuthoring(p.authoring, p)).toThrowError(new Error('Protected prose overlap'));
});

import { describe, expect, it } from 'vitest';
import type { RagSearchHit } from '@haive/shared/rag';
import { RAG_SEARCH_BODY_LIMIT_BYTES } from '@haive/shared/rag';
import { expandGlobalHits, mergeHits } from '../src/routes/rag.js';
import { SANDBOX_BODY_LIMIT_BYTES } from '../src/middleware/sandbox-body-limit.js';

function mulberry32(seed: number): () => number {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function localHits(rand: () => number, size: number): RagSearchHit[] {
  const levels = [0.01, 0.02, 0.03, 0.04];
  return Array.from({ length: size }, (_, i) => ({
    sourcePath: `local/file-${i}.ts`,
    sectionId: '',
    chunkIndex: i,
    sourceType: rand() < 0.3 ? 'kb' : 'code',
    content: `body ${i}`,
    denseSim: 0,
    tsNorm: rand(),
    hybrid: rand(),
    rrf: rand() < 0.5 ? levels[Math.floor(rand() * levels.length)]! : rand() * 0.05,
    scope: 'local' as const,
  }));
}

describe('local-only merge is a stable rrf sort', () => {
  it('holds for 400 seeded random hit sets', () => {
    const rand = mulberry32(0x5eed);
    for (let n = 0; n < 400; n++) {
      const k = 1 + Math.floor(rand() * 12);
      const size = Math.floor(rand() * (k + 1));
      const local = localHits(rand, size);
      const expected = [...local].sort((a, b) => b.rrf - a.rrf);
      expect(expandGlobalHits(mergeHits(local, [], k), new Map())).toEqual(expected);
    }
  });
});

describe('transport constants', () => {
  it('shared body limit equals the api middleware limit', () => {
    expect(RAG_SEARCH_BODY_LIMIT_BYTES).toBe(SANDBOX_BODY_LIMIT_BYTES);
  });
});

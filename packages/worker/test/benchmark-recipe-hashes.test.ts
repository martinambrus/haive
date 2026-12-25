import { sha256 } from '@haive/module-benchmarks/pack-codec';
import type { RagConnection } from '@haive/shared/rag';
import { describe, expect, it } from 'vitest';
import { recipeSourceHash } from '../src/benchmark/corpus-export.js';
import { decodeLexicalCorpus, decodeLexicalSnapshot } from '../src/benchmark/payloads.js';
import {
  EARLIER_CHUNKER_SOURCE_HASHES,
  RECIPE_SOURCE_HASHES,
} from '../src/benchmark/recipe-hashes.js';
import { restoreLexicalStore } from '../src/benchmark/retrieval-restore.js';
import { emptySnapshot, lexicalIndex } from './support/benchmark-corpus-objects.js';

/** The chunker before T919, which the stored packs were captured with. */
const BEFORE_T919 = '13fd30be087b0971e69c98be3606c9cbefab5b3c15471af8a34539ad003d9631';

describe('pinned lexical recipe source hashes', () => {
  it('equal the current collector and chunker sources (update recipe-hashes.ts when either changes)', async () => {
    expect(RECIPE_SOURCE_HASHES).toEqual({
      collector: await recipeSourceHash('_rag-collect.ts'),
      chunker: await recipeSourceHash('_rag-chunkers.ts'),
    });
  });

  it('holds one earlier chunker, proven against the pinned one', () => {
    // The proof compares those two chunker files. A chunker change ends it: compare again, or drop the
    // entry, before the second literal moves.
    expect([...EARLIER_CHUNKER_SOURCE_HASHES]).toEqual([BEFORE_T919]);
    expect(RECIPE_SOURCE_HASHES.chunker).toBe(
      '720035e595e61d2e82b87125701d13024c6c9eb23188a4ccbb63fa6a434d3e35',
    );
  });
});

describe('chunker hashes a lexical restore accepts', () => {
  const tree = { hash: sha256('source tree'), files: [] };
  // The store is reached only once the recipe is accepted, so reaching it is the accept signal.
  const admin = {
    mode: 'internal',
    embeddingDimensions: 4,
    pg: { begin: () => Promise.reject(new Error('store reached')) },
    close: async () => {},
  } as unknown as RagConnection;

  const restore = (chunkerSourceHash: string) => {
    const index = lexicalIndex();
    index.recipe.collectorSourceHash = RECIPE_SOURCE_HASHES.collector;
    index.recipe.chunkerSourceHash = chunkerSourceHash;
    return restoreLexicalStore({
      admin,
      corpus: decodeLexicalCorpus(index),
      snapshot: decodeLexicalSnapshot(emptySnapshot(tree.hash)),
      treeBefore: tree,
      repositoryId: '00000000-0000-4000-8000-000000000001',
    });
  };

  it('accepts the pinned chunker', async () => {
    await expect(restore(RECIPE_SOURCE_HASHES.chunker)).rejects.toThrow('store reached');
  });

  it('accepts the chunker the stored packs were captured with', async () => {
    await expect(restore(BEFORE_T919)).rejects.toThrow('store reached');
  });

  it('refuses a chunker it has no proof for', async () => {
    await expect(restore(sha256('unknown chunker'))).rejects.toThrow(/chunker source hash/);
  });

  it('reads the list: without its entry the same corpus refuses', async () => {
    const list = EARLIER_CHUNKER_SOURCE_HASHES as Set<string>;
    list.delete(BEFORE_T919);
    try {
      await expect(restore(BEFORE_T919)).rejects.toThrow(/chunker source hash/);
    } finally {
      list.add(BEFORE_T919);
    }
  });
});

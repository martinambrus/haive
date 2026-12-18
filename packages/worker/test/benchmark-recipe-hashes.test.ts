import { describe, expect, it } from 'vitest';
import { recipeSourceHash } from '../src/benchmark/corpus-export.js';
import { RECIPE_SOURCE_HASHES } from '../src/benchmark/recipe-hashes.js';

describe('pinned lexical recipe source hashes', () => {
  it('equal the current collector and chunker sources (update recipe-hashes.ts when either changes)', async () => {
    expect(RECIPE_SOURCE_HASHES).toEqual({
      collector: await recipeSourceHash('_rag-collect.ts'),
      chunker: await recipeSourceHash('_rag-chunkers.ts'),
    });
  });
});

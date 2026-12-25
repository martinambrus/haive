/** sha256 of the onboarding collector and chunker sources a lexical corpus recipe binds to.
 *  Pinned constants because a compiled worker has no `.ts` sources to hash, and restore must verify a
 *  snapshot there too. `test/benchmark-recipe-hashes.test.ts` pins them to the source files: when either
 *  file changes, update its hash here (earlier captured corpora then refuse to restore, as they must). */
export const RECIPE_SOURCE_HASHES = {
  collector: 'a75e1b3a7d57813cceaac6a8c7d6fdcdc5ddc0703be41625056af05be57d0a8d',
  chunker: '5a881b722a47c3534965b83168914ebfda16eea228b97f251215c764b402319a',
} as const;

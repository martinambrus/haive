/** sha256 of the onboarding collector and chunker sources a lexical corpus recipe binds to.
 *  Pinned constants because a compiled worker has no `.ts` sources to hash, and restore must verify a
 *  snapshot there too. `test/benchmark-recipe-hashes.test.ts` pins them to the source files: when either
 *  file changes, update its hash here (earlier captured corpora then refuse to restore, as they must). */
export const RECIPE_SOURCE_HASHES = {
  collector: 'a75e1b3a7d57813cceaac6a8c7d6fdcdc5ddc0703be41625056af05be57d0a8d',
  chunker: '92de6bf1a80b13638dfaa304334a07e6433ee1d6d786473b0a550c6620c34de2',
} as const;

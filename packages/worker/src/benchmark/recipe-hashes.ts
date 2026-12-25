/** sha256 of the onboarding collector and chunker sources a lexical corpus recipe binds to.
 *  Pinned constants because a compiled worker has no `.ts` sources to hash, and restore must verify a
 *  snapshot there too. `test/benchmark-recipe-hashes.test.ts` pins them to the source files: when either
 *  file changes, update its hash here (earlier captured corpora then refuse to restore, as they must,
 *  unless `EARLIER_CHUNKER_SOURCE_HASHES` names the chunker they were captured with). */
export const RECIPE_SOURCE_HASHES = {
  collector: 'a75e1b3a7d57813cceaac6a8c7d6fdcdc5ddc0703be41625056af05be57d0a8d',
  chunker: '720035e595e61d2e82b87125701d13024c6c9eb23188a4ccbb63fa6a434d3e35',
} as const;

/** VOLATILE: earlier chunkers that make the same chunks as the pinned one for real input, so the corpora
 *  captured with them stay usable. `13fd30be…` is the chunker before T919 made it linear. The two gave
 *  byte-identical chunks for 14,259 real files, for 32,279 more from public PHP, Ruby, Java and Rust
 *  projects and for the generated cases compared; they differ only past the limits T919 added, and
 *  where a PHP name runs into a Unicode space. Add an entry only with a proof of that kind against the
 *  pinned chunker, and when the chunker changes again, prove each entry against the new one or remove
 *  it. Removing one refuses the corpora captured with it. */
export const EARLIER_CHUNKER_SOURCE_HASHES: ReadonlySet<string> = new Set([
  '13fd30be087b0971e69c98be3606c9cbefab5b3c15471af8a34539ad003d9631',
]);

/** Whether a corpus recipe's chunker is usable where `current` is the pinned one. */
export const isAcceptedChunkerSource = (recorded: string, current: string): boolean =>
  recorded === current || EARLIER_CHUNKER_SOURCE_HASHES.has(recorded);

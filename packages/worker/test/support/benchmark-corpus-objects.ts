import { sha256 } from '@haive/module-benchmarks/pack-codec';
import { DEFAULT_RAG_SEARCH_CONFIG } from '@haive/shared/rag';
import { putObject } from '../../src/benchmark/manifest-inputs.js';

/** The v2 corpus index: recipe and settings only. */
export const lexicalIndex = () => ({
  version: 2,
  recipe: {
    version: 's4b-lexical-v1',
    collectorSourceHash: sha256('collector'),
    chunkerSourceHash: sha256('chunker'),
    textConfig: 'haive_english_verbatim_v1',
    postgresMajor: 18,
  },
  settings: { ...DEFAULT_RAG_SEARCH_CONFIG, lexicalOnly: true },
});

/** An empty snapshot bound to one source tree. */
export const emptySnapshot = (sourceTreeHash: string, over: Record<string, unknown> = {}) => ({
  role: 'initial',
  commit: 'a'.repeat(40),
  gitTree: 'b'.repeat(40),
  sourceTreeHash,
  files: [],
  chunks: [],
  ...over,
});

/** Stores the index and one snapshot object; equal snapshots land on the same object. */
export function putCorpus(objects: Map<string, Buffer>, snapshot: object) {
  return { corpus: putObject(objects, lexicalIndex()), snapshot: putObject(objects, snapshot) };
}

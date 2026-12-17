import { createHash } from 'node:crypto';
import {
  RAG_TABLE,
  RAG_TEXT_CONFIG_SQL,
  RAG_TSV_BACKFILL_PREDICATE,
  identifierTsvSentinelQuery,
  vectorLiteral,
  type RagConnection,
} from '@haive/shared/rag';
import { ensureRagSchema } from '../step-engine/steps/onboarding/_rag-connection.js';
import { recipeSourceHash } from './corpus-export.js';
import { assertCorpusSnapshot, type LexicalCorpus } from './payloads.js';

type Tree = Parameters<typeof assertCorpusSnapshot>[2];
type Row = {
  source_path: string;
  section_id: string;
  chunk_index: number;
  source_type: string;
  chunk_hash: string | null;
  content: string;
  repository_id: string | null;
};

const refuse = (check: string, detail?: string): never => {
  throw new Error(`lexical store restore refused: ${check}${detail ? ` (${detail})` : ''}`);
};
const byCodePoint = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
const keyOf = (path: string, section: string, index: number) => `${path}\0${section}\0${index}`;

/** A uuid derived from the snapshot id (sha256, version 5 and variant nibbles), so every restore agrees. */
export function lexicalRepositoryId(snapshotId: string): string {
  const b = createHash('sha256').update(`s4b-lexical-v1:${snapshotId}`).digest().subarray(0, 16);
  b[6] = (b[6]! & 0x0f) | 0x50;
  b[8] = (b[8]! & 0x3f) | 0x80;
  const h = b.toString('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

/** Restores one frozen snapshot into the caller's empty scratch store and proves it round-trips.
 *  Nothing is dropped on failure: the rows roll back and the caller owns the database. */
export async function restoreLexicalStore(input: {
  admin: RagConnection;
  corpus: LexicalCorpus;
  snapshotId: string;
  treeBefore: Tree;
  repositoryId: string;
  hashes?: { collector: string; chunker: string };
}): Promise<{ textConfig: LexicalCorpus['recipe']['textConfig']; rows: number }> {
  const { admin, corpus, repositoryId } = input;
  let snapshot: ReturnType<typeof assertCorpusSnapshot>;
  try {
    snapshot = assertCorpusSnapshot(corpus, input.snapshotId, input.treeBefore);
  } catch (err) {
    return refuse('snapshot binding', err instanceof Error ? err.message : undefined);
  }
  const hashes = input.hashes ?? {
    collector: await recipeSourceHash('_rag-collect.ts'),
    chunker: await recipeSourceHash('_rag-chunkers.ts'),
  };
  if (corpus.recipe.collectorSourceHash !== hashes.collector) refuse('collector source hash');
  if (corpus.recipe.chunkerSourceHash !== hashes.chunker) refuse('chunker source hash');

  const { usedPgvector } = await ensureRagSchema(admin);
  const resolved = await admin.pg.unsafe(`SELECT (${RAG_TEXT_CONFIG_SQL})::text AS config`);
  if (resolved[0]?.config !== corpus.recipe.textConfig)
    refuse('text config', `store resolves ${String(resolved[0]?.config)}`);

  const chunks = [...snapshot.chunks].sort(
    (a, b) =>
      byCodePoint(a.sourcePath, b.sourcePath) ||
      a.chunkIndex - b.chunkIndex ||
      byCodePoint(a.sectionId, b.sectionId),
  );
  const placeholder = Array<number>(admin.embeddingDimensions).fill(1);
  const column = usedPgvector ? 'vector' : 'embedding_json';
  const cast = usedPgvector ? 'vector' : 'jsonb';
  const value = usedPgvector ? vectorLiteral(placeholder) : JSON.stringify(placeholder);

  await admin.pg.begin(async (tx) => {
    const run = (statement: string, params: unknown[] = []) =>
      tx.unsafe(statement, params as never[]);
    for (const c of chunks)
      await run(
        `INSERT INTO ${RAG_TABLE} (task_id, repository_id, source_type, source_path, section_id, chunk_index, chunk_hash, content, ${column})
         VALUES (NULL, $1, $2, $3, $4, $5, $6, $7, $8::${cast})`,
        [
          repositoryId,
          c.sourceType,
          c.sourcePath,
          c.sectionId,
          c.chunkIndex,
          c.chunkHash,
          c.content,
          value,
        ],
      );
    const stored = (await run(
      `SELECT source_path, section_id, chunk_index, source_type, chunk_hash, content, repository_id::text AS repository_id FROM ${RAG_TABLE}`,
    )) as unknown as Row[];
    if (stored.length !== chunks.length)
      refuse('row count', `${stored.length} stored, ${chunks.length} frozen`);
    const frozen = new Map(chunks.map((c) => [keyOf(c.sourcePath, c.sectionId, c.chunkIndex), c]));
    for (const r of stored) {
      const c = frozen.get(keyOf(r.source_path, r.section_id, r.chunk_index));
      if (
        !c ||
        c.sourceType !== r.source_type ||
        c.chunkHash !== r.chunk_hash ||
        c.content !== r.content ||
        r.repository_id !== repositoryId
      )
        refuse('read-back', `${r.source_path}#${r.chunk_index}`);
    }
    const unstamped = await run(
      `SELECT count(*)::int AS n FROM ${RAG_TABLE} WHERE ${RAG_TSV_BACKFILL_PREDICATE}`,
      [identifierTsvSentinelQuery()],
    );
    if (unstamped[0]?.n !== 0) refuse('tsv sentinel', `${String(unstamped[0]?.n)} unstamped rows`);
  });
  return { textConfig: corpus.recipe.textConfig, rows: chunks.length };
}

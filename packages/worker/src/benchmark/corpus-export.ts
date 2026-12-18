import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { readFileNoFollow } from '@haive/shared/fs-safe';
import { KB_DIR } from '@haive/shared/knowledge-paths';
import { DEFAULT_RAG_SEARCH_CONFIG } from '@haive/shared/rag';
import { canonicalJson, sha256, type LimitOverrides } from '@haive/module-benchmarks/pack-codec';
import { chunkFileText, CODE_EXTENSIONS } from '../step-engine/steps/onboarding/_rag-chunkers.js';
import {
  CODE_COLLECT_DEPTH,
  KB_COLLECT_DEPTH,
  isCodePathEligible,
} from '../step-engine/steps/onboarding/_rag-collect.js';
import { readObject, type TreeSnapshot } from './manifest-inputs.js';
import { decodeLexicalCorpus, type LexicalCorpus } from './payloads.js';

export type LexicalSnapshot = LexicalCorpus['snapshots'][string];
type SourceType = 'code' | 'kb';

const CODE_EXTENSION_SET: ReadonlySet<string> = new Set(Object.keys(CODE_EXTENSIONS));
const ONBOARDING_DIR = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../step-engine/steps/onboarding',
);

const byPath = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

function sourceTypeOf(rel: string): SourceType | null {
  const depth = rel.split('/').length;
  if (rel.startsWith(`${KB_DIR}/`) && rel.endsWith('.md'))
    return depth <= KB_COLLECT_DEPTH + 1 ? 'kb' : null;
  return depth <= CODE_COLLECT_DEPTH + 1 && isCodePathEligible(rel, false, {}, CODE_EXTENSION_SET)
    ? 'code'
    : null;
}

export async function exportLexicalSnapshot(input: {
  anchor: string;
  unitId: string;
  role: LexicalSnapshot['role'];
  commit: string;
  gitTree: string;
  tree: Pick<TreeSnapshot, 'files' | 'hash'>;
  limits?: LimitOverrides;
}): Promise<LexicalSnapshot> {
  const files: LexicalSnapshot['files'] = [];
  const chunks: LexicalSnapshot['chunks'] = [];
  const sources = input.tree.files
    .map((file) => ({ file, sourceType: sourceTypeOf(file.path) }))
    .filter((s): s is { file: TreeSnapshot['files'][number]; sourceType: SourceType } =>
      Boolean(s.sourceType),
    )
    .sort((a, b) => byPath(a.file.path, b.file.path));
  for (const { file, sourceType } of sources) {
    const { data } = await readObject(input.anchor, file.path);
    if (sha256(data) !== file.sha256 || data.length !== file.bytes)
      throw new Error(`Moving source tree for unit ${input.unitId}`);
    const capped = chunkFileText(file.path, data.toString('utf8'), sourceType, []);
    if (!capped || capped.chunks.length === 0) continue;
    files.push({ path: file.path, sha256: file.sha256, bytes: file.bytes, sourceType });
    for (const chunk of capped.chunks)
      chunks.push({
        id: `c${sha256(canonicalJson([file.path, chunk.sectionId, chunk.chunkIndex])).slice(0, 40)}`,
        sourcePath: file.path,
        sectionId: chunk.sectionId,
        chunkIndex: chunk.chunkIndex,
        sourceType,
        content: chunk.content,
        chunkHash: chunk.chunkHash,
        metadata: {},
      });
  }
  const snapshot: LexicalSnapshot = {
    role: input.role,
    commit: input.commit,
    gitTree: input.gitTree,
    sourceTreeHash: input.tree.hash,
    files,
    chunks,
  };
  try {
    canonicalJson(snapshot, input.limits);
  } catch (err) {
    throw new Error(
      `Lexical corpus for unit ${input.unitId} exceeds the payload bounds: ${(err as Error).message}`,
      { cause: err },
    );
  }
  return snapshot;
}

export async function recipeSourceHash(name: string): Promise<string> {
  const read = await readFileNoFollow(ONBOARDING_DIR, name);
  if (!read) throw new Error('Corpus recipe needs a source checkout');
  return sha256(read.data);
}

export async function buildLexicalCorpus(input: {
  snapshots: Record<string, LexicalSnapshot>;
  textConfig: LexicalCorpus['recipe']['textConfig'];
  limits?: LimitOverrides;
}): Promise<LexicalCorpus> {
  const s = DEFAULT_RAG_SEARCH_CONFIG;
  return decodeLexicalCorpus(
    {
      version: 1,
      recipe: {
        version: 's4b-lexical-v1',
        collectorSourceHash: await recipeSourceHash('_rag-collect.ts'),
        chunkerSourceHash: await recipeSourceHash('_rag-chunkers.ts'),
        textConfig: input.textConfig,
        postgresMajor: 18,
      },
      settings: {
        candidatePool: s.candidatePool,
        rrfK: s.rrfK,
        denseFloor: s.denseFloor,
        codeDenseFloor: s.codeDenseFloor,
        topK: s.topK,
        denseWeight: s.denseWeight,
        lexWeight: s.lexWeight,
        runbookBoost: s.runbookBoost,
        lexicalOnly: true,
        knowledgeReserve: s.knowledgeReserve,
        knowledgeReserveRatio: s.knowledgeReserveRatio,
        identifierSearch: s.identifierSearch,
        identifierCandidates: s.identifierCandidates,
      },
      snapshots: input.snapshots,
    },
    input.limits,
  );
}

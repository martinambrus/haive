import { randomBytes } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { Socket } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { canonicalJson } from '@haive/module-benchmarks/pack-codec';
import { KB_DIR } from '@haive/shared/knowledge-paths';
const services = vi.hoisted(() => ({
  database: vi.fn(() => {
    throw new Error('Forbidden database');
  }),
  redis: vi.fn(() => {
    throw new Error('Forbidden Redis');
  }),
}));
vi.mock('postgres', () => ({ default: services.database }));
vi.mock('ioredis', () => ({ default: services.redis, Redis: services.redis }));
import { buildLexicalCorpus, exportLexicalSnapshot } from '../src/benchmark/corpus-export.js';
import { inspectTree } from '../src/benchmark/manifest-inputs.js';
import { assertCorpusSnapshot, decodeLexicalCorpus } from '../src/benchmark/payloads.js';
import {
  capChunks,
  chunkSection,
  contextHeader,
  extractCodeSections,
  extractMarkdownSections,
  fileBudget,
  type RagChunk,
} from '../src/step-engine/steps/onboarding/_rag-chunkers.js';
import { collectCodeFiles } from '../src/step-engine/steps/onboarding/_rag-collect.js';

const COMMIT = 'a'.repeat(40);
const TREE = 'b'.repeat(40);
const KB_FILE = `${KB_DIR}/runbook.md`;
const PHP = `<?php
namespace Demo;

class Ledger
{
    public function reserve(int $copies): int
    {
        return $copies - 1;
    }

    public function release(int $copies): int
    {
        return $copies + 1;
    }
}
`;
const MD = `# Ledger guide

Reservations lower the copy count.

## Release

Releasing adds a copy back.
`;
const SMALL_PHP = `<?php
function tiny() { return 1; }
`;
const files = (canary: string): Record<string, string> => ({
  'src/Ledger.php': PHP,
  'src/Tiny.php': SMALL_PHP,
  'src/canary.js': `export function note() {\n  return '${canary}';\n}\n`,
  [KB_FILE]: MD,
  'docs/outside.md': MD,
  'vendor/lib/Dep.php': PHP,
  'node_modules/pkg/index.js': 'module.exports = 1;\n',
  'web/app.min.js': 'var a=1;\n',
  'notes.txt': 'plain notes\n',
  'data/blob.json': '{"a":1}\n',
});

const roots: string[] = [];
async function checkout(canary = 'canary-in-checkout'): Promise<string> {
  const root = await mkdtemp(path.join(tmpdir(), 'haive-corpus-'));
  roots.push(root);
  for (const [rel, text] of Object.entries(files(canary))) {
    await mkdir(path.dirname(path.join(root, rel)), { recursive: true });
    await writeFile(path.join(root, rel), text);
  }
  return root;
}
const exportUnit = async (root: string, limits?: { jsonBytes: number }) =>
  exportLexicalSnapshot({
    anchor: root,
    unitId: 'unit-a',
    role: 'initial',
    commit: COMMIT,
    gitTree: TREE,
    tree: await inspectTree(root),
    limits,
  });
afterAll(async () => {
  for (const root of roots) await rm(root, { recursive: true, force: true });
});

describe('lexical corpus export', () => {
  let root: string;
  beforeAll(async () => {
    root = await checkout();
  });

  it('binds a snapshot to its own tree and refuses a wrong or changed one', async () => {
    const tree = await inspectTree(root);
    const snapshot = await exportUnit(root);
    const corpus = await buildLexicalCorpus({
      snapshots: { 'unit-a': snapshot },
      textConfig: 'haive_english_unaccent_v1',
    });
    expect(assertCorpusSnapshot(corpus, 'unit-a', tree)).toBe(corpus.snapshots['unit-a']);
    expect(() => assertCorpusSnapshot(corpus, 'unit-a', { ...tree, hash: 'f'.repeat(64) })).toThrow(
      /Mixed\/missing/,
    );
    expect(() => assertCorpusSnapshot(corpus, 'unit-b', tree)).toThrow(/Mixed\/missing/);
    const changed = tree.files.map((f) =>
      f.path === 'src/Ledger.php' ? { ...f, sha256: 'e'.repeat(64) } : f,
    );
    expect(() => assertCorpusSnapshot(corpus, 'unit-a', { ...tree, files: changed })).toThrow(
      /Mixed\/missing/,
    );
    await writeFile(path.join(root, 'src/Ledger.php'), `${PHP}// edited\n`);
    try {
      expect(() => assertCorpusSnapshot(corpus, 'unit-a', tree)).not.toThrow();
      const edited = await inspectTree(root);
      expect(() => assertCorpusSnapshot(corpus, 'unit-a', edited)).toThrow(/Mixed\/missing/);
    } finally {
      await writeFile(path.join(root, 'src/Ledger.php'), PHP);
    }
  });

  it('refuses a source whose chunks were dropped and a corrupt chunk hash', async () => {
    const snapshot = await exportUnit(root);
    const corpusOf = (s: typeof snapshot) => ({
      version: 1,
      recipe: {
        version: 's4b-lexical-v1',
        collectorSourceHash: 'c'.repeat(64),
        chunkerSourceHash: 'd'.repeat(64),
        textConfig: 'haive_english_unaccent_v1',
        postgresMajor: 18,
      },
      settings: {
        candidatePool: 50,
        rrfK: 60,
        denseFloor: 0.3,
        codeDenseFloor: 0.2,
        topK: 8,
        denseWeight: 0.7,
        lexWeight: 0.3,
        runbookBoost: 1,
        lexicalOnly: true,
        knowledgeReserve: 2,
        knowledgeReserveRatio: 0.75,
        identifierSearch: true,
        identifierCandidates: 3,
      },
      snapshots: { 'unit-a': s },
    });
    expect(() => decodeLexicalCorpus(corpusOf(snapshot))).not.toThrow();
    const tiny = snapshot.chunks.filter((c) => c.sourcePath === 'src/Tiny.php');
    expect(tiny).toHaveLength(1);
    expect(() =>
      decodeLexicalCorpus(
        corpusOf({ ...snapshot, chunks: snapshot.chunks.filter((c) => c !== tiny[0]) }),
      ),
    ).toThrow(/Missing corpus source chunks/);
    expect(() =>
      decodeLexicalCorpus(
        corpusOf({
          ...snapshot,
          chunks: snapshot.chunks.map((c, i) =>
            i === 0 ? { ...c, chunkHash: '0'.repeat(64) } : c,
          ),
        }),
      ),
    ).toThrow(/Corrupt corpus chunk hash/);
  });

  it('never carries a key object held outside the checkout, but does carry checkout text', async () => {
    const keyCanary = `key-${randomBytes(12).toString('hex')}`;
    const checkoutCanary = `src-${randomBytes(12).toString('hex')}`;
    const keyDir = await mkdtemp(path.join(tmpdir(), 'haive-corpus-key-'));
    roots.push(keyDir);
    await writeFile(path.join(keyDir, 'key.bin'), Buffer.from(keyCanary));
    const repo = await checkout(checkoutCanary);
    const corpus = await buildLexicalCorpus({
      snapshots: { 'unit-a': await exportUnit(repo) },
      textConfig: 'haive_english_verbatim_v1',
    });
    const bytes = canonicalJson(corpus);
    expect(bytes).toContain(checkoutCanary);
    expect(bytes).not.toContain(keyCanary);
  });

  it('chunks exactly as the production composition does and shares its code', async () => {
    const snapshot = await exportUnit(root);
    const production = (rel: string, text: string, kb: boolean): RagChunk[] => {
      const sections = kb ? extractMarkdownSections(text, rel) : extractCodeSections(text, rel);
      const built = sections.flatMap((s) =>
        chunkSection(s, { header: contextHeader(rel, s.breadcrumb) }),
      );
      return capChunks(built, fileBudget(rel, kb ? 'kb' : 'code', []).maxChunks).chunks;
    };
    for (const [rel, text, kb] of [
      [KB_FILE, MD, true],
      ['src/Ledger.php', PHP, false],
    ] as const) {
      const exported = snapshot.chunks
        .filter((c) => c.sourcePath === rel)
        .map(({ sectionId, chunkIndex, content, chunkHash }) => ({
          sectionId,
          chunkIndex,
          content,
          chunkHash,
        }));
      expect(exported.length).toBeGreaterThan(0);
      expect(exported).toEqual(production(rel, text, kb));
    }
    const populate = await readFile(
      new URL('../src/step-engine/steps/onboarding/10-rag-populate.ts', import.meta.url),
      'utf8',
    );
    expect(populate).toContain("chunkFileText(file.relPath, text, 'kb', ownPaths)");
    expect(populate).toContain("chunkFileText(file.relPath, text, 'code', ownPaths)");
    expect(populate).not.toMatch(/extract(Markdown|Code)Sections\(/);
    const collect = await readFile(
      new URL('../src/step-engine/steps/onboarding/_rag-collect.ts', import.meta.url),
      'utf8',
    );
    expect(collect).toContain('isCodePathEligible(rel, isDir, opts, codeExts)');
  });

  it('exports only what production collects, plus the overlay KB docs', async () => {
    const snapshot = await exportUnit(root);
    const paths = snapshot.files.map((f) => f.path);
    expect(paths).toEqual([KB_FILE, 'src/Ledger.php', 'src/Tiny.php', 'src/canary.js']);
    expect(snapshot.files.find((f) => f.path === KB_FILE)?.sourceType).toBe('kb');
    expect(snapshot.chunks.every((c) => paths.includes(c.sourcePath))).toBe(true);
    expect(paths.filter((p) => p !== KB_FILE)).toEqual(await collectCodeFiles(root));
  });

  it('is byte-identical across two fresh copies', async () => {
    const make = async () => {
      const copy = await checkout();
      return canonicalJson(
        await buildLexicalCorpus({
          snapshots: { 'unit-a': await exportUnit(copy) },
          textConfig: 'haive_english_unaccent_v1',
        }),
      );
    };
    expect(await make()).toBe(await make());
  });

  it('touches no network, database or Redis', async () => {
    const fetch = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('Forbidden network'));
    const connect = vi.spyOn(Socket.prototype, 'connect').mockImplementation(() => {
      throw new Error('Forbidden socket');
    });
    try {
      await buildLexicalCorpus({
        snapshots: { 'unit-a': await exportUnit(root) },
        textConfig: 'haive_english_unaccent_v1',
      });
      expect(fetch).not.toHaveBeenCalled();
      expect(connect).not.toHaveBeenCalled();
      for (const service of Object.values(services)) expect(service).not.toHaveBeenCalled();
    } finally {
      fetch.mockRestore();
      connect.mockRestore();
    }
  });

  it('refuses, naming the unit, when the snapshot exceeds the payload bounds', async () => {
    await expect(exportUnit(root, { jsonBytes: 300 })).rejects.toThrow(/unit unit-a/);
    await expect(exportUnit(root)).resolves.toBeTruthy();
  });
});

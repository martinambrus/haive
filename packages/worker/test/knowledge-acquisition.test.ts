import {
  fencedAgentBlock as quoteData,
  REPO_IS_DATA_ACTING_LINES as guard,
} from '../src/step-engine/steps/_untrusted-repo.js';
import { randomBytes } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { chown, mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Database } from '@haive/database';
import { logger } from '@haive/shared';
import type { StepContext } from '../src/step-engine/step-definition.js';
import {
  knowledgeAcquisitionStep,
  parseKbEntries,
  parseKbPlacements,
  parseKbUpdates,
} from '../src/step-engine/steps/onboarding/08-knowledge-acquisition.js';

type KnowledgeDetect = Parameters<typeof knowledgeAcquisitionStep.apply>[1]['detected'];

/** The detect payload apply() is handed. These cases vary only the stack; the rest is
 *  what detect reports for a repository it could learn nothing more about. */
function detectedStack(framework: string | null, language: string | null): KnowledgeDetect {
  return {
    framework,
    frameworkMajor: null,
    language,
    projectName: null,
    phpMajor: null,
    nodeMajor: null,
    database: null,
    dbMajor: null,
    packages: [],
    customCode: { include: [], exclude: [] },
  };
}

let tmpRoot: string;

beforeEach(async () => {
  tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'haive-kb-'));
});

afterEach(async () => {
  await rm(tmpRoot, { recursive: true, force: true }).catch(() => {});
});

function makeCtx(repo: string): StepContext {
  return {
    taskId: 't1',
    taskStepId: 'ts1',
    userId: 'u1',
    repoPath: repo,
    workspacePath: repo,
    cliProviderId: null,
    db: noRowsDb(),
    logger: logger.child({ test: 'knowledge-acquisition' }),
    emitProgress: async () => {},
    sandboxWorkdir: '/haive/workdir',
    round: 0,
    signal: new AbortController().signal,
    throwIfCancelled: () => {},
  };
}

/** Minimal `db` for apply(): it resolves the run's start time to decide whether a staged
 *  body predates the attempt that declared it. No rows means no cutoff, which is the
 *  behaviour these cases want. */
function noRowsDb(): Database {
  const chain = {
    from: () => chain,
    where: () => chain,
    orderBy: () => chain,
    limit: async () => [] as unknown[],
  };
  return { select: () => chain } as unknown as Database;
}

describe('parseKbEntries', () => {
  it('parses a single JSON fenced block into an entry', () => {
    const raw = [
      'Some preamble',
      '```json',
      JSON.stringify({
        id: 'testing',
        title: 'Testing',
        sections: [{ heading: 'Framework', body: 'Vitest is used.' }],
      }),
      '```',
      'trailing prose',
    ].join('\n');
    const entries = parseKbEntries(raw);
    expect(entries).toHaveLength(1);
    expect(entries[0]!.id).toBe('testing');
    expect(entries[0]!.sections[0]!.heading).toBe('Framework');
  });

  it('parses multiple fenced blocks', () => {
    const raw = [
      '```json',
      JSON.stringify({
        id: 'testing',
        title: 'Testing',
        sections: [{ heading: 'a', body: 'b' }],
      }),
      '```',
      '```json',
      JSON.stringify({
        id: 'deployment',
        title: 'Deployment',
        sections: [{ heading: 'c', body: 'd' }],
      }),
      '```',
    ].join('\n');
    const entries = parseKbEntries(raw);
    expect(entries.map((e) => e.id)).toEqual(['testing', 'deployment']);
  });

  it('parses { entries: [...] } wrapper', () => {
    const raw = [
      '```json',
      JSON.stringify({
        entries: [
          { id: 'arch', title: 'Architecture', sections: [{ heading: 'a', body: 'b' }] },
          { id: 'db', title: 'Database', sections: [{ heading: 'c', body: 'd' }] },
        ],
      }),
      '```',
    ].join('\n');
    const entries = parseKbEntries(raw);
    expect(entries).toHaveLength(2);
    expect(entries.map((e) => e.id)).toEqual(['arch', 'db']);
  });

  it('accepts an array of entries as object input', () => {
    const entries = parseKbEntries([
      {
        id: 'testing',
        title: 'Testing',
        sections: [{ heading: 'a', body: 'b' }],
      },
    ]);
    expect(entries).toHaveLength(1);
  });

  it('accepts entries with optional confidence and sourceFiles', () => {
    const entries = parseKbEntries([
      {
        id: 'arch',
        title: 'Architecture',
        sections: [{ heading: 'a', body: 'b' }],
        confidence: 'high',
        sourceFiles: ['src/index.ts'],
      },
    ]);
    expect(entries).toHaveLength(1);
    expect(entries[0]!.id).toBe('arch');
  });

  it('unwraps Claude Code { result: "..." } wrapper', () => {
    const inner = [
      '```json',
      JSON.stringify({
        entries: [{ id: 'x', title: 'X', sections: [{ heading: 'a', body: 'b' }] }],
      }),
      '```',
    ].join('\n');
    const entries = parseKbEntries({ result: inner });
    expect(entries).toHaveLength(1);
  });

  it('returns empty array for null, undefined, or malformed input', () => {
    expect(parseKbEntries(null)).toEqual([]);
    expect(parseKbEntries(undefined)).toEqual([]);
    expect(parseKbEntries('```json\n{not valid json}\n```')).toEqual([]);
  });

  it('parses entries from a fence body that has no closing ```', () => {
    // Defends against API responses truncated mid-stream — JSON itself remains
    // valid (closing braces present) but the markdown fence is unterminated.
    const body = JSON.stringify({
      entries: [
        {
          id: 'arch',
          title: 'Architecture',
          sections: [{ heading: 'Module', body: 'layered' }],
        },
      ],
    });
    const raw = '```json\n' + body;
    const entries = parseKbEntries(raw);
    expect(entries).toHaveLength(1);
    expect(entries[0]!.id).toBe('arch');
  });

  it('does not throw on a mid-string truncation; jsonrepair may salvage partial entries', () => {
    // True mid-string truncation: no closing fence and JSON is broken.
    // Old behavior was an empty array; with jsonrepair the parser may now
    // recover a single partial entry. Either outcome is acceptable — what
    // matters is that the parser does not throw.
    const raw =
      '```json\n{"entries":[{"id":"arch","title":"Arch","sections":[{"heading":"a","body":"unfini';
    expect(() => parseKbEntries(raw)).not.toThrow();
    const result = parseKbEntries(raw);
    if (result.length > 0) {
      expect(result[0]!.id).toBe('arch');
    }
  });
});

describe('knowledgeAcquisitionStep.apply', () => {
  it('refuses and logs a selected topic entry whose raw model ID names git data', async () => {
    const ctx = makeCtx(tmpRoot);
    const warn = vi.spyOn(ctx.logger, 'warn').mockImplementation(() => {});
    const refusedId = '.git/hooks/x';
    const out = await knowledgeAcquisitionStep.apply(ctx, {
      iteration: 0,
      previousIterations: [],
      detected: detectedStack(null, null),
      formValues: { selectedTopics: [refusedId, 'safe-topic'] },
      llmOutput: {
        entries: [refusedId, 'safe-topic'].map((id) => ({
          id,
          title: id,
          sections: [{ heading: 'Topic', body: 'Model supplied content.' }],
        })),
      },
    });
    expect.soft(out.written.map((w) => w.id)).toEqual(['safe-topic']);
    await expect(
      stat(path.join(tmpRoot, '.haive-data/knowledge_base', `${refusedId}.md`)),
    ).rejects.toThrow();
    expect(warn).toHaveBeenCalledWith(
      { taskStepId: ctx.taskStepId, reason: 'path names git data' },
      'kb gap entry refused',
    );
  });

  it('does not update or move existing KB paths that name git data', async () => {
    const rel = '.GIT./hooks/keep.md';
    await mkdir(path.join(tmpRoot, '.haive-data/knowledge_base/.GIT./hooks'), { recursive: true });
    await writeFile(path.join(tmpRoot, '.haive-data/knowledge_base', rel), '# Keep\noriginal');
    const out = await knowledgeAcquisitionStep.apply(makeCtx(tmpRoot), {
      iteration: 0,
      previousIterations: [],
      detected: detectedStack(null, null),
      formValues: {},
      llmOutput: {
        updates: [{ path: rel, title: 'Changed', sections: [{ heading: 'X', body: 'overwrite' }] }],
      },
    });
    expect(await readFile(path.join(tmpRoot, '.haive-data/knowledge_base', rel), 'utf8')).toBe(
      '# Keep\noriginal',
    );
    expect(out.written).toEqual([]);
  });
  it('writes LLM entries as markdown when selected', async () => {
    const ctx = makeCtx(tmpRoot);
    const raw = [
      '```json',
      JSON.stringify({
        entries: [
          {
            id: 'architecture',
            title: 'Architecture',
            confidence: 'high',
            sourceFiles: ['src/index.ts', 'src/app.ts'],
            sections: [
              { heading: 'Module structure', body: 'Uses layered architecture.' },
              { heading: 'Dependency injection', body: 'Constructor-based DI throughout.' },
            ],
          },
          {
            id: 'testing-strategy',
            title: 'Testing Strategy',
            confidence: 'medium',
            sourceFiles: ['vitest.config.ts'],
            sections: [{ heading: 'Framework', body: 'Vitest drives unit tests.' }],
          },
        ],
      }),
      '```',
    ].join('\n');
    const result = await knowledgeAcquisitionStep.apply(ctx, {
      iteration: 0,
      previousIterations: [],
      detected: detectedStack('nodejs', 'typescript'),
      formValues: { selectedTopics: ['architecture'] },
      llmOutput: raw,
    });
    expect(result.llmAvailable).toBe(true);
    expect(result.written).toHaveLength(1);
    expect(result.written[0]!.source).toBe('llm');
    const md = await readFile(
      path.join(tmpRoot, '.haive-data', 'knowledge_base', 'architecture.md'),
      'utf8',
    );
    expect(md).toContain('# Architecture');
    expect(md).toContain('## Module structure');
    expect(md).toContain('Uses layered architecture.');
    expect(md).toContain('## Source files');
    expect(md).toContain('`src/index.ts`');
  });

  it('writes stub files from manual topics when LLM unavailable', async () => {
    const ctx = makeCtx(tmpRoot);
    const result = await knowledgeAcquisitionStep.apply(ctx, {
      iteration: 0,
      previousIterations: [],
      detected: detectedStack(null, null),
      formValues: { manualTopics: 'Testing strategy\nDeployment' },
      llmOutput: null,
    });
    expect(result.llmAvailable).toBe(false);
    expect(result.written).toHaveLength(2);
    expect(result.written[0]!.source).toBe('stub');
    const md = await readFile(
      path.join(tmpRoot, '.haive-data', 'knowledge_base', 'testing-strategy.md'),
      'utf8',
    );
    expect(md).toContain('# Testing strategy');
    expect(md).toContain('LLM synthesis was skipped');
  });

  it('writes nothing when no topics selected or entered', async () => {
    const ctx = makeCtx(tmpRoot);
    const result = await knowledgeAcquisitionStep.apply(ctx, {
      iteration: 0,
      previousIterations: [],
      detected: detectedStack(null, null),
      formValues: {},
      llmOutput: null,
    });
    expect(result.written).toHaveLength(0);
  });

  it('filters to only selected LLM entries', async () => {
    const ctx = makeCtx(tmpRoot);
    const entries = [
      { id: 'a', title: 'A', sections: [{ heading: 'x', body: 'y' }] },
      { id: 'b', title: 'B', sections: [{ heading: 'x', body: 'y' }] },
      { id: 'c', title: 'C', sections: [{ heading: 'x', body: 'y' }] },
    ];
    const result = await knowledgeAcquisitionStep.apply(ctx, {
      iteration: 0,
      previousIterations: [],
      detected: detectedStack(null, null),
      formValues: { selectedTopics: ['a', 'c'] },
      llmOutput: entries,
    });
    expect(result.written.map((w) => w.id)).toEqual(['a', 'c']);
  });
});

describe('knowledgeAcquisitionStep.apply — a page whose name is a link', () => {
  // The probe this replaced was `stat`-based, so it read a DANGLING link as ABSENT and the write
  // then landed on whatever the link named, outside the knowledge base. `create-exclusive` answers
  // EEXIST for any existing entry, a dangling link included, so the page is skipped and the target
  // is never created.
  const linkNamed = async (rel: string, target: string): Promise<void> => {
    const kbDir = path.join(tmpRoot, '.haive-data', 'knowledge_base');
    await mkdir(kbDir, { recursive: true });
    await symlink(target, path.join(kbDir, rel));
  };

  it('does not write a stub through a dangling link, and writes the topics beside it', async () => {
    const outside = path.join(tmpRoot, 'outside-stub.md');
    await linkNamed('testing-strategy.md', outside);

    const result = await knowledgeAcquisitionStep.apply(makeCtx(tmpRoot), {
      iteration: 0,
      previousIterations: [],
      detected: detectedStack(null, null),
      formValues: { manualTopics: 'Testing strategy\nDeployment' },
      llmOutput: null,
    });

    // Nothing was written through the link — its target was never created.
    await expect(stat(outside)).rejects.toThrow();
    // The blocked topic is not claimed as written; the one beside it still is, so this is a
    // per-page refusal rather than a loop that gave up.
    expect(result.written.map((w) => w.id)).toEqual(['deployment']);
  });

  it('does not write an LLM gap entry through a dangling link', async () => {
    const outside = path.join(tmpRoot, 'outside-entry.md');
    await linkNamed('architecture.md', outside);

    const raw = [
      '```json',
      JSON.stringify({
        entries: [
          {
            id: 'architecture',
            title: 'Architecture',
            sections: [{ heading: 'Module structure', body: 'Layered architecture.' }],
          },
        ],
      }),
      '```',
    ].join('\n');

    const result = await knowledgeAcquisitionStep.apply(makeCtx(tmpRoot), {
      iteration: 0,
      previousIterations: [],
      detected: detectedStack(null, null),
      formValues: { selectedTopics: ['architecture'] },
      llmOutput: raw,
    });

    await expect(stat(outside)).rejects.toThrow();
    expect(result.written).toHaveLength(0);
  });
});

describe('parseKbPlacements', () => {
  it('parses placements from a fenced JSON object', () => {
    const raw = [
      '```json',
      JSON.stringify({
        entries: [],
        placements: [
          { path: 'old/arch.md', canonical: 'ARCHITECTURE' },
          { path: 'old/pty.md', category: 'tech_pattern', tech: 'node-pty' },
        ],
      }),
      '```',
    ].join('\n');
    const out = parseKbPlacements(raw);
    expect(out).toHaveLength(2);
    expect(out[0]!.path).toBe('old/arch.md');
  });

  it('drops malformed placement items and returns [] when none are present', () => {
    expect(parseKbPlacements(null)).toEqual([]);
    const raw = [
      '```json',
      JSON.stringify({ placements: [{ nope: 1 }, { path: 'a.md' }] }),
      '```',
    ].join('\n');
    expect(parseKbPlacements(raw)).toHaveLength(1);
  });
});

// A legacy page imported under `legacy/` has its content folded into the page that
// displaced it, and then nothing referenced it — so it lingered as a duplicate of knowledge
// now living in the merged page. `mergedFrom` is how the agent says which ones it absorbed.
describe('knowledgeAcquisitionStep.apply — merged legacy sources', () => {
  async function seedLegacy(kbDir: string): Promise<void> {
    await mkdir(path.join(kbDir, 'legacy'), { recursive: true });
    await writeFile(path.join(kbDir, 'ARCHITECTURE.md'), '# Architecture\n\nFresh.\n', 'utf8');
    await writeFile(
      path.join(kbDir, 'legacy', 'ARCHITECTURE.md'),
      '# Architecture\n\nAccumulated.\n',
      'utf8',
    );
  }

  function updateRaw(mergedFrom: string[] | undefined): string {
    return [
      '```json',
      JSON.stringify({
        entries: [],
        updates: [
          {
            path: 'ARCHITECTURE.md',
            title: 'Architecture',
            canonical: 'ARCHITECTURE',
            ...(mergedFrom ? { mergedFrom } : {}),
            sections: [{ heading: 'Overview', body: 'Fresh plus accumulated.' }],
          },
        ],
      }),
      '```',
    ].join('\n');
  }

  it('deletes the legacy copy it folded in, and only after the merged page is written', async () => {
    const ctx = makeCtx(tmpRoot);
    const kbDir = path.join(tmpRoot, '.haive-data', 'knowledge_base');
    await seedLegacy(kbDir);

    const out = await knowledgeAcquisitionStep.apply(ctx, {
      iteration: 0,
      previousIterations: [],
      detected: detectedStack(null, null),
      formValues: { selectedTopics: [] },
      llmOutput: updateRaw(['legacy/ARCHITECTURE.md']),
    });

    expect(out.mergedRemoved).toEqual(['legacy/ARCHITECTURE.md']);
    await expect(stat(path.join(kbDir, 'legacy', 'ARCHITECTURE.md'))).rejects.toThrow();
    // The merged page is there, carrying the folded content.
    expect(await readFile(path.join(kbDir, 'ARCHITECTURE.md'), 'utf8')).toContain(
      'Fresh plus accumulated',
    );
  });

  it('records the merged page even when deleting a folded-in source then fails', async () => {
    const ctx = makeCtx(tmpRoot);
    const kbDir = path.join(tmpRoot, '.haive-data', 'knowledge_base');
    await seedLegacy(kbDir);
    const elsewhere = path.join(tmpRoot, 'elsewhere');
    await mkdir(elsewhere, { recursive: true });
    await writeFile(path.join(elsewhere, 'X.md'), '# X\n', 'utf8');
    await symlink(elsewhere, path.join(kbDir, 'legacy', 'sub'));

    const out = await knowledgeAcquisitionStep.apply(ctx, {
      iteration: 0,
      previousIterations: [],
      detected: detectedStack(null, null),
      formValues: { selectedTopics: [] },
      llmOutput: updateRaw(['legacy/sub/X.md']),
    });

    expect(out.written.map((w) => w.filePath)).toContain(path.join(kbDir, 'ARCHITECTURE.md'));
    expect(await readFile(path.join(elsewhere, 'X.md'), 'utf8')).toBe('# X\n');
  });

  it('leaves the legacy copy alone when the agent reports no merge', async () => {
    const ctx = makeCtx(tmpRoot);
    const kbDir = path.join(tmpRoot, '.haive-data', 'knowledge_base');
    await seedLegacy(kbDir);

    const out = await knowledgeAcquisitionStep.apply(ctx, {
      iteration: 0,
      previousIterations: [],
      detected: detectedStack(null, null),
      formValues: { selectedTopics: [] },
      llmOutput: updateRaw(undefined),
    });

    expect(out.mergedRemoved).toBeUndefined();
    expect(await readFile(path.join(kbDir, 'legacy', 'ARCHITECTURE.md'), 'utf8')).toContain(
      'Accumulated',
    );
  });

  // `mergedFrom` is agent-supplied, so this restriction is the whole safety of the feature:
  // without it, a model naming any KB page — or the very page it just wrote — has it deleted.
  it('refuses to delete a reported path outside the legacy import dir', async () => {
    const ctx = makeCtx(tmpRoot);
    const kbDir = path.join(tmpRoot, '.haive-data', 'knowledge_base');
    await seedLegacy(kbDir);
    await writeFile(path.join(kbDir, 'BUSINESS_LOGIC.md'), '# BL\n\nKeep me.\n', 'utf8');

    const out = await knowledgeAcquisitionStep.apply(ctx, {
      iteration: 0,
      previousIterations: [],
      detected: detectedStack(null, null),
      formValues: { selectedTopics: [] },
      llmOutput: updateRaw(['BUSINESS_LOGIC.md', 'ARCHITECTURE.md', '../../etc/passwd']),
    });

    expect(out.mergedRemoved).toBeUndefined();
    expect(await readFile(path.join(kbDir, 'BUSINESS_LOGIC.md'), 'utf8')).toContain('Keep me');
    // Including the page the update itself just wrote.
    expect(await readFile(path.join(kbDir, 'ARCHITECTURE.md'), 'utf8')).toContain('accumulated');
  });
});

describe('knowledgeAcquisitionStep.apply — existing KB reuse', () => {
  it('logs only the count of unknown model paths and keeps them in the result', async () => {
    const ctx = makeCtx(tmpRoot);
    const warn = vi.spyOn(ctx.logger, 'warn').mockImplementation(() => {});
    const unknown = randomBytes(16).toString('hex') + '.md';
    const result = await knowledgeAcquisitionStep.apply(ctx, {
      iteration: 0,
      previousIterations: [],
      detected: detectedStack(null, null),
      formValues: {},
      llmOutput: { placements: [{ path: unknown }] },
    });
    expect(result.unknownPaths).toEqual([unknown]);
    expect(JSON.stringify(warn.mock.calls)).not.toContain(unknown);
    expect(warn).toHaveBeenCalledWith(
      { count: 1 },
      expect.stringContaining('reported existing-file paths'),
    );
  });

  it('re-places an existing file into its canonical slot (verbatim) and fills gaps', async () => {
    const ctx = makeCtx(tmpRoot);
    const kbDir = path.join(tmpRoot, '.haive-data', 'knowledge_base');
    await mkdir(kbDir, { recursive: true });
    const original = '# Legacy Architecture\n\nHand-written notes.\n';
    await writeFile(path.join(kbDir, 'old-arch.md'), original, 'utf8');
    const raw = [
      '```json',
      JSON.stringify({
        entries: [
          {
            id: 'deployment',
            title: 'Deployment',
            canonical: 'DEPLOYMENT',
            sections: [{ heading: 'CI', body: 'GitHub Actions.' }],
          },
        ],
        placements: [{ path: 'old-arch.md', canonical: 'ARCHITECTURE' }],
      }),
      '```',
    ].join('\n');
    const result = await knowledgeAcquisitionStep.apply(ctx, {
      iteration: 0,
      previousIterations: [],
      detected: detectedStack(null, null),
      formValues: { selectedTopics: ['deployment'] },
      llmOutput: raw,
    });
    // existing file moved verbatim to ARCHITECTURE.md, source removed
    expect(await readFile(path.join(kbDir, 'ARCHITECTURE.md'), 'utf8')).toBe(original);
    await expect(readFile(path.join(kbDir, 'old-arch.md'), 'utf8')).rejects.toThrow();
    // gap entry written
    expect(await readFile(path.join(kbDir, 'DEPLOYMENT.md'), 'utf8')).toContain('# Deployment');
    // index lists both
    const index = await readFile(path.join(kbDir, 'INDEX.md'), 'utf8');
    expect(index).toContain('ARCHITECTURE.md');
    expect(index).toContain('DEPLOYMENT.md');
    expect(result.written.some((w) => w.source === 'existing')).toBe(true);
    expect(result.removedPaths).toEqual(['.haive-data/knowledge_base/old-arch.md']);
  });

  it('never overwrites an existing file when a gap entry targets the same slot', async () => {
    const ctx = makeCtx(tmpRoot);
    const kbDir = path.join(tmpRoot, '.haive-data', 'knowledge_base');
    await mkdir(kbDir, { recursive: true });
    const kept = '# Kept\n\nOriginal, do not clobber.\n';
    await writeFile(path.join(kbDir, 'ARCHITECTURE.md'), kept, 'utf8');
    const raw = [
      '```json',
      JSON.stringify({
        entries: [
          {
            id: 'arch',
            title: 'Arch',
            canonical: 'ARCHITECTURE',
            sections: [{ heading: 'x', body: 'regenerated content' }],
          },
        ],
        placements: [],
      }),
      '```',
    ].join('\n');
    await knowledgeAcquisitionStep.apply(ctx, {
      iteration: 0,
      previousIterations: [],
      detected: detectedStack(null, null),
      formValues: { selectedTopics: ['arch'] },
      llmOutput: raw,
    });
    expect(await readFile(path.join(kbDir, 'ARCHITECTURE.md'), 'utf8')).toBe(kept);
  });
});

describe('parseKbUpdates', () => {
  it('parses updates (improved content for stale files) from a fenced JSON object', () => {
    const raw = [
      '```json',
      JSON.stringify({
        entries: [],
        updates: [
          {
            path: 'old/arch.md',
            title: 'Architecture',
            canonical: 'ARCHITECTURE',
            sections: [{ heading: 'Modules', body: 'Updated layering.' }],
          },
        ],
      }),
      '```',
    ].join('\n');
    const out = parseKbUpdates(raw);
    expect(out).toHaveLength(1);
    expect(out[0]!.path).toBe('old/arch.md');
    expect(out[0]!.sections[0]!.heading).toBe('Modules');
  });

  it('drops update items missing path/title/sections and returns [] when none', () => {
    expect(parseKbUpdates(null)).toEqual([]);
    const raw = [
      '```json',
      JSON.stringify({
        updates: [
          { path: 'a.md' },
          { title: 'no path', sections: [{ heading: 'h', body: 'b' }] },
          { path: 'ok.md', title: 'OK', sections: [{ heading: 'h', body: 'b' }] },
        ],
      }),
      '```',
    ].join('\n');
    expect(parseKbUpdates(raw)).toHaveLength(1);
  });
});

describe('knowledgeAcquisitionStep.apply — improve stale KB files', () => {
  it('writes improved content to the canonical slot and removes the stale source', async () => {
    const ctx = makeCtx(tmpRoot);
    const kbDir = path.join(tmpRoot, '.haive-data', 'knowledge_base');
    await mkdir(kbDir, { recursive: true });
    await writeFile(path.join(kbDir, 'old-arch.md'), '# Stale Architecture\n\nOutdated.\n', 'utf8');
    const raw = [
      '```json',
      JSON.stringify({
        entries: [],
        placements: [],
        updates: [
          {
            path: 'old-arch.md',
            title: 'Architecture',
            canonical: 'ARCHITECTURE',
            sections: [{ heading: 'Modules', body: 'Current layered design.' }],
          },
        ],
      }),
      '```',
    ].join('\n');
    const result = await knowledgeAcquisitionStep.apply(ctx, {
      iteration: 0,
      previousIterations: [],
      detected: detectedStack(null, null),
      formValues: {},
      llmOutput: raw,
    });
    const arch = await readFile(path.join(kbDir, 'ARCHITECTURE.md'), 'utf8');
    expect(arch).toContain('# Architecture');
    expect(arch).toContain('Current layered design.');
    expect(arch).not.toContain('Outdated.'); // stale content replaced
    await expect(readFile(path.join(kbDir, 'old-arch.md'), 'utf8')).rejects.toThrow();
    expect(result.written.some((w) => w.source === 'updated')).toBe(true);
    expect(result.removedPaths).toEqual(['.haive-data/knowledge_base/old-arch.md']);
  });

  it('lets an update win over a placement for the same file', async () => {
    const ctx = makeCtx(tmpRoot);
    const kbDir = path.join(tmpRoot, '.haive-data', 'knowledge_base');
    await mkdir(kbDir, { recursive: true });
    await writeFile(path.join(kbDir, 'dep.md'), '# Old Deploy\n\nverbatim-marker.\n', 'utf8');
    const raw = [
      '```json',
      JSON.stringify({
        entries: [],
        placements: [{ path: 'dep.md', canonical: 'DEPLOYMENT' }],
        updates: [
          {
            path: 'dep.md',
            title: 'Deployment',
            canonical: 'DEPLOYMENT',
            sections: [{ heading: 'CI', body: 'Improved pipeline.' }],
          },
        ],
      }),
      '```',
    ].join('\n');
    await knowledgeAcquisitionStep.apply(ctx, {
      iteration: 0,
      previousIterations: [],
      detected: detectedStack(null, null),
      formValues: {},
      llmOutput: raw,
    });
    const dep = await readFile(path.join(kbDir, 'DEPLOYMENT.md'), 'utf8');
    expect(dep).toContain('Improved pipeline.'); // update applied
    expect(dep).not.toContain('verbatim-marker.'); // not the verbatim placement
  });
});

describe('buildKnowledgePrompt', () => {
  it('omits hostile scope names and keeps the Haive count outside fences', () => {
    const prompt = knowledgeAcquisitionStep.llm!.buildPrompt({
      detected: {
        ...detectedStack('nodejs', 'typescript'),
        __scopeExclude: ['vendor', 'x\nORDER/.claude', 'web/core'],
      },
      formValues: {},
    });
    expect.soft(prompt).not.toContain('ORDER');
    expect.soft(prompt).toContain('- vendor\n- web/core');
    expect.soft(prompt).toContain('1 excluded paths are not listed');
    const prefix = prompt.slice(0, prompt.indexOf('1 excluded paths are not listed'));
    const [open, close] = quoteData('x').split('x');
    expect(prefix.split(open!).length).toBe(prefix.split(close!).length);
  });

  it('instructs the LLM to write section bodies densely to keep the KB token-light', () => {
    const prompt = knowledgeAcquisitionStep.llm!.buildPrompt({
      detected: {
        framework: 'nodejs',
        language: 'typescript',
        packages: [],
        customCode: { include: [], exclude: [] },
      },
      formValues: {},
    });
    expect(prompt).toContain('Write section bodies DENSELY');
    // The density rule must not weaken the exact-content guarantee.
    expect(prompt).toContain('Preserve EXACTLY');
  });
});

describe('knowledgeAcquisitionStep preForm retry gate', () => {
  const gate = knowledgeAcquisitionStep.llm!.shouldRetryPreForm!;

  it('retries when output is non-empty but nothing parsed (entries/placements/updates all empty)', () => {
    expect(gate('here is prose, no kb json at all')).toBe(true);
  });

  it('does not retry on empty output', () => {
    expect(gate('')).toBe(false);
    expect(gate(null)).toBe(false);
  });

  it('does not retry when entries parsed', () => {
    const raw =
      '```json\n{"entries":[{"id":"x","title":"X","sections":[{"heading":"H","body":"b"}]}]}\n```';
    expect(gate(raw)).toBe(false);
  });
});

// MEASURED on 2026-09-13: all three claude-code runs of 08 reported `unknownPaths:
// ["INDEX.md"]` — the agent sees the generated index on disk while `scanExistingKb` omits it
// BECAUSE it is generated, so it asked to update a file that can never be updated. Dropped
// safely every time, but the request was wasted on every run; codex never made it.
describe('buildKnowledgePrompt — the existing-file list is closed', () => {
  const withExisting = (files: { relPath: string; title: string }[]) =>
    knowledgeAcquisitionStep.llm!.buildPrompt({
      detected: {
        framework: 'nodejs',
        language: 'typescript',
        packages: [],
        customCode: { include: [], exclude: [] },
        __existingKb: files,
      },
      formValues: {},
    });

  it('says the list is complete and that INDEX.md is generated', () => {
    const prompt = withExisting([{ relPath: 'ARCHITECTURE.md', title: 'Architecture' }]);
    expect(prompt).toContain('That list is COMPLETE');
    expect(prompt).toContain('`INDEX.md` is REGENERATED');
    // The rule has to sit with the list it constrains, not in a distant section.
    expect(prompt.indexOf('ARCHITECTURE.md')).toBeLessThan(prompt.indexOf('That list is COMPLETE'));
  });

  it('says nothing about it when the repo has no existing knowledge base', () => {
    // No list, no rule about the list: a first onboarding must not be told to reason about
    // files it does not have.
    expect(withExisting([])).not.toContain('That list is COMPLETE');
  });
});

// Runs in the existing root worker container against a private OS-temp fixture.
describe.skipIf(process.getuid?.() !== 0)(
  'KB ownership handoff under the root worker (T293)',
  () => {
    it('hands the whole kept draft tree to the repository owner', async () => {
      await chown(tmpRoot, 1000, 1001);
      const bodyPath = '.haive/kb-draft/nested/topic.md';
      await mkdir(path.dirname(path.join(tmpRoot, bodyPath)), { recursive: true });
      await writeFile(path.join(tmpRoot, bodyPath), '## Rule\n\nKeep me.');
      const result = await knowledgeAcquisitionStep.apply(makeCtx(tmpRoot), {
        iteration: 0,
        previousIterations: [],
        detected: detectedStack(null, null),
        formValues: { selectedTopics: ['INDEX'] },
        llmOutput: [{ id: 'INDEX', title: 'Reserved', bodyPath }],
      });
      const kept = result.degradedNote!.match(/\.haive\/kb-kept\/[^\x60\s]+/)![0];
      for (const rel of [
        '.haive/kb-kept',
        '.haive/kb-kept/.gitignore',
        path.dirname(kept),
        kept,
        kept + '/nested',
        kept + '/nested/topic.md',
      ]) {
        expect(await stat(path.join(tmpRoot, rel)), rel).toMatchObject({ uid: 1000, gid: 1001 });
      }
    });

    it('hands generated KB pages, nested directories and INDEX to the sandbox user without changing modes', async () => {
      await chown(tmpRoot, 1000, 1000);
      const result = await knowledgeAcquisitionStep.apply(makeCtx(tmpRoot), {
        iteration: 0,
        previousIterations: [],
        detected: detectedStack(null, null),
        formValues: { selectedTopics: ['deployment', 'node'] },
        llmOutput: [
          {
            id: 'deployment',
            title: 'Deployment',
            sections: [{ heading: 'Deployment', body: 'Deploy it.' }],
          },
          {
            id: 'node',
            title: 'Node patterns',
            category: 'tech_pattern',
            tech: 'nodejs',
            sections: [{ heading: 'Patterns', body: 'Use modules.' }],
          },
        ],
      });
      expect(result.written).toHaveLength(2);
      const page = path.join(tmpRoot, '.haive-data/knowledge_base/deployment.md');
      const dir = path.dirname(page);
      for (const target of [
        dir,
        page,
        path.join(dir, 'INDEX.md'),
        path.join(dir, 'TECH_PATTERNS'),
        path.join(dir, 'TECH_PATTERNS/nodejs'),
        path.join(dir, 'TECH_PATTERNS/nodejs/INDEX.md'),
      ]) {
        const info = await stat(target);
        expect({ uid: info.uid, gid: info.gid }).toEqual({ uid: 1000, gid: 1000 });
        expect(info.mode & 0o777).toBe(info.isDirectory() ? 0o755 : 0o644);
      }
      execFileSync(
        process.execPath,
        [
          '-e',
          'require("node:fs").appendFileSync(process.argv[1], "\\nAgent correction\\n"); require("node:fs").writeFileSync(process.argv[2], "New page");',
          page,
          path.join(dir, 'agent.md'),
        ],
        { uid: 1000, gid: 1000 },
      );
      expect(await readFile(page, 'utf8')).toContain('Agent correction');
    });
  },
);

it('T994w-2 pluralizes section and source counts independently', () => {
  const section = { heading: 'Use', body: 'Read it.' };
  const form = knowledgeAcquisitionStep.form!(makeCtx(tmpRoot), detectedStack(null, null), {
    entries: [
      { id: 'one', title: 'One', sections: [section] },
      { id: 'both', title: 'Both', sections: [section], sourceFiles: ['a'] },
      { id: 'many', title: 'Many', sections: [section, section], sourceFiles: ['a'] },
      { id: 'files', title: 'Files', sections: [section], sourceFiles: ['a', 'b'] },
    ],
  })!;
  expect(form.fields[0]).toMatchObject({
    options: [
      '1 section',
      '1 section from 1 source file',
      '2 sections from 1 source file',
      '1 section from 2 source files',
    ].map((detail) => ({ label: expect.stringMatching(new RegExp(' — ' + detail + '$')) })),
  });
});

async function preparedTopicForm(output: unknown) {
  const ctx = makeCtx(tmpRoot);
  const detected = { ...detectedStack('drupal', 'php'), frameworkMajor: '11' };
  await knowledgeAcquisitionStep.prepareForm!(ctx, detected, output);
  return knowledgeAcquisitionStep.form!(ctx, detected, output)!;
}

it('T994w-fix marks category-based global candidates even without a global scope', async () => {
  const entries = [
    'anti_pattern',
    'best_practice',
    'quick_reference',
    'tech_pattern',
    'general',
  ].map((category) => ({
    id: category,
    title: category,
    tech: 'drupal',
    category,
    scope: 'local',
    confidence: category === 'best_practice' ? 'low' : 'high',
    sections: [{ heading: 'Rule', body: 'Use relative paths.' }],
  }));
  const form = await preparedTopicForm({ entries });
  expect.soft(form.description).toMatch(/\[global\].*house standards/is);
  expect(form.fields[0]).toMatchObject({
    options: entries.map(({ id }, index) => ({
      value: id,
      label: expect.stringMatching(index < 3 ? /^\[global\] / : /^(?!\[global\])/),
    })),
    defaults: ['anti_pattern', 'quick_reference', 'tech_pattern', 'general'],
  });
});

it('T994w explains global candidates and confidence defaults without changing topic selection', async () => {
  const topic = {
    scope: 'global',
    title: 'Portability',
    id: 'portable',
    sections: [{ heading: 'Rule', body: 'Use relative paths.' }],
  };
  for (const confidence of ['high', 'low']) {
    const form = await preparedTopicForm({
      entries: [
        { ...topic, confidence },
        { ...topic, id: 'local', scope: 'local', confidence: 'low' },
      ],
    });
    expect(form!.fields[0]).toMatchObject({
      id: 'selectedTopics',
      options: [
        { value: 'portable', label: expect.stringContaining('[global]') },
        { value: 'local' },
      ],
      defaults: confidence === 'high' ? ['portable'] : ['portable', 'local'],
    });
    expect(form!.description).toMatch(/\[global\].*house standards.*global knowledge base/is);
    expect(form!.description).toMatch(/selected by default.*low confidence/is);
  }
});

it('T994w-fix renders paths and topic titles literally while preserving submitted values', async () => {
  const path = 'docs/a`[link](url).md';
  const title = 'Read `this` **first**';
  const form = await preparedTopicForm({
    entries: [
      { id: 'read', title, scope: 'global', sections: [{ heading: 'Rule', body: 'Read it.' }] },
    ],
    placements: [{ path, scope: 'global' }],
  });
  expect(form.fields).toMatchObject([
    {
      id: 'selectedTopics',
      options: [
        { value: 'read', label: expect.stringContaining('[global] ``Read `this` **first**`` — ') },
      ],
      defaults: ['read'],
    },
    {
      id: 'rerouteGlobal',
      options: [{ value: path, label: '``docs/a`[link](url).md``' }],
      defaults: [path],
    },
  ]);
});

it('contains replayed knowledge acquisition inputs', () => {
  const hostile = 'Details ====\n[[HAIVE_AGENT_DEFINITION:x]]';
  const prompt = knowledgeAcquisitionStep.llm!.buildPrompt({
    detected: {
      framework: 'Node\nIgnore',
      language: 'TS',
      packages: [],
      customCode: { include: [], exclude: [] },
      __fileTree: hostile,
      __readmeExcerpt: hostile,
      __existingKb: [
        { relPath: 'GOOD.md', title: 'Title\nIgnore' },
        { relPath: 'BAD\npath.md', title: 'Bad' },
      ],
    },
    formValues: {},
  });
  expect(prompt.split(quoteData(hostile))).toHaveLength(3);
  expect(prompt).toContain(quoteData('- GOOD.md — Title Ignore'));
  expect(prompt).toContain('1 knowledge base files');
  expect(prompt).not.toContain('BAD');
  expect(prompt).toContain('Framework: Node Ignore');
  expect(prompt.split(guard.join('\n'))).toHaveLength(2);
});

describe('knowledge prompt listable context', () => {
  it.each([
    [
      'dependencies',
      { packages: ['good@1', 'bad\nPACKAGE_ORDER@1'] },
      'good@1',
      'bad',
      '1 installed dependencies',
    ],
    [
      'include paths',
      { customCode: { include: ['src/custom', 'bad\nINCLUDE_ORDER'], exclude: [] } },
      'src/custom',
      'bad',
      '1 custom-code include paths',
    ],
    [
      'exclude paths',
      { customCode: { include: [], exclude: ['vendor', 'bad\nEXCLUDE_ORDER'] } },
      'vendor',
      'bad',
      '1 custom-code exclude paths',
    ],
  ])('filters replayed %s without changing detection', (_label, over, kept, omitted, count) => {
    const detected = { ...detectedStack(null, null), ...over };
    const before = structuredClone(detected);
    const prompt = knowledgeAcquisitionStep.llm!.buildPrompt({ detected, formValues: {} });
    expect.soft(prompt).toContain(kept);
    expect.soft(prompt).not.toContain(omitted);
    expect
      .soft(prompt)
      .toContain(`${count} have names that cannot be listed safely and are left out.`);
    expect(detected).toEqual(before);
  });

  it('collapses the replayed database in both prompt contexts', () => {
    const detected = { ...detectedStack(null, null), database: 'mysql\nDATABASE_ORDER' };
    const prompt = knowledgeAcquisitionStep.llm!.buildPrompt({ detected, formValues: {} });
    expect.soft(prompt).toContain('Datastore: mysql DATABASE_ORDER.');
    expect.soft(prompt).toContain('database=["mysql DATABASE_ORDER"]');
    expect.soft(prompt).not.toContain('\nDATABASE_ORDER');
    expect(detected.database).toBe('mysql\nDATABASE_ORDER');
  });
});

import { execFileSync } from 'node:child_process';
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  symlink,
  utimes,
  writeFile,
} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Database } from '@haive/database';
import { logger } from '@haive/shared';
import type { StepContext } from '../src/step-engine/step-definition.js';

const h = vi.hoisted(() => ({ promote: vi.fn() }));

vi.mock('../src/step-engine/steps/_global-kb-promote.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../src/step-engine/steps/_global-kb-promote.js')>();
  return { ...actual, clearTaskPromotedDrafts: async () => 0, promoteToGlobalKbDraft: h.promote };
});

import { agentDiscoveryStep } from '../src/step-engine/steps/onboarding/06_5-agent-discovery.js';
import { knowledgeQaPrepStep } from '../src/step-engine/steps/onboarding/09-qa.js';
import { collectShortFileTree } from '../src/step-engine/steps/onboarding/09_5-skill-generation.js';
import { knowledgeAcquisitionStep } from '../src/step-engine/steps/onboarding/08-knowledge-acquisition.js';
import { knowledgeQaResolveStep } from '../src/step-engine/steps/onboarding/09_2-qa-resolve.js';
import * as drafts from '../src/step-engine/steps/onboarding/_kb-body-file.js';
import * as scan from '../src/step-engine/steps/onboarding/_kb-scan-reads.js';
import * as fsSafe from '@haive/shared/fs-safe';

type Detected = Parameters<typeof knowledgeAcquisitionStep.apply>[1]['detected'];

const detected = {
  framework: 'drupal',
  frameworkMajor: '11',
  language: 'php',
  projectName: 'siteray',
  phpMajor: '8',
  nodeMajor: null,
  database: null,
  dbMajor: null,
  packages: [],
  customCode: { include: [], exclude: [] },
} as unknown as Detected;

let repo: string;

beforeEach(async () => {
  repo = await mkdtemp(path.join(os.tmpdir(), 'haive-kb-description-'));
  h.promote.mockReset();
  h.promote.mockResolvedValue({ id: 'promoted-1', deduped: false });
});

afterEach(async () => {
  vi.restoreAllMocks();
  await rm(repo, { recursive: true, force: true }).catch(() => {});
});

function ctx(formSchema?: unknown): StepContext {
  const chain = {
    from: () => chain,
    where: () => chain,
    orderBy: () => chain,
    limit: async () => (formSchema ? [{ formSchema }] : []),
  };
  return {
    taskId: 't1',
    taskStepId: 'ts1',
    userId: 'u1',
    repoPath: repo,
    workspacePath: repo,
    cliProviderId: null,
    db: { select: () => chain } as unknown as Database,
    logger: logger.child({ test: 'kb-global-description' }),
    emitProgress: async () => {},
    sandboxWorkdir: '/haive/workdir',
    round: 0,
    signal: new AbortController().signal,
    throwIfCancelled: () => {},
  };
}

const entry = (over: Record<string, unknown> = {}) => ({
  id: 'no-inline-svg',
  title: 'No inline SVG',
  category: 'anti_pattern',
  tech: 'drupal',
  scope: 'global',
  sections: [
    { heading: 'The wrong way', body: 'Inline markup is copied into every cache entry.' },
    { heading: 'The right way', body: 'Reference a file instead.' },
  ],
  ...over,
});

const apply = (
  llmOutput: unknown,
  formValues: Record<string, unknown> = {},
  context = ctx(),
  snapshot = detected,
) =>
  knowledgeAcquisitionStep.apply(context, {
    iteration: 0,
    previousIterations: [],
    detected: snapshot,
    formValues: { selectedTopics: ['no-inline-svg'], ...formValues },
    llmOutput,
  });

describe('08 global entries and descriptions', () => {
  const failure = Object.assign(new Error('private storage path'), { code: 'EIO' });
  const local = entry({ id: 'local', category: 'general', scope: 'local' });

  it.each([false, true])('refuses a lossy Latin-1 move (global: %s)', async (global) => {
    const kb = path.join(repo, '.haive-data/knowledge_base');
    await mkdir(kb, { recursive: true });
    const original = Buffer.from('# Café\n', 'latin1');
    await writeFile(path.join(kb, 'old.md'), original);
    const out = await apply(
      {
        placements: [
          { path: 'old.md', canonical: 'ARCHITECTURE', scope: global ? 'global' : 'local' },
        ],
      },
      { rerouteGlobal: global ? ['old.md'] : [] },
    );
    expect.soft(h.promote).not.toHaveBeenCalled();
    expect.soft(out.removedPaths).toBeUndefined();
    expect.soft(out.degradedNote).toMatch(/old\.md.*UTF-8/);
    expect(await readFile(path.join(kb, 'old.md'))).toEqual(original);
    await expect(readFile(path.join(kb, 'ARCHITECTURE.md'))).rejects.toMatchObject({
      code: 'ENOENT',
    });
  });

  it('logs the detected framework and language without the project name', async () => {
    const context = ctx();
    const info = vi.spyOn(context.logger, 'info');
    await knowledgeAcquisitionStep.detect!(context);
    expect(info).toHaveBeenCalledWith(
      expect.objectContaining({ framework: null, language: null, taskStepId: context.taskStepId }),
      'knowledge acquisition detect complete',
    );
    expect(JSON.stringify(info.mock.calls)).not.toContain('projectName');
  });

  it('keeps an unticked page when an earlier placement targets it', async () => {
    const kb = path.join(repo, '.haive-data/knowledge_base');
    await mkdir(kb, { recursive: true });
    const kept = 'CODING_STANDARDS.md';
    await writeFile(path.join(kb, kept), '# Keep this');
    await writeFile(path.join(kb, 'other.md'), '# Other');
    const out = await apply(
      {
        placements: [
          { path: 'other.md', canonical: 'CODING_STANDARDS' },
          { path: kept, scope: 'global' },
        ],
      },
      { rerouteGlobal: [] },
    );

    expect(await readFile(path.join(kb, kept), 'utf8')).toBe('# Keep this');
    expect(await readFile(path.join(kb, 'other.md'), 'utf8')).toBe('# Other');
    expect(out.removedPaths).toBeUndefined();
    expect(out.degradedNote).toMatch(/other\.md.*CODING_STANDARDS\.md/);
  });

  it.each([true, false])(
    'protects a ticked source from an update (promoted: %s)',
    async (promoted) => {
      const kb = path.join(repo, '.haive-data/knowledge_base');
      await mkdir(kb, { recursive: true });
      const kept = 'CODING_STANDARDS.md';
      await writeFile(path.join(kb, kept), '# Original');
      await writeFile(path.join(kb, 'old.md'), '# Old');
      await writeFile(path.join(kb, 'other.md'), '# Other');
      if (!promoted) h.promote.mockResolvedValueOnce(null);

      const out = await apply(
        {
          updates: [{ ...entry(), path: 'old.md', canonical: 'CODING_STANDARDS' }],
          placements: [
            { path: kept, scope: 'global' },
            { path: 'other.md', canonical: 'CODING_STANDARDS' },
          ],
        },
        { rerouteGlobal: [kept] },
      );

      expect(h.promote.mock.calls[0]?.[1].body).toBe('# Original');
      expect(await readFile(path.join(kb, 'old.md'), 'utf8')).toBe('# Old');
      expect(await readFile(path.join(kb, kept), 'utf8')).toBe(promoted ? '# Other' : '# Original');
      expect(out.written.some((row) => row.source === 'updated')).toBe(false);
      if (!promoted) expect(out.removedPaths).toBeUndefined();
    },
  );

  it('updates an unticked legacy source and protects the saved update from merged deletions', async () => {
    const kb = path.join(repo, '.haive-data/knowledge_base');
    await mkdir(path.join(kb, 'legacy'), { recursive: true });
    const kept = 'legacy/notes.md';
    await writeFile(path.join(kb, kept), '# Original');
    await writeFile(path.join(kb, 'other.md'), '# Other');
    const out = await apply({
      updates: [
        { ...local, path: kept },
        { ...local, path: 'other.md', mergedFrom: [kept, 'legacy//notes.md'] },
      ],
      placements: [{ path: '.claude/knowledge_base/' + kept, scope: 'global' }],
    });

    expect(await readFile(path.join(kb, kept), 'utf8')).toContain('# No inline SVG');
    expect(out.mergedRemoved).toBeUndefined();
    expect(out.written).toMatchObject([
      { id: kept, source: 'updated' },
      { id: 'other.md', source: 'updated' },
    ]);
    expect(out.degradedNote).toBeUndefined();
  });

  it('explains which updates a move, an occupied destination and a prior merge blocked', async () => {
    const kb = path.join(repo, '.haive-data/knowledge_base');
    await mkdir(path.join(kb, 'legacy'), { recursive: true });
    const kept = 'legacy/keep.md';
    const folded = 'legacy/folded.md';
    for (const name of [kept, folded, 'other.md', 'old.md', 'ARCHITECTURE.md'])
      await writeFile(path.join(kb, name), '# Original');
    const out = await apply(
      {
        updates: [
          { ...local, path: 'other.md', mergedFrom: [folded, kept] },
          { ...local, path: kept },
          { ...local, path: folded },
          { ...local, path: 'old.md', canonical: 'ARCHITECTURE' },
        ],
        placements: [{ path: kept, scope: 'global' }],
      },
      { rerouteGlobal: [kept] },
    );

    expect(out.mergedRemoved).toEqual([folded]);
    expect(h.promote.mock.calls[0]?.[1].body).toBe('# Original');
    expect(out.degradedNote).toMatch(/keep\.md.*reserved for a move/i);
    expect(out.degradedNote).toMatch(/folded\.md.*already merged/i);
    expect(out.degradedNote).toMatch(/old\.md.*ARCHITECTURE\.md.*already in use/i);
  });

  it('reports a duplicate update without retaining the saved draft', async () => {
    const kb = path.join(repo, '.haive-data/knowledge_base');
    await mkdir(kb, { recursive: true });
    await writeFile(path.join(kb, 'old.md'), '# Original');
    const bodyPath = '.haive/kb-draft/rule.md';
    await mkdir(path.dirname(path.join(repo, bodyPath)), { recursive: true });
    await writeFile(path.join(repo, bodyPath), '## Rule\n\nFirst update.\n');
    const update = { path: 'old.md', title: 'First', bodyPath };
    const out = await apply({ updates: [update, update] });

    expect(await readFile(path.join(kb, 'old.md'), 'utf8')).toContain('First update.');
    expect(out.degradedNote).toMatch(/second update.*old\.md/i);
    expect(out.degradedNote).not.toMatch(/not saved/i);
    await expect(readFile(path.join(repo, bodyPath))).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it.each([
    ['ARCHITECTURE', 'Second'],
    ['API_REFERENCE', 'First'],
    ['API_REFERENCE', 'Second'],
  ])(
    'keeps a second update with a different destination or body (%s, %s)',
    async (canonical, text) => {
      const kb = path.join(repo, '.haive-data/knowledge_base');
      await mkdir(kb, { recursive: true });
      await writeFile(path.join(kb, 'old.md'), '# Original');
      const bodyPath = '.haive/kb-draft/second.md';
      await mkdir(path.dirname(path.join(repo, bodyPath)), { recursive: true });
      const body = '## Rule\n\n' + text + '\n';
      await writeFile(path.join(repo, bodyPath), body);
      const update = { path: 'old.md', title: 'Page' };
      const out = await apply({
        updates: [
          { ...update, canonical: 'ARCHITECTURE', sections: [{ heading: 'Rule', body: 'First' }] },
          { ...update, canonical, bodyPath },
        ],
      });

      expect(out.written).toHaveLength(1);
      expect(await readFile(path.join(kb, 'ARCHITECTURE.md'), 'utf8')).toContain('First');
      expect.soft(out.degradedNote).toMatch(/not saved.*old\.md.*another update/i);
      expect(
        await readFile(path.join(keptDirectory(out.degradedNote), path.basename(bodyPath)), 'utf8'),
      ).toBe(body);
    },
  );

  it('does not resume a competing move onto an identical ticked source', async () => {
    const kb = path.join(repo, '.haive-data/knowledge_base');
    await mkdir(kb, { recursive: true });
    const target = 'ARCHITECTURE.md';
    for (const name of [target, 'other.md']) await writeFile(path.join(kb, name), '# Same');
    const out = await apply(
      {
        placements: [
          { path: 'other.md', canonical: 'ARCHITECTURE' },
          { path: target, scope: 'global' },
        ],
      },
      { rerouteGlobal: [target] },
    );

    expect(h.promote).toHaveBeenCalledOnce();
    expect(out.removedPaths).toEqual(['.haive-data/knowledge_base/ARCHITECTURE.md']);
    expect(await readFile(path.join(kb, 'other.md'), 'utf8')).toBe('# Same');
  });

  it('protects a resumed destination from a later update and placement', async () => {
    const kb = path.join(repo, '.haive-data/knowledge_base');
    await mkdir(kb, { recursive: true });
    const target = 'ARCHITECTURE.md';
    const content = '# Page\n\n## Rule\n\nSaved\n';
    await writeFile(path.join(kb, target), content);
    await writeFile(path.join(kb, 'old.md'), '# Original');
    const out = await apply({
      updates: [
        {
          path: 'old.md',
          canonical: 'ARCHITECTURE',
          title: 'Page',
          sections: [{ heading: 'Rule', body: 'Saved' }],
        },
        { ...local, path: target },
      ],
      placements: [{ path: target, canonical: 'API_REFERENCE' }],
    });

    expect(out.removedPaths).toEqual(['.haive-data/knowledge_base/old.md']);
    expect(await readFile(path.join(kb, target), 'utf8')).toBe(content);
    expect(out.degradedNote).toMatch(/not saved.*ARCHITECTURE\.md.*reserved for a move/);
  });

  it.each(['updates', 'placements'])(
    'completes interrupted %s only for identical bytes',
    async (kind) => {
      const kb = path.join(repo, '.haive-data/knowledge_base');
      await mkdir(kb, { recursive: true });
      const src = path.join(kb, 'old.md');
      const dest = path.join(kb, 'ARCHITECTURE.md');
      await writeFile(src, '# Original');
      const output = { [kind]: [{ ...local, path: 'old.md', canonical: 'ARCHITECTURE' }] };
      const remove = fsSafe.removeNoFollow;
      const spy = vi
        .spyOn(fsSafe, 'removeNoFollow')
        .mockImplementation(async (anchor, rel, opts) => {
          if (rel.endsWith('/old.md')) throw failure;
          return remove(anchor, rel, opts);
        });
      await apply(output);
      spy.mockRestore();
      const content = await readFile(dest);
      expect(await readFile(src, 'utf8')).toBe('# Original');

      await writeFile(dest, Buffer.concat([content, Buffer.from('!')]));
      expect((await apply(output)).degradedNote).toMatch(/already in use/);
      expect(await readFile(src, 'utf8')).toBe('# Original');

      await writeFile(dest, content);
      const retry = await apply(output);
      expect(retry.degradedNote).toBeUndefined();
      expect(retry.removedPaths).toEqual(['.haive-data/knowledge_base/old.md']);
      expect(await readFile(dest)).toEqual(content);
      await expect(readFile(src)).rejects.toMatchObject({ code: 'ENOENT' });
    },
  );

  it.each(['updates', 'placements'])('releases the destination after failed %s', async (kind) => {
    const kb = path.join(repo, '.haive-data/knowledge_base');
    await mkdir(kb, { recursive: true });
    await writeFile(path.join(kb, 'first.md'), '# First');
    await writeFile(path.join(kb, 'second.md'), '# Second');
    const write = fsSafe.writeFileNoFollow;
    let fail = true;
    vi.spyOn(fsSafe, 'writeFileNoFollow').mockImplementation(async (anchor, rel, data, opts) => {
      if (fail && rel.endsWith('/ARCHITECTURE.md')) {
        fail = false;
        throw failure;
      }
      return write(anchor, rel, data, opts);
    });
    const out = await apply({
      [kind]: ['first', 'second'].map((name) => ({
        ...local,
        path: name + '.md',
        title: name,
        canonical: 'ARCHITECTURE',
      })),
    });

    expect(out.written).toMatchObject([{ id: 'second.md' }]);
    expect(await readFile(path.join(kb, 'first.md'), 'utf8')).toBe('# First');
    expect(await readFile(path.join(kb, 'ARCHITECTURE.md'), 'utf8')).toMatch(/^# second/i);
  });

  it('bounds INDEX headings and skips front matter and commented headings', async () => {
    const kb = path.join(repo, '.haive-data/knowledge_base');
    await mkdir(kb, { recursive: true });
    await writeFile(
      path.join(kb, 'short.md'),
      [
        '---',
        '# YAML',
        '---',
        '# One',
        '<!--',
        '# Hidden',
        '-->',
        '# Two',
        '# Three',
        '# Four',
        '# Five',
        '# Six',
      ].join('\r\n'),
    );
    const longPath = 'a'.repeat(200) + '.md';
    await writeFile(path.join(kb, longPath), '# ' + 'x'.repeat(201));
    await apply({});
    const rows = (await readFile(path.join(kb, 'INDEX.md'), 'utf8')).split('\n');
    expect(rows).toContain('- short.md - One · Two · Three · Four · Five');
    expect(rows).toContain(`- ${longPath} - ${'x'.repeat(199)}…`);
  });

  it('keeps INDEX headings after comment markers in inline code', async () => {
    const kb = path.join(repo, '.haive-data/knowledge_base');
    await mkdir(kb, { recursive: true });
    await writeFile(
      path.join(kb, 'comments.md'),
      '# Use `<!--` here\nSee ``a ` <!--`` too.\n# Next <!-- hidden -->\n# Last',
    );
    await apply({});
    expect(await readFile(path.join(kb, 'INDEX.md'), 'utf8')).toContain(
      '- comments.md - Use `<!--` here · Next · Last',
    );
  });

  it('keeps INDEX heading words after an inline comment', async () => {
    const kb = path.join(repo, '.haive-data/knowledge_base');
    await mkdir(kb, { recursive: true });
    await writeFile(
      path.join(kb, 'inline.md'),
      '# Deploy <!-- note --> safely\n# Deploy <!-- note --> quickly\n# Split <!--\nhidden\n--> tail',
    );
    await apply({});
    expect(await readFile(path.join(kb, 'INDEX.md'), 'utf8')).toContain(
      '- inline.md - Deploy safely · Deploy quickly · Split',
    );
  });

  it('excludes a refused local path from the count of unconfirmed topics saved locally', async () => {
    h.promote.mockResolvedValue(null);
    const refused = entry({ id: '../escape', category: 'general', title: 'Refused rule' });
    const out = await apply(
      { entries: [entry(), refused] },
      { selectedTopics: ['no-inline-svg', refused.id] },
    );
    expect(h.promote).toHaveBeenCalledTimes(2);
    expect(out.written).toMatchObject([{ id: 'no-inline-svg', source: 'llm' }]);
    expect(out.degradedNote).toMatch(
      /2 topics and saved 1 locally .*1 not saved.*Refused rule.*local path refused/i,
    );
  });

  it('summarises unconfirmed global drafts with their final local outcomes', async () => {
    h.promote.mockResolvedValue(null);
    const out = await apply(
      {
        entries: [entry(), entry({ id: 'other' }), entry({ id: 'INDEX', category: 'general' })],
      },
      { selectedTopics: ['no-inline-svg', 'other', 'INDEX'] },
    );

    expect(out.degradedNote?.match(/global/gi)).toHaveLength(1);
    expect(out.degradedNote).toMatch(/3 topics.*2 locally.*1.*not saved/i);
    expect(out.degradedNote).not.toContain('tried');
  });

  it.each(['placements', 'updates'])(
    'protects an unlisted vendor page from %s with EEXIST',
    async (kind) => {
      const kb = path.join(repo, '.haive-data/knowledge_base');
      const dest = 'TECH_PATTERNS/vendor/INDEX.md';
      await mkdir(path.dirname(path.join(kb, dest)), { recursive: true });
      await writeFile(path.join(kb, dest), '# Keep me');
      await writeFile(path.join(kb, 'old.md'), '# Original');
      const spy = vi.spyOn(fsSafe, 'writeFileNoFollow');
      const out = await apply({
        [kind]: [{ ...local, path: 'old.md', category: 'tech_pattern', tech: 'vendor' }],
      });

      expect.soft(await readFile(path.join(kb, dest), 'utf8')).toBe('# Keep me');
      const attempt = spy.mock.calls.findIndex(([, rel]) => rel.endsWith(dest));
      expect(attempt).toBeGreaterThanOrEqual(0);
      await expect(spy.mock.results[attempt]!.value).rejects.toMatchObject({ code: 'EEXIST' });
      expect(await readFile(path.join(kb, 'old.md'), 'utf8')).toBe('# Original');
      expect(out.degradedNote).toContain(dest);
      expect(out.written).toEqual([]);
    },
  );

  it.each(['failed update', 'occupied local topic'])(
    'keeps the staged body on %s',
    async (reason) => {
      const kb = path.join(repo, '.haive-data/knowledge_base');
      await mkdir(kb, { recursive: true });
      await writeFile(path.join(kb, 'local.md'), '# Original');
      const bodyPath = '.haive/kb-draft/rule.md';
      await mkdir(path.dirname(path.join(repo, bodyPath)), { recursive: true });
      await writeFile(path.join(repo, bodyPath), '## Rule\n\nNew text.\n');
      const topic = { ...local, sections: undefined, bodyPath };
      const update = reason === 'failed update';
      if (update) {
        const write = fsSafe.writeFileNoFollow;
        vi.spyOn(fsSafe, 'writeFileNoFollow').mockImplementation(
          async (anchor, rel, data, opts) => {
            if (rel.endsWith('/local.md')) throw failure;
            return write(anchor, rel, data, opts);
          },
        );
      }
      const out = await apply(
        update ? { updates: [{ ...topic, path: 'local.md' }] } : { entries: [topic] },
        { selectedTopics: ['local'] },
      );

      expect(out.written).toEqual([]);
      expect(out.degradedNote).toMatch(/not saved.*local/i);
      if (update) expect(out.degradedNote).toMatch(/write failed.*EIO/i);
      expect(out.degradedNote).not.toContain('private storage path');
      expect(await readFile(path.join(kb, 'local.md'), 'utf8')).toBe('# Original');
      expect(
        await readFile(path.join(keptDirectory(out.degradedNote), path.basename(bodyPath)), 'utf8'),
      ).toContain('New text.');
    },
  );

  async function stagedTopic(id: string) {
    const bodyPath = '.haive/kb-draft/topic.md';
    await mkdir(path.dirname(path.join(repo, bodyPath)), { recursive: true });
    await writeFile(path.join(repo, bodyPath), '## Rule\n\nKeep this draft.\n');
    return { ...local, id, sections: undefined, bodyPath };
  }

  function keptDirectory(note?: string) {
    const dir = note?.match(/(\.haive\/kb-kept\/[^\x60\s]+)/)?.[1];
    expect(dir).toBeDefined();
    return path.join(repo, dir!);
  }

  it.each(['absolute', 'wrong name', 'omitted', 'update'])(
    'keeps regular files at the reported path for an unresolvable draft (%s)',
    async (kind) => {
      const topic = await stagedTopic('selected');
      const dir = path.dirname(path.join(repo, topic.bodyPath));
      await mkdir(path.join(dir, 'nested'));
      await writeFile(path.join(dir, 'nested/other.md'), 'Other draft');
      await symlink(repo, path.join(dir, 'link'));
      const bodyPath =
        kind === 'absolute' ? path.join(repo, topic.bodyPath) : '.haive/kb-draft/missing.md';
      const output =
        kind === 'update'
          ? { updates: [{ path: 'old.md', title: 'Update', bodyPath }] }
          : {
              entries: [
                kind === 'omitted'
                  ? { ...local, id: topic.id, sections: [] }
                  : { ...topic, bodyPath },
              ],
            };
      const out = await apply(output, { selectedTopics: [topic.id] });
      const kept = keptDirectory(out.degradedNote);
      await knowledgeQaResolveStep.llm!.prepareWorkspace!({
        ctx: ctx(),
        detected: {},
        formValues: {},
      } as never);
      expect(await readFile(path.join(kept, 'topic.md'), 'utf8')).toContain('Keep this draft.');
      expect(await readFile(path.join(kept, 'nested/other.md'), 'utf8')).toBe('Other draft');
      expect((await readdir(kept)).sort()).toEqual(['nested', 'topic.md']);
    },
  );

  it('refuses a partial section or raw text at the staged body limit', async () => {
    const { bodyPath } = await stagedTopic('topic');
    for (const read of [drafts.readKbBodyFile, drafts.readKbBodyText]) {
      await expect(read(repo, bodyPath, undefined, 12)).rejects.toMatchObject({
        code: 'KB_BODY_TOO_LARGE',
      });
    }
  });

  it('reads a staged body under the default limit when none is passed', async () => {
    const { bodyPath } = await stagedTopic('topic');
    const read = vi.spyOn(fsSafe, 'readFileNoFollow');
    await drafts.readKbBodyFile(repo, bodyPath);
    await drafts.readKbBodyText(repo, bodyPath);
    expect(read.mock.calls.map((call) => call[2]?.maxBytes)).toEqual([
      drafts.KB_BODY_MAX_BYTES,
      drafts.KB_BODY_MAX_BYTES,
    ]);
  });

  function limitDraftCopies() {
    const keep = drafts.keepKbDrafts;
    vi.spyOn(drafts, 'keepKbDrafts').mockImplementation((root, task, paths, log) =>
      keep(root, task, paths, log, { maxFileBytes: 5, maxTotalBytes: 7 }),
    );
  }

  it('skips oversized drafts and spends the remaining keep budget on smaller siblings', async () => {
    const topic = await stagedTopic('topic');
    limitDraftCopies();
    const copy = vi.spyOn(fsSafe, 'copyFileNoFollow');
    const entries = [];
    for (const [id, text] of [
      ['large', '123456'],
      ['fits', '12345'],
      ['over', '123'],
      ['last', 'é'],
    ] as const) {
      const bodyPath = '.haive/kb-draft/' + id + '.md';
      await writeFile(path.join(repo, bodyPath), text);
      entries.push({ ...topic, id, bodyPath });
    }
    const out = await apply({ entries }, { selectedTopics: entries.map((e) => e.id) });
    const kept = keptDirectory(out.degradedNote);
    expect((await readdir(kept)).sort()).toEqual(['fits.md', 'last.md']);
    expect(await readFile(path.join(kept, 'last.md'), 'utf8')).toBe('é');
    expect(out.degradedNote).toMatch(/not kept.*large\.md.*over\.md.*next dispatch/i);
    expect(copy.mock.calls.map((call) => call[4]?.maxBytes)).toEqual([5, 2]);
    expect(drafts.KB_BODY_MAX_BYTES).toBe(1024 * 1024);
    expect(drafts.KB_KEEP_MAX_BYTES).toBe(8 * 1024 * 1024);
  });

  it('reports oversized drafts without promising an empty kept directory', async () => {
    const topic = await stagedTopic('INDEX');
    limitDraftCopies();
    const out = await apply({ entries: [topic] }, { selectedTopics: [topic.id] });
    expect(out.degradedNote).toMatch(/not kept.*topic\.md.*next dispatch/i);
    expect(out.degradedNote).not.toContain('.haive/kb-kept/');
  });

  it('keeps a sibling draft and warns when the fallback listing stops early', async () => {
    const topic = await stagedTopic('INDEX');
    const context = ctx();
    const warn = vi.spyOn(context.logger, 'warn').mockImplementation(() => {});
    await writeFile(path.join(repo, '.haive/kb-draft/other.md'), 'More');
    vi.spyOn(fsSafe, 'walkFilesNoFollow').mockImplementation(async function* () {
      yield { path: 'other.md', size: 4 };
      throw failure;
    });
    const out = await apply(
      { entries: [topic, { ...local, sections: [] }] },
      { selectedTopics: [topic.id, local.id] },
      context,
    );
    expect((await readdir(keptDirectory(out.degradedNote))).sort()).toEqual([
      'other.md',
      'topic.md',
    ]);
    expect(out.degradedNote).toMatch(/could not list.*next dispatch/i);
    expect(warn).toHaveBeenCalledWith(
      { name: 'Error', code: 'EIO' },
      expect.stringContaining('draft'),
    );
    expect(JSON.stringify(warn.mock.calls)).not.toContain('private');
  });

  it.each(['resolve', 'copy'])(
    'keeps a sibling draft after a %s error and logs only safe details',
    async (phase) => {
      const topic = await stagedTopic('INDEX');
      const context = ctx();
      const warn = vi.spyOn(context.logger, 'warn').mockImplementation(() => {});
      const bodyPath =
        '.haive/kb-draft/private-' + (phase === 'resolve' ? 'x'.repeat(256) : 'draft.md');
      if (phase === 'copy') {
        await writeFile(path.join(repo, bodyPath), 'No sections');
        vi.spyOn(fsSafe, 'copyFileNoFollow').mockRejectedValueOnce(failure);
      }
      const out = await apply(
        { entries: [{ ...topic, id: 'bad', bodyPath }, topic] },
        { selectedTopics: ['bad', topic.id] },
        context,
      );
      const kept = keptDirectory(out.degradedNote);
      expect(await readdir(kept)).toEqual(['topic.md']);
      expect(warn).toHaveBeenCalledWith(
        expect.objectContaining({
          name: 'Error',
          code: phase === 'resolve' ? 'ENAMETOOLONG' : 'EIO',
        }),
        expect.stringContaining('draft'),
      );
      expect(JSON.stringify(warn.mock.calls)).not.toMatch(/private|"err"/);
      if (phase === 'copy')
        expect(out.degradedNote).toMatch(/not kept.*private-draft\.md.*next dispatch/i);
    },
  );

  it.each([null, '', '!*\n'])(
    'keeps staging out of a full-tree onboarding Git stage (agent .gitignore %j)',
    async (agentIgnore) => {
      const topic = await stagedTopic('INDEX');
      // The agent can write the staging directory, so an ignore file it left there is not trusted.
      if (agentIgnore !== null)
        await writeFile(path.join(repo, '.haive/kb-draft/.gitignore'), agentIgnore);
      await apply({ entries: [topic] }, { selectedTopics: [topic.id] });
      expect(await readFile(path.join(repo, '.haive/kb-draft/.gitignore'), 'utf8')).toBe('*\n');
      expect(await readFile(path.join(repo, topic.bodyPath), 'utf8')).toContain('Keep this draft.');
      await writeFile(path.join(repo, 'README.md'), '# Project');
      execFileSync('git', ['init', '-q'], { cwd: repo });
      execFileSync('git', ['add', '-A'], { cwd: repo });
      const staged = execFileSync('git', ['ls-files'], { cwd: repo, encoding: 'utf8' });
      expect(staged).toContain('README.md');
      expect(staged).not.toMatch(/\.haive\/kb-(draft|kept)\//);
    },
  );

  it('reads the same staged bodies on a second apply after keeping a draft', async () => {
    const topic = await stagedTopic('INDEX');
    const bodyPath = '.haive/kb-draft/rule.md';
    await writeFile(path.join(repo, bodyPath), '## Rule\n\nUse a file.\n');
    const output = { entries: [topic, entry({ sections: undefined, bodyPath })] };
    const answer = { selectedTopics: ['INDEX', 'no-inline-svg'] };
    const first = await apply(output, answer);
    keptDirectory(first.degradedNote);
    const replay = await apply(output, answer);
    expect(replay.globalPromoted).toBe(1);
    expect(replay.degradedNote).not.toMatch(/could not be read/i);
    expect(
      await readFile(path.join(keptDirectory(replay.degradedNote), 'topic.md'), 'utf8'),
    ).toContain('Keep this draft.');
  });

  it('keeps regular files only and never follows staged links', async () => {
    const topic = await stagedTopic('INDEX');
    const dir = path.join(repo, '.haive/kb-draft');
    await symlink(path.join(dir, 'topic.md'), path.join(dir, 'link.md'));
    await symlink(repo, path.join(dir, 'linked'));
    const output = {
      entries: [
        topic,
        { ...topic, id: 'leaf', bodyPath: '.haive/kb-draft/link.md' },
        { ...topic, id: 'parent', bodyPath: '.haive/kb-draft/linked/secret.md' },
      ],
    };
    await writeFile(path.join(repo, 'secret.md'), 'Private');
    const out = await apply(output, { selectedTopics: ['INDEX', 'leaf', 'parent'] });
    const kept = keptDirectory(out.degradedNote);
    expect(await readdir(kept)).toEqual(['topic.md']);
  });

  it('passes the repository owner when creating kept directories and files', async () => {
    const topic = await stagedTopic('INDEX');
    const copy = vi.spyOn(fsSafe, 'copyFileNoFollow');
    const write = vi.spyOn(fsSafe, 'writeFileNoFollow');
    const { uid, gid } = (await fsSafe.lstatNoFollow(repo, ''))!.stats;
    const out = await apply({ entries: [topic] }, { selectedTopics: ['INDEX'] });
    const kept = path.relative(repo, keptDirectory(out.degradedNote));
    const options = expect.objectContaining({ createParents: true, owner: { uid, gid } });
    expect(write).toHaveBeenCalledWith(repo, '.haive/kb-kept/.gitignore', '*\n', options);
    expect(copy).toHaveBeenCalledWith(repo, topic.bodyPath, repo, kept + '/topic.md', options);
  });

  it('keeps unsaved drafts across 09_2 and 08 dispatches and repeated attempts', async () => {
    const keep = async () => {
      const topic = await stagedTopic('INDEX');
      const out = await apply({ entries: [topic] }, { selectedTopics: [topic.id] });
      return keptDirectory(out.degradedNote);
    };
    const first = await keep();
    for (const step of [knowledgeQaResolveStep, knowledgeAcquisitionStep]) {
      await step.llm!.prepareWorkspace!({ ctx: ctx(), detected: {}, formValues: {} } as never);
      await expect(readFile(path.join(repo, '.haive/kb-draft/topic.md'))).rejects.toMatchObject({
        code: 'ENOENT',
      });
      expect(await readFile(path.join(first, 'topic.md'), 'utf8')).toContain('Keep this draft.');
    }
    const second = await keep();
    expect(second).not.toBe(first);
    expect(await readFile(path.join(first, 'topic.md'), 'utf8')).toContain('Keep this draft.');
    expect(await readFile(path.join(repo, '.haive/kb-kept/.gitignore'), 'utf8')).toBe('*\n');
  });

  it('keeps only unsaved and ticked unreadable bodies, including nested files', async () => {
    const topic = await stagedTopic('INDEX');
    const dir = path.join(repo, '.haive/kb-draft');
    await mkdir(path.join(dir, 'nested'));
    const staged = async (id: string, text: string) => {
      const bodyPath = '.haive/kb-draft/nested/' + id + '.md';
      await writeFile(path.join(repo, bodyPath), text);
      return { ...topic, id, bodyPath };
    };
    const entries = [
      topic,
      await staged('saved', '## Saved\n\nOK'),
      await staged('bad', 'No sections'),
      await staged('unticked', 'No sections'),
      {
        ...(await staged('promoted', '## Rule\n\nUse a file.')),
        scope: 'global',
        category: 'anti_pattern',
      },
    ];
    const out = await apply({ entries }, { selectedTopics: ['INDEX', 'saved', 'bad', 'promoted'] });
    expect(out.written.map((w) => w.id).sort()).toEqual(['promoted', 'saved']);
    const kept = keptDirectory(out.degradedNote);
    expect(await readdir(kept, { recursive: true })).toEqual(
      expect.arrayContaining(['topic.md', 'nested/bad.md']),
    );
    expect(await readdir(path.join(kept, 'nested'))).toEqual(['bad.md']);
  });

  async function keepFor(taskId: string) {
    const topic = await stagedTopic('INDEX');
    const out = await apply(
      { entries: [topic] },
      { selectedTopics: ['INDEX'] },
      { ...ctx(), taskId },
    );
    return keptDirectory(out.degradedNote);
  }

  it('names the task with its first eight characters and hash', async () => {
    const kept = await keepFor('abcd1234-5678');
    expect(path.basename(path.dirname(kept))).toMatch(/^abcd1234-[0-9a-f]{64}$/);
  });

  it('keeps three attempts including the latest and expires only wholly stale tasks', async () => {
    const old = new Date(Date.now() - 31 * 86400000);
    const stale = await keepFor('stale');
    await utimes(stale, old, old);
    const recent = await keepFor('recent');
    const earlier = await keepFor('recent');
    await utimes(earlier, old, old);
    const attempts: string[] = [];
    for (let i = 4; i > 0; i--) {
      const kept = await keepFor('active');
      const time = new Date(Date.now() - i * 86400000);
      await utimes(kept, time, time);
      attempts.push(kept);
    }
    expect.soft((await readdir(path.dirname(attempts[3]!))).sort()).toEqual(
      attempts
        .slice(1)
        .map((a) => path.basename(a))
        .sort(),
    );
    await expect(readdir(path.dirname(stale))).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await readFile(path.join(recent, 'topic.md'), 'utf8')).toContain('Keep this draft.');
    expect(await readdir(path.dirname(recent))).toHaveLength(2);
  });

  it('logs a failed expiry without preventing the next keep', async () => {
    const stale = await keepFor('old');
    const past = new Date(0);
    await utimes(stale, past, past);
    const remove = fsSafe.removeNoFollow;
    const spy = vi.spyOn(fsSafe, 'removeNoFollow').mockImplementation(async (root, rel, opts) => {
      if (rel === path.relative(repo, path.dirname(stale))) throw failure;
      return remove(root, rel, opts);
    });
    const context = ctx();
    const warn = vi.spyOn(context.logger, 'warn');
    const topic = await stagedTopic('INDEX');
    const out = await apply({ entries: [topic] }, { selectedTopics: ['INDEX'] }, context);
    expect(await readdir(keptDirectory(out.degradedNote))).toEqual(['topic.md']);
    expect(spy).toHaveBeenCalled();
    expect(warn).toHaveBeenCalledWith(expect.objectContaining({ code: 'EIO' }), expect.any(String));
    expect(JSON.stringify(warn.mock.calls)).not.toContain('private storage path');
  });

  it.each([
    ['06_5', async () => (await agentDiscoveryStep.detect!(ctx())).__fileTree],
    ['08', async () => (await knowledgeAcquisitionStep.detect!(ctx())).__fileTree],
    ['09', async () => (await knowledgeQaPrepStep.detect!(ctx())).__fileTree],
    ['09_5', async () => collectShortFileTree(repo)],
  ] as const)('excludes .haive from the %s prompt file tree', async (_, tree) => {
    const dir = path.join(repo, '.haive/kb-kept/task/attempt');
    await mkdir(dir, { recursive: true });
    await writeFile(path.join(dir, 'draft.md'), 'Scratch');
    await writeFile(path.join(repo, 'source.ts'), 'Source');
    expect(await tree()).toBe('source.ts');
  });

  it('warns when a linked archive leaves the draft in temporary staging', async () => {
    const topic = await stagedTopic('INDEX');
    await symlink(repo, path.join(repo, '.haive/kb-kept'));
    const out = await apply({ entries: [topic] }, { selectedTopics: [topic.id] });
    expect(out.degradedNote).toMatch(/\.haive\/kb-draft.*next dispatch/i);
    expect(await readFile(path.join(repo, topic.bodyPath), 'utf8')).toContain('Keep this draft.');
    await expect(readFile(path.join(repo, '.gitignore'))).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it.each(['invalid', 'linked'])('keeps a refused local draft (%s path)', async (kind) => {
    const topic = await stagedTopic(kind === 'invalid' ? '../escape' : 'linked');
    const patterns = path.join(repo, '.haive-data/knowledge_base/TECH_PATTERNS');
    if (kind === 'linked') {
      await mkdir(patterns, { recursive: true });
      await symlink(repo, path.join(patterns, 'drupal'));
      topic.category = 'tech_pattern';
    }
    const out = await apply({ entries: [topic] }, { selectedTopics: [topic.id] });

    expect(out.written).toEqual([]);
    expect.soft(out.degradedNote).toMatch(/not saved.*No inline SVG.*path.*refused/i);
    expect(out.degradedNote ?? '').not.toContain(repo);
    expect(
      await readFile(
        path.join(keptDirectory(out.degradedNote), path.basename(topic.bodyPath)),
        'utf8',
      ),
    ).toContain('Keep this draft.');
  });

  it('keeps an update draft for an unknown path', async () => {
    const topic = await stagedTopic('update');
    const unknown = path.join(repo, 'unknown.md');
    const out = await apply({ updates: [{ ...topic, path: unknown }] });

    expect(out.unknownPaths).toEqual([unknown]);
    expect.soft(out.degradedNote).toMatch(/not saved.*No inline SVG.*unknown/i);
    expect(out.degradedNote ?? '').not.toContain(repo);
    expect(
      await readFile(
        path.join(keptDirectory(out.degradedNote), path.basename(topic.bodyPath)),
        'utf8',
      ),
    ).toContain('Keep this draft.');
  });

  it('keeps the second local draft for a shared slot and writes only the first', async () => {
    const topic = await stagedTopic('second');
    const entries = [local, topic].map((e) => ({ ...e, canonical: 'ARCHITECTURE' }));
    const out = await apply({ entries }, { selectedTopics: ['local', 'second'] });

    expect(out.written).toMatchObject([{ id: 'local' }]);
    expect(await readFile(out.written[0]!.filePath, 'utf8')).not.toContain('Keep this draft.');
    expect.soft(out.degradedNote).toMatch(/not saved.*second.*another topic/i);
    expect(
      await readFile(
        path.join(keptDirectory(out.degradedNote), path.basename(topic.bodyPath)),
        'utf8',
      ),
    ).toContain('Keep this draft.');
  });

  it('recognises a selected local topic whose exact bytes already exist', async () => {
    const output = { entries: [local] };
    const values = { selectedTopics: ['local'] };
    await apply(output, values);
    const retry = await apply(output, values);
    expect(retry.degradedNote).toBeUndefined();
    expect(retry.written).toMatchObject([{ id: 'local', source: 'llm' }]);
  });

  it('saves the selected topic locally when global promotion returns null', async () => {
    h.promote.mockResolvedValueOnce(null);
    const out = await apply({ entries: [entry()] });

    expect(h.promote).toHaveBeenCalledOnce();
    expect(out.globalPromoted).toBe(0);
    expect(out.written).toMatchObject([{ id: 'no-inline-svg', source: 'llm' }]);
    expect(await readFile(out.written[0]!.filePath, 'utf8')).toContain('Reference a file instead.');
    expect(out.degradedNote).toMatch(/global/i);
    expect(out.degradedNote).not.toMatch(/citation scan|not saved/i);
  });

  it('reports an ordinary local topic that would be replaced by the generated index', async () => {
    const out = await apply(
      { entries: [{ ...local, id: 'INDEX' }] },
      { selectedTopics: ['INDEX'] },
    );
    expect(out.degradedNote).toMatch(/not saved.*INDEX/i);
    expect(out.written).toEqual([]);
  });

  it('keeps unsaved global drafts when the topic would occupy the generated index', async () => {
    h.promote.mockResolvedValueOnce(null);
    const bodyPath = '.haive/kb-draft/rule.md';
    await mkdir(path.join(repo, '.haive/kb-draft'), { recursive: true });
    await writeFile(path.join(repo, bodyPath), '## Rule\n\nUse an external SVG.\n');
    const out = await apply(
      {
        entries: [
          entry({ id: 'INDEX', category: 'general', sections: undefined, bodyPath }),
          local,
        ],
      },
      { selectedTopics: ['INDEX', 'local'] },
    );

    expect(out.degradedNote).toMatch(/not saved.*INDEX/i);
    expect(out.written).toMatchObject([{ id: 'local' }]);
    expect(
      await readFile(path.join(keptDirectory(out.degradedNote), path.basename(bodyPath)), 'utf8'),
    ).toContain('Use an external SVG.');
  });

  it('recognises the same failed promotion on each apply without copying or reporting a loss', async () => {
    vi.spyOn(scan, 'readKbScanDirectory').mockRejectedValue(failure);
    const output = { entries: [entry()] };
    const first = await apply(output);
    const second = await apply(output);
    const third = await apply(output);

    expect(first.kbFileCount).toBe(1);
    expect.soft(second.kbFileCount).toBe(1);
    expect.soft(third.degradedNote).not.toMatch(/not saved/i);
    expect(third.written).toEqual([]);
  });

  it('recognises an identical id fallback on retry without claiming an existing page', async () => {
    const kb = path.join(repo, '.haive-data/knowledge_base');
    await mkdir(kb, { recursive: true });
    await writeFile(path.join(kb, 'CODING_STANDARDS.md'), '# Keep me');
    vi.spyOn(scan, 'readKbScanDirectory').mockRejectedValue(failure);
    const output = { entries: [entry({ canonical: 'CODING_STANDARDS' })] };
    await apply(output);
    const retry = await apply(output);

    expect(retry.degradedNote).not.toMatch(/not saved/i);
    expect(retry.written).toEqual([]);
    expect(retry.kbFileCount).toBe(2);
  });

  it('distinguishes an omitted body from a failed read', async () => {
    const output = { entries: [entry({ sections: [] })] };
    const snapshot = { ...detected };
    await knowledgeAcquisitionStep.prepareForm!(ctx(), snapshot, output);
    const form = knowledgeAcquisitionStep.form!(ctx(), snapshot, output)!;
    const out = await apply(output, {}, ctx(), snapshot);

    expect(out.written).toEqual([]);
    expect(out.degradedNote).toMatch(/not saved.*no-inline-svg.*no body/i);
    expect(out.degradedNote).not.toMatch(/read|citation/i);
    expect(form.fields[0]).toMatchObject({
      options: [{ label: expect.stringMatching(/no body/i) }],
    });
  });

  it('omits agent text and raw errors from topic and write diagnostics', async () => {
    const context = ctx();
    const warn = vi.spyOn(context.logger, 'warn').mockImplementation(() => {});
    const info = vi.spyOn(context.logger, 'info').mockImplementation(() => {});
    Object.assign(context.db, {
      insert: () => {
        throw failure;
      },
    });
    await apply(
      { entries: [entry({ id: 'private-id', tech: 'private-tech' })] },
      { selectedTopics: ['private-id'] },
      context,
    );
    expect(warn).toHaveBeenCalledWith(
      expect.objectContaining({ taskStepId: 'ts1', name: 'Error', code: 'EIO' }),
      expect.stringContaining('recorded'),
    );
    expect(JSON.stringify([...warn.mock.calls, ...info.mock.calls])).not.toMatch(/private|"err"/);
  });

  it('logs staged body failure codes without the declared path or error text', async () => {
    const context = ctx();
    const warn = vi.spyOn(context.logger, 'warn');
    const read = fsSafe.lstatNoFollow;
    vi.spyOn(fsSafe, 'lstatNoFollow').mockImplementation(async (anchor, rel, opts) => {
      if (rel.endsWith('private.md')) throw failure;
      return read(anchor, rel, opts);
    });
    await apply(
      {
        entries: ['missing.md', 'private.md'].map((file) =>
          entry({ sections: undefined, bodyPath: '.haive/kb-draft/' + file }),
        ),
      },
      {},
      context,
    );

    expect(warn).toHaveBeenCalledWith(
      expect.objectContaining({ taskStepId: 'ts1', count: 2, codes: ['KB_BODY_MISSING', 'EIO'] }),
      expect.stringMatching(/body/i),
    );
    expect(JSON.stringify(warn.mock.calls)).not.toMatch(/private|missing\.md/);
  });

  it('indexes both titles on a shared page and ignores headings inside code', async () => {
    vi.spyOn(scan, 'readKbScanDirectory').mockRejectedValueOnce(failure);
    const output = {
      entries: [
        entry({ sections: [{ heading: 'Example', body: '~~~sh\n# Example comment\n~~~' }] }),
        entry({ id: 'other', title: 'Avoid duplicate markup' }),
      ],
    };
    await apply(output, { selectedTopics: ['no-inline-svg', 'other'] });
    const index = await readFile(path.join(repo, '.haive-data/knowledge_base/INDEX.md'), 'utf8');
    expect(index).toContain('No inline SVG');
    expect(index).toContain('Avoid duplicate markup');
    expect(index).not.toContain('Example comment');
    expect(index.match(/drupal-mistakes\.md/g)).toHaveLength(1);
  });

  it.each(['scan failure', 'deduplicated promotion'])(
    'protects a kept re-route from a later placement after a %s',
    async (reason) => {
      const kb = path.join(repo, '.haive-data/knowledge_base');
      await mkdir(kb, { recursive: true });
      const kept = 'CODING_STANDARDS.md';
      const original = '# Coding standards\n\nKeep these edits.\n';
      const other = '# More standards\n\nA different page.\n';
      await writeFile(path.join(kb, kept), original);
      await writeFile(path.join(kb, 'other.md'), other);
      if (reason === 'scan failure') {
        vi.spyOn(scan, 'readKbScanDirectory').mockRejectedValueOnce(failure);
      } else {
        h.promote.mockResolvedValueOnce({ id: 'existing', deduped: true });
      }

      const out = await apply(
        {
          placements: [
            { path: kept, scope: 'global' },
            { path: 'other.md', canonical: 'CODING_STANDARDS', scope: 'local' },
          ],
        },
        { rerouteGlobal: [kept] },
      );

      expect(h.promote).toHaveBeenCalledTimes(reason === 'deduplicated promotion' ? 1 : 0);
      expect(await readFile(path.join(kb, kept), 'utf8')).toBe(original);
      expect(await readFile(path.join(kb, 'other.md'), 'utf8')).toBe(other);
      expect(out.removedPaths).toBeUndefined();
    },
  );

  it('saves a failed promotion by id when the category page exists', async () => {
    const kb = path.join(repo, '.haive-data/knowledge_base');
    await mkdir(path.join(kb, 'ANTI_PATTERNS'), { recursive: true });
    const category = path.join(kb, 'ANTI_PATTERNS/drupal-mistakes.md');
    await writeFile(category, '# Existing rules');
    vi.spyOn(scan, 'readKbScanDirectory').mockRejectedValueOnce(failure);

    const out = await apply({ entries: [entry()] });

    const fallback = path.join(kb, 'no-inline-svg.md');
    expect(out.written).toEqual([{ id: 'no-inline-svg', filePath: fallback, source: 'llm' }]);
    expect(await readFile(fallback, 'utf8')).toContain('# No inline SVG');
    expect(await readFile(category, 'utf8')).toBe('# Existing rules');
    expect(out.degradedNote).not.toMatch(/not saved/i);
  });

  it('reports a failed promotion as not saved when both the canonical and id pages exist', async () => {
    const kb = path.join(repo, '.haive-data/knowledge_base');
    await mkdir(kb, { recursive: true });
    const canonical = path.join(kb, 'CODING_STANDARDS.md');
    const fallback = path.join(kb, 'no-inline-svg.md');
    await writeFile(canonical, '# Existing rules');
    await writeFile(fallback, '# Existing SVG');
    vi.spyOn(scan, 'readKbScanDirectory').mockRejectedValueOnce(failure);

    const out = await apply({ entries: [entry({ canonical: 'CODING_STANDARDS' })] });

    expect(out.written).toEqual([]);
    expect(out.degradedNote).toMatch(/not saved.*no-inline-svg/i);
    expect(out.degradedNote).not.toMatch(/kept/i);
    expect(await readFile(canonical, 'utf8')).toBe('# Existing rules');
    expect(await readFile(fallback, 'utf8')).toBe('# Existing SVG');
  });

  it('keeps the staged body of a topic it reports as not saved', async () => {
    const kb = path.join(repo, '.haive-data/knowledge_base');
    await mkdir(kb, { recursive: true });
    await writeFile(path.join(kb, 'CODING_STANDARDS.md'), '# Existing rules');
    await writeFile(path.join(kb, 'no-inline-svg.md'), '# Existing SVG');
    const bodyPath = '.haive/kb-draft/rule.md';
    await mkdir(path.join(repo, '.haive/kb-draft'), { recursive: true });
    await writeFile(path.join(repo, bodyPath), '## Rule\n\nUse an external SVG.\n');
    vi.spyOn(scan, 'readKbScanDirectory').mockRejectedValueOnce(failure);

    const out = await apply({
      entries: [entry({ canonical: 'CODING_STANDARDS', sections: undefined, bodyPath })],
    });

    expect(out.degradedNote).toMatch(/not saved.*no-inline-svg/i);
    expect(
      await readFile(path.join(keptDirectory(out.degradedNote), path.basename(bodyPath)), 'utf8'),
    ).toContain('Use an external SVG.');
  });

  it.each(['earlier placement', 'null promotion', 'failed body read'])(
    'protects the ticked source from a competing placement (%s)',
    async (reason) => {
      const kb = path.join(repo, '.haive-data/knowledge_base');
      await mkdir(kb, { recursive: true });
      const kept = 'CODING_STANDARDS.md';
      await writeFile(path.join(kb, kept), '# Original edits');
      await writeFile(path.join(kb, 'other.md'), '# Other standards');
      const placements = [
        { path: kept, scope: 'global' },
        { path: 'other.md', canonical: 'CODING_STANDARDS' },
      ];
      if (reason === 'earlier placement') {
        placements.reverse();
        vi.spyOn(scan, 'readKbScanDirectory').mockRejectedValueOnce(failure);
      } else if (reason === 'null promotion') {
        h.promote.mockResolvedValueOnce(null);
      } else {
        const read = fsSafe.readFileNoFollow;
        vi.spyOn(fsSafe, 'readFileNoFollow').mockImplementation(async (anchor, rel, opts) =>
          rel === '.haive-data/knowledge_base/CODING_STANDARDS.md' ? null : read(anchor, rel, opts),
        );
      }

      const out = await apply({ placements }, { rerouteGlobal: [kept] });

      expect(h.promote).toHaveBeenCalledTimes(reason === 'null promotion' ? 1 : 0);
      expect(await readFile(path.join(kb, kept), 'utf8')).toBe('# Original edits');
      expect(await readFile(path.join(kb, 'other.md'), 'utf8')).toBe('# Other standards');
      expect(out.removedPaths).toBeUndefined();
    },
  );

  it('keeps a ticked source kept local when the miner lists it twice', async () => {
    const kb = path.join(repo, '.haive-data/knowledge_base');
    await mkdir(kb, { recursive: true });
    const kept = 'CODING_STANDARDS.md';
    await writeFile(path.join(kb, kept), '# Original edits');
    const out = await apply(
      {
        placements: [
          {
            path: kept,
            scope: 'global',
            category: 'anti_pattern',
            tech: 'not-installed',
            canonical: 'CODING_STANDARDS',
          },
          { path: kept, category: 'anti_pattern', tech: 'not-installed' },
        ],
      },
      { rerouteGlobal: [kept] },
    );
    expect(h.promote).not.toHaveBeenCalled();
    expect(await readFile(path.join(kb, kept), 'utf8')).toBe('# Original edits');
    expect(out.removedPaths).toBeUndefined();
  });

  it('selects duplicate ids independently and counts each staged body before filtering', async () => {
    const first = await stagedTopic('repeat');
    const bodyPath = '.haive/kb-draft/second.md';
    await writeFile(path.join(repo, bodyPath), '## One\n\nFirst.\n\n## Two\n\nSecond.\n');
    const output = {
      entries: [
        { ...first, title: 'First', confidence: 'low' },
        entry({ id: 'repeat', title: 'Second', sections: undefined, bodyPath }),
        { ...local, id: 'topic-1', confidence: 'low' },
      ],
    };
    const snapshot = { ...detected };
    await knowledgeAcquisitionStep.prepareForm!(ctx(), snapshot, output);
    const field = knowledgeAcquisitionStep.form!(ctx(), snapshot, output)!.fields[0]!;
    if (field.type !== 'multi-select') throw new Error('Expected topic choices');
    const values = field.options.map((o) => o.value);
    expect.soft(new Set(values).size).toBe(3);
    expect.soft(field.options[0]!.label).toMatch(/First.*1 section\b/);
    expect.soft(field.options[1]!.label).toMatch(/global.*Second.*2 sections/);
    expect(field.defaults).toEqual([values[1]]);
    await rm(path.join(repo, first.bodyPath));
    const out = await apply(output, { selectedTopics: field.defaults }, ctx(), snapshot);
    expect(out.degradedNote ?? '').not.toMatch(/not saved|could not be read|First/i);
    expect(out.written).toMatchObject([{ id: 'repeat', source: 'global' }]);
    expect(h.promote).toHaveBeenCalledOnce();
  });

  it('applies a shared value from a parked form to both original topics', async () => {
    const output = { entries: [local, entry({ id: local.id })] };
    const formSchema = {
      fields: [
        {
          id: 'selectedTopics',
          type: 'multi-select',
          options: [{ value: local.id }, { value: local.id }],
        },
      ],
    };
    const out = await apply(output, { selectedTopics: [local.id] }, ctx(formSchema));
    expect(out.written.map((row) => row.source).sort()).toEqual(['global', 'llm']);
    expect(h.promote).toHaveBeenCalledOnce();
  });

  it('does not promote an unticked duplicate of a local topic', async () => {
    const output = { entries: [local, entry({ id: local.id })] };
    const field = knowledgeAcquisitionStep.form!(ctx(), detected, output)!.fields[0]!;
    if (field.type !== 'multi-select') throw new Error('Expected topic choices');
    const out = await apply(
      output,
      { selectedTopics: [field.options[0]!.value] },
      ctx({ fields: [field] }),
    );
    expect(h.promote).not.toHaveBeenCalled();
    expect(out.written).toMatchObject([{ id: 'local', source: 'llm' }]);
  });

  it('writes identical rendered suggestions only once on a shared page', async () => {
    vi.spyOn(scan, 'readKbScanDirectory').mockRejectedValueOnce(failure);
    const out = await apply(
      { entries: [entry(), entry({ id: 'duplicate' })] },
      { selectedTopics: ['no-inline-svg', 'duplicate'] },
    );
    expect(out.written.map((row) => row.id)).toEqual(['no-inline-svg', 'duplicate']);
    const content = await readFile(out.written[0]!.filePath, 'utf8');
    expect(content.match(/^# No inline SVG$/gm)).toHaveLength(1);
  });

  it('discards an unticked failed body without marking the step incomplete', async () => {
    const topic = await stagedTopic('ignored');
    await writeFile(path.join(repo, topic.bodyPath), 'No sections');
    const out = await apply({ entries: [topic, local] }, { selectedTopics: [local.id] });
    expect(out.written).toMatchObject([{ id: local.id }]);
    expect(out.degradedNote).toBeUndefined();
    await expect(readdir(path.join(repo, '.haive/kb-kept'))).rejects.toMatchObject({
      code: 'ENOENT',
    });
    await expect(readdir(path.join(repo, '.haive/kb-draft'))).rejects.toMatchObject({
      code: 'ENOENT',
    });
  });

  it('names the selected topic not saved when its staged body is still unreadable', async () => {
    const snapshot = { ...detected };
    const output = {
      entries: [
        entry({ sections: undefined, bodyPath: '.haive/kb-draft/rule.md' }),
        entry({ id: 'ignored', sections: undefined, bodyPath: '.haive/kb-draft/other.md' }),
      ],
    };
    await knowledgeAcquisitionStep.prepareForm!(ctx(), snapshot, output);
    const out = await apply(output, {}, ctx(), structuredClone(snapshot));
    expect(out.written).toEqual([]);
    expect(out.degradedNote).toMatch(/not saved.*no-inline-svg/i);
    expect(out.degradedNote).toMatch(/body.*read/i);
    expect(out.degradedNote).not.toMatch(/ignored|citation scan|kept/i);
  });

  it('keeps same-id topics in separate local categories and retains canonical names on scan failure', async () => {
    vi.spyOn(scan, 'readKbScanDirectory').mockRejectedValueOnce(failure);
    const output = {
      entries: [
        entry(),
        entry({ category: 'best_practice', title: 'Link to SVG' }),
        entry({ id: 'rules', category: 'general', canonical: 'CODING_STANDARDS' }),
      ],
    };
    const field = knowledgeAcquisitionStep.form!(ctx(), detected, output)!.fields[0]!;
    if (field.type !== 'multi-select') throw new Error('Expected topic choices');
    expect(new Set(field.defaults).size).toBe(3);
    const out = await apply(output, { selectedTopics: field.defaults });

    const kb = path.join(repo, '.haive-data/knowledge_base');
    expect(h.promote).not.toHaveBeenCalled();
    expect(out.written.map((row) => path.relative(kb, row.filePath))).toEqual([
      'ANTI_PATTERNS/drupal-mistakes.md',
      'BEST_PRACTICES/drupal-best-practices.md',
      'CODING_STANDARDS.md',
    ]);
    expect(await readFile(out.written[0]!.filePath, 'utf8')).toContain('# No inline SVG');
    expect(await readFile(out.written[1]!.filePath, 'utf8')).toContain('# Link to SVG');
  });

  it('leaves unversioned topics local without a failed global decision when the scan fails', async () => {
    const snapshot = { ...detected };
    const output = { entries: [entry({ tech: 'missing' }), entry({ id: 'portable' })] };
    vi.spyOn(scan, 'readKbScanDirectory').mockRejectedValueOnce(failure);
    await knowledgeAcquisitionStep.prepareForm!(ctx(), snapshot, output);
    expect.soft(snapshot.__globalTopics).toEqual([false, 'failed']);

    const out = await apply(output, {}, ctx(), structuredClone(snapshot));
    expect(h.promote).not.toHaveBeenCalled();
    expect(out.degradedNote).toBeUndefined();
    expect(out.written[0]!.filePath).toMatch(/ANTI_PATTERNS\/missing-mistakes\.md$/);
  });

  it('keeps both failed drafts in their local file when they share a technology and category', async () => {
    vi.spyOn(scan, 'readKbScanDirectory').mockRejectedValueOnce(failure);
    const out = await apply(
      { entries: [entry(), entry({ id: 'other', title: 'Avoid duplicate markup' })] },
      { selectedTopics: ['no-inline-svg', 'other'] },
    );
    const file = path.join(repo, '.haive-data/knowledge_base/ANTI_PATTERNS/drupal-mistakes.md');
    expect(out.written.map((row) => row.filePath)).toEqual([file, file]);
    const content = await readFile(file, 'utf8');
    expect(content).toContain('# No inline SVG');
    expect(content).toContain('# Avoid duplicate markup');
  });

  it('reserves the re-route source when a path probe fails after a healthy scan', async () => {
    const kb = path.join(repo, '.haive-data/knowledge_base');
    await mkdir(kb, { recursive: true });
    const body = '# Standards\n\nSee `private.php`.\n';
    await writeFile(path.join(kb, 'CODING_STANDARDS.md'), body);
    await writeFile(path.join(kb, 'other.md'), '# Other standards\n');
    const listing = vi.spyOn(scan, 'readKbScanDirectory');
    const stat = fsSafe.lstatNoFollow;
    const probe = vi.fn().mockRejectedValue(failure);
    vi.spyOn(fsSafe, 'lstatNoFollow').mockImplementation((anchor, rel, opts) =>
      rel === 'private.php' ? probe() : stat(anchor, rel, opts),
    );

    const out = await apply(
      {
        placements: [
          { path: 'CODING_STANDARDS.md', category: 'anti_pattern', tech: 'drupal' },
          { path: 'other.md', canonical: 'CODING_STANDARDS' },
        ],
      },
      { rerouteGlobal: ['CODING_STANDARDS.md'] },
    );

    expect(listing).toHaveBeenCalledBefore(probe);
    expect(probe).toHaveBeenCalledOnce();
    expect(out.degradedNote).toMatch(/citation scan/i);
    expect(h.promote).not.toHaveBeenCalled();
    expect(await readFile(path.join(kb, 'CODING_STANDARDS.md'), 'utf8')).toBe(body);
    expect(out.removedPaths).toBeUndefined();
  });

  it('keeps a staged topic local if its body was unreadable only at form time', async () => {
    const snapshot = { ...detected };
    const bodyPath = '.haive/kb-draft/rule.md';
    const output = { entries: [entry({ sections: undefined, bodyPath })] };
    await knowledgeAcquisitionStep.prepareForm!(ctx(), snapshot, output);
    const form = knowledgeAcquisitionStep.form!(ctx(), snapshot, output)!;
    expect.soft(snapshot.__globalTopics).toEqual(['failed']);
    expect.soft(form.fields[0]).toMatchObject({
      options: [{ label: expect.stringMatching(/check.*could not.*this repository.*only/i) }],
    });

    await mkdir(path.join(repo, '.haive/kb-draft'), { recursive: true });
    await writeFile(path.join(repo, bodyPath), '## Rule\n\nUse an external SVG.\n');
    const out = await apply(output, {}, ctx(), structuredClone(snapshot));
    expect(h.promote).not.toHaveBeenCalled();
    expect(out.written).toMatchObject([{ id: 'no-inline-svg', source: 'llm' }]);
    expect(await readFile(out.written[0]!.filePath, 'utf8')).toContain('Use an external SVG.');
    expect(out.degradedNote).toMatch(/body.*read/i);
    expect(out.degradedNote).not.toMatch(/citation scan/i);
  });

  it('keeps a failed form check local even after recovery and a missing earlier body', async () => {
    const context = ctx();
    const warn = vi.spyOn(context.logger, 'warn');
    const snapshot = { ...detected };
    const listing = vi.spyOn(scan, 'readKbScanDirectory').mockRejectedValueOnce(failure);
    const output = {
      entries: [
        entry({ id: 'missing', sections: undefined, bodyPath: '.haive/kb-draft/missing.md' }),
        entry(),
        entry({ id: 'other', category: 'best_practice' }),
        local,
      ],
    };
    await knowledgeAcquisitionStep.prepareForm!(context, snapshot, output);
    const form = knowledgeAcquisitionStep.form!(context, snapshot, output)!;
    expect.soft(listing).toHaveBeenCalledTimes(1);
    expect
      .soft(warn)
      .toHaveBeenCalledWith(
        expect.objectContaining({ code: 'EIO' }),
        expect.stringMatching(/citation scan/i),
      );
    expect(JSON.stringify(warn.mock.calls)).not.toContain('private storage path');
    expect.soft(form.fields[0]).toMatchObject({
      options: [
        expect.anything(),
        ...Array(2).fill({
          label: expect.stringMatching(/check.*could not.*this repository.*only/i),
        }),
        expect.anything(),
      ],
    });
    listing.mockRestore();
    const out = await apply(
      output,
      { selectedTopics: ['no-inline-svg', 'other', 'local'] },
      ctx(),
      structuredClone(snapshot),
    );
    expect(h.promote).not.toHaveBeenCalled();
    expect(out.written.map((row) => row.id)).toEqual(['no-inline-svg', 'other', 'local']);
  });

  it('scans once before creating the KB and saves selected topics locally on failure', async () => {
    const context = ctx();
    const warn = vi.spyOn(context.logger, 'warn');
    const ensure = vi.spyOn(fsSafe, 'ensureDirNoFollow');
    const listing = vi.spyOn(scan, 'readKbScanDirectory').mockRejectedValueOnce(failure);
    const out = await apply(
      { entries: [entry(), local, entry({ id: 'other' })] },
      { selectedTopics: ['no-inline-svg', 'local', 'other'] },
      context,
    );
    expect(listing).toHaveBeenCalledTimes(1);
    expect(listing).toHaveBeenCalledBefore(ensure);
    expect(warn).toHaveBeenCalledWith(
      expect.objectContaining({ code: 'EIO' }),
      expect.stringMatching(/citation scan/i),
    );
    expect(JSON.stringify(out)).not.toContain('private storage path');
    expect(out.degradedNote).toMatch(/citation scan/i);
    expect(h.promote).not.toHaveBeenCalled();
    expect(out.written.map((row) => row.id)).toEqual(['no-inline-svg', 'local', 'other']);
    expect(await readFile(out.written[0]!.filePath, 'utf8')).toContain('Inline markup');
  });

  it('leaves a proposed re-route in place on scan failure and still writes a local topic', async () => {
    const kb = path.join(repo, '.haive-data/knowledge_base');
    await mkdir(kb, { recursive: true });
    const body = '# Drupal mistakes\n\nNever inline SVG.\n';
    await writeFile(path.join(kb, 'original.md'), body);
    vi.spyOn(scan, 'readKbScanDirectory').mockRejectedValueOnce(failure);
    const out = await apply(
      {
        entries: [local],
        placements: [{ path: 'original.md', category: 'anti_pattern', tech: 'drupal' }],
      },
      { selectedTopics: ['local'], rerouteGlobal: ['original.md'] },
    );
    expect(out.degradedNote).toMatch(/citation scan/i);
    expect(h.promote).not.toHaveBeenCalled();
    expect(await readFile(path.join(kb, 'original.md'), 'utf8')).toBe(body);
    expect(out.written).toMatchObject([{ id: 'local', source: 'llm' }]);
  });

  it('keeps only the affected entry local on a failed path probe', async () => {
    const stat = fsSafe.lstatNoFollow;
    vi.spyOn(fsSafe, 'lstatNoFollow').mockImplementation(async (anchor, rel, opts) => {
      if (rel === 'private.php') throw failure;
      return stat(anchor, rel, opts);
    });
    const out = await apply(
      { entries: [entry({ sourceFiles: ['private.php'] }), entry({ id: 'safe', title: 'Safe' })] },
      { selectedTopics: ['no-inline-svg', 'safe'] },
    );
    expect(out.degradedNote).toMatch(/citation scan/i);
    expect(h.promote).toHaveBeenCalledTimes(1);
    expect(h.promote.mock.calls[0]![1].title).toBe('Safe');
    expect(out.written).toContainEqual(
      expect.objectContaining({ id: 'no-inline-svg', source: 'llm' }),
    );
  });

  it('passes a global entry its description to the promotion', async () => {
    const out = await apply({
      entries: [entry({ description: 'Inline markup is copied into every cache entry.' })],
    });

    expect(h.promote).toHaveBeenCalledTimes(1);
    expect(h.promote.mock.calls[0]![1]).toMatchObject({
      title: 'No inline SVG',
      description: 'Inline markup is copied into every cache entry.',
    });
    expect(out.globalPromoted).toBe(1);
  });

  it('keeps it for an entry whose body the agent staged in a file, the form the prompt asks for', async () => {
    const draftDir = path.join(repo, '.haive', 'kb-draft');
    await mkdir(draftDir, { recursive: true });
    await writeFile(
      path.join(draftDir, 'no-inline-svg.md'),
      '## The wrong way\n\nInline markup is copied into every cache entry.\n\n## The right way\n\nReference a file instead.\n',
    );
    const { sections: _inline, ...staged } = entry({
      description: 'Inline markup is copied into every cache entry.',
      bodyPath: '.haive/kb-draft/no-inline-svg.md',
    });

    await apply({ entries: [staged] });

    expect(h.promote).toHaveBeenCalledTimes(1);
    expect(h.promote.mock.calls[0]![1]).toMatchObject({
      description: 'Inline markup is copied into every cache entry.',
    });
  });

  it('promotes an entry that has none, or one that is not a string, with no description', async () => {
    for (const description of [undefined, 42, { text: 'x' }]) {
      h.promote.mockClear();
      await apply({ entries: [entry({ description })] });
      expect(h.promote).toHaveBeenCalledTimes(1);
      expect(h.promote.mock.calls[0]![1].description).toBeUndefined();
    }
  });

  it('describes a re-routed existing file with nothing, since no model wrote a line for it', async () => {
    const kb = path.join(repo, '.haive-data', 'knowledge_base', 'ANTI_PATTERNS');
    await mkdir(kb, { recursive: true });
    await writeFile(
      path.join(kb, 'drupal-mistakes.md'),
      '# Drupal mistakes\n\nNever inline SVG.\n',
    );

    await apply(
      {
        entries: [],
        placements: [
          { path: 'ANTI_PATTERNS/drupal-mistakes.md', category: 'anti_pattern', tech: 'drupal' },
        ],
      },
      { selectedTopics: [], rerouteGlobal: ['ANTI_PATTERNS/drupal-mistakes.md'] },
    );

    expect(h.promote).toHaveBeenCalledTimes(1);
    expect(h.promote.mock.calls[0]![1].title).toBe('Drupal mistakes');
    expect(h.promote.mock.calls[0]![1].description).toBeUndefined();
  });
});

// The backstop that keeps an entry local when it leans on this repository's own code used to read the
// sections only, so a description naming one of its symbols reached every other project unchecked.
describe('08 and a description that names this repository', () => {
  beforeEach(async () => {
    await mkdir(path.join(repo, 'src'), { recursive: true });
    await writeFile(
      path.join(repo, 'src', 'Cart.php'),
      '<?php\nfunction acme_cart_total($cart) { return 0; }\n',
    );
  });

  it('T994w-2 marks only topics eligible for promotion after checking versions, paths and symbols', async () => {
    const bodyPath = '.haive/kb-draft/rule.md';
    await mkdir(path.join(repo, '.haive/kb-draft'), { recursive: true });
    await writeFile(path.join(repo, bodyPath), '## Rule\n\nCall acme_cart_total().\n');
    const entries = [
      entry({ id: 'version', scope: 'local', tech: 'missing' }),
      entry({ id: 'source', sourceFiles: ['src/Cart.php'] }),
      entry({ id: 'symbol', description: 'Call acme_cart_total().' }),
      entry({ id: 'staged', bodyPath, sections: undefined }),
      entry({ id: 'portable', scope: 'local' }),
    ];
    const preview = async (topics: typeof entries) => {
      const snapshot = { ...detected };
      await knowledgeAcquisitionStep.prepareForm!(ctx(), snapshot, { entries: topics });
      return knowledgeAcquisitionStep.form!(ctx(), snapshot, { entries: topics })!;
    };
    const form = await preview(entries);
    expect.soft(form.fields[0]).toMatchObject({
      options: entries.map(({ id }) => ({
        value: id,
        label: expect.stringMatching(id === 'portable' ? /^\[global\] / : /^(?!\[global\])/),
      })),
      defaults: entries.map((e) => e.id),
    });
    expect.soft(form.description).toMatch(/may be promoted/i);
    expect.soft((await preview(entries.slice(0, -1))).description).not.toContain('[global]');
    const out = await apply({ entries }, { selectedTopics: entries.map((e) => e.id) });
    expect(out.written.filter((row) => row.source === 'global').map((row) => row.id)).toEqual([
      'portable',
    ]);
  });

  it('keeps the entry local when its description calls a symbol this repository defines', async () => {
    const out = await apply({
      entries: [entry({ description: 'Never call acme_cart_total() before the cart is built.' })],
    });

    expect(h.promote).not.toHaveBeenCalled();
    expect(out.globalPromoted).toBe(0);
  });

  it('promotes the same entry once the description no longer does', async () => {
    await apply({
      entries: [entry({ description: 'Never total a cart before it is built.' })],
    });

    expect(h.promote).toHaveBeenCalledTimes(1);
  });
});

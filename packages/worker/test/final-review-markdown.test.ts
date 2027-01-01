import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { normalizeContent, sha256Hex } from '@haive/shared';
import type { StepContext } from '../src/step-engine/step-definition.js';
import {
  finalReviewStep,
  llmReviewMarkdown,
} from '../src/step-engine/steps/onboarding/11-final-review.js';

const FALLBACK = '# fallback\n';

it.each([
  { source: 'template', llmOutput: undefined },
  { source: 'llm', llmOutput: 'First line  \r\nNext line' },
])('records the normalized hash of the $source review it wrote', async ({ llmOutput }) => {
  const repoPath = await mkdtemp(path.join(tmpdir(), 'final-review-'));
  onTestFinished(() => rm(repoPath, { recursive: true, force: true }));
  const ctx = { repoPath, logger: { info: vi.fn() } } as unknown as StepContext;
  const output = await finalReviewStep.apply(ctx, {
    detected: { counts: { knowledgeBase: 1, skills: 1, agents: 1 }, findings: [] },
    formValues: { acknowledged: true, reviewerNotes: 'Some notes  \r\nMore notes' },
    llmOutput,
    iteration: 0,
    previousIterations: [],
  });
  const review = await readFile(path.join(repoPath, '.claude/onboarding-review.md'), 'utf8');
  expect(normalizeContent(review)).not.toBe(review);
  expect(output.reviewHash).toBe(sha256Hex(normalizeContent(review)));
});

describe('llmReviewMarkdown', () => {
  it('does not truncate a ```markdown-wrapped review that contains inner code blocks', () => {
    const review = [
      '# Onboarding final review',
      '',
      'Run:',
      '```bash',
      'pnpm test',
      '```',
      '',
      'Done.',
    ].join('\n');
    const out = llmReviewMarkdown(['```markdown', review, '```'].join('\n'), FALLBACK);
    expect(out.startsWith('# Onboarding final review')).toBe(true);
    expect(out).toContain('```bash');
    expect(out).toContain('pnpm test');
    expect(out).toContain('Done.');
  });

  it('unwraps a four-backtick or a tilde wrapper, inner fences intact', () => {
    const inner = ['# Review', '', '```ts', 'const x = 1;', '```'].join('\n');
    expect(llmReviewMarkdown(['````markdown', inner, '````'].join('\n'), 'fb')).toBe(`${inner}\n`);
    expect(llmReviewMarkdown(['~~~md', inner, '~~~'].join('\n'), 'fb')).toBe(`${inner}\n`);
  });

  it('keeps a reply whose last line is not a closing fence of its own', () => {
    for (const reply of [
      ['~~~markdown', '# Review', 'Use separator ~~~'].join('\n'),
      ['~~~md', '# Review', '    ~~~'].join('\n'),
      ['````markdown', '# Review', '```'].join('\n'),
    ]) {
      expect(llmReviewMarkdown(reply, FALLBACK)).toBe(`# Onboarding final review\n\n${reply}\n`);
    }
  });

  it('passes an unwrapped review through unchanged (plus trailing newline)', () => {
    const review = '# Onboarding final review\n\nAll good.';
    expect(llmReviewMarkdown(review, FALLBACK)).toBe(`${review}\n`);
  });

  it('keeps a bare code fence that is part of the content, not an outer wrapper', () => {
    const review = '# Review\n\n```ts\nconst x = 1;\n```';
    const out = llmReviewMarkdown(review, FALLBACK);
    expect(out).toContain('```ts');
    expect(out).toContain('const x = 1;');
  });

  it('prefixes a heading when the body does not start with #', () => {
    const out = llmReviewMarkdown('Just some notes.', FALLBACK);
    expect(out.startsWith('# Onboarding final review')).toBe(true);
    expect(out).toContain('Just some notes.');
  });

  it('returns the fallback for empty / non-string input', () => {
    expect(llmReviewMarkdown('', FALLBACK)).toBe(FALLBACK);
    expect(llmReviewMarkdown(null, FALLBACK)).toBe(FALLBACK);
    expect(llmReviewMarkdown('   ', FALLBACK)).toBe(FALLBACK);
  });
});

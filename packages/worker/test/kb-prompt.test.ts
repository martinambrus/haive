import { describe, expect, it } from 'vitest';
import { kbFilesPrompt } from '../src/step-engine/steps/onboarding/_kb-prompt.js';

describe('kbFilesPrompt empty state', () => {
  it('only reports omissions when every existing name is filtered', () => {
    const prompt = kbFilesPrompt(
      [
        { id: 'a', relPath: 'BAD\npath.md', title: 'Bad', sectionHeadings: [] },
        { id: 'b', relPath: 'BAD====.md', title: 'Bad', sectionHeadings: [] },
      ],
      '(no knowledge base files yet)',
    );
    expect(prompt).toBe(
      '(2 knowledge base files have names that cannot be listed safely and are left out.)',
    );
  });
  it('retains the empty fallback for a truly empty list', () => {
    expect(kbFilesPrompt([], 'Empty')).toBe('Empty');
  });
});

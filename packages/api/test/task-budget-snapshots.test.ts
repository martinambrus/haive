import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const sites = [
  'routes/tasks/index.ts',
  'lib/spawn-plan-task.ts',
  'routes/task-type-drafts.ts',
  'routes/global-kb.ts',
  'routes/upgrades.ts',
];
describe('every production task creator snapshots budget defaults in its INSERT', () => {
  for (const site of sites)
    it(site, () => {
      const source = readFileSync(new URL(`../src/${site}`, import.meta.url), 'utf8');
      const inserts = [
        ...source.matchAll(/\.insert\(schema\.tasks\)\s*\.values\(\{([\s\S]*?)\}\)/g),
      ];
      expect(inserts.length).toBe(1);
      expect(inserts[0]![1]).toMatch(/\.\.\.taskBudgetSnapshot\(/);
      if (site === 'routes/tasks/index.ts')
        expect(inserts[0]![1]).toContain('taskBudgetSnapshot(userId, body.budget)');
    });
});

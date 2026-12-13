import { expect, it } from 'vitest';
import { parseAttempt } from './_fix-attempts.js';
import { parseCoderResult } from '../../dag-executor.js';
import { parseImplementOutput } from './07-phase-2-implement.js';

const main = {
  issue_id: 'I1',
  outcome: 'completed',
  files_modified: [],
  debt_items: [],
  concerns: '',
  summary: 'Repaired the cache.',
  filesTouched: [],
};
const claim = { rootCause: 'new: stale cache', change: 'Invalidate cached data.', targets: [] };
const reply = (metadata: string) =>
  JSON.stringify(main) + '\n<fix_attempt>' + metadata + '</fix_attempt>';

it('reads a separate attempt trailer after the existing result envelope', () => {
  expect(parseAttempt(reply(JSON.stringify(claim)))).toMatchObject({ state: 'stated', ...claim });
});

it.each(['{broken', '{"rootCause":"new", "targets":42}', '[]'])(
  'malformed optional metadata never invalidates either main result: %s',
  (metadata) => {
    const raw = reply(metadata);
    expect(parseAttempt(raw).state).toBe('unstated');
    expect(parseCoderResult({ rawOutput: raw, parsedOutput: null } as never).parsed).toBe(true);
    expect(parseImplementOutput(raw)?.summary).toBe(main.summary);
  },
);

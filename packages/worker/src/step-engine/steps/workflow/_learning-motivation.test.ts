import { randomUUID } from 'node:crypto';
import { configService } from '@haive/shared';
import { drizzle } from 'drizzle-orm/pg-proxy';
import { afterEach, expect, it, vi } from 'vitest';
import type { StepContext } from '../../step-definition.js';
import { loadPreviousStepOutput } from '../onboarding/_helpers.js';
import { guidanceMotivations } from './_learning-motivation.js';

vi.mock('../onboarding/_helpers.js', async (original) => ({
  ...(await original<typeof import('../onboarding/_helpers.js')>()),
  loadPreviousStepOutput: vi.fn(),
}));

afterEach(() => vi.restoreAllMocks());

const invocationId = randomUUID();
const reports = new Map([
  [
    'defect',
    {
      invocationId,
      stepId: '08c-code-review',
      createdAt: new Date(),
      defect: { cause: 'prompt_ambiguity' as const, guidance: 'Name the directory' },
    },
  ],
]);
const earlier = randomUUID();
const revertEventId = randomUUID();
const prEventId = randomUUID();
const landedSha = 'a'.repeat(40);
const prNumber = '12';
const revert = { revertEventId, landedSha };
const pr = { prEventId, prNumber };

it.each([
  { name: 'revert with matching merge', motivation: { ...revert, ...pr } },
  { name: 'closed PR', motivation: pr },
  { name: 'revert with a later merge', motivation: revert },
])('rechecks the P7 link at 11e apply for a $name', async ({ motivation }) => {
  const hasRevert = 'revertEventId' in motivation;
  const eventId = hasRevert ? revertEventId : prEventId;
  const event = hasRevert
    ? [revertEventId, earlier, 'outcome.reverted', { landedSha }]
    : [prEventId, earlier, 'outcome.closed_unmerged', { prNumber }];
  const merge = [prEventId, earlier, 'outcome.merged', { prNumber, landedSha }];
  let current = true;
  const query = vi.fn(async (_sql: string, params: unknown[]) => ({
    rows: params.includes('outcome.merged')
      ? [merge]
      : current && params.includes(eventId)
        ? [event]
        : [],
  }));
  const ctx = {
    taskId: randomUUID(),
    userId: randomUUID(),
    db: drizzle(query),
    logger: { warn: vi.fn() },
  } as unknown as StepContext;
  vi.mocked(loadPreviousStepOutput).mockResolvedValue({
    id: randomUUID(),
    stepId: '11-phase-8-learning',
    status: 'done',
    round: 0,
    detect: {},
    iterations: [],
    output: { defectLinks: [{ invocationId, fingerprint: 'defect', motivation }] },
  });
  const flag = vi.spyOn(configService, 'getFresh').mockResolvedValue('true');
  const read = async () => (await guidanceMotivations(ctx, reports)).get('defect');
  expect(await read()).toEqual(motivation);
  flag.mockResolvedValue('false');
  query.mockClear();
  expect.soft(await read()).toBeUndefined();
  expect(query).not.toHaveBeenCalled();

  flag.mockResolvedValue('true');
  current = false;
  expect.soft(await read()).toBeUndefined();
  expect(query.mock.calls[0]?.[0]).toContain("successor.payload->>'supersedes'");
  expect(ctx.logger.warn).not.toHaveBeenCalled();
});

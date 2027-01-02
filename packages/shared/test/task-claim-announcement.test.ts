import { logger } from '../src/logger/index.js';
import { describe, it, expect, vi, afterEach } from 'vitest';
import { configService, CONFIG_KEYS } from '../src/config/config.service.js';
import { signTaskToken, verifyTaskToken } from '../src/task-token.js';
import {
  announcementSchema,
  claimDispatchContext,
  admitAnnouncement,
  canMountClaims,
  announcementKey,
  announcementTool,
  ANNOUNCEMENT_LIMITS,
  readClaimContext,
  announcementsEnabled,
  announcementData,
} from '../src/task-claim-announcement.js';

const id = 'aaaaaaaa-0000-0000-0000-000000000001';
const args = {
  paths: ['b', './a', 'a'],
  componentIds: [id, id],
  kind: 'rename',
  summary: 'Changed API',
};
const schema = announcementSchema();
afterEach(() => vi.restoreAllMocks());
describe('announcement protocol', () => {
  it('uses one bounded tool schema and canonical replay identity', () => {
    expect(ANNOUNCEMENT_LIMITS).toEqual({
      paths: 16,
      pathBytes: 1024,
      componentIds: 8,
      summaryBytes: 512,
      noticeBytes: 4096,
      perTask: 8,
    });
    expect(announcementTool).toMatchObject({
      name: 'announce',
      description: expect.stringMatching(/4 KiB.*legend.*fence/),
      inputSchema: {
        description: expect.stringMatching(/4 KiB.*legend.*fence/),
        additionalProperties: false,
        properties: { paths: { maxItems: 16 }, componentIds: { maxItems: 8 } },
      },
    });
    const parsed = schema.parse(args);
    expect(parsed).toEqual({ ...args, paths: ['a', 'b'], componentIds: [id] });
    const key = announcementKey(id, parsed);
    expect(key).not.toContain(args.summary);
    expect(announcementKey(id.toUpperCase(), schema.parse({ ...args, paths: ['a', 'b'] }))).toBe(
      key,
    );
    for (const change of [{ kind: 'new_api' }, { paths: [] }, { summary: 'Different' }])
      expect(announcementKey(id, schema.parse({ ...args, ...change }))).not.toBe(key);
  });
  it('rejects a bad member before deduplication and measures UTF-8 bytes', () => {
    const small = announcementSchema({
      ...ANNOUNCEMENT_LIMITS,
      summaryBytes: 4,
      paths: 2,
      componentIds: 1,
      pathBytes: 4,
    });
    const ok = { ...args, summary: '😃', paths: ['a'], componentIds: [] };
    expect(small.parse(ok)).toEqual(ok);
    for (const change of [
      { paths: [] },
      { paths: ['abcde'] },
      { paths: ['a', 'a', 'a'] },
      { componentIds: [id, id] },
      { summary: '😃a' },
    ])
      expect(small.safeParse({ ...ok, ...change }).success).toBe(false);
    for (const change of [
      { paths: undefined },
      { componentIds: undefined },
      { kind: 'reply' },
      { replyTo: id },
      { thread: id },
      { target: id },
      { seat: 'coder' },
      { taskId: id },
      { componentIds: [id.toUpperCase()] },
      { componentIds: ['x'] },
      ...['', ' a', 'a ', 'x\n', 'a\t', '\u0085', '\u2028', '\ud800', '\0'].map((summary) => ({
        summary,
      })),
      ...['../x', 'x/..', '/x', 'C:\\x', '\ud800', 'a\u0090', 'a\u2029', '====', 'Cargo.lock'].map(
        (p) => ({ paths: ['ok', p] }),
      ),
    ])
      expect(schema.safeParse({ ...args, ...change }).success, JSON.stringify(change)).toBe(false);
  });
  it.each(['a'.repeat(1022), 'é'.repeat(511), '"'.repeat(511)])(
    'uses the same JSON byte limit for input and storage (case %#)',
    (path) => {
      const input = { ...args, paths: [path], componentIds: [] };
      const source = { expectedFiles: [path], actualFiles: [], componentIds: [] };
      expect(Buffer.byteLength(JSON.stringify(path))).toBe(1024);
      expect(announcementData(schema.parse(input), source, [], new Map())?.paths).toEqual([path]);
      expect(schema.safeParse({ ...input, paths: [path + 'a'] }).success).toBe(false);
      expect(announcementTool.inputSchema).toMatchObject({
        properties: {
          paths: { items: { description: expect.stringContaining('1024 UTF-8 bytes') } },
        },
      });
    },
  );
  it('checks every claimed subject, resolved name, exact hotspot and the whole framed size', () => {
    const source = { expectedFiles: ['a'], actualFiles: ['b'], componentIds: [id] };
    const parsed = schema.parse(args);
    const names = new Map([[id, 'Orders']]);
    expect(announcementData(parsed, source, [], names)).toMatchObject({
      components: ['Orders'],
      paths: ['a', 'b'],
    });
    expect(announcementData(parsed, source, ['b'], names)).toBeNull();
    expect(announcementData(parsed, { ...source, actualFiles: [] }, [], names)).toBeNull();
    expect(announcementData(parsed, source, [], new Map())).toBeNull();
    expect(announcementData(parsed, source, [], names, 10)).toBeNull();
  });
  it('never accepts legacy, forged or receive-only stamps', () => {
    const stamp = {
      version: 1,
      canSend: true,
      canReceive: false,
      epoch: 2,
      stepGeneration: 0,
      claimedAt: '2026-01-01 00:00:00.123456',
      seat: 'implement',
      inboundExposed: false,
      userId: id,
      repositoryId: id,
    };
    expect(readClaimContext(stamp)).toEqual(stamp);
    for (const invalid of [
      null,
      {},
      ...[
        { version: 2 },
        { seat: 'reviewer' },
        { epoch: -1 },
        { canSend: false },
        { inboundExposed: true },
        { inboundExposed: undefined },
        { summary: 'x' },
      ].map((p) => ({ ...stamp, ...p })),
    ])
      expect(readClaimContext(invalid)).toBeNull();
  });
  it('requires fresh enables and fails closed on an outage', async () => {
    const get = vi.spyOn(configService, 'getFresh').mockResolvedValue(null);
    expect(await announcementsEnabled()).toBe(false);
    get.mockResolvedValue('true');
    expect(await announcementsEnabled()).toBe(true);
    for (const off of [
      CONFIG_KEYS.CROSS_TASK_ANNOUNCE_ENABLED,
      CONFIG_KEYS.CROSS_TASK_CLAIMS_ENABLED,
    ]) {
      get.mockImplementation(async (key) => (key === off ? 'false' : 'true'));
      expect(await announcementsEnabled()).toBe(false);
    }
    get.mockRejectedValue(new Error('offline'));
    expect(await announcementsEnabled()).toBe(false);
  });
  it('isolates the claims audience', () => {
    const token = signTaskToken({ aud: 'claims-mcp', taskId: id }, 'test');
    expect(verifyTaskToken(token, 'claims-mcp', 'test')?.taskId).toBe(id);
    expect(verifyTaskToken(token, 'custom-mcp', 'test')).toBeNull();
  });
});

it('publishes the matched subsets together, with no prose on a receiver or in the result', async () => {
  const { drizzle } = await import('drizzle-orm/pg-proxy');
  const c = { taskId: id, cliInvocationId: 'inv', taskStepId: 'step' };
  const at = '2027-01-01 01:02:03.123456';
  const stamp = {
    version: 1,
    canSend: true,
    canReceive: false,
    epoch: 2,
    stepGeneration: 0,
    claimedAt: at,
    seat: 'implement',
    inboundExposed: false,
    userId: id,
    repositoryId: id,
  };
  const rows = (task: string, files: string[], components: string[], released = false) => [
    task,
    released,
    at,
    task === id ? id : 'foreign',
    'title',
    files,
    [],
    false,
    false,
    components,
  ];
  let claimedPaths = ['a', 'b'];
  const writes: unknown[][] = [];
  const log: string[] = [];
  const tx = drizzle(async (query, params) => {
    log.push(query);
    if (query.startsWith('insert')) {
      writes.push(params);
      return { rows: [['event']] };
    }
    if (query.includes('from "repositories"')) return { rows: [[[]]] };
    if (query.includes('from "cli_invocations"')) return { rows: [[stamp, 'cli']] };
    if (query.includes('from "task_steps"')) return { rows: [['07-phase-2-implement', 0, null]] };
    if (query.includes('from "tasks"')) return { rows: [[id]] };
    if (query.includes('from "task_claims"'))
      return {
        rows: [
          rows('earlier', ['a'], [id]),
          rows(id, claimedPaths, [id]),
          rows('later', [], [id]),
          rows('released', ['a'], [], true),
          rows('other', ['Cargo.lock'], []),
        ],
      };
    if (query.includes('from "task_claim_events"') && writes.length)
      return { rows: [[announcementKey(id, schema.parse(args))]] };
    if (query.includes('from "plan_nodes"')) return { rows: [[id, 'Orders']] };
    return { rows: [] };
  });
  const db = {
    query: { tasks: { findFirst: async () => ({ repositoryId: id }) } },
    transaction: (work: (t: unknown) => unknown) => work(tx),
  } as unknown as import('@haive/database').Database;
  const get = vi.spyOn(configService, 'getFresh').mockResolvedValue(null);
  const send = () => admitAnnouncement(db, c, { tool: 'announce', arguments: args });
  expect(await send()).toBe('not-allowed');
  expect(log).toHaveLength(0);
  get.mockResolvedValue('true');
  expect(await send()).toBe('accepted');
  expect(writes[0]).toContain(args.summary);
  expect(writes[1]).toEqual([
    'event',
    'earlier',
    at,
    '["a"]',
    '["Orders"]',
    false,
    'prompt_pending',
    false,
    'event',
    'later',
    at,
    '[]',
    '["Orders"]',
    false,
    'prompt_pending',
    false,
  ]);
  expect(log.filter((q) => q.includes(' for ')).map((q) => q.match(/from "(\w+)"/)?.[1])).toEqual([
    'repositories',
    'cli_invocations',
    'task_steps',
    'tasks',
  ]);
  expect(await admitAnnouncement(db, c, { tool: 'announce', arguments: args }, 1)).toBe('accepted');
  expect(
    await admitAnnouncement(
      db,
      c,
      { tool: 'announce', arguments: { ...args, summary: 'changed' } },
      1,
    ),
  ).toBe('limit-reached');
  for (const body of [
    { tool: 'reply', arguments: args },
    { tool: 'announce', arguments: args, target: id },
    { tool: 'announce', arguments: { ...args, thread: id } },
  ]) {
    expect(await admitAnnouncement(db, c, body)).toBe('invalid-arguments');
  }
  // The same tenure can shed a path while the original invocation remains authorized.
  claimedPaths = ['b'];
  expect(await send()).toBe('accepted');
  expect(
    await admitAnnouncement(db, c, {
      tool: 'announce',
      arguments: { ...args, summary: 'new publication' },
    }),
  ).toBe('invalid-arguments');
  stamp.inboundExposed = true;
  expect(await send()).toBe('not-allowed');
  expect(writes).toHaveLength(2);
});

it('warns with safe ids and error codes on switch, stamp, mount and admission outages', async () => {
  const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});
  const error = Object.assign(new Error('PRIVATE'), { code: '55P03' });
  const fail = () => {
    throw error;
  };
  const db = {
    select: fail,
    transaction: fail,
    query: { tasks: { findFirst: fail } },
  } as unknown as import('@haive/database').Database;
  const caller = { taskId: id, taskStepId: 'step', cliInvocationId: 'inv' };
  const pass = {
    stepId: '07-phase-2-implement',
    taskStepId: 'step',
    seat: 'implement',
    epoch: 0,
    stepGeneration: 0,
    userId: id,
  } as const;
  const stamp = {
    version: 1,
    seat: pass.seat,
    epoch: 0,
    stepGeneration: 0,
    userId: id,
    repositoryId: id,
    claimedAt: 'tenure',
    canSend: true,
    canReceive: false,
    inboundExposed: false,
  };
  const get = vi.spyOn(configService, 'getFresh').mockRejectedValue(error);
  const send = () => admitAnnouncement(db, caller, { tool: 'announce', arguments: args });
  expect(await send()).toBe('not-allowed');
  get.mockResolvedValue('true');
  expect(await claimDispatchContext(db, id, id, pass)).toBeNull();
  expect(await canMountClaims(db, caller, stamp, true)).toBe(false);
  expect(await send()).toBe('unavailable');
  expect(warn.mock.calls.map(([details]) => details)).toEqual(
    [caller, { taskId: id, taskStepId: 'step', stepId: pass.stepId }, caller, caller].map((ids) =>
      expect.objectContaining({ ...ids, name: 'Error', code: '55P03' }),
    ),
  );
  expect(JSON.stringify(warn.mock.calls)).not.toMatch(/PRIVATE|Changed API|\.\/a/);
});

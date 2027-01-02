import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const ADMIN = '00000000-0000-4000-8000-0000000000a1';
const h = vi.hoisted(() => ({
  db: undefined as unknown,
  gdb: undefined as unknown,
  add: vi.fn(),
  logAudit: vi.fn(),
  role: 'admin',
  houseRules: true,
  successors: [] as unknown[],
}));

vi.mock('../src/lib/audit.js', async (original) => ({
  ...(await original<typeof import('../src/lib/audit.js')>()),
  logAuditEvent: h.logAudit,
}));

vi.mock('../src/db.js', () => ({ getDb: () => h.db }));
vi.mock('../src/queues.js', () => ({
  getGlobalKbSyncQueue: () => ({ add: h.add }),
  getTaskQueue: vi.fn(),
}));
vi.mock('../src/lib/task-start.js', () => ({
  enqueueStart: vi.fn(async () => {}),
  markQueuedForStart: async () => true,
}));
vi.mock('../src/middleware/auth.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/middleware/auth.js')>()),
  requireAuth: async (c: { set: (key: string, value: string) => void }, next: () => unknown) => {
    c.set('userId', ADMIN);
    c.set('userRole', h.role);
    await next();
  },
}));
vi.mock('@haive/shared', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@haive/shared')>()),
  configService: { getBoolean: async () => h.houseRules, getFresh: async () => 'normal' },
}));
vi.mock('@haive/shared/global-kb', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@haive/shared/global-kb')>()),
  withGlobalKb: async (_db: unknown, fn: (ctx: unknown) => Promise<unknown>) =>
    fn({ db: h.gdb, settings: { namespace: 'default' } }),
}));

vi.mock('../src/lib/task-type-definition.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/lib/task-type-definition.js')>()),
  definitionForCreate: async () => ({ runListSnapshot: null }),
}));

import { Hono } from 'hono';
import { SQL, StringChunk, is } from 'drizzle-orm';
import { schema } from '@haive/database';
import { createFakeDb } from '@haive/database/testing';
import {
  HOUSE_RULES_ALWAYS_CAP_BYTES,
  enforcementState,
  globalKbEntries,
  houseRuleApprovalHash,
  houseRuleBytes,
  houseRuleContentToken,
  houseRuleShortIds,
  renderHouseRuleEntry,
  type EnforceSpec,
  type GlobalKbEntry,
} from '@haive/shared/global-kb';
import { globalKbRoutes } from '../src/routes/global-kb.js';
import { errorHandler } from '../src/middleware/error-handler.js';
import type { AppEnv } from '../src/context.js';

const ENTRY = '00000000-0000-4000-8000-0000000000b1';
const SECOND = '00000000-0000-4000-8000-0000000000b2';
const PREDECESSOR = '00000000-0000-4000-8000-0000000000b3';
const MISSING = '00000000-0000-4000-8000-0000000000ff';
const PROVIDER = '00000000-0000-4000-8000-0000000000c1';
const T0 = new Date(Date.UTC(2026, 9, 3, 12, 0, 0));
const TITLE = 'Never inline SVG';
const DESCRIPTION = 'Reference a file instead of inlining SVG.';
const BODY = '# Never inline SVG\n\nReference a file instead.';
const ZWSP = String.fromCodePoint(0x200b);
const RLO = String.fromCodePoint(0x202e);
const E_ACUTE = String.fromCodePoint(0xe9);
const BACKSLASH = String.fromCharCode(92);
const FILES: EnforceSpec = { mode: 'files', globs: ['**/*.twig', 'src/**/*.php'] };
const ALWAYS: EnforceSpec = { mode: 'always' };
const HEAVY = E_ACUTE.repeat(Math.ceil(HOUSE_RULES_ALWAYS_CAP_BYTES * 0.3));

const app = new Hono<AppEnv>();
app.route('/', globalKbRoutes);
app.onError(errorHandler);

const makeFake = () =>
  createFakeDb({ tasks: schema.tasks, cliProviders: schema.cliProviders, globalKbEntries });
let fake: ReturnType<typeof makeFake>;
let auditFake: ReturnType<typeof createFakeDb>;
let enforcementSuccesses: number;
let vectorStatements: string[];
let rawStatements: string[];

const statementText = (query: unknown): string =>
  is(query, SQL)
    ? query.queryChunks
        .map((chunk) => (is(chunk, StringChunk) ? chunk.value.join('') : '?'))
        .join('')
    : '';

// The fake runs only the corpus lock; any other raw statement, the vector table's, is recorded.
function lenient<T extends { execute: (query: unknown) => Promise<unknown> }>(handle: T): T {
  return {
    ...handle,
    execute: async (query: unknown) => {
      rawStatements.push(statementText(query));
      try {
        return await handle.execute(query);
      } catch (err) {
        if (!String(err).includes('unsupported execute')) throw err;
        vectorStatements.push(statementText(query));
        return h.successors;
      }
    },
  } as T;
}

type Json = Record<string, any>;
const send = async (method: string, url: string, body?: unknown) => {
  const res = await app.request(url, {
    method,
    headers: { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (url.endsWith('/enforcement') && res.status === 200) enforcementSuccesses += 1;
  return res;
};
const asJson = async (res: Response): Promise<Json> => (await res.json()) as Json;

const stored = (id = ENTRY) => fake.rows(globalKbEntries).find((r) => r.id === id)!;
const asEntry = (id = ENTRY) => stored(id) as unknown as GlobalKbEntry;
const tokenOf = (id = ENTRY) => houseRuleContentToken(asEntry(id));
// A rule counts as a prompt prints it, with a short id that is longer when `among` shares a prefix.
const alwaysBytes = (id: string, among: string[]): number =>
  houseRuleBytes(asEntry(id), { enforce: ALWAYS, shortId: houseRuleShortIds(among).get(id)! });
const approve = (id: string, spec: EnforceSpec) =>
  fake.patch(globalKbEntries, id, {
    enforce: spec,
    enforcedHash: houseRuleApprovalHash(asEntry(id), spec),
    enforcedAt: T0,
    enforcedBy: ADMIN,
  });
const enforce = (body: Record<string, unknown>, id = ENTRY) =>
  send('PUT', `/entries/${id}/enforcement`, { expectedHash: tokenOf(id), ...body });
const enforcementOf = (id: string): string =>
  enforcementState(asEntry(id) as never, { namespace: 'default', houseRulesEnabled: true }).state;
const unenforce = (id = ENTRY) => send('DELETE', `/entries/${id}/enforcement`);
const patch = (body: Record<string, unknown>, id = ENTRY) => send('PATCH', `/entries/${id}`, body);
const addEntry = (id: string, over: Record<string, unknown> = {}) =>
  fake.insert(globalKbEntries, {
    id,
    namespace: 'default',
    userId: ADMIN,
    title: `Rule ${id.slice(-2)}`,
    body: BODY,
    category: 'best_practice',
    facets: { framework: ['drupal'] },
    status: 'active',
    source: 'user',
    embedStatus: 'embedded',
    description: DESCRIPTION,
    updatedAt: T0,
    ...over,
  });

beforeEach(() => {
  h.add.mockReset();
  h.role = 'admin';
  h.houseRules = true;
  h.successors = [];
  vectorStatements = [];
  rawStatements = [];
  fake = makeFake();
  auditFake = createFakeDb({
    auditEvents: schema.auditEvents,
    tasks: schema.tasks,
    cliProviders: schema.cliProviders,
  });
  auditFake.insert(schema.cliProviders, {
    id: PROVIDER,
    userId: ADMIN,
    enabled: true,
    name: 'codex',
  });
  enforcementSuccesses = 0;
  h.db = auditFake.db;
  h.logAudit.mockReset();
  h.gdb = {
    ...lenient(fake.db),
    transaction: (fn: (tx: never) => Promise<unknown>) =>
      fake.db.transaction((tx) => fn(lenient(tx) as never)),
  };
  fake.insert(schema.cliProviders, { id: PROVIDER, userId: ADMIN, enabled: true, name: 'codex' });
  addEntry(ENTRY, { title: TITLE, category: 'anti_pattern' });
});

afterEach(() => {
  const rows = auditFake.rows(schema.auditEvents);
  expect(rows.filter((row) => row.action !== 'global_kb.house_rule.lapse')).toHaveLength(
    enforcementSuccesses,
  );
  expect(h.logAudit).toHaveBeenCalledTimes(rows.length);
});

describe('the enforcement routes are for admins', () => {
  beforeEach(() => {
    h.role = 'user';
  });

  it('refuse a regular user on PUT and change nothing', async () => {
    const res = await enforce(ALWAYS);

    expect(res.status).toBe(403);
    expect(stored().enforce).toBeNull();
    expect(stored().enforcedHash).toBeNull();
  });

  it('refuse a regular user on DELETE and leave the approval in force', async () => {
    approve(ENTRY, FILES);
    const before = stored().enforcedHash;

    const res = await unenforce();

    expect(res.status).toBe(403);
    expect(stored().enforcedHash).toBe(before);
  });

  it('lets a regular user edit their own unapproved entry', async () => {
    expect((await patch({ description: 'Edited.' })).status).toBe(200);
  });
});

describe('DELETE /entries/:id authorization', () => {
  const OTHER = '00000000-0000-4000-8000-0000000000a2';

  const refuseWithoutChanges = async () => {
    const before = structuredClone(fake.rows(globalKbEntries));
    const res = await send('DELETE', `/entries/${ENTRY}`);
    expect(res.status).toBe(403);
    expect((await asJson(res)).code).toBe('admin_required');
    expect(fake.rows(globalKbEntries)).toEqual(before);
    expect(vectorStatements).toEqual([]);
    expect(h.add).not.toHaveBeenCalled();
  };

  it.each([
    ['another owner', OTHER, false],
    ['an ownerless promotion', null, false],
    ['another owner with approval', OTHER, true],
    ['their own entry with approval', ADMIN, true],
  ])(
    'refuses a non-admin deleting %s without any side effects',
    async (_label, userId, enforced) => {
      h.role = 'user';
      fake.patch(globalKbEntries, ENTRY, { userId, supersedesEntryId: PREDECESSOR });
      addEntry(SECOND, { supersedesEntryId: ENTRY });
      if (enforced) approve(ENTRY, ALWAYS);
      await refuseWithoutChanges();
    },
  );

  it('lets an owner delete their own unapproved entry and cleans its vectors and chain', async () => {
    h.role = 'user';
    fake.patch(globalKbEntries, ENTRY, { supersedesEntryId: PREDECESSOR });
    addEntry(SECOND, { supersedesEntryId: ENTRY });
    expect((await send('DELETE', `/entries/${ENTRY}`)).status).toBe(200);
    expect(stored()).toBeUndefined();
    expect(vectorStatements.some((text) => text.includes('DELETE FROM ai_rag_embeddings'))).toBe(
      true,
    );
    expect(vectorStatements.some((text) => text.includes('UPDATE global_kb_entries'))).toBe(true);
    expect(h.add).toHaveBeenCalledExactlyOnceWith(
      expect.any(String),
      { entryId: ENTRY, namespace: 'default', reason: 'delete' },
      expect.any(Object),
    );
  });

  it('lets an owner delete their own cleared entry while its enforcement settings remain', async () => {
    h.role = 'user';
    fake.patch(globalKbEntries, ENTRY, { enforce: ALWAYS, enforcedHash: null });

    const res = await send('GET', `/entries/${ENTRY}`);
    expect(res.status).toBe(200);
    const { entry } = await asJson(res);

    expect((await send('DELETE', `/entries/${ENTRY}`)).status).toBe(200);
    expect(stored()).toBeUndefined();
    expect(entry.canManage).toBe(true);
  });

  it.each([
    ['their own entry', ADMIN, false],
    ["another user's entry", OTHER, false],
    ['an ownerless entry', null, false],
    ['an enforced entry', OTHER, true],
    ['an enforced ownerless entry', null, true],
  ])('lets an admin delete %s', async (_label, userId, enforced) => {
    fake.patch(globalKbEntries, ENTRY, { userId });
    if (enforced) approve(ENTRY, ALWAYS);
    expect((await send('DELETE', `/entries/${ENTRY}`)).status).toBe(200);
    expect(stored()).toBeUndefined();
    expect(h.add).toHaveBeenCalledOnce();
  });

  it.each(['user', 'admin'])('keeps a missing entry 404 for %s', async (role) => {
    h.role = role;
    expect((await send('DELETE', `/entries/${MISSING}`)).status).toBe(404);
    expect(vectorStatements).toEqual([]);
    expect(h.add).not.toHaveBeenCalled();
  });

  it('reads the approval committed while deletion waits for the corpus lock', async () => {
    h.role = 'user';
    // lockEntry has already read the namespace; enforcement lands before its locked row read.
    fake.hooks.beforeLock = () => {
      fake.hooks.beforeLock = null;
      approve(ENTRY, ALWAYS);
    };
    const res = await send('DELETE', `/entries/${ENTRY}`);
    expect(res.status).toBe(403);
    expect((await asJson(res)).code).toBe('admin_required');
    expect(stored().enforcedHash).toBe(houseRuleApprovalHash(asEntry(), ALWAYS));
    expect(vectorStatements).toEqual([]);
    expect(h.add).not.toHaveBeenCalled();
  });
});

describe('PUT /entries/:id/enforcement', () => {
  it('stores what the admin approved, bound to the stored text, with who and when', async () => {
    const res = await enforce(FILES);

    expect(res.status).toBe(200);
    expect(stored().enforce).toEqual(FILES);
    expect(stored().enforcedHash).toBe(houseRuleApprovalHash(asEntry(), FILES));
    expect(stored().enforcedAt).toBeInstanceOf(Date);
    expect(stored().enforcedBy).toBe(ADMIN);
    const { entry } = await asJson(res);
    expect(entry.contentToken).toBe(tokenOf());
    expect(entry.enforcementState).toEqual({
      state: 'enforced',
      mode: 'files',
      globs: FILES.globs,
    });
  });

  it('replaces the previous settings when the mode changes', async () => {
    expect((await enforce(FILES)).status).toBe(200);

    const res = await enforce(ALWAYS);

    expect(res.status).toBe(200);
    expect(stored().enforce).toEqual(ALWAYS);
    expect((await asJson(res)).entry.enforcementState).toEqual({
      state: 'enforced',
      mode: 'always',
    });
  });

  it('accepts a title and a description that are not one line, which the prompt carries as one', async () => {
    const title = ' Never\tinline  SVG\n';
    expect((await patch({ title })).status).toBe(200);
    fake.patch(globalKbEntries, ENTRY, {
      description: 'Reference a file\ninstead  of inlining SVG. ',
    });

    const res = await enforce(FILES);

    expect(res.status).toBe(200);
    expect(enforcementOf(ENTRY)).toBe('enforced');
    expect(stored().title).toBe(title);
    const shortId = houseRuleShortIds([ENTRY]).get(ENTRY)!;
    expect(renderHouseRuleEntry(asEntry(), { enforce: FILES, shortId })).toBe(
      `### Rule ${shortId}: Never inline SVG\nCategory: Anti-pattern\nReference a file instead of inlining SVG.\nApplies to files matching: **/*.twig, src/**/*.php\n\n${BODY}`,
    );
  });

  it('changes nothing the embedding reads, and queues no sync', async () => {
    expect((await enforce(FILES)).status).toBe(200);
    expect((await unenforce()).status).toBe(200);

    expect(stored().updatedAt).toEqual(T0);
    expect(stored().embedStatus).toBe('embedded');
    expect(h.add).not.toHaveBeenCalled();
    expect(vectorStatements).toEqual([]);
  });

  describe('refuses with 409', () => {
    it('an entry that is not active', async () => {
      for (const status of ['draft', 'archived']) {
        fake.patch(globalKbEntries, ENTRY, { status });

        const res = await enforce(FILES);

        expect(res.status).toBe(409);
        expect((await asJson(res)).code).toBe('not_active');
        expect(stored().enforcedHash).toBeNull();
      }
    });

    it('an entry of another namespace', async () => {
      fake.patch(globalKbEntries, ENTRY, { namespace: 'elsewhere' });

      const res = await enforce(FILES);

      expect(res.status).toBe(409);
      expect((await asJson(res)).code).toBe('other_namespace');
      expect(stored().enforcedHash).toBeNull();
    });

    it('a token that is not the one of the stored text', async () => {
      const res = await enforce({ ...FILES, expectedHash: `hr1:${'0'.repeat(64)}` });

      expect(res.status).toBe(409);
      expect((await asJson(res)).code).toBe('token_mismatch');
      expect(stored().enforcedHash).toBeNull();
    });

    it('a token read before an edit', async () => {
      const seen = tokenOf();
      fake.patch(globalKbEntries, ENTRY, { body: `${BODY}\n\nOne more line.` });

      const res = await enforce({ ...FILES, expectedHash: seen });

      expect(res.status).toBe(409);
      expect((await asJson(res)).code).toBe('token_mismatch');
      expect(stored().enforcedHash).toBeNull();
    });
  });

  describe('the always-on cap', () => {
    beforeEach(() => {
      addEntry(SECOND, { body: HEAVY });
      fake.patch(globalKbEntries, ENTRY, { body: HEAVY });
    });

    it('counts UTF-8 bytes, and the 409 carries the numbers', async () => {
      expect(HEAVY.length * 2).toBeLessThan(HOUSE_RULES_ALWAYS_CAP_BYTES);
      expect((await enforce(ALWAYS, ENTRY)).status).toBe(200);

      const res = await enforce(ALWAYS, SECOND);

      expect(res.status).toBe(409);
      const body = await asJson(res);
      expect(body.code).toBe('always_cap');
      expect(body.usedBytes).toBe(alwaysBytes(ENTRY, [ENTRY, SECOND]));
      expect(body.entryBytes).toBe(alwaysBytes(SECOND, [ENTRY, SECOND]));
      expect(body.capBytes).toBe(HOUSE_RULES_ALWAYS_CAP_BYTES);
      expect(body.usedBytes + body.entryBytes).toBeGreaterThan(body.capBytes);
      expect(stored(SECOND).enforcedHash).toBeNull();
    });

    it('counts a short id of 8 digits unless an enforced rule shares them', async () => {
      const OTHER = 'f0000000-0000-4000-8000-0000000000b9';
      addEntry(OTHER, { body: HEAVY });
      expect((await enforce(ALWAYS, ENTRY)).status).toBe(200);

      const body = await asJson(await enforce(ALWAYS, OTHER));

      // SECOND shares ENTRY's prefix but is not enforced, so no prompt prints it beside ENTRY.
      expect(body.code).toBe('always_cap');
      expect(body.usedBytes).toBe(alwaysBytes(ENTRY, [ENTRY, OTHER]));
      expect(body.usedBytes).toBeLessThan(alwaysBytes(ENTRY, [ENTRY, SECOND]));
      expect(body.entryBytes).toBe(alwaysBytes(OTHER, [OTHER]));
    });

    it('refuses one entry that is over the cap alone', async () => {
      fake.patch(globalKbEntries, SECOND, { body: E_ACUTE.repeat(HOUSE_RULES_ALWAYS_CAP_BYTES) });

      const res = await enforce(ALWAYS, SECOND);

      expect(res.status).toBe(409);
      expect((await asJson(res)).usedBytes).toBe(0);
    });

    it('does not count the entry being enforced again', async () => {
      expect((await enforce(ALWAYS, ENTRY)).status).toBe(200);

      expect((await enforce(ALWAYS, ENTRY)).status).toBe(200);
    });

    it('does not count files rules', async () => {
      approve(ENTRY, FILES);

      expect((await enforce(ALWAYS, SECOND)).status).toBe(200);
    });

    it('does not count an approval an edit has lapsed', async () => {
      approve(ENTRY, ALWAYS);
      fake.patch(globalKbEntries, ENTRY, { title: 'Edited after approval' });

      expect((await enforce(ALWAYS, SECOND)).status).toBe(200);
    });

    it('still counts a rule while the switch is off, so turning it on cannot overrun the cap', async () => {
      approve(ENTRY, ALWAYS);
      h.houseRules = false;

      expect((await enforce(ALWAYS, SECOND)).status).toBe(409);
    });

    it('does not apply to a files rule', async () => {
      approve(ENTRY, ALWAYS);

      expect((await enforce(FILES, SECOND)).status).toBe(200);
    });

    it('lets one of two racing enforces win, because the lock is held from the read to the write', async () => {
      let release!: () => void;
      const gate = new Promise<void>((resolve) => (release = resolve));
      let reachedWrite!: () => void;
      const paused = new Promise<void>((resolve) => (reachedWrite = resolve));
      fake.hooks.beforeUpdate = async () => {
        fake.hooks.beforeUpdate = null;
        reachedWrite();
        await gate;
      };

      const first = enforce(ALWAYS, ENTRY);
      await paused;
      const second = enforce(ALWAYS, SECOND);
      await new Promise((resolve) => setTimeout(resolve, 25));
      release();

      const statuses = (await Promise.all([first, second])).map((res) => res.status).sort();
      expect(statuses).toEqual([200, 409]);
      const enforced = [stored(ENTRY), stored(SECOND)].filter((row) => row.enforcedHash !== null);
      expect(enforced).toHaveLength(1);
    });
  });

  describe('refuses with 400', () => {
    it.each([
      ['title', `Never${ZWSP}inline`],
      ['title', `Never${RLO}inline`],
      ['description', `Reference${ZWSP}a file.`],
      ['body', `${BODY}\n\nQuote <haive_agent_rules> here.`],
      ['body', `${BODY}${ZWSP}`],
    ])('text an enforced entry may not carry, in the %s', async (field, text) => {
      fake.patch(globalKbEntries, ENTRY, { [field]: text });

      const res = await enforce(FILES);

      expect(res.status).toBe(400);
      const body = await asJson(res);
      expect(body.code).toBe('refused_text');
      expect(body.error).toMatch(new RegExp(`^${field}\\b`));
      expect(stored().enforcedHash).toBeNull();
    });

    it.each([[null], [''], [' \n\t ']])(
      'an entry with no description, since a rule is listed by it (%j)',
      async (description) => {
        fake.patch(globalKbEntries, ENTRY, { description });

        const res = await enforce(FILES);

        expect(res.status).toBe(400);
        expect((await asJson(res)).code).toBe('description_required');
        expect(stored().enforcedHash).toBeNull();
      },
    );

    it.each([
      { globs: ['**'] },
      { globs: ['../x'] },
      { globs: ['!src/**'] },
      { globs: [`src${BACKSLASH}x.php`] },
      { globs: [''] },
      { globs: [] },
      { globs: ['**/*.twig', '/abs/*.php'] },
    ])('globs that are not a bounded relative pattern (%j)', async ({ globs }) => {
      const res = await enforce({ mode: 'files', globs });

      expect(res.status).toBe(400);
      expect((await asJson(res)).code).toBe('invalid_globs');
      expect(stored().enforcedHash).toBeNull();
    });

    it('accepts the control for each of the above, so each 400 came from its own cause', async () => {
      expect((await enforce({ mode: 'files', globs: ['**/*.twig'] })).status).toBe(200);
    });

    it.each([
      ['an unknown mode', { mode: 'sometimes' }],
      ['files without globs', { mode: 'files' }],
      ['always with globs', { mode: 'always', globs: ['**/*.twig'] }],
      ['a key it does not take', { mode: 'always', enforcedHash: 'hr1:forged' }],
      ['no mode', {}],
    ])('a request that is not a mode, its globs and the token: %s', async (_name, body) => {
      const res = await enforce(body);

      expect(res.status).toBe(400);
      expect((await asJson(res)).code).toBe('invalid_body');
      expect(stored().enforcedHash).toBeNull();
    });

    it('a request with no token, or none at all', async () => {
      for (const body of [{ mode: 'always' }, null]) {
        expect((await send('PUT', `/entries/${ENTRY}/enforcement`, body)).status).toBe(400);
      }
    });
  });

  it('answers 404 for an entry that does not exist', async () => {
    const res = await send('PUT', `/entries/${MISSING}/enforcement`, {
      ...ALWAYS,
      expectedHash: tokenOf(),
    });

    expect(res.status).toBe(404);
  });
});

describe('DELETE /entries/:id/enforcement', () => {
  it('removes the approval and keeps the last settings, who and when', async () => {
    approve(ENTRY, FILES);

    const res = await unenforce();

    expect(res.status).toBe(200);
    expect(stored().enforcedHash).toBeNull();
    expect(stored().enforce).toEqual(FILES);
    expect(stored().enforcedAt).toEqual(T0);
    expect(stored().enforcedBy).toBe(ADMIN);
    expect(stored().updatedAt).toEqual(T0);
    expect((await asJson(res)).entry.enforcementState).toEqual({ state: 'cleared' });
    expect(h.add).not.toHaveBeenCalled();
  });

  it('answers 200 again for an approval that has already lapsed', async () => {
    approve(ENTRY, FILES);
    fake.patch(globalKbEntries, ENTRY, { status: 'archived', enforcedHash: null });

    expect((await unenforce()).status).toBe(200);
  });

  it('reads an entry of another namespace as cleared, not paused, once its approval is gone', async () => {
    approve(ENTRY, FILES);
    fake.patch(globalKbEntries, ENTRY, { namespace: 'elsewhere' });

    const res = await unenforce();

    expect(res.status).toBe(200);
    expect(stored().enforcedHash).toBeNull();
    expect((await asJson(res)).entry.enforcementState).toEqual({ state: 'cleared' });
  });

  it('answers 404 for an entry that was never enforced, and for one that does not exist', async () => {
    let auditInsertAttempts = 0;
    auditFake.hooks.beforeInsert = () => {
      auditInsertAttempts += 1;
    };
    const never = await unenforce();
    expect(never.status).toBe(404);
    expect((await asJson(never)).code).toBe('not_enforced');

    expect((await unenforce(MISSING)).status).toBe(404);
    expect(auditInsertAttempts).toBe(0);
  });

  it('still refuses if enforcement disappears while waiting for the lock', async () => {
    approve(ENTRY, FILES);
    fake.hooks.beforeLock = () => {
      fake.patch(globalKbEntries, ENTRY, { enforce: null, enforcedHash: null });
    };

    const res = await unenforce();

    expect(res.status).toBe(404);
    expect((await asJson(res)).code).toBe('not_enforced');
  });
});

describe.each(['user', 'admin'])('canManage for a signed-in %s', (role) => {
  beforeEach(() => {
    h.role = role;
    // The generic fake has no aggregate projections; the list's unfiltered count is enough here.
    h.gdb = {
      ...(h.gdb as object),
      select: (fields?: Record<string, unknown>) =>
        fields && 'n' in fields
          ? { from: () => ({ where: async () => [{ n: fake.rows(globalKbEntries).length }] }) }
          : fake.db.select(fields),
    };
  });

  it.each([
    ['own unapproved', ADMIN, false, true],
    ['foreign unapproved', SECOND, false, false],
    ['ownerless unapproved', null, false, false],
    ['own approved', ADMIN, true, false],
    ['foreign approved', SECOND, true, false],
    ['ownerless approved', null, true, false],
  ])('on list and detail: %s', async (_label, userId, approved, ownerCanManage) => {
    auditFake.insert(schema.tasks, { id: SECOND, userId: ADMIN, status: 'running' });
    fake.patch(globalKbEntries, ENTRY, { userId, sourceTaskId: SECOND });
    if (approved) approve(ENTRY, ALWAYS);
    const allowed = role === 'admin' || ownerCanManage;
    const detail = await asJson(await send('GET', `/entries/${ENTRY}`));
    const list = await asJson(await send('GET', '/entries'));
    expect(detail.entry).not.toHaveProperty('canDelete');
    for (const row of [detail.entry, list.entries.find((entry: Json) => entry.id === ENTRY)]) {
      expect.soft(row).toMatchObject({
        canManage: allowed,
        isOwner: userId === ADMIN,
        sourceTaskStatus: userId === ADMIN ? 'running' : null,
      });
    }
  });

  it.each(['switched_off', 'other_namespace', 'edited'])(
    'keeps an approval protected when displayed as %s',
    async (state) => {
      approve(ENTRY, ALWAYS);
      if (state === 'switched_off') h.houseRules = false;
      if (state === 'other_namespace')
        fake.patch(globalKbEntries, ENTRY, { namespace: 'elsewhere' });
      if (state === 'edited') fake.patch(globalKbEntries, ENTRY, { body: 'Edited outside PATCH' });
      const { entry } = await asJson(await send('GET', `/entries/${ENTRY}`));
      expect(entry.enforcementState.state).toBe(state);
      expect(entry.canManage).toBe(role === 'admin');
    },
  );

  it('on create, enrichment and PATCH responses for the owner', async () => {
    const created = await send('POST', '/entries', {
      title: 'Owned entry',
      body: 'Body',
      category: 'best_practice',
    });
    expect(created.status).toBe(201);
    expect.soft((await asJson(created)).entry).toMatchObject({
      canManage: true,
      isOwner: true,
      sourceTaskStatus: null,
    });
    const enriched = await send('POST', '/enrich', {
      title: TITLE,
      seedText: 'Seed',
      cliProviderId: PROVIDER,
    });
    expect(enriched.status).toBe(201);
    expect.soft((await asJson(enriched)).entry).toMatchObject({
      canManage: true,
      isOwner: true,
      sourceTaskStatus: 'created',
    });
    auditFake.insert(schema.tasks, { id: SECOND, userId: ADMIN, status: 'running' });
    fake.patch(globalKbEntries, ENTRY, { sourceTaskId: SECOND });
    if (role === 'admin') approve(ENTRY, ALWAYS);
    const edited = await patch({ body: 'Updated body' });
    expect(edited.status).toBe(200);
    expect.soft((await asJson(edited)).entry).toMatchObject({
      canManage: true,
      isOwner: true,
      sourceTaskStatus: 'running',
    });
  });
});

describe('canManage on enforcement responses', () => {
  it('is true for the admin both after enforcing and unenforcing', async () => {
    auditFake.insert(schema.tasks, { id: SECOND, userId: ADMIN, status: 'running' });
    fake.patch(globalKbEntries, ENTRY, { sourceTaskId: SECOND });
    const enforced = await enforce(ALWAYS);
    expect(enforced.status).toBe(200);
    expect.soft((await asJson(enforced)).entry).toMatchObject({
      canManage: true,
      isOwner: true,
      sourceTaskStatus: 'running',
    });
    const cleared = await unenforce();
    expect(cleared.status).toBe(200);
    expect.soft((await asJson(cleared)).entry).toMatchObject({
      canManage: true,
      isOwner: true,
      sourceTaskStatus: 'running',
    });
  });
});

describe('every entry a route returns carries its token and enforcement state', () => {
  const read = async (id = ENTRY) => asJson(await send('GET', `/entries/${id}`));

  it('on GET /entries/:id, one state for each situation', async () => {
    const none = await read();
    expect(none.entry.contentToken).toBe(tokenOf());
    expect(none.entry.enforcementState).toEqual({ state: 'none' });

    approve(ENTRY, FILES);
    expect((await read()).entry.enforcementState).toEqual({
      state: 'enforced',
      mode: 'files',
      globs: FILES.globs,
    });

    h.houseRules = false;
    expect((await read()).entry.enforcementState).toEqual({ state: 'switched_off' });
    h.houseRules = true;

    fake.patch(globalKbEntries, ENTRY, { enforcedHash: null });
    expect((await read()).entry.enforcementState).toEqual({ state: 'cleared' });

    approve(ENTRY, FILES);
    fake.patch(globalKbEntries, ENTRY, { body: `${BODY}\n\nEdited.` });
    const edited = await read();
    expect(edited.entry.enforcementState).toEqual({ state: 'edited' });
    expect(edited.entry.contentToken).toBe(tokenOf());

    fake.patch(globalKbEntries, ENTRY, { namespace: 'elsewhere' });
    expect((await read()).entry.enforcementState).toEqual({ state: 'edited' });

    approve(ENTRY, FILES);
    expect((await read()).entry.enforcementState).toEqual({ state: 'other_namespace' });

    fake.patch(globalKbEntries, ENTRY, {
      namespace: 'default',
      status: 'archived',
      supersededAt: T0,
      enforcedHash: null,
    });
    expect((await read()).entry.enforcementState).toEqual({ state: 'superseded' });
  });

  it('on GET /entries/:id, with the always-on meter and the successor it already had', async () => {
    addEntry(SECOND, { body: HEAVY });
    approve(SECOND, ALWAYS);

    const body = await read();

    expect(body.usedBytes).toBe(alwaysBytes(SECOND, [ENTRY, SECOND]));
    expect(body.capBytes).toBe(HOUSE_RULES_ALWAYS_CAP_BYTES);
    expect(body.entryBytes).toBe(alwaysBytes(ENTRY, [ENTRY, SECOND]));
    expect(body.activeSuccessor).toBeNull();

    fake.patch(globalKbEntries, ENTRY, { status: 'archived' });
    h.successors = [{ id: SECOND, title: 'Rule' }];
    expect((await read()).activeSuccessor).toEqual({ id: SECOND, title: 'Rule' });
  });

  it('on GET /entries/:id, counting an anti-pattern as a prompt prints it, its category on a line of its own', async () => {
    const { entryBytes } = await read();

    expect(entryBytes).toBe(alwaysBytes(ENTRY, [ENTRY]));
    expect(entryBytes).toBe(
      Buffer.byteLength(
        `### Rule 00000000: ${TITLE}\nCategory: Anti-pattern\n${DESCRIPTION}\nApplies to every change.\n\n${BODY}`,
        'utf8',
      ),
    );
  });

  it('on POST /entries and POST /enrich, where nothing is enforced yet', async () => {
    const created = await send('POST', '/entries', {
      title: 'Escape labels',
      body: 'body',
      category: 'best_practice',
    });
    expect(created.status).toBe(201);
    const { entry } = await asJson(created);
    expect(entry.contentToken).toMatch(/^hr1:[0-9a-f]{64}$/);
    expect(entry.enforcementState).toEqual({ state: 'none' });

    const enriched = await send('POST', '/enrich', {
      title: TITLE,
      seedText: 'bloats the cache',
      cliProviderId: PROVIDER,
    });
    expect(enriched.status).toBe(201);
    const skeleton = (await asJson(enriched)).entry;
    expect(skeleton.contentToken).toMatch(/^hr1:[0-9a-f]{64}$/);
    expect(skeleton.enforcementState).toEqual({ state: 'none' });
  });

  it('on PATCH, where an edit has already lapsed the approval', async () => {
    approve(ENTRY, FILES);
    const before = tokenOf();

    const res = await patch({ body: `${BODY}\n\nEdited.` });

    expect(res.status).toBe(200);
    const { entry } = await asJson(res);
    expect(entry.enforcementState).toEqual({ state: 'cleared' });
    expect(entry.contentToken).toBe(tokenOf());
    expect(entry.contentToken).not.toBe(before);
    expect(stored().enforcedHash).toBeNull();
  });
});

describe('an edit ends the approval for good', () => {
  beforeEach(() => approve(ENTRY, FILES));

  it.each([
    ['body', { body: `${BODY}\n\nEdited.` }],
    ['title', { title: 'Never inline any SVG' }],
    ['description', { description: 'Reference a file, never inline SVG.' }],
    ['category', { category: 'best_practice' }],
    ['scope', { facets: { framework: ['drupal'], language: ['php'] } }],
  ])('on a changed %s, keeping the last settings and who approved', async (_field, change) => {
    expect((await patch(change)).status).toBe(200);

    expect(stored().enforcedHash).toBeNull();
    expect(stored().enforce).toEqual(FILES);
    expect(stored().enforcedBy).toBe(ADMIN);
    expect(stored().enforcedAt).toEqual(T0);
  });

  it('so a revert to the approved text stays not enforced', async () => {
    expect((await patch({ title: 'Edited' })).status).toBe(200);

    const res = await patch({ title: TITLE });

    expect((await asJson(res)).entry.enforcementState).toEqual({ state: 'cleared' });
    expect(stored().enforcedHash).toBeNull();
  });

  it('but not on a patch that writes the values it already has', async () => {
    const hash = stored().enforcedHash;

    const res = await patch({
      title: TITLE,
      body: BODY,
      description: DESCRIPTION,
      category: 'anti_pattern',
      facets: { framework: ['drupal'] },
    });

    expect(res.status).toBe(200);
    expect(stored().enforcedHash).toBe(hash);
    expect((await asJson(res)).entry.enforcementState.state).toBe('enforced');
  });

  it('but not on a status change, which is not content', async () => {
    const hash = stored().enforcedHash;

    expect((await patch({ status: 'archived' })).status).toBe(200);

    expect(stored().enforcedHash).toBe(hash);
  });

  it('and cannot be used to get past the always-on cap by reverting', async () => {
    addEntry(SECOND, { body: HEAVY });
    fake.patch(globalKbEntries, ENTRY, { body: HEAVY });
    expect((await enforce(ALWAYS, ENTRY)).status).toBe(200);
    expect((await patch({ title: 'Lapsed by an edit' })).status).toBe(200);
    expect((await enforce(ALWAYS, SECOND)).status).toBe(200);

    expect((await patch({ title: TITLE })).status).toBe(200);

    const states = [ENTRY, SECOND].map((id) => enforcementOf(id));
    expect(states).toEqual(['cleared', 'enforced']);
    expect((await enforce(ALWAYS, ENTRY)).status).toBe(409);
  });
});

describe('PATCH and what it re-embeds', () => {
  it('leaves a category-only edit alone', async () => {
    const res = await patch({ category: 'best_practice' });

    expect(res.status).toBe(200);
    expect(stored().category).toBe('best_practice');
    expect(stored().embedStatus).toBe('embedded');
    expect(h.add).not.toHaveBeenCalled();
  });

  it.each([
    ['title', { title: 'Never inline any SVG' }],
    ['body', { body: `${BODY}\n\nMore.` }],
  ])('re-embeds a changed %s, once', async (_field, change) => {
    expect((await patch(change)).status).toBe(200);

    expect(stored().embedStatus).toBe('pending');
    expect(h.add).toHaveBeenCalledTimes(1);
    expect(h.add.mock.calls[0]![1]).toMatchObject({ entryId: ENTRY, reason: 'upsert' });
  });

  it('does not re-embed a title or body sent back unchanged', async () => {
    const res = await patch({ title: TITLE, body: BODY });

    expect(res.status).toBe(200);
    expect(stored().embedStatus).toBe('embedded');
    expect(h.add).not.toHaveBeenCalled();
  });

  it('does not re-embed a scope edit, which already corrects the chunks in its own transaction', async () => {
    const res = await patch({ facets: { framework: ['drupal'], language: ['php'] } });

    expect(res.status).toBe(200);
    expect(vectorStatements.some((sql) => sql.includes('UPDATE ai_rag_embeddings'))).toBe(true);
    expect(stored().embedStatus).toBe('embedded');
    expect(h.add).not.toHaveBeenCalled();
  });

  it('re-embeds an entry that becomes active, and only then', async () => {
    fake.patch(globalKbEntries, ENTRY, { status: 'draft' });

    expect((await patch({ status: 'active' })).status).toBe(200);
    expect(stored().embedStatus).toBe('pending');
    expect(h.add).toHaveBeenCalledTimes(1);

    h.add.mockReset();
    fake.patch(globalKbEntries, ENTRY, { embedStatus: 'embedded' });
    expect((await patch({ status: 'active' })).status).toBe(200);
    expect(stored().embedStatus).toBe('embedded');
    expect(h.add).not.toHaveBeenCalled();
  });

  it('queues nothing for an archive, whose vectors go in the same transaction', async () => {
    const res = await patch({ status: 'archived' });

    expect(res.status).toBe(200);
    expect(vectorStatements.some((sql) => sql.includes('DELETE FROM ai_rag_embeddings'))).toBe(
      true,
    );
    expect(h.add).not.toHaveBeenCalled();
  });

  it('archives the entry a draft replaces when the draft becomes active', async () => {
    addEntry(PREDECESSOR, { title: 'Old rule' });
    fake.patch(globalKbEntries, ENTRY, { status: 'draft', supersedesEntryId: PREDECESSOR });

    expect((await patch({ status: 'active' })).status).toBe(200);

    expect(stored(PREDECESSOR).status).toBe('archived');
    expect(stored(PREDECESSOR).supersededAt).toBeInstanceOf(Date);
    expect(h.add.mock.calls.map(([, payload]) => [payload.entryId, payload.reason])).toEqual([
      [ENTRY, 'upsert'],
      [PREDECESSOR, 'delete'],
    ]);
  });

  it('does not archive the entry again when an active entry is activated once more', async () => {
    addEntry(PREDECESSOR, { title: 'Reactivated rule' });
    fake.patch(globalKbEntries, ENTRY, { supersedesEntryId: PREDECESSOR });

    expect((await patch({ status: 'active' })).status).toBe(200);

    expect(stored(PREDECESSOR).status).toBe('active');
    expect(stored(PREDECESSOR).supersededAt).toBeNull();
    expect(h.add).not.toHaveBeenCalled();
    expect(vectorStatements).toEqual([]);
  });
});

describe('the writers of one corpus take its lock before they write', () => {
  const eventsOf = async (run: () => Response | Promise<Response>): Promise<string[]> => {
    const events: string[] = [];
    fake.hooks.beforeLock = (key) => void events.push(`lock ${key}`);
    fake.hooks.beforeUpdate = () => void events.push('update');
    fake.hooks.beforeDelete = () => void events.push('delete');
    expect((await run()).status).toBe(200);
    return events;
  };

  it('on PATCH', async () => {
    expect(await eventsOf(() => patch({ title: 'Never inline any SVG' }))).toEqual([
      'lock gkb-entries:default',
      'update',
    ]);
  });

  it('on DELETE of an entry', async () => {
    expect(await eventsOf(() => send('DELETE', `/entries/${ENTRY}`))).toEqual([
      'lock gkb-entries:default',
      'delete',
    ]);
    expect(fake.rows(globalKbEntries).some((row) => row.id === ENTRY)).toBe(false);
  });

  it('on enforcing, and on removing an enforcement', async () => {
    expect(await eventsOf(() => enforce(FILES))).toEqual(['lock gkb-entries:default', 'update']);
    expect(await eventsOf(() => unenforce())).toEqual(['lock gkb-entries:default', 'update']);
  });

  it('keyed on the entry namespace, so installs sharing a store serialize per corpus', async () => {
    fake.patch(globalKbEntries, ENTRY, { namespace: 'elsewhere' });

    const events = await eventsOf(() => patch({ title: 'Never inline any SVG' }));

    expect(events[0]).toBe('lock gkb-entries:elsewhere');
  });

  it('and answer 404 for a missing entry without locking anything', async () => {
    const events: string[] = [];
    fake.hooks.beforeLock = (key) => void events.push(key);

    expect((await patch({ title: 'x' }, MISSING)).status).toBe(404);
    expect((await send('DELETE', `/entries/${MISSING}`)).status).toBe(404);
    expect(events).toEqual([]);
  });
});

const lockingRoutes: [string, () => Response | Promise<Response>][] = [
  ['PATCH', () => patch({ title: 'Never inline any SVG' })],
  ['DELETE of an entry', () => send('DELETE', `/entries/${ENTRY}`)],
  ['PUT enforcement', () => enforce(FILES)],
  ['DELETE enforcement', () => unenforce()],
];

describe('the writers of one corpus bound their wait for its lock, then take it', () => {
  it.each(lockingRoutes)('on %s, in the same transaction', async (_route, run) => {
    approve(ENTRY, FILES);

    expect((await run()).status).toBe(200);

    const lockStatements = rawStatements.filter((text) =>
      /lock_timeout|pg_advisory_xact_lock/.test(text),
    );
    expect(lockStatements).toEqual([
      "SET LOCAL lock_timeout = '30000ms'",
      'select pg_advisory_xact_lock(hashtextextended(?, 0))',
    ]);
    expect(vectorStatements.some((text) => text.includes('lock_timeout'))).toBe(false);
  });
});

describe('a wait for the corpus lock that runs out', () => {
  const timedOut = () =>
    new Error('Failed query: select pg_advisory_xact_lock(hashtextextended($1, 0))', {
      cause: Object.assign(new Error('canceling statement due to lock timeout'), {
        code: '55P03',
      }),
    });

  it.each(lockingRoutes)('answers 503 on %s, and changes nothing', async (_route, run) => {
    approve(ENTRY, FILES);
    const before = stored();
    fake.hooks.beforeLock = () => {
      throw timedOut();
    };

    const res = await run();

    expect(res.status).toBe(503);
    expect((await asJson(res)).error).toBe(
      'Another change to this knowledge base is in progress; try again',
    );
    expect(stored()).toEqual(before);
    expect(h.add).not.toHaveBeenCalled();
  });

  it.each(lockingRoutes)(
    'stays a 500 on %s when the lock fails for another reason',
    async (_route, run) => {
      approve(ENTRY, FILES);
      fake.hooks.beforeLock = () => {
        throw new Error('terminating connection due to administrator command');
      };

      expect((await run()).status).toBe(500);
    },
  );
});

describe('an id that is not a uuid names no entry', () => {
  const BAD = 'not-a-uuid';
  const requests: [string, () => Response | Promise<Response>][] = [
    ['GET', () => send('GET', `/entries/${BAD}`)],
    ['PATCH', () => send('PATCH', `/entries/${BAD}`, { title: 'Never inline any SVG' })],
    ['DELETE', () => send('DELETE', `/entries/${BAD}`)],
    [
      'PUT enforcement',
      () => send('PUT', `/entries/${BAD}/enforcement`, { ...ALWAYS, expectedHash: tokenOf() }),
    ],
    ['DELETE enforcement', () => send('DELETE', `/entries/${BAD}/enforcement`)],
  ];

  it.each(requests)('answers 404 on %s, before any query', async (_route, run) => {
    h.gdb = new Proxy(
      {},
      {
        get: (_target, name) => {
          throw new Error(`a query ran: ${String(name)}`);
        },
      },
    );

    const res = await run();

    expect(res.status).toBe(404);
    expect((await asJson(res)).error).toBe('global KB entry not found');
  });
});

describe('enforcement security audit', () => {
  it.each([ALWAYS, FILES])(
    'writes exactly one non-secret row before the store transaction for %j',
    async (spec) => {
      const original = h.gdb as typeof fake.db;
      h.gdb = {
        ...original,
        transaction: async (fn: never) => {
          expect(auditFake.rows(schema.auditEvents)).toHaveLength(1);
          expect(h.logAudit).not.toHaveBeenCalled();
          return original.transaction(fn);
        },
      };
      auditFake.hooks.beforeCommit = () => {
        expect(stored().enforcedHash).not.toBeNull();
        expect(h.logAudit).not.toHaveBeenCalled();
      };
      expect((await enforce(spec)).status).toBe(200);
      const rows = auditFake.rows(schema.auditEvents);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        actorUserId: ADMIN,
        action: 'global_kb.house_rule.enforce',
        targetType: 'global_kb_entry',
        targetId: ENTRY,
        metadata: {
          namespace: 'default',
          mode: spec.mode,
          ...(spec.mode === 'files' ? { globCount: 2 } : {}),
        },
      });
      expect(rows[0]!.metadata).toEqual({
        namespace: 'default',
        mode: spec.mode,
        ...(spec.mode === 'files' ? { globCount: 2 } : {}),
      });
      expect(h.logAudit).toHaveBeenCalledTimes(1);
      expect(h.logAudit.mock.calls[0]![0]).toMatchObject({
        action: rows[0]!.action,
        metadata: rows[0]!.metadata,
      });
    },
  );

  it('audits un-enforcement with the stored namespace and mode', async () => {
    approve(ENTRY, FILES);
    fake.patch(globalKbEntries, ENTRY, { namespace: 'elsewhere' });
    expect((await unenforce()).status).toBe(200);
    expect(auditFake.rows(schema.auditEvents)).toMatchObject([
      {
        actorUserId: ADMIN,
        action: 'global_kb.house_rule.unenforce',
        targetType: 'global_kb_entry',
        targetId: ENTRY,
        metadata: { namespace: 'elsewhere', mode: 'files', globCount: 2 },
      },
    ]);
    expect(h.logAudit).toHaveBeenCalledTimes(1);
  });

  it.each(['PUT', 'DELETE'])('rolls the row back when the %s store write fails', async (method) => {
    approve(ENTRY, FILES);
    const before = stored();
    let auditRowsAtStoreWrite: number | undefined;
    fake.hooks.beforeUpdate = () => {
      auditRowsAtStoreWrite = auditFake.rows(schema.auditEvents).length;
      throw new Error('store write refused');
    };
    expect((await (method === 'PUT' ? enforce(ALWAYS) : unenforce())).status).toBe(500);
    expect(auditRowsAtStoreWrite).toBe(1);
    expect(stored()).toEqual(before);
    expect(auditFake.rows(schema.auditEvents)).toEqual([]);
    expect(h.logAudit).not.toHaveBeenCalled();
  });

  it.each(['PUT', 'DELETE'])(
    'refuses %s before touching the store if the audit insert fails',
    async (method) => {
      approve(ENTRY, FILES);
      const before = stored();
      auditFake.hooks.beforeInsert = () => {
        throw new Error('audit refused');
      };
      expect((await (method === 'PUT' ? enforce(ALWAYS) : unenforce())).status).toBe(500);
      expect(stored()).toEqual(before);
      expect(h.logAudit).not.toHaveBeenCalled();
    },
  );

  it('does not log when the main database commit fails after the store commit', async () => {
    auditFake.hooks.beforeCommit = () => {
      throw new Error('commit refused');
    };
    expect((await enforce(ALWAYS)).status).toBe(500);
    expect(stored().enforcedHash).not.toBeNull();
    expect(auditFake.rows(schema.auditEvents)).toEqual([]);
    expect(h.logAudit).not.toHaveBeenCalled();
  });
});

it('refuses a removal if its audit context changed while waiting for the lock', async () => {
  approve(ENTRY, FILES);
  fake.hooks.beforeLock = () => {
    approve(ENTRY, ALWAYS);
  };
  const res = await unenforce();
  expect(res.status).toBe(409);
  expect((await asJson(res)).code).toBe('enforcement_changed');
  expect(stored().enforcedHash).not.toBeNull();
});

describe('PATCH management authorization controls', () => {
  const OTHER = '00000000-0000-4000-8000-0000000000a2';
  const changes = [
    ['edit', { body: 'A changed body' }],
    ['archive', { status: 'archived' }],
    ['activate', { status: 'active' }],
  ] as const;

  const refuseWithoutChanges = async (body: Record<string, unknown>) => {
    const before = structuredClone(fake.rows(globalKbEntries));
    const res = await patch(body);
    expect(res.status).toBe(403);
    const json = await asJson(res);
    expect(json.code).toBe('admin_required');
    expect(json.error).toContain('may change');
    expect(fake.rows(globalKbEntries)).toEqual(before);
    expect(vectorStatements).toEqual([]);
    expect(h.add).not.toHaveBeenCalled();
  };

  describe.each([
    ['another owner', OTHER, false],
    ['an ownerless entry', null, false],
    ['their own approved entry', ADMIN, true],
  ] as const)('%s', (_label, userId, enforced) => {
    it.each(changes)('refuses a non-admin trying to %s', async (_action, body) => {
      h.role = 'user';
      fake.patch(globalKbEntries, ENTRY, { userId });
      if (enforced) approve(ENTRY, ALWAYS);
      await refuseWithoutChanges(body);
    });
  });

  it('checks permission before the enrichment-state refusal', async () => {
    h.role = 'user';
    fake.patch(globalKbEntries, ENTRY, { userId: OTHER, status: 'enriching' });
    await refuseWithoutChanges({ body: 'A changed body' });
  });

  it.each(changes)('lets the owner %s their unapproved entry', async (_action, body) => {
    h.role = 'user';
    fake.patch(globalKbEntries, ENTRY, { status: 'draft' });
    expect((await patch(body)).status).toBe(200);
    for (const [key, value] of Object.entries(body)) expect(stored()[key]).toBe(value);
  });

  describe.each([
    ['own entry', ADMIN, false],
    ['another owner', OTHER, false],
    ['ownerless entry', null, false],
    ['approved entry', OTHER, true],
    ['approved ownerless entry', null, true],
  ] as const)('admin with %s', (_label, userId, enforced) => {
    it.each(changes)('may %s', async (_action, body) => {
      fake.patch(globalKbEntries, ENTRY, { userId });
      if (enforced) approve(ENTRY, ALWAYS);
      expect((await patch(body)).status).toBe(200);
      for (const [key, value] of Object.entries(body)) expect(stored()[key]).toBe(value);
    });
  });

  it.each(['user', 'admin'])('keeps a missing entry 404 for %s', async (role) => {
    h.role = role;
    expect((await patch({ title: 'Missing' }, MISSING)).status).toBe(404);
    expect(vectorStatements).toEqual([]);
    expect(h.add).not.toHaveBeenCalled();
  });

  it.each(changes)('sees approval landing while a non-admin %s waits', async (_action, body) => {
    h.role = 'user';
    let before: unknown;
    fake.hooks.beforeLock = () => {
      fake.hooks.beforeLock = null;
      approve(ENTRY, ALWAYS);
      before = structuredClone(fake.rows(globalKbEntries));
    };
    const res = await patch(body);
    expect(res.status).toBe(403);
    expect((await asJson(res)).code).toBe('admin_required');
    expect(fake.rows(globalKbEntries)).toEqual(before);
    expect(vectorStatements).toEqual([]);
    expect(h.add).not.toHaveBeenCalled();
  });
});

describe('PATCH supersession authorization controls', () => {
  const OTHER = '00000000-0000-4000-8000-0000000000a2';
  beforeEach(() => {
    fake.patch(globalKbEntries, ENTRY, { status: 'draft', supersedesEntryId: PREDECESSOR });
  });

  it.each([
    ['an approved predecessor', ADMIN, true],
    ["another user's predecessor", OTHER, false],
    ['an ownerless predecessor', null, false],
  ] as const)('refuses replacing %s without side effects', async (_label, userId, enforced) => {
    h.role = 'user';
    addEntry(PREDECESSOR, { userId });
    if (enforced) approve(PREDECESSOR, ALWAYS);
    const before = structuredClone(fake.rows(globalKbEntries));
    // Tags retain the replacement link but would write vector metadata if checked too late.
    const res = await patch({
      status: 'active',
      facets: { framework: ['drupal'], tags: ['rule'] },
    });
    expect(res.status).toBe(403);
    const json = await asJson(res);
    expect(json.code).toBe('admin_required');
    expect(json.error).toBe(
      'Activating this entry would archive an entry you may not change; an admin is required',
    );
    expect(fake.rows(globalKbEntries)).toEqual(before);
    expect(vectorStatements).toEqual([]);
    expect(h.add).not.toHaveBeenCalled();
  });

  it.each([
    ['owner', 'user', ADMIN, false],
    ['admin replacing another owner', 'admin', OTHER, false],
    ['admin replacing an approved entry', 'admin', OTHER, true],
    ['admin replacing an ownerless entry', 'admin', null, false],
  ] as const)('allows %s to replace a predecessor', async (_label, role, userId, enforced) => {
    h.role = role;
    addEntry(PREDECESSOR, { userId });
    if (enforced) approve(PREDECESSOR, ALWAYS);
    expect((await patch({ status: 'active' })).status).toBe(200);
    expect(stored().status).toBe('active');
    expect(stored(PREDECESSOR).status).toBe('archived');
    expect(h.add.mock.calls.map(([, payload]) => [payload.entryId, payload.reason])).toEqual([
      [ENTRY, 'upsert'],
      [PREDECESSOR, 'delete'],
    ]);
  });

  it.each(['user', 'admin'])('allows a same-request re-scope for %s', async (role) => {
    h.role = role;
    addEntry(PREDECESSOR, { userId: OTHER });
    approve(PREDECESSOR, ALWAYS);
    const before = structuredClone(stored(PREDECESSOR));
    expect((await patch({ status: 'active', facets: { framework: ['laravel'] } })).status).toBe(
      200,
    );
    expect(stored().supersedesEntryId).toBeNull();
    expect(stored().status).toBe('active');
    expect(stored(PREDECESSOR)).toEqual(before);
    expect(h.add).toHaveBeenCalledTimes(1);
  });

  it.each(['archived', 'missing'])('does not authorize an %s predecessor', async (state) => {
    h.role = 'user';
    if (state === 'archived') {
      addEntry(PREDECESSOR, { userId: OTHER, status: 'archived' });
      approve(PREDECESSOR, ALWAYS);
    }
    const before = structuredClone(stored(PREDECESSOR));
    expect((await patch({ status: 'active' })).status).toBe(200);
    expect(stored().status).toBe('active');
    expect(stored(PREDECESSOR)).toEqual(before);
    expect(h.add).toHaveBeenCalledTimes(1);
  });

  it('sees a predecessor approval landing while activation waits', async () => {
    h.role = 'user';
    addEntry(PREDECESSOR);
    let before: unknown;
    fake.hooks.beforeLock = () => {
      fake.hooks.beforeLock = null;
      approve(PREDECESSOR, ALWAYS);
      before = structuredClone(fake.rows(globalKbEntries));
    };
    expect((await patch({ status: 'active' })).status).toBe(403);
    expect(fake.rows(globalKbEntries)).toEqual(before);
    expect(vectorStatements).toEqual([]);
    expect(h.add).not.toHaveBeenCalled();
  });
});

describe('house-rule lapse audit', () => {
  it.each(['PATCH', 'DELETE'] as const)(
    'a non-admin %s holds no main transaction while waiting for the store lock',
    async (method) => {
      h.role = 'user';
      const transaction = vi.fn(auditFake.db.transaction.bind(auditFake.db));
      h.db = { ...auditFake.db, transaction };
      auditFake.hooks.beforeCommit = () => {
        throw new Error('an unrelated main commit must not fail an owner edit');
      };
      fake.hooks.beforeLock = () => {
        expect(transaction).not.toHaveBeenCalled();
      };

      const res = await send(
        method,
        `/entries/${ENTRY}`,
        method === 'PATCH' ? { body: 'Changed' } : undefined,
      );

      expect(res.status).toBe(200);
      expect(transaction).not.toHaveBeenCalled();
      if (method === 'PATCH') expect(stored().body).toBe('Changed');
      else expect(stored()).toBeUndefined();
      expect(auditFake.rows(schema.auditEvents)).toEqual([]);
    },
  );

  const lapseRows = () =>
    auditFake.rows(schema.auditEvents).filter((row) => row.action === 'global_kb.house_rule.lapse');
  const operations = [
    ['edit', () => patch({ body: 'Changed rule text' }), {}],
    ['archive', () => patch({ status: 'archived' }), { status: 'archived' }],
    ['draft', () => patch({ status: 'draft' }), { status: 'draft' }],
    ['delete', () => send('DELETE', `/entries/${ENTRY}`), {}],
  ] as const;

  it.each(operations)(
    'records %s with locked context and logs after both commits',
    async (name, run, extra) => {
      approve(ENTRY, FILES);
      fake.patch(globalKbEntries, ENTRY, { namespace: 'elsewhere' });
      const checkBeforeWrite = () => {
        expect(lapseRows()).toHaveLength(1);
        expect(h.logAudit).not.toHaveBeenCalled();
      };
      fake.hooks.beforeUpdate = checkBeforeWrite;
      fake.hooks.beforeDelete = checkBeforeWrite;
      auditFake.hooks.beforeCommit = () => {
        expect(h.logAudit).not.toHaveBeenCalled();
        expect(
          name === 'delete'
            ? stored() === undefined
            : stored().body !== BODY || stored().status !== 'active',
        ).toBe(true);
      };
      expect((await run()).status).toBe(200);
      expect(lapseRows()).toMatchObject([
        {
          actorUserId: ADMIN,
          action: 'global_kb.house_rule.lapse',
          targetType: 'global_kb_entry',
          targetId: ENTRY,
        },
      ]);
      expect(lapseRows()[0]!.metadata).toEqual({
        namespace: 'elsewhere',
        mode: 'files',
        cause: name === 'archive' || name === 'draft' ? 'status' : name,
        ...extra,
      });
      expect(h.logAudit).toHaveBeenCalledTimes(1);
    },
  );

  it('audits the enforced predecessor, not the activating draft', async () => {
    approve(ENTRY, ALWAYS);
    addEntry(SECOND, { status: 'draft', supersedesEntryId: ENTRY });
    expect((await patch({ status: 'active' }, SECOND)).status).toBe(200);
    expect(lapseRows()).toMatchObject([
      {
        targetId: ENTRY,
        metadata: { namespace: 'default', mode: 'always', cause: 'status', status: 'archived' },
      },
    ]);
    expect(lapseRows()).toHaveLength(1);
  });

  it('does not invent a lapse for no-op content, same status, or an unapproved entry', async () => {
    approve(ENTRY, ALWAYS);
    expect((await patch({ title: TITLE, status: 'active' })).status).toBe(200);
    expect(lapseRows()).toEqual([]);
    fake.patch(globalKbEntries, ENTRY, { enforcedHash: null });
    expect((await patch({ body: 'Changed' })).status).toBe(200);
    expect((await patch({ status: 'archived' })).status).toBe(200);
    expect((await send('DELETE', `/entries/${ENTRY}`)).status).toBe(200);
    expect(lapseRows()).toEqual([]);
  });

  it('counts a combined edit and status change as one edit lapse', async () => {
    approve(ENTRY, ALWAYS);
    expect((await patch({ body: 'Changed', status: 'archived' })).status).toBe(200);
    expect(lapseRows()).toHaveLength(1);
    expect(lapseRows()[0]!.metadata).toEqual({
      namespace: 'default',
      mode: 'always',
      cause: 'edit',
    });
  });

  it.each(operations)(
    'refuses %s without changing the store when its audit insert fails',
    async (_name, run) => {
      approve(ENTRY, ALWAYS);
      const before = structuredClone(fake.rows(globalKbEntries));
      auditFake.hooks.beforeInsert = () => {
        throw new Error('audit refused');
      };
      expect((await run()).status).toBe(500);
      expect(fake.rows(globalKbEntries)).toEqual(before);
      expect(lapseRows()).toEqual([]);
      expect(h.logAudit).not.toHaveBeenCalled();
    },
  );

  it.each(operations)('rolls back the audit when the %s store write fails', async (_name, run) => {
    approve(ENTRY, ALWAYS);
    const before = structuredClone(fake.rows(globalKbEntries));
    const refuse = () => {
      expect(lapseRows()).toHaveLength(1);
      throw new Error('store refused');
    };
    fake.hooks.beforeUpdate = refuse;
    fake.hooks.beforeDelete = refuse;
    expect((await run()).status).toBe(500);
    expect(fake.rows(globalKbEntries)).toEqual(before);
    expect(lapseRows()).toEqual([]);
    expect(h.logAudit).not.toHaveBeenCalled();
  });

  it('sees approval landing while an edit waits for the namespace lock', async () => {
    fake.hooks.beforeLock = () => {
      fake.hooks.beforeLock = null;
      approve(ENTRY, FILES);
    };
    expect((await patch({ title: 'Changed' })).status).toBe(200);
    expect(lapseRows()).toHaveLength(1);
    expect(lapseRows()[0]!.metadata).toEqual({
      namespace: 'default',
      mode: 'files',
      cause: 'edit',
    });
  });

  it('does not record an approval removed while waiting for the lock', async () => {
    approve(ENTRY, ALWAYS);
    fake.hooks.beforeLock = () => {
      fake.hooks.beforeLock = null;
      fake.patch(globalKbEntries, ENTRY, { enforcedHash: null });
    };
    expect((await patch({ title: 'Changed' })).status).toBe(200);
    expect(lapseRows()).toEqual([]);
  });

  it('does not log a main commit failure after an edit committed in the store', async () => {
    approve(ENTRY, ALWAYS);
    auditFake.hooks.beforeCommit = () => {
      throw new Error('commit refused');
    };
    expect((await patch({ title: 'Changed' })).status).toBe(500);
    expect(stored().title).toBe('Changed');
    expect(stored().enforcedHash).toBeNull();
    expect(lapseRows()).toEqual([]);
    expect(h.logAudit).not.toHaveBeenCalled();
  });
});

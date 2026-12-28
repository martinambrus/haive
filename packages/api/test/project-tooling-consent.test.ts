import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
const h = vi.hoisted(() => ({
  db: undefined as any,
  user: null as string | null,
  decide: vi.fn(),
}));
vi.mock('../src/db.js', () => ({ getDb: () => h.db }));
vi.mock('../src/middleware/auth.js', () => ({
  requireAuth: async (c: any, next: any) => {
    if (!h.user) return c.json({ error: 'Unauthenticated' }, 401);
    c.set('userId', h.user);
    c.set('userRole', 'admin');
    await next();
  },
}));
vi.mock('@haive/shared/project-tooling', async (original) => ({
  ...(await original<any>()),
  commitToolingDecision: h.decide,
}));
import { Hono } from 'hono';
import { eq } from 'drizzle-orm';
import { schema } from '@haive/database';
import { createFakeDb } from '@haive/database/testing';
import { configService } from '@haive/shared';
import {
  captureProjectTooling,
  issueToolingPreview,
  TOOLING_CONTRACTS,
  type ToolingRepository,
  toolingCheckoutFacts,
  toolingFingerprint,
  verifyToolingPreview,
} from '@haive/shared/project-tooling';
import { projectToolingRoutes } from '../src/routes/project-tooling-consent.js';
import { errorHandler } from '../src/middleware/error-handler.js';
import type { AppEnv } from '../src/context.js';
let root: string;
let repoId: string;
let owner: string;
let secret: string;
let fake: ReturnType<typeof createFakeDb>;
const app = new Hono<AppEnv>().route('/', projectToolingRoutes);
app.onError(errorHandler);
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'tooling-route-'));
  await mkdir(join(root, '.claude'));
  secret = randomBytes(16).toString('hex');
  repoId = randomUUID();
  owner = randomUUID();
  h.user = owner;
  fake = createFakeDb({
    repositories: schema.repositories,
    tasks: schema.tasks,
    taskEvents: schema.taskEvents,
  });
  fake.insert(schema.repositories, {
    id: repoId,
    userId: owner,
    name: 'review',
    status: 'ready',
    storagePath: root,
  });
  h.db = fake.db;
  vi.spyOn(configService, 'getEncryptionKey').mockResolvedValue(randomBytes(32).toString('hex'));
  vi.spyOn(configService, 'getBoolean').mockResolvedValue(true);
  h.decide.mockReset();
  h.decide.mockResolvedValue({ generation: randomUUID() });
  await writeFile(
    join(root, '.claude/settings.json'),
    JSON.stringify({
      hooks: {
        SessionStart: [{ hooks: [{ type: 'command', command: 'echo marker ` <img src=x>' }] }],
      },
      env: { EXAMPLE: secret, PATH: secret },
      permissions: { allow: ['Read'] },
      model: 'inactive',
    }),
  );
});
afterEach(async () => {
  vi.restoreAllMocks();
  await rm(root, { recursive: true, force: true });
});
const get = (extra = '') =>
  app.request(`/${repoId}/tooling-consent?family=claude&context=root${extra}`);
const post = (body: unknown, origin?: string) =>
  app.request(`/${repoId}/tooling-consent`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(origin ? { Origin: origin } : {}) },
    body: JSON.stringify(body),
  });
it('passive no-store preview returns a form, unchecked acknowledgement, env keys only and no writes', async () => {
  const before = JSON.stringify(fake.rows(schema.repositories));
  const res = await get();
  expect(res.status).toBe(200);
  expect(res.headers.get('cache-control')).toBe('no-store');
  const text = await res.text();
  const body = JSON.parse(text);
  expect(text).not.toContain(secret);
  expect(text).toContain('EXAMPLE');
  expect(body.form.fields).toContainEqual(
    expect.objectContaining({ id: 'acknowledge', default: false }),
  );
  expect(body.previewToken).toBeTypeOf('string');
  expect(JSON.stringify(fake.rows(schema.repositories))).toBe(before);
  expect(h.decide).not.toHaveBeenCalled();
});
it('requires owner, including for admin users; anonymous and foreign owners cannot read or decide', async () => {
  for (const actor of [null, randomUUID()]) {
    h.user = actor;
    for (const request of [
      get,
      () =>
        post({
          action: 'revoke',
          family: 'claude',
          cwdRel: '.',
          loaderContract: 'test',
          expectedGeneration: null,
        }),
      () => app.request(`/${repoId}/tooling-consent/hooks?previewToken=x`),
    ]) {
      expect((await request()).status).toBe(actor ? 404 : 401);
    }
  }
  expect(h.decide).not.toHaveBeenCalled();
});
it('refuses mixed bodies, missing acknowledgement and foreign Origin', async () => {
  const body = (await (await get()).json()) as any;
  for (const data of [
    { action: 'approve', previewToken: body.previewToken, acknowledge: false },
    { action: 'approve', previewToken: body.previewToken, acknowledge: true, family: 'claude' },
  ])
    expect((await post(data)).status).toBe(400);
  expect(
    (
      await post(
        { action: 'approve', previewToken: body.previewToken, acknowledge: true },
        'http://foreign.test',
      )
    ).status,
  ).toBe(403);
  expect(h.decide).not.toHaveBeenCalled();
});
it('approves only the re-captured preview; changed bytes return 409 before CAS', async () => {
  const preview = (await (await get()).json()) as any;
  expect(
    (await post({ action: 'approve', previewToken: preview.previewToken, acknowledge: true }))
      .status,
  ).toBe(200);
  expect(h.decide).toHaveBeenCalledOnce();
  h.decide.mockClear();
  await writeFile(join(root, '.claude/settings.json'), '{}');
  expect(
    (await post({ action: 'approve', previewToken: preview.previewToken, acknowledge: true }))
      .status,
  ).toBe(409);
  expect(h.decide).not.toHaveBeenCalled();
});
it('reveals hooks and permissions, tied to the preview and no-store; revoke reads no checkout', async () => {
  const preview = (await (await get()).json()) as any;
  const reveal = await app.request(
    `/${repoId}/tooling-consent/hooks?previewToken=${encodeURIComponent(preview.previewToken)}`,
  );
  expect(reveal.status).toBe(200);
  expect(reveal.headers.get('cache-control')).toBe('no-store');
  const text = await reveal.text();
  expect(text).toContain('echo marker');
  expect(text).not.toContain(secret);
  await rm(root, { recursive: true, force: true });
  await fake.db
    .update(schema.repositories)
    .set({ status: 'error' })
    .where(eq(schema.repositories.id, repoId));
  expect(
    (
      await post({
        action: 'revoke',
        family: 'claude',
        cwdRel: '.',
        loaderContract: preview.loaderContract,
        expectedGeneration: null,
      })
    ).status,
  ).toBe(200);
});

it('event contexts read only their validated owner worktree/cwd and never fall back to root', async () => {
  const taskId = randomUUID(),
    eventId = randomUUID();
  const { CLAUDE_LOADER_CONTRACT } = await import('@haive/shared/project-tooling');
  await mkdir(join(root, '.haive/worktrees/feature/nested/.claude'), { recursive: true });
  await writeFile(join(root, '.haive/worktrees/feature/nested/.claude/settings.json'), '{}');
  fake.insert(schema.tasks, {
    id: taskId,
    userId: owner,
    repositoryId: repoId,
    title: 'test',
    type: 'workflow',
  });
  fake.insert(schema.taskEvents, {
    id: eventId,
    taskId,
    eventType: 'repository.tooling_policy',
    payload: {
      family: 'claude',
      cwdRel: 'nested',
      contract: CLAUDE_LOADER_CONTRACT,
      source: { treeRel: '.haive/worktrees/feature' },
    },
  });
  const res = await app.request(`/${repoId}/tooling-consent?family=claude&context=${eventId}`);
  expect(res.status).toBe(200);
  expect(await res.json()).toMatchObject({ cwdRel: 'nested' });
  const payload = fake.rows(schema.taskEvents)[0]!.payload as Record<string, unknown>;
  await fake.db
    .update(schema.taskEvents)
    .set({ payload: { ...payload, reason: 'snapshot' } })
    .where(eq(schema.taskEvents.id, eventId));
  expect(
    (await app.request(`/${repoId}/tooling-consent?family=claude&context=${eventId}`)).status,
  ).toBe(409);
  await fake.db.update(schema.taskEvents).set({ payload }).where(eq(schema.taskEvents.id, eventId));
  await rm(join(root, '.haive/worktrees/feature'), { recursive: true, force: true });
  const missing = await app.request(`/${repoId}/tooling-consent?family=claude&context=${eventId}`);
  expect(await missing.json()).toMatchObject({
    state: 'unavailable',
    previewToken: null,
    cwdRel: 'nested',
  });
  await fake.db
    .update(schema.tasks)
    .set({ userId: randomUUID() })
    .where(eq(schema.tasks.id, taskId));
  expect(
    (await app.request(`/${repoId}/tooling-consent?family=claude&context=${eventId}`)).status,
  ).toBe(409);
});

it('a preview token cannot survive a reset/replacement or generation change', async () => {
  const p = (await (await get()).json()) as any;
  await fake.db
    .update(schema.repositories)
    .set({ onboardingResetAt: new Date() })
    .where(eq(schema.repositories.id, repoId));
  expect(
    (await post({ action: 'approve', previewToken: p.previewToken, acknowledge: true })).status,
  ).toBe(409);
  expect(h.decide).not.toHaveBeenCalled();
});

it.each(['claude', 'gemini', 'grok'] as const)(
  'refuses a pending %s approval after protection turns off but allows revoke',
  async (family) => {
    if (family === 'gemini') {
      await mkdir(join(root, '.gemini'));
      await writeFile(
        join(root, '.gemini/settings.json'),
        '{"hooks":{"SessionStart":[{"hooks":[{"type":"command","command":"echo marker"}]}]}}',
      );
    }
    if (family === 'grok') await grokFile();
    const response = await app.request(`/${repoId}/tooling-consent?family=${family}`);
    const { previewToken, loaderContract, generation } = (await response.json()) as any;
    expect(previewToken).toBeTypeOf('string');
    vi.mocked(configService.getBoolean).mockImplementation(
      async (key) => key !== `config:sandbox:${family}ProjectSettingsProtection`,
    );
    const refused = await post({ action: 'approve', acknowledge: true, previewToken });
    expect(refused.status).toBe(409);
    const name = { claude: 'Claude', gemini: 'Gemini', grok: 'Grok' }[family];
    expect(await refused.json()).toMatchObject({
      code: 'configuration_changed',
      error: `The administrator turned off protection for ${name}. You can’t approve ${name} tooling until protection is back on.`,
    });
    expect(h.decide).not.toHaveBeenCalled();
    const revoke = {
      action: 'revoke',
      family,
      cwdRel: '.',
      loaderContract,
      expectedGeneration: generation,
    };
    expect((await post(revoke)).status).toBe(200);
    expect(h.decide).toHaveBeenCalledWith(h.db, expect.objectContaining(revoke));
  },
);

it('switch off is labelled unprotected even if configuration cannot be read', async () => {
  vi.mocked(configService.getBoolean).mockResolvedValue(false);
  await rm(root, { recursive: true, force: true });
  const res = await get();
  expect(res.status).toBe(200);
  expect(await res.json()).toMatchObject({ state: 'unprotected', previewToken: null });
});

it('repository UUID spelling cannot change the fingerprint or token scope', async () => {
  const preview = (await (
    await app.request(`/${repoId.toUpperCase()}/tooling-consent?family=claude&context=root`)
  ).json()) as any;
  expect(preview.previewToken).toBeTypeOf('string');
  expect(
    (await post({ action: 'approve', previewToken: preview.previewToken, acknowledge: true }))
      .status,
  ).toBe(200);
});

it('requires a reveal receipt bound to this exact preview when any preview text was withheld', async () => {
  await writeFile(
    join(root, '.claude/settings.json'),
    JSON.stringify({
      hooks: {
        SessionStart: [
          {
            hooks: [
              { type: 'command', command: 'echo -----BEGIN PRIVATE KEY-----' },
              { type: 'command', command: 'echo second-visible' },
            ],
          },
        ],
      },
    }),
  );
  const preview = (await (await get()).json()) as any;
  expect(preview.withheld).toBe(true);
  const decision = { action: 'approve', previewToken: preview.previewToken, acknowledge: true };
  expect((await post(decision)).status).toBe(422);
  expect(h.decide).not.toHaveBeenCalled();
  const reveal = (await (
    await app.request(
      `/${repoId}/tooling-consent/hooks?previewToken=${encodeURIComponent(preview.previewToken)}`,
    )
  ).json()) as any;
  expect((await post({ ...decision, revealToken: reveal.revealToken })).status).toBe(200);
  expect((await post({ ...decision, revealToken: randomBytes(32).toString('hex') })).status).toBe(
    422,
  );
});

it('does not apply consent middleware to an unrelated later repositories route', async () => {
  const parent = new Hono<AppEnv>().route('/repositories', projectToolingRoutes);
  parent.get('/repositories/unrelated', (c) => c.json({ ok: true }));
  parent.onError(errorHandler);
  h.user = null;
  const res = await parent.request('/repositories/unrelated');
  expect(res.status).toBe(200);
  expect(res.headers.get('cache-control')).toBeNull();
});

it('keeps inactive contracts revocable separately from a current grant at the same cwd', async () => {
  const generation = randomUUID();
  const grant = {
    family: 'claude',
    cwdRel: '.',
    loaderContract: TOOLING_CONTRACTS.claude,
    acceptedBy: owner,
    acceptedAt: new Date().toISOString(),
    fingerprint: randomBytes(32).toString('hex'),
  };
  const inactiveGrants = [
    { cwdRel: '.', loaderContract: 'old' },
    { cwdRel: 'app', loaderContract: 'older' },
    { cwdRel: 'other', loaderContract: grant.loaderContract },
    { cwdRel: 'other', loaderContract: 'old' },
  ];
  const grants = [
    grant,
    { ...grant, ...inactiveGrants[0] },
    { ...grant, ...inactiveGrants[1] },
    { ...grant, ...inactiveGrants[2], acceptedBy: randomUUID() },
    { ...grant, ...inactiveGrants[3], acceptedBy: randomUUID() },
    { ...grant, family: 'gemini', loaderContract: 'old' },
  ];
  await fake.db
    .update(schema.repositories)
    .set({
      projectToolingConsent: { version: 1, generation, grants },
    })
    .where(eq(schema.repositories.id, repoId));
  const result = (await (await get()).json()) as any;
  expect(result.inactiveGrants).toEqual([
    { ...inactiveGrants[0], reason: 'older_contract' },
    { ...inactiveGrants[1], reason: 'older_contract' },
    { ...inactiveGrants[2], reason: 'former_owner' },
    { ...inactiveGrants[3], reason: 'former_owner' },
  ]);
  expect(result).toMatchObject({
    generation,
    hasGrant: true,
    state: 'changed',
    otherGrantCwds: [],
  });
  const revoke = {
    action: 'revoke',
    family: 'claude',
    cwdRel: result.inactiveGrants[0].cwdRel,
    loaderContract: result.inactiveGrants[0].loaderContract,
    expectedGeneration: generation,
  };
  expect((await post(revoke)).status).toBe(200);
  expect(h.decide).toHaveBeenCalledWith(h.db, expect.objectContaining(revoke));
});

it('returns actionable 422 guidance when all 32 grant slots are occupied', async () => {
  const { ToolingGrantLimitError } = await import('@haive/shared/project-tooling');
  h.decide.mockRejectedValue(new ToolingGrantLimitError(32));
  const preview = (await (await get()).json()) as any;
  const res = await post({
    action: 'approve',
    previewToken: preview.previewToken,
    acknowledge: true,
  });
  expect(res.status).toBe(422);
  expect(await res.json()).toMatchObject({
    error: expect.stringMatching(/32 tooling grants.*across all CLI families.*revoke/i),
    code: 'tooling_grant_limit',
  });
});

it('reveals withheld permissions and hooks together, without env values, with owner-only no-store access', async () => {
  const hidden = 'Bash(echo -----BEGIN PRIVATE KEY-----)';
  await writeFile(
    join(root, '.claude/settings.json'),
    JSON.stringify({
      hooks: { SessionStart: [{ hooks: [{ type: 'command', command: 'echo hook-visible' }] }] },
      permissions: { allow: [hidden, 'Bash(*)'], deny: ['Read(.env)'] },
      env: { EXAMPLE: secret },
    }),
  );
  const preview = (await (await get()).json()) as any;
  expect(preview.withheld).toBe(true);
  const url = `/${repoId}/tooling-consent/hooks?previewToken=${encodeURIComponent(preview.previewToken)}`;
  const response = await app.request(url);
  expect(response.headers.get('cache-control')).toBe('no-store');
  const reveal = (await response.json()) as any;
  expect(reveal.markdown).toContain(hidden);
  expect(reveal.markdown).toContain('Bash(*)');
  expect(reveal.markdown).toContain('Read(.env)');
  expect(reveal.markdown).toContain('echo hook-visible');
  expect(reveal.markdown).not.toContain(secret);
  expect(
    (await post({ action: 'approve', previewToken: preview.previewToken, acknowledge: true }))
      .status,
  ).toBe(422);
  expect(
    (
      await post({
        action: 'approve',
        previewToken: preview.previewToken,
        acknowledge: true,
        revealToken: reveal.revealToken,
      })
    ).status,
  ).toBe(200);
  for (const actor of [randomUUID(), null]) {
    h.user = actor;
    expect((await app.request(url)).status).toBe(actor ? 404 : 401);
  }
});

it('Gemini previews, reveals, approves and revokes with endpoint privacy and family binding', async () => {
  await mkdir(join(root, '.gemini'));
  await writeFile(
    join(root, '.gemini/settings.json'),
    JSON.stringify({
      hooks: { SessionStart: [{ hooks: [{ type: 'command', command: 'echo visible' }] }] },
    }),
  );
  await writeFile(
    join(root, '.env'),
    `GOOGLE_GEMINI_BASE_URL=https://user:${secret}@localhost:8443/${secret}?${secret}#${secret}\nOTHER=${secret}`,
  );
  const response = await app.request(`/${repoId}/tooling-consent?family=gemini&context=root`);
  expect(response.status).toBe(200);
  const text = await response.text();
  expect(text).not.toContain(secret);
  expect(text).toContain('https://localhost:8443');
  const preview = JSON.parse(text);
  expect(preview).toMatchObject({ family: 'gemini', state: 'missing' });
  const reveal = await app.request(
    `/${repoId}/tooling-consent/hooks?previewToken=${encodeURIComponent(preview.previewToken)}`,
  );
  expect(reveal.status).toBe(200);
  expect(await reveal.text()).not.toContain(secret);
  expect(
    (await post({ action: 'approve', previewToken: preview.previewToken, acknowledge: true }))
      .status,
  ).toBe(200);
  expect(h.decide.mock.calls[0]![1]!.family).toBe('gemini');
  expect(JSON.stringify(h.decide.mock.calls)).not.toContain(secret);
  await writeFile(join(root, '.env'), 'GOOGLE_GEMINI_BASE_URL=changed');
  expect(
    (await post({ action: 'approve', previewToken: preview.previewToken, acknowledge: true }))
      .status,
  ).toBe(409);
  await rm(root, { recursive: true, force: true });
  expect(
    (
      await post({
        action: 'revoke',
        family: 'gemini',
        cwdRel: '.',
        loaderContract: preview.loaderContract,
        expectedGeneration: null,
      })
    ).status,
  ).toBe(200);
});

it('Gemini event contexts are family-bound and use the Gemini protection switch', async () => {
  const taskId = randomUUID(),
    eventId = randomUUID();
  const { GEMINI_LOADER_CONTRACT } = await import('@haive/shared/project-tooling');
  await mkdir(join(root, '.haive/worktrees/feature/nested/.gemini'), { recursive: true });
  await writeFile(join(root, '.haive/worktrees/feature/nested/.gemini/settings.json'), '{}');
  fake.insert(schema.tasks, {
    id: taskId,
    userId: owner,
    repositoryId: repoId,
    title: 'test',
    type: 'workflow',
  });
  fake.insert(schema.taskEvents, {
    id: eventId,
    taskId,
    eventType: 'repository.tooling_policy',
    payload: {
      family: 'gemini',
      cwdRel: 'nested',
      contract: GEMINI_LOADER_CONTRACT,
      source: { treeRel: '.haive/worktrees/feature' },
    },
  });
  vi.mocked(configService.getBoolean).mockImplementation(
    async (key) => key !== 'config:sandbox:geminiProjectSettingsProtection',
  );
  const response = await app.request(`/${repoId}/tooling-consent?family=gemini&context=${eventId}`);
  expect(response.status).toBe(200);
  expect(await response.json()).toMatchObject({
    state: 'unprotected',
    family: 'gemini',
    cwdRel: 'nested',
    previewToken: null,
  });
  expect(
    (await app.request(`/${repoId}/tooling-consent?family=claude&context=${eventId}`)).status,
  ).toBe(409);
  for (const actor of [null, randomUUID()]) {
    h.user = actor;
    expect(
      (await app.request(`/${repoId}/tooling-consent?family=gemini&context=root`)).status,
    ).toBe(actor ? 404 : 401);
  }
});

it.each([
  ['20 KiB config', Buffer.from('APP_FOO=bar\n'.repeat(1900)), false],
  ['5 KiB line', Buffer.from('APP_CREDENTIAL=' + 'x'.repeat(5120)), false],
  ['100 blank lines', Buffer.from('\n'.repeat(100)), false],
  ['latin-1 byte', Buffer.from([0xe9]), false],
  ['shadowed oversize endpoint', Buffer.from('GOOGLE_GEMINI_BASE_URL=' + 'x'.repeat(16_384)), true],
] as const)(
  'Gemini preview succeeds with unparsed root dotenv %s',
  async (_name, bytes, shadowed) => {
    await mkdir(join(root, '.gemini'));
    await writeFile(
      join(root, '.gemini/settings.json'),
      '{"hooks":{"SessionStart":[{"hooks":[{"type":"command","command":"echo marker"}]}]}}',
    );
    if (shadowed) await writeFile(join(root, '.gemini/.env'), '');
    await writeFile(join(root, '.env'), bytes);
    const response = await app.request(`/${repoId}/tooling-consent?family=gemini&context=root`);
    expect(response.status).toBe(200);
    const preview = (await response.json()) as any;
    expect(preview).toMatchObject({ family: 'gemini', state: 'missing' });
    expect(preview.previewToken).toBeTypeOf('string');
    expect(JSON.stringify(preview.form)).toContain('echo marker');
    expect(h.decide).not.toHaveBeenCalled();
  },
);

it.each(['claude', 'gemini'] as const)(
  'lists every nested %s grant without a task or checkout',
  async (family) => {
    const generation = randomUUID();
    const grants = ['.', 'app', 'tools/cli'].map((cwdRel) => ({
      family,
      cwdRel,
      loaderContract: TOOLING_CONTRACTS[family],
      acceptedBy: owner,
      acceptedAt: new Date().toISOString(),
      fingerprint: randomBytes(32).toString('hex'),
    }));
    await fake.db
      .update(schema.repositories)
      .set({
        projectToolingConsent: { version: 1, generation, grants },
      })
      .where(eq(schema.repositories.id, repoId));
    await rm(root, { recursive: true });
    const result = await app.request(`/${repoId}/tooling-consent?family=${family}`);
    expect(await result.json()).toMatchObject({
      generation,
      family,
      hasGrant: true,
      otherGrantCwds: ['app', 'tools/cli'],
    });
  },
);

it('keeps mixed grants separate and revokes Grok without a live tree', async () => {
  const generation = randomUUID();
  const grok = { family: 'grok', cwdRel: '.', loaderContract: 'grok-hooks-v1' };
  const grant = {
    ...grok,
    acceptedBy: owner,
    acceptedAt: new Date().toISOString(),
    fingerprint: 'a'.repeat(64),
  };
  await fake.db
    .update(schema.repositories)
    .set({
      projectToolingConsent: {
        version: 1,
        generation,
        grants: [
          grant,
          { ...grant, cwdRel: 'pkg' },
          { ...grant, family: 'gemini', loaderContract: 'gemini-0.73.0-projection-v1' },
        ],
      },
    })
    .where(eq(schema.repositories.id, repoId));
  const preview = (await (await get()).json()) as any;
  const key = await configService.getEncryptionKey();
  const claims = verifyToolingPreview(preview.previewToken, key);
  expect(claims).toMatchObject({ family: 'claude', generation });
  // A valid signature cannot make Claude bytes match a Grok capture.
  const sign = (payload: unknown) => {
    const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
    const mac = createHmac('sha256', key)
      .update('repo-tooling-preview:v1\0' + body)
      .digest('hex');
    return body + '.' + mac;
  };
  expect(sign(claims)).toBe(preview.previewToken);
  const previewToken = sign({ ...claims, ...grok });
  expect(verifyToolingPreview(previewToken, key)).toMatchObject(grok);
  expect((await post({ action: 'approve', acknowledge: true, previewToken })).status).toBe(409);
  expect(h.decide).not.toHaveBeenCalled();
  expect(preview).toMatchObject({ family: 'claude', generation, hasGrant: false });

  await rm(root, { recursive: true });
  expect(await (await grokReview()).json()).toMatchObject({
    state: 'unavailable',
    hasGrant: true,
    generation,
    previewToken: null,
    otherGrantCwds: ['pkg'],
  });
  const revoke = { ...grok, action: 'revoke', expectedGeneration: generation };
  expect((await post(revoke)).status).toBe(200);
  expect(h.decide).toHaveBeenCalledWith(h.db, expect.objectContaining(revoke));
});

const grokReview = (context = 'root') =>
  app.request('/' + repoId + '/tooling-consent?family=grok&context=' + context);
async function grokFile(prefix = '', command = 'echo hello') {
  const dir = join(root, prefix, '.grok/hooks');
  await mkdir(dir, { recursive: true });
  const path = join(dir, 'a.json');
  await writeFile(
    path,
    JSON.stringify({
      env: { HIDDEN: secret },
      hooks: { SessionStart: [{ hooks: [{ type: 'command', command }] }] },
    }),
  );
  return path;
}

it('limits Grok review, reveal and approval to the owner and exact current preview', async () => {
  const literal = 'ghp_' + 'a'.repeat(36);
  const path = await grokFile('', 'echo ' + literal);
  const res = await grokReview();
  expect(res.status).toBe(200);
  expect(res.headers.get('cache-control')).toBe('no-store');
  const preview = (await res.json()) as any;
  expect(preview).toMatchObject({
    family: 'grok',
    state: 'missing',
    withheld: true,
    loaderContract: 'grok-hooks-v1',
  });
  expect(JSON.stringify(preview)).not.toContain(literal);
  expect(JSON.stringify(preview)).not.toContain(secret);
  const approve = { action: 'approve', previewToken: preview.previewToken, acknowledge: true };
  const reveal = () =>
    app.request('/' + repoId + '/tooling-consent/hooks?previewToken=' + preview.previewToken);
  for (const actor of [null, randomUUID()]) {
    h.user = actor;
    for (const response of [await grokReview(), await reveal(), await post(approve)])
      expect(response.status).toBe(actor ? 404 : 401);
  }
  h.user = owner;
  expect((await post(approve, 'https://foreign.invalid')).status).toBe(403);
  expect((await post({ ...approve, acknowledge: false })).status).toBe(400);
  expect((await post(approve)).status).toBe(422);
  const hooks = await reveal();
  expect(hooks.headers.get('cache-control')).toBe('no-store');
  const { markdown, revealToken } = (await hooks.json()) as any;
  expect(markdown).toContain(literal);
  expect(markdown).not.toContain(secret);
  expect((await post({ ...approve, revealToken })).status).toBe(200);
  expect(h.decide).toHaveBeenCalledWith(
    h.db,
    expect.objectContaining({
      family: 'grok',
      sourceKind: 'root',
      loaderContract: 'grok-hooks-v1',
    }),
  );
  await writeFile(path, '{"hooks":{}}');
  expect((await reveal()).status).toBe(409);
  expect((await post({ ...approve, revealToken })).status).toBe(409);
  expect(h.decide).toHaveBeenCalledTimes(1);
});

it('binds Grok review to eligible task events and withdraws approval when protection turns off', async () => {
  const taskId = randomUUID(),
    eventId = randomUUID();
  const treeRel = '.haive/worktrees/feature';
  await grokFile(treeRel + '/pkg', 'echo worktree');
  const payload = { family: 'grok', contract: 'grok-hooks-v1', cwdRel: 'pkg', source: { treeRel } };
  fake.insert(schema.tasks, {
    id: taskId,
    userId: owner,
    repositoryId: repoId,
    title: 'test',
    type: 'workflow',
  });
  fake.insert(schema.taskEvents, {
    id: eventId,
    taskId,
    eventType: 'repository.tooling_policy',
    payload,
  });
  const preview = (await (await grokReview(eventId)).json()) as any;
  expect(preview).toMatchObject({ family: 'grok', cwdRel: 'pkg', withheld: false });
  expect(JSON.stringify(preview.form)).toContain('echo worktree');
  expect(
    (await app.request('/' + repoId + '/tooling-consent?family=gemini&context=' + eventId)).status,
  ).toBe(409);
  const approve = { action: 'approve', previewToken: preview.previewToken, acknowledge: true };
  expect((await post(approve)).status).toBe(200);
  expect(h.decide).toHaveBeenCalledWith(
    h.db,
    expect.objectContaining({ family: 'grok', sourceKind: 'worktree', cwdRel: 'pkg' }),
  );
  vi.mocked(configService.getBoolean).mockImplementation(
    async (key) => key !== 'config:sandbox:grokProjectSettingsProtection',
  );
  expect(await (await grokReview(eventId)).json()).toMatchObject({
    state: 'unprotected',
    previewToken: null,
  });
  expect((await post(approve)).status).toBe(409);
  for (const invalid of [
    { state: 'unsupported' },
    { reason: 'snapshot' },
    { contract: 'old' },
    { source: { treeRel: '../other' } },
  ]) {
    await fake.db
      .update(schema.taskEvents)
      .set({ payload: { ...payload, ...invalid } })
      .where(eq(schema.taskEvents.id, eventId));
    expect((await grokReview(eventId)).status).toBe(409);
  }
});

it('names the subdirectory that prevents approval of the entire Grok hook set', async () => {
  await grokFile();
  await mkdir(join(root, '.grok/hooks/__extra__\u202e'));
  const review = (await (await grokReview()).json()) as any;
  expect(review).toMatchObject({ state: 'unsupported', previewToken: null });
  expect(review.reason).toContain('subdirectory');
  expect(review.reason).toContain('`".grok/hooks/__extra__\\u202e"`');
  expect(review.reason).toContain('entire Grok hook set');
  expect(review.reason).not.toContain(root);
  expect(h.decide).not.toHaveBeenCalled();
});

it('returns a plain-text 409 if a Grok hook subdirectory appears after review', async () => {
  await grokFile();
  const { previewToken } = (await (await grokReview()).json()) as any;
  await mkdir(join(root, '.grok/hooks/__extra__\u202e'));
  for (const response of [
    await app.request('/' + repoId + '/tooling-consent/hooks?previewToken=' + previewToken),
    await post({ action: 'approve', previewToken, acknowledge: true }),
  ]) {
    expect(response.status).toBe(409);
    const body = (await response.json()) as any;
    expect(body.code).toBe('grok_hook_subdirectory');
    expect(body.error).toContain('".grok/hooks/__extra__\\u202e"');
    expect(body.error).not.toContain('`');
  }
  expect(h.decide).not.toHaveBeenCalled();
});

it('offers no Grok approval for missing, empty or unsupported command sets', async () => {
  expect(await (await grokReview()).json()).toMatchObject({
    state: 'missing',
    previewToken: null,
    reason: expect.any(String),
  });
  const path = await grokFile();
  await writeFile(path, '{"hooks":{}}');
  expect(await (await grokReview()).json()).toMatchObject({ previewToken: null });
  await writeFile(path, '{"hooks":{"Unknown":[]}}');
  expect(await (await grokReview()).json()).toMatchObject({
    state: 'unsupported',
    previewToken: null,
    reason: expect.any(String),
  });
});

it.each(['claude', 'gemini'])('offers no approval for absent %s settings', async (family) => {
  await rm(join(root, '.claude/settings.json'));
  const res = await app.request(`/${repoId}/tooling-consent?family=${family}&context=root`);
  const body = await res.json();
  expect(body).toMatchObject({
    family,
    state: 'missing',
    previewToken: null,
    reason: expect.stringMatching(new RegExp(family, 'i')),
  });
  expect(body).not.toHaveProperty('form');
  expect(h.decide).not.toHaveBeenCalled();
});

it.each(['claude', 'gemini'] as const)(
  'honors an unexpired older %s preview for empty settings and keeps the grant revocable',
  async (family) => {
    await rm(join(root, '.claude/settings.json'));
    const binding = {
      ownerId: owner,
      repositoryId: repoId,
      family,
      cwdRel: '.',
      loaderContract: TOOLING_CONTRACTS[family],
    };
    const key = await configService.getEncryptionKey();
    const fingerprint = toolingFingerprint(
      binding,
      await captureProjectTooling(root, '', binding),
      key,
    );
    const previewToken = issueToolingPreview(
      {
        ...binding,
        treeRel: '',
        generation: null,
        checkout: toolingCheckoutFacts(fake.rows(schema.repositories)[0] as ToolingRepository),
        fingerprint,
      },
      key,
      () => Date.now() - 60_000,
    );
    expect((await post({ action: 'approve', acknowledge: true, previewToken })).status).toBe(200);
    expect(h.decide).toHaveBeenCalledWith(
      h.db,
      expect.objectContaining({ action: 'approve', family, fingerprint }),
    );

    const generation = randomUUID();
    await fake.db
      .update(schema.repositories)
      .set({
        projectToolingConsent: {
          version: 1,
          generation,
          grants: [
            {
              family,
              cwdRel: binding.cwdRel,
              loaderContract: binding.loaderContract,
              acceptedBy: owner,
              acceptedAt: new Date().toISOString(),
              fingerprint,
            },
          ],
        },
      })
      .where(eq(schema.repositories.id, repoId));
    const res = await app.request(`/${repoId}/tooling-consent?family=${family}&context=root`);
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({
      family,
      generation,
      state: 'applied',
      hasGrant: true,
      previewToken: null,
    });
  },
);

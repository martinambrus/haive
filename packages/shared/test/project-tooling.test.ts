import { randomBytes, randomUUID } from 'node:crypto';
import { link, mkdir, mkdtemp, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ZodError } from 'zod';
import {
  captureProjectTooling,
  toolingDisplayJson,
  toolingInlineCode,
  toolingFingerprint,
  sameFingerprint,
  projectClaudeSettings,
  projectToolingConsentSchema,
  issueToolingPreview,
  commitToolingDecision,
  verifyToolingPreview,
  CLAUDE_LOADER_CONTRACT,
  GEMINI_LOADER_CONTRACT,
  GROK_LOADER_CONTRACT,
  GROK_MANIFEST,
  parseGrokHooks,
  toolingInputPaths,
  TOOLING_LIMITS,
  toolingPreviewForm,
  toolingReview,
  toolingHookText,
  toolingRestorableText,
  toolingPreviewWithheld,
  ToolingDecisionConflict,
} from '../src/tooling/project-tooling.js';
import { scanFences } from '../src/markdown-fences.js';
import { buildClaudeSettingsJson, buildGeminiSettingsJson } from '../src/templates/rtk-settings.js';

const key = randomBytes(32).toString('hex');
const binding = {
  ownerId: randomUUID(),
  repositoryId: randomUUID(),
  family: 'claude' as const,
  cwdRel: '.',
  loaderContract: CLAUDE_LOADER_CONTRACT,
};
const input = (s: string | null) => [
  { path: '.claude/settings.json', bytes: s === null ? null : Buffer.from(s) },
];
const mark = (s: string | null, b = binding, k = key) => toolingFingerprint(b, input(s), k);
const grant = () => ({
  ...binding,
  fingerprint: mark('{}'),
  acceptedBy: binding.ownerId,
  acceptedAt: new Date().toISOString(),
});
const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((p) => rm(p, { recursive: true, force: true })));
});
async function tree() {
  const root = await mkdtemp(join(tmpdir(), 'tooling-'));
  roots.push(root);
  await mkdir(join(root, '.claude'));
  return root;
}

describe('installation-local byte authority', () => {
  it('binds every byte, absence, key, owner, repository, family, cwd and contract', () => {
    const base = mark('{}');
    for (const source of [null, '', '{ }', '{"hooks":{}}', '{"env":{"A":"v"}}', '{"unknown":1}'])
      expect(mark(source)).not.toBe(base);
    for (const field of ['ownerId', 'repositoryId', 'cwdRel', 'loaderContract'] as const)
      expect(mark('{}', { ...binding, [field]: randomUUID() })).not.toBe(base);
    expect(toolingFingerprint({ ...binding, family: 'gemini' }, input('{}'), key)).not.toBe(base);
    expect(mark('{}', binding, randomBytes(32).toString('hex'))).not.toBe(base);
    for (const [before, after] of [
      [{ env: { A: 'one' } }, { env: { A: 'two' } }],
      [{ permissions: { allow: ['Read'] } }, { permissions: { allow: ['Write'] } }],
      [
        {
          hooks: {
            SessionStart: [{ matcher: 'first', hooks: [{ type: 'command', command: 'first' }] }],
          },
        },
        {
          hooks: {
            SessionStart: [{ matcher: 'first', hooks: [{ type: 'command', command: 'second' }] }],
          },
        },
      ],
      [{ hooks: { SessionStart: [] } }, { hooks: { SessionEnd: [] } }],
    ])
      expect(mark(JSON.stringify(before))).not.toBe(mark(JSON.stringify(after)));
    expect(sameFingerprint(base, base)).toBe(true);
    expect(sameFingerprint(base, base.slice(1))).toBe(false);
    expect(() => mark('{}', binding, '')).toThrow();
  });
  it('strictly validates version, tuple uniqueness, owner and logical cwd', () => {
    const { ownerId: _owner, repositoryId: _repo, ...g } = grant();
    const record = { version: 1, generation: randomUUID(), grants: [g] };
    expect(projectToolingConsentSchema.safeParse(record).success).toBe(true);
    for (const bad of [
      { ...record, version: 2 },
      { ...record, extra: true },
      { ...record, grants: [g, g] },
      { ...record, grants: [{ ...g, cwdRel: '../x' }] },
    ])
      expect(projectToolingConsentSchema.safeParse(bad).success).toBe(false);
    expect(
      projectToolingConsentSchema.safeParse({ ...record, grants: [{ ...g, family: 'gemini' }] })
        .success,
    ).toBe(true);
  });
  it('signs ten-minute previews bound to generation and context; tamper/expiry rejected', () => {
    const claims = { ...binding, fingerprint: mark('{}'), generation: randomUUID(), treeRel: '' };
    const token = issueToolingPreview(claims, key, () => 10_000);
    expect(verifyToolingPreview(token, key, () => 609_999)).toMatchObject(claims);
    expect(verifyToolingPreview(token, key, () => 610_000)).toBeNull();
    expect(verifyToolingPreview(token + 'x', key, () => 10_000)).toBeNull();
    expect(verifyToolingPreview(token, randomBytes(32).toString('hex'), () => 10_000)).toBeNull();
  });
});

describe('bounded frozen capture', () => {
  it('reads root/nested/worktree from the repo anchor; identical logical inputs match', async () => {
    const root = await tree();
    await writeFile(join(root, '.claude/settings.json'), '{}');
    await mkdir(join(root, '.haive/worktrees/t/.claude'), { recursive: true });
    await writeFile(join(root, '.haive/worktrees/t/.claude/settings.json'), '{}');
    const a = await captureProjectTooling(root, '', binding);
    const b = await captureProjectTooling(root, '.haive/worktrees/t', binding);
    expect(toolingFingerprint(binding, a, key)).toBe(toolingFingerprint(binding, b, key));
    expect(
      (await captureProjectTooling(root, '', { ...binding, cwdRel: 'nested' }))[0]?.bytes,
    ).toBeNull();
  });
  it('refuses links, missing roots, over-limit and concurrent in-place writes without partial capture', async () => {
    const root = await tree();
    const file = join(root, '.claude/settings.json');
    await writeFile(file, '{}');
    await expect(
      captureProjectTooling(root, '', binding, { limits: { fileBytes: 1 } }),
    ).rejects.toThrow();
    await expect(
      captureProjectTooling(root, '', binding, { limits: { totalBytes: 1 } }),
    ).rejects.toThrow();
    await expect(
      captureProjectTooling(root, '', binding, {
        afterRead: async () => {
          await writeFile(file, '[]');
        },
      }),
    ).rejects.toThrow();
    await rm(file);
    await symlink('/missing', file);
    await expect(captureProjectTooling(root, '', binding)).rejects.toThrow();
    await expect(captureProjectTooling(join(root, 'missing'), '', binding)).rejects.toThrow();
    expect(TOOLING_LIMITS.fileBytes).toBe(256 * 1024);
    expect(TOOLING_LIMITS.totalBytes).toBe(1024 * 1024);
  });
});

describe('Claude v1 projection', () => {
  it('drops final env names case-insensitively and all reserved families; never mutates policy', () => {
    const value = randomBytes(12).toString('hex');
    const env = Object.fromEntries(
      [
        'PATH',
        'HOME',
        'TMPDIR',
        'XDG_CONFIG_HOME',
        'NODE_OPTIONS',
        'LD_PRELOAD',
        'BASH_ENV',
        'ENV',
        'ANTHROPIC_BASE_URL',
        'GEMINI_X',
        'GOOGLE_X',
        'OPENAI_X',
        'FOO_API_KEY',
        'FOO_TOKEN',
        'FOO_SECRET',
        'npm_CONFIG_CACHE',
        'PIP_X',
        'GIT_X',
        'http_proxy',
        'HTTPS_PROXY',
        'NO_PROXY',
        'ALL_PROXY',
        'SSL_CERT_FILE',
        'CURL_CA_BUNDLE',
        'REQUESTS_CA_BUNDLE',
        'OTEL_X',
        'X_TELEMETRY_Y',
        'HAIVE_X',
        'CLAUDE_X',
        'CODEX_X',
        'GEMINI_CLI_X',
        'npm_config_cache',
        'App_CA',
        'EXISTING',
        'OK',
      ].map((k) => [k, value]),
    );
    const p = projectClaudeSettings(
      input(
        JSON.stringify({
          env,
          model: 'inactive',
          permissions: { allow: ['Read'], deny: ['Bash'] },
        }),
      ),
      { existing: value, APP_CA: value },
      { permissions: { deny: ['Write(.claude/settings.json)'] } },
    );
    expect(p.env).toEqual({ OK: value });
    expect(p).not.toHaveProperty('model');
    expect(p.permissions).toEqual({
      allow: ['Read'],
      deny: ['Bash', 'Write(.claude/settings.json)'],
    });
  });
  it('normalizes only the exact RTK item, retaining mixed neighbors/order and live managed RTK', () => {
    const generated = JSON.parse(buildClaudeSettingsJson());
    const mixed = {
      hooks: {
        PreToolUse: [
          {
            matcher: 'Bash',
            hooks: [
              { type: 'command', command: 'first' },
              ...generated.hooks.PreToolUse[0].hooks,
              { type: 'command', command: 'rtk hook claude', timeout: 1 },
              { type: 'command', command: 'last' },
            ],
          },
        ],
      },
    };
    const p = projectClaudeSettings(input(JSON.stringify(mixed)), {}, {});
    expect((p.hooks as any).PreToolUse[0].hooks.map((h: any) => h.command)).toEqual([
      'first',
      'rtk hook claude',
      'last',
    ]);
    expect(projectClaudeSettings(input(buildClaudeSettingsJson()), {}, {}).hooks).toBeUndefined();
    expect(projectClaudeSettings(input(buildClaudeSettingsJson()), {}, generated).hooks).toEqual(
      generated.hooks,
    );
  });
  it('rejects malformed types, unsupported hook items, depth/items; prototype keys stay inert', () => {
    for (const s of [
      '[]',
      'bad',
      '{"env":{"X":1}}',
      '{"hooks":[]}',
      '{"hooks":{"SessionStart":[{"hooks":[{"type":"unknown"}]}]}}',
      '{"permissions":{"allow":[1]}}',
    ])
      expect(() => projectClaudeSettings(input(s), {}, {})).toThrow();
    expect(() =>
      projectClaudeSettings(input('{"env":{"A":"a","B":"b"}}'), {}, {}, { entries: 1 }),
    ).toThrow();
    const p = projectClaudeSettings(
      input('{"__proto__":{"polluted":true},"env":{"__proto__":"ignored","OK":"yes"}}'),
      {},
      {},
    );
    expect(({} as any).polluted).toBeUndefined();
    expect(p.env).toEqual({ OK: 'yes' });
  });
});

it('preview fences preserve hostile hook text as code, redacts recognized credentials and never includes env values', () => {
  const secret = randomBytes(24).toString('hex');
  const commandSecret = 'sk-ant-api03-' + randomBytes(40).toString('hex');
  const text = JSON.stringify({
    hooks: {
      SessionStart: [
        {
          hooks: [
            {
              type: 'command',
              command:
                'echo ' + commandSecret + '\n```\n<img src=x>\n[click](https://example.test)',
            },
          ],
        },
      ],
    },
    env: { EXAMPLE: secret },
  });
  const form = JSON.stringify(
    toolingPreviewForm(binding, input(text), mark(text), new Date().toISOString()),
  );
  expect(form).not.toContain(secret);
  expect(form).not.toContain(commandSecret);
  const reveal = toolingHookText(input(text), true);
  expect(reveal).toContain(commandSecret);
  expect(reveal).not.toContain(secret);
  const fences = scanFences(reveal.split('\n'));
  expect(fences).toHaveLength(1);
  expect(fences[0]!.close).toBe(reveal.split('\n').length - 1);
});

it('Gemini envelope includes ordered missing, empty and shadowed candidates and the root dotenv', async () => {
  const root = await tree();
  await mkdir(join(root, 'nested/.gemini'), { recursive: true });
  await mkdir(join(root, '.gemini'));
  await writeFile(join(root, '.gemini/.env'), 'KEY=one');
  await writeFile(join(root, 'nested/.gemini/.env'), '');
  await writeFile(join(root, '.env'), 'ROOT=one');
  const b = { ...binding, family: 'gemini' as const, cwdRel: 'nested' };
  const first = await captureProjectTooling(root, '', b);
  const fp = toolingFingerprint(b, first, key);
  expect(first.map((i) => i.path)).toEqual([
    'nested/.gemini/settings.json',
    'nested/.gemini/.env',
    '.gemini/.env',
    '.env',
  ]);
  await writeFile(join(root, '.gemini/.env'), 'KEY=two');
  expect(toolingFingerprint(b, await captureProjectTooling(root, '', b), key)).not.toBe(fp);
});

it('the project-state setting mapper neither exports nor imports consent authority', async () => {
  const { settingColumnUpdate, portableSettingsOf } =
    await import('../src/project-state/settings.js');
  expect(
    settingColumnUpdate('project-tooling-consent', {
      version: 1,
      generation: randomUUID(),
      grants: [],
    }),
  ).toBeNull();
  expect(
    portableSettingsOf({
      projectToolingConsent: { version: 1, generation: randomUUID(), grants: [] },
    } as never),
  ).toEqual({});
});

it.each([
  ['claude', CLAUDE_LOADER_CONTRACT],
  ['gemini', GEMINI_LOADER_CONTRACT],
] as const)('escapes controls throughout the %s preview and reveal', (family, loaderContract) => {
  const controls = '\u202e\u200b';
  const cwdRel = 'pkg' + controls;
  const settings = JSON.stringify({
    hooks: {
      SessionStart: [
        { matcher: 'start' + controls, hooks: [{ type: 'command', command: 'echo ' + controls }] },
      ],
    },
    permissions: { allow: ['Bash(' + controls + ')'] },
    env: { ['NAME' + controls]: 'hidden' },
  });
  const inputs = toolingInputPaths(family, cwdRel).map((path, i) => ({
    path,
    bytes: i === 0 ? Buffer.from(settings) : null,
  }));
  const context = { ...binding, family, loaderContract, cwdRel };
  const form = toolingPreviewForm(context, inputs, null, 'now');
  const preview = form.infoSections!.map((s) => s.body).join('\n');
  for (const text of [preview, toolingRestorableText(inputs, true, family)]) {
    expect(text).toContain('echo \\u202e\\u200b');
    expect(text).toContain('start\\u202e\\u200b');
    if (family === 'claude') expect(text).toContain('Bash(\\u202e\\u200b)');
    expect(text).not.toMatch(/[\u202e\u200b]/);
  }
  expect(preview).toContain('pkg\\u202e\\u200b');
  if (family === 'claude') expect(preview).toContain('NAME\\u202e\\u200b');
  expect(toolingPreviewWithheld(inputs, family)).toBe(false);
  expect(inputs[0]!.bytes!.toString()).toBe(settings);
});

it('redacts each hook independently and preserves structural lines for hidden commands', () => {
  const inputs = input(
    JSON.stringify({
      hooks: {
        SessionStart: [
          {
            matcher: 'start',
            hooks: [
              { type: 'command', command: 'echo -----BEGIN PRIVATE KEY-----' },
              { type: 'command', command: 'echo second-visible' },
            ],
          },
        ],
      },
    }),
  );
  const text = toolingHookText(inputs);
  expect(text).toContain('echo second-visible');
  expect(text).toContain('commandLength');
  expect(text.match(/commandHash/g)).toHaveLength(2);
  expect(text).toContain('SessionStart');
  expect(
    JSON.stringify(toolingPreviewForm(binding, inputs, null, new Date().toISOString())),
  ).toContain('A new approval, when one is offered, needs the hidden text revealed first.');
});

it('reports a distinct grant-capacity error before writing a decision', async () => {
  const { schema } = await import('@haive/database');
  const { createFakeDb } = await import('@haive/database/testing');
  const fake = createFakeDb({ repositories: schema.repositories, auditEvents: schema.auditEvents });
  const generation = randomUUID();
  const { ownerId: _owner, repositoryId: _repo, ...g } = grant();
  fake.insert(schema.repositories, {
    id: binding.repositoryId,
    userId: binding.ownerId,
    name: 'test',
    projectToolingConsent: { version: 1, generation, grants: [g] },
  });
  await expect(
    commitToolingDecision(
      fake.db as never,
      {
        action: 'approve',
        ...binding,
        cwdRel: 'other',
        expectedGeneration: generation,
        fingerprint: mark('{}'),
      },
      { maxGrants: 1 },
    ),
  ).rejects.toMatchObject({ name: 'ToolingGrantLimitError', maxGrants: 1 });
  expect(fake.rows(schema.auditEvents)).toHaveLength(0);
  expect(fake.rows(schema.repositories)[0]!.projectToolingConsent).toMatchObject({ generation });
});

it('redacts permission entries independently without hiding later allow, ask or deny entries', () => {
  const hidden = 'Bash(echo -----BEGIN PRIVATE KEY-----)';
  const inputs = input(
    JSON.stringify({
      permissions: {
        allow: [hidden, 'Bash(*)'],
        ask: ['Write(*)'],
        deny: ['Read(.env)', 'Edit(.env)'],
      },
    }),
  );
  const form = toolingPreviewForm(binding, inputs, null, new Date().toISOString());
  const text = form.infoSections!.find((s) => s.title === 'Permissions')!.body!;
  expect(text).toContain('Bash(*)');
  expect(text).toContain('Write(*)');
  expect(text).toContain('Read(.env)');
  expect(text).toContain('Edit(.env)');
  expect(text).not.toContain(hidden);
  expect(text.match(/entryHash/g)).toHaveLength(5);
  expect(text).toContain('entryLength');
});

describe('mixed v1 grants', () => {
  it('limits Claude inputs to the logical cwd settings file', () => {
    expect(toolingInputPaths('claude', 'apps/api')).toEqual(['apps/api/.claude/settings.json']);
  });

  it.each([
    [
      'claude',
      CLAUDE_LOADER_CONTRACT,
      'a9ed80ece98c90f8e1b73e58db3376f63e20c66df9c43d2109649fcc206fe12a',
    ],
    [
      'gemini',
      GEMINI_LOADER_CONTRACT,
      '9e1b296ba66c24bdd29bd77563d790c144606e1d271ba2986f18e9f7b462a364',
    ],
  ] as const)(
    'keeps the %s fingerprint and contract stable',
    async (family, loaderContract, expected) => {
      const root = await tree();
      const dir = join(root, 'pkg', '.' + family);
      await mkdir(dir, { recursive: true });
      await writeFile(join(dir, 'settings.json'), '{}');
      const context = {
        ownerId: 'owner',
        repositoryId: 'repo',
        family,
        cwdRel: 'pkg',
        loaderContract,
      };
      const inputs = await captureProjectTooling(root, '', context);
      expect(toolingFingerprint(context, inputs, 'fixture')).toBe(expected);
    },
  );

  it('signs Grok previews only for the Grok contract and audits generation-fenced decisions', async () => {
    const { schema } = await import('@haive/database');
    const { createFakeDb } = await import('@haive/database/testing');
    const fake = createFakeDb(
      { repositories: schema.repositories, auditEvents: schema.auditEvents },
      { rowLocks: true },
    );
    fake.insert(schema.repositories, {
      id: binding.repositoryId,
      userId: binding.ownerId,
      name: 'review',
    });
    const fingerprint = toolingFingerprint(grokBinding, [file('a.json', hooksJson())], key);
    const claims = { ...grokBinding, treeRel: '.haive/worktrees/t', generation: null, fingerprint };
    const token = issueToolingPreview(claims, key, () => 10);
    expect(verifyToolingPreview(token, key, () => 11)).toMatchObject(claims);
    expect(verifyToolingPreview(token, key, () => 600010)).toBeNull();
    expect(() =>
      issueToolingPreview({ ...claims, loaderContract: CLAUDE_LOADER_CONTRACT }, key),
    ).toThrow();
    const decision = {
      ...grokBinding,
      action: 'approve' as const,
      fingerprint,
      expectedGeneration: null,
    };
    const first = await commitToolingDecision(fake.db as never, decision);
    await expect(commitToolingDecision(fake.db as never, decision)).rejects.toThrow(
      ToolingDecisionConflict,
    );
    const second = await commitToolingDecision(fake.db as never, {
      ...decision,
      expectedGeneration: first.generation,
      fingerprint: 'b'.repeat(64),
    });
    expect(fake.rows(schema.repositories)[0]!.projectToolingConsent).toMatchObject({
      grants: [{ family: 'grok', fingerprint: 'b'.repeat(64) }],
    });
    await commitToolingDecision(fake.db as never, {
      ...grokBinding,
      action: 'revoke',
      expectedGeneration: second.generation,
    });
    expect(fake.rows(schema.repositories)[0]!.projectToolingConsent).toMatchObject({ grants: [] });
    expect(fake.rows(schema.auditEvents).map((e) => e.action)).toEqual([
      'repository.tooling.approve',
      'repository.tooling.approve',
      'repository.tooling.revoke',
    ]);
    expect(fake.rows(schema.auditEvents)[0]!.metadata).toMatchObject({ cwdRel: decision.cwdRel });
  });

  it('rejects a mismatched Grok approval before opening a transaction', async () => {
    const transaction = vi.fn();
    await expect(
      commitToolingDecision({ transaction } as never, {
        ...grokBinding,
        action: 'approve',
        loaderContract: GEMINI_LOADER_CONTRACT,
        expectedGeneration: null,
        fingerprint: mark('{}'),
      }),
    ).rejects.toThrow(ZodError);
    expect(transaction).not.toHaveBeenCalled();
  });

  it('audits the directory and original owner when revoking a former owner’s grant', async () => {
    const { schema } = await import('@haive/database');
    const { createFakeDb } = await import('@haive/database/testing');
    const fake = createFakeDb({
      repositories: schema.repositories,
      auditEvents: schema.auditEvents,
    });
    const { ownerId, repositoryId, ...stored } = grant();
    const generation = randomUUID();
    const removed = { ...stored, cwdRel: 'apps/api', acceptedBy: randomUUID() };
    fake.insert(schema.repositories, {
      id: repositoryId,
      userId: ownerId,
      name: 'review',
      projectToolingConsent: { version: 1, generation, grants: [stored, removed] },
    });
    await commitToolingDecision(fake.db as never, {
      ...binding,
      cwdRel: removed.cwdRel,
      action: 'revoke',
      expectedGeneration: generation,
    });
    expect(fake.rows(schema.auditEvents)[0]).toMatchObject({
      actorUserId: ownerId,
      metadata: { cwdRel: removed.cwdRel, oldAcceptedBy: removed.acceptedBy },
    });
  });

  it('keeps Grok grants on a Claude revoke and rejects duplicate or malformed siblings', async () => {
    const { schema } = await import('@haive/database');
    const { createFakeDb } = await import('@haive/database/testing');
    const fake = createFakeDb(
      { repositories: schema.repositories, auditEvents: schema.auditEvents },
      { rowLocks: true },
    );
    const { ownerId, repositoryId, ...claude } = grant();
    const gemini = { ...claude, family: 'gemini', loaderContract: GEMINI_LOADER_CONTRACT };
    const grok = { ...claude, family: 'grok', loaderContract: 'grok-hooks-v1' };
    const record = { version: 1, generation: randomUUID(), grants: [claude, gemini, grok] };
    expect(projectToolingConsentSchema.parse(record)).toEqual(record);
    for (const bad of [grok, { ...grok, family: 'other' }, { ...grok, cwdRel: 'x', extra: true }])
      expect(
        projectToolingConsentSchema.safeParse({ ...record, grants: [...record.grants, bad] })
          .success,
      ).toBe(false);
    fake.insert(schema.repositories, {
      id: repositoryId,
      userId: ownerId,
      name: 'test',
      projectToolingConsent: record,
    });
    const { generation } = await commitToolingDecision(fake.db as never, {
      ...binding,
      action: 'revoke',
      expectedGeneration: record.generation,
    });
    expect(fake.rows(schema.repositories)[0]!.projectToolingConsent).toEqual({
      version: 1,
      generation,
      grants: [gemini, grok],
    });
  });
});

const grokBinding = { ...binding, family: 'grok' as const, loaderContract: 'grok-hooks-v1' };
const grokDir = '.grok/hooks';
const file = (name: string, text: string) => ({
  path: join(grokDir, name),
  bytes: Buffer.from(text),
});
const command = { type: 'command', command: 'echo first', timeout: 3 };
const group = { matcher: 'bash', hooks: [command, { type: 'command', command: 'echo second' }] };
const hooksJson = (value: unknown = group, event = 'SessionStart') =>
  JSON.stringify({ hooks: { [event]: [value] } });
describe('Grok hook capture', () => {
  it('binds directory presence, names in byte order and exact bytes only at the logical cwd', async () => {
    expect(GROK_LOADER_CONTRACT).toBe('grok-hooks-v1');
    const root = await tree();
    const b = { ...grokBinding, cwdRel: 'app' };
    const capture = (prefix = '') => captureProjectTooling(root, prefix, b);
    const fp = async () => toolingFingerprint(b, await capture(), key);
    await mkdir(join(root, 'app'));
    const absent = await fp();
    const dir = join(root, 'app', grokDir);
    await mkdir(dir, { recursive: true });
    const empty = await fp();
    expect(empty).not.toBe(absent);
    await writeFile(join(dir, 'ignored.txt'), 'other');
    expect(await fp()).toBe(empty);
    const names = ['\uE000.json', '\u{10000}.json'];
    const wt = '.haive/worktrees/t';
    for (const prefix of ['', wt]) {
      const target = join(root, prefix, 'app', grokDir);
      await mkdir(target, { recursive: true });
      for (const name of [...names].reverse()) await writeFile(join(target, name), hooksJson());
    }
    const inputs = await capture();
    expect(GROK_MANIFEST).toBe('@grok-hooks/manifest-v1');
    expect(inputs[0]?.path).toBe(GROK_MANIFEST);
    expect(inputs.slice(1).map((i) => i.path)).toEqual(names.map((n) => join('app', grokDir, n)));
    expect(parseGrokHooks(inputs).map((f) => f.path)).toEqual(inputs.slice(1).map((i) => i.path));
    const full = await fp();
    expect(full).not.toBe(empty);
    expect(toolingFingerprint(b, await capture(wt), key)).toBe(full);
    for (const field of ['ownerId', 'repositoryId', 'cwdRel', 'loaderContract'])
      expect(toolingFingerprint({ ...b, [field]: randomUUID() }, inputs, key)).not.toBe(full);
    expect(toolingFingerprint(b, inputs, 'different')).not.toBe(full);
    for (const path of [
      '.grok/config.toml',
      '.grok/lsp.json',
      '.grok/plugins/plugin.json',
      '.mcp.json',
      '.cursor/mcp.json',
      '.cursor/hooks.json',
      '.codex/hooks.json',
      '.claude/settings.json',
      '.claude/settings.local.json',
    ]) {
      await mkdir(join(root, 'app', path, '..'), { recursive: true });
      await writeFile(join(root, 'app', path), 'inactive');
    }
    await mkdir(join(root, grokDir), { recursive: true });
    await writeFile(join(root, grokDir, 'parent.json'), '{}');
    expect(await fp()).toBe(full);
    const original = join(dir, names[0]!);
    await writeFile(original, hooksJson() + ' ');
    expect(await fp()).not.toBe(full);
    await writeFile(original, hooksJson());
    await rename(original, join(dir, 'other.json'));
    expect(await fp()).not.toBe(full);
    await rm(join(dir, 'other.json'));
    expect(await fp()).not.toBe(full);
    await expect(capture('missing')).rejects.toThrow();
  });

  it('refuses incomplete listings, unsafe names, non-files and byte or count overflow', async () => {
    expect(TOOLING_LIMITS).toMatchObject({
      cwdDepth: 32,
      depth: 64,
      entries: 512,
      hooks: 256,
      fileBytes: 262144,
      totalBytes: 1048576,
    });
    const root = await tree();
    const dir = join(root, grokDir);
    await mkdir(dir, { recursive: true });
    const read = (limits = {}) => captureProjectTooling(root, '', grokBinding, { limits });
    await writeFile(join(dir, 'a.json'), '{}');
    await writeFile(join(dir, 'b.json'), '{}');
    await writeFile(join(dir, 'notes'), '');
    for (const limit of [{ fileBytes: 1 }, { totalBytes: 3 }, { entries: 2 }, { hooks: 1 }])
      await expect(read(limit)).rejects.toMatchObject({ reason: 'bounds' });
    await expect(read({ fileBytes: 2, totalBytes: 4, entries: 3, hooks: 2 })).resolves.toHaveLength(
      3,
    );
    const bad = join(dir, 'a,b.json');
    await writeFile(bad, '{}');
    await expect(read()).rejects.toThrow();
    await rm(bad);
    const leaf = join(dir, 'extra.json');
    await symlink('a.json', leaf);
    await expect(read()).rejects.toThrow();
    await rm(leaf);
    await mkdir(leaf);
    await expect(read()).rejects.toThrow();
    await rename(dir, dir + '-old');
    await symlink(dir + '-old', dir);
    await expect(read()).rejects.toThrow();
  });

  it.each(['add', 'swap', 'edit'] as const)(
    'refuses a concurrent %s even with the read inode intact',
    async (change) => {
      const root = await tree();
      const dir = join(root, grokDir);
      await mkdir(dir, { recursive: true });
      const a = join(dir, 'a.json');
      await writeFile(a, '{}');
      await writeFile(join(dir, 'b.json'), '{}');
      if (change === 'swap') {
        await mkdir(dir + '-new');
        for (const name of ['a.json', 'b.json'])
          await link(join(dir, name), join(dir + '-new', name));
      }
      await expect(
        captureProjectTooling(root, '', grokBinding, {
          afterRead: async (path) => {
            if (!path.endsWith('b.json')) return;
            if (change === 'add') await writeFile(join(dir, 'c.json'), '{}');
            if (change === 'edit') await writeFile(a, '{ }');
            if (change === 'swap') {
              await rename(dir, dir + '-old');
              await rename(dir + '-new', dir);
            }
          },
        }),
      ).rejects.toMatchObject({ reason: 'changed' });
    },
  );
});

describe('tooling display JSON', () => {
  it('preserves pretty JSON line breaks and round-trips controls inside strings', () => {
    const value = { a: ['b'] };
    expect(toolingDisplayJson(value)).toBe(JSON.stringify(value, null, 2));
    const nested = { 'a\t': ['b\n\u0000\u001f\u202e\u{e0061}', value] };
    expect(JSON.parse(toolingDisplayJson(nested))).toEqual(nested);
  });

  it.each([
    ['Hangul fillers', '\u115f\u1160', '\\u115f\\u1160'],
    ['Khmer vowels', '\u17b4\u17b5', '\\u17b4\\u17b5'],
    ['Mongolian selectors', '\u180b\u180c\u180d\u180f', '\\u180b\\u180c\\u180d\\u180f'],
    ['reserved specials', '\ufff0\ufff8', '\\ufff0\\ufff8'],
    ['shorthand controls', '\u{1bca0}\u{1bca3}', '\\ud82f\\udca0\\ud82f\\udca3'],
    ['musical controls', '\u{1d173}\u{1d17a}', '\\ud834\\udd73\\ud834\\udd7a'],
    [
      'reserved plane 14 characters',
      '\u{e0080}\u{e00ff}\u{e01f0}\u{e0fff}',
      '\\udb40\\udc80\\udb40\\udcff\\udb40\\uddf0\\udb43\\udfff',
    ],
    ['grapheme joiner and fillers', '\u034f\u3164\uffa0', '\\u034f\\u3164\\uffa0'],
    [
      'variation selectors',
      '\ufe00\ufe0f\u{e0100}\u{e01ef}',
      '\\ufe00\\ufe0f\\udb40\\udd00\\udb40\\uddef',
    ],
    ['soft hyphen', '\u00ad', '\\u00ad'],
    ['Mongolian vowel separator', '\u180e', '\\u180e'],
    [
      'zero-width and directional marks',
      '\u200b\u200c\u200d\u200e\u200f',
      '\\u200b\\u200c\\u200d\\u200e\\u200f',
    ],
    [
      'invisible operators',
      '\u2060\u2061\u2062\u2063\u2064',
      '\\u2060\\u2061\\u2062\\u2063\\u2064',
    ],
    ['directional controls', '\u061c\u202e\u2066\u2069', '\\u061c\\u202e\\u2066\\u2069'],
    ['byte order mark', '\ufeff', '\\ufeff'],
    ['tags', '\u{e0000}\u{e0061}\u{e007f}', '\\udb40\\udc00\\udb40\\udc61\\udb40\\udc7f'],
  ])('escapes %s without changing the JSON value', (_, controls, escaped) => {
    const command = 'echo 🐝' + controls;
    const displayed = toolingDisplayJson(command);
    expect(displayed).toBe('"echo 🐝' + escaped + '"');
    expect(JSON.parse(displayed)).toBe(command);
  });
});

describe('Grok command projection', () => {
  it('shows ordered Grok sources and commands in literal fences and reveals only hook text', () => {
    const hidden = 'ghp_' + 'X'.repeat(36);
    const inputs = [
      { path: GROK_MANIFEST, bytes: Buffer.from('[]') },
      file(
        'a.json',
        hooksJson({ ...group, hooks: [{ ...command, command: 'echo ' + hidden }, command] }),
      ),
      file(
        'b.json',
        JSON.stringify({
          env: { PRIVATE: 'never-reveal' },
          hooks: {
            Stop: [{ matcher: '````\u202e', hooks: [{ ...command, command: 'echo last' }] }],
          },
        }),
      ),
    ];
    const form = toolingPreviewForm(grokBinding, inputs, null, 'now');
    expect(form.fields).toContainEqual(
      expect.objectContaining({ id: 'acknowledge', required: true, default: false }),
    );
    expect(toolingPreviewWithheld(inputs, 'grok')).toBe(true);
    const text = form.infoSections!.find((section) => section.title.startsWith('Hooks'))!.body!;
    const fences = scanFences(text.split('\n'));
    expect(fences).toHaveLength(1);
    expect(fences[0]!.close).not.toBeNull();
    expect(text).toContain(
      'A new approval, when one is offered, needs the hidden text revealed first.',
    );
    expect(form.description).toContain('Approval covers only');
    expect(text).toContain('.grok/hooks/a.json');
    expect(text).toContain('.grok/hooks/b.json');
    expect(text).toContain('SessionStart');
    expect(text).toContain('bash');
    expect(text).toContain('Stop');
    expect(text.match(/commandLength/g)).toHaveLength(3);
    expect(text).toContain('echo first');
    expect(text.indexOf('echo first')).toBeLessThan(text.indexOf('echo last'));
    expect(text).not.toContain('\u202e');
    expect(text).toContain('\\u202e');
    expect(fences[0]!.lang).toBe('text');
    expect(JSON.stringify(form)).not.toContain(hidden);
    expect(JSON.stringify(form)).not.toContain(GROK_MANIFEST);
    const reveal = toolingRestorableText(inputs, true, 'grok');
    expect(reveal).toContain(hidden);
    expect(reveal).not.toContain('Permissions');
    expect(scanFences(reveal.split('\n'))[0]!.lang).toBe('text');
    expect(JSON.stringify(form) + reveal).not.toContain('never-reveal');
  });

  it('keeps measured event, group, item and file order with optional fields', () => {
    const events = [
      'SessionStart',
      'SessionEnd',
      'UserPromptSubmit',
      'PreToolUse',
      'PostToolUse',
      'PostToolUseFailure',
      'Stop',
      'SubagentStop',
      'Notification',
      'PreCompact',
    ];
    const hooks = Object.fromEntries(events.map((event) => [event, [group, { hooks: [command] }]]));
    const inputs = [file('a.json', JSON.stringify({ hooks })), file('b.json', hooksJson())];
    expect(parseGrokHooks(inputs)).toEqual([
      { path: inputs[0]!.path, hooks },
      { path: inputs[1]!.path, hooks: { SessionStart: [group] } },
    ]);
    expect(parseGrokHooks([file('empty.json', '{"hooks":{}}')])).toEqual([]);
  });
  const first = file('a.json', hooksJson());
  it.each([
    ['event', hooksJson(group, 'Unknown')],
    ['prompt', hooksJson({ hooks: [command, { type: 'prompt', prompt: 'private' }] })],
    ['extra group key', hooksJson({ ...group, extra: true })],
    ['extra hook key', hooksJson({ hooks: [{ ...command, env: {} }] })],
    ['matcher', hooksJson({ ...group, matcher: 1 })],
    ['command', hooksJson({ hooks: [{ ...command, command: '' }] })],
    ...[0, -1, 1.2, '1', Number.MAX_SAFE_INTEGER + 1].map((timeout) => [
      'timeout',
      hooksJson({ hooks: [{ ...command, timeout }] }),
    ]),
    ['duplicate top key', '{"hooks":{},"ho\\u006fks":{}}'],
    ['duplicate nested key', hooksJson().replace('"timeout":', '"timeout":4,"timeout":')],
    ['syntax', '{'],
  ])('refuses the whole set for %s', (_label, text) => {
    expect(() => parseGrokHooks([first, file('b.json', text)])).toThrow(
      expect.objectContaining({ reason: 'malformed' }),
    );
  });
  it('refuses invalid UTF-8 and bounds the pure parser across files', () => {
    expect(() => parseGrokHooks([{ ...first, bytes: Buffer.from([255]) }])).toThrow(
      expect.objectContaining({ reason: 'malformed' }),
    );
    const inputs = [first, file('b.json', hooksJson())];
    for (const limits of [
      { hooks: 5 },
      { depth: 3 },
      { fileBytes: first.bytes.length - 1 },
      { totalBytes: first.bytes.length * 2 - 1 },
    ])
      expect(() => parseGrokHooks(inputs, limits)).toThrow(
        expect.objectContaining({ reason: 'bounds' }),
      );
    expect(parseGrokHooks(inputs, { hooks: 6 })).toHaveLength(2);
  });
});

describe('toolingInlineCode', () => {
  it('sizes the span past any backtick run and pads an edge backtick', () => {
    expect(toolingInlineCode('"__pkg__"')).toBe('`"__pkg__"`');
    expect(toolingInlineCode('a``b')).toBe('```a``b```');
    expect(toolingInlineCode('`x')).toBe('`` `x ``');
  });
});

describe('approval offers', () => {
  it('counts only Claude hooks, nonempty permissions and usable environment names', () => {
    const review = (json: string | null) => toolingReview(binding, input(json), null, 'now');
    for (const json of [
      null,
      '{}',
      buildClaudeSettingsJson(),
      '{"permissions":{"ask":[]},"env":{"PATH":"reserved"}}',
    ]) {
      expect(review(json).empty).toBe(true);
    }
    for (const json of ['{"permissions":{"ask":["Read"]}}', '{"env":{"CUSTOM":"value"}}']) {
      const offer = review(json);
      expect(offer.empty).toBe(false);
      expect(offer.form.fields[0]!.label).not.toContain('these repository hooks');
    }
  });

  it('counts Gemini hooks and the selected endpoint, ignoring shadowed values and generated hooks', () => {
    const gemini = {
      ...binding,
      family: 'gemini' as const,
      loaderContract: GEMINI_LOADER_CONTRACT,
    };
    const review = (settings: string | null, env: string | null) =>
      toolingReview(
        gemini,
        [
          {
            path: '.gemini/settings.json',
            bytes: settings === null ? null : Buffer.from(settings),
          },
          { path: '.gemini/.env', bytes: env === null ? null : Buffer.from(env) },
          { path: '.env', bytes: Buffer.from('GOOGLE_GEMINI_BASE_URL=https://example.test') },
        ],
        null,
        'now',
      );
    const hooksOnly = review(
      '{"hooks":{"SessionStart":[{"hooks":[{"type":"command","command":"echo test"}]}]}}',
      '',
    );
    expect(hooksOnly.empty).toBe(false);
    expect(hooksOnly.form.description).toBe(
      'Gemini. Approval applies only to this working directory, including the same directory in task worktrees with identical configuration files.',
    );
    expect(hooksOnly.form.fields[0]!.label).not.toContain('active Gemini credential');
    expect(review(null, 'OTHER=1').empty).toBe(true);
    expect(review(buildGeminiSettingsJson(), '').empty).toBe(true);
    const endpoint = review(null, null);
    expect(endpoint.empty).toBe(false);
    expect(endpoint.form.description).toContain(
      'Gemini. The restored endpoint receives the active Gemini credential. ',
    );
    expect(endpoint.form.fields[0]!.label).toContain('active Gemini credential');
    expect(endpoint.form.fields[0]!.label).not.toContain('these Gemini repository hooks');
    expect(
      review(
        '{"hooks":{"SessionStart":[{"hooks":[{"type":"command","command":"echo test"}]}]}}',
        '',
      ).empty,
    ).toBe(false);
  });
});

it('describes the working directory shared by identical task worktrees', () => {
  const { description } = toolingPreviewForm(
    binding,
    input('{"permissions":{"allow":["Read"]}}'),
    null,
    'now',
  );
  expect(description).toContain('working directory');
  expect(description).toContain('task worktrees');
  expect(description).not.toContain('logical cwd');
});

it('leaves revoke guidance to the review that knows whether a grant exists', () => {
  const form = toolingPreviewForm(binding, input('{"env":{"A":"v"}}'), null, 'now');
  expect(JSON.stringify(form.infoSections)).not.toContain('Revoke affects');
});

it('does not suggest revealing already visible entries', () => {
  const form = toolingPreviewForm(
    binding,
    input('{"permissions":{"allow":["Read"]}}'),
    null,
    'now',
  );
  expect(JSON.stringify(form.infoSections)).not.toContain('Reveal hooks');
});

it('uses task run consistently for env names that stay inactive', () => {
  const form = toolingPreviewForm(binding, input('{"env":{"CUSTOM":"v"}}'), null, 'now');
  const inactive = form.infoSections?.find((section) => section.title === 'What stays inactive');
  expect(inactive?.body).toContain('already set by the task run');
});

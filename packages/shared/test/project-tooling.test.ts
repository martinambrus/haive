import { randomBytes, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  captureProjectTooling,
  toolingFingerprint,
  sameFingerprint,
  projectClaudeSettings,
  projectToolingConsentSchema,
  issueToolingPreview,
  verifyToolingPreview,
  CLAUDE_LOADER_CONTRACT,
  TOOLING_LIMITS,
  toolingPreviewForm,
  toolingHookText,
} from '../src/tooling/project-tooling.js';
import { scanFences } from '../src/markdown-fences.js';
import { buildClaudeSettingsJson } from '../src/templates/rtk-settings.js';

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
  ).toContain('Approve is disabled until you reveal');
});

it('reports a distinct grant-capacity error before writing a decision', async () => {
  const { schema } = await import('@haive/database');
  const { createFakeDb } = await import('@haive/database/testing');
  const { commitToolingDecision } = await import('../src/tooling/project-tooling.js');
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

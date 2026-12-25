import { randomBytes, randomUUID } from 'node:crypto';
import { expect, it } from 'vitest';
import * as core from '../src/tooling/project-tooling.js';
import { buildGeminiSettingsJson } from '../src/templates/rtk-settings.js';
const binding = {
  ownerId: randomUUID(),
  repositoryId: randomUUID(),
  family: 'gemini' as const,
  cwdRel: 'apps/api',
  loaderContract: core.GEMINI_LOADER_CONTRACT,
};
const inputs = (settings = '{}', envs: Array<string | null> = [null, null, null, null]) =>
  core.toolingInputPaths('gemini', binding.cwdRel).map((path, i) => ({
    path,
    bytes:
      i === 0 ? Buffer.from(settings) : envs[i - 1] === null ? null : Buffer.from(envs[i - 1]!),
  }));
const project = (source: ReturnType<typeof inputs>, env = {}) =>
  core.projectGeminiSettings(source, env);
it('binds settings, every dotenv byte, absence, candidate position and root fallback', () => {
  const key = randomBytes(32).toString('hex');
  const source = inputs('{}', ['A=1', null, 'A=shadowed', 'A=root']);
  const mark = (s: typeof source) => core.toolingFingerprint(binding, s, key);
  for (let i = 0; i < source.length; i++) {
    const changed = source.map((v, j) =>
      i === j ? { ...v, bytes: Buffer.from((v.bytes?.toString() ?? '') + ' ') } : v,
    );
    expect(mark(changed)).not.toBe(mark(source));
    expect(
      mark(source.map((v, j) => (i === j ? { ...v, path: v.path + '/different' } : v))),
    ).not.toBe(mark(source));
  }
  expect(mark([...source].reverse())).not.toBe(mark(source));
});
it('projects only hooks and the endpoint, preserving Gemini command fields and exact RTK neighbors', () => {
  const managed = JSON.parse(buildGeminiSettingsJson()).hooks.BeforeTool[0];
  const hook = {
    type: 'command',
    command: 'echo custom',
    name: 'custom',
    description: 'description',
    timeout: 50,
  };
  const source = inputs(
    JSON.stringify({
      hooks: {
        BeforeTool: [{ ...managed, hooks: [...managed.hooks, hook] }],
        SessionStart: [{ sequential: true, hooks: [hook] }],
      },
      env: { EXAMPLE: 'inert' },
      permissions: { allow: ['all'] },
      mcpServers: { inactive: {} },
      model: 'inactive',
    }),
    ['GOOGLE_GEMINI_BASE_URL=http://localhost:9000/private\nOTHER=inert', null, null, null],
  );
  expect(project(source)).toEqual({
    hooks: {
      BeforeTool: [{ matcher: 'run_shell_command', hooks: [hook] }],
      SessionStart: [{ sequential: true, hooks: [hook] }],
    },
    env: { GOOGLE_GEMINI_BASE_URL: 'http://localhost:9000/private' },
  });
  expect(project(inputs(buildGeminiSettingsJson()))).toEqual({});
  const augmented = { ...managed, sequential: false };
  expect(project(inputs(JSON.stringify({ hooks: { BeforeTool: [augmented] } }))).hooks).toEqual({
    BeforeTool: [augmented],
  });
});
it.each([
  ['GOOGLE_GEMINI_BASE_URL="http://localhost:1/a#b" # comment', 'http://localhost:1/a#b'],
  ["GOOGLE_GEMINI_BASE_URL='literal $HOME $(touch marker)'", 'literal $HOME $(touch marker)'],
  ['GOOGLE_GEMINI_BASE_URL="line1\\nline2"', 'line1\nline2'],
  ['GOOGLE_GEMINI_BASE_URL="first\nsecond"', 'first\nsecond'],
  ['GOOGLE_GEMINI_BASE_URL=first\nGOOGLE_GEMINI_BASE_URL=second', 'second'],
  ['GOOGLE_GEMINI_BASE_URL=${OTHER}\nOTHER=expanded', '${OTHER}'],
])(
  'uses pinned dotenv quoting/multiline/duplicate semantics without expansion: %s',
  (dotenv, expected) => {
    expect(project(inputs('{}', [dotenv, null, null, null])).env).toEqual({
      GOOGLE_GEMINI_BASE_URL: expected,
    });
  },
);
it('nearest present, even empty, wins; root fallback only when no candidate is present', () => {
  const line = 'GOOGLE_GEMINI_BASE_URL=http://localhost:1';
  expect(project(inputs('{}', ['', line, null, line]))).toEqual({});
  expect(project(inputs('{}', [null, 'OTHER=inert', line, line]))).toEqual({});
  expect(project(inputs('{}', [null, null, null, line])).env).toEqual({
    GOOGLE_GEMINI_BASE_URL: 'http://localhost:1',
  });
  expect(project(inputs('{}', [null, line, null, 'GOOGLE_GEMINI_BASE_URL=wrong'])).env).toEqual({
    GOOGLE_GEMINI_BASE_URL: 'http://localhost:1',
  });
});
it('drops the endpoint when final launch env sets its name in any case; all other keys stay inert', () => {
  const source = inputs('{}', [
    'GOOGLE_GEMINI_BASE_URL=http://localhost:1\nHOME=inert\nEXAMPLE=inert\nGEMINI_API_KEY=inert',
    null,
    null,
    null,
  ]);
  expect(project(source, { google_gemini_base_url: 'trusted' })).toEqual({});
});
it('previews sources and endpoint origin only; reveals hooks but never dotenv values', () => {
  const hidden = randomBytes(12).toString('hex');
  const source = inputs(
    JSON.stringify({
      hooks: {
        SessionStart: [
          {
            hooks: [
              { type: 'command', command: 'echo -----BEGIN PRIVATE KEY-----' },
              { type: 'command', command: 'echo visible' },
            ],
          },
        ],
      },
    }),
    [
      null,
      `GOOGLE_GEMINI_BASE_URL=https://user:${hidden}@localhost:8443/${hidden}?${hidden}#${hidden}\nOTHER=${hidden}`,
      'OTHER=shadowed',
      null,
    ],
  );
  const form = JSON.stringify(
    core.toolingPreviewForm(binding, source, null, new Date().toISOString()),
  );
  expect(form).toContain('https://localhost:8443');
  expect(form).not.toContain(hidden);
  expect(form).not.toContain('user:');
  for (const word of ['absent', 'selected', 'shadowed', 'active Gemini credential', 'echo visible'])
    expect(form).toContain(word);
  expect(core.toolingPreviewWithheld(source, 'gemini')).toBe(true);
  const revealed = core.toolingRestorableText(source, true, 'gemini');
  expect(revealed).toContain('PRIVATE KEY');
  expect(revealed).not.toContain(hidden);
  expect(
    JSON.stringify(
      core.toolingPreviewForm(
        binding,
        inputs('{}', ['GOOGLE_GEMINI_BASE_URL=invalid', null, null, null]),
        null,
        'now',
      ),
    ),
  ).toContain('value hidden');
});
it('names the endpoint a shadowed dotenv sets, without listing its values or other keys', () => {
  const hidden = randomBytes(12).toString('hex');
  const source = inputs('{}', [
    'OTHER=inactive',
    `GOOGLE_GEMINI_BASE_URL=https://${hidden}.invalid\nSHADOWED_ONLY=1`,
    'UNRELATED=1',
    `GOOGLE_GEMINI_BASE_URL=${hidden}`,
  ]);
  const form = core.toolingPreviewForm(binding, source, null, 'now');
  const names = form.infoSections!.find((s) => s.title === 'Environment key names only')!.body;
  expect(names).toContain('GOOGLE_GEMINI_BASE_URL (apps/.gemini/.env): shadowed');
  expect(names).toContain('GOOGLE_GEMINI_BASE_URL (.env): shadowed');
  expect(names).not.toContain('SHADOWED_ONLY');
  expect(names).not.toContain('(.gemini/.env)');
  expect(JSON.stringify(form)).not.toContain(hidden);
});
it('rejects unsupported hooks and malformed bytes or injected small bounds without partial projection', () => {
  for (const settings of [
    '[]',
    '{',
    '{"hooks":{"SessionStart":[{"hooks":[{"type":"prompt","prompt":"x"}]}]}}',
  ])
    expect(() => project(inputs(settings))).toThrow();
  const source = inputs();
  source.at(-1)!.bytes = Buffer.concat([
    Buffer.from('GOOGLE_GEMINI_BASE_URL='),
    Buffer.from([0xff]),
  ]);
  expect(() => project(source)).toThrow();
  expect(() =>
    core.projectGeminiSettings(
      inputs('{}', ['GOOGLE_GEMINI_BASE_URL=x\nB=2', null, null, null]),
      {},
      { entries: 1 },
    ),
  ).toThrow();
});

it('bounds hook groups and nesting with small injected limits, including unsupported fields', () => {
  const hook = { type: 'command', command: 'echo marker' };
  const source = inputs(JSON.stringify({ hooks: { BeforeAgent: [{ hooks: [hook] }] } }));
  expect(() => core.projectGeminiSettings(source, {}, { hooks: 1 })).toThrow();
  expect(() => core.projectGeminiSettings(source, {}, { depth: 1 })).toThrow();
  for (const hooks of [
    { UnknownEvent: [] },
    { SessionStart: [{ hooks: [{ ...hook, unknown: true }] }] },
    [],
  ])
    expect(() => project(inputs(JSON.stringify({ hooks })))).toThrow();
});
it('does not disclose hook environment values in preview or explicit reveal', () => {
  const secret = randomBytes(16).toString('hex');
  const source = inputs(
    JSON.stringify({
      hooks: {
        SessionStart: [
          { hooks: [{ type: 'command', command: 'echo marker', env: { EXAMPLE: secret } }] },
        ],
      },
    }),
  );
  expect(project(source).hooks!.SessionStart![0]!.hooks[0]!.env).toEqual({ EXAMPLE: secret });
  for (const reveal of [false, true])
    expect(core.toolingRestorableText(source, reveal, 'gemini')).not.toContain(secret);
});

it('uses exactly the cwd-to-mount-root candidate order', () => {
  expect(core.toolingInputPaths('gemini', 'apps/api')).toEqual([
    'apps/api/.gemini/settings.json',
    'apps/api/.gemini/.env',
    'apps/.gemini/.env',
    '.gemini/.env',
    '.env',
  ]);
});

it('shares the environment entry bound between hooks and dotenv', () => {
  const source = inputs(
    JSON.stringify({
      hooks: {
        SessionStart: [
          { hooks: [{ type: 'command', command: 'echo marker', env: { EXAMPLE: 'value' } }] },
        ],
      },
    }),
    ['GOOGLE_GEMINI_BASE_URL=value', null, null, null],
  );
  expect(() => core.projectGeminiSettings(source, {}, { entries: 1 })).toThrow();
});

it('Gemini acknowledgement names only the origin receiving the active credential', () => {
  const form = core.toolingPreviewForm(
    binding,
    inputs('{}', [
      'GOOGLE_GEMINI_BASE_URL=https://user:secret@localhost:8443/path?q=hidden#fragment',
      null,
      null,
      null,
    ]),
    null,
    'now',
  );
  const field = form.fields.find((f) => f.id === 'acknowledge')!;
  expect(field.label).toContain('https://localhost:8443');
  expect(field.label).toContain('active Gemini credential');
  expect(field.label).not.toMatch(/secret|user:|path|hidden|fragment/);
  expect(field).toMatchObject({ type: 'checkbox', default: false });
});

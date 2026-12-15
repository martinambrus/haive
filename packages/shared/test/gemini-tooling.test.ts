import { randomBytes, randomUUID } from 'node:crypto';
import { expect, it } from 'vitest';
import * as core from '../src/tooling/project-tooling.js';
import { buildGeminiSettingsJson } from '../src/templates/rtk-settings.js';
const binding = { ownerId: randomUUID(), repositoryId: randomUUID(), family: 'gemini' as const, cwdRel: 'apps/api', loaderContract: core.GEMINI_LOADER_CONTRACT };
const inputs = (settings = '{}', envs: Array<string | null> = [null, null, null, null]) => core.toolingInputPaths('gemini', binding.cwdRel).map((path, i) => ({ path, bytes: i === 0 ? Buffer.from(settings) : envs[i - 1] === null ? null : Buffer.from(envs[i - 1]!) }));
const project = (source: ReturnType<typeof inputs>, env = {}) => core.projectGeminiSettings(source, env);
it('binds settings, every dotenv byte, absence, candidate position and root fallback', () => {
  const key = randomBytes(32).toString('hex');
  const source = inputs('{}', ['A=1', null, 'A=shadowed', 'A=root']);
  const mark = (s: typeof source) => core.toolingFingerprint(binding, s, key);
  for (let i = 0; i < source.length; i++) {
    const changed = source.map((v, j) => i === j ? { ...v, bytes: Buffer.from((v.bytes?.toString() ?? '') + ' ') } : v);
    expect(mark(changed)).not.toBe(mark(source));
    expect(mark(source.map((v,j) => i === j ? { ...v, path: v.path + '/different' } : v))).not.toBe(mark(source));
  }
  expect(mark([...source].reverse())).not.toBe(mark(source));
});
it('projects only hooks and the endpoint, preserving Gemini command fields and exact RTK neighbors', () => {
  const managed = JSON.parse(buildGeminiSettingsJson()).hooks.BeforeTool[0];
  const hook = { type: 'command', command: 'echo custom', name: 'custom', description: 'description', timeout: 50 };
  const source = inputs(JSON.stringify({ hooks: { BeforeTool: [{ ...managed, hooks: [...managed.hooks, hook] }], SessionStart: [{ sequential: true, hooks: [hook] }] }, env: { EXAMPLE: 'inert' }, permissions: { allow: ['all'] }, mcpServers: { inactive: {} }, model: 'inactive' }), ['GOOGLE_GEMINI_BASE_URL=http://localhost:9000/private\nOTHER=inert', null, null, null]);
  expect(project(source)).toEqual({ hooks: { BeforeTool: [{ matcher: 'run_shell_command', hooks: [hook] }], SessionStart: [{ sequential: true, hooks: [hook] }] }, env: { GOOGLE_GEMINI_BASE_URL: 'http://localhost:9000/private' } });
  expect(project(inputs(buildGeminiSettingsJson()))).toEqual({});
  const augmented = { ...managed, sequential: false };
  expect(project(inputs(JSON.stringify({ hooks: { BeforeTool: [augmented] } }))).hooks).toEqual({ BeforeTool: [augmented] });
});
it.each([
  ['GOOGLE_GEMINI_BASE_URL="http://localhost:1/a#b" # comment', 'http://localhost:1/a#b'],
  ["GOOGLE_GEMINI_BASE_URL='literal $HOME $(touch marker)'", 'literal $HOME $(touch marker)'],
  ['GOOGLE_GEMINI_BASE_URL="line1\\nline2"', 'line1\nline2'],
  ['GOOGLE_GEMINI_BASE_URL="first\nsecond"', 'first\nsecond'],
  ['GOOGLE_GEMINI_BASE_URL=first\nGOOGLE_GEMINI_BASE_URL=second', 'second'],
  ['GOOGLE_GEMINI_BASE_URL=${OTHER}\nOTHER=expanded', '${OTHER}'],
])('uses pinned dotenv quoting/multiline/duplicate semantics without expansion: %s', (dotenv, expected) => {
  expect(project(inputs('{}', [dotenv, null, null, null])).env).toEqual({ GOOGLE_GEMINI_BASE_URL: expected });
});
it('nearest present, even empty, wins; root fallback only when no candidate is present', () => {
  const line = 'GOOGLE_GEMINI_BASE_URL=http://localhost:1';
  expect(project(inputs('{}', ['', line, null, line]))).toEqual({});
  expect(project(inputs('{}', [null, 'OTHER=inert', line, line]))).toEqual({});
  expect(project(inputs('{}', [null, null, null, line])).env).toEqual({ GOOGLE_GEMINI_BASE_URL: 'http://localhost:1' });
  expect(project(inputs('{}', [null, line, null, 'GOOGLE_GEMINI_BASE_URL=wrong'])).env).toEqual({ GOOGLE_GEMINI_BASE_URL: 'http://localhost:1' });
});
it('drops the endpoint when final launch env sets its name in any case; all other keys stay inert', () => {
  const source = inputs('{}', ['GOOGLE_GEMINI_BASE_URL=http://localhost:1\nHOME=inert\nEXAMPLE=inert\nGEMINI_API_KEY=inert', null, null, null]);
  expect(project(source, { google_gemini_base_url: 'trusted' })).toEqual({});
});
it('previews sources and endpoint origin only; reveals hooks but never dotenv values', () => {
  const hidden = randomBytes(12).toString('hex');
  const source = inputs(JSON.stringify({ hooks: { SessionStart: [{ hooks: [{ type: 'command', command: 'echo -----BEGIN PRIVATE KEY-----' }, { type: 'command', command: 'echo visible' }] }] } }), [null, `GOOGLE_GEMINI_BASE_URL=https://user:${hidden}@localhost:8443/${hidden}?${hidden}#${hidden}\nOTHER=${hidden}`, 'OTHER=shadowed', null]);
  const form = JSON.stringify(core.toolingPreviewForm(binding, source, null, new Date().toISOString()));
  expect(form).toContain('https://localhost:8443');
  expect(form).not.toContain(hidden);
  expect(form).not.toContain('user:');
  for (const word of ['absent', 'selected', 'shadowed', 'active Gemini credential', 'echo visible']) expect(form).toContain(word);
  expect(core.toolingPreviewWithheld(source, 'gemini')).toBe(true);
  const revealed = core.toolingRestorableText(source, true, 'gemini');
  expect(revealed).toContain('PRIVATE KEY');
  expect(revealed).not.toContain(hidden);
  expect(JSON.stringify(core.toolingPreviewForm(binding, inputs('{}', ['GOOGLE_GEMINI_BASE_URL=invalid', null, null, null]), null, 'now'))).toContain('value hidden');
});
it('rejects unsupported hooks and malformed bytes or injected small bounds without partial projection', () => {
  for (const settings of ['[]', '{', '{"hooks":{"SessionStart":[{"hooks":[{"type":"prompt","prompt":"x"}]}]}}']) expect(() => project(inputs(settings))).toThrow();
  const source = inputs(); source.at(-1)!.bytes = Buffer.from([0xff]);
  expect(() => project(source)).toThrow();
  expect(() => core.projectGeminiSettings(inputs('{}', ['A=1\nB=2', null, null, null]), {}, { entries: 1 })).toThrow();
});

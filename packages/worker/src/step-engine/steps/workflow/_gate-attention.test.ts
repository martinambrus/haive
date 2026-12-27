import { afterEach, describe, expect, it, vi } from 'vitest';
import { CLI_PROVIDER_LIST } from '@haive/shared';
import { collectGateAttention, gateAttentionRow, loadGateAttention } from './_gate-attention.js';
import { readChangedFiles } from '../../../orchestrator/house-rules-dispatch.js';
import type { StepContext } from '../../step-definition.js';
import { secretMaskPolicy } from '../../../queues/cli-exec/secret-mask-policy.js';
import { attentionPath } from './_gate-attention.js';
import { taskSecretMaskPolicy } from '../../../queues/cli-exec/secret-mask.js';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';

vi.mock('../../../orchestrator/house-rules-dispatch.js', () => ({ readChangedFiles: vi.fn() }));
vi.mock('../../../queues/cli-exec/secret-mask.js', () => ({
  taskSecretMaskPolicy: vi.fn(async () => null),
}));
vi.mock('../onboarding/_helpers.js', () => ({
  loadPreviousStepOutput: vi.fn(async () => ({
    output: { worktreePath: '/task', baseBranch: 'main' },
  })),
}));
afterEach(() => vi.clearAllMocks());

describe('gate sensitive-path attention', () => {
  it.each([
    ['.github/workflows/ci.yml', 'CI workflows'],
    ['app/.claude/settings.local.json', 'Agent configuration and skills'],
    ['.claude/mcp_settings.json', 'Agent configuration and skills'],
    ['.claude/hooks/run.sh', 'Agent configuration and skills'],
    ['.claude/agents/reviewer.md', 'Agent configuration and skills'],
    ['.codex/config.toml', 'Agent configuration and skills'],
    ['.gemini/settings.json', 'Agent configuration and skills'],
    ['app/.mcp.json', 'Agent configuration and skills'],
    ['AGENTS.md', 'Agent configuration and skills'],
    ['packages/database/migrations/0142.sql', 'Database migrations'],
    ['db/migrate/20261215_create.rb', 'Database migrations'],
    ['app/.env.production', 'Secret-pattern paths'],
    ['keys/signing.pem', 'Secret-pattern paths'],
    ...CLI_PROVIDER_LIST.map((p) => [
      `${p.projectSkillsDir}/feature/SKILL.md`,
      'Agent configuration and skills',
    ]),
  ])('classifies %s structurally', (file, category) => {
    const data = collectGateAttention([file!]);
    expect(data.groups).toEqual([{ category, files: [file] }]);
    expect(gateAttentionRow(data)?.body).toContain(file);
  });

  it('has no row for an ordinary change or an old frozen payload', () => {
    expect(
      gateAttentionRow(
        collectGateAttention(['src/main.ts', 'docs/migrations.md', 'workflows/x.yml']),
      ),
    ).toBeNull();
    expect(gateAttentionRow(undefined)).toBeNull();
  });

  it('bounds the file list and states omissions, including on persisted payloads', () => {
    const files = Array.from({ length: 5 }, (_, i) => `.github/workflows/${i}.yml`);
    const data = collectGateAttention(files, { maxFiles: 2 });
    expect(data.groups[0]?.files).toHaveLength(2);
    expect(data.omitted).toBe(3);
    expect(gateAttentionRow(data)?.body).toContain('3 more');
    expect(gateAttentionRow(data)?.detail).toContain('Attention only');
  });

  it('reserves one entry per category before filling the bound and names elided categories', () => {
    const data = collectGateAttention(
      [
        ...Array.from({ length: 5 }, (_, i) => `migrations/${i}.sql`),
        '.github/workflows/ci.yml',
        '.claude/hooks/run.sh',
        '.env',
      ],
      { maxFiles: 4 },
    );
    expect(data.groups).toHaveLength(4);
    expect(data.groups.every((g) => g.files.length === 1)).toBe(true);
    expect(data.omitted).toBe(4);
    expect(data.omittedCategories).toEqual(['Database migrations']);
    expect(gateAttentionRow(data)?.body).toContain('Omitted categories: Database migrations');
  });

  it('uses effective carve-outs, repository allow rules and deny extensions', () => {
    const policy = secretMaskPolicy({
      allow: ['**/allowed.pem'],
      denyExtend: ['private-config/**'],
    });
    const data = collectGateAttention(
      [
        '.env.example',
        'settings.php',
        'foo.sample',
        'allowed.pem',
        'private-config/live.json',
        'AGENTS.md',
        'app/CLAUDE.md',
        'app/GEMINI.md',
      ],
      { policy },
    );
    expect(data.groups).toEqual([
      {
        category: 'Agent configuration and skills',
        files: ['AGENTS.md', 'app/CLAUDE.md', 'app/GEMINI.md'],
      },
      { category: 'Secret-pattern paths', files: ['settings.php', 'private-config/live.json'] },
    ]);
  });

  it('keeps hidden path characters visible inside the quoted code span', () => {
    expect(attentionPath('a\n\u00ad\u115f\u{e0061}')).toBe('`"a\\n\\u00ad\\u115f\\udb40\\udc61"`');
  });

  it('escapes bidi controls and truncates by code point without lone surrogates', () => {
    const value = attentionPath('.github/workflows/\u202e\u2066.yml');
    expect(value).toContain('\\u202e\\u2066');
    expect(value).not.toContain('\u202e');
    const file = '.env.' + 'x'.repeat(494) + '😀' + 'y';
    const data = collectGateAttention([file]);
    const clipped = data.groups[0]!.files[0]!;
    expect(clipped).toContain('😀… [path truncated]');
    expect(JSON.stringify(clipped)).not.toMatch(/\\u[dD][89aAbB][0-9a-fA-F]{2}/);
  });

  it('escapes repository markup and line separators as display data, never a live link', async () => {
    const row = gateAttentionRow(
      collectGateAttention(['.github/workflows/`[click](https://bad)\n.yml']),
    );
    expect(row?.body).toContain('\\n');
    expect(row?.body).not.toContain('\n.yml');
    expect(row?.body).toContain('``');
    const req = createRequire(new URL('../../../../../web/package.json', import.meta.url));
    const React = req('react');
    const { renderToStaticMarkup } = req('react-dom/server');
    const { default: Markdown } = await import(pathToFileURL(req.resolve('react-markdown')).href);
    expect(renderToStaticMarkup(React.createElement(Markdown, null, row!.body))).not.toContain(
      '<a ',
    );
  });

  it('reuses the task change reader, including removed paths and rename sources', async () => {
    vi.mocked(readChangedFiles).mockResolvedValue([
      'src/moved.yml',
      '.github/workflows/old.yml',
      '.env',
    ]);
    const ctx = {
      db: {},
      taskId: 't',
      workspacePath: '/fallback',
      logger: { warn: vi.fn() },
    } as unknown as StepContext;
    const data = await loadGateAttention(ctx);
    expect(readChangedFiles).toHaveBeenCalledWith('/task', 'main');
    expect(data.groups.flatMap((g) => g.files)).toEqual(['.github/workflows/old.yml', '.env']);
  });

  it('shares the frozen fork point and policy already loaded by commit context', async () => {
    vi.mocked(readChangedFiles).mockResolvedValue(['.env', 'private-config/live.json']);
    const policy = secretMaskPolicy({ allow: ['.env'], denyExtend: ['private-config/**'] });
    const ctx = {
      db: {},
      taskId: 't',
      workspacePath: '/fallback',
      logger: { warn: vi.fn() },
    } as unknown as StepContext;
    const data = await loadGateAttention(
      ctx,
      { worktreePath: '/task', baseBranch: 'main' },
      { policy, resolvedBase: 'a'.repeat(40) },
    );
    expect(readChangedFiles).toHaveBeenCalledWith('/task', 'main', undefined, {
      resolvedBase: 'a'.repeat(40),
    });
    expect(taskSecretMaskPolicy).not.toHaveBeenCalled();
    expect(data.groups).toEqual([
      { category: 'Secret-pattern paths', files: ['private-config/live.json'] },
    ]);
  });

  it('discloses a failed path read instead of claiming there were no sensitive edits', async () => {
    vi.mocked(readChangedFiles).mockResolvedValue(null);
    const ctx = {
      db: {},
      taskId: 't',
      workspacePath: '/fallback',
      logger: { warn: vi.fn() },
    } as unknown as StepContext;
    expect(gateAttentionRow(await loadGateAttention(ctx))?.statusLabel).toBe('INCOMPLETE');
  });
});

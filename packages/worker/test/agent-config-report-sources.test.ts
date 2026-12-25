import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { mkdtemp, mkdir, writeFile, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { execFileSync } from 'node:child_process';
import type { SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { schema } from '@haive/database';
import * as shared from '@haive/shared';
import * as fsSafe from '@haive/shared/fs-safe';
import * as tooling from '@haive/shared/project-tooling';
import * as mcpConfig from '../src/sandbox/mcp-config.js';
import * as mcpSurface from '../src/sandbox/mcp-surface.js';
import {
  scanAgentConfigReport,
  agentConfigReportForm,
} from '../src/step-engine/steps/onboarding/_agent-config-report.js';
import { agentConfigReportStep } from '../src/step-engine/steps/onboarding/03_5-agent-config-report.js';

// Keep SQL construction real; model only the owner-qualified row lookup.
function holdDatabase(owner: string) {
  const dialect = new PgDialect();
  const mirror = {
    tooling: {
      importedMcpSettingsJson: JSON.stringify({
        mcpServers: { root: { command: 'echo root-mcp' } },
      }),
      importedMcpServerNames: ['root'],
    },
  };
  const where = vi.fn((predicate: SQL) => ({
    limit: async () => {
      const { params } = dialect.sqlToQuery(predicate);
      return params[0] === 'task' && params[1] === owner ? [{ onboardingTooling: mirror }] : [];
    },
  }));
  const innerJoin = vi.fn((_table: unknown, _predicate: SQL) => ({ where }));
  const from = vi.fn((_table: unknown) => ({ innerJoin }));
  const select = vi.fn((_columns: unknown) => ({ from }));
  return {
    db: { select },
    assertRead(userId: string) {
      expect(select).toHaveBeenCalledWith({
        onboardingTooling: schema.repositories.onboardingTooling,
      });
      expect(from).toHaveBeenCalledWith(schema.tasks);
      expect(innerJoin.mock.calls[0]?.[0]).toBe(schema.repositories);
      expect(dialect.sqlToQuery(innerJoin.mock.calls[0]![1]!)).toMatchObject({
        sql: '"repositories"."id" = "tasks"."repository_id"',
        params: [],
      });
      expect(dialect.sqlToQuery(where.mock.calls[0]![0])).toMatchObject({
        sql: '("tasks"."id" = $1 and "repositories"."user_id" = $2)',
        params: ['task', userId],
      });
    },
  };
}

let root: string;
const files: Record<string, string> = {
  '.claude/settings.json': JSON.stringify({
    hooks: { Stop: [{ hooks: [{ type: 'command', command: 'echo root' }] }] },
  }),
  'nested/.claude/settings.json': JSON.stringify({ env: { NESTED: 'public' } }),
  '.claude/settings.local.json': JSON.stringify({ permissions: { allow: ['Bash(echo local)'] } }),
  'nested/.gemini/settings.json': JSON.stringify({ tools: { allowed: ['read_file'] } }),
  '.gemini/settings.local.json': JSON.stringify({ env: { GEMINI_LOCAL: 'public' } }),
  '.mcp.json': JSON.stringify({ mcpServers: { root: { command: 'echo root-mcp' } } }),
  '.claude/mcp_settings.json': JSON.stringify({
    mcpServers: { claude: { command: 'echo claude-mcp' } },
  }),
  '.cursor/mcp.json': JSON.stringify({ mcpServers: { cursor: { command: 'echo cursor-mcp' } } }),
  'AGENTS.md': 'Do not interpret this prose.',
  'nested/AGENTS.override.md': 'No classification.',
  'nested/CLAUDE.md': 'Haive boilerplate',
  'CLAUDE.local.md': 'Local rules',
  'GEMINI.md': 'Anything',
  '.cursorrules': 'Legacy rules',
  '.cursor/rules/test.mdc': 'Cursor format',
  '.codex/config.toml': 'not TOML parsed',
  'ordinary.ts': 'ignored source',
  '.env': 'ignored dotenv',
};
beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), 'haive-agent-config-'));
  for (const [path, content] of Object.entries(files)) {
    await mkdir(dirname(join(root, path)), { recursive: true });
    await writeFile(join(root, path), content);
  }
  execFileSync('git', ['init', '-q', root]);
  execFileSync('git', ['-C', root, 'add', '--force', '.']);
  execFileSync('git', [
    '-C',
    root,
    '-c',
    'user.name=Report Test',
    '-c',
    'user.email=test@example.invalid',
    '-c',
    'core.hooksPath=/dev/null',
    'commit',
    '-qm',
    'fixture',
  ]);
  await mkdir(join(root, 'untracked/.claude'), { recursive: true });
  await writeFile(join(root, 'untracked/.claude/settings.json'), '{"env":{"UNTRACKED":"public"}}');
});
afterAll(async () => {
  await rm(root, { recursive: true, force: true });
});

describe('tracked agent config inventory', () => {
  it.each(['file', 'symlink'] as const)(
    'L-d keeps an unusable .git %s partial without reading outside-root settings',
    async (kind) => {
      const fixture = await mkdtemp(join(tmpdir(), 'haive-agent-git-entry-'));
      const repo = join(fixture, 'repo');
      const outside = join(fixture, 'outside');
      try {
        await mkdir(repo);
        await mkdir(join(outside, '.claude'), { recursive: true });
        await writeFile(
          join(outside, '.claude/settings.json'),
          JSON.stringify({ env: { OUTSIDE_ROOT_SENTINEL: 'public' } }),
        );
        // An external directory that is not a gitdir: Git cannot list tracked files.
        if (kind === 'file') await writeFile(join(repo, '.git'), `gitdir: ${outside}\n`);
        else await symlink(outside, join(repo, '.git'));
        expect((await fsSafe.lstatNoFollow(repo, '.git', { strict: true }))?.kind).toBe(kind);
        const stat = vi.spyOn(fsSafe, 'lstatNoFollow');
        const read = vi.spyOn(fsSafe, 'readFileNoFollow');
        const capture = vi.spyOn(tooling, 'captureProjectTooling');
        const report = await scanAgentConfigReport(repo);
        expect(report).toMatchObject({
          state: 'repository',
          partial: true,
          entries: [],
          files: 0,
          notes: [{ source: '', reason: 'inventory-unavailable' }],
        });
        expect(agentConfigReportForm(report)).not.toBeNull();
        expect(stat.mock.calls).toEqual([
          [repo, '', { strict: true }],
          [repo, '.git', { strict: true }],
        ]);
        expect(read).not.toHaveBeenCalled();
        expect(capture).not.toHaveBeenCalled();
        expect(JSON.stringify(report)).not.toContain('OUTSIDE_ROOT_SENTINEL');
      } finally {
        vi.restoreAllMocks();
        await rm(fixture, { recursive: true, force: true });
      }
    },
  );

  it('T842 lists only paths under the root for a gitfile repository', async () => {
    const fixture = await mkdtemp(join(tmpdir(), 'haive-agent-gitfile-'));
    const outer = join(fixture, 'outer');
    const repo = join(fixture, 'root');
    try {
      await mkdir(join(outer, 'secret-name'), { recursive: true });
      await mkdir(join(outer, 'private/.claude'), { recursive: true });
      await mkdir(repo);
      await writeFile(join(outer, 'AGENTS.md'), 'rules');
      await writeFile(join(outer, 'secret-name/CLAUDE.md'), 'rules');
      await writeFile(join(outer, 'private/.claude/settings.json'), '{}');
      execFileSync('git', ['init', '-q', outer]);
      execFileSync('git', ['-C', outer, 'add', '--force', '.']);
      await writeFile(join(repo, 'AGENTS.md'), 'rules');
      await writeFile(join(repo, '.git'), `gitdir: ${join(outer, '.git')}\n`);
      const report = await scanAgentConfigReport(repo);
      expect(report.entries).toEqual([{ kind: 'rules', source: 'AGENTS.md', detail: '' }]);
      expect(JSON.stringify(report)).not.toMatch(/secret-name|private/);
    } finally {
      await rm(fixture, { recursive: true, force: true });
    }
  });

  it('T842 keeps partial coverage for a path the root of a gitfile repository refuses', async () => {
    const fixture = await mkdtemp(join(tmpdir(), 'haive-agent-gitfile-link-'));
    const outer = join(fixture, 'outer');
    const repo = join(fixture, 'root');
    try {
      await mkdir(join(outer, '.claude'), { recursive: true });
      await writeFile(join(outer, '.claude/settings.json'), '{}');
      execFileSync('git', ['init', '-q', outer]);
      execFileSync('git', ['-C', outer, 'add', '--force', '.']);
      await mkdir(join(repo, 'held'), { recursive: true });
      await writeFile(join(repo, 'held/settings.json'), '{"env":{"HELD_SETTING":"x"}}');
      await symlink('held', join(repo, '.claude'));
      await writeFile(join(repo, '.git'), `gitdir: ${join(outer, '.git')}\n`);
      const report = await scanAgentConfigReport(repo);
      expect(report.partial).toBe(true);
      expect(report.notes).toContainEqual({ source: '', reason: 'unreadable' });
      expect(report.entries).toEqual([]);
      expect(JSON.stringify(report)).not.toMatch(/HELD_SETTING|settings\.json/);
    } finally {
      await rm(fixture, { recursive: true, force: true });
    }
  });

  it('C2 inventories tracked settings/MCP/rules and unsupported formats without reading ordinary or untracked files', async () => {
    const report = await scanAgentConfigReport(root);
    expect(report.partial).toBe(false);
    const sources = new Set(report.entries.map((e) => e.source));
    for (const path of Object.keys(files).filter((p) => !['ordinary.ts', '.env'].includes(p)))
      expect(sources.has(path), path).toBe(true);
    expect(sources.has('ordinary.ts')).toBe(false);
    expect(JSON.stringify(report)).not.toContain('UNTRACKED');
    expect(report.entries.filter((e) => e.kind === 'notParsed').map((e) => e.source)).toEqual([
      '.codex/config.toml',
      '.cursor/rules/test.mdc',
    ]);
    expect(report.entries.filter((e) => e.kind === 'rules')).toHaveLength(6);
    expect(JSON.stringify(report)).not.toContain('Do not interpret');
  });

  it('C3 injects file/byte limits and reports omitted counts', async () => {
    const limited = await scanAgentConfigReport(root, undefined, { limits: { maxFiles: 2 } });
    expect(limited.partial).toBe(true);
    expect(limited.files).toBe(2);
    expect(limited.omittedFiles).toBe(14);
    const bytes = await scanAgentConfigReport(root, undefined, { limits: { fileBytes: 8 } });
    expect(bytes.partial).toBe(true);
    expect(bytes.notes.some((n) => n.reason === 'oversized')).toBe(true);
    expect(bytes.entries.some((e) => e.kind === 'rules')).toBe(true);
  });

  it('T842 keeps a settings file when rules paths sort first and the file cap is small', async () => {
    const capRoot = await mkdtemp(join(tmpdir(), 'haive-agent-cap-'));
    try {
      await mkdir(join(capRoot, 'x/.claude'), { recursive: true });
      for (const path of ['AGENTS.md', 'CLAUDE.md', 'GEMINI.md'])
        await writeFile(join(capRoot, path), 'rules');
      await writeFile(join(capRoot, 'x/.claude/settings.json'), '{"env":{"KEPT":"public"}}');
      execFileSync('git', ['init', '-q', capRoot]);
      execFileSync('git', ['-C', capRoot, 'add', '--force', '.']);
      const report = await scanAgentConfigReport(capRoot, undefined, { limits: { maxFiles: 2 } });
      expect(report.entries.map((e) => e.source)).toEqual(['x/.claude/settings.json', 'AGENTS.md']);
      expect(report).toMatchObject({ files: 2, omittedFiles: 2, partial: true });
    } finally {
      await rm(capRoot, { recursive: true, force: true });
    }
  });

  it('C3 refuses a tracked symlink instead of following its target', async () => {
    const linkRoot = await mkdtemp(join(tmpdir(), 'haive-agent-link-'));
    try {
      await mkdir(join(linkRoot, '.claude'));
      await symlink(join(root, '.claude/settings.json'), join(linkRoot, '.claude/settings.json'));
      execFileSync('git', ['init', '-q', linkRoot]);
      execFileSync('git', ['-C', linkRoot, 'add', '.']);
      const report = await scanAgentConfigReport(linkRoot);
      expect(report.partial).toBe(true);
      expect(report.entries).toHaveLength(0);
    } finally {
      await rm(linkRoot, { recursive: true, force: true });
    }
  });

  it('C4 detect reads the current hold without invoking consent mutation or DB writes', async () => {
    const holdSpy = vi.spyOn(mcpConfig, 'holdImportedMcpServers');
    const decisionSpy = vi.spyOn(shared, 'decideImportedMcpServers');
    const runtimeSpy = vi.spyOn(mcpSurface, 'resolveMcpSurface');
    const db = {
      select: vi.fn(() => ({
        from: () => ({
          innerJoin: () => ({ where: () => ({ limit: async () => [{ onboardingTooling: {} }] }) }),
        }),
      })),
      insert: vi.fn(),
      update: vi.fn(),
      delete: vi.fn(),
    };
    const logger = { info: vi.fn(), warn: vi.fn() };
    const report = await agentConfigReportStep.detect!({
      repoPath: root,
      taskId: 'task',
      userId: 'owner',
      db,
      logger,
      throwIfCancelled: () => {},
    } as never);
    expect(report.entries.some((e) => e.kind === 'mcp')).toBe(true);
    expect(db.insert).not.toHaveBeenCalled();
    expect(db.update).not.toHaveBeenCalled();
    expect(db.delete).not.toHaveBeenCalled();
    expect(JSON.stringify(logger.info.mock.calls)).not.toContain('echo root');
    expect(holdSpy).not.toHaveBeenCalled();
    expect(decisionSpy).not.toHaveBeenCalled();
    expect(runtimeSpy).not.toHaveBeenCalled();
    vi.restoreAllMocks();
  });

  it('S4 detect suppresses an equal MCP definition from the selected pending hold', async () => {
    const fixture = holdDatabase('owner');
    const report = await agentConfigReportStep.detect!({
      repoPath: root,
      taskId: 'task',
      userId: 'owner',
      db: fixture.db,
      logger: { info: () => {} },
      throwIfCancelled: () => {},
    } as never);
    fixture.assertRead('owner');
    expect(report.held).toBe(1);
    expect(report.entries.filter((e) => e.kind === 'mcp')).toHaveLength(2);
    expect(
      report.entries
        .filter((e) => e.kind === 'mcp')
        .some((e) => JSON.parse(e.detail).name === 'root'),
    ).toBe(false);
    expect(report.notes.some((n) => n.reason === 'hold-unavailable')).toBe(false);
  });

  it('S4 detect reports hold-unavailable when the user predicate excludes the row', async () => {
    const fixture = holdDatabase('owner');
    const report = await agentConfigReportStep.detect!({
      repoPath: root,
      taskId: 'task',
      userId: 'other-owner',
      db: fixture.db,
      logger: { info: () => {} },
      throwIfCancelled: () => {},
    } as never);
    fixture.assertRead('other-owner');
    expect(report.held).toBe(0);
    expect(report.entries.filter((e) => e.kind === 'mcp')).toHaveLength(3);
    expect(report.notes.some((n) => n.reason === 'hold-unavailable')).toBe(true);
  });

  it('C4 unavailable hold read still reports all MCP declarations', async () => {
    const db = {
      select: () => {
        throw new Error('unavailable');
      },
    };
    const report = await agentConfigReportStep.detect!({
      repoPath: root,
      taskId: 'task',
      userId: 'owner',
      db,
      logger: { info: () => {} },
      throwIfCancelled: () => {},
    } as never);
    expect(report.entries.filter((e) => e.kind === 'mcp')).toHaveLength(3);
    expect(report.notes.some((n) => n.reason === 'hold-unavailable')).toBe(true);
  });

  it('T905 replaces an env value in the path of a scan failure', async () => {
    const value = randomBytes(8).toString('hex');
    const envRoot = await mkdtemp(join(tmpdir(), 'haive-agent-env-path-'));
    try {
      await mkdir(join(envRoot, '.claude'), { recursive: true });
      await mkdir(join(envRoot, value, '.gemini'), { recursive: true });
      await writeFile(
        join(envRoot, '.claude/settings.json'),
        JSON.stringify({ env: { PROJECT: value } }),
      );
      await writeFile(join(envRoot, value, '.gemini/settings.json'), ' '.repeat(500) + '{}');
      execFileSync('git', ['init', '-q', envRoot]);
      execFileSync('git', ['-C', envRoot, 'add', '--force', '.']);
      const report = await scanAgentConfigReport(envRoot, undefined, {
        limits: { fileBytes: 200 },
      });
      expect(report.notes).toContainEqual({
        source: '[env value]/.gemini/settings.json',
        reason: 'oversized',
      });
      expect(JSON.stringify(report)).not.toContain(value);
    } finally {
      await rm(envRoot, { recursive: true, force: true });
    }
  });
});

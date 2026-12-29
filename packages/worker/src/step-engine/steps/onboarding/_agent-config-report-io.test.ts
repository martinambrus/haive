import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fsSafe from '@haive/shared/fs-safe';
import * as inventory from './_credential-scan.js';
import { scanAgentConfigReport, agentConfigReportForm } from './_agent-config-report.js';

beforeEach(() => {
  vi.spyOn(fsSafe, 'lstatNoFollow').mockResolvedValue({ kind: 'directory' } as never);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('agent config report inventory failures', () => {
  it('B2 skips a structurally non-git directory without asking Git or parking', async () => {
    const stat = vi
      .mocked(fsSafe.lstatNoFollow)
      .mockImplementation(async (_root, rel) =>
        rel === '' ? ({ kind: 'directory' } as never) : null,
      );
    const git = vi.spyOn(inventory, 'trackedPaths');
    const report = await scanAgentConfigReport('/unused');
    expect(stat).toHaveBeenCalledWith('/unused', '.git', { strict: true });
    expect(git).not.toHaveBeenCalled();
    expect(report).toMatchObject({
      state: 'not-a-repository',
      partial: false,
      entries: [],
      notes: [],
    });
    expect(agentConfigReportForm(report)).toBeNull();
  });

  it('L-c keeps a missing repository root partial and waiting for Continue', async () => {
    const stat = vi.mocked(fsSafe.lstatNoFollow).mockResolvedValue(null);
    const git = vi.spyOn(inventory, 'trackedPaths');
    const report = await scanAgentConfigReport('/missing');
    expect(report).toMatchObject({
      state: 'repository',
      partial: true,
      entries: [],
      notes: [{ source: '', reason: 'inventory-unavailable' }],
    });
    expect(stat).toHaveBeenCalledWith('/missing', '', { strict: true });
    expect(git).not.toHaveBeenCalled();
    expect(agentConfigReportForm(report)).not.toBeNull();
  });

  it('B2 keeps a failed structural check partial and waiting for Continue', async () => {
    vi.mocked(fsSafe.lstatNoFollow).mockRejectedValue(new Error('unreadable root'));
    const report = await scanAgentConfigReport('/unused');
    expect(report.partial).toBe(true);
    expect(report.notes).toContainEqual({ source: '', reason: 'inventory-unavailable' });
    expect(agentConfigReportForm(report)).not.toBeNull();
  });

  it('C3 marks deadline exhaustion partial using an injectable deadline', async () => {
    vi.useFakeTimers();
    vi.spyOn(inventory, 'trackedPaths').mockImplementation(async function* (_root, _check, signal) {
      yield 'AGENTS.md';
      await new Promise<void>((resolve) =>
        signal.addEventListener('abort', () => resolve(), { once: true }),
      );
    });
    const scan = scanAgentConfigReport('/unused', undefined, { limits: { timeoutMs: 7 } });
    await vi.advanceTimersByTimeAsync(7);
    const report = await scan;
    expect(report.entries).toHaveLength(1);
    expect(report.partial).toBe(true);
    expect(report.notes.some((n) => n.reason === 'inventory-limited')).toBe(true);
  });

  it('C3 handles path bytes, invalid names and unavailable Git without calling them empty success', async () => {
    vi.spyOn(inventory, 'trackedPaths').mockImplementation(
      async function* (_root, _check, _signal, takeBytes) {
        yield 'AGENTS.md';
        if (!takeBytes(8)) return;
        yield null;
      },
    );
    const limited = await scanAgentConfigReport('/unused', undefined, {
      limits: { maxPathBytes: 2 },
    });
    expect(limited.partial).toBe(true);
    expect(limited.entries).toHaveLength(1);
    const invalid = await scanAgentConfigReport('/unused');
    expect(invalid.partial).toBe(true);
    vi.spyOn(inventory, 'trackedPaths').mockImplementation(async function* () {
      throw new Error('raw error must never appear');
    });
    const unavailable = await scanAgentConfigReport('/unused');
    expect(unavailable.notes[0]?.reason).toBe('inventory-unavailable');
    expect(agentConfigReportForm(unavailable)).not.toBeNull();
    expect(JSON.stringify(unavailable)).not.toContain('raw error');
  });

  it('preserves task cancellation', async () => {
    vi.spyOn(inventory, 'trackedPaths').mockImplementation(async function* () {
      yield 'AGENTS.md';
    });
    const cancelled = new Error('task cancelled');
    const checkCancelled = vi
      .fn()
      .mockImplementationOnce(() => {})
      .mockImplementation(() => {
        throw cancelled;
      });
    await expect(scanAgentConfigReport('/unused', undefined, { checkCancelled })).rejects.toBe(
      cancelled,
    );
  });
});

it('T994 reserves late root rules even when unreadable settings fill the file cap', async () => {
  const rules = ['AGENTS.md', 'CLAUDE.md', 'GEMINI.md'];
  vi.spyOn(inventory, 'trackedPaths').mockImplementation(async function* () {
    for (let i = 0; i < 4; i++) yield `${i}/.gemini/settings.json`;
    yield* rules;
  });
  vi.spyOn(fsSafe, 'readFileNoFollow').mockResolvedValue(null);
  const report = await scanAgentConfigReport('/unused', undefined, {
    limits: { maxFiles: 4, maxEntries: 3 },
  });
  expect(report.entries.map((entry) => entry.source)).toEqual(rules);
  expect(report.notes).toEqual([{ source: '0/.gemini/settings.json', reason: 'unreadable' }]);
  expect(report).toMatchObject({ files: 4, omittedFiles: 3, omittedEntries: 0, partial: true });
});

it('T994 keeps named rules and CLI files ahead of a full Cursor inventory', async () => {
  const named = ['.codex/config.toml', '.grok/lsp.json', 'AGENTS.md', 'CLAUDE.md', 'GEMINI.md'];
  vi.spyOn(inventory, 'trackedPaths').mockImplementation(async function* () {
    for (let i = 0; i < 9; i++) yield `.cursor/rules/${i}.mdc`;
    yield* named;
  });
  const report = await scanAgentConfigReport('/unused', undefined, { limits: { maxFiles: 6 } });
  expect(report.entries.map((entry) => entry.source)).toEqual([...named, '.cursor/rules/0.mdc']);
  expect(report).toMatchObject({ files: 6, omittedFiles: 8, omittedEntries: 0, partial: true });
  expect(JSON.stringify(agentConfigReportForm(report))).toContain(
    'Files omitted from root or nested .cursor/rules/ directories: 8.',
  );
});

it.each([
  ['directory', '.grok/plugins/submodule', 1],
  ['symlink', 'pkg/.grok/plugins/link', 1],
  ['symlink', '.grok/plugins', 1],
  ['file', 'pkg/.grok/plugins/AGENTS.md', 0],
] as const)(
  'T994 lists a tracked %s at %s even without descendants',
  async (kind, path, plugins) => {
    vi.spyOn(inventory, 'trackedPaths').mockImplementation(async function* () {
      yield path;
    });
    vi.mocked(fsSafe.lstatNoFollow).mockImplementation(
      async (_root, rel) => ({ kind: rel === path ? kind : 'directory' }) as never,
    );
    const report = await scanAgentConfigReport('/unused');
    expect(report.entries.map((entry) => entry.source)).toEqual([path]);
    expect(agentConfigReportForm(report)).not.toBeNull();
    const capped = await scanAgentConfigReport('/unused', undefined, { limits: { maxEntries: 0 } });
    expect(capped.omittedPaths).toEqual({ named: 1 - plugins, cursor: 0, plugins });
  },
);

it('keeps rules ahead of plugins even when tracked plugin files exceed the file cap', async () => {
  vi.spyOn(inventory, 'trackedPaths').mockImplementation(async function* () {
    for (let i = 0; i < 4; i++) yield `.grok/plugins/sample/src/${i}.ts`;
    yield '.grok/plugins/second/plugin.json';
    yield 'AGENTS.md';
  });
  const report = await scanAgentConfigReport('/unused', undefined, { limits: { maxFiles: 3 } });
  expect(report.entries.filter((e) => e.kind === 'rules').map((e) => e.source)).toEqual([
    'AGENTS.md',
  ]);
  expect(report.entries.map((e) => e.source)).toEqual([
    'AGENTS.md',
    '.grok/plugins/sample',
    '.grok/plugins/second',
  ]);
  expect(report).toMatchObject({ files: 3, omittedFiles: 0, partial: false });
  const capped = await scanAgentConfigReport('/unused', undefined, { limits: { maxFiles: 1 } });
  expect(capped.entries.map((e) => e.source)).toEqual(['AGENTS.md']);
  expect(JSON.stringify(agentConfigReportForm(capped))).toContain(
    'Plugin directories omitted from root or nested .grok/plugins/ directories: 2.',
  );
  expect(capped).toMatchObject({ omittedFiles: 0, omittedDirectories: 2, partial: true });
});

it('reads only tracked Grok hook buffers and lists other Grok and compatibility sources by path', async () => {
  const listed = [
    '.grok/config.toml',
    'pkg/.grok/lsp.json',
    '.cursor/hooks.json',
    'pkg/.codex/hooks.json',
    'pkg/.mcp.json',
    'pkg/.cursor/mcp.json',
  ];
  const hooks = ['.grok/hooks/root.json', 'pkg/.grok/hooks/nested.json'];
  vi.spyOn(inventory, 'trackedPaths').mockImplementation(async function* () {
    yield '.grok/plugins/sample/.claude/settings.json';
    yield 'pkg/.grok/plugins/example/plugin.json';
    yield* [...listed, ...hooks, '.grok/hooks/readme.txt', '.grok/hooks/sub/unrelated.json'];
  });
  const data = Buffer.from(
    '{"hooks":{"Stop":[{"hooks":[{"type":"command","command":"echo hi"}]}]}}',
  );
  const read = vi
    .spyOn(fsSafe, 'readFileNoFollow')
    .mockResolvedValue({ data, size: data.length, truncated: false });
  const report = await scanAgentConfigReport('/unused');
  expect(read.mock.calls.map((call) => call[1])).toEqual(hooks);
  expect(report.partial).toBe(false);
  expect(report.entries.filter((e) => e.kind === 'notParsed').map((e) => e.source)).toEqual([
    ...listed,
    '.grok/plugins/sample',
    'pkg/.grok/plugins/example',
  ]);
  expect(report.entries.filter((e) => e.kind === 'grok').map((e) => e.source)).toEqual(hooks);
});

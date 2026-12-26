// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { CliProviderForm } from './cli-provider-form';
import type { CliProvider, CliProviderCatalogEntry } from '@/lib/api-client';
const h = vi.hoisted(() => ({ get: vi.fn(), patch: vi.fn(), post: vi.fn(), delete: vi.fn() }));
vi.mock('@/lib/api-client', async (original) => ({ ...(await original<object>()), api: h }));
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), refresh: vi.fn(), back: vi.fn() }),
}));
const meta = (
  autoCompactWindow: unknown = { kind: 'env', name: 'CLAUDE_CODE_AUTO_COMPACT_WINDOW' },
) =>
  ({
    name: 'claude-code',
    displayName: 'Claude Code',
    defaultExecutable: 'claude',
    defaultAuthMode: 'subscription',
    defaultModel: 'claude-sonnet-4-20250514',
    supportsModelSelection: false,
    effortScale: null,
    autoCompactWindow,
    versionPinnable: false,
    versionCache: null,
  }) as CliProviderCatalogEntry;
const provider = {
  id: 'p',
  name: 'claude-code',
  label: 'CLI',
  enabled: true,
  model: null,
  autoCompactWindow: null,
} as CliProvider;
beforeEach(() => {
  vi.clearAllMocks();
  h.get.mockResolvedValue({ secrets: [] });
  h.patch.mockResolvedValue({ provider });
  h.post.mockResolvedValue({ provider });
});
afterEach(cleanup);
it('shows only with an adapter lever', async () => {
  const view = render(<CliProviderForm mode="edit" provider={provider} metadata={meta(null)} />);
  expect(screen.queryByLabelText('Auto-compact window (tokens)')).toBeNull();
  view.rerender(<CliProviderForm mode="edit" provider={provider} metadata={meta()} />);
  expect(screen.getByLabelText('Auto-compact window (tokens)')).toBeTruthy();
});
it('shows default, pricing and terminal precedence help', () => {
  render(<CliProviderForm mode="edit" provider={provider} metadata={meta()} />);
  expect(screen.getByPlaceholderText('CLI default')).toBeTruthy();
  expect(screen.getByText(/400,000/)).toBeTruthy();
  expect(screen.getByText(/subscription limits/)).toBeTruthy();
  expect(screen.getByText(/real window of a non-Anthropic model/)).toBeTruthy();
  expect(screen.getByText(/autocompact/)).toBeTruthy();
});
it.each(['create', 'edit'] as const)('saves integer and clears to null (%s)', async (mode) => {
  await act(async () => {
    render(
      <CliProviderForm
        mode={mode}
        provider={mode === 'edit' ? provider : undefined}
        metadata={meta()}
      />,
    );
  });
  fireEvent.change(screen.getByLabelText('Auto-compact window (tokens)'), {
    target: { value: '600000' },
  });
  await act(async () => {
    fireEvent.submit(screen.getByLabelText('Auto-compact window (tokens)').closest('form')!);
  });
  const save = mode === 'edit' ? h.patch : h.post;
  expect(save).toHaveBeenLastCalledWith(
    expect.any(String),
    expect.objectContaining({ autoCompactWindow: 600000 }),
  );
  fireEvent.change(screen.getByLabelText('Auto-compact window (tokens)'), {
    target: { value: '' },
  });
  await act(async () => {
    fireEvent.submit(screen.getByLabelText('Auto-compact window (tokens)').closest('form')!);
  });
  expect(save).toHaveBeenLastCalledWith(
    expect.any(String),
    expect.objectContaining({ autoCompactWindow: null }),
  );
});
it.each([
  ['claude-code', 'claude-sonnet-4-20250514'],
  ['zai', 'glm-4.6'],
] as const)('does not warn from an unselectable default model (%s)', (name, defaultModel) => {
  render(
    <CliProviderForm
      mode="edit"
      provider={{ ...provider, name, model: null, autoCompactWindow: 800000 }}
      metadata={{ ...meta(), name, defaultModel }}
    />,
  );
  expect(screen.queryByText(/above.*known.*window/i)).toBeNull();
});
it.each([null, 'unlisted-model'])('does not warn from a provider fallback (%s)', (model) => {
  render(
    <CliProviderForm
      mode="edit"
      provider={{ ...provider, name: 'ollama', model, autoCompactWindow: 800000 }}
      metadata={{ ...meta(), name: 'ollama', defaultModel: null, supportsModelSelection: true }}
    />,
  );
  expect(screen.queryByText(/above.*known.*window/i)).toBeNull();
});
it.each([200000, 200001])('warns only above the env model window (%i)', (value) => {
  render(
    <CliProviderForm
      mode="edit"
      provider={{ ...provider, name: 'ollama', model: 'glm-4.6', autoCompactWindow: value }}
      metadata={{ ...meta(), name: 'ollama', defaultModel: null, supportsModelSelection: true }}
    />,
  );
  expect(screen.queryByText(/above.*known.*window/i) !== null).toBe(value > 200000);
  expect(screen.queryByText(/will not compact before it/) !== null).toBe(value > 200000);
  expect(screen.queryByText(/use the model.s window instead/)).toBeNull();
});
it('warns above a 272,000-token OpenRouter catalog window', async () => {
  h.get.mockImplementation(async (path: string) =>
    path === '/cli-providers/openrouter/models'
      ? {
          models: [
            { id: 'vendor/model', name: 'Model', contextLength: 272000, supportsTools: true },
          ],
          fetchedAt: null,
          fetchError: null,
        }
      : { secrets: [] },
  );
  await act(async () => {
    render(
      <CliProviderForm
        mode="edit"
        provider={{
          ...provider,
          name: 'openrouter',
          model: 'vendor/model',
          autoCompactWindow: 300000,
        }}
        metadata={{ ...meta(), name: 'openrouter', supportsModelSelection: true }}
      />,
    );
  });
  expect(screen.getByText(/above.*known.*window.*272,000/i)).toBeTruthy();
});
it.each([359999, 360000, 360001])('warns only above 90% of a Codex model window (%i)', (value) => {
  render(
    <CliProviderForm
      mode="edit"
      provider={{ ...provider, name: 'codex', model: 'gpt-5.6-sol', autoCompactWindow: value }}
      metadata={{
        ...meta({ kind: 'config-arg', key: 'model_auto_compact_token_limit' }),
        name: 'codex',
        defaultModel: 'gpt-5.6-sol',
        supportsModelSelection: true,
      }}
    />,
  );
  expect(screen.queryByText(/Codex caps it at 90% of the model.s window/) !== null).toBe(
    value > 360000,
  );
});
it.each(['create', 'edit'] as const)(
  'refuses invalid compact settings before saving (%s)',
  async (mode) => {
    await act(async () => {
      render(
        <CliProviderForm
          mode={mode}
          provider={mode === 'edit' ? provider : undefined}
          metadata={meta()}
        />,
      );
    });
    const input = screen.getByLabelText('Auto-compact window (tokens)');
    for (const value of ['99999', '10000001', '1.5', '0']) {
      fireEvent.change(input, { target: { value } });
      // Submit directly so native number-input validation cannot mask compactSetting's throw.
      await act(async () => {
        fireEvent.submit(input.closest('form')!);
      });
      expect(
        screen.getByText(
          'Auto-compact window must be an integer from 100,000 to 10,000,000 tokens.',
        ),
      ).toBeTruthy();
      expect(h.patch).not.toHaveBeenCalled();
      expect(h.post).not.toHaveBeenCalled();
    }
  },
);
it('warns on a raw env conflict', () => {
  render(
    <CliProviderForm
      mode="edit"
      provider={{
        ...provider,
        autoCompactWindow: 800000,
        envVars: { CLAUDE_CODE_AUTO_COMPACT_WINDOW: '400000' },
      }}
      metadata={meta()}
    />,
  );
  expect(screen.getByText(/raw override.*wins/i)).toBeTruthy();
});
it('warns on a raw codex config override', () => {
  render(
    <CliProviderForm
      mode="edit"
      provider={{
        ...provider,
        name: 'codex',
        autoCompactWindow: 800000,
        cliArgs: ['-c model_auto_compact_token_limit=500000'],
      }}
      metadata={{
        ...meta({ kind: 'config-arg', key: 'model_auto_compact_token_limit' }),
        name: 'codex',
        defaultModel: 'gpt-5.6-sol',
        supportsModelSelection: true,
      }}
    />,
  );
  expect(screen.getByText(/raw override.*wins/i)).toBeTruthy();
});

const grokMeta = () => ({
  ...meta({ kind: 'env-percent', name: 'GROK_AUTO_COMPACT_THRESHOLD_PERCENT' }),
  name: 'grok' as const,
});
it.each(['create', 'edit'] as const)(
  'grok saves and clears percentage with correct visibility and bounds (%s)',
  async (mode) => {
    await act(async () => {
      render(
        <CliProviderForm
          mode={mode}
          provider={mode === 'edit' ? { ...provider, name: 'grok' } : undefined}
          metadata={grokMeta()}
        />,
      );
    });
    const input = screen.getByLabelText('Auto-compact threshold (%)');
    expect(input.getAttribute('min')).toBe('1');
    expect(input.getAttribute('max')).toBe('100');
    expect(screen.queryByLabelText('Auto-compact window (tokens)')).toBeNull();
    expect(screen.getByText(/verified with grok 1.0.94/i)).toBeTruthy();
    expect(screen.queryByText(/400,000/)).toBeNull();
    for (const [value, expected] of [
      ['1', 1],
      ['100', 100],
      ['', null],
    ] as const) {
      fireEvent.change(input, { target: { value } });
      await act(async () => {
        fireEvent.submit(input.closest('form')!);
      });
      expect(mode === 'edit' ? h.patch : h.post).toHaveBeenLastCalledWith(
        expect.any(String),
        expect.objectContaining({ autoCompactPercent: expected, autoCompactWindow: null }),
      );
    }
  },
);
it('grok initializes percentage, tracks dirty state and warns on raw override', async () => {
  const dirty = vi.fn();
  await act(async () => {
    render(
      <CliProviderForm
        mode="edit"
        provider={{
          ...provider,
          name: 'grok',
          autoCompactPercent: 80,
          envVars: { GROK_AUTO_COMPACT_THRESHOLD_PERCENT: '70' },
        }}
        metadata={grokMeta()}
        onTestBlockChange={dirty}
      />,
    );
  });
  const input = screen.getByLabelText('Auto-compact threshold (%)');
  expect((input as HTMLInputElement).value).toBe('80');
  expect(screen.getByText(/raw override.*wins/i)).toBeTruthy();
  fireEvent.change(input, { target: { value: '81' } });
  expect(dirty).toHaveBeenLastCalledWith(expect.stringContaining('Unsaved form changes'));
  fireEvent.change(input, { target: { value: '80' } });
  expect(dirty).toHaveBeenLastCalledWith(null);
});
it('grok refuses invalid percent before saving', async () => {
  await act(async () => {
    render(
      <CliProviderForm
        mode="edit"
        provider={{ ...provider, name: 'grok' }}
        metadata={grokMeta()}
      />,
    );
  });
  const input = screen.getByLabelText('Auto-compact threshold (%)');
  for (const value of ['0', '101', '1.5']) {
    fireEvent.change(input, { target: { value } });
    await act(async () => {
      fireEvent.submit(input.closest('form')!);
    });
    expect(
      screen.getByText('Auto-compact threshold must be an integer from 1 to 100 percent.'),
    ).toBeTruthy();
    expect(h.patch).not.toHaveBeenCalled();
  }
});

it.each([
  ['percent', '1.0.93', { autoCompactPercent: 80 }, true],
  ['raw env', '1.0.93', { envVars: { GROK_AUTO_COMPACT_THRESHOLD_PERCENT: '70' } }, true],
  ['verified', '1.0.94', { autoCompactPercent: 80 }, false],
  ['newer', '1.0.112', { autoCompactPercent: 80 }, false],
  ['no percent', '1.0.93', {}, false],
] as const)('warns for an unverified grok pin: %s', async (_case, cliVersion, extra, warns) => {
  await act(async () => {
    render(
      <CliProviderForm
        mode="edit"
        provider={{ ...provider, name: 'grok', cliVersion, ...extra }}
        metadata={grokMeta()}
      />,
    );
  });
  expect(screen.queryByText(/is older than 1\.0\.94/) !== null).toBe(warns);
});
it('does not warn about a claude version pin', async () => {
  await act(async () => {
    render(
      <CliProviderForm
        mode="edit"
        provider={{ ...provider, cliVersion: '1.0.93', autoCompactWindow: 400000 }}
        metadata={meta()}
      />,
    );
  });
  expect(screen.queryByText(/is older than/)).toBeNull();
});

it('shows Antigravity tokens and warns only above the model window from CLI arguments', () => {
  render(
    <CliProviderForm
      mode="edit"
      provider={{ ...provider, name: 'antigravity', autoCompactWindow: 2000000 }}
      metadata={{
        ...meta({ kind: 'env', name: 'AGY_CLI_AUTO_COMPACT_OVERRIDE' }),
        name: 'antigravity',
        defaultModel: null,
      }}
    />,
  );
  const field = screen.getByLabelText('Auto-compact window (tokens)');
  expect(screen.queryByLabelText('Auto-compact threshold (%)')).toBeNull();
  expect(screen.queryByText(/above.*known.*window/i)).toBeNull();
  fireEvent.change(screen.getByLabelText('Extra CLI arguments'), {
    target: { value: '--model claude-sonnet' },
  });
  expect(screen.getByText(/above.*known.*window.*200,000.*Haive caps/i)).toBeTruthy();
  expect(screen.queryByText(/Claude Code uses|Claude Code may not know/)).toBeNull();
  fireEvent.change(field, { target: { value: '200000' } });
  expect(screen.queryByText(/above.*known.*window/i)).toBeNull();
});

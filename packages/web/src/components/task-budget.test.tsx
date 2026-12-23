// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { TaskBudgetPanel, TaskBudgetSettings } from './task-budget';
import type { TaskBudget } from '@/lib/api-client';

const net = vi.hoisted(() => ({ get: vi.fn(), put: vi.fn(), patch: vi.fn() }));
vi.mock('@/lib/api-client', () => ({ api: net }));
const budget = (over: Partial<TaskBudget> = {}): TaskBudget => ({
  tokenLimit: 100,
  costLimitUsd: '10',
  totalTokens: 49,
  realCostUsd: '2',
  notionalCostUsd: '2.9',
  costUsd: '4.9',
  tokenBand: 0,
  costBand: 0,
  exceeded: false,
  partial: false,
  inFlightCount: 0,
  usageMissing: 0,
  unpriced: 0,
  outputUnknownCount: 0,
  unknownProviderCount: 0,
  parkedAt: null,
  ...over,
});
beforeEach(() => {
  vi.resetAllMocks();
});
afterEach(cleanup);
const panel = (value: TaskBudget | null) =>
  render(<TaskBudgetPanel taskId="t1" status="running" budget={value} onSaved={vi.fn()} />);

describe('task budget meter', () => {
  it.each([
    [24999, 25000, '99.99%'],
    [25000, 25000, '100%'],
    [25001, 25000, '100%'],
    [29, 100, '29%'],
    [57, 100, '57%'],
    [113, 100, '113%'],
    [9, 1000, '0.9%'],
    [999999999, 1000000000, '99.99%'],
    [199999999, 200000000, '99.99%'],
  ] as const)('floors token percentage text for %s / %s', (used, limit, expected) => {
    panel(budget({ totalTokens: used, tokenLimit: limit, costLimitUsd: null }));
    expect(screen.getByRole('meter').getAttribute('aria-valuetext')).toBe(expected);
    expect(screen.getByText(expected)).toBeTruthy();
  });
  it.each([
    ['9.9996', '99.99%'],
    ['10.0000', '100%'],
    ['12.5000', '125%'],
    ['2.9', '29%'],
  ])('floors USD percentage text for %s against a ten-dollar limit', (used, expected) => {
    panel(budget({ tokenLimit: null, costUsd: used, costLimitUsd: '10' }));
    expect(screen.getByRole('meter').getAttribute('aria-valuetext')).toBe(expected);
    expect(screen.getByText(expected)).toBeTruthy();
  });
  it.each([null, budget({ tokenLimit: null, costLimitUsd: null })])(
    'hides unknown or disabled budget %j',
    (value) => {
      panel(value);
      expect(screen.queryByRole('meter')).toBeNull();
      expect(screen.queryByText(/0 tokens/)).toBeNull();
    },
  );
  it.each([
    [49, 0, 'neutral'],
    [50, 50, 'amber'],
    [75, 75, 'amber'],
    [90, 90, 'orange'],
    [100, 100, 'red'],
  ] as const)('shows server band for %s percent', (used, band, tone) => {
    panel(budget({ totalTokens: used, tokenBand: band, costLimitUsd: null }));
    const meter = screen.getByRole('meter', { name: 'Token budget' });
    expect(meter.getAttribute('aria-valuenow')).toBe(String(used));
    expect(meter.querySelector('[style]')?.getAttribute('style')).toContain(`width: ${used}%`);
    expect(meter.className).toContain(`text-${tone}-`);
    expect(screen.getByText(`${used} / 100 tokens`)).toBeTruthy();
  });
  it('uses the evaluator rather than re-deriving a warning from usage', () => {
    panel(budget({ totalTokens: 100, tokenBand: 50, costLimitUsd: null }));
    expect(screen.getByRole('meter').getAttribute('aria-valuenow')).toBe('100');
    expect(screen.getByRole('meter').className).toContain('text-amber-');
    expect(screen.getByRole('meter').className).not.toContain('text-red-');
  });
  it('shows exact USD text and the independently evaluated cost band', () => {
    panel(budget({ tokenLimit: null, costLimitUsd: '1.0001', costUsd: '0.90009', costBand: 90 }));
    expect(screen.getByRole('meter', { name: 'USD budget' }).className).toContain('text-orange-');
    expect(screen.getByText('$0.90009 / $1.0001 USD')).toBeTruthy();
    expect(Number(screen.getByRole('meter').getAttribute('aria-valuenow'))).toBeCloseTo(90);
  });
  it('cuts a long USD figure to six decimals without rounding it up to the limit', () => {
    panel(budget({ tokenLimit: null, costLimitUsd: '10.0000', costUsd: '9.999999900000000026' }));
    expect(screen.getByText('$9.999999 / $10.0000 USD')).toBeTruthy();
  });
  it.each([
    [74, 50, 74],
    [89, 75, 89],
    [99, 90, 99],
    [125, 100, 100],
    [-5, 0, 0],
  ] as const)('shows actual %s percent and clamps only the bar', (used, band, clamped) => {
    panel(budget({ totalTokens: used, tokenBand: band, costLimitUsd: null }));
    const meter = screen.getByRole('meter');
    expect(meter.getAttribute('aria-valuenow')).toBe(String(clamped));
    expect(meter.getAttribute('aria-valuetext')).toBe(`${used}%`);
    expect(meter.querySelector('[style]')?.getAttribute('style')).toContain(`width: ${clamped}%`);
    expect(screen.getByText(`${used}%`)).toBeTruthy();
  });
  it('uses the USD ratio independently of its server warning band', () => {
    panel(budget({ tokenLimit: null, costUsd: '7.4000', costBand: 50 }));
    const meter = screen.getByRole('meter');
    expect(meter.getAttribute('aria-valuenow')).toBe('74');
    expect(meter.getAttribute('aria-valuetext')).toBe('74%');
    expect(meter.className).toContain('text-amber-');
  });
  it.each([false, true])(
    'running calls disclose partial live cost even when partial=%s',
    (partial) => {
      panel(budget({ partial, inFlightCount: 1 }));
      expect(screen.getByText(/running call.*tokens.*cost/i)).toBeTruthy();
    },
  );
  it('does not describe running calls for partial ended usage', () => {
    panel(budget({ partial: true, unpriced: 1 }));
    expect(screen.queryByText(/running call/i)).toBeNull();
    expect(screen.getByText(/coverage is partial/i)).toBeTruthy();
  });
  it('does not invent zero tokens when usage is unknown', () => {
    panel(budget({ totalTokens: null, tokenBand: null, partial: true }));
    expect(screen.getByText('Unknown / 100 tokens')).toBeTruthy();
    expect(screen.getByRole('meter', { name: 'Token budget' }).hasAttribute('aria-valuenow')).toBe(
      false,
    );
  });
});

describe('edit limits', () => {
  it.each(['-', '1e'])('rejects unparsable token input %s without clearing the limit', (value) => {
    panel(budget());
    fireEvent.click(screen.getByRole('button', { name: 'Edit limits' }));
    fireEvent.change(screen.getByLabelText('Token limit'), { target: { value } });
    fireEvent.click(screen.getByRole('button', { name: 'Save limits' }));
    expect(screen.getByRole('alert').textContent).toContain('Use a positive whole token limit');
    expect((screen.getByLabelText('Token limit') as HTMLInputElement).value).toBe(value);
    expect(net.patch).not.toHaveBeenCalled();
  });
  it('sends one PATCH containing both dimensions, including a cleared one', async () => {
    net.patch.mockResolvedValue({ tokenLimit: 200, costLimitUsd: null });
    const saved = vi.fn();
    render(<TaskBudgetPanel taskId="t1" status="running" budget={budget()} onSaved={saved} />);
    fireEvent.click(screen.getByRole('button', { name: 'Edit limits' }));
    fireEvent.change(screen.getByLabelText('Token limit'), { target: { value: '200' } });
    fireEvent.change(screen.getByLabelText('Cost limit (USD)'), { target: { value: '' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save limits' }));
    await waitFor(() => expect(saved).toHaveBeenCalledOnce());
    expect(net.patch.mock.calls).toEqual([
      ['/tasks/t1/budget', { tokenLimit: 200, costLimitUsd: null }],
    ]);
    expect(screen.queryByRole('dialog')).toBeNull();
  });
  it('allows enabling a budget when both dimensions are off', () => {
    panel(budget({ tokenLimit: null, costLimitUsd: null }));
    fireEvent.click(screen.getByRole('button', { name: 'Edit limits' }));
    expect(screen.getByRole('dialog')).toBeTruthy();
  });
  it.each(['completed', 'cancelled', 'failed'])(
    'renders nothing for a %s task without limits',
    (status) => {
      const view = render(
        <TaskBudgetPanel
          taskId="t1"
          status={status}
          budget={budget({ tokenLimit: null, costLimitUsd: null })}
          onSaved={vi.fn()}
        />,
      );
      expect(view.container.innerHTML).toBe('');
    },
  );
  it('renders nothing for a dead task without limits', () => {
    const view = render(
      <TaskBudgetPanel
        taskId="t1"
        status="running"
        deadAt="2026-12-16T00:00:00Z"
        budget={budget({ tokenLimit: null, costLimitUsd: null })}
        onSaved={vi.fn()}
      />,
    );
    expect(view.container.innerHTML).toBe('');
  });
  it('keeps the hold banner and Edit limits on a held task without limits', () => {
    render(
      <TaskBudgetPanel
        taskId="t1"
        status="running"
        budgetParkedAt="2026-12-16T00:00:00Z"
        budget={budget({ tokenLimit: null, costLimitUsd: null })}
        onSaved={vi.fn()}
      />,
    );
    expect(screen.getByRole('status').textContent).toContain('held at its budget');
    expect(screen.getByRole('button', { name: 'Edit limits' })).toBeTruthy();
  });
  it('keeps the meter on a finished task with limits', () => {
    render(<TaskBudgetPanel taskId="t1" status="completed" budget={budget()} onSaved={vi.fn()} />);
    expect(screen.getByRole('region', { name: 'Task budget' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Edit limits' })).toBeNull();
  });
  it('closes on Escape without saving', () => {
    panel(budget());
    fireEvent.click(screen.getByRole('button', { name: 'Edit limits' }));
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(net.patch).not.toHaveBeenCalled();
  });
  it('resets the dialog when budget figures become unavailable', () => {
    const props = { taskId: 't1', status: 'running', onSaved: vi.fn() };
    const view = render(<TaskBudgetPanel {...props} budget={budget()} />);
    fireEvent.click(screen.getByRole('button', { name: 'Edit limits' }));
    view.rerender(<TaskBudgetPanel {...props} budget={null} />);
    expect(screen.queryByRole('dialog')).toBeNull();
    view.rerender(<TaskBudgetPanel {...props} budget={budget()} />);
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(net.patch).not.toHaveBeenCalled();
  });
  it.each(['completed', 'cancelled', 'failed'])(
    'resets the dialog when task becomes %s',
    (status) => {
      const props = { taskId: 't1', budget: budget(), onSaved: vi.fn() };
      const view = render(<TaskBudgetPanel {...props} status="running" />);
      fireEvent.click(screen.getByRole('button', { name: 'Edit limits' }));
      view.rerender(<TaskBudgetPanel {...props} status={status} />);
      expect(screen.queryByRole('dialog')).toBeNull();
      expect(screen.queryByRole('button', { name: 'Edit limits' })).toBeNull();
      view.rerender(<TaskBudgetPanel {...props} status="running" />);
      expect(screen.queryByRole('dialog')).toBeNull();
      expect(net.patch).not.toHaveBeenCalled();
    },
  );
  it('keeps API failures inline and preserves the edit', async () => {
    net.patch.mockRejectedValue(new Error('Save refused'));
    panel(budget());
    fireEvent.click(screen.getByRole('button', { name: 'Edit limits' }));
    fireEvent.click(screen.getByRole('button', { name: 'Save limits' }));
    expect(await screen.findByText('Save refused')).toBeTruthy();
    expect(screen.getByRole('dialog')).toBeTruthy();
  });
});

describe('settings defaults', () => {
  it.each(['-', '1e'])(
    'rejects unparsable default token input %s without clearing it',
    async (value) => {
      net.get.mockResolvedValue({ tokenLimit: 500, costLimitUsd: '2.5000' });
      render(<TaskBudgetSettings />);
      await screen.findByLabelText('Token limit');
      fireEvent.change(screen.getByLabelText('Token limit'), { target: { value } });
      fireEvent.click(screen.getByRole('button', { name: 'Save defaults' }));
      expect(screen.getByRole('alert').textContent).toContain('Use a positive whole token limit');
      expect((screen.getByLabelText('Token limit') as HTMLInputElement).value).toBe(value);
      expect(net.put).not.toHaveBeenCalled();
    },
  );
  it('loads and replaces both defaults, then clears both with nulls', async () => {
    net.get.mockResolvedValue({ tokenLimit: 500, costLimitUsd: '2.5000' });
    net.put.mockImplementation(async (_path, body) => body);
    render(<TaskBudgetSettings />);
    await waitFor(() =>
      expect((screen.getByLabelText('Token limit') as HTMLInputElement).value).toBe('500'),
    );
    expect(net.get).toHaveBeenCalledWith('/user-settings/task-budget');
    expect(screen.getByText(/tasks created afterwards/i)).toBeTruthy();
    fireEvent.change(screen.getByLabelText('Cost limit (USD)'), { target: { value: '3.2500' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save defaults' }));
    await waitFor(() =>
      expect(net.put).toHaveBeenCalledWith('/user-settings/task-budget', {
        tokenLimit: 500,
        costLimitUsd: '3.2500',
      }),
    );
    await screen.findByText('Budget defaults saved.');
    fireEvent.change(screen.getByLabelText('Token limit'), { target: { value: '' } });
    fireEvent.change(screen.getByLabelText('Cost limit (USD)'), { target: { value: '' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save defaults' }));
    await waitFor(() =>
      expect(net.put).toHaveBeenLastCalledWith('/user-settings/task-budget', {
        tokenLimit: null,
        costLimitUsd: null,
      }),
    );
  });
  it('shows a load failure without offering a save over unknown defaults', async () => {
    net.get.mockRejectedValue(new Error('Defaults unavailable'));
    render(<TaskBudgetSettings />);
    expect(await screen.findByText('Defaults unavailable')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Save defaults' })).toBeNull();
  });
});

describe('invalid budget inputs', () => {
  it.each([
    ['Token limit', '-1'],
    ['Token limit', '1.5'],
    ['Cost limit (USD)', '-1'],
    ['Cost limit (USD)', '1.00001'],
  ])('shows the schema error in the dialog for %s=%s', (label, value) => {
    panel(budget());
    fireEvent.click(screen.getByRole('button', { name: 'Edit limits' }));
    fireEvent.change(screen.getByLabelText(label), { target: { value } });
    fireEvent.click(screen.getByRole('button', { name: 'Save limits' }));
    expect(screen.getByRole('alert').textContent).toContain('Use a positive whole token limit');
    expect(screen.getByRole('dialog')).toBeTruthy();
    expect((screen.getByLabelText(label) as HTMLInputElement).value).toBe(value);
    expect(net.patch).not.toHaveBeenCalled();
  });
  it.each([
    ['Token limit', '-1'],
    ['Token limit', '1.5'],
    ['Cost limit (USD)', '-1'],
    ['Cost limit (USD)', '1.00001'],
  ])('shows the schema error in settings for %s=%s', async (label, value) => {
    net.get.mockResolvedValue({ tokenLimit: 500, costLimitUsd: '2.5000' });
    render(<TaskBudgetSettings />);
    await screen.findByLabelText(label);
    fireEvent.change(screen.getByLabelText(label), { target: { value } });
    fireEvent.click(screen.getByRole('button', { name: 'Save defaults' }));
    expect(screen.getByRole('alert').textContent).toContain('Use a positive whole token limit');
    expect((screen.getByLabelText(label) as HTMLInputElement).value).toBe(value);
    expect(net.put).not.toHaveBeenCalled();
    expect(screen.queryByText('Budget defaults saved.')).toBeNull();
  });
});

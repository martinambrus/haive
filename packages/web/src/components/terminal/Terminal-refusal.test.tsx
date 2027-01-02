// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Terminal } from './Terminal';
import { InteractiveShell } from './InteractiveShell';

const h = vi.hoisted(() => ({ writeln: vi.fn(), get: vi.fn() }));

vi.mock('@xterm/xterm', () => ({
  Terminal: class {
    rows = 24;
    cols = 80;
    loadAddon() {}
    attachCustomKeyEventHandler() {}
    open() {}
    refresh() {}
    focus() {}
    onData() {
      return { dispose() {} };
    }
    writeln = h.writeln;
    write() {}
    dispose() {}
  },
}));
vi.mock('@xterm/addon-fit', () => ({
  FitAddon: class {
    fit() {}
  },
}));
vi.mock('@xterm/addon-web-links', () => ({ WebLinksAddon: class {} }));
vi.mock('@xterm/addon-clipboard', () => ({ ClipboardAddon: class {} }));
vi.mock('@/lib/api-client', () => ({
  api: { get: h.get },
  apiWebSocketUrl: (path: string) => `ws://localhost${path}`,
}));
vi.mock('@/lib/terminal-wheel', () => ({ attachWheelScroll: () => () => {} }));
const attach = () => () => {};
vi.mock('@/lib/use-terminal-copy', () => ({
  useTerminalCopy: () => ({ attach, copy: vi.fn(), hasSelection: false, copied: false }),
}));
vi.mock('@/lib/use-pending-cli-copy', () => ({
  usePendingCliCopy: () => ({ pendingChars: null }),
}));

class FakeWebSocket {
  static OPEN = 1;
  static instances: FakeWebSocket[] = [];
  readyState = 1;
  onmessage: ((event: { data: string }) => void) | null = null;
  onclose: ((event: { code: number; reason: string }) => void) | null = null;
  onerror: (() => void) | null = null;
  constructor(_url: string) {
    FakeWebSocket.instances.push(this);
  }
  send() {}
  close() {}
}
beforeEach(() => {
  FakeWebSocket.instances = [];
  h.get.mockResolvedValue({ status: 'ready' });
  vi.stubGlobal('WebSocket', FakeWebSocket);
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      disconnect() {}
    },
  );
  vi.stubGlobal('requestAnimationFrame', () => 1);
  vi.stubGlobal('cancelAnimationFrame', () => {});
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

const messages: Array<[number, string]> = [
  [4420, 'The container is not running. Start it before opening the terminal.'],
  [4421, 'The container has no Docker binding. Recreate it before opening the terminal.'],
  [4422, 'The task has ended. Its terminal is disabled.'],
  [
    4423,
    'Terminals are unavailable for read-only local repositories. Import a writable copy to use a terminal.',
  ],
  [4424, 'The repository is not ready. Wait until it is ready before opening the terminal.'],
  [
    4426,
    'Repository sessions stopped for a checkout rebuild. Reopen after the repository is ready.',
  ],
  [4425, 'The CLI provider is disabled. Enable it before opening a terminal.'],
];
describe.each([
  ['Terminal', () => <Terminal containerId="container" />],
  ['InteractiveShell task', () => <InteractiveShell taskId="task" cliProviderId="provider" />],
  [
    'InteractiveShell repo',
    () => <InteractiveShell scope="repo" repositoryId="repo" cliProviderId="provider" />,
  ],
] as const)('%s refusal display', (_name, element) => {
  it.each(messages)('shows a specific sentence for close code %s', (code, message) => {
    render(element());
    const ws = FakeWebSocket.instances[0]!;
    act(() => ws.onclose?.({ code, reason: 'untrusted reason' }));
    const prose = screen.getByText(message);
    expect(prose).toBeTruthy();
    const row = screen.getByText('error').parentElement!;
    expect(row.lastElementChild?.tagName).toBe('SPAN');
    expect(row.lastElementChild?.querySelector('div, p, pre')).toBeNull();
    expect(screen.getByText('error')).toBeTruthy();
    expect(screen.queryByText('untrusted reason')).toBeNull();
  });
  it('keeps transport errors generic for unknown close codes', () => {
    render(element());
    const ws = FakeWebSocket.instances[0]!;
    act(() => {
      ws.onerror?.();
      ws.onclose?.({ code: 1006, reason: '' });
    });
    expect(screen.getByText('websocket error')).toBeTruthy();
    expect(screen.getByText('error')).toBeTruthy();
  });
  it('ignores a refusal after unmount', () => {
    const view = render(element());
    const ws = FakeWebSocket.instances[0]!;
    view.unmount();
    h.writeln.mockClear();
    act(() => ws.onclose?.({ code: 4420, reason: '' }));
    expect(h.writeln).not.toHaveBeenCalled();
  });
});

it('offers explicit terminal reopen only after ready and never reconnects automatically after rebuild', async () => {
  vi.useFakeTimers();
  h.get.mockResolvedValue({ status: 'cloning' });
  render(<InteractiveShell scope="repo" repositoryId="repo" cliProviderId="provider" />);
  await act(async () => FakeWebSocket.instances[0]!.onclose?.({ code: 4426, reason: 'untrusted' }));
  expect(
    (screen.getByRole('button', { name: 'Reopen terminal' }) as HTMLButtonElement).disabled,
  ).toBe(true);
  h.get.mockResolvedValue({ status: 'ready' });
  await act(() => vi.advanceTimersByTimeAsync(2500));
  expect(FakeWebSocket.instances).toHaveLength(1);
  fireEvent.click(screen.getByRole('button', { name: 'Reopen terminal' }));
  expect(FakeWebSocket.instances).toHaveLength(2);
});

it('shows image build progress until the shell connects', () => {
  vi.useFakeTimers();
  render(<InteractiveShell taskId="task" cliProviderId="provider" />);
  const ws = FakeWebSocket.instances[0]!;
  act(() => ws.onmessage?.({ data: JSON.stringify({ type: 'building' }) }));
  expect(screen.getByText('Building shell image')).toBeTruthy();
  act(() =>
    ws.onmessage?.({ data: JSON.stringify({ type: 'connected', containerName: 'shell' }) }),
  );
  expect(screen.queryByText('Building shell image')).toBeNull();
  expect(screen.getByText('connected')).toBeTruthy();
});

it('drops the previous container name while switching and after a refused switch', () => {
  vi.useFakeTimers();
  const view = render(<InteractiveShell taskId="task" cliProviderId="first" />);
  const first = FakeWebSocket.instances[0]!;
  const connected = { data: JSON.stringify({ type: 'connected', containerName: 'first-shell' }) };
  act(() => first.onmessage?.(connected));
  expect(screen.getByText('first-shell')).toBeTruthy();

  view.rerender(<InteractiveShell taskId="task" cliProviderId="second" />);
  const second = FakeWebSocket.instances[1]!;
  act(() => first.onmessage?.(connected));
  expect.soft(screen.queryByText('first-shell')).toBeNull();
  act(() => second.onclose?.({ code: 4425, reason: '' }));
  expect(screen.getByText('error')).toBeTruthy();
  expect(screen.queryByText('first-shell')).toBeNull();
});

it('reports a disabled provider only for the current socket and only by close code', () => {
  const refresh = vi.fn();
  const shell = (id: string) => (
    <InteractiveShell taskId="task" cliProviderId={id} onProviderDisabled={refresh} />
  );
  const view = render(shell('first'));
  view.rerender(shell('second'));
  act(() => FakeWebSocket.instances[0]!.onclose?.({ code: 4425, reason: '' }));
  act(() => FakeWebSocket.instances[1]!.onclose?.({ code: 1011, reason: 'provider disabled' }));
  expect(refresh).not.toHaveBeenCalled();
  view.rerender(shell('third'));
  act(() => FakeWebSocket.instances[2]!.onclose?.({ code: 4425, reason: '' }));
  expect(refresh).toHaveBeenCalledOnce();
});

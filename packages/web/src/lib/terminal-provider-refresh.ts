export const TERMINAL_PROVIDER_WAIT_MS = 3_000;

// Only bound the wait to open the shell. A late response can still update the provider list.
export function waitForTerminalProviders(
  refresh: () => Promise<void>,
  onReady: () => void,
  timeoutMs = TERMINAL_PROVIDER_WAIT_MS,
): () => void {
  let active = true;
  const finish = () => {
    if (!active) return;
    active = false;
    clearTimeout(timer);
    onReady();
  };
  const timer = setTimeout(finish, timeoutMs);
  void refresh().then(finish, finish);
  return () => {
    active = false;
    clearTimeout(timer);
  };
}

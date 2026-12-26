// noVNC logs `console.error("Failed when connecting: Connection closed (code: 1006)")` whenever
// its WebSocket closes abnormally (RFC 6455 code 1006) — the api gating the bridge during a
// runtime cold-boot, or the desktop VNC blipping. BrowserVncPanel handles that reconnect itself
// (it shows "Starting…" and keeps retrying, or surfaces a Retry button), so the line is benign
// churn — but the Next.js dev overlay surfaces every console.error as a page-level "Console
// Error", making a handled reconnect look like a crash.
//
// The api also closes with BROWSER_VNC_CLOSE_CODES.BOOT_FAILED when the app failed to boot, which
// the panel words itself; noVNC logs that close the same way.
//
// Drop ONLY those two noVNC close logs, keyed on the STABLE close code (RFC-6455 `1006`, or ours)
// plus noVNC's "Connection closed" text, so no other console.error is ever hidden. Fail-safe: if the
// message shape ever changes, the guard simply stops matching and the log reappears (it never
// swallows an unrelated error). Installed once and idempotent; runs in the browser only.
import { BROWSER_VNC_CLOSE_CODES } from '@haive/shared/constants';

let installed = false;

export function suppressNovncCloseLog(): void {
  if (installed || typeof window === 'undefined') return;
  installed = true;
  const original = console.error.bind(console);
  console.error = (...args: unknown[]): void => {
    const first = args[0];
    if (
      typeof first === 'string' &&
      first.includes('Connection closed') &&
      (first.includes('1006') || first.includes(`(code: ${BROWSER_VNC_CLOSE_CODES.BOOT_FAILED}`))
    ) {
      return; // noVNC close the VNC panel already handles
    }
    original(...args);
  };
}

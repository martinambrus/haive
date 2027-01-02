# Task browser

`BrowserVncPanel` relies on noVNC's canvas keyboard handler to cancel and forward
input while the canvas is focused. Reserved outer-browser shortcuts (Ctrl+W,
Ctrl+Tab and similar) require real browser fullscreen, not the Maximize overlay.
`keyboard-fullscreen.ts` requests `requestFullscreen({ keyboardLock: 'browser' })`
for Firefox 151+ and Safari; Chromium additionally uses `navigator.keyboard.lock()`.
Fullscreen includes the panel controls so Exit fullscreen stays reachable when
Escape is forwarded; holding Escape is the browser's escape hatch. Entry focuses
the RFB canvas, including reconnects in fullscreen. Exit, hide, auto-collapse and
unmount release any owned Chromium lock. A denied capture request is shown to the
user without disconnecting VNC. Never add a page-wide shortcut handler or emit
duplicate RFB key events: noVNC handles layout, modifiers and key releases itself.
Older browsers can ignore the fullscreen option, so entering fullscreen alone does
not prove capture is available.

`/settings/keyboard-test` uses the same fullscreen helper without a VNC connection.
Its focused capture area records only the last 80 keydown/keyup events in memory
(key, physical code, modifiers, cancellation and repeat); it sends nothing to the
server. Compare physical input through RustDesk with input directly at the PC to
isolate interception before the page. Synthetic browser automation can verify DOM
delivery and RFB forwarding, but cannot establish whether RustDesk or OS/browser
reserved shortcuts deliver physical events. References: [Fullscreen keyboard
locking](https://developer.mozilla.org/en-US/docs/Web/API/Element/requestFullscreen#keyboard_locking),
[Mozilla's Ctrl+Tab fix](https://bugzilla.mozilla.org/show_bug.cgi?id=2034292).

One browser per task, one TAB per agent. Every sandboxed CLI of a task gets the same `--browser-url` (`resolvers.ts` probes the runner once per invocation), and chrome-devtools-mcp selects `pages[0]` on connect — so N concurrent agents drive ONE tab unless told otherwise. They are told otherwise by `BROWSER_TAB_DISCIPLINE` (`sandbox/mcp-surface.ts`), which rides the MCP surface block and therefore reaches every browser-capable dispatch: llm, mining (`08d-adversarial-qa`, the only fan-out keeping the full surface) and `dag_parallel` coders. `isolatedContext` is banned there rather than unmentioned — it is the obvious-looking way to isolate and it starts a fresh cookie jar, discarding the one deterministic app login `_app-auth.ts` performs per task. Tab 0 is the human's view: `browser-probe-connect.js` and `browser-login.js` both reuse `pages[0]` and bring it to front. A per-agent headless browser is NOT the alternative — it cannot reach a `*.ddev.site` or app-runner URL from the cli-exec sandbox, and carries no login. Agents killed before their `close_page` are swept by `closeExtraBrowserTabs` (`browser-close-extra-tabs.js`) at the mining and DAG barriers ONLY, never at browser bring-up, which runs while a human may have tabs open. The tab it keeps is the one RECORDED as the human's (`browser-human-tab.js`, written by `browser-probe-connect.js`/`browser-login.js` at the moment they `bringToFront()` a tab, read back as a CDP `Target.getTargetInfo` id), never inferred from the tabs. Three inference attempts have been MEASURED lying: `browser.pages()` is not creation order (two probes minutes apart put the newest tab at index 0 and then the oldest, so an early keep-`pages[0]` version closed the app tab the human was watching), `/json/list` is a third order again, and `document.visibilityState` — which replaced them — reported `visible` for BOTH tabs of a two-tab window (identical `windowId` and bounds), along with `document.hidden` false, `hasFocus()` true, animation frames and screencast frames, so the sweep failed safe and closed nothing on exactly the runners that leak. No record, an unreadable one, or a recorded tab that is no longer open still closes NOTHING; a leaked tab costs memory, closing the wrong one costs work. The launch script also restores puppeteer's three anti-backgrounding switches, since with a tab per agent all but one are always in the background — the likeliest reason no page-side signal separates them any more.

The worker's 08a comparison probe is the exception to the shared login. Each side
opens a background tab in a fresh context and closes that context on exit. The probe
leaves the recorded human tab and its cookies alone. It allows just the requested
same-origin main-document GET, blocks redirects and subrequests, and disables page
scripts. The path, query and fragment follow the request to the replay origin. The
worker checks for comparison support before invocation because an older script would
navigate the human tab. An unsupported probe or a request requiring login leaves the
repair decision unchanged.

The same barrier RESTORES THE WINDOW, and Gate 2's bring-up does it again before the human looks (`browser-restore-window.js`, `restoreRunnerBrowserWindow`/`restoreAppRunnerBrowserWindow`). `resize_page` is not viewport emulation: MEASURED in the shipped chrome-devtools-mcp 1.7.0 bundle it un-maximizes the OS window and then sets its bounds so the CONTENT matches, so 08a's deterministic 1280x800 outlives the MCP session — three live runners were sitting at 1280x887 on a 1920x1080 screen. The agents cannot undo it and are not asked to: `resize_page` takes a CONTENT size and there is no window-state tool, so the screen size overshoots the display, and one window serves every agent's tab, so a per-agent restore would resize a sibling mid-screenshot. Restore target is the screen read from the page, NOT the 1920x1080 literal in `start-browser-desktop.sh` and not the launch geometry (Chrome offsets that by 10,10, which would hang 20px off two edges). Chrome settles at 1919x1079 for a 1920x1080 request, so the skip test asks whether the window COVERS the screen rather than matching it, or every barrier would rewrite identical bounds.

**Which address 08a and Gate 2 open.** The first 08a setup uses any presets from the task type or `06-run-config`. Completing setup saves the chosen mode and page as the task's 08a preset, so later rounds and same-round Retries start with that choice. Auto-continue uses it on later rounds, while Retry still pauses for edits. A Save at a `06-run-config` Retry offers that saved mode and writes whatever the person leaves there back over it. The form offers the saved mode only while it is available. The page moves with the runner if it used the offered origin (an untouched `http://localhost` placeholder is not remembered). 08a resolves the page against the current runner for desktop navigation, both tester prompts and the health probe. Gate 2 keeps the page, query and fragment from 08a's browser check result, even if the router port changed again. `liveAppUrl` uses the DDEV runner's current `primary_url`, since that port moves with the browser access setting, or the app runner's internal address. The address `08a-browser-setup` offered moves with the runner. DDEV also treats portless `localhost` as a placeholder over HTTP and HTTPS. Other hosts and service ports stay as typed. In interactive and direct mode `08a-browser-verify` is skipped, so the address typed at `08a-browser-setup` (its output, not its detect) is the recorded one, on the DDEV runner and on the app runner alike.

An app that failed to boot ends the wait for the in-app browser. The bridge's ensure job completes
with `bootFailure`, so the api accepts the upgrade and closes it with `BROWSER_VNC_CLOSE_CODES.BOOT_FAILED`
(4430) and the reason, cut to the 123 bytes a close frame holds. The panel stops reconnecting on that
code, since every reconnect would boot the broken app again, and offers Try again; hiding and showing
it, or reloading the page, is one more boot. A wait that did not finish is still a 503, which the panel
retries.

**Run app follows the browser access setting.** At `99-run-app-ready`, a direct choice in
`98-choose-view` also needs `resolveTaskDirectAccess`, just as at the workflow gates. If direct
access is off, the step starts the in-app desktop and opens the app there. Run app and the
workflow gates retain the direct choice (`directChosen`) separately from the permission at
detect time (`directAccess`). Older forms use `directAccess` for both. While a form is open,
`useBrowserDirectAccess` switches a direct choice to VNC when access is off. The fallback
omits the saved app and Mailpit addresses because their published ports can change.
Run app keeps Mailpit available. The bridge can retry a failed ensure, start a missing desktop and navigate to the live
address. The direct panel returns when access resumes, even if it was off at detect time.
When the commit review reopens, Run app checks whether Chromium is still running, keeping the current page if it is and reopening the app if the check fails.
It restarts the desktop only if the first start failed or Chromium is no longer running.

A repository checkout replacement stops the runtime and its browser transport. The panel's
checkout-session boundary notices the replacement epoch, including a fast rebuild between polls,
and requires explicit Reopen after ready. VNC upgrades carry the accepted epoch in their query
and recheck it before a reachable-desktop reuse and after a cold ensure. Ordinary reconnects with
an unchanged epoch retain the existing live-desktop fast path and do not navigate the browser.

The repository's app login is typed only where it was entered for. `browser-login.js` types the stored
username and password into `appAuth.loginUrl`, and the runner's Chromium reaches external hosts
(MEASURED: it loaded `https://example.com`; the egress gateway covers CLI sandboxes only). So a tooling
save that moves the login page to another origin while a stored username or password is neither typed
again nor cleared is refused 400 `app_login_origin`; a config saved again after it was removed counts
as moved. The api keeps only a complete config, so the web refuses to send a username or password while
a field of it is blank: a login stored with no page is asked for again. `browser-login.js` types and
submits only while the page is on `loginUrl`'s origin, or the same host upgraded from http to https; a
redirect anywhere else, an SSO page on another host included, fails the login with the origin it moved
to, so such a page has to be the configured one.

The desktop's Chromium checks certificates. `start-browser-desktop.sh` imports mkcert's CA into the
runner user's NSS database before it starts Chromium (MEASURED on Chromium 156: `mkcert -install`
creates no NSS database, so without the import a DDEV site is refused), and
`--allow-insecure-localhost` covers an app that serves localhost with a certificate of its own. Every
other invalid certificate is refused. `browser-check.js`, the headless page check, imports the same CA
before it launches and takes the same localhost allowance; it types nothing.

'use client';
import { TaskActionNotice } from '@/components/task-action-notice';
import { randomUuid } from '@/lib/random-uuid';
import type { TaskActionNotice as ActionNotice } from '@/lib/task-state';

import { memo, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { Terminal as XTerm } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import { WebLinksAddon } from '@xterm/addon-web-links';
import { ClipboardAddon } from '@xterm/addon-clipboard';
import '@xterm/xterm/css/xterm.css';
import { restoreSteers, type RestoredSteer } from '@/lib/steer-history';
import { stopResultNotice } from '@/lib/task-state';
import {
  api,
  apiWebSocketUrl,
  type StopActivityResult,
  type StoredCleanTranscript,
  type TaskEvent,
} from '@/lib/api-client';
import {
  appendModelText,
  appendUserTurn,
  applySteerFrame,
  buildReplayTranscript,
  hasModelText,
  markPendingUnconsumed,
  markSteerConsumed,
  type SteerStatus,
  type TranscriptSegment,
} from '@/lib/clean-transcript';
import { attachWheelScroll } from '@/lib/terminal-wheel';
import { copyTerminalSelection } from '@/lib/terminal-copy';
import { usePendingCliCopy } from '@/lib/use-pending-cli-copy';
import { stripDel } from '@/lib/terminal-sanitize';
import { describeRetry, describeStall, isStalled, type CliRetryInfo } from '@/lib/stream-health';
import { MarkdownView } from '@/components/markdown/markdown-view';
import { InlineMarkdown } from '@/components/markdown/inline-markdown';

type ConnectionState = 'connecting' | 'connected' | 'closed' | 'error';
type TerminalTab = 'clean' | 'raw';

interface CliStreamViewerProps {
  invocationId: string;
  taskId: string;
  /** UUID of the task_steps row this terminal belongs to. Used to restore the steer
   *  history on remount; without it the list simply starts empty, as it always did. */
  stepRowId?: string;
  /** Called when the CLI stream ends (exit frame received). The page uses
   *  this to switch back to the Steps tab automatically. */
  onExit?: (code: number) => void;
  fill?: boolean;
  /** Override the default 600px height for inline embedding. */
  height?: string;
  /** When provided, render this output statically (no WebSocket, no Cancel
   *  button). Used to replay an ended invocation's persisted stream_log from
   *  cli_invocations.stream_log without keeping a stream alive past the
   *  Redis-stream 600s expiry. */
  staticOutput?: string;
  /** Final exit code annotation for static replays (rendered in cyan after
   *  the buffered output). Ignored when staticOutput is unset. */
  staticExitCode?: number | null;
  /** Persisted model prose for the Clean tab on replay (cli_invocations.raw_output).
   *  Ignored for live runs, which accumulate prose from `text` stream frames. */
  staticCleanOutput?: string;
  /** Persisted ordered transcript for the Clean tab on replay
   *  (cli_invocations.clean_transcript): the same prose split into turns, with each mid-run
   *  steer at the position it was injected. Null/absent on every invocation that ran before
   *  the column existed, which falls back to `staticCleanOutput` plus the steers restored from
   *  task events. Ignored for live runs, which build the list from stream frames. */
  staticCleanTranscript?: StoredCleanTranscript | null;
  /** Size of this invocation's dispatched prompt, for the collapsed "initial prompt" turn's
   *  label. The prompt itself is fetched only if someone expands it. */
  promptChars?: number;
  /** Whether this invocation produces parsed model prose. False for
   *  subagent_sequential (its rawOutput is a JSON trace, not prose) — those
   *  panels render raw-only with no tab bar. Defaults to true. */
  cleanSupported?: boolean;
  /** Chat-column mode for the split view: parsed prose only — no status header, no
   *  steer/cancel controls, no tab bar. The xterm panel stays mounted but hidden (the
   *  same thing the Clean tab already does), so the stream plumbing is untouched, and
   *  both Raw auto-switch effects are skipped: with no tab bar and no raw panel, a
   *  switch to Raw would leave the column silently blank. Defaults to false. */
  cleanOnly?: boolean;
  /** The invocation's own `started_at`, live from the caller's poll. `null` means the run is
   *  QUEUED — enqueued, no slot yet — which is the one state where silence proves nothing: the
   *  CLI has not been launched, so there is nothing to be stalled. Gated on this column and not
   *  on any message, exactly as invocationBanner (lib/step-banners) splits queued from running.
   *  Undefined when the caller has no row to read; the health badge then behaves as before.
   *  It also gates the steer box, which is shown only once this is set. */
  startedAt?: string | null;
}

const KEEPALIVE_INTERVAL_MS = 30_000;
// Frames that prove the CLI itself is alive, and so re-arm the stall clock. `pong` is
// excluded on purpose: it is the API answering our own keepalive ping, so a dead CLI on a
// healthy socket would look busy forever. `error` is excluded too — the stream giving up is
// not the CLI producing output. `connected` is handled separately: it carries the silence that
// preceded this socket rather than proving anything about now.
const STALL_CLOCK_FRAMES = new Set(['output', 'retry', 'retry_resolved', 'steer_consumed', 'exit']);
// How often the stall verdict is recomputed. Well below the threshold itself, and it only
// re-renders when the displayed minute count actually changes.
const STALL_POLL_MS = 15_000;

/** A server-sent elapsed duration, floored at 0. Anything unparseable means "just now". */
function elapsedMs(value: unknown): number {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : 0;
}
// How long the Clean tab may stay empty during a live run before we auto-switch the
// user to the Raw tab. Ollama-class models stream thinking/assistant frames (which
// land in Raw) and may not emit the first parsed `text` frame for a long time,
// leaving an empty Clean tab looking frozen even though the model is working.
const RAW_AUTOSWITCH_IDLE_MS = 30_000;

// How close to the bottom (px) the Clean tab must be for auto-scroll to stay
// engaged. Above this gap we treat the user as having scrolled up to read and
// stop pinning to the latest output until they scroll back to the bottom.
const CLEAN_STICK_THRESHOLD_PX = 24;

// A steer's status note. The glyph beside a turn carries the state and its tooltip carries
// the reason, but a tooltip is not discoverable — so every ambiguous state also says what it
// is in words. Deliberately NOT `consumed`: a green tick above the prose that answers it needs
// no caption, and captioning the happy path would put a status line on every turn.
const STEER_STATUS_NOTE: Record<SteerStatus, string> = {
  sent: 'queued — applies at the next tool call',
  consumed: '',
  unconsumed: 'the run ended before this was applied',
  error: 'not delivered',
  historical: 'outcome not recorded',
};

export function CliStreamViewer({
  invocationId,
  taskId,
  stepRowId,
  onExit,
  fill = false,
  height,
  staticOutput,
  staticExitCode,
  staticCleanOutput,
  staticCleanTranscript,
  promptChars,
  cleanSupported = true,
  cleanOnly = false,
  startedAt,
}: CliStreamViewerProps) {
  const isReplay = staticOutput !== undefined;
  // Suppress the "Loading…" overlay once any byte has been written to xterm.
  // For live runs that means the first output frame; for replays it means
  // the static dump completed (an empty replay still flips this so the
  // overlay doesn't linger on a 0-byte invocation). Drives the centered
  // placeholder rendered absolutely over the terminal mount node.
  const [hasOutput, setHasOutput] = useState(false);
  const {
    provider: cliClipboard,
    pendingChars: cliPendingChars,
    copied: cliCopied,
    copyPending,
  } = usePendingCliCopy();
  const mountRef = useRef<HTMLDivElement | null>(null);
  const [state, setState] = useState<ConnectionState>('connecting');
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [cancelling, setCancelling] = useState(false);
  const [cancelError, setCancelError] = useState<string | null>(null);
  const [cancelNotice, setCancelNotice] = useState<ActionNotice | null>(null);
  // Mid-run steering: enabled only when the connected frame reports this
  // invocation is steerable. The text is delivered to the running CLI's stdin
  // and applied at its next tool-call boundary.
  const [steerable, setSteerable] = useState(false);
  const [restoredSteers, setRestoredSteers] = useState<RestoredSteer[]>([]);

  // Restore what THIS invocation was steered with — for a LEGACY replay only.
  //
  // A live run needs nothing: the worker publishes a `steer` frame the moment it writes to
  // stdin and the API replays the stream from id 0, so a terminal reopened mid-run gets every
  // steer back IN POSITION, which is strictly better than the flat list this ever produced.
  // A replay whose row carries a transcript already has its user turns. So this is the one
  // case left — a run that finished before the transcript column existed — and gating it here
  // also drops an events fetch from every live terminal mount, eight of them on a fan-out step.
  useEffect(() => {
    if (!stepRowId || !isReplay || staticCleanTranscript != null) return;
    let cancelled = false;
    void api
      .get<{ events: TaskEvent[] }>(`/tasks/${taskId}/events?type=steering.nudge`)
      .then((data) => {
        if (cancelled) return;
        setRestoredSteers(restoreSteers(data.events, stepRowId, invocationId));
      })
      .catch(() => {
        // History is a convenience; a terminal that cannot fetch it still works.
      });
    return () => {
      cancelled = true;
    };
  }, [taskId, stepRowId, invocationId, isReplay, staticCleanTranscript]);
  const onExitRef = useRef(onExit);

  // Tabbed view: Clean (parsed model prose) is the default; Raw is the original
  // xterm byte stream. The transcript accumulates live `text` and `steer` frames; on replay
  // it is rebuilt from the persisted transcript (or staticCleanOutput). When cleanSupported is false we
  // render raw-only (no tabs) — unchanged from the pre-tabs behavior.
  const [tab, setTab] = useState<TerminalTab>('clean');
  // The live transcript: model prose interleaved with the user's own turns, in the order they
  // happened. On replay this is rebuilt from the persisted column instead (see `transcript`).
  const [segments, setSegments] = useState<TranscriptSegment[]>([]);
  // True once the user clicks either tab on this terminal. Disables all auto-switching
  // for the rest of this terminal's life — a manual choice always wins. Resets per
  // terminal because each invocation mounts a fresh CliStreamViewer (keyed by id).
  const [userPickedTab, setUserPickedTab] = useState(false);
  const cleanScrollRef = useRef<HTMLDivElement | null>(null);
  // Stick-to-bottom gate for the Clean tab. True while the user is at (or near)
  // the bottom; flipped false the moment they scroll up to read, so streaming
  // frames stop yanking them down, and re-armed when they scroll back to the
  // bottom. A ref (not state) — handleCleanScroll fires per frame and must not
  // trigger a re-render.
  const cleanStickRef = useRef(true);
  // Refs to the live terminal + fit addon so the tab-switch effect can re-fit
  // when Raw becomes visible (xterm laid out in a display:none container keeps a
  // zero size until re-fit).
  const termRef = useRef<XTerm | null>(null);
  const fitRef = useRef<FitAddon | null>(null);

  // Stream health. `retry` holds the CLI's own most recent api_retry event and is cleared by
  // the worker's retry_resolved frame (the next non-retry event it parsed) or by exit.
  const [retry, setRetry] = useState<CliRetryInfo | null>(null);
  // When the last CLI-activity frame arrived, and the stall verdict derived from it. A ref
  // because every frame stamps it and none of them should re-render; the interval below turns
  // it into state only when the rendered minute count actually changes.
  const lastFrameAtRef = useRef<number | null>(null);
  const [stall, setStall] = useState<{ since: number; now: number; minutes: number } | null>(null);

  useEffect(() => {
    onExitRef.current = onExit;
  }, [onExit]);

  const cancelActiveCli = async () => {
    if (cancelling) return;
    setCancelling(true);
    setCancelError(null);
    setCancelNotice(null);
    try {
      const result = await api.post<StopActivityResult>(`/tasks/${taskId}/cancel-active-cli`, {});
      setCancelNotice(stopResultNotice(result));
    } catch (err) {
      setCancelError((err as Error).message ?? 'Cancel failed');
    } finally {
      setCancelling(false);
    }
  };

  /** Send one steer and put it in the transcript. Returns whether the composer should clear.
   *
   *  The turn is appended optimistically rather than waiting for the server's `steer` frame,
   *  so pressing Enter puts your words on screen at once; `applySteerFrame` then reconciles
   *  the frame against it by id instead of appending a second copy. */
  const sendSteer = async (text: string): Promise<boolean> => {
    // A plain-HTTP origin has no crypto.randomUUID; the steer must still be posted.
    const id = randomUuid();
    // Your own turn always lands on screen, even if you had scrolled up to read — and this
    // re-engages following for the model output that answers it, which is what pressing Enter
    // in a terminal means. Re-armed on the failure path too: a rejection nobody scrolls to is
    // a rejection nobody reads.
    cleanStickRef.current = true;
    try {
      await api.post(`/tasks/${taskId}/steer-active-cli`, { text, invocationId, steerId: id });
      setSegments((prev) => appendUserTurn(prev, { id, text, status: 'sent' }));
      return true;
    } catch (err) {
      const msg = (err as Error).message ?? 'Steer failed';
      setSegments((prev) => appendUserTurn(prev, { id, text, status: 'error', error: msg }));
      return false;
    }
  };

  useEffect(() => {
    if (!mountRef.current) return;

    // Tracks teardown so async callbacks (deferred fit, resize, WS frames) never
    // touch the terminal after dispose. xterm throws an uncaught
    // "this._renderer.value is undefined" from its internal render path when a
    // fit/refresh/write lands on a disposed terminal.
    let disposed = false;

    const term = new XTerm({
      cursorBlink: false,
      disableStdin: true,
      fontFamily:
        'ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, "Liberation Mono", "Courier New", monospace',
      fontSize: 13,
      theme: {
        background: '#0a0a0a',
        foreground: '#e5e5e5',
        cursor: '#0a0a0a',
        black: '#0a0a0a',
        brightBlack: '#525252',
      },
      convertEol: true,
      scrollback: 10000,
      // Arbitrary CLI output (binary dumps, truncated escape sequences) drives xterm's
      // VT500 parser into its ERROR action, which it logs through its own logger as
      // "xterm.js: Parsing error:" — the Next dev overlay then surfaces that
      // console.error as a page error. The parser recovers on its own, so the log is
      // the whole symptom, and no input sanitizer can pre-empt it: the table leaves the
      // non-ASCII-printable slot undefined in every non-GROUND state, so any binary
      // byte that opens a CSI/DCS/APC sequence followed by a byte >= 0xa0 (U+FFFD very
      // much included) trips it. Silencing xterm's logger is the only fix that covers
      // the whole class; application errors are logged by React/Next, not by xterm.
      logLevel: 'off',
    });

    const fitAddon = new FitAddon();
    const webLinksAddon = new WebLinksAddon();
    const clipboardAddon = new ClipboardAddon(undefined, cliClipboard);
    term.loadAddon(fitAddon);
    term.loadAddon(webLinksAddon);
    term.loadAddon(clipboardAddon);
    termRef.current = term;
    fitRef.current = fitAddon;

    // Read-only viewer: Ctrl+C / Ctrl+Shift+C copy the current selection.
    // There is no CLI-cancel hotkey — cancelling is done via the Cancel
    // button so Ctrl+C never interferes with the standard copy shortcut.
    // (disableStdin already blocks input forwarding.)
    term.attachCustomKeyEventHandler((ev) => {
      if (ev.type !== 'keydown') return true;
      if (ev.ctrlKey && (ev.key === 'C' || ev.key === 'c')) {
        const sel = term.getSelection();
        if (sel) {
          copyTerminalSelection(sel);
          return false;
        }
      }
      return true;
    });

    term.open(mountRef.current);
    const detachWheel = attachWheelScroll(term);
    let fitRaf1 = 0;
    let fitRaf2 = 0;
    fitRaf1 = requestAnimationFrame(() => {
      fitRaf2 = requestAnimationFrame(() => {
        if (disposed) return;
        try {
          fitAddon.fit();
          term.refresh(0, term.rows - 1);
        } catch {
          // ignore
        }
      });
    });

    const handleResize = () => {
      if (disposed) return;
      try {
        fitAddon.fit();
        term.refresh(0, term.rows - 1);
      } catch {
        // ignore
      }
    };
    window.addEventListener('resize', handleResize);
    const resizeObserver = new ResizeObserver(() => handleResize());
    resizeObserver.observe(mountRef.current);

    // Replay path: skip WebSocket entirely. Just dump the persisted output
    // into the terminal and annotate the exit code. No keepalive, no cancel.
    if (isReplay) {
      setState('closed');
      if (staticOutput) term.write(stripDel(staticOutput));
      if (typeof staticExitCode === 'number') {
        term.writeln(`\r\n\x1b[36m[CLI exited with code ${staticExitCode}]\x1b[0m`);
      }
      setHasOutput(true);
      return () => {
        disposed = true;
        cancelAnimationFrame(fitRaf1);
        cancelAnimationFrame(fitRaf2);
        window.removeEventListener('resize', handleResize);
        resizeObserver.disconnect();
        detachWheel();
        termRef.current = null;
        fitRef.current = null;
        term.dispose();
      };
    }

    const ws = new WebSocket(apiWebSocketUrl(`/cli-stream/${invocationId}`));
    setState('connecting');

    ws.onopen = () => {
      // server replays buffered chunks via XREAD from id 0 — nothing to send.
    };

    ws.onmessage = (ev) => {
      if (disposed) return;
      let parsed: { type: string; [k: string]: unknown } | null = null;
      try {
        parsed = JSON.parse(typeof ev.data === 'string' ? ev.data : ev.data.toString());
      } catch {
        return;
      }
      if (!parsed) return;
      // Stall clock: stamped only by frames that prove the CLI is alive. Never by our own
      // keepalive `pong` — that is the API answering us, so counting it would keep the clock
      // armed forever and the stall badge could never fire.
      //
      // Stamped at the frame's own WRITE time, not its arrival: opening a terminal mid-run
      // replays the whole buffer at once, and treating hours-old bytes as fresh would hide
      // exactly the silence worth reporting. The API sends that age already elapsed, so no
      // clock comparison with the server is involved.
      if (STALL_CLOCK_FRAMES.has(parsed.type)) {
        lastFrameAtRef.current = Date.now() - elapsedMs(parsed.ageMs);
      }
      switch (parsed.type) {
        case 'connected':
          setState('connected');
          setErrorMsg(null);
          setSteerable(parsed.steerable === true);
          // Continue an existing silence rather than restarting it. The API reports how long
          // this stream has already been quiet — measured from its last frame, or from the
          // invocation's start when it never produced one — so a terminal opened on a run that
          // froze twenty minutes ago answers now instead of after another full threshold.
          lastFrameAtRef.current = Date.now() - elapsedMs(parsed.idleMs);
          break;
        case 'steerable':
          // The run stopped taking steers part-way — a codex app-server run that fell back to
          // `codex exec`. Read exactly like the flag on `connected`.
          setSteerable(parsed.steerable === true);
          break;
        case 'retry': {
          // The CLI hit a transient API failure and is retrying. Fields come straight from its
          // own api_retry event; coerce defensively so a reshaped event degrades the wording
          // rather than rendering NaN.
          const attempt = Number(parsed.attempt);
          if (!Number.isFinite(attempt)) break;
          const maxRetries = Number(parsed.maxRetries);
          const errorStatus = Number(parsed.errorStatus);
          setRetry({
            attempt,
            maxRetries: Number.isFinite(maxRetries) ? maxRetries : null,
            errorStatus: Number.isFinite(errorStatus) ? errorStatus : null,
            error: typeof parsed.error === 'string' ? parsed.error : null,
          });
          break;
        }
        case 'retry_resolved':
          // The worker parsed a non-retry event — the CLI is talking again.
          setRetry(null);
          break;
        case 'output':
          if (typeof parsed.data === 'string') {
            // `text` frames carry the model's parsed prose for the Clean tab;
            // stdout/stderr (and legacy frames without a stream) go to xterm.
            if (parsed.stream === 'text') {
              if (parsed.data.length > 0) {
                const chunk = parsed.data;
                setSegments((prev) => appendModelText(prev, chunk));
              }
            } else {
              term.write(stripDel(parsed.data));
              if (parsed.data.length > 0) setHasOutput(true);
            }
          }
          break;
        case 'steer': {
          // The user's own turn, echoed by the worker when written or dropped. A drop is
          // marked not delivered; a written steer renders as a turn and as a line in
          // the byte stream, so neither tab shows the model answering a question that appears
          // nowhere. Deliberately not `setHasOutput` — that gates the "Waiting for CLI
          // output…" overlay, which is a statement about the CLI, and a terminal showing only
          // what the user typed is still waiting.
          const steerText = typeof parsed.text === 'string' ? parsed.text : '';
          if (steerText.length > 0) {
            const steerId = typeof parsed.id === 'string' ? parsed.id : '';
            setSegments((prev) =>
              applySteerFrame(prev, {
                id: steerId,
                text: steerText,
                delivered: parsed.delivered !== false,
              }),
            );
            // Written from the FRAME, never from the local optimistic copy: xterm has no
            // dedupe and the API replays the stream from id 0 to every viewer, so a
            // locally-written line would double up on reconnect.
            if (parsed.delivered !== false) writeSteerLine(term, steerText);
          }
          break;
        }
        case 'exit':
          setState('closed');
          setHasOutput(true);
          // The run is over: whatever it was retrying or waiting for is no longer pending.
          setRetry(null);
          setStall(null);
          // The run ended — any steer that never reached a tool-call boundary was
          // never applied. Flip pending turns so they don't hang as "queued".
          setSegments(markPendingUnconsumed);
          if (typeof parsed.code === 'number') {
            term.writeln(`\r\n\x1b[36m[CLI exited with code ${parsed.code}]\x1b[0m`);
            onExitRef.current?.(parsed.code);
          }
          break;
        case 'steer_consumed': {
          // The model drained this steer at a tool-call boundary — tick its row.
          const consumedId = typeof parsed.id === 'string' ? parsed.id : null;
          if (consumedId) setSegments((prev) => markSteerConsumed(prev, consumedId));
          break;
        }
        case 'error':
          setState('error');
          setErrorMsg(typeof parsed.message === 'string' ? parsed.message : 'stream error');
          break;
      }
    };

    ws.onerror = () => {
      if (disposed) return;
      setState('error');
      setErrorMsg('websocket error');
    };

    ws.onclose = (ev) => {
      if (disposed) return;
      setState((prev) => (prev === 'error' ? prev : 'closed'));
      if (ev.code !== 1000) {
        term.writeln(
          `\r\n\x1b[31m[stream closed: ${ev.code}${ev.reason ? ` ${ev.reason}` : ''}]\x1b[0m`,
        );
      }
    };

    const keepalive = setInterval(() => {
      if (ws.readyState === WebSocket.OPEN) {
        try {
          ws.send(JSON.stringify({ type: 'ping' }));
        } catch {
          // ignore
        }
      }
    }, KEEPALIVE_INTERVAL_MS);

    return () => {
      disposed = true;
      cancelAnimationFrame(fitRaf1);
      cancelAnimationFrame(fitRaf2);
      clearInterval(keepalive);
      window.removeEventListener('resize', handleResize);
      resizeObserver.disconnect();
      detachWheel();
      try {
        ws.close(1000, 'unmount');
      } catch {
        // ignore
      }
      termRef.current = null;
      fitRef.current = null;
      term.dispose();
    };
    // The component is re-mounted whenever invocationId changes, so the cleanup
    // tears down the old socket and a fresh one opens for the new invocation.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [invocationId, isReplay, staticOutput, staticExitCode, cliClipboard]);

  // Re-fit xterm whenever the Raw panel becomes visible. While the Clean tab is
  // active the xterm container is display:none (zero size), so fit() must run
  // again on show or the grid stays collapsed.
  useEffect(() => {
    if (cleanSupported && tab !== 'raw') return;
    const id = requestAnimationFrame(() => {
      try {
        fitRef.current?.fit();
        const t = termRef.current;
        if (t) t.refresh(0, t.rows - 1);
      } catch {
        // ignore
      }
    });
    return () => cancelAnimationFrame(id);
  }, [tab, cleanSupported]);

  // Arm the stall clock when the run itself STARTS, not when this terminal connected.
  //
  // A queued run's socket connects immediately, so the connect-time stamp measures how long the
  // TERMINAL has been open — and a run that waits twenty minutes for a slot would then be called
  // stalled the instant it is picked up. Re-stamped at the queued -> started transition, from the
  // browser's own clock: the caller polls this row every 2s, far inside the five-minute
  // threshold, and an observed moment cannot be skewed against the API host the way a parsed
  // `started_at` timestamp could. Only that transition — a viewer opened mid-run must keep the
  // `connected` frame's idleMs, which is measured from the last frame and so is the sharper
  // number. Arming it here (rather than leaving the clock null) is what keeps the one signal that
  // catches a run which starts and then never produces a single byte.
  const prevStartedAtRef = useRef(startedAt);
  useEffect(() => {
    const prev = prevStartedAtRef.current;
    prevStartedAtRef.current = startedAt;
    if (prev !== null || startedAt == null) return;
    lastFrameAtRef.current = Date.now();
  }, [startedAt]);

  // Stall watch: a live stream that has produced nothing for STALL_THRESHOLD_MS. Only while the
  // socket is connected, and never on a replay — a finished run is not stalled, it is finished.
  // The verdict object is kept identical while the minute count is unchanged, so a quiet run
  // re-renders once a minute rather than once a tick.
  //
  // Never while the run is QUEUED either: a run with no `started_at` has not been launched, so it
  // is silent by definition and the badge would be reporting the queue, not a fault — on a busy
  // machine that is most runs, since waiting five minutes for a slot is the normal path.
  useEffect(() => {
    if (isReplay || state !== 'connected' || startedAt === null) {
      setStall(null);
      return;
    }
    const evaluate = () => {
      const since = lastFrameAtRef.current;
      const now = Date.now();
      if (since === null || !isStalled(since, now)) {
        setStall((prev) => (prev === null ? prev : null));
        return;
      }
      const minutes = Math.max(1, Math.floor((now - since) / 60_000));
      setStall((prev) => (prev && prev.minutes === minutes ? prev : { since, now, minutes }));
    };
    evaluate();
    const id = setInterval(evaluate, STALL_POLL_MS);
    return () => clearInterval(id);
  }, [isReplay, state, startedAt]);

  // What the Clean tab renders. Live, that is the accumulated stream; on replay it is the
  // persisted transcript, falling back to the plain prose plus whatever `steering.nudge`
  // recorded for a row written before that column existed.
  //
  // Every dependency is a prop or state written only by a frame or a fetch, and none of the
  // mutators rebuilds the array when nothing changed, so the memoized subtree below re-renders
  // only when a turn actually moves.
  const transcript = useMemo(
    () =>
      isReplay
        ? buildReplayTranscript({
            transcript: staticCleanTranscript,
            cleanOutput: staticCleanOutput ?? '',
            restored: restoredSteers,
          })
        : segments,
    [isReplay, staticCleanTranscript, staticCleanOutput, restoredSteers, segments],
  );
  // "The Clean tab is empty" has to mean "no MODEL prose": the Raw auto-switch below exists
  // for a run whose model has said nothing parseable, and a transcript holding only the user's
  // own turn is still exactly that run.
  const modelTextSeen = useMemo(() => hasModelText(transcript), [transcript]);

  // Keep the Clean panel pinned to the latest output as it streams — but only
  // while the user is at (or near) the bottom. Once they scroll up to read we
  // stop forcing them down; auto-scroll re-engages when they scroll back to the
  // bottom (handleCleanScroll re-arms cleanStickRef). The container remounts on a
  // tab switch, so a re-entry while still pinned lands on the newest output.
  useEffect(() => {
    const el = cleanScrollRef.current;
    if (el && cleanStickRef.current) el.scrollTop = el.scrollHeight;
  }, [transcript, tab]);

  // Re-arm the stick-to-bottom gate when the user is within the threshold of the
  // bottom, disarm it otherwise. Programmatic scrolls from the effect above land
  // at the bottom and so keep the gate armed (no feedback loop).
  const handleCleanScroll = () => {
    const el = cleanScrollRef.current;
    if (!el) return;
    cleanStickRef.current =
      el.scrollHeight - el.scrollTop - el.clientHeight <= CLEAN_STICK_THRESHOLD_PX;
  };

  // Auto-switch to the Raw tab when a live run is clearly active (raw bytes flowing)
  // but the Clean tab is still empty after RAW_AUTOSWITCH_IDLE_MS — the model is
  // working yet has produced no parsed prose at all (common for Ollama-class models
  // that stream thinking frames into Raw). Skipped once the user has picked a tab
  // manually; a user click re-runs this effect (userPickedTab dep) and clears the
  // pending timer. Replay / no raw output / stream end never arm it.
  //  Never armed in cleanOnly mode: there the Raw panel is not rendered at all, so the
  //  switch would blank the column instead of revealing the bytes it exists to reveal.
  useEffect(() => {
    const cleanIsEmpty = !modelTextSeen;
    if (
      isReplay ||
      cleanOnly ||
      !cleanSupported ||
      state !== 'connected' ||
      !hasOutput ||
      !cleanIsEmpty ||
      userPickedTab
    ) {
      return;
    }
    const id = setTimeout(() => setTab('raw'), RAW_AUTOSWITCH_IDLE_MS);
    return () => clearTimeout(id);
  }, [isReplay, cleanOnly, cleanSupported, state, hasOutput, modelTextSeen, userPickedTab]);

  // Auto-return to Clean once prose lands, if we auto-switched to Raw and the user
  // hasn't taken manual control. Default tab is 'clean' and the only non-user path to
  // 'raw' is the auto-switch above, so `tab === 'raw' && !userPickedTab` uniquely means
  // "we imposed Raw" — safe to flip back without a separate flag.
  useEffect(() => {
    if (isReplay || userPickedTab || cleanOnly) return;
    if (tab === 'raw' && modelTextSeen) setTab('clean');
  }, [modelTextSeen, tab, isReplay, userPickedTab, cleanOnly]);

  const heightClass = height ?? (fill ? '' : 'h-[400px]');
  const showTabs = cleanSupported && !cleanOnly;
  // The xterm panel hides whenever prose is the surface being shown — the Clean tab, or
  // cleanOnly, where there is no tab bar to switch back with.
  const rawHidden = cleanOnly || (cleanSupported && tab !== 'raw');
  const showClean = cleanSupported && (cleanOnly || tab === 'clean');
  // cleanOnly on a run that emits no prose at all (subagent_sequential streams a JSON
  // trace): the column has nothing to render, so say where the bytes are instead of
  // showing an empty box.
  const cleanOnlyUnsupported = cleanOnly && !cleanSupported;

  // One badge for both health signals, retry first: an api_retry event is EVIDENCE of what went
  // wrong, while a stall is only the absence of output — so when the CLI has told us, say that.
  const health = retry
    ? { kind: 'retry' as const, ...describeRetry(retry) }
    : stall
      ? { kind: 'stall' as const, ...describeStall(stall.since, stall.now) }
      : null;

  return (
    <div className={`flex flex-col gap-2 ${fill ? 'h-full min-h-0' : ''}`}>
      {/* Status, steering and Cancel. Hidden rather than unmounted in cleanOnly so the
          panel's structure — and with it the xterm mount node below — is identical in
          both modes. */}
      <div className={cleanOnly ? 'hidden' : 'flex items-center justify-between'}>
        <div className="flex items-center gap-2 text-xs">
          {isReplay ? (
            <span className="rounded border border-neutral-700 bg-neutral-800/40 px-1.5 py-0.5 text-[10px] uppercase tracking-wider text-neutral-300">
              replay
            </span>
          ) : (
            <StatusBadge state={state} />
          )}
          {errorMsg && <span className="text-red-400">{errorMsg}</span>}
          {cancelError && <span className="text-red-400">cancel: {cancelError}</span>}
          <TaskActionNotice notice={cancelNotice} />
          {cliPendingChars !== null && (
            <button
              type="button"
              onClick={copyPending}
              title="The CLI asked to copy this, but the browser only allows a clipboard write from a click. Click to complete it."
              className="rounded border border-indigo-600 px-2 py-0.5 text-indigo-300 hover:bg-indigo-950"
            >
              {cliCopied ? 'Copied' : `Copy from CLI (${cliPendingChars})`}
            </button>
          )}
        </div>
        <div className="flex items-center gap-3 text-xs text-neutral-400">
          {!isReplay && (
            <>
              <span>Read-only — use Cancel to stop the running CLI</span>
              <button
                type="button"
                data-action="cancel-cli"
                onClick={() => void cancelActiveCli()}
                disabled={cancelling || state !== 'connected'}
                className="rounded border border-red-700 px-2 py-0.5 text-red-300 hover:bg-red-950 disabled:opacity-50"
              >
                {cancelling ? 'Cancelling…' : 'Cancel CLI'}
              </button>
            </>
          )}
        </div>
      </div>

      {showTabs && (
        <div className="flex items-center gap-1">
          <TabButton
            active={tab === 'clean'}
            onClick={() => {
              setUserPickedTab(true);
              setTab('clean');
            }}
          >
            Clean
          </TabButton>
          <TabButton
            active={tab === 'raw'}
            onClick={() => {
              setUserPickedTab(true);
              setTab('raw');
            }}
          >
            Raw
          </TabButton>
          {health && <StreamHealthBadge {...health} />}
        </div>
      )}
      {/* Same badge where there is no tab row to hang it on: the cleanOnly split column, and a
          run that streams a raw trace rather than prose. Both hide the header too, so without
          this the two views that most need the signal would be the only ones without it. */}
      {!showTabs && health && (
        <div className="flex items-center">
          <StreamHealthBadge {...health} />
        </div>
      )}

      <div className={`w-full ${fill ? 'min-h-0 flex-1' : heightClass}`}>
        {/* Raw / xterm panel — always mounted so live frames are never lost;
            hidden (not unmounted) while the Clean tab is active. */}
        <div className={`relative h-full w-full ${rawHidden ? 'hidden' : ''}`}>
          <div
            ref={mountRef}
            className="h-full w-full rounded border border-neutral-800 bg-[#0a0a0a] p-2"
          />
          {!hasOutput && state !== 'error' && (
            <div className="pointer-events-none absolute inset-0 flex items-center justify-center text-xs text-neutral-500">
              <span className="rounded bg-neutral-900/80 px-3 py-1">
                {state === 'connecting' ? 'Connecting…' : 'Waiting for CLI output…'}
              </span>
            </div>
          )}
        </div>
        {showClean && (
          <div
            ref={cleanScrollRef}
            onScroll={handleCleanScroll}
            className="h-full w-full overflow-auto rounded border border-neutral-800 bg-[#0a0a0a]"
          >
            <InitialPromptTurn
              taskId={taskId}
              invocationId={invocationId}
              promptChars={promptChars}
            />
            {transcript.length === 0 ? (
              <div className="p-3 text-xs text-neutral-500">
                {isReplay
                  ? 'No model text for this run.'
                  : state === 'connecting'
                    ? 'Connecting…'
                    : cleanOnly
                      ? 'No text from the model yet — its raw output is in the terminal below.'
                      : 'No text generated by the model yet.'}
              </div>
            ) : (
              <CleanTranscript segments={transcript} />
            )}
          </div>
        )}
        {cleanOnlyUnsupported && (
          <div className="h-full w-full overflow-auto rounded border border-neutral-800 bg-[#0a0a0a] p-3 text-xs text-neutral-500">
            This run streams a raw trace rather than model prose — open its terminal below to read
            it.
          </div>
        )}
      </div>
      {/* The CLI prompt: below the output, full width, so what you type reads as the next turn
          in the transcript above it. Deliberately a sibling of the output box rather than a
          member of the header row — that makes it tab-independent for free, and keeps it in
          the cleanOnly split column, whose header is hidden. */}
      {!isReplay && startedAt != null && steerable && (
        <SteerComposer disabled={state !== 'connected'} onSend={sendSteer} />
      )}
    </div>
  );
}

/** The Send box. Owns its own draft state so a keystroke re-renders THIS form and nothing
 *  else: the transcript above holds every rendered markdown body in the panel, and re-parsing
 *  them per letter is the exact lag MarkdownView's memo was added against. */
function SteerComposer({
  disabled,
  onSend,
}: {
  disabled: boolean;
  onSend: (text: string) => Promise<boolean>;
}) {
  const [text, setText] = useState('');
  const [sending, setSending] = useState(false);
  const submit = async () => {
    const trimmed = text.trim();
    if (!trimmed || sending) return;
    setSending(true);
    const ok = await onSend(trimmed);
    setSending(false);
    if (ok) setText('');
  };
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        void submit();
      }}
      className="flex shrink-0 items-center gap-2"
    >
      <span aria-hidden className="select-none font-mono text-xs text-indigo-400">
        ›
      </span>
      <input
        value={text}
        onChange={(e) => setText(e.target.value)}
        placeholder="Send a message to the agent…"
        disabled={sending || disabled}
        className="min-w-0 flex-1 rounded border border-neutral-700 bg-neutral-900 px-2 py-1 text-xs text-neutral-200 placeholder:text-neutral-600 disabled:opacity-50"
      />
      <button
        type="submit"
        disabled={sending || disabled || text.trim().length === 0}
        className="rounded border border-indigo-600 px-2 py-1 text-xs text-indigo-300 hover:bg-indigo-950 disabled:opacity-50"
      >
        {sending ? 'Sending…' : 'Send'}
      </button>
    </form>
  );
}

/** The Raw-tab rendering of one steer.
 *
 *  Same annotation family as this file's own `[CLI exited with code N]` and
 *  `[stream closed: …]` writes — bracketed tag, SGR colour, explicit reset — rather than the
 *  dim `#` the command header uses, because a steer is a turn in the run and not metadata
 *  about how it was launched.
 *
 *  MIRRORS `formatSteerLine` in the worker, which writes the identical line into the persisted
 *  transcript so a replayed Raw tab shows what the live one did. Web cannot import the worker;
 *  the worker side pins the string in its own test. */
function writeSteerLine(term: XTerm, text: string): void {
  term.writeln(`\r\n\x1b[94m[you] ${stripDel(text).replaceAll('\n', '\n      ')}\x1b[0m`);
  // A steer is a deliberate human action — show it even if the reader had scrolled up.
  term.scrollToBottom();
}

type CleanSegment = { kind: 'normal' | 'think'; text: string; open: boolean };

// Split Clean-tab prose on <think>…</think> reasoning blocks. Some reasoning models
// (GLM/Ollama-class) inline their chain-of-thought as literal <think> tags in the
// assistant `text` channel; react-markdown escapes the tags, so they'd otherwise show
// verbatim. An unclosed <think> (the close tag hasn't streamed yet) makes everything
// after it a still-open think segment. Tag match is case-insensitive; non-nested.
function splitThink(content: string): CleanSegment[] {
  const OPEN = '<think>';
  const CLOSE = '</think>';
  const lower = content.toLowerCase();
  const segs: CleanSegment[] = [];
  let i = 0;
  while (i < content.length) {
    const start = lower.indexOf(OPEN, i);
    if (start === -1) {
      segs.push({ kind: 'normal', text: content.slice(i), open: false });
      break;
    }
    if (start > i) segs.push({ kind: 'normal', text: content.slice(i, start), open: false });
    const afterOpen = start + OPEN.length;
    const end = lower.indexOf(CLOSE, afterOpen);
    if (end === -1) {
      segs.push({ kind: 'think', text: content.slice(afterOpen), open: true });
      break;
    }
    segs.push({ kind: 'think', text: content.slice(afterOpen, end), open: false });
    i = end + CLOSE.length;
  }
  return segs;
}

// The Clean tab as a conversation: model turns, the user's own turns, and — on a replay of a
// run that predates the persisted transcript — one grouped block of the steers it was given.
//
// Index keys are safe HERE and only here: the list is append-only with a mutated TAIL
// (appendModelText extends the last model segment), never spliced or reordered, so no index
// ever changes meaning.
const CleanTranscript = memo(function CleanTranscript({
  segments,
}: {
  segments: readonly TranscriptSegment[];
}) {
  return (
    <div className="p-3">
      {segments.map((seg, idx) => {
        if (seg.kind === 'model') return <CleanProse key={idx} content={seg.text} />;
        if (seg.kind === 'history') return <HistoricalSteers key={idx} steers={seg.steers} />;
        return <UserTurn key={idx} text={seg.text} status={seg.status} error={seg.error} />;
      })}
    </div>
  );
});

// One user turn. The speaker label follows the plan chat's turns; the body carries the
// `.haive-md blockquote` treatment — left border, italic, dimmer — through InlineMarkdown,
// because size and colour have to sit on a WRAPPER: `.haive-md p` sets `color` explicitly, so
// a colour class on the markdown element itself loses to it.
//
// The text is rendered, never rewritten: prefixing it with `> ` to get a real blockquote would
// edit what the user wrote, and a steer containing its own `>`, a fence or a list would come
// back as something they did not type.
const UserTurn = memo(function UserTurn({
  text,
  status,
  error,
}: {
  text: string;
  status: SteerStatus;
  error?: string;
}) {
  const note = STEER_STATUS_NOTE[status];
  return (
    <div className="my-3 border-l-[3px] border-indigo-500/60 pl-3">
      <p className="mb-0.5 flex items-center gap-1.5 text-[11px] uppercase tracking-wide text-indigo-300">
        <span>You</span>
        <SteerStatusIcon status={status} />
        {note && <span className="normal-case text-neutral-500">{note}</span>}
      </p>
      <InlineMarkdown body={text} className="text-sm italic text-neutral-400" />
      {error && <p className="mt-1 text-[11px] text-red-400">{error}</p>}
    </div>
  );
});

// Steers restored from `steering.nudge` events, for a run that finished before the transcript
// was persisted. Grouped rather than interleaved, and the heading says why: those events
// record that a steer was SENT and never where in the output it landed. Fabricating a position
// would read as fact.
function HistoricalSteers({ steers }: { steers: readonly RestoredSteer[] }) {
  return (
    <div className="mb-3 border-l-[3px] border-neutral-700 pl-3">
      <p className="mb-1 text-[11px] uppercase tracking-wide text-indigo-300">
        You — steers sent during this run
        <span className="ml-1 normal-case text-neutral-500">
          (position in the output was not recorded)
        </span>
      </p>
      {steers.map((s) => (
        <InlineMarkdown key={s.id} body={s.text} className="mb-1 text-sm italic text-neutral-400" />
      ))}
    </div>
  );
}

// The step prompt as the transcript's first user turn, so the prose below it reads as the
// answer to something. Collapsed because step prompts are large — MEASURED across every row on
// this install the median is ~95 KB and the largest 1.19 MB — and the body is FETCHED only on
// first expand, so a panel nobody opens costs nothing and eight fan-out panels do not pull
// eight prompts at mount. Same disclosure shape as ThinkBlock below.
function InitialPromptTurn({
  taskId,
  invocationId,
  promptChars,
}: {
  taskId: string;
  invocationId: string;
  promptChars?: number;
}) {
  const [open, setOpen] = useState(false);
  const [prompt, setPrompt] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    if (!open || prompt !== null) return;
    let cancelled = false;
    void api
      .get<{ prompt: string }>(`/tasks/${taskId}/cli-invocations/${invocationId}/prompt`)
      .then((d) => {
        if (!cancelled) setPrompt(d.prompt);
      })
      .catch((err) => {
        if (!cancelled) setError((err as Error).message ?? 'Failed to load the prompt');
      });
    return () => {
      cancelled = true;
    };
  }, [open, prompt, taskId, invocationId]);
  return (
    <details
      onToggle={(e) => setOpen(e.currentTarget.open)}
      className="mx-3 mt-3 rounded border border-neutral-800 bg-neutral-900/40"
    >
      <summary className="cursor-pointer select-none px-3 py-1.5 text-[11px] uppercase tracking-wide text-indigo-300 hover:text-indigo-200">
        You — initial prompt
        {typeof promptChars === 'number' && promptChars > 0 && (
          <span className="ml-1 normal-case text-neutral-500">({formatChars(promptChars)})</span>
        )}
      </summary>
      <div className="border-l-[3px] border-indigo-500/60 px-3 pb-2.5 pt-1">
        {error ? (
          <p className="text-[11px] text-red-400">{error}</p>
        ) : prompt === null ? (
          <p className="text-xs text-neutral-500">Loading the prompt…</p>
        ) : (
          <InlineMarkdown body={prompt} className="text-sm italic text-neutral-400" />
        )}
      </div>
    </details>
  );
}

/** Prompt size for the collapsed summary. Characters, not bytes — it is what the column
 *  measures and what a reader is deciding whether to open. */
function formatChars(n: number): string {
  if (n < 1024) return `${n} chars`;
  if (n < 1024 * 1024) return `${Math.round(n / 1024)} KB`;
  return `${(n / (1024 * 1024)).toFixed(1)} MB`;
}

// Renders one model turn, folding <think> reasoning into collapsed disclosures.
// The transcript container owns padding/scroll; this just lays out the segments.
const CleanProse = memo(function CleanProse({ content }: { content: string }) {
  // splitThink scans the whole accumulated body; memoize on content so a steer-box
  // keystroke (re-renders the parent CliStreamViewer but does not change content)
  // skips both the scan and — via the memo wrapper — this entire subtree. During
  // live streaming content grows each frame, so only the changed tail segment's
  // MarkdownView (itself memoized on body) re-parses; finalized segments bail.
  const segments = useMemo(() => splitThink(content), [content]);
  return (
    <div>
      {segments.map((seg, idx) =>
        seg.kind === 'think' ? (
          <ThinkBlock key={idx} text={seg.text} streaming={seg.open} />
        ) : (
          <NormalProse key={idx} text={seg.text} />
        ),
      )}
    </div>
  );
});

// One non-think prose segment. Always markdown (react-markdown v10, no rehype-raw —
// escapes embedded HTML, strips javascript: URLs, safe for untrusted CLI output), so a
// run reads the same whether or not the model happened to emit a backtick; MarkdownView
// applies hard line breaks to bodies that are not markdown, so plain output keeps its
// lines. The enclosing CleanProse owns the padding. Raw text is preserved; trim is only
// the skip test.
function NormalProse({ text }: { text: string }) {
  if (!text.trim()) return null;
  return (
    <MarkdownView body={text} enhanced={false} className="max-h-none overflow-visible px-0 py-0" />
  );
}

// A <think> block as a collapsed disclosure (native <details>, so expand state is
// DOM-owned and survives the constant streaming re-renders). Italic muted gray inside.
function ThinkBlock({ text, streaming }: { text: string; streaming: boolean }) {
  // The lookbehind starts a match only at the head of a run, which keeps the end trim linear.
  const body = text.replace(/^\n+/, '').replace(/(?<!\n)\n+$/, '');
  if (!body.trim()) return null;
  return (
    <details className="my-2 rounded border border-neutral-800 bg-neutral-900/40">
      <summary className="cursor-pointer select-none px-3 py-1.5 text-[11px] uppercase tracking-wider text-neutral-500 hover:text-neutral-300">
        Thinking{streaming ? '…' : ''}
      </summary>
      <div className="whitespace-pre-wrap break-words px-3 pb-2.5 pt-1 font-mono text-[12px] italic leading-relaxed text-neutral-500">
        {body}
      </div>
    </details>
  );
}

function TabButton({
  active,
  onClick,
  children,
}: {
  active: boolean;
  onClick: () => void;
  children: ReactNode;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      className={`rounded border px-2 py-0.5 text-[11px] uppercase tracking-wider ${
        active
          ? 'border-indigo-500/50 bg-indigo-500/15 text-indigo-200'
          : 'border-neutral-700 bg-neutral-800/40 text-neutral-400 hover:text-neutral-200'
      }`}
    >
      {children}
    </button>
  );
}

function StatusBadge({ state }: { state: ConnectionState }) {
  const color =
    state === 'connected'
      ? 'bg-green-500/20 text-green-300 border-green-500/40'
      : state === 'connecting'
        ? 'bg-yellow-500/20 text-yellow-300 border-yellow-500/40'
        : state === 'error'
          ? 'bg-red-500/20 text-red-300 border-red-500/40'
          : 'bg-neutral-500/20 text-neutral-300 border-neutral-500/40';
  return (
    <span className={`rounded border px-1.5 py-0.5 text-[10px] uppercase tracking-wider ${color}`}>
      {state}
    </span>
  );
}

// Small message-bubble glyph for the steer-list toggle (inline SVG, no icon dep).
/** The stream-health indicator that sits beside the Clean/Raw tabs.
 *
 *  Breathing rather than static: a frozen terminal already looks like a still image, so the
 *  animation is what separates "nothing is happening" from "something is wrong". Amber, not red
 *  — neither state is a failure yet; both usually resolve on their own. The short word carries
 *  which signal it is and the tooltip carries the reason. */
function StreamHealthBadge({
  kind,
  label,
  detail,
}: {
  kind: 'retry' | 'stall';
  label: string;
  detail: string;
}) {
  return (
    <span
      role="status"
      title={detail}
      aria-label={detail}
      className="ml-1 flex items-center gap-1 rounded border border-amber-800/60 bg-amber-950/30 px-1.5 py-0.5 text-[11px] text-amber-300"
    >
      <DisconnectIcon />
      <span className="tabular-nums">
        {kind === 'retry' ? 'retry' : 'quiet'} {label}
      </span>
    </span>
  );
}

function DisconnectIcon() {
  return (
    <svg
      width="12"
      height="12"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      className="animate-pulse"
      aria-hidden="true"
    >
      <path d="M12 20h.01" />
      <path d="M8.5 16.429a5 5 0 0 1 7 0" />
      <path d="M5 12.859a10 10 0 0 1 5.17-2.69" />
      <path d="M19 12.859a10 10 0 0 0-2.007-1.523" />
      <path d="M2 8.82a15 15 0 0 1 4.177-2.643" />
      <path d="M22 8.82a15 15 0 0 0-11.288-3.764" />
      <path d="m2 2 20 20" />
    </svg>
  );
}

// One-glyph status indicator for a user turn. Unicode symbols (not emoji). Each carries its
// own tooltip — that tooltip is the legend, which is why the glyph set survived the move off
// the popover it was written for.
function SteerStatusIcon({ status }: { status: SteerStatus }) {
  switch (status) {
    case 'consumed':
      return (
        <span className="text-green-400" title="Applied at a tool-call boundary">
          ✓
        </span>
      );
    case 'sent':
      return (
        <span
          className="animate-pulse text-amber-400"
          title="Queued — applies at the next tool call"
        >
          •
        </span>
      );
    case 'unconsumed':
      return (
        <span className="text-neutral-500" title="The run ended before this was applied">
          —
        </span>
      );
    case 'historical':
      return (
        <span
          className="text-neutral-500"
          title="Sent earlier in this step — the outcome is not recorded"
        >
          ↺
        </span>
      );
    case 'error':
      return (
        <span className="text-red-400" title="Not delivered">
          ✗
        </span>
      );
  }
}

import type { Redis } from 'ioredis';
import { steeringUserMessageLine } from '../../cli-adapters/steering.js';
import { log } from './_shared.js';

/** How long after the turn's `result` event to keep stdin open before closing
 *  it (which makes the CLI EOF and exit). New steers are dropped the instant the
 *  result latches; the grace only delays the physical close. */
const DEFAULT_STEER_CLOSE_GRACE_MS = 750;

/** A steer the forwarder has written to the CLI's stdin. `id` is the client-
 *  generated steer id threaded web -> api -> channel so the consumed frame can
 *  be correlated back to the exact UI list row; '' when a legacy bare-string
 *  channel payload carried no id. */
export interface ForwardedSteer {
  id: string;
  text: string;
  /** Machine-generated (the soft-timeout wind-down), not a human turn. Written to stdin
   *  exactly like any other steer and still tracked for consumption, but excluded from the
   *  transcript, the `steer` frame and the Raw line — the same stance exec-core takes when
   *  it keeps the wind-down out of the `steering.nudge` events the mining digest reads as a
   *  human-friction signal.
   *
   *  Marked at the source rather than inferred from an empty `id`, because an empty id
   *  already means "legacy bare-string steer", which IS human. */
  system?: boolean;
}

export interface SteerForwarder {
  /** Pass to the spawner's `onStdinWritable`: captures the running CLI's stdin. */
  captureWritable: (writable: NodeJS.WritableStream) => void;
  /** Pass as the stream collector's `onResult`: latches the forwarder (stops
   *  forwarding immediately) then closes stdin after the grace so the CLI exits
   *  after its current turn — guaranteeing one turn per invocation. */
  onResult: () => void;
  /** Idempotent cleanup: unsubscribe + quit the dedicated subscriber and end
   *  stdin. Call in the invocation's `finally`. */
  teardown: () => void;
}

/**
 * Forwards mid-run steering messages from a dedicated Redis subscriber to a
 * steerable CLI's stdin. The caller owns the subscriber connection (a duplicated
 * ioredis client) and must `subscribe(channel)` after constructing this; the
 * forwarder only registers the message handler and the lifecycle controls.
 */
export function createSteerForwarder(opts: {
  subscriber: Redis;
  graceMs?: number;
  /** Render each line with amp's `steer: true` queue marker. Unset for the claude family,
   *  whose binary has no such field. */
  steerFlag?: boolean;
  /** Deliver a steer some other way than an NDJSON line on stdin — codex's app-server takes one as
   *  a `turn/steer` request on the same pipe. The result latch, the stdin guard, onWritten and
   *  teardown are unchanged; only the write is replaced. Unset for every stdin-NDJSON CLI. */
  deliver?: (steer: ForwardedSteer) => void;
  /** Fired after a steer is successfully written to the CLI's stdin. Lets the
   *  caller track which steers were delivered so a later tool-call boundary can
   *  be reported as their consumption point. */
  onWritten?: (steer: ForwardedSteer) => void;
  /** Report a message received by the subscriber that could not be delivered. */
  onDropped?: (steer: ForwardedSteer) => void;
}): SteerForwarder {
  const grace = opts.graceMs ?? DEFAULT_STEER_CLOSE_GRACE_MS;
  let writable: NodeJS.WritableStream | null = null;
  let sawResult = false;
  let torn = false;
  let graceTimer: ReturnType<typeof setTimeout> | null = null;

  opts.subscriber.on('message', (_channel: string, raw: string) => {
    // Drop once the turn's result latched (one turn per invocation) or if stdin
    // is gone; the writable.writable check + the slice-2 stdin 'error' handler
    // make a write-after-end race a no-op rather than a worker crash (Hole C).
    const steer = parseSteerMessage(raw);
    if (!steer) return;
    if (sawResult || torn || !writable || !writable.writable) {
      opts.onDropped?.(steer);
      return;
    }
    try {
      if (opts.deliver) opts.deliver(steer);
      else writable.write(steeringUserMessageLine(steer.text, { steer: opts.steerFlag }));
    } catch (err) {
      log.warn({ err }, 'steer stdin write failed');
      opts.onDropped?.(steer);
      return;
    }
    opts.onWritten?.(steer);
  });

  const teardown = (): void => {
    if (torn) return;
    torn = true;
    if (graceTimer) {
      clearTimeout(graceTimer);
      graceTimer = null;
    }
    void opts.subscriber.unsubscribe().catch(() => undefined);
    void opts.subscriber.quit().catch(() => undefined);
    const w = writable;
    writable = null;
    if (w && w.writable) {
      try {
        w.end();
      } catch {
        /* stdin already closed */
      }
    }
  };

  return {
    captureWritable(w: NodeJS.WritableStream): void {
      writable = w;
    },
    onResult(): void {
      if (sawResult) return;
      sawResult = true; // stop forwarding immediately
      graceTimer = setTimeout(teardown, grace); // close stdin -> CLI EOFs -> exits
    },
    teardown,
  };
}

/** Parse a steer channel payload. The API publishes JSON `{id,text}`; tolerate a
 *  legacy bare-string payload (no id) so an in-flight message survives a rolling
 *  api/worker restart. Returns null only for an empty payload. */
function parseSteerMessage(raw: string): ForwardedSteer | null {
  try {
    const obj = JSON.parse(raw) as { id?: unknown; text?: unknown; system?: unknown };
    if (obj && typeof obj === 'object' && typeof obj.text === 'string') {
      const steer: ForwardedSteer = {
        id: typeof obj.id === 'string' ? obj.id : '',
        text: obj.text,
      };
      // Only the JSON branch can be system: a bare-string payload is a legacy steer from the
      // api's own route, which only a person reaches.
      if (obj.system === true) steer.system = true;
      return steer;
    }
  } catch {
    // not JSON — fall through to the bare-string path
  }
  return raw ? { id: '', text: raw } : null;
}

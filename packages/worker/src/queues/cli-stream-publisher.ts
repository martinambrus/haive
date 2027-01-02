import { logger } from '@haive/shared';
import { getPatientRedis, getRedis } from '../redis.js';

const log = logger.child({ module: 'cli-stream-publisher' });

const STREAM_PREFIX = 'cli-stream:';
/** Approximate cap on per-invocation stream length; XADD MAXLEN ~ trims to
 *  the nearest "round" length for performance. ~5k entries lets a 5-minute
 *  CLI stream replay fully on tab open without ballooning Redis. */
const STREAM_MAXLEN = 5000;
/** Keep the stream around for 10 min after the invocation ends so a user
 *  who opens the Terminal tab after-the-fact still sees the final output. */
export const STREAM_TTL_SECONDS = 600;
/** Live TTL, refreshed on EVERY frame written to a stream. publishCliExit sets a TTL only on
 *  a clean/handled exit; an invocation that is superseded, or whose worker is SIGKILLed by a
 *  tsx reload, never reaches it — so without a write-time refresh the key lives forever
 *  (ttl=-1) and leaks Redis to OOM (256MB maxmemory, noeviction). This bounds every stream's
 *  lifetime to its last write + this TTL. MUST exceed the max invocation timeout — the 2h
 *  OLLAMA_CLI_TIMEOUT_MS floor (exec-core.ts) — so a live but output-silent run never has its
 *  stream expire mid-run; bump this if that config is raised past ~2h. */
export const CLI_STREAM_LIVE_TTL_SECONDS = 3 * 60 * 60; // 3h

export type StreamFrameKind =
  'stdout' | 'stderr' | 'text' | 'exit' | 'steer' | 'steer_consumed' | 'retry' | 'retry_resolved';

export function streamKey(invocationId: string): string {
  return `${STREAM_PREFIX}${invocationId}`;
}

/** Pending finite-client writes must settle before a second connection closes the stream. */
const pendingChunks = new Map<string, Set<Promise<void>>>();
export const CLI_EXIT_WAIT_MS = 5_000;

export async function publishCliChunk(
  invocationId: string | null | undefined,
  stream: 'stdout' | 'stderr' | 'text',
  data: string,
): Promise<void> {
  if (!invocationId || !data) return;
  const pending = pendingChunks.get(invocationId) ?? new Set<Promise<void>>();
  pendingChunks.set(invocationId, pending);
  const writing = (async () => {
    try {
      // Pipeline the append with a TTL refresh (one round-trip) so a stream that stops being
      // written — orphaned by a worker SIGKILL, superseded — still expires instead of leaking.
      await getRedis()
        .multi()
        .xadd(
          streamKey(invocationId),
          'MAXLEN',
          '~',
          STREAM_MAXLEN,
          '*',
          'stream',
          stream,
          'data',
          data,
        )
        .expire(streamKey(invocationId), CLI_STREAM_LIVE_TTL_SECONDS)
        .exec();
    } catch (err) {
      log.warn({ err, invocationId }, 'publishCliChunk failed');
    }
  })();
  pending.add(writing);
  try {
    await writing;
  } finally {
    pending.delete(writing);
    if (pending.size === 0) pendingChunks.delete(invocationId);
  }
}

/** Publish a `steer` frame: a user message was written to stdin, or dropped
 *  when `delivered: false` is supplied.
 *
 *  Carries the TEXT, because nothing else does — the binary never echoes an injected steer
 *  (see the boundary comment in stream.ts), so without this frame the Clean tab has no copy
 *  of what the user said and the model's reply reads as an answer to nothing.
 *
 *  An empty id is NOT dropped here, unlike `publishCliSteerConsumed`: a legacy bare-string
 *  steer still changed the run and still belongs in the transcript. There is simply nothing
 *  to correlate it with later. The soft-timeout wind-down never reaches this function at all
 *  — it is marked `system` at its source and filtered before the echo. */
export async function publishCliSteer(
  invocationId: string | null | undefined,
  steer: { id: string; text: string; delivered?: false },
): Promise<void> {
  if (!invocationId || !steer.text) return;
  try {
    // Same TTL refresh as publishCliChunk: any write keeps the live stream from leaking.
    await getRedis()
      .multi()
      .xadd(
        streamKey(invocationId),
        'MAXLEN',
        '~',
        STREAM_MAXLEN,
        '*',
        'stream',
        'steer',
        'id',
        steer.id,
        'text',
        steer.text,
        ...(steer.delivered === false ? ['delivered', 'false'] : []),
      )
      .expire(streamKey(invocationId), CLI_STREAM_LIVE_TTL_SECONDS)
      .exec();
  } catch (err) {
    log.warn({ err, invocationId }, 'publishCliSteer failed');
  }
}

/** Publish a `steer_consumed` frame: the steer with this client id has been
 *  drained by the model at a tool-call boundary. The viewer ticks the matching
 *  list row. Skipped for an empty id (legacy bare-string steer with no id —
 *  nothing the viewer could correlate it to). */
export async function publishCliSteerConsumed(
  invocationId: string | null | undefined,
  steerId: string,
): Promise<void> {
  if (!invocationId || !steerId) return;
  try {
    // Same TTL refresh as publishCliChunk: any write keeps the live stream from leaking.
    await getRedis()
      .multi()
      .xadd(
        streamKey(invocationId),
        'MAXLEN',
        '~',
        STREAM_MAXLEN,
        '*',
        'stream',
        'steer_consumed',
        'id',
        steerId,
      )
      .expire(streamKey(invocationId), CLI_STREAM_LIVE_TTL_SECONDS)
      .exec();
  } catch (err) {
    log.warn({ err, invocationId }, 'publishCliSteerConsumed failed');
  }
}

/** Publish a `steerable` frame: whether this invocation still takes a steer, when that changes
 *  part-way — a codex app-server run that fell back to `codex exec`. The viewer reads it exactly
 *  like the flag on the api's `connected` frame, so an open terminal drops its steer box. */
export async function publishCliSteerable(
  invocationId: string | null | undefined,
  steerable: boolean,
): Promise<void> {
  if (!invocationId) return;
  try {
    // Same TTL refresh as publishCliChunk: any write keeps the live stream from leaking.
    await getRedis()
      .multi()
      .xadd(
        streamKey(invocationId),
        'MAXLEN',
        '~',
        STREAM_MAXLEN,
        '*',
        'stream',
        'steerable',
        'value',
        steerable ? 'true' : 'false',
      )
      .expire(streamKey(invocationId), CLI_STREAM_LIVE_TTL_SECONDS)
      .exec();
  } catch (err) {
    log.warn({ err, invocationId }, 'publishCliSteerable failed');
  }
}

/** Publish a `retry` frame: the CLI hit a transient API failure and is backing off. The viewer
 *  shows a breathing indicator beside its tabs, because the run otherwise looks frozen.
 *
 *  Fields are written verbatim from the CLI's own api_retry event and only when it carried them
 *  — an absent `errorStatus` is itself the signal that no HTTP response arrived. Wording is the
 *  viewer's job. */
export async function publishCliRetry(
  invocationId: string | null | undefined,
  info: {
    attempt: number;
    maxRetries: number | null;
    errorStatus: number | null;
    error: string | null;
  },
): Promise<void> {
  if (!invocationId) return;
  const fields: string[] = ['stream', 'retry', 'attempt', String(info.attempt)];
  if (info.maxRetries !== null) fields.push('maxRetries', String(info.maxRetries));
  if (info.errorStatus !== null) fields.push('errorStatus', String(info.errorStatus));
  if (info.error) fields.push('error', info.error);
  try {
    // Same TTL refresh as publishCliChunk: any write keeps the live stream from leaking.
    await getRedis()
      .multi()
      .xadd(streamKey(invocationId), 'MAXLEN', '~', STREAM_MAXLEN, '*', ...fields)
      .expire(streamKey(invocationId), CLI_STREAM_LIVE_TTL_SECONDS)
      .exec();
  } catch (err) {
    log.warn({ err, invocationId }, 'publishCliRetry failed');
  }
}

/** Publish a `retry_resolved` frame: the CLI produced a non-retry event, so it is talking
 *  again. Clears the viewer's indicator. */
export async function publishCliRetryResolved(
  invocationId: string | null | undefined,
): Promise<void> {
  if (!invocationId) return;
  try {
    await getRedis()
      .multi()
      .xadd(
        streamKey(invocationId),
        'MAXLEN',
        '~',
        STREAM_MAXLEN,
        '*',
        'stream',
        'retry_resolved',
        'at',
        String(Date.now()),
      )
      .expire(streamKey(invocationId), CLI_STREAM_LIVE_TTL_SECONDS)
      .exec();
  } catch (err) {
    log.warn({ err, invocationId }, 'publishCliRetryResolved failed');
  }
}

export async function publishCliExit(
  invocationId: string | null | undefined,
  code: number | null,
  tuning: { waitMs?: number } = {},
): Promise<void> {
  if (!invocationId) return;
  let expired = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      (async () => {
        // Chunks use another socket. Closing first makes the API discard their late frames.
        await Promise.all(pendingChunks.get(invocationId) ?? []);
        if (expired) return;
        const r = getPatientRedis();
        await r.xadd(streamKey(invocationId), '*', 'stream', 'exit', 'code', String(code ?? -1));
        await r.expire(streamKey(invocationId), STREAM_TTL_SECONDS);
      })(),
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          expired = true;
          reject(new Error('CLI exit frame deadline exceeded'));
        }, tuning.waitMs ?? CLI_EXIT_WAIT_MS);
      }),
    ]);
  } catch (err) {
    log.warn({ err, invocationId }, 'publishCliExit failed');
  } finally {
    clearTimeout(timer);
  }
}

/** Wraps a chunk callback so each chunk is also published to the
 *  invocation's Redis stream. When invocationId is null the original
 *  callback runs unmodified — used for one-off spawners (auth-status,
 *  version-refresh) that don't have an invocation row. */
export function wrapStreamCallback(
  invocationId: string | null | undefined,
  stream: 'stdout' | 'stderr',
  original?: (chunk: string) => void,
): ((chunk: string) => void) | undefined {
  if (!invocationId) return original;
  return (chunk: string) => {
    if (original) {
      try {
        original(chunk);
      } catch (err) {
        log.warn({ err, invocationId, stream }, 'inner chunk callback threw');
      }
    }
    void publishCliChunk(invocationId, stream, chunk);
  };
}

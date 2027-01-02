import { readForgeErrorExcerpt, readForgeJson } from '@haive/shared/forge';
import { safeErrorMessage } from '@haive/shared/logger';
import { assertUserPostgresDsn, userPostgresErrorMessage } from '@haive/shared/egress';
import { Hono } from 'hono';
import { streamSSE } from 'hono/streaming';
import { OllamaProbeTimeoutError, probeGlobalKbEmbedding } from '../lib/global-kb-embed-probe.js';
import {
  INVALID_BODY_CODE,
  INVALID_BODY_MESSAGE,
  isJsonObject,
  requireJsonObject,
} from '../lib/json-object.js';
import { OLLAMA_MODEL_NOT_ALLOWED_MESSAGE } from '@haive/shared';
import { mayPullOllamaModel } from '../lib/ollama-pull-policy.js';
import { probeEgressFor } from '../lib/probe-hosts.js';
import { requireAuth } from '../middleware/auth.js';
import type { AppEnv } from '../context.js';

const CONNECT_TIMEOUT_MS = 10_000;
// A partial line (no newline yet) from the pull stream longer than this stops the pull.
const PULL_LINE_MAX_BYTES = 64 * 1024;
// Total bytes read from the pull stream; over this the pull stops.
const PULL_STREAM_MAX_BYTES = 64 * 1024 * 1024;
// No progress (headers, a chunk) from the pull upstream for this long stops the pull; not a total cap.
const PULL_IDLE_MS = 10 * 60_000;

const tooling = new Hono<AppEnv>();
tooling.use('*', requireAuth);

/* ------------------------------------------------------------------ */
/* PostgreSQL connection test                                          */
/* ------------------------------------------------------------------ */

tooling.post('/test-postgres', async (c) => {
  const body = requireJsonObject<{ connectionString?: string }>(await c.req.json());
  const connStr = body.connectionString;
  if (!connStr || typeof connStr !== 'string') {
    return c.json({ ok: false, error: 'connectionString is required' }, 400);
  }

  const { pgSocket } = await probeEgressFor(c);
  try {
    assertUserPostgresDsn(connStr);
    const postgres = (await import('postgres')).default;
    const sql = postgres(connStr, {
      ...(pgSocket ? { socket: pgSocket } : {}),
      max: 1,
      connect_timeout: CONNECT_TIMEOUT_MS / 1000,
      idle_timeout: 5,
    });
    try {
      const rows = await sql`SELECT 1 AS ok`;
      const ok = Array.isArray(rows) && rows.length > 0;
      await sql.end({ timeout: 5 });
      return c.json({ ok, version: null });
    } catch (err) {
      await sql.end({ timeout: 5 }).catch(() => {});
      return c.json({
        ok: false,
        error: userPostgresErrorMessage(err),
      });
    }
  } catch (err) {
    return c.json({
      ok: false,
      error: userPostgresErrorMessage(err),
    });
  }
});

/* ------------------------------------------------------------------ */
/* Ollama connection + model test                                      */
/* ------------------------------------------------------------------ */

tooling.post('/test-ollama', async (c) => {
  const body = requireJsonObject<{
    ollamaUrl?: string;
    model?: string;
    dimensions?: number;
  }>(await c.req.json());
  const url = body.ollamaUrl;
  if (!url || typeof url !== 'string') {
    return c.json({ ok: false, error: 'ollamaUrl is required' }, 400);
  }

  const { fetchFn } = await probeEgressFor(c);
  // Test connectivity
  try {
    const resp = await fetchFn(`${url}/api/tags`, {
      signal: AbortSignal.timeout(CONNECT_TIMEOUT_MS),
    });
    if (!resp.ok) {
      await resp.body?.cancel().catch(() => {});
      return c.json({
        ok: false,
        reachable: false,
        error: `Ollama returned HTTP ${resp.status}`,
      });
    }
    const data = (await readForgeJson(resp)) as { models?: { name: string }[] };
    const models = (data.models ?? []).map((m) => m.name);

    // Check if requested model exists
    let modelFound: boolean | null = null;
    if (body.model && typeof body.model === 'string') {
      const needle = body.model;
      modelFound = models.some(
        (m) => m === needle || m === `${needle}:latest` || m.startsWith(`${needle}:`),
      );
    }

    // Embedding-dimension check. Only when the model is actually present (so an
    // unpulled model stays a fast reachability test) and an expected dimension
    // was supplied. Generating an embedding loads + runs the model, so this is
    // the slow part — it mirrors the global KB Ollama test and confirms the
    // model's real output width matches the configured `embeddingDimensions`.
    let dims: number | null = null;
    let dimsMatch: boolean | null = null;
    let dimsError: string | undefined;
    let probeTimedOut = false;
    if (modelFound && body.model && typeof body.dimensions === 'number') {
      try {
        const [vec] = await probeGlobalKbEmbedding(url, body.model, {
          fetchFn,
          signal: c.req.raw.signal,
        });
        dims = vec?.length ?? 0;
        dimsMatch = dims === body.dimensions;
      } catch (err) {
        if (err instanceof OllamaProbeTimeoutError) {
          probeTimedOut = true;
        }
        dimsError = safeErrorMessage(err);
      }
    }

    return c.json({
      ok: true,
      reachable: true,
      modelCount: models.length,
      modelFound,
      models: models.slice(0, 50),
      dims,
      dimsMatch,
      expectedDims: typeof body.dimensions === 'number' ? body.dimensions : null,
      dimsError,
      ...(probeTimedOut ? { code: 'ollama_probe_timeout', retryable: true } : {}),
    });
  } catch (err) {
    return c.json({
      ok: false,
      reachable: false,
      error: safeErrorMessage(err),
    });
  }
});

/* ------------------------------------------------------------------ */
/* Ollama model capabilities                                           */
/* ------------------------------------------------------------------ */

/** Does this Ollama model reason at all?
 *
 *  `/api/show` returns a `capabilities` array; `"thinking"` is present exactly when
 *  the model can produce a reasoning trace. Answers for cloud tags too — a
 *  `:cloud` model registered on the daemon shows its capabilities even though its
 *  weights live upstream.
 *
 *  Purely an ADVISORY for the reasoning-effort selector, never a gate. Ollama's
 *  Anthropic middleware sets `relax_thinking`, so on `/v1/messages` a model without
 *  the capability has its think value nulled with a warning instead of the 400
 *  `/api/chat` would return — a run can't break on a wrong or missing answer here.
 *  Degrades like /test-ollama: an unreachable daemon or an unknown model answers
 *  `found:false` with a null verdict rather than failing the request. */
tooling.post('/ollama-model-capabilities', async (c) => {
  const body = requireJsonObject<{ ollamaUrl?: string; model?: string }>(await c.req.json());
  const url = body.ollamaUrl;
  const model = body.model;
  if (!url || typeof url !== 'string' || !model || typeof model !== 'string') {
    return c.json({ ok: false, error: 'ollamaUrl and model are required' }, 400);
  }

  const { fetchFn } = await probeEgressFor(c);
  try {
    const resp = await fetchFn(`${url}/api/show`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model }),
      signal: AbortSignal.timeout(CONNECT_TIMEOUT_MS),
    });
    if (resp.status === 404) {
      await resp.body?.cancel().catch(() => {});
      return c.json({
        ok: true,
        reachable: true,
        found: false,
        capabilities: [],
        supportsThinking: null,
      });
    }
    if (!resp.ok) {
      await resp.body?.cancel().catch(() => {});
      return c.json({
        ok: true,
        reachable: true,
        found: false,
        capabilities: [],
        supportsThinking: null,
        error: `Ollama returned HTTP ${resp.status}`,
      });
    }
    const data = (await readForgeJson(resp)) as { capabilities?: string[] };
    const capabilities = Array.isArray(data.capabilities) ? data.capabilities : [];
    return c.json({
      ok: true,
      reachable: true,
      found: true,
      capabilities,
      supportsThinking: capabilities.includes('thinking'),
    });
  } catch (err) {
    return c.json({
      ok: true,
      reachable: false,
      found: false,
      capabilities: [],
      supportsThinking: null,
      error: safeErrorMessage(err),
    });
  }
});

/* ------------------------------------------------------------------ */
/* Ollama model pull (SSE streaming)                                   */
/* ------------------------------------------------------------------ */

const activePulls = new Map<string, AbortController>();

tooling.post('/pull-ollama-model', async (c) => {
  let raw: unknown;
  let invalidJson = false;
  try {
    raw = await c.req.json();
  } catch {
    invalidJson = true;
  }
  // Refuse before SSE commits the 200 headers or any request reaches the daemon.
  if (
    isJsonObject(raw) &&
    typeof raw.model === 'string' &&
    raw.model &&
    !(await mayPullOllamaModel(c.get('userRole'), raw.model))
  ) {
    return c.json(
      {
        error: OLLAMA_MODEL_NOT_ALLOWED_MESSAGE,
        code: 'ollama_model_not_allowed',
      },
      403,
    );
  }
  const { fetchFn } = await probeEgressFor(c);
  const pullId = crypto.randomUUID();

  return streamSSE(c, async (stream) => {
    if (invalidJson) {
      await stream.writeSSE({
        data: JSON.stringify({ error: 'Invalid JSON body' }),
        event: 'error',
      });
      return;
    }
    // An event, not a throw: a thrown HttpError inside streamSSE only closes an empty stream.
    if (!isJsonObject(raw)) {
      await stream.writeSSE({
        data: JSON.stringify({ error: INVALID_BODY_MESSAGE, code: INVALID_BODY_CODE }),
        event: 'error',
      });
      return;
    }
    const body = raw as { ollamaUrl?: string; model?: string };

    const url = body.ollamaUrl;
    const model = body.model;
    if (!url || typeof url !== 'string' || !model || typeof model !== 'string') {
      await stream.writeSSE({
        data: JSON.stringify({ error: 'ollamaUrl and model are required' }),
        event: 'error',
      });
      return;
    }

    const controller = new AbortController();
    activePulls.set(pullId, controller);

    // A cap trip is an error, not a cancel: the catch tells them apart by this cause.
    let stopCause: string | null = null;
    let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
    let idleTimer: ReturnType<typeof setTimeout> | undefined;
    let rejectWait: ((reason: Error) => void) | undefined;
    let stopped = false;
    let disconnected = false;
    const stop = (cause: string | null = null) => {
      if (stopped) return;
      stopped = true;
      stopCause = cause;
      controller.abort();
      reader?.cancel().catch(() => {});
      rejectWait?.(new Error(cause ?? 'cancelled'));
    };
    const armIdle = () => {
      clearTimeout(idleTimer);
      idleTimer = setTimeout(
        () => stop('Ollama pull stopped: the server sent nothing for 10 minutes'),
        PULL_IDLE_MS,
      );
    };
    // A custom fetchFn may ignore the signal, so every wait is cut short by the stop.
    // One reject slot, overwritten per wait: nothing accumulates per read.
    const guarded = <T>(wait: Promise<T>) =>
      new Promise<T>((resolve, reject) => {
        wait.then(resolve, reject);
        if (stopped) return reject(new Error(stopCause ?? 'cancelled'));
        rejectWait = reject;
      });

    // Hono response cancellation and the Node adapter's request abort both end the pull.
    const disconnect = () => {
      disconnected = true;
      stop();
    };
    const cancel = () => stop();
    controller.signal.addEventListener('abort', cancel, { once: true });
    stream.onAbort(disconnect);
    c.req.raw.signal.addEventListener('abort', disconnect, { once: true });
    if (stream.aborted || c.req.raw.signal.aborted) disconnect();
    const writeSSE = (message: Parameters<typeof stream.writeSSE>[0]) =>
      disconnected ? Promise.resolve() : stream.writeSSE(message);

    try {
      if (disconnected) return;
      await writeSSE({
        data: JSON.stringify({ pullId, status: 'starting', model }),
        event: 'start',
      });

      if (stopped) throw new Error(stopCause ?? 'cancelled');
      armIdle();
      const resp = await guarded(
        fetchFn(`${url}/api/pull`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ model, stream: true }),
          signal: controller.signal,
        }),
      );
      armIdle();

      if (!resp.ok) {
        // A user-supplied URL: only a bounded excerpt of its error body is read (no credential here).
        const text = await guarded(readForgeErrorExcerpt(resp, ''));
        await writeSSE({
          data: JSON.stringify({
            error: `Ollama returned HTTP ${resp.status}: ${text.slice(0, 200)}`,
          }),
          event: 'error',
        });
        return;
      }

      reader = resp.body?.getReader();
      if (!reader) {
        await writeSSE({
          data: JSON.stringify({ error: 'No response body from Ollama' }),
          event: 'error',
        });
        return;
      }

      const decoder = new TextDecoder();
      let buffer = '';
      let streamed = 0;

      while (true) {
        const { done, value } = await guarded(reader.read());
        if (done) break;
        armIdle();

        streamed += value.byteLength;
        if (streamed > PULL_STREAM_MAX_BYTES) {
          stop('Ollama pull stopped: more than 64 MiB of progress was streamed');
          break;
        }
        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split('\n');
        buffer = lines.pop() ?? '';
        if (Buffer.byteLength(buffer) > PULL_LINE_MAX_BYTES) {
          stop('Ollama pull stopped: a line from the server exceeded 64 KiB');
          break;
        }

        for (const line of lines) {
          const trimmed = line.trim();
          if (!trimmed) continue;
          try {
            const obj = JSON.parse(trimmed) as {
              status?: string;
              digest?: string;
              total?: number;
              completed?: number;
              error?: unknown;
            };
            if (obj.error) {
              await writeSSE({
                data: JSON.stringify({ error: String(obj.error).slice(0, 200) }),
                event: 'error',
              });
              return;
            }
            await writeSSE({
              data: JSON.stringify({
                status: obj.status,
                digest: obj.digest,
                total: obj.total,
                completed: obj.completed,
              }),
              event: 'progress',
            });
          } catch {
            // skip malformed lines
          }
        }
      }

      if (stopCause) throw new Error(stopCause);
      await writeSSE({
        data: JSON.stringify({ status: 'success', model }),
        event: 'done',
      });
    } catch (err) {
      if (disconnected) return;
      if (stopCause) {
        await writeSSE({
          data: JSON.stringify({ error: stopCause }),
          event: 'error',
        });
      } else if (controller.signal.aborted) {
        await writeSSE({
          data: JSON.stringify({ status: 'cancelled' }),
          event: 'cancelled',
        });
      } else {
        await writeSSE({
          data: JSON.stringify({ error: safeErrorMessage(err) }),
          event: 'error',
        });
      }
    } finally {
      clearTimeout(idleTimer);
      c.req.raw.signal.removeEventListener('abort', disconnect);
      controller.signal.removeEventListener('abort', cancel);
      activePulls.delete(pullId);
      // An early return (an in-stream error line) must release the upstream; a no-op after a finished stream.
      controller.abort();
      reader?.cancel().catch(() => {});
    }
  });
});

tooling.post('/cancel-pull', async (c) => {
  const body = requireJsonObject<{ pullId?: string }>(await c.req.json());
  if (!body.pullId) {
    return c.json({ ok: false, error: 'pullId required' }, 400);
  }
  const controller = activePulls.get(body.pullId);
  if (controller) {
    controller.abort();
    activePulls.delete(body.pullId);
    return c.json({ ok: true, cancelled: true });
  }
  return c.json({ ok: true, cancelled: false });
});

export { tooling as toolingRoutes };

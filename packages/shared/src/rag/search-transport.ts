import { z } from 'zod';
import type { RagConnection } from './connection.js';

// The worker's dispatch-read bounds, for each store; a query embed runs before its store is queried.
export const RAG_SEARCH_CONNECT_TIMEOUT_SECONDS = 3;
export const RAG_SEARCH_DEADLINE_MS = 6_000;
export const RAG_SEARCH_STATEMENT_TIMEOUT_MS = 3_000;
export const RAG_SEARCH_MAX_TOP_K = 50;
/** Equal to the api's `SANDBOX_BODY_LIMIT_BYTES`; a test pins the two together. */
export const RAG_SEARCH_BODY_LIMIT_BYTES = 64 * 1024;

export function bearerToken(header: string | undefined): string {
  const value = header ?? '';
  return value.startsWith('Bearer ') ? value.slice(7) : '';
}

/** Lenient on purpose: a `top_k` that is not a positive integer is ignored, never rejected.
 *  Null means the request has no usable query. */
export function parseRagSearchRequest(body: unknown): { query: string; topK?: number } | null {
  const raw = body as { query?: unknown; top_k?: unknown } | null | undefined;
  const query = typeof raw?.query === 'string' ? raw.query.trim() : '';
  if (query.length === 0) return null;
  const topK =
    typeof raw?.top_k === 'number' && Number.isInteger(raw.top_k) && raw.top_k > 0
      ? Math.min(raw.top_k, RAG_SEARCH_MAX_TOP_K)
      : undefined;
  return topK === undefined ? { query } : { query, topK };
}

/** Destroys the pool at the deadline and on failure: a graceful close waits out its own timeout. */
export async function withinDeadline<T>(
  conn: RagConnection,
  work: (conn: RagConnection) => Promise<T>,
): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(new Error(`local rag search exceeded ${RAG_SEARCH_DEADLINE_MS} ms`)),
      RAG_SEARCH_DEADLINE_MS,
    );
  });
  try {
    return await Promise.race([work(conn), deadline]);
  } catch (err) {
    void conn.pg.end({ timeout: 0 }).catch(() => {});
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

const rankSchema = z.number().nullable();

/** Transport contract for tests and proxies; production responses are not rejected against it. */
export const ragSearchHitSchema = z.object({
  sourcePath: z.string(),
  sectionId: z.string(),
  chunkIndex: z.number(),
  sourceType: z.string(),
  content: z.string(),
  denseSim: z.number(),
  tsNorm: z.number(),
  hybrid: z.number(),
  rrf: z.number(),
  ranks: z.object({ dense: rankSchema, fts: rankSchema, ident: rankSchema }).optional(),
  scope: z.enum(['local', 'global']).optional(),
});

export const ragSearchResponseSchema = z.object({
  hits: z.array(ragSearchHitSchema),
  note: z.string().optional(),
});

export type RagSearchHitTransport = z.infer<typeof ragSearchHitSchema>;
export type RagSearchResponse = z.infer<typeof ragSearchResponseSchema>;

import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import postgres from 'postgres';
import { logger } from '@haive/shared';
import {
  RAG_SEARCH_BODY_LIMIT_BYTES,
  RAG_SEARCH_CONNECT_TIMEOUT_SECONDS,
  RAG_SEARCH_STATEMENT_TIMEOUT_MS,
  bearerToken,
  parseRagSearchRequest,
  ragHybridSearch,
  withinDeadline,
  type RagConnection,
} from '@haive/shared/rag';
import { signTaskToken, verifyTaskToken } from '@haive/shared/task-token';
import type { LexicalCorpus } from './payloads.js';

export interface RetrievalServiceConfig {
  /** The only connection the service opens: a read-only role on the restored scratch store. */
  storeUrl: string;
  settings: LexicalCorpus['settings'];
  repositoryId: string;
  /** Per observation, random; the unit binding claim every accepted token must carry. */
  signingKey: string;
  taskId: string;
  connectPg?: (url: string, options: postgres.Options<Record<string, never>>) => postgres.Sql;
  log?: Pick<typeof logger, 'warn' | 'error'>;
}

export interface RetrievalStats {
  served: number;
  denied: number;
  failed: number;
}

// The lexical branch never reads the vector width; the value only completes the connection shape.
const INERT_DIMENSIONS = 8;
const MIN_SIGNING_KEY_CHARS = 32;

export function mintRetrievalToken(i: {
  signingKey: string;
  taskId: string;
  ttlSeconds: number;
}): string {
  return signTaskToken({ aud: 'rag', taskId: i.taskId, ttlSeconds: i.ttlSeconds }, i.signingKey);
}

function send(
  res: ServerResponse,
  status: number,
  body: unknown,
  extra: Record<string, string> = {},
) {
  const text = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json',
    'content-length': Buffer.byteLength(text),
    ...extra,
  });
  res.end(text);
}

/** Resolves the parsed body, or null once the cap is crossed (the caller answers 413). */
function readBody(req: IncomingMessage): Promise<{ value: unknown } | null> {
  return new Promise((resolve, reject) => {
    if (Number(req.headers['content-length']) > RAG_SEARCH_BODY_LIMIT_BYTES) return resolve(null);
    const chunks: Buffer[] = [];
    let size = 0;
    let over = false;
    req.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (over) return;
      if (size > RAG_SEARCH_BODY_LIMIT_BYTES) {
        over = true;
        chunks.length = 0;
        return resolve(null);
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (over) return;
      try {
        resolve({ value: JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown });
      } catch {
        resolve({ value: null });
      }
    });
    req.on('error', reject);
  });
}

export function createRetrievalHandler(cfg: RetrievalServiceConfig) {
  if ((cfg.settings as { lexicalOnly: unknown }).lexicalOnly !== true)
    throw new Error('retrieval service refuses settings that are not lexicalOnly');
  if (cfg.taskId === '') throw new Error('retrieval service needs a unit task id');
  if (cfg.signingKey.length < MIN_SIGNING_KEY_CHARS)
    throw new Error(`retrieval service signing key needs ${MIN_SIGNING_KEY_CHARS}+ characters`);
  const log = cfg.log ?? logger.child({ module: 'benchmark-retrieval' });
  const connectPg = cfg.connectPg ?? ((url, options) => postgres(url, options));
  const stats: RetrievalStats = { served: 0, denied: 0, failed: 0 };

  async function search(query: string, topK: number | undefined) {
    const pg = connectPg(cfg.storeUrl, {
      max: 1,
      connect_timeout: RAG_SEARCH_CONNECT_TIMEOUT_SECONDS,
      fetch_types: false,
      onnotice: () => {},
    });
    const conn: RagConnection = {
      mode: 'internal',
      pg,
      embeddingDimensions: INERT_DIMENSIONS,
      close: () => pg.end({ timeout: 1 }),
    };
    try {
      const hits = await withinDeadline(conn, (store) =>
        store.pg.begin('read only', async (tx) => {
          await tx.unsafe(`SET LOCAL statement_timeout = '${RAG_SEARCH_STATEMENT_TIMEOUT_MS}ms'`);
          return ragHybridSearch(
            { ...store, pg: tx as unknown as RagConnection['pg'] },
            [],
            query,
            {
              ...cfg.settings,
              lexicalOnly: true,
              strictIdentifierStats: true,
              ...(topK ? { topK } : {}),
            },
            undefined,
            cfg.repositoryId,
          );
        }),
      );
      // Production's merge of local hits with no global hits is exactly this stable rrf order.
      return hits.map((h) => ({ ...h, scope: 'local' as const })).sort((a, b) => b.rrf - a.rrf);
    } finally {
      await conn.close().catch(() => {});
    }
  }

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (new URL(req.url ?? '/', 'http://retrieval.invalid').pathname !== '/rag/search')
      return send(res, 404, { error: 'Not Found', code: null });
    if (req.method !== 'POST')
      return send(res, 405, { error: 'Method Not Allowed', code: null }, { allow: 'POST' });
    const body = await readBody(req);
    if (!body)
      return send(
        res,
        413,
        { error: `Request body exceeds ${RAG_SEARCH_BODY_LIMIT_BYTES} bytes`, code: null },
        { connection: 'close' },
      );
    const claims = verifyTaskToken(bearerToken(req.headers.authorization), 'rag', cfg.signingKey);
    if (!claims || claims.taskId !== cfg.taskId) {
      stats.denied++;
      return send(res, 401, { error: 'invalid or missing rag token', code: null });
    }
    const parsed = parseRagSearchRequest(body.value);
    if (!parsed) return send(res, 400, { error: 'query is required', code: null });
    if (parsed.query.includes('\0'))
      return send(res, 400, { error: 'query must not contain NUL', code: null });
    try {
      const hits = await search(parsed.query, parsed.topK);
      stats.served++;
      send(res, 200, { hits });
    } catch (err) {
      stats.failed++;
      // Never the error object: a driver error carries the statement and its parameters.
      log.error({ pgCode: (err as { code?: unknown }).code }, 'retrieval search failed');
      send(res, 500, { error: 'rag search failed', code: null });
    }
  }

  return Object.assign(
    (req: IncomingMessage, res: ServerResponse): void => {
      handle(req, res).catch(() => {
        if (req.readableAborted || res.destroyed) return void res.destroy();
        stats.failed++;
        if (!res.headersSent) send(res, 500, { error: 'rag search failed', code: null });
        else res.destroy();
      });
    },
    { stats: (): RetrievalStats => ({ ...stats }) },
  );
}

export async function startRetrievalServer(
  cfg: RetrievalServiceConfig,
  listen: { host: string; port: number },
): Promise<{ address: AddressInfo; close(): Promise<void>; stats(): RetrievalStats }> {
  const handler = createRetrievalHandler(cfg);
  const server = createServer(handler);
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(listen.port, listen.host, resolve);
  });
  return {
    address: server.address() as AddressInfo,
    stats: handler.stats,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
        server.closeAllConnections();
      }),
  };
}

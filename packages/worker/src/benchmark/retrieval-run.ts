import { request } from 'node:http';
import type postgres from 'postgres';
import { RetrievalConfigError, readRetrievalConfig } from './retrieval-config.js';
import { mintRetrievalToken, startRetrievalServer } from './retrieval-service.js';

const READY_TTL_SECONDS = 60;
const DEFAULT_READY_TIMEOUT_MS = 5000;
const EXIT_OK = 0;
const EXIT_NOT_READY = 1;
const EXIT_CONFIG = 2;

export interface RetrievalRunDeps {
  connectPg?: (url: string, options: postgres.Options<Record<string, never>>) => postgres.Sql;
  signal?: AbortSignal;
  readyTimeoutMs?: number;
  stdout?: { write(text: string): unknown };
}

function probe(
  port: number,
  token: string,
  timeoutMs: number,
): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const payload = JSON.stringify({ query: 'ready' });
    const req = request(
      {
        host: '127.0.0.1',
        port,
        path: '/rag/search',
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'content-length': Buffer.byteLength(payload),
          authorization: `Bearer ${token}`,
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () =>
          resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8') }),
        );
        res.on('error', reject);
      },
    );
    const timer = setTimeout(() => req.destroy(new Error('timeout')), timeoutMs);
    req.on('close', () => clearTimeout(timer));
    req.on('error', reject);
    req.end(payload);
  });
}

async function isReady(
  env: Record<string, string | undefined>,
  deps: RetrievalRunDeps,
): Promise<boolean> {
  const { cfg, port } = readRetrievalConfig(env);
  const token = mintRetrievalToken({
    signingKey: cfg.signingKey,
    taskId: cfg.taskId,
    ttlSeconds: READY_TTL_SECONDS,
  });
  try {
    const answer = await probe(port, token, deps.readyTimeoutMs ?? DEFAULT_READY_TIMEOUT_MS);
    if (answer.status !== 200) return false;
    const parsed = JSON.parse(answer.body) as { hits?: unknown } | null;
    return Array.isArray(parsed?.hits);
  } catch {
    return false;
  }
}

async function serve(
  env: Record<string, string | undefined>,
  deps: RetrievalRunDeps,
): Promise<number> {
  const { cfg, port } = readRetrievalConfig(env);
  const server = await startRetrievalServer(
    { ...cfg, ...(deps.connectPg ? { connectPg: deps.connectPg } : {}) },
    { host: '0.0.0.0', port },
  );
  const out = deps.stdout ?? process.stdout;
  out.write(`${JSON.stringify({ event: 'listening', port: server.address.port })}\n`);
  await new Promise<void>((resolve) => {
    const stop = () => {
      process.off('SIGTERM', stop);
      process.off('SIGINT', stop);
      resolve();
    };
    process.once('SIGTERM', stop);
    process.once('SIGINT', stop);
    if (deps.signal?.aborted) stop();
    deps.signal?.addEventListener('abort', stop, { once: true });
  });
  await server.close();
  return EXIT_OK;
}

export async function runRetrieval(
  env: Record<string, string | undefined>,
  argv: string[],
  deps: RetrievalRunDeps = {},
): Promise<number> {
  try {
    if (argv[0] === '--ready') return (await isReady(env, deps)) ? EXIT_OK : EXIT_NOT_READY;
    return await serve(env, deps);
  } catch (e) {
    if (e instanceof RetrievalConfigError) {
      process.stderr.write(`${JSON.stringify({ code: e.code })}\n`);
      return EXIT_CONFIG;
    }
    return EXIT_NOT_READY;
  }
}

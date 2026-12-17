import { afterEach, describe, expect, it, vi } from 'vitest';
import type { RagConnection } from '../src/rag/connection.js';
import type { RagSearchHit } from '../src/rag/search.js';
import {
  RAG_SEARCH_BODY_LIMIT_BYTES,
  RAG_SEARCH_CONNECT_TIMEOUT_SECONDS,
  RAG_SEARCH_DEADLINE_MS,
  RAG_SEARCH_MAX_TOP_K,
  RAG_SEARCH_STATEMENT_TIMEOUT_MS,
  bearerToken,
  parseRagSearchRequest,
  ragSearchHitSchema,
  ragSearchResponseSchema,
  withinDeadline,
  type RagSearchHitTransport,
} from '../src/rag/search-transport.js';

function legacyBearer(authHeader: string): string {
  return authHeader.startsWith('Bearer ') ? authHeader.slice(7) : '';
}

function legacyParse(rawBody: unknown): { query: string; topK: number | undefined } | null {
  const body = rawBody as { query?: unknown; top_k?: unknown } | null;
  const query = typeof body?.query === 'string' ? body.query.trim() : '';
  if (query.length === 0) return null;
  const topK =
    typeof body?.top_k === 'number' && Number.isInteger(body.top_k) && body.top_k > 0
      ? Math.min(body.top_k, 50)
      : undefined;
  return { query, topK };
}

const TOP_KS: unknown[] = [0, -1, 1, 2.5, '8', NaN, Infinity, 8, 50, 51, 1e9, true, null];
const BODIES: unknown[] = [
  null,
  undefined,
  'text',
  5,
  [],
  {},
  { query: '  x ' },
  { query: 5 },
  { query: '   ' },
  { top_k: 3 },
  ...TOP_KS.map((top_k) => ({ query: 'q', top_k })),
  ...[3, 49, -0, 0.5, '50', [], {}].map((top_k) => ({ query: ' a b\n', top_k })),
  { query: ['x'] },
  { query: {} },
  { query: null },
];
const HEADERS: Array<string | undefined> = [
  undefined,
  '',
  'Bearer',
  'Bearer ',
  'Bearer x',
  'bearer x',
  'Basic x',
  ' Bearer x',
  'Bearer  x',
];

describe('rag search transport parity with the legacy inline route code', () => {
  it('covers at least 40 inputs', () => {
    expect(BODIES.length + HEADERS.length).toBeGreaterThanOrEqual(40);
  });

  it.each(BODIES.map((b, i) => [i, b] as const))(
    'parses body #%i like the route did',
    (_i, body) => {
      const legacy = legacyParse(body);
      const next = parseRagSearchRequest(body);
      if (legacy === null) {
        expect(next).toBeNull();
        return;
      }
      expect(next?.query).toBe(legacy.query);
      expect(next?.topK).toBe(legacy.topK);
    },
  );

  it.each(HEADERS.map((h, i) => [i, h] as const))(
    'reads header #%i like the route did',
    (_i, header) => {
      expect(bearerToken(header)).toBe(legacyBearer(header ?? ''));
    },
  );

  it('keeps the old constants', () => {
    expect(RAG_SEARCH_CONNECT_TIMEOUT_SECONDS).toBe(3);
    expect(RAG_SEARCH_DEADLINE_MS).toBe(6_000);
    expect(RAG_SEARCH_STATEMENT_TIMEOUT_MS).toBe(3_000);
    expect(RAG_SEARCH_MAX_TOP_K).toBe(50);
    expect(RAG_SEARCH_BODY_LIMIT_BYTES).toBe(64 * 1024);
  });
});

function fakeConn(end: () => Promise<void>): RagConnection {
  return {
    mode: 'internal',
    pg: { end } as unknown as RagConnection['pg'],
    embeddingDimensions: 8,
    close: async () => {},
  };
}

describe('withinDeadline', () => {
  afterEach(() => vi.useRealTimers());

  it('rejects at the deadline and destroys the pool', async () => {
    vi.useFakeTimers();
    const end = vi.fn(async () => {});
    const run = withinDeadline(fakeConn(end), () => new Promise<never>(() => {}));
    const settled = run.then(
      () => 'resolved',
      (e: Error) => e.message,
    );
    await vi.advanceTimersByTimeAsync(RAG_SEARCH_DEADLINE_MS);
    expect(await settled).toBe(`local rag search exceeded ${RAG_SEARCH_DEADLINE_MS} ms`);
    expect(end).toHaveBeenCalledWith({ timeout: 0 });
  });

  it('destroys the pool when the work fails', async () => {
    const end = vi.fn(async () => {});
    await expect(
      withinDeadline(fakeConn(end), async () => {
        throw new Error('boom');
      }),
    ).rejects.toThrow('boom');
    expect(end).toHaveBeenCalledTimes(1);
  });

  it('returns the work result and leaves the pool open', async () => {
    const end = vi.fn(async () => {});
    await expect(withinDeadline(fakeConn(end), async () => 7)).resolves.toBe(7);
    expect(end).not.toHaveBeenCalled();
  });
});

const SAMPLE: RagSearchHit = {
  sourcePath: 'src/a.ts',
  sectionId: '',
  chunkIndex: 0,
  sourceType: 'code',
  content: 'text',
  denseSim: 0,
  tsNorm: 0.4,
  hybrid: 0.1,
  rrf: 0.03,
  ranks: { dense: null, fts: 1, ident: 2 },
  scope: 'local',
};

describe('transport schemas', () => {
  it('accepts a real hit and a response with a note', () => {
    expect(ragSearchHitSchema.safeParse(SAMPLE).success).toBe(true);
    expect(ragSearchResponseSchema.safeParse({ hits: [SAMPLE], note: 'n' }).success).toBe(true);
    expect(ragSearchResponseSchema.safeParse({ hits: [] }).success).toBe(true);
  });

  it('rejects a hit without sourcePath or content', () => {
    const { sourcePath: _s, ...noPath } = SAMPLE;
    const { content: _c, ...noContent } = SAMPLE;
    expect(ragSearchHitSchema.safeParse(noPath).success).toBe(false);
    expect(ragSearchHitSchema.safeParse(noContent).success).toBe(false);
    expect(ragSearchResponseSchema.safeParse({ hits: [noPath] }).success).toBe(false);
  });

  it('is assignable both ways with RagSearchHit', () => {
    const fromShared: RagSearchHitTransport = SAMPLE;
    const fromTransport: RagSearchHit = fromShared;
    expect(fromTransport).toBe(SAMPLE);
  });
});

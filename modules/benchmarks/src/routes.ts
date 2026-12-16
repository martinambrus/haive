import { Hono } from 'hono';
import { z } from 'zod';
import { openModuleDatabase } from '@haive/shared/module-db';
import { HttpError, type AppEnv, type ModuleRouteContext } from '@haive/shared/module-host';
import { BenchmarkStore, parsePageQuery } from './store.js';

import { idSchema, hashSchema, gradeIdentitySchema } from './contracts.js';

/** Auth, admin, and activation guards are supplied by the module loader. */
export default function routes(ctx: ModuleRouteContext): Hono<AppEnv> {
  const app = new Hono<AppEnv>();
  const withStore = async <T>(run: (store: BenchmarkStore) => Promise<T>): Promise<T> => {
    // Per-request handles avoid idle pools obstructing teardown/purge. Only the worker ensures DDL.
    const db = await openModuleDatabase(ctx.db, 'benchmarks', { createIfMissing: false });
    try {
      return await run(new BenchmarkStore(db.sql));
    } finally {
      await db.close();
    }
  };
  const query = (
    raw: Record<string, string[]>,
    identity: 'id' | 'experimentId' | 'runId' | null,
    paged: boolean,
    scope: string,
  ) => {
    try {
      if (Object.values(raw).some((values) => values.length !== 1))
        throw new Error('Duplicate query');
      const shape = {
        ...(identity ? { [identity]: z.uuid() } : {}),
        ...(paged
          ? {
              limit: z
                .string()
                .regex(/^[1-9][0-9]*$/)
                .transform(Number)
                .pipe(z.number().int().max(100))
                .optional(),
              cursor: z.string().min(1).max(2048).optional(),
            }
          : {}),
      };
      const parsed = z
        .strictObject(shape)
        .parse(Object.fromEntries(Object.entries(raw).map(([k, values]) => [k, values[0]])));
      const id = identity ? String((parsed as Record<string, unknown>)[identity]) : null;
      const page = paged
        ? parsePageQuery(
            {
              limit: parsed.limit === undefined ? 50 : parsed.limit,
              ...(parsed.cursor ? { cursor: parsed.cursor } : {}),
            },
            scope + (id ? ':' + id : ''),
          )
        : null;
      return { id, page };
    } catch {
      throw new HttpError(400, 'Invalid benchmark query');
    }
  };
  const detailQuery = <T>(raw: Record<string, string[]>, schema: z.ZodType<T>): T => {
    try {
      if (Object.values(raw).some((values) => values.length !== 1))
        throw new Error('Duplicate query');
      return schema.parse(
        Object.fromEntries(Object.entries(raw).map(([k, values]) => [k, values[0]])),
      );
    } catch {
      throw new HttpError(400, 'Invalid benchmark query');
    }
  };
  app.get('/pack', async (c) => {
    const q = detailQuery(
      c.req.queries(),
      z.strictObject({ packId: idSchema, inputHash: hashSchema, keyHash: hashSchema }),
    );
    const row = await withStore((store) => store.getPack(q.packId, q.inputHash, q.keyHash));
    if (!row) throw new HttpError(404, 'Benchmark pack not found');
    return c.json(row);
  });
  app.get('/grade', async (c) => {
    const q = detailQuery(c.req.queries(), gradeIdentitySchema);
    const row = await withStore((store) =>
      store.getGrade(q.runId, q.graderVersion, q.keyHash, q.replayIdentity),
    );
    if (!row) throw new HttpError(404, 'Benchmark grade not found');
    return c.json(row);
  });
  app.get('/packs', async (c) => {
    const q = query(c.req.queries(), null, true, 'packs');
    return c.json(
      await withStore((store) =>
        store.listPacks({
          limit: q.page!.limit,
          ...(q.page!.cursor ? { cursor: q.page!.cursor } : {}),
        }),
      ),
    );
  });
  app.get('/experiment', async (c) => {
    const q = query(c.req.queries(), 'id', false, '');
    const row = await withStore((store) => store.getExperiment(q.id!));
    if (!row) throw new HttpError(404, 'Benchmark experiment not found');
    return c.json(row);
  });
  app.get('/runs', async (c) => {
    const q = query(c.req.queries(), 'experimentId', true, 'runs');
    return c.json(
      await withStore((store) =>
        store.listRuns(q.id!, {
          limit: q.page!.limit,
          ...(q.page!.cursor ? { cursor: q.page!.cursor } : {}),
        }),
      ),
    );
  });
  app.get('/run', async (c) => {
    const q = query(c.req.queries(), 'id', false, '');
    const row = await withStore((store) => store.getRun(q.id!));
    if (!row) throw new HttpError(404, 'Benchmark run not found');
    return c.json(row);
  });
  app.get('/grades', async (c) => {
    const q = query(c.req.queries(), 'runId', true, 'grades');
    return c.json(
      await withStore((store) =>
        store.listGrades(q.id!, {
          limit: q.page!.limit,
          ...(q.page!.cursor ? { cursor: q.page!.cursor } : {}),
        }),
      ),
    );
  });
  return app;
}

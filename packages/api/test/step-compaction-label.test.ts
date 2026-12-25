import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import { drizzle } from 'drizzle-orm/pg-proxy';
import type { Database } from '@haive/database';
import { resolveContextWindow } from '@haive/shared';
import { enrichStepsWithCliStats } from '../src/routes/tasks/_helpers.js';

// Run the actual production aggregate + scope expression in memory. PostgreSQL's JSON
// aggregate is SQLite's json_group_array here; both support ->> and FILTER.
function setup() {
  const store = new DatabaseSync(':memory:');
  store.exec(`create table cli_invocations (task_id text, task_step_id text,
    summary_for_step_id text, cli_provider_id text, mode text, superseded_at text,
    compaction text, token_usage text);
    create table cli_providers (id text);`);
  const proxy = drizzle(async (query, params) => {
    const bindings: SQLInputValue[] = [];
    const sqlite = query
      .replace(/json_agg\(/g, 'json_group_array(')
      .replace(/\$(\d+)/g, (_, i: string) => {
        bindings.push(params[Number(i) - 1] as SQLInputValue);
        return '?';
      });
    const rows = store.prepare(sqlite).all(...bindings);
    return {
      rows: rows.map((row) =>
        Object.values(row).map((value) => {
          if (typeof value !== 'string' || !value.startsWith('[')) return value;
          // SQLite aggregates JSON text as strings; postgres aggregates objects.
          return (JSON.parse(value) as string[]).map((compaction) => JSON.parse(compaction));
        }),
      ),
    };
  });
  const db = {
    select: (fields: Record<string, unknown>) => {
      if ('ragQueryCount' in fields) {
        const chain = {
          from: () => chain,
          innerJoin: () => chain,
          where: () => chain,
          groupBy: async () => [],
        };
        return chain;
      }
      return proxy.select(
        Object.fromEntries(
          Object.entries(fields).filter(([key]) =>
            ['stepId', 'compactions', 'percentRuns'].includes(key),
          ),
        ) as never,
      );
    },
  } as unknown as Database;
  const insert = (
    preTokens: number,
    opts: {
      window?: number;
      percent?: number;
      task?: string;
      step?: string | null;
      summary?: string;
      mode?: string;
      superseded?: boolean;
      peak?: number;
      contextWindow?: number;
    } = {},
  ) => {
    store.prepare('insert into cli_invocations values (?, ?, ?, null, ?, ?, ?, ?)').run(
      opts.task ?? 'task',
      opts.step === undefined ? 'step' : opts.step,
      opts.summary ?? null,
      opts.mode ?? 'cli',
      opts.superseded ? 'old' : null,
      JSON.stringify({ events: [{ preTokens }] }),
      JSON.stringify({
        ...(opts.window === undefined ? {} : { autoCompactWindow: opts.window }),
        ...(opts.percent === undefined ? {} : { autoCompactPercent: opts.percent }),
        ...(opts.peak === undefined ? {} : { peakPromptTokens: opts.peak }),
        ...(opts.contextWindow === undefined ? {} : { contextWindow: opts.contextWindow }),
      }),
    );
  };
  return {
    store,
    insert,
    stats: (contextTokens?: number | null, contextWindowSize?: number) =>
      enrichStepsWithCliStats(db, 'task', [{ id: 'step', contextTokens, contextWindowSize }]),
  };
}

describe('compaction beside the context gauge', () => {
  it('only reports an observed pre_tokens without a passed window on an eligible run', async () => {
    const { store, insert, stats } = setup();
    try {
      insert(390000);
      insert(200000);
      insert(999999, { window: 1000000 });
      insert(999999, { mode: 'agent_mining' });
      insert(999999, { superseded: true });
      insert(999999, { task: 'other' });
      insert(999999, { step: null, summary: 'step' });
      expect((await stats())[0]?.compactedAtTokens).toBe(390000);
    } finally {
      store.close();
    }
  });
  it('does not disclose compaction for runs whose window was recorded', async () => {
    const { store, insert, stats } = setup();
    try {
      insert(390000, { window: 500000 });
      expect((await stats())[0]?.compactedAtTokens).toBeNull();
    } finally {
      store.close();
    }
  });
});

it('suppresses observed default compaction when percentage was recorded', async () => {
  const { store, insert, stats } = setup();
  try {
    insert(390000, { percent: 80 });
    expect((await stats())[0]?.compactedAtTokens).toBeNull();
    insert(200000);
    expect((await stats())[0]?.compactedAtTokens).toBe(200000);
  } finally {
    store.close();
  }
});

describe('estimated context window flag', () => {
  type Insert = ReturnType<typeof setup>['insert'];
  // 204800 is what the worker stamps for 80% of grok's static 256000 window.
  const estimated = async (
    seed: (insert: Insert) => void,
    contextTokens: number | null = 500,
    contextWindowSize = 204800,
  ) => {
    const { store, insert, stats } = setup();
    try {
      seed(insert);
      return (await stats(contextTokens, contextWindowSize))[0]?.contextWindowEstimated;
    } finally {
      store.close();
    }
  };
  it('is set for the peak run that has a percentage and no window', async () => {
    expect(await estimated((i) => i(1, { percent: 80, peak: 500 }))).toBe(true);
  });
  it('is clear with a recorded window, without percent, or off the peak run', async () => {
    expect(await estimated((i) => i(1, { percent: 80, peak: 500, contextWindow: 256000 }))).toBe(
      false,
    );
    expect(await estimated((i) => i(1, { peak: 500 }))).toBe(false);
    expect(
      await estimated((i) => {
        i(1, { percent: 80, peak: 100 });
        i(1, { peak: 500 });
      }),
    ).toBe(false);
    expect(await estimated((i) => i(1, { percent: 80 }), null)).toBe(false);
  });
  const reportedAndFallback = (i: Insert) => {
    i(1, { percent: 80, peak: 500, contextWindow: 300000 });
    i(1, { percent: 80, peak: 500 });
  };
  it('follows the saved window when two runs share the peak', async () => {
    expect(await estimated(reportedAndFallback, 500, 240000)).toBe(false);
    expect(await estimated(reportedAndFallback, 500, 204800)).toBe(true);
  });
  it('is clear when a run without a percentage supplied the saved window', async () => {
    expect(
      await estimated(
        (i) => {
          i(1, { peak: 500, contextWindow: 200000 });
          i(1, { percent: 80, peak: 500 });
        },
        500,
        200000,
      ),
    ).toBe(false);
  });
  it('is clear when a reported window yields the same saved figure', async () => {
    expect(
      await estimated((i) => {
        i(1, { percent: 80, peak: 500, contextWindow: 256000 });
        i(1, { percent: 80, peak: 500 });
      }),
    ).toBe(false);
  });
  it('relies on a grok fallback window that does not depend on the model', () => {
    expect(resolveContextWindow('grok', 'grok-4.6')).toBe(resolveContextWindow('grok', null));
  });
  it('ignores mining and superseded runs', async () => {
    expect(
      await estimated((i) => {
        i(1, { percent: 80, peak: 500, mode: 'agent_mining' });
        i(1, { percent: 80, peak: 500, superseded: true });
      }),
    ).toBe(false);
  });
});

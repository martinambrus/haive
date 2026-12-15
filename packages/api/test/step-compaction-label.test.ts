import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import { drizzle } from 'drizzle-orm/pg-proxy';
import type { Database } from '@haive/database';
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
          Object.entries(fields).filter(([key]) => ['stepId', 'compactions'].includes(key)),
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
    } = {},
  ) => {
    store
      .prepare('insert into cli_invocations values (?, ?, ?, null, ?, ?, ?, ?)')
      .run(
        opts.task ?? 'task',
        opts.step === undefined ? 'step' : opts.step,
        opts.summary ?? null,
        opts.mode ?? 'cli',
        opts.superseded ? 'old' : null,
        JSON.stringify({ events: [{ preTokens }] }),
        JSON.stringify({
          ...(opts.window === undefined ? {} : { autoCompactWindow: opts.window }),
          ...(opts.percent === undefined ? {} : { autoCompactPercent: opts.percent }),
        }),
      );
  };
  return { store, insert, stats: () => enrichStepsWithCliStats(db, 'task', [{ id: 'step' }]) };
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

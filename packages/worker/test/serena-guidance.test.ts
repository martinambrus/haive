import type { SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { describe, expect, it, vi } from 'vitest';
import type { Database } from '@haive/database';
import { antigravityStdinPrompt } from '../src/cli-adapters/antigravity.js';
import type { CliCommandSpec } from '../src/cli-adapters/types.js';
import { addSerenaGuidance } from '../src/queues/cli-exec/serena-guidance.js';
import {
  adaptRetrievalProtocol,
  retrievalGuidanceLines,
  SERENA_SWAPS,
} from '../src/step-engine/steps/_retrieval-guidance.js';

const canonical = retrievalGuidanceLines().join('\n');
const prompts = [true, false].map(
  (ragWired) =>
    `Say "hi"\n${adaptRetrievalProtocol(canonical, { supportsLsp: false, ragWired })}\nEnd`,
);

const guided = (prompt: string) =>
  SERENA_SWAPS.reduce((text, [plain, serena]) => text.replace(plain, serena), prompt);

function fakeDb() {
  const queries: { sql: string; params: unknown[] }[] = [];
  const update = vi.fn(() => ({
    set: (values: { prompt: SQL }) => ({
      where: async (condition: SQL) => {
        queries.push(new PgDialect().sqlToQuery(values.prompt));
        queries.push(new PgDialect().sqlToQuery(condition));
      },
    }),
  }));
  return { db: { update } as unknown as Database, update, queries };
}

const base = { command: 'cli', args: ['run'], env: {} };
const transports: [string, (p: string) => CliCommandSpec, (s: CliCommandSpec) => string][] = [
  ['argv', (p) => ({ ...base, args: ['exec', p] }), (s) => s.args[1]!],
  ['stdin', (p) => ({ ...base, stdinPrompt: p }), (s) => s.stdinPrompt!],
  [
    'app-server',
    (p) => ({ ...base, codexAppServer: { prompt: p, model: null, effort: null, execArgs: [] } }),
    (s) => s.codexAppServer!.prompt,
  ],
  [
    'NDJSON',
    (p) => ({ ...base, stdinPrompt: antigravityStdinPrompt(p) }),
    (s) => (JSON.parse(s.stdinPrompt!) as { message: { content: string } }).message.content,
  ],
];

describe('addSerenaGuidance', () => {
  describe.each(transports)('over %s', (_name, build, read) => {
    it.each(prompts)('adds the lines to the no-LSP arm', async (prompt) => {
      const { db, queries } = fakeDb();
      const out = await addSerenaGuidance(db, build(prompt), 'run-id');
      expect(guided(prompt)).not.toBe(prompt);
      expect(read(out)).toBe(guided(prompt));
      const [[plain1, serena1], [plain2, serena2]] = SERENA_SWAPS as [
        readonly [string, string],
        readonly [string, string],
      ];
      expect(queries[0]!.sql).toMatch(/^replace\(replace\(.*"prompt", \$1, \$2\), \$3, \$4\)$/);
      expect(queries[0]!.params).toEqual([plain1, serena1, plain2, serena2]);
      expect(queries[1]!.sql).toContain('"cli_invocations"."id" = $1');
      expect(queries[1]!.params).toEqual(['run-id']);
    });
  });

  it('returns the same spec and writes nothing without a match', async () => {
    const { db, update } = fakeDb();
    const spec = { ...base, args: ['exec', canonical] };
    expect(await addSerenaGuidance(db, spec, 'run-id')).toBe(spec);
    expect(update).not.toHaveBeenCalled();
  });

  it('writes nothing without an invocation row', async () => {
    const { db, update } = fakeDb();
    const out = await addSerenaGuidance(db, { ...base, args: [prompts[0]!] }, null);
    expect(out.args).toEqual([guided(prompts[0]!)]);
    expect(update).not.toHaveBeenCalled();
  });
});

import { fileURLToPath } from 'node:url';
import { readFileNoFollow } from '@haive/shared/fs-safe';
import type { ModuleSchemaContext } from '@haive/shared/module-db';
import { sha256 } from './pack-codec.js';

export type Migration = { version: string; sql: string };
export async function loadMigrations(): Promise<Migration[]> {
  // Installed, trusted package asset anchor (src/ in development, dist/ when packaged).
  const anchor = fileURLToPath(
    new URL(import.meta.url.endsWith('.ts') ? '../' : './', import.meta.url),
  );
  const rel = 'migrations/0001_benchmark_store.sql';
  const read = await readFileNoFollow(anchor, rel, { strict: true, maxBytes: 128 * 1024 });
  if (!read || read.truncated) throw new Error('Missing/oversize benchmark migration asset');
  return [{ version: '0001', sql: read.data.toString('utf8') }];
}
export async function applyMigrations(
  ctx: ModuleSchemaContext,
  migrations: readonly Migration[],
): Promise<void> {
  if (ctx.moduleId !== 'benchmarks') throw new Error('Benchmark schema context mismatch');
  const versions = migrations.map((m) => m.version);
  if (
    new Set(versions).size !== versions.length ||
    versions.some((v) => !/^\d{4}$/.test(v)) ||
    versions.join() !== [...versions].sort().join()
  )
    throw new Error('Invalid migration sequence');
  await ctx.withSchemaLock(async (tx) => {
    await tx`CREATE TABLE IF NOT EXISTS benchmark_schema_migrations (
      version text PRIMARY KEY, sha256 text NOT NULL CHECK (sha256 ~ '^[a-f0-9]{64}$'), applied_at timestamptz NOT NULL DEFAULT clock_timestamp()
    )`;
    const applied = await tx<
      { version: string; sha256: string }[]
    >`SELECT version, sha256 FROM benchmark_schema_migrations ORDER BY version`;
    const known = new Map(applied.map((row) => [row.version, row.sha256]));
    // Validate the entire journal before sending any DDL.
    for (const migration of migrations)
      if (known.has(migration.version) && known.get(migration.version) !== sha256(migration.sql))
        throw new Error('Benchmark migration checksum mismatch');
    const pending = migrations.filter((m) => !known.has(m.version));
    if (pending.length && applied.some((m) => !versions.includes(m.version)))
      throw new Error('Benchmark migration fork refused');
    for (const migration of pending) {
      if (applied.some((m) => m.version > migration.version))
        throw new Error('Benchmark out-of-order migration refused');
      await tx.unsafe(migration.sql);
      await tx`INSERT INTO benchmark_schema_migrations (version, sha256) VALUES (${migration.version}, ${sha256(migration.sql)})`;
    }
  });
}
export default async function ensureSchema(ctx: ModuleSchemaContext): Promise<void> {
  await applyMigrations(ctx, await loadMigrations());
}

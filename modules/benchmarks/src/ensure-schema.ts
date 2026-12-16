import { fileURLToPath } from 'node:url';
import { readFileNoFollow, readdirNoFollow } from '@haive/shared/fs-safe';
import type { ModuleSchemaContext } from '@haive/shared/module-db';
import { sha256 } from './pack-codec.js';

export type Migration = { version: string; sql: string };
function validateSequence(versions: readonly string[]): void {
  for (const [index, version] of versions.entries()) {
    const expected = String(index + 1).padStart(4, '0');
    if (!/^\d{4}$/.test(version) || version !== expected)
      throw new Error(
        `Invalid benchmark migration sequence: expected ${expected}, found ${version}`,
      );
  }
}
export async function loadMigrations(assetAnchor?: string): Promise<Migration[]> {
  // Installed, trusted package asset anchor (src/ in development, dist/ when packaged).
  const anchor =
    assetAnchor ??
    fileURLToPath(new URL(import.meta.url.endsWith('.ts') ? '../' : './', import.meta.url));
  const entries = await readdirNoFollow(anchor, 'migrations', {
    strict: true,
    strictNames: true,
    maxEntries: 10000,
  });
  if (!entries) throw new Error('Missing benchmark migration assets');
  for (const entry of entries)
    if (/\.sql$/i.test(entry.name) && !/^\d{4}_.+\.sql$/.test(entry.name))
      throw new Error(`Invalid benchmark migration name: ${entry.name}; expected NNNN_name.sql`);
  const files = entries
    .filter((entry) => /^\d{4}_.+\.sql$/.test(entry.name))
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  if (!files.length) throw new Error('Missing benchmark migration assets');
  validateSequence(files.map((file) => file.name.slice(0, 4)));
  const migrations: Migration[] = [];
  for (const file of files) {
    if (!file.isFile()) throw new Error('Invalid benchmark migration asset');
    const read = await readFileNoFollow(anchor, 'migrations/' + file.name, {
      strict: true,
      maxBytes: 128 * 1024,
    });
    if (!read || read.truncated) throw new Error('Missing/oversize benchmark migration asset');
    migrations.push({ version: file.name.slice(0, 4), sql: read.data.toString('utf8') });
  }
  return migrations;
}
export async function applyMigrations(
  ctx: ModuleSchemaContext,
  migrations: readonly Migration[],
): Promise<void> {
  if (ctx.moduleId !== 'benchmarks') throw new Error('Benchmark schema context mismatch');
  const versions = migrations.map((m) => m.version);
  validateSequence(versions);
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

import { z } from 'zod';
import { FIX_TEST_BEFORE } from '../step-engine/steps/workflow/_fix-test-events.js';
import { drizzle } from 'drizzle-orm/pg-proxy';
import { schema, type Database } from '@haive/database';
import {
  assertSafeData,
  canonicalJson,
  parseStrictJson,
  sha256,
} from '@haive/module-benchmarks/pack-codec';
import {
  hashSchema,
  objectRefSchema,
  pathSchema,
  type ObjectRef,
} from '@haive/module-benchmarks/contracts';
import { openFileNoFollow, readdirNoFollow } from '@haive/shared/fs-safe';
import { IMMUTABLE_IMAGE_ID } from '../sandbox/toolchain-probe.js';
import { sqlProjection, hostWorkspaceColumns } from './sql-projection.js';

const document = z.record(z.string(), z.json());
export const frozenReadSetSchema = z.strictObject({
  schemaVersion: z.literal(1),
  detect: document,
  form: document,
  upstream: document,
  task: z.strictObject({
    taskId: z.string().uuid(),
    taskStepId: z.string().uuid(),
    userId: z.string().uuid(),
    round: z.literal(0),
  }),
  // Each response is the exact pg-proxy wire projection, not a database dump.
  database: z.array(
    z.strictObject({
      sql: z.string(),
      params: z.array(z.json()),
      method: z.enum(['all', 'execute']),
      rows: z.array(z.array(z.json())),
    }),
  ),
  plan: z.strictObject({
    nodes: z.array(document),
    targetId: z.string().uuid().nullable(),
    expectedVersion: z.number().int().positive().nullable(),
  }),
  // V1 deliberately supports the disclosed known-empty auxiliary cohort only.
  attachments: z.tuple([]),
  ledger: z.tuple([]),
  guidance: z.tuple([]),
  globalKb: z.tuple([]),
  skills: z.array(pathSchema),
  personas: z.record(z.string(), z.strictObject({ body: z.string(), rel: pathSchema })),
  rules: z.strictObject({ provider: z.string(), injection: z.boolean(), isolation: z.boolean() }),
  approvals: document,
  config: z.strictObject({
    terseness: z.enum(['off', 'lite', 'full', 'ultra']),
    checksInImplementation: z.boolean(),
  }),
  retrieval: z.strictObject({
    mode: z.literal('lexical'),
    corpus: objectRefSchema,
    settings: document,
  }),
  runtime: z.strictObject({
    image: z.string().min(1),
    browser: z.literal(false),
    ddev: z.literal(false),
    integrations: z.tuple([]),
    customMcp: z.tuple([]),
    lsp: z.literal(false),
    // The production boundary decision (resolveInvocationUsesWorktreeGitBoundary) at capture:
    // false for a repository-root dispatch such as triage before 01-worktree-setup.
    worktreeGitBoundary: z.boolean(),
    ragMode: z.enum(['internal', 'none']).optional(),
    // The production sandbox toolchain fact (resolveDispatchSandboxToolchain) for the frozen
    // image; null when production resolved none (not a PHP repository, or no probe result).
    toolchain: z.union([
      z.null(),
      z.strictObject({ imageId: z.string().regex(IMMUTABLE_IMAGE_ID), php: z.literal('absent') }),
      z.strictObject({
        imageId: z.string().regex(IMMUTABLE_IMAGE_ID),
        php: z.literal('found'),
        version: z.string().min(1).optional(),
      }),
    ]),
  }),
  seeds: z.strictObject({ clock: z.string().datetime(), seed: z.string() }),
});
export type FrozenReadSet = z.infer<typeof frozenReadSetSchema>;

/** Host workspace fields a production reader resolves; sandbox paths such as
 * `sandboxWorktreePath` are container-internal and never name a host workspace. */
const HOST_PATH_KEYS = ['worktreePath', 'workspacePath', 'localPath', 'storagePath'];
/** Refuses a frozen row whose host workspace field points anywhere but the anchor. */
export function assertAnchoredRows(value: unknown, anchor: string | undefined): void {
  if (!value || typeof value !== 'object') return;
  for (const [key, nested] of Object.entries(value)) {
    if (HOST_PATH_KEYS.includes(key) && nested !== null && nested !== anchor)
      throw new Error('Frozen row references an external workspace');
    assertAnchoredRows(nested, anchor);
  }
}

/** A caught read failure still poisons preparation; optional production readers fail open. */
export function frozenDatabase(reads: FrozenReadSet['database'], anchor?: string) {
  const missing: string[] = [];
  const used = new Set<number>();
  const db = drizzle(
    async (sql, params, method) => {
      if (!/^select\b/i.test(sql.trim())) {
        missing.push('non-read');
        throw new Error('Frozen preparation refuses database writes');
      }
      const index = reads.findIndex(
        (r) =>
          r.sql === sql && r.method === method && canonicalJson(r.params) === canonicalJson(params),
      );
      if (index < 0) {
        missing.push(sha256(sql));
        throw new Error('Missing frozen database read');
      }
      const rows = reads[index]!.rows;
      if (params.includes(FIX_TEST_BEFORE) && rows.length) {
        missing.push('history');
        throw new Error('Unsettled/nonempty test capture history is outside benchmark v1');
      }
      const width = sqlProjection(sql).length;
      if (rows.some((row) => row.length !== width)) {
        missing.push('projection-width');
        throw new Error('Invalid wire projection width');
      }
      for (const column of hostWorkspaceColumns(sql)) {
        if (rows.some((row) => row[column] !== null && row[column] !== anchor)) {
          missing.push('external-path');
          throw new Error('Frozen row references an external workspace');
        }
      }
      try {
        assertAnchoredRows(rows, anchor);
      } catch (error) {
        missing.push('external-path');
        throw error;
      }
      used.add(index);
      return { rows: structuredClone(reads[index]!.rows) };
    },
    { schema },
  );
  Object.defineProperty(db, 'transaction', {
    value: async () => {
      missing.push('transaction');
      throw new Error('Frozen preparation refuses transactions');
    },
  });
  return {
    db: db as unknown as Database,
    assertComplete() {
      if (missing.length)
        throw new Error('Missing frozen read or refused write during preparation');
      if (used.size !== reads.length) throw new Error('Unused frozen database reads');
    },
  };
}

export type SourceHashes = Record<string, string>;
export interface TreeSnapshot {
  files: { path: string; mode: '100644' | '100755'; sha256: string; bytes: number }[];
  directories: string[];
  hash: string;
}
const treeBodySchema = z.strictObject({
  files: z.array(
    objectRefSchema.extend({ path: pathSchema, mode: z.enum(['100644', '100755']) }).strict(),
  ),
  directories: z.array(pathSchema),
});
export const treeSchema = treeBodySchema.extend({ hash: hashSchema });

/** The entire authored checkout, including untracked files; only its own .git is excluded. */
export async function inspectTree(
  anchor: string,
  limits = { bytes: 128 * 1024, entries: 256 },
): Promise<TreeSnapshot> {
  const files: TreeSnapshot['files'] = [];
  const directories: string[] = [];
  let bytes = 0;
  let count = 0;
  const walk = async (dir: string): Promise<void> => {
    const entries = await readdirNoFollow(anchor, dir, {
      strict: true,
      strictNames: true,
      maxEntries: limits.entries,
    });
    if (!entries) throw new Error('Missing authored checkout');
    for (const entry of entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) {
      if (dir === '' && entry.name === '.git' && entry.isDirectory()) continue;
      if (++count > limits.entries) throw new Error('Benchmark tree entry limit');
      const rel = pathSchema.parse(dir ? `${dir}/${entry.name}` : entry.name);
      if (entry.isDirectory()) {
        directories.push(rel);
        await walk(rel);
      } else if (entry.isFile()) {
        const data = await readObject(anchor, rel, limits.bytes - bytes);
        bytes += data.data.length;
        files.push({
          path: rel,
          mode: data.mode,
          sha256: sha256(data.data),
          bytes: data.data.length,
        });
      } else throw new Error('Benchmark tree link/special file refused');
    }
  };
  await walk('');
  return { files, directories, hash: sha256(canonicalJson({ files, directories })) };
}
export async function readObject(anchor: string, rel: string, maxBytes = 512 * 1024) {
  pathSchema.parse(rel);
  return readHeldFile(anchor, rel, maxBytes);
}

/** An operator's absolute host file, read link-free from `/` in every component. Host names are not
 * pack paths, so `pathSchema` does not apply; `toSafeRel` still drops `.` and empty segments and refuses `..`. */
export async function readHostFile(file: string, maxBytes: number) {
  if (!file.startsWith('/')) throw new Error('Host file must be absolute');
  return readHeldFile('/', file.replace(/^\/+/, ''), maxBytes);
}

async function readHeldFile(anchor: string, rel: string, maxBytes: number) {
  const file = await openFileNoFollow(anchor, rel, 'read', { strict: true });
  if (!file) throw new Error('Missing frozen file');
  try {
    const before = await file.stat();
    if (before.nlink !== 1) throw new Error('Linked frozen file');
    if (before.size > maxBytes) throw new Error('Frozen file oversize limit');
    const data = Buffer.alloc(before.size);
    let at = 0;
    while (at < data.length) {
      const result = await file.read(data, at, data.length - at, at);
      if (!result.bytesRead) throw new Error('Short frozen file read');
      at += result.bytesRead;
    }
    const after = await file.stat();
    if (
      before.size !== after.size ||
      before.mtimeMs !== after.mtimeMs ||
      before.ctimeMs !== after.ctimeMs ||
      after.nlink !== 1
    )
      throw new Error('Moving source tree');
    return { data, mode: (before.mode & 0o111 ? '100755' : '100644') as '100644' | '100755' };
  } finally {
    await file.close();
  }
}
export const SOURCE_INVENTORY_MAX_NAMES = 256;
export async function inspectSources(
  anchor: string,
  names: readonly string[],
  { maxNames = SOURCE_INVENTORY_MAX_NAMES }: { maxNames?: number } = {},
): Promise<SourceHashes> {
  const result: SourceHashes = {};
  if (!names.length || names.length > maxNames || new Set(names).size !== names.length)
    throw new Error('Missing/duplicate source inventory');
  for (const name of names)
    result[pathSchema.parse(name)] = sha256((await readObject(anchor, name)).data);
  return result;
}
export function putObject(objects: Map<string, Buffer>, value: unknown): ObjectRef {
  assertSafeData(value);
  const data = Buffer.from(canonicalJson(value));
  const ref = { sha256: sha256(data), bytes: data.length };
  objects.set(ref.sha256, data);
  return ref;
}
export function getObject(objects: ReadonlyMap<string, Buffer>, ref: ObjectRef): unknown {
  const data = objects.get(ref.sha256);
  if (!data || data.length !== ref.bytes || sha256(data) !== ref.sha256)
    throw new Error('Missing/corrupt frozen object');
  const value = parseStrictJson(data);
  assertSafeData(value);
  return value;
}

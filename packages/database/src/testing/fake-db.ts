import { randomUUID } from 'node:crypto';
import { Column, getTableColumns, getTableName, is, Param, SQL, StringChunk } from 'drizzle-orm';
import { getTableConfig, PgJsonb, PgUUID, PgTable } from 'drizzle-orm/pg-core';

/**
 * An in-memory stand-in for the drizzle handle, for TESTS of code that reads and writes a handful
 * of tables. Not used by production code; it lives here so the api and the worker test the same
 * contract instead of each growing a stub of its own.
 *
 * It evaluates `where` rather than ignoring it, because the code under test rides on it: a
 * children lookup that ignored its filter would hand back a sibling archive's row and delete the
 * wrong folder. It supports exactly the conditions callers build — `and` and `or` of `eq` / `ne` /
 * `gt` / `gte` / `lt` / `lte` / `inArray` / `notInArray` / `isNull` / `isNotNull`, a NULL matching only `isNull`,
 * a jsonb column's key that holds a string (`jsonb_typeof(column -> 'key') = 'string'`),
 * jsonb equality after removing a nested object member (`column #- '{parent,key}' = value`),
 * a scalar jsonb member extracted as text equal to a string (`column ->> 'key' = value`),
 * the correlated latest setup check for legacy worktree paths,
 * and `not(EXISTS (SELECT 1 FROM table WHERE inner_uuid = outer_uuid AND a IS NULL AND b IS NULL))`
 * or the same with `AND (a >= value OR b >= value)` in place of the two IS NULL tests —
 * and throws on anything else, so a drizzle upgrade or a new query shape fails loudly instead of
 * matching every row. Of an update's SQL values it evaluates `<column> + <integer>` and
 * `greatest(<column> + <integer>, 0)` and the two clamped pre-run/started park wait folds.
 * The millisecond `now()` projection reads the current logical clock (advanced by test setup
 * and insert stamps), without modelling transaction-clock isolation. Other SET SQL stays as
 * given; an unknown projection still throws. The foreign-key cascade is
 * read off the schema.
 *
 * A transaction keeps an undo log, so a throw takes back exactly what IT wrote and a nested one is
 * a savepoint. There is no isolation: a write is visible to every reader the moment it is made,
 * committed or not, so a test that needs to observe an interleaving has to arrange it with the
 * hooks rather than rely on visibility. The attachments lock (`pg_advisory_xact_lock`) is a real
 * per-key mutex, re-entrant within one transaction chain and released when the outermost
 * transaction settles, which is what lets a test race two writers.
 * `pg_advisory_xact_lock_shared` is accepted and takes nothing: no exclusive holder is modelled.
 *
 * Row locks are opt-in (`createFakeDb(tables, { rowLocks: true })`; off, `.for()` is a no-op and
 * every other behaviour is unchanged). On, inside a transaction, a select ending in
 * `.for('update')` or `.for('no key update')` takes an exclusive lock on every row it matches
 * (key `row:<table>:<id lowercase>`, rows in id order, through the same re-entrant per-chain
 * `acquire` as the advisory lock) and then RE-READS, so it returns what a waiter would see after
 * the holder committed. `.for('share')`, `.for('key share')` and any `.for` outside a transaction
 * take nothing. `hooks.onWait` fires synchronously when an acquire finds the key held by another
 * transaction, just before it waits; `rowLocked(table, id)` says whether an open transaction
 * holds that row's lock. Isolation is still not modelled: unlocked reads see uncommitted writes.
 */

export type FakeRow = Record<string, unknown>;
type Pred = (row: FakeRow) => boolean;

function rejectConflictOptions(options: object, supported: string[]): void {
  for (const key of Object.keys(options)) {
    if (!supported.includes(key)) throw new Error(`fake db: unsupported conflict option ${key}`);
  }
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const LOCK_SQL = /^select pg_advisory_xact_lock\(hashtextextended\($/;
const SHARED_LOCK_SQL = /^select pg_advisory_xact_lock_shared\(hashtextextended\($/;

/** A json value the way Postgres compares jsonb: object keys in any order, arrays in order. */
function canonicalJson(value: unknown): string {
  return JSON.stringify(value, (_key, v: unknown) =>
    v !== null && typeof v === 'object' && !Array.isArray(v)
      ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
      : v,
  );
}

type Orderable = number | bigint | string | null;

/** Postgres's default order: NULL is the largest, and text compares as `compareText` says. */
function orderable(v: unknown): Orderable {
  if (v == null) return null;
  if (v instanceof Date) return v.getTime();
  if (typeof v === 'boolean') return Number(v);
  if (typeof v === 'number' || typeof v === 'bigint' || typeof v === 'string') return v;
  throw new Error('fake db: unsupported orderBy value');
}

const textCollator = new Intl.Collator('en-US');
const LETTER_OR_DIGIT = /[\p{L}\p{N}]/u;

// en_US.utf8, the deployed database's collation: letters and digits decide (case and accents after
// them), and any other character only breaks a tie, ranking below every letter and digit.
function compareText(a: string, b: string): number {
  const significant = (s: string) => [...s].filter((c) => LETTER_OR_DIGIT.test(c)).join('');
  const bySignificant = textCollator.compare(significant(a), significant(b));
  if (bySignificant !== 0) return bySignificant;
  const x = [...a];
  const y = [...b];
  for (let i = 0; i < Math.min(x.length, y.length); i++) {
    const p = x[i] as string;
    const q = y[i] as string;
    if (p === q) continue;
    const pSignificant = LETTER_OR_DIGIT.test(p);
    if (pSignificant !== LETTER_OR_DIGIT.test(q)) return pSignificant ? 1 : -1;
    return (p.codePointAt(0) ?? 0) - (q.codePointAt(0) ?? 0);
  }
  return x.length - y.length;
}

function compareOrderable(a: Orderable, b: Orderable): number {
  if (a === null || b === null) return Number(a === null) - Number(b === null);
  if (typeof a === 'string' && typeof b === 'string') return compareText(a, b);
  if (typeof a === 'string' || typeof b === 'string') {
    throw new Error('fake db: unsupported orderBy value');
  }
  return a < b ? -1 : a > b ? 1 : 0;
}

function text(chunk: unknown): string | null {
  return chunk instanceof StringChunk ? chunk.value.join('') : null;
}

function columnKeys(table: PgTable): Map<unknown, string> {
  return new Map(Object.entries(getTableColumns(table)).map(([key, col]) => [col, key]));
}

/** What a `columns` option selects, as Drizzle reads it: any `true` selects only the columns named
 *  true, otherwise every column but the ones named false. An `undefined` value and a name that is
 *  no column of the table count for nothing. */
function selectedColumns(table: PgTable, columns: Record<string, boolean | undefined>): string[] {
  const every = Object.keys(getTableColumns(table));
  const named = Object.entries(columns).filter(([k, v]) => v !== undefined && every.includes(k));
  if (named.some(([, v]) => v === true)) return named.filter(([, v]) => v === true).map(([k]) => k);
  return named.length === 0 ? [] : every.filter((k) => !named.some(([n]) => n === k));
}

interface Lazy<T> extends PromiseLike<T> {
  catch<B>(bad: (e: unknown) => B | PromiseLike<B>): Promise<T | B>;
  returning(fields?: Record<string, unknown>): Promise<T>;
}

/** A drizzle-style builder that runs once, when it is awaited, and can also be asked `returning()`,
 *  whose `fields` are applied through `shape`. */
function lazy<T>(
  run: () => T | Promise<T>,
  shape?: (value: T, fields: Record<string, unknown>) => T,
): Lazy<T> {
  let done: Promise<T> | null = null;
  const go = (): Promise<T> => (done ??= Promise.resolve().then(run));
  return {
    then: (ok, bad) => go().then(ok, bad),
    catch: (bad) => go().catch(bad),
    returning: (fields) => (fields && shape ? go().then((v) => shape(v, fields)) : go()),
  };
}

/** One transaction chain: the locks its outermost transaction holds, and one undo log per level. */
interface TxContext {
  held: Map<string, () => void>;
  frames: (() => void)[][];
}

export interface FakeTableApi {
  findFirst(opts?: Record<string, unknown>): Promise<FakeRow | undefined>;
  findMany(opts?: Record<string, unknown>): Promise<FakeRow[]>;
}

interface SelectQuery extends PromiseLike<FakeRow[]> {
  where(cond: unknown): SelectQuery;
  orderBy(...orders: unknown[]): SelectQuery;
  limit(n: number): SelectQuery;
  offset(n: number): SelectQuery;
  /** A row lock: a no-op unless the db was made with `rowLocks` and this is a transaction. */
  for(strength: string, config?: unknown): SelectQuery;
}

/** `ON CONFLICT (target) DO UPDATE`: the row whose target columns hold the inserted values takes
 *  `set`, and an insert matching none goes in as a new row. */
interface UpdateConflict {
  target: Column | Column[];
  set: FakeRow;
  setWhere?: unknown;
}

interface Insert extends Lazy<FakeRow[]> {
  onConflictDoUpdate(conflict: UpdateConflict): Lazy<FakeRow[]>;
  /** `ON CONFLICT (target) [WHERE where] DO NOTHING`: a value matching a row on the target
   *  columns, among the rows `where` selects, goes in as nothing and returns no row.
   *  An omitted target is supported for tables whose only constraint is their primary key. */
  onConflictDoNothing(conflict?: { target: Column | Column[]; where?: unknown }): Lazy<FakeRow[]>;
}

/** The handle a test casts to `Database`, and the transaction a section receives. */
export interface FakeDbHandle<Q extends string = string> {
  query: Record<Q, FakeTableApi>;
  select(fields?: Record<string, unknown>): { from(table: PgTable): SelectQuery };
  insert(table: PgTable): { values(values: FakeRow | FakeRow[]): Insert };
  update(table: PgTable): { set(values: FakeRow): { where(cond: unknown): Lazy<FakeRow[]> } };
  delete(table: PgTable): { where(cond: unknown): Lazy<FakeRow[]> };
  execute(query: unknown): Promise<void | FakeRow[]>;
  transaction<R>(fn: (tx: FakeDbHandle<Q>) => Promise<R>): Promise<R>;
}

export function createFakeDb<const T extends Record<string, PgTable>>(
  tables: T,
  options: { rowLocks?: boolean } = {},
) {
  const list = Object.values(tables);
  const store = new Map<PgTable, FakeRow[]>(list.map((t) => [t, []]));
  const tableRows = (table: PgTable): FakeRow[] => {
    const rows = store.get(table);
    if (!rows) throw new Error(`fake db: ${getTableName(table)} was not given to createFakeDb`);
    return rows;
  };
  /** Insertion order, so a row a rollback puts back returns to where it was. */
  const seq = new WeakMap<FakeRow, number>();
  let inserted = 0;
  let tick = 0;
  const clockMs = (): number => Date.UTC(2026, 1, 1) + tick * 1000;
  const now = (): Date => new Date(Date.UTC(2026, 1, 1) + (tick += 1) * 1000);
  const lockTails = new Map<string, Promise<void>>();
  /** Per key: transactions holding or queued for it, and the keys currently held. */
  const lockUsers = new Map<string, number>();
  const holders = new Set<string>();

  /** Test-side only: points a test can stop at to arrange an interleaving. */
  const hooks: {
    /** Awaited before a transaction asks for the attachments lock, with the lock's key. */
    beforeLock: ((key: string) => void | Promise<void>) | null;
    /** Awaited immediately before a builder or relational query reads its rows. */
    beforeRead: ((table: PgTable) => void | Promise<void>) | null;
    /** Awaited before an insert, an update or a delete writes; a throw fails that statement. */
    beforeInsert: ((table: PgTable) => void | Promise<void>) | null;
    beforeUpdate: ((table: PgTable) => void | Promise<void>) | null;
    beforeDelete: ((table: PgTable) => void | Promise<void>) | null;
    /** Awaited when an outermost transaction's work is done, just before it commits and releases
     *  its locks; a throw fails the commit, which rolls it back. */
    beforeCommit: (() => void | Promise<void>) | null;
    /** Called synchronously when an acquire finds its key held by another transaction, just
     *  before it waits (advisory and row keys). */
    onWait: ((key: string) => void) | null;
  } = {
    beforeLock: null,
    beforeRead: null,
    beforeInsert: null,
    beforeUpdate: null,
    beforeDelete: null,
    beforeCommit: null,
    onWait: null,
  };

  /** UUID text spells the same value in either case; other column types keep their case. */
  const comparisonValue = (col: Column, value: unknown): unknown =>
    is(col, PgUUID) && typeof value === 'string' ? value.toLowerCase() : value;

  const checkValue = (col: Column, value: unknown): unknown => {
    if (is(col, PgUUID) && typeof value === 'string' && !UUID.test(value)) {
      throw new Error(`invalid input syntax for type uuid: "${value}"`);
    }
    return comparisonValue(col, value);
  };

  function compileWhere(table: PgTable, cond: unknown): Pred {
    const keyOf = columnKeys(table);
    const refuse = (): never => {
      throw new Error(`fake db: unsupported condition on ${getTableName(table)}`);
    };
    const compile = (node: unknown): Pred => {
      if (!is(node, SQL)) return refuse();
      const ch = node.queryChunks.filter((c) => text(c) !== '');
      if (ch.length === 1) return compile(ch[0]);
      if (ch.length === 3 && text(ch[0]) === '(' && text(ch[2]) === ')') return compile(ch[1]);
      // Worktree cleanup needs the latest round even when it no longer claims the path.
      // Accept only this correlation so a different query cannot silently reuse the fake.
      if (
        ch.length === 5 &&
        getTableName(table) === 'tasks' &&
        text(ch[0])?.replace(/\s+/g, ' ') ===
          "( select latest.status <> 'skipped' and latest.output ->> 'worktreePath' = " &&
        typeof ch[1] === 'string' &&
        text(ch[2])?.replace(/\s+/g, ' ') ===
          ' from task_steps as latest where latest.task_id = ' &&
        is(ch[3], PgUUID) &&
        keyOf.get(ch[3]) === 'id' &&
        text(ch[4])?.replace(/\s+/g, ' ') ===
          " and latest.step_id = '01-worktree-setup' order by latest.round desc limit 1 )"
      ) {
        const steps = list.find((t) => getTableName(t) === 'task_steps');
        const idColumn = ch[3];
        return (row) => {
          if (!steps) throw new Error('fake db: task_steps was not given to createFakeDb');
          const taskId = comparisonValue(idColumn, row.id);
          const latest = tableRows(steps)
            .filter(
              (s) =>
                comparisonValue(idColumn, s.taskId) === taskId && s.stepId === '01-worktree-setup',
            )
            .sort((a, b) => Number(b.round ?? 0) - Number(a.round ?? 0))[0];
          const output = latest?.output as { worktreePath?: unknown } | null;
          return latest?.status !== 'skipped' && output?.worktreePath === ch[1];
        };
      }
      // Only NOT of this correlated EXISTS is supported: EXISTS is never NULL, unlike a
      // comparison, so negating its boolean preserves SQL's three-valued NULL semantics.
      if (ch.length === 2 && text(ch[0]) === 'not ' && is(ch[1], SQL)) {
        const sub = ch[1].queryChunks.filter((c) => text(c) !== '');
        const inner = sub[1];
        if (
          sub.length === 11 &&
          text(sub[0]) === 'EXISTS (SELECT 1 FROM ' &&
          list.includes(inner as PgTable) &&
          /^\s+WHERE $/.test(text(sub[2]) ?? '') &&
          is(sub[3], PgUUID) &&
          text(sub[4]) === ' = ' &&
          is(sub[5], PgUUID) &&
          /^\s+AND $/.test(text(sub[6]) ?? '') &&
          is(sub[7], Column) &&
          /^ IS NULL\s+AND $/.test(text(sub[8]) ?? '') &&
          is(sub[9], Column) &&
          text(sub[10]) === ' IS NULL)'
        ) {
          const matchColumn = sub[3];
          const innerKeys = columnKeys(inner as PgTable);
          const matchKey = innerKeys.get(sub[3]);
          const outerKey = keyOf.get(sub[5]);
          const nullKeyA = innerKeys.get(sub[7]);
          const nullKeyB = innerKeys.get(sub[9]);
          if (
            matchKey !== undefined &&
            outerKey !== undefined &&
            nullKeyA !== undefined &&
            nullKeyB !== undefined
          ) {
            return (row) =>
              !tableRows(inner as PgTable).some(
                (r) =>
                  r[matchKey] != null &&
                  row[outerKey] != null &&
                  comparisonValue(matchColumn, r[matchKey]) ===
                    comparisonValue(matchColumn, row[outerKey]) &&
                  r[nullKeyA] == null &&
                  r[nullKeyB] == null,
              );
          }
        }
        // The same correlation with the two IS NULL tests replaced by `(a >= $ OR b >= $)`.
        if (
          sub.length === 11 &&
          text(sub[0]) === 'EXISTS (SELECT 1 FROM ' &&
          list.includes(inner as PgTable) &&
          /^\s+WHERE $/.test(text(sub[2]) ?? '') &&
          is(sub[3], PgUUID) &&
          text(sub[4]) === ' = ' &&
          is(sub[5], PgUUID) &&
          /^\s+AND \($/.test(text(sub[6]) ?? '') &&
          is(sub[7], SQL) &&
          /^\s+OR $/.test(text(sub[8]) ?? '') &&
          is(sub[9], SQL) &&
          text(sub[10]) === '))'
        ) {
          const matchColumn = sub[3];
          const matchKey = columnKeys(inner as PgTable).get(sub[3]);
          const outerKey = keyOf.get(sub[5]);
          if (matchKey !== undefined && outerKey !== undefined) {
            const either = [sub[7], sub[9]].map((c) => compileWhere(inner as PgTable, c));
            return (row) =>
              !tableRows(inner as PgTable).some(
                (r) =>
                  r[matchKey] != null &&
                  row[outerKey] != null &&
                  comparisonValue(matchColumn, r[matchKey]) ===
                    comparisonValue(matchColumn, row[outerKey]) &&
                  either.some((holds) => holds(r)),
              );
          }
        }
        return refuse();
      }
      if (
        ch.length >= 3 &&
        ch.length % 2 === 1 &&
        ch.every((c, i) => (i % 2 === 1 ? text(c) === ' and ' : is(c, SQL)))
      ) {
        const parts = ch.filter((_, i) => i % 2 === 0).map(compile);
        return (row) => parts.every((part) => part(row));
      }
      if (
        ch.length >= 3 &&
        ch.length % 2 === 1 &&
        ch.every((c, i) => (i % 2 === 1 ? text(c) === ' or ' : is(c, SQL)))
      ) {
        const parts = ch.filter((_, i) => i % 2 === 0).map(compile);
        return (row) => parts.some((part) => part(row));
      }
      const member = ch[3];
      if (
        ch.length === 5 &&
        text(ch[0]) === 'jsonb_typeof(' &&
        is(ch[1], Column) &&
        text(ch[2]) === ' -> ' &&
        typeof member === 'string' &&
        text(ch[4]) === "::text) = 'string'"
      ) {
        const jsonKey = keyOf.get(ch[1]);
        if (jsonKey !== undefined) {
          return (row) => {
            const doc = row[jsonKey];
            return (
              typeof doc === 'object' &&
              doc !== null &&
              typeof (doc as Record<string, unknown>)[member] === 'string'
            );
          };
        }
      }
      const [col, op, val] = ch;
      const key = is(col, Column) ? keyOf.get(col) : undefined;
      const omit = /^ #- '\{(\w+),(\w+)\}' = $/.exec(text(op) ?? '');
      if (ch.length === 3 && key !== undefined && is(col, PgJsonb) && omit && is(val, Param)) {
        const expected = canonicalJson(val.value);
        const [, parentKey, member] = omit;
        const plain = (v: unknown): v is Record<string, unknown> =>
          typeof v === 'object' && v !== null && !Array.isArray(v);
        // Build a filtered copy rather than deleting a key named by the query text.
        return (row) => {
          const doc = row[key];
          if (doc == null || val.value == null) return false;
          if (!plain(doc)) return canonicalJson(doc) === expected;
          const trimmed = Object.fromEntries(
            Object.entries(doc).map(([k, v]) => [
              k,
              k === parentKey && plain(v)
                ? Object.fromEntries(Object.entries(v).filter(([m]) => m !== member))
                : v,
            ]),
          );
          return canonicalJson(trimmed) === expected;
        };
      }
      const textMember = /^ ->> '([^']+)' = $/.exec(text(op) ?? '');
      if (
        ch.length === 3 &&
        key !== undefined &&
        is(col, PgJsonb) &&
        textMember &&
        typeof val === 'string'
      ) {
        return (row) => {
          const doc = row[key];
          return (
            typeof doc === 'object' &&
            doc !== null &&
            (doc as Record<string, unknown>)[textMember[1]!] != null &&
            typeof (doc as Record<string, unknown>)[textMember[1]!] !== 'object' &&
            String((doc as Record<string, unknown>)[textMember[1]!]) === val
          );
        };
      }
      if (key !== undefined && is(col, Column)) {
        if (ch.length === 3 && text(op) === ' < ' && is(val, SQL)) {
          const interval = val.queryChunks.filter((c) => text(c) !== '');
          if (
            interval.length === 3 &&
            text(interval[0]) === 'now() - ' &&
            typeof interval[1] === 'string' &&
            text(interval[2]) === '::interval'
          ) {
            const ms = /^(\d+) milliseconds$/.exec(interval[1]);
            if (ms)
              return (row) =>
                row[key] instanceof Date &&
                (row[key] as Date).getTime() < Date.now() - Number(ms[1]);
          }
        }
        if (ch.length === 2 && text(op) === ' is null') return (row) => row[key] == null;
        if (ch.length === 2 && text(op) === ' is not null') return (row) => row[key] != null;
        if (ch.length === 3 && text(op) === ' = ' && is(val, Param)) {
          const v = checkValue(col, val.value);
          if (is(col, PgJsonb)) {
            return (row) =>
              row[key] != null && v != null && canonicalJson(row[key]) === canonicalJson(v);
          }
          if (v instanceof Date) {
            return (row) =>
              row[key] instanceof Date && (row[key] as Date).getTime() === v.getTime();
          }
          return (row) => comparisonValue(col, row[key]) === v;
        }
        if (
          ch.length === 3 &&
          (text(op) === ' <> ' ||
            text(op) === ' > ' ||
            text(op) === ' >= ' ||
            text(op) === ' < ' ||
            text(op) === ' <= ') &&
          is(val, Param)
        ) {
          const v = checkValue(col, val.value);
          const above = text(op) === ' > ';
          const atLeast = text(op) === ' >= ';
          const below = text(op) === ' < ';
          const atMost = text(op) === ' <= ';
          return (row) =>
            row[key] != null &&
            v != null &&
            (above
              ? (comparisonValue(col, row[key]) as number) > (v as number)
              : atLeast
                ? (comparisonValue(col, row[key]) as number) >= (v as number)
                : below
                  ? (comparisonValue(col, row[key]) as number) < (v as number)
                  : atMost
                    ? (comparisonValue(col, row[key]) as number) <= (v as number)
                    : comparisonValue(col, row[key]) !== v);
        }
        if (
          ch.length === 3 &&
          (text(op) === ' in ' || text(op) === ' not in ') &&
          Array.isArray(val) &&
          val.every((p) => is(p, Param))
        ) {
          const vs = new Set(val.map((p) => checkValue(col, (p as Param).value)));
          return text(op) === ' in '
            ? (row) => vs.has(comparisonValue(col, row[key]))
            : (row) => row[key] != null && !vs.has(comparisonValue(col, row[key]));
        }
      }
      return refuse();
    };
    return compile(cond);
  }

  /** An update's values as a function of the row it writes: integer addition, optionally clamped
   *  at zero with greatest(), and anything else, another SQL expression included, as it is. */
  function compileSet(table: PgTable, values: FakeRow): (row: FakeRow) => FakeRow {
    const cols = getTableColumns(table);
    const keyOf = columnKeys(table);
    const parts = Object.entries(values).map(([k, v]): [string, (row: FakeRow) => unknown] => {
      if (!(k in cols)) throw new Error(`fake db: ${getTableName(table)} has no column "${k}"`);
      const ch = is(v, SQL) ? v.queryChunks.filter((c) => text(c) !== '') : [];
      if (
        ch.length === 5 &&
        text(ch[0]) === 'greatest(' &&
        is(ch[1], Column) &&
        text(ch[2]) === ' + ' &&
        typeof ch[3] === 'number' &&
        Number.isInteger(ch[3]) &&
        text(ch[4]) === ', 0)'
      ) {
        const key = keyOf.get(ch[1]);
        const delta = ch[3];
        if (key !== undefined) return [k, (row) => Math.max(0, Number(row[key]) + delta)];
      }
      const key = is(ch[0], Column) ? keyOf.get(ch[0]) : undefined;
      // The two park folds: keep a started run's wait in idle, a pre-run wait in carry.
      // Match only these column-safe shapes; other SET SQL still stays opaque below.
      const pre = is(ch[2], SQL) ? ch[2].queryChunks.filter((c) => text(c) !== '') : [];
      const wait = is(ch[6], SQL) ? ch[6].queryChunks.filter((c) => text(c) !== '') : [];
      const startKey = is(pre[0], Column) ? keyOf.get(pre[0]) : undefined;
      const waitKey = is(wait[1], Column) ? keyOf.get(wait[1]) : undefined;
      const branch = text(ch[3])?.replace(/\s+/g, ' ').trim();
      const beforeRun = branch === 'then least(2147483647 -';
      if (
        ch.length === 8 &&
        key !== undefined &&
        ch[4] === ch[0] &&
        text(ch[1]) === ' + case when ' &&
        text(ch[5]) === ', ' &&
        pre.length === 2 &&
        startKey !== undefined &&
        text(pre[1]) === ' IS NULL' &&
        wait.length === 3 &&
        waitKey !== undefined &&
        text(wait[0]) === 'greatest(0, floor(extract(epoch from (now() - ' &&
        text(wait[2]) === ')) * 1000))' &&
        ((beforeRun && text(ch[7]) === ')::int else 0 end') ||
          (branch === 'then 0 else least(2147483647 -' && text(ch[7]) === ')::int end'))
      ) {
        return [
          k,
          (row) => {
            const prior = row[key];
            if (prior == null) return null;
            if ((row[startKey] == null) !== beforeRun) return prior;
            const at = row[waitKey];
            const elapsed = at instanceof Date ? Math.max(0, clockMs() - at.getTime()) : 0;
            return Number(prior) + Math.min(2147483647 - Number(prior), elapsed);
          },
        ];
      }
      const step = /^ \+ (\d+)$/.exec(text(ch[1]) ?? '');
      if (ch.length !== 2 || key === undefined || !step) return [k, () => v];
      return [k, (row) => Number(row[key]) + Number(step[1])];
    });
    return (row) => Object.fromEntries(parts.map(([k, value]) => [k, value(row)]));
  }

  /** Column aliases, null-presence checks, the event `orderKey` and the millisecond clock. */
  function project(table: PgTable, fields: Record<string, unknown>, row: FakeRow): FakeRow {
    const keyOf = columnKeys(table);
    return Object.fromEntries(
      Object.entries(fields).map(([alias, col]) => {
        const key = keyOf.get(col);
        if (key === undefined) {
          if (is(col, SQL)) {
            const chunks = col.queryChunks.filter((chunk) => text(chunk) !== '');
            const testedKey = keyOf.get(chunks[0]);
            if (
              chunks.length === 2 &&
              testedKey !== undefined &&
              text(chunks[1]) === ' IS NOT NULL'
            ) {
              return [alias, row[testedKey] != null];
            }
            // The event page's microsecond `orderKey`; a fake Date carries milliseconds only.
            const atKey = keyOf.get(chunks[1]);
            if (
              chunks.length === 3 &&
              atKey !== undefined &&
              text(chunks[0]) === 'to_char(' &&
              text(chunks[2]) === `, 'YYYY-MM-DD"T"HH24:MI:SS.US')` &&
              row[atKey] instanceof Date
            ) {
              return [alias, `${(row[atKey] as Date).toISOString().slice(0, -1)}000`];
            }
          }
          // Only the millisecond clock projection used by a retained run's timing snapshot.
          // Read the existing logical clock without advancing it for every returned row.
          if (
            is(col, SQL) &&
            col.queryChunks.length === 1 &&
            text(col.queryChunks[0]) === 'floor(extract(epoch from now()) * 1000)'
          ) {
            return [alias, clockMs()];
          }
          throw new Error(`fake db: "${alias}" is not a column of ${getTableName(table)}`);
        }
        return [alias, row[key]];
      }),
    );
  }

  function sortBy(table: PgTable, rows: FakeRow[], order: unknown): FakeRow[] {
    // A bare column sorts ascending, as drizzle sends `orderBy(column)`.
    const ch = is(order, Column)
      ? [order, new StringChunk(' asc')]
      : is(order, SQL)
        ? order.queryChunks.filter((c) => text(c) !== '')
        : [];
    const key = is(ch[0], Column) ? columnKeys(table).get(ch[0]) : undefined;
    const dir = text(ch[1]);
    if (ch.length !== 2 || key === undefined || (dir !== ' asc' && dir !== ' desc')) {
      throw new Error(`fake db: unsupported orderBy on ${getTableName(table)}`);
    }
    const sign = dir === ' asc' ? 1 : -1;
    return rows
      .map((row) => ({ row, value: orderable(row[key]) }))
      .sort((a, b) => sign * compareOrderable(a.value, b.value))
      .map(({ row }) => row);
  }

  function select(table: PgTable, opts: Record<string, unknown> = {}): FakeRow[] {
    for (const k of Object.keys(opts)) {
      if (!['where', 'orderBy', 'columns', 'limit', 'offset'].includes(k)) {
        throw new Error(`fake db: unsupported option "${k}"`);
      }
    }
    const pred = opts.where === undefined ? () => true : compileWhere(table, opts.where);
    let rows = tableRows(table).filter(pred);
    // Each order in turn, last first: the sort is stable, so the first order ends up primary.
    for (const order of [opts.orderBy].flat().reverse()) {
      if (order !== undefined) rows = sortBy(table, rows, order);
    }
    if (typeof opts.offset === 'number') rows = rows.slice(opts.offset);
    if (typeof opts.limit === 'number') rows = rows.slice(0, opts.limit);
    const kept =
      opts.columns === undefined
        ? null
        : selectedColumns(table, opts.columns as Record<string, boolean | undefined>);
    return rows.map((row) =>
      kept ? Object.fromEntries(kept.map((k) => [k, row[k]])) : { ...row },
    );
  }

  /** `select({ alias: column, … }).from(table)`, projected onto the aliases; all columns without. */
  function selectQuery(
    ctx: TxContext | null,
    fields: Record<string, unknown> | undefined,
    table: PgTable,
  ): SelectQuery {
    const opts: Record<string, unknown> = {};
    let strength = '';
    const run = (): FakeRow[] =>
      select(table, opts).map((row) => (fields === undefined ? row : project(table, fields, row)));
    const query: SelectQuery = {
      where: (cond) => ((opts.where = cond), query),
      orderBy: (...orders) => ((opts.orderBy = orders), query),
      limit: (n) => ((opts.limit = n), query),
      offset: (n) => ((opts.offset = n), query),
      for: (s) => ((strength = s.toLowerCase()), query),
      then: (ok, bad) =>
        Promise.resolve()
          .then(async () => {
            if (
              options.rowLocks &&
              ctx !== null &&
              ['update', 'no key update'].includes(strength)
            ) {
              const ids = select(table, opts)
                .map((r) => String(r.id).toLowerCase())
                .sort();
              for (const id of ids) await acquire(ctx, `row:${getTableName(table)}:${id}`);
            }
            await hooks.beforeRead?.(table);
            return run();
          })
          .then(ok, bad),
    };
    return query;
  }

  /** Where a write records how to take itself back: the innermost open level of its transaction,
   *  or nowhere for an autocommit write. Asked BEFORE the write, so a transaction handle used after
   *  its transaction ended fails without changing anything, as the driver would refuse it. */
  function undoLog(ctx: TxContext | null): (() => void)[] | null {
    if (ctx === null) return null;
    const frame = ctx.frames.at(-1);
    if (!frame) throw new Error('fake db: a transaction was used after it ended');
    return frame;
  }

  function insertRow(ctx: TxContext | null, table: PgTable, values: FakeRow): FakeRow {
    const cols = getTableColumns(table);
    for (const k of Object.keys(values)) {
      if (!(k in cols)) throw new Error(`fake db: ${getTableName(table)} has no column "${k}"`);
      const col = cols[k];
      if (col) checkValue(col, values[k]);
    }
    const log = undoLog(ctx);
    const row: FakeRow = Object.fromEntries(Object.keys(cols).map((k) => [k, null]));
    const stamp = 'createdAt' in cols ? now() : null;
    Object.assign(row, { id: randomUUID() }, stamp ? { createdAt: stamp } : {});
    Object.assign(row, values);
    const written = values.createdAt;
    if (stamp && is(written, SQL) && written.queryChunks.length === 1) {
      if (text(written.queryChunks[0]) === 'clock_timestamp()') row.createdAt = stamp;
    }
    if (tableRows(table).some((r) => r.id === row.id)) {
      throw new Error(`fake db: duplicate key on ${getTableName(table)}`);
    }
    seq.set(row, (inserted += 1));
    tableRows(table).push(row);
    log?.push(() =>
      store.set(
        table,
        tableRows(table).filter((r) => r !== row),
      ),
    );
    return { ...row };
  }

  function upsertRow(
    ctx: TxContext | null,
    table: PgTable,
    values: FakeRow,
    conflict: UpdateConflict & { target: Column[] },
  ): FakeRow | null {
    const canUpdate =
      conflict.setWhere === undefined ? () => true : compileWhere(table, conflict.setWhere);
    const keyOf = columnKeys(table);
    const keys = conflict.target.map((col) => {
      const key = keyOf.get(col);
      if (key === undefined) {
        throw new Error(`fake db: a conflict target is not a column of ${getTableName(table)}`);
      }
      return key;
    });
    const hit = tableRows(table).find((row) => keys.every((k) => row[k] === values[k]));
    if (!hit) return insertRow(ctx, table, values);
    if (!canUpdate(hit)) return null;
    return update(ctx, table, (row) => row === hit, compileSet(table, conflict.set))[0]!;
  }

  function insertUnlessConflict(
    ctx: TxContext | null,
    table: PgTable,
    values: FakeRow,
    conflict: { target: Column[]; where?: unknown },
  ): FakeRow | null {
    const keyOf = columnKeys(table);
    const keys = conflict.target.map((col) => {
      const key = keyOf.get(col);
      if (key === undefined) {
        throw new Error(`fake db: a conflict target is not a column of ${getTableName(table)}`);
      }
      return key;
    });
    const inIndex = conflict.where === undefined ? () => true : compileWhere(table, conflict.where);
    const hit = tableRows(table).some(
      (row) => inIndex(row) && keys.every((k) => row[k] === values[k]),
    );
    return hit ? null : insertRow(ctx, table, values);
  }

  function update(
    ctx: TxContext | null,
    table: PgTable,
    match: Pred,
    values: (row: FakeRow) => FakeRow,
  ): FakeRow[] {
    const log = undoLog(ctx);
    const hit = tableRows(table).filter(match);
    for (const row of hit) {
      const next = values(row);
      const before = Object.fromEntries(Object.keys(next).map((k) => [k, row[k]]));
      Object.assign(row, next);
      log?.push(() => Object.assign(row, before));
    }
    return hit.map((row) => ({ ...row }));
  }

  function remove(ctx: TxContext | null, table: PgTable, match: Pred): FakeRow[] {
    const log = undoLog(ctx);
    const rows = tableRows(table);
    const gone = rows.filter(match);
    store.set(
      table,
      rows.filter((r) => !match(r)),
    );
    log?.push(() =>
      store.set(
        table,
        [...tableRows(table), ...gone].sort((a, b) => seq.get(a)! - seq.get(b)!),
      ),
    );
    for (const child of list) {
      for (const fk of getTableConfig(child).foreignKeys) {
        const { columns, foreignColumns } = fk.reference();
        const col = columns[0];
        const ref = foreignColumns[0];
        if (fk.onDelete !== 'cascade' || !col || !ref || ref.table !== table) continue;
        const refKey = columnKeys(table).get(ref)!;
        const childKey = columnKeys(child).get(col)!;
        const ids = new Set(gone.map((r) => r[refKey]));
        if (ids.size > 0) remove(ctx, child, (r) => ids.has(r[childKey]));
      }
    }
    return gone;
  }

  /** Test-side setup only: change a stored row in place. */
  function patch(table: PgTable, id: string, values: FakeRow): void {
    const row = tableRows(table).find((r) => r.id === id);
    if (!row) throw new Error(`fake db: no ${getTableName(table)} row ${id}`);
    Object.assign(row, values);
  }

  async function acquire(ctx: TxContext, key: string): Promise<void> {
    if (ctx.held.has(key)) return;
    await hooks.beforeLock?.(key);
    if (ctx.held.has(key)) return;
    if ((lockUsers.get(key) ?? 0) > 0) hooks.onWait?.(key);
    lockUsers.set(key, (lockUsers.get(key) ?? 0) + 1);
    const prev = lockTails.get(key) ?? Promise.resolve();
    let open!: () => void;
    const mine = new Promise<void>((resolve) => (open = resolve));
    lockTails.set(
      key,
      prev.then(() => mine),
    );
    await prev;
    holders.add(key);
    ctx.held.set(key, () => {
      holders.delete(key);
      lockUsers.set(key, (lockUsers.get(key) ?? 1) - 1);
      open();
    });
  }

  const api = (table: PgTable): FakeTableApi => ({
    findFirst: async (opts) => {
      await hooks.beforeRead?.(table);
      return select(table, opts)[0];
    },
    findMany: async (opts) => {
      await hooks.beforeRead?.(table);
      return select(table, opts);
    },
  });

  function handle(ctx: TxContext | null): FakeDbHandle<Extract<keyof T, string>> {
    return {
      query: Object.fromEntries(
        Object.entries(tables).map(([name, t]) => [name, api(t)]),
      ) as Record<Extract<keyof T, string>, FakeTableApi>,
      select: (fields) => ({ from: (table) => selectQuery(ctx, fields, table) }),
      insert: (table: PgTable) => ({
        values: (values: FakeRow | FakeRow[]): Insert => {
          const run = (
            conflict?:
              | (UpdateConflict & { target: Column[] })
              | { target: Column[]; where?: unknown; doNothing: true },
          ) =>
            lazy(
              async () => {
                await hooks.beforeInsert?.(table);
                return (Array.isArray(values) ? values : [values]).flatMap((v) => {
                  if (!conflict) return [insertRow(ctx, table, v)];
                  if ('doNothing' in conflict) {
                    const row = insertUnlessConflict(ctx, table, v, conflict);
                    return row ? [row] : [];
                  }
                  const row = upsertRow(ctx, table, v, conflict);
                  return row ? [row] : [];
                });
              },
              (rows, fields) => rows.map((row) => project(table, fields, row)),
            );
          return Object.assign(run(), {
            onConflictDoUpdate: (c: UpdateConflict) => {
              rejectConflictOptions(c, ['target', 'set', 'setWhere']);
              return run({ target: [c.target].flat(), set: c.set, setWhere: c.setWhere });
            },
            onConflictDoNothing: (c?: { target: Column | Column[]; where?: unknown }) => {
              if (c) rejectConflictOptions(c, ['target', 'where']);
              if (c) return run({ target: [c.target].flat(), where: c.where, doNothing: true });
              const config = getTableConfig(table);
              if (
                config.uniqueConstraints.length ||
                config.columns.some((column) => column.isUnique) ||
                config.indexes.some((index) => index.config.unique)
              )
                throw new Error(
                  'fake db: targetless conflict with unique constraints is unsupported',
                );
              const target = [
                ...config.columns.filter((column) => column.primary),
                ...config.primaryKeys.flatMap((key) => key.columns),
              ];
              return target.length ? run({ target, doNothing: true }) : run();
            },
          });
        },
      }),
      update: (table: PgTable) => ({
        set: (values: FakeRow) => ({
          where: (cond: unknown) =>
            lazy(
              async () => {
                const match = compileWhere(table, cond);
                const next = compileSet(table, values);
                await hooks.beforeUpdate?.(table);
                return update(ctx, table, match, next);
              },
              (rows, fields) => rows.map((row) => project(table, fields, row)),
            ),
        }),
      }),
      delete: (table: PgTable) => ({
        where: (cond: unknown) =>
          lazy(
            async () => {
              const match = compileWhere(table, cond);
              await hooks.beforeDelete?.(table);
              return remove(ctx, table, match);
            },
            (rows, fields) => rows.map((row) => project(table, fields, row)),
          ),
      }),
      /** Only the lock statements and a read's statement timeout, inside a transaction. */
      execute: async (query: unknown): Promise<void | FakeRow[]> => {
        undoLog(ctx);
        const chunks = is(query, SQL) ? query.queryChunks : [];
        const first = text(chunks[0]) ?? '';
        // V3 admission's catalog-lock section. Real contention is covered on Postgres;
        // the fake accepts only this statement vocabulary inside a transaction.
        if (
          ctx !== null &&
          chunks.length === 1 &&
          first === "SELECT current_setting('lock_timeout') AS timeout"
        )
          return [{ timeout: '0' }];
        if (
          ctx !== null &&
          chunks.length === 3 &&
          first === "SELECT set_config('lock_timeout', " &&
          typeof chunks[1] === 'string' &&
          text(chunks[2]) === ', true)'
        )
          return;
        if (
          ctx !== null &&
          chunks.length === 3 &&
          first === 'LOCK TABLE ' &&
          is(chunks[1], PgTable) &&
          getTableName(chunks[1]) === 'step_catalog' &&
          text(chunks[2]) === ' IN SHARE MODE'
        )
          return;
        if (
          ctx !== null &&
          chunks.length === 1 &&
          /^SET LOCAL (lock|statement|transaction)_timeout/.test(first)
        )
          return;
        if (
          ctx !== null &&
          chunks.length === 3 &&
          LOCK_SQL.test(first) &&
          typeof chunks[1] === 'string' &&
          text(chunks[2]) === ', 0))'
        ) {
          await acquire(ctx, chunks[1]);
          return;
        }
        if (
          ctx !== null &&
          chunks.length === 3 &&
          SHARED_LOCK_SQL.test(first) &&
          typeof chunks[1] === 'string' &&
          text(chunks[2]) === ', 0))'
        )
          return;
        throw new Error('fake db: unsupported execute');
      },
      transaction: async (fn) => {
        const chain: TxContext = ctx ?? { held: new Map(), frames: [] };
        const frame: (() => void)[] = [];
        chain.frames.push(frame);
        try {
          const result = await fn(handle(chain));
          chain.frames.pop();
          // A savepoint that is released hands its writes to the level above, which may still
          // roll them back.
          chain.frames.at(-1)?.push(...frame);
          if (ctx === null) await hooks.beforeCommit?.();
          return result;
        } catch (err) {
          chain.frames.pop();
          for (const undo of frame.reverse()) undo();
          throw err;
        } finally {
          if (ctx === null) {
            for (const release of chain.held.values()) release();
            chain.held.clear();
          }
        }
      },
    };
  }

  return {
    db: handle(null),
    hooks,
    /** Test-side setup: a committed row, as if written before the test began. */
    insert: (table: PgTable, values: FakeRow): FakeRow => insertRow(null, table, values),
    patch,
    /** True while an open transaction holds the row lock of this row. */
    rowLocked: (table: PgTable, id: string): boolean =>
      holders.has(`row:${getTableName(table)}:${id.toLowerCase()}`),
    rows: (table: PgTable): FakeRow[] => select(table, {}),
    compileWhere,
    now,
  };
}

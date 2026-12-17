import { randomBytes, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { dashPrefix } from '@haive/shared';
import { lstatNoFollow, readTextNoFollow } from '@haive/shared/fs-safe';
import { describe, expect, it, vi } from 'vitest';
import {
  recoverObservationScope,
  withObservationScope,
} from '../src/benchmark/observation-scope.js';
import {
  journalledDatabaseStep,
  privateDatabaseNames,
  provisionPrivateDatabase,
  teardownJournalledDatabases,
  teardownPrivateDatabase,
  verifyPrivateDatabase,
  type SqlRunner,
} from '../src/benchmark/private-database.js';
import {
  ResourceJournal,
  resolveIdentity,
  type DockerPort,
  type JournalEntry,
  type OwnerIdentity,
} from '../src/benchmark/resource-owner.js';
import type { EndpointPolicy } from '../src/benchmark/resource-guards.js';

const PREFIX = 'haive.benchmark.nonce=';
const STARTED = '2026-01-02T03:04:05.123456';
const endpoint = { host: '127.0.0.1', port: 55432 };
const open: EndpointPolicy = { forbidden: [], resolve: async () => [] };

const newIdentity = (): OwnerIdentity =>
  resolveIdentity(
    { owner: 's3d2-test', experiment: randomUUID(), observation: randomUUID() },
    'live_a',
  );
const hex = (n: number): string => randomBytes(n).toString('hex');

/** The server's catalog as the statements under test see it: roles with a comment, databases with an owner. */
class FakeServer {
  roles = new Map<string, { comment: string | null }>();
  databases = new Map<string, { owner: string }>();
  dbComments = new Map<string, string>();
  log: string[] = [];
  calls = 0;
  /** From the first statement matching this on, every call rejects: the process is gone. */
  downFrom: RegExp | undefined;
  private down = false;
  onStatement?: (text: string) => void;

  admin: SqlRunner = {
    unsafe: async (text) => {
      this.calls += 1;
      this.log.push(text);
      this.onStatement?.(text);
      if (this.downFrom?.test(text)) this.down = true;
      if (this.down) throw new Error('connection lost');
      return this.run(text);
    },
    end: async () => {},
  };

  revive(): void {
    this.down = false;
    this.downFrom = undefined;
  }

  as(user: string): SqlRunner {
    return {
      unsafe: async (text) => this.run(text, user),
      end: async () => {},
    };
  }

  private run(text: string, user = 'admin'): Record<string, unknown>[] {
    const name = (re: RegExp): string => re.exec(text)?.[1] ?? '';
    if (/^CREATE ROLE /.test(text)) {
      const role = name(/^CREATE ROLE "([^"]+)"/);
      const comment = /COMMENT ON ROLE "[^"]+" IS '([^']*)'/.exec(text)?.[1] ?? null;
      if (this.roles.has(role)) throw new Error('role exists');
      this.roles.set(role, { comment });
      return [];
    }
    if (/^CREATE DATABASE /.test(text)) {
      const db = name(/^CREATE DATABASE "([^"]+)"/);
      if (this.databases.has(db)) throw new Error('database exists');
      this.databases.set(db, { owner: name(/OWNER "([^"]+)"/) });
      return [];
    }
    if (/^COMMENT ON DATABASE/.test(text)) {
      this.dbComments.set(name(/DATABASE "([^"]+)"/), name(/IS '([^']*)'/));
      return [];
    }
    if (/^DROP DATABASE/.test(text)) {
      this.databases.delete(name(/EXISTS "([^"]+)"/));
      return [];
    }
    if (/^DROP ROLE/.test(text)) {
      this.roles.delete(name(/EXISTS "([^"]+)"/));
      return [];
    }
    if (/shobj_description\(oid, 'pg_authid'\)/.test(text)) {
      const r = this.roles.get(name(/rolname = '([^']+)'/));
      return r ? [{ c: r.comment }] : [];
    }
    if (/FROM pg_database d JOIN pg_roles r/.test(text)) {
      const d = this.databases.get(name(/datname = '([^']+)'/));
      return d ? [{ owner: d.owner }] : [];
    }
    if (/^SELECT 1 FROM pg_database/.test(text)) {
      return this.databases.has(name(/datname = '([^']+)'/)) ? [{ one: 1 }] : [];
    }
    if (/^SELECT 1 FROM pg_roles/.test(text)) {
      return this.roles.has(name(/rolname = '([^']+)'/)) ? [{ one: 1 }] : [];
    }
    if (/current_setting/.test(text)) {
      const own = Array.from(this.databases).find(([, d]) => d.owner === user);
      const consulted = /pg_authid/.test(text)
        ? this.roles.get(user)?.comment
        : this.dbComments.get(own?.[0] ?? '');
      return [
        {
          db: own?.[0],
          usr: user,
          su: user,
          su_flag: 'off',
          nonce: consulted ?? null,
          started: STARTED,
        },
      ];
    }
    if (/AS started/.test(text)) return [{ started: STARTED }];
    if (/rolsuper/.test(text)) {
      return [
        {
          rolsuper: false,
          rolcreatedb: false,
          rolcreaterole: false,
          rolreplication: false,
          rolbypassrls: false,
          rolcanlogin: true,
        },
      ];
    }
    if (/pg_auth_members/.test(text)) return [{ n: 0 }];
    return [];
  }
}

const noDocker: DockerPort = async () => ({
  exitCode: 0,
  stdout: '',
  stderr: '',
  timedOut: false,
});

const scratchParent = async (): Promise<string> =>
  await mkdtemp(path.join(tmpdir(), 'bench-recovery-'));
const scratchName = (id: OwnerIdentity): string =>
  `obs-${id.observation.replace(/-/g, '').slice(0, 20)}`;

describe('provisioning journals before it creates', () => {
  it('persists both entries with the nonce before the first CREATE statement', async () => {
    const id = newIdentity();
    const server = new FakeServer();
    const events: string[] = [];
    const snapshots: (readonly JournalEntry[])[] = [];
    const journal = new ResourceJournal(id, async (entries) => {
      events.push('persist');
      snapshots.push(entries);
    });
    server.onStatement = (t) => events.push(t.split(/\s+/).slice(0, 2).join(' '));
    const db = await provisionPrivateDatabase({
      admin: server.admin,
      identity: id,
      endpoint,
      disposableServer: true,
      endpointPolicy: open,
      journal,
    });
    const firstCreate = events.findIndex((e) => e.startsWith('CREATE'));
    const before = snapshots.slice(
      0,
      events.slice(0, firstCreate).filter((e) => e === 'persist').length,
    );
    expect(before.length).toBeGreaterThanOrEqual(2);
    const names = privateDatabaseNames(id);
    expect(before[before.length - 1]!.map((e) => [e.kind, e.name, e.nonce])).toEqual([
      ['role', names.role, db.nonce],
      ['database', names.database, db.nonce],
    ]);
    expect(journal.entries().every((e) => e.status === 'created')).toBe(true);
  });

  it('creates the role and its marker in one call and never comments on the database', async () => {
    const server = new FakeServer();
    await provisionPrivateDatabase({
      admin: server.admin,
      identity: newIdentity(),
      endpoint,
      disposableServer: true,
      endpointPolicy: open,
    });
    const create = server.log.filter((s) => /CREATE ROLE/.test(s));
    expect(create).toHaveLength(1);
    expect(create[0]).toMatch(/COMMENT ON ROLE/);
    expect(server.log.some((s) => /COMMENT ON DATABASE/.test(s))).toBe(false);
  });

  it('a persist rejection refuses provisioning before any statement', async () => {
    const server = new FakeServer();
    const journal = new ResourceJournal(newIdentity(), async () => {
      throw new Error('disk full');
    });
    await expect(
      provisionPrivateDatabase({
        admin: server.admin,
        identity: journal.identity,
        endpoint,
        disposableServer: true,
        endpointPolicy: open,
        journal,
      }),
    ).rejects.toThrow('disk full');
    expect(server.calls).toBe(0);
  });

  it('a forbidden endpoint refuses before any statement, whatever disposableServer says', async () => {
    const server = new FakeServer();
    await expect(
      provisionPrivateDatabase({
        admin: server.admin,
        identity: newIdentity(),
        endpoint,
        disposableServer: true,
        endpointPolicy: { forbidden: [endpoint], resolve: async () => [] },
      }),
    ).rejects.toMatchObject({ code: 'endpoint_forbidden' });
    expect(server.calls).toBe(0);
  });
});

describe('crash windows are recovered by exact name', () => {
  const decoyNames = (): { database: string; role: string } => ({
    database: `bench_core_${hex(10)}`,
    role: `bench_role_${hex(10)}`,
  });

  async function crash(downFrom: RegExp) {
    const id = newIdentity();
    const server = new FakeServer();
    const decoy = decoyNames();
    server.roles.set(decoy.role, { comment: `${PREFIX}${hex(16)}` });
    server.databases.set(decoy.database, { owner: decoy.role });
    server.downFrom = downFrom;
    const parent = await scratchParent();
    const result = await withObservationScope(
      { parent, identity: id, docker: noDocker, extra: [journalledDatabaseStep(server.admin)] },
      async (scope) =>
        await provisionPrivateDatabase({
          admin: server.admin,
          identity: id,
          endpoint,
          disposableServer: true,
          endpointPolicy: open,
          journal: scope.journal,
        }),
    );
    return { id, server, decoy, parent, result };
  }

  it.each([
    ['after CREATE ROLE and its comment', /^CREATE DATABASE/, true, false],
    ['after CREATE DATABASE', /^REVOKE ALL/, true, true],
  ])('%s', async (_name, downFrom, hasRole, hasDatabase) => {
    const { id, server, decoy, parent, result } = await crash(downFrom);
    const names = privateDatabaseNames(id);
    expect(result.ok).toBe(false);
    expect(result.cleanup.scratch).toBe('kept');
    expect(server.roles.has(names.role)).toBe(hasRole);
    expect(server.databases.has(names.database)).toBe(hasDatabase);

    const dir = path.join(parent, scratchName(id));
    const saved = JSON.parse((await readTextNoFollow(dir, 'journal.json'))!) as JournalEntry[];
    const nonce = /^haive\.benchmark\.nonce=(.*)$/.exec(server.roles.get(names.role)!.comment!)![1];
    expect(saved.map((e) => [e.kind, e.name, e.nonce])).toEqual([
      ['role', names.role, nonce],
      ['database', names.database, nonce],
    ]);

    server.revive();
    const cleanup = await recoverObservationScope({
      parent,
      identity: id,
      docker: noDocker,
      extra: [journalledDatabaseStep(server.admin)],
    });
    expect(cleanup.scratch).toBe('removed');
    expect(cleanup.extra).toEqual([{ name: 'database', status: 'verified' }]);
    expect(server.roles.has(names.role)).toBe(false);
    expect(server.databases.has(names.database)).toBe(false);
    expect(server.roles.has(decoy.role)).toBe(true);
    expect(server.databases.has(decoy.database)).toBe(true);
    expect(await lstatNoFollow(parent, scratchName(id))).toBeNull();
  });

  async function seeded(
    setup: (s: FakeServer, n: { database: string; role: string }, nonce: string) => void,
  ) {
    const id = newIdentity();
    const names = privateDatabaseNames(id);
    const nonce = hex(16);
    const server = new FakeServer();
    setup(server, names, nonce);
    const parent = await scratchParent();
    await withObservationScope({ parent, identity: id, docker: noDocker }, async (scope) => {
      await scope.journal.intend('role', names.role, 'db', { nonce });
      await scope.journal.intend('database', names.database, 'db', { nonce });
    });
    const cleanup = await recoverObservationScope({
      parent,
      identity: id,
      docker: noDocker,
      extra: [journalledDatabaseStep(server.admin)],
    });
    return { server, names, cleanup };
  }

  it('leaves a role with our name and no marker, and the database it owns', async () => {
    const { server, names, cleanup } = await seeded((s, n) => {
      s.roles.set(n.role, { comment: null });
      s.databases.set(n.database, { owner: n.role });
    });
    expect(cleanup.extra).toEqual([{ name: 'database', status: 'unverified' }]);
    expect(cleanup.scratch).toBe('kept');
    expect(server.roles.has(names.role)).toBe(true);
    expect(server.databases.has(names.database)).toBe(true);
    expect(server.log.some((s) => /^DROP|^ALTER/.test(s))).toBe(false);
  });

  it('leaves a role with a foreign marker and the database it owns', async () => {
    const { server, names, cleanup } = await seeded((s, n) => {
      s.roles.set(n.role, { comment: `${PREFIX}${hex(16)}` });
      s.databases.set(n.database, { owner: n.role });
    });
    expect(cleanup.extra[0]!.status).toBe('unverified');
    expect(server.roles.has(names.role)).toBe(true);
    expect(server.databases.has(names.database)).toBe(true);
  });

  it('drops our marked role but leaves a database of our name owned by another role', async () => {
    const other = `bench_role_${hex(10)}`;
    const { server, names, cleanup } = await seeded((s, n, nonce) => {
      s.roles.set(n.role, { comment: `${PREFIX}${nonce}` });
      s.roles.set(other, { comment: null });
      s.databases.set(n.database, { owner: other });
    });
    expect(cleanup.extra[0]!.status).toBe('unverified');
    expect(cleanup.scratch).toBe('kept');
    expect(server.databases.has(names.database)).toBe(true);
    expect(server.roles.has(other)).toBe(true);
  });

  it('is unverified when an entry has no nonce, and issues no statement', async () => {
    const id = newIdentity();
    const names = privateDatabaseNames(id);
    const server = new FakeServer();
    const journal = new ResourceJournal(id);
    await journal.intend('role', names.role, 'db');
    expect(await teardownJournalledDatabases(server.admin, journal)).toBe('unverified');
    expect(server.calls).toBe(0);
  });

  it('is verified with no database or role entry', async () => {
    const server = new FakeServer();
    expect(
      await teardownJournalledDatabases(server.admin, new ResourceJournal(newIdentity())),
    ).toBe('verified');
    expect(server.calls).toBe(0);
  });
});

describe('recoverObservationScope refuses what it cannot trust', () => {
  const saveJournal = async (
    parent: string,
    id: OwnerIdentity,
    entries: unknown,
  ): Promise<void> => {
    const dir = path.join(parent, scratchName(id));
    await mkdir(dir, { mode: 0o700 });
    await writeFile(path.join(dir, 'journal.json'), JSON.stringify(entries));
  };

  it('refuses a missing scratch and creates nothing', async () => {
    const id = newIdentity();
    const parent = await scratchParent();
    await expect(
      recoverObservationScope({ parent, identity: id, docker: noDocker }),
    ).rejects.toThrow();
    expect(await lstatNoFollow(parent, scratchName(id))).toBeNull();
  });

  it('refuses a link in place of the scratch', async () => {
    const id = newIdentity();
    const parent = await scratchParent();
    const elsewhere = await scratchParent();
    await symlink(elsewhere, path.join(parent, scratchName(id)));
    await expect(
      recoverObservationScope({ parent, identity: id, docker: noDocker }),
    ).rejects.toThrow();
  });

  const bad = (id: OwnerIdentity): Array<[string, unknown]> => {
    const names = privateDatabaseNames(id);
    const entry = (over: object) => ({
      kind: 'database',
      name: names.database,
      role: 'db',
      status: 'created',
      nonce: hex(16),
      ...over,
    });
    return [
      ['not an array', { kind: 'container' }],
      ['an unknown kind', [entry({ kind: 'pod' })]],
      ['an unknown status', [entry({ status: 'gone' })]],
      [
        'a foreign container name',
        [{ kind: 'container', name: 'other-cli-1', role: 'r', status: 'created' }],
      ],
      [
        'a foreign volume name',
        [{ kind: 'volume', name: 'live_a_x', role: 'r', status: 'created' }],
      ],
      [
        'a foreign network name',
        [{ kind: 'network', name: 'live_a-x', role: 'r', status: 'created' }],
      ],
      ['a database of another name', [entry({ name: `bench_core_${hex(10)}` })]],
      ['a role of another name', [entry({ kind: 'role', name: `bench_role_${hex(10)}` })]],
      ['a duplicate name', [entry({}), entry({})]],
    ];
  };

  it.each([0, 1, 2, 3, 4, 5, 6, 7, 8])(
    'refuses the whole recovery for bad entry case %i',
    async (i) => {
      const id = newIdentity();
      const parent = await scratchParent();
      const [, entries] = bad(id)[i]!;
      await saveJournal(parent, id, entries);
      const server = new FakeServer();
      await expect(
        recoverObservationScope({
          parent,
          identity: id,
          docker: noDocker,
          extra: [journalledDatabaseStep(server.admin)],
        }),
      ).rejects.toThrow();
      expect(server.calls).toBe(0);
      expect(await lstatNoFollow(parent, scratchName(id))).not.toBeNull();
    },
  );

  it('refuses a container entry with a short id before any docker or SQL call, byte for byte', async () => {
    const id = newIdentity();
    const parent = await scratchParent();
    await saveJournal(parent, id, [
      { kind: 'container', name: 'c1', id: 'abc', role: 'cli', status: 'created' },
    ]);
    const dir = path.join(parent, scratchName(id));
    const before = await readTextNoFollow(dir, 'journal.json');
    const docker = vi.fn(noDocker);
    const server = new FakeServer();
    await expect(
      recoverObservationScope({
        parent,
        identity: id,
        docker,
        extra: [journalledDatabaseStep(server.admin)],
      }),
    ).rejects.toThrow('journal entry is malformed');
    expect(docker).not.toHaveBeenCalled();
    expect(server.calls).toBe(0);
    expect(await readTextNoFollow(dir, 'journal.json')).toBe(before);
    expect(await lstatNoFollow(parent, scratchName(id))).not.toBeNull();
  });

  it('accepts the names a journal of ours carries', async () => {
    const id = newIdentity();
    const parent = await scratchParent();
    const entries = [
      {
        kind: 'container',
        name: `${dashPrefix({ HAIVE_INSTALL_ID: id.installId })}cli-1`,
        role: 'r',
        status: 'removed',
      },
      { kind: 'volume', name: `${id.installId}_v`, role: 'r', status: 'removed' },
      { kind: 'network', name: `${id.installId}-n`, role: 'r', status: 'removed' },
    ];
    await saveJournal(parent, id, entries);
    const cleanup = await recoverObservationScope({ parent, identity: id, docker: noDocker });
    expect(cleanup.scratch).toBe('removed');
  });
});

describe('the marker is the admin-owned role comment', () => {
  const expectedFor = (db: { database: string; role: string; nonce: string }) => ({
    ...db,
    startedAt: STARTED,
  });

  async function provisioned() {
    const server = new FakeServer();
    const db = await provisionPrivateDatabase({
      admin: server.admin,
      identity: newIdentity(),
      endpoint,
      disposableServer: true,
      endpointPolicy: open,
    });
    return { server, db };
  }

  it('verify passes when the role rewrote the database comment', async () => {
    const { server, db } = await provisioned();
    server.dbComments.set(db.database, `${PREFIX}${hex(16)}`);
    await verifyPrivateDatabase(server.as(db.role), expectedFor(db));
  });

  it('verify fails db_nonce when the role comment differs', async () => {
    const { server, db } = await provisioned();
    server.roles.get(db.role)!.comment = `${PREFIX}${hex(16)}`;
    await expect(verifyPrivateDatabase(server.as(db.role), expectedFor(db))).rejects.toMatchObject({
      code: 'db_nonce',
    });
  });

  it('teardown of a foreign-marked role leaves both objects', async () => {
    const { server, db } = await provisioned();
    server.roles.get(db.role)!.comment = `${PREFIX}${hex(16)}`;
    expect(await teardownPrivateDatabase(server.admin, db)).toEqual({
      database: 'unknown',
      role: 'unknown',
    });
    expect(server.roles.has(db.role)).toBe(true);
    expect(server.databases.has(db.database)).toBe(true);
  });

  it('the role cannot overwrite the marker by commenting on its database', async () => {
    const { server, db } = await provisioned();
    server.dbComments.set(db.database, 'anything');
    expect(await teardownPrivateDatabase(server.admin, db)).toEqual({
      database: 'absent',
      role: 'absent',
    });
  });
});

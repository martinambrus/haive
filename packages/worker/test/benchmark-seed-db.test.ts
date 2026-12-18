import { randomBytes, randomUUID } from 'node:crypto';
import { getTableColumns } from 'drizzle-orm';
import { ONBOARDING_TOOLING_SCHEMA_VERSION } from '@haive/shared';
import { createDatabase, schema, type Database } from '@haive/database';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  migratePrivateDatabase,
  openSqlRunner,
  type PrivateDatabase,
  type SqlRunner,
} from '../src/benchmark/private-database.js';
import { invocationRepoSubpath } from '../src/repo/worktree-git-boundary.js';
import {
  SEED_ALLOWLIST,
  SEED_EMPTY_TABLES,
  SeedRefusal,
  buildSeedRows,
  seedObservationCore,
  type SeedInput,
  type SeedTable,
} from '../src/benchmark/seed-state.js';

const url = process.env.BENCHMARK_SEED_TEST_URL;
if (url && new URL(url).pathname !== '/benchmark_seed_test')
  throw new Error('scratch database required: benchmark_seed_test');

const MINUTE = 60_000;
const SIX = Object.keys(SEED_ALLOWLIST) as SeedTable[];
const EXEMPT = ['schema_migrations', 'task_check_recording'];
const tok = () => randomBytes(12).toString('hex');
const quote = (name: string) => `"${name.replaceAll('"', '""')}"`;

function seedInput(): SeedInput {
  const userId = randomUUID();
  const repositoryId = randomUUID();
  const taskId = randomUUID();
  const branch = 'bench-implement-a';
  return {
    seeds: {
      unitId: 'implement-a',
      identity: { taskId, taskStepId: randomUUID(), userId, round: 0 },
      task: {
        id: taskId,
        title: `authored-${tok()}`,
        description: `authored-${tok()}`,
        metadata: { category: 'bug', fromPlanChat: false },
        repositoryId,
        dataEdgePlan: null,
        derivedRunPlan: null,
        executionPath: null,
        runListSnapshot: null,
        executionContract: null,
        type: 'workflow',
        broadAudit: false,
      },
      repository: {
        id: repositoryId,
        checksInImplementation: false,
        onboardingTooling: {
          schemaVersion: ONBOARDING_TOOLING_SCHEMA_VERSION,
          tooling: { ragMode: 'internal' },
        },
      },
      mount: {
        repoSubpath: invocationRepoSubpath({
          storagePath: null,
          localPath: null,
          userId,
          repositoryId,
          worktreeBranch: branch,
        })!,
        worktreeGitBoundary: true,
      },
    },
    provider: {
      id: randomUUID(),
      userId,
      name: 'codex',
      model: `authored-${tok()}`,
      cliVersion: '1.2.3',
      effortLevel: 'high',
      rulesContent: `authored-${tok()}`,
      authMode: 'subscription',
    },
    step: { stepId: '07-phase-2-implement', stepIndex: 7, title: 'Phase 2: Implement' },
    invocation: {
      id: randomUUID(),
      mode: 'cli',
      prompt: `authored-${tok()}`,
      effort: 'high',
      assignedAgentIds: [],
    },
    ragMode: 'internal',
    clock: new Date('2026-01-02T03:04:05.000Z'),
  };
}

describe.skipIf(!url)('benchmark observation core seed', () => {
  const installId = `bench_${randomBytes(10).toString('hex')}`;
  const suffix = randomBytes(6).toString('hex');
  const names = {
    owner: `bench_seed_owner_${suffix}`,
    priv: `bench_seed_private_${suffix}`,
    leak: `bench_seed_private_leak_${suffix}`,
  };
  const created: string[] = [];
  const opened = new Map<string, Database>();
  let admin: SqlRunner;
  const urlOf = (database: string) => {
    const u = new URL(url!);
    u.pathname = `/${database}`;
    return u.toString();
  };
  const open = (database: string): Database => {
    let db = opened.get(database);
    if (!db) {
      db = createDatabase(urlOf(database));
      opened.set(database, db);
    }
    return db;
  };
  const sql = (database: string) => open(database).$client;
  const tablesOf = async (database: string): Promise<string[]> =>
    (
      await sql(database).unsafe(
        `SELECT table_name FROM information_schema.tables
         WHERE table_schema = 'public' AND table_type = 'BASE TABLE' ORDER BY 1`,
      )
    ).map((r) => String(r.table_name));
  const counts = async (database: string): Promise<Record<string, number>> => {
    const out: Record<string, number> = {};
    const client = sql(database);
    for (const t of await tablesOf(database)) {
      out[t] = Number((await client.unsafe(`SELECT count(*)::int AS n FROM ${quote(t)}`))[0]!.n);
    }
    return out;
  };
  const provisionScratch = async (database: string) => {
    await admin.unsafe(`CREATE DATABASE ${quote(database)}`);
    created.push(database);
    const handle = { database, url: urlOf(database) } as unknown as PrivateDatabase;
    await migratePrivateDatabase(handle, { installId });
  };
  const scanForDecoys = async (database: string, decoys: string[]): Promise<string[]> => {
    const client = sql(database);
    const hits: string[] = [];
    for (const t of await tablesOf(database)) {
      for (const r of await client.unsafe(`SELECT to_jsonb(t)::text AS j FROM ${quote(t)} t`)) {
        const text = String(r.j).toLowerCase();
        for (const d of decoys) if (text.includes(d.toLowerCase())) hits.push(`${t}:${d}`);
      }
    }
    return hits;
  };

  const decoys: string[] = [];
  let ownerIds: string[] = [];
  let input: SeedInput;
  let preCounts: Record<string, number>;

  beforeAll(async () => {
    admin = await openSqlRunner(url!);
    await provisionScratch(names.owner);
    await provisionScratch(names.priv);
    await provisionScratch(names.leak);
    preCounts = await counts(names.priv);

    const owner = open(names.owner);
    const t = () => {
      const v = tok();
      decoys.push(v);
      return v;
    };
    const [user] = await owner
      .insert(schema.users)
      .values({
        emailEncrypted: t(),
        emailBlindIndex: randomBytes(32).toString('hex'),
        passwordHash: t(),
        name: t(),
        phoneEncrypted: t(),
        gitName: t(),
        gitEmail: t(),
      })
      .returning({ id: schema.users.id });
    await owner.insert(schema.userSecrets).values({
      userId: user!.id,
      keyName: t(),
      encryptedValue: t(),
      encryptedDek: t(),
      fingerprint: t(),
      description: t(),
    });
    await owner
      .insert(schema.systemSecrets)
      .values({ key: t(), encryptedValue: t(), description: t() });
    const [provider] = await owner
      .insert(schema.cliProviders)
      .values({
        userId: user!.id,
        name: 'codex',
        label: t(),
        executablePath: t(),
        wrapperPath: t(),
        wrapperContent: t(),
        envVars: { [t()]: t() },
        rulesContent: t(),
        model: t(),
        sandboxImageTag: t(),
        authGeneration: randomUUID(),
      })
      .returning({ id: schema.cliProviders.id });
    await owner.insert(schema.cliProviderSecrets).values({
      providerId: provider!.id,
      secretName: t(),
      encryptedValue: t(),
      encryptedDek: t(),
      fingerprint: t(),
    });
    const [credential] = await owner
      .insert(schema.repoCredentials)
      .values({
        userId: user!.id,
        label: t(),
        host: t(),
        usernameEncrypted: t(),
        secretEncrypted: t(),
        encryptedDek: t(),
      })
      .returning({ id: schema.repoCredentials.id });
    const [repository] = await owner
      .insert(schema.repositories)
      .values({
        userId: user!.id,
        name: t(),
        source: 'upload',
        remoteUrl: t(),
        localPath: `/${t()}`,
        storagePath: `/${t()}`,
        credentialsSecretId: credential!.id,
        onboardingTooling: { [t()]: t() },
      })
      .returning({ id: schema.repositories.id });
    const [task] = await owner
      .insert(schema.tasks)
      .values({
        userId: user!.id,
        repositoryId: repository!.id,
        cliProviderId: provider!.id,
        type: 'workflow',
        title: t(),
        description: t(),
      })
      .returning({ id: schema.tasks.id });
    const [step] = await owner
      .insert(schema.taskSteps)
      .values({ taskId: task!.id, stepId: t(), stepIndex: 1, title: t() })
      .returning({ id: schema.taskSteps.id });
    const [invocation] = await owner
      .insert(schema.cliInvocations)
      .values({
        taskId: task!.id,
        taskStepId: step!.id,
        cliProviderId: provider!.id,
        mode: 'cli',
        prompt: t(),
      })
      .returning({ id: schema.cliInvocations.id });
    ownerIds = [user, provider, credential, repository, task, step, invocation].map((r) => r!.id);
    decoys.push(...ownerIds);
    input = seedInput();
  }, 5 * MINUTE);

  afterAll(async () => {
    for (const db of opened.values()) await db.$client.end({ timeout: 5 });
    if (admin) {
      for (const database of created) {
        await admin.unsafe(`DROP DATABASE IF EXISTS ${quote(database)} WITH (FORCE)`);
      }
      await admin.end();
    }
  }, MINUTE);

  it('seeds only the allowlisted rows, none of them owner data', async () => {
    expect(decoys.length).toBeGreaterThan(40);
    const { ids } = await seedObservationCore(open(names.priv), input);

    const after = await counts(names.priv);
    for (const table of Object.keys(after)) {
      if (SIX.includes(table as SeedTable)) expect(after[table], table).toBe(1);
      else if (EXEMPT.includes(table)) expect(after[table], table).toBe(preCounts[table]);
      else expect(after[table], table).toBe(0);
    }
    for (const table of SEED_EMPTY_TABLES) expect(after[table], table).toBe(0);

    expect(await scanForDecoys(names.priv, decoys)).toEqual([]);

    const logical = new Set([
      input.seeds.identity.userId,
      input.seeds.identity.taskId,
      input.seeds.identity.taskStepId,
      input.seeds.repository.id,
      input.provider.id,
      input.invocation.id,
      ...Object.values(ids),
    ]);
    const client = sql(names.priv);
    const strays: string[] = [];
    for (const t of await tablesOf(names.priv)) {
      const cols = await client.unsafe(
        `SELECT column_name FROM information_schema.columns
         WHERE table_schema = 'public' AND table_name = '${t}' AND data_type = 'uuid'`,
      );
      for (const c of cols) {
        const col = quote(String(c.column_name));
        for (const r of await client.unsafe(
          `SELECT ${col}::text AS v FROM ${quote(t)} WHERE ${col} IS NOT NULL`,
        )) {
          if (!logical.has(String(r.v))) strays.push(`${t}.${String(c.column_name)}`);
        }
      }
    }
    expect(strays).toEqual([]);
    for (const id of ownerIds) expect(logical.has(id)).toBe(false);
  });

  it('leaves every non-allowlisted column without a default NULL', async () => {
    const client = sql(names.priv);
    const tables = {
      users: schema.users,
      repositories: schema.repositories,
      cli_providers: schema.cliProviders,
      tasks: schema.tasks,
      task_steps: schema.taskSteps,
      cli_invocations: schema.cliInvocations,
    };
    const stray: string[] = [];
    for (const table of SIX) {
      const own = getTableColumns(tables[table]) as Record<string, { name: string }>;
      const allowed = new Set(SEED_ALLOWLIST[table].map((k) => own[k]!.name));
      const cols = await client.unsafe(
        `SELECT column_name FROM information_schema.columns
         WHERE table_schema = 'public' AND table_name = '${table}' AND column_default IS NULL`,
      );
      for (const c of cols) {
        const name = String(c.column_name);
        if (allowed.has(name)) continue;
        const n = Number(
          (
            await client.unsafe(
              `SELECT count(*)::int AS n FROM ${quote(table)} WHERE ${quote(name)} IS NOT NULL`,
            )
          )[0]!.n,
        );
        if (n !== 0) stray.push(`${table}.${name}`);
      }
    }
    expect(stray).toEqual([]);
  });

  it('overrides the dangerous defaults and keeps one provider id', async () => {
    const client = sql(names.priv);
    const provider = (
      await client.unsafe(
        `SELECT id::text AS id, network_policy, egress_domains, auth_generation::text AS gen FROM cli_providers`,
      )
    )[0]!;
    expect(provider.network_policy).toEqual({ mode: 'none', domains: [], ips: [] });
    expect(provider.egress_domains).toEqual([]);
    expect(provider.id).toBe(input.provider.id);
    expect((await client.unsafe(`SELECT rtk_enabled FROM repositories`))[0]!.rtk_enabled).toBe(
      false,
    );
    expect((await client.unsafe(`SELECT broad_audit FROM tasks`))[0]!.broad_audit).toBe(false);
    expect(
      (await client.unsafe(`SELECT pr_workflow_enabled FROM repositories`))[0]!.pr_workflow_enabled,
    ).toBe(false);
    const taskFlags = (
      await client.unsafe(`SELECT summary_llm_enabled, auto_continue FROM tasks`)
    )[0]!;
    expect([taskFlags.summary_llm_enabled, taskFlags.auto_continue]).toEqual([false, false]);
    const linked = await client.unsafe(
      `SELECT (SELECT cli_provider_id::text FROM tasks) AS t,
              (SELECT cli_provider_id::text FROM cli_invocations) AS i`,
    );
    expect([linked[0]!.t, linked[0]!.i]).toEqual([input.provider.id, input.provider.id]);
  });

  it('refuses a second seed and leaves the rows alone', async () => {
    const before = await counts(names.priv);
    await expect(seedObservationCore(open(names.priv), seedInput())).rejects.toBeInstanceOf(
      SeedRefusal,
    );
    expect(await counts(names.priv)).toEqual(before);
  });

  it(
    'lets exactly one of two concurrent seeds through',
    async () => {
      for (let round = 0; round < 5; round++) {
        const database = `bench_seed_race_${suffix}_${round}`;
        await provisionScratch(database);
        const db = open(database);
        const results = await Promise.allSettled([
          seedObservationCore(db, seedInput()),
          seedObservationCore(db, seedInput()),
        ]);
        const ok = results.filter((r) => r.status === 'fulfilled');
        const refused = results.filter(
          (r) => r.status === 'rejected' && r.reason instanceof SeedRefusal,
        );
        expect([ok.length, refused.length], `round ${round}`).toEqual([1, 1]);
        expect((await counts(database)).users, `round ${round}`).toBe(1);
      }
    },
    5 * MINUTE,
  );

  it(
    'refuses a database whose user_secrets already holds a row',
    async () => {
      const database = `bench_seed_secret_${suffix}`;
      await provisionScratch(database);
      const db = open(database);
      const client = sql(database);
      for (const fk of await client.unsafe(
        `SELECT conname FROM pg_constraint WHERE conrelid = 'user_secrets'::regclass AND contype = 'f'`,
      )) {
        await client.unsafe(
          `ALTER TABLE user_secrets DROP CONSTRAINT ${quote(String(fk.conname))}`,
        );
      }
      await client.unsafe(
        `INSERT INTO user_secrets (user_id, key_name, encrypted_value, encrypted_dek, fingerprint)
       VALUES ('${randomUUID()}', '${tok()}', '${tok()}', '${tok()}', '${tok()}')`,
      );
      await expect(seedObservationCore(db, seedInput())).rejects.toBeInstanceOf(SeedRefusal);
      const after = await counts(database);
      for (const table of SIX) expect(after[table], table).toBe(0);
    },
    5 * MINUTE,
  );

  it(
    'rolls the seed back when a trigger writes into a forbidden table',
    async () => {
      const database = `bench_seed_trigger_${suffix}`;
      await provisionScratch(database);
      const client = sql(database);
      const cols = await client.unsafe(
        `SELECT column_name, data_type FROM information_schema.columns
       WHERE table_schema = 'public' AND table_name = 'system_secrets'
         AND is_nullable = 'NO' AND column_default IS NULL`,
      );
      expect(cols.map((c) => String(c.column_name)).sort()).toEqual(['encrypted_value', 'key']);
      await client.unsafe(
        `CREATE FUNCTION bench_seed_leak() RETURNS trigger LANGUAGE plpgsql AS $$
       BEGIN INSERT INTO system_secrets (key, encrypted_value) VALUES ('${tok()}', '${tok()}'); RETURN NEW; END $$`,
      );
      await client.unsafe(
        `CREATE TRIGGER bench_seed_leak AFTER INSERT ON users FOR EACH ROW EXECUTE FUNCTION bench_seed_leak()`,
      );
      await expect(seedObservationCore(open(database), seedInput())).rejects.toBeInstanceOf(
        SeedRefusal,
      );
      const after = await counts(database);
      for (const table of [...SIX, ...SEED_EMPTY_TABLES]) expect(after[table], table).toBe(0);
    },
    5 * MINUTE,
  );

  it('detects a deliberately leaky seed (control)', async () => {
    const leaked = decoys[0]!;
    const rows = buildSeedRows(seedInput());
    rows.cli_providers.label = leaked;
    const leak = open(names.leak);
    await leak.transaction(async (tx) => {
      await tx.insert(schema.users).values(rows.users);
      await tx.insert(schema.repositories).values(rows.repositories);
      await tx.insert(schema.cliProviders).values(rows.cli_providers);
      await tx.insert(schema.tasks).values(rows.tasks);
      await tx.insert(schema.taskSteps).values(rows.task_steps);
      await tx.insert(schema.cliInvocations).values(rows.cli_invocations);
    });
    const hits = await scanForDecoys(names.leak, decoys);
    expect(hits).toEqual([`cli_providers:${leaked}`]);
  });
});

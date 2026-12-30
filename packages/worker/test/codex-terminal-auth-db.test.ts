import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createDatabase, schema, tryCliAuthLock, assertCliAuthLockOwner } from '@haive/database';
import {
  advanceVolumeLoginGeneration,
  cliAuthScope,
  codexTerminalScopeAllows,
  readCodexTerminalClaim,
} from '@haive/shared/cli-auth-state';
import {
  createCodexTerminalClaim,
  transitionCodexTerminalClaim,
} from '../src/sandbox/codex-terminal-auth.js';
// Test-only cross-package seam. Resolve at runtime so worker's rootDir remains its package.
const apiGuardModule = new URL('../../api/src/lib/cli-auth-write.ts', import.meta.url).href;
const { withCliAuthLocks } = (await import(apiGuardModule)) as {
  withCliAuthLocks: <T>(
    db: import('@haive/database').Database,
    providers: import('@haive/shared/cli-auth-state').CliAuthProvider[],
    write: (
      assertHeld: (tx?: Pick<import('@haive/database').Database, 'query'>) => Promise<void>,
    ) => Promise<T>,
  ) => Promise<T>;
};

const url = process.env.CODEX_TERMINAL_AUTH_TEST_URL;
if (url && new URL(url).pathname !== '/codex_terminal_auth_test')
  throw new Error('Use a dedicated codex_terminal_auth_test database');

describe.skipIf(!url)('durable terminal claims on Postgres', () => {
  let db: ReturnType<typeof createDatabase>;
  let provider: typeof schema.cliProviders.$inferSelect;
  let userId: string;
  beforeAll(() => {
    db = createDatabase(url!);
  });
  afterAll(async () => {
    await db.$client.end({ timeout: 5 });
  });
  beforeEach(async () => {
    userId = randomUUID();
    await db.insert(schema.users).values({
      id: userId,
      emailEncrypted: 'synthetic',
      emailBlindIndex: randomUUID(),
      passwordHash: 'synthetic',
    });
    [provider] = (await db
      .insert(schema.cliProviders)
      .values({ userId, name: 'codex', label: 'terminal fixture', authMode: 'subscription' })
      .returning()) as [typeof provider];
  });
  afterEach(async () => {
    await db.delete(schema.codexTerminalAuth).where(eq(schema.codexTerminalAuth.userId, userId));
    await db.delete(schema.users).where(eq(schema.users.id, userId));
  });
  const input = (p = provider) => ({
    scope: cliAuthScope(p),
    sourceVolume: cliAuthScope(p),
    providerId: p.id,
    userId,
    terminalScope: 'repo' as const,
    ownerKey: randomUUID(),
    repositoryId: randomUUID(),
    credentialVolume: `terminal-test-${randomUUID()}`,
    containerName: `terminal-test-${randomUUID()}`,
    sourceLabels: {},
    destinations: ['https://api.openai.com'],
    loginGeneration: p.authGeneration,
  });
  it('verifies a delegated login backend against the exact scope and rejects lock loss', async () => {
    const scope = cliAuthScope(provider);
    const holder = (await tryCliAuthLock(db, scope))!;
    try {
      await expect(assertCliAuthLockOwner(db, scope, holder.ownerPid!)).resolves.toBeUndefined();
      await expect(
        assertCliAuthLockOwner(db, scope + '-other', holder.ownerPid!),
      ).rejects.toMatchObject({ name: 'CliAuthLockLostError' });
    } finally {
      await holder();
    }
    await expect(assertCliAuthLockOwner(db, scope, holder.ownerPid!)).rejects.toMatchObject({
      name: 'CliAuthLockLostError',
    });
  });
  it('retains a delegated effect after backend loss until its barrier completes', async () => {
    const { withCodexAuthEffect, pendingCodexAuthEffects } =
      await import('../src/sandbox/codex-auth-effect.js');
    const scope = cliAuthScope(provider);
    const holder = (await tryCliAuthLock(db, scope))!;
    const entered = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<void>();
    const work = withCodexAuthEffect(
      db,
      provider,
      async () => {
        entered.resolve();
        await finish.promise;
      },
      holder.ownerPid!,
    );
    await entered.promise;
    await db.$client`select pg_terminate_backend(${holder.ownerPid!})`;
    await expect
      .poll(async () => {
        const [row] =
          await db.$client`select count(*)::int as count from pg_locks where pid = ${holder.ownerPid!} and locktype = 'advisory'`;
        return row!.count;
      })
      .toBe(0);
    // Prove the old lock cannot be the reason intent is refused below.
    const next = await tryCliAuthLock(db, scope);
    expect(next).not.toBeNull();
    await next!();
    try {
      expect(pendingCodexAuthEffects(scope)).toHaveLength(1);
      expect(await createCodexTerminalClaim(db, provider, input())).toBeNull();
    } finally {
      finish.resolve();
      await work;
      await holder();
    }
    expect(pendingCodexAuthEffects(scope)).toHaveLength(0);
  });
  it('settles an intent when a probe registers and reads before its commit', async () => {
    const { trackCodexAuthEffect, pendingCodexAuthEffects } =
      await import('../src/sandbox/codex-auth-effect.js');
    const scope = cliAuthScope(provider);
    const inserted = Promise.withResolvers<void>();
    const commit = Promise.withResolvers<void>();
    const finishProbe = Promise.withResolvers<void>();
    const probing = Promise.withResolvers<void>();
    const transaction = db.transaction.bind(db);
    let first = true;
    const fencedDb = new Proxy(db, {
      get(target, key) {
        if (key !== 'transaction') return Reflect.get(target, key);
        return (callback: Parameters<typeof db.transaction>[0]) =>
          transaction(async (tx) => {
            const result = await callback(tx);
            if (first) {
              first = false;
              inserted.resolve();
              await commit.promise;
            }
            return result;
          });
      },
    });
    const claim = createCodexTerminalClaim(fencedDb, provider, input());
    await inserted.promise;
    const probe = trackCodexAuthEffect(provider, async () => {
      const observed = await readCodexTerminalClaim(db, scope);
      probing.resolve();
      expect(observed).toBeUndefined();
      await finishProbe.promise;
    });
    try {
      await probing.promise;
      expect(pendingCodexAuthEffects(scope)).toHaveLength(1);
      commit.resolve();
      expect(await claim).toBeNull();
      expect(await readCodexTerminalClaim(db, scope)).toBeUndefined();
      const settled = await db.query.codexTerminalAuth.findFirst({
        where: eq(schema.codexTerminalAuth.scope, scope),
      });
      expect(settled).toMatchObject({ state: 'released', reasonCode: 'never_exposed' });
      expect(settled?.releasedAt).toBeInstanceOf(Date);
    } finally {
      commit.resolve();
      finishProbe.resolve();
      await Promise.all([claim, probe]);
    }
  });
  it('admits exactly one simultaneous intent, and the partial unique index rejects a second obligation', async () => {
    const start = Promise.withResolvers<void>();
    const attempt = async () => {
      await start.promise;
      return createCodexTerminalClaim(db, provider, input());
    };
    const first = attempt(),
      second = attempt();
    start.resolve();
    const claims = await Promise.all([first, second]);
    expect(claims.filter(Boolean)).toHaveLength(1);
    await expect(db.insert(schema.codexTerminalAuth).values(input())).rejects.toMatchObject({
      cause: { code: '23505' },
    });
  });
  it('serializes real agent admission against intent and rechecks the launch reservation', async () => {
    const { codexLoginForRun } = await import('../src/sandbox/task-auth-volume.js');
    const { codexLoginWait } = await import('../src/sandbox/codex-credentials.js');
    const done = { exitCode: 0, stdout: '', stderr: '', durationMs: 0, timedOut: false };
    const runner = {
      volumeExists: async () => true,
      run: async (opts: import('../src/sandbox/docker-runner.js').DockerRunOpts) => {
        await opts.guardCreate?.(async () => done);
        return done;
      },
    } as unknown as import('../src/sandbox/docker-runner.js').DockerRunner;
    const login = codexLoginForRun(db, provider, randomUUID(), randomUUID(), runner, 0, 0);
    expect(await codexLoginWait('unused', 1000, runner, login)).toBe(false);
    let launch: import('../src/sandbox/docker-runner.js').DockerRunOpts['guardCreate'];
    await login.withLock(async (scope) => {
      launch = scope!.guard!();
    }, 'check');
    const lock = (await tryCliAuthLock(db, cliAuthScope(provider)))!;
    try {
      expect(await createCodexTerminalClaim(db, provider, input())).toBeNull();
      expect(await codexLoginWait('unused', 1000, runner, login)).toBe('checking');
    } finally {
      await lock();
    }
    expect(await createCodexTerminalClaim(db, provider, input())).not.toBeNull();
    expect(await codexLoginWait('unused', 1000, runner, login)).toBe('checking');
    let created = false;
    await expect(
      launch!(async () => {
        created = true;
        return done;
      }),
    ).rejects.toMatchObject({ name: 'CodexLoginBusyError' });
    expect(created).toBe(false);
    expect(await codexTerminalScopeAllows(db, cliAuthScope(provider), 'publication', true)).toBe(
      true,
    );
  });
  it('uses shared scope across rows, leaves unrelated scopes free, and refuses both sides of a provider move', async () => {
    const claim = await createCodexTerminalClaim(db, provider, input());
    expect(claim).not.toBeNull();
    const shared = { ...provider, id: randomUUID() };
    const isolated = { ...provider, isolateAuth: true };
    expect(await codexTerminalScopeAllows(db, cliAuthScope(shared))).toBe(false);
    expect(await codexTerminalScopeAllows(db, cliAuthScope(isolated))).toBe(true);
    for (const pair of [
      [provider, isolated],
      [isolated, provider],
    ]) {
      await expect(
        withCliAuthLocks(db, pair, async (assertHeld) =>
          db.transaction(async (tx) => {
            await assertHeld(tx);
            await tx
              .update(schema.cliProviders)
              .set({ isolateAuth: true })
              .where(eq(schema.cliProviders.id, provider.id));
          }),
        ),
      ).rejects.toMatchObject({ code: 'cli_auth_busy' });
    }
    expect(
      (await db.query.cliProviders.findFirst({ where: eq(schema.cliProviders.id, provider.id) }))
        ?.isolateAuth,
    ).toBe(false);
  });
  it('advances recovery generations and records why a pass blocked', async () => {
    const claim = (await createCodexTerminalClaim(db, provider, input()))!;
    await transitionCodexTerminalClaim(db, claim, 'draining', 'blocked');
    const blocked = (await readCodexTerminalClaim(db, claim.scope))!;
    expect(blocked.reasonCode).toBe('recovery_required');
    await transitionCodexTerminalClaim(db, blocked, 'blocked', 'stopping');
    const recovered = (await readCodexTerminalClaim(db, claim.scope))!;
    expect(recovered.generation).not.toBe(claim.generation);
    await transitionCodexTerminalClaim(db, recovered, 'stopping', 'blocked');
    await transitionCodexTerminalClaim(db, recovered, 'blocked', 'stopping');
    await transitionCodexTerminalClaim(db, recovered, 'stopping', 'publishing');
    expect((await readCodexTerminalClaim(db, claim.scope))?.state).toBe('stopping');
  });
  it('distinguishes scope contention from stale callback authority', async () => {
    const claim = (await createCodexTerminalClaim(db, provider, input()))!;
    const holder = (await tryCliAuthLock(db, claim.scope))!;
    try {
      expect(await transitionCodexTerminalClaim(db, claim, 'draining', 'preparing')).toMatchObject({
        status: 'busy',
      });
    } finally {
      await holder();
    }
    expect(
      await transitionCodexTerminalClaim(
        db,
        { ...claim, generation: randomUUID() },
        'draining',
        'preparing',
      ),
    ).toMatchObject({ status: 'stale' });
  });
  it('refuses terminal intent while an interrupted sign-out holds the shared scope', async () => {
    await db
      .update(schema.cliProviders)
      .set({ authSignOutScope: cliAuthScope(provider) })
      .where(eq(schema.cliProviders.id, provider.id));
    expect(await createCodexTerminalClaim(db, provider, input())).toBeNull();
  });
  it('keeps sign-out exclusion across a worker failure and clears it on completion', async () => {
    const { handleSignOutJob } = await import('../src/queues/cli-exec/handlers.js');
    const source = cliAuthScope(provider);
    const runner = {
      volumeExists: async (name: string) => name === source,
      volumeRemove: async () => {
        throw new Error('synthetic worker death');
      },
    } as unknown as import('../src/sandbox/docker-runner.js').DockerRunner;
    await expect(handleSignOutJob(db, { providerId: provider.id, userId }, runner)).rejects.toThrow(
      'synthetic worker death',
    );
    expect(await createCodexTerminalClaim(db, provider, input())).toBeNull();
    runner.volumeExists = async () => false;
    expect(await handleSignOutJob(db, { providerId: provider.id, userId }, runner)).toMatchObject({
      ok: true,
    });
    expect(await createCodexTerminalClaim(db, provider, input())).not.toBeNull();
  });
  it('keeps another sign-out marker when a newer login supersedes this job', async () => {
    const { handleSignOutJob } = await import('../src/queues/cli-exec/handlers.js');
    await db
      .update(schema.cliProviders)
      .set({ authSignOutScope: cliAuthScope(provider) })
      .where(eq(schema.cliProviders.id, provider.id));
    expect(
      await handleSignOutJob(
        db,
        { providerId: provider.id, userId, authGeneration: randomUUID() },
        {} as never,
      ),
    ).toMatchObject({ ok: true, superseded: true });
    expect(await createCodexTerminalClaim(db, provider, input())).toBeNull();
  });
  it('clears interrupted sign-out exclusion when a new login advances generation', async () => {
    await db
      .update(schema.cliProviders)
      .set({ authSignOutScope: cliAuthScope(provider) })
      .where(eq(schema.cliProviders.id, provider.id));
    await advanceVolumeLoginGeneration(db, provider);
    expect(
      (await db.query.cliProviders.findFirst({ where: eq(schema.cliProviders.id, provider.id) }))
        ?.authSignOutScope,
    ).toBeNull();
    const fresh = (await db.query.cliProviders.findFirst({
      where: eq(schema.cliProviders.id, provider.id),
    }))!;
    expect(await createCodexTerminalClaim(db, fresh, input(fresh))).not.toBeNull();
  });
  it.each(['failed', 'expired'] as const)(
    'retires only its own marker when the job settles %s',
    async (mode) => {
      const { handleSignOutJob } = await import('../src/queues/cli-exec/handlers.js');
      await db
        .update(schema.cliProviders)
        .set({ authSignOutScope: cliAuthScope(provider) })
        .where(eq(schema.cliProviders.id, provider.id));
      const job = {
        timestamp: mode === 'expired' ? 0 : Date.now(),
        attemptsMade: 0,
        opts: { attempts: 1 },
        data: {},
        updateData: async () => {},
      } as unknown as import('bullmq').Job;
      const runner = {
        volumeExists: async () => {
          throw new Error('synthetic final failure');
        },
      } as unknown as import('../src/sandbox/docker-runner.js').DockerRunner;
      await expect(
        handleSignOutJob(
          db,
          { providerId: provider.id, userId, authGeneration: provider.authGeneration },
          runner,
          job,
        ),
      ).rejects.toThrow();
      expect(
        (await db.query.cliProviders.findFirst({ where: eq(schema.cliProviders.id, provider.id) }))
          ?.authSignOutScope,
      ).toBe(mode === 'expired' ? cliAuthScope(provider) : null);
      const claim = await createCodexTerminalClaim(db, provider, input());
      if (mode === 'expired') expect(claim).toBeNull();
      else expect(claim).not.toBeNull();
    },
  );
  it('survives coordinator replacement, lock loss and owner deletion, fencing stale generations', async () => {
    const claim = (await createCodexTerminalClaim(db, provider, input()))!;
    expect(claim).not.toBeNull();
    const holder = await tryCliAuthLock(db, claim.scope);
    try {
      const locks =
        await db.$client`select pid from pg_locks where locktype = 'advisory' and granted`;
      expect(locks).toHaveLength(1);
      await db.$client`select pg_terminate_backend(${locks[0]!.pid})`;
      await expect(holder!.assertHeld()).rejects.toThrow();
    } finally {
      await holder?.();
    }
    const fresh = createDatabase(url!);
    try {
      expect((await readCodexTerminalClaim(fresh, claim.scope))?.id).toBe(claim.id);
    } finally {
      await fresh.$client.end({ timeout: 5 });
    }
    expect(
      await transitionCodexTerminalClaim(
        db,
        { ...claim, generation: randomUUID() },
        'draining',
        'preparing',
      ),
    ).toMatchObject({ status: 'stale' });
    expect(await transitionCodexTerminalClaim(db, claim, 'draining', 'blocked')).toMatchObject({
      status: 'transitioned',
    });
    await db.delete(schema.users).where(eq(schema.users.id, userId));
    expect((await readCodexTerminalClaim(db, claim.scope))?.providerId).toBe(provider.id);
    expect(await codexTerminalScopeAllows(db, claim.scope)).toBe(false);
    expect(await transitionCodexTerminalClaim(db, claim, 'blocked', 'released')).toMatchObject({
      status: 'invalid',
    });
    expect(
      await transitionCodexTerminalClaim(
        db,
        claim,
        'blocked',
        'released',
        'discarded_after_writer_removal',
      ),
    ).toMatchObject({ status: 'transitioned' });
    expect(await codexTerminalScopeAllows(db, claim.scope)).toBe(true);
  });
});

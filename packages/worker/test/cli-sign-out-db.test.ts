import { randomBytes, randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { secretsService, upsertProviderSecret } from '@haive/shared';
import { eq, sql } from 'drizzle-orm';
import { createDatabase, schema, tryCliAuthLock } from '@haive/database';
import { cliAuthScope, advanceVolumeLoginGeneration } from '@haive/shared/cli-auth-state';
import { copySecretLikeProviderEnv } from '../src/secrets/move-secret-env.js';
import { resolveProviderSecrets } from '../src/secrets/provider-secrets.js';
import { ClaudeCodeAdapter } from '../src/cli-adapters/claude-code.js';
import type { CliProviderRecord } from '../src/cli-adapters/types.js';
import {
  handleLoginCreateJob,
  handleProbeJob,
  handleSignOutJob,
} from '../src/queues/cli-exec/handlers.js';
import type { DockerRunner } from '../src/sandbox/docker-runner.js';

const login = vi.hoisted(() => ({
  create: vi.fn(),
  run: vi.fn(),
  probe: vi.fn(),
  inspect: vi.fn(),
}));
vi.mock('../src/sandbox/login-container.js', () => ({
  createSandboxLoginContainer: login.create,
}));
vi.mock('../src/sandbox/docker-runner.js', async (original) => ({
  ...(await original<typeof import('../src/sandbox/docker-runner.js')>()),
  defaultDockerRunner: {
    run: login.run,
    inspect: login.inspect,
    // A first login: no volume yet, and one is made for it.
    volumeExists: async () => false,
    volumeCreate: async () => ({ ok: true, stderr: '' }),
  },
}));
vi.mock('../src/queues/cli-exec/images.js', async (original) => ({
  ...(await original<typeof import('../src/queues/cli-exec/images.js')>()),
  probeCliPath: login.probe,
}));

const url = process.env.CLI_SIGN_OUT_TEST_URL;
if (url && !new URL(url).pathname.startsWith('/cli_secrets_audit_test'))
  throw new Error('Use a dedicated test database');
describe.skipIf(!url)('sign-out generation and critical section on PostgreSQL', () => {
  let db: ReturnType<typeof createDatabase>;
  let userId: string;
  beforeAll(() => {
    db = createDatabase(url!);
  });
  afterAll(async () => {
    await db.$client.end({ timeout: 5 });
  });
  beforeEach(async () => {
    vi.resetAllMocks();
    // The login's sandbox image is on the host, so no build is started.
    login.inspect.mockResolvedValue({ exists: true, imageId: 'sha256:synthetic' });
    vi.spyOn(secretsService, 'getMasterKek').mockResolvedValue('ab'.repeat(32));
    const [user] = await db
      .insert(schema.users)
      .values({
        emailEncrypted: 'synthetic',
        emailBlindIndex: randomUUID(),
        passwordHash: 'synthetic',
      })
      .returning();
    userId = user!.id;
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    await db.delete(schema.users).where(eq(schema.users.id, userId));
  });
  it('an expired same-generation job leaves the running job marker intact', async () => {
    const [provider] = await db
      .insert(schema.cliProviders)
      .values({ userId, name: 'codex', label: 'two-jobs', authMode: 'subscription' })
      .returning();
    const entered = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<void>();
    const payload = { providerId: provider!.id, userId, authGeneration: provider!.authGeneration };
    const first = handleSignOutJob(db, payload, {
      volumeExists: async () => {
        entered.resolve();
        await finish.promise;
        return false;
      },
    } as never);
    await entered.promise;
    try {
      const { CLI_SIGN_OUT_AUTH_WAIT_MS } = await import('@haive/shared/constants');
      await expect(
        handleSignOutJob(
          db,
          payload,
          {} as never,
          { timestamp: Date.now() - CLI_SIGN_OUT_AUTH_WAIT_MS - 1, data: {} } as never,
        ),
      ).rejects.toThrow();
      const row = await db.query.cliProviders.findFirst({
        where: eq(schema.cliProviders.id, provider!.id),
      });
      expect(row!.authSignOutScope).toBe(cliAuthScope(provider!));
    } finally {
      finish.resolve();
      await first;
    }
  });
  it.each(['changed', 'raced', 'failure', 'lost'] as const)(
    'retires a resumed marker on terminal %s with real row and lock predicates',
    async (mode) => {
      const [provider] = await db
        .insert(schema.cliProviders)
        .values({
          userId,
          name: 'codex',
          label: 'resumed cleanup',
          authMode: 'subscription',
        })
        .returning();
      const scope = cliAuthScope(provider!);
      await db
        .update(schema.cliProviders)
        .set({ authSignOutScope: scope, ...(mode === 'changed' ? { isolateAuth: true } : {}) })
        .where(eq(schema.cliProviders.id, provider!.id));
      if (mode === 'raced') {
        const read = db.query.cliProviders.findFirst.bind(db.query.cliProviders);
        vi.spyOn(db.query.cliProviders, 'findFirst').mockImplementationOnce((async (
          ...args: any[]
        ) => {
          const row = await (read as any)(...args);
          await db
            .update(schema.cliProviders)
            .set({ isolateAuth: true })
            .where(eq(schema.cliProviders.id, provider!.id));
          return row;
        }) as any);
      }
      if (mode === 'failure')
        vi.spyOn(db.query.codexTerminalAuth, 'findFirst').mockRejectedValueOnce(
          new Error('synthetic claim read failure'),
        );
      const remove = vi.fn();
      const runner = {
        volumeExists: async () => {
          const [holder] = await db.$client`
            select pid from pg_locks where locktype = 'advisory'
            and classid = ((hashtextextended(${`cli-auth:${scope}`}, 0) >> 32) & 4294967295)::oid
            and objid = (hashtextextended(${`cli-auth:${scope}`}, 0) & 4294967295)::oid`;
          await db.$client`select pg_terminate_backend(${holder!.pid})`;
          return true;
        },
        volumeRemove: remove,
      } as unknown as DockerRunner;
      await expect(
        handleSignOutJob(
          db,
          { providerId: provider!.id, userId, authGeneration: provider!.authGeneration },
          runner,
          {
            data: { signOutStarted: true, signOutScope: scope, authScopeChangeAttempts: 5 },
            attemptsMade: 0,
            opts: { attempts: 1 },
          } as never,
        ),
      ).rejects.toThrow();
      expect(remove).not.toHaveBeenCalled();
      expect(
        (await db.query.cliProviders.findFirst({
          where: eq(schema.cliProviders.id, provider!.id),
        }))!.authSignOutScope,
      ).toBeNull();
    },
  );
  it('retires the fresh generation marker for a legacy payload after a login wins before lock acquisition', async () => {
    const [provider] = await db
      .insert(schema.cliProviders)
      .values({ userId, name: 'codex', label: 'legacy sign-out', authMode: 'subscription' })
      .returning();
    const read = db.query.cliProviders.findFirst.bind(db.query.cliProviders);
    vi.spyOn(db.query.cliProviders, 'findFirst').mockImplementationOnce((async (...args: any[]) => {
      const row = await (read as any)(...args);
      await db
        .update(schema.cliProviders)
        .set({ authGeneration: randomUUID() })
        .where(eq(schema.cliProviders.id, provider!.id));
      return row;
    }) as any);
    const original = new Error('synthetic volume inspection failure');
    await expect(
      handleSignOutJob(
        db,
        { providerId: provider!.id, userId },
        {
          volumeExists: async () => {
            throw original;
          },
        } as never,
        { data: {}, updateData: async () => {}, attemptsMade: 0, opts: { attempts: 1 } } as never,
      ),
    ).rejects.toBe(original);
    expect(
      (await db.query.cliProviders.findFirst({ where: eq(schema.cliProviders.id, provider!.id) }))!
        .authSignOutScope,
    ).toBeNull();
  });
  it('stops sign-out before destructive writes after the lock backend is terminated', async () => {
    const [provider] = await db
      .insert(schema.cliProviders)
      .values({
        userId,
        name: 'claude-code',
        label: 'lock loss',
        authStatus: 'ok',
      })
      .returning();
    let removed = false;
    const runner = {
      volumeExists: async () => {
        const scope = cliAuthScope(provider!);
        const [holder] = await db.$client`
          select pid from pg_locks where locktype = 'advisory'
          and classid = ((hashtextextended(${`cli-auth:${scope}`}, 0) >> 32) & 4294967295)::oid
          and objid = (hashtextextended(${`cli-auth:${scope}`}, 0) & 4294967295)::oid`;
        await db.$client`select pg_terminate_backend(${holder!.pid})`;
        return true;
      },
      volumeRemove: async () => {
        removed = true;
        return { ok: true, stderr: '' };
      },
    } as unknown as DockerRunner;
    await expect(
      handleSignOutJob(db, { providerId: provider!.id, userId }, runner),
    ).rejects.toThrow();
    expect(removed).toBe(false);
    expect(
      (await db.query.cliProviders.findFirst({ where: eq(schema.cliProviders.id, provider!.id) }))!
        .authStatus,
    ).toBe('ok');
  });

  // Docker and CLI execution are controlled; provider rows, UPDATE predicates and
  // advisory-lock connections are real. This is the lock held by the API session.
  it('creates a login while its API session owns the real auth scope', async () => {
    const [provider] = await db
      .insert(schema.cliProviders)
      .values({
        userId,
        name: 'codex',
        label: 'login',
        authMode: 'subscription',
      })
      .returning();
    const release = await tryCliAuthLock(db, cliAuthScope(provider!));
    expect(release).not.toBeNull();
    login.run.mockImplementation(async () => {
      expect(await tryCliAuthLock(db, cliAuthScope(provider!))).toBeNull();
      return { exitCode: 0 };
    });
    login.create.mockResolvedValue({
      containerRowId: 'created-row',
      dockerContainerId: 'created-container',
    });
    try {
      expect(
        await handleLoginCreateJob(db, {
          providerId: provider!.id,
          userId,
          authLockPid: release!.ownerPid,
        }),
      ).toMatchObject({
        ok: true,
        dockerContainerId: 'created-container',
      });
      expect(login.run).toHaveBeenCalled();
      expect(login.create).toHaveBeenCalled();
    } finally {
      await release?.();
    }
  });

  it('publishes the post-login probe while its API session owns the real auth scope', async () => {
    const [provider] = await db
      .insert(schema.cliProviders)
      .values({
        userId,
        name: 'codex',
        label: 'post-login',
        authMode: 'subscription',
      })
      .returning();
    const release = await tryCliAuthLock(db, cliAuthScope(provider!));
    expect(release).not.toBeNull();
    login.probe.mockResolvedValue({ ok: true, authStatus: 'ok', authMessage: 'authenticated' });
    try {
      await advanceVolumeLoginGeneration(db, provider!);
      expect(
        await handleProbeJob(db, { providerId: provider!.id, userId, targetMode: 'cli' }),
      ).toMatchObject({ ok: true, cli: { authStatus: 'ok' } });
      expect(
        (await db.query.cliProviders.findFirst({
          where: eq(schema.cliProviders.id, provider!.id),
        }))!.authStatus,
      ).toBe('ok');
    } finally {
      await release?.();
    }
  });

  it.each([
    [null, false],
    [new Date('2026-01-01T00:00:00Z'), false],
    [null, true],
    [new Date('2026-01-01T00:00:00Z'), true],
  ] as const)(
    'does not publish a probe read before sign-out (previous check: %s, sibling: %s)',
    async (authLastCheckedAt, sibling) => {
      const [provider] = await db
        .insert(schema.cliProviders)
        .values({
          userId,
          name: 'gemini',
          label: 'probe-signout',
          authMode: 'subscription',
          authStatus: 'ok',
          authLastCheckedAt,
        })
        .returning();
      const probedProvider = sibling
        ? (
            await db
              .insert(schema.cliProviders)
              .values({
                userId,
                name: provider!.name,
                label: 'shared-probe',
                authMode: provider!.authMode,
                authStatus: 'ok',
                authLastCheckedAt,
              })
              .returning()
          )[0]!
        : provider!;
      expect(cliAuthScope(probedProvider)).toBe(cliAuthScope(provider!));
      let afterSignOut: typeof provider;
      login.probe.mockImplementationOnce(async () => {
        // Sign-out succeeding here proves the probe holds no advisory lock during exec.
        expect(
          await handleSignOutJob(db, { providerId: provider!.id, userId }, {
            volumeExists: async () => false,
          } as unknown as DockerRunner),
        ).toMatchObject({ ok: true });
        afterSignOut = await db.query.cliProviders.findFirst({
          where: eq(schema.cliProviders.id, probedProvider.id),
        });
        return { ok: true, authStatus: 'ok', authMessage: 'stale success' };
      });
      await expect(
        handleProbeJob(db, { providerId: probedProvider.id, userId, targetMode: 'cli' }),
      ).resolves.toMatchObject({ ok: true });
      expect(login.probe).toHaveBeenCalledOnce();
      expect(afterSignOut!.authStatus).toBe('unknown');
      expect(afterSignOut!.authMessage).toBeNull();
      expect(afterSignOut!.authGeneration).toBe(probedProvider.authGeneration);
      expect(
        await db.query.cliProviders.findFirst({
          where: eq(schema.cliProviders.id, probedProvider.id),
        }),
      ).toEqual(afterSignOut!);
    },
  );

  it('does not publish health after a newer login generation lands during the probe', async () => {
    const [provider] = await db
      .insert(schema.cliProviders)
      .values({
        userId,
        name: 'gemini',
        label: 'probe-new-login',
        authMode: 'subscription',
      })
      .returning();
    login.probe.mockImplementationOnce(async () => {
      await advanceVolumeLoginGeneration(db, provider!);
      return { ok: true, authStatus: 'ok', authMessage: 'old credential' };
    });
    await handleProbeJob(db, { providerId: provider!.id, userId, targetMode: 'cli' });
    expect(
      (await db.query.cliProviders.findFirst({
        where: eq(schema.cliProviders.id, provider!.id),
      }))!.authStatus,
    ).toBe('unknown');
  });

  it('advances the sign-out check stamp even when the previous stamp is ahead of the clock', async () => {
    // Date-only faking leaves postgres connection timers real.
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-01-01T00:00:00Z'));
    try {
      const [provider] = await db
        .insert(schema.cliProviders)
        .values({
          userId,
          name: 'gemini',
          label: 'same-check-time',
          authMode: 'subscription',
          authStatus: 'unknown',
          authLastCheckedAt: new Date('2100-01-01T00:00:00Z'),
        })
        .returning();
      login.probe.mockImplementationOnce(async () => {
        expect(
          await handleSignOutJob(db, { providerId: provider!.id, userId }, {
            volumeExists: async () => false,
          } as unknown as DockerRunner),
        ).toMatchObject({ ok: true });
        return { ok: true, authStatus: 'ok', authMessage: 'stale success' };
      });
      await expect(
        handleProbeJob(db, { providerId: provider!.id, userId, targetMode: 'cli' }),
      ).resolves.toMatchObject({ ok: true });
      expect(login.probe).toHaveBeenCalledOnce();
      const current = (await db.query.cliProviders.findFirst({
        where: eq(schema.cliProviders.id, provider!.id),
      }))!;
      // PostgreSQL advances one microsecond, below Date's precision; the CAS must
      // retain the original database timestamp rather than round it through Date.
      expect(current.authLastCheckedAt).toEqual(provider!.authLastCheckedAt);
      expect(current.authStatus).toBe('unknown');
      expect(current.authMessage).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it('publishes health when the probe only updates image-build metadata', async () => {
    const [provider] = await db
      .insert(schema.cliProviders)
      .values({
        userId,
        name: 'gemini',
        label: 'probe-build',
        authMode: 'subscription',
      })
      .returning();
    login.probe.mockImplementationOnce(async () => {
      // A cache-miss probe builds inline and marks its provider's image ready.
      await db
        .update(schema.cliProviders)
        .set({ sandboxImageBuildStatus: 'ready' })
        .where(eq(schema.cliProviders.id, provider!.id));
      return { ok: true, authStatus: 'ok' };
    });
    await handleProbeJob(db, { providerId: provider!.id, userId, targetMode: 'cli' });
    expect(login.probe).toHaveBeenCalledOnce();
    expect(
      (await db.query.cliProviders.findFirst({
        where: eq(schema.cliProviders.id, provider!.id),
      }))!.authStatus,
    ).toBe('ok');
  });

  it('publishes unchanged health whose previous check has submillisecond precision', async () => {
    const [provider] = await db
      .insert(schema.cliProviders)
      .values({
        userId,
        name: 'gemini',
        label: 'precise-check',
        authMode: 'subscription',
        authLastCheckedAt: sql`'2026-01-01 00:00:00.000123'::timestamp`,
      })
      .returning();
    login.probe.mockResolvedValueOnce({ ok: true, authStatus: 'ok' });
    await handleProbeJob(db, { providerId: provider!.id, userId, targetMode: 'cli' });
    expect(login.probe).toHaveBeenCalledOnce();
    expect(
      (await db.query.cliProviders.findFirst({
        where: eq(schema.cliProviders.id, provider!.id),
      }))!.authStatus,
    ).toBe('ok');
  });

  it('legacy secret migration fences a late sign-out and advances only the credential it creates', async () => {
    const [provider] = await db
      .insert(schema.cliProviders)
      .values({
        userId,
        name: 'claude-code',
        label: 'legacy',
        envVars: { CLAUDE_CODE_OAUTH_TOKEN: 'synthetic-legacy' },
      })
      .returning();
    const payload = { providerId: provider!.id, userId, authGeneration: provider!.authGeneration };
    const release = await tryCliAuthLock(db, cliAuthScope(provider!));
    expect(release).not.toBeNull();
    try {
      await copySecretLikeProviderEnv(db);
      expect(
        await db.query.cliProviderSecrets.findMany({
          where: eq(schema.cliProviderSecrets.providerId, provider!.id),
        }),
      ).toHaveLength(0);
    } finally {
      await release?.();
    }
    await copySecretLikeProviderEnv(db);
    const current = (await db.query.cliProviders.findFirst({
      where: eq(schema.cliProviders.id, provider!.id),
    }))!;
    expect(current.authGeneration).not.toBe(provider!.authGeneration);
    const runner = { volumeExists: async () => false } as unknown as DockerRunner;
    expect(await handleSignOutJob(db, payload, runner)).toMatchObject({ superseded: true });
    expect(
      await db.query.cliProviderSecrets.findMany({
        where: eq(schema.cliProviderSecrets.providerId, provider!.id),
      }),
    ).toHaveLength(1);
    await copySecretLikeProviderEnv(db);
    expect(
      (await db.query.cliProviders.findFirst({ where: eq(schema.cliProviders.id, provider!.id) }))!
        .authGeneration,
    ).toBe(current.authGeneration);
  });
  it.each(['gemini', 'claude-code'] as const)(
    '%s newer login preserves volume, secrets and health; current generation still signs out',
    async (name) => {
      const [provider] = await db
        .insert(schema.cliProviders)
        .values({ userId, name, label: 'test', authStatus: 'ok', authMessage: 'authenticated' })
        .returning();
      const payload = {
        providerId: provider!.id,
        userId,
        authGeneration: provider!.authGeneration,
      };
      const volume = cliAuthScope(provider!);
      const volumes = new Set([volume]);
      const runner = {
        volumeExists: async (n: string) => volumes.has(n),
        volumeRemove: async (n: string) => {
          volumes.delete(n);
          return { ok: true, stderr: '' };
        },
      } as DockerRunner;
      await db.insert(schema.cliProviderSecrets).values(
        ['CLAUDE_CODE_OAUTH_TOKEN', 'CLAUDE_USAGE_OAUTH', 'ANTHROPIC_AUTH_TOKEN'].map(
          (secretName) => ({
            providerId: provider!.id,
            secretName,
            encryptedValue: 'synthetic',
            encryptedDek: 'synthetic',
          }),
        ),
      );
      const beforeSecrets = await db
        .select()
        .from(schema.cliProviderSecrets)
        .where(eq(schema.cliProviderSecrets.providerId, provider!.id));
      // Simulates the durable completion stamp while the interactive login owns its scope.
      const release = await tryCliAuthLock(db, volume);
      expect(release).not.toBeNull();
      try {
        const job = {
          data: {},
          updateData: async () => {},
          token: 'test',
          moveToDelayed: async () => {},
        };
        await expect(handleSignOutJob(db, payload, runner, job as any)).rejects.toMatchObject({
          name: 'DelayedError',
        });
        expect(volumes.has(volume)).toBe(true);
        await advanceVolumeLoginGeneration(db, provider!);
      } finally {
        await release?.();
      }
      const beforeProvider = await db.query.cliProviders.findFirst({
        where: eq(schema.cliProviders.id, provider!.id),
      });
      expect(await handleSignOutJob(db, payload, runner)).toMatchObject({
        ok: true,
        superseded: true,
      });
      expect(volumes.has(volume)).toBe(true);
      expect(
        await db
          .select()
          .from(schema.cliProviderSecrets)
          .where(eq(schema.cliProviderSecrets.providerId, provider!.id)),
      ).toEqual(beforeSecrets);
      expect(
        await db.query.cliProviders.findFirst({ where: eq(schema.cliProviders.id, provider!.id) }),
      ).toEqual(beforeProvider);
      expect(
        (
          await handleSignOutJob(
            db,
            { ...payload, authGeneration: beforeProvider!.authGeneration },
            runner,
          )
        ).ok,
      ).toBe(true);
      expect(volumes.size).toBe(0);
      if (name === 'claude-code')
        expect(
          (
            await db
              .select()
              .from(schema.cliProviderSecrets)
              .where(eq(schema.cliProviderSecrets.providerId, provider!.id))
          ).map((s) => s.secretName),
        ).toEqual(['ANTHROPIC_AUTH_TOKEN']);
      expect(
        (await db.query.cliProviders.findFirst({
          where: eq(schema.cliProviders.id, provider!.id),
        }))!.authStatus,
      ).toBe('unknown');
    },
  );
});

describe.skipIf(!url)('a login token an older release copied, on PostgreSQL', () => {
  const GATEWAY = { ANTHROPIC_BASE_URL: 'https://gateway.test' };
  const TOKEN = 'CLAUDE_CODE_OAUTH_TOKEN';
  let db: ReturnType<typeof createDatabase>;
  let userId: string;
  beforeAll(() => {
    db = createDatabase(url!);
  });
  afterAll(async () => {
    await db.$client.end({ timeout: 5 });
  });
  beforeEach(async () => {
    vi.spyOn(secretsService, 'getMasterKek').mockResolvedValue('ab'.repeat(32));
    const [user] = await db
      .insert(schema.users)
      .values({
        emailEncrypted: 'synthetic',
        emailBlindIndex: randomUUID(),
        passwordHash: 'synthetic',
      })
      .returning();
    userId = user!.id;
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    await db.delete(schema.users).where(eq(schema.users.id, userId));
  });

  async function row(envVars: Record<string, string> = {}) {
    const [provider] = await db
      .insert(schema.cliProviders)
      .values({ userId, name: 'claude-code', label: randomUUID(), envVars, authStatus: 'ok' })
      .returning();
    await upsertProviderSecret(db, {
      providerId: provider!.id,
      name: TOKEN,
      value: randomBytes(16).toString('hex'),
      masterKek: 'ab'.repeat(32),
      onExisting: 'overwrite',
    });
    return provider!.id;
  }
  /** The audit row a token write leaves, `viaProviderId` naming the row it was entered on. */
  const wrote = (
    targetId: string,
    metadata: Record<string, unknown>,
    at = '2026-11-20',
    action = 'cli_provider.secret.set',
  ) =>
    db.insert(schema.auditEvents).values({
      actorUserId: userId,
      action,
      targetType: 'cli_provider',
      targetId,
      metadata,
      createdAt: new Date(`${at}T00:00:00Z`),
    });
  const copy = (targetId: string, from: string, at?: string) =>
    wrote(targetId, { source: 'login', secretName: TOKEN, viaProviderId: from }, at);
  const held = async (id: string) => TOKEN in (await resolveProviderSecrets(db, id));
  const status = async (id: string) =>
    (await db.query.cliProviders.findFirst({ where: eq(schema.cliProviders.id, id) }))!.authStatus;

  it('is not sent from a row that connects elsewhere, which then needs a login', async () => {
    const vendor = await row();
    const copied = await row(GATEWAY);
    await copy(copied, vendor);
    const orphan = await row(GATEWAY);
    await copy(orphan, randomUUID());
    expect(await held(copied)).toBe(false);
    expect(await held(orphan)).toBe(false);
    expect(await status(copied)).toBe('auth_expired');
    // A probe publishes only over the check stamp it started from, so this leaves it alone.
    const after = await db.query.cliProviders.findFirst({
      where: eq(schema.cliProviders.id, copied),
    });
    expect(after!.authLastCheckedAt).toBeNull();
  });

  it('is followed through a clone and a later join to the row it was entered on', async () => {
    const vendor = await row();
    const copied = await row(GATEWAY);
    await copy(copied, vendor);
    const clone = await row(GATEWAY);
    const cloned = { sourceProviderId: copied, secretCount: 1, secretNames: [TOKEN] };
    await wrote(clone, cloned, '2026-11-21', 'cli_provider.clone');
    const joined = await row(GATEWAY);
    await copy(joined, copied, '2026-11-21');
    // The source is later given a token of its own, which is not what was copied from it.
    await wrote(copied, { source: 'manual', secretName: TOKEN }, '2026-11-22');
    expect([await held(clone), await held(joined), await held(copied)]).toEqual([
      false,
      false,
      true,
    ]);
  });

  it('is kept through any number of joins at one address', async () => {
    let last = await row(GATEWAY);
    for (let day = 1; day <= 8; day++) {
      const joined = await row(GATEWAY);
      const from = { source: 'join', secretName: TOKEN, viaProviderId: last };
      await wrote(joined, from, `2026-11-2${day}`);
      last = joined;
    }
    expect(await held(last)).toBe(true);
  });

  /** The audit row a saved change to a row's endpoint variables leaves. */
  const moved = (targetId: string, name: string, at: string) =>
    wrote(targetId, { fields: ['envVars'], envNames: [name] }, at, 'cli_provider.update');
  const typed = (targetId: string, at: string) =>
    wrote(targetId, { source: 'manual', secretCount: 1, secretNames: [TOKEN] }, at);

  it('is not sent from a row that changed its endpoint since its token was written', async () => {
    // Isolated and moved to the gateway after the copy, with a token of its own typed there.
    const later = await row(GATEWAY);
    await typed(later, '2026-11-18');
    const stale = await row(GATEWAY);
    await copy(stale, later);
    await moved(later, 'ANTHROPIC_BASE_URL', '2026-11-22');
    await typed(later, '2026-11-23');
    // Moved between the token being typed and the copy, by a release that asked for no retype.
    const early = await row(GATEWAY);
    await typed(early, '2026-11-18');
    await moved(early, 'ANTHROPIC_BASE_URL', '2026-11-19');
    const taken = await row(GATEWAY);
    await copy(taken, early);
    // An address kept as a secret, deleted after the copy, from a row whose token write is unaudited.
    const hidden = await row(GATEWAY);
    const fromHidden = await row(GATEWAY);
    await copy(fromHidden, hidden);
    const gone = { source: 'manual', secretName: 'ANTHROPIC_BASE_URL' };
    await wrote(hidden, gone, '2026-11-22', 'cli_provider.secret.delete');
    expect([await held(stale), await held(taken), await held(fromHidden)]).toEqual([
      false,
      false,
      false,
    ]);
    expect(await status(stale)).toBe('auth_expired');
  });

  it('is sent from a row whose endpoint has not changed since its token was written', async () => {
    const source = await row(GATEWAY);
    // Moved first, then given its token.
    await moved(source, 'ANTHROPIC_BASE_URL', '2026-11-17');
    await typed(source, '2026-11-18');
    const sibling = await row(GATEWAY);
    await copy(sibling, source);
    // A change that names no endpoint.
    await moved(source, 'DEBUG', '2026-11-22');
    expect(await held(sibling)).toBe(true);
  });

  /** The environment a run and a shell of the row are given. */
  async function environments(id: string) {
    const provider = (await db.query.cliProviders.findFirst({
      where: eq(schema.cliProviders.id, id),
    })) as CliProviderRecord;
    const secrets = await resolveProviderSecrets(db, id);
    const adapter = new ClaudeCodeAdapter();
    return [
      { ...adapter.buildCliInvocation(provider, 'prompt', {}).env, ...secrets },
      adapter.buildShellEnv(provider, secrets),
    ];
  }

  // A row an older release saved also holds its login in plain env, until the secret move.
  it('is kept from a run and a shell in plain env too, on a row that may not send it', async () => {
    const vendor = await row();
    const copied = await row({ ...GATEWAY, [TOKEN]: randomBytes(16).toString('hex') });
    await copy(copied, vendor);
    expect((await environments(copied)).map((env) => TOKEN in env)).toEqual([false, false]);
  });

  it('is given to a run and a shell from plain env by a row that may send it', async () => {
    const plain = randomBytes(16).toString('hex');
    const own = await row({ ...GATEWAY, [TOKEN]: plain });
    await db.delete(schema.cliProviderSecrets).where(eq(schema.cliProviderSecrets.providerId, own));
    expect((await environments(own)).map((env) => env[TOKEN] === plain)).toEqual([true, true]);
  });

  it('is sent when the row, or one connecting where it does, had it entered', async () => {
    const vendor = await row();
    await copy(vendor, await row(GATEWAY));
    const gateway = await row(GATEWAY);
    const sibling = await row(GATEWAY);
    await copy(sibling, gateway);
    const retyped = await row(GATEWAY);
    await copy(retyped, vendor);
    await typed(retyped, '2026-11-21');
    const unrecorded = await row(GATEWAY);
    for (const id of [vendor, sibling, retyped, unrecorded]) {
      expect([await held(id), await status(id)]).toEqual([true, 'ok']);
    }
  });
});

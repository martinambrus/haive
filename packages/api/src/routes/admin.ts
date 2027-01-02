import { displayGlobalKbAuditMetadata } from '@haive/shared/ollama-url';
import { randomBytes } from 'node:crypto';
import { z } from 'zod';
import { Hono } from 'hono';
import { and, desc, eq, gte, isNotNull, isNull, lte, notInArray, sql, type SQL } from 'drizzle-orm';
import { isLockNotAvailable, schema } from '@haive/database';
import {
  museCodeAcceptanceUserIdsSchema,
  ALLOWANCE_WATCH_MODES,
  CONFIG_CONCURRENCY_CHANNEL,
  CONFIG_KEYS,
  PRIVATE_ENDPOINT_ALLOWLIST_LOCK_NAME,
  CONFIG_RUNTIME_LIMITS_CHANNEL,
  DEFAULT_CHROME_MCP_TOOL_TIMEOUT_MS,
  DEFAULT_CLI_PROMPT_RETENTION_DAYS,
  DEFAULT_CLI_STREAM_LOG_RETENTION_DAYS,
  DEFAULT_CLI_TIMEOUT_BASE_MINUTES,
  DEFAULT_CLI_TIMEOUT_LADDER,
  DEFAULT_TASK_ATTACHMENT_MAX_BYTES,
  DISPLAY_CURRENCIES,
  GATE_SIGNAL_MODES,
  GATE_SIGNAL_NAMES,
  GATE_SIGNALS,
  readGateSignalMode,
  type GateSignal,
  type GateSignalMode,
  REGISTRATION_MODES,
  RUNTIME_ACCESS_JOB_NAMES,
  SECRET_KEYS,
  MAIL_DEFAULTS,
  mailDestinations,
  mailSettingsSchema,
  SPEC_VIEW_MODES,
  TERSENESS_LEVELS,
  computeEmailBlindIndex,
  configService,
  tryDecryptEmail,
  encryptEmail,
  emailSchema,
  deriveAgentConcurrency,
  deriveAgentSafetyMb,
  deriveRuntimeCaps,
  isDisplayCurrency,
  logger,
  parseAllowanceWatchMode,
  parseRegistrationMode,
  parseTimeoutLadder,
  readHostAvailableMb,
  readHostResources,
  secretsService,
  sendsSecretElsewhere,
  type MailSettings,
} from '@haive/shared';
import { validateAllowlist } from '@haive/shared/egress';
import { resolveHouseRulesEnabled } from '@haive/shared/global-kb';
import { resolveCustomToolsEnabled } from '@haive/shared/modularity-server';
import { holderIdleThresholdMinutes } from '@haive/shared/task-claims';
import { getDb } from '../db.js';
import { getRedis } from '../redis.js';
import { getRuntimeAccessQueue } from '../queues.js';
import { addBestEffort } from '../lib/queue-bounded.js';
import { hashPassword } from '../auth/password.js';
import { requireAuth, requireAdmin } from '../middleware/auth.js';
import { HttpError, type AppEnv } from '../context.js';
import { insertAuditEvent, logAuditEvent, type AuditEvent } from '../lib/audit.js';
import { isUuid } from '../lib/uuid.js';
import { ollamaModelAllowlistSchema } from '../lib/ollama-pull-policy.js';
import { closeUserSockets } from '../lib/user-sockets.js';
import { generateInviteToken, hashInviteToken } from '../lib/invites.js';
import { MAIL_FIELDS, readStoredMailSettings, sendMail, withMailSettings } from '../lib/mailer.js';
import { relinkUser } from '../lib/admin-relink.js';
import { webOrigin } from '../lib/request-origin.js';
import { assertExecutionContractUsable } from '../lib/execution-contract-admission.js';
import { appendPauseEvent } from './tasks/_helpers.js';

const log = logger.child({ module: 'admin' });

export const adminRoutes = new Hono<AppEnv>();

adminRoutes.use('*', requireAuth);
adminRoutes.use('*', requireAdmin);

const userActionSchema = z.object({
  action: z.enum(['deactivate', 'activate', 'reset_password', 'set_role']),
  role: z.enum(['admin', 'user']).optional(),
});

const PASSWORD_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789!@#$%^&*';

export function generateTemporaryPassword(length = 24): string {
  if (length < 12) {
    throw new Error('temporary password length must be >= 12');
  }
  // Rejection sampling. The alphabet is 65 chars, which does not divide 256, so
  // a bare `byte % 65` would hand the first 61 characters a 4/256 chance and the
  // last 4 only 3/256. Discarding bytes at or above the largest multiple of the
  // alphabet length keeps every character equally likely.
  const limit = Math.floor(256 / PASSWORD_ALPHABET.length) * PASSWORD_ALPHABET.length;
  let out = '';
  while (out.length < length) {
    for (const byte of randomBytes(length)) {
      if (byte >= limit) continue;
      out += PASSWORD_ALPHABET[byte % PASSWORD_ALPHABET.length];
      if (out.length === length) break;
    }
  }
  return out;
}

adminRoutes.get('/users', async (c) => {
  const db = getDb();
  const fieldKey = await configService.getEncryptionKey();
  const rows = await db
    .select({
      id: schema.users.id,
      emailEncrypted: schema.users.emailEncrypted,
      name: schema.users.name,
      gitName: schema.users.gitName,
      gitEmail: schema.users.gitEmail,
      role: schema.users.role,
      status: schema.users.status,
      tokenVersion: schema.users.tokenVersion,
      createdAt: schema.users.createdAt,
      updatedAt: schema.users.updatedAt,
    })
    .from(schema.users)
    .orderBy(desc(schema.users.createdAt));

  const users = rows.map((row) => {
    const email = tryDecryptEmail(row.emailEncrypted, fieldKey);
    if (email === null) log.warn({ userId: row.id }, 'Unreadable user email in admin list');
    return {
      id: row.id,
      email,
      emailReadable: email !== null,
      name: row.name,
      gitName: row.gitName,
      gitEmail: row.gitEmail,
      role: row.role,
      status: row.status,
      tokenVersion: row.tokenVersion,
      createdAt: row.createdAt.toISOString(),
      updatedAt: row.updatedAt.toISOString(),
    };
  });

  return c.json({ users });
});

/** An account an administrator makes for someone, rather than one that person registers.
 *
 *  The password is MINTED here and shown once, never chosen by the admin: a password someone
 *  else picked is one they can guess about, and the same generator already backs
 *  `reset_password`. It lands with `must_change_password` set, so the shared secret this
 *  hands over stops working as soon as its holder signs in and replaces it.
 *
 *  The duplicate check mirrors `POST /auth/register`, down to the 409, because the two routes
 *  create the same row and an admin should not learn a different answer than a registrant. */
const createUserSchema = z.object({
  email: z.string().email().max(255),
  role: z.enum(['admin', 'user']).default('user'),
});

adminRoutes.post('/users', async (c) => {
  c.header('Cache-Control', 'no-store');
  const body = createUserSchema.parse(await c.req.json());
  const db = getDb();
  const fieldKey = await configService.getEncryptionKey();
  const pepper = await secretsService.getEmailBlindIndexPepper();
  const blindIndex = computeEmailBlindIndex(body.email, pepper);

  const existing = await db.query.users.findFirst({
    where: eq(schema.users.emailBlindIndex, blindIndex),
    columns: { id: true },
  });
  if (existing) throw new HttpError(409, 'Email already registered');

  const temporaryPassword = generateTemporaryPassword();
  const passwordHash = await hashPassword(temporaryPassword);
  const { inserted, audit } = await db.transaction(async (tx) => {
    const rows = await tx
      .insert(schema.users)
      .values({
        emailEncrypted: encryptEmail(body.email, fieldKey),
        emailBlindIndex: blindIndex,
        passwordHash,
        role: body.role,
        mustChangePassword: true,
      })
      .returning({
        id: schema.users.id,
        role: schema.users.role,
        status: schema.users.status,
        tokenVersion: schema.users.tokenVersion,
        createdAt: schema.users.createdAt,
        updatedAt: schema.users.updatedAt,
      });
    const ev: AuditEvent = {
      actorUserId: c.get('userId'),
      action: 'user.create',
      targetType: 'user',
      targetId: rows[0]!.id,
      // No email: this table is not encrypted, and the row it points at already holds the address.
      metadata: { role: body.role },
    };
    await insertAuditEvent(tx, ev);
    return { inserted: rows, audit: ev };
  });
  logAuditEvent(audit);
  log.info({ userId: inserted[0]!.id, role: body.role }, 'user created by administrator');

  return c.json(
    {
      user: {
        id: inserted[0]!.id,
        email: body.email,
        role: inserted[0]!.role,
        status: inserted[0]!.status,
        tokenVersion: inserted[0]!.tokenVersion,
        createdAt: inserted[0]!.createdAt.toISOString(),
        updatedAt: inserted[0]!.updatedAt.toISOString(),
      },
      temporaryPassword,
    },
    201,
  );
});

// Audit log viewer: paginated + filterable read over the append-only
// audit_events trail. Actor email is joined from users (LEFT JOIN — null for a
// since-deleted user; the audit row itself has no FK and survives).
adminRoutes.get('/audit', async (c) => {
  const db = getDb();
  const q = c.req.query();

  const action = q.action || undefined;
  const targetType = q.targetType || undefined;
  const actorUserId = q.actorUserId || undefined;
  if (actorUserId && !isUuid(actorUserId)) throw new HttpError(400, 'actorUserId must be a UUID');
  const fromDate = q.from ? new Date(q.from) : undefined;
  const toDate = q.to ? new Date(q.to) : undefined;
  const limit = Math.min(200, Math.max(1, Number.parseInt(q.limit ?? '50', 10) || 50));
  const offset = Math.max(0, Number.parseInt(q.offset ?? '0', 10) || 0);

  const conditions: SQL[] = [];
  if (action) conditions.push(eq(schema.auditEvents.action, action));
  if (targetType) conditions.push(eq(schema.auditEvents.targetType, targetType));
  if (actorUserId) conditions.push(eq(schema.auditEvents.actorUserId, actorUserId));
  if (fromDate && !Number.isNaN(fromDate.getTime()))
    conditions.push(gte(schema.auditEvents.createdAt, fromDate));
  if (toDate && !Number.isNaN(toDate.getTime()))
    conditions.push(lte(schema.auditEvents.createdAt, toDate));
  const where = conditions.length ? and(...conditions) : undefined;

  const rows = await db
    .select({
      id: schema.auditEvents.id,
      actorUserId: schema.auditEvents.actorUserId,
      actorEmailEncrypted: schema.users.emailEncrypted,
      action: schema.auditEvents.action,
      targetType: schema.auditEvents.targetType,
      targetId: schema.auditEvents.targetId,
      metadata: schema.auditEvents.metadata,
      createdAt: schema.auditEvents.createdAt,
    })
    .from(schema.auditEvents)
    .leftJoin(schema.users, eq(schema.users.id, schema.auditEvents.actorUserId))
    .where(where)
    .orderBy(desc(schema.auditEvents.createdAt))
    .limit(limit)
    .offset(offset);

  const countRows = await db
    .select({ count: sql<number>`count(*)::int` })
    .from(schema.auditEvents)
    .where(where);
  const total = countRows[0]?.count ?? 0;

  const fieldKey = await configService.getEncryptionKey();
  const events = rows.map((r) => {
    const actorEmail =
      r.actorEmailEncrypted === null ? null : tryDecryptEmail(r.actorEmailEncrypted, fieldKey);
    if (r.actorEmailEncrypted !== null && actorEmail === null) {
      log.warn({ userId: r.actorUserId }, 'Unreadable user email in audit list');
    }
    return {
      id: r.id,
      actorUserId: r.actorUserId,
      actorEmail,
      actorEmailReadable: r.actorEmailEncrypted === null ? null : actorEmail !== null,
      action: r.action,
      targetType: r.targetType,
      targetId: r.targetId,
      metadata: displayGlobalKbAuditMetadata(r.action, r.metadata),
      createdAt: r.createdAt.toISOString(),
    };
  });

  // Distinct values for the filter dropdowns (data-driven, so new action types
  // appear without a code change). Cheap — both columns are indexed.
  const [actionFacets, typeFacets] = await Promise.all([
    db
      .selectDistinct({ action: schema.auditEvents.action })
      .from(schema.auditEvents)
      .orderBy(schema.auditEvents.action),
    db
      .selectDistinct({ targetType: schema.auditEvents.targetType })
      .from(schema.auditEvents)
      .orderBy(schema.auditEvents.targetType),
  ]);

  return c.json({
    events,
    total,
    facets: {
      actions: actionFacets.map((r) => r.action),
      targetTypes: typeFacets.map((r) => r.targetType),
    },
  });
});

const relinkSchema = z.object({ email: z.string().trim().toLowerCase().pipe(emailSchema) });

// Dedicated action: its required email payload and delivery result differ from the legacy actions.
adminRoutes.post('/users/:id/relink', async (c) => {
  c.header('Cache-Control', 'no-store');
  const { email } = relinkSchema.parse(await c.req.json());
  const fieldKey = await configService.getEncryptionKey();
  const pepper = await secretsService.getEmailBlindIndexPepper();
  // Resolve the configured destination before changing the account, never from request headers.
  const link = new URL('/reset-password', webOrigin());
  const result = await relinkUser(
    getDb(),
    c.req.param('id'),
    c.get('userId'),
    email,
    fieldKey,
    pepper,
  );
  closeUserSockets(result.userId);
  link.searchParams.set('token', result.token);
  try {
    const delivery = await sendMail({
      to: email,
      subject: 'Reset your Haive password',
      text: `An administrator has relinked your Haive account. Choose a new password:\n\n${link.href}\n\nThis link expires in 30 minutes.`,
    });
    if (delivery.ok) return c.json({ ok: true, delivery: 'mailed' });
    if (delivery.code === 'mail_disabled')
      return c.json({ ok: true, delivery: 'manual', link: link.href });
  } catch {
    // Includes ConfigUnavailableError; SMTP errors may contain the address or reset token.
    log.warn({ code: 'relink_mail_failed' }, 'Relink mail was not delivered');
  }
  return c.json({ ok: true, delivery: 'failed', link: link.href });
});

adminRoutes.post('/users/:id/action', async (c) => {
  const targetUserId = c.req.param('id');
  const callerUserId = c.get('userId');
  const body = userActionSchema.parse(await c.req.json());
  const db = getDb();

  const target = await db.query.users.findFirst({
    where: eq(schema.users.id, targetUserId),
    columns: {
      id: true,
      role: true,
      status: true,
      tokenVersion: true,
    },
  });
  if (!target) throw new HttpError(404, 'User not found');

  const now = new Date();

  if (body.action === 'deactivate') {
    if (target.id === callerUserId) {
      throw new HttpError(400, 'Cannot deactivate the calling admin');
    }
    const audit: AuditEvent = {
      actorUserId: callerUserId,
      action: 'user.deactivate',
      targetType: 'user',
      targetId: targetUserId,
    };
    await db.transaction(async (tx) => {
      await tx
        .update(schema.users)
        .set({
          status: 'deactivated',
          tokenVersion: sql`${schema.users.tokenVersion} + 1`,
          updatedAt: now,
        })
        .where(eq(schema.users.id, targetUserId));
      await insertAuditEvent(tx, audit);
    });
    closeUserSockets(target.id);
    logAuditEvent(audit);
    return c.json({ ok: true, action: 'deactivate' });
  }

  if (body.action === 'activate') {
    const audit: AuditEvent = {
      actorUserId: callerUserId,
      action: 'user.activate',
      targetType: 'user',
      targetId: targetUserId,
    };
    await db.transaction(async (tx) => {
      await tx
        .update(schema.users)
        .set({ status: 'active', updatedAt: now })
        .where(eq(schema.users.id, targetUserId));
      await insertAuditEvent(tx, audit);
    });
    logAuditEvent(audit);
    return c.json({ ok: true, action: 'activate' });
  }

  if (body.action === 'reset_password') {
    const temporaryPassword = generateTemporaryPassword();
    const passwordHash = await hashPassword(temporaryPassword);
    const audit: AuditEvent = {
      actorUserId: callerUserId,
      action: 'user.reset_password',
      targetType: 'user',
      targetId: targetUserId,
    };
    await db.transaction(async (tx) => {
      await tx
        .update(schema.users)
        .set({
          passwordHash,
          tokenVersion: sql`${schema.users.tokenVersion} + 1`,
          // The admin has seen this password and has to pass it on out of band, so it is a shared
          // secret from the moment it exists. Bumping tokenVersion only ends the old SESSION; this
          // is what ends the password.
          mustChangePassword: true,
          updatedAt: now,
        })
        .where(eq(schema.users.id, targetUserId));
      await insertAuditEvent(tx, audit);
    });
    closeUserSockets(target.id);
    logAuditEvent(audit);
    c.header('Cache-Control', 'no-store');
    return c.json({ ok: true, action: 'reset_password', temporaryPassword });
  }

  if (body.action === 'set_role') {
    if (!body.role) throw new HttpError(400, 'role required for set_role');
    if (target.id === callerUserId && body.role !== 'admin') {
      throw new HttpError(400, 'Cannot demote the calling admin');
    }
    const audit: AuditEvent = {
      actorUserId: callerUserId,
      action: 'user.set_role',
      targetType: 'user',
      targetId: targetUserId,
      metadata: { role: body.role },
    };
    await db.transaction(async (tx) => {
      await tx
        .update(schema.users)
        .set({ role: body.role, updatedAt: now })
        .where(eq(schema.users.id, targetUserId));
      await insertAuditEvent(tx, audit);
    });
    logAuditEvent(audit);
    return c.json({ ok: true, action: 'set_role', role: body.role });
  }

  throw new HttpError(400, 'Unknown admin action');
});

adminRoutes.get('/health', async (c) => {
  // The Redis client's own command deadline bounds this probe.
  const redisStatus = (async () => {
    try {
      await getRedis().ping();
      return 'up' as const;
    } catch {
      return 'down' as const;
    }
  })();
  const db = getDb();
  const now = new Date();
  const twentyFourHoursAgo = new Date(now.getTime() - 24 * 60 * 60 * 1000);

  const [userCounts] = await db
    .select({
      total: sql<number>`count(*)::int`,
      active: sql<number>`count(*) filter (where status = 'active')::int`,
      deactivated: sql<number>`count(*) filter (where status = 'deactivated')::int`,
      admins: sql<number>`count(*) filter (where role = 'admin')::int`,
    })
    .from(schema.users);

  const taskRows = await db
    .select({
      status: schema.tasks.status,
      count: sql<number>`count(*)::int`,
    })
    .from(schema.tasks)
    .groupBy(schema.tasks.status);

  const containerRows = await db
    .select({
      status: schema.containers.status,
      count: sql<number>`count(*)::int`,
    })
    .from(schema.containers)
    .groupBy(schema.containers.status);

  const recentErrors = await db
    .select({
      id: schema.tasks.id,
      title: schema.tasks.title,
      status: schema.tasks.status,
      updatedAt: schema.tasks.updatedAt,
    })
    .from(schema.tasks)
    .where(and(eq(schema.tasks.status, 'failed'), gte(schema.tasks.updatedAt, twentyFourHoursAgo)))
    .orderBy(desc(schema.tasks.updatedAt))
    .limit(25);

  return c.json({
    users: userCounts ?? { total: 0, active: 0, deactivated: 0, admins: 0 },
    tasks: Object.fromEntries(taskRows.map((r) => [r.status, r.count])),
    containers: Object.fromEntries(containerRows.map((r) => [r.status, r.count])),
    recentFailures: recentErrors.map((r) => ({
      id: r.id,
      title: r.title,
      status: r.status,
      updatedAt: r.updatedAt.toISOString(),
    })),
    timestamp: now.toISOString(),
    redis: await redisStatus,
  });
});

type ConfigValue = boolean | number | string;
type ConfigField = readonly [key: string, value: ConfigValue | undefined, fallback: ConfigValue];

function parseStored(raw: string | null, fallback: ConfigValue): ConfigValue {
  if (raw === null) return fallback;
  if (typeof fallback === 'boolean') return raw === 'true' || raw === '1';
  if (typeof fallback === 'number') {
    const parsed = Number.parseInt(raw, 10);
    return Number.isNaN(parsed) ? fallback : parsed;
  }
  return raw;
}

// A wait this long is a stuck holder, and every waiter holds a pooled connection meanwhile.
const CONFIG_LOCK_TIMEOUT_MS = 30_000;

function lockBusyError(err: unknown): never {
  if (isLockNotAvailable(err)) {
    throw new HttpError(503, 'Another save of this setting is in progress; try again');
  }
  throw err;
}

/** Saves configuration with its audit row and returns the previous values read under its lock.
 * Returned values are raw (including private fields) and for in-process use only.
 * Private fields record only presence in the audit, and an optional secret is encrypted
 * in the same transaction as the audit, never included in metadata. */
async function saveConfig(
  userId: string,
  route: string,
  fields: Record<string, ConfigField>,
  options?: {
    privateFields?: readonly string[];
    /** A null value removes the stored secret. */
    secret?: { key: string; value: string | null; description: string };
  },
): Promise<Record<string, ConfigValue>> {
  const entries = Object.entries(fields);
  const lockName =
    route === 'private-endpoint-allowlist'
      ? PRIVATE_ENDPOINT_ALLOWLIST_LOCK_NAME
      : `admin-config:${route}`;
  // One save of a switch at a time, so each row's `from` is what the save before it left.
  const outcome = await getDb()
    .transaction(async (tx) => {
      await tx.execute(sql.raw(`SET LOCAL lock_timeout = '${CONFIG_LOCK_TIMEOUT_MS}ms'`));
      await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${lockName}, 0))`);
      const stored = await Promise.all(entries.map(([, [key]]) => configService.getFresh(key)));
      const changes = entries.map(([name, [, value, fallback]], i) => {
        const from = parseStored(stored[i] ?? null, fallback);
        return { name, from, to: value ?? from };
      });
      const event = (rows: typeof changes, extra?: { partial: true }): AuditEvent => {
        const publicValue = (row: (typeof rows)[number], which: 'from' | 'to') =>
          options?.privateFields?.includes(row.name) ? Boolean(row[which]) : row[which];
        const side = (which: 'from' | 'to') =>
          entries.length === 1
            ? publicValue(rows[0]!, which)
            : Object.fromEntries(rows.map((row) => [row.name, publicValue(row, which)]));
        return {
          actorUserId: userId,
          action: `config.${route.replaceAll('-', '_')}`,
          targetType: 'system',
          metadata: {
            from: side('from'),
            to: side('to'),
            ...(options ? { passwordChanged: Boolean(options.secret) && !extra } : {}),
            ...extra,
          },
        };
      };
      const full = event(changes);
      const written: typeof changes = [];
      try {
        // The row goes first: the change lives in Redis, which no rollback reaches.
        await tx.transaction(async (savepoint) => {
          // A write that fails after the first takes the full row back with the savepoint.
          await insertAuditEvent(savepoint, full);
          if (options?.secret) {
            const { key, value, description } = options.secret;
            if (value === null) await secretsService.delete(key, savepoint);
            else await secretsService.set(key, value, description, savepoint);
          }
          // One key after another in the order given: six handlers wrote theirs in sequence before this.
          for (const [i, [, [key, value]]] of entries.entries()) {
            if (value === undefined) continue;
            await configService.set(key, String(value));
            written.push(changes[i]!);
          }
        });
      } catch (error) {
        if (written.length === 0) throw error;
        const partial = event(written, { partial: true });
        await insertAuditEvent(tx, partial);
        // Returned, not rethrown: a throw would roll the partial row back with the transaction.
        return { event: partial, error };
      }
      return {
        event: full,
        from: Object.fromEntries(changes.map(({ name, from }) => [name, from])),
      };
    })
    .catch(lockBusyError);
  logAuditEvent(outcome.event);
  if ('error' in outcome) throw outcome.error;
  return outcome.from;
}

const mailUpdateSchema = mailSettingsSchema.and(
  z.object({
    password: z.string().max(4096).optional(),
    clearPassword: z.boolean().optional(),
  }),
);

/** The stored SMTP password was entered for one server. A save that moves it needs the password
 *  typed again or cleared, and the old one goes first, committed with its own audit row, so nothing
 *  that fails later can leave it beside the new server. Runs inside `withMailSettings`. */
async function releaseMovedMailPassword(userId: string, next: MailSettings, replaced: boolean) {
  const before = await readStoredMailSettings();
  if (!sendsSecretElsewhere(mailDestinations(before), mailDestinations(next))) return;
  const db = getDb();
  const [held] = await db
    .select({ key: schema.systemSecrets.key })
    .from(schema.systemSecrets)
    .where(eq(schema.systemSecrets.key, SECRET_KEYS.MAIL_SMTP_PASSWORD));
  if (!held) return;
  if (!replaced) {
    throw new HttpError(
      400,
      'The mail server changes, so the stored password is not sent there: ' +
        'enter it again or clear it',
      'mail_password_origin',
    );
  }
  const event: AuditEvent = {
    actorUserId: userId,
    action: 'config.mail',
    targetType: 'system',
    metadata: { passwordRemoved: true },
  };
  await db.transaction(async (tx) => {
    await secretsService.delete(SECRET_KEYS.MAIL_SMTP_PASSWORD, tx);
    await insertAuditEvent(tx, event);
  });
  logAuditEvent(event);
}

async function mailPasswordState() {
  const { state } = await secretsService.getOptional(SECRET_KEYS.MAIL_SMTP_PASSWORD);
  return { passwordSet: state === 'stored', passwordUnreadable: state === 'unreadable' };
}

adminRoutes.get('/mail', async (c) => {
  const settings = await readStoredMailSettings();
  return c.json({ ...settings, ...(await mailPasswordState()) });
});

adminRoutes.put('/mail', async (c) => {
  const { password, clearPassword, ...settings } = mailUpdateSchema.parse(await c.req.json());
  const fields = Object.fromEntries(
    Object.entries(MAIL_FIELDS).map(([name, key]) => [
      name,
      [key, settings[name as keyof typeof settings], MAIL_DEFAULTS[name as keyof typeof settings]],
    ]),
  ) as Record<string, ConfigField>;
  const typed = password?.trim() ? password : null;
  const cleared = typed === null && clearPassword === true;
  await withMailSettings(async () => {
    await releaseMovedMailPassword(c.get('userId'), settings, typed !== null || cleared);
    await saveConfig(c.get('userId'), 'mail', fields, {
      privateFields: ['user'],
      ...(typed !== null || cleared
        ? {
            secret: {
              key: SECRET_KEYS.MAIL_SMTP_PASSWORD,
              value: typed,
              description: 'SMTP mail password',
            },
          }
        : {}),
    });
  });
  return c.json({ ...settings, ...(await mailPasswordState()) });
});

adminRoutes.post('/mail/test', async (c) => {
  const { to } = z.object({ to: z.email() }).parse(await c.req.json());
  const event: AuditEvent = {
    actorUserId: c.get('userId'),
    action: 'mail.test',
    targetType: 'system',
  };
  // Commit the required attempt audit before SMTP; never hold a DB connection during delivery.
  await getDb().transaction((tx) => insertAuditEvent(tx, event));
  logAuditEvent(event);
  return c.json(
    await sendMail({
      to,
      subject: 'Haive test mail',
      text: 'Your Haive mail settings are working.',
    }),
  );
});

const concurrencySchema = z.object({
  // 0 = auto (sized from the host budget the runtime pool leaves free); a positive value pins
  // it, with no upper limit — set per host.
  maxParallelAgents: z.number().int().min(0),
});

adminRoutes.get('/config/concurrency', async (c) => {
  const maxParallelAgents = await configService.getNumber(CONFIG_KEYS.MAX_PARALLEL_AGENTS, 0);
  return c.json({ maxParallelAgents });
});

adminRoutes.put('/config/concurrency', async (c) => {
  const { maxParallelAgents } = concurrencySchema.parse(await c.req.json());
  await saveConfig(c.get('userId'), 'concurrency', {
    maxParallelAgents: [CONFIG_KEYS.MAX_PARALLEL_AGENTS, maxParallelAgents, 0],
  });
  // Live-retune the worker's cli-exec queue concurrency without a restart.
  await configService.publish(CONFIG_CONCURRENCY_CHANNEL, String(maxParallelAgents));
  log.info({ maxParallelAgents }, 'max parallel agents updated');
  return c.json({ maxParallelAgents });
});

const runtimeLimitsSchema = z.object({
  enabled: z.boolean(),
  // 0 = auto-derive from host RAM/CPU; a positive value overrides (deriveRuntimeCaps
  // re-clamps to a safe floor regardless).
  memoryMb: z.number().int().min(0),
  cpus: z.number().int().min(0),
  maxConcurrent: z.number().int().min(0),
  idleReapMinutes: z.number().int().min(0),
  // Planning weights, NOT container caps: what the admission gate assumes each consumer
  // occupies out of the host budget. Lowering them is what buys concurrency.
  ddevWeightMb: z.number().int().min(0),
  appWeightMb: z.number().int().min(0),
  agentWeightMb: z.number().int().min(0),
  browserWeightMb: z.number().int().min(0),
  agentFloor: z.number().int().min(0),
  // Whether the agent pool is sized from the host's MEASURED free memory rather than from the
  // planned budget minus the runtime weights, which is a difference of two peak-calibrated
  // estimates and is wrong in both directions at once. Off = the planned-only sizing.
  agentPoolMeasuredEnabled: z.boolean(),
  // MB held back from that measurement. 0 = auto (a fifth of the host, clamped to 2048..4096).
  agentPoolSafetyMb: z.number().int().min(0),
  // Whether a task holding no live runtime runner yields its CLI slot to one that does.
  agentReserveEnabled: z.boolean(),
  // Cap on that yield. 0 = strict (no escape); anything else releases a held invocation after
  // this many minutes so a busy runtime fleet slows runner-less work rather than stopping it.
  agentReserveMaxHoldMinutes: z.number().int().min(0),
  // Whether an up-voted task may kill a lower-voted task's RUNNING agent to take its slot. The
  // only lever that reorders work already in flight — vote scoring alone just orders the queue.
  agentPreemptionEnabled: z.boolean(),
  // How long a run is safe from that. Guards against killing a just-restarted victim before it
  // achieves anything; 0 preempts as soon as a higher-voted task queues work.
  agentPreemptionMinRunMinutes: z.number().int().min(0),
  // Whether a higher-voted task waiting for an ENVIRONMENT may reclaim a lower-voted task's live
  // (but settled) runner. Without it, holding a runner is a prerequisite for a vote to count.
  runtimePreemptionEnabled: z.boolean(),
  // How long that waiter parks before the reclaimer forces a settled window by evicting the
  // holder's agent. 0 = never force it.
  runtimePreemptionMaxWaitMinutes: z.number().int().min(0),
});

/** Capacity the current settings actually produce, so the admin card can state it instead of
 *  making the operator divide budget by weight in their head. Derived from the API host's own
 *  RAM/CPU — the api and worker containers run on the same machine with no memory limits, so
 *  they read the same figures the gate will. */
function deriveCapacityPreview(overrides: {
  memoryMb: number;
  cpus: number;
  maxConcurrent: number;
  ddevWeightMb: number;
  appWeightMb: number;
  agentWeightMb: number;
  browserWeightMb: number;
  agentFloor: number;
  agentPoolMeasuredEnabled?: boolean;
  agentPoolSafetyMb?: number;
}): {
  budgetMb: number;
  ddevWeightMb: number;
  appWeightMb: number;
  agentWeightMb: number;
  browserWeightMb: number;
  concurrentDdev: number;
  concurrentDdevWithBrowser: number;
  concurrentApp: number;
  agentsIdle: number;
  /** Agent safety reserve in effect (auto-derived when the override is 0). */
  agentSafetyMb: number;
  /** What the MEASURED path targets on this host right now, ignoring the per-evaluation ramp;
   *  null when it is switched off or the host's free memory cannot be read. Stated separately
   *  from `agentsIdle` because the two answer different questions: what the plan allows on an
   *  idle machine, and what the machine itself says it can hold at this moment. */
  agentsMeasured: number | null;
} {
  const host = readHostResources();
  const caps = deriveRuntimeCaps({
    totalMemMb: host.totalMemMb,
    cpuCount: host.cpuCount,
    overrides,
  });
  const fits = (weightMb: number): number => Math.floor(caps.runtimeBudgetMb / weightMb);
  const agentSafetyMb = deriveAgentSafetyMb(host.totalMemMb, overrides.agentPoolSafetyMb);
  const availableMb = overrides.agentPoolMeasuredEnabled === false ? null : readHostAvailableMb();
  return {
    budgetMb: caps.runtimeBudgetMb,
    ddevWeightMb: caps.ddevWeightMb,
    appWeightMb: caps.appWeightMb,
    agentWeightMb: caps.agentWeightMb,
    browserWeightMb: caps.browserWeightMb,
    concurrentDdev: fits(caps.ddevWeightMb),
    concurrentDdevWithBrowser: fits(caps.ddevWeightMb + caps.browserWeightMb),
    concurrentApp: fits(caps.appWeightMb),
    agentSafetyMb,
    agentsMeasured:
      availableMb === null
        ? null
        : deriveAgentConcurrency({
            caps,
            liveRuntimeWeightMb: 0,
            cpuCount: host.cpuCount,
            // rampStep at the core ceiling so the preview states the TARGET rather than one
            // step toward it — the ramp is a property of successive evaluations, not of the
            // capacity this host has.
            measured: {
              availableMb,
              pendingRuntimeMb: 0,
              liveAgents: 0,
              safetyMb: agentSafetyMb,
              rampStep: host.cpuCount,
            },
          }),
    agentsIdle: deriveAgentConcurrency({
      caps,
      liveRuntimeWeightMb: 0,
      cpuCount: host.cpuCount,
    }),
  };
}

// Machine-aware runtime resource governor: master kill-switch, per-runner memory/CPU caps
// (ceilings), the planning weights the byte budget is spent in, an optional hard count cap,
// the leaked-runner reap grace, and the runtime-holder agent reserve (whether a task holding no
// live runner yields its CLI slot to one that does, and for how long). Any number at 0
// auto-derives from host size. Caps are read at each runner START (~30s config cache); weights,
// master switch and reserve are also published so the worker's admission gate, agent-pool sizing
// and pickup gate retune live.
adminRoutes.get('/config/runtime-limits', async (c) => {
  const [
    enabled,
    memoryMb,
    cpus,
    maxConcurrent,
    idleReapMinutes,
    ddevWeightMb,
    appWeightMb,
    agentWeightMb,
    browserWeightMb,
    agentFloor,
    agentPoolMeasuredEnabled,
    agentPoolSafetyMb,
    agentReserveEnabled,
    agentReserveMaxHoldMinutes,
    agentPreemptionEnabled,
    agentPreemptionMinRunMinutes,
    runtimePreemptionEnabled,
    runtimePreemptionMaxWaitMinutes,
  ] = await Promise.all([
    configService.getBoolean(CONFIG_KEYS.RESOURCE_LIMITS_ENABLED, true),
    configService.getNumber(CONFIG_KEYS.RUNTIME_MEMORY_MB, 0),
    configService.getNumber(CONFIG_KEYS.RUNTIME_CPUS, 0),
    configService.getNumber(CONFIG_KEYS.MAX_CONCURRENT_RUNTIMES, 0),
    configService.getNumber(CONFIG_KEYS.RUNTIME_IDLE_REAP_MINUTES, 180),
    configService.getNumber(CONFIG_KEYS.RUNTIME_DDEV_WEIGHT_MB, 0),
    configService.getNumber(CONFIG_KEYS.RUNTIME_APP_WEIGHT_MB, 0),
    configService.getNumber(CONFIG_KEYS.AGENT_WEIGHT_MB, 0),
    configService.getNumber(CONFIG_KEYS.RUNTIME_BROWSER_WEIGHT_MB, 0),
    configService.getNumber(CONFIG_KEYS.AGENT_FLOOR, 0),
    configService.getBoolean(CONFIG_KEYS.AGENT_POOL_MEASURED_ENABLED, true),
    configService.getNumber(CONFIG_KEYS.AGENT_POOL_SAFETY_MB, 0),
    configService.getBoolean(CONFIG_KEYS.AGENT_RESERVE_ENABLED, true),
    configService.getNumber(CONFIG_KEYS.AGENT_RESERVE_MAX_HOLD_MINUTES, 3),
    configService.getBoolean(CONFIG_KEYS.AGENT_PREEMPTION_ENABLED, true),
    configService.getNumber(CONFIG_KEYS.AGENT_PREEMPTION_MIN_RUN_MINUTES, 5),
    configService.getBoolean(CONFIG_KEYS.RUNTIME_PREEMPTION_ENABLED, true),
    configService.getNumber(CONFIG_KEYS.RUNTIME_PREEMPTION_MAX_WAIT_MINUTES, 10),
  ]);
  const settings = {
    enabled,
    memoryMb,
    cpus,
    maxConcurrent,
    idleReapMinutes,
    ddevWeightMb,
    appWeightMb,
    agentWeightMb,
    browserWeightMb,
    agentFloor,
    agentPoolMeasuredEnabled,
    agentPoolSafetyMb,
    agentReserveEnabled,
    agentReserveMaxHoldMinutes,
    agentPreemptionEnabled,
    agentPreemptionMinRunMinutes,
    runtimePreemptionEnabled,
    runtimePreemptionMaxWaitMinutes,
  };
  return c.json({ ...settings, capacity: deriveCapacityPreview(settings) });
});

adminRoutes.put('/config/runtime-limits', async (c) => {
  const body = runtimeLimitsSchema.parse(await c.req.json());
  await saveConfig(c.get('userId'), 'runtime-limits', {
    enabled: [CONFIG_KEYS.RESOURCE_LIMITS_ENABLED, body.enabled, true],
    memoryMb: [CONFIG_KEYS.RUNTIME_MEMORY_MB, body.memoryMb, 0],
    cpus: [CONFIG_KEYS.RUNTIME_CPUS, body.cpus, 0],
    maxConcurrent: [CONFIG_KEYS.MAX_CONCURRENT_RUNTIMES, body.maxConcurrent, 0],
    idleReapMinutes: [CONFIG_KEYS.RUNTIME_IDLE_REAP_MINUTES, body.idleReapMinutes, 180],
    ddevWeightMb: [CONFIG_KEYS.RUNTIME_DDEV_WEIGHT_MB, body.ddevWeightMb, 0],
    appWeightMb: [CONFIG_KEYS.RUNTIME_APP_WEIGHT_MB, body.appWeightMb, 0],
    agentWeightMb: [CONFIG_KEYS.AGENT_WEIGHT_MB, body.agentWeightMb, 0],
    browserWeightMb: [CONFIG_KEYS.RUNTIME_BROWSER_WEIGHT_MB, body.browserWeightMb, 0],
    agentFloor: [CONFIG_KEYS.AGENT_FLOOR, body.agentFloor, 0],
    agentPoolMeasuredEnabled: [
      CONFIG_KEYS.AGENT_POOL_MEASURED_ENABLED,
      body.agentPoolMeasuredEnabled,
      true,
    ],
    agentPoolSafetyMb: [CONFIG_KEYS.AGENT_POOL_SAFETY_MB, body.agentPoolSafetyMb, 0],
    agentReserveEnabled: [CONFIG_KEYS.AGENT_RESERVE_ENABLED, body.agentReserveEnabled, true],
    agentReserveMaxHoldMinutes: [
      CONFIG_KEYS.AGENT_RESERVE_MAX_HOLD_MINUTES,
      body.agentReserveMaxHoldMinutes,
      3,
    ],
    agentPreemptionEnabled: [
      CONFIG_KEYS.AGENT_PREEMPTION_ENABLED,
      body.agentPreemptionEnabled,
      true,
    ],
    agentPreemptionMinRunMinutes: [
      CONFIG_KEYS.AGENT_PREEMPTION_MIN_RUN_MINUTES,
      body.agentPreemptionMinRunMinutes,
      5,
    ],
    runtimePreemptionEnabled: [
      CONFIG_KEYS.RUNTIME_PREEMPTION_ENABLED,
      body.runtimePreemptionEnabled,
      true,
    ],
    runtimePreemptionMaxWaitMinutes: [
      CONFIG_KEYS.RUNTIME_PREEMPTION_MAX_WAIT_MINUTES,
      body.runtimePreemptionMaxWaitMinutes,
      10,
    ],
  });
  // Retune the admission gate AND the agent pool live (both subscribe to this channel); the
  // per-container caps re-read at the next runner start within the config cache.
  await configService.publish(CONFIG_RUNTIME_LIMITS_CHANNEL, String(body.maxConcurrent));
  log.info({ ...body }, 'runtime resource limits updated');
  return c.json({ ...body, capacity: deriveCapacityPreview(body) });
});

const steeringSchema = z.object({ enabled: z.boolean() });

// Global mid-run steering kill-switch. The worker reads this at each cli dispatch
// (within the ~30s config cache), so no live-retune channel is needed.
adminRoutes.get('/config/steering', async (c) => {
  const enabled = await configService.getBoolean(CONFIG_KEYS.STEERING_ENABLED, true);
  return c.json({ enabled });
});

adminRoutes.put('/config/steering', async (c) => {
  const { enabled } = steeringSchema.parse(await c.req.json());
  await saveConfig(c.get('userId'), 'steering', {
    enabled: [CONFIG_KEYS.STEERING_ENABLED, enabled, true],
  });
  log.info({ enabled }, 'global steering switch updated');
  return c.json({ enabled });
});

adminRoutes.get('/config/muse-code', async (c) => {
  return c.json({
    enabled: (await configService.getFresh(CONFIG_KEYS.MUSE_CODE_ENABLED)) === 'true',
  });
});

adminRoutes.put('/config/muse-code', async (c) => {
  const { enabled } = steeringSchema.parse(await c.req.json());
  await saveConfig(c.get('userId'), 'muse-code', {
    enabled: [CONFIG_KEYS.MUSE_CODE_ENABLED, enabled, false],
  });
  return c.json({ enabled });
});

const museCodeAcceptanceSchema = z.object({ userIds: museCodeAcceptanceUserIdsSchema });
adminRoutes.get('/config/muse-code-acceptance-user-ids', async (c) => {
  const raw = await configService.getFresh(CONFIG_KEYS.MUSE_CODE_ACCEPTANCE_USER_IDS);
  let stored: unknown;
  try {
    stored = JSON.parse(raw ?? '[]');
  } catch {
    stored = null;
  }
  const parsed = museCodeAcceptanceUserIdsSchema.safeParse(stored);
  return c.json({ userIds: parsed.success ? parsed.data : [] });
});

adminRoutes.put('/config/muse-code-acceptance-user-ids', async (c) => {
  const { userIds } = museCodeAcceptanceSchema.parse(await c.req.json());
  await saveConfig(c.get('userId'), 'muse-code-acceptance-user-ids', {
    userIds: [CONFIG_KEYS.MUSE_CODE_ACCEPTANCE_USER_IDS, JSON.stringify(userIds), '[]'],
  });
  return c.json({ userIds });
});

const codexAppServerSchema = z.object({ enabled: z.boolean() });

/** How far back, and how many, `unsupported` codex app-server verdicts the card lists. */
const CODEX_APP_SERVER_FAILURE_WINDOW_MS = 30 * 24 * 60 * 60 * 1000;
const CODEX_APP_SERVER_FAILURE_LIMIT = 20;

// A type alias, not an interface: `db.execute<T>` constrains T to `Record<string, unknown>`.
type CodexAppServerFailureRow = {
  taskId: string;
  taskTitle: string;
  ownerId: string;
  providerId: string;
  providerLabel: string | null;
  stage: string | null;
  detail: string | null;
  source: string | null;
  binaryVersion: string | null;
  providerCliVersion: string | null;
  at: string;
};

// Codex steering through its [experimental] app-server protocol. The worker reads the switch at
// each dispatch (within the ~30s config cache). The GET also lists the recent `unsupported`
// verdicts across tasks — from the per-task probe and from runs that fell back — with the codex
// version each was taken on: that list is the report Haive's own protocol support is updated from
// when a codex release changes the API.
adminRoutes.get('/config/codex-app-server', async (c) => {
  const enabled = await configService.getBoolean(CONFIG_KEYS.CODEX_APP_SERVER_ENABLED, true);
  const since = new Date(Date.now() - CODEX_APP_SERVER_FAILURE_WINDOW_MS).toISOString();
  const rows = await getDb().execute<CodexAppServerFailureRow>(sql`
    SELECT t.id AS "taskId",
           t.title AS "taskTitle",
           t.user_id AS "ownerId",
           v.key AS "providerId",
           p.label AS "providerLabel",
           v.value->>'stage' AS "stage",
           v.value->>'detail' AS "detail",
           v.value->>'source' AS "source",
           v.value->>'binaryVersion' AS "binaryVersion",
           v.value->>'providerCliVersion' AS "providerCliVersion",
           v.value->>'at' AS "at"
      FROM ${schema.tasks} t
      CROSS JOIN LATERAL jsonb_each(t.codex_app_server) v
      LEFT JOIN ${schema.cliProviders} p ON p.id::text = v.key
     WHERE t.codex_app_server IS NOT NULL
       AND v.value->>'status' = 'unsupported'
       AND v.value->>'at' >= ${since}
     ORDER BY v.value->>'at' DESC
     LIMIT ${CODEX_APP_SERVER_FAILURE_LIMIT}`);
  return c.json({
    enabled,
    // GET /tasks/:id answers only a task's owner, so the page links just the viewer's own tasks.
    viewerId: c.get('userId'),
    recentFailures: rows as unknown as CodexAppServerFailureRow[],
  });
});

adminRoutes.put('/config/codex-app-server', async (c) => {
  const { enabled } = codexAppServerSchema.parse(await c.req.json());
  await saveConfig(c.get('userId'), 'codex-app-server', {
    enabled: [CONFIG_KEYS.CODEX_APP_SERVER_ENABLED, enabled, true],
  });
  log.info({ enabled }, 'codex app-server steering switch updated');
  return c.json({ enabled });
});

const agentIsolationSchema = z.object({ enabled: z.boolean() });

// Per-call agent isolation: an invocation that neither writes files nor names an agent path is given
// empty agent directories, and the persona it needs is pasted into its prompt instead. Read ONCE per
// dispatch (within the ~30s config cache), never at exec — the decision rides the command spec, which
// is what keeps one invocation's prompt and its mounts on the same side of a flip. Off restores the
// previous behaviour for every newly dispatched invocation; one already queued keeps its decision.
adminRoutes.get('/config/agent-isolation', async (c) => {
  const enabled = await configService.getBoolean(CONFIG_KEYS.AGENT_ISOLATION_ENABLED, true);
  return c.json({ enabled });
});

adminRoutes.put('/config/agent-isolation', async (c) => {
  const { enabled } = agentIsolationSchema.parse(await c.req.json());
  await saveConfig(c.get('userId'), 'agent-isolation', {
    enabled: [CONFIG_KEYS.AGENT_ISOLATION_ENABLED, enabled, true],
  });
  log.info({ enabled }, 'agent-isolation switch updated');
  return c.json({ enabled });
});

const agentRulesInjectionSchema = z.object({ enabled: z.boolean() });

// Per-dispatch agent rules: every prompt opens with its provider's effective rules, so a run gets
// them whatever AGENTS.md its checkout holds. Read once per dispatch (within the ~30s config cache)
// and recorded on the invocation; off leaves the rules to AGENTS.md for every newly dispatched run.
adminRoutes.get('/config/agent-rules-injection', async (c) => {
  const enabled = await configService.getBoolean(CONFIG_KEYS.AGENT_RULES_INJECTION_ENABLED, true);
  return c.json({ enabled });
});

adminRoutes.put('/config/agent-rules-injection', async (c) => {
  const { enabled } = agentRulesInjectionSchema.parse(await c.req.json());
  await saveConfig(c.get('userId'), 'agent-rules-injection', {
    enabled: [CONFIG_KEYS.AGENT_RULES_INJECTION_ENABLED, enabled, true],
  });
  log.info({ enabled }, 'agent-rules-injection switch updated');
  return c.json({ enabled });
});

const houseRulesSchema = z.object({ enabled: z.boolean() });

// The kill switch for house rules: off, every enforced rule reads as switched off. Read within the
// ~30s config cache, so a flip needs no redeploy.
adminRoutes.get('/config/house-rules', async (c) => {
  return c.json({ enabled: await resolveHouseRulesEnabled(configService) });
});

adminRoutes.put('/config/house-rules', async (c) => {
  const { enabled } = houseRulesSchema.parse(await c.req.json());
  await saveConfig(c.get('userId'), 'house-rules', {
    enabled: [CONFIG_KEYS.GLOBAL_KB_HOUSE_RULES_ENABLED, enabled, true],
  });
  log.info({ enabled }, 'house-rules switch updated');
  return c.json({ enabled });
});

const workflowSwitchSchema = z.object({ enabled: z.boolean() });

// Global master switch for the create-PR close-out workflow. Gates step 12's create_pr
// option, the 13-pr-wait park, and the PR-status poller. Default off (staged rollout);
// the per-repo pr_workflow_enabled toggle sits under this master switch. Read within the
// ~30s config cache, so a flip applies to the next task/poll tick.
adminRoutes.get('/config/pr-workflow', async (c) => {
  const enabled = await configService.getBoolean(CONFIG_KEYS.PR_WORKFLOW_ENABLED, false);
  return c.json({ enabled });
});

adminRoutes.put('/config/pr-workflow', async (c) => {
  const { enabled } = workflowSwitchSchema.parse(await c.req.json());
  await saveConfig(c.get('userId'), 'pr-workflow', {
    enabled: [CONFIG_KEYS.PR_WORKFLOW_ENABLED, enabled, false],
  });
  log.info({ enabled }, 'global PR-workflow switch updated');
  return c.json({ enabled });
});

adminRoutes.get('/config/task-outcomes', async (c) => {
  const enabled = await configService.getFresh(CONFIG_KEYS.TASK_OUTCOMES_ENABLED);
  return c.json({ enabled: enabled === 'true' });
});

adminRoutes.put('/config/task-outcomes', async (c) => {
  const { enabled } = workflowSwitchSchema.parse(await c.req.json());
  await saveConfig(c.get('userId'), 'task-outcomes', {
    enabled: [CONFIG_KEYS.TASK_OUTCOMES_ENABLED, enabled, false],
  });
  return c.json({ enabled });
});

const softTimeoutSchema = z.object({
  enabled: z.boolean(),
  // 1..99: at 0 the wind-down lands before the CLI reads anything, at 100 after the
  // SIGKILL. Integer because configService.getNumber parses with parseInt.
  percent: z.number().int().min(1).max(99),
});

// Soft timeout before the hard SIGKILL, for steerable (Claude-family) invocations.
// At `percent` of the invocation's timeout budget the worker steers the CLI to stop
// investigating and emit its verified findings. Read once per invocation at spawn
// (within the ~30s config cache), so a flip applies to the next invocation, not the
// running one.
adminRoutes.get('/config/cli-soft-timeout', async (c) => {
  const enabled = await configService.getBoolean(CONFIG_KEYS.CLI_SOFT_TIMEOUT_ENABLED, true);
  const percent = await configService.getNumber(CONFIG_KEYS.CLI_SOFT_TIMEOUT_PERCENT, 80);
  return c.json({ enabled, percent });
});

adminRoutes.put('/config/cli-soft-timeout', async (c) => {
  const { enabled, percent } = softTimeoutSchema.parse(await c.req.json());
  await saveConfig(c.get('userId'), 'cli-soft-timeout', {
    enabled: [CONFIG_KEYS.CLI_SOFT_TIMEOUT_ENABLED, enabled, true],
    percent: [CONFIG_KEYS.CLI_SOFT_TIMEOUT_PERCENT, percent, 80],
  });
  log.info({ enabled, percent }, 'cli soft timeout updated');
  return c.json({ enabled, percent });
});

const timeoutLadderSchema = z.object({
  // 5..480: below 5 no CLI finishes anything, and a single pass that needs more than
  // eight hours is wedged rather than slow.
  baseMinutes: z.number().int().min(5).max(480),
  // Free text so fractional rungs are expressible ("1,1.33,2"); rejected below if it
  // parses to nothing usable, rather than silently falling back to the built-in ladder
  // and leaving the admin believing their string took effect.
  ladder: z.string().min(1).max(120),
});

// Escalating hard-timeout ladder for CLI invocations. A run SIGKILLed at its budget is
// re-dispatched one rung higher instead of at the same budget; the base is a FLOOR over
// each step's declared timeout, never a replacement. Read per dispatch (within the ~30s
// config cache), so a change applies to the next invocation, not the running one.
adminRoutes.get('/config/cli-timeout-ladder', async (c) => {
  const baseMinutes = await configService.getNumber(
    CONFIG_KEYS.CLI_TIMEOUT_BASE_MINUTES,
    DEFAULT_CLI_TIMEOUT_BASE_MINUTES,
  );
  const ladder =
    (await configService.get(CONFIG_KEYS.CLI_TIMEOUT_LADDER)) ??
    DEFAULT_CLI_TIMEOUT_LADDER.join(',');
  return c.json({ baseMinutes, ladder, rungs: parseTimeoutLadder(ladder) });
});

adminRoutes.put('/config/cli-timeout-ladder', async (c) => {
  const { baseMinutes, ladder } = timeoutLadderSchema.parse(await c.req.json());
  // parseTimeoutLadder falls back to the built-in ladder for unusable input, so compare
  // against a raw parse to tell "the admin typed the defaults" from "the admin typed
  // junk" — only the latter is an error.
  const usable = ladder
    .split(',')
    .map((part) => Number(part.trim()))
    .filter((n) => Number.isFinite(n) && n > 0);
  if (usable.length === 0) {
    throw new HttpError(400, 'ladder must be comma-separated positive numbers, e.g. "1,1.33,2"');
  }
  await saveConfig(c.get('userId'), 'cli-timeout-ladder', {
    baseMinutes: [
      CONFIG_KEYS.CLI_TIMEOUT_BASE_MINUTES,
      baseMinutes,
      DEFAULT_CLI_TIMEOUT_BASE_MINUTES,
    ],
    ladder: [
      CONFIG_KEYS.CLI_TIMEOUT_LADDER,
      usable.join(','),
      DEFAULT_CLI_TIMEOUT_LADDER.join(','),
    ],
  });
  log.info({ baseMinutes, ladder: usable }, 'cli timeout ladder updated');
  return c.json({ baseMinutes, ladder: usable.join(','), rungs: usable });
});

const usageWindowSchema = z.object({ enabled: z.boolean() });

// Global kill-switch for the subscription usage-window display. When ON (default),
// the worker's gentle poller refreshes each logged-in provider's 5h/weekly meters
// and the task header shows the active step's CLI windows. The poller reads this
// each tick (within the ~30s config cache); a flip needs no redeploy.
adminRoutes.get('/config/usage-window', async (c) => {
  const enabled = await configService.getBoolean(CONFIG_KEYS.USAGE_WINDOW_ENABLED, true);
  return c.json({ enabled });
});

adminRoutes.put('/config/usage-window', async (c) => {
  const { enabled } = usageWindowSchema.parse(await c.req.json());
  await saveConfig(c.get('userId'), 'usage-window', {
    enabled: [CONFIG_KEYS.USAGE_WINDOW_ENABLED, enabled, true],
  });
  log.info({ enabled }, 'global usage-window switch updated');
  return c.json({ enabled });
});

const claudeUsageProfileScopeOnlySchema = z.object({ enabled: z.boolean() });

adminRoutes.get('/config/claude-usage-profile-scope-only', async (c) => {
  const enabled = await configService.getBoolean(
    CONFIG_KEYS.CLAUDE_USAGE_PROFILE_SCOPE_ONLY,
    false,
  );
  return c.json({ enabled });
});

adminRoutes.put('/config/claude-usage-profile-scope-only', async (c) => {
  const { enabled } = claudeUsageProfileScopeOnlySchema.parse(await c.req.json());
  await saveConfig(c.get('userId'), 'claude-usage-profile-scope-only', {
    enabled: [CONFIG_KEYS.CLAUDE_USAGE_PROFILE_SCOPE_ONLY, enabled, false],
  });
  log.info({ enabled }, 'claude usage profile-scope-only switch updated');
  return c.json({ enabled });
});

const usageAlertSchema = z.object({
  enabled: z.boolean(),
  // REMAINING percent, not consumed. 1..50: at 0 the alert could never fire, and past
  // half a window it stops being a warning. Integer because configService.getNumber
  // parses with parseInt.
  thresholdPct: z.number().int().min(1).max(50),
});

// Subscription usage-depletion alerts: the global enable plus the remaining-% threshold
// at which the web notifier warns (once per provider per window per reset). The per-user
// opt-out lives on user_notification_settings; GET /usage-window folds all three together
// so the notifier needs a single fetch. Read within the ~30s config cache; no redeploy.
adminRoutes.get('/config/usage-alert', async (c) => {
  const enabled = await configService.getBoolean(CONFIG_KEYS.USAGE_ALERT_ENABLED, true);
  const thresholdPct = await configService.getNumber(CONFIG_KEYS.USAGE_ALERT_THRESHOLD_PCT, 10);
  return c.json({ enabled, thresholdPct });
});

adminRoutes.put('/config/usage-alert', async (c) => {
  const { enabled, thresholdPct } = usageAlertSchema.parse(await c.req.json());
  await saveConfig(c.get('userId'), 'usage-alert', {
    enabled: [CONFIG_KEYS.USAGE_ALERT_ENABLED, enabled, true],
    thresholdPct: [CONFIG_KEYS.USAGE_ALERT_THRESHOLD_PCT, thresholdPct, 10],
  });
  log.info({ enabled, thresholdPct }, 'usage alert config updated');
  return c.json({ enabled, thresholdPct });
});

const promptCaching1hSchema = z.object({ enabled: z.boolean() });

// Global 1-hour prompt-cache TTL opt-in (default OFF). When ON, claude-family cli-exec
// invocations set ENABLE_PROMPT_CACHING_1H=1 so API-key/Bedrock/Vertex runs use the 1h
// cache TTL (subscription auth is already 1h). 1h cache write costs 2x base input vs the
// 5-min default's 1.25x, so leave OFF unless steps reuse the prefix within the hour. The
// worker reads it per cli dispatch (~30s config cache); no redeploy needed.
adminRoutes.get('/config/prompt-caching-1h', async (c) => {
  const enabled = await configService.getBoolean(CONFIG_KEYS.PROMPT_CACHING_1H, false);
  return c.json({ enabled });
});

adminRoutes.put('/config/prompt-caching-1h', async (c) => {
  const { enabled } = promptCaching1hSchema.parse(await c.req.json());
  await saveConfig(c.get('userId'), 'prompt-caching-1h', {
    enabled: [CONFIG_KEYS.PROMPT_CACHING_1H, enabled, false],
  });
  log.info({ enabled }, 'global prompt-caching-1h switch updated');
  return c.json({ enabled });
});

const cliPricingSchema = z.object({
  autoUpdateEnabled: z.boolean(),
  displayCurrency: z.enum(DISPLAY_CURRENCIES),
});

// Global pricing settings: the master switch for the per-model price sync, and the
// currency costs are DISPLAYED in. Storage stays USD (what every vendor bills) — the
// currency only picks the conversion applied at read time, at the ECB rate effective on
// the task's own date, so an old task keeps reporting the same figure. The per-CLI
// auto-update toggles live on the pricing page (/cli-pricing). This global switch
// freezes sync for every provider; existing feed rates stay in use. Only the per-CLI
// switch also disables feed rates at lookup.
adminRoutes.get('/config/cli-pricing', async (c) => {
  const autoUpdateEnabled = await configService.getBoolean(
    CONFIG_KEYS.PRICING_AUTO_UPDATE_ENABLED,
    true,
  );
  const raw = await configService.get(CONFIG_KEYS.COST_DISPLAY_CURRENCY);
  return c.json({
    autoUpdateEnabled,
    displayCurrency: isDisplayCurrency(raw) ? raw : 'USD',
    currencies: DISPLAY_CURRENCIES,
  });
});

adminRoutes.put('/config/cli-pricing', async (c) => {
  const { autoUpdateEnabled, displayCurrency } = cliPricingSchema.parse(await c.req.json());
  await saveConfig(c.get('userId'), 'cli-pricing', {
    autoUpdateEnabled: [CONFIG_KEYS.PRICING_AUTO_UPDATE_ENABLED, autoUpdateEnabled, true],
    displayCurrency: [CONFIG_KEYS.COST_DISPLAY_CURRENCY, displayCurrency, 'USD'],
  });
  log.info({ autoUpdateEnabled, displayCurrency }, 'global cli pricing settings updated');
  return c.json({ autoUpdateEnabled, displayCurrency, currencies: DISPLAY_CURRENCIES });
});

const tersenessSchema = z.object({ level: z.enum(TERSENESS_LEVELS) });

// Global output terseness level (off | lite | full | ultra; default full). Appended as a
// reply-only style directive to each CLI step's main prompt — what an agent writes into files
// and every required format are scoped out, and reasoning is untouched. The worker reads it
// per cli dispatch (~30s config cache); a change needs no redeploy.
adminRoutes.get('/config/terseness', async (c) => {
  const level = (await configService.get(CONFIG_KEYS.TERSENESS_LEVEL)) ?? 'full';
  return c.json({ level });
});

adminRoutes.put('/config/terseness', async (c) => {
  const { level } = tersenessSchema.parse(await c.req.json());
  await saveConfig(c.get('userId'), 'terseness', {
    level: [CONFIG_KEYS.TERSENESS_LEVEL, level, 'full'],
  });
  log.info({ level }, 'global terseness level updated');
  return c.json({ level });
});

const stepGuidanceSchema = z.object({ enabled: z.boolean() });

// Master switch for learned per-step prompt guidance (default OFF, staged rollout).
// On: the CLI-driven steps that can send a round back invite the agent to name an
// INSTRUCTION defect, 11e-prompt-guidance triages the candidates at the end of the run,
// and approved items are APPENDED to the target step's prompt on later runs. Flipping
// it off is the whole feature's rollback and needs no redeploy -- guidance is only ever
// appended, so every prompt returns to byte-identical. Also gated per-repo.
adminRoutes.get('/config/step-guidance', async (c) => {
  const enabled = await configService.getBoolean(CONFIG_KEYS.STEP_GUIDANCE_ENABLED, false);
  return c.json({ enabled });
});

adminRoutes.put('/config/step-guidance', async (c) => {
  const { enabled } = stepGuidanceSchema.parse(await c.req.json());
  await saveConfig(c.get('userId'), 'step-guidance', {
    enabled: [CONFIG_KEYS.STEP_GUIDANCE_ENABLED, enabled, false],
  });
  log.info({ enabled }, 'global step-guidance switch updated');
  return c.json({ enabled });
});

const specViewSchema = z.object({ mode: z.enum(SPEC_VIEW_MODES) });

// How much of the approved spec post-implementation agents get inline: 'toc' (default)
// is the section index plus a pointer to the on-disk `.haive/spec.md`, 'full' embeds the
// whole document. The worker reads it per step, so a change needs no redeploy.
adminRoutes.get('/config/spec-view', async (c) => {
  const raw = await configService.get(CONFIG_KEYS.SPEC_VIEW_MODE);
  const mode = (SPEC_VIEW_MODES as readonly string[]).includes(raw ?? '') ? raw : 'toc';
  return c.json({ mode });
});

adminRoutes.put('/config/spec-view', async (c) => {
  const { mode } = specViewSchema.parse(await c.req.json());
  await saveConfig(c.get('userId'), 'spec-view', {
    mode: [CONFIG_KEYS.SPEC_VIEW_MODE, mode, 'toc'],
  });
  log.info({ mode }, 'global spec view mode updated');
  return c.json({ mode });
});

// 3 = the full lens panel (reachability, impact, defenses); 1 = the original single
// generic refuter. Only those two values are meaningful — the worker treats anything
// below the panel size as the single pass, because a partial panel cannot be unanimous
// about what its missing lens would have caught.
const REFUTE_PANEL_LENSES = 3;
const reviewRefuteSchema = z.object({
  enabled: z.boolean(),
  lenses: z.union([z.literal(1), z.literal(REFUTE_PANEL_LENSES)]).optional(),
});

// Refutation pass over blocking code-review findings (default ON). A blocking finding
// costs one of the capped fix rounds, so a refuter is asked to disprove it first; only
// positive, cited evidence dismisses it. The worker reads this per 08c apply (~30s config
// cache), so a flip applies to the next review, not a running one.
adminRoutes.get('/config/review-refute', async (c) => {
  const enabled = await configService.getBoolean(CONFIG_KEYS.REVIEW_REFUTE_ENABLED, true);
  const lenses = await configService.getNumber(
    CONFIG_KEYS.REVIEW_REFUTE_LENSES,
    REFUTE_PANEL_LENSES,
  );
  return c.json({ enabled, lenses: lenses >= REFUTE_PANEL_LENSES ? REFUTE_PANEL_LENSES : 1 });
});

adminRoutes.put('/config/review-refute', async (c) => {
  const { enabled, lenses } = reviewRefuteSchema.parse(await c.req.json());
  await saveConfig(c.get('userId'), 'review-refute', {
    enabled: [CONFIG_KEYS.REVIEW_REFUTE_ENABLED, enabled, true],
    lenses: [CONFIG_KEYS.REVIEW_REFUTE_LENSES, lenses, REFUTE_PANEL_LENSES],
  });
  log.info({ enabled, lenses }, 'global review-refute switch updated');
  return c.json({
    enabled,
    lenses:
      lenses ??
      (await configService.getNumber(CONFIG_KEYS.REVIEW_REFUTE_LENSES, REFUTE_PANEL_LENSES)),
  });
});

const QA_VERIFY_PANEL_LENSES = 3;
const qaVerifySchema = z.object({
  enabled: z.boolean(),
  lenses: z.union([z.literal(1), z.literal(QA_VERIFY_PANEL_LENSES)]).optional(),
});

// PoC verification over blocking adversarial-QA findings (default ON). A blocking finding
// sends the change back to be reimplemented, and until this existed nothing ran its
// proof-of-concept — the developer discovered a fabricated one by trying it. Verifiers
// EXECUTE the PoC against the running app; a finding no verifier can reproduce is
// downgraded to advisory and still shown at gate 1.5, never silently dismissed. Kept
// separate from review-refute so disabling one cannot disable the other. Read per 08d
// apply, so a flip applies to the next QA round rather than a running one.
adminRoutes.get('/config/qa-verify', async (c) => {
  const enabled = await configService.getBoolean(CONFIG_KEYS.QA_VERIFY_ENABLED, true);
  const lenses = await configService.getNumber(
    CONFIG_KEYS.QA_VERIFY_LENSES,
    QA_VERIFY_PANEL_LENSES,
  );
  return c.json({ enabled, lenses: lenses >= QA_VERIFY_PANEL_LENSES ? QA_VERIFY_PANEL_LENSES : 1 });
});

adminRoutes.put('/config/qa-verify', async (c) => {
  const { enabled, lenses } = qaVerifySchema.parse(await c.req.json());
  await saveConfig(c.get('userId'), 'qa-verify', {
    enabled: [CONFIG_KEYS.QA_VERIFY_ENABLED, enabled, true],
    lenses: [CONFIG_KEYS.QA_VERIFY_LENSES, lenses, QA_VERIFY_PANEL_LENSES],
  });
  log.info({ enabled, lenses }, 'global qa-verify switch updated');
  return c.json({
    enabled,
    lenses:
      lenses ??
      (await configService.getNumber(CONFIG_KEYS.QA_VERIFY_LENSES, QA_VERIFY_PANEL_LENSES)),
  });
});

const gateSignalsSchema = z.object(
  Object.fromEntries(
    GATE_SIGNAL_NAMES.map((signal) => [signal, z.enum(GATE_SIGNAL_MODES).optional()]),
  ) as Record<GateSignal, z.ZodOptional<z.ZodEnum<{ [M in GateSignalMode]: M }>>>,
);

async function gateSignalModes() {
  return Object.fromEntries(
    await Promise.all(
      GATE_SIGNAL_NAMES.map(async (signal) => [signal, await readGateSignalMode(signal)]),
    ),
  ) as Record<GateSignal, GateSignalMode>;
}

// What gate 2 does with each of its signals: nothing, record what enforce would have blocked,
// or ask for a written reason before an approval. The worker reads it at the decision.
adminRoutes.get('/config/gate-signals', async (c) => c.json(await gateSignalModes()));

adminRoutes.put('/config/gate-signals', async (c) => {
  const body = gateSignalsSchema.parse(await c.req.json());
  await saveConfig(
    c.get('userId'),
    'gate-signals',
    Object.fromEntries(
      GATE_SIGNAL_NAMES.map((signal): [string, ConfigField] => [
        signal,
        [GATE_SIGNALS[signal].configKey, body[signal], 'off'],
      ]),
    ),
  );
  log.info(body, 'gate signal modes updated');
  return c.json(await gateSignalModes());
});

const browserAccessSchema = z.object({ enabled: z.boolean() });

// Global direct-browser-access kill-switch. The worker reads it past the config cache when it
// starts a runner and at every later ensure, which replaces a runner publishing for the other
// setting; OFF reverts a task to VNC-only. Switching it off also has the worker replace a running
// runner that still publishes once no step uses it; switching it on waits for the next ensure.
adminRoutes.get('/config/browser-access', async (c) => {
  const enabled = await configService.getBoolean(CONFIG_KEYS.BROWSER_DIRECT_ACCESS, true);
  return c.json({ enabled });
});

adminRoutes.put('/config/browser-access', async (c) => {
  const { enabled } = browserAccessSchema.parse(await c.req.json());
  await saveConfig(c.get('userId'), 'browser-access', {
    enabled: [CONFIG_KEYS.BROWSER_DIRECT_ACCESS, enabled, true],
  });
  log.info({ enabled }, 'direct browser access switch updated');
  if (!enabled) {
    await addBestEffort(
      () =>
        getRuntimeAccessQueue().add(
          RUNTIME_ACCESS_JOB_NAMES.SWEEP,
          {},
          { removeOnComplete: true, removeOnFail: true },
        ),
      'runner access check not queued; the runtime reaper makes it on its next pass',
    );
  }
  return c.json({ enabled });
});

const planCanvasSchema = z.object({ enabled: z.boolean() });

// Global plan-canvas kill-switch. OFF makes the onboarding plan-build step
// self-skip and the plan API refuse to spawn plan tasks; existing plans stay
// readable and editable, since hiding a plan someone already made would look
// like data loss rather than a disabled feature. The step registry is untouched
// either way — de-registering a step would break the forward walk for tasks
// already mid-flight.
adminRoutes.get('/config/plan-canvas', async (c) => {
  const enabled = await configService.getBoolean(CONFIG_KEYS.PLAN_CANVAS_ENABLED, true);
  return c.json({ enabled });
});

adminRoutes.put('/config/plan-canvas', async (c) => {
  const { enabled } = planCanvasSchema.parse(await c.req.json());
  await saveConfig(c.get('userId'), 'plan-canvas', {
    enabled: [CONFIG_KEYS.PLAN_CANVAS_ENABLED, enabled, true],
  });
  log.info({ enabled }, 'global plan-canvas switch updated');
  return c.json({ enabled });
});

const crossTaskClaimsSchema = z.object({
  enabled: z.boolean(),
  parkEnabled: z.boolean().optional(),
  holderIdleMinutes: z.number().int().min(1).max(10080).optional(),
});

adminRoutes.get('/config/cross-task-claims', async (c) => {
  return c.json({
    enabled: await configService.getBoolean(CONFIG_KEYS.CROSS_TASK_CLAIMS_ENABLED, true),
    parkEnabled: await configService.getBoolean(CONFIG_KEYS.CROSS_TASK_PARK_ENABLED, false),
    holderIdleMinutes: await holderIdleThresholdMinutes(),
  });
});

adminRoutes.put('/config/cross-task-claims', async (c) => {
  const { enabled, parkEnabled, holderIdleMinutes } = crossTaskClaimsSchema.parse(
    await c.req.json(),
  );
  await saveConfig(c.get('userId'), 'cross-task-claims', {
    enabled: [CONFIG_KEYS.CROSS_TASK_CLAIMS_ENABLED, enabled, true],
    parkEnabled: [CONFIG_KEYS.CROSS_TASK_PARK_ENABLED, parkEnabled, false],
    holderIdleMinutes: [CONFIG_KEYS.CROSS_TASK_HOLDER_IDLE_MINUTES, holderIdleMinutes, 60],
  });
  return c.json({
    enabled,
    parkEnabled:
      parkEnabled ?? (await configService.getBoolean(CONFIG_KEYS.CROSS_TASK_PARK_ENABLED, false)),
    holderIdleMinutes: holderIdleMinutes ?? (await holderIdleThresholdMinutes()),
  });
});

const taskTypesSchema = z.object({ customEnabled: z.boolean(), moduleEnabled: z.boolean() });

adminRoutes.get('/config/task-types', async (c) => {
  const [customEnabled, moduleEnabled] = await Promise.all([
    configService.getBoolean(CONFIG_KEYS.CUSTOM_TASK_TYPES_ENABLED, false),
    configService.getBoolean(CONFIG_KEYS.MODULE_TASK_TYPES_ENABLED, false),
  ]);
  return c.json({ customEnabled, moduleEnabled });
});

adminRoutes.put('/config/task-types', async (c) => {
  const { customEnabled, moduleEnabled } = taskTypesSchema.parse(await c.req.json());
  await saveConfig(c.get('userId'), 'task-types', {
    customEnabled: [CONFIG_KEYS.CUSTOM_TASK_TYPES_ENABLED, customEnabled, false],
    moduleEnabled: [CONFIG_KEYS.MODULE_TASK_TYPES_ENABLED, moduleEnabled, false],
  });
  log.info({ customEnabled, moduleEnabled }, 'task type switches updated');
  return c.json({ customEnabled, moduleEnabled });
});

const registrationModeSchema = z.object({ mode: z.enum(REGISTRATION_MODES) });

const createInviteSchema = z.object({
  /** Optional: omit for a generic link anyone may redeem, give one to bind it to that address. */
  email: z.string().email().max(255).optional(),
  role: z.enum(['admin', 'user']).default('user'),
  expiresInHours: z
    .number()
    .int()
    .min(1)
    .max(24 * 90)
    .default(24 * 7),
});

/**
 * Create an invitation.
 *
 * The raw token is returned ONCE and never stored — only its sha256 is, the same shape
 * `refresh_tokens` uses — so this response is the only chance to copy it. Losing it means revoking
 * and issuing another, which is the correct trade for a database dump that hands out no working
 * links.
 */
adminRoutes.post('/invites', async (c) => {
  c.header('Cache-Control', 'no-store');
  const body = createInviteSchema.parse(await c.req.json());
  const db = getDb();
  const token = generateInviteToken();

  const emailBlindIndex = body.email
    ? computeEmailBlindIndex(body.email, await secretsService.getEmailBlindIndexPepper())
    : null;

  const { inserted, audit } = await db.transaction(async (tx) => {
    const rows = await tx
      .insert(schema.userInvites)
      .values({
        emailBlindIndex,
        tokenHash: hashInviteToken(token),
        role: body.role,
        createdBy: c.get('userId'),
        expiresAt: new Date(Date.now() + body.expiresInHours * 3_600_000),
      })
      .returning({ id: schema.userInvites.id, expiresAt: schema.userInvites.expiresAt });
    const ev: AuditEvent = {
      actorUserId: c.get('userId'),
      action: 'invite.create',
      targetType: 'invite',
      targetId: rows[0]!.id,
      // The token is deliberately absent: an audit row is not a place to store a live credential.
      metadata: { role: body.role, bound: emailBlindIndex !== null },
    };
    await insertAuditEvent(tx, ev);
    return { inserted: rows, audit: ev };
  });
  logAuditEvent(audit);
  log.info({ inviteId: inserted[0]!.id, role: body.role }, 'invite created');

  return c.json(
    { id: inserted[0]!.id, token, role: body.role, expiresAt: inserted[0]!.expiresAt },
    201,
  );
});

/** Outstanding and recently used invitations. Never returns `token_hash` — it is not the token,
 *  but there is no reason for it to leave the database either. */
adminRoutes.get('/invites', async (c) => {
  const rows = await getDb()
    .select({
      id: schema.userInvites.id,
      role: schema.userInvites.role,
      bound: schema.userInvites.emailBlindIndex,
      expiresAt: schema.userInvites.expiresAt,
      revokedAt: schema.userInvites.revokedAt,
      consumedAt: schema.userInvites.consumedAt,
      createdAt: schema.userInvites.createdAt,
    })
    .from(schema.userInvites)
    .orderBy(desc(schema.userInvites.createdAt))
    .limit(100);

  return c.json({
    invites: rows.map(({ bound, ...r }) => ({
      ...r,
      // Whether it is address-bound, not WHICH address — the blind index is a lookup key, and
      // echoing it back would let a listing be replayed against the users table.
      bound: bound !== null,
    })),
  });
});

/** Revoke an outstanding invitation. Kept as a row, not deleted: how someone came to have an
 *  account, or was stopped from getting one, outlives the row's storage cost. */
adminRoutes.delete('/invites/:id', async (c) => {
  const db = getDb();
  const id = c.req.param('id');
  const audit: AuditEvent = {
    actorUserId: c.get('userId'),
    action: 'invite.revoke',
    targetType: 'invite',
    targetId: id,
  };
  await db.transaction(async (tx) => {
    const updated = await tx
      .update(schema.userInvites)
      .set({ revokedAt: new Date() })
      .where(and(eq(schema.userInvites.id, id), isNull(schema.userInvites.revokedAt)))
      .returning({ id: schema.userInvites.id });
    if (updated.length === 0) throw new HttpError(404, 'No such outstanding invitation');
    await insertAuditEvent(tx, audit);
  });
  logAuditEvent(audit);
  return c.json({ ok: true });
});

/**
 * Who may create an account on this instance.
 *
 * The FIRST registration is exempt from whatever this says — an install whose own first account
 * were refused would have no way in at all, which is the trap the first-run branch exists to
 * remove. So this governs everyone AFTER the administrator.
 */
adminRoutes.get('/config/registration-mode', async (c) => {
  const mode = parseRegistrationMode(await configService.get(CONFIG_KEYS.REGISTRATION_MODE));
  return c.json({ mode });
});

adminRoutes.put('/config/registration-mode', async (c) => {
  const { mode } = registrationModeSchema.parse(await c.req.json());
  await saveConfig(c.get('userId'), 'registration-mode', {
    mode: [CONFIG_KEYS.REGISTRATION_MODE, mode, 'closed'],
  });
  log.info({ mode }, 'registration mode updated');
  return c.json({ mode });
});

const privateAllowlistSchema = z.object({ allowlist: z.string().max(16_384) });

// Endpoints a user can type in (Ollama URL, external RAG database, forge host) are refused when
// they resolve to a private, loopback or link-local address, unless this list names them. Entries
// are an IP address, a CIDR range or a hostname, one per line or comma-separated. Read per probe
// (within the ~30s config cache), so a change applies shortly, not instantly. Built-in services
// need no entry. The text is stored as sent; only the guard normalises it.
adminRoutes.get('/config/private-endpoint-allowlist', async (c) => {
  const allowlist = (await configService.get(CONFIG_KEYS.PRIVATE_ENDPOINT_ALLOWLIST)) ?? '';
  return c.json({ allowlist });
});

adminRoutes.put('/config/private-endpoint-allowlist', async (c) => {
  const { allowlist } = privateAllowlistSchema.parse(await c.req.json());
  const verdict = validateAllowlist(allowlist);
  if (!verdict.ok) {
    throw new HttpError(
      400,
      verdict.entry === ''
        ? `Allowlist refused: ${verdict.reason}`
        : `Allowlist entry "${verdict.entry}" refused: ${verdict.reason}`,
    );
  }
  await saveConfig(c.get('userId'), 'private-endpoint-allowlist', {
    allowlist: [CONFIG_KEYS.PRIVATE_ENDPOINT_ALLOWLIST, allowlist, ''],
  });
  log.info({ entries: verdict.entries }, 'private endpoint allowlist updated');
  return c.json({ allowlist });
});

const ollamaAllowlistSchema = ollamaModelAllowlistSchema();

adminRoutes.get('/config/ollama-model-allowlist', async (c) => {
  const allowlist = (await configService.get(CONFIG_KEYS.OLLAMA_MODEL_ALLOWLIST)) ?? '';
  return c.json({ allowlist });
});

adminRoutes.put('/config/ollama-model-allowlist', async (c) => {
  const { allowlist } = ollamaAllowlistSchema.parse(await c.req.json());
  await saveConfig(c.get('userId'), 'ollama-model-allowlist', {
    allowlist: [CONFIG_KEYS.OLLAMA_MODEL_ALLOWLIST, allowlist, ''],
  });
  return c.json({ allowlist });
});

const ragEmbeddingSchema = z.object({
  embedTimeoutMs: z.number().int().min(5_000).max(1_800_000),
  queryTimeoutMs: z.number().int().min(1_000).max(300_000),
  warmupTimeoutMs: z.number().int().min(5_000).max(1_800_000),
  batchSize: z.number().int().min(1).max(64),
  strictEnabled: z.boolean(),
});

// RAG embedding budgets. Two timeouts because one ollamaEmbed serves both bulk
// ingestion and the interactive rag_search query embed — MEASURED on a CPU-only
// 8-core host, a batch of 8 code chunks takes 50-69s while one query takes 0.44s,
// so a single shared budget is either too tight for ingest or far too loose for a
// tool call. Read per invocation (within the ~30s config cache), so a change takes
// effect on the next embed rather than at the next worker boot. strictEnabled OFF
// restores the pre-fix behaviour where a failed batch silently wrote hash vectors.
adminRoutes.get('/config/rag-embedding', async (c) => {
  const [embedTimeoutMs, queryTimeoutMs, warmupTimeoutMs, batchSize, strictEnabled] =
    await Promise.all([
      configService.getNumber(CONFIG_KEYS.RAG_EMBED_TIMEOUT_MS, 240_000),
      configService.getNumber(CONFIG_KEYS.RAG_QUERY_EMBED_TIMEOUT_MS, 20_000),
      configService.getNumber(CONFIG_KEYS.RAG_EMBED_WARMUP_TIMEOUT_MS, 300_000),
      configService.getNumber(CONFIG_KEYS.RAG_EMBED_BATCH_SIZE, 8),
      configService.getBoolean(CONFIG_KEYS.RAG_EMBED_STRICT_ENABLED, true),
    ]);
  return c.json({ embedTimeoutMs, queryTimeoutMs, warmupTimeoutMs, batchSize, strictEnabled });
});

adminRoutes.put('/config/rag-embedding', async (c) => {
  const body = ragEmbeddingSchema.parse(await c.req.json());
  await saveConfig(c.get('userId'), 'rag-embedding', {
    embedTimeoutMs: [CONFIG_KEYS.RAG_EMBED_TIMEOUT_MS, body.embedTimeoutMs, 240_000],
    queryTimeoutMs: [CONFIG_KEYS.RAG_QUERY_EMBED_TIMEOUT_MS, body.queryTimeoutMs, 20_000],
    warmupTimeoutMs: [CONFIG_KEYS.RAG_EMBED_WARMUP_TIMEOUT_MS, body.warmupTimeoutMs, 300_000],
    batchSize: [CONFIG_KEYS.RAG_EMBED_BATCH_SIZE, body.batchSize, 8],
    strictEnabled: [CONFIG_KEYS.RAG_EMBED_STRICT_ENABLED, body.strictEnabled, true],
  });
  log.info(body, 'rag embedding budgets updated');
  return c.json(body);
});

const ideEnabledSchema = z.object({ enabled: z.boolean() });

// Global in-task IDE (Editor tab) kill-switch. The api/worker read this within the
// ~30s config cache; OFF hides the Editor tab and refuses new code-server launches
// (the read-only Source viewer remains the fallback). Persists across restarts.
adminRoutes.get('/config/ide', async (c) => {
  const enabled = await configService.getBoolean(CONFIG_KEYS.IDE_ENABLED, true);
  return c.json({ enabled });
});

adminRoutes.put('/config/ide', async (c) => {
  const { enabled } = ideEnabledSchema.parse(await c.req.json());
  await saveConfig(c.get('userId'), 'ide', {
    enabled: [CONFIG_KEYS.IDE_ENABLED, enabled, true],
  });
  log.info({ enabled }, 'global ide switch updated');
  return c.json({ enabled });
});

const debugModeSchema = z.object({ enabled: z.boolean() });

// Global on-demand step-debugging kill-switch. The worker reads it in the
// 01-debug-mode step's shouldRun (within the ~30s config cache); OFF skips that step
// everywhere so tasks run with debug_mode off (no Xdebug / --inspect overhead).
// Persists across restarts.
adminRoutes.get('/config/debug-mode', async (c) => {
  const enabled = await configService.getBoolean(CONFIG_KEYS.DEBUG_MODE_ENABLED, true);
  return c.json({ enabled });
});

adminRoutes.put('/config/debug-mode', async (c) => {
  const { enabled } = debugModeSchema.parse(await c.req.json());
  await saveConfig(c.get('userId'), 'debug-mode', {
    enabled: [CONFIG_KEYS.DEBUG_MODE_ENABLED, enabled, true],
  });
  log.info({ enabled }, 'global debug-mode switch updated');
  return c.json({ enabled });
});

const dbAccessSchema = z.object({ enabled: z.boolean() });

// Global direct-database-access kill-switch. The worker reads it at runner START
// (the loopback db-port reservation) and per bring-up (the socat listener), within
// the ~30s config cache; OFF stops new runners reserving the db port and refuses the
// per-task opt-in everywhere, so no task can expose its database. A mid-task flip
// needs a runner restart to change the reservation. Persists across restarts.
adminRoutes.get('/config/db-access', async (c) => {
  const enabled = await configService.getBoolean(CONFIG_KEYS.DB_DIRECT_ACCESS, true);
  return c.json({ enabled });
});

adminRoutes.put('/config/db-access', async (c) => {
  const { enabled } = dbAccessSchema.parse(await c.req.json());
  await saveConfig(c.get('userId'), 'db-access', {
    enabled: [CONFIG_KEYS.DB_DIRECT_ACCESS, enabled, true],
  });
  log.info({ enabled }, 'direct database access switch updated');
  return c.json({ enabled });
});

const ddevRegistryCacheSchema = z.object({ enabled: z.boolean() });

// Global DDEV image pull-through cache kill-switch. The worker reads this at runner
// START (within the ~30s config cache); OFF stops new runners routing their nested
// dockerd Hub pulls through the shared registry mirror (they pull direct from Docker
// Hub). A mid-task flip needs Stop/Retry. Persists across restarts.
adminRoutes.get('/config/ddev-registry-cache', async (c) => {
  const enabled = await configService.getBoolean(CONFIG_KEYS.DDEV_REGISTRY_CACHE_ENABLED, true);
  return c.json({ enabled });
});

adminRoutes.put('/config/ddev-registry-cache', async (c) => {
  const { enabled } = ddevRegistryCacheSchema.parse(await c.req.json());
  await saveConfig(c.get('userId'), 'ddev-registry-cache', {
    enabled: [CONFIG_KEYS.DDEV_REGISTRY_CACHE_ENABLED, enabled, true],
  });
  log.info({ enabled }, 'ddev registry cache switch updated');
  return c.json({ enabled });
});

const allowanceWatchSchema = z.object({ mode: z.enum(ALLOWANCE_WATCH_MODES) });

// Global provider-outage watch level. 'off' stops monitoring entirely (nothing is armed when
// a task fails on a provider rate-limit or 5xx); 'notify' (default) watches and fires a
// browser notification once the provider is back; 'auto' additionally re-runs the failed step
// (resume semantics, capped). Read per poll tick and at arm time, within the ~30s config
// cache. The stored key keeps its legacy boolean name — see CONFIG_KEYS.ALLOWANCE_WATCH_MODE.
adminRoutes.get('/config/allowance-watch', async (c) => {
  const mode = parseAllowanceWatchMode(await configService.get(CONFIG_KEYS.ALLOWANCE_WATCH_MODE));
  return c.json({ mode });
});

adminRoutes.put('/config/allowance-watch', async (c) => {
  const { mode } = allowanceWatchSchema.parse(await c.req.json());
  await saveConfig(c.get('userId'), 'allowance-watch', {
    mode: [CONFIG_KEYS.ALLOWANCE_WATCH_MODE, mode, 'notify'],
  });
  log.info({ mode }, 'provider-outage watch mode updated');
  return c.json({ mode });
});

const ddevControlSchema = z.object({ enabled: z.boolean() });

// Global ddev-control MCP kill-switch. When ON (default), a DDEV task's AI CLI gets the
// ddev-control MCP (ddev_status / ddev_logs / ddev_restart) so it can inspect and recover
// its OWN runner when the app 404s. The worker reads this at cli-exec build time (within
// the ~30s config cache); OFF stops injecting the server everywhere. Persists across restarts.
adminRoutes.get('/config/ddev-control', async (c) => {
  const enabled = await configService.getBoolean(CONFIG_KEYS.DDEV_CONTROL_MCP_ENABLED, true);
  return c.json({ enabled });
});

adminRoutes.put('/config/ddev-control', async (c) => {
  const { enabled } = ddevControlSchema.parse(await c.req.json());
  await saveConfig(c.get('userId'), 'ddev-control', {
    enabled: [CONFIG_KEYS.DDEV_CONTROL_MCP_ENABLED, enabled, true],
  });
  log.info({ enabled }, 'ddev-control MCP switch updated');
  return c.json({ enabled });
});

const customToolsSchema = z.object({ enabled: z.boolean() });

// OFF fails a step that declares custom tools and refuses every tool call.
adminRoutes.get('/config/custom-tools', async (c) => {
  const enabled = await resolveCustomToolsEnabled(configService);
  return c.json({ enabled });
});

adminRoutes.put('/config/custom-tools', async (c) => {
  const { enabled } = customToolsSchema.parse(await c.req.json());
  await saveConfig(c.get('userId'), 'custom-tools', {
    enabled: [CONFIG_KEYS.CUSTOM_MCP_TOOLS_ENABLED, enabled, true],
  });
  log.info({ enabled }, 'custom tools switch updated');
  return c.json({ enabled });
});

// 1..999 is rejected rather than clamped: the CLI silently ignores a per-server timeout
// below 1000ms and falls back to its own ~28h default, so accepting one would store a
// setting that does nothing. 0 is the explicit "no cap" escape hatch.
const chromeMcpTimeoutSchema = z.object({
  timeoutMs: z
    .number()
    .int()
    .min(0)
    .max(3_600_000)
    .refine((v) => v === 0 || v >= 1000, {
      message: 'timeoutMs must be 0 (no cap) or at least 1000',
    }),
});

// Hard per-call cap on chrome-devtools MCP tools, emitted as that server's `timeout` in the
// generated MCP config. Bounds a hung browser tool (observed: a 26-minute close_page) that
// nothing else bounds — progress notifications do not extend it. The worker reads this at
// cli-exec build time (within the ~30s config cache), so a retune needs no redeploy.
adminRoutes.get('/config/chrome-mcp-timeout', async (c) => {
  const timeoutMs = await configService.getNumber(
    CONFIG_KEYS.CHROME_MCP_TOOL_TIMEOUT_MS,
    DEFAULT_CHROME_MCP_TOOL_TIMEOUT_MS,
  );
  return c.json({ timeoutMs });
});

adminRoutes.put('/config/chrome-mcp-timeout', async (c) => {
  const { timeoutMs } = chromeMcpTimeoutSchema.parse(await c.req.json());
  await saveConfig(c.get('userId'), 'chrome-mcp-timeout', {
    timeoutMs: [
      CONFIG_KEYS.CHROME_MCP_TOOL_TIMEOUT_MS,
      timeoutMs,
      DEFAULT_CHROME_MCP_TOOL_TIMEOUT_MS,
    ],
  });
  log.info({ timeoutMs }, 'chrome-devtools MCP tool timeout updated');
  return c.json({ timeoutMs });
});

const globalPauseSchema = z.object({ paused: z.boolean() });

/** Give unsupported pins a per-task hold, normally before releasing the global switch,
 * so their delayed jobs cannot mistake the lift for Resume. */
async function holdUnsupportedTasksForGlobalResume(actorUserId: string) {
  const db = getDb();
  const candidates = await db
    .select({ id: schema.tasks.id, executionContract: schema.tasks.executionContract })
    .from(schema.tasks)
    .where(
      and(
        isNull(schema.tasks.deadAt),
        notInArray(schema.tasks.status, ['completed', 'cancelled']),
        isNotNull(schema.tasks.executionContract),
      ),
    )
    .orderBy(schema.tasks.id);
  const skippedTasks: { taskId: string; code: string; reason: string }[] = [];
  for (const task of candidates) {
    try {
      assertExecutionContractUsable(task.executionContract);
    } catch (error) {
      if (!(error instanceof HttpError) || error.code !== 'invalid-execution-contract') throw error;
      const event = await db.transaction(async (tx) => {
        await tx.execute(sql.raw(`SET LOCAL lock_timeout = '${CONFIG_LOCK_TIMEOUT_MS}ms'`));
        const now = new Date();
        const held = await tx
          .update(schema.tasks)
          .set({ pausedAt: now, updatedAt: now })
          .where(
            and(
              eq(schema.tasks.id, task.id),
              isNull(schema.tasks.pausedAt),
              isNull(schema.tasks.deadAt),
              notInArray(schema.tasks.status, ['completed', 'cancelled']),
            ),
          )
          .returning({ userId: schema.tasks.userId });
        if (!held[0]) return null;
        await appendPauseEvent(tx, task.id, {
          by: actorUserId,
          byAdmin: true,
          reason: 'unsupported-execution-contract',
        });
        const audit: AuditEvent = {
          actorUserId,
          action: 'task.admin_pause',
          targetType: 'task',
          targetId: task.id,
          metadata: {
            ownerUserId: held[0].userId,
            pausedAt: now.toISOString(),
            reason: error.code,
          },
        };
        await insertAuditEvent(tx, audit);
        return audit;
      });
      if (event) logAuditEvent(event);
      skippedTasks.push({ taskId: task.id, code: error.code, reason: error.message });
    }
  }
  return skippedTasks;
}

// Global pause switch. ON stops the orchestrator handing out work everywhere: no step
// advances and no queued CLI invocation is picked up. A CLI already RUNNING finishes —
// nothing is killed, nothing is superseded, no environment is torn down. Terminals, the
// browser IDE, VNC and the DDEV/app runners keep working so a frozen system stays
// debuggable. The worker reads it per advance and per cli-exec pickup (~30s config cache),
// so both directions take effect without a redeploy. Persists across restarts.
adminRoutes.get('/config/global-pause', async (c) => {
  const paused = await configService.getBoolean(CONFIG_KEYS.GLOBAL_PAUSE, false);
  return c.json({ paused });
});

adminRoutes.put('/config/global-pause', async (c) => {
  const { paused } = globalPauseSchema.parse(await c.req.json());
  // Normally holds finish before saveConfig borrows its connection and config lock:
  // a lock owner borrowing a second connection can deadlock a saturated pool of saves.
  // Read the stored switch first so an already-off lift stamps no task holds. A concurrent
  // switch-off or a later save failure can leave extra holds. If it turned on after this
  // read, hold unsupported tasks after the save, outside its lock. This narrows the gap;
  // a task the worker starts in that gap is fenced dead rather than held.
  // A failed post-save pass leaves the switch off without holds; turn it on and lift
  // it again to re-run them.
  const wasPaused =
    !paused && parseStored(await configService.getFresh(CONFIG_KEYS.GLOBAL_PAUSE), false) === true;
  let skippedTasks = wasPaused
    ? await holdUnsupportedTasksForGlobalResume(c.get('userId')).catch(lockBusyError)
    : [];
  const from = await saveConfig(c.get('userId'), 'global-pause', {
    paused: [CONFIG_KEYS.GLOBAL_PAUSE, paused, false],
  });
  if (!paused && !wasPaused && from.paused === true) {
    try {
      skippedTasks = await holdUnsupportedTasksForGlobalResume(c.get('userId'));
    } catch (err) {
      log.error(
        { err, actorUserId: c.get('userId'), paused: false },
        'Holding affected tasks failed after the global pause switch was already turned off',
      );
      throw new HttpError(
        503,
        'The global pause was lifted, but holding the affected tasks failed; turn the switch on and lift it again to re-run the holds',
      );
    }
  }
  log.info({ paused }, 'global pause switch updated');
  return c.json({ paused, ...(skippedTasks.length ? { skippedTasks } : {}) });
});

const claudeProjectSettingsProtectionSchema = z.object({ enabled: z.boolean() });

adminRoutes.get('/config/claude-project-settings-protection', async (c) => {
  const enabled = await configService.getBoolean(
    CONFIG_KEYS.CLAUDE_PROJECT_SETTINGS_PROTECTION,
    true,
  );
  return c.json({ enabled });
});

adminRoutes.put('/config/claude-project-settings-protection', async (c) => {
  const { enabled } = claudeProjectSettingsProtectionSchema.parse(await c.req.json());
  await saveConfig(c.get('userId'), 'claude-project-settings-protection', {
    enabled: [CONFIG_KEYS.CLAUDE_PROJECT_SETTINGS_PROTECTION, enabled, true],
  });
  log.info({ enabled }, 'Claude project settings protection updated');
  return c.json({ enabled });
});

const geminiProjectSettingsProtectionSchema = z.object({ enabled: z.boolean() });

adminRoutes.get('/config/gemini-project-settings-protection', async (c) => {
  const enabled = await configService.getBoolean(
    CONFIG_KEYS.GEMINI_PROJECT_SETTINGS_PROTECTION,
    true,
  );
  return c.json({ enabled });
});

adminRoutes.put('/config/gemini-project-settings-protection', async (c) => {
  const { enabled } = geminiProjectSettingsProtectionSchema.parse(await c.req.json());
  await saveConfig(c.get('userId'), 'gemini-project-settings-protection', {
    enabled: [CONFIG_KEYS.GEMINI_PROJECT_SETTINGS_PROTECTION, enabled, true],
  });
  log.info({ enabled }, 'Gemini project settings protection updated');
  return c.json({ enabled });
});

const grokProjectSettingsProtectionSchema = z.object({ enabled: z.boolean() });

adminRoutes.get('/config/grok-project-settings-protection', async (c) => {
  const enabled = await configService.getBoolean(
    CONFIG_KEYS.GROK_PROJECT_SETTINGS_PROTECTION,
    true,
  );
  return c.json({ enabled });
});

adminRoutes.put('/config/grok-project-settings-protection', async (c) => {
  const { enabled } = grokProjectSettingsProtectionSchema.parse(await c.req.json());
  await saveConfig(c.get('userId'), 'grok-project-settings-protection', {
    enabled: [CONFIG_KEYS.GROK_PROJECT_SETTINGS_PROTECTION, enabled, true],
  });
  log.info({ enabled }, 'Grok project settings protection updated');
  return c.json({ enabled });
});

const modelIdentityStrictSchema = z.object({ enabled: z.boolean() });

// Strict model identity. The 00-model-health canary always RECORDS which model actually
// answered (requested vs served, read from the CLI's own output); this decides whether a
// proven mismatch stops the task or merely warns.
//
// Default OFF, and that default is load-bearing: a mismatch is not inherently an error.
// claude-code legitimately resolves an alias to a dated snapshot, so failing on any
// difference would break ordinary runs. Turn it ON when a provider must be pinned exactly
// and a silent upstream swap — measured 2026-08-18, a provider configured for glm-5.2[1m]
// was served glm-5.3 — should stop the task rather than quietly change the model doing the
// work. Never fires when the CLI reports no model at all (codex, amp): absent evidence is
// 'unknown', not a mismatch.
adminRoutes.get('/config/model-identity-strict', async (c) => {
  const enabled = await configService.getBoolean(CONFIG_KEYS.MODEL_IDENTITY_STRICT, false);
  return c.json({ enabled });
});

adminRoutes.put('/config/model-identity-strict', async (c) => {
  const { enabled } = modelIdentityStrictSchema.parse(await c.req.json());
  await saveConfig(c.get('userId'), 'model-identity-strict', {
    enabled: [CONFIG_KEYS.MODEL_IDENTITY_STRICT, enabled, false],
  });
  log.info({ enabled }, 'strict model identity switch updated');
  return c.json({ enabled });
});

const fairSchedulingSchema = z.object({ enabled: z.boolean() });

// Global fair cli-exec scheduling kill-switch. The worker reads this at each
// enqueue (within the ~30s config cache), so no live-retune channel is needed.
adminRoutes.get('/config/fair-scheduling', async (c) => {
  const enabled = await configService.getBoolean(CONFIG_KEYS.FAIR_SCHEDULING_ENABLED, true);
  return c.json({ enabled });
});

adminRoutes.put('/config/fair-scheduling', async (c) => {
  const { enabled } = fairSchedulingSchema.parse(await c.req.json());
  await saveConfig(c.get('userId'), 'fair-scheduling', {
    enabled: [CONFIG_KEYS.FAIR_SCHEDULING_ENABLED, enabled, true],
  });
  log.info({ enabled }, 'fair scheduling switch updated');
  return c.json({ enabled });
});

const maxAgentsPerTaskSchema = z.object({
  // Floor of 1; no upper limit. Caps how many CLI/agent invocations a single task
  // may run at once (read per job pickup within the ~30s config cache).
  maxAgentsPerTask: z.number().int().min(1),
});

adminRoutes.get('/config/max-agents-per-task', async (c) => {
  const maxAgentsPerTask = await configService.getNumber(
    CONFIG_KEYS.MAX_PARALLEL_AGENTS_PER_TASK,
    5,
  );
  return c.json({ maxAgentsPerTask });
});

adminRoutes.put('/config/max-agents-per-task', async (c) => {
  const { maxAgentsPerTask } = maxAgentsPerTaskSchema.parse(await c.req.json());
  await saveConfig(c.get('userId'), 'max-agents-per-task', {
    maxAgentsPerTask: [CONFIG_KEYS.MAX_PARALLEL_AGENTS_PER_TASK, maxAgentsPerTask, 5],
  });
  log.info({ maxAgentsPerTask }, 'max agents per task updated');
  return c.json({ maxAgentsPerTask });
});

const attachmentMaxBytesSchema = z.object({
  // Floor 1 KiB; no hard upper limit (host disk bounds it). Per-file cap for task
  // attachments, read by the upload endpoint within the ~30s config cache.
  maxBytes: z.number().int().min(1024),
});

adminRoutes.get('/config/attachment-max-bytes', async (c) => {
  const maxBytes = await configService.getNumber(
    CONFIG_KEYS.TASK_ATTACHMENT_MAX_BYTES,
    DEFAULT_TASK_ATTACHMENT_MAX_BYTES,
  );
  return c.json({ maxBytes });
});

adminRoutes.put('/config/attachment-max-bytes', async (c) => {
  const { maxBytes } = attachmentMaxBytesSchema.parse(await c.req.json());
  await saveConfig(c.get('userId'), 'attachment-max-bytes', {
    maxBytes: [CONFIG_KEYS.TASK_ATTACHMENT_MAX_BYTES, maxBytes, DEFAULT_TASK_ATTACHMENT_MAX_BYTES],
  });
  log.info({ maxBytes }, 'task attachment max bytes updated');
  return c.json({ maxBytes });
});

const cliStreamLogRetentionSchema = z.object({
  // 0 disables the sweep (transcripts kept forever). Upper bound mirrors the global-KB
  // retention setting; the sweep reads this within the ~30s config cache.
  retentionDays: z.number().int().min(0).max(3650),
});

adminRoutes.get('/config/cli-stream-log-retention', async (c) => {
  const retentionDays = await configService.getNumber(
    CONFIG_KEYS.CLI_STREAM_LOG_RETENTION_DAYS,
    DEFAULT_CLI_STREAM_LOG_RETENTION_DAYS,
  );
  return c.json({ retentionDays });
});

adminRoutes.put('/config/cli-stream-log-retention', async (c) => {
  const { retentionDays } = cliStreamLogRetentionSchema.parse(await c.req.json());
  await saveConfig(c.get('userId'), 'cli-stream-log-retention', {
    retentionDays: [
      CONFIG_KEYS.CLI_STREAM_LOG_RETENTION_DAYS,
      retentionDays,
      DEFAULT_CLI_STREAM_LOG_RETENTION_DAYS,
    ],
  });
  log.info({ retentionDays }, 'cli stream-log retention updated');
  return c.json({ retentionDays });
});

adminRoutes.get('/config/cli-prompt-retention', async (c) => {
  const retentionDays = await configService.getNumber(
    CONFIG_KEYS.CLI_PROMPT_RETENTION_DAYS,
    DEFAULT_CLI_PROMPT_RETENTION_DAYS,
  );
  return c.json({ retentionDays });
});

adminRoutes.put('/config/cli-prompt-retention', async (c) => {
  // Same bounds and the same sweep as the transcript window, but its own number: blanking
  // a prompt stands down wave-agent retry recovery, which the transcript window does not.
  const { retentionDays } = cliStreamLogRetentionSchema.parse(await c.req.json());
  await saveConfig(c.get('userId'), 'cli-prompt-retention', {
    retentionDays: [
      CONFIG_KEYS.CLI_PROMPT_RETENTION_DAYS,
      retentionDays,
      DEFAULT_CLI_PROMPT_RETENTION_DAYS,
    ],
  });
  log.info({ retentionDays }, 'cli prompt retention updated');
  return c.json({ retentionDays });
});

/** What the sweepable columns currently occupy, so the retention settings are a choice
 *  rather than a guess. Both windows default to "keep forever" precisely because the sweep
 *  is irreversible, which makes the size the missing half of that decision. The prompt
 *  window also governs the mining rows' `dispatch_prompt`, so that is reported beside it.
 *
 *  `pg_column_size` reads the TOAST pointer's stored (compressed) size and does NOT detoast
 *  the value, so this is a heap-only scan: MEASURED 3.6 ms over 2,584 rows holding 445 MB.
 *  Kept as its own endpoint rather than folded into either config GET so a slow instance
 *  cannot make the settings themselves slow to load. */
adminRoutes.get('/config/cli-retention-usage', async (c) => {
  const db = getDb();
  const [row] = await db
    .select({
      invocations: sql<number>`count(*)::int`,
      withStreamLog: sql<number>`count(*) filter (where ${schema.cliInvocations.streamLog} is not null)::int`,
      withPrompt: sql<number>`count(*) filter (where ${schema.cliInvocations.prompt} <> '')::int`,
      streamLogBytes: sql<number>`coalesce(sum(pg_column_size(${schema.cliInvocations.streamLog})), 0)::bigint`,
      promptBytes: sql<number>`coalesce(sum(pg_column_size(${schema.cliInvocations.prompt})), 0)::bigint`,
    })
    .from(schema.cliInvocations);
  const [agents] = await db
    .select({
      withDispatchPrompt: sql<number>`count(*) filter (where ${schema.taskStepAgentMinings.dispatchPrompt} is not null)::int`,
      dispatchPromptBytes: sql<number>`coalesce(sum(pg_column_size(${schema.taskStepAgentMinings.dispatchPrompt})), 0)::bigint`,
    })
    .from(schema.taskStepAgentMinings);
  return c.json({
    invocations: Number(row?.invocations ?? 0),
    withStreamLog: Number(row?.withStreamLog ?? 0),
    withPrompt: Number(row?.withPrompt ?? 0),
    streamLogBytes: Number(row?.streamLogBytes ?? 0),
    promptBytes: Number(row?.promptBytes ?? 0),
    withDispatchPrompt: Number(agents?.withDispatchPrompt ?? 0),
    dispatchPromptBytes: Number(agents?.dispatchPromptBytes ?? 0),
  });
});

import { randomBytes } from 'node:crypto';
import { eq, asc } from 'drizzle-orm';
import { schema, type Database, type DbTx } from '@haive/database';
import { encrypt, tryDecrypt } from '../crypto/index.js';
import { logger } from '../logger/index.js';
import { configService } from './config.service.js';
import { assertKeyReadsSystemSecrets } from './encryption-key-boot.js';
import { SecretUnreadableError } from './secret-unreadable.js';

type DbClient = Database;

export const SECRET_KEYS = {
  JWT_SECRET: 'jwt_secret',
  MAIL_SMTP_PASSWORD: 'mail_smtp_password',
  EMAIL_BLIND_INDEX_PEPPER: 'email_blind_index_pepper',
  MASTER_KEK: 'master_kek',
  // External global-KB Postgres connection string (may carry credentials).
  GLOBAL_KB_CONNECTION_STRING: 'global_kb_connection_string',
} as const;

const CACHE_TTL_MS = 30_000;

export type OptionalSecret =
  { state: 'absent' } | { state: 'stored'; value: string } | { state: 'unreadable' };

export class SecretsService {
  private encryptionKey: string | null = null;
  private cache = new Map<string, { value: string; expiresAt: number }>();
  /** Optional rows already reported unreadable by this process; see `getOptional`. */
  private reportedUnreadable = new Set<string>();
  private initialized = false;
  private db: DbClient | null = null;

  async initialize(db: DbClient): Promise<void> {
    if (this.initialized) return;
    this.db = db;
    this.encryptionKey = await configService.getEncryptionKey();
    // Before any write: a key that reads none of the stored secrets refuses boot untouched.
    await assertKeyReadsSystemSecrets(db, this.encryptionKey, 'redis');
    await this.removeRetiredKeys();
    this.initialized = true;
    logger.info('SecretsService initialized');
  }

  /** Uses the injected connection so ordinary API and worker boots retire old secrets. */
  private async removeRetiredKeys(): Promise<void> {
    const retiredKeys = ['smtp_password'];
    for (const key of retiredKeys) {
      const removed = await this.db!.delete(schema.systemSecrets)
        .where(eq(schema.systemSecrets.key, key))
        .returning({ key: schema.systemSecrets.key });
      this.cache.delete(key);
      if (removed.length) logger.info({ key }, 'Removed retired system secret');
    }
  }

  /** `quiet` is for `getOptional` alone, whose caller reports an unreadable row itself. */
  async get(key: string, opts?: { quiet?: boolean }): Promise<string | null> {
    this.ensureInitialized();
    const cached = this.cache.get(key);
    if (cached && cached.expiresAt > Date.now()) return cached.value;
    const row = await this.db!.query.systemSecrets.findFirst({
      where: eq(schema.systemSecrets.key, key),
      columns: { encryptedValue: true },
    });
    if (!row) return null;
    const plaintext = tryDecrypt(row.encryptedValue, this.encryptionKey!);
    if (plaintext === null) {
      // Never null: the generators below read null as "absent" and would overwrite this row.
      if (!opts?.quiet)
        logger.error(
          {
            key,
            rule: 'docs/architecture/error-diagnostics.md',
            section: 'Configuration store outage',
          },
          'Failed to decrypt secret',
        );
      throw new SecretUnreadableError(
        `Failed to decrypt secret '${key}': encryption key may have changed`,
        [key],
      );
    }
    this.cache.set(key, { value: plaintext, expiresAt: Date.now() + CACHE_TTL_MS });
    return plaintext;
  }

  /** Reads the database past the process cache, for a secret another process may have just set. */
  async getFresh(key: string, opts?: { quiet?: boolean }): Promise<string | null> {
    this.cache.delete(key);
    return this.get(key, opts);
  }

  /** For a row an admin types in, so a save can replace one the key cannot read. Never for a row
   * boot generates: those must keep throwing. */
  async getOptional(key: string): Promise<OptionalSecret> {
    try {
      const value = await this.getFresh(key, { quiet: true });
      this.reportedUnreadable.delete(key);
      return value === null ? { state: 'absent' } : { state: 'stored', value };
    } catch (err) {
      if (!(err instanceof SecretUnreadableError)) throw err;
      // The page that reads an optional row tells the admin, and reads it on every load: one
      // warning per key and process, again only after the row read as absent or stored.
      if (!this.reportedUnreadable.has(key)) {
        this.reportedUnreadable.add(key);
        logger.warn(
          { key },
          'Stored optional secret is unreadable; the admin is asked to enter it again',
        );
      }
      return { state: 'unreadable' };
    }
  }

  async set(key: string, value: string, description?: string, executor?: DbTx): Promise<void> {
    this.ensureInitialized();
    const encryptedValue = encrypt(value, this.encryptionKey!);
    const db = executor ?? this.db!;
    await db
      .insert(schema.systemSecrets)
      .values({
        key,
        encryptedValue,
        description: description ?? null,
        updatedAt: new Date(),
      })
      .onConflictDoUpdate({
        target: schema.systemSecrets.key,
        set: {
          encryptedValue,
          ...(description !== undefined ? { description } : {}),
          updatedAt: new Date(),
        },
      });
    // An executor's transaction may still roll back. Never cache its uncommitted value.
    if (executor) this.cache.delete(key);
    else this.cache.set(key, { value, expiresAt: Date.now() + CACHE_TTL_MS });
  }

  async delete(key: string, executor?: DbTx): Promise<void> {
    this.ensureInitialized();
    const db = executor ?? this.db!;
    await db.delete(schema.systemSecrets).where(eq(schema.systemSecrets.key, key));
    this.cache.delete(key);
  }

  async listKeys(): Promise<{ key: string; description: string | null; updatedAt: Date }[]> {
    this.ensureInitialized();
    const rows = await this.db!.select({
      key: schema.systemSecrets.key,
      description: schema.systemSecrets.description,
      updatedAt: schema.systemSecrets.updatedAt,
    })
      .from(schema.systemSecrets)
      .orderBy(asc(schema.systemSecrets.key));
    return rows.map((row) => ({
      key: row.key,
      description: row.description,
      updatedAt: row.updatedAt ?? new Date(),
    }));
  }

  async getJwtSecret(): Promise<string> {
    return this.getOrGenerate(SECRET_KEYS.JWT_SECRET, 64, 'JWT signing secret', 'JWT secret');
  }

  async getEmailBlindIndexPepper(): Promise<string> {
    return this.getOrGenerate(
      SECRET_KEYS.EMAIL_BLIND_INDEX_PEPPER,
      32,
      'Email blind index HMAC pepper',
      'email blind index pepper',
    );
  }

  async getMasterKek(): Promise<string> {
    return this.getOrGenerate(
      SECRET_KEYS.MASTER_KEK,
      32,
      'Master KEK for envelope encryption',
      'master KEK',
    );
  }

  /** Generates only for an absent row, and the first writer wins. api and worker both start on an
   * empty table on a first install, so an upsert let the later one replace the value the earlier
   * one was already holding (the KEK for the life of its process): every caller reads it back. */
  private async getOrGenerate(
    key: string,
    bytes: number,
    description: string,
    label: string,
  ): Promise<string> {
    const existing = await this.get(key);
    if (existing) return existing;
    const inserted = await this.db!.insert(schema.systemSecrets)
      .values({
        key,
        encryptedValue: encrypt(randomBytes(bytes).toString('hex'), this.encryptionKey!),
        description,
        updatedAt: new Date(),
      })
      .onConflictDoNothing({ target: schema.systemSecrets.key })
      .returning({ key: schema.systemSecrets.key });
    if (inserted.length) logger.info(`Generated new ${label}`);
    const stored = await this.getFresh(key);
    if (!stored) throw new Error(`Secret '${key}' was not stored`);
    return stored;
  }

  clearCache(): void {
    this.cache.clear();
  }

  private ensureInitialized(): void {
    if (!this.initialized || !this.db) {
      throw new Error('SecretsService not initialized. Call initialize(db) first.');
    }
  }
}

export const secretsService = new SecretsService();

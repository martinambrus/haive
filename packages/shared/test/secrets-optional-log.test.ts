import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Database } from '@haive/database';

vi.mock('../src/logger/index.js', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
import { logger } from '../src/logger/index.js';
import { CONFIG_KEYS, configService } from '../src/config/config.service.js';
import { SecretUnreadableError } from '../src/config/secret-unreadable.js';
import { SECRET_KEYS, secretsService } from '../src/config/secrets.service.js';
import { encrypt, generateEncryptionKey } from '../src/crypto/index.js';

const keyA = generateEncryptionKey();
const keyB = generateEncryptionKey();
const KEY = SECRET_KEYS.GLOBAL_KB_CONNECTION_STRING;
let row: string | null = null;
const db = {
  execute: async () => [],
  query: {
    systemSecrets: {
      findFirst: async () => (row === null ? undefined : { encryptedValue: row }),
    },
  },
  insert: () => ({ values: () => ({ onConflictDoUpdate: async () => undefined }) }),
  delete: () => ({
    where: () => Object.assign(Promise.resolve(), { returning: async () => [] }),
  }),
} as unknown as Database;

beforeAll(async () => {
  const redis = {
    get: async (name: string) => (name === CONFIG_KEYS.ENCRYPTION_KEY ? keyB : null),
  };
  Object.assign(configService, { redis, initialized: true });
  await secretsService.initialize(db);
});

beforeEach(() => {
  secretsService.clearCache();
  row = null;
  vi.mocked(logger.error).mockClear();
  vi.mocked(logger.warn).mockClear();
});

const warnedFor = (key: string) =>
  vi.mocked(logger.warn).mock.calls.filter(([fields]) => (fields as { key?: string })?.key === key)
    .length;

describe('getOptional on a row the key cannot read', () => {
  it('logs no error and warns once per key, however often the page reads it', async () => {
    row = encrypt(generateEncryptionKey(), keyA);
    for (let i = 0; i < 5; i++) {
      expect(await secretsService.getOptional(KEY)).toEqual({ state: 'unreadable' });
    }
    expect(logger.error).not.toHaveBeenCalled();
    expect(warnedFor(KEY)).toBe(1);
  });

  it('warns again after the row was replaced and then became unreadable again', async () => {
    // The service is a process singleton: start from a readable row, which resets the report.
    row = encrypt(generateEncryptionKey(), keyB);
    await secretsService.getOptional(KEY);
    row = encrypt(generateEncryptionKey(), keyA);
    await secretsService.getOptional(KEY);
    expect(warnedFor(KEY)).toBe(1);
    const value = generateEncryptionKey();
    await secretsService.set(KEY, value);
    row = encrypt(value, keyB);
    expect(await secretsService.getOptional(KEY)).toEqual({ state: 'stored', value });
    row = encrypt(generateEncryptionKey(), keyA);
    await secretsService.getOptional(KEY);
    expect(warnedFor(KEY)).toBe(2);
    expect(logger.error).not.toHaveBeenCalled();
  });

  it('still logs the error when get reads it, as a boot-generated row needs', async () => {
    row = encrypt(generateEncryptionKey(), keyA);
    await expect(secretsService.get(KEY)).rejects.toBeInstanceOf(SecretUnreadableError);
    expect(logger.error).toHaveBeenCalledTimes(1);
  });
});

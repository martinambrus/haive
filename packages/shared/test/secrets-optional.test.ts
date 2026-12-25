import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { Database } from '@haive/database';
import { CONFIG_KEYS, configService } from '../src/config/config.service.js';
import { SecretUnreadableError } from '../src/config/secret-unreadable.js';
import { SECRET_KEYS, secretsService } from '../src/config/secrets.service.js';
import { encrypt, generateEncryptionKey } from '../src/crypto/index.js';
import {
  resolveGlobalKbConnection,
  resolveGlobalKbSettings,
  type GlobalKbSettings,
} from '../src/global-kb/connection.js';

const keyA = generateEncryptionKey();
const keyB = generateEncryptionKey();
const KEY = SECRET_KEYS.GLOBAL_KB_CONNECTION_STRING;
let row: string | null = null;
let failure: Error | null = null;
const db = {
  execute: async () => [],
  query: {
    systemSecrets: {
      findFirst: async () => {
        if (failure) throw failure;
        return row === null ? undefined : { encryptedValue: row };
      },
    },
  },
  delete: () => ({
    where: () => Object.assign(Promise.resolve(), { returning: async () => [] }),
  }),
} as unknown as Database;

beforeAll(async () => {
  const redis = {
    get: async (name: string) =>
      name === CONFIG_KEYS.ENCRYPTION_KEY
        ? keyB
        : name === CONFIG_KEYS.GLOBAL_KB_MODE
          ? 'external'
          : null,
  };
  Object.assign(configService, { redis, initialized: true });
  await secretsService.initialize(db);
});

beforeEach(() => {
  secretsService.clearCache();
  row = null;
  failure = null;
});

describe('getOptional', () => {
  it('reads an absent row', async () => {
    expect(await secretsService.getOptional(KEY)).toEqual({ state: 'absent' });
  });

  it('reads a stored row', async () => {
    const value = generateEncryptionKey();
    row = encrypt(value, keyB);
    expect(await secretsService.getOptional(KEY)).toEqual({ state: 'stored', value });
  });

  it('reads a row another key wrote as unreadable, while get still throws', async () => {
    row = encrypt(generateEncryptionKey(), keyA);
    expect(await secretsService.getOptional(KEY)).toEqual({ state: 'unreadable' });
    await expect(secretsService.get(KEY)).rejects.toBeInstanceOf(SecretUnreadableError);
  });

  it('lets any other error through', async () => {
    failure = new Error('connection lost');
    await expect(secretsService.getOptional(KEY)).rejects.toBe(failure);
  });
});

describe('global KB settings with an unreadable connection string', () => {
  beforeEach(() => {
    row = encrypt(generateEncryptionKey(), keyA);
  });

  it('resolves with the flag instead of rejecting', async () => {
    expect(await resolveGlobalKbSettings()).toMatchObject({
      mode: 'external',
      connectionString: null,
      connectionStringUnreadable: true,
    });
  });

  it('refuses to open the external store with the unreadable-secret error', async () => {
    const settings = await resolveGlobalKbSettings();
    const open = resolveGlobalKbConnection(settings, db);
    await expect(open).rejects.toBeInstanceOf(SecretUnreadableError);
    await expect(open).rejects.toMatchObject({ secretKeys: [KEY] });
  });

  it('opens a typed string although the saved one is unreadable', async () => {
    const settings: GlobalKbSettings = {
      ...(await resolveGlobalKbSettings()),
      connectionString: 'postgres://kb.example/typed',
    };
    const conn = await resolveGlobalKbConnection(settings, db);
    expect(conn.mode).toBe('external');
    await conn.close();
  });
});

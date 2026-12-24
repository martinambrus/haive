import { randomBytes } from 'node:crypto';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Database } from '@haive/database';
import { envelopeEncrypt } from '@haive/shared';
import { CLAUDE_USAGE_OAUTH_SECRET } from '@haive/shared/claude-oauth';

vi.mock('@haive/shared', async (original) => ({
  ...(await original<typeof import('@haive/shared')>()),
  secretsService: { getMasterKek: async () => 'ab'.repeat(32) },
}));

import { providerPlainEnv, resolveProviderSecrets } from '../src/secrets/provider-secrets.js';
import { ClaudeCodeAdapter } from '../src/cli-adapters/claude-code.js';
import type { CliProviderRecord } from '../src/cli-adapters/types.js';
import { readProviderSecretToken } from '../src/usage-window/token-source.js';

const KEK = 'ab'.repeat(32);
const PROVIDER = 'provider-a';
const OTHER_PROVIDER = 'provider-b';
const secret = () => randomBytes(16).toString('hex');
const TOKEN = secret();
const GRANT = secret();
const AUTH = secret();
const BLANK_PROVIDER = 'provider-blank';
const KEY_PROVIDER = 'provider-api-key';
const API_KEY = secret();
const KEPT = secret();

/** Every value a drizzle condition binds, flattened. */
function conditionValues(node: unknown, acc: unknown[] = []): unknown[] {
  if (!node || typeof node !== 'object') return acc;
  if (Array.isArray(node)) {
    for (const n of node) conditionValues(n, acc);
    return acc;
  }
  const obj = node as Record<string, unknown>;
  if ('value' in obj && 'encoder' in obj) acc.push(obj.value);
  const chunks = obj.queryChunks;
  if (Array.isArray(chunks)) for (const c of chunks) conditionValues(c, acc);
  return acc;
}

const rows = [
  { providerId: PROVIDER, secretName: 'CLAUDE_CODE_OAUTH_TOKEN', ...envelopeEncrypt(TOKEN, KEK) },
  { providerId: PROVIDER, secretName: CLAUDE_USAGE_OAUTH_SECRET, ...envelopeEncrypt(GRANT, KEK) },
  { providerId: PROVIDER, secretName: 'ANTHROPIC_AUTH_TOKEN', ...envelopeEncrypt(AUTH, KEK) },
  { providerId: BLANK_PROVIDER, secretName: 'EMPTY_API_KEY', ...envelopeEncrypt('', KEK) },
  { providerId: BLANK_PROVIDER, secretName: 'KEPT_API_KEY', ...envelopeEncrypt(KEPT, KEK) },
  {
    providerId: KEY_PROVIDER,
    secretName: 'CLAUDE_CODE_OAUTH_TOKEN',
    ...envelopeEncrypt(TOKEN, KEK),
  },
  { providerId: KEY_PROVIDER, secretName: 'ANTHROPIC_API_KEY', ...envelopeEncrypt(API_KEY, KEK) },
];
const authModes: Record<string, string> = { [KEY_PROVIDER]: 'api_key' };

let db: Database;
beforeEach(() => {
  const matching = (where: unknown) => {
    const values = conditionValues(where);
    return rows.filter((r) => values.every((v) => v === r.providerId || v === r.secretName));
  };
  db = {
    query: {
      cliProviders: {
        findFirst: async (opts: { where: unknown }) => {
          const id = conditionValues(opts.where)[0] as string;
          return { authMode: authModes[id] ?? 'subscription' };
        },
      },
      cliProviderSecrets: {
        findMany: async (opts: { where: unknown }) => matching(opts.where),
        findFirst: async (opts: { where: unknown }) => matching(opts.where)[0],
      },
    },
  } as unknown as Database;
});

describe('worker-only provider secrets', () => {
  it('leaves the usage grant out of the env-builder resolver and keeps the other secrets', async () => {
    const resolved = await resolveProviderSecrets(db, PROVIDER);
    expect(Object.keys(resolved).includes(CLAUDE_USAGE_OAUTH_SECRET)).toBe(false);
    expect(Object.values(resolved).includes(GRANT)).toBe(false);
    expect(resolved.CLAUDE_CODE_OAUTH_TOKEN === TOKEN).toBe(true);
    expect(resolved.ANTHROPIC_AUTH_TOKEN === AUTH).toBe(true);
  });

  it('still reads the grant and every other secret by name for the poller', async () => {
    expect((await readProviderSecretToken(db, PROVIDER, CLAUDE_USAGE_OAUTH_SECRET)) === GRANT).toBe(
      true,
    );
    expect((await readProviderSecretToken(db, PROVIDER, 'CLAUDE_CODE_OAUTH_TOKEN')) === TOKEN).toBe(
      true,
    );
    expect((await readProviderSecretToken(db, PROVIDER, 'ANTHROPIC_AUTH_TOKEN')) === AUTH).toBe(
      true,
    );
  });

  it('returns null for an absent name and for another provider', async () => {
    expect((await readProviderSecretToken(db, PROVIDER, 'NOT_STORED')) === null).toBe(true);
    expect(
      (await readProviderSecretToken(db, OTHER_PROVIDER, CLAUDE_USAGE_OAUTH_SECRET)) === null,
    ).toBe(true);
    expect(
      (await readProviderSecretToken(db, OTHER_PROVIDER, 'CLAUDE_CODE_OAUTH_TOKEN')) === null,
    ).toBe(true);
  });

  it('gives an API-key row its key only, not a login token it still stores (T721.5)', async () => {
    const resolved = await resolveProviderSecrets(db, KEY_PROVIDER);
    expect(Object.keys(resolved)).toEqual(['ANTHROPIC_API_KEY']);
    expect(resolved.ANTHROPIC_API_KEY === API_KEY).toBe(true);
    expect(
      (await readProviderSecretToken(db, KEY_PROVIDER, 'CLAUDE_CODE_OAUTH_TOKEN')) === TOKEN,
    ).toBe(true);
  });

  it('skips a stored empty value instead of injecting it as an empty variable', async () => {
    const resolved = await resolveProviderSecrets(db, BLANK_PROVIDER);
    expect(Object.keys(resolved).includes('EMPTY_API_KEY')).toBe(false);
    expect(Object.keys(resolved)).toEqual(['KEPT_API_KEY']);
    expect(resolved.KEPT_API_KEY === KEPT).toBe(true);
  });
});

it('T721.5 leaves a plain-env login token out of an API-key row only', () => {
  const envVars = {
    CLAUDE_CODE_OAUTH_TOKEN: TOKEN,
    [CLAUDE_USAGE_OAUTH_SECRET]: GRANT,
    ANTHROPIC_MODEL: 'm',
  };
  expect(providerPlainEnv({ envVars, authMode: 'api_key' })).toEqual({ ANTHROPIC_MODEL: 'm' });
  expect(providerPlainEnv({ envVars, authMode: 'subscription' })).toEqual({
    CLAUDE_CODE_OAUTH_TOKEN: TOKEN,
    ANTHROPIC_MODEL: 'm',
  });
  expect(providerPlainEnv({ envVars: null, authMode: 'api_key' })).toEqual({});
});

it('T721.5 a shell for an API-key row gets the key, not a plain-env login token', () => {
  const provider = {
    name: 'claude-code',
    authMode: 'api_key',
    envVars: { CLAUDE_CODE_OAUTH_TOKEN: TOKEN },
  } as unknown as CliProviderRecord;
  const env = new ClaudeCodeAdapter().buildShellEnv(provider, { ANTHROPIC_API_KEY: API_KEY });
  expect(Object.values(env).includes(TOKEN)).toBe(false);
  expect(env.ANTHROPIC_API_KEY === API_KEY).toBe(true);
});

it('T748.5 omits whitespace secrets and preserves padded real values', async () => {
  const value = ` ${randomBytes(16).toString('hex')}\n`;
  const db = {
    query: {
      cliProviders: { findFirst: async () => ({ authMode: 'subscription' }) },
      cliProviderSecrets: {
        findMany: async () => [
          { secretName: 'BLANK_TOKEN', ...envelopeEncrypt(' \t\n\u00a0', KEK) },
          { secretName: 'REAL_TOKEN', ...envelopeEncrypt(value, KEK) },
        ],
      },
    },
  } as unknown as Database;
  const resolved = await resolveProviderSecrets(db, PROVIDER);
  expect(Object.keys(resolved)).toEqual(['REAL_TOKEN']);
  expect(resolved.REAL_TOKEN === value).toBe(true);
});

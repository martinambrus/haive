import { randomBytes } from 'node:crypto';
import { expect, it, vi } from 'vitest';
import {
  envelopeEncrypt,
  providerKeyDestinations,
  sendsSecretElsewhere,
  isEndpointEnvName,
} from '@haive/shared';
import { MuseCodeAdapter } from '../src/cli-adapters/muse-code.js';
import { MuseAdapter } from '../src/cli-adapters/muse.js';
import { keepsVolumeLogin } from '../src/sandbox/login-destinations.js';
import { providerPlainEnv, resolveProviderSecrets } from '../src/secrets/provider-secrets.js';
import type { CliProviderRecord } from '../src/cli-adapters/types.js';
import type { Database } from '@haive/database';
const kek = randomBytes(32).toString('hex');
vi.mock('@haive/shared', async (original) => ({
  ...(await original<object>()),
  secretsService: { getMasterKek: async () => kek },
}));
const row = (over: Partial<CliProviderRecord> = {}) =>
  ({ id: 'native', name: 'muse-code', authMode: 'api_key', ...over }) as CliProviderRecord;
it.each([
  ['--base-url', 'https://other.invalid'],
  ['--base-url=https://other.invalid'],
  ['--base-url', 'https://one.invalid', '--base-url', 'https://two.invalid'],
  ['-c', 'provider.base_url="https://other.invalid"'],
  ['--config=base_url="https://other.invalid"'],
])('refuses unsupported native endpoint/config arguments %j without exposing values', (...args) => {
  const value = randomBytes(16).toString('hex');
  const a = new MuseCodeAdapter();
  let error: unknown;
  try {
    a.buildCliInvocation(row({ cliArgs: args, envVars: { META_API_KEY: value } }), 'work', {});
  } catch (e) {
    error = e;
  }
  expect(error).toBeInstanceOf(Error);
  expect(String(error)).not.toContain(value);
  expect(String(error)).not.toContain('other.invalid');
});
it('refuses an env/settings conflict before building', () => {
  expect(() =>
    new MuseCodeAdapter().buildCliInvocation(
      row({
        envVars: { META_BASE_URL: 'https://one.invalid' },
        cliArgs: ['-c', 'base_url="https://two.invalid"'],
      }),
      'work',
      {},
    ),
  ).toThrow();
});
it('detects changed META/MUSE endpoints without calling them supported variables', () => {
  for (const name of ['META_BASE_URL', 'MUSE_API_ENDPOINT']) {
    expect(isEndpointEnvName(name, 'muse-code')).toBe(true);
    expect(
      sendsSecretElsewhere(
        providerKeyDestinations('muse-code', {}),
        providerKeyDestinations('muse-code', { [name]: 'https://other.invalid' }),
      ),
    ).toBe(true);
  }
});
it('keeps native volume logins under existing destination labels', () =>
  expect(keepsVolumeLogin('muse-code')).toBe(true));
it('permits only the recorded auth host at runtime; install/CDN hosts are build-only', () => {
  expect(new MuseCodeAdapter().defaultEgressDomains).toEqual(['auth.meta.com']);
});
it.each(['subscription', 'api_key'] as const)(
  'isolates a %s row from foreign keys and host env',
  async (authMode) => {
    const meta = randomBytes(16).toString('hex'),
      foreign = randomBytes(16).toString('hex');
    const provider = row({
      authMode,
      envVars: { META_API_KEY: meta, ANTHROPIC_API_KEY: foreign, CLAUDE_CODE_OAUTH_TOKEN: foreign },
    });
    const db = {
      query: {
        cliProviders: { findFirst: async () => provider },
        cliProviderSecrets: {
          findMany: async () => [
            { secretName: 'META_API_KEY', ...envelopeEncrypt(meta, kek) },
            { secretName: 'ANTHROPIC_API_KEY', ...envelopeEncrypt(foreign, kek) },
          ],
        },
      },
    } as unknown as Database;
    const resolved = await resolveProviderSecrets(db, provider.id);
    expect(resolved).toEqual(authMode === 'api_key' ? { META_API_KEY: meta } : {});
    expect(providerPlainEnv(provider)).toEqual(
      authMode === 'api_key' ? { META_API_KEY: meta } : {},
    );
    const spec = new MuseCodeAdapter().buildCliInvocation(provider, 'work', {
      extraEnv: { META_API_KEY: meta, OPENAI_API_KEY: foreign },
    });
    expect(spec.env.META_API_KEY).toBe(authMode === 'api_key' ? meta : undefined);
    expect(spec.env.OPENAI_API_KEY).toBeUndefined();
    expect(spec.args.join(' ')).not.toContain(meta);
  },
);
it('never sends META_API_KEY to legacy Muse and preserves its Anthropic routing', () => {
  const meta = randomBytes(16).toString('hex'),
    legacy = randomBytes(16).toString('hex');
  const spec = new MuseAdapter().buildCliInvocation(
    row({ name: 'muse', envVars: { META_API_KEY: meta, ANTHROPIC_AUTH_TOKEN: legacy } }),
    'work',
    {},
  );
  expect(spec.env.META_API_KEY).toBeUndefined();
  expect(spec.env.ANTHROPIC_AUTH_TOKEN).toBe(legacy);
  expect(spec.env.ANTHROPIC_BASE_URL).toBe('https://api.meta.ai');
});

it('drops a native key from a different selected provider secret store', async () => {
  const value = randomBytes(16).toString('hex');
  const provider = row({ name: 'muse' });
  const db = {
    query: {
      cliProviders: { findFirst: async () => provider },
      cliProviderSecrets: {
        findMany: async () => [{ secretName: 'META_API_KEY', ...envelopeEncrypt(value, kek) }],
      },
    },
  } as unknown as Database;
  expect(await resolveProviderSecrets(db, provider.id)).toEqual({});
});
it.each(['META_BASE_URL', 'MUSE_API_ENDPOINT', 'ANTHROPIC_BASE_URL'])(
  'refuses a native row holding a stored %s secret before decrypting anything',
  async (name) => {
    const provider = row();
    const db = {
      query: {
        cliProviders: { findFirst: async () => provider },
        cliProviderSecrets: {
          findMany: async () => [
            { secretName: 'META_API_KEY', encryptedValue: 'not-decryptable', encryptedDek: 'x' },
            { secretName: name, encryptedValue: 'not-decryptable', encryptedDek: 'x' },
          ],
        },
      },
    } as unknown as Database;
    await expect(resolveProviderSecrets(db, provider.id)).rejects.toThrow(
      'Muse Code endpoint/config overrides are not verified',
    );
  },
);
it('keeps native default destinations symbolic until model endpoint evidence exists', () => {
  expect(providerKeyDestinations('muse-code', {})).toEqual(['default']);
});

it('refuses open egress and unrecorded task overrides', async () => {
  const { resolveEffectiveEgressDomains, resolveTaskEgressOverride } =
    await import('../src/queues/cli-exec/resolvers.js');
  expect(() =>
    resolveEffectiveEgressDomains({ name: 'muse-code', egressDomains: ['*.meta.ai'] }),
  ).toThrow();
  expect(() =>
    new MuseCodeAdapter().buildCliInvocation(
      row({ networkPolicy: { mode: 'full', domains: [], ips: [] } }),
      'work',
      {},
    ),
  ).toThrow();
  const db = {
    query: {
      tasks: {
        findFirst: async () => ({ metadata: { egress: { mode: 'full', domains: [], ips: [] } } }),
      },
    },
  } as unknown as Database;
  await expect(
    resolveTaskEgressOverride(db, 'task', { mode: 'none', domains: [], ips: [] }, 'muse-code'),
  ).rejects.toThrow();
});

it('detects removing a native endpoint as a destination move', () => {
  expect(
    sendsSecretElsewhere(
      providerKeyDestinations('muse-code', { META_BASE_URL: 'https://other.invalid' }),
      providerKeyDestinations('muse-code', {}),
    ),
  ).toBe(true);
});

import { schema } from '@haive/database';
import { describe, expect, it } from 'vitest';
import {
  canUseMuseCode,
  museCodeAcceptanceUserIdsSchema,
} from '../src/cli-providers/muse-code-availability.js';
import { CLI_PROVIDER_CATALOG } from '../src/cli-providers/catalog.js';
import { cliProviderNameSchema } from '../src/schemas/cli-providers.js';
import { CONFIG_KEYS } from '../src/config/config.service.js';
const owner = '00000000-0000-4000-8000-0000000000a1';
const other = '00000000-0000-4000-8000-0000000000b1';
const read =
  (enabled: string | null, ids = '[]') =>
  async (key: string) =>
    key === CONFIG_KEYS.MUSE_CODE_ENABLED ? enabled : ids;
describe('Muse Code release boundary', () => {
  it('denies empty and wrong owner cohorts', async () => {
    expect(await canUseMuseCode(owner, read('false'))).toBe(false);
    expect(await canUseMuseCode(other, read('false', JSON.stringify([owner])))).toBe(false);
  });
  it('allows the canonical owner cohort with general availability off', async () => {
    expect(await canUseMuseCode(owner.toUpperCase(), read('false', JSON.stringify([owner])))).toBe(
      true,
    );
  });
  it('allows general availability', async () => {
    expect(await canUseMuseCode(owner, read('true'))).toBe(true);
  });
  it.each(['null', '{}', '["bad"]', 'no-json'])(
    'denies malformed list %s even with general availability',
    async (ids) => {
      expect(await canUseMuseCode(owner, read('true', ids))).toBe(false);
    },
  );
  it.each([null, 'yes', 'TRUE', ''])('denies malformed enable value %s', async (value) => {
    expect(await canUseMuseCode(owner, read(value, JSON.stringify([owner])))).toBe(false);
  });
  it('propagates unavailable config and denies invalid owners', async () => {
    const error = Error('offline');
    await expect(
      canUseMuseCode(owner, async () => {
        throw error;
      }),
    ).rejects.toBe(error);
    expect(await canUseMuseCode('bad', read('true'))).toBe(false);
  });
  it('canonicalizes and deduplicates admin list writes', () => {
    expect(museCodeAcceptanceUserIdsSchema.parse([owner.toUpperCase(), owner])).toEqual([owner]);
    expect(museCodeAcceptanceUserIdsSchema.safeParse(['bad']).success).toBe(false);
  });
  it('retains the legacy scale and adds a distinct measured effort menu with high default', () => {
    expect(CLI_PROVIDER_CATALOG.muse.effortScale).toEqual({
      values: ['low', 'medium', 'high', 'xhigh'],
      max: 'xhigh',
    });
    const native = CLI_PROVIDER_CATALOG['muse-code'];
    expect(cliProviderNameSchema.parse(native.name)).toBe('muse-code');
    expect(native.defaultCliArgs).toEqual(['--contributor-mode', 'off']);
    expect(native.effortScale).toEqual({
      values: ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'],
      max: 'high',
    });
    expect(native.supportsMcp).toBe(false);
  });
});

it('keeps catalog, enum, schema and public DTO provider identities equal', () => {
  expect(Object.keys(CLI_PROVIDER_CATALOG).sort()).toEqual(
    [...schema.cliProviderNameEnum.enumValues].sort(),
  );
  expect([...cliProviderNameSchema.options].sort()).toEqual(
    [...schema.cliProviderNameEnum.enumValues].sort(),
  );
});

it.each([CONFIG_KEYS.MUSE_CODE_ENABLED, CONFIG_KEYS.MUSE_CODE_ACCEPTANCE_USER_IDS])(
  'propagates a failed read of %s before parsing config',
  async (failed) => {
    const error = new Error('read outage');
    const reads: string[] = [];
    await expect(
      canUseMuseCode(owner, async (key) => {
        reads.push(key);
        if (key === failed) throw error;
        return 'malformed';
      }),
    ).rejects.toBe(error);
    expect(reads).toEqual([
      CONFIG_KEYS.MUSE_CODE_ENABLED,
      CONFIG_KEYS.MUSE_CODE_ACCEPTANCE_USER_IDS,
    ]);
  },
);

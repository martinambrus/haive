import { describe, expect, it } from 'vitest';
import { configService } from '@haive/shared';
import { withFrozenConfig } from '../src/benchmark/frozen-config.js';

const values = { 'flag.on': 'true', 'num.five': '5', 'plain.text': 'hello' };

describe('frozen capture config', () => {
  it('serves frozen values through get, getFresh, getBoolean and getNumber without Redis', async () => {
    await expect(configService.get('flag.on')).rejects.toThrow('not initialized');
    await withFrozenConfig(values, async () => {
      expect(await configService.get('plain.text')).toBe('hello');
      expect(await configService.getFresh('plain.text')).toBe('hello');
      expect(await configService.getBoolean('flag.on')).toBe(true);
      expect(await configService.getNumber('num.five')).toBe(5);
    });
  });
  it('reports an unknown key after fn even when production swallowed the error', async () => {
    await expect(
      withFrozenConfig(values, async () => {
        try {
          await configService.getBoolean('not.frozen');
        } catch {
          // production tolerant readers swallow config errors
        }
        return 'done';
      }),
    ).rejects.toThrow('Capture config requested unexpected key not.frozen');
  });
  it('restores the original methods after success and after a throw', async () => {
    const get = configService.get;
    const getFresh = configService.getFresh;
    await withFrozenConfig(values, async () => undefined);
    expect(configService.get).toBe(get);
    expect(configService.getFresh).toBe(getFresh);
    await expect(
      withFrozenConfig(values, async () => {
        throw new Error('boom');
      }),
    ).rejects.toThrow('boom');
    expect(configService.get).toBe(get);
    expect(configService.getFresh).toBe(getFresh);
    await expect(
      withFrozenConfig(values, async () => configService.get('missing')),
    ).rejects.toThrow('unexpected key missing');
    expect(configService.get).toBe(get);
    expect(Object.hasOwn(configService, 'get')).toBe(false);
  });
  it('refuses nested use and still restores the outer patch', async () => {
    const get = configService.get;
    await expect(
      withFrozenConfig(values, async () => withFrozenConfig(values, async () => undefined)),
    ).rejects.toThrow('re-entrant');
    expect(configService.get).toBe(get);
    await withFrozenConfig(values, async () => undefined);
  });
});

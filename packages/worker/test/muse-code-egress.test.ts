import { randomBytes } from 'node:crypto';
import { EventEmitter } from 'node:events';
import https from 'node:https';
import { Readable } from 'node:stream';
import { afterEach, expect, it, vi } from 'vitest';
import { createGuardedFetch, EMPTY } from '@haive/shared/egress';
import { resolveEffectiveEgressDomains } from '../src/queues/cli-exec/resolvers.js';

// Exercise the shared provider-probe guard with a fake transport; never open a socket or resolve DNS.
afterEach(() => vi.restoreAllMocks());
it('denies a private host before a provider key can reach the HTTP transport', async () => {
  const request = vi.spyOn(https, 'request').mockImplementation(() => {
    throw new Error('unexpected dial');
  });
  const fetch = createGuardedFetch({ privateAllowlist: () => EMPTY });
  const key = randomBytes(16).toString('hex');
  await expect(
    fetch('https://10.1.2.3', { headers: { Authorization: key } }),
  ).rejects.toMatchObject({ cause: { code: 'ENOTFOUND' } });
  expect(request).not.toHaveBeenCalled();
});
it('rejects a redirect response without sending a key to its destination', async () => {
  const key = randomBytes(16).toString('hex');
  const request = vi.spyOn(https, 'request').mockImplementation(((
    _opts: unknown,
    receive: (r: unknown) => void,
  ) => {
    const child = Object.assign(new EventEmitter(), {
      destroy: vi.fn(),
      end: vi.fn(() =>
        queueMicrotask(() =>
          receive(
            Object.assign(Readable.from([]), {
              statusCode: 302,
              statusMessage: '',
              headers: { location: 'https://other.invalid' },
            }),
          ),
        ),
      ),
    });
    return child;
  }) as unknown as typeof https.request);
  const response = await createGuardedFetch()('https://8.8.8.8', {
    headers: { Authorization: key },
  });
  expect(response.status).toBe(302);
  expect(response.ok).toBe(false);
  expect(request).toHaveBeenCalledTimes(1);
  expect(request.mock.calls[0]?.[0]).toMatchObject({ hostname: '8.8.8.8' });
  await response.body?.cancel();
});

it('resolves the recorded vendor-login host and excludes installer, metadata and artifact hosts', () => {
  const domains = resolveEffectiveEgressDomains({ name: 'muse-code', egressDomains: [] });
  const recordedPurposes = { 'auth.meta.com': 'vendor login (launcher auth_url)' };
  expect(
    domains.map((host) => ({
      host,
      purpose: recordedPurposes[host as keyof typeof recordedPurposes],
    })),
  ).toEqual([{ host: 'auth.meta.com', purpose: 'vendor login (launcher auth_url)' }]);
  for (const host of ['dev.meta.ai', 'api.meta.ai', 'lookaside.facebook.com'])
    expect(domains).not.toContain(host);
});

it.each(['other.invalid', '*.meta.ai', 'api.meta.ai', 'lookaside.facebook.com'])(
  'refuses unrecorded runtime destination %s through the Muse resolver',
  (host) => {
    expect(() =>
      resolveEffectiveEgressDomains({ name: 'muse-code', egressDomains: [host] }),
    ).toThrow();
  },
);

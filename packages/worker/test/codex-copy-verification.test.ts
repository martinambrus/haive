import { expect, it, vi } from 'vitest';
import {
  authSourceLabelRefusal,
  verifyCodexCopyDestinations,
} from '../src/sandbox/codex-copy-verification.js';

const identity = {
  version: 1,
  userVolume: 'verified-scope',
  authMode: 'subscription',
  isolateAuth: false,
};
it.each([
  [identity, null],
  [{ ...identity, extra: 'ignored' }, null],
  [{ userVolume: identity.userVolume, authMode: identity.authMode, isolateAuth: false }, null],
  [{ ...identity, userVolume: 'other' }, 'source_identity_mismatch'],
  [{ ...identity, authMode: 'api_key' }, 'source_identity_mismatch'],
  [{ ...identity, isolateAuth: true }, 'source_identity_mismatch'],
  [{ ...identity, version: 2 }, 'unsupported_source_version'],
  [[], 'source_identity_mismatch'],
  [null, 'source_identity_mismatch'],
])('checks structural source identity (%j)', (label, refusal) => {
  expect(authSourceLabelRefusal(JSON.stringify(label), JSON.stringify(identity))).toBe(refusal);
});
it.each([undefined, '', '{'])('refuses missing or malformed source identity (%s)', (label) => {
  expect(authSourceLabelRefusal(label, JSON.stringify(identity))).toBe('source_identity_mismatch');
});
it.each([
  [['https://api.openai.com'], ['https://api.openai.com'], true],
  [['https://api.openai.com'], ['https://other.invalid'], false],
  [['https://api.openai.com', 'https://other.invalid'], ['https://api.openai.com'], false],
  [['https://api.openai.com'], ['https://api.openai.com', 'https://other.invalid'], false],
  [null, null, true],
] as const)('checks destination coverage both ways (%j, %j)', async (source, copy, allowed) => {
  const volumeLabel = vi.fn(async (name: string) =>
    JSON.stringify(name === 'verified-scope' ? source : copy),
  );
  const result = verifyCodexCopyDestinations(
    { volumeLabel },
    { sourceVolume: 'verified-scope', copyVolume: 'private-copy' },
  );
  if (allowed) await expect(result).resolves.toBeUndefined();
  else await expect(result).rejects.toMatchObject({ code: 'cli_auth_probe_unknown' });
  expect(volumeLabel.mock.calls.map(([name]) => name)).toEqual(['verified-scope', 'private-copy']);
});
it('propagates failed label probes without a default verdict', async () => {
  const error = new Error('probe failed');
  await expect(
    verifyCodexCopyDestinations(
      {
        volumeLabel: async () => {
          throw error;
        },
      },
      { sourceVolume: 'verified-scope', copyVolume: 'private-copy' },
    ),
  ).rejects.toBe(error);
});

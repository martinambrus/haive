import { randomBytes } from 'node:crypto';
import { expect, it } from 'vitest';
import { providerCredentialEnv } from '../src/secrets/provider-secrets.js';

it.each(['Z_AI_API_KEY', 'OLLAMA_API_KEY'])('keeps %s out of native Muse', (name) => {
  const value = randomBytes(16).toString('hex');
  expect(
    providerCredentialEnv({ name: 'muse-code', authMode: 'api_key' }, { [name]: value }),
  ).toEqual({});
  expect(providerCredentialEnv({ name: 'codex', authMode: 'api_key' }, { [name]: value })).toEqual({
    [name]: value,
  });
});

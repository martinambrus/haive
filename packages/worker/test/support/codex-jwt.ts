import { randomBytes } from 'node:crypto';

/** A fresh syntactically valid JWT for the offline account and expiry checks. */
export function codexJwt(account?: string, exp?: number): string {
  const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');
  const payload = {
    exp,
    ...(account ? { 'https://api.openai.com/auth': { chatgpt_account_id: account } } : {}),
  };
  return [encode({ alg: 'RS256' }), encode(payload), randomBytes(18).toString('base64url')].join(
    '.',
  );
}

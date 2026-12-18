/** Env-var names that look like secrets: routed to the encrypted store instead of plaintext
 *  provider env vars (guards against pasting a key in the wrong box). */
export const SECRET_LIKE_ENV_NAME = /KEY|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL/i;

/** cli_provider_secret name holding the JSON-serialized ClaudeOauthTokens minted by the usage
 *  PKCE flow (distinct from CLAUDE_CODE_OAUTH_TOKEN, the setup-token used to RUN claude). Shared
 *  by the api writer (on connect/refresh) and the worker poller (read). Lives here, free of Node
 *  imports, because the browser-facing request schema refuses it as a typed env var. */
export const CLAUDE_USAGE_OAUTH_SECRET = 'CLAUDE_USAGE_OAUTH';

/** Partition env vars into plaintext env vars and secret-like ones (by name), so the caller can
 *  store the latter encrypted rather than as plaintext. */
export function splitSecretLikeEnv(env: Record<string, string>): {
  envVars: Record<string, string>;
  secrets: Record<string, string>;
} {
  const envVars: Record<string, string> = {};
  const secrets: Record<string, string> = {};
  for (const [k, v] of Object.entries(env)) {
    if (SECRET_LIKE_ENV_NAME.test(k)) secrets[k] = v;
    else envVars[k] = v;
  }
  return { envVars, secrets };
}

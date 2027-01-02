/** Env-var names that look like secrets: routed to the encrypted store instead of plaintext
 *  provider env vars (guards against pasting a key in the wrong box). */
export const SECRET_LIKE_ENV_NAME = /KEY|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL/i;

/** Env names whose value chooses where a CLI sends its key, matched by name because CLI builds add
 *  endpoint variables of their own. One is never stored as a secret: the worker merges secrets over
 *  env vars, so it would redirect the key unseen. */
const ENDPOINT_ENV_NAME =
  /^(?:(?:ANTHROPIC|CLAUDE_CODE|Z_AI|OPENAI|CODEX|GOOGLE|GEMINI|CODE_ASSIST|XAI|GROK|AMP)(?:_[A-Z0-9]+)*_(?:URL|ENDPOINT|RESOURCE|SOCKET|BASE)(?:_OVERRIDE)?|AWS_ENDPOINT_URL(?:_[A-Z0-9]+)*)$/;

export function isEndpointEnvName(name: string, providerName?: string): boolean {
  return (
    ENDPOINT_ENV_NAME.test(name) ||
    (providerName === 'muse-code' &&
      /^(?:META|MUSE)(?:_[A-Z0-9]+)*_(?:URL|ENDPOINT|RESOURCE|SOCKET|BASE)(?:_OVERRIDE)?$/.test(
        name,
      ))
  );
}

/** cli_provider_secret name holding the JSON-serialized ClaudeOauthTokens minted by the usage
 *  PKCE flow (distinct from CLAUDE_CODE_OAUTH_TOKEN, the setup-token used to RUN claude). Shared
 *  by the api writer (on connect/refresh) and the worker poller (read). Lives here, free of Node
 *  imports, because the browser-facing request schema refuses it as a typed env var. */
export const CLAUDE_USAGE_OAUTH_SECRET = 'CLAUDE_USAGE_OAUTH';

/** Partition env vars into plaintext env vars and secret-like ones (by name), so the caller can
 *  store the latter encrypted rather than as plaintext. */
export function splitSecretLikeEnv(
  env: Record<string, string>,
  providerName?: string,
): {
  envVars: Record<string, string>;
  secrets: Record<string, string>;
} {
  const envVars: Record<string, string> = {};
  const secrets: Record<string, string> = {};
  for (const [k, v] of Object.entries(env)) {
    if (SECRET_LIKE_ENV_NAME.test(k) && !isEndpointEnvName(k, providerName)) secrets[k] = v;
    else envVars[k] = v;
  }
  return { envVars, secrets };
}

/** Names the docker client process reads for itself. A private value travels in that process's own
 *  environment, so one of these would redirect or reconfigure the client (daemon address, config
 *  and credential-helper lookup, TLS, PATH, proxy, ssh transport, loader) instead of reaching the
 *  container. Prefix and exact lists are the documented client environment plus the process-level
 *  names it inherits behaviour from; proxy names are matched without case. */
const DOCKER_CLIENT_ENV_PREFIX = /^(DOCKER_|XDG_|LD_)/;
const DOCKER_CLIENT_ENV_EXACT = new Set([
  'PATH',
  'HOME',
  'TMPDIR',
  'SSH_AUTH_SOCK',
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'NO_PROXY',
  'ALL_PROXY',
  'GODEBUG',
  'SSL_CERT_FILE',
  'SSL_CERT_DIR',
]);
export const isDockerClientEnvName = (name: string): boolean =>
  DOCKER_CLIENT_ENV_PREFIX.test(name) || DOCKER_CLIENT_ENV_EXACT.has(name.toUpperCase());

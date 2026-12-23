type DsnSurface = 'input' | 'stored-rag' | 'stored-global-kb';

type RefusedParameter = 'sslrootcert' | 'sslcert' | 'sslkey' | 'host';

/** Reviewed against postgres.js 4.3.0's parsed options and consumed DSN selectors.
 * Includes programmatic options so any parser expansion requires a security review;
 * certificates disappear before sql.options is returned. The compatibility test
 * compares this inventory with the installed parser, including those consumed keys.
 * require_auth selects authentication methods; it reads no files and changes no dial target.
 * user, password and dbname override the URL's own login and database, as libpq reads them;
 * they read no files and change no dial target. */
export const USER_POSTGRES_DSN_KNOWN_OPTIONS = [
  'backoff',
  'cancel_timeout',
  'channel_binding',
  'connect_timeout',
  'connection',
  'database',
  'dbname',
  'debug',
  'eager_types',
  'fetch_types',
  'host',
  'idle_timeout',
  'infer',
  'keep_alive',
  'max',
  'max_lifetime',
  'max_pipeline',
  'min',
  'no_subscribe',
  'onclose',
  'onnotice',
  'onnotify',
  'onparameter',
  'onread',
  'open',
  'parameters',
  'parsers',
  'pass',
  'passfile',
  'password',
  'path',
  'port',
  'prepare',
  'publications',
  'query_timeout',
  'queue_timeout',
  'require_auth',
  'resolve',
  'scheduler',
  'serializers',
  'shared',
  'shared_types',
  'slot',
  'socket',
  'ssl',
  'sslcert',
  'sslkey',
  'sslmode',
  'sslnegotiation',
  'sslrootcert',
  'target_session_attrs',
  'timers',
  'transform',
  'types',
  'unref_sockets',
  'user',
] as const;

export class UserPostgresDsnError extends Error {
  readonly code = 'user_postgres_dsn_refused';
  constructor(
    readonly parameter: RefusedParameter,
    surface: DsnSurface = 'input',
  ) {
    const guidance =
      surface === 'stored-rag'
        ? 'Update the connection string in onboarding step 04 (Tooling and infrastructure) without this parameter.'
        : surface === 'stored-global-kb'
          ? 'Ask an admin to replace the saved connection string in Settings > Global KB without this parameter.'
          : 'Remove the parameter and try again.';
    super(`PostgreSQL connection parameter "${parameter}" is not allowed. ${guidance}`);
    this.name = 'UserPostgresDsnError';
  }
}

/** Reject local resources before postgres.js parses a user/repository DSN. Do not
 * strip parameters: that would silently change the requested TLS policy.
 * Keep this tail/authority split aligned with postgres.js parseUrl, which accepts
 * multi-host authorities and unescaped @ in passwords that WHATWG URL rejects. */
export function assertUserPostgresDsn(dsn: string, surface: DsnSurface = 'input'): void {
  const rest = dsn.slice(dsn.indexOf('://') + 3);
  const end = rest.search(/[/?]/);
  const authority = end === -1 ? rest : rest.slice(0, end);
  let tail: URL;
  try {
    tail = new URL('postgres://x' + (end === -1 ? '' : rest.slice(end)));
  } catch {
    throw new Error('Invalid PostgreSQL connection string');
  }
  for (const parameter of ['sslrootcert', 'sslcert', 'sslkey'] as const) {
    // Presence matters even for empty, duplicated, or "system" values.
    if (tail.searchParams.has(parameter)) throw new UserPostgresDsnError(parameter, surface);
  }
  // The driver's query reduction keeps the last value. Query hosts are already
  // URL-decoded; authority hosts get one forgiving decode in parseUrl.
  const queryHosts = tail.searchParams.getAll('host');
  const queryHost = queryHosts.at(-1);
  let host = authority.slice(authority.lastIndexOf('@') + 1);
  if (queryHost) {
    host = queryHost;
  } else {
    // Match the driver's decode per comma-separated target, including malformed
    // escapes in one target alongside a valid encoded slash in another.
    host = host
      .split(',')
      .map((target) => {
        try {
          return decodeURIComponent(target);
        } catch {
          return target;
        }
      })
      .join(',');
  }
  if (host.includes('/')) throw new UserPostgresDsnError('host', surface);
}

/** Probe responses never carry driver messages: parser, TLS and server errors
 * can name local files even when no SQL parameters were bound. */
export function userPostgresErrorMessage(err: unknown): string {
  if (err instanceof UserPostgresDsnError) {
    return err.message;
  }
  const code = err && typeof err === 'object' && 'code' in err ? err.code : undefined;
  if (code === 'ECONNREFUSED') return 'PostgreSQL connection refused';
  if (code === 'ENOTFOUND' || code === 'EAI_AGAIN') return 'PostgreSQL host could not be resolved';
  if (code === 'CONNECT_TIMEOUT' || code === 'ETIMEDOUT' || code === 'GLOBAL_KB_DEADLINE')
    return 'PostgreSQL connection timed out';
  if (code === '28P01' || code === '28000') return 'PostgreSQL authentication failed';
  return 'PostgreSQL connection failed';
}

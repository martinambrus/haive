import { z } from 'zod';

/**
 * A URL git may be pointed at.
 *
 * `z.string().url()` is NOT sufficient on its own, and that is the whole reason
 * this exists. It delegates to the WHATWG URL parser, which accepts any scheme
 * — MEASURED, it accepts `file:///etc/passwd`, `ext::sh -c whoami` and
 * `javascript:alert(1)` without complaint.
 *
 * `file:` is the one that matters. MEASURED on the dev stack:
 * `git ls-remote file:///tmp/src` succeeds against any readable repository on
 * the worker's filesystem, and EVERY user's repositories live under one shared
 * volume at `/var/lib/haive/repos/<userId>/<repoId>`. A remote of
 * `file:///var/lib/haive/repos/<someone else>/<repo>` therefore fetches another
 * account's work into your own, and the plan pull then reconciles that
 * repository's committed `.haive-data/plan.json` into your plan. Nothing about
 * that is a network operation, so no firewall or credential check sees it.
 *
 * `ext:` — git's "run this command as the transport" scheme — is refused by git
 * itself with `fatal: transport 'ext' not allowed`, verified with
 * `protocol.ext.allow` unset, so it is not the hole it first looks like. It is
 * excluded here anyway: relying on a default in another tool for a property this
 * one depends on is exactly the sort of thing that changes without notice.
 *
 * An ALLOWLIST rather than a deny-list, because the set of things git can be
 * asked to do keeps growing and a deny-list only ever covers what was known when
 * it was written.
 *
 * `https` is what the product actually supports end to end — every `git_*`
 * repository source is https, and the stored credential is a username/password
 * pair that only an http(s) credential helper can supply. `ssh` is allowed
 * because a key-based remote is a legitimate setup handled outside Haive, and
 * `http` because a self-hosted server on a LAN without TLS is a real thing. The
 * anonymous `git://` protocol is deliberately absent: it is unauthenticated and
 * unencrypted, nothing in the product references it, and no stored repository
 * uses it.
 *
 * The host must also read the same to WHATWG and to git's transports. curl dials
 * the raw authority text, so `http://public.example\@10.0.0.5/` (WHATWG host
 * `public.example`, curl host 10.0.0.5 — MEASURED) would let a remote pass the
 * worker's owner guard with one host and connect to another. A value holding
 * whitespace or a control character, or whose raw host differs from the parsed
 * one (IDN, percent-encoded or short IPv4 forms included), is refused.
 */
const ALLOWED_GIT_URL_SCHEMES = new Set(['https:', 'http:', 'ssh:']);

// Git treats a leading <transport>:: as a remote helper, even when it resembles scp.
// Colons later in an ordinary URL/scp path retain their existing meaning.
const REMOTE_HELPER_SYNTAX = /^[^/:]+::/;

/** A user in an scp-style address. Must START alphanumeric, which is what keeps
 *  a leading `-` out — an argument that begins with a dash can be read as an
 *  option by whatever it is handed to. */
const SCP_USER = '[A-Za-z0-9][A-Za-z0-9._~+-]*';
/** One hostname label: alphanumeric at both ends, hyphens only inside. Excludes
 *  `/` and `:` by construction, so `foo/bar:baz` cannot pass as a host, and
 *  excludes `=` and a leading `-`, so `-oProxyCommand=sh` cannot become an ssh
 *  option. */
const SCP_HOST_LABEL = '[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?';
const SCP_LIKE = new RegExp(
  `^(?:(${SCP_USER})@)?(${SCP_HOST_LABEL}(?:\\.${SCP_HOST_LABEL})*):(.+)$`,
);

export interface ScpLikeGitUrl {
  user: string | null;
  host: string;
  /** Verbatim, and NOT rewritten into a URL path. In scp-style a path without a
   *  leading slash is relative to the remote user's home; `ssh://host/path` is
   *  absolute. Normalising one into the other silently changes which repository
   *  is meant, so the address is stored exactly as typed and handed to git. */
  path: string;
}

/**
 * Parse `[user@]host:path`, or null if it is not that.
 *
 * The caller must already have established there is no `://` in the string —
 * that is git's OWN test for "this is a URL, not an scp-style address", and
 * using the same one is what stops this validator and git disagreeing about
 * which of the two a string is.
 */
export function parseScpLikeGitUrl(value: string): ScpLikeGitUrl | null {
  if (REMOTE_HELPER_SYNTAX.test(value)) return null;
  const m = SCP_LIKE.exec(value);
  if (!m) return null;
  const user = m[1] ?? null;
  const host = m[2]!;
  // STRICTER THAN GIT, deliberately. git imposes nothing here, so `javascript:
  // alert(1)` and `data:text/plain,hi` are addresses to a host called
  // "javascript" or "data" as far as it is concerned — inert, since neither
  // resolves, but a URL validator that accepts them is one nobody can read and
  // trust. A real scp address carries a user (`git@…`) or a dotted host
  // (`github.com:…`); a bare `word:rest` is far likelier to be a mistyped URL.
  // The cost is one documented case — a single-label LAN host with no user must
  // be written `ssh://gitserver/repo.git` — and the message says so.
  if (!user && !host.includes('.')) return null;
  return { user, host, path: m[3]! };
}

/** git's own rule for telling a URL from an scp-style address. */
function looksLikeUrl(value: string): boolean {
  return value.includes('://');
}

function ambiguousAuthority(text: string, at: number): boolean {
  return at >= 0 && /[?#]/.test(text.slice(0, at));
}

// Local paths and source maps can include package names such as @scope/pkg.
const SOURCE_MAP_SCHEMES = new Set(['vite:', 'rollup:', 'esbuild:', 'turbopack:']);

function mayCarryUserinfo(protocol: string, authority: string): boolean {
  if (protocol === 'file:' || protocol === 'webpack:') return false;
  return !!authority || protocol === 'git:' || ALLOWED_GIT_URL_SCHEMES.has(protocol);
}

// URL hosts can contain underscores. The scp-style grammar stays stricter.
const URL_HOST_LABEL = '[a-zA-Z0-9_](?:[a-zA-Z0-9_-]*[a-zA-Z0-9_])?';
const DOTTED_HOST = new RegExp(`^${URL_HOST_LABEL}(?:\\.${URL_HOST_LABEL})+\\.?$`);

function credentialPrefix(authority: string): boolean {
  // A password before an @ is userinfo already, so a later @ can still end it.
  const at = authority.indexOf('@');
  if (at >= 0) return authority.slice(0, at).includes(':');
  return /^[^:\s]*:(?!\d*$)\S*$/.test(authority);
}

function plainHost(authority: string): boolean {
  // A login alone does not turn a path @ into a password delimiter.
  const at = authority.lastIndexOf('@');
  if (at >= 0 && authority.slice(0, at).includes(':')) return false;
  const host = authority.slice(at + 1).replace(/:\d*$/, '');
  if (host.startsWith('[')) {
    return /^\[[\da-f:.]+\]$/i.test(host) && URL.canParse(`http://${host}`);
  }
  if (/^[\d.]+$/.test(host)) {
    const octets = host.split('.');
    return (
      octets.length === 4 && octets.every((part) => /^\d{1,3}$/.test(part) && Number(part) <= 255)
    );
  }
  return host.toLowerCase() === 'localhost' || DOTTED_HOST.test(host);
}

// A numeric version is a common ref. Only treat decimal labels as an IP when
// all four octets are present, including when a root dot follows the last one.
function secondHost(word: string): boolean {
  const name = word.replace(/\.$/, '');
  if (/^[\d.]+$/.test(name)) return plainHost(name);
  if (!plainHost(word)) return false;
  if (word.startsWith('[')) return true;
  if (/(?:^|\.)0x/i.test(name) && URL.canParse('http://' + name)) return true;
  return /[a-z]/i.test(name.slice(name.lastIndexOf('.') + 1));
}

/** Inspect the original spelling before a parser or binding helper drops the suffix.
 * Git ends the authority at the first slash, question mark or hash. A later @
 * can terminate a split credential even if the authority already contains one. */
export function hasAmbiguousGitUserinfo(value: string): boolean {
  const scheme = value.indexOf('://');
  if (scheme < 0) return false;
  const rest = value.slice(scheme + 3);
  const end = rest.search(/[/?#]/);
  if (end < 0 || !rest.includes('@', end)) return false;
  const authority = rest.slice(0, end);
  const protocol = value.slice(0, scheme + 1).toLowerCase();
  if (!mayCarryUserinfo(protocol, authority)) return false;
  // A named source map can contain scoped packages. Keep checking explicit
  // userinfo and port syntax even when the scheme belongs to a bundler.
  if (
    SOURCE_MAP_SCHEMES.has(protocol) &&
    /^[\w.-]+$/.test(authority) &&
    rest[end] === '/' &&
    /\/(?:node_modules\/|@[\w.-]+\/|[\w.-]+@\d)/.test(rest.slice(end).split(/[?#]/, 1)[0]!)
  )
    return false;
  // Without a path boundary, even a dotted username and numeric password
  // prefix look exactly like a host and port followed by a query or fragment.
  if (rest[end] !== '/') return true;
  if (!plainHost(authority)) return true;
  // Check before dropping a query or fragment so a withheld identity stays
  // protected when it is saved. Numeric version labels alone are ordinary refs.
  if (!/:\d*$/.test(authority)) return false;
  const suffix = rest.slice(end);
  const query = suffix.search(/[?#]/);
  const pathEnd = query < 0 ? suffix.length : query;
  for (const match of suffix.matchAll(/@(\[[\da-f:.]+\]|[\w.-]+)/gi)) {
    const word = match[1]!;
    const after = match.index + match[0].length;
    if (after <= pathEnd) {
      // Only a final file can have an image scale suffix. The same spelling
      // before a slash can be the host of a split credential.
      if (
        after === pathEnd &&
        /[\w.-]/.test(suffix[match.index - 1]!) &&
        /^\d+x\.(?:png|jpe?g|gif|webp|avif|svg)$/i.test(word)
      )
        continue;
      // A prerelease or a pnpm peer suffix belongs to the package version.
      // Keep checking each later @ independently, including in the query.
      if ((after === pathEnd || suffix[after] === '/') && /^v?\d+\.\d+\.\d+-[\w-]+$/i.test(word))
        continue;
      if (
        suffix[after] === '@' &&
        /\d/.test(suffix[after + 1] ?? '') &&
        /^\d+\.\d+\.\d+_[\w-]+$/.test(word)
      )
        continue;
    }
    if (secondHost(word)) return true;
  }
  return false;
}

export function isAllowedGitRemoteUrl(value: string): boolean {
  return !hasAmbiguousGitUserinfo(value) && isAllowedGitTransportUrl(value);
}

/** Existing remotes retain the network and host checks they passed when saved.
 * Requiring the new credential spelling here would strand their fetches and pushes. */
export function isAllowedGitTransportUrl(value: string): boolean {
  if (/[\s\x00-\x1f\x7f]/.test(value) || REMOTE_HELPER_SYNTAX.test(value)) return false;
  if (looksLikeUrl(value)) {
    let parsed: URL;
    try {
      parsed = new URL(value);
    } catch {
      return false;
    }
    const authority = value.slice(value.indexOf('://') + 3).split(/[/?#]/)[0]!;
    // WHATWG strips controls and treats backslashes as delimiters; Git's transports do not.
    if (/[\\\x00-\x20\x7f]/.test(authority)) return false;
    const host = authority
      .slice(authority.lastIndexOf('@') + 1)
      .replace(/:\d*$/, '')
      .replace(/^\[|\]$/g, '')
      .toLowerCase();
    if (host !== parsed.hostname.replace(/^\[|\]$/g, '').toLowerCase()) return false;
    // A host is required for the same reason `file:` is excluded: a scheme that
    // parses but names no server is not pointing at a remote.
    return ALLOWED_GIT_URL_SCHEMES.has(parsed.protocol) && parsed.hostname.length > 0;
  }
  // scp-style is ssh, which is already an allowed scheme — this is the same
  // permission written the way people actually type it.
  return parseScpLikeGitUrl(value) !== null;
}

/** A Git credential is bound to a host, independently of its optional forge provider. */
export function credentialFitsGitRemote(
  credential: { host: string },
  remote: string | null | undefined,
): boolean {
  if (!remote || !isAllowedGitTransportUrl(remote)) return false;
  const host = credential.host?.trim().toLowerCase();
  if (!host) return false;
  if (!remote.includes('://'))
    return parseScpLikeGitUrl(remote)?.host.toLowerCase() === host.replace(/:\d+$/, '');
  try {
    const url = new URL(remote);
    return url.protocol === 'ssh:'
      ? url.hostname.toLowerCase() === host.replace(/:\d+$/, '')
      : url.host.toLowerCase() === host.replace(url.protocol === 'https:' ? /:443$/ : /:80$/, '');
  } catch {
    return false;
  }
}

/** Only HTTP transports use username/password helpers. Pin protocol and port as well as hostname. */
export function gitCredentialTarget(
  remote: string | null | undefined,
): { protocol: string; host: string } | null {
  if (!remote || !isAllowedGitTransportUrl(remote) || !/^https?:\/\//i.test(remote)) return null;
  const url = new URL(remote);
  // Unlike URL.host, Git's credential protocol keeps an explicitly written default port.
  const authority = remote.slice(remote.indexOf('://') + 3).split(/[/?#]/)[0]!;
  const host = authority.slice(authority.lastIndexOf('@') + 1).toLowerCase();
  return { protocol: url.protocol.slice(0, -1), host };
}

// A malformed URL also falls back to its scheme. Only this marker asks the user to repair a credential.
const WITHHELD = ' [withheld]';

function withheldGitUrl(url: string): string {
  return (url.match(/^[a-zA-Z][a-zA-Z0-9+.-]*:/)?.[0] ?? '(unparseable URL)') + WITHHELD;
}

export function isWithheldGitUrl(value: string | null | undefined): boolean {
  return (
    !!value &&
    value.endsWith(WITHHELD) &&
    /^[a-z][a-z0-9+.-]*:$/i.test(value.slice(0, -WITHHELD.length))
  );
}

/** Remove URL credentials from display/persistence. Transport keeps a non-secret SSH login
 *  and the original address shape; diagnostics also omit query/fragment and malformed userinfo. */
export function redactGitUrl(url: string, forTransport = false): string {
  if (forTransport) {
    if (!url.includes('://')) return url;
    try {
      const parsed = new URL(url);
      if (!parsed.password && (parsed.protocol === 'ssh:' || !parsed.username)) return url;
      const start = url.indexOf('://') + 3;
      const authority = url.slice(start).split(/[/?#]/)[0]!;
      const at = authority.lastIndexOf('@');
      if (at < 0) return url;
      // Slice the original spelling: URL.toString() drops explicit default ports,
      // but Git includes them in its credential challenge. SSH's login is identity.
      const login = parsed.protocol === 'ssh:' ? authority.slice(0, at).split(':')[0] + '@' : '';
      return url.slice(0, start) + login + url.slice(start + at + 1);
    } catch {
      return url.match(/^[a-zA-Z][a-zA-Z0-9+.-]*:/)?.[0] ?? '(unparseable URL)';
    }
  }
  let safe = url;
  if (safe.includes('://')) {
    const schemeOnly = () => url.match(/^[a-zA-Z][a-zA-Z0-9+.-]*:/)?.[0] ?? '(unparseable URL)';
    try {
      const start = safe.indexOf('://') + 3;
      if (hasAmbiguousGitUserinfo(safe)) return withheldGitUrl(safe);
      const authority = safe.slice(start).split(/[/?#]/, 1)[0]!;
      const at = authority.lastIndexOf('@');
      // file URLs cannot carry userinfo; retain the scheme-only malformed fallback.
      if (at >= 0 && /^file:/i.test(safe)) return 'file:';
      const parsed = new URL(at >= 0 ? safe.slice(0, start) + safe.slice(start + at + 1) : safe);
      parsed.username = '';
      parsed.password = '';
      parsed.search = '';
      parsed.hash = '';
      if (!parsed.hostname && !parsed.pathname.startsWith('/')) {
        // Opaque URLs have no authority for URL to separate from userinfo.
        const start = safe.indexOf('://') + 3;
        const at = safe.lastIndexOf('@');
        if (at >= start && ambiguousAuthority(safe, at)) return schemeOnly();
        if (at >= start) safe = safe.slice(0, start) + safe.slice(at + 1);
        safe = safe.split(/[?#]/)[0]!;
      } else {
        safe = parsed.toString();
      }
    } catch {
      // A malformed authority cannot be redacted reliably; keep only its scheme.
      return schemeOnly();
    }
  } else {
    const at = safe.lastIndexOf('@');
    if (ambiguousAuthority(safe, at)) return '(unparseable URL)';
    safe = safe.slice(at + 1).split(/[?#]/)[0]!;
  }
  return safe;
}

/** Non-secret identity saved in approvals and PR stamps. Keep Git's authority spelling
 *  and SSH login without carrying query or fragment values into state. */
export function gitRemoteIdentity(url: string): string {
  return redactGitUrl(url, true).split(/[?#]/)[0]!;
}

/** A response value that may be edited and saved as a Git remote. Valid SSH
 *  addresses keep their login and spelling; malformed legacy values still use
 *  conservative display redaction rather than transport's schemeless passthrough. */
export function redactEditableGitUrl(url: string): string {
  return !hasAmbiguousGitUserinfo(url) && isAllowedGitTransportUrl(url)
    ? gitRemoteIdentity(url)
    : redactGitUrl(url);
}

/** Find the first letter-led scheme in one forward pass. Retrying a greedy
 *  scheme regex at every letter makes a long scheme-free word quadratic. */
function findUrlScheme(
  text: string,
  from: number,
): { start: number; authorityStart: number } | null {
  let start = -1;
  for (let index = from; index < text.length; index++) {
    const code = text.charCodeAt(index);
    const letter = (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
    if (letter) {
      if (start < 0) start = index;
    } else if ((code >= 48 && code <= 57) || code === 43 || code === 45 || code === 46) {
      // Digits and +.- may continue a scheme, but cannot start one.
    } else {
      if (start >= 0 && text.startsWith('://', index)) {
        return { start, authorityStart: index + 3 };
      }
      start = -1;
    }
  }
  return null;
}

// An open span alone cannot distinguish a token from a host or a dotted
// login and numeric password from a host and port. Keep the mention exception
// to short names without digits and local or reserved example targets.
function commandHost(authority: string): boolean {
  return (
    /^[a-z][a-z-]{0,22}$/i.test(authority) ||
    /^(?:localhost|[a-z][a-z-]{0,22}\.(?:test|example)):\d{1,5}$/i.test(authority)
  );
}

// A quote inside a credential can match the one Git put around the address.
// In that case require another closing quote on the next word, so a contact
// following a complete quoted URL stays separate.
function afterQuote(
  text: string,
  start: number,
  end: number,
  inCommand: boolean,
): number | undefined {
  const quote = text[end];
  if (!quote || !/['"`]/.test(quote)) return undefined;
  let next = end + 1;
  while (text[next] === ' ' || text[next] === '\t') next++;
  if (next === end + 1) return undefined;
  if (text[start - 1] === quote) {
    let close = next;
    while (close < text.length && !/[\s'"`]/.test(text[close]!)) close++;
    if (close === next || text[close] !== quote) return undefined;
  } else if (quote === '`' && text[next] === '@' && inCommand) {
    // A bare mention after a backtick-quoted command belongs to the prose.
    // Keep checking a possible host followed by a path.
    let stop = next + 1;
    while (stop < text.length && /[\w-]/.test(text[stop]!)) stop++;
    if (stop > next + 1 && (stop === text.length || /\s/.test(text[stop]!))) return undefined;
  }
  return next;
}

/** Diagnostic output can contain several URLs; use the same userinfo policy for each one. */
export function redactGitText(text: string): string {
  let output = '';
  let cursor = 0;
  let scanned = 0;
  let openBacktick = -1;
  for (let match = findUrlScheme(text, cursor); match; match = findUrlScheme(text, cursor)) {
    const { start, authorityStart } = match;
    // A previous URL may have opened or closed a span. Count each backtick
    // once, including delimiters consumed while withholding a split address.
    for (; scanned < start; scanned++) {
      const c = text[scanned];
      if (c === '\r' || c === '\n') openBacktick = -1;
      else if (c === '`') openBacktick = openBacktick < 0 ? scanned : -1;
    }
    const delimiter = text.slice(authorityStart).search(/[\s'"<>`]/);
    let end = delimiter < 0 ? text.length : authorityStart + delimiter;
    const first = text.slice(start, end);
    // A path or a plain host establishes a boundary. Otherwise the next word
    // can finish a split credential, but later prose belongs to the diagnostic.
    const rest = text.slice(authorityStart, end);
    const authority = rest.split(/[?#]/, 1)[0]!;
    const protocol = text.slice(start, authorityStart - 2).toLowerCase();
    const boundary = text[end] ?? '';
    const isHost = plainHost(authority);
    const nextWord =
      !isHost || /[:@]/.test(authority)
        ? afterQuote(text, start, end, openBacktick >= cursor && commandHost(authority))
        : undefined;
    const splitQuote = nextWord !== undefined;
    // With no space after a delimiter even a host-shaped prefix
    // (`user.name:123>...@host`) may be userinfo.
    if (
      !rest.includes('/') &&
      mayCarryUserinfo(protocol, authority) &&
      (!isHost || splitQuote || /[<>`]/.test(boundary))
    ) {
      let ordinaryAuthority = false;
      try {
        const url = new URL(first);
        ordinaryAuthority = !!url.hostname && !url.username && !url.password;
      } catch {
        // An invalid authority is ambiguous: look for its @ before accepting a cut.
      }
      // Git can replace a password with URL-invalid text. Even a parseable
      // prefix may be the first word of a credential. A closing quote or
      // bracket around an ordinary URL still separates it from prose.
      if (!ordinaryAuthority || splitQuote || /[ \t<>`]/.test(boundary)) {
        const tail = text.slice(end);
        // Keep a quoted, malformed password private even when it wraps onto
        // a second line. Its closing quote bounds it without looking for an @.
        const wrapped =
          !ordinaryAuthority && text[start - 1] === "'" && /^[^:@]+:[^@]+$/.test(authority)
            ? /^['"<>`]?(?:\r\n?|\n)[^\s'"]+(?=')/.exec(tail)
            : null;
        if (wrapped) {
          end += wrapped[0].length;
        } else if (!ordinaryAuthority && credentialPrefix(authority)) {
          // `label:text` with a non-numeric text is neither a host nor host:port,
          // so it can only open userinfo: its @ may follow after any whitespace.
          const next = findUrlScheme(text, end);
          const slash = text.indexOf('/', end);
          const bound = Math.min(slash < 0 ? text.length : slash, next?.start ?? text.length);
          const relativeAt = text.slice(end, bound).lastIndexOf('@');
          if (relativeAt >= 0) {
            const at = end + relativeAt;
            const suffixEnd = text.slice(at + 1).search(/[\s'"<>`]/);
            end = suffixEnd < 0 ? text.length : at + 1 + suffixEnd;
          }
        } else {
          const from = splitQuote ? nextWord : end;
          const continuation = splitQuote
            ? /^[^\s/]*/
            : ordinaryAuthority
              ? /^[ \t]?[^\s/'"]*/
              : /^['"<>`]?[ \t]?[^\s/]*/;
          const relativeAt = continuation.exec(text.slice(from))![0].lastIndexOf('@');
          if (relativeAt >= 0) {
            const at = from + relativeAt;
            const suffixEnd = text.slice(at + 1).search(/[\s'"<>`]/);
            end = suffixEnd < 0 ? text.length : at + 1 + suffixEnd;
          }
        }
      }
    }
    const candidate = text.slice(start, end);
    output +=
      text.slice(cursor, start) +
      (/\s/.test(candidate) ? withheldGitUrl(candidate) : redactGitUrl(candidate));
    cursor = end;
  }
  return output + text.slice(cursor);
}

export const GIT_CREDENTIAL_ENCODING_MESSAGE =
  'Percent-encode the credential in the Git address. Use %3F for ?, %23 for # and %2F for /.';

const gitAddress = z.string().trim().min(1).max(2048);

const INVALID_GIT_REMOTE =
  'must be an https, http or ssh URL, or an scp-style address with a user or a ' +
  'dotted host (git@github.com:owner/repo.git). A local file:// path is not a ' +
  'remote; for a single-word host write ssh://host/path. ' +
  'Write the host as a URL parser prints it (e.g. punycode for a non-ASCII name).';

export const gitTransportUrlSchema = gitAddress
  .refine(isAllowedGitTransportUrl, { message: INVALID_GIT_REMOTE })
  .transform((value) => redactGitUrl(value, true));

/** A split password can look like an invalid port or an empty authority.
 * Keep independent transport failures on their own repair path. */
export function needsGitCredentialEncoding(value: string): boolean {
  if (!hasAmbiguousGitUserinfo(value) || /[\s\x00-\x1f\x7f]/.test(value)) return false;
  const scheme = value.indexOf('://');
  if (!ALLOWED_GIT_URL_SCHEMES.has(value.slice(0, scheme + 1).toLowerCase())) return false;
  const authority = value.slice(scheme + 3).split(/[/?#]/, 1)[0]!;
  if (authority.includes('\\')) return false;
  // In user:pa/ss@host the apparent port is part of the password.
  const colon = authority.indexOf(':');
  const splitPassword =
    colon > 0 &&
    !authority.startsWith('[') &&
    !authority.includes('@') &&
    /\D/.test(authority.slice(colon + 1));
  return !authority || splitPassword || isAllowedGitTransportUrl(value);
}

export function gitCredentialEncodingMessage(value: string): string | null {
  if (!needsGitCredentialEncoding(value)) return null;
  // Offer path advice only if that edit alone makes the remote acceptable.
  const start = value.indexOf('://') + 3;
  const beforeSuffix = value.slice(start).split(/[?#]/, 1)[0]!;
  const slash = beforeSuffix.indexOf('/');
  if (slash >= 0 && beforeSuffix.includes('@', slash)) {
    const encoded =
      value.slice(0, start + slash) +
      beforeSuffix.slice(slash).replaceAll('@', '%40') +
      value.slice(start + beforeSuffix.length);
    if (isAllowedGitRemoteUrl(encoded))
      return GIT_CREDENTIAL_ENCODING_MESSAGE + ' For an @ in the path, use %40.';
  }
  return GIT_CREDENTIAL_ENCODING_MESSAGE;
}

export const gitRemoteUrlSchema = gitAddress
  .refine(isAllowedGitRemoteUrl, {
    error: ({ input }) =>
      (typeof input === 'string' && gitCredentialEncodingMessage(input)) || INVALID_GIT_REMOTE,
  })
  .transform((value) => redactGitUrl(value, true));

/* MEASURED against git 2.54.0, which is what decides whether any of this is
 * right:
 *   file:///tmp/src   reads the local repository        -> must stay blocked
 *   /tmp/src          reads the local repository        -> must stay blocked
 *   file:/tmp/src     "cannot run ssh" (host "file")    -> inert; rejected here
 *                                                          anyway, having neither
 *                                                          a user nor a dotted host
 *   tmp/src           "does not appear to be a git repository"
 * The middle case is why the split is on `://` rather than on a scheme list of
 * this module's own devising: git resolves a schemeless colon form as a HOST, so
 * keying on anything else would let the two disagree about what a string means. */

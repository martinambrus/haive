/** The committed-secret scanner's pure text rules, shared by discovery and evidence sinks. */
export interface CredentialCandidate {
  file: string;
  line: number;
  kind: 'credential assignment' | 'provider key' | 'private key' | 'credential URL';
}

// Classify a captured whole key separately to avoid greedy keyword-prefix/suffix
// patterns backtracking quadratically on long, repeated identifiers.
const CREDENTIAL_NAME =
  /^composer_auth$|(?:^|[_-])(?:password|passwd|secret|token|api[_-]?key|access[_-]?key|private[_-]?key)(?=$|[_-])/i;
const ASSIGNMENT =
  /(?<![\w-])([\w-]+)["']?(?:[ \t\r]*\])?\s*(?:=>|[:=])\s*(["'`])([^"'`\r\n]+)\2/gi;
// .env and YAML commonly use bare scalars. Require a scalar terminator rather
// than matching the prefix of a function call or another compound expression.
const UNQUOTED_ASSIGNMENT =
  /(?<![\w-])([\w-]+)["']?(?:[ \t\r]*\])?[ \t\r]*(?:=>|[:=])[ \t\r]*([^\s"'`#,;{}\[\]()\\]{1,4096})(?=[ \t]*(?:[,;#}\r\n]|$))/gi;
// A log message can end in a bare name=value just inside its closing quote.
// Restrict this terminator to assignments so comparisons, arrows and type
// annotations cannot supply an operator as the value.
// The lookahead cannot tell a closing quote from the next opening one, so a string
// prefix (f"…"), a bind marker (=?, =:name) or a format (=%s) would read as a value;
// the caller therefore also requires a secret-looking value, as for the other
// next-value shapes.
const QUOTE_TERMINATED_ASSIGNMENT =
  /(?<![\w-])([\w-]+)[ \t\r]*=[ \t\r]*(?![=>])([^\s"'`#,;{}\[\]()\\]{1,4096})(?=["'`])/gi;
const PROVIDER_KEY =
  /\b(?:(?:AKIA|ASIA)[A-Z0-9]{16}|gh[pousr]_[A-Za-z0-9]{36}|github_pat_[A-Za-z0-9_]{40,}|sk_live_[A-Za-z0-9]{20,}|sk-(?:proj-|svcacct-)?[A-Za-z0-9_-]{32,}|AIza[A-Za-z0-9_-]{35}|glpat-[A-Za-z0-9_-]{20,}|xox[baprs]-[A-Za-z0-9-]{20,})\b/;
const PRIVATE_KEY = /-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY-----/;
const CREDENTIAL_URL =
  /(?<![a-z0-9+.-])[a-z][a-z0-9+.-]*:\/\/[^\s/:'"<>]*:([^\s/@'"<>]+)@[^\s/'"<>]+/i;

// Userinfo without a colon is a credential only when it looks like a token.
const TOKEN_USERINFO = /(?<![a-z0-9+.-])[a-z][a-z0-9+.-]*:\/\/([A-Za-z0-9_~.-]{20,})@[^\s/'"<>]+/gi;
// A credential-named query parameter, which the scheme-as-key assignment match would swallow.
const QUERY_PARAM = /[?&]([\w-]+)=([^\s&#'"<>]+)/g;
// A credential-named long flag followed by its value as the next argument.
const FLAG_VALUE = /(?<![\w-])--([\w-]+)[ \t\r]+["']?([^\s"'-][^\s"']*)/g;
const FLAG_NAME_END =
  /(?:^|[_-])(?:password|passwd|secret|token|api[_-]?key|access[_-]?key|private[_-]?key)$/i;
// UPPER_SNAKE=value prefixing a command, at line start or after a separator.
const ENV_PREFIX = /(?<![^\s;&|])([A-Z][A-Z0-9_]*)=([^\s"'`]+)(?=[ \t\r]+\S)/g;
// The map contains host keys, so the scalar rules cannot recognize its values.
// Each blank run follows a required, distinct literal or delimiter.
const COMPOSER_AUTH_ASSIGNMENT =
  /(?<![\w-])COMPOSER_AUTH["']?\]?[ \t\r]*(?:=>|[:=])[ \t\r]*(?:(["'])[ \t\r]*)?/;
const AUTH_MAP_OPEN = /\{(?=[ \t\r]*(?:$|\\?"|\}|\\(?:[rntu]|$)))/;
const COMPOSER_AUTH_JSON = new RegExp(COMPOSER_AUTH_ASSIGNMENT.source + AUTH_MAP_OPEN.source, 'i');
const COMPOSER_AUTH_EMPTY = new RegExp(COMPOSER_AUTH_ASSIGNMENT.source + '$', 'i');
const AUTH_MAP_NEXT = new RegExp('^[ \\t\\r]*' + AUTH_MAP_OPEN.source, 'i');
// Authorization and Proxy-Authorization header values.
const AUTH_HEADER =
  /(?<![\w-])(?:proxy-)?authorization["']?[ \t\r]*:[ \t\r]*["']?(?:bearer|basic|token)[ \t\r]+["']?([^\s"']+)/gi;
// Fixed-length command alternatives. Read flags as words, including their values, so
// neither the option list nor the blanks between options can backtrack.
const COMPOSER = /\bcomposer(?:\.phar)?(?=[ \t\r])/gi;
const COMPOSER_AUTH_KEYS = [
  'http-basic',
  'bearer',
  'gitlab-token',
  'github-oauth',
  'bitbucket-oauth',
  'gitlab-oauth',
  'forgejo-token',
  'custom-headers',
];

// A key ending in one of these names data about a credential, not a credential.
const METADATA_SEGMENT =
  /^(?:count|counts|budget|limit|max|min|size|length|refs?|ids?|ttl|type|kind|mode|name|version|index|total|used|remaining|expiry|expires)$/i;

function placeholder(value: string): boolean {
  return (
    /^(?:\$|\{|<|your[-_ ]|example|placeholder|dummy|changeme|change[-_ ]?me|redacted|process\.env\.|import\.meta\.env\.|x{3,}|\*{3,}|\.{3,})/i.test(
      value,
    ) ||
    /^(?:undefined|null|none|false|true)$/i.test(value) ||
    value === 'AKIAIOSFODNN7EXAMPLE'
  );
}

// The next-value shapes (flag, env prefix, query, header) also appear in prose that names them;
// there the value is a plain word. A secret has a digit, or is long.
function secretLooking(value: string): boolean {
  return (value.length >= 6 && /\d/.test(value)) || value.length >= 24;
}

// Evidence previews can hide a value in place. A covered match must not end the
// search, since another credential on the same line can still be visible.
type Covered = (start: number, end: number) => boolean;

function hasLiteralAssignment(
  text: string,
  pattern: RegExp,
  group: number,
  covered?: Covered,
  keyPattern: RegExp = CREDENTIAL_NAME,
  valueTest: (value: string) => boolean = () => true,
): boolean {
  for (const match of text.matchAll(pattern)) {
    const key = match[1]!
      .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
      .replace(/([A-Z])([A-Z][a-z])/g, '$1_$2');
    const last = key.split(/[_-]/).pop()!;
    if (METADATA_SEGMENT.test(last)) continue;
    const value = match[group]!;
    // `apiKeySource: "ANTHROPIC_API_KEY"` names where a credential came from; a secret there still counts.
    if (/^source$/i.test(last) && !secretLooking(value)) continue;
    if (!keyPattern.test(key) || placeholder(value) || !valueTest(value)) continue;
    // The value ends the match except for the closing quote of a quoted assignment.
    const end = match.index + match[0].length - (pattern === ASSIGNMENT ? 1 : 0);
    if (!covered?.(end - value.length, end)) return true;
  }
  return false;
}

// A covered value says nothing about a token written in the name slot beside it.
function composerNameCredential(
  name: string,
  start: number,
  end: number,
  covered?: Covered,
): boolean {
  return secretLooking(name) && !placeholder(name) && !covered?.(start, end);
}

function hasComposerHeaderCredential(
  name: string,
  value: string,
  end: number,
  covered?: Covered,
): boolean {
  const authorization = /^authorization$/i.test(name);
  if (authorization) value = value.replace(/^(?:bearer|basic|token)[ \t\r]+/i, '');
  if (!value || placeholder(value) || covered?.(end - value.length, end)) return false;
  if (authorization || /-(?:token|key)$/i.test(name)) return true;
  // A media type or product/version can pass the length and digit heuristic.
  if (/^(?:accept|user-agent)$/i.test(name) && /^[\w.+*-]+\/[\w.+*-]+$/.test(value)) return false;
  return secretLooking(value);
}

// One shell word: quoted and bare fragments joined, with backslash escapes. Each alternative
// starts with a different character, so a word has only one parse. The blanks before it are
// skipped by hand, so the pattern is only ever tried at the word's first character.
const SHELL_WORD = /(?:"(?:[^"\\]|\\[\s\S])*"|'[^']*'|\\[\s\S]|[^\s"'\\;&|])+/y;

// `$NAME` names a variable only where the shell expands it: bare or inside double quotes.
// An escaped or single-quoted dollar sign is part of a literal value.
function shellPlaceholder(raw: string, word: string): boolean {
  if (word.startsWith('$') && !/^"?\$/.test(raw)) return false;
  return placeholder(word);
}

// A single pass by hand: a pattern tried at every position reads as polynomial to CodeQL.
// A backslash keeps the next character, inside double quotes as well as outside.
function unquoteShellWord(word: string): string {
  let out = '';
  let quote = '';
  for (let i = 0; i < word.length; i++) {
    const c = word[i]!;
    if (quote === "'") {
      if (c === "'") quote = '';
      else out += c;
    } else if (c === '\\') {
      out += word[++i] ?? '';
    } else if (c === quote) {
      quote = '';
    } else if (!quote && (c === '"' || c === "'")) {
      quote = c;
    } else {
      out += c;
    }
  }
  return out;
}

function skipBlanks(text: string, i: number): number {
  while (text[i] === ' ' || text[i] === '\t' || text[i] === '\r') i++;
  return i;
}

// Across blanks a quote can open a password even if its first character
// is JSON punctuation. Check past adjacent delimiters before ending the command.
function endsJsonCommand(text: string, end: number, close: number): boolean {
  if (close > skipBlanks(text, end)) return false;
  let i = skipBlanks(text, close + 1);
  if (!/[,}\]]/.test(text[i] ?? '')) return false;
  if (close <= end) return true;
  do {
    i = skipBlanks(text, i + 1);
  } while (i < text.length && ',{}[]'.includes(text[i]!));
  return i === text.length || text[i] === '"';
}

// The string item that follows a JSON string closed at `close`: the next item of the same
// array, or the first item of an `args` array. A string followed by a colon is a key.
function followingJsonArgument(
  text: string,
  close: number,
): { value: string; start: number; end: number } | undefined {
  // By hand: a pattern tried at every position reads as polynomial to CodeQL.
  const blanks = (i: number) => skipBlanks(text, i);
  let i = blanks(close + 1);
  if (text[i] !== ',') return undefined;
  i = blanks(i + 1);
  if (text.startsWith('"args"', i)) {
    const colon = blanks(i + 6);
    const bracket = text[colon] === ':' ? blanks(colon + 1) : -1;
    if (bracket >= 0 && text[bracket] === '[') i = blanks(bracket + 1);
  }
  const string = jsonStringAt(text, i);
  if (!string || string.end >= text.length || text[blanks(string.end + 1)] === ':')
    return undefined;
  return { value: text.slice(string.start, string.end), start: string.start, end: string.end };
}

// The JSON string whose opening quote is at `open`: the columns of its body. An unterminated
// string runs to the end of the text, so a run of escaped quotes is read only once.
function jsonStringAt(text: string, open: number): { start: number; end: number } | undefined {
  if (text[open] !== '"') return undefined;
  let i = open + 1;
  while (i < text.length && text[i] !== '"') i += text[i] === '\\' ? 2 : 1;
  return { start: open + 1, end: Math.min(i, text.length) };
}

// Only fixed parser state crosses a progress line, never an argument value.
interface ComposerContinuation {
  prefix: string;
}

function hasComposerAuth(
  text: string,
  continuation?: ComposerContinuation,
  checkNested = true,
  covered?: Covered,
): boolean {
  let ambiguous = false;
  const command = new RegExp(COMPOSER);
  const arg = new RegExp(SHELL_WORD);
  // Walk JSON strings forward once: an unterminated string is consumed to the end, so a run
  // of escaped quotes cannot restart the search at each quote.
  let jsonCursor = 0;
  let jsonBody: ReturnType<typeof jsonStringAt>;
  let match: RegExpExecArray | null;
  while ((match = command.exec(text))) {
    let end = command.lastIndex;
    let config = false;
    let expectValue = false;
    let options = true;
    let key: string | undefined;
    let limit = Infinity;
    let position = 0;
    let basicUserToken = false;
    while (position < limit) {
      // Resume the command search past consumed arguments. In particular a run
      // of "-d composer" must not restart the scan at every directory name.
      command.lastIndex = end;
      const start = skipBlanks(text, end);
      if (continuation && start === text.length - 1) {
        // At the trailing backslash, the subcommand or key is still to come.
        continuation.prefix =
          'composer ' + (config ? 'config ' : '') + (!options ? '-- ' : expectValue ? '-d ' : '');
        break;
      }
      if (start === end) break;
      arg.lastIndex = start;
      const next = arg.exec(text);
      if (!next) break;
      end = arg.lastIndex;
      let raw = next[0];
      // In JSON the shell reader can pair the command's closing quote with
      // the next field's opening quote. Several commands can share one JSON
      // string, so keep its bounds until the next command is past the close.
      let jsonClose: number | undefined;
      if (key === 'http-basic' && position === 0) {
        while (jsonCursor <= match.index) {
          const open = text.indexOf('"', jsonCursor);
          jsonBody = open < 0 ? undefined : jsonStringAt(text, open);
          jsonCursor = jsonBody ? jsonBody.end + 1 : text.length;
        }
        if (
          jsonBody &&
          jsonBody.start <= match.index &&
          jsonBody.end >= start &&
          endsJsonCommand(text, end, jsonBody.end)
        ) {
          jsonClose = jsonBody.end;
          end = Math.min(end, jsonClose);
          raw = text.slice(start, end);
        }
      }
      const word = unquoteShellWord(raw);
      // A shell may pass a hash word literally. Keep checking a possible password
      // and never let a comment clear a token in the user slot. Only a short tag
      // (`#ci`) ends the command; any longer hash word is read as main read it.
      if (key === 'http-basic' && position === 1 && raw.startsWith('#')) {
        if (basicUserToken) return true;
        if (!secretLooking(word) && /^#[a-z]{0,3}$/i.test(raw)) break;
      }
      // A closing quote on a Composer mention can look like the start of
      // a quoted fragment. Resume before a command swallowed by that word.
      if (
        checkNested &&
        (!key || word.startsWith('-') || (key === 'http-basic' && position === 0)) &&
        new RegExp(COMPOSER).test(raw)
      ) {
        ambiguous = true;
        break;
      }
      if (expectValue) {
        expectValue = false;
        continue;
      }
      if (options && word.startsWith('-')) {
        if (word === '--') options = false;
        // Attached values (--auth=true, -dpath) already belong to this word.
        expectValue =
          word === '--working-dir' || word === '-d' || word === '--file' || word === '-f';
        continue;
      }
      // A continuation can split a keyword. Keep only a prefix of one
      // of the fixed names, never the host or a credential.
      if (continuation && end === text.length - 1) {
        const part = word.toLowerCase();
        if (
          config
            ? COMPOSER_AUTH_KEYS.some((name) => (name + '.').startsWith(part))
            : 'config'.startsWith(part) || 'global'.startsWith(part)
        ) {
          continuation.prefix = (config ? 'composer config ' : 'composer ') + part;
          if (!config && (part === 'global' || part === 'config')) continuation.prefix += ' ';
          break;
        }
      }
      if (!config) {
        if (word.toLowerCase() === 'global') continue;
        if (word.toLowerCase() !== 'config') break;
        config = true;
        continue;
      }
      if (!key) {
        // Fixed names followed by a dot and at least one host character.
        const lower = word.toLowerCase();
        key = COMPOSER_AUTH_KEYS.find(
          (name) => lower.startsWith(name + '.') && /^[^\s"']/.test(lower.slice(name.length + 1)),
        );
        if (!key) break;
        // A live credential command cannot be recalled once its value arrives.
        if (continuation) return true;
        if (key !== 'custom-headers') {
          limit =
            key === 'http-basic' || key === 'gitlab-token' || key === 'bitbucket-oauth' ? 2 : 1;
        }
        continue;
      }
      // Shell quotes around a credential are syntax. Keep offsets in the original word.
      const quotedWord = /^["']/.test(raw) && raw.at(-1) === raw[0];
      const hidden = covered?.(start + Number(quotedWord), end - Number(quotedWord));
      if (key === 'custom-headers') {
        const colon = word.indexOf(':');
        if (colon < 0) break;
        // Only a plain word or a single enclosing quote pair preserves the
        // value's columns. A composed shell word still needs whole-word coverage.
        if (hidden) continue;
        const literal = quotedWord ? raw.slice(1, -1) : raw;
        const columns = literal === word ? covered : undefined;
        const offset = start + Number(quotedWord);
        const name = word.slice(0, colon).trim();
        const nameStart = offset + word.indexOf(name);
        const trimmed = word.trimEnd();
        if (
          // A single opaque word can itself be a token, hyphenated ones (a UUID) included.
          // Only exempt a recognizable field name, never its value: every part starts with
          // a letter, and a digit sits only in a short part (B3) or at a word's end (Auth0).
          (!/^[a-z](?:[a-z]*\d{0,2}|[a-z\d]{0,3})(?:-[a-z](?:[a-z]*\d{0,2}|[a-z\d]{0,3}))+$/i.test(
            name,
          ) &&
            composerNameCredential(name, nameStart, nameStart + name.length, columns)) ||
          hasComposerHeaderCredential(
            name,
            trimmed.slice(colon + 1).trimStart(),
            offset + trimmed.length,
            columns,
          )
        )
          return true;
        continue;
      }
      // A token can occupy the HTTP basic username slot when the password is
      // missing or supplied by the report's command-prefix probe. A password
      // supplied by the user decides the two-word case, even if it is a variable.
      // Bitbucket takes a key and secret, and GitLab accepts either a token alone
      // or a user and token.
      position++;
      if (key === 'http-basic' && position === 1) {
        basicUserToken = !hidden && !shellPlaceholder(raw, word) && secretLooking(word);
        // The command string ended at the user name. Its password can still follow
        // as the next argv item, in the same JSON array or in an `args` array.
        if (jsonClose === undefined) continue;
        const password = followingJsonArgument(text, jsonClose);
        if (password?.value) {
          basicUserToken = false;
          if (
            !shellPlaceholder(password.value, password.value) &&
            !covered?.(password.start, password.end)
          )
            return true;
        }
        command.lastIndex = jsonClose + 1;
        break;
      }
      // An empty password is an absent one: the user name still decides.
      if (!word || (raw === '$x' && end === text.length)) continue;
      basicUserToken = false;
      if (shellPlaceholder(raw, word)) continue;
      if (hidden) continue;
      // Short passwords count at a command boundary. Prose continues with more words.
      // Anchored, disjoint runs of blanks and optional redirect descriptor digits.
      if (
        // A later quote may pair with the closing quote of a surrounding
        // string. One anchored run excludes both delimiters and escapes.
        /^[^"'\\]+["'](?=[ \t\r}\],;&|)]|$)/.test(raw) ||
        secretLooking(word) ||
        // In a JSON array the next item's opening quote can pair with the
        // closing quote here, pulling the comma into the same shell word.
        raw.includes('",') ||
        word.includes('>') ||
        word.includes('<') ||
        /^[ \t\r]*(?:$|[;&|\\#"'-]|\d*[<>])/.test(text.slice(end))
      )
        return true;
    }
    if (basicUserToken) return true;
  }
  // The mention may instead be a legitimate argument like -d "composer dir".
  // Try that reading once for the whole line, never once per ambiguous word.
  return ambiguous && hasComposerAuth(text, continuation, false, covered);
}

function hasAuthHeader(text: string, covered?: Covered): boolean {
  for (const match of text.matchAll(AUTH_HEADER)) {
    const end = match.index + match[0].length;
    if (
      !placeholder(match[1]!) &&
      secretLooking(match[1]!) &&
      !covered?.(end - match[1]!.length, end)
    )
      return true;
  }
  return false;
}

function hasProviderKey(text: string, covered?: Covered): boolean {
  if (!covered) return PROVIDER_KEY.test(text);
  for (const match of text.matchAll(new RegExp(PROVIDER_KEY, 'g')))
    if (!covered(match.index, match.index + match[0].length)) return true;
  return false;
}

function hasCredentialUrl(text: string, covered?: Covered): boolean {
  // A covered password must not hide a second URL. The password begins
  // immediately after the first colon following the scheme separator.
  for (const match of text.matchAll(new RegExp(CREDENTIAL_URL, 'gi'))) {
    const start = match.index + match[0].indexOf(':', match[0].indexOf('//') + 2) + 1;
    if (!placeholder(match[1]!) && !covered?.(start, start + match[1]!.length)) return true;
    if (!covered) break;
  }
  for (const match of text.matchAll(TOKEN_USERINFO)) {
    const userinfo = match[1]!;
    const start = match.index + match[0].indexOf('//') + 2;
    if (
      /\d/.test(userinfo) &&
      /[A-Za-z]/.test(userinfo) &&
      !placeholder(userinfo) &&
      !covered?.(start, start + userinfo.length)
    )
      return true;
  }
  return false;
}

// Only an unpaired final backslash escapes the newline. Join a run once, even
// when a command occupies thousands of lines, and retain physical line numbers.
function continues(line: string): boolean {
  let i = line.length;
  while (i && line[i - 1] === '\\') i--;
  return (line.length - i) % 2 === 1;
}

// Composer indexes auth entries by host. Restrict the spelling before URL
// parsing so a credential, path or userinfo cannot be normalized into a host.
function composerAuthHost(name: string): boolean {
  if (name.length > 260) return false;
  if (name.startsWith('[') || name.indexOf(':') !== name.lastIndexOf(':')) {
    const literal = name.startsWith('[') ? name : '[' + name + ']';
    return /^\[[\da-f:.]+\](?::\d{1,5})?$/i.test(literal) && URL.canParse('http://' + literal);
  }
  const [host, port] = name.split(':');
  if (port !== undefined && (!/^\d{1,5}$/.test(port) || Number(port) > 65535)) return false;
  const domain = host!.replace(/\.$/, '');
  if (/^localhost$/i.test(domain)) return true;
  const labels = domain.split('.');
  if (/^[\d.]+$/.test(domain)) {
    return (
      labels.length === 4 &&
      labels.every((label) => /^\d{1,3}$/.test(label) && Number(label) <= 255)
    );
  }
  // A top-level label is alphabetic (or an IDNA `xn--` label), so dot-joined random
  // tokens do not read as a host.
  return (
    domain.length <= 253 &&
    labels.length > 1 &&
    labels.every((label) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(label)) &&
    /^(?:[a-z]{2,63}|xn--[a-z0-9-]{1,59})$/i.test(labels.at(-1)!)
  );
}

// Only exempt complete maps. Walk the text itself rather than a parsed value:
// JSON.parse keeps only the last of two duplicate keys, so a literal before a placeholder of
// the same name would never be seen. A string followed by a colon is a key; every other string
// must be covered or a placeholder, and nothing but strings and punctuation may appear.
function placeholderAuthMap(json: string, escaped: boolean, covered?: Covered): boolean {
  // The placeholder heuristic only exempted single-line maps. A buffered
  // multiline map must have actual coverage for every string value.
  const multiline = json.includes('\n');
  let hasCoverage = false;
  try {
    if (escaped && covered && !/\\(?!")|(?<!\\)"/.test(json)) {
      // Move only the quote delimiters, leaving the value at its original
      // columns. More complex escapes cannot use this coverage shortcut.
      json = json.replace(/\\"([^"\\]*)\\"/g, ' "$1" ');
    } else if (escaped) {
      json = JSON.parse('"' + json + '"') as string;
      // Decoding an outer string can change the original coverage offsets.
      covered = undefined;
    }
    JSON.parse(json);
    for (let i = 0; i < json.length; i++) {
      const c = json[i]!;
      if (c !== '"') {
        if (!' \t\r\n{}[]:,'.includes(c)) return false;
        continue;
      }
      let end = i + 1;
      while (end < json.length && json[end] !== '"') end += json[end] === '\\' ? 2 : 1;
      const value = JSON.parse(json.slice(i, end + 1)) as string;
      let next = end + 1;
      while (' \t\r\n'.includes(json[next] ?? '.')) next++;
      if (json[next] === ':') {
        if (!composerAuthHost(value) && composerNameCredential(value, i + 1, end, covered))
          return false;
      } else {
        if (covered?.(i + 1, end)) hasCoverage = true;
        else if (multiline || !mapPlaceholder(value)) return false;
      }
      i = end;
    }
    return !multiline || hasCoverage;
  } catch {
    return false;
  }
}

// A map value is either a key or a whole placeholder: "${GH:-<token>}" and "${P}-<token>"
// start like one but carry a literal.
function mapPlaceholder(value: string): boolean {
  if (/^[$\{]/.test(value) && !/^(?:\$\w+|\$\{\w+\}|\$\{\{[^{}]*\}\})$/.test(value)) return false;
  return shellPlaceholder(value, value);
}

// Count braces once across pretty-printed values. Keep no credential bytes
// between progress updates, and ignore braces inside JSON strings.
export const COMPOSER_AUTH_LINES = 50;

/** Line budgets of the multiline trackers. Tests pass small values; production uses the defaults. */
export interface CredentialLineLimits {
  composerAuthLines?: number;
  keyProgressLines?: number;
}

export function composerAuthLines(limit = COMPOSER_AUTH_LINES) {
  return createAuthMap(limit).scan;
}

function createAuthMap(limit = COMPOSER_AUTH_LINES) {
  let remaining = 0;
  let previousRecord: number | undefined;
  let escaped = false;
  let depth = 0;
  let quoted = false;
  let innerEscape = false;
  let opening = 0;
  let closed: { start: number; end: number; escaped: boolean } | undefined;
  function scan(line: string, record?: number, covered?: Covered): boolean {
    // Decoded fields share their physical line's budget. Without a record
    // number, each call is a new line as in the plain-text scanner.
    const newRecord = record === undefined || record !== previousRecord;
    previousRecord = record;
    closed = undefined;
    let start = 0;
    // A JSON string never spans lines, so an escape never carries over.
    innerEscape = false;
    if (depth && COMPOSER_AUTH_JSON.test(line)) remaining = limit;
    if (!depth) {
      // While waiting for the opening brace, blank lines spend the same
      // budget as map lines. The first nonblank line consumes the pending
      // assignment even if it is ordinary output or a new assignment.
      if (remaining > 0 && !line.trim()) {
        if (newRecord) remaining--;
        return false;
      }
      const next = remaining > 0 && AUTH_MAP_NEXT.exec(line);
      if (next) {
        start = next[0].length;
      } else {
        const match = COMPOSER_AUTH_JSON.exec(line);
        if (!match) {
          const pending = COMPOSER_AUTH_EMPTY.exec(line);
          remaining = 0;
          if (!pending) return false;
          // A colon can also end a sentence about COMPOSER_AUTH. Require
          // a key position for that separator when there is no value yet.
          if (
            pending[0].includes(':') &&
            !/(?:^|[{,])[ \t\r]*["']?$/.test(line.slice(0, pending.index))
          )
            return false;
          remaining = limit - 1;
          escaped = pending[1] === '"';
          return false;
        }
        start = match.index + match[0].length;
        escaped = match[1] === '"';
        remaining = limit;
      }
      quoted = false;
      opening = start - 1;
      depth = 1;
    }
    for (let i = start; i < line.length; i++) {
      let c = line[i]!;
      // In a double-quoted value, read the outer escapes first: `\"` is a quote of the inner
      // JSON and `\\` its backslash, so `\\\"` is an escaped quote inside an inner string.
      // Any other backslash stays for the inner JSON, as the shell keeps it: `\u0022` is
      // still an escaped quote there, never a string boundary.
      if (escaped) {
        if (c === '"') continue;
        if (c === '\\' && (line[i + 1] === '"' || line[i + 1] === '\\')) c = line[++i]!;
      }
      if (innerEscape) innerEscape = false;
      else if (c === '\\') innerEscape = true;
      else if (c === '"') quoted = !quoted;
      else if (!quoted && c === '{') depth++;
      else if (!quoted && c === '}' && --depth === 0) {
        remaining = 0;
        if (covered) closed = { start: opening, end: i + 1, escaped };
        if (
          start &&
          (covered?.(start - 1, i + 1) ||
            placeholderAuthMap(
              line.slice(start - 1, i + 1),
              escaped,
              covered && ((from, to) => covered(opening + from, opening + to)),
            ))
        ) {
          return COMPOSER_AUTH_JSON.test(line.slice(i + 1));
        }
        break;
      }
    }
    // An opener starts a fresh budget even in the middle of a record.
    if (depth && (newRecord || remaining === limit) && --remaining === 0) depth = 0;
    return true;
  }

  return {
    scan,
    get closed() {
      return closed;
    },
    get open() {
      return depth > 0;
    },
    get pending() {
      return !depth && remaining > 0 ? { remaining, escaped } : undefined;
    },
    set pending(snapshot) {
      remaining = snapshot?.remaining ?? 0;
      escaped = snapshot?.escaped ?? false;
      // Each alternative starts with the same unspent physical line.
      previousRecord = undefined;
    },
  };
}

// A CR that ends the text without a newline still ends its line, or a short value on a
// final CRLF line would fail every end-of-command test.
const LINE_END = /\r?\n|\r$/;

/** Visit matches without accumulating source text, regex matches or candidate objects. */
export function visitCredentials(
  content: string,
  visit: (line: number, kind: CredentialCandidate['kind']) => void,
  limits: CredentialLineLimits = {},
): void {
  if (!content.includes('\0')) scanCredentials(content.split(LINE_END), visit, limits);
}

type LineCoverage = (line: number, start: number, end: number) => boolean;

function scanCredentials(
  lines: string[],
  visit: (line: number, kind: CredentialCandidate['kind']) => void,
  limits: CredentialLineLimits,
  covered?: LineCoverage,
  original?: string[],
): void {
  const map = createAuthMap(limits.composerAuthLines);
  let mapStart = 0;
  // Discovery reports only the opening marker. A preview must also check
  // the body, even when the opening marker is covered by an env copy.
  const inKey = covered && privateKeyLines('evidence');
  let continuedThrough = -1;
  let composerCredential = false;
  for (let i = 0; i < lines.length; i++) {
    const text = lines[i]!;
    const hidden = covered && ((start: number, end: number) => covered(i + 1, start, end));
    if (!map.open) mapStart = i;
    let auth = map.scan(text, undefined, hidden);
    // Only buffered previews can defer the map verdict. Other rules still
    // check every line, even when the map itself turns out to be covered.
    if (covered && auth) {
      if (map.open && i + 1 < lines.length) auth = false;
      else if (mapStart < i) {
        if (map.closed && !COMPOSER_AUTH_JSON.test(text.slice(map.closed.end))) {
          const { start, end, escaped } = map.closed;
          const parts = lines.slice(mapStart, i + 1);
          parts[parts.length - 1] = text.slice(0, end);
          let json = parts.join('\n').slice(start);
          // The slash reading turns escaped quotes into /". Restore them
          // only when the original map differs by those delimiters alone.
          if (escaped && original) {
            const written = original
              .slice(mapStart, i + 1)
              .join('\n')
              .slice(start, start + json.length);
            if (written.replaceAll('\\"', '/"') === json) json = written;
          }
          const coverage = joinedCoverage(parts, mapStart, covered, 1);
          auth =
            !coverage(start, start + json.length) &&
            !placeholderAuthMap(json, escaped, (from, to) => coverage(start + from, start + to));
        }
        if (auth) for (let j = mapStart; j < i; j++) visit(j + 1, 'credential assignment');
      }
    }
    // Previews already scan the joined command with its physical coverage.
    if (!covered && i > continuedThrough && continues(text)) {
      continuedThrough = i;
      const parts: string[] = [];
      while (continuedThrough + 1 < lines.length && continues(lines[continuedThrough]!)) {
        parts.push(lines[continuedThrough++]!.slice(0, -1));
      }
      composerCredential =
        parts.length > 0 && hasComposerAuth(parts.join('') + lines[continuedThrough]!);
    }
    // One location per line keeps accountability unambiguous when multiple patterns match.
    let kind: CredentialCandidate['kind'] | undefined;
    if (inKey ? inKey(text, hidden) : PRIVATE_KEY.test(text)) kind = 'private key';
    else if (hasProviderKey(text, hidden) && !text.includes('AKIAIOSFODNN7EXAMPLE'))
      kind = 'provider key';
    else if (auth || hasLiteralAssignment(text, ASSIGNMENT, 3, hidden))
      kind = 'credential assignment';
    else if (
      hasLiteralAssignment(text, UNQUOTED_ASSIGNMENT, 2, hidden) ||
      hasLiteralAssignment(
        text,
        QUOTE_TERMINATED_ASSIGNMENT,
        2,
        hidden,
        CREDENTIAL_NAME,
        secretLooking,
      )
    )
      kind = 'credential assignment';
    else if (hasLiteralAssignment(text, FLAG_VALUE, 2, hidden, FLAG_NAME_END, secretLooking))
      kind = 'credential assignment';
    else if (hasLiteralAssignment(text, ENV_PREFIX, 2, hidden, CREDENTIAL_NAME, secretLooking))
      kind = 'credential assignment';
    else if (
      (i <= continuedThrough && composerCredential) ||
      hasAuthHeader(text, hidden) ||
      hasComposerAuth(text, undefined, true, hidden)
    )
      kind = 'credential assignment';
    else if (text.includes('://')) {
      if (
        hasCredentialUrl(text, hidden) ||
        hasLiteralAssignment(text, QUERY_PARAM, 2, hidden, CREDENTIAL_NAME, secretLooking)
      )
        kind = 'credential URL';
    }
    if (kind) visit(i + 1, kind);
  }
}

/** Deliberately candidates, never verdicts. Tests, examples and upstream files need judgement. */
export function scanTextForCredentials(
  file: string,
  content: string,
  limits: CredentialLineLimits = {},
): CredentialCandidate[] {
  const hits: CredentialCandidate[] = [];
  visitCredentials(content, (line, kind) => hits.push({ file, line, kind }), limits);
  return hits;
}

// A lone marker must not silence progress forever. Evidence stays closed through EOF.
export const KEY_PROGRESS_LINES = 200;

function privateKeyLines(mode: 'progress' | 'evidence', limit = KEY_PROGRESS_LINES) {
  return createKeyTracker(mode, limit).scan;
}

function createKeyTracker(mode: 'progress' | 'evidence', limit = KEY_PROGRESS_LINES) {
  let end: string | undefined;
  let withheld = 0;
  function scan(line: string, covered?: Covered): boolean {
    const begin = PRIVATE_KEY.exec(line);
    if (begin) withheld = 0;
    const start = end ? 0 : begin?.index;
    end ??= begin?.[0].replace('-----BEGIN ', '-----END ');
    if (!end) return false;
    const close = line.indexOf(end);
    const hidden = covered?.(start ?? 0, close < 0 ? line.length : close + end.length);
    if (close >= 0 || (mode === 'progress' && ++withheld >= limit)) {
      end = undefined;
      withheld = 0;
    }
    return !hidden;
  }
  return { scan, isOpen: () => !!end };
}

/** One instance per output stream. Until a credential key appears, resume
 * parsing on the next line without hiding unrelated Composer commands. */
export function createCredentialLineRedactor(limits: CredentialLineLimits = {}) {
  const scan = createCredentialStreamScanner(limits);
  return (line: string) => scan(line).progress;
}

/** A buffered sink can check a complete Composer command once its values
 * arrive. Report multiline blocks separately so they survive buffer cuts. */
export function createCredentialStreamScanner(limits: CredentialLineLimits = {}) {
  const inKey = privateKeyLines('progress', limits.keyProgressLines);
  const inTailKey = privateKeyLines('evidence', limits.keyProgressLines);
  const inAuth = composerAuthLines(limits.composerAuthLines);
  let continuing = false;
  const state: ComposerContinuation = { prefix: '' };
  return (line: string, record?: number) => {
    const more = continues(line);
    const prefix = state.prefix;
    state.prefix = '';
    const composer =
      continuing ||
      ((more || !!prefix) && hasComposerAuth(prefix + line, more ? state : undefined));
    continuing = composer && more;
    const auth = inAuth(line, record);
    const block = inTailKey(line) || auth;
    const progress =
      inKey(line) || auth || composer ? CREDENTIAL_WITHHELD : redactCredentialText(line, limits);
    return { progress, block, composer, more };
  };
}

/** Buffered reports can contain several alternative readings of the next
 * command argument or assignment value. Each call scans one decoded string.
 * Its internal lines are sequential, but sibling strings share the entry
 * state and contribute independently to the following record. */
export function createCredentialRecordScanner(limits: CredentialLineLimits = {}) {
  const map = createAuthMap(limits.composerAuthLines);
  const key = createKeyTracker('evidence');
  let previous: number | undefined;
  const empty = () => ({
    pending: undefined as typeof map.pending,
    continuing: false,
    prefixes: new Set<string>(),
  });
  let entry = empty();
  let next = empty();

  function scan(lines: string[], record: number) {
    if (previous !== record) {
      previous = record;
      entry = next;
      next = empty();
    }

    // Once a brace opens a map, read its contents in order. A brace
    // can also follow an assignment in an earlier string of this record.
    if (!map.open) {
      map.pending = entry.pending;
      if (!entry.pending && next.pending && AUTH_MAP_NEXT.test(lines[0] ?? '')) {
        map.pending = next.pending;
        next.pending = undefined;
      }
    }
    // A block or command entirely inside one string can be masked there.
    // An opening brace supplied for an earlier assignment crosses strings
    // even if its matching brace is in the very same field.
    const pending = !!map.pending;
    let block = map.open || key.isOpen();
    let composer = entry.continuing;
    let active = entry.continuing;
    let candidates = entry.prefixes;
    for (const line of lines) {
      const auth = map.scan(line, record);
      key.scan(line);
      if (pending && auth) block = true;
      const more = continues(line);
      const following = new Set<string>();
      // Only fixed parser prefixes can survive a continuation, so the set
      // is bounded independently of the number or length of fields.
      for (const prefix of candidates.size ? candidates : ['']) {
        const state = { prefix: '' };
        if ((more || prefix) && hasComposerAuth(prefix + line, more ? state : undefined)) {
          active = true;
        }
        if (state.prefix) following.add(state.prefix);
      }
      if (active && entry.prefixes.size) composer = true;
      candidates = following;
      active &&= more;
    }
    next.continuing ||= active;
    for (const prefix of candidates) next.prefixes.add(prefix);
    next.pending ??= map.pending;
    return { block: block || map.open || key.isOpen(), composer: composer || active };
  }

  return { scan, hasPendingAssignment: () => !!next.pending };
}

/** Matches are line locations, so withhold each nominated line, preserving other
 * bytes and line endings. A private-key marker also withholds its multiline body
 * through the corresponding end marker (or EOF for an unfinished key). */
export const CREDENTIAL_WITHHELD = 'content withheld by secret policy.';

// A value can cross several removed line breaks. Check each surviving piece
// against the original UTF-16 columns, including matches starting after a join.
function joinedCoverage(parts: string[], first: number, covered: LineCoverage, gap = 0): Covered {
  const starts: number[] = [];
  let length = 0;
  for (const part of parts) {
    starts.push(length);
    length += part.length + gap;
  }
  return (from, to) => {
    let low = 0;
    let high = parts.length;
    while (low + 1 < high) {
      const mid = (low + high) >>> 1;
      if (starts[mid]! <= from) low = mid;
      else high = mid;
    }
    for (let i = low; i < parts.length && starts[i]! < to; i++) {
      const start = starts[i]!;
      const end = Math.min(to - start, parts[i]!.length);
      if (end && !covered(first + i + 1, Math.max(0, from - start), end)) return false;
    }
    return true;
  };
}

// A preview can revisit the whole command. Scan each continuation run once
// and pair quotes separately so ordinary neighboring lines stay visible.
const WORD = /[\p{L}\p{N}]/u;

function scanPreviewRuns(lines: string[], hits: Set<number>, covered: LineCoverage) {
  /** `strip(k)`: line k ends in a continuation the shell removes. */
  function check(first: number, last: number, strip: (line: number) => boolean) {
    const parts = lines.slice(first, last + 1);
    for (let i = 0; i < parts.length - 1; i++) {
      if (strip(first + i)) parts[i] = parts[i]!.slice(0, -1);
    }
    const hidden = joinedCoverage(parts, first, covered);
    scanCredentials(
      [parts.join('')],
      () => {
        for (let i = first; i <= last; i++) hits.add(i + 1);
      },
      {},
      (_, from, to) => hidden(from, to),
    );
  }

  const always = () => true;
  const never = () => false;
  // Both joins together, as the shell reads them: a line joins the next while it
  // ends in a continuation or inside a quote. A credential split once by each
  // (`--to\` then `ken "abc` then `123"`) is whole only in this reading. Inside a
  // single quote a final backslash is part of the value, so it stays.
  const strip: boolean[] = [];
  const byShell = (k: number) => strip[k]!;
  function joinCommand(i: number, group: number, open: boolean, single: boolean): number {
    const line = lines[i]!;
    strip[i] = continues(line) && !single;
    if (i < lines.length - 1 && (open || continues(line))) return group;
    if (i > group) check(group, i, byShell);
    return i + 1;
  }

  let first = 0;
  let quote = '';
  let opening = 0;
  let group = 0;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (i === lines.length - 1 || !continues(line)) {
      if (i > first) check(first, i, always);
      first = i + 1;
    }
    for (let j = 0; j < line.length; j++) {
      const c = line[j]!;
      if (c === '\\' && quote !== "'") j++;
      else if (c === quote) {
        if (opening < i) check(opening, i, never);
        quote = '';
      } else if (!quote && (c === '"' || c === "'" || c === '`')) {
        quote = c;
        opening = i;
      }
    }
    group = joinCommand(i, group, quote !== '', quote === "'");
  }

  // The walk above lets any quote take the state, so an apostrophe in a comment or
  // a lone inch mark keeps a later quoted value from ever being joined. One more
  // pass per quote kind, skipping comments, pairs that kind alone. A pass can only
  // add lines to withhold, and each line joins at most one run per pass.
  // Two readings of `'`: an apostrophe inside a word is either a real shell quote
  // (`abc'def`) or prose (`don't`). Each reading only adds lines to withhold.
  const readings: Array<[string, boolean]> = [
    ['"', false],
    ["'", false],
    ["'", true],
    ['`', false],
  ];
  for (const [kind, skipInWord] of readings) {
    let open = -1;
    let group = 0;
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i]!;
      for (let j = 0; j < line.length; j++) {
        const c = line[j]!;
        if (c === '\\' && !(kind === "'" && open >= 0)) j++;
        else if (open < 0 && c === '#' && (j === 0 || /\s/.test(line[j - 1]!))) break;
        else if (c === kind) {
          // In the prose reading, an apostrophe inside a word (don't) opens no quote.
          if (
            open < 0 &&
            skipInWord &&
            WORD.test(line[j - 1] ?? '') &&
            WORD.test(line[j + 1] ?? '')
          )
            continue;
          if (open < 0) open = i;
          else {
            if (open < i) check(open, i, never);
            open = -1;
          }
        }
      }
      group = joinCommand(i, group, open >= 0, open >= 0 && kind === "'");
    }
  }
}

/** One-based physical lines that need withholding. A preview may already cover
 * entire credential values, identified by half-open UTF-16 columns on that line. */
export function credentialRedactionLines(
  content: string,
  covered: LineCoverage = () => false,
  beforeSlashNormalization?: string,
): Set<number> {
  const lines = new Set<number>();
  if (content.includes('\0')) {
    const count = content.split('\n').length;
    for (let i = 1; i <= count; i++) lines.add(i);
    return lines;
  }
  const physical = content.split(LINE_END);
  scanCredentials(
    physical,
    (line) => lines.add(line),
    {},
    covered,
    beforeSlashNormalization?.split(LINE_END),
  );
  if (physical.length > 1) scanPreviewRuns(physical, lines, covered);
  return lines;
}

export function redactCredentialText(content: string, limits: CredentialLineLimits = {}): string {
  // Discovery skips binary text. Evidence sinks must never retain its unscanned bytes.
  if (content.includes('\0')) return CREDENTIAL_WITHHELD;
  const lines = new Set<number>();
  visitCredentials(content, (line) => lines.add(line), limits);
  if (!lines.size) return content;
  let line = 0;
  const inKey = privateKeyLines('evidence');
  return content.replace(/[^\n]*(?:\n|$)/g, (text) => {
    if (!text) return text;
    line++;
    if (!inKey(text) && !lines.has(line)) return text;
    const ending = text.endsWith('\r\n') ? '\r\n' : text.endsWith('\n') ? '\n' : '';
    return CREDENTIAL_WITHHELD + ending;
  });
}

import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { expect, it } from 'vitest';
import {
  gitRemoteUrlSchema,
  gitCredentialTarget,
  isAllowedGitRemoteUrl,
  redactEditableGitUrl,
  redactGitText,
  redactGitUrl,
} from '../src/schemas/git-url.js';

it.each([
  'https://fixture-user:fixture-password@example.test/repo.git',
  'https://fixture-user@example.test/repo.git',
])('redacts URL userinfo from display and saved remotes', (url) => {
  expect(redactGitUrl(url)).toBe('https://example.test/repo.git');
  expect(gitRemoteUrlSchema.parse(url)).toBe('https://example.test/repo.git');
});
it('keeps a usable SSH login for transport while redacting it from display', () => {
  const url = 'ssh://git:fixture-password@example.test:2222/repo.git';
  expect(gitRemoteUrlSchema.parse(url)).toBe('ssh://git@example.test:2222/repo.git');
  expect(redactGitUrl(url)).toBe('ssh://example.test:2222/repo.git');
  expect(gitRemoteUrlSchema.parse('git@example.test:repo.git')).toBe('git@example.test:repo.git');
});
it('redacts every URL in command errors with the same helper', () => {
  const message =
    'failed https://u:fixture-password@example.test/r and http://u:fixture-password@other.test/r';
  expect(redactGitText(message).includes('fixture-password')).toBe(false);
  expect(redactGitText(message)).toContain('https://example.test/r');
});

it.each([
  ['fatal', ''],
  ['warning', ''],
  ['fatal', '#fixture-fragment'],
])('redacts Git credentialsInUrl diagnostics: case %#', (prefix, fragment) => {
  const input = `${prefix}: URL 'https://synthuser:<redacted>@example.invalid/r?tok=1${fragment}' uses plaintext credentials`;
  expect(redactGitText(input)).toBe(
    `${prefix}: URL 'https://example.invalid/r' uses plaintext credentials`,
  );
});

it.each(['<hidden>', '>hidden<', '`hidden`'])(
  'redacts structural userinfo delimiters regardless of placeholder wording: case %#',
  (placeholder) => {
    expect(redactGitText(`https://synthuser:${placeholder}@example.invalid/r?tok=1#fragment`)).toBe(
      'https://example.invalid/r',
    );
  },
);

it.each([
  ['https://u:pw@host/r?tok=1', 'https://host/r'],
  ['<https://host/r>', '<https://host/r>'],
  ['see https://host then contact x@y', 'see https://host/ then contact x@y'],
  ['see "https://host" then contact x@y', 'see "https://host/" then contact x@y'],
  ['see <https://host> then contact x@y', 'see <https://host/> then contact x@y'],
  ['see `https://host` then contact x@y', 'see `https://host/` then contact x@y'],
])('preserves diagnostic URL boundaries: case %#', (input, expected) => {
  expect(redactGitText(input)).toBe(expected);
});

it.each([
  'see https://example.test then contact support@example.test',
  'npm notice see https://nodejs.org for details\nnpm error code E404\nnpm error 404 pkg@1.0.0 not found',
  'Listening on http://localhost:3000\n\n> app@1.0.0 dev\n> vite',
  'Fetching https://example.test\nfrom origin of git@example.test:org/repo',
  'see https://example.test support@example.test',
  'see https://host\napp@1.0.0',
  'see https://host\r\napp@1.0.0',
  'see https://host more app@1.0.0',
  'see https://host  app@1.0.0',
  'see https://host\rapp@1.0.0',
])('keeps diagnostic text after a bare URL, case %#', (input) => {
  // Display normalization adds the root slash to bare HTTP URLs.
  expect(redactGitText(input)).toBe(input.replace(/https?:\/\/\S+/, '$&/'));
});

// Assertions deliberately compare booleans so a red control never prints a secret.
it.each(["'", '"', '<', '>', '`', '?', '#'])(
  'redacts delimiter case %# without consuming prose',
  (delimiter) => {
    const left = randomBytes(8).toString('hex');
    const right = randomBytes(8).toString('hex');
    const secret = `${left}${delimiter}${right}`;
    const raw = `https://user:${secret}@example.test/repo.git`;
    const message = `failed '${raw}' then retry https://other.test/public`;
    const safe = redactGitText(message);
    expect(safe.includes(right)).toBe(false);
    expect(safe.includes(left)).toBe(false);
    expect(safe).toContain('then retry https://other.test/public');
    if (delimiter === '?' || delimiter === '#')
      expect(safe === "failed 'https: [withheld]' then retry https://other.test/public").toBe(true);
    else expect(safe).toContain('https://example.test/repo.git');
  },
);
it.each(['https://user:fixture-secret@bad[host/repo', 'https://user:fixture-secret@/repo'])(
  'redacts malformed URL case %# and preserves following text',
  (url) => {
    const safe = redactGitText(`failed ${url} then retry`);
    expect(safe.includes('fixture-secret')).toBe(false);
    expect(safe).toContain('then retry');
  },
);
it.each(['https://example.test:443/repo', 'http://example.test:80/repo'])(
  'preserves the original transport authority when removing credentials: %s',
  (url) => {
    expect(gitRemoteUrlSchema.parse(url.replace('://', '://user:fixture-secret@')) === url).toBe(
      true,
    );
  },
);

it('keeps SSH login and exact authority spelling in sanitized transport identity', () => {
  const raw = 'ssh://fixture-login:fixture-password@EXAMPLE.test:22/owner/repo';
  expect(redactGitUrl(raw, true) === 'ssh://fixture-login@EXAMPLE.test:22/owner/repo').toBe(true);
  expect(redactGitUrl(raw) === 'ssh://EXAMPLE.test:22/owner/repo').toBe(true);
  expect(redactGitUrl('fixture-login@example.test:owner/repo', true)).toBe(
    'fixture-login@example.test:owner/repo',
  );
});
it('retains quoted URL boundaries, adjacent prose and independent URLs', () => {
  const input = 'see "https://example.test/repo"<next> and `https://other.test/repo`';
  expect(redactGitText(input)).toBe(input);
});

it.each([
  'user:{left}?{right}@host/x',
  'user:{left}#{right}@host',
  'u:{left}?{right}@host:443',
  'u:{left}?{right}@host:',
  '{left}?{right}@host',
  'owner@host#data=x@private/y',
])('marks the withheld scheme for ambiguous Git userinfo: case %#', (shape) => {
  const url =
    'https://' +
    shape
      .replace('{left}', randomBytes(8).toString('hex'))
      .replace('{right}', randomBytes(8).toString('hex'));
  expect(redactGitUrl(url) === 'https: [withheld]').toBe(true);
});

it.each([
  ['git@example.test:repo?data=x@private', '(unparseable URL)'],
  ['opaque:prefix://example.test/repo#data=x@private', 'opaque:'],
])('withholds ambiguous suffixes in legacy Git displays: case %#', (url, expected) => {
  expect(redactGitUrl(url) === expected).toBe(true);
});

it('does not mistake a query @ for transport userinfo', () => {
  const raw = 'https://example.test?contact=user@other.test';
  expect(redactGitUrl(raw, true)).toBe(raw);
});
it('redacts every URL when quote delimiters separate adjacent diagnostics', () => {
  const safe = redactGitText(
    'https://public.test/repo"https://user:fixture-password@example.test/repo',
  );
  expect(safe.includes('fixture-password')).toBe(false);
  expect(safe).toContain('https://public.test/repo"https://example.test/repo');
});
it.each([' ', '\t', '\r', '\n'])(
  'redacts whitespace inside quoted legacy userinfo: case %#',
  (delimiter) => {
    const secret = `fixture-prefix${delimiter}fixture-suffix`;
    const safe = redactGitText(`failed 'https://user:${secret}@example.test/repo' then retry`);
    expect(safe.includes('fixture-prefix')).toBe(false);
    expect(safe.includes('fixture-suffix')).toBe(false);
    expect(safe).toContain('then retry');
  },
);
it.each([
  ['', ' ', ' word'],
  ['', '  ', ''],
  ['', '\n', ''],
  ['', '\r\n', ''],
  ['"', ' ', ' word'],
  ["'", '\n', ''],
])(
  'keeps a split password private when its prefix cannot be a host: case %#',
  (quote, space, more) => {
    // `user:<text>` with a non-numeric text can only open userinfo, so its @ may come later.
    const prefix = 'pa' + randomBytes(4).toString('hex');
    const suffix = 'ss' + randomBytes(4).toString('hex');
    const safe = redactGitText(
      `failed https://user:${prefix}${quote}${space}${suffix}${more}@example.test/repo then retry`,
    );
    expect(safe.includes(prefix)).toBe(false);
    expect(safe.includes(suffix)).toBe(false);
    expect(safe).toContain('then retry');
  },
);
it.each(['  ', '\n', ' \t'])(
  'keeps a split password private when it already holds an @: case %#',
  (space) => {
    const prefix = 'pa' + randomBytes(4).toString('hex');
    const middle = 'ss' + randomBytes(4).toString('hex');
    const suffix = 'su' + randomBytes(4).toString('hex');
    const safe = redactGitText(
      `failed 'https://user:${prefix}@${middle}${space}${suffix}@example.test/repo' then retry`,
    );
    expect(safe.includes(prefix)).toBe(false);
    expect(safe.includes(middle)).toBe(false);
    expect(safe.includes(suffix)).toBe(false);
    expect(safe).toContain('then retry');
  },
);
it.each(['>', '<', '`'])('keeps a host-shaped password prefix private before %s', (delimiter) => {
  // `john.doe:123` reads as a host and port, but the delimiter cannot end a URL.
  const tail = 'se' + randomBytes(4).toString('hex');
  const safe = redactGitText(
    `failed 'https://john.doe:123${delimiter}${tail}<@example.test/repo' then retry`,
  );
  expect(safe.includes('john.doe')).toBe(false);
  expect(safe.includes(tail)).toBe(false);
  expect(safe).toContain('then retry');
});
it('does not read later prose or email addresses as userinfo', () => {
  const input = 'see "https://example.test:443/repo" then contact support@example.test';
  expect(redactGitText(input)).toContain('then contact support@example.test');
});
it.each(
  ["'", '"', '`', '<', '>'].flatMap((quote) =>
    [' ', '\t', '\r', '\n'].map((space) => [quote, space]),
  ),
)('redacts combined authority delimiters conservatively: case %#', (quote, space) => {
  const raw = `failed 'https://user:fixture-prefix${quote}${space}fixture-suffix@example.test/repo' then retry`;
  const safe = redactGitText(raw);
  expect(safe.includes('fixture-prefix')).toBe(false);
  expect(safe.includes('fixture-suffix')).toBe(false);
  expect(safe).toContain('then retry');
});
it.each([
  'see https://example.test then contact support@example.test',
  'see "https://example.test:443" then contact support@example.test',
  'see https://example.test/repo then retry https://other.test/repo',
])('preserves standalone ordinary URL prose: case %#', (text) => {
  expect(redactGitText(text)).toContain('then');
  expect(redactGitText(text)).toContain(text.slice(text.indexOf('then')));
});

// CPU time of the one call: a loaded runner makes the process wait, which wall time counts and CPU
// time does not, and no operation count sees a regex backtracking inside the engine. The linear scan
// of the largest input costs about a tenth of this; rescanning earlier text for each URL costs more.
const SCAN_CPU_BUDGET_MS = 5_000;
// Only ends a scan that would never return.
const SCAN_HANG_GUARD_MS = 60_000;

it.each([
  ['scheme-free text', `'A'.repeat(1_000_000)`, 'input'],
  [
    'ambiguous authority followed by scheme-free text',
    `'https://user:prefix" ' + 'A'.repeat(1_000_000)`,
    `'https:" ' + 'A'.repeat(1_000_000)`,
  ],
  [
    'successive ambiguous authorities without userinfo terminators',
    `'https://user:prefix" '.repeat(50_000)`,
    `'https:" '.repeat(50_000)`,
  ],
])(
  'bounds diagnostic scanning for %s',
  (_label, input, expected) => {
    // Run the actual exported helper in a killable child: a quadratic regression
    // must fail instead of hanging the test runner.
    const source = new URL('../src/schemas/git-url.ts', import.meta.url).href;
    const cpuMs = execFileSync(
      process.execPath,
      [
        '--input-type=module',
        '--eval',
        `
    import { redactGitText } from ${JSON.stringify(source)};
    const input = ${input};
    const before = process.cpuUsage();
    const output = redactGitText(input);
    const spent = process.cpuUsage(before);
    if (output !== ${expected}) throw new Error('Incorrect diagnostic output');
    process.stdout.write(String((spent.user + spent.system) / 1000));
  `,
      ],
      { timeout: SCAN_HANG_GUARD_MS, encoding: 'utf8' },
    );
    expect(Number.parseFloat(cpuMs)).toBeLessThan(SCAN_CPU_BUDGET_MS);
  },
  SCAN_HANG_GUARD_MS + 10_000,
);

it.each([
  ['HTTPS', '', 'https'],
  ['A1+.-', '', 'a1+.-'],
  ['https', '123+.-', 'https'],
  ['https', 'word_', 'https'],
  ['https', 'word! ', 'https'],
])('retains scheme spelling rules: case %#', (scheme, prefix, normalized) => {
  const raw = `${prefix}${scheme}://user:fixture-password@example.test/repo`;
  expect(redactGitText(raw)).toBe(`${prefix}${normalized}://example.test/repo`);
});

it.each(['123://example.test/repo', '+.-://example.test/repo'])(
  'does not treat a letter-free prefix as a scheme: %s',
  (input) => expect(redactGitText(input)).toBe(input),
);

it.each([
  ['git@gitserver:repo?fixture-query#fixture-fragment', 'git@gitserver:repo'],
  ['git@[::1]:repo', '[::1]:repo'],
  ['git:fixture-password@example.test:repo', 'example.test:repo'],
  ['https://user:fixture-password@bad[host/repo', 'https:'],
  ['file://user:fixture-password@example.test/repo', 'file:'],
])('keeps editable response policy safe for legacy remote case %#', (raw, expected) => {
  expect(redactEditableGitUrl(raw) === expected).toBe(true);
});

it.each(['?', '#'])('refuses ambiguous userinfo with %s only on write', (delimiter) => {
  const name = 'x' + randomBytes(8).toString('hex');
  const port = randomBytes(2).readUInt16BE();
  const tail = randomBytes(8).toString('hex');
  for (const prefix of [name, `${name}:${port}`, `${name}:`, `git@${name}`]) {
    const raw = `https://${prefix}${delimiter}${tail}@example.test/repo`;
    expect.soft(isAllowedGitRemoteUrl(raw)).toBe(false);
    const parsed = gitRemoteUrlSchema.safeParse(raw);
    expect
      .soft(!parsed.success && /percent-encode/i.test(parsed.error.issues[0]!.message))
      .toBe(true);
    expect.soft(redactEditableGitUrl(raw) === 'https: [withheld]').toBe(true);
    const transport = prefix.startsWith('git@') ? raw.replace('git@', '') : raw;
    expect.soft(redactGitUrl(raw, true) === transport).toBe(true);
    expect.soft(gitCredentialTarget(raw) !== null).toBe(true);
  }
});

it.each([
  'https://[2001:db8::1]:8443/owner@team/repo',
  'https://example.test:443/repo?contact=x@y',
  'https://example.test/repo#x@y',
  'git@host:path',
  'ssh://git@example.test:2222/repo',
  'https://[2001:db8::1]:8443/repo',
])('keeps network remote case %# usable', (url) => {
  expect(isAllowedGitRemoteUrl(url)).toBe(true);
  expect(gitRemoteUrlSchema.parse(url)).toBe(url);
  expect(redactEditableGitUrl(url)).toBe(url.split(/[?#]/)[0]);
});

it.each(['%3F', '%23', '%40', '%2F'])('accepts encoded credential case %#', (encoded) => {
  const token = randomBytes(8).toString('hex') + encoded + randomBytes(8).toString('hex');
  const url = `https://user:${token}@example.test:443/repo`;
  expect(isAllowedGitRemoteUrl(url)).toBe(true);
  expect(gitRemoteUrlSchema.safeParse(url).data === 'https://example.test:443/repo').toBe(true);
  expect(redactEditableGitUrl(url) === 'https://example.test:443/repo').toBe(true);
});

it.each(['git://example.test/repo', 'file:///tmp/repo', 'file:/tmp/repo', '/tmp/repo', './repo'])(
  'keeps the existing display and transport restrictions for case %#',
  (url) => {
    expect(isAllowedGitRemoteUrl(url)).toBe(false);
    expect(redactEditableGitUrl(url)).toBe(url);
  },
);

it.each([
  'file:///tmp/a@b',
  'file:///home/me@corp.example/x.git',
  'file:///app/node_modules/.pnpm/@scope+pkg@1.0.0/node_modules/@scope/pkg/dist/index.js:12:3',
  'webpack://app/./node_modules/@scope/pkg/index.js',
  'webpack:///./node_modules/@scope/pkg/index.js',
  'custom:///path@host',
])('keeps local paths in diagnostics without allowing the transport, case %#', (url) => {
  const display = new URL(url).href;
  expect(redactGitUrl(url)).toBe(display);
  expect(redactEditableGitUrl(url)).toBe(display);
  expect(redactGitText('at ' + url)).toBe('at ' + display);
  expect(isAllowedGitRemoteUrl(url)).toBe(false);
});

it.each(['http', 'https', 'ssh', 'git'])(
  'withholds an empty %s authority before a split token',
  (scheme) => {
    const url = scheme + ':///tokA/tokB@example.test/repo';
    expect(redactGitUrl(url) === scheme + ': [withheld]').toBe(true);
  },
);

// A credential before ? or # cannot be distinguished from a host followed by a query or fragment.
it.each([
  'https://example.test?data=x@private/y',
  'https://example.test#data=x@private',
  'https://example.test?contact=x@y',
  'https://john.doe:12?pwB@example.test/repo',
  'https://john.doe?pwB@example.test/repo',
  'https://john.doe:12#pwB@example.test/repo',
  'https://john.doe#pwB@example.test/repo',
])('withholds and refuses an ambiguous query or fragment, case %#', (url) => {
  expect(isAllowedGitRemoteUrl(url)).toBe(false);
  expect(gitRemoteUrlSchema.safeParse(url).success).toBe(false);
  for (const redact of [redactGitUrl, redactEditableGitUrl, redactGitText]) {
    expect(redact(url) === 'https: [withheld]').toBe(true);
  }
  expect(redactGitUrl(url, true) === url).toBe(true);
});

it.each(['" ', "' ", '` ', '"\t', "'\t", '`\t'])(
  'withholds quoted split diagnostic tokens, case %#',
  (gap) => {
    const left = 'x' + randomBytes(8).toString('hex');
    const right = randomBytes(8).toString('hex');
    const output = redactGitText(`failed https://${left}${gap}${right}@host/repo then retry`);
    expect.soft(output.includes(left)).toBe(false);
    expect.soft(output.includes(right)).toBe(false);
    expect(output.endsWith(' then retry')).toBe(true);
  },
);

it.each(["'", '"', '`'])('withholds a split address inside matching %s quotes', (quote) => {
  const left = 'x' + randomBytes(8).toString('hex');
  const right = randomBytes(8).toString('hex');
  const input = `unable to access ${quote}https://${left}${quote} ${right}@host/repo/${quote} then retry`;
  const output = redactGitText(input);
  expect(output.includes(left) || output.includes(right)).toBe(false);
  expect(output.endsWith(' then retry')).toBe(true);
});

it.each(['"  ', "' \t", '`  '])('withholds split tokens across multiple blanks, case %#', (gap) => {
  const left = 'x' + randomBytes(8).toString('hex');
  const right = randomBytes(8).toString('hex');
  const output = redactGitText(`failed https://${left}${gap}${right}@host then retry`);
  expect(output === 'failed https: [withheld] then retry').toBe(true);
});

it.each(['`x` ', '`x\n', '`x\r', '`x` `y` ', '`curl http://a.test/` '])(
  'withholds a split credential outside a backtick span, case %#',
  (prefix) => {
    const token = 'x' + randomBytes(16).toString('hex');
    const digits = randomBytes(2).readUInt16BE();
    for (const authority of [token, 'user.name:' + digits, 'localhost:' + digits]) {
      const output = redactGitText(prefix + 'https://' + authority + '` @gitserver');
      expect.soft(output === prefix + 'https: [withheld]').toBe(true);
    }
  },
);

it.each([
  "curl 'http://localhost:3000' 'alice@example.test'",
  'curl "http://localhost:3000" "alice@example.test"',
  '`http://localhost:3000` `@nestjs/core`',
])('keeps a separately quoted argument after a quoted URL, case %#', (input) => {
  expect(redactGitText(input)).toBe(input.replace('3000', '3000/'));
});

it.each([
  ['run `curl ', ''],
  ['run `curl ', '.'],
  ['run `curl ', ','],
  ['`curl http://a.test:1 ', ''],
])('protects split credentials even inside a backtick command, case %#', (prefix, suffix) => {
  const token = 'x' + randomBytes(16).toString('hex');
  const digits = randomBytes(2).readUInt16BE();
  const authorities = [token, 'user.name:' + digits];
  if (suffix || prefix.includes('http://')) authorities.push('localhost:' + digits);
  for (const authority of authorities) {
    const input = prefix + 'https://' + authority + '` @gitserver' + suffix;
    expect.soft(redactGitText(input).endsWith('https: [withheld]')).toBe(true);
  }
});

it.each(['gitserver', 'localhost:3000', 'example.test:8080'])(
  'keeps a backtick-quoted command before a mention, case %#',
  (host) => {
    const input = 'run `curl http://' + host + '` @alice';
    expect.soft(redactGitText(input)).toBe(input.replace(host, host + '/'));
    expect(redactGitText(input + '/repo')).toBe('run `curl http: [withheld]');
  },
);

it.each(['"', "'"])('keeps the closing %s around a standalone URL', (quote) => {
  const input = `see ${quote}https://host${quote} support@example.test`;
  expect(redactGitText(input)).toBe(input.replace('://host', '://host/'));
});

it.each(['"', "'", '`'])('keeps a plain host before a closing %s and a contact', (quote) => {
  for (const host of ['example.test', 'localhost']) {
    const input = `see ${quote}x https://${host}${quote} support@example.test`;
    expect(redactGitText(input)).toBe(input.replace(host, host + '/'));
  }
});

it.each(['"', "'", '`'])('withholds a split authority with a port or login before %s', (quote) => {
  const name = 'x' + randomBytes(8).toString('hex') + '.test';
  const right = randomBytes(8).toString('hex');
  for (const left of [`${name}:${randomBytes(2).readUInt16BE()}`, `${name}:`, `git@${name}`]) {
    const output = redactGitText(`failed https://${left}${quote} ${right}@host/repo then retry`);
    expect.soft(output === 'failed https: [withheld] then retry').toBe(true);
  }
});

it.each(['vite', 'rollup', 'esbuild', 'turbopack'])(
  'keeps %s package paths visible in diagnostics',
  (scheme) => {
    const url = `${scheme}://app/./node_modules/@scope/pkg/index.js`;
    expect(isAllowedGitRemoteUrl(url)).toBe(false);
    for (const redact of [redactGitUrl, redactEditableGitUrl, redactGitText]) {
      expect.soft(redact(url)).toBe(new URL(url).href);
    }
    const secret = randomBytes(8).toString('hex');
    expect(redactGitText(`${scheme}://user:${secret}@app/src/index.js`).includes(secret)).toBe(
      false,
    );
    expect(redactGitText(`${scheme}://user:${secret}/part@app/src/index.js`).includes(secret)).toBe(
      false,
    );
  },
);

it('keeps a versioned package path in a Vite source map', () => {
  const url = 'vite://app/src/pkg@1.2.3/index.js';
  expect(redactGitText(url)).toBe(url);
});

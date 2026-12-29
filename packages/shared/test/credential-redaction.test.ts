import { execFileSync } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  COMPOSER_AUTH_LINES,
  CREDENTIAL_WITHHELD,
  KEY_PROGRESS_LINES,
  createCredentialLineRedactor,
  credentialRedactionLines,
  createCredentialRecordScanner,
  createCredentialStreamScanner,
  redactCredentialText,
  scanTextForCredentials,
} from '../src/credential-scan.js';
import { redactCommitDiffJson } from '../src/commit-diff-artifact.js';

describe('committed-secret rules at evidence sinks', () => {
  it('uses every scanner nomination and preserves other lines and their endings', () => {
    const secret = randomBytes(24).toString('hex');
    const lines = [
      'ordinary text',
      `TOKEN="${secret}"`,
      `password: ${secret}`,
      `const key = "ghp_${randomBytes(18).toString('hex')}";`,
      `postgres://account:${secret}@host/db`,
      'no changes here',
    ];
    const text = lines.join('\r\n');
    const hits = new Set(scanTextForCredentials('fixture', text).map((h) => h.line));
    expect(hits.size).toBe(4);
    const safe = redactCredentialText(text);
    expect(safe).toBe(
      lines.map((s, i) => (hits.has(i + 1) ? CREDENTIAL_WITHHELD : s)).join('\r\n'),
    );
    expect(redactCredentialText(safe)).toBe(safe);
  });
  it('withholds the private key body as well as its nominated marker', () => {
    const body = randomBytes(64).toString('base64');
    const label = ['PRIVATE', 'KEY'].join(' ');
    const begin = ['-----BEGIN', label + '-----'].join(' ');
    const end = ['-----END', label + '-----'].join(' ');
    const text = `before\n${begin}\n${body}\n${end}\nafter\n`;
    expect(redactCredentialText(text)).toBe(
      `before\n${CREDENTIAL_WITHHELD}\n${CREDENTIAL_WITHHELD}\n${CREDENTIAL_WITHHELD}\nafter\n`,
    );
    expect(redactCredentialText(`before\n${begin}\n${body}`)).toBe(
      `before\n${CREDENTIAL_WITHHELD}\n${CREDENTIAL_WITHHELD}`,
    );
  });
  it.each([
    'web-1  | %s',
    '[12:34:56] %s',
    '%s"',
    '%s\\n\\',
    '"%s" +',
    '# comment',
    'Version: 1',
    '%s %s',
    'warning from stderr',
  ])('withholds private key progress through END despite %s', (format) => {
    const redact = createCredentialLineRedactor();
    const label = ['RSA', 'PRIVATE', 'KEY-----'].join(' ');
    const body = randomBytes(46).toString('base64');
    for (const line of [
      '-----BEGIN ' + label,
      'Proc-Type: 4,ENCRYPTED',
      'DEK-Info: AES-256-CBC,' + randomBytes(16).toString('hex'),
      '',
      body,
      format.replaceAll('%s', body),
      body,
      '-----END ' + label,
    ]) {
      expect(redact(line) === CREDENTIAL_WITHHELD).toBe(true);
    }
    expect(redact('ready')).toBe('ready');
  });

  it('resumes progress after the key budget, including a lone BEGIN mention', () => {
    expect(KEY_PROGRESS_LINES).toBe(200);
    const begin = 'found -----BEGIN ' + ['RSA', 'PRIVATE', 'KEY-----'].join(' ');
    const lines = [begin, 'Starting web server', 'Starting web server', 'ready'];
    const withheld = Array<string>(3).fill(CREDENTIAL_WITHHELD);
    const limits = { keyProgressLines: 3 };
    expect(lines.map(createCredentialLineRedactor(limits))).toEqual([...withheld, 'ready']);
    // Stored evidence still withholds an unfinished block through EOF.
    expect(redactCredentialText(lines.join('\n'), limits)).toBe(
      [...withheld, CREDENTIAL_WITHHELD].join('\n'),
    );
  });

  it('restarts the progress key budget on a new BEGIN', () => {
    const label = ['PRIVATE', 'KEY-----'].join(' ');
    const body = Array.from({ length: 3 }, () => randomBytes(48).toString('base64'));
    const lines = [
      'found -----BEGIN ' + label,
      'Starting web server',
      'Starting web server',
      '-----BEGIN ' + label,
      ...body,
      '-----END ' + label,
    ];
    const shown = lines.map(createCredentialLineRedactor({ keyProgressLines: 4 }));
    for (const line of body) expect(shown).not.toContain(line);
  });

  it('withholds NUL content entirely even when discovery skips it', () => {
    const text = `before\0\nTOKEN="${randomBytes(24).toString('hex')}"\nafter`;
    expect(scanTextForCredentials('fixture', text)).toEqual([]);
    expect(redactCredentialText(text)).toBe(CREDENTIAL_WITHHELD);
  });
  it('keeps non-secret content byte for byte, including placeholders and mixed endings', () => {
    const text = 'token = process.env.TOKEN;\r\nconst a = 1;\npassword="placeholder"\r\n';
    expect(redactCredentialText(text)).toBe(text);
  });
  it.each([
    '{"files":[',
    '{"files":[{}]}',
    '{"files":[]}',
    '{"headSha":null,"fileCount":1,"truncated":false,"files":[{"oldContent":"","newContent":""}]}',
  ])('returns a renderable withheld artifact for malformed or partial JSON: %s', (text) => {
    const safe = JSON.parse(redactCommitDiffJson(text));
    expect(safe).toMatchObject({
      headSha: null,
      fileCount: 1,
      truncated: false,
      files: [
        {
          path: 'withheld',
          status: 'modified',
          binary: false,
          truncated: false,
          unreadable: true,
          unreadableReason: CREDENTIAL_WITHHELD,
          oldContent: '',
          newContent: '',
        },
      ],
    });
  });
});

describe('common secret shapes beyond key=value', () => {
  const secret = () => `a1${randomBytes(20).toString('hex')}`;
  const flagged = (line: string) => scanTextForCredentials('f', line).map((h) => h.line);
  // Built, not literal: secret scanners read `--flag word` in source as a CLI credential.
  const FLAG = '--';
  it.each(['"', "'", '`'])('withholds a bare assignment before a closing %s', (quote) => {
    const line = 'log: ' + quote + 'password=' + secret() + quote;
    expect(flagged(line)).toEqual([1]);
    expect(redactCredentialText(line) === CREDENTIAL_WITHHELD).toBe(true);
  });

  it('bounds Composer scanning on a long run of flags without a key', () => {
    // Isolate synchronous backtracking so a regression cannot hang the test runner.
    const source = new URL('../src/credential-scan.ts', import.meta.url).href;
    const cpuMs = execFileSync(
      process.execPath,
      [
        '--input-type=module',
        '--eval',
        `
        import { scanTextForCredentials } from ${JSON.stringify(source)};
        const line = 'composer config ' + '--aa '.repeat(200) + 'x';
        const start = process.cpuUsage();
        const hits = scanTextForCredentials('f', line);
        const spent = process.cpuUsage(start);
        if (hits.length) throw new Error('Flags alone are not credentials');
        process.stdout.write(String((spent.user + spent.system) / 1000));
      `,
      ],
      { timeout: 3000, encoding: 'utf8' },
    );
    expect(Number(cpuMs)).toBeLessThan(100);
  });

  it.each([
    ['http-basic', ''],
    ['http-basic', '--global '],
    ['http-basic', '--global --auth -- '],
    ['bearer', '-g -a '],
    ['bearer', ''],
    ['gitlab-token', '--global '],
    ['github-oauth', ''],
  ])('withholds composer config %s credentials (%s)', (key, flags) => {
    const user = key === 'http-basic' ? (flags ? '"build user" ' : 'user ') : '';
    const line = 'RUN composer config ' + flags + key + '.repo.test ' + user + secret();
    expect(flagged(line)).toEqual([1]);
    expect(redactCredentialText(line)).toBe(CREDENTIAL_WITHHELD);
  });

  it.each([
    ['http-basic', '"build user" "quoted password ', '"'],
    ['gitlab-token', 'build ', ''],
    ['bitbucket-oauth', 'build ', ''],
    ['bitbucket-oauth', '', ' "$SECRET"'],
    ['gitlab-oauth', '', ''],
    ['forgejo-token', '', ''],
    ['custom-headers', '"X-Api-Key: ', '"'],
    ['custom-headers', '"X-Client: app" "X-Secret: ', '"'],
    ['custom-headers', '"X-Client: app" "X-Site: shop" "X-Secret: ', '"'],
  ])('withholds positional %s credentials (%s)', (key, prefix, suffix) => {
    const line = 'composer config --global ' + key + '.repo.test ' + prefix + secret() + suffix;
    expect(flagged(line)).toEqual([1]);
    expect(redactCredentialText(line)).toBe(CREDENTIAL_WITHHELD);
  });

  // Greptile on PR 1794: an escaped quote ended the argument, leaving a short prefix.
  it.each([
    ['escaped quote', (v: string) => '"ab\\"' + v + '"'],
    ['joined fragments', (v: string) => "'ab'\"" + v + '"'],
    ['escaped space', (v: string) => 'ab\\ ' + v],
  ])('withholds a Composer password written as one shell word with %s', (_, word) => {
    const line = 'composer config http-basic.repo.test user ' + word(secret());
    expect(redactCredentialText(line)).toBe(CREDENTIAL_WITHHELD);
  });

  // Greptile on PR 1794: unquoting must not turn an escaped dollar sign into a variable.
  it.each([
    ['an escaped', (v: string) => '\\$' + v],
    ['a single-quoted', (v: string) => "'$" + v + "'"],
  ])('withholds a Composer password that starts with %s dollar sign', (_, word) => {
    const line = 'composer config http-basic.repo.test user ' + word(secret());
    expect(redactCredentialText(line)).toBe(CREDENTIAL_WITHHELD);
  });

  it('reads an unterminated quoted Composer argument without backtracking', () => {
    // A child process with a deadline, so a regression fails instead of hanging the runner.
    const source = new URL('../src/credential-scan.ts', import.meta.url).href;
    const out = execFileSync(
      process.execPath,
      [
        '--input-type=module',
        '--eval',
        `
        import { redactCredentialText } from ${JSON.stringify(source)};
        const tail = '\\\\"a'.repeat(50000) + '\\t'.repeat(50000);
        process.stdout.write(redactCredentialText('composer config http-basic.repo.test user "' + tail).slice(0, 15));
      `,
      ],
      { timeout: 3000, encoding: 'utf8' },
    );
    expect(out).toBe('composer config');
  });

  const letters = (bytes: number) => randomBytes(bytes).toString('hex').replace(/\d/g, 'g');
  it.each([
    'config --auth=true',
    'config --working-dir "build dir"',
    'config --working-dir=vendor',
    'config -d vendor',
    'config -f auth.json',
    'config --file auth.json',
    '-d "build dir" config',
    '-n config',
    'global config',
    '-n global --no-plugins config --auth=true',
  ])('withholds positional credentials after composer %s', (prefix) => {
    const line = 'composer ' + prefix + ' http-basic.repo.test user ' + secret();
    expect(redactCredentialText(line) === CREDENTIAL_WITHHELD).toBe(true);
  });

  it.each([
    'echo "composer -n" && composer config bearer.repo.test',
    'bash -c "composer -V" && composer config --global http-basic.repo.test user',
    'bash -c "composer config --list" && composer config bearer.repo.test',
    'echo "using composer --no-ansi" ; composer config bearer.repo.test',
    'echo "composer config bearer.repo.test" && composer config bearer.repo.test',
    'bash -c "composer -d /app" && composer config bearer.repo.test',
    'echo "composer global -n" && composer config bearer.repo.test',
    'echo "composer config --global" && composer.phar config bearer.host',
    'echo "composer config http-basic.host" && composer config bearer.host',
    'echo "composer config http-basic.repo.test user" && composer config bearer.repo.test',
    'echo "composer --working-dir /tmp" && composer config bearer.host',
    'composer config http-basic.composer.example.org user',
    'composer -d "composer dir" config bearer.host',
    'composer --working-dir="composer dir" config bearer.host',
  ])('finds the real Composer command after %s', (prefix) => {
    const line = prefix + ' "' + secret() + '"';
    expect(flagged(line)).toEqual([1]);
    expect(redactCredentialText(line) === CREDENTIAL_WITHHELD).toBe(true);
  });

  it.each([
    '{"cmd":"composer config bearer.host %s"},{"msg":"two words"}',
    '{"a":{"cmd":"composer config bearer.host %s"}, "env": "x y"}',
    'bash -lc "composer config bearer.host %s" && npm run "build prod"',
    "sh -c 'composer config bearer.host %s' && echo 'a b'",
    '["composer config bearer.host %s", "echo next"]',
  ])('recognizes the closing quote before a spaced value in %s', (template) => {
    const line = template.replace('%s', letters(2));
    expect(redactCredentialText(line) === CREDENTIAL_WITHHELD).toBe(true);
  });

  it.each([
    ' > /tmp/log',
    ' 2>/dev/null',
    '>>log',
    '>log more',
    ' < input',
    '<in more',
    " 'next argument'",
    '"}',
    '", "next": true}',
    '", "echo next"]',
  ])('withholds a short Composer password before %j', (tail) => {
    const line = 'composer config http-basic.repo.test user ' + letters(2) + tail;
    expect(redactCredentialText(line) === CREDENTIAL_WITHHELD).toBe(true);
  });

  it.each(['\n', '\r\n'])(
    'withholds every physical line of continued Composer input (%j)',
    (nl) => {
      const parts = ['composer ', 'config http-basic.repo.test ', 'user ' + secret(), secret()];
      const command = parts.join('\\' + nl);
      const text = ['before', command, 'after'].join(nl);
      expect(flagged(text)).toEqual([2, 3, 4, 5]);
      expect(redactCredentialText(text)).toBe(
        ['before', ...parts.map(() => CREDENTIAL_WITHHELD), 'after'].join(nl),
      );
      const read = 'composer config bearer.repo.test \\' + nl + ' "$TOKEN"';
      expect(redactCredentialText(read)).toBe(read);
    },
  );

  it.each(['require', 'install', 'config platform.php'])(
    'keeps streamed composer %s continuations visible',
    (command) => {
      const lines = ['composer ' + command + ' \\', '  vendor/package \\', '  --no-interaction'];
      expect(lines.map(createCredentialLineRedactor())).toEqual(lines);
    },
  );

  it.each([
    ['composer config bear\\', 'er.host '],
    ['composer conf\\', 'ig github-oauth.host '],
    ['composer config http-basic.\\', 'host user '],
  ])('protects streamed Composer words split inside %s', (first, rest) => {
    const redact = createCredentialLineRedactor();
    redact(first);
    expect(redact(rest + secret()) === CREDENTIAL_WITHHELD).toBe(true);
    expect(redact('ready')).toBe('ready');
  });

  it.each(['-n', '--global', '-a', '--', '-d /app', '-f auth.json'])(
    'continues a streamed Composer command immediately after %s',
    (option) => {
      const redact = createCredentialLineRedactor();
      redact('composer config ' + option + '\\');
      expect(redact(' bearer.host ' + secret()) === CREDENTIAL_WITHHELD).toBe(true);
      expect(redact('ready')).toBe('ready');
    },
  );

  it('follows a streamed Composer command split before the credential key', () => {
    const redact = createCredentialLineRedactor();
    redact('composer -n \\');
    redact('config \\');
    expect(redact('http-basic.host user \\')).toBe(CREDENTIAL_WITHHELD);
    expect(redact(secret()) === CREDENTIAL_WITHHELD).toBe(true);
    expect(redact('done')).toBe('done');
  });

  it.each(['github-oauth', 'bearer'])(
    'withholds COMPOSER_AUTH %s maps in assignments and dumps',
    (key) => {
      const auth = { [key]: { 'repo.test': secret() } };
      const json = JSON.stringify(auth);
      for (const line of [
        "COMPOSER_AUTH='" + json + "'",
        "export COMPOSER_AUTH='" + json + "' composer install",
        'COMPOSER_AUTH=' + json,
        'COMPOSER_AUTH: ' + json,
        '[COMPOSER_AUTH] => ' + json,
        JSON.stringify({ COMPOSER_AUTH: json }),
        JSON.stringify({ COMPOSER_AUTH: auth }),
      ]) {
        expect(flagged(line)).toEqual([1]);
        expect(redactCredentialText(line) === CREDENTIAL_WITHHELD).toBe(true);
      }
    },
  );

  it.each([
    'COMPOSER_AUTH={}',
    "COMPOSER_AUTH='{}'",
    'COMPOSER_AUTH: {{ composer_auth }}',
    'interface Env { COMPOSER_AUTH: { bearer?: string } }',
    ...['$GITHUB_TOKEN', '${GITHUB_TOKEN}', '${{ secrets.X }}'].map(
      (token) => 'COMPOSER_AUTH: \'{"github-oauth": {"github.com": "' + token + '"}}\'',
    ),
  ])('keeps credential-free COMPOSER_AUTH visible in %s', (line) => {
    expect(flagged(line)).toEqual([]);
    expect(redactCredentialText(line)).toBe(line);
    expect(createCredentialLineRedactor()(line)).toBe(line);
  });

  it('withholds COMPOSER_AUTH with a literal among placeholders', () => {
    const json = JSON.stringify({
      'github-oauth': { 'github.com': '$GITHUB_TOKEN', 'a.test': secret() },
    });
    for (const line of [
      'COMPOSER_AUTH=' + json,
      "COMPOSER_AUTH='" + json + "'",
      "COMPOSER_AUTH: '" + json + "'",
    ]) {
      expect(flagged(line)).toEqual([1]);
      expect(redactCredentialText(line) === CREDENTIAL_WITHHELD).toBe(true);
      expect(createCredentialLineRedactor()(line) === CREDENTIAL_WITHHELD).toBe(true);
    }
  });

  it('withholds COMPOSER_AUTH whose literal hides behind a duplicate placeholder key', () => {
    const token = secret();
    for (const json of [
      '{"github-oauth": {"github.com": "' + token + '", "github.com": "$GITHUB_TOKEN"}}',
      '{"github-oauth": {"github.com": "$GITHUB_TOKEN"}, "github-oauth": {"github.com": "' +
        token +
        '"}}',
      '{"gitlab-token": {"gitlab.test": 1234567890123456789}}',
    ]) {
      for (const line of ['COMPOSER_AUTH=' + json, "COMPOSER_AUTH='" + json + "'"]) {
        expect(flagged(line)).toEqual([1]);
        expect(redactCredentialText(line) === CREDENTIAL_WITHHELD).toBe(true);
        expect(createCredentialLineRedactor()(line) === CREDENTIAL_WITHHELD).toBe(true);
      }
    }
  });

  it('withholds a JSON-encoded multi-line COMPOSER_AUTH value', () => {
    const token = secret();
    for (const line of [
      '{"COMPOSER_AUTH":"{\\n    \\"bearer\\": {\\n        \\"a.test\\": \\"' +
        token +
        '\\"\\n    }\\n}"}',
      '{"COMPOSER_AUTH":"{\\r\\n\\"bearer\\": {\\"a.test\\": \\"' + token + '\\"}}"}',
      '{"COMPOSER_AUTH":"{\\t\\"bearer\\": {\\"a.test\\": \\"' + token + '\\"}}"}',
    ]) {
      expect(redactCredentialText(line)).not.toContain(token);
      expect(createCredentialLineRedactor()(line)).not.toContain(token);
    }
  });

  it('withholds a map literal behind a placeholder prefix', () => {
    const token = secret();
    for (const value of ['${GH:-' + token + '}', '${P}-' + token]) {
      const line = `COMPOSER_AUTH='{"bearer":{"a.test":"${value}"}}'`;
      expect(redactCredentialText(line)).not.toContain(token);
      expect(createCredentialLineRedactor()(line)).not.toContain(token);
    }
    for (const value of ['$GITHUB_TOKEN', '${GITHUB_TOKEN}', '${{ secrets.X }}']) {
      const line = `COMPOSER_AUTH='{"bearer":{"a.test":"${value}"}}'`;
      expect(redactCredentialText(line)).toBe(line);
    }
  });

  it('restarts the COMPOSER_AUTH line budget on a new assignment', () => {
    const token = secret();
    const lines = [
      'Set COMPOSER_AUTH={',
      'line 1',
      'line 2',
      'COMPOSER_AUTH={',
      '  "bearer": {',
      '    "c.test": "' + token + '"',
      '  }',
      '}',
    ];
    const limits = { composerAuthLines: 4 };
    expect(redactCredentialText(lines.join('\n'), limits)).not.toContain(token);
    expect(lines.map(createCredentialLineRedactor(limits)).join('\n')).not.toContain(token);
  });

  it('withholds the password after a \\u0022 quote in a shell double-quoted COMPOSER_AUTH map', () => {
    const token = secret();
    const value = { 'http-basic': { 'a.test': { username: 'build"}}}', password: token } } };
    // The shell keeps `\u` as typed, so the inner JSON reads `\u0022` as an escaped quote.
    const pretty = JSON.stringify(value, null, 2).replace('build\\"', 'build\\u0022');
    const lines = ('COMPOSER_AUTH="' + pretty.replace(/"/g, '\\"') + '"').split('\n');
    expect(lines.some((line) => line.includes('build\\u0022}}}'))).toBe(true);
    expect(redactCredentialText(lines.join('\n'))).not.toContain(token);
    expect(lines.map(createCredentialLineRedactor()).join('\n')).not.toContain(token);
  });

  it('withholds the password after an escaped quote in a double-quoted COMPOSER_AUTH map', () => {
    const token = secret();
    const value = { 'http-basic': { 'a.test': { username: 'build"}}}', password: token } } };
    const body = JSON.stringify(value, null, 2).replace(/\\/g, '\\\\').replace(/"/g, '\\"');
    const lines = ('COMPOSER_AUTH="' + body + '"').split('\n');
    expect(lines.some((line) => line.includes('\\\\\\"}}}'))).toBe(true);
    expect(redactCredentialText(lines.join('\n'))).not.toContain(token);
    expect(lines.map(createCredentialLineRedactor()).join('\n')).not.toContain(token);
  });

  it('recognizes COMPOSER_AUTH as a credential name even for scalar dumps', () => {
    expect(flagged('COMPOSER_AUTH=' + secret())).toEqual([1]);
  });

  it('keeps prose about COMPOSER_AUTH and the following lines', () => {
    const lines = ['Set COMPOSER_AUTH={ followed by your JSON.', 'starting', 'ready'];
    const text = lines.join('\n');
    expect(flagged(text)).toEqual([]);
    expect(redactCredentialText(text)).toBe(text);
    expect(lines.map(createCredentialLineRedactor())).toEqual(lines);
  });

  it.each(['{', '}'])('ignores %s inside escaped COMPOSER_AUTH strings', (brace) => {
    const value = { bearer: { 'a.test': brace + secret(), 'b.test': secret() } };
    for (const indent of [0, 2]) {
      const json = JSON.stringify(value, null, indent).replaceAll('"', '\\"');
      const lines = ('COMPOSER_AUTH="' + json + '"').split('\n');
      const text = [...lines, 'ready'].join('\n');
      const safe = [...lines.map(() => CREDENTIAL_WITHHELD), 'ready'];
      expect(flagged(text)).toEqual(lines.map((_, i) => i + 1));
      expect(redactCredentialText(text) === safe.join('\n')).toBe(true);
      expect(
        text.split('\n').map(createCredentialLineRedactor()).join('\n') === safe.join('\n'),
      ).toBe(true);
    }
  });

  it.each(['COMPOSER_AUTH=', "export COMPOSER_AUTH='", 'COMPOSER_AUTH="', '  COMPOSER_AUTH:'])(
    'tracks a later COMPOSER_AUTH map after %s',
    (assignment) => {
      const json = JSON.stringify(
        { bearer: { 'a.test': '}' + secret(), 'b.test': secret() } },
        null,
        2,
      );
      const quote = assignment.match(/["']$/)?.[0] ?? '';
      const map = ((quote === '"' ? json.replaceAll('"', '\\"') : json) + quote).split('\n');
      const prefix = assignment.endsWith('=') ? [assignment] : [assignment, '  '];
      const lines = [...prefix, ...map, 'ready'];
      const text = lines.join('\n');
      const expected = [...prefix, ...map.map(() => CREDENTIAL_WITHHELD), 'ready'];
      expect.soft(flagged(text)).toEqual(map.map((_, i) => prefix.length + i + 1));
      expect.soft(redactCredentialText(text) === expected.join('\n')).toBe(true);
      expect(lines.map(createCredentialLineRedactor()).join('\n') === expected.join('\n')).toBe(
        true,
      );
    },
  );

  it('tracks a later COMPOSER_AUTH map only on the next nonempty line of an assignment', () => {
    const json = JSON.stringify({ bearer: { host: secret() } });
    for (const first of [
      'echo COMPOSER_AUTH',
      'Set COMPOSER_AUTH here.',
      'See the documentation for COMPOSER_AUTH:',
      'COMPOSER_AUTH=\nready',
    ]) {
      const text = first + '\n' + json;
      expect(flagged(text)).toEqual([]);
      expect(redactCredentialText(text)).toBe(text);
      expect(text.split('\n').map(createCredentialLineRedactor()).join('\n')).toBe(text);
    }
  });

  it('tracks a later COMPOSER_AUTH map within the original line budget', () => {
    const limits = { composerAuthLines: 3 };
    const map = JSON.stringify({ bearer: { host: secret() } });
    const check = (following: string[], expected: string[]) => {
      const assignment = 'COMPOSER_AUTH=';
      const lines = [assignment, ...following];
      const safe = [assignment, ...expected];
      expect(redactCredentialText(lines.join('\n'), limits)).toBe(safe.join('\n'));
      expect(lines.map(createCredentialLineRedactor(limits))).toEqual(safe);
    };
    check(['', map], ['', CREDENTIAL_WITHHELD]);
    check(['', '', map], ['', '', map]);
    check(['', '{', 'ready'], ['', CREDENTIAL_WITHHELD, 'ready']);
  });

  it('carries command prefixes from sibling strings without retaining their arguments', () => {
    const { scan } = createCredentialRecordScanner();
    scan(['composer config bea\\'], 0);
    scan(['composer config http-\\'], 0);
    scan(['info'], 0);
    expect(scan(['rer.repo.test \\'], 1).composer).toBe(true);
    scan(['info'], 1);
    expect(scan([secret()], 2).composer).toBe(true);
    expect(scan(['ready'], 3).composer).toBe(false);
  });

  it('charges only one line for a pending assignment across blank fields and metadata', () => {
    const { scan } = createCredentialRecordScanner({ composerAuthLines: 4 });
    scan(['COMPOSER' + '_AUTH='], 0);
    scan(['info'], 0);
    for (const field of ['info', '', ' ', 'message']) scan([field], 1);
    scan(['info'], 2);
    expect(scan(['{'], 2).block).toBe(true);
    expect(scan([secret()], 3).block).toBe(true);
    expect(scan(['ready'], 4).block).toBe(false);
  });

  it('charges the map budget once per output record even with several decoded fields', () => {
    const scan = createCredentialStreamScanner({ composerAuthLines: 3 });
    expect(scan('message', 0).block).toBe(false);
    expect(scan('COMPOSER' + '_AUTH={', 0).block).toBe(true);
    for (const field of ['level', 'info', 'message', '"host":']) {
      expect(scan(field, 1).block).toBe(true);
    }
    expect(scan(secret(), 2).block).toBe(true);
    expect(scan('ready', 3).block).toBe(false);
  });

  it('limits a truncated COMPOSER_AUTH dump to its line budget', () => {
    expect(COMPOSER_AUTH_LINES).toBe(50);
    const limits = { composerAuthLines: 3 };
    const lines = ['COMPOSER_AUTH={', '  "bearer": {},', '  "bearer": {},', 'ready'];
    const text = lines.join('\n');
    const safe = [...Array<string>(3).fill(CREDENTIAL_WITHHELD), 'ready'];
    expect(scanTextForCredentials('f', text, limits).map((h) => h.line)).toEqual([1, 2, 3]);
    expect(redactCredentialText(text, limits)).toBe(safe.join('\n'));
    expect(lines.map(createCredentialLineRedactor(limits))).toEqual(safe);
  });

  it('recognizes a pending Composer map after a lone CR', () => {
    const map = JSON.stringify({ bearer: { host: secret() } });
    expect(flagged('\rCOMPOSER_AUTH:\n\r' + map)).toEqual([2]);
  });

  it('withholds a multiline COMPOSER_AUTH value and resumes after its closing brace', () => {
    const json = JSON.stringify({ bearer: { 'repo.test': secret() + '}' } }, null, 2);
    const lines = ("export COMPOSER_AUTH='" + json + "'").split('\n');
    const text = [...lines, 'done'].join('\n');
    expect(flagged(text)).toEqual(lines.map((_, i) => i + 1));
    expect(redactCredentialText(text).split('\n')).toEqual([
      ...lines.map(() => CREDENTIAL_WITHHELD),
      'done',
    ]);
    expect([...lines, 'done'].map(createCredentialLineRedactor())).toEqual([
      ...lines.map(() => CREDENTIAL_WITHHELD),
      'done',
    ]);
  });

  it.each([
    'COMPOSER_AUTH=$VALUE',
    'export COMPOSER_AUTH="$VALUE"',
    'COMPOSER_AUTH_SOURCE=local',
    'printenv COMPOSER_AUTH',
  ])('keeps references to COMPOSER_AUTH visible (%s)', (line) => {
    expect(flagged(line)).toEqual([]);
  });

  it('bounds Composer options, continuations and command endings in a child process', () => {
    const source = new URL('../src/credential-scan.ts', import.meta.url).href;
    execFileSync(
      process.execPath,
      [
        '--input-type=module',
        '--eval',
        `
      import { createCredentialLineRedactor, redactCredentialText } from ${JSON.stringify(source)};
      import { randomBytes } from 'node:crypto';
      const long = randomBytes(25000).toString('hex');
      const short = randomBytes(2).toString('hex');
      for (const text of [
        'COMPOSER_AUTH' + ' '.repeat(50000) + '= ' + ' '.repeat(50000) + 'x',
        'COMPOSER_AUTH=' + JSON.stringify({ bearer: { host: long } }),
        'COMPOSER_AUTH: ' + '{'.repeat(50000) + '}'.repeat(50000),
        'composer config ' + '--auth=true '.repeat(5000),
        'composer config --working-dir "' + long,
        'composer config ' + '-f auth.json --file auth.json '.repeat(2000),
        'composer ' + '-d . '.repeat(10000) + 'config',
        'composer ' + '-n '.repeat(17000) + 'global config',
        'composer global config ' + ' '.repeat(50000),
        'composer config ' + String.fromCharCode(92, 10).repeat(25000) + 'platform.php',
        'composer config bearer.repo.test ' + short + ' ' + '2'.repeat(50000) + '>',
        'composer config bearer.repo.test ' + short + ' '.repeat(50000) + '>',
        'composer config -- bearer.repo.test -' + long,
        'echo "composer -n" && '.repeat(3000) + 'composer config bearer.host "' + long + '"',
        'composer config custom-headers.host ' + '"X-Client: app" '.repeat(4000),
        'composer config bearer.host ' + String.fromCharCode(92).repeat(50000),
        'composer ' + '-d "composer dir" '.repeat(3000) + 'config',
        'composer -d '.repeat(5000) + 'vendor config',
        'composer config bearer.host ' + long + '"} "two words"',
        'composer config bearer.repo.test ' + short + '"' + long,
        'composer config bearer.repo.test ' + short + '", "' + ' '.repeat(50000),
        '["composer config http-basic.host deploy"' + '\\t'.repeat(50000) + ',' + '\\t'.repeat(50000),
        '["composer config http-basic.host deploy", "' + (String.fromCharCode(92) + '"').repeat(50000),
        '{"a":"' + (String.fromCharCode(92) + '"').repeat(50000) + '","c":"composer config http-basic.host deploy"}',
      ]) redactCredentialText(text);
      const stream = createCredentialLineRedactor();
      const slash = String.fromCharCode(92);
      stream('COMPOSER_AUTH={' + ' '.repeat(50000) + 'prose');
      stream('COMPOSER_AUTH="{' + (slash + '"{').repeat(50000));
      stream(slash.repeat(50000) + '}'.repeat(50000));
      stream('COMPOSER_AUTH=' + long);
      stream('export COMPOSER_AUTH=' + String.fromCharCode(39) + '{');
      stream(JSON.stringify(long + slash.repeat(50000)));
      stream('}');
      stream('composer config ' + long + slash);
      stream('composer config bear' + slash);
      stream('er.' + long + ' ' + long);
      stream('composer require ' + long + slash);
      stream(long);
      stream('composer config ' + '--global '.repeat(6000) + slash);
      stream('custom-headers.host ' + slash);
      stream(long + slash.repeat(50000));
      stream('-----BEGIN ' + 'PRIVATE KEY-----');
      stream('DEK-Info: ' + long);
      stream(long);
      stream(long + '!');
      stream('web-1  | ' + long + slash.repeat(50000));
      stream('-----END '.repeat(10000) + 'PRIVATE KEY-----');
    `,
      ],
      { timeout: 3000 },
    );
  });

  it.each(['-- bearer.repo.test', 'bearer.repo.test --', '-- http-basic.repo.test -user'])(
    'treats a leading dash as literal after the Composer separator in %s',
    (args) => {
      const line = 'composer config ' + args + ' -' + secret();
      expect(redactCredentialText(line) === CREDENTIAL_WITHHELD).toBe(true);
    },
  );

  it.each(['', '; next', ' && next', ' | next', ' \\', ' # comment', ' --global'])(
    'withholds a digit-free Composer password before %j',
    (end) => {
      const line = 'composer config http-basic.repo.test user ' + letters(3) + end;
      expect(redactCredentialText(line)).toBe(CREDENTIAL_WITHHELD);
    },
  );

  it.each([
    'bearer.repo.test --global ',
    'http-basic.repo.test --global user ',
    'http-basic.repo.test user -g ',
  ])('skips Composer options after the key in %s', (args) => {
    const line = 'composer config ' + args + secret();
    expect(redactCredentialText(line)).toBe(CREDENTIAL_WITHHELD);
  });

  it.each(['Authorization: Bearer ', 'Authorization: Basic ', 'X-Api-Key: ', 'Private-Token: '])(
    'withholds a short Composer custom header credential in %s',
    (header) => {
      const line =
        'composer config custom-headers.repo.test "X-Client: app" "' + header + letters(2) + '"';
      expect(redactCredentialText(line)).toBe(CREDENTIAL_WITHHELD);
    },
  );

  it.each([
    'composer config http-basic.repo.test --global user',
    'composer config http-basic.repo.test user --global',
    'composer config bearer.repo.test --global',
    'composer config custom-headers.repo.test "Accept: application/vnd.github.v3+json"',
    'composer config custom-headers.repo.test "User-Agent: Composer/2.7"',
    'composer config custom-headers.repo.test "Authorization: Bearer ${TOKEN_V2}"',
    'composer config custom-headers.repo.test "X-Api-Key: ${API_KEY_V2}"',
    'Run composer config http-basic.repo.example.org to set the login',
    'composer config github-oauth.github.com and then install',
    'composer config --global http-basic.repo.test',
    'composer config bearer.repo.test "$TOKEN"',
    'composer config --global github-oauth.github.com ' + '<token>',
    'composer config custom-headers.repo.test "X-Client: app" "X-Token: $TOKEN"',
    'composer config bitbucket-oauth.repo.test "$KEY" "$SECRET"',
    'composer config custom-headers.repo.test "Authorization: Bearer\r$TOKEN"',
    'composer config platform.php 8.3',
  ])('leaves Composer reads, placeholders and unrelated settings alone: %s', (line) => {
    expect(redactCredentialText(line)).toBe(line);
  });

  it.each([
    ['token-like URL userinfo', (v: string) => `https://${v}@example.com/mcp`, 'credential URL'],
    [
      'token URL after a placeholder URL',
      (v: string) => `curl https://your-token-placeholder-1@host https://${v}@example.com/mcp`,
      'credential URL',
    ],
    [
      'credential query parameter',
      (v: string) => `https://h/p?x=1&access_token=${v}&y=2`,
      'credential URL',
    ],
    [
      'flag with next-argument value',
      (v: string) => `run --token ${v} --verbose`,
      'credential assignment',
    ],
    [
      'flag separated from its value by a lone carriage return',
      (v: string) => ['run ', FLAG, 'token', '\r', v].join(''),
      'credential assignment',
    ],
    [
      'lone CR before an assignment separator',
      (v: string) => 'password\r=' + v,
      'credential assignment',
    ],
    [
      'lone CR after an assignment separator',
      (v: string) => 'password=\r' + v,
      'credential assignment',
    ],
    [
      'lone CR after an env prefix',
      // Brackets keep the bare scalar rule from matching the value first.
      (v: string) => 'GITHUB_TOKEN=' + v + '[]\rgh api /user',
      'credential assignment',
    ],
    [
      'lone CR after the authorization scheme',
      (v: string) => 'Authorization: Bearer\r' + v,
      'credential assignment',
    ],
    [
      'lone CR around the authorization colon',
      (v: string) => 'Authorization\r:\rBearer ' + v,
      'credential assignment',
    ],
    [
      'lone CR before a Composer argument',
      (v: string) => 'composer config bearer.repo.test\r' + v,
      'credential assignment',
    ],
    [
      'lone CR after the Composer command',
      (v: string) => 'composer\rconfig bearer.repo.test ' + v,
      'credential assignment',
    ],
    [
      'lone CR before a bracketed key closes',
      (v: string) => "config['password'\r]=" + v,
      'credential assignment',
    ],
    [
      'lone CR before a Composer redirect',
      (v: string) => 'composer config bearer.repo.test ' + v.slice(0, 4) + '\r2>/dev/null',
      'credential assignment',
    ],
    [
      'lone CR around a Composer auth separator',
      (v: string) => 'COMPOSER_AUTH\r=\r' + JSON.stringify({ bearer: { host: v } }),
      'credential assignment',
    ],
    [
      'lone CR inside a Composer auth map opener',
      (v: string) => 'COMPOSER_AUTH={\r' + JSON.stringify({ bearer: { host: v } }).slice(1),
      'credential assignment',
    ],
    ['api-key flag', (v: string) => `tool --api-key ${v}`, 'credential assignment'],
    ['env prefix', (v: string) => `GITHUB_TOKEN=${v} gh api /user`, 'credential assignment'],
    [
      'exported env prefix',
      (v: string) => `cd x; export API_KEY=${v} node a.js`,
      'credential assignment',
    ],
    [
      'Authorization Bearer',
      (v: string) => `curl -H "Authorization: Bearer ${v}" https://x`,
      'credential assignment',
    ],
    [
      'Proxy-Authorization Basic',
      (v: string) => `proxy-authorization: basic ${v}`,
      'credential assignment',
    ],
  ])('flags and redacts: %s', (_name, make, kind) => {
    const v = secret();
    const line = make(v);
    expect(scanTextForCredentials('f', line)).toEqual([{ file: 'f', line: 1, kind }]);
    expect(redactCredentialText(`a\n${line}\nb`)).toBe(`a\n${CREDENTIAL_WITHHELD}\nb`);
  });
  it.each([
    'git clone https://git@github.com/org/repo',
    'ssh://git@github.com:org/repo',
    'https://user@host/path',
    'mailto:a@b.c',
    `https://${'ab1'.repeat(3)}@host`,
    'https://your-token-placeholder-1@host',
    `run ${FLAG}token $TOKEN ${FLAG}verbose`,
    `run ${FLAG}token \${TOKEN}`,
    `run ${FLAG}token <your-token>`,
    `run ${FLAG}token ${FLAG}verbose`,
    "if (typeof token === 'string') {",
    "'password' => '',",
    "'password' => '${DB_PASSWORD}',",
    'token := ""',
    'password == ""',
    'def f(password: str="")',
    'password==""',
    "'password'=>'${DB_PASSWORD}',",
    'token: see below for details',
    'Unexpected token: identifier "foo"',
    'token: run `gh auth login` first',
    'secret: Secret "app-tls" not found',
    "Invalid password: user 'admin' rejected",
    'GITHUB_TOKEN=$OTHER gh api /user',
    'curl -H "Authorization: Bearer ${TOKEN}" https://x',
    'Authorization: Bearer <token>',
    `Pass ${FLAG}token followed by your personal access token.`,
    `Use the ${FLAG}password option to set it.`,
    `Run gh auth login ${FLAG}with-token then ${FLAG}token flag is optional`,
    'Set the header Authorization: Bearer token for each call.',
    'See https://docs.example.test/page?token=see-below for details',
    'MY_TOKEN=foo some-command',
    // A quote that opens the next string, or a format or bind marker, is not a value.
    'connect(password=f"{prefix}-{suffix}")',
    'SECRET_PATTERN=r"^[a-z]+$"',
    'client(token=b"")',
    'var secret=@"c:\\x";',
    'cur.execute("SELECT id FROM s WHERE token=?", (t,))',
    'log.info("token=%s", t)',
    'q = "UPDATE u SET password=:password"',
  ])('keeps clean: %s', (line) => {
    expect(flagged(line)).toEqual([]);
  });
  it.each([
    'tokenCount: 5',
    'tokenBudget: 1000',
    'token_type: "Bearer"',
    'token_limit = "' + 'a1'.repeat(15) + '"',
    'maxTokens: "' + 'a1'.repeat(15) + '"',
    'apiKeyRef: "vault/x"',
    'secret-version: "' + 'a1'.repeat(15) + '"',
  ])('does not treat a metadata key as a credential: %s', (line) => {
    expect(flagged(line)).toEqual([]);
  });
  it.each([
    '{"type":"system","subtype":"init","apiKeySource":"ANTHROPIC_API_KEY","model":"m:cloud"}',
    'apiKeySource: "user"',
    'token_source: "CLAUDE_CODE_OAUTH_TOKEN"',
  ])('lets a source key name where the credential came from: %s', (line) => {
    expect(flagged(line)).toEqual([]);
  });
  it.each([
    `apiKeySource: "${secret()}"`,
    `token_source: "${'ab'.repeat(12)}"`,
    'apiKeySource: "user", apiKey: "' + secret() + '"',
  ])('still flags a secret-looking value under or beside a source key: %#', (line) => {
    expect(flagged(line)).toEqual([1]);
  });
  it.each([
    `secret_key_base: "${secret()}"`,
    `password_hash: "${secret()}"`,
    `access_token: "${secret()}"`,
    `apiKey: "${secret()}"`,
  ])('keeps earlier segments credential-named: %#', (line) => {
    expect(flagged(line)).toEqual([1]);
  });
  it.each([
    ['userinfo', 'a1'.repeat(100_000) + '@', 'https://'],
    ['query', '&a'.repeat(100_000), 'https://h/p?'],
    ['flag', `${FLAG}token `.repeat(25_000), ''],
    ['flag key', '--a_'.repeat(50_000), ''],
    ['env prefix', 'A_'.repeat(100_000), ''],
    ['env prefix equals', 'A_TOKEN=$X '.repeat(20_000), ''],
    ['authorization', 'Authorization: '.repeat(15_000), ''],
    ['metadata key', 'a_'.repeat(100_000), ''],
  ])('completes on pathological input: %s', (_name, body, prefix) => {
    expect(scanTextForCredentials('f', prefix + body)).toEqual([]);
  });
});

describe('T994w preview coverage', () => {
  const value = randomBytes(16).toString('hex');
  const hits = (command: string, trimStart = 0, trimEnd = 0) => {
    const lines = command.split('\n');
    return credentialRedactionLines(command, (line, start, end) => {
      const offset = lines[line - 1]!.indexOf(value);
      return offset >= 0 && start >= offset + trimStart && end <= offset + value.length - trimEnd;
    });
  };

  it('T994w-2 treats a shell comment after a lone HTTP basic user as the command end', () => {
    const prefix = 'composer config http-basic.host ';
    for (const suffix of [' # CI auth token', ' #auth token $x']) {
      const command = prefix + randomBytes(16).toString('hex') + suffix;
      expect.soft(hits(command)).toEqual(new Set([1]));
      expect.soft(scanTextForCredentials('f', command)).toHaveLength(1);
      expect(hits(prefix + value + suffix)).toEqual(new Set());
    }
    expect(hits(prefix + 'user "#' + randomBytes(16).toString('hex') + '"')).toEqual(new Set([1]));
  });

  it('T994w-fix checks a token-like HTTP basic user only without a real password', () => {
    const prefix = 'composer config http-basic.host ';
    const user = prefix + randomBytes(16).toString('hex');
    for (const suffix of ['', ' $x', ' --global $x']) {
      expect.soft(hits(user + suffix)).toEqual(new Set([1]));
    }
    expect.soft(hits(prefix + 'ci-user01 "$PASSWORD"')).toEqual(new Set());
    expect.soft(hits(user + ' --global "$PASSWORD"')).toEqual(new Set());
    expect(hits(prefix + 'user $x')).toEqual(new Set());
    expect(hits(prefix + value)).toEqual(new Set());
    expect(hits(user + ' ' + value)).toEqual(new Set());
    expect(hits(user + ' ' + value, 1)).toEqual(new Set([1]));
  });

  it('T994w-2 stops the HTTP basic user at its JSON boundary', () => {
    const prefix = 'composer config http-basic.host ';
    const token = randomBytes(16).toString('hex');
    const wrap = (user: string) => JSON.stringify({ command: prefix + user, version: '1.0.0' });
    expect.soft(hits(wrap('admin'))).toEqual(new Set());
    expect(hits(wrap(token))).toEqual(new Set([1]));
    expect.soft(hits(wrap(value))).toEqual(new Set());
    // The next item of an argv array is the password, whatever the user name.
    for (const user of ['admin', token, value]) {
      expect.soft(hits(JSON.stringify([prefix + user, 'version1']))).toEqual(new Set([1]));
    }
    expect(hits(prefix + 'admin"' + token + '"')).toEqual(new Set([1]));
  });

  it.each([',', '}', ']'])('checks a quoted HTTP basic password starting with %s', (mark) => {
    const prefix = 'x="run composer config http-basic.host admin \t"';
    for (const gap of ['', ' \t', '],']) {
      const line = prefix + mark + gap + randomUUID() + '"';
      expect.soft(hits(line)).toEqual(new Set([1]));
      expect.soft(scanTextForCredentials('f', line)).toHaveLength(1);
      expect.soft(createCredentialLineRedactor()(line) === CREDENTIAL_WITHHELD).toBe(true);
    }
  });

  it.each(['trailing blanks', 'earlier quoted user'])(
    'ends an HTTP basic command at its JSON boundary with %s',
    (shape) => {
      const prefix = 'composer config http-basic.host ';
      const command = (user: string) =>
        shape === 'trailing blanks'
          ? prefix + user + ' '
          : prefix + '"build" $PASSWORD && ' + prefix + user;
      const wrap = (user: string) => JSON.stringify({ command: command(user), version: '1.0.0' });
      expect.soft(hits(wrap('admin'))).toEqual(new Set());
      expect.soft(scanTextForCredentials('f', wrap('admin'))).toHaveLength(0);
      expect.soft(hits(wrap(value))).toEqual(new Set());
      expect.soft(hits(wrap(randomUUID()))).toEqual(new Set([1]));
      const password = randomBytes(2).toString('hex');
      for (const argv of [
        [command('admin'), password],
        { command: command('admin'), args: [password] },
      ]) {
        expect.soft(hits(JSON.stringify(argv))).toEqual(new Set([1]));
      }
    },
  );

  it('withholds a secret-looking HTTP basic password starting with a hash', () => {
    const prefix = 'composer config http-basic.host admin #';
    for (const password of [randomBytes(4).toString('hex') + '1', randomUUID()]) {
      const line = prefix + password;
      expect.soft(hits(line)).toEqual(new Set([1]));
      expect.soft(scanTextForCredentials('f', line)).toHaveLength(1);
      expect.soft(createCredentialLineRedactor()(line) === CREDENTIAL_WITHHELD).toBe(true);
    }
  });

  it('ends HTTP basic at an unquoted one-word comment', () => {
    const prefix = 'composer config http-basic.host ';
    expect.soft(hits(prefix + 'admin #ci')).toEqual(new Set());
    expect.soft(scanTextForCredentials('f', prefix + 'admin #ci')).toHaveLength(0);
    expect.soft(hits(prefix + value + ' #ci')).toEqual(new Set());
    expect.soft(hits(prefix + randomUUID() + ' #ci')).toEqual(new Set([1]));
    // A longer word without a digit is a password a shell may pass literally.
    const letters =
      '#' + Array.from(randomBytes(12), (b) => String.fromCharCode(97 + (b % 26))).join('');
    expect.soft(hits(prefix + 'admin ' + letters)).toEqual(new Set([1]));
    expect.soft(hits(JSON.stringify([prefix + 'admin ' + letters]))).toEqual(new Set([1]));
    const password = '#' + randomBytes(2).toString('hex');
    expect.soft(hits(prefix + "admin '" + password + "'")).toEqual(new Set([1]));
    expect.soft(hits(prefix + 'admin \\' + password)).toEqual(new Set([1]));
  });

  it('T994w-3 reads an empty HTTP basic password as absent', () => {
    const prefix = 'composer config http-basic.host ';
    for (const empty of ['""', "''"]) {
      expect
        .soft(hits(prefix + randomBytes(16).toString('hex') + ' ' + empty))
        .toEqual(new Set([1]));
    }
    expect(hits(prefix + 'user ""')).toEqual(new Set());
  });

  it('T994w-3 reads the password that follows a JSON command string', () => {
    const prefix = 'composer config http-basic.host ';
    const password = 'pw' + randomBytes(3).toString('hex').replace(/\d/g, 'q');
    expect
      .soft(hits(JSON.stringify({ command: prefix + 'deploy', args: [password] })))
      .toEqual(new Set([1]));
    expect.soft(hits(JSON.stringify([prefix + 'deploy', password]))).toEqual(new Set([1]));
    expect.soft(hits(JSON.stringify([prefix + 'deploy', '$PASSWORD']))).toEqual(new Set());
    expect
      .soft(hits(JSON.stringify({ command: prefix + 'deploy', args: [value] })))
      .toEqual(new Set());
    expect(hits(JSON.stringify({ command: prefix + 'admin', version: '1.0.0' }))).toEqual(
      new Set(),
    );
  });

  it('T994w-3 judges a UUID header name and a token-shaped auth host', () => {
    expect
      .soft(hits(`composer config custom-headers.host "${randomUUID()}: x"`))
      .toEqual(new Set([1]));
    const host = randomBytes(8).toString('hex') + '.' + randomBytes(8).toString('hex');
    const auth =
      "COMPOSER_AUTH='" +
      JSON.stringify({ 'http-basic': { [host]: { username: '$U', password: '$P' } } }) +
      "'";
    expect(scanTextForCredentials('f', auth)).toHaveLength(1);
  });

  it.each(['Authorization: Bearer ', 'X-Api-Key:', 'X-Token: '])(
    'checks only the value of a quoted Composer header %s',
    (header) => {
      const command = `composer config custom-headers.host "${header}${value}"`;
      expect(hits(command, 1)).toEqual(new Set([1]));
      expect(hits(command, 0, 1)).toEqual(new Set([1]));
      expect(hits(command + ` "X-Token: ${randomBytes(8).toString('hex')}"`)).toEqual(new Set([1]));
      expect(hits(command)).toEqual(new Set());
    },
  );

  it.each(['X-B3-TraceId', 'Strict-Transport-Security', 'X-Auth0-Client'])(
    'T994w-2 recognizes a Composer header name %s without exempting its value',
    (name) => {
      const header = (text: string) =>
        'composer config custom-headers.host "' + name + ': ' + text + '"';
      expect.soft(hits(header('$TRACE'))).toEqual(new Set());
      expect.soft(hits(header('app'))).toEqual(new Set());
      expect.soft(hits(header(value))).toEqual(new Set());
      expect(hits(header(value), 1)).toEqual(new Set([1]));
    },
  );

  it('T994w-fix checks the name of a Composer header independently of its covered value', () => {
    const header = (name: string) => `composer config custom-headers.host " ${name} : ${value}"`;
    expect(hits(header('X-Client'))).toEqual(new Set());
    expect(hits(header(value).replace(': ' + value, ': app'))).toEqual(new Set());
    expect(hits(header(randomBytes(16).toString('hex')))).toEqual(new Set([1]));
  });

  it.each([
    'repo.v2.acme.io',
    'composer.internal.company.io',
    'localhost:8080',
    '192.0.2.1:443',
    '2001:db8::1',
    '[2001:db8::1]:443',
  ])(
    'T994w-2 recognizes a Composer auth host %s beside placeholders and covered values',
    (host) => {
      const auth = (password: string) =>
        "COMPOSER_AUTH='" +
        JSON.stringify({ 'http-basic': { [host]: { username: '$U', password } } }) +
        "'";
      expect.soft(scanTextForCredentials('f', auth('$P'))).toEqual([]);
      expect.soft(hits(auth(value))).toEqual(new Set());
      expect(hits(auth(value), 1)).toEqual(new Set([1]));
    },
  );

  it.each([true, false])(
    'T994w-fix checks map keys independently of their covered values (escaped %s)',
    (escaped) => {
      const auth = (name: string) => {
        const json = JSON.stringify({ [name]: { host: value } }, null, 2);
        return 'COMPOSER_AUTH=' + (escaped ? '"' + json.replaceAll('"', '\\"') + '"' : json);
      };
      expect(hits(auth('bearer'))).toEqual(new Set());
      expect(hits(auth(value))).toEqual(new Set());
      expect(hits(auth(randomBytes(16).toString('hex')))).toEqual(new Set([1, 2, 3, 4, 5]));
    },
  );

  it('maps escaped JSON string boundaries back to physical columns on every line', () => {
    const map = JSON.stringify({ bearer: { host: value } }, null, 2).replaceAll('"', '\\"');
    const command = 'COMPOSER_AUTH="' + map + '"';
    const all = new Set([1, 2, 3, 4, 5]);
    expect(hits(command, 1)).toEqual(all);
    expect(hits(command, 0, 1)).toEqual(all);
    expect(hits(command.replace('  }', ',  }'))).toEqual(all);
    expect(hits(command)).toEqual(new Set());
  });
});

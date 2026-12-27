import { randomBytes } from 'node:crypto';
import { CREDENTIAL_WITHHELD } from '@haive/shared/credential-scan';
import { describe, expect, it, vi } from 'vitest';
import { parseLoginOutput } from '../step-engine/steps/workflow/_app-auth.js';
import { extractReport } from '../step-engine/steps/workflow/_browser-report.js';
import { appHealthFailures } from '../step-engine/steps/workflow/08a-browser-verify.js';
import { probeIndicatesReachable } from '../queues/cli-exec/app-reach.js';
import { runRuntimeSmoke } from '../step-engine/steps/workflow/08-phase-5-verify.js';
import * as runtime from '../step-engine/steps/workflow/_app-runtime.js';
import { appRunnerExec } from './app-runner.js';
import { ddevExec, runnerExec } from './ddev-runner.js';
import { redactRunnerPipes, redactRunnerText } from './runner-output.js';

const run = vi.hoisted(() => vi.fn());
vi.mock('./runner-probe.js', async (original) => ({
  ...(await original<typeof import('./runner-probe.js')>()),
  taskRunnerId: async () => 'runner',
}));
vi.mock('node:child_process', async (original) => {
  const { promisify } = await import('node:util');
  return {
    ...(await original<typeof import('node:child_process')>()),
    execFile: Object.assign(vi.fn(), { [promisify.custom]: run }),
  };
});

const handle = { taskId: 'task', container: 'runner', projectDir: '/repos/mine' };
const url = 'https://app.test';
const value = () => randomBytes(24).toString('hex');
const tokenUrl = (secret: string) => url + '?token' + '=' + secret;
const contact = ['http://localhost:8080', 'admin@example.com'];

it('withholds a coloured assignment in plain runner text without a NUL', () => {
  const line = '\x1b[32mpassword\x1b[0m=' + value();
  const expected = ['starting', CREDENTIAL_WITHHELD, 'ready'].join('\n');
  expect(redactRunnerText(['starting', line, 'ready'].join('\n')) === expected).toBe(true);
});

it('keeps a raw assignment hidden when an escape consumes its preceding newline', () => {
  const secret = value();
  const text = 'ok\x1b\npassword=' + secret;
  expect(redactRunnerText(text).includes(secret)).toBe(false);
  expect(redactRunnerPipes(text).includes(secret)).toBe(false);
});

it('preserves line endings when an escape joins a split assignment', () => {
  const stdout = 'pass\x1b\nword=' + value() + '\r\n';
  const expected = CREDENTIAL_WITHHELD + '\n' + CREDENTIAL_WITHHELD + '\r\n';
  expect(redactRunnerText(stdout)).toBe(expected);
  expect(redactRunnerText(stdout + 'password=' + value() + '\r')).toBe(
    expected + CREDENTIAL_WITHHELD + '\r',
  );
});

it('keeps the first stderr line after a withheld newline-terminated batch', () => {
  const stdout = 'pass\x1b\nword=' + value() + '\n';
  expect(redactRunnerPipes(stdout, 'warning\n')).toBe(
    CREDENTIAL_WITHHELD + '\n' + CREDENTIAL_WITHHELD + '\nwarning\n',
  );
});

describe.each([
  { name: 'DDEV', exec: runnerExec },
  { name: 'app', exec: appRunnerExec },
])('$name buffered reports', ({ exec }) => {
  it.each([contact.join('\n'), contact.join('\t'), ["password = '", "closing quote '"].join('\n')])(
    'keeps an HTTP 200 stack trace alongside decoded text %j',
    async (text) => {
      const secret = value();
      const trace = 'index.php (line 12)\napp.php(34):';
      const report = {
        passed: true,
        httpStatus: 200,
        pageTitle: 'Home',
        consoleErrors: [text],
        networkErrors: [],
        bodyText: [text, tokenUrl(secret), trace].join('\n'),
      };
      run.mockResolvedValueOnce({ stdout: JSON.stringify(report) + '\n', stderr: '' });
      const { output } = await exec(handle, 'probe');
      expect(output.includes(secret)).toBe(false);
      const probe = extractReport(output);
      expect(appHealthFailures(probe, '', url)).toContainEqual(
        expect.objectContaining({ description: expect.stringContaining('2 source locations') }),
      );
      expect(probe).toEqual({ ...report, bodyText: [text, CREDENTIAL_WITHHELD, trace].join('\n') });
    },
  );

  it('masks non-string credentials without losing the HTTP status', async () => {
    const token = randomBytes(4).readUInt32BE();
    const stdout = JSON.stringify({ httpStatus: 500, token, nested: { password: [value()] } });
    run.mockResolvedValueOnce({ stdout, stderr: '' });
    const { output } = await exec(handle, 'report');
    expect(JSON.parse(output)).toEqual({
      httpStatus: 500,
      token: '***',
      nested: { password: '***' },
    });
  });

  it('keeps the HTTP 500 health failure and error lists when the probe includes credentials', async () => {
    const secret = value();
    const report = {
      passed: false,
      httpStatus: 500,
      pageTitle: null,
      networkErrors: [url + '?token=' + secret, 'timeout'],
      consoleErrors: ['Authorization: ' + 'Bearer ' + secret],
      bodyText: 'failure\nmysql://' + 'db:' + secret + '@db:3306/db',
    };
    run.mockResolvedValueOnce({ stdout: JSON.stringify(report) + '\n', stderr: 'warning' });
    const { output } = await exec(handle, 'probe');
    expect(output.includes(secret)).toBe(false);
    const probe = extractReport(output);
    expect(appHealthFailures(probe, '', url)).toContainEqual(
      expect.objectContaining({ evidence: 'HTTP 500 at ' + url }),
    );
    expect(probe).toEqual({
      ...report,
      networkErrors: [CREDENTIAL_WITHHELD, 'timeout'],
      consoleErrors: [CREDENTIAL_WITHHELD],
      bodyText: 'failure\n' + CREDENTIAL_WITHHELD,
    });
  });

  it('keeps a successful login readable on stderr', async () => {
    const secret = value();
    const login = { ok: true, reason: 'ready', url: url + '?token=' + secret };
    run.mockResolvedValueOnce({ stdout: 'browser\n', stderr: JSON.stringify(login) + '\r\n' });
    const { output } = await exec(handle, 'login');
    expect(output.includes(secret)).toBe(false);
    expect(parseLoginOutput(output)).toEqual({ ok: true, reason: 'ready' });
    expect(output.endsWith('\r\n')).toBe(true);
  });

  it('preserves array elements and nested fields while hiding assignments and named secrets', async () => {
    const secret = value();
    const stdout = JSON.stringify([
      { password: secret, details: ["password => '" + secret + "'", 3] },
      null,
    ]);
    run.mockResolvedValueOnce({ stdout, stderr: '' });
    const { output } = await exec(handle, 'report');
    expect(output.includes(secret)).toBe(false);
    expect(JSON.parse(output)).toEqual([
      { password: expect.any(String), details: [CREDENTIAL_WITHHELD, 3] },
      null,
    ]);
  });
});

it('keeps decoded reports through the joined-pipe scan', async () => {
  const report = JSON.stringify({ bodyText: contact.join('\n') });
  run.mockResolvedValueOnce({ stdout: report, stderr: 'warning' });
  expect((await runnerExec(handle, 'probe')).output).toBe(report + 'warning');
});

it('still withholds a JSON object following a Composer auth assignment', async () => {
  const secret = value();
  const stdout = 'COMPOSER_AUTH=\n' + JSON.stringify({ bearer: { host: secret } });
  run.mockResolvedValueOnce({ stdout, stderr: '' });
  expect((await runnerExec(handle, 'read')).output.includes(secret)).toBe(false);
});

it('keeps credentials out of JSON keys and authorization headers', async () => {
  const secret = value();
  const stdout = [
    JSON.stringify({ [tokenUrl(secret)]: 1 }),
    JSON.stringify({ Authorization: 'Bearer ' + secret }),
  ].join('\n');
  run.mockResolvedValueOnce({ stdout, stderr: '' });
  expect((await runnerExec(handle, 'read')).output.includes(secret)).toBe(false);
});

it('tracks a private key from a masked subtree through a JSON end on stderr', async () => {
  const label = 'OPENSSH ' + 'PRIVATE KEY-----';
  const secret = value();
  const stdout = JSON.stringify({ token: ['-----BE\0GIN ' + label] }) + '\n';
  const stderr = [secret, JSON.stringify(['-----END ' + label]), 'ready'].join('\n');
  run.mockResolvedValueOnce({ stdout, stderr });
  const { output } = await runnerExec(handle, 'read');
  expect(output.includes(secret)).toBe(false);
  expect(output.endsWith('\nready')).toBe(true);
});

it.each(['\n', ''])(
  'withholds stderr through the matching key end after stdout ending in %j',
  async (ending) => {
    const label = 'OPENSSH ' + 'PRIVATE KEY-----';
    const stdout = 'start\n-----BEGIN ' + label + '\n' + value() + ending;
    const body = value();
    const stderr = [value(), body, '-----END ' + label, 'ready'].join('\n');
    run.mockResolvedValueOnce({ stdout, stderr });
    const { output } = await runnerExec(handle, 'read');
    expect(output.includes(body)).toBe(false);
    expect(output).toBe(
      ['start', ...Array(ending ? 5 : 4).fill(CREDENTIAL_WITHHELD), 'ready'].join('\n'),
    );
  },
);

it('leaves stderr alone after a closed key or when the end label differs', async () => {
  const label = 'OPENSSH ' + 'PRIVATE KEY-----';
  const begin = '-----BEGIN ' + label;
  const end = '-----END ' + label;
  for (const [stdout, stderr] of [
    [begin + '\n' + value() + '\n' + end + '\n', 'diagnostic\n' + end],
    [begin + '\n' + value() + '\n', 'diagnostic\n-----END ' + 'RSA PRIVATE KEY-----'],
  ] as const) {
    run.mockResolvedValueOnce({ stdout, stderr });
    const { output } = await runnerExec(handle, 'read');
    expect(output.endsWith(stderr)).toBe(true);
  }
});

it('keeps a key hidden across JSON elements and subsequent lines', async () => {
  const label = 'OPENSSH ' + 'PRIVATE KEY-----';
  const secret = value();
  const stdout = [
    JSON.stringify(['-----BEGIN ' + label, secret]),
    secret,
    '-----END ' + label,
    'ready',
  ].join('\n');
  run.mockResolvedValueOnce({ stdout, stderr: '' });
  const { output } = await runnerExec(handle, 'read');
  expect(output.includes(secret)).toBe(false);
  // The key spans the report's strings, so the whole report line is withheld.
  expect(output.split('\n')).toEqual([
    CREDENTIAL_WITHHELD,
    CREDENTIAL_WITHHELD,
    CREDENTIAL_WITHHELD,
    'ready',
  ]);
});

it('withholds a flag and value with no blank on either side of the join', async () => {
  const secret = value();
  run.mockResolvedValueOnce({ stdout: 'start\n--' + 'password', stderr: secret + '\nready' });
  const { output } = await runnerExec(handle, 'read');
  expect(output.includes(secret)).toBe(false);
  expect(output).toBe('start\n' + CREDENTIAL_WITHHELD + '\nready');
});

it('redacts both pipes on app command failure without losing its exit or completeness', async () => {
  const secret = value();
  const stdout = 'password=' + secret + '\n--' + 'password';
  const stderr =
    secret + '\n' + JSON.stringify({ ok: false, reason: 'failed', url: url + '?token=' + secret });
  run.mockRejectedValueOnce(Object.assign(new Error('failed'), { code: 7, stdout, stderr }));
  const result = await appRunnerExec(handle, 'login');
  expect(result.output.includes(secret)).toBe(false);
  expect(result).toMatchObject({ exitCode: 7, complete: true });
  expect(parseLoginOutput(result.output)).toEqual({ ok: false, reason: 'failed' });
});

it.each(['app-runner', 'ddev'] as const)(
  'fails the %s smoke on a credential-bearing fatal line at HTTP 200',
  async (mode) => {
    const secret = value();
    const ensure = vi
      .spyOn(runtime, 'ensureAppServing')
      .mockResolvedValueOnce({ mode, handle, url, port: 80 });
    const logger = { info: vi.fn(), warn: vi.fn() };
    try {
      const fatal = 'Fatal error: mysql://' + 'db:' + secret + '@db:3306/db';
      const marker = (mode === 'ddev' ? '' : '\n') + 'HAIVE_HTTP_CODE=200';
      run.mockResolvedValueOnce({ stdout: 'HTTP/1.1 200 OK\r\n\r\n' + fatal + marker, stderr: '' });
      const smoke = await runRuntimeSmoke({ logger } as unknown as Parameters<
        typeof runRuntimeSmoke
      >[0]);
      expect(
        JSON.stringify([smoke, logger.info.mock.calls, logger.warn.mock.calls]).includes(secret),
      ).toBe(false);
      expect(smoke).toMatchObject({
        ran: true,
        httpStatus: 200,
        passed: false,
        errorExcerpt: expect.stringContaining(CREDENTIAL_WITHHELD),
      });
    } finally {
      ensure.mockRestore();
    }
  },
);

it('keeps the DDEV status attached to a sensitive final line without a header', async () => {
  const stdout = tokenUrl(value()) + 'HAIVE_HTTP_CODE=200';
  run.mockResolvedValueOnce({ stdout, stderr: '' });
  const result = await ddevExec(handle, 'exec curl', { smoke: true });
  expect(result).toEqual({
    exitCode: 0,
    output: CREDENTIAL_WITHHELD,
    smoke: { ran: true, httpStatus: 200, passed: true, errorExcerpt: CREDENTIAL_WITHHELD },
  });
});

it.each([
  { name: 'app', exec: appRunnerExec },
  { name: 'DDEV', exec: ddevExec },
])('checks stderr before redaction on a failed $name probe', async ({ exec }) => {
  const secret = value();
  const stderr = 'SQLSTATE mysql://' + 'db:' + secret + '@db:3306/db';
  run.mockRejectedValueOnce(
    Object.assign(new Error('failed'), { code: 7, stdout: 'HAIVE_HTTP_CODE=403', stderr }),
  );
  const result = await exec({ ...handle, projectDir: '/work' }, 'curl', { smoke: true });
  expect(JSON.stringify(result).includes(secret)).toBe(false);
  expect(result).toMatchObject({
    exitCode: 7,
    smoke: { httpStatus: 403, passed: false, errorExcerpt: CREDENTIAL_WITHHELD },
  });
});

it('keeps curl status codes readable alongside redacted diagnostics', async () => {
  const secret = value();
  const ensure = vi
    .spyOn(runtime, 'ensureAppServing')
    .mockResolvedValueOnce({ mode: 'app-runner', handle, url, port: 80 });
  try {
    run.mockImplementationOnce((_bin, args: string[]) => {
      // curl appends its write-out format immediately after a body with no final LF.
      const newline = args.at(-1)?.includes('\\nHAIVE_HTTP_CODE=') ? '\n' : '';
      return { stdout: url + '?token=' + secret + newline + 'HAIVE_HTTP_CODE=500', stderr: '' };
    });
    const smoke = await runRuntimeSmoke({
      logger: { info: vi.fn(), warn: vi.fn() },
    } as unknown as Parameters<typeof runRuntimeSmoke>[0]);
    expect(smoke.errorExcerpt?.includes(secret)).toBe(false);
    expect(smoke).toMatchObject({ httpStatus: 500, passed: false });
  } finally {
    ensure.mockRestore();
  }
  run.mockResolvedValueOnce({ stdout: 'password=' + secret + '\n200', stderr: '' });
  const reach = await appRunnerExec(handle, 'reach');
  expect(reach.output.includes(secret)).toBe(false);
  expect(probeIndicatesReachable(reach.exitCode, reach.output)).toBe(true);
});

describe('redactRunnerPipes across report records', () => {
  const auth = 'COMPOSER' + '_AUTH';
  const open = auth + '={';
  const log = (message: string) => JSON.stringify({ message });
  const entry = (secret: string) => '"repo.test":"' + secret + '"';

  it.each([
    ['JSON records', (s: string) => [log(open), log(entry(s)), log('}')]],
    [
      'records with metadata and other fields',
      (s: string) =>
        [open, entry(s), '}'].map((message, time) =>
          JSON.stringify({
            level: 'info',
            time,
            message,
            ...(time === 1 && { host: 'repo.test', id: 1 }),
          }),
        ),
    ],
    ['a plain value', (s: string) => [log(open), entry(s), log('}')]],
    [
      'a plain opener until the raw map also closes',
      // The decoded brace is quoted in the raw scan, so the next record stays hidden too.
      (s: string) => [open, log(entry(s) + ','), log(entry(s)), log('}'), log('still inside'), '}'],
    ],
    [
      'an opener in a masked subtree',
      (s: string) => [JSON.stringify({ token: ['starting\n' + open] }), log(entry(s)), '}'],
    ],
    ['a NUL-separated environment', (s: string) => [log('PATH=/bin\0' + open), log(entry(s)), '}']],
  ] as const)('withholds a Composer map across %s and resumes after it', (_, records) => {
    const secret = value();
    const lines = records(secret);
    const output = redactRunnerPipes([...lines, log('ready')].join('\n'));
    expect(output.includes(secret)).toBe(false);
    expect(output.split('\n')).toEqual([...lines.map(() => CREDENTIAL_WITHHELD), log('ready')]);
  });

  it('recognizes the opening brace in the next message after an assignment', () => {
    const secret = value();
    const lines = [auth + '=', '{', entry(secret), '}', 'ready'].map(log);
    expect(redactRunnerPipes(lines.join('\n'))).toBe(
      [lines[0], ...Array<string>(3).fill(CREDENTIAL_WITHHELD), log('ready')].join('\n'),
    );
  });

  it('withholds the adjoining stderr fragment after a JSON map opener without a newline', () => {
    const secret = value();
    expect(redactRunnerPipes(log(open), log(entry(secret)) + '\n' + log('}'))).not.toContain(
      secret,
    );
  });

  it('withholds a key across JSON records through its decoded end', () => {
    const label = 'OPENSSH ' + 'PRIVATE KEY-----';
    const lines = [log('-----BEGIN ' + label), log(value()), log('-----END ' + label)];
    expect(redactRunnerPipes([...lines, 'ready'].join('\r\n'))).toBe(
      [...lines.map(() => CREDENTIAL_WITHHELD), 'ready'].join('\r\n'),
    );
  });

  it('withholds a continued Composer command through its last argument', () => {
    const command = 'composer config ' + 'http-basic.repo.test ' + '\\';
    const lines = [log(command), log('user \\'), log(value()), 'ready'];
    expect(redactRunnerPipes(lines.join('\n'))).toBe(
      [CREDENTIAL_WITHHELD, CREDENTIAL_WITHHELD, CREDENTIAL_WITHHELD, 'ready'].join('\n'),
    );
  });

  it('keeps a second key hidden when its BEGIN shares the previous END line', () => {
    const label = 'OPENSSH ' + 'PRIVATE KEY-----';
    const begin = '-----BEGIN ' + label;
    const end = '-----END ' + label;
    const lines = [begin, end + ' ' + begin, value(), end].map(log);
    expect(redactRunnerPipes([...lines, 'ready'].join('\n'))).toBe(
      [...lines.map(() => CREDENTIAL_WITHHELD), 'ready'].join('\n'),
    );
  });

  it('keeps ordinary JSON logs visible', () => {
    const lines = [log('starting'), log(entry('public')), log('ready')].join('\n');
    expect(redactRunnerPipes(lines)).toBe(lines);
  });

  it('keeps a bare Composer auth mention and the following record visible', () => {
    const lines = [log('Checking ' + auth), log('{"repo.test":"public"}')].join('\n');
    expect(redactRunnerPipes(lines)).toBe(lines);
  });
});

describe('redactRunnerPipes with a name and its value in separate JSON strings', () => {
  const pw = 'pass' + 'word';
  it.each([
    (s: string) => ({ args: [pw + '=', s] }),
    (s: string) => ({ args: [pw + ':', s] }),
    (s: string) => ({ args: ['--' + pw, s] }),
    (s: string) => ({ args: ['mysql -u root ' + pw + '=', s] }),
    (s: string) => ({ [pw + ':']: s }),
    (s: string) => ({ [pw + '=']: s }),
    (s: string) => ({ ['P' + pw.slice(1) + ' :']: s }),
  ])('withholds the value of shape %#', (shape) => {
    const secret = value();
    const out = redactRunnerPipes(JSON.stringify(shape(secret)));
    expect(out).not.toContain(secret);
    expect(() => JSON.parse(out)).not.toThrow();
  });

  it('withholds a COMPOSER_AUTH map split across report strings', () => {
    const secret = value();
    const report = {
      consoleErrors: ['COMPOSER' + '_AUTH={', `"repo.test":"${secret}"`, '}'],
      httpStatus: 200,
    };
    expect(redactRunnerPipes(JSON.stringify(report))).not.toContain(secret);
  });

  it('keeps the END boundary of a withheld report for key text earlier on stderr', () => {
    const secret = value();
    const other = value();
    const label = 'OPENSSH ' + 'PRIVATE KEY';
    const report = {
      consoleErrors: [
        'COMPOSER' + '_AUTH={',
        `"repo.test":"${other}"`,
        '}',
        `-----END ${label}-----`,
      ],
    };
    const out = redactRunnerPipes(
      `-----BEGIN ${label}-----\n`,
      `${secret}\n${JSON.stringify(report)}`,
    );
    expect(out).not.toContain(secret);
    expect(out).not.toContain(other);
  });

  it('withholds a private key split across report strings', () => {
    const secret = value();
    const label = 'OPENSSH ' + 'PRIVATE KEY';
    const report = {
      consoleErrors: [`-----BEGIN ${label}-----`, secret, `-----END ${label}-----`],
    };
    expect(redactRunnerPipes(JSON.stringify(report))).not.toContain(secret);
  });

  it('keeps values that follow an ordinary name or flag', () => {
    const report = { args: ['--verbose', 'plain', 'host:', 'localhost'], 'note:': 'hello' };
    expect(JSON.parse(redactRunnerPipes(JSON.stringify(report)))).toEqual(report);
  });
});

describe('buffered credential boundaries', () => {
  const auth = 'COMPOSER' + '_AUTH=';
  const label = 'OPENSSH ' + 'PRIVATE' + ' KEY-----';
  const begin = '-----BEGIN ' + label;
  const end = '-----END ' + label;
  const entry = (secret: string) => '"repo.test":"' + secret + '"';
  const log = (message: string) => JSON.stringify({ message });
  const info = (message: string) => JSON.stringify({ level: 'info', message: message + '\n' });

  it.each([
    ['three JSON records', (s: string) => [auth + '{', entry(s), '}'].map(log)],
    ['a plain map', (s: string) => [auth + '{', entry(s), '}']],
    ['a plain key', (s: string) => [begin, s, end]],
    ['a plain continued command', (s: string) => ['composer config bearer.repo.test \\', s]],
    [
      'a raw map whose JSON body contains a quoted brace',
      (s: string) => [auth + '{', log('}'), entry(s), '}'],
    ],
  ] as const)('keeps the raw scan protections for %s', (_, make) => {
    const lines = make(value());
    expect(redactRunnerPipes([...lines, 'ready'].join('\r\n'))).toBe(
      [...lines.map(() => CREDENTIAL_WITHHELD), 'ready'].join('\r\n'),
    );
  });

  it.each([
    ['shape 1, trailing LF', (message: string) => log(message + '\n')],
    ['shape 1, level and trailing LF', info],
  ] as const)('withholds the final bearer argument with %s', (_, record) => {
    const lines = ['composer config bearer.repo.test \\', value(), 'ready'].map(record);
    expect(redactRunnerPipes(lines.join('\n')).split('\n')).toEqual([
      CREDENTIAL_WITHHELD,
      CREDENTIAL_WITHHELD,
      record('ready'),
    ]);
  });

  it.each([
    ['level first', (message: string) => JSON.stringify({ level: 'info', message })],
    ['level last', (message: string) => JSON.stringify({ message, level: 'info' })],
    ['level and trailing LF', info],
  ] as const)('shape 2 keeps the command through the username with %s', (_, record) => {
    const lines = ['composer config http-basic.repo.test \\', 'user \\', value()].map(record);
    expect(redactRunnerPipes([...lines, 'ready'].join('\n'))).toBe(
      [...lines.map(() => CREDENTIAL_WITHHELD), 'ready'].join('\n'),
    );
  });

  it.each([
    ['level first', (message: string) => JSON.stringify({ level: 'info', message })],
    ['level last', (message: string) => JSON.stringify({ message, level: 'info' })],
    ['level and trailing LF', info],
  ] as const)('shape 3 keeps the pending assignment through the brace with %s', (_, record) => {
    const lines = [auth, '{', entry(value()), '}'].map(record);
    expect(
      redactRunnerPipes([...lines, 'ready'].join('\n'))
        .split('\n')
        .slice(1),
    ).toEqual([CREDENTIAL_WITHHELD, CREDENTIAL_WITHHELD, CREDENTIAL_WITHHELD, 'ready']);
  });

  it.each([log, info])('shape 4 withholds the next object as the pending map %#', (record) => {
    const map = JSON.stringify({ bearer: { 'repo.test': value() } });
    const output = redactRunnerPipes([record(auth), map, 'ready'].join('\n'));
    expect(output.split('\n').slice(1)).toEqual([CREDENTIAL_WITHHELD, 'ready']);
  });

  it.each([
    ['complete key', (s: string) => [begin, s, end].join('\n')],
    ['NUL-separated key label', (s: string) => [begin.replace(' ', '\0'), s, end].join('\n')],
    ['complete map', (s: string) => auth + '{' + entry(s) + '}'],
    ['NUL-separated map', (s: string) => ['PATH=/bin\0' + auth + '{', entry(s), '}'].join('\n')],
    ['continued command', (s: string) => ['composer config bearer.repo.test \\', s].join('\n')],
    ['ANSI assignment', (s: string) => 'pass\x1b[31mword\x1b[0m=' + s],
  ] as const)('keeps the HTTP failure alongside a masked %s', (_, make) => {
    const secret = value();
    const body = make(secret);
    const masked = body
      .split('\n')
      .map(() => CREDENTIAL_WITHHELD)
      .join('\n');
    for (const ending of ['', '\n']) {
      const report = { level: 'info', passed: false, httpStatus: 500, bodyText: body + ending };
      const output = redactRunnerPipes(JSON.stringify(report) + '\n');
      expect(output.includes(secret)).toBe(false);
      expect(extractReport(output)).toEqual({ ...report, bodyText: masked + ending });
    }
  });

  // A line can be withheld by the raw scan's open map and also hit alone. The
  // decoded scan closed its map on the quoted brace, so only the net covers it.
  it('withholds a raw-carried JSON line that also has its own hit', () => {
    const secret = value();
    const query = '?to' + 'ken=' + value();
    const lines = [
      auth + '{',
      log('}'),
      JSON.stringify({ message: entry(secret), url: 'https://app.test' + query }),
      '}',
    ];
    const output = redactRunnerPipes([...lines, 'ready'].join('\n'));
    expect(output.includes(secret)).toBe(false);
    expect(output.split('\n')).toEqual([...lines.map(() => CREDENTIAL_WITHHELD), 'ready']);
  });

  // Stripping ANSI before the raw split can join lines in a NUL pipe, so the raw
  // verdicts no longer line up with the input lines.
  it('withholds a raw-carried line when a NUL pipe loses a line to ANSI stripping', () => {
    const secret = value();
    const query = '?to' + 'ken=' + value();
    const lines = [
      'start\x1b',
      'PATH=/bin\0HOME=/root',
      auth + '{',
      log('}'),
      // Last, so a shifted index reads past the raw verdicts.
      JSON.stringify({ message: entry(secret), url: 'https://app.test' + query }),
    ];
    expect(redactRunnerPipes(lines.join('\n')).includes(secret)).toBe(false);
  });

  // The NUL path's readings strip different text: ESC NUL keeps the newline in
  // one and ESC LF drops it in another, so equal counts are not enough.
  it('withholds a raw-carried line when NUL readings lose different lines', () => {
    const secret = value();
    const query = '?to' + 'ken=' + value();
    const lines = [
      'a \x1b\0',
      'a \x1b\0',
      'a \x1b\0',
      'COMPOSER' + '_AU\0TH={',
      log('}'),
      JSON.stringify({ message: entry(secret), url: 'https://app.test' + query }),
      '}',
      'ready',
    ];
    expect(redactRunnerPipes(lines.join('\n')).includes(secret)).toBe(false);
  });

  it.each([log, info, (message: string) => info('PATH=/bin\0' + message)])(
    'keeps the plain END on stderr after a map opener %#',
    (record) => {
      const body = value();
      const stderr = [body, record(auth + '{'), end].join('\n');
      expect(redactRunnerPipes(begin + '\n', stderr).includes(body)).toBe(false);
    },
  );
});

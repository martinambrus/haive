import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { CREDENTIAL_WITHHELD } from '@haive/shared/credential-scan';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mock = vi.hoisted(() => ({ run: vi.fn(), spawn: vi.fn() }));
vi.mock('./runner-probe.js', async (original) => ({
  ...(await original<typeof import('./runner-probe.js')>()),
  taskRunnerId: async ({ container }: { container: string }) => container,
}));
vi.mock('node:child_process', async () => {
  const actual = await vi.importActual<typeof import('node:child_process')>('node:child_process');
  const { promisify } = await import('node:util');
  const execFile = Object.assign(vi.fn(), { [promisify.custom]: mock.run });
  return { ...actual, execFile, spawn: mock.spawn };
});

import {
  DDEV_STREAM_BUFFER_LIMIT,
  createDdevStreamReader,
  createDdevStreamTail,
  ddevExec,
  ddevFailureMessage,
  ddevContainerLogEvidence,
  ddevRegisteredProjectName,
  ddevSafeRename,
  ddevProjectServing,
  runnerExec,
  startBrowserDesktop,
} from './ddev-runner.js';
import { withDdevProgress } from '../step-engine/steps/workflow/_app-runtime.js';

const NOTE = 'this runner was created for another workspace, not mine';
const handle = { taskId: 'task', container: 'runner', projectDir: '/repos/mine' };

function runnerLabel(label: string): void {
  mock.run.mockImplementation(async (_cmd: string, args: string[]) => {
    if (args[0] === 'inspect') return { stdout: `${label}\n`, stderr: '' };
    throw Object.assign(new Error('exec failed'), { code: 3, stdout: 'out', stderr: 'err' });
  });
}

function streamExit(
  code: number | 'error',
  output: string | ['stdout' | 'stderr', string | Buffer][] = 'streamed line\n',
): void {
  mock.spawn.mockImplementation(() => {
    const child = Object.assign(new EventEmitter(), {
      stdout: new EventEmitter(),
      stderr: new EventEmitter(),
      stdin: null,
      kill: vi.fn(),
    });
    queueMicrotask(() => {
      if (typeof output === 'string') child.stdout.emit('data', Buffer.from(output));
      else for (const [stream, chunk] of output) child[stream].emit('data', Buffer.from(chunk));
      if (code === 'error') child.emit('error', new Error('child failed'));
      child.emit('close', code === 'error' ? null : code);
    });
    return child;
  });
}

beforeEach(() => {
  mock.run.mockReset();
  mock.spawn.mockReset();
});

it.each(['stream', 'buffer'] as const)(
  'redacts before cutting the %s output tail',
  async (mode) => {
    const secret = randomBytes(32).toString('hex');
    const stdout = 'password=' + secret + '\n' + 'z'.repeat(7926) + '\nlast line';
    mock.run.mockResolvedValue({ stdout, stderr: '' });
    streamExit(0, stdout);
    const result = await ddevExec(handle, 'logs', mode === 'stream' ? { onLine: () => {} } : {});
    expect(result.output.includes(secret.slice(-16))).toBe(false);
    expect(result.output).toContain('last line');
  },
);

describe('buffered DDEV pipes', () => {
  it.each(['logs', 'describe -j', 'failed exec', 'snapshot restore backup'])(
    'keeps stderr in its own key block in %s',
    async (command) => {
      const first = 'OPENSSH ' + 'PRIVATE KEY-----';
      const second = 'RSA ' + 'PRIVATE KEY-----';
      const body = randomBytes(48).toString('base64');
      const stdout = 'booting\n-----BEGIN ' + first + '\n';
      // With a shared scanner the first end marker closes the only tracked key.
      const stderr = [
        '-----BEGIN ' + second,
        '-----END ' + first,
        body,
        '-----END ' + second,
        'done',
      ].join('\n');
      runnerLabel('mine');
      if (command === 'failed exec' || command.startsWith('snapshot restore')) {
        mock.run.mockRejectedValueOnce(
          Object.assign(new Error('failed'), { code: 3, stdout, stderr }),
        );
      } else {
        mock.run.mockResolvedValueOnce({ stdout, stderr });
      }
      const output =
        command === 'container logs'
          ? await ddevFailureMessage(handle, 'start failed', 'error')
          : (await ddevExec(handle, command)).output;
      expect(output.includes(body)).toBe(false);
      expect(output).toContain(
        ['booting', ...Array<string>(5).fill(CREDENTIAL_WITHHELD), 'done'].join('\n'),
      );
    },
  );

  it('preserves the combined tail and full internal YAML without inserting a newline', async () => {
    const stdout = 'password=' + randomBytes(24).toString('hex') + '\n' + 'z'.repeat(8000);
    const stderr = 'done';
    mock.run.mockResolvedValue({ stdout, stderr });
    expect((await ddevExec(handle, 'logs')).output).toBe((stdout + stderr).slice(-8000));
    expect((await ddevExec(handle, 'utility configyaml --full-yaml')).output).toBe(stdout + stderr);
  });
});

describe('buffered DDEV pipe boundary', () => {
  it.each(['logs', 'failed exec'])(
    'withholds a value split across the pipes in %s',
    async (command) => {
      const secret = randomBytes(32).toString('hex');
      const stdout = 'begin\n--' + 'password ' + secret.slice(0, 8);
      const stderr = secret.slice(8) + '\nend';
      runnerLabel('mine');
      if (command === 'failed exec') {
        mock.run.mockRejectedValueOnce(
          Object.assign(new Error('failed'), { code: 3, stdout, stderr }),
        );
      } else {
        mock.run.mockResolvedValueOnce({ stdout, stderr });
      }
      const { output } = await ddevExec(handle, command);
      expect(output.includes(secret.slice(0, 8))).toBe(false);
      expect(output.includes(secret.slice(8))).toBe(false);
    },
  );
});

describe('one-shot runner pipes', () => {
  it.each([4, 32])('withholds a value split after %i characters across the pipes', async (cut) => {
    const secret = randomBytes(32).toString('hex');
    const stdout = 'begin\n--' + 'password ' + secret.slice(0, cut);
    const stderr = secret.slice(cut) + '\nend';
    mock.run.mockResolvedValueOnce({ stdout, stderr });
    const { output } = await runnerExec(handle, 'check');
    expect(output.includes(secret.slice(0, cut))).toBe(false);
    expect(output.includes(secret.slice(cut))).toBe(false);
    expect(output).toBe('begin\n' + CREDENTIAL_WITHHELD + '\nend');
  });

  it('redacts an unfinished stderr line even when stdout hides the flag boundary', async () => {
    const secret = randomBytes(24).toString('hex');
    const stdout = 'still running';
    const stderr = '--' + 'password ' + secret;
    runnerLabel('mine');
    mock.run.mockRejectedValueOnce(Object.assign(new Error('failed'), { code: 3, stdout, stderr }));
    const result = await runnerExec(handle, 'check');
    expect(result.output.includes(secret)).toBe(false);
    expect(result).toEqual({ exitCode: 3, output: stdout + CREDENTIAL_WITHHELD });
  });

  it('keeps independent key blocks hidden in failed runner output', async () => {
    const first = 'OPENSSH ' + 'PRIVATE KEY-----';
    const second = 'RSA ' + 'PRIVATE KEY-----';
    const body = randomBytes(48).toString('base64');
    const stdout = '-----BEGIN ' + first + '\n';
    const stderr = ['-----BEGIN ' + second, '-----END ' + first, body].join('\n');
    runnerLabel('mine');
    mock.run.mockRejectedValueOnce(Object.assign(new Error('failed'), { code: 3, stdout, stderr }));
    const { output } = await runnerExec(handle, 'check');
    expect(output.includes(body)).toBe(false);
    expect(output).toBe(Array<string>(4).fill(CREDENTIAL_WITHHELD).join('\n'));
  });

  it('preserves the full probe report and joins ordinary output without a separator', async () => {
    const stdout = JSON.stringify({ passed: true, bodyText: 'x'.repeat(8100) });
    const stderr = 'diagnostic';
    mock.run.mockResolvedValueOnce({ stdout, stderr });
    expect(await runnerExec(handle, 'probe')).toEqual({ exitCode: 0, output: stdout + stderr });
  });
});

describe('DDEV stream bounds', () => {
  const limit = 20;
  const noticeFor = (max: number) =>
    `DDEV output line over ${max} characters; the rest of this stream is withheld by secret policy.`;
  const notice = noticeFor(limit);
  const run = (chunks: (readonly ['stdout' | 'stderr', string])[], max = limit) => {
    const lines: string[] = [];
    const reader = createDdevStreamReader((line) => lines.push(line), max);
    for (const [pipe, chunk] of chunks) reader.write(pipe, Buffer.from(chunk));
    return { lines, output: reader.finish() };
  };

  it.each([0, 'error'] as const)(
    'keeps split characters whole and emits both partial lines once on %s',
    async (code) => {
      runnerLabel('mine');
      const out = Buffer.from('ok 🚀');
      const err = Buffer.from('č');
      streamExit(code, [
        ['stdout', out.subarray(0, -2)],
        ['stderr', err.subarray(0, 1)],
        ['stdout', out.subarray(-2)],
        ['stderr', err.subarray(1)],
        // Cut off mid-character: the decoder flushes a replacement character.
        ['stderr', Buffer.from([0xe2, 0x82])],
      ]);
      const onLine = vi.fn();
      const result = await ddevExec(handle, 'logs', { onLine });
      expect.soft(onLine.mock.calls).toEqual([
        ['ok 🚀', 'stdout'],
        ['č\ufffd', 'stderr'],
      ]);
      expect(result).toEqual({ exitCode: code === 'error' ? 1 : 0, output: 'ok 🚀\nč\ufffd' });
    },
  );

  it.each([0, 4, 32])(
    'checks unfinished pipes before publishing a flag value split at %i',
    (cut) => {
      const secret = randomBytes(32).toString('hex');
      const flag = '--' + 'password';
      const { lines, output } = run(
        [
          ['stdout', 'ready\n' + flag + (cut ? ' ' + secret.slice(0, cut) : '')],
          ['stderr', secret.slice(cut)],
        ],
        80,
      );
      const expected = ['ready', CREDENTIAL_WITHHELD, CREDENTIAL_WITHHELD];
      expect.soft(lines.join('\n') === expected.join('\n')).toBe(true);
      expect(output === expected.join('\n')).toBe(true);
    },
  );

  it('ignores late data on both pipes after a child error', async () => {
    runnerLabel('mine');
    streamExit('error', [
      ['stdout', 'out'],
      ['stderr', 'err'],
    ]);
    const onLine = vi.fn();
    const result = await ddevExec(handle, 'logs', { onLine });
    const child = mock.spawn.mock.results[0]!.value;
    child.stdout.emit('data', Buffer.from(' late\n'));
    child.stderr.emit('data', Buffer.from(' later\n'));
    expect(result).toEqual({ exitCode: 1, output: 'out\nerr' });
    expect(onLine.mock.calls).toEqual([
      ['out', 'stdout'],
      ['err', 'stderr'],
    ]);
  });

  it('keeps a line of exactly the limit', () => {
    const { lines } = run([
      ['stdout', 'z'.repeat(limit)],
      ['stdout', '\nready\n'],
    ]);
    expect(lines.map((line) => line.length)).toEqual([limit, 5]);
  });

  it('drops an endless line at the limit and leaves the other pipe alone', () => {
    const chunk = 'z '.repeat(limit / 2);
    const { lines, output } = run([
      ['stdout', chunk],
      ['stdout', 'z'],
      ['stderr', 'first\n'],
      ['stdout', chunk],
      ['stdout', '\nlater\n'],
      ['stderr', 'done\n'],
    ]);
    // The notice comes when the limit is passed, not at close.
    expect(lines).toEqual([notice, 'first', 'done']);
    expect(output).toBe(lines.join('\n') + '\n');
  });

  it('withholds a line past the limit even when its newline arrives in the same chunk', () => {
    const { lines } = run([
      ['stdout', 'z'.repeat(limit + 1) + '\nlater\n'],
      ['stderr', 'done\n'],
    ]);
    expect(lines).toEqual([notice, 'done']);
  });

  it('keeps the notice in the tail when the other pipe prints more than the tail holds', () => {
    // Lines of the other pipe stay under the limit, and together pass the 8000-character tail.
    const { output } = run(
      [
        ['stdout', 'z'.repeat(101)],
        ['stderr', 'y'.repeat(100) + '\n'],
        ['stderr', ('x'.repeat(99) + '\n').repeat(100)],
      ],
      100,
    );
    expect(output.endsWith(noticeFor(100))).toBe(true);
    expect(output.length).toBeLessThanOrEqual(8000);
  });

  it('never shows a value that the limit would cut off from its flag', () => {
    // A limit above the secret's length, so only the closed pipe keeps it hidden.
    const max = 200;
    const secret = randomBytes(48).toString('hex');
    const { lines, output } = run(
      [
        ['stdout', 'z '.repeat(max / 2) + '--' + 'password '],
        ['stdout', secret + '\nready\n'],
      ],
      max,
    );
    expect(output.includes(secret.slice(-16))).toBe(false);
    expect(lines.some((line) => line.includes(secret.slice(-16)))).toBe(false);
  });

  it.each(['key', 'map'])('keeps the body of a %s opened around the limit hidden', (kind) => {
    // Room for the header that opens the block, and above the body's length.
    const max = 200;
    const label = 'OPENSSH ' + 'PRIVATE KEY-----';
    const begin = kind === 'key' ? '-----BEGIN ' + label : 'COMPOSER_AUTH={';
    const body = randomBytes(48).toString('hex');
    const long = 'z '.repeat(max / 2 + 1);
    for (const [chunks, expected] of [
      // Already open when an endless line arrives.
      [
        [begin + '\n' + long, '\n' + body + '\n'],
        [CREDENTIAL_WITHHELD, CREDENTIAL_WITHHELD],
      ],
      // Opened by the line that passes the limit.
      [[long + begin, '\n' + body + '\n'], [noticeFor(max)]],
    ] as const) {
      const { lines, output } = run(
        chunks.map((chunk) => ['stdout', chunk] as const),
        max,
      );
      expect(output.includes(body)).toBe(false);
      expect(lines).toEqual(expected);
    }
  });
});

it('isolates DDEV streams in progress, callbacks and the output tail through EOF', async () => {
  const kind = 'OPENSSH ' + 'PRIVATE KEY-----';
  const end = '-----END ' + kind;
  const body = randomBytes(48).toString('base64');
  streamExit(0, [
    ['stdout', '-----BEGIN ' + kind + '\n'],
    ['stderr', 'still working\n'],
    ['stderr', end + '\n'],
    ['stdout', body],
  ]);
  const lines: string[] = [];
  const emitProgress = vi.fn(async (_message: string) => {});
  vi.useFakeTimers();
  try {
    const { output } = await withDdevProgress({ emitProgress }, 'Starting', (onLine) =>
      ddevExec(handle, 'start', {
        onLine(line, pipe) {
          lines.push(line);
          onLine(line, pipe);
          vi.advanceTimersByTime(2500);
        },
      }),
    );
    const expected = [CREDENTIAL_WITHHELD, 'still working', end, CREDENTIAL_WITHHELD];
    expect.soft(output).toBe(expected.join('\n'));
    expect.soft(lines).toEqual(expected);
    expect(emitProgress.mock.calls.map(([message]) => message.split(' — ')[1])).toEqual(expected);
  } finally {
    vi.useRealTimers();
  }
});

it('isolates DDEV streams across partial lines and a closing brace on the other pipe', async () => {
  const body = randomBytes(24).toString('hex');
  streamExit(0, [
    ['stderr', 'COMPOSER_'],
    ['stdout', 'booting\n'],
    ['stderr', 'AUTH={\n'],
    ['stdout', '}\n'],
    ['stderr', JSON.stringify({ host: body }) + '\n}\nready\n'],
  ]);
  const lines: string[] = [];
  const { output } = await ddevExec(handle, 'start', { onLine: (line) => lines.push(line) });
  const expected = [
    'booting',
    CREDENTIAL_WITHHELD,
    '}',
    CREDENTIAL_WITHHELD,
    CREDENTIAL_WITHHELD,
    'ready',
  ];
  expect(output).toBe(expected.join('\n') + '\n');
  expect(lines).toEqual(expected);
});

it('withholds a host map after a NUL record in callbacks and the tail', async () => {
  const value = randomBytes(24).toString('hex');
  const body = '  "repo.test": "' + value + '"';
  streamExit(0, ['A=1\0COMPOSER_AUTH={', body, '}', 'ready'].join('\n'));
  const lines: string[] = [];
  const { output } = await ddevExec(handle, 'start', { onLine: (line) => lines.push(line) });
  const expected = [CREDENTIAL_WITHHELD, CREDENTIAL_WITHHELD, CREDENTIAL_WITHHELD, 'ready'];
  expect(output).toBe(expected.join('\n'));
  expect(lines).toEqual(expected);
});

it.each(['map', 'key'])('carries a NUL-split %s header across a buffer cut', (kind) => {
  const tail = createDdevStreamTail(10);
  const header =
    kind === 'key' ? '-----BEGIN ' + 'OPENSSH PRI\0VATE KEY-----' : 'COMPOSER_\0AUTH={';
  const body = randomBytes(24).toString('base64');
  expect(tail.push(header)).toBe(CREDENTIAL_WITHHELD);
  expect(tail.push(body)).toBe(CREDENTIAL_WITHHELD);
  expect(tail.finish('')).toBe([CREDENTIAL_WITHHELD, CREDENTIAL_WITHHELD, ''].join('\n'));
});

it.each(['placeholders', 'literal'])(
  'checks the value of a continued Composer command with %s in the tail',
  async (kind) => {
    const command = 'composer config http-basic.example.com \\';
    const args =
      kind === 'literal' ? '"$USER" "' + randomBytes(24).toString('hex') + '"' : '"$USER" "$TOKEN"';
    const input = [command, args, 'ready'];
    streamExit(0, input.join('\n'));
    const lines: string[] = [];
    const { output } = await ddevExec(handle, 'start', { onLine: (line) => lines.push(line) });
    const hidden = [CREDENTIAL_WITHHELD, CREDENTIAL_WITHHELD, 'ready'];
    expect(lines).toEqual(hidden);
    expect(output).toBe((kind === 'literal' ? hidden : input).join('\n'));
  },
);

it('withholds a short literal on the final CRLF line of a continued Composer command', async () => {
  // Letters only and short, so only the continued command, not a secret-looking value, flags it.
  const word = randomBytes(8)
    .toString('hex')
    .replace(/\d/g, (d) => 'ghijklmnop'[Number(d)]!);
  streamExit(0, 'composer config http-basic.example.com \\\r\n"user" "' + word + '"\r');
  const { output } = await ddevExec(handle, 'start', { onLine: () => {} });
  expect(output).not.toContain(word);
});

it('withholds a continued Composer value after a buffer cut', () => {
  const tail = createDdevStreamTail(10);
  tail.push('composer config http-basic.example.com \\');
  tail.push('"$USER" "' + randomBytes(24).toString('hex') + '"');
  expect(tail.finish('ready')).toBe([CREDENTIAL_WITHHELD, CREDENTIAL_WITHHELD, 'ready'].join('\n'));
});

it('resumes progress after a lone key marker while the tail stays closed through EOF', () => {
  const tail = createDdevStreamTail(10, { keyProgressLines: 2 });
  const begin = 'found -----BEGIN ' + 'OPENSSH ' + 'PRIVATE KEY-----';
  expect(tail.push(begin)).toBe(CREDENTIAL_WITHHELD);
  expect(tail.push('starting')).toBe(CREDENTIAL_WITHHELD);
  expect(tail.push('ready')).toBe('ready');
  expect(tail.finish('')).toBe(
    [CREDENTIAL_WITHHELD, CREDENTIAL_WITHHELD, CREDENTIAL_WITHHELD, ''].join('\n'),
  );
});

it('keeps the tail closed past the progress budget across cuts until the key ends', () => {
  const tail = createDdevStreamTail(10, { keyProgressLines: 2 });
  const kind = 'OPENSSH ' + 'PRIVATE KEY-----';
  tail.push('-----BEGIN ' + kind);
  tail.push(randomBytes(48).toString('base64'));
  tail.push(randomBytes(48).toString('base64'));
  tail.push('-----END ' + kind);
  expect(tail.finish('ready')).toBe(
    [...Array<string>(4).fill(CREDENTIAL_WITHHELD), 'ready'].join('\n'),
  );
});

it('keeps an open map on its own pipe across tail cuts', () => {
  const tail = createDdevStreamTail(10);
  tail.push('COMPOSER_AUTH={', 'stderr');
  tail.push('}', 'stdout');
  tail.push(JSON.stringify({ host: randomBytes(24).toString('hex') }), 'stderr');
  tail.push('}', 'stderr');
  expect(tail.finish('done')).toBe(
    [CREDENTIAL_WITHHELD, '}', CREDENTIAL_WITHHELD, CREDENTIAL_WITHHELD, 'done'].join('\n'),
  );
});

it('withholds a private key body that arrives after the stream buffer cut its header', () => {
  expect(DDEV_STREAM_BUFFER_LIMIT).toBe(200_000);
  expect(createDdevStreamReader().notice).toContain('over 200000 characters');
  const kind = 'OPENSSH ' + 'PRIVATE';
  const body = Array.from({ length: 4 }, () => randomBytes(48).toString('base64'));
  const tail = createDdevStreamTail(100);
  tail.push('z'.repeat(90));
  tail.push('-----BEGIN ' + kind + ' KEY-----');
  for (const line of body) tail.push(line);
  tail.push('-----END ' + kind + ' KEY-----');
  tail.push('after the key');
  const output = tail.finish('last line');
  for (const line of body) expect(output.includes(line.slice(0, 24))).toBe(false);
  expect(output).toContain('after the key');
  expect(output).toContain('last line');
});

it('keeps structured describe fields readable for internal probes', async () => {
  const password = randomBytes(16).toString('hex');
  const stdout = JSON.stringify({
    raw: {
      primary_url: 'https://app.ddev.site',
      status: 'running',
      name: 'before',
      dbinfo: { password },
      services: 'x'.repeat(8100),
    },
  });
  mock.run.mockResolvedValue({ stdout, stderr: '' });
  expect(await ddevProjectServing(handle)).toBe(true);
  const status = await ddevExec(handle, 'describe -j');
  expect(status.output).toContain('running');
  expect(JSON.parse(status.output).raw.name).toBe('before');
  expect(status.output).not.toContain(password);
});

it('scrubs paths and credentials before cutting a desktop failure', async () => {
  const secret = randomBytes(32).toString('hex');
  runnerLabel('mine');
  mock.run.mockRejectedValueOnce(
    Object.assign(new Error('failed'), {
      code: 1,
      stderr: 'password=' + secret + '\n' + 'z'.repeat(911) + '\nCannot open /private/file\nfailed',
    }),
  );
  const result = await startBrowserDesktop(handle).catch((err: Error) => err.message);
  expect(String(result)).toContain('Cannot open');
  expect(String(result).includes(secret.slice(-16))).toBe(false);
  expect(String(result)).not.toContain('/private/');
});

describe('stale runner handle note on a failed exec', () => {
  it('fails on a registry probe fault without exposing the stale workspace in the message', async () => {
    runnerLabel('another-subpath');
    await expect(ddevRegisteredProjectName(handle)).rejects.toThrow(
      /^Could not read the registered DDEV project name\. Retry the step\.$/,
    );
  });

  it('logs a registry probe failure without command output', async () => {
    const warn = vi.fn();
    mock.run
      .mockRejectedValueOnce(
        Object.assign(new Error('exec failed'), {
          code: 125,
          stderr: 'password=' + 'a'.repeat(350) + '\nrunner down',
        }),
      )
      .mockResolvedValue({ stdout: 'mine', stderr: '' });
    await expect(ddevRegisteredProjectName(handle, { warn })).rejects.toThrow(/Retry/);
    expect(warn).toHaveBeenCalledWith(
      { exitCode: 125, timedOut: false, signal: null, errorClass: 'Error' },
      expect.any(String),
    );
  });

  it('retains the registry read timeout and error class without its message', async () => {
    const warn = vi.fn();
    runnerLabel('mine');
    mock.run.mockRejectedValueOnce(
      Object.assign(new RangeError('private'), { killed: true, signal: 'SIGTERM' }),
    );
    await expect(ddevRegisteredProjectName(handle, { warn })).rejects.toThrow(/Retry/);
    expect(warn).toHaveBeenCalledWith(
      { exitCode: 1, timedOut: true, signal: 'SIGTERM', errorClass: 'RangeError' },
      expect.any(String),
    );
  });

  it('still returns null for a successful read of an empty registry', async () => {
    mock.run.mockResolvedValue({ stdout: '', stderr: '' });
    await expect(ddevRegisteredProjectName(handle)).resolves.toBeNull();
  });

  it('is appended to a streaming ddev exec that exits non-zero', async () => {
    runnerLabel('another-subpath');
    streamExit(2);
    const lines: string[] = [];
    const res = await ddevExec(handle, 'describe', { onLine: (l) => lines.push(l) });
    expect(res.exitCode).toBe(2);
    expect(res.output).toContain('streamed line');
    expect(res.output).toContain(NOTE);
    expect(lines).toEqual(['streamed line']);
  });

  it('is left off a streaming exec that exits zero, with no inspect', async () => {
    runnerLabel('another-subpath');
    streamExit(0);
    const res = await ddevExec(handle, 'describe', { onLine: () => {} });
    expect(res).toEqual({ exitCode: 0, output: 'streamed line\n' });
    expect(mock.run).not.toHaveBeenCalled();
  });

  it('is left off a streaming failure when the handle matches the runner', async () => {
    runnerLabel('mine');
    streamExit(2);
    const res = await ddevExec(handle, 'describe', { onLine: () => {} });
    expect(res.output).not.toContain('[haive]');
  });

  it('is appended to a failed runnerExec', async () => {
    runnerLabel('another-subpath');
    const res = await runnerExec(handle, 'true');
    expect(res.exitCode).toBe(3);
    expect(res.output).toContain('outerr');
    expect(res.output).toContain(NOTE);
  });

  it('is left off a failed runnerExec when the handle matches the runner', async () => {
    runnerLabel('mine');
    const res = await runnerExec(handle, 'true');
    expect(res).toEqual({ exitCode: 3, output: 'outerr' });
  });
});

describe('DDEV rename after a failed snapshot', () => {
  const rename = () => ddevSafeRename(handle, 'before', 'backup', { taskId: 'task' });
  const commands = () => mock.run.mock.calls.map(([, args]) => args.at(-1)).join('\n');
  function failSnapshot(config: string, exitCode = 0) {
    streamExit(1);
    mock.run.mockImplementation(async (_bin: string, args: string[]) => {
      if (args[0] === 'inspect') return { stdout: 'mine', stderr: '' };
      const command = args.at(-1)!;
      if (command.includes('ddev describe -j'))
        return { stdout: JSON.stringify({ raw: { name: 'before' } }), stderr: '' };
      if (command.includes('ddev snapshot --name='))
        throw Object.assign(new Error('snapshot failed'), { code: 75, stderr: 'password=secret' });
      if (command.includes('utility configyaml')) {
        const stdout = '# Complete processed project configuration:\n' + config;
        if (exitCode) throw Object.assign(new Error('probe failed'), { code: exitCode, stdout });
        return { stdout, stderr: '' };
      }
      return { stdout: '', stderr: '' };
    });
  }

  it.each([
    ['name: before', 0],
    ['omit_containers: [db]', 1],
  ])('keeps the old project unless omission is confirmed (%s, exit %i)', async (config, code) => {
    failSnapshot(config, code);
    const result = await rename();
    expect(result.exitCode).toBe(75);
    expect(result.output).not.toContain('secret');
    expect(commands().match(/ddev start/g)).toHaveLength(1);
    expect(commands()).not.toMatch(/ddev (stop|snapshot restore)/);
  });

  it('allows the rename when the merged config explicitly omits the database', async () => {
    failSnapshot('omit_containers: [db]');
    await expect(rename()).resolves.toMatchObject({ exitCode: 0 });
    expect(commands()).toContain('utility configyaml');
    expect(commands()).toContain('ddev stop --unlist before');
    expect(commands()).toContain('traefik/certs/before.key');
    expect(commands().match(/ddev start/g)).toHaveLength(2);
    expect(commands()).not.toContain('ddev snapshot restore');
  });
});

// Exercise the runner script with no executable on PATH and docker a shell function.
function containerLogs(env: Record<string, string>) {
  const captures: { status: number | null; stderr: string }[] = [];
  mock.run.mockImplementation(async (_bin, args: string[]) => {
    const script = args.at(-1)!;
    if (script.includes('utility configyaml')) {
      return { stdout: '# Complete processed project configuration:\n' + env.CONFIG, stderr: '' };
    }
    const result = spawnSync(
      '/bin/sh',
      [
        '-c',
        `docker() {
      case "$*" in
        ps*service=web*) printf '%s' "$WEB_ERR" >&2; printf '%s' "$WEB"; return "$WEB_LIST" ;;
        ps*service=db*) printf '%s' "$DB"; return "$DB_LIST" ;;
        logs*site-web) printf '%s' "$WEB_LOG" >&2; return "$WEB_READ" ;;
        logs*site-db) printf '%s' "$DB_LOG"; return "$DB_READ" ;;
        *) return 99 ;;
      esac
    }
    ${script}`,
      ],
      {
        encoding: 'utf8',
        env: {
          PATH: '/nonexistent',
          WEB: 'site-web',
          DB: 'site-db',
          WEB_LOG: 'web online\n',
          DB_LOG: 'db online\n',
          WEB_LIST: '0',
          DB_LIST: '0',
          WEB_READ: '0',
          DB_READ: '0',
          ...env,
        },
      },
    );
    captures.push(result);
    if (result.status !== 0) throw Object.assign(new Error('log read failed'), result);
    return result;
  });
  return captures;
}

describe('DDEV log evidence', () => {
  it.each(['WEB_READ', 'DB_READ', 'WEB_LIST', 'DB_LIST'])(
    'records %s even with other output',
    async (failure) => {
      const captures = containerLogs({ [failure]: '1' });
      await ddevFailureMessage(handle, 'start failed', 'error');
      expect(captures[0]?.status).toBe(1);
      expect(captures[0]?.stderr).toContain('@@HAIVE-DDEV-LOG-FAILED@@');
      const evidence = await ddevContainerLogEvidence(handle);
      expect(evidence.complete).toBe(false);
      expect(evidence.tail).toContain(failure.startsWith('WEB') ? 'db online' : 'web online');
    },
  );

  it('keeps older fatals and README references outside the 3000-character browser log tail', async () => {
    containerLogs({ WEB_LOG: 'PHP Fatal error: README.md\n' + 'x'.repeat(3100) + '\nweb online' });
    const result = await ddevContainerLogEvidence(handle);
    expect(result.complete).toBe(true);
    expect(result.tail).not.toMatch(/PHP Fatal error|README/);
    expect(result.tail).toHaveLength(3000);
    expect(result.tail).toContain('web online');
  });

  it('records each failure separately and preserves a fatal before the cut', async () => {
    const captures = containerLogs({
      WEB_READ: '1',
      DB_READ: '1',
      WEB_LOG: 'PHP Fatal error: aborted',
      DB_LOG: 'x'.repeat(120),
    });
    const result = await ddevContainerLogEvidence(handle, 96);
    expect(captures[0]?.stderr.match(/@@HAIVE-DDEV-LOG-FAILED@@/g)).toHaveLength(2);
    expect(result.complete).toBe(false);
    expect(result.tail).toContain('PHP Fatal error: aborted');
    expect(result.tail).not.toContain('LOG-FAILED');
    expect(result.tail.length).toBeLessThanOrEqual(96);
  });

  it.each([
    [{ WEB: '' }, false],
    [{ DB: '' }, false],
    [{ DB: '', CONFIG: 'omit_containers: [db]' }, true],
    [{ WEB_LOG: '', DB_LOG: '  ' }, false],
    [{ WEB_LOG: '' }, false],
    [{ DB_LOG: '' }, false],
    [{}, true],
  ] as const)('checks required nonempty logs for %j', async (values, complete) => {
    containerLogs(values);
    const result = await ddevContainerLogEvidence(handle);
    expect(result.complete).toBe(complete);
    if ('DB' in values) expect(result.tail).not.toContain('site-db');
    if ('WEB_LOG' in values && 'DB_LOG' in values) expect(result.tail).toBe('');
  });

  it('appends redacted listing errors to boot diagnostics without script sentinels', async () => {
    const secret = randomBytes(32).toString('hex');
    containerLogs({
      WEB: '',
      WEB_LIST: '1',
      WEB_ERR: 'Cannot connect to the Docker daemon\npassword=' + secret + '\n',
      DB: '',
    });
    const message = await ddevFailureMessage(handle, 'start failed', 'error');
    expect(message).toContain('Cannot connect to the Docker daemon');
    expect(message).toContain(CREDENTIAL_WITHHELD);
    expect(message.includes(secret)).toBe(false);
    expect(message).not.toContain('@@HAIVE');
    expect((await ddevContainerLogEvidence(handle)).tail).toBe('');
  });

  it('keeps the error sharing the conversion prompt line without prompts or colour codes', async () => {
    containerLogs({ WEB_LOG: '\x1b[31mweb error\x1b[0m' });
    const output = [
      '\x1b[32mSnapshot saved\x1b[0m',
      'Is it OK to attempt conversion from mariadb:10.11 to mariadb:11.4?',
      // DDEV 1.25.3's prompt, as captured from `ddev utility migrate-database`.
      'This will export your database, create a snapshot,',
      'then destroy your current database and import into the new database type.',
      "It only migrates the 'db' database [Y/n] (yes): \x1b[31mFailed to start app\x1b[0m",
      'Database unavailable',
    ].join('\r\n');
    const message = await ddevFailureMessage(handle, 'migration failed', output);
    expect(message).not.toMatch(/\x1b|Is it OK|then destroy|only migrates|\[Y\/n\]|\(yes\)/);
    expect(message).not.toContain('This will export your database');
    expect(message).toContain('Snapshot saved');
    expect(message).toContain('Failed to start app');
    expect(message).toContain('Database unavailable');
    expect(message).toContain('web error');
  });

  it('keeps diagnostics between an unanswered conversion and a later prompt', async () => {
    containerLogs({});
    const message = await ddevFailureMessage(
      handle,
      'migration failed',
      'Is it OK to attempt conversion from mysql:5.7 to mysql:8.0?\nDatabase failed\nline 2\nline 3\nline 4\n[Y/n] (yes): Retry failed',
    );
    expect(message).toContain('Database failed');
    expect(message).toContain('Retry failed');
    expect(message).not.toMatch(/Is it OK|\[Y\/n\]/);
  });

  it.each([1, 2, 3])(
    'keeps %i diagnostic line(s) between an unanswered conversion and a later prompt',
    async (count) => {
      containerLogs({});
      const lines = Array.from({ length: count }, (_, i) => `Database failed ${i + 1}`);
      const message = await ddevFailureMessage(
        handle,
        'migration failed',
        [
          'Is it OK to attempt conversion from mysql:5.7 to mysql:8.0?',
          ...lines,
          '[Y/n] (yes): Retry failed',
        ].join('\n'),
      );
      for (const line of lines) expect(message).toContain(line);
      expect(message).toContain('Retry failed');
      expect(message).not.toMatch(/Is it OK|\[Y\/n\]/);
    },
  );

  it('keeps errors beside a standalone prompt or after an unanswered question', async () => {
    containerLogs({});
    const message = await ddevFailureMessage(
      handle,
      'migration failed',
      '[Y/n] (yes): First error\nIs it OK to attempt conversion from mysql:5.7 to mysql:8.0?\nSecond error',
    );
    expect(message).toContain('First error');
    expect(message).toContain('Second error');
    expect(message).not.toMatch(/Is it OK|\[Y\/n\]|\(yes\)/);
  });

  it('skips the database omission probe for boot diagnostics', async () => {
    containerLogs({ DB: '' });
    expect(await ddevFailureMessage(handle, 'start failed', 'error')).toContain('web online');
    expect(mock.run).toHaveBeenCalledOnce();
  });

  it('keeps the surviving log and the listing error inside the shared boot budget', async () => {
    containerLogs({
      WEB: '',
      WEB_LIST: '1',
      WEB_ERR: 'web listing failed',
      DB_LOG: 'x'.repeat(3000) + '\ndb online',
    });
    const message = await ddevFailureMessage(handle, 'start failed', 'error');
    const tail = message.split('--- DDEV web/db container logs ---\n')[1]!;
    expect(tail).toContain('=== site-db ===');
    expect(tail).toMatch(/db online\nweb listing failed$/);
    expect(tail.length).toBeLessThanOrEqual(3000);
  });

  it('keeps both container headings and the last 1000 characters of a 5000-character boot stderr', async () => {
    const diagnostics = 'x'.repeat(4000) + 'y'.repeat(1000);
    containerLogs({ WEB_ERR: diagnostics, DB_READ: '1', WEB_LOG: 'w'.repeat(3000) });
    const message = await ddevFailureMessage(handle, 'start failed', 'error');
    const tail = message.split('--- DDEV web/db container logs ---\n')[1]!;
    expect(tail).toMatch(/^=== site-web ===\nw+\n=== site-db ===\ndb online\ny{1000}$/);
    expect(tail).toHaveLength(3000);
  });

  function interruptedLogs(error: object, fragment = '') {
    mock.run.mockImplementation(async (_bin, args: string[]) => {
      const marker = args.at(-1)!.match(/@@HAIVE-DDEV-LOG@@[a-f0-9]{32}:/)![0];
      const stdout = marker + 'site-web\nweb online\n' + marker + 'site-db\ndb online\n' + fragment;
      throw Object.assign(new Error('interrupted'), error, {
        stdout,
        stderr: 'daemon stopped\n' + fragment,
      });
    });
  }

  it('refuses a timeout even with two complete marked blocks', async () => {
    interruptedLogs({ killed: true });
    expect(await ddevContainerLogEvidence(handle)).toEqual({
      complete: false,
      tail: '=== site-web ===\nweb online\n=== site-db ===\ndb online',
    });
  });

  it.each([{ killed: true }, { code: 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' }])(
    'discards both unfinished pipe tails after %j',
    async (error) => {
      const fragment = randomBytes(12).toString('hex');
      interruptedLogs(error, fragment);
      const result = await ddevContainerLogEvidence(handle);
      expect(result.complete).toBe(false);
      expect(result.tail).toContain('db online');
      expect(result.tail.includes(fragment)).toBe(false);
      const message = await ddevFailureMessage(handle, 'start failed', 'error');
      expect(message).toContain('db online\ndaemon stopped');
      expect(message.includes(fragment)).toBe(false);
    },
  );
});

it('isolates container log redaction across an unfinished block', async () => {
  const first = 'OPENSSH ' + 'PRIVATE KEY-----';
  const second = 'RSA ' + 'PRIVATE KEY-----';
  const body = randomBytes(48).toString('base64');
  containerLogs({
    WEB_LOG: 'booting\n-----BEGIN ' + first + '\n',
    DB_LOG: [
      'db started',
      '-----BEGIN ' + second,
      '-----END ' + first,
      body,
      '-----END ' + second,
      'done',
    ].join('\n'),
  });
  const result = await ddevFailureMessage(handle, 'start failed', 'error');
  expect.soft(result.includes(body)).toBe(false);
  expect(result).toContain(
    [
      '=== site-web ===',
      'booting',
      CREDENTIAL_WITHHELD,
      '=== site-db ===',
      'db started',
      ...Array<string>(4).fill(CREDENTIAL_WITHHELD),
      'done',
    ].join('\n'),
  );
});

it('cannot reset redaction by printing a container marker in the log', async () => {
  const first = 'OPENSSH ' + 'PRIVATE KEY-----';
  const body = randomBytes(48).toString('base64');
  containerLogs({
    WEB_LOG: '-----BEGIN ' + first + '\n@@HAIVE-DDEV-LOG@@other\n' + body,
  });
  const result = await ddevContainerLogEvidence(handle);
  expect(result.complete).toBe(true);
  expect(result.tail.includes(body)).toBe(false);
  expect(result.tail).toContain('=== site-db ===\ndb online');
});

it('redacts container logs before cutting a failure message through a credential', async () => {
  const secret = randomBytes(32).toString('hex');
  const stdout =
    '@@HAIVE-DDEV-LOG@@web\npassword=' + secret + '\n' + 'z'.repeat(2960) + '\nboot failed';
  mock.run.mockResolvedValue({ stdout, stderr: '' });
  const message = await ddevFailureMessage(handle, 'start failed', 'error');
  expect(message.includes(secret.slice(-16))).toBe(false);
  expect(message).toContain('boot failed');
});

it.each(['logs', 'restart', 'container logs'])(
  'preserves %s diagnostics around a NUL and still redacts credentials',
  async (command) => {
    const secret = randomBytes(32).toString('hex');
    const stdout = 'before\0after\npassword=' + secret + '\nlast line';
    mock.run.mockResolvedValue({ stdout, stderr: '' });
    streamExit(0, stdout);
    const output =
      command === 'container logs'
        ? await ddevFailureMessage(handle, 'start failed', 'error')
        : (await ddevExec(handle, command, command === 'restart' ? { onLine: () => {} } : {}))
            .output;
    expect(output).toContain('before[NUL]after');
    expect(output).toContain('last line');
    expect(output.includes(secret)).toBe(false);
  },
);

it.each(['env', 'environ', 'assignment', 'flag', 'escape'])(
  'withholds a credential in a NUL-separated %s record',
  async (shape) => {
    const secret = randomBytes(32).toString('hex');
    // Built, not literal: secret scanners read a flag and a word in source as a credential.
    const flag = '--' + 'password';
    const line = {
      env: 'PATH=/usr/bin\0DB_PASSWORD=' + secret + '\0HOME=/root',
      environ: 'HOSTNAME=web\0API_TOKEN=' + secret + '\0LANG=C\0',
      assignment: 'starting\0password=' + secret + '\0done',
      flag: 'cmd\0' + flag + '\0' + secret + '\0next',
      escape: 'DB_PASSWORD\x1b[0\0m=' + secret,
    }[shape]!;
    mock.run.mockResolvedValue({ stdout: 'first\n' + line + '\nlast', stderr: '' });
    const { output } = await ddevExec(handle, 'logs');
    expect(output.replaceAll('[NUL]', '').includes(secret)).toBe(false);
    expect(output).toBe('first\ncontent withheld by secret policy.\nlast');
  },
);

it.each(['key', 'value', 'UTF-16'])('withholds credentials split by NUL in %s', async (where) => {
  const secret = randomBytes(32).toString('hex');
  const line = 'DB_PASSWORD=' + secret;
  const stdout =
    where === 'key'
      ? line.replace('=', '\0=')
      : where === 'value'
        ? line.slice(0, 15) + '\0' + line.slice(15)
        : Buffer.from(line, 'utf16le').toString('utf8');
  mock.run.mockResolvedValue({ stdout: 'first\n' + stdout + '\nlast', stderr: '' });
  const { output } = await ddevExec(handle, 'logs');
  expect(output.replaceAll('[NUL]', '').includes(secret)).toBe(false);
  expect(output).toBe('first\ncontent withheld by secret policy.\nlast');
});

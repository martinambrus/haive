import { randomBytes } from 'node:crypto';
import { CREDENTIAL_WITHHELD } from '@haive/shared/credential-scan';
import { describe, expect, it, vi } from 'vitest';
import { parseLoginOutput } from '../step-engine/steps/workflow/_app-auth.js';
import { extractReport } from '../step-engine/steps/workflow/_browser-report.js';
import { appHealthFailures } from '../step-engine/steps/workflow/08a-browser-verify.js';
import { runnerExec } from './ddev-runner.js';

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

describe.each([{ name: 'DDEV', exec: runnerExec }])('$name buffered reports', ({ exec }) => {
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
  expect(output.split('\n')).toEqual([
    JSON.stringify([CREDENTIAL_WITHHELD, CREDENTIAL_WITHHELD]),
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

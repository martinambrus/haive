import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { beforeEach, afterEach, expect, it, vi } from 'vitest';
import { runInSandbox, type SandboxRunnerOptions } from '../src/sandbox/sandbox-runner.js';
import type { DockerRunOpts, DockerRunner } from '../src/sandbox/docker-runner.js';
import { buildModelIdentity } from '../src/queues/cli-exec/model-identity.js';

let root: string;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'haive-capture-fixture-'));
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});
const warning = vi.hoisted(() => vi.fn());
vi.mock('@haive/shared', async (original) => ({
  ...(await original<typeof import('@haive/shared')>()),
  logger: { child: () => ({ warn: warning, debug: vi.fn() }) },
}));
// The capture dir's owner is outside these tests; a CI runner that is not the sandbox uid
// cannot chown it and would add a warning.
vi.mock('node:fs/promises', async (original) => ({
  ...(await original<typeof import('node:fs/promises')>()),
  chown: vi.fn(async () => undefined),
}));
beforeEach(() => warning.mockClear());
const label = (name: string) => `selected model override to backend: label="${name}"\n`;
async function capture(log: string, extra: Partial<SandboxRunnerOptions> = {}) {
  const docker = {
    run: async (opts: DockerRunOpts) => {
      const mount = opts.mounts!.find((m) => m.target === '/capture')!;
      await writeFile(join(root, mount.subpath!, 'agy.log'), log);
      return { exitCode: 0, stdout: '', stderr: '', durationMs: 1, timedOut: false };
    },
  } as unknown as DockerRunner;
  return runInSandbox(
    { command: 'agy', args: [], captureDir: { containerDir: '/capture', fileName: 'agy.log' } },
    {
      image: 'test-image',
      docker,
      wrapperWorkerPath: root,
      ...extra,
    },
  );
}
function identity(result: Awaited<ReturnType<typeof capture>>) {
  const evidence = (result as typeof result & { capturedModelLog?: string | null })
    .capturedModelLog;
  return buildModelIdentity({
    specRequested: 'gemini-4-neon-high',
    antigravityLog: evidence === undefined ? result.capturedLog : (evidence ?? ''),
  });
}
// A small injected tail stands in for the production 32 KiB one (pinned below).
const tailLimit = 64;
const later = 'later diagnostic line\n'.repeat(4);
it('retains the mapped model before the tail cut, with the original diagnostic tail', async () => {
  const log = label('Gemini Neon (High)') + later;
  const result = await capture(log, { captureLogLimits: { tailLimit } });
  expect(result.capturedLog).toBe(log.slice(-tailLimit));
  expect(result.capturedLog).not.toContain('label=');
  expect(identity(result)).toMatchObject({ served: 'gemini-4-neon-high', match: 'exact' });
});
it('counts two distinct models across the tail cut', async () => {
  const result = await capture(
    label('Gemini Helium (High)') + later + label('Gemini Neon (High)'),
    { captureLogLimits: { tailLimit } },
  );
  expect(result.capturedLog).not.toContain('Helium');
  expect(identity(result)).toMatchObject({
    rawLabels: ['Gemini Helium (High)', 'Gemini Neon (High)'],
    match: 'differs',
  });
});
it('keeps absent identity unknown', async () => {
  const result = await capture('no model\n'.repeat(10), { captureLogLimits: { tailLimit } });
  expect(identity(result)).toMatchObject({ served: null, match: 'unknown' });
});
it.each([
  ['count', label('Gemini Neon (High)') + label('Gemini Helium (High)'), { maxIdentityLines: 1 }],
])(
  'fails closed at an injected %s cap while preserving diagnostics',
  async (_name, log, limits) => {
    const result = await capture(log, { captureLogLimits: limits });
    expect(result.capturedLog).toBe(log);
    expect(identity(result)).toMatchObject({ served: null, match: 'unknown' });
    expect(warning).toHaveBeenCalledWith(
      'Captured model identity exceeded extraction limits; served model remains unknown',
    );
  },
);
it('pins the named production limits', async () => {
  const limits = await import('../src/sandbox/captured-log.js');
  expect(limits.CAPTURE_TAIL_LIMIT).toBe(32768);
  expect(limits.CAPTURE_IDENTITY_LINE_LIMIT).toBe(128);
  expect(limits.CAPTURE_LINE_LENGTH_LIMIT).toBe(4096);
  expect(limits.CAPTURE_CHUNK_BYTES).toBe(16384);
});

it('decodes UTF-8 across tiny reads and keeps an unterminated identity line', async () => {
  const log = 'ééé\r\n' + label('unmapped 🦋').trimEnd();
  const result = await capture(log, { captureLogLimits: { chunkBytes: 3, tailLimit: 8 } });
  expect(result.capturedLog).toBe(log.slice(-8));
  expect(identity(result)).toMatchObject({
    served: 'unmapped 🦋',
    rawLabels: ['unmapped 🦋'],
    match: 'differs',
  });
});
it('deduplicates labels with distinct timestamp prefixes at the exact count bound', async () => {
  const log = [1, 2, 3]
    .map((time) => `I0710 12:34:0${time} 10 log.go:311] ${label('Gemini Neon (High)')}`)
    .join('');
  const result = await capture(log, {
    captureLogLimits: { maxIdentityLines: 1, chunkBytes: 7 },
  });
  expect(identity(result)).toMatchObject({ rawLabels: ['Gemini Neon (High)'], match: 'exact' });
});
it('retains a fatal diagnostic after identity becomes incomplete', async () => {
  const fatal = 'E0710 12:34:56.7 10 log.go:398] RESOURCE_EXHAUSTED (code 429): quota exhausted';
  const log = label('Gemini Neon (High)') + label('Gemini Helium (High)') + fatal;
  const result = await capture(log, { captureLogLimits: { maxIdentityLines: 1, chunkBytes: 3 } });
  expect(identity(result)?.match).toBe('unknown');
  const { classifyAntigravityDiagnostic } = await import('../src/queues/cli-exec/failure-class.js');
  expect(classifyAntigravityDiagnostic(result.capturedLog)?.class).toBe('rate_limit');
});

it.each([3, 512])(
  'resolves a label after an overlong non-identity line (chunkBytes=%s)',
  async (chunkBytes) => {
    const maxLineLength = 80;
    const log = 'x'.repeat(2 * maxLineLength) + '\n' + label('Gemini Neon (High)');
    const result = await capture(log, { captureLogLimits: { maxLineLength, chunkBytes } });
    expect(identity(result)).toMatchObject({ served: 'gemini-4-neon-high', match: 'exact' });
    expect(warning).not.toHaveBeenCalled();
  },
);
it('does not extract a label cut by the line bound', async () => {
  const log = label('Gemini Neon (High)');
  const result = await capture(log, {
    captureLogLimits: { maxLineLength: log.length - 2, chunkBytes: 3 },
  });
  expect(result.capturedModelLog).toBe('');
  expect(identity(result)).toMatchObject({ served: null, match: 'unknown' });
  expect(warning).not.toHaveBeenCalled();
});
it('keeps only the bounded prefix of an overlong line and resumes after its newline', async () => {
  const first = label('Gemini Neon (High)').trimEnd();
  const log = first + 'x'.repeat(80) + label('ignored suffix') + label('Gemini Helium (High)');
  const result = await capture(log, {
    captureLogLimits: { maxLineLength: first.length + 2, chunkBytes: 7 },
  });
  expect(identity(result)).toMatchObject({
    rawLabels: ['Gemini Neon (High)', 'Gemini Helium (High)'],
    match: 'differs',
  });
});

it('keeps every distinct label on one line, including after a repeated first label', async () => {
  const first = label('Gemini Neon (High)').trimEnd();
  const result = await capture(first + '\n' + first + ' ' + label('Gemini Helium (High)'));
  expect(identity(result)).toMatchObject({
    rawLabels: ['Gemini Neon (High)', 'Gemini Helium (High)'],
    match: 'differs',
  });
});
it('counts every label on a single line against the distinct cap', async () => {
  const result = await capture(
    label('Gemini Neon (High)').trimEnd() + ' ' + label('Gemini Helium (High)'),
    { captureLogLimits: { maxIdentityLines: 1 } },
  );
  expect(result.capturedModelLog).toBeNull();
  expect(warning).toHaveBeenCalledTimes(1);
});

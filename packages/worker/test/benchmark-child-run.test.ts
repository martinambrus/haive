import { randomBytes } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { resolveChildEntry } from '../src/benchmark/child-entry.js';
import {
  CHILD_RESULT_KIND,
  CHILD_RUN_KIND,
  MAX_RUN_FRAME_BYTES,
  encodeResultFrame,
  type ResultFrame,
  type RunFrame,
} from '../src/benchmark/child-protocol.js';
import * as childRun from '../src/benchmark/observation-child-run.js';
import {
  runChildRunPhase,
  silenceChildLogs,
  type RunPhaseDeps,
} from '../src/benchmark/observation-child-run.js';
import { spawnAndCollect } from '../src/sandbox/docker-runner.js';

const hex = (n = 6): string => randomBytes(n).toString('hex');

const runFrame = (
  leaseEnv: Record<string, string> = { CLAUDE_CODE_OAUTH_TOKEN: hex(8) },
): Record<string, any> => ({
  kind: CHILD_RUN_KIND,
  spec: { anything: [1, { x: null }] },
  image: `sha256:${hex(32)}`,
  names: { cli: 'cli-one', helpers: ['helper.a'] },
  leaseEnv,
  leaseSeal: [],
  leaseSealRead: null,
  limits: { timeoutMs: 60_000, maxRawBytes: 1024 },
  resources: {
    labels: { 'haive.benchmark.owner': 'x' },
    wrappers: { volume: 'vol-1', workerPath: '/w/path', sandboxPath: '/s/path' },
    npmCacheVolume: 'npm-vol',
    networks: { sandbox: 'net-1' },
    caps: { memoryMb: 512, cpus: 1.5, pidsLimit: 256 },
    tmpfsBytes: 1024,
    owned: { volumes: ['v1'], networks: ['n1'], bindRoots: ['/b'] },
  },
});

const result = (over: Partial<ResultFrame> = {}): ResultFrame => ({
  kind: CHILD_RESULT_KIND,
  status: 'refused',
  code: 'some_code',
  created: [],
  cleaned: [],
  ...over,
});

const flush = async (): Promise<void> => {
  for (let i = 0; i < 20; i++) await new Promise<void>((r) => setImmediate(r));
};

function harness(execute: RunPhaseDeps['execute'], extra: { maxFrameBytes?: number } = {}) {
  const stdin = new PassThrough();
  const lines: string[] = [];
  const executed: Array<{ frame: RunFrame; signal: AbortSignal }> = [];
  let terminate: (() => void) | undefined;
  let subscribed = 0;
  let unsubscribed = 0;
  const deps: RunPhaseDeps = {
    stdin,
    writeLine: async (l) => {
      lines.push(l);
    },
    onTerminate: (cb) => {
      terminate = cb;
      subscribed++;
      return () => {
        unsubscribed++;
        terminate = undefined;
      };
    },
    execute: (frame, signal) => {
      executed.push({ frame, signal });
      return execute(frame, signal);
    },
    ...extra,
  };
  const phase = runChildRunPhase(deps);
  return {
    stdin,
    lines,
    executed,
    phase,
    fire: () => terminate?.(),
    counts: () => ({ subscribed, unsubscribed }),
  };
}

const listeners = (s: PassThrough): number =>
  ['data', 'end', 'close', 'error', 'readable'].reduce((n, e) => n + s.listenerCount(e), 0);

describe('child run phase: a valid line', () => {
  it('runs the executor once for any chunking and writes exactly the encoded result', async () => {
    const text = `${JSON.stringify(runFrame({ CLAUDE_CODE_OAUTH_TOKEN: 'café-中-' + hex(4) }))}\n`;
    const bytes = Buffer.from(text, 'utf8');
    const splits: Buffer[][] = [
      Array.from(bytes, (b) => Buffer.from([b])),
      [bytes.subarray(0, 7), bytes.subarray(7, 300), bytes.subarray(300)],
    ];
    for (const chunks of splits) {
      const res = result({ status: 'failed', code: 'x_code' });
      const h = harness(async () => res);
      for (const c of chunks) h.stdin.write(c);
      expect(await h.phase).toBe('answered');
      expect(h.executed).toHaveLength(1);
      expect(h.executed[0]!.frame.kind).toBe(CHILD_RUN_KIND);
      expect(h.executed[0]!.frame.leaseEnv.CLAUDE_CODE_OAUTH_TOKEN).toContain('café-中-');
      expect(h.lines).toEqual([encodeResultFrame(res)]);
      expect(listeners(h.stdin)).toBe(0);
      expect(h.counts()).toEqual({ subscribed: 2, unsubscribed: 2 });
      h.fire();
      expect(h.lines).toHaveLength(1);
    }
  });

  it('splits a multibyte character across chunks', async () => {
    const text = `${JSON.stringify(runFrame({ CLAUDE_CODE_OAUTH_TOKEN: '中文' }))}\n`;
    const bytes = Buffer.from(text, 'utf8');
    const at = bytes.indexOf(Buffer.from('中')) + 1;
    const h = harness(async () => result());
    h.stdin.write(bytes.subarray(0, at));
    h.stdin.write(bytes.subarray(at));
    await h.phase;
    expect(h.executed[0]!.frame.leaseEnv.CLAUDE_CODE_OAUTH_TOKEN).toBe('中文');
  });

  it('discards bytes after the first line and never executes twice', async () => {
    const h = harness(async () => result());
    const one = JSON.stringify(runFrame());
    h.stdin.write(`${one}\n${one}\n${one}\n`);
    expect(await h.phase).toBe('answered');
    expect(h.executed).toHaveLength(1);
    expect(h.lines).toHaveLength(1);
  });
});

describe('child run phase: refusals', () => {
  const poisoned = ['NODE_OPTIONS', 'LD_PRELOAD', 'DOCKER_HOST', '__proto__'];
  for (const key of poisoned) {
    it(`refuses ${key} in leaseEnv as env_poison without executing`, async () => {
      const marker = hex(12);
      const f = runFrame();
      const text = JSON.stringify(f).replace(
        '"leaseEnv":{',
        `"leaseEnv":{${JSON.stringify(key)}:${JSON.stringify(marker)},`,
      );
      const h = harness(async () => result());
      h.stdin.write(`${text}\n`);
      expect(await h.phase).toBe('answered');
      expect(h.executed).toHaveLength(0);
      expect(h.lines).toHaveLength(1);
      const out = JSON.parse(h.lines[0]!);
      expect(out.status).toBe('refused');
      expect(out.code).toBe('env_poison');
      expect(out.created).toEqual([]);
      expect(out.cleaned).toEqual([]);
      expect(h.lines[0]).not.toContain(marker);
    });
  }

  it('answers frame_invalid for garbage and echoes nothing', async () => {
    const marker = hex(12);
    const h = harness(async () => result());
    h.stdin.write(`{"kind":"${marker}"\n`);
    expect(await h.phase).toBe('answered');
    expect(h.executed).toHaveLength(0);
    expect(JSON.parse(h.lines[0]!).code).toBe('frame_invalid');
    expect(h.lines[0]).not.toContain(marker);
  });

  it('pins the default cap to the codec constant', () => {
    expect(MAX_RUN_FRAME_BYTES).toBe(1024 * 1024);
  });

  it('answers frame_too_large at the injected cap, with and without a newline', async () => {
    for (const tail of ['\n', '']) {
      const h = harness(async () => result(), { maxFrameBytes: 64 });
      h.stdin.write(`${'x'.repeat(65)}${tail}`);
      expect(await h.phase).toBe('answered');
      expect(h.executed).toHaveLength(0);
      expect(JSON.parse(h.lines[0]!).code).toBe('frame_too_large');
      expect(h.lines).toHaveLength(1);
    }
  });

  it('accepts a line of exactly the cap and refuses one byte over', async () => {
    const line = JSON.stringify(runFrame());
    const max = Buffer.byteLength(line);
    const ok = harness(async () => result(), { maxFrameBytes: max });
    ok.stdin.write(`${line}\n`);
    expect(await ok.phase).toBe('answered');
    expect(ok.executed).toHaveLength(1);
    expect(ok.lines).toEqual([encodeResultFrame(result())]);
    const over = harness(async () => result(), { maxFrameBytes: max - 1 });
    over.stdin.write(`${line}\n`);
    expect(await over.phase).toBe('answered');
    expect(over.executed).toHaveLength(0);
    expect(JSON.parse(over.lines[0]!).code).toBe('frame_too_large');
  });

  it('refuses over the cap without waiting for more bytes', async () => {
    const h = harness(async () => result(), { maxFrameBytes: 16 });
    h.stdin.write('y'.repeat(40));
    expect(await h.phase).toBe('answered');
    expect(JSON.parse(h.lines[0]!).code).toBe('frame_too_large');
  });
});

describe('child run phase: executor outcomes', () => {
  it('maps a throw to child_failed without echoing the message', async () => {
    const marker = hex(12);
    const lease = { CLAUDE_CODE_OAUTH_TOKEN: marker };
    const h = harness(async () => {
      throw new Error(`boom ${marker}`);
    });
    h.stdin.write(`${JSON.stringify(runFrame(lease))}\n`);
    const ret = await h.phase;
    expect(ret).toBe('answered');
    expect(JSON.parse(h.lines[0]!)).toEqual({
      kind: CHILD_RESULT_KIND,
      status: 'failed',
      code: 'child_failed',
      created: [],
      cleaned: [],
    });
    expect(JSON.stringify([ret, h.lines])).not.toContain(marker);
  });

  it('maps an invalid result to result_invalid', async () => {
    const h = harness(async () => ({ kind: 'nope' }) as never);
    h.stdin.write(`${JSON.stringify(runFrame())}\n`);
    await h.phase;
    expect(h.lines).toHaveLength(1);
    const out = JSON.parse(h.lines[0]!);
    expect(out.status).toBe('failed');
    expect(out.code).toBe('result_invalid');
  });
});

describe('child run phase: idle', () => {
  const ways: Array<[string, (h: ReturnType<typeof harness>) => void]> = [
    ['end', (h) => h.stdin.end()],
    ['close', (h) => h.stdin.destroy()],
    ['error', (h) => h.stdin.destroy(new Error('x'))],
    ['terminate', (h) => h.fire()],
  ];
  for (const [name, act] of ways) {
    it(`returns idle on ${name} before the line`, async () => {
      const h = harness(async () => result());
      h.stdin.write('{"partial":');
      await flush();
      act(h);
      expect(await h.phase).toBe('idle');
      expect(h.lines).toEqual([]);
      expect(h.executed).toHaveLength(0);
      expect(listeners(h.stdin) - h.stdin.listenerCount('error')).toBe(0);
      expect(h.counts()).toEqual({ subscribed: 1, unsubscribed: 1 });
    });
  }
});

describe('child run phase: abort after the line', () => {
  const ways: Array<[string, (h: ReturnType<typeof harness>) => void]> = [
    ['end', (h) => h.stdin.end()],
    ['end event alone', (h) => h.stdin.emit('end')],
    ['close event alone', (h) => h.stdin.emit('close')],
    ['error', (h) => h.stdin.destroy(new Error('x'))],
    ['terminate', (h) => h.fire()],
  ];
  for (const [name, act] of ways) {
    it(`aborts the signal on ${name}`, async () => {
      let release!: (r: ResultFrame) => void;
      const h = harness(
        () =>
          new Promise<ResultFrame>((resolve) => {
            release = resolve;
          }),
      );
      h.stdin.write(`${JSON.stringify(runFrame())}\n`);
      await flush();
      expect(h.executed).toHaveLength(1);
      expect(h.executed[0]!.signal.aborted).toBe(false);
      act(h);
      await flush();
      expect(h.executed[0]!.signal.aborted).toBe(true);
      let settled = false;
      void h.phase.then(() => (settled = true));
      await flush();
      expect(settled).toBe(false);
      release(result());
      expect(await h.phase).toBe('answered');
      expect(h.lines).toHaveLength(1);
    });
  }
});

describe('child run phase: stream ends with the line', () => {
  it.each([['end'], ['close']])(
    'reaches execute already aborted when %s follows the line in the same tick',
    async (event) => {
      const stdin = Object.assign(new EventEmitter(), {
        setEncoding: () => stdin,
        resume: () => stdin,
      });
      const seen: boolean[] = [];
      const phase = runChildRunPhase({
        stdin: stdin as unknown as NodeJS.ReadableStream,
        writeLine: async () => undefined,
        onTerminate: () => () => undefined,
        execute: async (_frame, signal) => {
          seen.push(signal.aborted);
          return result();
        },
      });
      stdin.emit('data', `${JSON.stringify(runFrame())}\n`);
      stdin.emit(event);
      expect(await phase).toBe('answered');
      expect(seen).toEqual([true]);
      expect(['data', 'end', 'close', 'error'].map((e) => stdin.listenerCount(e))).toEqual([
        0, 0, 0, 0,
      ]);
    },
  );
});

describe('silenceChildLogs', () => {
  const loggerPath = fileURLToPath(new URL('../../shared/dist/logger/index.js', import.meta.url));
  const runPath = fileURLToPath(
    new URL('../src/benchmark/observation-child-run.ts', import.meta.url),
  );
  let dir: string;
  beforeAll(() => {
    expect(existsSync(loggerPath)).toBe(true);
    dir = mkdtempSync(join(tmpdir(), 'bench-child-run-'));
  });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  const probe = (silence: boolean): string => {
    const file = join(dir, `probe-${silence ? 'on' : 'off'}.mjs`);
    writeFileSync(
      file,
      [
        `import { logger } from ${JSON.stringify(loggerPath)};`,
        `import { silenceChildLogs } from ${JSON.stringify(runPath)};`,
        `const early = logger.child({ early: 1 });`,
        silence ? 'await silenceChildLogs();' : '',
        `logger.error('probe-root');`,
        `logger.child({ m: 1 }).fatal('probe-child');`,
        `early.error('probe-early');`,
        '',
      ].join('\n'),
    );
    return file;
  };

  const run = async (file: string) => {
    const { loader } = resolveChildEntry();
    return spawnAndCollect(process.execPath, [...(loader ? ['--import', loader] : []), file], {
      timeoutMs: 60_000,
      supervision: {
        installId: 'bench_probe',
        commandEnv: { PATH: process.env.PATH ?? '', HOME: dir },
      },
    });
  };

  it('prints nothing with the call, and the probe sees output without it', async () => {
    const off = await run(probe(false));
    expect(off.exitCode).toBe(0);
    expect(off.stdout + off.stderr).toContain('probe-root');
    const on = await run(probe(true));
    expect(on.exitCode).toBe(0);
    expect(on.stdout).toBe('');
    expect(on.stderr).toBe('');
  }, 120_000);

  describe('in process', () => {
    let previous: string | undefined;
    afterEach(async () => {
      const { logger } = await import('@haive/shared/logger');
      if (previous !== undefined) logger.level = previous;
    });
    it('sets the root level to silent', async () => {
      const { logger } = await import('@haive/shared/logger');
      previous = logger.level;
      await silenceChildLogs();
      expect(logger.level).toBe('silent');
    });
  });
});

describe('frozen wiring', () => {
  const staticSpecs = (file: string): string[] => {
    const source = ts.createSourceFile(
      file,
      readFileSync(file, 'utf8'),
      ts.ScriptTarget.Latest,
      true,
    );
    const out: string[] = [];
    for (const node of source.statements) {
      if (
        (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) &&
        node.moduleSpecifier &&
        ts.isStringLiteral(node.moduleSpecifier)
      ) {
        out.push(node.moduleSpecifier.text);
      }
    }
    return out;
  };
  const main = fileURLToPath(
    new URL('../src/benchmark/observation-child-main.ts', import.meta.url),
  );

  it('keeps the executor, logger and kernel out of the main static imports', () => {
    const specs = staticSpecs(main);
    expect(specs).toContain('./observation-child-run.js');
    for (const spec of specs) {
      expect(spec, spec).not.toMatch(/observation-executor|logger|kernel/);
    }
  });

  it('loads the executor only inside execute, after silencing the logs', () => {
    const text = readFileSync(main, 'utf8');
    const silence = text.indexOf('silenceChildLogs()');
    const load = text.indexOf("import('./observation-executor.js')");
    expect(silence).toBeGreaterThan(-1);
    expect(load).toBeGreaterThan(silence);
  });

  it('keeps the run module free of static logger and executor imports', () => {
    for (const spec of staticSpecs(
      fileURLToPath(new URL('../src/benchmark/observation-child-run.ts', import.meta.url)),
    )) {
      expect(spec, spec).not.toMatch(/observation-executor|logger|kernel/);
    }
  });

  it('exposes the process-bound io', () => {
    expect(typeof childRun.processRunIo).toBe('function');
  });
});

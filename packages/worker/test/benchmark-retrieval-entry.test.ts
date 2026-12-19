import { spawn } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer, request } from 'node:http';
import { createServer as createNetServer } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import ts from 'typescript';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type postgres from 'postgres';
import { DEFAULT_RAG_SEARCH_CONFIG } from '@haive/shared/rag';
import { signTaskToken } from '@haive/shared/task-token';
import {
  RETRIEVAL_ENV,
  RETRIEVAL_SECRET_ENV,
  RetrievalConfigError,
  readRetrievalConfig,
  retrievalEnv,
  type RetrievalEnvInput,
} from '../src/benchmark/retrieval-config.js';
import { runRetrieval } from '../src/benchmark/retrieval-run.js';
import {
  mintRetrievalToken,
  type RetrievalServiceConfig,
} from '../src/benchmark/retrieval-service.js';

const hex = (n = 32) => randomBytes(n).toString('hex');
const settings = { ...DEFAULT_RAG_SEARCH_CONFIG, lexicalOnly: true } as const;
const srcDir = path.resolve(import.meta.dirname, '../src/benchmark');
const repoRoot = path.resolve(import.meta.dirname, '../../..');

function input(over: Partial<RetrievalEnvInput> = {}): RetrievalEnvInput {
  return {
    storeUrl: 'postgres://reader@store.invalid:5432/scratch',
    storePassword: hex(),
    signingKey: hex(),
    taskId: randomUUID(),
    repositoryId: randomUUID(),
    settings,
    ...over,
  };
}

function codeOf(fn: () => unknown): string {
  try {
    fn();
  } catch (e) {
    expect(e).toBeInstanceOf(RetrievalConfigError);
    return (e as RetrievalConfigError).code;
  }
  throw new Error('did not throw');
}

describe('retrieval config codec', () => {
  it('round-trips and puts the password into the url', () => {
    const i = input({ storePassword: `p${hex(4)}/@:?#` });
    const { cfg, port } = readRetrievalConfig(retrievalEnv(i));
    const url = new URL(cfg.storeUrl);
    expect(decodeURIComponent(url.password)).toBe(i.storePassword);
    expect(url.username).toBe('reader');
    expect(url.host).toBe('store.invalid:5432');
    expect(cfg).toMatchObject({
      signingKey: i.signingKey,
      taskId: i.taskId,
      repositoryId: i.repositoryId,
      settings,
    });
    expect(port).toBe(8080);
  });

  it('carries exactly the six required names and names the secrets', () => {
    const env = retrievalEnv(input());
    const { port, ...required } = RETRIEVAL_ENV;
    expect(port).toBe('HAIVE_RETRIEVAL_PORT');
    expect(Object.keys(env).sort()).toEqual(Object.values(required).sort());
    expect(Object.values(env).every((v) => typeof v === 'string')).toBe(true);
    expect([...RETRIEVAL_SECRET_ENV].sort()).toEqual(
      [RETRIEVAL_ENV.storePassword, RETRIEVAL_ENV.signingKey].sort(),
    );
    expect(env[RETRIEVAL_ENV.storeUrl]).not.toContain(env[RETRIEVAL_ENV.storePassword]!);
  });

  it('refuses a store url that already carries a password', () => {
    expect(
      codeOf(() => retrievalEnv(input({ storeUrl: 'postgres://reader:x@store.invalid/db' }))),
    ).toBe('config_invalid');
  });

  it('refuses a non-postgres or unparsable url on both sides', () => {
    for (const storeUrl of ['http://store.invalid/db', 'not a url'])
      expect(codeOf(() => retrievalEnv(input({ storeUrl })))).toBe('config_invalid');
    const env = retrievalEnv(input());
    for (const bad of ['http://store.invalid/db', 'not a url'])
      expect(codeOf(() => readRetrievalConfig({ ...env, [RETRIEVAL_ENV.storeUrl]: bad }))).toBe(
        'config_invalid',
      );
  });

  it.each(Object.values(RETRIEVAL_ENV).filter((n) => n !== RETRIEVAL_ENV.port))(
    'refuses %s missing or empty',
    (name) => {
      const env = retrievalEnv(input());
      const { [name]: _gone, ...without } = env;
      expect(codeOf(() => readRetrievalConfig(without))).toBe('config_missing');
      expect(codeOf(() => readRetrievalConfig({ ...env, [name]: '' }))).toBe('config_missing');
    },
  );

  it('refuses a signing key under 32 characters', () => {
    const env = retrievalEnv(input({ signingKey: 'k'.repeat(31) }));
    expect(codeOf(() => readRetrievalConfig(env))).toBe('config_invalid');
    expect(() =>
      readRetrievalConfig(retrievalEnv(input({ signingKey: 'k'.repeat(32) }))),
    ).not.toThrow();
  });

  const settingsRefusals: [string, string][] = [
    ['not json', '{not json'],
    ['a json array', '[]'],
    ['json null', 'null'],
    ['a json string', '"x"'],
    ['lexicalOnly false', JSON.stringify({ ...settings, lexicalOnly: false })],
    [
      'lexicalOnly missing',
      JSON.stringify(
        Object.fromEntries(Object.entries(settings).filter(([k]) => k !== 'lexicalOnly')),
      ),
    ],
  ];
  it.each(settingsRefusals)('refuses settings that are %s', (_name, bad) => {
    const env = retrievalEnv(input());
    expect(codeOf(() => readRetrievalConfig({ ...env, [RETRIEVAL_ENV.settings]: bad }))).toBe(
      'config_invalid',
    );
  });

  it('reads a port in range and refuses the rest', () => {
    const env = retrievalEnv(input());
    for (const [raw, want] of [
      ['0', 0],
      ['65535', 65535],
      ['9000', 9000],
    ] as const)
      expect(readRetrievalConfig({ ...env, [RETRIEVAL_ENV.port]: raw }).port).toBe(want);
    for (const bad of ['65536', '-1', '1.5', 'abc', '', ' 80'])
      expect(codeOf(() => readRetrievalConfig({ ...env, [RETRIEVAL_ENV.port]: bad }))).toBe(
        'config_invalid',
      );
  });

  it('never puts a value into an error message or the stderr line', async () => {
    const i = input();
    const secrets = [i.storePassword, i.signingKey, i.taskId, i.repositoryId];
    const env = retrievalEnv(i);
    const bad: Record<string, string | undefined>[] = [
      { ...env, [RETRIEVAL_ENV.settings]: `{"x":"${i.signingKey}"` },
      { ...env, [RETRIEVAL_ENV.port]: i.signingKey },
      { ...env, [RETRIEVAL_ENV.storeUrl]: `http://${i.storePassword}.invalid/` },
      { ...env, [RETRIEVAL_ENV.signingKey]: i.signingKey.slice(0, 8) },
      { ...env, [RETRIEVAL_ENV.taskId]: undefined },
    ];
    const written: string[] = [];
    const spy = vi.spyOn(process.stderr, 'write').mockImplementation((t) => {
      written.push(String(t));
      return true;
    });
    try {
      for (const e of bad) {
        let message = '';
        try {
          readRetrievalConfig(e);
        } catch (err) {
          message = String((err as Error).message) + String((err as Error).stack);
        }
        expect(message).not.toBe('');
        for (const s of secrets) expect(message).not.toContain(s);
        await runRetrieval(e, []);
      }
    } finally {
      spy.mockRestore();
    }
    expect(written).toHaveLength(bad.length);
    for (const line of written) {
      expect(line).toMatch(/^\{"code":"config_(missing|invalid)"\}\n$/);
      for (const s of secrets) expect(line).not.toContain(s);
    }
  });
});

function fakeStore(fail = false) {
  const unsafe = async (sql: string) => {
    if (fail) throw new Error('store down');
    if (sql.includes('information_schema')) return [{ column_name: 'vector' }];
    if (sql.includes('unnest($1::text[])')) return [{ term: 'foo_bar', df: 1, total: 5 }];
    return [];
  };
  return ((_url: string, _options: unknown) =>
    ({
      begin: async (a: unknown, b?: (tx: unknown) => unknown) =>
        ((typeof a === 'function' ? a : b) as (tx: unknown) => unknown)({ unsafe }),
      unsafe,
      end: async () => {},
    }) as unknown as postgres.Sql) as RetrievalServiceConfig['connectPg'];
}

function post(
  port: number,
  headers: Record<string, string> = {},
): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const body = JSON.stringify({ query: 'hello' });
    const req = request(
      {
        host: '127.0.0.1',
        port,
        path: '/rag/search',
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'content-length': Buffer.byteLength(body),
          ...headers,
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () =>
          resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8') }),
        );
      },
    );
    req.on('error', reject);
    req.end(body);
  });
}
const AUTH = 'authori' + 'zation';

async function started(connectPg: RetrievalServiceConfig['connectPg'], i = input()) {
  const abort = new AbortController();
  const lines: string[] = [];
  let heard: (n: number) => void = () => {};
  const port = new Promise<number>((r) => (heard = r));
  const env = { ...retrievalEnv(i), [RETRIEVAL_ENV.port]: '0' };
  const done = runRetrieval(env, [], {
    connectPg,
    signal: abort.signal,
    stdout: {
      write: (t: string) => {
        lines.push(t);
        heard((JSON.parse(t) as { port: number }).port);
      },
    },
  });
  return { i, env, abort, lines, done, port: await port };
}

describe('runRetrieval', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('serves, denies a missing and a wrong token, and shuts down on abort', async () => {
    const s = await started(fakeStore());
    expect(s.lines).toHaveLength(1);
    expect(JSON.parse(s.lines[0]!)).toEqual({ event: 'listening', port: s.port });
    expect((await post(s.port)).status).toBe(401);
    const forged = signTaskToken({ aud: 'rag', taskId: s.i.taskId, ttlSeconds: 60 }, hex());
    expect((await post(s.port, { [AUTH]: `Bearer ${forged}` })).status).toBe(401);
    const good = mintRetrievalToken({
      signingKey: s.i.signingKey,
      taskId: s.i.taskId,
      ttlSeconds: 60,
    });
    const ok = await post(s.port, { [AUTH]: `Bearer ${good}` });
    expect(ok.status).toBe(200);
    expect(Array.isArray(JSON.parse(ok.body).hits)).toBe(true);
    s.abort.abort();
    expect(await s.done).toBe(0);
  });

  it('exits 0 on --ready when the store answers', async () => {
    const s = await started(fakeStore());
    const code = await runRetrieval({ ...s.env, [RETRIEVAL_ENV.port]: String(s.port) }, [
      '--ready',
    ]);
    expect(code).toBe(0);
    s.abort.abort();
    await s.done;
  });

  it('exits 1 on --ready when the store errors', async () => {
    const s = await started(fakeStore(true));
    const code = await runRetrieval({ ...s.env, [RETRIEVAL_ENV.port]: String(s.port) }, [
      '--ready',
    ]);
    expect(code).toBe(1);
    s.abort.abort();
    await s.done;
  });

  it('exits 1 on --ready when nothing is listening', async () => {
    const closed = await closedPort();
    const code = await runRetrieval(
      { ...retrievalEnv(input()), [RETRIEVAL_ENV.port]: String(closed) },
      ['--ready'],
    );
    expect(code).toBe(1);
  });

  it('exits 1 on --ready when the server never answers', async () => {
    let seen: () => void = () => {};
    const requested = new Promise<void>((r) => (seen = r));
    const mute = createServer(() => seen());
    await new Promise<void>((r) => mute.listen(0, '127.0.0.1', r));
    const port = (mute.address() as { port: number }).port;
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const result = runRetrieval(
        { ...retrievalEnv(input()), [RETRIEVAL_ENV.port]: String(port) },
        ['--ready'],
        { readyTimeoutMs: 50 },
      );
      await requested;
      await vi.advanceTimersByTimeAsync(100);
      expect(await result).toBe(1);
    } finally {
      vi.useRealTimers();
      mute.closeAllConnections();
      await new Promise((r) => mute.close(r));
    }
  });

  it('exits 2 with only the code on stderr for a config error', async () => {
    const written: string[] = [];
    const spy = vi.spyOn(process.stderr, 'write').mockImplementation((t) => {
      written.push(String(t));
      return true;
    });
    try {
      expect(await runRetrieval({}, [])).toBe(2);
      expect(await runRetrieval({}, ['--ready'])).toBe(2);
    } finally {
      spy.mockRestore();
    }
    expect(written).toEqual(['{"code":"config_missing"}\n', '{"code":"config_missing"}\n']);
  });
});

function closedPort(): Promise<number> {
  return new Promise((resolve) => {
    const s = createNetServer();
    s.listen(0, '127.0.0.1', () => {
      const p = (s.address() as { port: number }).port;
      s.close(() => resolve(p));
    });
  });
}

const FORBIDDEN_IMPORT = /exec-core|invocation-kernel|cli-adapters|dispatcher|step-engine/;

function scan(file: string) {
  const sf = ts.createSourceFile(
    file,
    readFileSync(path.join(srcDir, file), 'utf8'),
    ts.ScriptTarget.ES2024,
    true,
  );
  const imports: string[] = [];
  const calls: string[] = [];
  const visit = (node: ts.Node) => {
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier))
      imports.push(node.moduleSpecifier.text);
    if (ts.isCallExpression(node)) {
      if (
        node.expression.kind === ts.SyntaxKind.ImportKeyword &&
        ts.isStringLiteral(node.arguments[0]!)
      )
        imports.push(node.arguments[0].text);
      const callee = node.expression;
      if (ts.isIdentifier(callee)) calls.push(callee.text);
      else if (ts.isPropertyAccessExpression(callee)) calls.push(callee.name.text);
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return { imports, calls };
}

describe('retrieval entry sources', () => {
  it('retrieval-main imports only the run module', () => {
    const s = scan('retrieval-main.ts');
    expect(s.imports).toEqual(['./retrieval-run.js']);
    expect(s.calls).toContain('runRetrieval');
  });

  it.each(['retrieval-run.ts', 'retrieval-config.ts'])(
    '%s reaches no execution family and never calls fetch',
    (file) => {
      const s = scan(file);
      for (const spec of s.imports) expect(spec, spec).not.toMatch(FORBIDDEN_IMPORT);
      expect(s.calls).not.toContain('fetch');
    },
  );

  it('the scan sees what it is meant to see', () => {
    expect(scan('retrieval-run.ts').imports).toContain('node:http');
    expect(scan('retrieval-run.ts').calls).toContain('request');
  });
});

function launch(file: string, env: Record<string, string>, args: string[], cwd: string) {
  const child = spawn(process.execPath, [file, ...args], {
    env,
    cwd,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let err = '';
  child.stderr.on('data', (c: Buffer) => (err += c.toString('utf8')));
  const exit = new Promise<number | null>((r) => child.on('close', (code) => r(code)));
  return { child, exit, stderr: () => err };
}

describe('the bundled entry as a real process', () => {
  it('serves, denies, reports not ready with the store down, and stops on SIGTERM', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'retrieval-entry-'));
    try {
      const mod = (await import(
        pathToFileURL(path.join(repoRoot, 'scripts/build-benchmark-retrieval.mjs')).href
      )) as { bundleRetrieval(i: { root: string; outDir: string }): Promise<string> };
      const bundle = await mod.bundleRetrieval({ root: repoRoot, outDir: dir });
      const i = input({
        storeUrl: `postgres://reader@127.0.0.1:${await closedPort()}/scratch`,
      });
      const env = {
        PATH: process.env.PATH ?? '',
        ...retrievalEnv(i),
        [RETRIEVAL_ENV.port]: '0',
      };
      const server = launch(bundle, env, [], dir);
      const port = await new Promise<number>((resolve, reject) => {
        const guard = setTimeout(() => reject(new Error('no listening line in 15s')), 15_000);
        let buffer = '';
        server.child.stdout.on('data', (c: Buffer) => {
          buffer += c.toString('utf8');
          const line = buffer.split('\n')[0]!;
          if (buffer.includes('\n')) {
            clearTimeout(guard);
            resolve((JSON.parse(line) as { port: number }).port);
          }
        });
        server.exit.then((code) => reject(new Error(`exited ${code}: ${server.stderr()}`)));
      });
      expect((await post(port)).status).toBe(401);
      const forged = signTaskToken({ aud: 'rag', taskId: i.taskId, ttlSeconds: 60 }, hex());
      expect((await post(port, { [AUTH]: `Bearer ${forged}` })).status).toBe(401);

      const ready = launch(
        bundle,
        { ...env, [RETRIEVAL_ENV.port]: String(port) },
        ['--ready'],
        dir,
      );
      expect(await ready.exit).toBe(1);

      server.child.kill('SIGTERM');
      expect(await server.exit).toBe(0);
      expect(server.stderr()).not.toContain(i.signingKey);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 90_000);
});

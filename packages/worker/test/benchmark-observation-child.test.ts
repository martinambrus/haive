import { randomBytes } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer, type AddressInfo, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import ts from 'typescript';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { resolveChildEntry } from '../src/benchmark/child-entry.js';
import {
  CHILD_ENV_KEYS,
  CHILD_REFUSED_EXIT_CODE,
  CHILD_REFUSED_KIND,
  parseFrameLine,
  type ChildLaunchConfig,
} from '../src/benchmark/child-protocol.js';
import { spawnAndCollect } from '../src/sandbox/docker-runner.js';

const hex = (n = 6): string => randomBytes(n).toString('hex');
const BENCH = `bench_${hex(8)}`;
const LIVE = `live_${hex(3)}`;
const DEFAULT_ID = 'haive';
const home = mkdtempSync(join(tmpdir(), 'bench-child-test-'));
afterAll(() => rmSync(home, { recursive: true, force: true }));

/**
 * A store that refuses every login at once. A port nobody listens on is retried by the
 * driver until the connect timeout `openSqlRunner` sets (15 s), which put C9 and C10 at 16 s
 * of their 20 s limit; a server error ends the attempt on its first answer.
 */
const refusingStore = createServer((socket) => {
  socket.once('data', (first: Buffer) => {
    // An SSL request gets "no SSL" and the startup message next; any other first message is
    // the startup message itself.
    if (first.length === 8 && first.readInt32BE(4) === 80877103) {
      socket.write('N');
      socket.once('data', () => refuseLogin(socket));
    } else refuseLogin(socket);
  });
  socket.on('error', () => undefined);
});
let logins = 0;
function refuseLogin(socket: Socket): void {
  logins += 1;
  const fields = Buffer.from('SFATAL\0VFATAL\0C28P01\0Mpassword authentication failed\0\0');
  const head = Buffer.alloc(5);
  head.write('E');
  head.writeInt32BE(fields.length + 4, 1);
  socket.end(Buffer.concat([head, fields]));
}
let storePort = 0;
beforeAll(async () => {
  await new Promise<void>((resolve) => refusingStore.listen(0, '127.0.0.1', resolve));
  storePort = (refusingStore.address() as AddressInfo).port;
});
afterAll(() => new Promise<void>((resolve) => refusingStore.close(() => resolve())));

const config = (over: Partial<ChildLaunchConfig> = {}): ChildLaunchConfig => ({
  observation: '00000000-0000-4000-8000-000000000000',
  liveInstallId: LIVE,
  db: {
    database: `bench_core_${hex(10)}`,
    role: `bench_role_${hex(10)}`,
    nonce: hex(),
    startedAt: 'x',
  },
  redis: { nonce: hex(), runId: hex(20), forbiddenPorts: [6379] },
  ...over,
});

const baseEnv = (): Record<string, string> => ({
  PATH: process.env.PATH ?? '',
  LANG: 'C.UTF-8',
  HOME: home,
  HAIVE_INSTALL_ID: BENCH,
  DATABASE_URL: `postgres://u${hex(3)}:${hex()}@127.0.0.1:${storePort}/bench_core_${hex(10)}`,
  REDIS_URL: `redis://:${hex()}@127.0.0.1:1/0`,
});

async function runChild(
  env: Record<string, string>,
  stdin: string | undefined = `${JSON.stringify(config())}\n`,
) {
  const { entry, loader } = resolveChildEntry();
  const r = await spawnAndCollect(
    process.execPath,
    [...(loader ? ['--import', loader] : []), entry],
    {
      timeoutMs: 90_000,
      interactive: stdin !== undefined,
      ...(stdin !== undefined ? { stdinInitial: stdin } : {}),
      supervision: { installId: BENCH, commandEnv: env },
    },
  );
  const lines = r.stdout.split('\n').filter((l) => l.trim() !== '');
  return { ...r, lines, frame: lines.length === 1 ? parseFrameLine(lines[0]!) : undefined };
}

async function refused(env: Record<string, string>, stdin?: string) {
  const r = await runChild(env, stdin);
  expect(r.lines).toHaveLength(1);
  expect(r.frame?.kind).toBe(CHILD_REFUSED_KIND);
  expect(r.exitCode).toBe(CHILD_REFUSED_EXIT_CODE);
  expect(r.stderr).toBe('');
  return r.frame!.code;
}

describe('observation child preflight', () => {
  it('C1 refuses a missing install id', async () => {
    const env = baseEnv();
    delete (env as Record<string, string | undefined>).HAIVE_INSTALL_ID;
    expect(await refused(env)).toBe('install_missing');
  });

  it('C2 refuses the default install id', async () => {
    expect(await refused({ ...baseEnv(), HAIVE_INSTALL_ID: DEFAULT_ID })).toBe('install_default');
  });

  it('C3 refuses a malformed install id', async () => {
    expect(await refused({ ...baseEnv(), HAIVE_INSTALL_ID: 'Bad_Id' })).toBe('install_invalid');
    expect(await refused({ ...baseEnv(), HAIVE_INSTALL_ID: `bench_${'a'.repeat(34)}` })).toBe(
      'install_invalid',
    );
  });

  it('C4 refuses NODE_OPTIONS', async () => {
    expect(await refused({ ...baseEnv(), NODE_OPTIONS: '--max-old-space-size=64' })).toBe(
      'env_poison',
    );
  });

  it('C5 refuses a key outside the allowed set', async () => {
    expect(await refused({ ...baseEnv(), DATABASE_URL_TYPO: hex() })).toBe('env_poison');
    expect(await refused({ ...baseEnv(), ANTHROPIC_API_KEY: hex(16) })).toBe('env_poison');
  });

  it('C6 refuses a relative HOME', async () => {
    expect(await refused({ ...baseEnv(), HOME: 'relative/home' })).toBe('env_poison');
  });

  it('C7 refuses the live install after reading the launch config', async () => {
    const code = await refused(baseEnv(), `${JSON.stringify(config({ liveInstallId: BENCH }))}\n`);
    expect(code).toBe('install_live');
  });

  it('C8 refuses a malformed launch config', async () => {
    expect(await refused(baseEnv(), 'not json\n')).toBe('launch_config');
    expect(await refused(baseEnv(), '{"observation":"o"}\n')).toBe('launch_config');
    expect(await refused(baseEnv(), '[]\n')).toBe('launch_config');
    expect(await refused(baseEnv(), `${'x'.repeat(20_000)}\n`)).toBe('launch_config');
  });

  it('C9 decides before the heavy imports, and loads them only once it passed', async () => {
    const early = await runChild({ ...baseEnv(), HAIVE_INSTALL_ID: 'Bad_Id' });
    expect(early.stderr).toBe('');
    expect(early.stderr).not.toContain('InvalidInstallIdError');
    expect(early.exitCode).toBe(CHILD_REFUSED_EXIT_CODE);
    expect(early.frame?.code).toBe('install_invalid');

    // Everything valid, a store that refuses the login: the verification stage is reached.
    const before = logins;
    const late = await runChild(baseEnv());
    // One dial: a terminal error is not retried (docs/architecture/testing.md).
    expect(logins).toBe(before + 1);
    expect(late.lines).toHaveLength(1);
    expect(late.frame?.kind).toBe(CHILD_REFUSED_KIND);
    expect(late.frame?.code).toBe('child_failed');
    expect(late.exitCode).toBe(CHILD_REFUSED_EXIT_CODE);
  });

  it('C10 refuses a REPO_STORAGE_ROOT that is not the scope repos dir, and lets the right one pass', async () => {
    const scope = mkdtempSync(join(tmpdir(), 'bench-scope-'));
    try {
      const scopeHome = join(scope, 'home');
      const good = join(scope, 'repos');
      const withRoot = (root: string) => ({
        ...baseEnv(),
        HOME: scopeHome,
        REPO_STORAGE_ROOT: root,
      });
      for (const bad of ['relative/repos', '/', join(scope, 'other'), `${good}/`]) {
        expect(await refused(withRoot(bad)), bad).toBe('env_poison');
      }
      const late = await runChild(withRoot(good));
      expect(late.lines).toHaveLength(1);
      expect(late.frame?.code).toBe('child_failed');
      expect(late.exitCode).toBe(CHILD_REFUSED_EXIT_CODE);
    } finally {
      rmSync(scope, { recursive: true, force: true });
    }
  });

  it('keeps the allowed key set in one place', () => {
    expect([...CHILD_ENV_KEYS]).toContain('HAIVE_INSTALL_ID');
  });
});

describe('observation child entry imports', () => {
  it('statically imports only builtins, the naming subpath and two dependency-free modules', () => {
    const file = resolveChildEntry().entry;
    const source = ts.createSourceFile(
      file,
      readFileSync(file, 'utf8'),
      ts.ScriptTarget.Latest,
      true,
    );
    const specifiers: string[] = [];
    for (const node of source.statements) {
      if (
        (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) &&
        node.moduleSpecifier &&
        ts.isStringLiteral(node.moduleSpecifier)
      ) {
        const typeOnly = ts.isImportDeclaration(node) && node.importClause?.isTypeOnly;
        if (!typeOnly) specifiers.push(node.moduleSpecifier.text);
      }
    }
    expect(specifiers.length).toBeGreaterThan(0);
    const allowed = ['@haive/shared/naming', './child-protocol.js', './resource-guards.js'];
    for (const spec of specifiers) {
      expect(spec.startsWith('node:') || allowed.includes(spec), spec).toBe(true);
    }
  });
});

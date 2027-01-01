import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { chmod, lstat, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { inspect } from 'node:util';
import ts from 'typescript';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CONTAINER_FAMILY, containerPrefix, logger } from '@haive/shared';
import { INSTALL_LABEL } from '@haive/shared/naming';
import {
  BrokerRefusal,
  CredentialBroker,
  type AcquireRequest,
} from '../src/benchmark/credential-broker.js';
import { EXIT, runHelper } from '../src/benchmark/credential-broker-volume.js';
import { selectOrphanAuthVolumes } from '../src/sandbox/auth-volume-reaper.js';
import {
  BENCHMARK_LABEL,
  ResourceRefusal,
  assertMounts,
} from '../src/benchmark/resource-guards.js';
import {
  ResourceJournal,
  benchmarkInstallId,
  ownershipLabels,
  resolveIdentity,
  type DockerPort,
} from '../src/benchmark/resource-owner.js';

const owner = vi.hoisted(() => {
  const touched: string[] = [];
  const hit = (name: string, p: PropertyKey): never => {
    touched.push(`${name}.${String(p)}`);
    throw new Error(`${name} touched`);
  };
  const trap = (name: string): Record<string, unknown> =>
    new Proxy(() => {}, {
      get: (_t, p) => hit(name, p),
      set: (_t, p) => hit(name, p),
      has: (_t, p) => hit(name, p),
      apply: () => hit(name, 'apply'),
      construct: () => hit(name, 'new'),
      ownKeys: () => hit(name, 'ownKeys'),
      getOwnPropertyDescriptor: (_t, p) => hit(name, p),
      deleteProperty: (_t, p) => hit(name, p),
      defineProperty: (_t, p) => hit(name, p),
    }) as unknown as Record<string, unknown>;
  const moduleTrap = (name: string): Record<string, unknown> =>
    new Proxy(
      {},
      {
        get: (_t, p) =>
          typeof p === 'symbol' || p === 'then' || p === '__esModule' ? undefined : hit(name, p),
      },
    );
  return { touched, trap, moduleTrap };
});
vi.mock('@haive/database', () => owner.moduleTrap('@haive/database'));
vi.mock('@haive/shared', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@haive/shared')>()),
  secretsService: owner.trap('secretsService'),
  userSecretsService: owner.trap('userSecretsService'),
  configService: owner.trap('configService'),
  createRedisConnection: owner.trap('createRedisConnection'),
  createBullRedisConnection: owner.trap('createBullRedisConnection'),
}));

const LIVE = 'live_a';
const HELPER = `sha256:${randomBytes(32).toString('hex')}`;
const LEASE_LABEL = 'haive.benchmark.lease';
const hex = (n: number): string => randomBytes(n).toString('hex');
const part = (...p: string[]): string => p.join('_');
const N = {
  claude: part('CLAUDE', 'CODE', 'OAUTH', 'TOKEN'),
  authTok: part('ANTHROPIC', 'AUTH', 'TOKEN'),
  apiKey: part('ANTHROPIC', 'API', 'KEY'),
  gemini: part('GEMINI', 'API', 'KEY'),
  usage: part('CLAUDE', 'USAGE', 'OAUTH'),
};
const md5 = (s: string): string => createHash('md5').update(s).digest('hex');

interface FVol {
  labels: Record<string, string>;
  files: Map<string, { data: string; mtime: number }>;
  chowned?: boolean;
}
interface FCont {
  id: string;
  name: string;
  labels: Record<string, string>;
  volumes: string[];
}
interface Call {
  args: string[];
  env?: Record<string, string>;
}
type Kind = 'copyin' | 'carry' | 'fp' | 'chown' | 'check';

class FakeDocker {
  vols = new Map<string, FVol>();
  conts: FCont[] = [];
  calls: Call[] = [];
  helpers: {
    name: string;
    labels: Record<string, string>;
    src?: string;
    dst?: string;
    script: string;
    image: string;
  }[] = [];
  clock = 1000;
  failAt = -1;
  psFails = false;
  /** The copy succeeds but prints nothing, or the port cuts its output off. */
  printFault?: 'silent' | 'limited';
  exits: Partial<Record<Kind, number | null>> = {};

  readonly port: DockerPort = async (args, opts) => this.handle(args, opts);

  seed(name: string, files: Record<string, string>): void {
    const map = new Map<string, { data: string; mtime: number }>();
    for (const [k, v] of Object.entries(files)) map.set(k, { data: v, mtime: (this.clock += 1) });
    this.vols.set(name, { labels: {}, files: map });
  }
  data(vol: string, rel: string): string | undefined {
    return this.vols.get(vol)?.files.get(rel)?.data;
  }
  write(vol: string, rel: string, data: string): void {
    this.vols.get(vol)!.files.set(rel, { data, mtime: (this.clock += 5) });
  }
  owned(sources: string[]): string[] {
    return [...this.vols.keys()].filter((v) => !sources.includes(v));
  }

  private async handle(args: string[], opts?: { env?: Record<string, string> }) {
    const idx = this.calls.length;
    this.calls.push({ args: [...args], env: opts?.env ? { ...opts.env } : undefined });
    const res = (exitCode: number | null, stdout = '') => ({
      exitCode,
      stdout,
      stderr: '',
      timedOut: exitCode === null,
    });
    if (idx === this.failAt) return res(1);
    const labels: Record<string, string> = {};
    args.forEach((a, i) => {
      if (a === '--label') {
        const [k, v] = args[i + 1]!.split(/=(.*)/s);
        labels[k!] = v ?? '';
      }
    });
    const filter = args[args.indexOf('--filter') + 1] ?? '';
    const row = (id: string, name: string, l: Record<string, string>) =>
      [
        id,
        name,
        l[INSTALL_LABEL] ?? '',
        l[BENCHMARK_LABEL.owner] ?? '',
        l[BENCHMARK_LABEL.experiment] ?? '',
        l[BENCHMARK_LABEL.observation] ?? '',
      ].join('\t');
    if (args[0] === 'volume') {
      const name = args.at(-1)!;
      if (args[1] === 'create') {
        if (this.vols.has(name)) return res(1);
        this.vols.set(name, { labels, files: new Map() });
        return res(0, name);
      }
      if (args[1] === 'ls') {
        const want = filter.replace(/^name=/, '');
        const v = this.vols.get(want);
        const nameOnly = args[args.indexOf('--format') + 1] === '{{.Name}}';
        return res(0, v ? (nameOnly ? want : row(want, want, v.labels)) : '');
      }
      if (args[1] === 'rm') {
        this.vols.delete(name);
        return res(0, name);
      }
    }
    if (args[0] === 'ps') {
      if (this.psFails) return res(1);
      const six = args.at(-1)!.includes('.Label');
      const rows = this.conts.filter((c) => {
        if (filter.startsWith('name=')) return c.name === filter.slice(7, -1);
        if (filter.startsWith('id=')) return c.id === filter.slice(3);
        if (filter.startsWith('volume=')) return c.volumes.includes(filter.slice(7));
        if (filter.startsWith('label=')) {
          const [k, v] = filter.slice(6).split(/=(.*)/s);
          return c.labels[k!] === v;
        }
        return false;
      });
      return res(
        0,
        rows.map((c) => (six ? row(c.id, c.name, c.labels) : `${c.id}\t${c.name}`)).join('\n'),
      );
    }
    if (args[0] === 'rm') {
      const key = args.at(-1)!;
      this.conts = this.conts.filter((c) => c.id !== key && c.name !== key);
      return res(0);
    }
    if (args[0] === 'run') return this.run(args, labels, res);
    return res(1);
  }

  private run(
    args: string[],
    labels: Record<string, string>,
    res: (
      e: number | null,
      s?: string,
    ) => { exitCode: number | null; stdout: string; stderr: string; timedOut: boolean },
  ) {
    const script = args.at(-1)!;
    const image = args.at(-3)!;
    const mounts = args.flatMap((a, i) => (a === '-v' ? [args[i + 1]!] : []));
    const src = mounts.find((m) => m.endsWith(':/src:ro'))?.split(':')[0];
    const dst = mounts.find((m) => m.endsWith(':/dst'))?.split(':')[0];
    this.helpers.push({ name: args[args.indexOf('--name') + 1]!, labels, src, dst, script, image });
    const kind: Kind = script.includes('# carry-check')
      ? 'check'
      : script.includes('install -m')
        ? 'copyin'
        : script.includes('haive-tmp')
          ? 'carry'
          : script.includes('md5sum')
            ? 'fp'
            : 'chown';
    if (kind in this.exits) return res(this.exits[kind]!);
    const rel = /\/(?:src|dst)\/([\w.-]+)/.exec(script)?.[1] ?? '';
    const from = src ? this.vols.get(src) : undefined;
    const to = dst ? this.vols.get(dst) : undefined;
    if (kind === 'chown') {
      if (to) to.chowned = true;
      return res(0);
    }
    if (kind === 'fp') {
      const f = from?.files.get(rel);
      return res(0, f ? md5(f.data) : 'absent');
    }
    const f = from?.files.get(rel);
    if (kind === 'copyin') {
      if (!f) return res(4);
      if (f.data === '' && script.includes('[ -s')) return res(EXIT.emptyHome);
      to!.chowned = true;
      to!.files.set(rel, { data: f.data, mtime: (this.clock += 1) });
      if (this.printFault === 'silent') return res(0);
      return { ...res(0, f.data), outputLimited: this.printFault === 'limited' };
    }
    if (!f) return res(EXIT.homeAbsent);
    if (f.data === '' && script.includes('[ -s')) return res(EXIT.emptyHome);
    if (kind === 'check') return res(0);
    const cur = to!.files.get(rel);
    const expectedFp = /\[ "\$now" = '([^']+)' \]/.exec(script)?.[1];
    if (expectedFp !== undefined && expectedFp !== (cur ? md5(cur.data) : 'absent'))
      return res(EXIT.sourceChanged);
    if (cur && (cur.mtime > f.mtime || cur.data === f.data)) return res(3);
    to!.files.set(rel, { data: f.data, mtime: (this.clock += 1) });
    return res(0);
  }
}

type Entry = Record<string, unknown>;
interface World {
  dir: string;
  fake: FakeDocker;
  broker: CredentialBroker;
  reg: { version: 1; entries: Record<string, Entry> };
  identity: { owner: string; experiment: string; observation: string };
}
const dirs: string[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(dirs.splice(0).map((d) => rm(d, { recursive: true, force: true })));
});

async function world(wrap?: (p: DockerPort, dir: string) => DockerPort): Promise<World> {
  const dir = await mkdtemp(join(tmpdir(), 'broker-'));
  dirs.push(dir);
  const fake = new FakeDocker();
  const identity = { owner: 's3d2-test', experiment: randomUUID(), observation: randomUUID() };
  const broker = new CredentialBroker({
    registryDir: dir,
    docker: wrap ? wrap(fake.port, dir) : fake.port,
    liveInstallId: LIVE,
    helperImageId: HELPER,
    identity,
  });
  const w: World = { dir, fake, broker, reg: { version: 1, entries: {} }, identity };
  await flushReg(w);
  return w;
}
const flushReg = (w: World) =>
  writeFile(join(w.dir, 'registry.json'), JSON.stringify(w.reg), { mode: 0o600 });

interface RefSpec {
  cli: string;
  authMode: string;
  secrets?: Record<string, string>;
  envNames?: string[];
  source?: string;
}
async function addRef(w: World, s: RefSpec): Promise<{ ref: string; req: AcquireRequest }> {
  const ref = `cred_${hex(6)}`;
  const routingHash = hex(32);
  w.reg.entries[ref] = {
    cli: s.cli,
    authMode: s.authMode,
    label: `acct-${hex(3)}`,
    routingHash,
    envNames: s.envNames ?? Object.keys(s.secrets ?? {}),
    ...(s.source ? { source: { volume: s.source, generation: 0 } } : {}),
    state: 'ready',
  };
  await flushReg(w);
  if (s.secrets) {
    await mkdir(join(w.dir, 'secrets'), { mode: 0o700, recursive: true });
    await writeFile(join(w.dir, 'secrets', `${ref}.json`), JSON.stringify(s.secrets), {
      mode: 0o600,
    });
  }
  return {
    ref,
    req: {
      credentialRef: ref,
      observationId: randomUUID(),
      cli: s.cli,
      authMode: s.authMode,
      routingHash,
    } as AcquireRequest,
  };
}
const codexRef = async (w: World, v: string, extra: Record<string, string> = {}) => {
  const source = `src_${hex(4)}`;
  w.fake.seed(source, { 'auth.json': v, ...extra });
  return { ...(await addRef(w, { cli: 'codex', authMode: 'subscription', source })), source };
};
const lockFiles = async (w: World): Promise<string[]> =>
  readdir(join(w.dir, 'locks')).catch(() => []);
const readLock = async (w: World, ref: string) =>
  JSON.parse(await readFile(join(w.dir, 'locks', `${ref}.lock`), 'utf8')) as Record<
    string,
    unknown
  >;
const entryOf = async (w: World, ref: string) =>
  (JSON.parse(await readFile(join(w.dir, 'registry.json'), 'utf8')) as World['reg']).entries[ref]!;
async function codeOf(p: Promise<unknown>): Promise<string> {
  try {
    await p;
  } catch (e) {
    expect(e).toBeInstanceOf(BrokerRefusal);
    return (e as BrokerRefusal).code;
  }
  throw new Error('expected a refusal');
}
const gone = (fake: FakeDocker) => fake.conts.splice(0);

const forms = (s: string): string[] => [
  s,
  Buffer.from(s).toString('hex'),
  Buffer.from(s).toString('base64'),
  Buffer.from(s).toString('base64url'),
];
async function filesText(dir: string): Promise<string> {
  const out: string[] = [];
  const walk = async (d: string): Promise<void> => {
    for (const e of await readdir(d, { withFileTypes: true })) {
      if (e.isDirectory()) {
        if (e.name !== 'secrets') await walk(join(d, e.name));
      } else out.push(await readFile(join(d, e.name), 'utf8'));
    }
  };
  await walk(dir);
  return out.join('\n');
}

async function touchOwnerState(): Promise<void> {
  try {
    const shared = await import('@haive/shared');
    void (shared.secretsService as unknown as Record<string, unknown>).rows;
  } catch {
    /* the trap recorded it */
  }
}

type Leak = 'argv' | 'env' | 'log' | 'file' | 'db';
/** Runs acquire, finish and a blocked finish; returns the places the secret turned up and every core-db touch. */
async function scenario(
  kind: 'env' | 'file',
  leak?: Leak,
): Promise<{ findings: string[]; touches: string[] }> {
  const secret = hex(16);
  owner.touched.length = 0;
  const logged: string[] = [];
  for (const level of ['trace', 'debug', 'info', 'warn', 'error', 'fatal'] as const) {
    vi.spyOn(logger, level).mockImplementation(
      ((...a: unknown[]) => void logged.push(JSON.stringify(a))) as never,
    );
  }
  const w = await world((port, dir) => async (args, opts) => {
    if (leak === 'db') await touchOwnerState();
    if (leak === 'log') logger.info({ s: secret }, 'leak');
    if (leak === 'file') await writeFile(join(dir, 'leak.txt'), secret);
    if (leak === 'env') opts = { ...opts, env: { ...opts?.env, LEAK: secret } };
    if (leak === 'argv') args = [args[0]!, args[1]!, '--label', `x=${secret}`, ...args.slice(2)];
    return port(args, opts);
  });
  const mk = async () => {
    if (kind === 'file') {
      const source = `src_${hex(4)}`;
      w.fake.seed(source, { 'auth.json': secret });
      return addRef(w, { cli: 'codex', authMode: 'subscription', source });
    }
    return addRef(w, {
      cli: 'claude-code',
      authMode: 'subscription',
      secrets: { [N.claude]: secret },
    });
  };
  const a = await mk();
  const lease = await w.broker.acquire(a.req);
  const delivered = lease.delivery();
  if (kind === 'env') expect(delivered.env[N.claude]).toBe(secret);
  const anyLease = lease as unknown as Record<string, unknown>;
  const leaseText = [
    JSON.stringify(lease),
    inspect(lease, { depth: 9, showHidden: true }),
    String(lease),
    JSON.stringify(
      Object.fromEntries(Reflect.ownKeys(lease).map((k) => [String(k), anyLease[k as string]])),
    ),
  ].join('\n');
  const out1 = await w.broker.finish(lease);
  const b = await mk();
  const second = await w.broker.acquire(b.req);
  w.fake.conts.push({
    id: hex(32),
    name: 'survivor',
    labels: {},
    volumes: [second.ownedVolumes[0]!],
  });
  const out2 = await w.broker.finish(second);
  expect(out2.ok).toBe(false);
  const third = await mk();
  const held = await w.broker.acquire(third.req);
  expect(held.credentialRef).toBe(third.ref);
  expect((await w.broker.recover(third.ref)).ok).toBe(true);
  const hay: Record<string, string> = {
    docker: JSON.stringify(
      w.fake.calls.map((c) => ({
        args: c.args,
        keys: Object.keys(c.env ?? {}),
        values: Object.values(c.env ?? {}),
      })),
    ),
    logs: logged.join('\n'),
    files: await filesText(w.dir),
    lease: leaseText,
    outcome: JSON.stringify([out1, out2]),
  };
  const findings = Object.entries(hay)
    .filter(([, text]) => forms(secret).some((f) => text.includes(f)))
    .map(([k]) => k);
  return { findings, touches: [...owner.touched] };
}

const FORBIDDEN_SPEC =
  /@haive\/database|provider-secrets|task-auth-volume|cli-auth-lock|resolvers|auth-volume|cli-auth-state|credential-files|child_process|node:fs|^fs$/;
const BARREL_ALLOWED = new Set(['getCliProviderMetadata', 'logger', 'CliProviderName']);

function importViolations(name: string, text: string): { specs: number; bad: string[] } {
  const sf = ts.createSourceFile(name, text, ts.ScriptTarget.Latest, true);
  const bad: string[] = [];
  let specs = 0;
  const visit = (n: ts.Node): void => {
    if ((ts.isImportDeclaration(n) || ts.isExportDeclaration(n)) && n.moduleSpecifier) {
      const spec = (n.moduleSpecifier as ts.StringLiteral).text;
      specs += 1;
      if (FORBIDDEN_SPEC.test(spec)) bad.push(spec);
      if (spec === '@haive/shared') {
        if (ts.isImportDeclaration(n)) {
          const c = n.importClause;
          if (!c) bad.push('@haive/shared:side-effect');
          if (c?.name) bad.push('@haive/shared:default');
          if (c?.namedBindings && ts.isNamespaceImport(c.namedBindings))
            bad.push('@haive/shared:*');
          if (c?.namedBindings && ts.isNamedImports(c.namedBindings))
            for (const el of c.namedBindings.elements) {
              const imported = (el.propertyName ?? el.name).text;
              if (!BARREL_ALLOWED.has(imported)) bad.push(`@haive/shared:${imported}`);
            }
        } else if (!n.exportClause) bad.push('@haive/shared:*');
        else if (ts.isNamedExports(n.exportClause))
          for (const el of n.exportClause.elements)
            bad.push(`@haive/shared:${(el.propertyName ?? el.name).text}`);
      }
    }
    if (
      ts.isCallExpression(n) &&
      (n.expression.kind === ts.SyntaxKind.ImportKeyword ||
        (ts.isIdentifier(n.expression) && n.expression.text === 'require'))
    )
      bad.push('dynamic');
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return { specs, bad };
}

describe('T1 no owner-provider access', () => {
  it('imports no live-db, provider, secrets, lock or child-process module and only allowed barrel names', () => {
    for (const f of ['credential-broker.ts', 'credential-broker-volume.ts']) {
      const text = ts.sys.readFile(join(import.meta.dirname, '..', 'src', 'benchmark', f))!;
      const r = importViolations(f, text);
      expect(r.specs).toBeGreaterThan(0);
      expect(r.bad).toEqual([]);
    }
  });

  it.each([
    ["import { secretsService } from '@haive/shared';", ['@haive/shared:secretsService']],
    [
      "import { logger as l, configService as c } from '@haive/shared';",
      ['@haive/shared:configService'],
    ],
    ["import * as shared from '@haive/shared';", ['@haive/shared:*']],
    ["import shared from '@haive/shared';", ['@haive/shared:default']],
    ["export { userSecretsService } from '@haive/shared';", ['@haive/shared:userSecretsService']],
    ["export * from '@haive/shared';", ['@haive/shared:*']],
    ["import { createDatabase } from '@haive/database';", ['@haive/database']],
    ["import { logger } from '@haive/shared';", []],
  ])('control: the import scan flags %s', (text, expected) => {
    expect(importViolations('sample.ts', text).bad).toEqual(expected);
  });

  it.each(['env', 'file'] as const)(
    'a full %s-path acquire, finish and recover touches no owner state',
    async (kind) => {
      const r = await scenario(kind);
      expect(r.touches).toEqual([]);
    },
  );

  it('control: a touch of the trapped owner state is recorded and fails the run check', async () => {
    const r = await scenario('env', 'db');
    expect(r.touches.length).toBeGreaterThan(0);
    expect(r.touches[0]).toBe('secretsService.rows');
  });

  it('control: the database module is trapped too', async () => {
    owner.touched.length = 0;
    const db = (await import('@haive/database')) as unknown as Record<string, unknown>;
    expect(() => db.createDatabase).toThrow('touched');
    expect(owner.touched).toEqual(['@haive/database.createDatabase']);
    owner.touched.length = 0;
  });
});

describe('T2 secret hygiene', () => {
  it.each(['env', 'file'] as const)(
    '%s path: the secret appears nowhere it should not',
    async (kind) => {
      const r = await scenario(kind);
      expect(r.findings).toEqual([]);
    },
  );

  it.each([
    ['argv', 'docker'],
    ['env', 'docker'],
    ['log', 'logs'],
    ['file', 'files'],
  ] as const)('control: a deliberate %s leak is found', async (leak, where) => {
    const r = await scenario('env', leak);
    expect(r.findings).toContain(where);
  });

  it('delivery names every key private and no argv carries NAME=value', async () => {
    const w = await world();
    const { req } = await addRef(w, {
      cli: 'ollama',
      authMode: 'api_key',
      secrets: { [N.authTok]: hex(16) },
    });
    const lease = await w.broker.acquire(req);
    const d = lease.delivery();
    expect(Object.keys(d.env).sort()).toEqual([N.apiKey, N.authTok].sort());
    expect([...d.privateEnvNames].sort()).toEqual(Object.keys(d.env).sort());
    expect(Object.getPrototypeOf(d.env)).toBeNull();
    expect(lease.delivery().env).not.toBe(d.env);
    for (const c of w.fake.calls)
      for (const a of c.args)
        for (const k of Object.keys(d.env)) expect(a.includes(`${k}=`)).toBe(false);
    expect(JSON.parse(JSON.stringify(lease))).toEqual({
      credentialRef: req.credentialRef,
      observationId: req.observationId,
      leaseId: lease.leaseId,
      label: lease.label,
      generation: 0,
      envNames: [N.apiKey, N.authTok].sort(),
    });
  });
});

describe('the seal values of a file-based login', () => {
  const FILES = { codex: 'auth.json', antigravity: 'antigravity-oauth-token' } as const;
  type FileCli = keyof typeof FILES;
  const acquireFile = async (w: World, cli: FileCli, data: string) => {
    const source = `src_${hex(4)}`;
    w.fake.seed(source, { [FILES[cli]]: data });
    const added = await addRef(w, { cli, authMode: 'subscription', source });
    return { ...added, source, lease: () => w.broker.acquire(added.req) };
  };

  it.each(['codex', 'antigravity'] as const)(
    '%s: every long string leaf is sealed at any depth, short ones are not',
    async (cli) => {
      const long = [hex(16), hex(24), hex(8)];
      const short = hex(7);
      const nested = part('access', 'token');
      const doc = JSON.stringify({
        [hex(4)]: long[0],
        kind: short,
        n: 12345678901234567,
        tokens: { [nested]: long[1], list: [{ x: long[2] }, short, long[0]] },
      });
      const w = await world();
      const lease = await (await acquireFile(w, cli, doc)).lease();
      expect([...lease.sealValues()].sort()).toEqual([...long].sort());
      lease.sealValues().pop();
      expect(lease.sealValues()).toHaveLength(long.length);
      expect(lease.delivery().env).toEqual({});
      for (const value of long) {
        expect(JSON.stringify(lease)).not.toContain(value);
        expect(inspect(lease, { depth: 9, showHidden: true })).not.toContain(value);
        expect(await filesText(w.dir)).not.toContain(value);
      }
    },
  );

  it('content that is not a JSON document is sealed whole, trimmed', async () => {
    const w = await world();
    const token = `${hex(12)} ${hex(12)}`;
    const lease = await (await acquireFile(w, 'antigravity', `  ${token}\n`)).lease();
    expect(lease.sealValues()).toEqual([token]);
    const digits = `${Number.MAX_SAFE_INTEGER}`;
    const other = await (await acquireFile(w, 'codex', `${digits}\n`)).lease();
    expect(other.sealValues()).toEqual([digits]);
  });

  it('an env-based lease has no file seal', async () => {
    const w = await world();
    const added = await addRef(w, {
      cli: 'claude-code',
      authMode: 'subscription',
      secrets: { [N.claude]: hex(16) },
    });
    expect((await w.broker.acquire(added.req)).sealValues()).toEqual([]);
  });

  const refused: [string, () => string, ((f: FakeDocker) => void) | undefined, string][] = [
    ['a read that fails', () => hex(16), (f) => void (f.exits.copyin = 1), 'helper_failed'],
    [
      'a read that prints nothing',
      () => hex(16),
      (f) => void (f.printFault = 'silent'),
      'seal_unavailable',
    ],
    [
      'a read cut off by the port',
      () => hex(16),
      (f) => void (f.printFault = 'limited'),
      'helper_failed',
    ],
    [
      'a file with nothing long enough',
      () => JSON.stringify({ a: hex(4) }),
      undefined,
      'seal_unavailable',
    ],
    ['text too short to seal', () => hex(7), undefined, 'seal_unavailable'],
  ];
  it.each(refused)(
    '%s refuses the acquire and leaves nothing behind',
    async (_n, data, fault, code) => {
      const w = await world();
      const held = await acquireFile(w, 'codex', data());
      fault?.(w.fake);
      expect(await codeOf(held.lease())).toBe(code);
      expect(await lockFiles(w)).toEqual([]);
      expect(w.fake.owned([held.source])).toEqual([]);
    },
  );

  it('a controller that dumps docker output to disk refuses before any docker call', async () => {
    vi.stubEnv('DEBUG_CLI_STREAM_DIR', join(tmpdir(), hex(4)));
    const w = await world();
    const held = await acquireFile(w, 'codex', hex(16));
    expect(await codeOf(held.lease())).toBe('seal_unavailable');
    expect(w.fake.calls).toEqual([]);
    vi.unstubAllEnvs();
  });

  it('the helper keeps its output out of the daemon log', async () => {
    const w = await world();
    await (await acquireFile(w, 'codex', hex(16))).lease();
    const run = w.fake.calls.find((c) => c.args[0] === 'run')!.args;
    expect(run[run.indexOf('--log-driver') + 1]).toBe('none');
  });
});

describe('T3 refusals reach no docker, lock or volume', () => {
  it('every mismatch refuses by its own code', async () => {
    const w = await world();
    const a = await codeXRef(w);
    const base = a.req;
    const cases: [string, AcquireRequest, string][] = [
      ['uuid ref', { ...base, credentialRef: randomUUID() }, 'ref_malformed'],
      ['path ref', { ...base, credentialRef: `/${hex(4)}/auth` }, 'ref_malformed'],
      ['traversal ref', { ...base, credentialRef: '../cred_aaaaaaaa' }, 'ref_malformed'],
      ['unknown ref', { ...base, credentialRef: `cred_${hex(6)}` }, 'ref_unknown'],
      ['observation', { ...base, observationId: hex(4) }, 'observation_mismatch'],
      ['cli', { ...base, cli: 'antigravity' }, 'cli_mismatch'],
      ['auth mode', { ...base, authMode: 'api_key' }, 'auth_mode_mismatch'],
      [
        'routing shape',
        { ...base, routingHash: base.routingHash.toUpperCase() },
        'routing_malformed',
      ],
      ['routing short', { ...base, routingHash: hex(8) }, 'routing_malformed'],
      ['routing value', { ...base, routingHash: hex(32) }, 'routing_mismatch'],
    ];
    for (const [name, req, code] of cases)
      expect([name, await codeOf(w.broker.acquire(req))]).toEqual([name, code]);
    w.reg.entries[base.credentialRef]!.state = 'blocked';
    await flushReg(w);
    expect(await codeOf(w.broker.acquire(base))).toBe('blocked');
    expect(w.fake.calls).toEqual([]);
    expect(await lockFiles(w)).toEqual([]);
    expect(w.fake.owned([a.source])).toEqual([]);
  });

  it('a registry with an unknown key refuses as invalid', async () => {
    const w = await world();
    const a = await codeXRef(w);
    (w.reg.entries[a.req.credentialRef] as Entry).extra = 1;
    await flushReg(w);
    expect(await codeOf(w.broker.acquire(a.req))).toBe('registry_invalid');
    expect(w.fake.calls).toEqual([]);
  });
});
async function codeXRef(w: World) {
  return codexRef(w, hex(8));
}

describe('T4 a refreshed credential survives a killed child', () => {
  it('copies credential-only bytes, carries the refresh back and removes the home', async () => {
    const w = await world();
    const v1 = hex(8);
    const { ref, req, source } = await codexRef(w, v1, {
      'config.toml': hex(4),
      'history.jsonl': hex(4),
      'sessions/x': hex(4),
    });
    const lease = await w.broker.acquire(req);
    const [home] = lease.ownedVolumes;
    expect(lease.ownedVolumes).toHaveLength(1);
    expect([...w.fake.vols.get(home!)!.files.keys()]).toEqual(['auth.json']);
    expect(w.fake.data(home!, 'auth.json')).toBe(v1);
    expect(w.fake.vols.get(home!)!.chowned).toBe(true);
    expect(lease.mounts).toEqual([
      { source: home, target: '/home/node/.codex', readOnly: false, kind: 'auth' },
    ]);
    expect(lease.labels).toEqual({ [LEASE_LABEL]: lease.leaseId });
    const mounted = w.fake.helpers.flatMap((h) => [h.src, h.dst]).filter(Boolean);
    for (const m of mounted) expect([source, home]).toContain(m);
    for (const c of w.fake.calls)
      for (const a of c.args)
        expect(a.startsWith('haive_') || a.startsWith(`${LIVE}_`)).toBe(false);
    const v2 = hex(8);
    w.fake.write(home!, 'auth.json', v2);
    w.fake.conts.push({
      id: hex(32),
      name: 'killed-cli',
      labels: { [LEASE_LABEL]: lease.leaseId },
      volumes: [home!],
    });
    const early = await w.broker.finish(lease);
    expect(early).toMatchObject({ ok: false, reason: 'writer_alive' });
    expect(w.fake.data(source, 'auth.json')).toBe(v1);
    gone(w.fake);
    const out = await w.broker.recover(ref);
    expect(out).toEqual({ ok: true, carried: true, generation: 1 });
    expect(w.fake.data(source, 'auth.json')).toBe(v2);
    expect(w.fake.vols.has(home!)).toBe(false);
    expect(await lockFiles(w)).toEqual([]);
    expect(await entryOf(w, ref)).toMatchObject({
      source: { volume: source, generation: 1 },
      state: 'ready',
    });
    const next = await w.broker.acquire({ ...req, observationId: randomUUID() });
    expect(w.fake.data(next.ownedVolumes[0]!, 'auth.json')).toBe(v2);
    expect([...w.fake.vols.get(next.ownedVolumes[0]!)!.files.keys()]).toEqual(['auth.json']);
  });

  it('an unchanged credential carries nothing and keeps the generation', async () => {
    const w = await world();
    const { req } = await codexRef(w, hex(8));
    const lease = await w.broker.acquire(req);
    expect(await w.broker.finish(lease)).toEqual({ ok: true, carried: false, generation: 0 });
  });

  it('antigravity copies only its token file; the three env CLIs get empty homes', async () => {
    const w = await world();
    const source = `src_${hex(4)}`;
    w.fake.seed(source, { 'antigravity-oauth-token': hex(8), other: hex(4) });
    const agy = await w.broker.acquire(
      (await addRef(w, { cli: 'antigravity', authMode: 'subscription', source })).req,
    );
    expect([...w.fake.vols.get(agy.ownedVolumes[0]!)!.files.keys()]).toEqual([
      'antigravity-oauth-token',
    ]);
    expect(agy.mounts[0]!.target).toBe('/home/node/.gemini/antigravity-cli');
    const gem = await w.broker.acquire(
      (await addRef(w, { cli: 'gemini', authMode: 'api_key', secrets: { [N.gemini]: hex(16) } }))
        .req,
    );
    expect(gem.mounts.map((m) => m.target)).toEqual([
      '/home/node/.config/gemini',
      '/home/node/.gemini',
    ]);
    expect(
      gem.ownedVolumes.every(
        (v) => w.fake.vols.get(v)!.files.size === 0 && w.fake.vols.get(v)!.chowned,
      ),
    ).toBe(true);
    const cl = await w.broker.acquire(
      (
        await addRef(w, {
          cli: 'claude-code',
          authMode: 'subscription',
          secrets: { [N.claude]: hex(16) },
        })
      ).req,
    );
    expect(cl.mounts.map((m) => m.target)).toEqual([
      '/home/node/.config/claude',
      '/home/node/.claude',
    ]);
  });

  it('the helper runs by exact name, no network, no pull, immutable image, labelled and journalled', async () => {
    const w = await world();
    const { ref, req } = await codexRef(w, hex(8));
    const lease = await w.broker.acquire(req);
    const h = w.fake.helpers[0]!;
    const run = w.fake.calls.find((c) => c.args[0] === 'run')!.args;
    expect(run.slice(0, 9)).toEqual([
      'run',
      '--rm',
      '--pull',
      'never',
      '--network',
      'none',
      '--user',
      '0',
      '--name',
    ]);
    expect(h.image).toBe(HELPER);
    expect(h.labels).toMatchObject({
      [LEASE_LABEL]: lease.leaseId,
      [BENCHMARK_LABEL.owner]: 's3d2-test',
      [INSTALL_LABEL]: benchmarkInstallId(w.identity.observation),
    });
    expect(h.name.startsWith(benchmarkInstallId(w.identity.observation))).toBe(true);
    const journal = JSON.parse(
      await readFile(join(w.dir, 'locks', `${ref}.journal.json`), 'utf8'),
    ) as { kind: string; name: string }[];
    expect(journal.some((e) => e.kind === 'container' && e.name === h.name)).toBe(true);
    for (const v of lease.ownedVolumes)
      expect(journal.some((e) => e.kind === 'volume' && e.name === v)).toBe(true);
  });
});

describe('T5 independent scopes', () => {
  it('one account rotating never touches the other; the same ref serializes', async () => {
    const w = await world();
    const a = await codexRef(w, hex(8));
    const b = await codexRef(w, hex(8));
    const bBefore = w.fake.data(b.source, 'auth.json');
    const la = await w.broker.acquire(a.req);
    const lb = await w.broker.acquire(b.req);
    expect(await codeOf(w.broker.acquire({ ...a.req, observationId: randomUUID() }))).toBe(
      'lock_held',
    );
    w.fake.write(la.ownedVolumes[0]!, 'auth.json', hex(8));
    expect(await w.broker.finish(la)).toMatchObject({ ok: true, carried: true, generation: 1 });
    expect(await w.broker.finish(lb)).toEqual({ ok: true, carried: false, generation: 0 });
    expect(w.fake.data(b.source, 'auth.json')).toBe(bBefore);
    expect(await entryOf(w, b.ref)).toMatchObject({ source: { generation: 0 } });
    const again = await w.broker.acquire({ ...a.req, observationId: randomUUID() });
    expect(again.generation).toBe(1);
  });

  it('finishing with another lease refuses', async () => {
    const w = await world();
    const a = await codexRef(w, hex(8));
    const lease = await w.broker.acquire(a.req);
    await w.broker.finish(lease);
    const second = await w.broker.acquire({ ...a.req, observationId: randomUUID() });
    expect(await codeOf(w.broker.finish(lease))).toBe('lease_mismatch');
    expect((await w.broker.finish(second)).ok).toBe(true);
  });
});

describe('T6 an unproven outcome keeps the token and blocks the ref', () => {
  type Setup = {
    name: string;
    reason: string;
    apply: (w: World, ctx: { ref: string; home: string }) => Promise<void>;
    fix: (w: World, ctx: { ref: string }) => Promise<void>;
  };
  const setups: Setup[] = [
    {
      name: 'carry helper fails',
      reason: 'carry_unverified',
      apply: async (w) => void (w.fake.exits.carry = 1),
      fix: async (w) => void delete w.fake.exits.carry,
    },
    {
      name: 'carry helper times out',
      reason: 'carry_unverified',
      apply: async (w) => void (w.fake.exits.carry = null),
      fix: async (w) => void delete w.fake.exits.carry,
    },
    {
      name: 'fingerprint fails',
      reason: 'carry_unverified',
      apply: async (w) => void (w.fake.exits.fp = 1),
      fix: async (w) => void delete w.fake.exits.fp,
    },
    {
      name: 'a container survives',
      reason: 'writer_alive',
      apply: async (w, c) =>
        void w.fake.conts.push({ id: hex(32), name: 'live', labels: {}, volumes: [c.home] }),
      fix: async (w) => void gone(w.fake),
    },
    {
      name: 'the listing fails',
      reason: 'writer_alive',
      apply: async (w) => void (w.fake.psFails = true),
      fix: async (w) => void (w.fake.psFails = false),
    },
    {
      name: 'lineage moved',
      reason: 'carry_unverified',
      apply: async (w, c) => {
        w.reg.entries[c.ref]!.source = {
          ...(w.reg.entries[c.ref]!.source as object),
          generation: 7,
        } as never;
        await flushReg(w);
      },
      fix: async (w, c) => {
        w.reg.entries[c.ref]!.source = {
          ...(w.reg.entries[c.ref]!.source as object),
          generation: 0,
        } as never;
        await flushReg(w);
      },
    },
  ];
  it.each(setups)('$name', async (s) => {
    const w = await world();
    const v1 = hex(8);
    const { ref, req, source } = await codexRef(w, v1);
    const lease = await w.broker.acquire(req);
    const home = lease.ownedVolumes[0]!;
    const v2 = hex(8);
    w.fake.write(home, 'auth.json', v2);
    await s.apply(w, { ref, home });
    const out = await w.broker.finish(lease);
    expect(out).toEqual({ ok: false, reason: s.reason, retained: [home] });
    expect(w.fake.vols.has(home)).toBe(true);
    expect(w.fake.data(source, 'auth.json')).toBe(v1);
    expect((await readLock(w, ref)).state).toBe('blocked');
    expect(await entryOf(w, ref)).toMatchObject({ state: 'blocked' });
    expect(await codeOf(w.broker.acquire({ ...req, observationId: randomUUID() }))).toBe('blocked');
    expect((await w.broker.recover(ref)).ok).toBe(false);
    expect(w.fake.vols.has(home)).toBe(true);
    await s.fix(w, { ref });
    expect(await w.broker.recover(ref)).toEqual({ ok: true, carried: true, generation: 1 });
    expect(w.fake.data(source, 'auth.json')).toBe(v2);
    expect(w.fake.vols.has(home)).toBe(false);
    expect(await lockFiles(w)).toEqual([]);
    expect(await entryOf(w, ref)).toMatchObject({ state: 'ready' });
    expect((await w.broker.acquire({ ...req, observationId: randomUUID() })).generation).toBe(1);
  });

  it('a carry that landed before the registry bump bumps exactly once', async () => {
    const w = await world();
    const v1 = hex(8);
    const { ref, req, source } = await codexRef(w, v1);
    await w.broker.acquire(req);
    const lock = await readLock(w, ref);
    await writeFile(
      join(w.dir, 'locks', `${ref}.lock`),
      JSON.stringify({ ...lock, state: 'carrying', preFp: md5(v1) }),
    );
    w.fake.write(source, 'auth.json', hex(8));
    expect(await w.broker.recover(ref)).toEqual({ ok: true, carried: true, generation: 1 });
    expect(await w.broker.recover(ref)).toEqual({ ok: true, carried: false, generation: 1 });
    expect(await entryOf(w, ref)).toMatchObject({ source: { generation: 1 } });
  });

  it('a lock already marked carried does not bump a registry that already did', async () => {
    const w = await world();
    const { ref, req } = await codexRef(w, hex(8));
    await w.broker.acquire(req);
    const lock = await readLock(w, ref);
    await writeFile(
      join(w.dir, 'locks', `${ref}.lock`),
      JSON.stringify({ ...lock, state: 'carrying', preFp: md5('x'), carried: true }),
    );
    w.reg.entries[ref]!.source = {
      ...(w.reg.entries[ref]!.source as object),
      generation: 1,
    } as never;
    await flushReg(w);
    expect(await w.broker.recover(ref)).toMatchObject({ ok: true, generation: 1 });
    expect(await entryOf(w, ref)).toMatchObject({ source: { generation: 1 } });
  });

  it('recover after controller death on a held lease carries the newer token', async () => {
    const w = await world();
    const { ref, req, source } = await codexRef(w, hex(8));
    const lease = await w.broker.acquire(req);
    const v2 = hex(8);
    w.fake.write(lease.ownedVolumes[0]!, 'auth.json', v2);
    expect(await w.broker.recover(ref)).toEqual({ ok: true, carried: true, generation: 1 });
    expect(w.fake.data(source, 'auth.json')).toBe(v2);
  });

  it('recover leaves a lock held by an observation that is not one of the holders', async () => {
    const w = await world();
    const { ref, req } = await codexRef(w, hex(8));
    const lease = await w.broker.acquire(req);
    const lock = await readLock(w, ref);
    const journal = await readFile(join(w.dir, 'locks', `${ref}.journal.json`), 'utf8');
    const registry = await readFile(join(w.dir, 'registry.json'), 'utf8');
    const before = w.fake.calls.length;
    expect(await codeOf(w.broker.recover(ref, new Set([randomUUID()])))).toBe('lock_held');
    expect(w.fake.calls.length).toBe(before);
    expect(await readLock(w, ref)).toEqual(lock);
    expect(await readFile(join(w.dir, 'locks', `${ref}.journal.json`), 'utf8')).toBe(journal);
    expect(await readFile(join(w.dir, 'registry.json'), 'utf8')).toBe(registry);
    expect(w.fake.vols.has(lease.ownedVolumes[0]!)).toBe(true);
    expect((await w.broker.recover(ref, new Set([req.observationId]))).ok).toBe(true);
    expect(await lockFiles(w)).toEqual([]);
  });

  it('recover with no lock is a no-op', async () => {
    const w = await world();
    const { ref } = await codexRef(w, hex(8));
    expect(await w.broker.recover(ref)).toEqual({ ok: true, carried: false, generation: 0 });
  });

  it('recover with no lock reports a blocked entry and leaves it blocked', async () => {
    const w = await world();
    const { ref, req } = await codexRef(w, hex(8));
    const lease = await w.broker.acquire(req);
    w.fake.conts.push({
      id: hex(32),
      name: 'survivor',
      labels: {},
      volumes: [lease.ownedVolumes[0]!],
    });
    expect(await w.broker.finish(lease)).toMatchObject({ ok: false, reason: 'writer_alive' });
    await rm(join(w.dir, 'locks', `${ref}.lock`));
    expect(await w.broker.recover(ref)).toEqual({
      ok: false,
      reason: 'writer_alive',
      retained: [],
    });
    expect(await entryOf(w, ref)).toMatchObject({ state: 'blocked' });
  });

  it('a clean finish of an env ref leaves the registry file alone', async () => {
    const w = await world();
    const { req } = await addRef(w, {
      cli: 'claude-code',
      authMode: 'subscription',
      secrets: { [N.claude]: hex(16) },
    });
    const registry = join(w.dir, 'registry.json');
    const before = (await lstat(registry)).ino;
    expect((await w.broker.finish(await w.broker.acquire(req))).ok).toBe(true);
    expect((await lstat(registry)).ino).toBe(before);
  });

  it('recover after a failed acquire never mounts a home that is already gone', async () => {
    let removed = false;
    let failed = false;
    const w = await world((port) => async (args, opts) => {
      if (removed && !failed && args[0] === 'volume' && args[1] === 'ls') {
        failed = true;
        return { exitCode: 1, stdout: '', stderr: '', timedOut: false };
      }
      const out = await port(args, opts);
      if (args[0] === 'volume' && args[1] === 'rm') removed = true;
      return out;
    });
    const { ref, req, source } = await codexRef(w, hex(8));
    w.fake.exits.copyin = 1;
    expect(await codeOf(w.broker.acquire(req))).toBe('helper_failed');
    expect(failed).toBe(true);
    expect(await readLock(w, ref)).toMatchObject({ state: 'blocked' });
    const home = w.fake.helpers[0]!.dst!;
    expect(w.fake.vols.has(home)).toBe(false);
    const before = w.fake.helpers.length;
    expect(await w.broker.recover(ref)).toEqual({ ok: true, carried: false, generation: 0 });
    expect(w.fake.helpers.slice(before).filter((h) => h.src === home || h.dst === home)).toEqual(
      [],
    );
    expect(await lockFiles(w)).toEqual([]);
    expect(w.fake.vols.has(source)).toBe(true);
  });

  it('a home listing that fails before the carry blocks the entry and mounts no home', async () => {
    let fail = false;
    const w = await world(
      (port) => async (args, opts) =>
        fail && args[0] === 'volume' && args[1] === 'ls'
          ? { exitCode: 1, stdout: '', stderr: '', timedOut: false }
          : port(args, opts),
    );
    const { ref, req } = await codexRef(w, hex(8));
    const home = (await w.broker.acquire(req)).ownedVolumes[0]!;
    const before = w.fake.helpers.length;
    fail = true;
    expect(await w.broker.recover(ref)).toMatchObject({ ok: false, reason: 'carry_unverified' });
    expect(w.fake.helpers.slice(before).filter((h) => h.src === home || h.dst === home)).toEqual(
      [],
    );
  });

  // An unreadable state file is not an absent one: recover must fail closed and keep both files.
  for (const file of ['lock', 'journal.json']) {
    it.skipIf(process.getuid?.() === 0)(
      `an unreadable ${file} fails recover closed and keeps the lease's files`,
      async () => {
        const w = await world();
        const { ref, req } = await codexRef(w, hex(8));
        const lease = await w.broker.acquire(req);
        const target = join(w.dir, 'locks', `${ref}.${file}`);
        await chmod(target, 0o000);
        try {
          await expect(w.broker.recover(ref)).rejects.toThrow();
        } finally {
          await chmod(target, 0o600);
        }
        expect((await readLock(w, ref)).leaseId).toBe(lease.leaseId);
        await readFile(join(w.dir, 'locks', `${ref}.journal.json`), 'utf8');
        expect((await w.broker.recover(ref)).ok).toBe(true);
      },
    );
  }
});

describe('T6b settle after a transient error and under concurrency', () => {
  it('a listing that fails once after the cleanup rm never makes recover mount the deleted home', async () => {
    let removed = false;
    let failed = false;
    const w = await world((port) => async (args, opts) => {
      if (removed && !failed && args[0] === 'volume' && args[1] === 'ls') {
        failed = true;
        return { exitCode: 1, stdout: '', stderr: '', timedOut: false };
      }
      const out = await port(args, opts);
      if (args[0] === 'volume' && args[1] === 'rm') removed = true;
      return out;
    });
    const { ref, req } = await codexRef(w, hex(8));
    const lease = await w.broker.acquire(req);
    const home = lease.ownedVolumes[0]!;
    expect(await w.broker.finish(lease)).toMatchObject({ ok: false, reason: 'cleanup_unverified' });
    expect(failed).toBe(true);
    const callsBefore = w.fake.calls.length;
    const helpersBefore = w.fake.helpers.length;
    expect(await w.broker.recover(ref)).toEqual({ ok: true, carried: false, generation: 0 });
    expect(
      w.fake.helpers.slice(helpersBefore).filter((h) => h.src === home || h.dst === home),
    ).toEqual([]);
    expect(
      w.fake.calls
        .slice(callsBefore)
        .filter((c) => c.args[0] === 'volume' && c.args[1] === 'create'),
    ).toEqual([]);
    expect(w.fake.vols.has(home)).toBe(false);
    expect(await lockFiles(w)).toEqual([]);
    expect(await entryOf(w, ref)).toMatchObject({ state: 'ready' });
  });

  it.each([
    ['one broker serializes the ref', false],
    ['a second broker on the same registry is stopped by the lease re-check', true],
  ])('a settle that lost the race never deletes a newer lease: %s', async (_name, other) => {
    let labelPs = 0;
    const leaseOf = { id: '' };
    const gate = Promise.withResolvers<void>();
    const writerListing = (args: string[]): boolean =>
      args[0] === 'ps' && args.some((a) => a === `label=${LEASE_LABEL}=${leaseOf.id}`);
    // One broker: park the second settle's writer listing. Two brokers: park every listing of the rival's docker.
    const hold =
      (port: DockerPort): DockerPort =>
      async (args, opts) => {
        if (writerListing(args)) {
          labelPs += 1;
          if (other || labelPs === 2) await gate.promise;
        }
        return port(args, opts);
      };
    const w = await world(other ? undefined : hold);
    const { ref, req } = await codexRef(w, hex(8));
    const lease1 = await w.broker.acquire(req);
    leaseOf.id = lease1.leaseId;
    const first = w.broker.finish(lease1);
    const rival = other
      ? new CredentialBroker({
          registryDir: w.dir,
          docker: hold(w.fake.port),
          liveInstallId: LIVE,
          helperImageId: HELPER,
          identity: w.identity,
        })
      : w.broker;
    const second = rival.recover(ref);
    // Unserialized, the second settle parks on its listing while the first finishes; serialized, it never starts until the first is done.
    await Promise.race([first, second]);
    const lease2 = await w.broker.acquire({ ...req, observationId: randomUUID() });
    gate.resolve();
    const [done1, done2] = await Promise.allSettled([first, second]);
    expect(done1.status).toBe('fulfilled');
    if (other) {
      expect(done2).toMatchObject({ status: 'rejected', reason: { code: 'lease_mismatch' } });
    } else {
      expect(done2.status).toBe('fulfilled');
    }
    expect((await readLock(w, ref)).leaseId).toBe(lease2.leaseId);
    const journal = JSON.parse(
      await readFile(join(w.dir, 'locks', `${ref}.journal.json`), 'utf8'),
    ) as { name: string }[];
    for (const v of lease2.ownedVolumes) expect(journal.some((e) => e.name === v)).toBe(true);
    expect(await codeOf(w.broker.acquire({ ...req, observationId: randomUUID() }))).toBe(
      'lock_held',
    );
  });
});

describe('T7 unwind', () => {
  it.each(['env', 'file'] as const)(
    'a failure at every docker call of a %s acquire leaves nothing behind',
    async (kind) => {
      const prep = async (w: World) => {
        if (kind === 'file') return codexRef(w, hex(8));
        return {
          ...(await addRef(w, {
            cli: 'ollama',
            authMode: 'api_key',
            secrets: { [N.authTok]: hex(16) },
          })),
          source: '',
        };
      };
      const probe = await world();
      const p = await prep(probe);
      const lease = await probe.broker.acquire(p.req);
      const total = probe.fake.calls.length;
      expect(total).toBeGreaterThanOrEqual(2);
      const journal = await readFile(join(probe.dir, 'locks', `${p.ref}.journal.json`), 'utf8');
      for (const v of lease.ownedVolumes) expect(journal).toContain(v);
      for (let i = 0; i < total; i += 1) {
        const w = await world();
        const r = await prep(w);
        w.fake.failAt = i;
        await expect(w.broker.acquire(r.req)).rejects.toThrow();
        expect([i, w.fake.owned(r.source ? [r.source] : [])]).toEqual([i, []]);
        expect([i, await lockFiles(w)]).toEqual([i, []]);
        if (r.source) expect(w.fake.data(r.source, 'auth.json')).toBeDefined();
        expect(await entryOf(w, r.ref)).toMatchObject({ state: 'ready' });
      }
    },
  );

  it('every create is journalled before it runs', async () => {
    const violations: string[] = [];
    let ref = '';
    const w = await world((port, dir) => async (args, opts) => {
      const name =
        args[0] === 'volume' && args[1] === 'create'
          ? args.at(-1)!
          : args[0] === 'run'
            ? args[args.indexOf('--name') + 1]!
            : '';
      if (name && ref) {
        const text = await readFile(join(dir, 'locks', `${ref}.journal.json`), 'utf8').catch(
          () => '',
        );
        if (!text.includes(name)) violations.push(name);
      }
      return port(args, opts);
    });
    const r = await codexRef(w, hex(8));
    ref = r.ref;
    await w.broker.acquire(r.req);
    expect(violations).toEqual([]);
    expect(w.fake.calls.some((c) => c.args[0] === 'run')).toBe(true);
  });

  it('a refused ref leaves its lock out and a failed secret read creates no volume', async () => {
    const w = await world();
    const a = await addRef(w, { cli: 'ollama', authMode: 'api_key', envNames: [N.authTok] });
    expect(await codeOf(w.broker.acquire(a.req))).toBe('secret_missing');
    expect(await lockFiles(w)).toEqual([]);
    expect(w.fake.calls.filter((c) => c.args[0] === 'volume')).toEqual([]);
  });
});

describe('T8 decoys', () => {
  it('an unjournalled twin survives finish; a foreign-labelled home is refused, not removed', async () => {
    const w = await world();
    const install = benchmarkInstallId(w.identity.observation);
    const decoyVol = `${install}_authhome_${hex(16)}`;
    w.fake.vols.set(decoyVol, {
      labels: { [INSTALL_LABEL]: install, [BENCHMARK_LABEL.owner]: 's3d2-test' },
      files: new Map(),
    });
    w.fake.conts.push({
      id: hex(32),
      name: `${install}-credhelper-${hex(4)}`,
      labels: { [INSTALL_LABEL]: install },
      volumes: [],
    });
    const { ref, req } = await codexRef(w, hex(8));
    const lease = await w.broker.acquire(req);
    const home = lease.ownedVolumes[0]!;
    expect((await w.broker.finish(lease)).ok).toBe(true);
    expect(w.fake.vols.has(decoyVol)).toBe(true);
    expect(w.fake.conts).toHaveLength(1);
    const two = await w.broker.acquire({ ...req, observationId: randomUUID() });
    const home2 = two.ownedVolumes[0]!;
    w.fake.vols.get(home2)!.labels[BENCHMARK_LABEL.owner] = 'someone-else';
    const out = await w.broker.finish(two);
    expect(out).toMatchObject({ ok: false, retained: [home2] });
    expect(w.fake.vols.has(home2)).toBe(true);
    expect(home).not.toBe(home2);
    expect(await entryOf(w, ref)).toMatchObject({ state: 'blocked' });
  });
});

describe('T9 env delivery rules', () => {
  const ollama = (w: World, secrets: Record<string, string>, envNames?: string[]) =>
    addRef(w, { cli: 'ollama', authMode: 'api_key', secrets, envNames });

  it('one key populates both names; two equal keys are fine', async () => {
    const w = await world();
    const k = hex(16);
    for (const secrets of [
      { [N.authTok]: k },
      { [N.apiKey]: k },
      { [N.authTok]: k, [N.apiKey]: k },
    ]) {
      const lease = await w.broker.acquire((await ollama(w, secrets)).req);
      expect(lease.delivery().env).toEqual({ [N.authTok]: k, [N.apiKey]: k });
      expect(await w.broker.finish(lease)).toMatchObject({ ok: true });
    }
  });

  it.each([
    ['blank', { [N.authTok]: '  ' }, 'secret_blank'],
    ['no key at all', {}, 'secret_missing'],
    ['the local placeholder', { [N.authTok]: 'ollama' }, 'secret_placeholder'],
    ['two different keys', { [N.authTok]: hex(8), [N.apiKey]: hex(8) }, 'secret_ambiguous'],
  ])('ollama refuses %s', async (_n, secrets, code) => {
    const w = await world();
    const a = await ollama(w, secrets);
    expect(await codeOf(w.broker.acquire(a.req))).toBe(code);
    expect(await lockFiles(w)).toEqual([]);
    expect(w.fake.owned([])).toEqual([]);
  });

  it('a secrets file naming a key the entry does not allow refuses', async () => {
    const w = await world();
    const a = await ollama(w, { [N.authTok]: hex(8), [N.apiKey]: hex(8) }, [N.authTok]);
    expect(await codeOf(w.broker.acquire(a.req))).toBe('secret_name_forbidden');
  });

  it('claude subscription delivers the oauth token alone and never an api key or the usage token', async () => {
    const w = await world();
    const k = hex(16);
    const ok = await addRef(w, {
      cli: 'claude-code',
      authMode: 'subscription',
      secrets: { [N.claude]: k },
    });
    expect((await w.broker.acquire(ok.req)).delivery().env).toEqual({ [N.claude]: k });
    const extra = await addRef(w, {
      cli: 'claude-code',
      authMode: 'subscription',
      secrets: { [N.claude]: k, [N.apiKey]: hex(8) },
      envNames: [N.claude],
    });
    expect(await codeOf(w.broker.acquire(extra.req))).toBe('secret_name_forbidden');
    for (const bad of [N.apiKey, N.usage]) {
      const reg = await addRef(w, {
        cli: 'claude-code',
        authMode: 'subscription',
        secrets: { [bad]: hex(8) },
      });
      expect(await codeOf(w.broker.acquire(reg.req))).toBe('registry_invalid');
    }
  });

  it('a file ref without a source and an env ref with one are invalid', async () => {
    const w = await world();
    const a = await addRef(w, { cli: 'codex', authMode: 'subscription' });
    expect(await codeOf(w.broker.acquire(a.req))).toBe('registry_invalid');
    const b = await addRef(w, {
      cli: 'gemini',
      authMode: 'api_key',
      secrets: { [N.gemini]: hex(8) },
      source: 'x',
    });
    expect(await codeOf(w.broker.acquire(b.req))).toBe('registry_invalid');
  });

  it('a missing source file refuses and unwinds', async () => {
    const w = await world();
    const a = await codexRef(w, hex(8));
    w.fake.exits.copyin = 4;
    expect(await codeOf(w.broker.acquire(a.req))).toBe('secret_missing');
    w.fake.exits.copyin = 5;
    expect(await codeOf(w.broker.acquire(a.req))).toBe('helper_failed');
    expect(await lockFiles(w)).toEqual([]);
    expect(w.fake.owned([a.source])).toEqual([]);
  });
});

describe('T10 the live reapers never select broker resources', () => {
  it('home and source volume names are no orphan auth volumes; helpers are no task containers', async () => {
    const w = await world();
    const { req, source } = await codexRef(w, hex(8));
    const lease = await w.broker.acquire(req);
    const live = {
      tasks: new Set<string>(),
      providers: new Set<string>(),
      users: new Set<string>(),
    };
    const names = [...lease.ownedVolumes, source];
    for (const env of [undefined, LIVE]) {
      if (env) vi.stubEnv('HAIVE_INSTALL_ID', env);
      expect(selectOrphanAuthVolumes(names, live)).toEqual([]);
    }
    vi.unstubAllEnvs();
    const h = w.fake.helpers[0]!;
    expect(h.name.startsWith(containerPrefix(CONTAINER_FAMILY.shell))).toBe(false);
    expect(Object.keys(h.labels)).not.toContain('haive.task.id');
    expect(h.labels[INSTALL_LABEL]).not.toBe(LIVE);
    expect(h.labels[INSTALL_LABEL]).toBe(benchmarkInstallId(w.identity.observation));
  });
});

describe('D3 a home without a credential file', () => {
  async function setup() {
    const w = await world();
    const v1 = hex(8);
    const c = await codexRef(w, v1);
    const lease = await w.broker.acquire(c.req);
    return { w, v1, ...c, lease, home: lease.ownedVolumes[0]! };
  }

  it('the exit codes are all distinct', () => {
    const codes = Object.values(EXIT);
    expect(new Set(codes).size).toBe(codes.length);
    expect(EXIT.homeAbsent).toBeDefined();
  });

  it.each(['finish', 'recover'] as const)(
    'an absent home file carries nothing and %s releases the ref',
    async (how) => {
      const { w, v1, ref, source, lease, home } = await setup();
      w.fake.vols.get(home)!.files.delete('auth.json');
      const out = await (how === 'finish' ? w.broker.finish(lease) : w.broker.recover(ref));
      expect(out).toEqual({ ok: true, carried: false, generation: 0 });
      expect(w.fake.vols.has(home)).toBe(false);
      expect(w.fake.data(source, 'auth.json')).toBe(v1);
      expect(await entryOf(w, ref)).toMatchObject({ state: 'ready', source: { generation: 0 } });
      expect(await lockFiles(w)).toEqual([]);
    },
  );

  it('an empty home file blocks and stays blocked through recover', async () => {
    const { w, v1, ref, source, lease, home } = await setup();
    w.fake.write(home, 'auth.json', '');
    expect(await w.broker.finish(lease)).toEqual({
      ok: false,
      reason: 'carry_unverified',
      retained: [home],
    });
    expect((await w.broker.recover(ref)).ok).toBe(false);
    expect(w.fake.vols.has(home)).toBe(true);
    expect(w.fake.data(source, 'auth.json')).toBe(v1);
    expect(await entryOf(w, ref)).toMatchObject({ state: 'blocked' });
  });

  it.each([
    ['homeAbsent', EXIT.homeAbsent, true],
    ['notNewer', EXIT.notNewer, true],
    ['emptyHome', EXIT.emptyHome, false],
    ['notRegular', EXIT.notRegular, false],
    ['an unknown code', 99, false],
  ])('carry exit %s maps to %s released', async (_n, code, released) => {
    const { w, v1, ref, source, lease, home } = await setup();
    w.fake.exits.carry = code;
    const out = await w.broker.finish(lease);
    if (released) {
      expect(out).toEqual({ ok: true, carried: false, generation: 0 });
      expect(w.fake.vols.has(home)).toBe(false);
    } else {
      expect(out).toEqual({ ok: false, reason: 'carry_unverified', retained: [home] });
      expect(w.fake.vols.has(home)).toBe(true);
      expect(await entryOf(w, ref)).toMatchObject({ state: 'blocked' });
    }
    expect(w.fake.data(source, 'auth.json')).toBe(v1);
  });
});

describe('D3 journal and name validation at settle', () => {
  type JE = { kind: string; name: string; id?: string; role: string; status: string };
  const readJournal = async (w: World, ref: string): Promise<JE[]> =>
    JSON.parse(await readFile(join(w.dir, 'locks', `${ref}.journal.json`), 'utf8')) as JE[];
  const tamper = async (w: World, ref: string, fn: (j: JE[]) => JE[]) =>
    writeFile(
      join(w.dir, 'locks', `${ref}.journal.json`),
      JSON.stringify(fn(await readJournal(w, ref))),
    );
  const isHome = (e: JE) => e.role === 'authhome';
  const isHelper = (e: JE) => e.role === 'credhelper';

  const cases: [string, (j: JE[], install: string) => JE[]][] = [
    ['a root path name', (j) => j.map((e) => (isHome(e) ? { ...e, name: '/' } : e))],
    ['a parent path name', (j) => j.map((e) => (isHome(e) ? { ...e, name: '..' } : e))],
    ['an option-looking name', (j) => j.map((e) => (isHome(e) ? { ...e, name: '-v' } : e))],
    [
      'a path under the install prefix',
      (j, i) => j.map((e) => (isHome(e) ? { ...e, name: `${i}_authhome_/../x` } : e)),
    ],
    [
      'a foreign install prefix',
      (j) => j.map((e) => (isHome(e) ? { ...e, name: `other_authhome_${hex(16)}` } : e)),
    ],
    [
      'a short suffix',
      (j, i) => j.map((e) => (isHome(e) ? { ...e, name: `${i}_authhome_${hex(4)}` } : e)),
    ],
    [
      'a volume with the helper role',
      (j) => j.map((e) => (isHome(e) ? { ...e, role: 'credhelper' } : e)),
    ],
    [
      'a container with the home role',
      (j) => j.map((e) => (isHelper(e) ? { ...e, role: 'authhome' } : e)),
    ],
    [
      'a non-hex helper name',
      (j, i) => j.map((e) => (isHelper(e) ? { ...e, name: `${i}-credhelper-zz` } : e)),
    ],
    [
      'a network entry',
      (j, i) => [
        ...j,
        { kind: 'network', name: `${i}-authhome-${hex(16)}`, role: 'authhome', status: 'created' },
      ],
    ],
    ['a duplicate name', (j) => [...j, { ...j[0]! }]],
    ['an unknown status', (j) => j.map((e) => ({ ...e, status: 'weird' }))],
  ];

  it.each(cases)('%s is refused with no docker call', async (_n, fn) => {
    const w = await world();
    const { ref, req } = await codexRef(w, hex(8));
    const lease = await w.broker.acquire(req);
    const install = benchmarkInstallId(w.identity.observation);
    await tamper(w, ref, (j) => fn(j, install));
    const before = w.fake.calls.length;
    expect(await codeOf(w.broker.finish(lease))).toBe('registry_invalid');
    expect(await codeOf(w.broker.recover(ref))).toBe('registry_invalid');
    expect(w.fake.calls.length).toBe(before);
  });

  it('a foreign-named volume with the broker labels is never removed', async () => {
    const w = await world();
    const { ref, req } = await codexRef(w, hex(8));
    const lease = await w.broker.acquire(req);
    const foreign = `foreign_${hex(8)}`;
    w.fake.vols.set(foreign, {
      labels: ownershipLabels(resolveIdentity(w.identity, LIVE), 'authhome'),
      files: new Map(),
    });
    await tamper(w, ref, (j) => [
      ...j,
      { kind: 'volume', name: foreign, role: 'authhome', status: 'created' },
    ]);
    const before = w.fake.calls.length;
    expect(await codeOf(w.broker.finish(lease))).toBe('registry_invalid');
    expect(w.fake.calls.length).toBe(before);
    expect(w.fake.vols.has(foreign)).toBe(true);
    expect(w.fake.vols.has(lease.ownedVolumes[0]!)).toBe(true);
  });

  it('the on-disk journal after a crash mid-settle still holds the acquire entries and every settle helper', async () => {
    const names: string[] = [];
    const w = await world((port) => async (args, opts) => {
      if (args[0] === 'run') {
        names.push(args[args.indexOf('--name') + 1]!);
        if (args.at(-1)!.includes('haive-tmp')) throw new Error('crash at the carry helper');
      }
      return port(args, opts);
    });
    const { ref, req } = await codexRef(w, hex(8));
    const lease = await w.broker.acquire(req);
    const first = await readJournal(w, ref);
    w.fake.write(lease.ownedVolumes[0]!, 'auth.json', hex(8));
    expect((await w.broker.finish(lease)).ok).toBe(false);
    expect(names).toHaveLength(3);
    const after = await readJournal(w, ref);
    const onDisk = after.map((e) => e.name);
    for (const e of first) expect(onDisk).toContain(e.name);
    for (const n of names) expect(onDisk).toContain(n);
  });

  it.each(['/', '../x', '-v', '.hidden', 'a/b', 'haive_cli_auth_x', `${LIVE}_cli_auth_x`])(
    'a registry source volume named %s is refused before any docker call',
    async (volume) => {
      const w = await world();
      const a = await addRef(w, { cli: 'codex', authMode: 'subscription', source: volume });
      expect(await codeOf(w.broker.acquire(a.req))).toBe('registry_invalid');
      expect(w.fake.calls).toEqual([]);
    },
  );

  it('recover of a lock written before the live-volume refusal never mounts that live login', async () => {
    const w = await world();
    const { ref, req } = await codexRef(w, hex(8));
    await w.broker.acquire(req);
    // State left by an older install: the registry and the lock both name a live login volume.
    const live = `haive_cli_auth_${hex(4)}`;
    w.fake.seed(live, { 'auth.json': hex(8) });
    w.reg.entries[ref]!.source = { volume: live, generation: 0 };
    await flushReg(w);
    const lock = await readLock(w, ref);
    await writeFile(
      join(w.dir, 'locks', `${ref}.lock`),
      JSON.stringify({ ...lock, source: { ...(lock.source as object), volume: live } }),
      { mode: 0o600 },
    );
    const before = w.fake.calls.length;
    expect(await w.broker.recover(ref)).toMatchObject({ ok: false, reason: 'carry_unverified' });
    expect(JSON.stringify(w.fake.calls.slice(before))).not.toContain(live);
  });

  it.each(['/', '/etc', '..', '../x', '-v', '.hidden', 'a/b', ''])(
    'runHelper refuses the mount name %j before docker',
    async (bad) => {
      const w = await world();
      const h = {
        docker: w.fake.port,
        journal: new ResourceJournal(resolveIdentity(w.identity, LIVE)),
        imageId: HELPER,
        leaseId: randomUUID(),
      };
      for (const mounts of [{ src: bad }, { dst: bad }]) {
        const err = await runHelper(h, 'true', mounts).catch((e: unknown) => e);
        expect(err).toBeInstanceOf(BrokerRefusal);
        expect((err as BrokerRefusal).code).toBe('helper_failed');
      }
      expect(w.fake.calls).toEqual([]);
      expect(h.journal.entries()).toEqual([]);
    },
  );
});

describe('D3 recover, lease mounts and helper hardening', () => {
  it('recover rejects a malformed ref instead of throwing synchronously', async () => {
    const w = await world();
    await expect(w.broker.recover('bad')).rejects.toMatchObject({ code: 'ref_malformed' });
  });

  it('the lease mounts satisfy the sandbox mount guard and a foreign volume does not', async () => {
    const w = await world();
    const { req } = await codexRef(w, hex(8));
    const lease = await w.broker.acquire(req);
    const policy = { ownedVolumes: new Set(lease.ownedVolumes), bindRoots: [] };
    expect(() => assertMounts(lease.mounts, policy)).not.toThrow();
    const foreign = { source: `src_${hex(4)}`, target: '/home/node/x' };
    const err = (() => {
      try {
        assertMounts([...lease.mounts, foreign], policy);
      } catch (e) {
        return e;
      }
    })();
    expect(err).toBeInstanceOf(ResourceRefusal);
    expect((err as ResourceRefusal).code).toBe('volume_unowned');
    expect(() => assertMounts(lease.mounts, { ownedVolumes: new Set(), bindRoots: [] })).toThrow(
      ResourceRefusal,
    );
  });

  it('every helper runs dropped, read-only, capped and without new privileges', async () => {
    const w = await world();
    const { req } = await codexRef(w, hex(8));
    await w.broker.acquire(req);
    const run = w.fake.calls.find((c) => c.args[0] === 'run')!.args;
    const pair = (flag: string, value: string) =>
      run.some((a, i) => a === flag && run[i + 1] === value);
    expect(pair('--cap-drop', 'ALL')).toBe(true);
    const adds = run.flatMap((a, i) => (a === '--cap-add' ? [run[i + 1]!] : [])).sort();
    expect(adds).toEqual(['CHOWN', 'DAC_OVERRIDE', 'FOWNER']);
    expect(pair('--security-opt', 'no-new-privileges')).toBe(true);
    expect(run).toContain('--read-only');
    expect(pair('--pids-limit', '64')).toBe(true);
    expect(pair('--memory', '128m')).toBe(true);
  });
});

describe('D4 shaped lock and registry ids, empty credential source', () => {
  const badIds = ['a\nb', '$(id)', '`id`', '--rm', '', 'a'.repeat(65), '-x', 'a b'];

  it.each(['leaseId', 'observationId'] as const)(
    'a stored %s outside its shape is refused by recover with no docker call and keeps the lock',
    async (field) => {
      for (const bad of field === 'leaseId' ? badIds : [...badIds, hex(8)]) {
        const w = await world();
        const { ref, req } = await codexRef(w, hex(8));
        await w.broker.acquire(req);
        const file = join(w.dir, 'locks', `${ref}.lock`);
        const lock = JSON.parse(await readFile(file, 'utf8')) as Record<string, unknown>;
        await writeFile(file, JSON.stringify({ ...lock, [field]: bad }));
        const before = w.fake.calls.length;
        expect(await codeOf(w.broker.recover(ref))).toBe('registry_invalid');
        expect(w.fake.calls.length).toBe(before);
        expect(await lockFiles(w)).toContain(`${ref}.lock`);
      }
    },
  );

  it('a registry blocked.leaseId outside its shape is refused with no docker call', async () => {
    for (const bad of badIds) {
      const w = await world();
      const { ref } = await codexRef(w, hex(8));
      w.reg.entries[ref] = {
        ...w.reg.entries[ref]!,
        state: 'blocked',
        blocked: { reason: 'carry_unverified', leaseId: bad },
      };
      await flushReg(w);
      expect(await codeOf(w.broker.recover(ref))).toBe('registry_invalid');
      expect(w.fake.calls).toEqual([]);
    }
  });

  it('a UUID lease id still recovers', async () => {
    const w = await world();
    const { ref, req } = await codexRef(w, hex(8));
    await w.broker.acquire(req);
    expect(await w.broker.recover(ref)).toMatchObject({ ok: true });
  });

  it('an empty credential source (copy-in exit 6) is secret_blank, cleaned up and still ready', async () => {
    const w = await world();
    const { ref, req } = await codexRef(w, hex(8));
    w.fake.exits.copyin = EXIT.emptyHome;
    expect(await codeOf(w.broker.acquire(req))).toBe('secret_blank');
    expect([...w.fake.vols.keys()].filter((v) => v.includes('authhome'))).toEqual([]);
    expect(await lockFiles(w)).toEqual([]);
    expect(await entryOf(w, ref)).toMatchObject({ state: 'ready' });
  });
});

describe('T836c writer to source-volume controls', () => {
  for (const [transport, cli, file] of [
    ['antigravity', 'antigravity', 'antigravity-oauth-token'],
    ['codex-exec', 'codex', 'auth.json'],
  ] as const) {
    it(`${transport}: registered entry reaches source copy and carries generation forward`, async () => {
      const { registerCredential, routingHashFor } =
        await import('../src/benchmark/credential-registry.js');
      const w = await world();
      const source = `bench_login_${hex(6)}`;
      const ref = `cred_${hex(6)}`;
      const token = hex(24);
      w.fake.seed(source, { [file]: token });
      await registerCredential({
        registryDir: w.dir,
        ref,
        transport,
        sourceVolume: source,
      } as never);
      await expect(w.broker.check(ref)).resolves.toBeUndefined();
      const lease = await w.broker.acquire({
        credentialRef: ref,
        observationId: randomUUID(),
        cli,
        authMode: 'subscription',
        routingHash: routingHashFor(transport),
      });
      expect(w.fake.data(lease.ownedVolumes[0]!, file)).toBe(token);
      const refreshed = hex(24);
      w.fake.write(lease.ownedVolumes[0]!, file, refreshed);
      await expect(w.broker.finish(lease)).resolves.toMatchObject({
        ok: true,
        carried: true,
        generation: 1,
      });
      expect(w.fake.data(source, file)).toBe(refreshed);
    });
  }
});

describe('antigravity credential layouts', () => {
  const old = 'antigravity-oauth-token';
  const unified = `${old}-unified`;
  const session = `${unified}-session`;
  it.each(['pair', 'old', 'both', 'old-unified', 'old-session'])(
    '%s copies every present credential and seals every token',
    async (layout) => {
      const w = await world();
      const values = [hex(24), hex(24)];
      const files: Record<string, string> = {};
      if (layout !== 'pair') files[old] = JSON.stringify({ token: values[0] });
      if (['pair', 'both', 'old-unified'].includes(layout))
        files[unified] = JSON.stringify({ nested: { token: values[1] } });
      if (['pair', 'both', 'old-session'].includes(layout)) files[session] = '';
      const source = `src_${hex(4)}`;
      w.fake.seed(source, { ...files, unrelated: hex(16) });
      const added = await addRef(w, { cli: 'antigravity', authMode: 'subscription', source });
      const lease = await w.broker.acquire(added.req);
      const copied = w.fake.vols.get(lease.ownedVolumes[0]!)!.files;
      expect([...copied.keys()].sort()).toEqual(Object.keys(files).sort());
      for (const [name, data] of Object.entries(files))
        expect(copied.get(name)?.data === data).toBe(true);
      const expected = [
        ...(old in files ? [values[0]] : []),
        ...(unified in files ? [values[1]] : []),
      ];
      expect(lease.sealValues().length).toBe(expected.length);
      expect(expected.every((v) => lease.sealValues().includes(v!))).toBe(true);
      expect(lease.sealFile).toBe(old in files ? old : unified);
      expect(await w.broker.finish(lease)).toMatchObject({ ok: true });
    },
  );
  it.each(['unified-only', 'session-only', 'empty', 'blank-unified', 'blank-old'])(
    '%s refuses incomplete or blank credentials and cleans up',
    async (layout) => {
      const w = await world();
      const files: Record<string, string> = {};
      if (layout === 'unified-only') files[unified] = JSON.stringify({ token: hex(24) });
      if (layout === 'session-only' || layout === 'blank-unified') files[session] = '';
      if (layout === 'blank-unified') files[unified] = '';
      if (layout === 'blank-old') files[old] = '';
      const source = `src_${hex(4)}`;
      w.fake.seed(source, files);
      const added = await addRef(w, { cli: 'antigravity', authMode: 'subscription', source });
      expect(await codeOf(w.broker.acquire(added.req))).toBe(
        layout.startsWith('blank') ? 'secret_blank' : 'secret_missing',
      );
      expect(w.fake.owned([source])).toEqual([]);
      expect(await lockFiles(w)).toEqual([]);
    },
  );
});

describe('Antigravity carry review controls', () => {
  const old = 'antigravity-oauth-token';
  const unified = `${old}-unified`;
  const session = `${unified}-session`;
  async function setup(layout: string, wrap?: Parameters<typeof world>[0]) {
    const w = await world(wrap);
    const source = `src_${hex(4)}`;
    w.fake.seed(
      source,
      layout === 'old'
        ? { [old]: hex(24) }
        : {
            ...(layout === 'both' ? { [old]: hex(24) } : {}),
            [unified]: hex(24),
            [session]: '',
          },
    );
    const { ref, req } = await addRef(w, { cli: 'antigravity', authMode: 'subscription', source });
    const lease = await w.broker.acquire(req);
    return { w, source, ref, lease, home: lease.ownedVolumes[0]! };
  }
  it.each(['pair', 'both'])('carries refreshed %s layout', async (layout) => {
    const { w, source, lease, home } = await setup(layout);
    const token = hex(24);
    w.fake.write(home, unified, token);
    expect(await w.broker.finish(lease)).toEqual({ ok: true, carried: true, generation: 1 });
    expect(w.fake.data(source, unified) === token).toBe(true);
    expect(w.fake.data(source, session)).toBe('');
  });
  it('leaves old-only unchanged', async () => {
    const { w, lease } = await setup('old');
    expect(await w.broker.finish(lease)).toEqual({ ok: true, carried: false, generation: 0 });
  });
  it('blocks a blank refreshed token before carrying any name', async () => {
    const { w, source, lease, home } = await setup('both');
    const before = w.fake.data(source, old);
    w.fake.write(home, old, hex(24));
    w.fake.write(home, unified, '');
    expect(await w.broker.finish(lease)).toMatchObject({ ok: false, reason: 'carry_unverified' });
    expect(w.fake.data(source, old) === before).toBe(true);
  });
  it('retains the single preFp meaning in an old Antigravity lock', async () => {
    const { w, ref, source } = await setup('old');
    const lock = await readLock(w, ref);
    const prior = w.fake.data(source, old)!;
    await writeFile(
      join(w.dir, 'locks', `${ref}.lock`),
      JSON.stringify({ ...lock, state: 'carrying', preFp: md5(prior) }),
    );
    const concurrent = hex(24);
    w.fake.write(source, old, concurrent);
    expect(await w.broker.recover(ref)).toEqual({ ok: true, carried: true, generation: 1 });
    expect(w.fake.data(source, old) === concurrent).toBe(true);
  });
  it.each(['missing-token', 'missing-session'])(
    'does not write a %s partial pair or delete source names',
    async (mode) => {
      const { w, ref, lease, home, source } = await setup('pair');
      const original = w.fake.data(source, unified);
      w.fake.write(home, unified, hex(24));
      w.fake.vols.get(home)!.files.delete(mode === 'missing-token' ? unified : session);
      const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});
      expect(await w.broker.finish(lease)).toEqual({ ok: true, carried: false, generation: 0 });
      expect(warn).toHaveBeenCalledExactlyOnceWith(
        { ref, presentNames: [mode === 'missing-token' ? session : unified] },
        'incomplete Antigravity home pair skipped during carry',
      );
      expect(w.fake.data(source, unified) === original).toBe(true);
      expect(w.fake.data(source, session)).toBe('');
    },
  );
  it.each(['same-second', 'source-newer'])(
    'uses content and one-second ordering (%s)',
    async (mode) => {
      const { w, lease, home, source } = await setup('pair');
      const original = w.fake.data(source, unified);
      const refreshed = hex(24);
      w.fake.write(home, unified, refreshed);
      const homeFile = w.fake.vols.get(home)!.files.get(unified)!;
      w.fake.vols.get(source)!.files.get(unified)!.mtime =
        homeFile.mtime + (mode === 'source-newer' ? 1 : 0);
      expect(await w.broker.finish(lease)).toMatchObject({
        ok: true,
        carried: mode === 'same-second',
      });
      expect(w.fake.data(source, unified) === (mode === 'same-second' ? refreshed : original)).toBe(
        true,
      );
    },
  );
  it('does not overwrite a source updated after the fingerprint snapshot', async () => {
    let update: (() => void) | undefined;
    const { w, lease, home, source } = await setup('pair', (port) => async (args, opts) => {
      if (args.at(-1)?.includes('haive-tmp') && update) {
        const run = update;
        update = undefined;
        run();
      }
      return port(args, opts);
    });
    w.fake.write(home, unified, hex(24));
    const concurrent = hex(24);
    update = () => w.fake.write(source, unified, concurrent);
    expect(await w.broker.finish(lease)).toMatchObject({ ok: true, carried: true, generation: 1 });
    expect(w.fake.data(source, unified) === concurrent).toBe(true);
  });
  it('recovers between renames and preserves a concurrently changed source name', async () => {
    let carries = 0;
    let interrupted = false;
    const { w, source, ref, lease, home } = await setup('old', (port) => async (args, opts) => {
      if (args.at(-1)?.includes('haive-tmp') && ++carries === 2) {
        interrupted = true;
        return { exitCode: 1, stdout: '', stderr: '', timedOut: false };
      }
      return port(args, opts);
    });
    const values = [hex(24), hex(24)];
    w.fake.write(home, old, values[0]!);
    w.fake.write(home, unified, values[1]!);
    w.fake.write(home, session, '');
    expect(await w.broker.finish(lease)).toMatchObject({ ok: false, reason: 'carry_unverified' });
    expect(interrupted).toBe(true);
    const lock = await readLock(w, ref);
    expect(lock.preFps).toMatchObject({ [unified]: 'absent', [session]: 'absent' });
    const concurrent = hex(24);
    w.fake.write(source, old, concurrent);
    expect(await w.broker.recover(ref)).toEqual({ ok: true, carried: true, generation: 1 });
    expect(w.fake.data(source, old) === concurrent).toBe(true);
    expect(w.fake.data(source, unified) === values[1]).toBe(true);
    expect(w.fake.data(source, session)).toBe('');
    expect(await w.broker.recover(ref)).toMatchObject({ ok: true, generation: 1 });
  });
});

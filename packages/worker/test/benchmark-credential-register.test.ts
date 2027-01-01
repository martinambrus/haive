import { randomBytes } from 'node:crypto';
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  stat,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
const registryWrite = vi.hoisted(() => ({ fail: false }));
vi.mock('@haive/shared/fs-safe', async (importOriginal) => {
  const real = await importOriginal<typeof import('@haive/shared/fs-safe')>();
  return {
    ...real,
    writeFileNoFollow: (...args: Parameters<typeof real.writeFileNoFollow>) =>
      registryWrite.fail && args[1] === 'registry.json'
        ? Promise.reject(new Error('disk full'))
        : real.writeFileNoFollow(...args),
  };
});
import { logger } from '@haive/shared';
import { canonicalJson, sha256 } from '@haive/module-benchmarks/pack-codec';
import { runBenchCommand, type BenchDeps } from '../src/benchmark/bench-commands.js';
import {
  BrokerRefusal,
  CredentialBroker,
  registrySchema,
} from '../src/benchmark/credential-broker.js';
import {
  RegisterRefusal,
  STDIN_SECRET_MAX_BYTES,
  STDIN_SECRET_TIMEOUT_MS,
  readStdinSecret,
  registerCredential,
  routingHashFor,
} from '../src/benchmark/credential-registry.js';
import { egressProfile } from '../src/benchmark/egress-profile.js';
import type { DockerPort } from '../src/benchmark/resource-owner.js';

const hex = (n: number): string => randomBytes(n).toString('hex');
const part = (...p: string[]): string => p.join('_');
const CLAUDE_ENV = part('CLAUDE', 'CODE', 'OAUTH', 'TOKEN');
const GEMINI_ENV = part('GEMINI', 'API', 'KEY');

const parents: string[] = [];
beforeEach(() => {
  vi.useRealTimers();
});
afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  for (const p of parents.splice(0)) await rm(p, { recursive: true, force: true });
});

interface World {
  parent: string;
  dir: string;
  ref: string;
}
async function world(): Promise<World> {
  const parent = await mkdtemp(path.join(tmpdir(), 'cred-register-'));
  parents.push(parent);
  return { parent, dir: path.join(parent, 'reg'), ref: `cred_${hex(6)}` };
}
const input = (w: World, over: Record<string, unknown> = {}) => ({
  registryDir: w.dir,
  ref: w.ref,
  transport: 'claude-code',
  secret: hex(24),
  ...over,
});

async function snapshot(dir: string): Promise<string[] | null> {
  let names: string[];
  try {
    names = await readdir(dir, { recursive: true });
  } catch {
    return null;
  }
  const rows: string[] = [];
  for (const rel of names.sort()) {
    const st = await lstat(path.join(dir, rel));
    const body = st.isFile() ? (await readFile(path.join(dir, rel))).toString('base64') : '';
    rows.push(`${rel}:${st.mode & 0o7777}:${body}`);
  }
  return rows;
}

async function refusal(p: Promise<unknown>): Promise<RegisterRefusal> {
  const e = await p.then(
    () => null,
    (x: unknown) => x,
  );
  expect(e).toBeInstanceOf(RegisterRefusal);
  return e as RegisterRefusal;
}
async function refusesWithNothingWritten(w: World, over: Record<string, unknown>, code: string) {
  const before = await snapshot(w.parent);
  const e = await refusal(registerCredential(input(w, over) as never));
  expect(e.code).toBe(code);
  expect(e.message).toBe(code);
  expect(await snapshot(w.parent)).toEqual(before);
}

type Line = Record<string, unknown>;
async function bench(argv: string[], deps: BenchDeps) {
  const out: string[] = [];
  const err: string[] = [];
  const code = await runBenchCommand(argv, {
    ...deps,
    stdout: (l) => out.push(l),
    stderr: (l) => err.push(l),
  });
  return { code, out, err, lines: out.map((l) => JSON.parse(l) as Line) };
}
const cliArgs = (w: World, over: Record<string, string> = {}, extra: string[] = []) => [
  'credential',
  'register',
  '--registry-dir',
  over.dir ?? w.dir,
  '--ref',
  over.ref ?? w.ref,
  '--transport',
  over.transport ?? 'claude-code',
  ...(over.label === undefined ? [] : ['--label', over.label]),
  ...extra,
];
const stdinOf = (text: string | Buffer): Readable =>
  Readable.from([Buffer.isBuffer(text) ? text : Buffer.from(text)]);

describe('control 1: the secret comes from stdin only', () => {
  it('refuses a secret flag and a positional value with usage lines only', async () => {
    const w = await world();
    const secret = hex(24);
    const readSecret = vi.fn(async () => secret);
    for (const extra of [['--secret', secret], [secret], ['--token', secret]]) {
      const r = await bench(cliArgs(w, {}, extra), { readSecret });
      expect(r.code).toBe(2);
      expect(r.out).toEqual([]);
      expect(r.err.length).toBeGreaterThan(0);
      expect(r.err.every((l) => l.startsWith('usage:'))).toBe(true);
      expect(r.err.join('\n')).not.toContain(secret);
    }
    for (const argv of [['credential'], ['credential', 'other', '--ref', w.ref]]) {
      const r = await bench(argv, { readSecret });
      expect(r.code).toBe(2);
      expect(r.err.every((l) => l.startsWith('usage:'))).toBe(true);
    }
    expect(readSecret).not.toHaveBeenCalled();
    expect(await snapshot(w.parent)).toEqual([]);
  });

  it('never falls back to the environment when stdin is empty', async () => {
    const w = await world();
    vi.stubEnv(CLAUDE_ENV, hex(24));
    vi.stubEnv(GEMINI_ENV, hex(24));
    const r = await bench(cliArgs(w), {
      readSecret: () => readStdinSecret({ stdin: stdinOf('') }),
    });
    expect(r.code).toBe(3);
    expect(r.lines).toEqual([{ result: 'refused', code: 'secret_blank' }]);
    expect(await snapshot(w.parent)).toEqual([]);
  });

  it('refuses without a stdin reader dep', async () => {
    const w = await world();
    const r = await bench(cliArgs(w), {});
    expect(r.code).toBe(3);
    expect(r.lines).toEqual([{ result: 'refused', code: 'runtime_not_wired' }]);
    expect(await snapshot(w.parent)).toEqual([]);
  });
});

describe('control 2: permissions', () => {
  it('creates 0700 directories and 0600 files', async () => {
    const w = await world();
    await registerCredential(input(w));
    const mode = async (rel: string) => (await stat(path.join(w.dir, rel))).mode & 0o777;
    expect(await mode('.')).toBe(0o700);
    expect(await mode('secrets')).toBe(0o700);
    expect(await mode('registry.json')).toBe(0o600);
    expect(await mode(`secrets/${w.ref}.json`)).toBe(0o600);
    expect(await readdir(w.dir)).not.toContain('registry.lock');
  });

  it('refuses an existing directory open to group or other, writing nothing', async () => {
    const w = await world();
    await mkdir(w.dir, { mode: 0o755 });
    await chmod(w.dir, 0o755);
    await refusesWithNothingWritten(w, {}, 'registry_dir_exposed');
  });

  it('refuses an exposed secrets directory, writing nothing', async () => {
    const w = await world();
    await mkdir(path.join(w.dir, 'secrets'), { recursive: true, mode: 0o700 });
    await chmod(path.join(w.dir, 'secrets'), 0o750);
    await chmod(w.dir, 0o700);
    await refusesWithNothingWritten(w, {}, 'registry_dir_exposed');
  });
});

describe('control 3: an existing ref is refused', () => {
  it('leaves bytes and mtime of both files alone and keeps the first entry on a later register', async () => {
    const w = await world();
    const first = hex(24);
    await registerCredential(input(w, { secret: first }));
    const files = [path.join(w.dir, 'registry.json'), path.join(w.dir, 'secrets', `${w.ref}.json`)];
    const before = await Promise.all(
      files.map(async (f) => ({ b: await readFile(f), m: (await stat(f)).mtimeMs })),
    );
    const e = await refusal(registerCredential(input(w, { secret: hex(24) })));
    expect(e.code).toBe('ref_exists');
    const after = await Promise.all(
      files.map(async (f) => ({ b: await readFile(f), m: (await stat(f)).mtimeMs })),
    );
    expect(after).toEqual(before);
    expect(JSON.parse(before[1]!.b.toString())).toEqual({ [CLAUDE_ENV]: first });

    const other = `cred_${hex(6)}`;
    await registerCredential(input(w, { ref: other, transport: 'gemini' }));
    const reg = registrySchema.parse(JSON.parse(await readFile(files[0]!, 'utf8')));
    expect(Object.keys(reg.entries).sort()).toEqual([w.ref, other].sort());
    expect(await readFile(files[1]!, 'utf8')).toBe(JSON.stringify({ [CLAUDE_ENV]: first }));
  });

  it('refuses a ref the registry holds even when its secret file is absent', async () => {
    const w = await world();
    await registerCredential(input(w));
    await rm(path.join(w.dir, 'secrets', `${w.ref}.json`));
    const before = await snapshot(w.parent);
    const e = await refusal(registerCredential(input(w)));
    expect(e.code).toBe('ref_exists');
    expect(await snapshot(w.parent)).toEqual(before);
  });

  it('refuses an orphaned secret file without replacing it', async () => {
    const w = await world();
    await mkdir(path.join(w.dir, 'secrets'), { recursive: true, mode: 0o700 });
    await chmod(w.dir, 0o700);
    await writeFile(path.join(w.dir, 'secrets', `${w.ref}.json`), 'orphan', { mode: 0o600 });
    const e = await refusal(registerCredential(input(w)));
    expect(e.code).toBe('ref_exists');
    expect(await readFile(path.join(w.dir, 'secrets', `${w.ref}.json`), 'utf8')).toBe('orphan');
    expect(await readdir(w.dir)).toEqual(['secrets']);
  });
});

describe('control 4: no secret ever appears in anything observable', () => {
  const leaks = (secret: string, texts: string[]) => texts.filter((t) => t.includes(secret));

  function spyLogger(): string[] {
    const seen: string[] = [];
    for (const level of ['trace', 'debug', 'info', 'warn', 'error', 'fatal'] as const)
      vi.spyOn(logger, level).mockImplementation(((...a: unknown[]) => {
        seen.push(JSON.stringify(a, (_k, v: unknown) => (v instanceof Error ? String(v) : v)));
      }) as never);
    return seen;
  }

  it('the scanner flags a planted marker in every channel', async () => {
    const marker = hex(24);
    const logs = spyLogger();
    logger.info({ planted: marker }, 'planted');
    expect(leaks(marker, logs)).toHaveLength(1);
    expect(leaks(marker, ['clean', `x${marker}y`])).toEqual([`x${marker}y`]);
    const e = new RegisterRefusal('write_failed');
    (e as { message: string }).message = marker;
    expect(leaks(marker, [String(e), e.message])).toHaveLength(2);
  });

  interface Case {
    name: string;
    over?: (w: World, s: string) => Record<string, unknown>;
    pre?: (w: World) => Promise<void>;
    code: string | null;
    cliLabel?: (s: string) => string;
  }
  const lockedDir = async (w: World) => {
    await mkdir(w.dir, { mode: 0o700 });
    await chmod(w.dir, 0o700);
  };
  const cases: Case[] = [
    { name: 'success', code: null },
    { name: 'ref_malformed', over: () => ({ ref: 'nope' }), code: 'ref_malformed' },
    { name: 'transport_unknown', over: () => ({ transport: 'nope' }), code: 'transport_unknown' },
    {
      name: 'source_volume_required',
      over: () => ({ transport: 'codex-exec' }),
      code: 'source_volume_required',
    },
    { name: 'label_invalid', over: () => ({ label: '!!' }), code: 'label_invalid' },
    { name: 'label holds the secret', over: (_w, s) => ({ label: s }), code: 'label_invalid' },
    {
      name: 'secret_malformed',
      over: (_w, s) => ({ secret: `${s}\nx` }),
      code: 'secret_malformed',
    },
    { name: 'padded secret', over: (_w, s) => ({ secret: ` ${s}` }), code: 'secret_malformed' },
    {
      name: 'secret_too_large',
      over: (_w, s) => ({ secret: s + 'a'.repeat(4100) }),
      code: 'secret_too_large',
    },
    {
      name: 'registry_dir_invalid',
      over: () => ({ registryDir: 'rel/dir' }),
      code: 'registry_dir_invalid',
    },
    {
      name: 'registry_dir_exposed',
      pre: async (w) => {
        await mkdir(w.dir, { mode: 0o755 });
        await chmod(w.dir, 0o755);
      },
      code: 'registry_dir_exposed',
    },
    {
      name: 'ref_exists',
      pre: async (w) => void (await registerCredential(input(w, { secret: hex(24) }))),
      code: 'ref_exists',
    },
    {
      name: 'registry_invalid',
      pre: async (w) => {
        await lockedDir(w);
        await writeFile(path.join(w.dir, 'registry.json'), '{not json', { mode: 0o600 });
      },
      code: 'registry_invalid',
    },
    {
      name: 'registry_locked',
      pre: async (w) => {
        await lockedDir(w);
        await writeFile(path.join(w.dir, 'registry.lock'), '', { mode: 0o600 });
      },
      code: 'registry_locked',
    },
  ];

  for (const c of cases) {
    it(`direct call: ${c.name}`, async () => {
      const w = await world();
      const logs = spyLogger();
      await c.pre?.(w);
      const s = hex(24);
      const over = c.over?.(w, s) ?? {};
      const given = input(w, { secret: s, ...over });
      const texts: string[] = [];
      try {
        const res = await registerCredential(given as never);
        texts.push(JSON.stringify(res) ?? '');
        expect(c.code).toBeNull();
      } catch (e) {
        expect((e as RegisterRefusal).code).toBe(c.code);
        texts.push(String(e), JSON.stringify(e), (e as Error).message, (e as Error).stack ?? '');
      }
      try {
        texts.push(await readFile(path.join(w.dir, 'registry.json'), 'utf8'));
      } catch {
        // a refusal before the first write leaves no registry
      }
      expect(leaks(s, [...texts, ...logs])).toEqual([]);
    });

    it(`cli: ${c.name}`, async () => {
      const w = await world();
      const logs = spyLogger();
      await c.pre?.(w);
      const s = hex(24);
      const over = (c.over?.(w, s) ?? {}) as Record<string, string>;
      const secret = (over.secret as string | undefined) ?? s;
      const r = await bench(
        cliArgs(w, {
          dir: over.registryDir ?? w.dir,
          ref: over.ref ?? w.ref,
          transport: over.transport ?? 'claude-code',
          ...(over.label === undefined ? {} : { label: over.label }),
        }),
        { readSecret: async () => secret },
      );
      expect(r.code).toBe(c.code === null ? 0 : 3);
      if (c.code !== null) expect(r.lines).toEqual([{ result: 'refused', code: c.code }]);
      expect(leaks(s, [...r.out, ...r.err, ...logs])).toEqual([]);
    });
  }

  it('prints one success line with no secret material', async () => {
    const w = await world();
    const s = hex(24);
    const r = await bench(cliArgs(w, { label: 'my key' }), { readSecret: async () => s });
    expect(r.code).toBe(0);
    expect(r.lines).toEqual([
      {
        result: 'registered',
        ref: w.ref,
        transport: 'claude-code',
        cli: 'claude-code',
        authMode: 'subscription',
        label: 'my key',
      },
    ]);
    expect(r.err).toEqual([]);
    const text = r.out.join('\n');
    expect(text).not.toContain(sha256(s));
  });
});

describe('control 5: one writer at a time', () => {
  it('two registers of the same ref: one wins, one is refused with a fixed code', async () => {
    const w = await world();
    const [a, b] = [hex(24), hex(24)];
    const res = await Promise.allSettled([
      registerCredential(input(w, { secret: a })),
      registerCredential(input(w, { secret: b })),
    ]);
    const ok = res.filter((r) => r.status === 'fulfilled');
    const bad = res.filter((r): r is PromiseRejectedResult => r.status === 'rejected');
    expect(ok).toHaveLength(1);
    expect(bad).toHaveLength(1);
    expect(bad[0]!.reason).toBeInstanceOf(RegisterRefusal);
    expect(['registry_locked', 'ref_exists']).toContain((bad[0]!.reason as RegisterRefusal).code);
    const winner = res[0]!.status === 'fulfilled' ? a : b;
    const reg = registrySchema.parse(
      JSON.parse(await readFile(path.join(w.dir, 'registry.json'), 'utf8')),
    );
    expect(Object.keys(reg.entries)).toEqual([w.ref]);
    expect(await readFile(path.join(w.dir, 'secrets', `${w.ref}.json`), 'utf8')).toBe(
      JSON.stringify({ [CLAUDE_ENV]: winner }),
    );
    expect(await readdir(w.dir)).not.toContain('registry.lock');
  });

  it('concurrent registers of different refs never lose an update', async () => {
    const w = await world();
    const refs = Array.from({ length: 6 }, () => `cred_${hex(6)}`);
    const res = await Promise.allSettled(refs.map((ref) => registerCredential(input(w, { ref }))));
    const written = refs.filter((_r, i) => res[i]!.status === 'fulfilled');
    for (const r of res)
      if (r.status === 'rejected')
        expect((r.reason as RegisterRefusal).code).toBe('registry_locked');
    expect(written.length).toBeGreaterThan(0);
    const reg = registrySchema.parse(
      JSON.parse(await readFile(path.join(w.dir, 'registry.json'), 'utf8')),
    );
    expect(Object.keys(reg.entries).sort()).toEqual([...written].sort());
    expect((await readdir(path.join(w.dir, 'secrets'))).sort()).toEqual(
      written.map((r) => `${r}.json`).sort(),
    );
  });

  it('a leftover lock refuses, writes nothing and stays in place', async () => {
    const w = await world();
    await mkdir(w.dir, { mode: 0o700 });
    await chmod(w.dir, 0o700);
    await writeFile(path.join(w.dir, 'registry.lock'), 'old', { mode: 0o600 });
    const before = await snapshot(w.parent);
    const e = await refusal(registerCredential(input(w)));
    expect(e.code).toBe('registry_locked');
    expect(await snapshot(w.parent)).toEqual(before);
    expect(await readFile(path.join(w.dir, 'registry.lock'), 'utf8')).toBe('old');
  });

  it('releases its own lock after a refusal past the lock', async () => {
    const w = await world();
    await registerCredential(input(w));
    await refusal(registerCredential(input(w)));
    expect(await readdir(w.dir)).not.toContain('registry.lock');
  });

  it('removes the secret file it created when the registry write fails, leaving no lock and the registry as it was', async () => {
    const w = await world();
    await registerCredential(input(w, { ref: `cred_${hex(6)}` }));
    const before = await snapshot(w.parent);
    registryWrite.fail = true;
    try {
      const e = await refusal(registerCredential(input(w)));
      expect(e.code).toBe('write_failed');
    } finally {
      registryWrite.fail = false;
    }
    expect(await snapshot(w.parent)).toEqual(before);
  });
});

describe('control 6: the broker accepts what was registered', () => {
  const docker: DockerPort = async () => {
    throw new Error('check must not run docker');
  };
  const broker = (dir: string) =>
    new CredentialBroker({
      registryDir: dir,
      docker,
      liveInstallId: 'live_a',
      helperImageId: `sha256:${hex(32)}`,
    });

  for (const [transport, names] of [
    ['claude-code', [CLAUDE_ENV]],
    ['gemini', [GEMINI_ENV]],
    ['ollama-claude', [part('ANTHROPIC', 'AUTH', 'TOKEN'), part('ANTHROPIC', 'API', 'KEY')]],
  ] as const) {
    it(`check resolves for ${transport}`, async () => {
      const w = await world();
      const s = hex(24);
      await registerCredential(input(w, { transport, secret: s }));
      await expect(broker(w.dir).check(w.ref)).resolves.toBeUndefined();
      const reg = registrySchema.parse(
        JSON.parse(await readFile(path.join(w.dir, 'registry.json'), 'utf8')),
      );
      expect(reg.entries[w.ref]!.envNames).toEqual([...names]);
      const file = JSON.parse(
        await readFile(path.join(w.dir, 'secrets', `${w.ref}.json`), 'utf8'),
      ) as Record<string, string>;
      expect(file).toEqual({ [names[0]!]: s });
      expect(Object.keys(file)).toHaveLength(1);
    });
  }

  it('a ref the registry does not hold is unknown to the broker', async () => {
    const w = await world();
    await registerCredential(input(w));
    await expect(broker(w.dir).check(`cred_${hex(6)}`)).rejects.toBeInstanceOf(BrokerRefusal);
  });
});

describe('control 7: routingHashFor', () => {
  it('is the sha256 of the canonical egress payload', () => {
    for (const transport of ['claude-code', 'ollama-claude', 'gemini']) {
      const p = egressProfile(transport);
      expect(routingHashFor(transport)).toBe(
        sha256(
          canonicalJson({
            version: p.version,
            transport: p.transport,
            adapter: p.adapter,
            domains: p.domains,
          }),
        ),
      );
    }
  });

  it('differs per transport and lands in the registered entry', async () => {
    const hashes = ['claude-code', 'ollama-claude', 'gemini'].map(routingHashFor);
    expect(new Set(hashes).size).toBe(3);
    const w = await world();
    const w2 = { ...w, ref: `cred_${hex(6)}` };
    await registerCredential(input(w, { transport: 'claude-code' }));
    await registerCredential(input(w2, { transport: 'ollama-claude' }));
    const reg = registrySchema.parse(
      JSON.parse(await readFile(path.join(w.dir, 'registry.json'), 'utf8')),
    );
    expect(reg.entries[w.ref]!.routingHash).toBe(routingHashFor('claude-code'));
    expect(reg.entries[w2.ref]!.routingHash).toBe(routingHashFor('ollama-claude'));
    expect(reg.entries[w.ref]!.routingHash).not.toBe(reg.entries[w2.ref]!.routingHash);
  });
});

describe('control 8: every refusal writes nothing', () => {
  const cases: [string, Record<string, unknown>, string][] = [
    ['ref_malformed', { ref: 'nope' }, 'ref_malformed'],
    ['ref_malformed', { ref: 'cred_X1234567' }, 'ref_malformed'],
    ['transport_unknown', { transport: 'nope' }, 'transport_unknown'],
    ['source_volume_required', { transport: 'codex-exec' }, 'source_volume_required'],
    ['source_volume_required', { transport: 'codex-app-server' }, 'source_volume_required'],
    ['source_volume_required', { transport: 'antigravity' }, 'source_volume_required'],
    ['label_invalid', { label: '' }, 'label_invalid'],
    ['label_invalid', { label: 'a'.repeat(65) }, 'label_invalid'],
    ['label_invalid', { label: 'bad/char' }, 'label_invalid'],
    ['secret_blank', { secret: '' }, 'secret_blank'],
    ['secret_blank', { secret: '   ' }, 'secret_blank'],
    ['secret_malformed', { secret: `${hex(4)}\n${hex(4)}` }, 'secret_malformed'],
    ['secret_malformed', { secret: `${hex(4)}\r${hex(4)}` }, 'secret_malformed'],
    ['secret_malformed', { secret: `${hex(4)}\0${hex(4)}` }, 'secret_malformed'],
    ['secret_malformed', { secret: ` ${hex(4)}` }, 'secret_malformed'],
    ['secret_malformed', { secret: `${hex(4)} ` }, 'secret_malformed'],
    ['secret_malformed', { secret: `${hex(4)}\n` }, 'secret_malformed'],
    ['secret_too_large', { secret: 'a'.repeat(4097) }, 'secret_too_large'],
    ['secret_placeholder', { transport: 'ollama-claude', secret: 'ollama' }, 'secret_placeholder'],
    ['registry_dir_invalid', { registryDir: 'rel/dir' }, 'registry_dir_invalid'],
  ];
  for (const [name, over, code] of cases)
    it(`${name} ${JSON.stringify(over).slice(0, 40)}`, async () => {
      await refusesWithNothingWritten(await world(), over, code);
    });

  it('accepts the largest secret and a placeholder word on another cli', async () => {
    const w = await world();
    await registerCredential(input(w, { secret: 'a'.repeat(4096) }));
    const w2 = await world();
    await registerCredential(input(w2, { secret: 'ollama' }));
  });

  it('label_invalid when the label holds the secret', async () => {
    const w = await world();
    const s = hex(24);
    await refusesWithNothingWritten(w, { secret: s, label: `k ${s}` }, 'label_invalid');
  });

  it('registry_dir_invalid for a missing parent, a file and a link', async () => {
    const w = await world();
    await refusesWithNothingWritten(
      w,
      { registryDir: path.join(w.parent, 'no', 'such', 'reg') },
      'registry_dir_invalid',
    );
    await writeFile(w.dir, 'file');
    await refusesWithNothingWritten(w, {}, 'registry_dir_invalid');
    const w2 = await world();
    await mkdir(path.join(w2.parent, 'real'), { mode: 0o700 });
    await symlink(path.join(w2.parent, 'real'), w2.dir);
    await refusesWithNothingWritten(w2, {}, 'registry_dir_invalid');
  });

  it('registry_invalid leaves a corrupt or schema-invalid registry byte-identical', async () => {
    for (const body of ['{not json', JSON.stringify({ version: 1, entries: { x: 1 } }), '']) {
      const w = await world();
      await mkdir(w.dir, { mode: 0o700 });
      await chmod(w.dir, 0o700);
      await writeFile(path.join(w.dir, 'registry.json'), body, { mode: 0o600 });
      await refusesWithNothingWritten(w, {}, 'registry_invalid');
    }
  });
});

describe('control 9: readStdinSecret', () => {
  it('pins its production limits', () => {
    expect(STDIN_SECRET_TIMEOUT_MS).toBe(30_000);
    expect(STDIN_SECRET_MAX_BYTES).toBe(4097);
  });

  it('refuses a terminal', async () => {
    const stdin = Object.assign(new Readable({ read() {} }), { isTTY: true });
    await expect(readStdinSecret({ stdin })).rejects.toMatchObject({ code: 'stdin_is_tty' });
    expect(stdin.listenerCount('data')).toBe(0);
  });

  it('times out a stream that never ends, then holds no listeners', async () => {
    vi.useFakeTimers();
    const stdin = new Readable({ read() {} });
    let settled: unknown = 'pending';
    const p = readStdinSecret({ stdin, timeoutMs: 50 }).then(
      (v) => (settled = v),
      (e: unknown) => (settled = e),
    );
    await vi.advanceTimersByTimeAsync(0);
    expect(stdin.listenerCount('data')).toBeGreaterThan(0);
    expect(settled).toBe('pending');
    await vi.advanceTimersByTimeAsync(49);
    expect(settled).toBe('pending');
    await vi.advanceTimersByTimeAsync(1);
    await p;
    expect(settled).toBeInstanceOf(RegisterRefusal);
    expect((settled as RegisterRefusal).code).toBe('secret_timeout');
    for (const ev of ['data', 'end', 'error', 'close']) expect(stdin.listenerCount(ev)).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('applies the production deadline by default', async () => {
    vi.useFakeTimers();
    const stdin = new Readable({ read() {} });
    let settled: unknown = 'pending';
    const p = readStdinSecret({ stdin }).then(
      (v) => (settled = v),
      (e: unknown) => (settled = e),
    );
    await vi.advanceTimersByTimeAsync(0);
    expect(stdin.listenerCount('data')).toBeGreaterThan(0);
    await vi.advanceTimersByTimeAsync(STDIN_SECRET_TIMEOUT_MS - 1);
    expect(settled).toBe('pending');
    await vi.advanceTimersByTimeAsync(1);
    await p;
    expect((settled as RegisterRefusal).code).toBe('secret_timeout');
  });

  it('refuses input over the cap and stops reading', async () => {
    vi.useFakeTimers();
    const stdin = new Readable({ read() {} });
    const p = readStdinSecret({ stdin, maxBytes: 15 }).then(
      () => null,
      (e: unknown) => e,
    );
    await vi.advanceTimersByTimeAsync(0);
    stdin.push(Buffer.alloc(10, 97));
    stdin.push(Buffer.alloc(10, 97));
    const e = (await p) as RegisterRefusal;
    expect(e).toBeInstanceOf(RegisterRefusal);
    expect(e.code).toBe('secret_too_large');
    for (const ev of ['data', 'end', 'error', 'close']) expect(stdin.listenerCount(ev)).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('strips exactly one trailing newline', async () => {
    const s = hex(12);
    vi.useFakeTimers();
    expect(await readStdinSecret({ stdin: stdinOf(`${s}\n`) })).toBe(s);
    expect(await readStdinSecret({ stdin: stdinOf(`${s}\r\n`) })).toBe(s);
    expect(await readStdinSecret({ stdin: stdinOf(s) })).toBe(s);
    const two = await readStdinSecret({ stdin: stdinOf(`${s}\n\n`) });
    expect(two).toBe(`${s}\n`);
    const w = await world();
    const e = await refusal(registerCredential(input(w, { secret: two })));
    expect(e.code).toBe('secret_malformed');
    expect(vi.getTimerCount()).toBe(0);
  });

  it('refuses bytes that are not utf-8 as malformed', async () => {
    vi.useFakeTimers();
    await expect(
      readStdinSecret({ stdin: stdinOf(Buffer.from([0xff, 0xfe, 0x41])) }),
    ).rejects.toMatchObject({ code: 'secret_malformed' });
  });
});

describe('T836c file-backed registration controls', () => {
  it('invalid install id refuses before stdin and writes nothing', async () => {
    vi.stubEnv('HAIVE_INSTALL_ID', 'invalid/install');
    const w = await world();
    const readSecret = vi.fn(async () => hex(24));
    const r = await bench(
      cliArgs(w, { transport: 'antigravity' }, ['--source-volume', `bench_${hex(6)}`]),
      { readSecret },
    );
    expect(r.code).toBe(3);
    expect(r.lines).toEqual([{ result: 'refused', code: 'install_id_invalid' }]);
    expect(readSecret).not.toHaveBeenCalled();
    expect(await snapshot(w.parent)).toEqual([]);
  });

  for (const transport of ['codex-app-server', 'antigravity']) {
    for (const state of ['ready', 'blocked']) {
      it(`${transport}: source volume already registered in ${state} entry refuses without writes`, async () => {
        const w = await world();
        const sourceVolume = `bench_${hex(6)}`;
        await registerCredential({
          registryDir: w.dir,
          ref: w.ref,
          transport: 'codex-exec',
          sourceVolume,
        });
        const regPath = path.join(w.dir, 'registry.json');
        const reg = JSON.parse(await readFile(regPath, 'utf8'));
        reg.entries[w.ref].state = state;
        await writeFile(regPath, JSON.stringify(reg));
        const before = await snapshot(w.parent);
        const ref = `cred_${hex(6)}`;
        const readSecret = vi.fn(async () => hex(24));
        const r = await bench(cliArgs(w, { ref, transport }, ['--source-volume', sourceVolume]), {
          readSecret,
        });
        expect(r.code).toBe(3);
        expect(r.lines).toEqual([{ result: 'refused', code: 'source_volume_registered' }]);
        expect(readSecret).not.toHaveBeenCalled();
        expect(await snapshot(w.parent)).toEqual(before);
        await registerCredential({
          registryDir: w.dir,
          ref,
          transport,
          sourceVolume: `bench_${hex(6)}`,
        });
      });
    }
  }

  for (const transport of ['antigravity', 'codex-exec', 'codex-app-server']) {
    it(`a/b: ${transport} round trips without reading stdin or writing a secret`, async () => {
      const w = await world();
      const volume = `bench_login_${hex(6)}`;
      const readSecret = vi.fn(async () => hex(24));
      const r = await bench(cliArgs(w, { transport }, ['--source-volume', volume]), { readSecret });
      expect(r.code).toBe(0);
      expect(readSecret).not.toHaveBeenCalled();
      expect(r.lines).toEqual([
        {
          result: 'registered',
          ref: w.ref,
          transport,
          cli: transport === 'antigravity' ? 'antigravity' : 'codex',
          authMode: 'subscription',
          label: w.ref,
        },
      ]);
      const reg = registrySchema.parse(
        JSON.parse(await readFile(path.join(w.dir, 'registry.json'), 'utf8')),
      );
      expect(reg.entries[w.ref]).toEqual({
        cli: transport === 'antigravity' ? 'antigravity' : 'codex',
        authMode: 'subscription',
        label: w.ref,
        routingHash: routingHashFor(transport),
        envNames: [],
        source: { volume, generation: 0 },
        state: 'ready',
      });
      expect(await readdir(w.dir)).toEqual(['registry.json']);
      const docker = vi.fn<DockerPort>(async () => {
        throw new Error('check must not run docker');
      });
      const broker = new CredentialBroker({
        registryDir: w.dir,
        docker,
        liveInstallId: 'live_a',
        helperImageId: `sha256:${hex(32)}`,
      });
      await expect(broker.check(w.ref)).resolves.toBeUndefined();
      expect(docker).not.toHaveBeenCalled();
      const second = await world();
      expect(
        (await bench(cliArgs(second, { transport }, ['--source-volume', volume]), {})).code,
      ).toBe(0);
    });
  }

  for (const [name, volume, code] of [
    ['c default live', 'haive_cli_auth_login', 'source_volume_live'],
    ['c configured live', 'live_a_cli_auth_login', 'source_volume_live'],
    ['d slash', 'bad/name', 'source_volume_invalid'],
    ['d option', '-bad', 'source_volume_invalid'],
    ['d whitespace', 'bad name', 'source_volume_invalid'],
  ]) {
    it(`${name} refuses before stdin and writes nothing`, async () => {
      vi.stubEnv('HAIVE_INSTALL_ID', 'live_a');
      const w = await world();
      const readSecret = vi.fn(async () => hex(24));
      const r = await bench(
        cliArgs(w, { transport: 'antigravity' }, ['--source-volume', volume!]),
        { readSecret },
      );
      expect(r.code).toBe(3);
      expect(r.lines).toEqual([{ result: 'refused', code }]);
      expect(readSecret).not.toHaveBeenCalled();
      expect(await snapshot(w.parent)).toEqual([]);
    });
  }

  for (const transport of ['claude-code', 'ollama-claude']) {
    it(`e: ${transport} refuses source volume before stdin`, async () => {
      const w = await world();
      const readSecret = vi.fn(async () => hex(24));
      const r = await bench(cliArgs(w, { transport }, ['--source-volume', `bench_${hex(6)}`]), {
        readSecret,
      });
      expect(r.code).toBe(3);
      expect(r.lines).toEqual([{ result: 'refused', code: 'source_volume_unexpected' }]);
      expect(readSecret).not.toHaveBeenCalled();
      expect(await snapshot(w.parent)).toEqual([]);
    });
  }

  it('missing source refuses without reading stdin; direct file secrets are refused', async () => {
    const w = await world();
    const readSecret = vi.fn(async () => hex(24));
    const r = await bench(cliArgs(w, { transport: 'antigravity' }), { readSecret });
    expect(r.code).toBe(3);
    expect(r.lines).toEqual([{ result: 'refused', code: 'source_volume_required' }]);
    expect(readSecret).not.toHaveBeenCalled();
    for (const sourceVolume of ['', '/tmp/login', 'name:tag', '../login']) {
      await refusesWithNothingWritten(
        w,
        { transport: 'antigravity', sourceVolume, secret: undefined },
        'source_volume_invalid',
      );
    }
    await refusesWithNothingWritten(
      w,
      { transport: 'antigravity', sourceVolume: `bench_${hex(6)}` },
      'secret_unexpected',
    );
    const given = {
      registryDir: w.dir,
      ref: w.ref,
      transport: 'antigravity',
      sourceVolume: `Bench.${hex(6)}-login_0`,
    };
    await registerCredential(given);
    expect((await stat(w.dir)).mode & 0o777).toBe(0o700);
    expect((await stat(path.join(w.dir, 'registry.json'))).mode & 0o777).toBe(0o600);
  });

  it('g: file entries retain ref_exists, lock exclusion, and release after write failure', async () => {
    const w = await world();
    const given = {
      registryDir: w.dir,
      ref: w.ref,
      transport: 'antigravity',
      sourceVolume: `bench_${hex(6)}`,
    };
    await registerCredential(given as never);
    const before = await snapshot(w.parent);
    expect((await refusal(registerCredential(given as never))).code).toBe('ref_exists');
    expect(await snapshot(w.parent)).toEqual(before);
    await writeFile(path.join(w.dir, 'registry.lock'), '', { mode: 0o600 });
    const locked = await snapshot(w.parent);
    expect(
      (await refusal(registerCredential({ ...given, ref: `cred_${hex(6)}` } as never))).code,
    ).toBe('registry_locked');
    expect(await snapshot(w.parent)).toEqual(locked);
    await rm(path.join(w.dir, 'registry.lock'));
    registryWrite.fail = true;
    try {
      expect(
        (
          await refusal(
            registerCredential({
              ...given,
              ref: `cred_${hex(6)}`,
              sourceVolume: `bench_${hex(6)}`,
            }),
          )
        ).code,
      ).toBe('write_failed');
    } finally {
      registryWrite.fail = false;
    }
    expect(await snapshot(w.parent)).toEqual(before);
    const concurrent = await world();
    const res = await Promise.allSettled(
      [0, 1].map(() => registerCredential({ ...given, registryDir: concurrent.dir } as never)),
    );
    expect(res.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    const bad = res.find((r) => r.status === 'rejected') as PromiseRejectedResult;
    expect(['registry_locked', 'ref_exists']).toContain((bad.reason as RegisterRefusal).code);
  });
});

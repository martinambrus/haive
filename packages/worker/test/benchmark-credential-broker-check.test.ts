import { randomBytes, randomUUID } from 'node:crypto';
import { chmod, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BrokerRefusal, CredentialBroker } from '../src/benchmark/credential-broker.js';
import type { DockerPort } from '../src/benchmark/resource-owner.js';

const reads = vi.hoisted(() => ({ paths: [] as string[] }));
vi.mock('@haive/shared/fs-safe', async (importOriginal) => {
  const real = await importOriginal<typeof import('@haive/shared/fs-safe')>();
  const spy = <F extends (...a: any[]) => unknown>(fn: F): F =>
    ((...a: unknown[]) => {
      reads.paths.push(`${String(a[0])}/${String(a[1])}`);
      return fn(...a);
    }) as unknown as F;
  return {
    ...real,
    readTextNoFollow: spy(real.readTextNoFollow),
    readFileNoFollow: spy(real.readFileNoFollow),
    openFileNoFollow: spy(real.openFileNoFollow),
  };
});

const hex = (n: number): string => randomBytes(n).toString('hex');
const part = (...p: string[]): string => p.join('_');
const ENV_NAME = part('CLAUDE', 'CODE', 'OAUTH', 'TOKEN');

const dirs: string[] = [];
let dockerCalls = 0;
const docker: DockerPort = async () => {
  dockerCalls += 1;
  throw new Error('check must not run docker');
};

interface World {
  dir: string;
  broker: CredentialBroker;
  reg: { version: 1; entries: Record<string, Record<string, unknown>> };
}
async function world(): Promise<World> {
  const dir = await mkdtemp(join(tmpdir(), 'broker-check-'));
  dirs.push(dir);
  const broker = new CredentialBroker({
    registryDir: dir,
    docker,
    liveInstallId: 'live_a',
    helperImageId: `sha256:${hex(32)}`,
    identity: { owner: 't867-test', experiment: randomUUID(), observation: randomUUID() },
  });
  const w: World = { dir, broker, reg: { version: 1, entries: {} } };
  await flush(w);
  return w;
}
const flush = (w: World) =>
  writeFile(join(w.dir, 'registry.json'), JSON.stringify(w.reg), { mode: 0o600 });

/** A claude-code ref whose secret lives in `secrets/<ref>.json`; `mode` null writes no file. */
async function envRef(w: World, mode: number | null = 0o600, content?: string): Promise<string> {
  const ref = `cred_${hex(6)}`;
  w.reg.entries[ref] = {
    cli: 'claude-code',
    authMode: 'subscription',
    label: 'acct-a',
    routingHash: hex(32),
    envNames: [ENV_NAME],
    state: 'ready',
  };
  await flush(w);
  if (mode !== null) {
    await mkdir(join(w.dir, 'secrets'), { mode: 0o700, recursive: true });
    const file = join(w.dir, 'secrets', `${ref}.json`);
    await writeFile(file, content ?? JSON.stringify({ [ENV_NAME]: hex(24) }));
    await chmod(file, mode);
  }
  return ref;
}
async function codeOf(p: Promise<unknown>): Promise<string> {
  try {
    await p;
  } catch (e) {
    expect(e).toBeInstanceOf(BrokerRefusal);
    return (e as BrokerRefusal).code;
  }
  throw new Error('expected a refusal');
}

beforeEach(() => {
  reads.paths.length = 0;
  dockerCalls = 0;
});
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((d) => rm(d, { recursive: true, force: true })));
});

describe('CredentialBroker.check', () => {
  it('accepts a ready entry whose secret file is private and unlocked', async () => {
    const w = await world();
    const ref = await envRef(w);
    await expect(w.broker.check(ref)).resolves.toBeUndefined();
  });

  it('reads no secret and runs no docker: garbage bytes in the file still pass, nothing under secrets/ is opened', async () => {
    const w = await world();
    const sentinel = `not-json-${hex(16)}`;
    const ref = await envRef(w, 0o600, sentinel);
    await expect(w.broker.check(ref)).resolves.toBeUndefined();
    expect(reads.paths.filter((p) => p.includes('/secrets'))).toEqual([]);
    expect(dockerCalls).toBe(0);
  });

  it('refuses a missing secret file as secret_missing', async () => {
    const w = await world();
    const ref = await envRef(w, null);
    expect(await codeOf(w.broker.check(ref))).toBe('secret_missing');
  });

  it.each([
    ['0644', 0o644],
    ['0640', 0o640],
    ['0604', 0o604],
    ['0666', 0o666],
    ['0704', 0o704],
  ] as const)(
    'refuses a secret file readable beyond its owner (mode %s) as secret_exposed',
    async (_label, mode) => {
      const w = await world();
      const ref = await envRef(w, mode);
      expect(await codeOf(w.broker.check(ref))).toBe('secret_exposed');
    },
  );

  it('refuses a link where the secret file should be as secret_exposed', async () => {
    const w = await world();
    const ref = await envRef(w, null);
    await mkdir(join(w.dir, 'secrets'), { mode: 0o700, recursive: true });
    const target = join(w.dir, 'elsewhere.json');
    await writeFile(target, '{}', { mode: 0o600 });
    await symlink(target, join(w.dir, 'secrets', `${ref}.json`));
    expect(await codeOf(w.broker.check(ref))).toBe('secret_exposed');
  });

  it('refuses a malformed, unknown, blocked or locked ref with the same codes acquire uses', async () => {
    const w = await world();
    expect(await codeOf(w.broker.check('nope'))).toBe('ref_malformed');
    expect(await codeOf(w.broker.check(`cred_${hex(6)}`))).toBe('ref_unknown');
    const blocked = await envRef(w);
    w.reg.entries[blocked]!.state = 'blocked';
    await flush(w);
    expect(await codeOf(w.broker.check(blocked))).toBe('blocked');
    const locked = await envRef(w);
    await mkdir(join(w.dir, 'locks'), { mode: 0o700, recursive: true });
    await writeFile(join(w.dir, 'locks', `${locked}.lock`), '{}', { mode: 0o600 });
    expect(await codeOf(w.broker.check(locked))).toBe('lock_held');
  });

  it('a file-backed ref (secret in a docker volume) needs no host secret file and runs no docker', async () => {
    const w = await world();
    const ref = `cred_${hex(6)}`;
    w.reg.entries[ref] = {
      cli: 'codex',
      authMode: 'subscription',
      label: 'acct-b',
      routingHash: hex(32),
      envNames: [],
      source: { volume: `src_${hex(4)}`, generation: 0 },
      state: 'ready',
    };
    await flush(w);
    await expect(w.broker.check(ref)).resolves.toBeUndefined();
    expect(dockerCalls).toBe(0);
  });
});

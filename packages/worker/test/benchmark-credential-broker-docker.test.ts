import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { BrokerRefusal, CredentialBroker } from '../src/benchmark/credential-broker.js';
import {
  ownershipLabels,
  resolveIdentity,
  type DockerPort,
} from '../src/benchmark/resource-owner.js';
import { EXIT, scripts } from '../src/benchmark/credential-broker-volume.js';
import { spawnAndCollect } from '../src/sandbox/docker-runner.js';

const IMAGE = process.env.BENCHMARK_BROKER_IMAGE_ID ?? '';
const hex = (n: number): string => randomBytes(n).toString('hex');
const md5 = (s: string): string => createHash('md5').update(s).digest('hex');
const OWNER = 's3d2-test';

describe.skipIf(process.env.BENCHMARK_BROKER_DOCKER_TEST !== '1')(
  'credential broker against local Docker',
  () => {
    const identity = { owner: OWNER, experiment: randomUUID(), observation: randomUUID() };
    const owner = resolveIdentity(identity, 'live_a');
    const volumes = new Set<string>();
    const containers = new Set<string>();
    let dir = '';
    let broker: CredentialBroker;

    const docker: DockerPort = async (args, opts) => {
      if (args[0] === 'volume' && args[1] === 'create') volumes.add(args.at(-1)!);
      if (args[0] === 'run' || args[0] === 'create')
        containers.add(args[args.indexOf('--name') + 1]!);
      const r = await spawnAndCollect('docker', args, {
        timeoutMs: opts?.timeoutMs ?? 60_000,
        env: { ...(process.env as Record<string, string>), ...opts?.env },
      });
      return { exitCode: r.exitCode, stdout: r.stdout, stderr: r.stderr, timedOut: r.timedOut };
    };
    const labels = (role: string) =>
      Object.entries(ownershipLabels(owner, role)).flatMap(([k, v]) => ['--label', `${k}=${v}`]);
    const sh = async (
      script: string,
      vol: string,
      opts: { user?: string; ro?: boolean; env?: Record<string, string> } = {},
    ) => {
      const r = await docker(
        [
          'run',
          '--rm',
          '--pull',
          'never',
          '--network',
          'none',
          '--name',
          `${owner.installId}-probe-${hex(6)}`,
          ...labels('probe'),
          ...(opts.user ? ['--user', opts.user] : []),
          ...Object.keys(opts.env ?? {}).flatMap((k) => ['-e', k]),
          '--entrypoint',
          'sh',
          '-v',
          `${vol}:/h${opts.ro ? ':ro' : ''}`,
          IMAGE,
          '-c',
          script,
        ],
        { env: opts.env },
      );
      expect(r.exitCode).toBe(0);
      return r.stdout.trim();
    };
    const seedVolume = async (files: Record<string, string>): Promise<string> => {
      const name = `${owner.installId}_credsrc_${hex(8)}`;
      expect((await docker(['volume', 'create', ...labels('credsrc'), name])).exitCode).toBe(0);
      volumes.add(name);
      const env = { SEED_A: files['auth.json'] ?? '' };
      await sh(
        'printf %s "$SEED_A" > /h/auth.json; echo decoy > /h/config.toml; mkdir /h/sessions; echo d > /h/sessions/x; chown -R 1000:1000 /h; touch -t 200101010000 /h/auth.json',
        name,
        { env },
      );
      return name;
    };
    const listing = (vol: string) => sh('ls -A /h | sort | tr "\\n" " "', vol, { ro: true });
    const stat = (vol: string) => sh('stat -c "%u:%g %a" /h/auth.json', vol, { ro: true });
    const sum = (vol: string) => sh('md5sum /h/auth.json | cut -c1-32', vol, { ro: true });
    const reg: { version: 1; entries: Record<string, unknown> } = { version: 1, entries: {} };
    const flush = () => writeFile(join(dir, 'registry.json'), JSON.stringify(reg), { mode: 0o600 });
    const addCodex = async (source: string) => {
      const ref = `cred_${hex(6)}`;
      const routingHash = hex(32);
      reg.entries[ref] = {
        cli: 'codex',
        authMode: 'subscription',
        label: 'docker-test',
        routingHash,
        envNames: [],
        source: { volume: source, generation: 0 },
        state: 'ready',
      };
      await flush();
      return {
        ref,
        req: {
          credentialRef: ref,
          observationId: randomUUID(),
          cli: 'codex' as const,
          authMode: 'subscription' as const,
          routingHash,
        },
      };
    };

    beforeAll(async () => {
      expect(IMAGE).toMatch(/^sha256:[0-9a-f]{64}$/);
      dir = await mkdtemp(join(tmpdir(), 'broker-docker-'));
      await mkdir(join(dir, 'locks'), { recursive: true });
      await flush();
      broker = new CredentialBroker({
        registryDir: dir,
        docker,
        liveInstallId: 'live_a',
        helperImageId: IMAGE,
        identity,
      });
    });

    afterAll(async () => {
      for (const c of containers) await docker(['rm', '-f', c]);
      for (const v of volumes) await docker(['volume', 'rm', v]);
      process.stderr.write(
        `broker docker test volumes=${[...volumes].join(',')} containers=${[...containers].join(',')}\n`,
      );
      await rm(dir, { recursive: true, force: true });
    });

    it('copies credential-only bytes, carries a newer token back and removes the home', async () => {
      const v1 = hex(16);
      const source = await seedVolume({ 'auth.json': v1 });
      const { ref, req } = await addCodex(source);
      const lease = await broker.acquire(req);
      const home = lease.ownedVolumes[0]!;
      expect(await listing(home)).toBe('auth.json');
      expect(await stat(home)).toBe('1000:1000 600');
      expect(await sum(home)).toBe(md5(v1));
      const v2 = hex(16);
      await sh('printf %s "$NEW" > /h/auth.json', home, { user: '1000:1000', env: { NEW: v2 } });
      expect(await broker.finish(lease)).toEqual({ ok: true, carried: true, generation: 1 });
      expect(await sum(source)).toBe(md5(v2));
      expect(await stat(source)).toBe('1000:1000 600');
      expect(await listing(source)).toBe('auth.json config.toml sessions');
      expect(
        (
          await docker(['volume', 'ls', '--filter', `name=${home}`, '--format', '{{.Name}}'])
        ).stdout.trim(),
      ).toBe('');
      const again = await broker.acquire({ ...req, observationId: randomUUID() });
      expect(again.generation).toBe(1);
      expect(await broker.finish(again)).toEqual({ ok: true, carried: false, generation: 1 });
      expect(ref).toBeTruthy();
    });

    it('an older home file is not carried', async () => {
      const v1 = hex(16);
      const source = await seedVolume({ 'auth.json': v1 });
      const { req } = await addCodex(source);
      const lease = await broker.acquire(req);
      const home = lease.ownedVolumes[0]!;
      await sh('printf %s "$NEW" > /h/auth.json; touch -t 199901010000 /h/auth.json', home, {
        user: '1000:1000',
        env: { NEW: hex(16) },
      });
      expect(await broker.finish(lease)).toEqual({ ok: true, carried: false, generation: 0 });
      expect(await sum(source)).toBe(md5(v1));
    });

    it('a home file with the same mtime as the registered copy but different content is carried', async () => {
      const v1 = hex(16);
      const source = await seedVolume({ 'auth.json': v1 });
      const { req } = await addCodex(source);
      const lease = await broker.acquire(req);
      const home = lease.ownedVolumes[0]!;
      const v2 = hex(16);
      await sh('printf %s "$NEW" > /h/auth.json; touch -d @1800000000 /h/auth.json', home, {
        user: '1000:1000',
        env: { NEW: v2 },
      });
      await sh('touch -d @1800000000 /h/auth.json', source);
      expect(await broker.finish(lease)).toEqual({ ok: true, carried: true, generation: 1 });
      expect(await sum(source)).toBe(md5(v2));
    });

    it('a registered copy strictly newer than the home file is kept', async () => {
      const v1 = hex(16);
      const source = await seedVolume({ 'auth.json': v1 });
      const { req } = await addCodex(source);
      const lease = await broker.acquire(req);
      const home = lease.ownedVolumes[0]!;
      await sh('printf %s "$NEW" > /h/auth.json; touch -d @1800000000 /h/auth.json', home, {
        user: '1000:1000',
        env: { NEW: hex(16) },
      });
      await sh('touch -d @1800000005 /h/auth.json', source);
      expect(await broker.finish(lease)).toEqual({ ok: true, carried: false, generation: 0 });
      expect(await sum(source)).toBe(md5(v1));
    });

    it('a home file with equal content is not carried', async () => {
      const v1 = hex(16);
      const source = await seedVolume({ 'auth.json': v1 });
      const { req } = await addCodex(source);
      const lease = await broker.acquire(req);
      const home = lease.ownedVolumes[0]!;
      await sh('touch -d @1800000000 /h/auth.json', home, { user: '1000:1000' });
      expect(await broker.finish(lease)).toEqual({ ok: true, carried: false, generation: 0 });
      expect(await sum(source)).toBe(md5(v1));
    });

    it('a 0-byte source file is refused as secret_blank and nothing is left behind', async () => {
      const source = await seedVolume({ 'auth.json': '' });
      const { ref, req } = await addCodex(source);
      const before = new Set(volumes);
      const err = await broker.acquire(req).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(BrokerRefusal);
      expect((err as BrokerRefusal).code).toBe('secret_blank');
      for (const v of volumes) if (!before.has(v)) expect(await volumeExists(v)).toBe(false);
      expect(await lockFiles(ref)).toEqual([]);
    });

    it('a 0-byte source copy-in creates no file in the destination', async () => {
      const source = await seedVolume({ 'auth.json': '' });
      const dst = `${owner.installId}_credsrc_${hex(8)}`;
      expect((await docker(['volume', 'create', ...labels('credsrc'), dst])).exitCode).toBe(0);
      volumes.add(dst);
      const r = await docker([
        'run',
        '--rm',
        '--pull',
        'never',
        '--network',
        'none',
        '--name',
        `${owner.installId}-probe-${hex(6)}`,
        ...labels('probe'),
        '--entrypoint',
        'sh',
        '-v',
        `${source}:/src:ro`,
        '-v',
        `${dst}:/dst`,
        IMAGE,
        '-c',
        scripts.copyIn('auth.json'),
      ]);
      expect(r.exitCode).toBe(EXIT.emptyHome);
      expect(await listing(dst)).toBe('');
    });

    it('a Created (never started) container pinning the home blocks the finish until it is gone', async () => {
      const source = await seedVolume({ 'auth.json': hex(16) });
      const { ref, req } = await addCodex(source);
      const lease = await broker.acquire(req);
      const home = lease.ownedVolumes[0]!;
      const name = `${owner.installId}-probe-${hex(6)}`;
      expect(
        (
          await docker([
            'create',
            '--pull',
            'never',
            '--name',
            name,
            ...labels('probe'),
            '-v',
            `${home}:/h`,
            IMAGE,
            'true',
          ])
        ).exitCode,
      ).toBe(0);
      expect(await broker.finish(lease)).toMatchObject({ ok: false, reason: 'writer_alive' });
      expect((await docker(['rm', '-f', name])).exitCode).toBe(0);
      expect(await broker.recover(ref)).toMatchObject({ ok: true });
    });

    it('a link or a missing file at the credential path refuses', async () => {
      const link = await seedVolume({ 'auth.json': hex(8) });
      await sh('rm /h/auth.json; ln -s config.toml /h/auth.json', link);
      let a = await addCodex(link);
      await expect(broker.acquire(a.req)).rejects.toMatchObject({ code: 'helper_failed' });
      const missing = await seedVolume({ 'auth.json': hex(8) });
      await sh('rm /h/auth.json', missing);
      a = await addCodex(missing);
      const err = await broker.acquire(a.req).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(BrokerRefusal);
      expect((err as BrokerRefusal).code).toBe('secret_missing');
    });

    const volumeExists = async (name: string) =>
      (await docker(['volume', 'ls', '--filter', `name=${name}`, '--format', '{{.Name}}'])).stdout
        .split('\n')
        .includes(name);
    const entryState = async (ref: string) =>
      (
        JSON.parse(await readFile(join(dir, 'registry.json'), 'utf8')) as {
          entries: Record<string, { state: string; source: { generation: number } }>;
        }
      ).entries[ref]!;
    const lockFiles = async (ref: string) =>
      (await readdir(join(dir, 'locks'))).filter((f) => f.startsWith(ref));

    it('an empty home file is never carried and blocks the ref', async () => {
      const v1 = hex(16);
      const source = await seedVolume({ 'auth.json': v1 });
      const { ref, req } = await addCodex(source);
      const lease = await broker.acquire(req);
      const home = lease.ownedVolumes[0]!;
      await sh(': > /h/auth.json', home, { user: '1000:1000' });
      expect(await broker.finish(lease)).toMatchObject({ ok: false, reason: 'carry_unverified' });
      expect(await sum(source)).toBe(md5(v1));
      expect(await volumeExists(home)).toBe(true);
      expect((await entryState(ref)).state).toBe('blocked');
      expect(await broker.recover(ref)).toMatchObject({ ok: false });
    });

    it('an absent home file carries nothing and releases the ref', async () => {
      const v1 = hex(16);
      const source = await seedVolume({ 'auth.json': v1 });
      const { ref, req } = await addCodex(source);
      const lease = await broker.acquire(req);
      const home = lease.ownedVolumes[0]!;
      await sh('rm /h/auth.json', home, { user: '1000:1000' });
      expect(await broker.finish(lease)).toEqual({ ok: true, carried: false, generation: 0 });
      expect(await volumeExists(home)).toBe(false);
      expect(await sum(source)).toBe(md5(v1));
      expect(await entryState(ref)).toMatchObject({ state: 'ready', source: { generation: 0 } });
      expect(await lockFiles(ref)).toEqual([]);
    });

    it.each([
      ['a symlink', 'rm /h/auth.json; ln -s config.toml /h/auth.json'],
      ['a dangling symlink', 'rm /h/auth.json; ln -s missing /h/auth.json'],
      ['a directory', 'rm /h/auth.json; mkdir /h/auth.json'],
    ])('%s as the home file blocks the ref and keeps the home', async (_n, script) => {
      const v1 = hex(16);
      const source = await seedVolume({ 'auth.json': v1 });
      const { ref, req } = await addCodex(source);
      const lease = await broker.acquire(req);
      const home = lease.ownedVolumes[0]!;
      await sh(script, home, { user: '1000:1000' });
      expect(await broker.finish(lease)).toEqual({
        ok: false,
        reason: 'carry_unverified',
        retained: [home],
      });
      expect(await volumeExists(home)).toBe(true);
      expect(await sum(source)).toBe(md5(v1));
      expect((await entryState(ref)).state).toBe('blocked');
    });

    it.each([
      ['newer', '209901010000'],
      ['older', '200001010000'],
    ])(
      'a directory at the source path, %s than the home file, blocks and stays untouched',
      async (_n, when) => {
        const v1 = hex(16);
        const source = await seedVolume({ 'auth.json': v1 });
        const { ref, req } = await addCodex(source);
        const lease = await broker.acquire(req);
        const home = lease.ownedVolumes[0]!;
        const v2 = hex(16);
        await sh('printf %s "$NEW" > /h/auth.json', home, { user: '1000:1000', env: { NEW: v2 } });
        await sh(`rm /h/auth.json; mkdir /h/auth.json; touch -t ${when} /h/auth.json`, source);
        expect(await broker.finish(lease)).toEqual({
          ok: false,
          reason: 'carry_unverified',
          retained: [home],
        });
        expect(await volumeExists(home)).toBe(true);
        expect(await sum(home)).toBe(md5(v2));
        expect(
          await sh('test -d /h/auth.json && ls -A /h/auth.json | wc -l', source, { ro: true }),
        ).toBe('0');
        expect((await entryState(ref)).state).toBe('blocked');
      },
    );
  },
);

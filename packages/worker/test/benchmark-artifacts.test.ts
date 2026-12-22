import { randomBytes } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
  statSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { sha256 } from '@haive/module-benchmarks/pack-codec';
import { visitCredentials } from '@haive/shared/credential-scan';
import {
  ARTIFACT_LIMITS,
  CLAIM_PAUSES,
  CLAIM_PAUSE_MS,
  MAX_STAGING_ENTRIES,
  ArtifactRefusal,
  ArtifactStore,
  artifactRef,
  bundleManifestSchema,
  parseArtifactRef,
} from '../src/benchmark/artifacts.js';
import {
  RUN_MEMBER,
  blobMember,
  openRunBundle,
  publishRunBundle,
} from '../src/benchmark/run-bundle.js';

let dirs: string[] = [];
let stores: ArtifactStore[] = [];
const tempDir = () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'haive-art-'));
  chmodSync(dir, 0o700);
  dirs.push(dir);
  return dir;
};
const openStore = async (root = tempDir()) => {
  const store = await ArtifactStore.open(root);
  stores.push(store);
  return { store, root };
};
afterEach(async () => {
  for (const s of stores) await s.close();
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
  dirs = [];
  stores = [];
});

const files = (dir: string): string[] =>
  existsSync(dir)
    ? readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
        e.isDirectory() ? files(path.join(dir, e.name)) : [path.join(dir, e.name)],
      )
    : [];
const blobFile = (root: string, hex: string) =>
  path.join(root, 'blobs', 'sha256', hex.slice(0, 2), hex);
const makeSecret = () => ['sk', '-', randomBytes(24).toString('hex')].join('');
const flagged = (text: string) => {
  let hit = false;
  visitCredentials(text, () => {
    hit = true;
  });
  return hit;
};
const member = (name: string, text: string) => ({
  name,
  bytes: Buffer.from(text),
  mediaType: 'text/plain',
  complete: true,
});
const subject = { kind: 'run' as const, id: 'run-1' };

describe('refs', () => {
  it('round trips and refuses malformed refs', () => {
    const hex = sha256('x');
    expect(parseArtifactRef(artifactRef('bundle', hex))).toEqual({ kind: 'bundle', sha256: hex });
    for (const bad of [
      'artifact:blob:sha256:abc',
      `artifact:other:sha256:${hex}`,
      `blob:sha256:${hex}`,
      `artifact:blob:sha256:${hex.toUpperCase()}`,
    ])
      expect(() => parseArtifactRef(bad)).toThrowError(
        expect.objectContaining({ code: 'invalid_ref' }),
      );
  });
});

describe('open', () => {
  it('creates the layout on a private root', async () => {
    const { root } = await openStore();
    for (const d of ['blobs/sha256', 'staging', 'journal', 'packs'])
      expect(statSync(path.join(root, d)).isDirectory()).toBe(true);
  });
  it('refuses relative, non-directory, 0755 and symlink roots', async () => {
    const root = tempDir();
    const file = path.join(root, 'f');
    writeFileSync(file, 'x');
    const open = path.join(tempDir());
    chmodSync(open, 0o755);
    const real = tempDir();
    const link = path.join(root, 'link');
    symlinkSync(real, link);
    for (const bad of ['relative/dir', file, open, link])
      await expect(ArtifactStore.open(bad)).rejects.toMatchObject({ code: 'unsafe_root' });
    await expect(ArtifactStore.open(real)).resolves.toBeInstanceOf(ArtifactStore);
  });
});

describe('blobs', () => {
  it('publishing the same bytes twice returns one ref and one file', async () => {
    const { store, root } = await openStore();
    const bytes = Buffer.from('hello');
    const a = await store.putBlob(bytes);
    const b = await store.putBlob(Buffer.from('hello'));
    expect(a).toBe(b);
    expect(a).toBe(artifactRef('blob', sha256(bytes)));
    expect(files(path.join(root, 'blobs'))).toHaveLength(1);
    expect(statSync(files(path.join(root, 'blobs'))[0]!).mode & 0o777).toBe(0o400);
    expect((await store.getBlob(a)).equals(bytes)).toBe(true);
    expect(files(path.join(root, 'staging'))).toEqual([]);
  });
  it('different bytes make a second file (control for the one-file check)', async () => {
    const { store, root } = await openStore();
    await store.putBlob(Buffer.from('a'));
    await store.putBlob(Buffer.from('b'));
    expect(files(path.join(root, 'blobs'))).toHaveLength(2);
  });
  it('refuses a missing blob and a wrong ref kind', async () => {
    const { store } = await openStore();
    await expect(store.getBlob(artifactRef('blob', sha256('none')))).rejects.toMatchObject({
      code: 'missing',
    });
    await expect(store.getBlob(artifactRef('bundle', sha256('none')))).rejects.toMatchObject({
      code: 'invalid_ref',
    });
  });
  it('refuses a flipped byte on read', async () => {
    const { store, root } = await openStore();
    const ref = await store.putBlob(Buffer.from('payload'));
    await expect(store.getBlob(ref)).resolves.toBeInstanceOf(Buffer);
    const file = blobFile(root, sha256('payload'));
    chmodSync(file, 0o600);
    writeFileSync(file, 'paylaad');
    await expect(store.getBlob(ref)).rejects.toMatchObject({ code: 'corrupt' });
  });
  it('refuses a symlink in place of the blob', async () => {
    const { store, root } = await openStore();
    const ref = await store.putBlob(Buffer.from('payload'));
    const file = blobFile(root, sha256('payload'));
    const other = path.join(tempDir(), 'copy');
    writeFileSync(other, 'payload');
    unlinkSync(file);
    symlinkSync(other, file);
    await expect(store.getBlob(ref)).rejects.toMatchObject({ code: 'corrupt' });
  });
  it('refuses an extra hardlink', async () => {
    const { store, root } = await openStore();
    const ref = await store.putBlob(Buffer.from('payload'));
    const alias = path.join(root, 'alias');
    linkSync(blobFile(root, sha256('payload')), alias);
    await expect(store.getBlob(ref)).rejects.toMatchObject({ code: 'corrupt' });
    unlinkSync(alias);
    await expect(store.getBlob(ref)).resolves.toBeInstanceOf(Buffer);
  });
  it('accepts a stale identical target and refuses a different one', async () => {
    const { store, root } = await openStore();
    const hex = sha256('same');
    mkdirSync(path.dirname(blobFile(root, hex)), { recursive: true, mode: 0o700 });
    writeFileSync(blobFile(root, hex), 'same', { mode: 0o400 });
    await expect(store.putBlob(Buffer.from('same'))).resolves.toBe(artifactRef('blob', hex));
    const other = sha256('diff');
    mkdirSync(path.dirname(blobFile(root, other)), { recursive: true, mode: 0o700 });
    writeFileSync(blobFile(root, other), 'DIFF', { mode: 0o400 });
    await expect(store.putBlob(Buffer.from('diff'))).rejects.toMatchObject({ code: 'corrupt' });
    expect(files(path.join(root, 'staging'))).toEqual([]);
  });
  // `renameNoFollow` claims a name with link then unlink: a publisher of the same bytes can meet it in between.
  it('waits out another publisher that still holds a second name on its blob', async () => {
    const root = tempDir();
    const winner = path.join(root, 'staging', 'winner');
    let pauses = 0;
    const store = await ArtifactStore.open(root, {
      claimPause: async () => {
        pauses++;
        rmSync(winner);
      },
    });
    stores.push(store);
    const ref = await store.putBlob(Buffer.from('raced'));
    linkSync(blobFile(root, sha256('raced')), winner);
    await expect(store.putBlob(Buffer.from('raced'))).resolves.toBe(ref);
    expect(pauses).toBe(1);
  });
  it('refuses a blob whose second name stays, as a crash between link and unlink leaves it', async () => {
    const root = tempDir();
    let pauses = 0;
    const store = await ArtifactStore.open(root, {
      claimPauses: 3,
      claimPause: async () => void pauses++,
    });
    stores.push(store);
    await store.putBlob(Buffer.from('raced'));
    linkSync(blobFile(root, sha256('raced')), path.join(root, 'staging', 'leftover'));
    await expect(store.putBlob(Buffer.from('raced'))).rejects.toMatchObject({ code: 'corrupt' });
    expect(pauses).toBe(3);
  });
  it('waits out a publisher that claims the name between its check and its claim', async () => {
    const root = tempDir();
    const hex = sha256('raced');
    const winner = path.join(root, 'staging', 'winner');
    let claim = () => {};
    // The blob's new directory is flushed after the first existence check and before the claim.
    const store = await ArtifactStore.open(root, {
      syncDirectory: async () => claim(),
      claimPause: async () => rmSync(winner),
    });
    stores.push(store);
    claim = () => {
      claim = () => {};
      writeFileSync(blobFile(root, hex), 'raced', { mode: 0o400 });
      linkSync(blobFile(root, hex), winner);
    };
    await expect(store.putBlob(Buffer.from('raced'))).resolves.toBe(artifactRef('blob', hex));
    expect(files(path.join(root, 'staging'))).toEqual([]);
  });
  it('a crash after the staging write leaves nothing visible, and recover removes it', async () => {
    const { store, root } = await openStore();
    writeFileSync(path.join(root, 'staging', 'leftover'), 'half', { mode: 0o400 });
    await expect(store.getBlob(artifactRef('blob', sha256('half')))).rejects.toMatchObject({
      code: 'missing',
    });
    expect(files(path.join(root, 'blobs'))).toEqual([]);
    await store.recover();
    expect(files(path.join(root, 'staging'))).toEqual([]);
  });
  it('a crash between link and unlink is repaired by recover', async () => {
    const { store, root } = await openStore();
    const ref = await store.putBlob(Buffer.from('linked'));
    linkSync(blobFile(root, sha256('linked')), path.join(root, 'staging', 'left'));
    await expect(store.getBlob(ref)).rejects.toMatchObject({ code: 'corrupt' });
    await store.recover();
    expect(files(path.join(root, 'staging'))).toEqual([]);
    await expect(store.getBlob(ref)).resolves.toBeInstanceOf(Buffer);
  });
  it('pins the production limits', () => {
    expect({ ...ARTIFACT_LIMITS }).toEqual({
      blobBytes: 16 * 1024 * 1024,
      manifestBytes: 2 * 1024 * 1024,
      members: 4096,
    });
    expect(MAX_STAGING_ENTRIES).toBe(65536);
    expect([CLAIM_PAUSES, CLAIM_PAUSE_MS]).toEqual([500, 10]);
  });
  it('refuses one byte over the blob limit and accepts exactly the limit', async () => {
    const store = await ArtifactStore.open(tempDir(), { limits: { blobBytes: 8 } });
    stores.push(store);
    await expect(store.putBlob(Buffer.alloc(9, 1))).rejects.toMatchObject({ code: 'too_large' });
    await expect(store.putBlob(Buffer.alloc(8, 1))).resolves.toMatch(/^artifact:blob:/);
  });
  it('refuses secret-looking bytes without echoing them', async () => {
    const { store, root } = await openStore();
    const secret = makeSecret();
    expect(flagged(`value ${secret}`)).toBe(true);
    expect(flagged('value plain')).toBe(false);
    const err = await store.putBlob(Buffer.from(`a\0 ${secret}\n`)).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ArtifactRefusal);
    expect((err as ArtifactRefusal).code).toBe('secret');
    expect(String((err as Error).message)).not.toContain(secret);
    expect(files(path.join(root, 'blobs'))).toEqual([]);
  });
});

describe('recover limits', () => {
  it('refuses a staging directory over the entry limit', async () => {
    const root = tempDir();
    const store = await ArtifactStore.open(root, { maxStagingEntries: 2 });
    stores.push(store);
    for (const name of ['a', 'b', 'c']) writeFileSync(path.join(root, 'staging', name), '');
    await expect(store.recover()).rejects.toMatchObject({ code: 'EDIRENTRYLIMIT' });
    rmSync(path.join(root, 'staging', 'c'));
    await expect(store.recover()).resolves.toBe(2);
  });
});

describe('directory durability', () => {
  type Sync = (anchor: string, rel: string) => Promise<void>;
  const spy = () => {
    const calls: string[] = [];
    const syncDirectory: Sync = async (_anchor, rel) => {
      calls.push(rel);
    };
    return { calls, syncDirectory };
  };
  it('flushes the parent of every directory the store layout creates', async () => {
    const { calls, syncDirectory } = spy();
    const root = tempDir();
    stores.push(await ArtifactStore.open(root, { syncDirectory }));
    // blobs under the root, blobs/sha256 under blobs, and staging, journal, packs under the root.
    expect(calls).toContain('blobs');
    expect(calls.filter((rel) => rel === '')).toHaveLength(4);
  });
  it('flushes the parent of a new blob prefix directory before reporting success', async () => {
    const { calls, syncDirectory } = spy();
    const store = await ArtifactStore.open(tempDir(), { syncDirectory });
    stores.push(store);
    calls.length = 0;
    const bytes = Buffer.from('durable');
    const prefix = `blobs/sha256/${sha256(bytes).slice(0, 2)}`;
    await store.putBlob(bytes);
    expect(calls.indexOf('blobs/sha256')).toBeGreaterThanOrEqual(0);
    expect(calls.indexOf('blobs/sha256')).toBeLessThan(calls.indexOf(prefix));
  });
  it('reopening an initialised root flushes no layout parent; republishing flushes only the blob chain', async () => {
    const root = tempDir();
    const first = await ArtifactStore.open(root);
    stores.push(first);
    const bytes = Buffer.from('again');
    await first.putBlob(bytes);
    const { calls, syncDirectory } = spy();
    const second = await ArtifactStore.open(root, { syncDirectory });
    stores.push(second);
    expect(calls).toEqual([]);
    await second.putBlob(bytes);
    expect(calls).toEqual([
      `blobs/sha256/${sha256(bytes).slice(0, 2)}`,
      'blobs/sha256',
      'blobs',
      '',
    ]);
  });
  it('a retry after a flush failed past the rename redoes the flushes before reporting success', async () => {
    const bytes = Buffer.from('retried');
    const prefix = `blobs/sha256/${sha256(bytes).slice(0, 2)}`;
    let failing = true;
    const calls: string[] = [];
    const syncDirectory: Sync = async (_anchor, rel) => {
      calls.push(rel);
      if (failing && rel === prefix) throw new Error('flush failed');
    };
    const store = await ArtifactStore.open(tempDir(), { syncDirectory });
    stores.push(store);
    await expect(store.putBlob(bytes)).rejects.toThrow('flush failed');
    failing = false;
    calls.length = 0;
    await expect(store.putBlob(bytes)).resolves.toBe(artifactRef('blob', sha256(bytes)));
    expect(calls).toEqual([prefix, 'blobs/sha256', 'blobs', '']);
  });
  it('a failed parent flush refuses the publish instead of reporting success', async () => {
    let failing = false;
    const syncDirectory: Sync = async (_anchor, rel) => {
      if (failing && rel === 'blobs/sha256') throw new Error('flush failed');
    };
    const store = await ArtifactStore.open(tempDir(), { syncDirectory });
    stores.push(store);
    failing = true;
    await expect(store.putBlob(Buffer.from('never reported'))).rejects.toThrow('flush failed');
  });
});

describe('bundles', () => {
  it('re-publishing a bundle under small injected blob limits returns the same ref', async () => {
    const store = await ArtifactStore.open(tempDir(), { limits: { blobBytes: 8 } });
    stores.push(store);
    const ref = await store.putBundle(subject, [member('a', 'one')]);
    expect(await store.putBundle(subject, [member('a', 'one')])).toBe(ref);
  });
  it('round trips members and is deterministic', async () => {
    const { store } = await openStore();
    const ref = await store.putBundle(subject, [member('b', 'two'), member('a', 'one')]);
    expect(ref).toMatch(/^artifact:bundle:sha256:[a-f0-9]{64}$/);
    expect(await store.putBundle(subject, [member('a', 'one'), member('b', 'two')])).toBe(ref);
    const bundle = await store.getBundle(ref);
    expect(bundle.manifest.subject).toEqual(subject);
    expect(bundle.manifest.members.map((m) => m.name)).toEqual(['a', 'b']);
    expect((await bundle.member('a'))!.toString()).toBe('one');
    expect(await bundle.member('zzz')).toBeNull();
  });
  it('one secret member refuses the whole bundle and writes nothing', async () => {
    const { store, root } = await openStore();
    const secret = makeSecret();
    const err = await store
      .putBundle(subject, [member('a', 'clean'), member('b', `x ${secret}`)])
      .catch((e: unknown) => e);
    expect((err as ArtifactRefusal).code).toBe('secret');
    expect(String((err as Error).message)).not.toContain(secret);
    expect(files(path.join(root, 'blobs'))).toEqual([]);
    expect(files(path.join(root, 'staging'))).toEqual([]);
    await store.putBundle(subject, [member('a', 'clean'), member('b', 'clean too')]);
    expect(files(path.join(root, 'blobs')).length).toBeGreaterThan(0);
  });
  it('refuses duplicate and malformed member names and too many members', async () => {
    const { store } = await openStore();
    await expect(
      store.putBundle(subject, [member('a', '1'), member('a', '2')]),
    ).rejects.toMatchObject({ code: 'invalid_bundle' });
    for (const bad of ['', '.hidden', 'a/b', 'a b', 'x'.repeat(129)])
      await expect(store.putBundle(subject, [member(bad, '1')])).rejects.toMatchObject({
        code: 'invalid_bundle',
      });
    await expect(store.putBundle(subject, [member('ok.name-1_', '1')])).resolves.toBeTruthy();
  });
  it('refuses one member over the limit and round trips exactly the limit', async () => {
    const root = tempDir();
    const store = await ArtifactStore.open(root, { limits: { members: 4 } });
    stores.push(store);
    const many = (n: number) => Array.from({ length: n }, (_, i) => member(`m${i}`, `body ${i}`));
    await expect(store.putBundle(subject, many(5))).rejects.toMatchObject({ code: 'too_large' });
    const bundle = await store.getBundle(await store.putBundle(subject, many(4)));
    expect(bundle.manifest.members).toHaveLength(4);
    for (const i of [0, 3]) expect((await bundle.member(`m${i}`))!.toString()).toBe(`body ${i}`);
    // A manifest naming more members than the limit is not a bundle of this store.
    const wide = await ArtifactStore.open(root);
    stores.push(wide);
    const ref = await wide.putBundle(subject, many(5));
    await expect(store.getBundle(ref)).rejects.toMatchObject({ code: 'invalid_bundle' });
  });
  it('refuses a manifest over the manifest byte limit', async () => {
    const store = await ArtifactStore.open(tempDir(), { limits: { manifestBytes: 100 } });
    stores.push(store);
    await expect(
      store.putBundle(subject, [member('a', '1'), member('b', '2')]),
    ).rejects.toMatchObject({ code: 'too_large' });
  });
  it('refuses a manifest with duplicate member names (tamper)', async () => {
    const { store } = await openStore();
    const h = sha256('1');
    const entry = { name: 'a', sha256: h, bytes: 1, mediaType: 'text/plain', complete: true };
    const good = { schemaVersion: 1, subject, members: [entry] };
    expect(bundleManifestSchema.safeParse(good).success).toBe(true);
    const bad = { ...good, members: [entry, entry] };
    expect(bundleManifestSchema.safeParse(bad).success).toBe(false);
    for (const manifest of [bad, { ...good, extra: 1 }]) {
      const blob = await store.putBlob(Buffer.from(JSON.stringify(manifest)));
      const ref = artifactRef('bundle', parseArtifactRef(blob).sha256);
      await expect(store.getBundle(ref)).rejects.toMatchObject({ code: 'invalid_bundle' });
    }
  });
  it('refuses a tampered manifest file and a tampered member blob', async () => {
    const { store, root } = await openStore();
    const ref = await store.putBundle(subject, [member('a', 'one')]);
    const bundle = await store.getBundle(ref);
    const memberFile = blobFile(root, sha256('one'));
    chmodSync(memberFile, 0o600);
    writeFileSync(memberFile, 'ONE');
    await expect(bundle.member('a')).rejects.toMatchObject({ code: 'corrupt' });
    const manifestFile = blobFile(root, parseArtifactRef(ref).sha256);
    chmodSync(manifestFile, 0o600);
    writeFileSync(manifestFile, '{}');
    await expect(store.getBundle(ref)).rejects.toMatchObject({ code: 'corrupt' });
  });
  it('refuses a missing bundle', async () => {
    const { store } = await openStore();
    await expect(store.getBundle(artifactRef('bundle', sha256('nope')))).rejects.toMatchObject({
      code: 'missing',
    });
  });
});

describe('packs', () => {
  it('locates a pack directory under the root', async () => {
    const { store, root } = await openStore();
    const hex = sha256('pack');
    expect(store.packLocation(artifactRef('pack', hex))).toEqual({
      anchor: root,
      rel: `packs/${hex}`,
    });
    expect(() => store.packLocation(artifactRef('blob', hex))).toThrowError(
      expect.objectContaining({ code: 'invalid_ref' }),
    );
  });
});

describe('run bundle', () => {
  it('publishes and reads typed members; absent members are null', async () => {
    const { store } = await openStore();
    const blob = Buffer.from('file body');
    const ref = await publishRunBundle(store, {
      runId: 'run-9',
      members: [
        member(RUN_MEMBER.answer, 'the answer'),
        { ...member(RUN_MEMBER.mutationManifest, '{"m":1}') },
        { ...member(blobMember(sha256(blob)), 'file body') },
      ],
    });
    const bundle = await store.getBundle(ref);
    expect(bundle.manifest.subject).toEqual({ kind: 'run', id: 'run-9' });
    const view = openRunBundle(bundle);
    expect((await view.answer())!.toString()).toBe('the answer');
    expect((await view.mutationManifest())!.toString()).toBe('{"m":1}');
    expect((await view.blob(sha256(blob)))!.equals(blob)).toBe(true);
    expect(await view.blob(sha256('other'))).toBeNull();
    expect(await view.verifier()).toBeNull();
    expect(await view.apply()).toBeNull();
  });
  it('refuses unknown member names and a blob member whose name is not its hash', async () => {
    const { store } = await openStore();
    await expect(
      publishRunBundle(store, { runId: 'r', members: [member('mystery', 'x')] }),
    ).rejects.toMatchObject({ code: 'invalid_bundle' });
    await expect(
      publishRunBundle(store, {
        runId: 'r',
        members: [member(blobMember(sha256('a')), 'b')],
      }),
    ).rejects.toMatchObject({ code: 'invalid_bundle' });
  });
  it('refuses a member whose bytes changed on disk', async () => {
    const { store, root } = await openStore();
    const ref = await publishRunBundle(store, {
      runId: 'r',
      members: [member(RUN_MEMBER.answer, 'abc')],
    });
    const view = openRunBundle(await store.getBundle(ref));
    const file = blobFile(root, sha256('abc'));
    chmodSync(file, 0o600);
    writeFileSync(file, 'abd');
    await expect(view.answer()).rejects.toMatchObject({ code: 'corrupt' });
  });
});

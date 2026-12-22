import { randomBytes } from 'node:crypto';
import type { FileHandle } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { hashSchema, idSchema } from '@haive/module-benchmarks/contracts';
import { canonicalJson, sha256 } from '@haive/module-benchmarks/pack-codec';
import { visitCredentials } from '@haive/shared/credential-scan';
import {
  ensureDirNoFollow,
  lstatNoFollow,
  openDirNoFollow,
  openFileNoFollow,
  readdirNoFollow,
  removeNoFollow,
  renameNoFollow,
  syncDirectoryNoFollow,
} from '@haive/shared/fs-safe';
import { z } from 'zod';

export type ArtifactKind = 'blob' | 'bundle' | 'pack';
export type ArtifactRefusalCode =
  'secret' | 'too_large' | 'missing' | 'corrupt' | 'invalid_ref' | 'invalid_bundle' | 'unsafe_root';

/** A refusal never carries the refused bytes; the message is display copy, the code is the contract. */
export class ArtifactRefusal extends Error {
  constructor(
    readonly code: ArtifactRefusalCode,
    message?: string,
  ) {
    super(message ?? `Artifact refused: ${code}`);
    this.name = 'ArtifactRefusal';
  }
}

/** `corrupt` for a second name on a blob: what a publisher meets between another's link and unlink, and
 *  what a crash there leaves behind. */
class SecondName extends ArtifactRefusal {
  constructor() {
    super('corrupt');
  }
}
/** How often, and how far apart, a publisher reads such a blob again before it lets the refusal stand. */
export const CLAIM_PAUSES = 500;
export const CLAIM_PAUSE_MS = 10;

export interface ArtifactLimits {
  blobBytes: number;
  manifestBytes: number;
  members: number;
}

export const ARTIFACT_LIMITS: Readonly<ArtifactLimits> = Object.freeze({
  blobBytes: 16 * 1024 * 1024,
  // A member entry is at most about 400 bytes of canonical JSON, so 4096 members need under 1.7 MB.
  manifestBytes: 2 * 1024 * 1024,
  members: 4096,
});

const REF = /^artifact:(blob|bundle|pack):sha256:([a-f0-9]{64})$/;
const MEMBER_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const MEDIA_TYPE = /^[A-Za-z0-9][A-Za-z0-9!#$&^_.+-]*\/[A-Za-z0-9][A-Za-z0-9!#$&^_.+-]*$/;
export const MAX_STAGING_ENTRIES = 65536;

export const artifactRef = (kind: ArtifactKind, sha: string): string => {
  if (!hashSchema.safeParse(sha).success) throw new ArtifactRefusal('invalid_ref');
  return `artifact:${kind}:sha256:${sha}`;
};

export function parseArtifactRef(ref: string): { kind: ArtifactKind; sha256: string } {
  const match = typeof ref === 'string' ? REF.exec(ref) : null;
  if (!match) throw new ArtifactRefusal('invalid_ref');
  return { kind: match[1] as ArtifactKind, sha256: match[2]! };
}

const makeBundleManifestSchema = (limits: ArtifactLimits) =>
  z
    .strictObject({
      schemaVersion: z.literal(1),
      subject: z.strictObject({ kind: z.enum(['run', 'grade']), id: idSchema }),
      members: z
        .array(
          z.strictObject({
            name: z.string().regex(MEMBER_NAME),
            sha256: hashSchema,
            bytes: z.number().int().nonnegative().max(limits.blobBytes),
            mediaType: z.string().max(128).regex(MEDIA_TYPE),
            complete: z.boolean(),
          }),
        )
        .max(limits.members),
    })
    .refine((m) => new Set(m.members.map((x) => x.name)).size === m.members.length, {
      message: 'Duplicate member name',
    });

export const bundleManifestSchema = makeBundleManifestSchema(ARTIFACT_LIMITS);
export type BundleManifest = z.infer<typeof bundleManifestSchema>;

export interface BundleMemberInput {
  name: string;
  bytes: Buffer;
  mediaType: string;
  complete: boolean;
}

export interface Bundle {
  ref: string;
  manifest: BundleManifest;
  /** The member's bytes after a size and hash recheck, or null when the manifest has no such member. */
  member(name: string): Promise<Buffer | null>;
}

const containsSecret = (bytes: Buffer): boolean => {
  // The same view the pack codec scans: latin1, NUL removed so a NUL cannot hide a credential.
  let hit = false;
  visitCredentials(bytes.toString('latin1').replaceAll('\0', ''), () => {
    hit = true;
  });
  return hit;
};

const errnoOf = (err: unknown) => (err as NodeJS.ErrnoException | undefined)?.code;
const blobDir = (hex: string) => `blobs/sha256/${hex.slice(0, 2)}`;
const blobRel = (hex: string) => `${blobDir(hex)}/${hex}`;

type SyncDirectory = (anchor: string, rel: string) => Promise<void>;
export interface ArtifactStoreOptions {
  /** Flushes a directory to disk; injected by tests, `syncDirectoryNoFollow` in production. */
  syncDirectory?: SyncDirectory;
  /** Smaller bounds for a test; production uses `ARTIFACT_LIMITS`, `MAX_STAGING_ENTRIES` and `CLAIM_PAUSES`. */
  limits?: Partial<ArtifactLimits>;
  maxStagingEntries?: number;
  claimPauses?: number;
  /** The wait between two reads of a blob another publisher still holds; injected by tests. */
  claimPause?: () => Promise<unknown>;
}

export class ArtifactStore {
  private readonly manifestSchema: ReturnType<typeof makeBundleManifestSchema>;
  private readonly manifestCodec: { entries: number; jsonBytes: number };

  private constructor(
    readonly root: string,
    private readonly syncDirectory: SyncDirectory,
    private readonly limits: ArtifactLimits,
    private readonly maxStagingEntries: number,
    private readonly claimPauses: number,
    private readonly claimPause: () => Promise<unknown>,
  ) {
    this.manifestSchema = makeBundleManifestSchema(limits);
    // The codec bounds entries per array AND keys per object; a member object has five keys.
    this.manifestCodec = {
      entries: Math.max(limits.members, 8),
      jsonBytes: limits.manifestBytes,
    };
  }

  static async openReadOnly(
    root: string,
    opts: ArtifactStoreOptions = {},
  ): Promise<Pick<ArtifactStore, 'getBlob' | 'getBundle' | 'close'>> {
    const store = await ArtifactStore.openChecked(root, opts);
    return {
      getBlob: store.getBlob.bind(store),
      getBundle: store.getBundle.bind(store),
      close: store.close.bind(store),
    };
  }

  static async open(root: string, opts: ArtifactStoreOptions = {}): Promise<ArtifactStore> {
    const store = await ArtifactStore.openChecked(root, opts);
    for (const dir of ['blobs/sha256', 'staging', 'journal', 'packs'])
      await store.ensureDurableDir(dir);
    return store;
  }

  private static async openChecked(
    root: string,
    opts: ArtifactStoreOptions,
  ): Promise<ArtifactStore> {
    if (typeof root !== 'string' || !path.isAbsolute(root))
      throw new ArtifactRefusal('unsafe_root');
    const absolute = path.resolve(root);
    let held: FileHandle | undefined;
    try {
      held = await openDirNoFollow('/', absolute.slice(1));
      const stat = await held.stat();
      if (!stat.isDirectory() || stat.uid !== process.getuid!() || (stat.mode & 0o077) !== 0)
        throw new ArtifactRefusal('unsafe_root');
    } catch {
      throw new ArtifactRefusal('unsafe_root');
    } finally {
      await held?.close();
    }
    const store = new ArtifactStore(
      absolute,
      opts.syncDirectory ?? syncDirectoryNoFollow,
      { ...ARTIFACT_LIMITS, ...opts.limits },
      opts.maxStagingEntries ?? MAX_STAGING_ENTRIES,
      opts.claimPauses ?? CLAIM_PAUSES,
      opts.claimPause ?? (() => sleep(CLAIM_PAUSE_MS)),
    );
    return store;
  }

  /** Creates the directory and every missing ancestor, flushing the parent of each one it created:
   *  a directory entry that is only in the page cache is lost with its blobs on a power cut. */
  private async ensureDurableDir(rel: string): Promise<void> {
    const parts = rel.split('/');
    for (let i = 1; i <= parts.length; i++) {
      const dir = parts.slice(0, i).join('/');
      if (await lstatNoFollow(this.root, dir, { strict: true })) continue;
      await ensureDirNoFollow(this.root, dir, { mode: 0o700 });
      await this.syncDirectory(this.root, parts.slice(0, i - 1).join('/'));
    }
  }

  /** Nothing is held open between calls; kept so callers have one lifecycle to honour. */
  async close(): Promise<void> {}

  packLocation(ref: string): { anchor: string; rel: string } {
    const parsed = parseArtifactRef(ref);
    if (parsed.kind !== 'pack') throw new ArtifactRefusal('invalid_ref');
    return { anchor: this.root, rel: `packs/${parsed.sha256}` };
  }

  async putBlob(bytes: Buffer): Promise<string> {
    this.assertSize(bytes, this.limits.blobBytes);
    if (containsSecret(bytes)) throw new ArtifactRefusal('secret');
    return this.publishBlob(bytes);
  }

  async getBlob(ref: string): Promise<Buffer> {
    const parsed = parseArtifactRef(ref);
    if (parsed.kind !== 'blob') throw new ArtifactRefusal('invalid_ref');
    return this.readBlob(parsed.sha256, this.limits.blobBytes);
  }

  async putBundle(
    subject: BundleManifest['subject'],
    members: readonly BundleMemberInput[],
  ): Promise<string> {
    if (members.length > this.limits.members) throw new ArtifactRefusal('too_large');
    for (const m of members) this.assertSize(m.bytes, this.limits.blobBytes);
    const manifest = this.manifestSchema.safeParse({
      schemaVersion: 1,
      subject,
      members: [...members]
        .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
        .map((m) => ({
          name: m.name,
          sha256: sha256(m.bytes),
          bytes: m.bytes.length,
          mediaType: m.mediaType,
          complete: m.complete,
        })),
    });
    if (!manifest.success) throw new ArtifactRefusal('invalid_bundle');
    // Every member is scanned before the first write: one hit refuses the whole bundle.
    for (const m of members) if (containsSecret(m.bytes)) throw new ArtifactRefusal('secret');
    let manifestBytes: Buffer;
    try {
      manifestBytes = Buffer.from(canonicalJson(manifest.data, this.manifestCodec));
    } catch {
      throw new ArtifactRefusal('too_large');
    }
    this.assertSize(manifestBytes, this.limits.manifestBytes);
    for (const m of members) await this.publishBlob(m.bytes);
    await this.publishBlob(manifestBytes);
    return artifactRef('bundle', sha256(manifestBytes));
  }

  async getBundle(ref: string): Promise<Bundle> {
    const parsed = parseArtifactRef(ref);
    if (parsed.kind !== 'bundle') throw new ArtifactRefusal('invalid_ref');
    const raw = await this.readBlob(parsed.sha256, this.limits.manifestBytes);
    let manifest: BundleManifest;
    try {
      const value: unknown = JSON.parse(raw.toString('utf8'));
      manifest = this.manifestSchema.parse(value);
      if (canonicalJson(manifest, this.manifestCodec) !== raw.toString('utf8'))
        throw new Error('not canonical');
    } catch {
      throw new ArtifactRefusal('invalid_bundle');
    }
    return {
      ref,
      manifest,
      member: async (name) => {
        const entry = manifest.members.find((m) => m.name === name);
        if (!entry) return null;
        const data = await this.readBlob(entry.sha256, this.limits.blobBytes);
        if (data.length !== entry.bytes) throw new ArtifactRefusal('corrupt');
        return data;
      },
    };
  }

  /** Removes orphan staging files, which also repairs a crash between link and unlink (the blob
   *  then has one name again). Run it at start, before writers use the root. */
  async recover(): Promise<number> {
    const entries = await readdirNoFollow(this.root, 'staging', {
      strict: true,
      strictNames: true,
      maxEntries: this.maxStagingEntries,
    });
    let removed = 0;
    for (const entry of entries ?? []) {
      await removeNoFollow(this.root, `staging/${entry.name}`, { recursive: true });
      removed++;
    }
    await this.syncDirectory(this.root, 'staging');
    return removed;
  }

  private assertSize(bytes: Buffer, limit: number): void {
    if (!Buffer.isBuffer(bytes)) throw new ArtifactRefusal('invalid_bundle');
    if (bytes.length > limit) throw new ArtifactRefusal('too_large');
  }

  /** Reads a blob under every revalidation: a regular file, one name, within the bound, matching hash. */
  private async readBlob(hex: string, maxBytes: number): Promise<Buffer> {
    const rel = blobRel(hex);
    let info;
    try {
      info = await lstatNoFollow(this.root, rel, { strict: true });
    } catch {
      throw new ArtifactRefusal('corrupt');
    }
    if (!info) throw new ArtifactRefusal('missing');
    if (info.kind !== 'file' || info.stats.size > maxBytes) throw new ArtifactRefusal('corrupt');
    if (info.stats.nlink !== 1) throw new SecondName();
    let fh: FileHandle | null;
    try {
      fh = await openFileNoFollow(this.root, rel, 'read', { strict: true });
    } catch {
      throw new ArtifactRefusal('corrupt');
    }
    if (!fh) throw new ArtifactRefusal('corrupt');
    let data: Buffer;
    try {
      const stat = await fh.stat();
      if (!stat.isFile() || stat.nlink === 0 || stat.size > maxBytes)
        throw new ArtifactRefusal('corrupt');
      if (stat.nlink !== 1) throw new SecondName();
      data = Buffer.allocUnsafe(stat.size);
      let filled = 0;
      while (filled < data.length) {
        const { bytesRead } = await fh.read(data, filled, data.length - filled, filled);
        if (bytesRead === 0) break;
        filled += bytesRead;
      }
      if (filled !== data.length) throw new ArtifactRefusal('corrupt');
    } catch (err) {
      if (err instanceof ArtifactRefusal) throw err;
      throw new ArtifactRefusal('corrupt');
    } finally {
      await fh.close();
    }
    if (sha256(data) !== hex) throw new ArtifactRefusal('corrupt');
    return data;
  }

  private async existingMatches(hex: string, bytes: Buffer): Promise<boolean> {
    for (let pauses = 0; ; pauses++) {
      try {
        const existing = await this.readBlob(hex, bytes.length);
        if (!existing.equals(bytes)) throw new ArtifactRefusal('corrupt');
        return true;
      } catch (err) {
        if (err instanceof ArtifactRefusal && err.code === 'missing') return false;
        // `renameNoFollow` claims a name by link then unlink: a live publisher of the same bytes drops
        // its second name at once.
        if (!(err instanceof SecondName) || pauses >= this.claimPauses) throw err;
        await this.claimPause();
      }
    }
  }

  /** Flushes the blob's directory and each ancestor up to the root. `ensureDurableDir` skips a
   *  directory that exists, so a parent flush an earlier attempt failed is redone here. */
  private async syncBlobChain(hex: string): Promise<void> {
    const parts = blobDir(hex).split('/');
    for (let i = parts.length; i >= 0; i--) {
      await this.syncDirectory(this.root, parts.slice(0, i).join('/'));
    }
  }

  private async publishBlob(bytes: Buffer): Promise<string> {
    const hex = sha256(bytes);
    const ref = artifactRef('blob', hex);
    if (await this.existingMatches(hex, bytes)) {
      // An earlier attempt may have renamed the blob and then failed a flush: redo them before
      // accepting the name, so a retry never reports a blob whose entry is not yet durable.
      await this.syncBlobChain(hex);
      return ref;
    }
    const staging = `staging/${randomBytes(12).toString('hex')}`;
    let renamed = false;
    try {
      const fh = await openFileNoFollow(this.root, staging, 'create-exclusive', {
        fileMode: 0o600,
      });
      try {
        await fh.writeFile(bytes);
        await fh.sync();
        await fh.chmod(0o400);
      } finally {
        await fh.close();
      }
      await this.ensureDurableDir(blobDir(hex));
      try {
        await renameNoFollow(this.root, staging, blobRel(hex), { noReplace: true });
        renamed = true;
      } catch (err) {
        if (errnoOf(err) !== 'EEXIST') throw err;
        // A concurrent or stale publisher won the name: accept it only with identical bytes.
        if (!(await this.existingMatches(hex, bytes))) throw err;
      }
      await this.syncBlobChain(hex);
      await this.syncDirectory(this.root, 'staging');
    } finally {
      if (!renamed) await removeNoFollow(this.root, staging).catch(() => false);
    }
    return ref;
  }
}

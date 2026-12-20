import path from 'node:path';
import { z } from 'zod';
import type { ObjectRef, Pack, PackManifest } from '@haive/module-benchmarks/contracts';
import { parseStrictJson, sealManifest, validatePack } from '@haive/module-benchmarks/pack-codec';
import { lstatNoFollow, readdirNoFollow, type FileIdentity } from '@haive/shared/fs-safe';
import {
  AuthoringRefusal,
  checkedDirIdentity,
  newPathParts,
  removeCheckedEmptyDir,
} from './authoring-shared.js';
import { getObject, putObject, readObject } from './manifest-inputs.js';
import { publishPack } from './publish-pack.js';
import { loadVerificationSource, VerificationSourceRefusal } from './verification-source.js';

export interface KeyVerificationInput {
  /** The validated input pack; never modified. */
  pack: Pack;
  /** Absolute path of the `--section` file: `{ plan, reference }`. */
  sectionFile: string;
  /** The id the correction entry's reason names. */
  author: string;
  /** Its UTC day dates the correction entry. */
  now: Date;
  /** Absolute path of the new pack directory: absent or an empty directory, outside `repoRoot`. */
  out: string;
  repoRoot: string;
  /** Read bound of the section file; defaults to `SECTION_MAX_BYTES`. */
  sectionMaxBytes?: number;
}

/** The production read bound of the `--section` file. */
export const SECTION_MAX_BYTES = 512 * 1024;

/** Hashes only; never plan, test, overlay, hidden or key text. */
export interface KeyVerificationReport {
  packId: string;
  keyHash: string;
  previousKeyHash: string;
  planSha256: string;
  verifierHash: string;
}

const SAFE_NAME = /^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/;
const sectionSchema = z.strictObject({
  plan: z.record(z.string(), z.unknown()),
  reference: z.null().or(z.strictObject({ overlay: z.record(z.string(), z.string()) })),
});
const logSchema = z.array(
  z.strictObject({
    date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
    reason: z.string().min(1),
    previousKeyHash: z.string().regex(/^[0-9a-f]{64}$/),
  }),
);

/** Every `{sha256, bytes}` node of the manifest (same generic walk as the codec's private one). */
function referencedHashes(manifest: PackManifest): Set<string> {
  const hashes = new Set<string>();
  const visit = (value: unknown) => {
    if (!value || typeof value !== 'object') return;
    if ('sha256' in value && 'bytes' in value) {
      hashes.add((value as ObjectRef).sha256);
      return;
    }
    Object.values(value).forEach(visit);
  };
  visit(manifest);
  return hashes;
}

/**
 * Every failure maps to a fixed code. A caught error is never logged, wrapped or rethrown: its
 * message may quote section or key text.
 */
export async function writeKeyVerification(
  input: KeyVerificationInput,
): Promise<KeyVerificationReport> {
  const { pack } = input;
  const parts = await newPathParts(input.out, input.repoRoot, {
    inside: 'out_inside_repo',
    unusable: 'out_unusable',
  });
  if (!SAFE_NAME.test(parts.name)) throw new AuthoringRefusal('out_unusable');
  let emptyDir: FileIdentity | null = null;
  const leaf = await lstatNoFollow(parts.parent, parts.name, { bigint: true }).catch(() => {
    throw new AuthoringRefusal('out_unusable');
  });
  if (leaf) {
    if (leaf.kind !== 'directory') throw new AuthoringRefusal('out_not_empty');
    const entries = await readdirNoFollow(parts.parent, parts.name).catch(() => {
      throw new AuthoringRefusal('out_not_empty');
    });
    if (!entries || entries.length) throw new AuthoringRefusal('out_not_empty');
    emptyDir = checkedDirIdentity(leaf);
  }

  let bytes: Buffer;
  try {
    bytes = (
      await readObject(
        path.dirname(input.sectionFile),
        path.basename(input.sectionFile),
        input.sectionMaxBytes ?? SECTION_MAX_BYTES,
      )
    ).data;
  } catch {
    throw new AuthoringRefusal('section_unreadable');
  }
  let section: z.infer<typeof sectionSchema>;
  try {
    section = sectionSchema.parse(parseStrictJson(bytes));
  } catch {
    throw new AuthoringRefusal('section_invalid');
  }

  let tests: Record<string, unknown>;
  let log: z.infer<typeof logSchema>;
  try {
    const rawTests = getObject(pack.objects, pack.manifest.key.tests);
    if (!rawTests || typeof rawTests !== 'object' || Array.isArray(rawTests))
      throw new Error('tests');
    tests = rawTests as Record<string, unknown>;
    log = logSchema.parse(getObject(pack.objects, pack.manifest.key.correctionLog));
  } catch {
    throw new AuthoringRefusal('pack_invalid');
  }
  const replaced = Object.hasOwn(tests, 'verification');

  let next: Pack;
  try {
    const objects = new Map(pack.objects);
    let testsRef: ObjectRef;
    let logRef: ObjectRef;
    try {
      testsRef = putObject(objects, { ...tests, verification: section });
      logRef = putObject(objects, [
        ...log,
        {
          date: input.now.toISOString().slice(0, 10),
          reason: `verification plan ${replaced ? 'replaced' : 'added'} by ${input.author}`,
          previousKeyHash: pack.manifest.keyHash,
        },
      ]);
    } catch {
      throw new AuthoringRefusal('section_invalid');
    }
    const manifest = sealManifest({
      ...pack.manifest,
      key: { ...pack.manifest.key, tests: testsRef, correctionLog: logRef },
    });
    const wanted = referencedHashes(manifest);
    const kept = new Map([...objects].filter(([hash]) => wanted.has(hash)));
    next = validatePack({ manifest, objects: kept });
    if (next.manifest.inputHash !== pack.manifest.inputHash) throw new Error('input');
  } catch (err) {
    if (err instanceof AuthoringRefusal) throw err;
    throw new AuthoringRefusal('pack_invalid');
  }

  let source: ReturnType<typeof loadVerificationSource>;
  try {
    source = loadVerificationSource(next);
  } catch (err) {
    if (err instanceof VerificationSourceRefusal) throw new AuthoringRefusal(err.code, err.detail);
    throw new AuthoringRefusal('pack_invalid');
  }

  try {
    if (emptyDir) await removeCheckedEmptyDir(parts.parent, parts.name, emptyDir);
    await publishPack(next, parts, { private: true });
  } catch {
    throw new AuthoringRefusal('out_publish_failed');
  }
  return {
    packId: next.manifest.packId,
    keyHash: next.manifest.keyHash,
    previousKeyHash: pack.manifest.keyHash,
    planSha256: source.planSha256,
    verifierHash: source.verifierHash,
  };
}

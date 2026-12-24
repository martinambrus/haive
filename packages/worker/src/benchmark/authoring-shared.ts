import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { BigIntStats, Stats } from 'node:fs';
import type { VerificationInvalidDetail } from './verification-source.js';
import {
  openDirNoFollow,
  removeEmptyDirectoryIfNoFollow,
  type EntryInfo,
  type FileIdentity,
} from '@haive/shared/fs-safe';

/** The fixed codes of `bench key-verification`, `bench verify-canary`, `bench key-plan-refs` and `bench key-calibration` (exit 3, `{"result":"refused","code"}`). */
export const AUTHORING_REFUSAL_CODES = [
  'section_unreadable',
  'section_invalid',
  'corpus_unreadable',
  'corpus_invalid',
  'policy_unreadable',
  'policy_invalid',
  'pack_invalid',
  'verification_missing',
  'verification_invalid',
  'verification_image_mismatch',
  'verification_hidden_mismatch',
  'verification_overlay_conflict',
  'verification_vendor_mismatch',
  'verification_runtime_vendor_mismatch',
  'out_inside_repo',
  'out_not_empty',
  'out_unusable',
  'out_publish_failed',
  'reference_absent',
  'unit_unknown',
  'unit_not_isolated',
  'install_invalid',
  'docker_unavailable',
  'image_absent',
  'vendor_mismatch',
  'detail_inside_repo',
  'detail_unusable',
  'scratch_inside_repo',
  'scratch_unusable',
  'map_unreadable',
  'map_invalid',
  'unit_not_plan',
  'ref_unmapped',
  'uuid_not_shown',
  'root_not_target',
  'controls_changed',
  'judge_evidence_truncated',
  'judge_evidence_unavailable',
] as const;
export type AuthoringRefusalCode = (typeof AUTHORING_REFUSAL_CODES)[number];

/** The code is the contract; the message is the code and never carries pack, plan, key or repository text. */
export class AuthoringRefusal extends Error {
  constructor(
    readonly code: AuthoringRefusalCode,
    readonly detail?: VerificationInvalidDetail | { unit: string; cause: string },
  ) {
    super(`Authoring refused: ${code}`);
    this.name = 'AuthoringRefusal';
  }
}

/** The repository checkout this code runs from (same value as `DEFAULT_SOURCE_ANCHOR` in contestant-composition.ts). */
export const CHECKOUT_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../../../..',
);

/**
 * Splits the new absolute path `target` into its parent and leaf after proving it lies outside
 * `repoRoot` (neither inside it nor around it) and that its parent exists as a directory no link
 * crosses, so the lexical comparison with the repository root is the real one. Reads nothing of
 * the leaf: the caller decides what an existing leaf means.
 */
export async function newPathParts(
  target: string,
  repoRoot: string,
  codes: { inside: AuthoringRefusalCode; unusable: AuthoringRefusalCode },
): Promise<{ parent: string; name: string }> {
  const abs = path.resolve(target);
  const root = path.resolve(repoRoot);
  if (abs === root || abs.startsWith(`${root}${path.sep}`) || root.startsWith(`${abs}${path.sep}`))
    throw new AuthoringRefusal(codes.inside);
  const parent = path.dirname(abs);
  const name = path.basename(abs);
  try {
    // A link in any component, a missing parent or a parent that is not a directory throws.
    const held = await openDirNoFollow('/', parent.slice(1));
    await held.close();
  } catch {
    throw new AuthoringRefusal(codes.unusable);
  }
  return { parent, name };
}

/** The identity of an empty `--out` directory a write found at its check (`lstatNoFollow` with `bigint`). */
export function checkedDirIdentity(leaf: EntryInfo<Stats | BigIntStats>): FileIdentity {
  const { dev, ino } = leaf.stats as BigIntStats;
  return { dev, ino };
}

/**
 * Removes the empty `--out` directory checked earlier, only while that leaf is still the directory
 * `identity` names. A file or directory that replaced it meanwhile is kept and the write throws
 * instead of deleting it.
 */
export async function removeCheckedEmptyDir(
  parent: string,
  name: string,
  identity: FileIdentity,
): Promise<void> {
  if ((await removeEmptyDirectoryIfNoFollow(parent, name, identity)) === 'kept')
    throw new Error('The checked output directory changed before the write');
}

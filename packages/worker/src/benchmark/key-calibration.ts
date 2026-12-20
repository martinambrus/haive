import path from 'node:path';
import { z } from 'zod';
import type { ObjectRef, Pack, PackManifest } from '@haive/module-benchmarks/contracts';
import {
  checkPackGraderReadiness,
  gradingRubricSchema,
  readGradingKey,
} from '@haive/module-benchmarks/graders';
import { checkPackCaptureReadiness } from '@haive/module-benchmarks/pack-admission';
import {
  calibrationUnit,
  materializeUnit,
  parseControlCorpus,
  readControlCorpus,
  type ControlCorpus,
} from '@haive/module-benchmarks/judge';
import {
  assertSafeData,
  canonicalJson,
  parseStrictJson,
  sealManifest,
  sha256,
  validatePack,
} from '@haive/module-benchmarks/pack-codec';
import { lstatNoFollow, readdirNoFollow, type FileIdentity } from '@haive/shared/fs-safe';
import {
  AuthoringRefusal,
  checkedDirIdentity,
  newPathParts,
  removeCheckedEmptyDir,
} from './authoring-shared.js';
import { judgingPolicySchema, type JudgingPolicy } from './judging-policy.js';
import { getObject, putObject, readObject } from './manifest-inputs.js';
import { publishPack } from './publish-pack.js';

/** Production link-free read bound of the authored corpus: 512 KiB. */
export const CORPUS_MAX_BYTES = 512 * 1024;
/** Production link-free read bound of an optional judging policy: 512 KiB. */
export const POLICY_MAX_BYTES = 512 * 1024;

export interface KeyCalibrationInput {
  /** The input pack is never modified. */
  pack: Pack;
  corpusFile: string;
  judgingPolicyFile?: string;
  author: string;
  now: Date;
  /** Absolute, absent or empty output directory outside the checkout. */
  out: string;
  repoRoot: string;
  corpusMaxBytes?: number;
  policyMaxBytes?: number;
}

/** Hashes, pack identity and counts only; no authored corpus or criterion text. */
export interface KeyCalibrationReport {
  packId: string;
  inputHash: string;
  previousKeyHash: string;
  keyHash: string;
  corpusHash: string;
  units: number;
  controls: number;
}

const SAFE_NAME = /^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/;
const logSchema = z.array(
  z.strictObject({
    date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
    reason: z.string().min(1),
    previousKeyHash: z.string().regex(/^[0-9a-f]{64}$/),
  }),
);
const record = (value: unknown): Record<string, unknown> => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('record');
  return value as Record<string, unknown>;
};

/** Every manifest reference counts: an old key object may also be an input object. */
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
 * Mechanical authoring only. Every data/grader/filesystem error becomes a fixed refusal code;
 * caught messages may contain authored private text and are never logged or rethrown.
 */
export async function writeKeyCalibration(
  input: KeyCalibrationInput,
): Promise<KeyCalibrationReport> {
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

  let policy: JudgingPolicy | undefined;
  if (input.judgingPolicyFile !== undefined) {
    let bytes: Buffer;
    try {
      bytes = (
        await readObject(
          path.dirname(input.judgingPolicyFile),
          path.basename(input.judgingPolicyFile),
          input.policyMaxBytes ?? POLICY_MAX_BYTES,
        )
      ).data;
    } catch {
      throw new AuthoringRefusal('policy_unreadable');
    }
    try {
      policy = judgingPolicySchema.parse(parseStrictJson(bytes));
    } catch {
      throw new AuthoringRefusal('policy_invalid');
    }
  }
  const corpusOptions = policy ? { ...policy.corpus, judge: policy.judgeOptions } : {};
  let bytes: Buffer;
  try {
    bytes = (
      await readObject(
        path.dirname(input.corpusFile),
        path.basename(input.corpusFile),
        input.corpusMaxBytes ?? CORPUS_MAX_BYTES,
      )
    ).data;
  } catch {
    throw new AuthoringRefusal('corpus_unreadable');
  }
  let corpus: ControlCorpus;
  let corpusHash: string;
  try {
    corpus = parseControlCorpus(parseStrictJson(bytes), corpusOptions);
    assertSafeData(corpus);
    corpusHash = sha256(canonicalJson(corpus));
  } catch {
    throw new AuthoringRefusal('corpus_invalid');
  }

  let tests: Record<string, unknown>;
  let controls: Record<string, unknown>;
  let log: z.infer<typeof logSchema>;
  let grading: z.infer<typeof gradingRubricSchema>;
  try {
    validatePack(pack);
    tests = record(getObject(pack.objects, pack.manifest.key.tests));
    controls = record(tests.controls);
    log = logSchema.parse(getObject(pack.objects, pack.manifest.key.correctionLog));
    grading = gradingRubricSchema.parse(
      record(getObject(pack.objects, pack.manifest.key.rubric)).grading,
    );
  } catch {
    throw new AuthoringRefusal('pack_invalid');
  }
  for (const unitId of Object.keys(corpus.units)) {
    if (
      !pack.manifest.inputs.fixtures.some((f) => f.unitId === unitId) ||
      !Object.hasOwn(grading.units, unitId)
    )
      throw new AuthoringRefusal('unit_unknown');
  }
  try {
    readGradingKey(pack);
    if (
      !checkPackCaptureReadiness(pack).runnable ||
      !checkPackGraderReadiness(pack, policy?.graderOptions).graderReady
    )
      throw new Error('input');
  } catch {
    throw new AuthoringRefusal('pack_invalid');
  }

  let next: Pack;
  try {
    const objects = new Map(pack.objects);
    const testsRef = putObject(objects, {
      ...tests,
      controls: { ...controls, calibration: corpus },
    });
    const logRef = putObject(objects, [
      ...log,
      {
        date: input.now.toISOString().slice(0, 10),
        reason: `calibration corpus ${Object.hasOwn(controls, 'calibration') ? 'replaced' : 'added'} by ${input.author}`,
        previousKeyHash: pack.manifest.keyHash,
      },
    ]);
    const manifest = sealManifest({
      ...pack.manifest,
      key: { ...pack.manifest.key, tests: testsRef, correctionLog: logRef },
    });
    const wanted = referencedHashes(manifest);
    next = validatePack({
      manifest,
      objects: new Map([...objects].filter(([hash]) => wanted.has(hash))),
    });
    if (
      next.manifest.inputHash !== pack.manifest.inputHash ||
      next.manifest.keyHash === pack.manifest.keyHash
    )
      throw new Error('identity');
    readGradingKey(next);
  } catch {
    throw new AuthoringRefusal('pack_invalid');
  }
  try {
    const sealed = readControlCorpus(next, corpusOptions);
    if (
      !sealed ||
      !checkPackCaptureReadiness(next).runnable ||
      !checkPackGraderReadiness(next, policy?.graderOptions).graderReady
    )
      throw new Error('output');
    const nextKey = readGradingKey(next);
    for (const unitId of Object.keys(sealed.units))
      materializeUnit(nextKey, unitId, calibrationUnit(sealed, unitId), policy?.graderOptions);
  } catch {
    throw new AuthoringRefusal('controls_changed');
  }

  try {
    if (emptyDir) await removeCheckedEmptyDir(parts.parent, parts.name, emptyDir);
    await publishPack(next, parts, { private: true });
  } catch {
    throw new AuthoringRefusal('out_publish_failed');
  }
  return {
    packId: next.manifest.packId,
    inputHash: next.manifest.inputHash,
    previousKeyHash: pack.manifest.keyHash,
    keyHash: next.manifest.keyHash,
    corpusHash,
    units: Object.keys(corpus.units).length,
    controls: Object.values(corpus.units).reduce((sum, unit) => sum + unit.controls.length, 0),
  };
}

import { z } from 'zod';
import type { ObjectRef, Pack, PackManifest } from '@haive/module-benchmarks/contracts';
import {
  checkPackGraderReadiness,
  gradingRubricSchema,
  readGradingKey,
} from '@haive/module-benchmarks/graders';
import {
  calibrationUnit,
  materializeUnit,
  readControlCorpus,
  type ControlCorpus,
} from '@haive/module-benchmarks/judge';
import { parseStrictJson, sealManifest, validatePack } from '@haive/module-benchmarks/pack-codec';
import { isPlanNodeId, stripNodeRefPrefix } from '@haive/shared/plan';
import { lstatNoFollow, readdirNoFollow, type FileIdentity } from '@haive/shared/fs-safe';
import {
  AuthoringRefusal,
  checkedDirIdentity,
  newPathParts,
  removeCheckedEmptyDir,
} from './authoring-shared.js';
import { getObject, putObject, readHostFile } from './manifest-inputs.js';
import { decodePreparation } from './preparation-payload.js';
import { publishPack } from './publish-pack.js';

export interface KeyPlanRefsInput {
  /** The validated input pack; never modified. */
  pack: Pack;
  /** Absolute path of the `--map` file: `{ version: 1, units: { <unitId>: { <rubricRef>: <uuid> } } }`. */
  mapFile: string;
  /** The id the correction entry's reason names. */
  author: string;
  /** Its UTC day dates the correction entry. */
  now: Date;
  /** Absolute path of the new pack directory: absent or an empty directory, outside `repoRoot`. */
  out: string;
  repoRoot: string;
  /** Read bound of the map file; defaults to `MAP_MAX_BYTES`. */
  mapMaxBytes?: number;
}

/** The production read bound of the `--map` file. */
export const MAP_MAX_BYTES = 64 * 1024;

/** Hashes and counts only; never rubric, control or node text. */
export interface KeyPlanRefsReport {
  keyHash: string;
  previousKeyHash: string;
  inputHash: string;
  units: number;
  refsRebound: number;
  versionsChanged: number;
  controlOpsRewritten: number;
}

const SAFE_NAME = /^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/;
const mapSchema = z.strictObject({
  version: z.literal(1),
  units: z.record(z.string(), z.record(z.string().min(1), z.string().refine(isPlanNodeId))),
});
const logSchema = z.array(
  z.strictObject({
    date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
    reason: z.string().min(1),
    previousKeyHash: z.string().regex(/^[0-9a-f]{64}$/),
  }),
);
const record = (value: unknown): Record<string, unknown> => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('object');
  return value as Record<string, unknown>;
};
const REF_FIELDS = ['nodeRef', 'parentRef', 'fromRef', 'toRef'] as const;

/** Every `{sha256, bytes}` node of the manifest (same generic walk as key-verification). */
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
 * Rebinds the ref fields of a control patch's ops (`nodeRef`, `parentRef`, `fromRef`, `toRef`) whose
 * `node:`-stripped value is a key of `refs`, and the `expectedVersion` of an upsert or delete whose
 * ref was an `existing` key at exactly its old version. An edit of the root (`rootRef`, or `self`) that
 * gave no version because `existing` lacked the root gets the captured one. Anything else, including an
 * answer that is not `{ ops: [...] }`, is returned as it is. `rewritten` counts the ops that changed.
 */
export function rewriteControlAnswer(
  answer: unknown,
  refs: Readonly<Record<string, string>>,
  oldExisting: Readonly<Record<string, number>>,
  newVersions: Readonly<Record<string, number>>,
  rootRef: string,
): { answer: any; rewritten: number } {
  if (!answer || typeof answer !== 'object' || !Array.isArray((answer as { ops?: unknown }).ops))
    return { answer, rewritten: 0 };
  let rewritten = 0;
  const ops = (answer as { ops: unknown[] }).ops.map((raw) => {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return raw;
    const op = { ...raw } as Record<string, unknown>;
    const original = op.nodeRef;
    let changed = false;
    for (const field of REF_FIELDS) {
      const value = op[field];
      if (typeof value !== 'string') continue;
      const bare = stripNodeRefPrefix(value);
      if (Object.hasOwn(refs, bare)) {
        op[field] = refs[bare];
        changed = true;
      }
    }
    const bare = typeof original === 'string' ? stripNodeRefPrefix(original) : null;
    const was = bare === 'self' ? rootRef : bare;
    if (
      (op.op === 'upsert' || op.op === 'delete') &&
      was !== null &&
      (Object.hasOwn(oldExisting, was) || was === rootRef) &&
      op.expectedVersion === oldExisting[was]
    ) {
      const next = newVersions[refs[was]!];
      if (next !== undefined && next !== op.expectedVersion) {
        op.expectedVersion = next;
        changed = true;
      }
    }
    if (changed) rewritten++;
    return op;
  });
  return { answer: { ...answer, ops }, rewritten };
}

/**
 * Every failure maps to a fixed code. A caught error is never logged, wrapped or rethrown: its
 * message may quote rubric, control or node text.
 */
export async function writeKeyPlanRefs(input: KeyPlanRefsInput): Promise<KeyPlanRefsReport> {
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
    bytes = (await readHostFile(input.mapFile, input.mapMaxBytes ?? MAP_MAX_BYTES)).data;
  } catch {
    throw new AuthoringRefusal('map_unreadable');
  }
  let map: z.infer<typeof mapSchema>;
  try {
    map = mapSchema.parse(parseStrictJson(bytes));
    if (!Object.keys(map.units).length) throw new Error('units');
    for (const refs of Object.values(map.units)) {
      const uuids = Object.values(refs).map((uuid) => uuid.toLowerCase());
      if (new Set(uuids).size !== uuids.length) throw new Error('duplicate');
    }
  } catch {
    throw new AuthoringRefusal('map_invalid');
  }

  let rubric: Record<string, unknown>;
  let tests: Record<string, unknown>;
  let ideals: Record<string, unknown>;
  let log: z.infer<typeof logSchema>;
  let grading: z.infer<typeof gradingRubricSchema>;
  let corpus: ControlCorpus | null;
  try {
    rubric = record(getObject(pack.objects, pack.manifest.key.rubric));
    tests = record(getObject(pack.objects, pack.manifest.key.tests));
    ideals = record(getObject(pack.objects, pack.manifest.key.ideals));
    log = logSchema.parse(getObject(pack.objects, pack.manifest.key.correctionLog));
    grading = gradingRubricSchema.parse(rubric.grading);
    if (!checkPackGraderReadiness(pack).graderReady) throw new Error('input');
    corpus = readControlCorpus(pack);
  } catch {
    throw new AuthoringRefusal('pack_invalid');
  }

  let next: Pack;
  const counts = { units: 0, refsRebound: 0, versionsChanged: 0, controlOpsRewritten: 0 };
  try {
    const units = { ...record(record(rubric.grading).units) };
    const coverage = { ...record(record(tests.controls).coverage) };
    const nextIdeals = { ...ideals };
    const calibration = corpus ? { ...corpus.units } : null;
    const inputKey = corpus ? readGradingKey(pack) : null;
    for (const [unitId, refs] of Object.entries(map.units)) {
      const fixture = pack.manifest.inputs.fixtures.find((f) => f.unitId === unitId);
      if (!fixture || !Object.hasOwn(grading.units, unitId))
        throw new AuthoringRefusal('unit_unknown');
      const unit = grading.units[unitId]!;
      if (unit.kind !== 'plan' || !unit.plan) throw new AuthoringRefusal('unit_not_plan');
      const wanted = new Set([unit.plan.parentRef, ...Object.keys(unit.plan.existing)]);
      const keys = Object.keys(refs);
      if ([...wanted].some((ref) => !Object.hasOwn(refs, ref)))
        throw new AuthoringRefusal('ref_unmapped');
      if (keys.some((ref) => !wanted.has(ref))) throw new AuthoringRefusal('map_invalid');

      let plan: ReturnType<typeof capturedPlan>;
      try {
        plan = capturedPlan(pack, fixture.preparation);
      } catch {
        throw new AuthoringRefusal('pack_invalid');
      }
      for (const uuid of Object.values(refs))
        if (!plan.shown.has(uuid)) throw new AuthoringRefusal('uuid_not_shown');
      if (refs[unit.plan.parentRef] !== plan.targetId)
        throw new AuthoringRefusal('root_not_target');

      if (plan.versions.size !== plan.shown.size) throw new AuthoringRefusal('pack_invalid');
      // Every shown node, not only those the rubric names: a patch may link to any ref its prompt gives.
      const newExisting: Record<string, number> = Object.fromEntries(plan.versions);
      for (const ref of Object.keys(unit.plan.existing)) {
        const version = plan.versions.get(refs[ref]!);
        if (version === undefined) throw new AuthoringRefusal('pack_invalid');
        if (version !== unit.plan.existing[ref]) counts.versionsChanged++;
      }
      const rawUnit = record(units[unitId]);
      units[unitId] = {
        ...rawUnit,
        plan: {
          ...record(rawUnit.plan),
          parentRef: refs[unit.plan.parentRef],
          existing: newExisting,
        },
      };
      const control = record(coverage[unitId]);
      const idealCase = record(control.ideal);
      const hardCase = record(control.hardTrapMiss);
      const rewrite = (answer: unknown) =>
        rewriteControlAnswer(answer, refs, unit.plan!.existing, newExisting, unit.plan!.parentRef);
      let calibrationRewritten = 0;
      if (corpus && calibration && Object.hasOwn(corpus.units, unitId)) {
        // The input's calibration answers must materialize before, so a failure afterwards is ours.
        materializeUnit(inputKey!, unitId, calibrationUnit(corpus, unitId));
        const calUnit = corpus.units[unitId]!;
        calibration[unitId] = {
          ...calUnit,
          controls: calUnit.controls.map((c) => {
            const got = rewrite(c.answer);
            calibrationRewritten += got.rewritten;
            return { ...c, answer: got.answer };
          }),
        };
      }
      const ideal = rewrite(idealCase.answer);
      const hard = rewrite(hardCase.answer);
      coverage[unitId] = {
        ...control,
        ideal: { ...idealCase, answer: ideal.answer },
        hardTrapMiss: { ...hardCase, answer: hard.answer },
      };
      // The readiness oracle grades `ideals[unitId]` and requires it to equal the control's ideal answer.
      nextIdeals[unitId] = rewrite(ideals[unitId]).answer;
      counts.units++;
      counts.refsRebound += keys.length;
      counts.controlOpsRewritten += ideal.rewritten + hard.rewritten + calibrationRewritten;
    }

    const objects = new Map(pack.objects);
    const rubricRef = putObject(objects, {
      ...rubric,
      grading: { ...record(rubric.grading), units },
    });
    const testsRef = putObject(objects, {
      ...tests,
      controls: {
        ...record(tests.controls),
        coverage,
        ...(corpus && calibration ? { calibration: { ...corpus, units: calibration } } : {}),
      },
    });
    const idealsRef = putObject(objects, nextIdeals);
    const logRef = putObject(objects, [
      ...log,
      {
        date: input.now.toISOString().slice(0, 10),
        reason: `plan refs rebound to captured node ids by ${input.author}`,
        previousKeyHash: pack.manifest.keyHash,
      },
    ]);
    const manifest = sealManifest({
      ...pack.manifest,
      key: {
        ...pack.manifest.key,
        rubric: rubricRef,
        tests: testsRef,
        ideals: idealsRef,
        correctionLog: logRef,
      },
    });
    const kept = referencedHashes(manifest);
    next = validatePack({
      manifest,
      objects: new Map([...objects].filter(([hash]) => kept.has(hash))),
    });
    if (next.manifest.inputHash !== pack.manifest.inputHash) throw new Error('input');
    readGradingKey(next);
  } catch (err) {
    if (err instanceof AuthoringRefusal) throw err;
    throw new AuthoringRefusal('pack_invalid');
  }

  let ready: ReturnType<typeof checkPackGraderReadiness>;
  try {
    ready = checkPackGraderReadiness(next);
  } catch {
    throw new AuthoringRefusal('controls_changed');
  }
  try {
    const sealed = readControlCorpus(next);
    if (sealed) {
      const key = readGradingKey(next);
      for (const unitId of Object.keys(map.units))
        if (Object.hasOwn(sealed.units, unitId))
          materializeUnit(key, unitId, calibrationUnit(sealed, unitId));
    }
  } catch {
    throw new AuthoringRefusal('controls_changed');
  }
  if (!ready.graderReady || !ready.units.every((u) => u.ready))
    throw new AuthoringRefusal('controls_changed');

  try {
    if (emptyDir) await removeCheckedEmptyDir(parts.parent, parts.name, emptyDir);
    await publishPack(next, parts, { private: true });
  } catch {
    throw new AuthoringRefusal('out_publish_failed');
  }
  return {
    keyHash: next.manifest.keyHash,
    previousKeyHash: pack.manifest.keyHash,
    inputHash: next.manifest.inputHash,
    ...counts,
  };
}

/** The shown plan of a fixture: the ids of its nodes, their captured versions and the target id. */
function capturedPlan(pack: Pack, preparation: ObjectRef) {
  const { plan } = decodePreparation(getObject(pack.objects, preparation)).preparation.readSet;
  const shown = new Set<string>();
  const versions = new Map<string, number>();
  for (const node of plan.nodes) {
    if (typeof node.id !== 'string') continue;
    shown.add(node.id);
    if (Number.isSafeInteger(node.version)) versions.set(node.id, node.version as number);
  }
  return { shown, versions, targetId: plan.targetId };
}

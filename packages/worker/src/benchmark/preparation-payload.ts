import { z } from 'zod';
import { hashSchema, pathSchema, idSchema } from '@haive/module-benchmarks/contracts';
import { canonicalJson, sha256 } from '@haive/module-benchmarks/pack-codec';
import { frozenReadSetSchema, treeSchema } from './manifest-inputs.js';
import {
  baselineDispatchSchema,
  boundedPayload,
  inspectedImageIdSchema,
  toolchainSchema,
  CAPTURE_LIMITS,
  type CaptureLimits,
} from './payloads.js';

export const sourceSchema = z
  .record(pathSchema, hashSchema)
  .refine((v) => Object.keys(v).length > 0);
const instructionScanSchema = z.strictObject({
  provider: z.string().min(1),
  rulesFile: z.string().min(1),
  rulesFileMode: z.enum(['import', 'native']),
  namesAgentPath: z.boolean(),
});
export const legacyPreparationSchema = z.strictObject({
  readSet: frozenReadSetSchema,
  instructionScans: z.array(instructionScanSchema),
  sourceHashes: sourceSchema,
  treeBefore: treeSchema,
  provenance: z.enum(['public-authored', 'private-authored']),
});
export const preparationV2Schema = legacyPreparationSchema
  .extend({
    readSet: frozenReadSetSchema.extend({
      retrieval: frozenReadSetSchema.shape.retrieval.extend({
        settings: z.strictObject({ snapshotId: idSchema }),
      }),
      runtime: frozenReadSetSchema.shape.runtime.extend({
        image: inspectedImageIdSchema,
        toolchain: toolchainSchema,
      }),
    }),
    schemaVersion: z.literal(2),
    baselineDispatch: baselineDispatchSchema,
    hostPathBindings: z.array(z.string().max(512)).max(256),
    // Hash of the exact credential-free adapter delivery. Final-prompt equality alone misses argv drift.
    deliveryHash: hashSchema,
  })
  .strict();
export type CapturedPreparationV2 = z.infer<typeof preparationV2Schema>;
export type LegacyPreparation = z.infer<typeof legacyPreparationSchema> & {
  schemaVersion?: undefined;
};
export const LEGACY_RECAPTURE_DIAGNOSTIC =
  'Legacy S2 preparation: recapture as v2 for baseline delivery and portable workspace validation';
export const WORKSPACE_SENTINEL = '/__haive_benchmark_workspace__';
const hostKeys = new Set(['worktreePath', 'workspacePath', 'localPath', 'storagePath']);

/** Validate the declared fields only. Binding these values is the T2 controller's responsibility. */
export function validateHostPathBindings(preparation: CapturedPreparationV2) {
  const pointers = new Set(preparation.hostPathBindings);
  if (pointers.size !== preparation.hostPathBindings.length)
    throw new Error('Duplicate host path binding');
  const expected = new Set<string>();
  const walk = (value: unknown, path: string) => {
    if (!value || typeof value !== 'object') return;
    for (const [key, nested] of Object.entries(value)) {
      const pointer = `${path}/${key.replaceAll('~', '~0').replaceAll('/', '~1')}`;
      if (hostKeys.has(key) && nested !== null) {
        if (nested !== WORKSPACE_SENTINEL) throw new Error('Nonportable host path binding');
        expected.add(pointer);
      } else if (nested === WORKSPACE_SENTINEL) throw new Error('Unapproved workspace field');
      walk(nested, pointer);
    }
  };
  for (const group of ['detect', 'upstream'] as const)
    walk(preparation.readSet[group], `/${group}`);
  // A host-looking field in another group is not an implicit new binding surface.
  const refuseOtherFields = (value: unknown) => {
    if (!value || typeof value !== 'object') return;
    for (const [key, nested] of Object.entries(value)) {
      if (hostKeys.has(key) && nested !== null) throw new Error('Unapproved workspace field');
      refuseOtherFields(nested);
    }
  };
  for (const [group, value] of Object.entries(preparation.readSet))
    if (!['detect', 'upstream', 'database'].includes(group)) refuseOtherFields(value);
  for (const [readIndex, read] of preparation.readSet.database.entries()) {
    const selection = /^select (.*?) from /i.exec(read.sql)?.[1]?.split(',') ?? [];
    for (const [rowIndex, row] of read.rows.entries())
      for (const [column, value] of row.entries()) {
        const pointer = `/database/${readIndex}/rows/${rowIndex}/${column}`;
        if (
          /"(?:worktree_path|storage_path|local_path)"/.test(selection[column] ?? '') &&
          value !== null
        ) {
          if (value !== WORKSPACE_SENTINEL) throw new Error('Nonportable workspace column');
          expected.add(pointer);
        } else if (value === WORKSPACE_SENTINEL) throw new Error('Unapproved workspace column');
        walk(value, pointer);
      }
  }
  if (pointers.size !== expected.size || [...pointers].some((p) => !expected.has(p)))
    throw new Error('Missing/unapproved host path binding');
}
export function decodePreparation(
  value: unknown,
  limits: CaptureLimits = {},
): {
  preparation: CapturedPreparationV2 | LegacyPreparation;
  diagnostics: string[];
} {
  const input = boundedPayload(value, limits);
  if (input && typeof input === 'object' && 'schemaVersion' in input) {
    if ('readSet' in input && input.readSet && typeof input.readSet === 'object') {
      if ('form' in input.readSet) {
        try {
          canonicalJson(input.readSet.form, {
            ...limits,
            jsonBytes: limits.formBytes ?? CAPTURE_LIMITS.formBytes,
          });
        } catch {
          throw new Error('Frozen form limit');
        }
      }
      if (
        'plan' in input.readSet &&
        input.readSet.plan &&
        typeof input.readSet.plan === 'object' &&
        'nodes' in input.readSet.plan &&
        Array.isArray(input.readSet.plan.nodes) &&
        input.readSet.plan.nodes.length > (limits.planNodes ?? CAPTURE_LIMITS.planNodes)
      )
        throw new Error('Frozen seed plan limit');
    }
    const preparation = preparationV2Schema.parse(input);
    validateHostPathBindings(preparation);
    if (
      preparation.treeBefore.hash !==
      sha256(
        canonicalJson({
          files: preparation.treeBefore.files,
          directories: preparation.treeBefore.directories,
        }),
      )
    )
      throw new Error('Invalid capture tree fingerprint');
    return { preparation, diagnostics: [] };
  }
  const result = legacyPreparationSchema.safeParse(input);
  if (!result.success)
    throw new Error(`Invalid legacy S2 preparation; recapture required: ${result.error.message}`);
  return { preparation: result.data, diagnostics: [LEGACY_RECAPTURE_DIAGNOSTIC] };
}

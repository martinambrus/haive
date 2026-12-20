import { z } from 'zod';
import { hashSchema, pathSchema, idSchema } from '@haive/module-benchmarks/contracts';
import { canonicalJson, sha256 } from '@haive/module-benchmarks/pack-codec';
import { frozenReadSetSchema, treeSchema } from './manifest-inputs.js';
import { hostWorkspaceColumns } from './sql-projection.js';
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
        ragMode: z.enum(['internal', 'none']),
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
    const hostColumns = new Set(hostWorkspaceColumns(read.sql));
    for (const [rowIndex, row] of read.rows.entries())
      for (const [column, value] of row.entries()) {
        const pointer = `/database/${readIndex}/rows/${rowIndex}/${column}`;
        if (hostColumns.has(column) && value !== null) {
          if (value !== WORKSPACE_SENTINEL) throw new Error('Nonportable workspace column');
          expected.add(pointer);
        } else if (value === WORKSPACE_SENTINEL) throw new Error('Unapproved workspace column');
        walk(value, pointer);
      }
  }
  if (pointers.size !== expected.size || [...pointers].some((p) => !expected.has(p)))
    throw new Error('Missing/unapproved host path binding');
}
/** Bind every declared pointer to the held scratch anchor in a copy; the stored read set stays portable. */
export function bindWorkspace(
  preparation: CapturedPreparationV2,
  anchor: string,
): CapturedPreparationV2['readSet'] {
  if (!anchor.startsWith('/')) throw new Error('Workspace anchor must be absolute');
  if (anchor === WORKSPACE_SENTINEL) throw new Error('Workspace anchor equals the sentinel');
  const bound = structuredClone(preparation.readSet);
  for (const pointer of preparation.hostPathBindings) {
    if (!pointer.startsWith('/')) throw new Error('Malformed host path binding');
    const keys = pointer
      .slice(1)
      .split('/')
      .map((k) => {
        if (/~(?![01])|~$/.test(k)) throw new Error('Malformed host path binding');
        return k.replaceAll('~1', '/').replaceAll('~0', '~');
      });
    const last = keys.pop()!;
    let parent: unknown = bound;
    for (const key of keys) {
      if (!parent || typeof parent !== 'object' || !Object.hasOwn(parent, key))
        throw new Error('Unresolvable host path binding');
      parent = (parent as Record<string, unknown>)[key];
    }
    if (!parent || typeof parent !== 'object' || !Object.hasOwn(parent, last))
      throw new Error('Unresolvable host path binding');
    const holder = parent as Record<string, unknown>;
    if (holder[last] !== WORKSPACE_SENTINEL)
      throw new Error('Host path binding is not the sentinel');
    holder[last] = anchor;
  }
  return bound;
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
            jsonBytes: limits.formCanonicalBytes ?? CAPTURE_LIMITS.formCanonicalBytes,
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

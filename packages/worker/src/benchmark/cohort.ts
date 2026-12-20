import { z } from 'zod';
import { canonicalJson, sha256 } from '@haive/module-benchmarks/pack-codec';
import { effortDecisionSchema, hashSchema, idSchema } from '@haive/module-benchmarks/contracts';

export type CohortRefusalCode = 'mixed_pins' | 'invalid_cohort' | 'runtime_mismatch';

/** A refusal to compare or trust a cohort; `paths` names pins only, never values. */
export class CohortRefusal extends Error {
  constructor(
    readonly code: CohortRefusalCode,
    readonly paths: string[] = [],
  ) {
    super(`Cohort refused: ${code}${paths.length ? ` (${paths.join(', ')})` : ''}`);
    this.name = 'CohortRefusal';
  }
}

const imageId = z.string().regex(/^sha256:[a-f0-9]{64}$/);
const hash = hashSchema;
const allOrNone = (values: unknown[]) =>
  values.every((v) => v === null) || values.every((v) => v !== null);

export const cohortSchema = z.strictObject({
  schemaVersion: z.literal(1),
  pack: z.strictObject({ packId: idSchema, inputHash: hash, keyHash: hash }),
  fixture: z
    .strictObject({
      unitId: idSchema,
      stepId: idSchema,
      shape: z.enum(['llm', 'mining']),
      agentId: idSchema.nullable(),
      seat: idSchema.nullable(),
      fixtureHash: hash,
    })
    .refine(
      (f) => f.shape !== 'mining' || (f.agentId !== null && f.seat !== null),
      'Mining fixtures require agent and seat',
    ),
  portable: z.strictObject({
    treeHash: hash,
    stateHash: hash,
    readSetHash: hash,
    sourcePromptHash: hash,
    finalPromptHash: hash,
  }),
  producer: z.strictObject({
    build: z.string().min(1).max(128),
    sourceHash: hash,
    dependencyHash: hash,
    libraryHash: hash,
    moduleHash: hash,
    adapterHash: hash,
  }),
  process: z.strictObject({
    node: z.string().min(1).max(64),
    platform: z.string().min(1).max(64),
    arch: z.string().min(1).max(64),
  }),
  images: z.strictObject({
    agent: imageId,
    verifier: imageId.nullable(),
    retrieval: imageId.optional(),
  }),
  compositionHash: hash.optional(),
  frozen: z.strictObject({
    configHash: hash,
    rulesHash: hash,
    approvalsHash: hash,
    personasHash: hash,
    instructionScanHash: hash,
  }),
  retrieval: z
    .strictObject({
      snapshotHash: hash.nullable(),
      chunkerHash: hash.nullable(),
      indexHash: hash.nullable(),
      textConfig: z.string().min(1).max(128).nullable(),
    })
    .refine((r) => allOrNone(Object.values(r)), 'Retrieval pins are all null or all set'),
  implementation: z.strictObject({
    applyHash: hash,
    parserHash: hash,
    graderHash: hash,
    verifierHash: hash.nullable(),
    limitsHash: hash,
  }),
  transport: z.strictObject({ toolPolicyHash: hash, egressHash: hash, acceptanceHash: hash }),
  judge: z
    .strictObject({
      policyHash: hash.nullable(),
      calibrationHash: hash.nullable(),
      familyMapHash: hash.nullable(),
      bindingHash: hash.nullable(),
    })
    .refine((j) => allOrNone(Object.values(j)), 'Judge pins are all null or all set'),
});
export type Cohort = z.infer<typeof cohortSchema>;

const parseCohort = (input: unknown): Cohort => {
  const parsed = cohortSchema.safeParse(input);
  if (!parsed.success)
    throw new CohortRefusal(
      'invalid_cohort',
      [...new Set(parsed.error.issues.map((i) => i.path.join('.')))].sort(),
    );
  return parsed.data;
};

/** Parses strictly; the hash is the one the store computes for `benchmark_experiments.cohort`. */
export function buildCohort(input: unknown): { cohort: Cohort; hash: string } {
  const cohort = parseCohort(input);
  return { cohort, hash: sha256(canonicalJson(cohort)) };
}

const cellSchema = z.strictObject({
  requestedModel: z.string().min(1).max(256),
  effort: effortDecisionSchema,
  cli: z.strictObject({ version: z.string().min(1).max(128).nullable(), profileHash: hash }),
  deliveryHash: hash,
});
export type CohortCell = z.infer<typeof cellSchema>;

export function cellIdentity(cohortHash: string, cell: CohortCell): string {
  const parsedHash = hash.safeParse(cohortHash);
  const parsedCell = cellSchema.safeParse(cell);
  if (!parsedHash.success || !parsedCell.success) throw new CohortRefusal('invalid_cohort');
  return sha256(canonicalJson({ cohortHash: parsedHash.data, cell: parsedCell.data }));
}

const flatten = (value: unknown, path: string[] = []): Map<string, unknown> => {
  const out = new Map<string, unknown>();
  if (value !== null && typeof value === 'object') {
    for (const [k, v] of Object.entries(value))
      for (const [p, leaf] of flatten(v, [...path, k])) out.set(p, leaf);
  } else out.set(path.join('.'), value);
  return out;
};

export function compareCohorts(a: Cohort, b: Cohort): { comparable: boolean; differing: string[] } {
  const left = flatten(parseCohort(a));
  const right = flatten(parseCohort(b));
  const differing = [...new Set([...left.keys(), ...right.keys()])]
    .filter((p) => left.get(p) !== right.get(p))
    .sort();
  return { comparable: differing.length === 0, differing };
}

export function assertComparable(a: Cohort, b: Cohort): void {
  const { comparable, differing } = compareCohorts(a, b);
  if (!comparable) throw new CohortRefusal('mixed_pins', differing);
}

const stripV = (s: string) => (s.startsWith('v') ? s.slice(1) : s);

/** Checks the recorded runtime against the child's own ReadyFrame, never caller strings. */
export function verifyChildRuntime(
  recorded: Cohort['process'],
  ready: {
    node: { version: string; platform: string; arch: string };
    inventory?: import('./child-protocol.js').ChildRuntimeInventory;
  },
  inventory?: import('./child-protocol.js').ChildRuntimeInventory,
): void {
  const node = (ready as { node?: Record<string, unknown> } | undefined)?.node;
  const bad: string[] = [];
  const field = (name: 'node' | 'platform' | 'arch', actual: unknown, wanted: string) => {
    if (typeof actual !== 'string' || actual === '') return bad.push(`process.${name}`);
    const same = name === 'node' ? stripV(actual) === stripV(wanted) : actual === wanted;
    if (!same) bad.push(`process.${name}`);
  };
  field('node', node?.version, recorded.node);
  field('platform', node?.platform, recorded.platform);
  field('arch', node?.arch, recorded.arch);
  if (inventory) {
    for (const key of [
      'recipeVersion',
      'recipeHash',
      'executionMode',
      'worker',
      'libraries',
      'module',
    ] as const)
      if (ready?.inventory?.[key] !== inventory[key]) bad.push(`runtime.inventory.${key}`);
  }
  if (bad.length) throw new CohortRefusal('runtime_mismatch', bad.sort());
}

/** Exportable only for the attested `commit:`/`release:` builds `haive_build` writes and immutable image ids. */
export function isExportable(cohort: Cohort): boolean {
  const build = cohort.producer.build;
  if (!build.startsWith('commit:') && !build.startsWith('release:')) return false;
  const images = [cohort.images.agent, cohort.images.verifier];
  return images.every((i) => i === null || imageId.safeParse(i).success);
}

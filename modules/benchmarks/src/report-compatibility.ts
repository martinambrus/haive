import { canonicalJson, sha256 } from './pack-codec.js';
import type { ExperimentRow } from './store.js';
import type { ComparisonReason, ParsedReportSpec } from './report-contracts.js';

export const record = (value: unknown): Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
export const array = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);
export const json = (value: unknown): string =>
  canonicalJson(value, { jsonBytes: 16 * 1024 * 1024, entries: 10000, depth: 32 });
const same = (a: unknown, b: unknown) => json(a ?? null) === json(b ?? null);
const omit = (v: unknown, keys: string[]) =>
  Object.fromEntries(Object.entries(record(v)).filter(([k]) => !keys.includes(k)));

const providerIdentity = ['id', 'name', 'cli', 'model', 'cliVersion', 'effortLevel', 'authMode'];
const contestantHashes = [
  ['producer', 'adapterHash'],
  ['transport', 'acceptanceHash'],
  ['transport', 'egressHash'],
] as const;

export function contestantHashDifferences(a: ExperimentRow, b: ExperimentRow): string[] {
  return contestantHashes
    .filter(
      ([section, field]) =>
        !same(record(record(a.cohort)[section])[field], record(record(b.cohort)[section])[field]),
    )
    .map(([section, field]) => 'cohort.' + section + '.' + field);
}

/** Unknown fields remain pins. Model-only opaque hash differences are descriptive;
 * composition and tool-policy hashes still require their retained preimages. */
export function reportPlanEvidence(
  exp: ExperimentRow,
  spec: ParsedReportSpec,
): { projection: Record<string, unknown> | null; reasons: ComparisonReason[] } {
  const model = spec.axis === 'model';
  const evidence = spec.retainedPlans.find((e) => e.experimentId === exp.id);
  if (!evidence) return { projection: null, reasons: ['retained_plan_missing'] };
  const p = record(evidence.plan),
    c = record(p.cohort),
    runtime = record(p.runtime);
  const invalid = () => ({
    projection: null,
    reasons: ['retained_plan_invalid'] as ComparisonReason[],
  });
  if (
    sha256(json(p)) !== exp.policy.admission?.planHash ||
    p.cohortHash !== exp.cohortHash ||
    sha256(json(c)) !== exp.cohortHash ||
    !same(c, exp.cohort) ||
    !same(p.pack, { packId: exp.packId, inputHash: exp.inputHash, keyHash: exp.keyHash }) ||
    !same(p.cells, exp.policy.cells) ||
    !same(p.slots, exp.policy.slots) ||
    !same(p.calibrationSource, exp.policy.calibrationSource) ||
    !same(p.limits, exp.policy.limits) ||
    p.graderVersion !== exp.policy.graderVersion ||
    !same(p.judgeSlots ?? [], exp.policy.admission.judgeSlots) ||
    !same(record(p.admission).aggregate, exp.policy.admission.aggregate) ||
    !same(record(p.admission).judge, exp.policy.admission.judge) ||
    !same(record(p.admission).contestantEnvelope, exp.policy.admission.contestantEnvelope)
  )
    return invalid();
  const projectedCohort = { ...c };
  const projectedRuntime = model ? omit(runtime, ['transport']) : { ...runtime };
  if (model) {
    projectedCohort.producer = omit(c.producer, ['adapterHash']);
    projectedCohort.transport = omit(c.transport, ['acceptanceHash', 'egressHash']);
  }
  if (c.compositionHash !== undefined) {
    if (!evidence.composition)
      return { projection: null, reasons: ['composition_evidence_missing'] };
    const composition = record(evidence.composition),
      verifier = record(composition.verifier);
    if (
      sha256(json(composition)) !== c.compositionHash ||
      !same(composition.runtime, runtime) ||
      verifier.image !== record(c.images).verifier ||
      verifier.verifierHash !== record(c.implementation).verifierHash
    )
      return { projection: null, reasons: ['composition_evidence_invalid'] };
    projectedCohort.composition = { ...omit(composition, ['runtime']), runtime: null };
    delete projectedCohort.compositionHash;
    const contestant = record(runtime.contestant),
      policy = record(contestant.transportPolicy);
    if (sha256(json(policy)) !== record(c.transport).toolPolicyHash) return invalid();
    projectedCohort.transport = omit(projectedCohort.transport, ['toolPolicyHash']);
    projectedRuntime.contestant = {
      ...omit(contestant, [
        'effortLevel',
        'provider',
        'transportPolicy',
        ...(model ? ['servedModel'] : []),
      ]),
      provider: omit(contestant.provider, model ? providerIdentity : ['effortLevel']),
      transportPolicy: omit(policy, model ? ['model', 'effort'] : ['effort']),
    };
    delete projectedRuntime.admission;
  }
  const projectedCells = array(p.cells).map((cell) => {
    const snapshot = record(record(cell).snapshot);
    return {
      ...record(cell),
      snapshot: {
        ...omit(snapshot, [
          'effort',
          'effortSource',
          'providerSnapshot',
          ...(model ? ['requestedModel', 'cliVersion'] : []),
        ]),
        providerSnapshot: omit(
          snapshot.providerSnapshot,
          model ? providerIdentity : ['effortLevel'],
        ),
      },
    };
  });
  return {
    projection: {
      version: model ? 'model-projection-v1' : 'effort-projection-v1',
      ...omit(p, [
        ...(model ? ['providerRef'] : []),
        'cohortHash',
        'cohort',
        'runtime',
        'cells',
        'slots',
        'k',
        'limits',
        'admission',
        'judgeSlots',
        'calibrationSource',
      ]),
      cohort: projectedCohort,
      runtime: projectedRuntime,
      cells: projectedCells,
    },
    reasons: [],
  };
}

export function comparisonReasons(
  a: ExperimentRow,
  b: ExperimentRow,
  spec: ParsedReportSpec,
): ComparisonReason[] {
  const reasons = new Set<ComparisonReason>();
  const ac = record(a.cohort),
    bc = record(b.cohort);
  if (!same([a.packId, a.inputHash, a.keyHash], [b.packId, b.inputHash, b.keyHash]))
    reasons.add('pack_mismatch');
  if (
    !same(
      spec.axis === 'model' ? omit(ac.producer, ['adapterHash']) : ac.producer,
      spec.axis === 'model' ? omit(bc.producer, ['adapterHash']) : bc.producer,
    )
  )
    reasons.add('build_mismatch');
  if (spec.axis === 'model' && contestantHashDifferences(a, b).length)
    reasons.add('contestant_hash_unverified');
  if (!same(omit(ac.judge, ['calibrationHash']), omit(bc.judge, ['calibrationHash'])))
    reasons.add('judge_mismatch');
  if (!same(record(ac.judge).calibrationHash, record(bc.judge).calibrationHash))
    reasons.add('calibration_key_mismatch');
  const ap = reportPlanEvidence(a, spec),
    bp = reportPlanEvidence(b, spec);
  [...ap.reasons, ...bp.reasons].forEach((r) => reasons.add(r));
  if (ap.projection && bp.projection && !same(ap.projection, bp.projection))
    reasons.add('configuration_mismatch');
  return [...reasons].sort();
}

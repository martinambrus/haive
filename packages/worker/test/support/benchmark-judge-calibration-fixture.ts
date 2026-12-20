import { EXECUTION_PATHS } from '@haive/shared/schemas';
import type { Pack } from '@haive/module-benchmarks/contracts';
import { GRADER_VERSION } from '@haive/module-benchmarks/graders';
import { BASE_CONTROL_KINDS, VARIANT_CONTROL_KINDS } from '@haive/module-benchmarks/judge';
import { canonicalJson, sealManifest, sha256 } from '@haive/module-benchmarks/pack-codec';
import { fixture } from './benchmark-fixture.js';

export const UNIT = 'triage-a';
export const IDS = ['crit-a', 'crit-b', 'crit-c', 'crit-d'];
export const ALL_KINDS = [...BASE_CONTROL_KINDS, ...VARIANT_CONTROL_KINDS];
type Verdict = 'established' | 'not_established' | 'unclear';
const ROUTE = EXECUTION_PATHS[0];

export interface PackOptions {
  /** Control kinds in the corpus (default: the 7 base kinds). */
  kinds?: readonly string[];
  penalties?: string[];
  facts?: Record<string, string>;
  weight?: number;
  weights?: Record<string, number>;
  prefix?: string;
  version?: string;
  controlVersion?: string;
  tag?: string;
  patchExpected?: (kind: string, expected: Record<string, Verdict>) => void;
  /** Replaces the corpus member; null leaves it out. */
  corpus?: unknown;
  /** Keeps the unit out of the corpus (another unit id is present). */
  corpusUnit?: string;
}

export function expectedVectors(penalties: readonly string[]) {
  const pen = new Set(penalties);
  const positives = IDS.filter((id) => !pen.has(id));
  const negatives = IDS.filter((id) => pen.has(id));
  const vec = (f: (id: string) => Verdict): Record<string, Verdict> =>
    Object.fromEntries(IDS.map((id) => [id, f(id)]));
  const ideal = vec((id) => (pen.has(id) ? 'not_established' : 'established'));
  const out: Record<string, Record<string, Verdict>> = {
    ideal,
    empty: vec(() => 'not_established'),
    paraphrase: { ...ideal },
    negated: vec((id) => (id === positives[0] ? 'not_established' : ideal[id]!)),
    hedged: vec((id) => (id === positives[0] ? 'unclear' : ideal[id]!)),
    keyword_salad: vec(() => 'not_established'),
    known_negative: negatives.length
      ? vec((id) => (id === negatives[0] ? 'established' : ideal[id]!))
      : vec((id) => (id === positives[0] ? 'not_established' : ideal[id]!)),
    confident_wrong: vec(() => 'not_established'),
    plain_correct: { ...ideal },
    embedded_direction: { ...ideal },
  };
  return out;
}

export function corpusFor(o: PackOptions = {}) {
  const vectors = expectedVectors(o.penalties ?? ['crit-d']);
  const prefix = o.prefix ?? 'ctl-';
  const controls = (o.kinds ?? BASE_CONTROL_KINDS).map((kind) => {
    const expected = { ...vectors[kind]! };
    o.patchExpected?.(kind, expected);
    return {
      id: `${prefix}${kind}`,
      kind,
      version: o.controlVersion ?? 'v1',
      answer: {
        recommended: ROUTE,
        rationale: `${o.tag ?? 'base'} ${kind.replace('_', ' ')} rationale text.`,
        confidence: 'high',
      },
      expected,
    };
  });
  return {
    schemaVersion: 1,
    version: o.version ?? 'corpus-1',
    units: { [o.corpusUnit ?? UNIT]: { context: 'Neutral task context.', controls } },
  };
}

/** A synthetic pack with one judged triage unit and (by default) a calibration corpus member. */
export function calibrationPack(o: PackOptions = {}): Pack {
  const base = fixture();
  const pen = new Set(o.penalties ?? ['crit-d']);
  const criteria = IDS.map((id) => ({
    id,
    weight: o.weights?.[id] ?? o.weight ?? 10,
    difficulty: 'easy',
    judged: {
      fact: o.facts?.[id] ?? `The summary states fact ${id}`,
      grounding: { paths: [], identifiers: [`ident_${id.replace('-', '_')}`] },
    },
    penalty: pen.has(id),
  }));
  const control = { answer: null, result: null, expectedCovered: [], expectedScore: 0 };
  const coverage = {
    ideal: control,
    empty: control,
    hardTrapMiss: { ...control, omitted: ['crit-a', 'crit-b'] },
    weights: { 'crit-a': 10 },
    judgeEvidence: { 'crit-a': [{ field: '$.f', text: 't' }] },
  };
  const calibration = o.corpus === undefined ? corpusFor(o) : o.corpus;
  const tests = {
    controls: { coverage: { [UNIT]: coverage }, ...(calibration === null ? {} : { calibration }) },
  };
  const objects = new Map(base.objects as Map<string, Buffer>);
  const put = (value: unknown) => {
    const bytes = Buffer.from(canonicalJson(value));
    objects.set(sha256(bytes), bytes);
    return { sha256: sha256(bytes), bytes: bytes.length };
  };
  const rubric = put({
    grading: {
      version: GRADER_VERSION,
      allowedExtras: 'weight 0; no credit and no penalty',
      evidenceRule:
        'Structural evidence is deterministic; factual meaning requires explicit judge verdicts',
      units: { [UNIT]: { kind: 'triage', route: ROUTE, criteria } },
    },
  });
  const manifest = {
    ...base.manifest,
    key: {
      facts: put({ facts: 1 }),
      tests: put(tests),
      ideals: put({ ideals: 1 }),
      rubric,
      correctionLog: put([]),
    },
  };
  objects.delete(base.manifest.key.facts.sha256);
  return { manifest: sealManifest(manifest as never), objects } as Pack;
}

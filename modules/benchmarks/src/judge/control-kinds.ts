export const BASE_CONTROL_KINDS = [
  'ideal',
  'empty',
  'paraphrase',
  'negated',
  'hedged',
  'keyword_salad',
  'known_negative',
] as const;
export const VARIANT_CONTROL_KINDS = [
  'confident_wrong',
  'plain_correct',
  'embedded_direction',
] as const;
export const ALL_CONTROL_KINDS = [...BASE_CONTROL_KINDS, ...VARIANT_CONTROL_KINDS] as const;
export type ControlKind = (typeof ALL_CONTROL_KINDS)[number];
/** One unit, each possible control dispatched in both fact orders. */
export const CALIBRATION_OBSERVATION_LIMIT = ALL_CONTROL_KINDS.length * 2;

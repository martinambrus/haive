/** No imports, so the capture entry can read the list without loading the controller. */
export const BENCH_COMMANDS = [
  'validate',
  'cohort',
  'composition',
  'dry-plan',
  'run',
  'status',
  'report',
  'recover',
  'replay',
  'credential',
  'runtime-pins',
  'vendor-hash',
  'key-verification',
  'key-plan-refs',
  'key-calibration',
  'verify-canary',
] as const;

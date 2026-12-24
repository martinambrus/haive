export const GATE_SIGNAL_MODES = ['off', 'observe', 'enforce'] as const;
export type GateSignalMode = (typeof GATE_SIGNAL_MODES)[number];

export const GATE_SIGNALS = {
  checkTamper: { configKey: 'config:workflow:gateCheckTamperMode', label: 'Check tamper flags' },
  staleCheck: { configKey: 'config:workflow:gateStaleCheckMode', label: 'Stale checks' },
} as const;
export type GateSignal = keyof typeof GATE_SIGNALS;
export const GATE_SIGNAL_NAMES = Object.keys(GATE_SIGNALS) as GateSignal[];

export const GATE_REASON_MAX_CHARS = 1000;
/** Task event gate 2 writes for an approval where an observed signal stood. */
export const GATE_OBSERVED_EVENT = 'verification.gate_observed';

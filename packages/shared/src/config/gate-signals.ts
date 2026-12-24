import {
  GATE_SIGNAL_MODES,
  GATE_SIGNALS,
  type GateSignal,
  type GateSignalMode,
} from '../constants/gate-signals.js';
import { logger } from '../logger/index.js';
import { configService } from './config.service.js';

/** Unset, unknown and unreadable all read as `off`: a signal never blocks by accident. */
export async function readGateSignalMode(signal: GateSignal): Promise<GateSignalMode> {
  const key = GATE_SIGNALS[signal].configKey;
  try {
    const raw = await configService.getFresh(key);
    if (raw === null) return 'off';
    if ((GATE_SIGNAL_MODES as readonly string[]).includes(raw)) return raw as GateSignalMode;
    logger.warn({ key, value: raw }, 'unknown gate signal mode; reading as off');
  } catch (err) {
    logger.warn({ err, key }, 'gate signal mode unreadable; reading as off');
  }
  return 'off';
}

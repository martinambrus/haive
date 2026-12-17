import type { CaptureUnitId } from '../authored-inputs.js';
import { deriveImplement } from './implement.js';
import { derivePeer } from './peer.js';
import { derivePlan } from './plan.js';
import { deriveTriage } from './triage.js';
import type { UnitDerivation } from './types.js';

export const DERIVATIONS: Record<CaptureUnitId, UnitDerivation> = {
  'triage-a': deriveTriage,
  'triage-b': deriveTriage,
  'triage-c': deriveTriage,
  'implement-a': deriveImplement,
  'implement-b': deriveImplement,
  'plan-expand-c': derivePlan,
  'peer-review-c': derivePeer,
};

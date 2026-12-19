import { resolveIdentity, type OwnerIdentity } from './resource-owner.js';

/** The creator of an observation's resources (PR 5b prove) and `bench recover` must agree on all three. */
export const BENCH_OWNER = 'bench';
export const SCOPES_DIR = 'scopes';

/** An observation id is its run id. */
export function observationIdentity(
  ids: { experiment: string; observation: string },
  liveInstallId: string,
): OwnerIdentity {
  return resolveIdentity({ owner: BENCH_OWNER, ...ids }, liveInstallId);
}

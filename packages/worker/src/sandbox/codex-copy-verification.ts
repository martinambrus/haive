import type { DockerRunner } from './docker-runner.js';
import { CliAuthRetryableError } from './cli-auth-errors.js';
import {
  coversDestinations,
  labelledDestinations,
  LOGIN_DESTINATIONS_LABEL,
} from './login-destinations.js';

/** Read the pre-version label as the known v0 shape. New labels explicitly name v1.
 * Extra fields and JSON key order do not change the source contract. */
export function authSourceLabelRefusal(label: string | undefined, expected: string): string | null {
  if (!label) return 'source_identity_mismatch';
  try {
    const parsed: unknown = JSON.parse(label);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed))
      return 'source_identity_mismatch';
    const source = parsed as Record<string, unknown>;
    if ('version' in source && source.version !== 1) return 'unsupported_source_version';
    const wanted = JSON.parse(expected) as Record<string, unknown>;
    return ['userVolume', 'authMode', 'isolateAuth'].every((key) => source[key] === wanted[key])
      ? null
      : 'source_identity_mismatch';
  } catch {
    return 'source_identity_mismatch';
  }
}

/** Verify two-way credential carry against explicit, caller-resolved volumes.
 * The permanent source must come from verified provider/scope resolution, never
 * from a copy's source label. Ownership, existence and legacy policy stay with callers. */
export async function verifyCodexCopyDestinations(
  runner: Pick<DockerRunner, 'volumeLabel'>,
  volumes: { sourceVolume: string; copyVolume: string },
): Promise<void> {
  const destinations = async (name: string) =>
    labelledDestinations('codex', await runner.volumeLabel?.(name, LOGIN_DESTINATIONS_LABEL));
  const source = await destinations(volumes.sourceVolume),
    copy = await destinations(volumes.copyVolume);
  if (!coversDestinations(copy, source) || !coversDestinations(source, copy))
    throw new CliAuthRetryableError('cli_auth_probe_unknown');
}

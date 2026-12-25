import type { Database } from '@haive/database';
import {
  getCliProviderMetadata,
  providerKeyDestinations,
  resolveCliAuthUserVolumeName,
  sendsSecretElsewhere,
  type AuthMode,
  type CliProviderName,
} from '@haive/shared';
import { providerPlainEnv, resolveProviderSecrets } from '../secrets/provider-secrets.js';
import { defaultDockerRunner, type DockerRunner } from './docker-runner.js';

/** CLIs whose subscription login is a file in their auth volume; the claude family's is a secret. */
const VOLUME_LOGIN_CLIS: ReadonlySet<string> = new Set(['codex', 'amp', 'antigravity', 'grok']);

export const keepsVolumeLogin = (name: string): boolean => VOLUME_LOGIN_CLIS.has(name);

/** Docker label of a login volume, and of a task copy of one: the destinations its login was made
 *  for. A label is set when a volume is created and never changes. */
export const LOGIN_DESTINATIONS_LABEL = 'haive.login-destinations';

interface LoginRow {
  id: string;
  userId: string;
  name: CliProviderName;
  authMode: AuthMode;
  isolateAuth: boolean;
  envVars?: Record<string, string> | null;
}

/** Where a row sends the login it uses: its env with its secrets merged over it, as a run is. */
export async function rowLoginDestinations(db: Database, row: LoginRow): Promise<string[]> {
  const secrets = await resolveProviderSecrets(db, row.id);
  return providerKeyDestinations(row.name, { ...providerPlainEnv(row), ...secrets });
}

/** What a login made through a row is for: where the row connects, and the vendor that issued it. */
export function loginDestinations(
  name: CliProviderName,
  rowDestinations: readonly string[],
): string[] {
  return [...new Set([...rowDestinations, ...providerKeyDestinations(name, {})])].sort();
}

/** A label read back. A volume made before it has none, and its login counts as the vendor's only;
 *  so does a label that is not a list. */
export function labelledDestinations(
  name: CliProviderName,
  label: string | null | undefined,
): string[] {
  try {
    const parsed: unknown = JSON.parse(label ?? 'null');
    if (Array.isArray(parsed)) return parsed.filter((d): d is string => typeof d === 'string');
  } catch {
    /* Read as unlabelled. */
  }
  return providerKeyDestinations(name, {});
}

/** Whether a row connects nowhere the login was not made for. */
export const coversDestinations = (
  madeFor: readonly string[],
  rowDestinations: readonly string[],
): boolean => !sendsSecretElsewhere(madeFor, rowDestinations);

/** Every login was made at least for the vendor, so a row that connects only there may use any. */
export const connectsElsewhere = (
  name: CliProviderName,
  rowDestinations: readonly string[],
): boolean => !coversDestinations(providerKeyDestinations(name, {}), rowDestinations);

function loginVolumes(row: LoginRow): string[] {
  const ctx = {
    userId: row.userId,
    providerId: row.id,
    providerName: row.name,
    authMode: row.authMode,
    isolateAuth: row.isolateAuth,
  };
  return getCliProviderMetadata(row.name).authConfigPaths.map((_path, idx) =>
    resolveCliAuthUserVolumeName(ctx, idx),
  );
}

const usesVolumeLogin = (row: LoginRow): boolean =>
  row.authMode === 'subscription' && keepsVolumeLogin(row.name);

/** Why a row may not use the login stored in its volumes, or null when it may. */
export async function loginRefusal(
  db: Database,
  row: LoginRow,
  runner: DockerRunner = defaultDockerRunner,
): Promise<string | null> {
  if (!usesVolumeLogin(row)) return null;
  const destinations = await rowLoginDestinations(db, row);
  if (!connectsElsewhere(row.name, destinations)) return null;
  for (const volume of loginVolumes(row)) {
    if (!(await runner.volumeExists(volume, { throwOnFailure: true }))) continue;
    const label = await runner.volumeLabel?.(volume, LOGIN_DESTINATIONS_LABEL);
    if (!coversDestinations(labelledDestinations(row.name, label), destinations)) {
      return `${row.name}: the stored login was not made for the address this provider now connects to. Click "Log in to ${row.name}" to log in again.`;
    }
  }
  return null;
}

/** Before a login through `row`: a volume holding a login made for other addresses is removed, and
 *  a new one records what this login is for. Returns why it could not, or null. */
export async function prepareLoginVolumes(
  db: Database,
  row: LoginRow,
  runner: DockerRunner = defaultDockerRunner,
): Promise<string | null> {
  if (!usesVolumeLogin(row)) return null;
  const madeFor = loginDestinations(row.name, await rowLoginDestinations(db, row));
  for (const volume of loginVolumes(row)) {
    if (await runner.volumeExists(volume, { throwOnFailure: true })) {
      const label = await runner.volumeLabel?.(volume, LOGIN_DESTINATIONS_LABEL);
      const held = labelledDestinations(row.name, label);
      if (coversDestinations(held, madeFor) && coversDestinations(madeFor, held)) continue;
      await runner.removeStoppedContainersUsingVolume?.(volume);
      const removed = await runner.volumeRemove(volume);
      if (!removed.ok) {
        return `${row.name}: the login stored for another address is still in use. Close the terminals using it, then log in again.`;
      }
    }
    const wanted = JSON.stringify(madeFor);
    const created = await runner.volumeCreate(volume, { [LOGIN_DESTINATIONS_LABEL]: wanted });
    if (!created.ok) return `${row.name}: the login volume could not be created.`;
    // A helper mounting the volume meanwhile makes it first, and an existing one keeps its labels.
    if (
      runner.volumeLabel &&
      (await runner.volumeLabel(volume, LOGIN_DESTINATIONS_LABEL)) !== wanted
    ) {
      return `${row.name}: the login volume was made again meanwhile. Log in again.`;
    }
  }
  return null;
}

import { withCodexAuthEffect } from './codex-auth-effect.js';
import { cliAuthScope, codexTerminalScopeAllows } from '@haive/shared/cli-auth-state';
import type { Database } from '@haive/database';
import {
  getCliProviderMetadata,
  logger,
  loginDestinations,
  providerKeyDestinations,
  resolveCliAuthUserVolumeName,
  sendsSecretElsewhere,
  type AuthMode,
  type CliProviderName,
} from '@haive/shared';
import { providerPlainEnv, resolveProviderSecrets } from '../secrets/provider-secrets.js';
import { CLI_CREDENTIAL_FILES } from '../usage-window/credential-files.js';
import {
  NonRegularVolumeFileError,
  VolumeFileLimitError,
  readVolumeFile,
} from '../usage-window/token-source.js';
import { CODEX_AUTH_MAX_BYTES } from './codex-credentials.js';
import { defaultDockerRunner, type DockerRunner, type DockerVolumeMount } from './docker-runner.js';
import { SANDBOX_GID, SANDBOX_UID } from './sandbox-identity.js';

const log = logger.child({ module: 'login-destinations' });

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

/** Whether a row must be held against a login's label: not when every login reaches where it
 *  connects, as one issued by the vendor reaches the vendor. */
export const needsLabelCheck = (
  name: CliProviderName,
  rowDestinations: readonly string[],
): boolean => !coversDestinations(loginDestinations(name, []), rowDestinations);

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

/** For a row connecting where not every login reaches: reads what the login volumes of `mounts`
 *  are labelled, before they are checked. The answer says why a container then given some of them
 *  may not start, or null. Ask it once that container exists: from then on Docker keeps a volume
 *  it holds from being replaced. */
export async function watchLogin(
  db: Database,
  row: LoginRow,
  mounts: readonly DockerVolumeMount[],
  runner: DockerRunner = defaultDockerRunner,
): Promise<((given: readonly DockerVolumeMount[]) => Promise<string | null>) | undefined> {
  if (!keepsVolumeLogin(row.name)) return undefined;
  if (!needsLabelCheck(row.name, await rowLoginDestinations(db, row))) return undefined;
  const label = async (volume: string) =>
    (await runner.volumeExists(volume, { throwOnFailure: true }))
      ? ((await runner.volumeLabel?.(volume, LOGIN_DESTINATIONS_LABEL)) ?? null)
      : null;
  const before = new Map<string, string | null>();
  for (const { source } of mounts) before.set(source, await label(source));
  return async (given) => {
    for (const { source, tmpfs } of given) {
      // A failed read refuses too: a throw here would leave the unstarted container behind.
      if (!tmpfs && (await label(source).catch(() => undefined)) !== before.get(source)) {
        return `${row.name}: the stored login was replaced, or could not be read, while this was starting. Try again.`;
      }
    }
    return null;
  };
}

/** Why a row may not use the login stored in its volumes, or null when it may. */
export async function loginRefusal(
  db: Database,
  row: LoginRow,
  runner: DockerRunner = defaultDockerRunner,
): Promise<string | null> {
  if (!usesVolumeLogin(row)) return null;
  if (
    row.name === 'codex' &&
    row.authMode === 'subscription' &&
    !(await codexTerminalScopeAllows(db, cliAuthScope(row)))
  )
    return 'A Codex terminal owns this login.';
  return storedLoginRefusal(db, row, runner);
}

/** Destination compatibility only; ownership is handled separately by admission callers. */
export async function storedLoginRefusal(
  db: Database,
  row: LoginRow,
  runner: DockerRunner = defaultDockerRunner,
): Promise<string | null> {
  if (!usesVolumeLogin(row)) return null;
  const destinations = await rowLoginDestinations(db, row);
  if (!needsLabelCheck(row.name, destinations)) return null;
  for (const volume of loginVolumes(row)) {
    if (!(await runner.volumeExists(volume, { throwOnFailure: true }))) continue;
    const label = await runner.volumeLabel?.(volume, LOGIN_DESTINATIONS_LABEL);
    if (!coversDestinations(labelledDestinations(row.name, label), destinations)) {
      return `${row.name}: the stored login was not made for the address this provider now connects to. Click "Log in to ${row.name}" to log in again.`;
    }
  }
  return null;
}

/** Whether an api_key row must run without `volume`, its CLI's `pathIndex`th: that holds a login
 *  made for other addresses than the row sends to. A volume holding only settings is still used;
 *  of a CLI with no known login file, whatever a volume holds counts as a login. */
export async function withholdsLogin(
  row: Pick<LoginRow, 'name' | 'authMode'>,
  destinations: readonly string[],
  volume: string,
  pathIndex: number,
  runner: DockerRunner = defaultDockerRunner,
): Promise<boolean> {
  if (row.authMode !== 'api_key' || !keepsVolumeLogin(row.name)) return false;
  if (!needsLabelCheck(row.name, destinations)) return false;
  if (!(await runner.volumeExists(volume, { throwOnFailure: true }))) return false;
  const label = await runner.volumeLabel?.(volume, LOGIN_DESTINATIONS_LABEL);
  if (coversDestinations(labelledDestinations(row.name, label), destinations)) return false;
  const file = CLI_CREDENTIAL_FILES[row.name];
  if (!file) return true;
  if (file.authPathIdx !== pathIndex) return false;
  try {
    return (
      (await readVolumeFile(volume, file.relPath, runner, {
        throwOnFailure: true,
        maxBytes: CODEX_AUTH_MAX_BYTES,
      })) !== null
    );
  } catch (err) {
    if (err instanceof VolumeFileLimitError) {
      log.warn(
        { provider: row.name, volume, reason: 'credential_size_limit' },
        'Withholding a login volume with an oversized credential',
      );
      return true;
    }
    if (err instanceof NonRegularVolumeFileError) return true;
    throw err;
  }
}

/** The login-volume mounts a probe or shell of `row` is given: one it must run without is an
 *  empty directory instead. */
export async function usableLoginMounts(
  db: Database,
  row: LoginRow,
  mounts: DockerVolumeMount[],
  runner: DockerRunner = defaultDockerRunner,
): Promise<DockerVolumeMount[]> {
  if (row.authMode !== 'api_key' || !keepsVolumeLogin(row.name)) return mounts;
  const destinations = await rowLoginDestinations(db, row);
  const usable: DockerVolumeMount[] = [];
  for (const [idx, mount] of mounts.entries()) {
    usable.push(
      (await withholdsLogin(row, destinations, mount.source, idx, runner))
        ? {
            ...mount,
            source: '',
            readOnly: false,
            tmpfs: true,
            tmpfsExec: { uid: SANDBOX_UID, gid: SANDBOX_GID },
          }
        : mount,
    );
  }
  return usable;
}

/** Before a login through `row`: a volume holding a login made for other addresses is removed, and
 *  a new one records what this login is for. Returns why it could not, or null. */
export async function prepareLoginVolumes(
  db: Database,
  row: LoginRow,
  runner: DockerRunner = defaultDockerRunner,
  ownerPid?: number,
): Promise<string | null> {
  return withCodexAuthEffect(
    db,
    row,
    async () => {
      if (!usesVolumeLogin(row)) return null;
      if (
        row.name === 'codex' &&
        row.authMode === 'subscription' &&
        !(await codexTerminalScopeAllows(db, cliAuthScope(row)))
      )
        return 'A Codex terminal owns this login.';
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
    },
    ownerPid,
  );
}

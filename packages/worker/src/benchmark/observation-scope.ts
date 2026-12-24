import path from 'node:path';
import { dashPrefix } from '@haive/shared';
import {
  ensureDirNoFollow,
  fileIdentity,
  lstatNoFollow,
  openDirNoFollow,
  openFileNoFollow,
  readFileNoFollow,
  removeNoFollow,
  writeFileNoFollow,
} from '@haive/shared/fs-safe';
import type { OwnedCleanupEvidence } from '../cli-executor/execution-control.js';
import {
  ResourceJournal,
  cleanupJournalled,
  containerReservations,
  type ContainerReservations,
  type CleanupReport,
  type DockerPort,
  type JournalEntry,
  type OwnerIdentity,
} from './resource-owner.js';
import { privateDatabaseNames } from './private-database.js';

export interface ScopeCleanup {
  report: CleanupReport;
  extra: Array<{ name: string; status: 'verified' | 'unverified' | 'threw' }>;
  scratch: 'removed' | 'kept';
  containers: OwnedCleanupEvidence[];
}

export type ObservationResult<T> =
  | { ok: true; value: T; cleanup: ScopeCleanup }
  | { ok: false; error: unknown; cleanup: ScopeCleanup };

export interface ObservationScopeOptions {
  /** Absolute directory the caller made private (0700). The scope never creates it. */
  parent: string;
  identity: OwnerIdentity;
  docker: DockerPort;
  cleanup?: { commandTimeoutMs?: number; totalMs?: number; now?: () => number };
  extra?: ReadonlyArray<{
    name: string;
    run: (scope: ObservationScope) => Promise<'verified' | 'unverified'>;
  }>;
}

export interface ObservationScope {
  dir: string;
  home: string;
  journal: ResourceJournal;
  containers: ContainerReservations;
}

export const JOURNAL_FILE = 'journal.json';
const CLAIM_FILE = '.claim';

const persistTo =
  (dir: string) =>
  async (entries: readonly JournalEntry[]): Promise<void> => {
    await writeFileNoFollow(dir, JOURNAL_FILE, `${JSON.stringify(entries, null, 2)}\n`, {
      fileMode: 0o600,
    });
  };

export const scratchName = (identity: OwnerIdentity): string =>
  `obs-${identity.observation.replace(/-/g, '').slice(0, 20)}`;

/** The extra steps, then the journal cleanup; the scratch goes only when every entry is removed and every step verified. */
async function finishScope(
  scope: ObservationScope,
  docker: DockerPort,
  options: Pick<ObservationScopeOptions, 'extra'> & {
    cleanup?: Parameters<typeof cleanupJournalled>[2];
  },
  removeScratch: () => Promise<void>,
): Promise<ScopeCleanup> {
  const { journal, dir } = scope;
  const extra: ScopeCleanup['extra'] = [];
  for (const step of options.extra ?? []) {
    try {
      extra.push({ name: step.name, status: await step.run(scope) });
    } catch {
      extra.push({ name: step.name, status: 'threw' });
    }
  }

  let report: CleanupReport = { removed: [], unverified: [], refused: [] };
  try {
    report = await cleanupJournalled(journal, docker, options.cleanup);
  } catch {
    /* cleanupJournalled never throws; whatever it did not settle stays in the journal */
  }

  const clean =
    journal.entries().every((e) => e.status === 'removed') &&
    extra.every((e) => e.status === 'verified');
  let scratch: ScopeCleanup['scratch'] = 'kept';
  if (clean) {
    try {
      await removeScratch();
      scratch = 'removed';
    } catch {
      /* a scratch that will not go stays, with its journal */
    }
  }
  if (scratch === 'kept') {
    await persistTo(dir)(journal.entries()).catch(() => undefined);
  }

  return {
    report,
    extra,
    scratch,
    containers: scope.containers.evidence(),
  };
}

/**
 * The lifecycle of one observation's local resources: a private scratch directory, a file journal
 * written before every create, `work`, then awaited cleanup. Cleanup never changes the outcome of
 * `work`: its error or value comes back as it was, and what cleanup could not prove is reported.
 */
export async function withObservationScope<T>(
  options: ObservationScopeOptions,
  work: (scope: ObservationScope) => Promise<T>,
): Promise<ObservationResult<T>> {
  const { parent, identity, docker } = options;
  if (!path.isAbsolute(parent)) throw new Error('observation scope parent must be absolute');
  const name = scratchName(identity);
  // The directory is the claim: an existing entry of any kind (a link included) is never reused.
  if ((await lstatNoFollow(parent, name)) !== null) {
    throw new Error(`observation scratch already exists: ${name}`);
  }
  await ensureDirNoFollow(parent, name, { mode: 0o700 });
  const dir = path.join(parent, name);
  // ensureDirNoFollow accepts an existing directory, so the claim is an exclusive create inside it:
  // exactly one concurrent caller wins, and the loser leaves the winner's scratch alone.
  try {
    await (
      await openFileNoFollow(dir, CLAIM_FILE, 'create-exclusive', { fileMode: 0o600 })
    ).close();
  } catch {
    throw new Error(`observation scratch already claimed: ${name}`);
  }
  const held = await openDirNoFollow(parent, name);
  const removeScratch = async (): Promise<void> => {
    await removeNoFollow(parent, name, {
      recursive: true,
      expectedDirectory: await fileIdentity(held),
    });
  };

  try {
    let journal: ResourceJournal;
    try {
      await ensureDirNoFollow(dir, 'home', { mode: 0o700 });
      journal = new ResourceJournal(identity, persistTo(dir));
    } catch (error) {
      await removeScratch().catch(() => undefined);
      throw error;
    }

    const scope: ObservationScope = {
      dir,
      home: path.join(dir, 'home'),
      journal,
      containers: containerReservations(journal),
    };
    let outcome: { ok: true; value: T } | { ok: false; error: unknown };
    try {
      outcome = { ok: true, value: await work(scope) };
    } catch (error) {
      outcome = { ok: false, error };
    }

    const cleanup = await finishScope(scope, docker, options, removeScratch);
    return outcome.ok
      ? { ok: true, value: outcome.value, cleanup }
      : { ok: false, error: outcome.error, cleanup };
  } finally {
    await held.close();
  }
}

const MAX_JOURNAL_BYTES = 4 * 1024 * 1024;

/** Every entry must be a resource this observation could have made; one that is not refuses the recovery. */
function assertJournalOurs(identity: OwnerIdentity, entries: readonly JournalEntry[]): void {
  const containerPrefix = dashPrefix({ HAIVE_INSTALL_ID: identity.installId });
  const names = privateDatabaseNames(identity);
  for (const e of entries) {
    const fits =
      e.kind === 'container'
        ? e.name.startsWith(containerPrefix)
        : e.kind === 'volume'
          ? e.name.startsWith(`${identity.installId}_`)
          : e.kind === 'network'
            ? e.name.startsWith(`${identity.installId}-`)
            : e.name === (e.kind === 'role' ? names.role : names.database);
    if (!fits) throw new Error('journal names a resource this observation does not own');
  }
}

/**
 * Cleans up the scratch a crashed observation left: reopens it (never creates one), validates its
 * journal against the observation's own names, then runs the same tail as `withObservationScope`.
 */
export async function recoverObservationScope(options: {
  parent: string;
  identity: OwnerIdentity;
  docker: DockerPort;
  extra?: ObservationScopeOptions['extra'];
  cleanup?: ObservationScopeOptions['cleanup'];
}): Promise<ScopeCleanup> {
  const { parent, identity, docker } = options;
  if (!path.isAbsolute(parent)) throw new Error('observation scope parent must be absolute');
  const name = scratchName(identity);
  // Refuses a missing entry, a link and a non-directory.
  const held = await openDirNoFollow(parent, name);
  try {
    const dir = path.join(parent, name);
    const read = await readFileNoFollow(dir, JOURNAL_FILE, { maxBytes: MAX_JOURNAL_BYTES });
    if (read === null || read.truncated) throw new Error('observation journal is unreadable');
    const journal = ResourceJournal.restore(
      identity,
      JSON.parse(read.data.toString('utf8')),
      persistTo(dir),
    );
    assertJournalOurs(identity, journal.entries());
    const scope: ObservationScope = {
      dir,
      home: path.join(dir, 'home'),
      journal,
      containers: containerReservations(journal),
    };
    const cleanup = { ...options.cleanup, removedWithoutId: true };
    return await finishScope(scope, docker, { extra: options.extra, cleanup }, async () => {
      await removeNoFollow(parent, name, {
        recursive: true,
        expectedDirectory: await fileIdentity(held),
      });
    });
  } finally {
    await held.close();
  }
}

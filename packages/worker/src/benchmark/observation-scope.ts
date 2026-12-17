import path from 'node:path';
import {
  ensureDirNoFollow,
  fileIdentity,
  lstatNoFollow,
  openDirNoFollow,
  openFileNoFollow,
  removeNoFollow,
  writeFileNoFollow,
} from '@haive/shared/fs-safe';
import {
  ResourceJournal,
  cleanupJournalled,
  type CleanupReport,
  type DockerPort,
  type JournalEntry,
  type OwnerIdentity,
} from './resource-owner.js';

export interface ScopeCleanup {
  report: CleanupReport;
  extra: Array<{ name: string; status: 'verified' | 'unverified' | 'threw' }>;
  scratch: 'removed' | 'kept';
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
  extra?: ReadonlyArray<{ name: string; run: () => Promise<'verified' | 'unverified'> }>;
}

export interface ObservationScope {
  dir: string;
  home: string;
  journal: ResourceJournal;
}

const JOURNAL_FILE = 'journal.json';
const CLAIM_FILE = '.claim';

const persistTo =
  (dir: string) =>
  async (entries: readonly JournalEntry[]): Promise<void> => {
    await writeFileNoFollow(dir, JOURNAL_FILE, `${JSON.stringify(entries, null, 2)}\n`, {
      fileMode: 0o600,
    });
  };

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
  const name = `obs-${identity.observation.replace(/-/g, '').slice(0, 20)}`;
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

    let outcome: { ok: true; value: T } | { ok: false; error: unknown };
    try {
      outcome = { ok: true, value: await work({ dir, home: path.join(dir, 'home'), journal }) };
    } catch (error) {
      outcome = { ok: false, error };
    }

    const extra: ScopeCleanup['extra'] = [];
    for (const step of options.extra ?? []) {
      try {
        extra.push({ name: step.name, status: await step.run() });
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

    const cleanup: ScopeCleanup = { report, extra, scratch };
    return outcome.ok
      ? { ok: true, value: outcome.value, cleanup }
      : { ok: false, error: outcome.error, cleanup };
  } finally {
    await held.close();
  }
}

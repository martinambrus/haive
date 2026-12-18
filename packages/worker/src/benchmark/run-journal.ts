import { randomBytes } from 'node:crypto';
import type { FileHandle } from 'node:fs/promises';
import { artifactRefSchema, idSchema, runResultSchema } from '@haive/module-benchmarks/contracts';
import { canonicalJson } from '@haive/module-benchmarks/pack-codec';
import {
  ensureDirNoFollow,
  lstatNoFollow,
  openFileNoFollow,
  readdirNoFollow,
  removeNoFollow,
  renameNoFollow,
  syncDirectoryNoFollow,
} from '@haive/shared/fs-safe';
import { z } from 'zod';
import { ArtifactStore } from './artifacts.js';

export type JournalRefusalCode =
  | 'intended_changed'
  | 'bundle_changed'
  | 'phase_regression'
  | 'identity_changed'
  | 'corrupt'
  | 'invalid_entry';

/** A refusal leaves the entry file unchanged. `identity_changed`: the write names another
 *  experiment or slot than the run's prior entry. */
export class JournalRefusal extends Error {
  constructor(
    readonly code: JournalRefusalCode,
    message?: string,
  ) {
    super(message ?? `Run journal refused: ${code}`);
    this.name = 'JournalRefusal';
  }
}

const PHASES = ['reserved', 'dispatched', 'published', 'finalized'] as const;
const MAX_ENTRY_BYTES = 1024 * 1024;
const MAX_ENTRIES = 100000;
// Lower case only: an upper case spelling would name a second file for the same run.
const RUN_ID = z.uuid().refine((id) => id === id.toLowerCase());
const ENTRY_FILE = /^([0-9a-f-]{36})\.json$/;

export const journalEntrySchema = z.strictObject({
  schemaVersion: z.literal(1),
  runId: RUN_ID,
  experimentId: RUN_ID,
  slotId: idSchema,
  phase: z.enum(PHASES),
  bundleRef: artifactRefSchema.nullable(),
  intended: runResultSchema.nullable(),
  updatedAt: z.iso.datetime(),
});
export type JournalEntry = z.infer<typeof journalEntrySchema>;

const relOf = (runId: string) => `journal/${runId}.json`;
const markerOf = (experimentId: string) => `experiments/${experimentId}`;
const sameJson = (a: unknown, b: unknown) => canonicalJson(a) === canonicalJson(b);

/** Per-run durable state that makes publication and settlement recoverable. One controller writes a
 *  run's entry at a time; a cross-process race on the same run is not arbitrated here. */
export class RunJournal {
  private ready: Promise<string> | undefined;

  private readonly syncDirectory: (anchor: string, rel: string) => Promise<void>;

  constructor(
    private readonly root: string,
    opts: { syncDirectory?: (anchor: string, rel: string) => Promise<void> } = {},
  ) {
    this.syncDirectory = opts.syncDirectory ?? syncDirectoryNoFollow;
  }

  private anchor(): Promise<string> {
    this.ready ??= ArtifactStore.open(this.root).then((s) => s.root);
    return this.ready;
  }

  async read(runId: string): Promise<JournalEntry | null> {
    if (!RUN_ID.safeParse(runId).success) throw new JournalRefusal('invalid_entry');
    return this.readAt(await this.anchor(), runId);
  }

  async list(): Promise<JournalEntry[]> {
    const anchor = await this.anchor();
    let names;
    try {
      names = await readdirNoFollow(anchor, 'journal', {
        strict: true,
        strictNames: true,
        maxEntries: MAX_ENTRIES,
      });
    } catch {
      throw new JournalRefusal('corrupt');
    }
    const ids = (names ?? [])
      .map((d) => ENTRY_FILE.exec(d.name)?.[1])
      .filter((id): id is string => id !== undefined)
      .sort();
    const out: JournalEntry[] = [];
    for (const id of ids) {
      const entry = await this.readAt(anchor, id);
      if (entry) out.push(entry);
    }
    return out;
  }

  /** Whether this root has been marked as serving the experiment. The marker lives in `experiments/`,
   *  which neither `list()` nor the store's staging recovery scans. */
  async hasExperiment(experimentId: string): Promise<boolean> {
    if (!RUN_ID.safeParse(experimentId).success) throw new JournalRefusal('invalid_entry');
    const anchor = await this.anchor();
    let info;
    try {
      info = await lstatNoFollow(anchor, markerOf(experimentId), { strict: true });
    } catch {
      throw new JournalRefusal('corrupt');
    }
    if (!info) return false;
    if (info.kind !== 'file' || info.stats.nlink !== 1) throw new JournalRefusal('corrupt');
    return true;
  }

  /** Idempotent. Proves only that the root served the experiment, not that it is live. Every call,
   *  an existing marker's included, flushes the marker and its directories before returning, so a
   *  flush an earlier call failed is redone rather than acknowledged unflushed. */
  async markExperiment(experimentId: string): Promise<void> {
    const anchor = await this.anchor();
    if (!(await this.hasExperiment(experimentId))) {
      await ensureDirNoFollow(anchor, 'experiments', { mode: 0o700 });
      try {
        const fh = await openFileNoFollow(anchor, markerOf(experimentId), 'create-exclusive', {
          fileMode: 0o600,
        });
        await fh.close();
      } catch (error) {
        // only a concurrent creation of the same marker is the same outcome
        const code = (error as NodeJS.ErrnoException | undefined)?.code;
        if (code !== 'EEXIST' || !(await this.hasExperiment(experimentId))) throw error;
      }
    }
    const fh = await openFileNoFollow(anchor, markerOf(experimentId), 'read', { strict: true });
    if (!fh) throw new JournalRefusal('corrupt');
    try {
      await fh.sync();
    } finally {
      await fh.close();
    }
    await this.syncDirectory(anchor, 'experiments');
    await this.syncDirectory(anchor, '');
  }

  async write(input: JournalEntry): Promise<void> {
    const parsed = journalEntrySchema.safeParse(input);
    if (!parsed.success) throw new JournalRefusal('invalid_entry');
    const entry = parsed.data;
    const anchor = await this.anchor();
    const prior = await this.readAt(anchor, entry.runId);
    if (prior) {
      if (prior.experimentId !== entry.experimentId || prior.slotId !== entry.slotId)
        throw new JournalRefusal('identity_changed');
      if (PHASES.indexOf(entry.phase) < PHASES.indexOf(prior.phase))
        throw new JournalRefusal('phase_regression');
      if (prior.intended !== null && !sameJson(prior.intended, entry.intended))
        throw new JournalRefusal('intended_changed');
      if (prior.bundleRef !== null && prior.bundleRef !== entry.bundleRef)
        throw new JournalRefusal('bundle_changed');
    }
    const bytes = Buffer.from(canonicalJson(entry));
    if (bytes.length > MAX_ENTRY_BYTES) throw new JournalRefusal('invalid_entry');
    const staging = `journal/.${entry.runId}.${randomBytes(8).toString('hex')}.tmp`;
    let renamed = false;
    try {
      const fh = await openFileNoFollow(anchor, staging, 'create-exclusive', { fileMode: 0o600 });
      try {
        await fh.writeFile(bytes);
        await fh.sync();
      } finally {
        await fh.close();
      }
      await renameNoFollow(anchor, staging, relOf(entry.runId));
      renamed = true;
      await this.syncDirectory(anchor, 'journal');
    } finally {
      if (!renamed) await removeNoFollow(anchor, staging).catch(() => false);
    }
  }

  private async readAt(anchor: string, runId: string): Promise<JournalEntry | null> {
    const rel = relOf(runId);
    let fh: FileHandle | null = null;
    let data: Buffer;
    try {
      const info = await lstatNoFollow(anchor, rel, { strict: true });
      if (!info) return null;
      if (info.kind !== 'file' || info.stats.nlink !== 1 || info.stats.size > MAX_ENTRY_BYTES)
        throw new JournalRefusal('corrupt');
      fh = await openFileNoFollow(anchor, rel, 'read', { strict: true });
      if (!fh) throw new JournalRefusal('corrupt');
      const stat = await fh.stat();
      // nlink 0: a writer's rename replaced the name after the open, so this handle still holds a
      // consistent earlier version. Only a hard link (nlink > 1) is refused.
      if (!stat.isFile() || stat.nlink > 1 || stat.size > MAX_ENTRY_BYTES)
        throw new JournalRefusal('corrupt');
      data = await fh.readFile();
    } catch {
      throw new JournalRefusal('corrupt');
    } finally {
      await fh?.close();
    }
    try {
      const entry = journalEntrySchema.parse(JSON.parse(data.toString('utf8')));
      if (entry.runId !== runId) throw new Error('run id mismatch');
      return entry;
    } catch {
      throw new JournalRefusal('corrupt');
    }
  }
}

// The lease and its secrets live in the controller process: not serializable, no delivery capability for a child (the process boundary is decided in the controller PR).
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { z } from 'zod';
import { getCliProviderMetadata, logger, type CliProviderName } from '@haive/shared';
import {
  ensureDirNoFollow,
  lstatNoFollow,
  openFileNoFollow,
  readTextNoFollow,
  removeNoFollow,
  writeFileNoFollow,
} from '@haive/shared/fs-safe';
import { DEFAULT_INSTALL_ID } from '@haive/shared/naming';
import { SANDBOX_USER_HOME } from '../sandbox/sandbox-identity.js';
import {
  BROKER_REFUSAL_CODES,
  BrokerRefusal,
  EXIT,
  HELPER_IMAGE_ID,
  LEASE_LABEL,
  PLAIN_VOLUME_NAME,
  runHelper,
  scripts,
  writersGone,
  type BrokerRefusalCode,
  type Helper,
} from './credential-broker-volume.js';
import { sealValuesOf } from './child-protocol.js';
import {
  ResourceJournal,
  cleanupJournalled,
  createOwnedVolume,
  resolveIdentity,
  type DockerPort,
  type JournalEntry,
  type OwnerIdentity,
} from './resource-owner.js';

export { BROKER_REFUSAL_CODES, BrokerRefusal, type BrokerRefusalCode };

export type BrokerCli = 'claude-code' | 'codex' | 'antigravity' | 'ollama' | 'gemini';
export type BrokerAuthMode = 'api_key' | 'subscription';
export interface AcquireRequest {
  credentialRef: string;
  observationId: string;
  cli: BrokerCli;
  authMode: BrokerAuthMode;
  /** Caller-computed lowercase sha256 hex; the broker compares it for equality and nothing else. */
  routingHash: string;
}
export interface BrokerOptions {
  registryDir: string;
  docker: DockerPort;
  liveInstallId: string;
  helperImageId: string;
  identity?: { owner: string; experiment: string; observation: string };
  newId?: () => string;
}
export type BrokerOutcome =
  | { ok: true; carried: boolean; generation: number }
  | { ok: false; reason: BlockReason; retained: string[] };
const BLOCK_REASONS = ['writer_alive', 'carry_unverified', 'cleanup_unverified'] as const;
type BlockReason = (typeof BLOCK_REASONS)[number];
const LIST_TIMEOUT_MS = 15_000;

interface Spec {
  mode: BrokerAuthMode;
  env?: readonly string[];
  alias?: boolean;
  file?: string;
}
/** Broker-local on purpose: the shared registries drive production sync-back and would switch it on for antigravity. */
const SPECS: Record<BrokerCli, Spec> = {
  'claude-code': { mode: 'subscription', env: ['CLAUDE_CODE_OAUTH_TOKEN'] },
  ollama: { mode: 'api_key', env: ['ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_API_KEY'], alias: true },
  gemini: { mode: 'api_key', env: ['GEMINI_API_KEY'] },
  codex: { mode: 'subscription', file: 'auth.json' },
  antigravity: { mode: 'subscription', file: 'antigravity-oauth-token' },
};
const AGY_TOKEN = 'antigravity-oauth-token';
const AGY_UNIFIED = `${AGY_TOKEN}-unified`;
const AGY_SESSION = `${AGY_UNIFIED}-session`;
const PLACEHOLDER = 'ollama';
const REF = /^cred_[a-z0-9]{8,32}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const LEASE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const HASH = /^[0-9a-f]{64}$/;
const DEFAULT_IDENTITY = {
  owner: 'credential-broker',
  experiment: '6f1c3a52-9d4e-4b7a-8c21-0e5d7a9b3c14',
  observation: 'b83d9e07-4a15-4c6f-9e2b-7d1a5c8f0e36',
};

const sourceSchema = z.strictObject({
  volume: z.string().regex(PLAIN_VOLUME_NAME),
  generation: z.number().int().min(0),
});
const entrySchema = z.strictObject({
  cli: z.enum(['claude-code', 'codex', 'antigravity', 'ollama', 'gemini']),
  authMode: z.enum(['api_key', 'subscription']),
  label: z.string().min(1).max(64),
  routingHash: z.string().regex(HASH),
  envNames: z.array(z.string()),
  source: sourceSchema.optional(),
  state: z.enum(['ready', 'blocked']),
  blocked: z.strictObject({ reason: z.string(), leaseId: z.string().regex(LEASE_ID) }).optional(),
});
const registrySchema = z.strictObject({
  version: z.literal(1),
  entries: z.record(z.string(), entrySchema),
});
const lockSchema = z.strictObject({
  leaseId: z.string().regex(LEASE_ID),
  observationId: z.string().regex(UUID),
  state: z.enum(['held', 'carrying', 'blocked']),
  source: sourceSchema.optional(),
  preFp: z.string().optional(),
  preFps: z
    .strictObject({
      [AGY_TOKEN]: z.string(),
      [AGY_UNIFIED]: z.string(),
      [AGY_SESSION]: z.string(),
    })
    .optional(),
  carried: z.boolean().optional(),
  /** The carry decision (carried, not newer or home absent) is final; later settles never touch the auth home again. */
  carryDone: z.boolean().optional(),
});
const journalSchema = z.array(
  z.custom<JournalEntry>((v) => typeof (v as JournalEntry | null)?.name === 'string'),
);
const secretsSchema = z.record(z.string(), z.string());
export { registrySchema, REF, SPECS as BROKER_SPECS, type Spec as BrokerSpec };
type Registry = z.infer<typeof registrySchema>;
type Entry = z.infer<typeof entrySchema>;
type Lock = z.infer<typeof lockSchema>;

/** Only absence reads as undefined: an I/O error or a link throws (strict), so a settle never mistakes
 *  an unread lock or journal for none and clears a lease it could not verify. */
async function readJson<T>(dir: string, rel: string, schema: z.ZodType<T>): Promise<T | undefined> {
  const text = await readTextNoFollow(dir, rel, { strict: true });
  if (text === null || text === '') return undefined;
  try {
    return schema.parse(JSON.parse(text));
  } catch {
    throw new BrokerRefusal('registry_invalid');
  }
}
const putJson = (dir: string, rel: string, value: unknown): Promise<unknown> =>
  writeFileNoFollow(dir, rel, JSON.stringify(value), { fileMode: 0o600 });

export class Lease {
  readonly ownedVolumes: readonly string[];
  readonly mounts: readonly { source: string; target: string; readOnly: false; kind: 'auth' }[];
  readonly labels: Readonly<Record<string, string>>;
  readonly #env: Readonly<Record<string, string>>;
  readonly #seal: readonly string[];

  constructor(
    readonly credentialRef: string,
    readonly observationId: string,
    readonly leaseId: string,
    readonly label: string,
    readonly generation: number,
    homes: readonly string[],
    targets: readonly string[],
    env: Record<string, string>,
    seal: readonly string[],
    /** The login file in the first home; null for an env-based login. */
    readonly sealFile: string | null,
  ) {
    this.ownedVolumes = homes;
    this.mounts = homes.map((source, i) => ({
      source,
      target: targets[i]!,
      readOnly: false,
      kind: 'auth',
    }));
    this.labels = { [LEASE_LABEL]: leaseId };
    this.#env = env;
    this.#seal = seal;
  }

  /** The login file's values, a fresh copy per call; empty for an env-based login. */
  sealValues(): string[] {
    return [...this.#seal];
  }

  /** A fresh null-prototype copy per call; every key is private so docker receives names, never values. */
  delivery(): { env: Record<string, string>; privateEnvNames: string[] } {
    const env: Record<string, string> = Object.assign(
      Object.create(null) as Record<string, string>,
      this.#env,
    );
    return { env, privateEnvNames: Object.keys(env) };
  }

  toJSON(): Record<string, unknown> {
    return {
      credentialRef: this.credentialRef,
      observationId: this.observationId,
      leaseId: this.leaseId,
      label: this.label,
      generation: this.generation,
      envNames: Object.keys(this.#env).sort(),
    };
  }
}

/** A volume of the live install's CLI logins: never copied from or carried into. */
export function isLiveAuthVolume(volume: string | undefined, liveInstallId: string): boolean {
  return [DEFAULT_INSTALL_ID, liveInstallId].some((id) => volume?.startsWith(`${id}_cli_auth_`));
}

export class CredentialBroker {
  readonly #identity: OwnerIdentity;
  readonly #locks: string;
  readonly #secrets: string;
  readonly #newId: () => string;
  #chain: Promise<unknown> = Promise.resolve();
  readonly #refChains = new Map<string, Promise<unknown>>();

  constructor(private readonly opts: BrokerOptions) {
    if (!path.isAbsolute(opts.registryDir)) throw new BrokerRefusal('registry_invalid');
    if (!HELPER_IMAGE_ID.test(opts.helperImageId)) throw new BrokerRefusal('registry_invalid');
    this.#identity = resolveIdentity(opts.identity ?? DEFAULT_IDENTITY, opts.liveInstallId);
    this.#locks = path.join(opts.registryDir, 'locks');
    this.#secrets = path.join(opts.registryDir, 'secrets');
    this.#newId = opts.newId ?? randomUUID;
  }

  /** One acquire, finish or recover per ref at a time. Single-process only: cross-process locking is T860. */
  #serial<T>(ref: string, fn: () => Promise<T>): Promise<T> {
    const run = (this.#refChains.get(ref) ?? Promise.resolve()).then(fn);
    const tail = run.catch(() => undefined);
    this.#refChains.set(ref, tail);
    void tail.then(() => {
      if (this.#refChains.get(ref) === tail) this.#refChains.delete(ref);
    });
    return run;
  }

  acquire(req: AcquireRequest): Promise<Lease> {
    return this.#serial(String(req.credentialRef), () => this.#acquire(req));
  }

  /** Read-only availability of one ref, for a preflight: it opens no secret and runs no docker. The
   *  entry must be ready, its secret file (when the secret lives on the host) a regular file with no
   *  group or other permission bit, and no lease live. Refuses with the codes `acquire` uses. */
  async check(ref: string): Promise<void> {
    if (!REF.test(ref)) throw new BrokerRefusal('ref_malformed');
    const entry = (await this.#registry()).entries[ref];
    if (!entry) throw new BrokerRefusal('ref_unknown');
    const spec = this.#readySpec(entry);
    if (spec.env) {
      const file = await lstatNoFollow(this.#secrets, `${ref}.json`, { strict: true });
      if (file === null) throw new BrokerRefusal('secret_missing');
      if (file.kind !== 'file' || (file.stats.mode & 0o077) !== 0)
        throw new BrokerRefusal('secret_exposed');
    }
    if ((await lstatNoFollow(this.#locks, `${ref}.lock`, { strict: true })) !== null)
      throw new BrokerRefusal('lock_held');
  }

  /** The entry's spec once it is ready and its recorded shape fits its CLI. */
  #readySpec(entry: Entry): Spec {
    if (entry.state !== 'ready') throw new BrokerRefusal('blocked');
    const spec = SPECS[entry.cli];
    if (spec.mode !== entry.authMode) throw new BrokerRefusal('auth_mode_mismatch');
    const names = entry.envNames;
    const shapeOk = spec.file
      ? entry.source !== undefined && names.length === 0
      : !entry.source && names.every((n) => spec.env?.includes(n));
    if (!shapeOk) throw new BrokerRefusal('registry_invalid');
    if (isLiveAuthVolume(entry.source?.volume, this.opts.liveInstallId))
      throw new BrokerRefusal('registry_invalid');
    return spec;
  }

  async #acquire(req: AcquireRequest): Promise<Lease> {
    const ref = req.credentialRef;
    if (!REF.test(ref)) throw new BrokerRefusal('ref_malformed');
    if (!UUID.test(req.observationId)) throw new BrokerRefusal('observation_mismatch');
    if (!HASH.test(req.routingHash)) throw new BrokerRefusal('routing_malformed');
    const entry = (await this.#registry()).entries[ref];
    if (!entry) throw new BrokerRefusal('ref_unknown');
    if (entry.cli !== req.cli) throw new BrokerRefusal('cli_mismatch');
    if (entry.authMode !== req.authMode) throw new BrokerRefusal('auth_mode_mismatch');
    if (entry.routingHash !== req.routingHash) throw new BrokerRefusal('routing_mismatch');
    const spec = this.#readySpec(entry);
    // `spawnAndCollect` writes a `docker run`'s stdout to this directory, and the copy helper prints the login.
    if (spec.file && process.env.DEBUG_CLI_STREAM_DIR) throw new BrokerRefusal('seal_unavailable');

    await ensureDirNoFollow(this.opts.registryDir, 'locks', { mode: 0o700 });
    const leaseId = this.#newId();
    const lockName = `${ref}.lock`;
    const lock: Lock = {
      leaseId,
      observationId: req.observationId,
      state: 'held',
      source: entry.source,
    };
    const journal = new ResourceJournal(this.#identity, this.#persist(ref, leaseId));
    let fh: Awaited<ReturnType<typeof openFileNoFollow>>;
    try {
      fh = await openFileNoFollow(this.#locks, lockName, 'create-exclusive', { fileMode: 0o600 });
    } catch {
      throw new BrokerRefusal('lock_held');
    }
    try {
      await fh.writeFile(JSON.stringify(lock)).finally(() => fh.close());
      const env = spec.env ? await this.#env(ref, entry, spec) : {};
      const paths = getCliProviderMetadata(entry.cli as CliProviderName).authConfigPaths;
      const homes: string[] = [];
      for (let i = 0; i < paths.length; i += 1)
        homes.push(await createOwnedVolume(this.opts.docker, journal, 'authhome'));
      const h = this.#helper(journal, leaseId);
      let seal: string[] = [];
      let sealFile = spec.file ?? null;
      for (const [i, home] of homes.entries()) {
        const copy = spec.file !== undefined && i === 0;
        const files = copy
          ? entry.cli === 'antigravity'
            ? [AGY_TOKEN, AGY_UNIFIED, AGY_SESSION]
            : [spec.file!]
          : [null];
        const copied = new Map<string, string>();
        for (const file of files) {
          const r = await runHelper(
            h,
            file ? scripts.copyIn(file, file === AGY_SESSION) : scripts.chown,
            { src: copy ? entry.source!.volume : undefined, dst: home },
          );
          if (r.exitCode === EXIT.absent) {
            if (entry.cli === 'antigravity') continue;
            throw new BrokerRefusal('secret_missing');
          }
          if (r.exitCode === EXIT.emptyHome) throw new BrokerRefusal('secret_blank');
          if (r.exitCode !== 0) throw new BrokerRefusal('helper_failed');
          if (file) copied.set(file, r.stdout);
        }
        if (copy) {
          if (
            entry.cli === 'antigravity' &&
            !copied.has(AGY_TOKEN) &&
            !(copied.has(AGY_UNIFIED) && copied.has(AGY_SESSION))
          )
            throw new BrokerRefusal('secret_missing');
          for (const [file, text] of copied) {
            if (file === AGY_SESSION) continue;
            const values = sealValuesOf(text);
            if (!values) throw new BrokerRefusal('seal_unavailable');
            seal.push(...values);
          }
          // Apply the seal bounds to the combined tokens, too.
          const combined = sealValuesOf(JSON.stringify(seal));
          if (!combined) throw new BrokerRefusal('seal_unavailable');
          seal = combined;
          sealFile = copied.has(spec.file!) ? spec.file! : AGY_UNIFIED;
        }
      }
      const targets = paths.map((p) =>
        p === '~' ? SANDBOX_USER_HOME : path.posix.join(SANDBOX_USER_HOME, p.slice(2)),
      );
      return new Lease(
        ref,
        req.observationId,
        leaseId,
        entry.label,
        entry.source?.generation ?? 0,
        homes,
        targets,
        env,
        seal,
        sealFile,
      );
    } catch (e) {
      const rep = await cleanupJournalled(journal, this.opts.docker);
      if (rep.unverified.length > 0 || rep.refused.length > 0) {
        await putJson(this.#locks, lockName, { ...lock, state: 'blocked' }).catch(() => undefined);
      } else {
        await this.#dropFiles(ref, leaseId).catch(() => undefined);
      }
      throw e;
    }
  }

  finish(lease: Lease): Promise<BrokerOutcome> {
    return this.#serial(lease.credentialRef, () =>
      this.#settle(lease.credentialRef, lease.leaseId),
    );
  }

  async recover(ref: string, holders?: ReadonlySet<string>): Promise<BrokerOutcome> {
    if (!REF.test(ref)) throw new BrokerRefusal('ref_malformed');
    return this.#serial(ref, () => this.#settle(ref, undefined, holders));
  }

  /** A journal write refuses when another lease took the lock, so a stale settle cannot overwrite the newer journal. */
  #persist(ref: string, leaseId: string): (entries: readonly JournalEntry[]) => Promise<void> {
    return async (e) => {
      if (!(await this.#holds(ref, leaseId))) throw new BrokerRefusal('lease_mismatch');
      await putJson(this.#locks, `${ref}.journal.json`, e);
    };
  }

  /** Loads the saved journal verbatim and refuses every entry the broker itself could not have written. */
  #restoreJournal(ref: string, leaseId: string, saved: unknown): ResourceJournal {
    const id = this.#identity.installId.replace(/[^\w]/g, '\\$&');
    const shapes = {
      authhome: { kind: 'volume', name: new RegExp(`^${id}_authhome_[0-9a-f]{32}$`) },
      credhelper: { kind: 'container', name: new RegExp(`^${id}-credhelper-[0-9a-f]{16}$`) },
    } as const;
    let journal: ResourceJournal;
    try {
      journal = ResourceJournal.restore(this.#identity, saved, this.#persist(ref, leaseId));
    } catch {
      throw new BrokerRefusal('registry_invalid');
    }
    for (const e of journal.entries()) {
      const shape = shapes[e.role as keyof typeof shapes];
      if (!shape || e.kind !== shape.kind || !shape.name.test(e.name))
        throw new BrokerRefusal('registry_invalid');
    }
    return journal;
  }

  #helper(journal: ResourceJournal, leaseId: string): Helper {
    return { docker: this.opts.docker, journal, imageId: this.opts.helperImageId, leaseId };
  }

  async #registry(): Promise<Registry> {
    const reg = await readJson(this.opts.registryDir, 'registry.json', registrySchema);
    if (!reg) throw new BrokerRefusal('registry_invalid');
    return reg;
  }

  /** Registry rewrites run one at a time in this process. */
  #mutate(ref: string, fn: (e: Entry) => void): Promise<void> {
    const run = this.#chain.then(async () => {
      const reg = await this.#registry();
      if (!reg.entries[ref]) throw new BrokerRefusal('ref_unknown');
      const before = JSON.stringify(reg);
      fn(reg.entries[ref]);
      if (JSON.stringify(reg) !== before)
        await putJson(this.opts.registryDir, 'registry.json', reg);
    });
    this.#chain = run.catch(() => undefined);
    return run;
  }

  async #env(ref: string, entry: Entry, spec: Spec): Promise<Record<string, string>> {
    const raw = await readJson(this.#secrets, `${ref}.json`, secretsSchema);
    if (!raw) throw new BrokerRefusal('secret_missing');
    if (Object.keys(raw).some((k) => !entry.envNames.includes(k)))
      throw new BrokerRefusal('secret_name_forbidden');
    const out: Record<string, string> = {};
    if (spec.alias) {
      const values = Object.values(raw);
      if (values.length === 0) throw new BrokerRefusal('secret_missing');
      if (values.some((v) => v.trim() === '')) throw new BrokerRefusal('secret_blank');
      if (new Set(values).size > 1) throw new BrokerRefusal('secret_ambiguous');
      if (values[0] === PLACEHOLDER) throw new BrokerRefusal('secret_placeholder');
      for (const n of spec.env!) out[n] = values[0]!;
      return out;
    }
    for (const n of spec.env!) {
      if (raw[n] === undefined) throw new BrokerRefusal('secret_missing');
      if (raw[n].trim() === '') throw new BrokerRefusal('secret_blank');
      out[n] = raw[n];
    }
    return out;
  }

  /** False when the lock on disk holds another lease: a settle that read an older lock must leave that lease's files alone. */
  async #holds(ref: string, leaseId: string): Promise<boolean> {
    const lock = await readJson(this.#locks, `${ref}.lock`, lockSchema);
    return !lock || lock.leaseId === leaseId;
  }

  /** A settle's lock write refuses when another lease took the lock meanwhile. */
  async #putLock(ref: string, lock: Lock): Promise<void> {
    if (!(await this.#holds(ref, lock.leaseId))) throw new BrokerRefusal('lease_mismatch');
    await putJson(this.#locks, `${ref}.lock`, lock);
  }

  /** Deletes the lock and journal only while the lock still holds this settle's lease; another lease's files are left alone. */
  async #dropFiles(ref: string, leaseId: string): Promise<void> {
    if (!(await this.#holds(ref, leaseId))) return;
    await Promise.all([
      removeNoFollow(this.#locks, `${ref}.lock`),
      removeNoFollow(this.#locks, `${ref}.journal.json`),
    ]);
  }

  async #block(
    ref: string,
    lock: Lock,
    reason: BlockReason,
    retained: string[],
  ): Promise<BrokerOutcome> {
    await this.#putLock(ref, { ...lock, state: 'blocked' });
    await this.#mutate(ref, (e) => {
      e.state = 'blocked';
      e.blocked = { reason, leaseId: lock.leaseId };
    });
    logger.warn({ ref, reason, leaseId: lock.leaseId }, 'credential lease blocked');
    return { ok: false, reason, retained };
  }

  /** Undefined when the listing proves nothing. Mounting a missing volume would recreate it empty and unlabelled. */
  async #volumeExists(name: string): Promise<boolean | undefined> {
    const r = await this.opts
      .docker(['volume', 'ls', '--filter', `name=${name}`, '--format', '{{.Name}}'], {
        timeoutMs: LIST_TIMEOUT_MS,
      })
      .catch(() => undefined);
    if (!r || r.exitCode !== 0 || r.timedOut) return undefined;
    return r.stdout.split('\n').includes(name);
  }

  /** The one path for finish and recover: prove no writer, carry a newer credential, then clear what was proven. */
  async #settle(
    ref: string,
    leaseId?: string,
    holders?: ReadonlySet<string>,
  ): Promise<BrokerOutcome> {
    const entry = (await this.#registry()).entries[ref];
    if (!entry) throw new BrokerRefusal('ref_unknown');
    let lock = await readJson(this.#locks, `${ref}.lock`, lockSchema);
    if (!lock) {
      if (leaseId !== undefined) throw new BrokerRefusal('lease_mismatch');
      await removeNoFollow(this.#locks, `${ref}.lock`);
      if (entry.state === 'blocked') {
        const reason = BLOCK_REASONS.find((r) => r === entry.blocked?.reason);
        return { ok: false, reason: reason ?? 'cleanup_unverified', retained: [] };
      }
      return { ok: true, carried: false, generation: entry.source?.generation ?? 0 };
    }
    if (leaseId !== undefined && lock.leaseId !== leaseId)
      throw new BrokerRefusal('lease_mismatch');
    if (leaseId === undefined && holders && !holders.has(lock.observationId))
      throw new BrokerRefusal('lock_held');
    const saved = (await readJson(this.#locks, `${ref}.journal.json`, journalSchema)) ?? [];
    const journal = this.#restoreJournal(ref, lock.leaseId, saved);
    const homes = saved
      .filter((e) => e.kind === 'volume' && e.role === 'authhome')
      .map((e) => e.name);
    if ((await writersGone(this.opts.docker, homes, lock.leaseId)) !== 'gone') {
      return this.#block(ref, lock, 'writer_alive', homes);
    }
    const spec = SPECS[entry.cli];
    let carried = lock.carried === true;
    const src = lock.source;
    if (
      entry.cli === 'antigravity' &&
      entry.source &&
      src &&
      lock.carryDone !== true &&
      (!carried || lock.preFps !== undefined)
    ) {
      if (
        entry.source.volume !== src.volume ||
        entry.source.generation !== src.generation ||
        isLiveAuthVolume(src.volume, this.opts.liveInstallId)
      )
        return this.#block(ref, lock, 'carry_unverified', homes);
      const h = this.#helper(journal, lock.leaseId);
      const names = [AGY_TOKEN, AGY_UNIFIED, AGY_SESSION] as const;
      const current = {} as Record<(typeof names)[number], string>;
      for (const name of names) {
        const fp = await runHelper(h, scripts.fingerprint(name), { src: src.volume });
        if (fp.exitCode !== 0 || fp.stdout.trim() === '')
          return this.#block(ref, lock, 'carry_unverified', homes);
        current[name] = fp.stdout.trim();
      }
      if (!lock.preFps) {
        // Legacy preFp describes only the old token. Persist every other name,
        // including absence, before the first source write.
        lock = {
          ...lock,
          state: 'carrying',
          preFps: {
            ...current,
            [AGY_TOKEN]: lock.preFp ?? current[AGY_TOKEN],
          },
        };
        await this.#putLock(ref, lock);
      }
      const home = homes[0];
      const listed = home === undefined ? false : await this.#volumeExists(home);
      if (listed === undefined) return this.#block(ref, lock, 'carry_unverified', homes);
      const present = new Set<string>();
      if (listed && home !== undefined) {
        // Validate ALL home files before writing ANY source file. Empty session
        // markers are expected; empty tokens block even when another layout works.
        for (const name of names) {
          const r = await runHelper(h, scripts.checkCarry(name, name === AGY_SESSION), {
            src: home,
          });
          if (r.exitCode === 0) present.add(name);
          else if (r.exitCode !== EXIT.homeAbsent)
            return this.#block(ref, lock, 'carry_unverified', homes);
        }
      }
      if (present.has(AGY_UNIFIED) !== present.has(AGY_SESSION)) {
        logger.warn(
          { ref, presentNames: names.filter((name) => present.has(name)) },
          'incomplete Antigravity home pair skipped during carry',
        );
      }
      for (const name of names) {
        // A prior rename or independent source update decides this name only.
        // Recovery must still consider every remaining name.
        if (current[name] !== lock.preFps![name]) {
          carried = true;
          continue;
        }
        if (!present.has(name) || home === undefined) continue;
        if (name !== AGY_TOKEN && !(present.has(AGY_UNIFIED) && present.has(AGY_SESSION))) continue;
        const r = await runHelper(
          h,
          scripts.carry(name, this.#newId(), name === AGY_SESSION, lock.preFps![name]),
          {
            src: home,
            dst: src.volume,
          },
        );
        if (r.exitCode === 0 || r.exitCode === EXIT.sourceChanged) carried = true;
        else if (r.exitCode !== EXIT.notNewer && r.exitCode !== EXIT.homeAbsent)
          return this.#block(ref, lock, 'carry_unverified', homes);
      }
      lock = { ...lock, carryDone: true, ...(carried ? { carried: true } : {}) };
      await this.#putLock(ref, lock);
    }
    if (
      entry.cli !== 'antigravity' &&
      spec.file &&
      entry.source &&
      src &&
      !carried &&
      lock.carryDone !== true
    ) {
      if (entry.source.volume !== src.volume || entry.source.generation !== src.generation) {
        return this.#block(ref, lock, 'carry_unverified', homes);
      }
      // A lock written before the live-volume refusal may still name a live login: never mount it.
      if (isLiveAuthVolume(src.volume, this.opts.liveInstallId))
        return this.#block(ref, lock, 'carry_unverified', homes);
      const h = this.#helper(journal, lock.leaseId);
      const fp = await runHelper(h, scripts.fingerprint(spec.file), { src: src.volume });
      const now = fp.stdout.trim();
      if (fp.exitCode !== 0 || now === '') return this.#block(ref, lock, 'carry_unverified', homes);
      if (lock.preFp === undefined) {
        lock = { ...lock, state: 'carrying', preFp: now };
        await this.#putLock(ref, lock);
      } else if (now !== lock.preFp) {
        carried = true;
      }
      let present = false;
      if (!carried && homes[0] !== undefined) {
        const listed = await this.#volumeExists(homes[0]);
        if (listed === undefined) return this.#block(ref, lock, 'carry_unverified', homes);
        present = listed;
      }
      if (present) {
        const r = await runHelper(h, scripts.carry(spec.file, this.#newId()), {
          src: homes[0],
          dst: src.volume,
        });
        if (r.exitCode === 0) carried = true;
        else if (r.exitCode !== EXIT.notNewer && r.exitCode !== EXIT.homeAbsent)
          return this.#block(ref, lock, 'carry_unverified', homes);
      }
      // Checkpoint before cleanup deletes the home: a later settle must not mount it again (Docker would recreate it empty and unlabelled).
      lock = { ...lock, carryDone: true, ...(carried ? { carried: true } : {}) };
      await this.#putLock(ref, lock);
    }
    if (carried) {
      const from = src?.generation;
      await this.#mutate(ref, (e) => {
        if (e.source && e.source.generation === from) e.source.generation += 1;
      });
    }
    if (!(await this.#holds(ref, lock.leaseId))) throw new BrokerRefusal('lease_mismatch');
    const rep = await cleanupJournalled(journal, this.opts.docker);
    if (rep.unverified.length > 0 || rep.refused.length > 0) {
      return this.#block(
        ref,
        lock,
        'cleanup_unverified',
        [...rep.unverified, ...rep.refused].filter((e) => e.kind === 'volume').map((e) => e.name),
      );
    }
    await this.#mutate(ref, (e) => {
      e.state = 'ready';
      delete e.blocked;
    });
    await this.#dropFiles(ref, lock.leaseId);
    const generation = (await this.#registry()).entries[ref]?.source?.generation ?? 0;
    return { ok: true, carried, generation };
  }
}

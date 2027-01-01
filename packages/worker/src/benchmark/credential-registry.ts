import path from 'node:path';
import { canonicalJson, sha256 } from '@haive/module-benchmarks/pack-codec';
import {
  ensureDirNoFollow,
  lstatNoFollow,
  readTextNoFollow,
  removeNoFollow,
  writeFileNoFollow,
} from '@haive/shared/fs-safe';
import { installId } from '@haive/shared/naming';
import { PLAIN_VOLUME_NAME } from './credential-broker-volume.js';
import {
  BROKER_SPECS,
  REF,
  registrySchema,
  isLiveAuthVolume,
  type BrokerCli,
} from './credential-broker.js';
import { EgressRefusal } from './egress-refusal.js';
import { egressProfile } from './egress-profile.js';

export const REGISTER_REFUSAL_CODES = [
  'ref_malformed',
  'transport_unknown',
  'cli_unsupported',
  'source_volume_required',
  'source_volume_unexpected',
  'source_volume_invalid',
  'source_volume_live',
  'source_volume_registered',
  'install_id_invalid',
  'secret_unexpected',
  'registry_dir_invalid',
  'registry_dir_exposed',
  'label_invalid',
  'secret_blank',
  'secret_malformed',
  'secret_too_large',
  'secret_placeholder',
  'registry_locked',
  'registry_invalid',
  'ref_exists',
  'write_failed',
  'stdin_is_tty',
  'secret_timeout',
  'stdin_failed',
] as const;
export type RegisterRefusalCode = (typeof REGISTER_REFUSAL_CODES)[number];

/** The code is the contract and the message repeats it: no value ever travels in a refusal. */
export class RegisterRefusal extends Error {
  constructor(readonly code: RegisterRefusalCode) {
    super(code);
    this.name = 'RegisterRefusal';
  }
}

export const MAX_SECRET_BYTES = 4096;
export const STDIN_SECRET_MAX_BYTES = MAX_SECRET_BYTES + 1;
export const STDIN_SECRET_TIMEOUT_MS = 30_000;
const LABEL = /^[A-Za-z0-9 ._-]{1,64}$/;
const PLACEHOLDER = 'ollama';
const LOCK = 'registry.lock';

/** Equality-only fingerprint the broker compares at acquire: the transport's egress profile, canonicalized. */
export function routingHashFor(transport: string): string {
  const p = egressProfile(transport);
  return sha256(
    canonicalJson({
      version: p.version,
      transport: p.transport,
      adapter: p.adapter,
      domains: p.domains,
    }),
  );
}

export interface RegisterInput {
  registryDir: string;
  ref: string;
  transport: string;
  label?: string;
  secret?: string;
  sourceVolume?: string;
}
export interface Registered {
  ref: string;
  transport: string;
  cli: BrokerCli;
  authMode: 'api_key' | 'subscription';
  label: string;
}

/** Resolve and validate the auth source before the command decides whether to read stdin. */
export function registrationSource(transport: string, sourceVolume?: string) {
  let profile: ReturnType<typeof egressProfile>;
  try {
    profile = egressProfile(transport);
  } catch (e) {
    if (e instanceof EgressRefusal) throw new RegisterRefusal('transport_unknown');
    throw e;
  }
  const cli = profile.adapter as BrokerCli;
  const spec = BROKER_SPECS[cli];
  if (!spec?.env && !spec?.file) throw new RegisterRefusal('cli_unsupported');
  if (spec.env && sourceVolume !== undefined) throw new RegisterRefusal('source_volume_unexpected');
  if (spec.file) {
    if (sourceVolume === undefined) throw new RegisterRefusal('source_volume_required');
    if (typeof sourceVolume !== 'string' || !PLAIN_VOLUME_NAME.test(sourceVolume))
      throw new RegisterRefusal('source_volume_invalid');
    let live: string;
    try {
      live = installId();
    } catch {
      throw new RegisterRefusal('install_id_invalid');
    }
    if (isLiveAuthVolume(sourceVolume, live)) throw new RegisterRefusal('source_volume_live');
  }
  return { cli, spec, ...(spec.file ? { source: { volume: sourceVolume!, generation: 0 } } : {}) };
}

function validate(input: RegisterInput) {
  const { ref, transport, secret } = input;
  if (typeof ref !== 'string' || !REF.test(ref)) throw new RegisterRefusal('ref_malformed');
  const { cli, spec, source } = registrationSource(transport, input.sourceVolume);
  if (typeof input.registryDir !== 'string' || !path.isAbsolute(input.registryDir))
    throw new RegisterRefusal('registry_dir_invalid');
  const label = input.label ?? ref;
  if (!LABEL.test(label) || (typeof secret === 'string' && secret !== '' && label.includes(secret)))
    throw new RegisterRefusal('label_invalid');
  if (spec.file) {
    if (secret !== undefined) throw new RegisterRefusal('secret_unexpected');
    return { cli, spec, label, envNames: [], source };
  }
  if (typeof secret !== 'string' || secret.trim() === '') throw new RegisterRefusal('secret_blank');
  if (Buffer.byteLength(secret) > MAX_SECRET_BYTES) throw new RegisterRefusal('secret_too_large');
  if (/[\r\n\0]/.test(secret) || secret !== secret.trim())
    throw new RegisterRefusal('secret_malformed');
  if (cli === 'ollama' && secret === PLACEHOLDER) throw new RegisterRefusal('secret_placeholder');
  return { cli, spec, label, envNames: [...spec.env!], source };
}

const isExists = (e: unknown): boolean => (e as NodeJS.ErrnoException | null)?.code === 'EEXIST';

/** A directory only the owner can use; anything else is refused before a byte is written. */
async function assertPrivateDir(anchor: string, rel: string, absent: 'ok' | 'invalid') {
  let found: Awaited<ReturnType<typeof lstatNoFollow>>;
  try {
    found = await lstatNoFollow(anchor, rel, { strict: true });
  } catch {
    throw new RegisterRefusal('registry_dir_invalid');
  }
  if (found === null) {
    if (absent === 'invalid') throw new RegisterRefusal('registry_dir_invalid');
    return false;
  }
  if (found.kind !== 'directory') throw new RegisterRefusal('registry_dir_invalid');
  if ((found.stats.mode & 0o077) !== 0) throw new RegisterRefusal('registry_dir_exposed');
  return true;
}

async function readRegistry(dir: string) {
  let text: string | null;
  try {
    text = await readTextNoFollow(dir, 'registry.json', { strict: true });
  } catch {
    throw new RegisterRefusal('registry_invalid');
  }
  if (text === null) return { version: 1 as const, entries: {} };
  try {
    return registrySchema.parse(JSON.parse(text));
  } catch {
    throw new RegisterRefusal('registry_invalid');
  }
}

async function write(input: RegisterInput, v: ReturnType<typeof validate>): Promise<void> {
  const dir = input.registryDir;
  const parent = path.dirname(dir);
  const base = path.basename(dir);
  if (base === '') throw new RegisterRefusal('registry_dir_invalid');
  try {
    if ((await lstatNoFollow(parent, '', { strict: true }))?.kind !== 'directory')
      throw new RegisterRefusal('registry_dir_invalid');
  } catch (e) {
    throw e instanceof RegisterRefusal ? e : new RegisterRefusal('registry_dir_invalid');
  }
  if (!(await assertPrivateDir(parent, base, 'ok')))
    await ensureDirNoFollow(parent, base, { mode: 0o700 });

  try {
    await writeFileNoFollow(dir, LOCK, '', { mode: 'create-exclusive', fileMode: 0o600 });
  } catch (e) {
    throw isExists(e) ? new RegisterRefusal('registry_locked') : e;
  }
  try {
    const reg = await readRegistry(dir);
    if (Object.hasOwn(reg.entries, input.ref)) throw new RegisterRefusal('ref_exists');
    if (
      v.source &&
      Object.values(reg.entries).some((entry) => entry.source?.volume === v.source!.volume)
    )
      throw new RegisterRefusal('source_volume_registered');
    const file = v.spec.env ? `secrets/${input.ref}.json` : undefined;
    if (file) {
      if (!(await assertPrivateDir(dir, 'secrets', 'ok')))
        await ensureDirNoFollow(dir, 'secrets', { mode: 0o700 });
      const name = v.spec.env![0]!;
      try {
        await writeFileNoFollow(dir, file, JSON.stringify({ [name]: input.secret }), {
          mode: 'create-exclusive',
          fileMode: 0o600,
        });
      } catch (e) {
        throw isExists(e) ? new RegisterRefusal('ref_exists') : e;
      }
    }
    try {
      const next = registrySchema.parse({
        version: 1,
        entries: {
          ...reg.entries,
          [input.ref]: {
            cli: v.cli,
            authMode: v.spec.mode,
            label: v.label,
            routingHash: routingHashFor(input.transport),
            envNames: v.envNames,
            ...(v.source ? { source: v.source } : {}),
            state: 'ready',
          },
        },
      });
      await writeFileNoFollow(dir, 'registry.json', JSON.stringify(next), { fileMode: 0o600 });
    } catch {
      if (file) await removeNoFollow(dir, file).catch(() => undefined);
      throw new RegisterRefusal('write_failed');
    }
  } finally {
    await removeNoFollow(dir, LOCK).catch(() => undefined);
  }
}

/** Owner-only writer of the registry the broker reads: validates everything, then writes the entry and, for env auth, the secret (0600). */
export async function registerCredential(input: RegisterInput): Promise<Registered> {
  const v = validate(input);
  try {
    await write(input, v);
  } catch (e) {
    throw e instanceof RegisterRefusal ? e : new RegisterRefusal('write_failed');
  }
  return {
    ref: input.ref,
    transport: input.transport,
    cli: v.cli,
    authMode: v.spec.mode,
    label: v.label,
  };
}

export interface StdinSecretOptions {
  stdin?: NodeJS.ReadableStream & { isTTY?: boolean };
  maxBytes?: number;
  timeoutMs?: number;
}

/** The whole of stdin, minus one trailing newline. Reads no env and no argv; a terminal is refused. */
export function readStdinSecret(opts: StdinSecretOptions = {}): Promise<string> {
  const stdin: NodeJS.ReadableStream & { isTTY?: boolean } = opts.stdin ?? process.stdin;
  const { maxBytes = STDIN_SECRET_MAX_BYTES, timeoutMs = STDIN_SECRET_TIMEOUT_MS } = opts;
  if (stdin.isTTY === true) return Promise.reject(new RegisterRefusal('stdin_is_tty'));
  return new Promise<string>((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    const settle = (finish: () => void) => {
      clearTimeout(timer);
      stdin.off('data', onData);
      stdin.off('end', onEnd);
      stdin.off('error', onError);
      stdin.off('close', onEnd);
      stdin.pause();
      finish();
    };
    const fail = (code: RegisterRefusalCode) => settle(() => reject(new RegisterRefusal(code)));
    const onData = (chunk: Buffer | string) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      size += buf.length;
      if (size > maxBytes) return fail('secret_too_large');
      chunks.push(buf);
    };
    const onEnd = () =>
      settle(() => {
        let text: string;
        try {
          text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(
            Buffer.concat(chunks),
          );
        } catch {
          return reject(new RegisterRefusal('secret_malformed'));
        }
        resolve(
          text.endsWith('\r\n')
            ? text.slice(0, -2)
            : text.endsWith('\n')
              ? text.slice(0, -1)
              : text,
        );
      });
    const onError = () => fail('stdin_failed');
    const timer = setTimeout(() => fail('secret_timeout'), timeoutMs);
    stdin.on('data', onData);
    stdin.on('end', onEnd);
    stdin.on('error', onError);
    stdin.on('close', onEnd);
  });
}

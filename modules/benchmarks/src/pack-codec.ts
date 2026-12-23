import { createHash } from 'node:crypto';
import {
  openFileNoFollow,
  readdirNoFollow,
  toSafeRel,
  decodeUtf8Strict,
} from '@haive/shared/fs-safe';
import { visitCredentials } from '@haive/shared/credential-scan';
import {
  manifestBodySchema,
  packManifestSchema,
  type Pack,
  type PackManifest,
  type ObjectRef,
  type SecretLocation,
} from './contracts.js';

export const PACK_LIMITS = Object.freeze({
  packBytes: 2 * 1024 * 1024,
  sourceBytes: 128 * 1024,
  sourceFiles: 40,
  entries: 256,
  depth: 16,
  jsonBytes: 512 * 1024,
});
export type PackLimits = { [K in keyof typeof PACK_LIMITS]: number };
/** A JSON size, depth, entry or field limit was exceeded. The class, not the message, tells a
 * limit from malformed or non-JSON input; the messages are unchanged. */
export class JsonLimitError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'JsonLimitError';
  }
}
export type LimitOverrides = Partial<PackLimits>;
const limitsOf = (overrides: LimitOverrides): PackLimits => {
  const limits = { ...PACK_LIMITS, ...overrides };
  if (Object.values(limits).some((n) => !Number.isSafeInteger(n) || n < 0))
    throw new Error('Invalid codec limits');
  return limits;
};
export const sha256 = (bytes: string | Buffer) => createHash('sha256').update(bytes).digest('hex');
const compareKeys = (a: string, b: string): number => {
  const left = Array.from(a, (s) => s.codePointAt(0)!);
  const right = Array.from(b, (s) => s.codePointAt(0)!);
  for (let i = 0; i < Math.min(left.length, right.length); i++)
    if (left[i] !== right[i]) return left[i]! - right[i]!;
  return left.length - right.length;
};
const validString = (s: string) => {
  if (!s.isWellFormed()) throw new Error('Invalid Unicode');
  return s;
};
/** Optional JSON-pointer array caps apply only to the named fields, never their children. */
export function canonicalJson(
  value: unknown,
  overrides: LimitOverrides = {},
  arrayEntries: Readonly<Record<string, number>> = {},
): string {
  return encodeCanonicalJson(value, overrides, arrayEntries);
}
function encodeCanonicalJson(
  value: unknown,
  overrides: LimitOverrides,
  arrayEntries: Readonly<Record<string, number>>,
  visitString?: (text: string) => void,
): string {
  const limits = limitsOf(overrides);
  if (Object.values(arrayEntries).some((n) => !Number.isSafeInteger(n) || n < 0))
    throw new Error('Invalid JSON array limits');
  const seen = new Set<object>();
  let usedBytes = 0;
  const charge = (token: string): string => {
    usedBytes += Buffer.byteLength(token);
    if (usedBytes > limits.jsonBytes) throw new JsonLimitError('JSON byte limit');
    return token;
  };
  const quote = (text: string): string => {
    validString(text);
    if (text.length > limits.jsonBytes || Buffer.byteLength(text) > limits.jsonBytes)
      throw new JsonLimitError('JSON byte limit');
    visitString?.(text);
    return charge(JSON.stringify(text));
  };
  const encode = (v: unknown, depth: number, path: string): string => {
    if (depth > limits.depth) throw new JsonLimitError('JSON depth limit');
    if (v === null) return charge('null');
    if (typeof v === 'string') return quote(v);
    if (typeof v === 'boolean') return charge(JSON.stringify(v));
    if (typeof v === 'number' && Number.isFinite(v)) return charge(JSON.stringify(v));
    if (typeof v !== 'object' || seen.has(v)) throw new Error('Non-JSON value');
    seen.add(v);
    try {
      if (Array.isArray(v)) {
        if (v.length > (Object.hasOwn(arrayEntries, path) ? arrayEntries[path]! : limits.entries))
          throw new JsonLimitError('JSON entry limit or sparse array');
        if (Reflect.ownKeys(v).length !== v.length + 1)
          throw new Error('JSON entry limit or sparse array');
        const parts = [charge('[')];
        for (let i = 0; i < v.length; i++) {
          const descriptor = Object.getOwnPropertyDescriptor(v, String(i));
          if (!descriptor || !('value' in descriptor)) throw new Error('Non-JSON array');
          if (i > 0) parts.push(charge(','));
          parts.push(encode(descriptor.value, depth + 1, path + '/' + i));
        }
        parts.push(charge(']'));
        return parts.join('');
      }
      if (Object.getPrototypeOf(v) !== Object.prototype && Object.getPrototypeOf(v) !== null)
        throw new Error('Non-JSON object');
      const keys = Object.keys(v).sort(compareKeys);
      if (keys.length > limits.entries || Reflect.ownKeys(v).length !== keys.length)
        throw new JsonLimitError('JSON field limit');
      return (
        charge('{') +
        keys
          .map((k, index) => {
            const descriptor = Object.getOwnPropertyDescriptor(v, k)!;
            if (!('value' in descriptor)) throw new Error('Non-JSON accessor');
            return (
              (index > 0 ? charge(',') : '') +
              quote(k) +
              charge(':') +
              encode(
                descriptor.value,
                depth + 1,
                path + '/' + k.replaceAll('~', '~0').replaceAll('/', '~1'),
              )
            );
          })
          .join('') +
        charge('}')
      );
    } finally {
      seen.delete(v);
    }
  };
  const result = encode(value, 0, '');
  if (Buffer.byteLength(result) > limits.jsonBytes) throw new JsonLimitError('JSON byte limit');
  return result;
}

/** A bounded JSON reader: JSON.parse alone silently accepts duplicate (including escaped) keys. */
export function parseStrictJson(bytes: Buffer, overrides: LimitOverrides = {}): unknown {
  const limits = limitsOf(overrides);
  if (bytes.length > limits.jsonBytes) throw new JsonLimitError('JSON byte limit');
  const text = decodeUtf8Strict(bytes);
  if (text === null || text.charCodeAt(0) === 0xfeff) throw new Error('Invalid UTF-8/BOM');
  let pos = 0;
  const ws = () => {
    while (/[ \t\r\n]/.test(text[pos] ?? '') && pos < text.length) pos++;
  };
  const string = (): string => {
    const start = pos++;
    while (pos < text.length) {
      const ch = text[pos++];
      if (ch === '\\') pos++;
      else if (ch === '"') return validString(JSON.parse(text.slice(start, pos)) as string);
    }
    throw new Error('Unclosed JSON string');
  };
  const read = (depth: number): unknown => {
    if (depth > limits.depth) throw new JsonLimitError('JSON depth limit');
    ws();
    const ch = text[pos];
    if (ch === '"') return string();
    if (ch === '{' || ch === '[') {
      pos++;
      ws();
      const object = ch === '{';
      const close = object ? '}' : ']';
      const out: Record<string, unknown> = Object.create(null);
      const arr: unknown[] = [];
      const keys = new Set<string>();
      let entries = 0;
      if (text[pos] === close) {
        pos++;
        return object ? out : arr;
      }
      while (pos < text.length) {
        if (++entries > limits.entries) throw new JsonLimitError('JSON entry limit');
        ws();
        if (object) {
          if (text[pos] !== '"') throw new Error('JSON key expected');
          const key = string();
          if (keys.has(key)) throw new Error('Duplicate JSON key');
          keys.add(key);
          ws();
          if (text[pos++] !== ':') throw new Error('JSON colon expected');
          out[key] = read(depth + 1);
        } else arr.push(read(depth + 1));
        ws();
        const delimiter = text[pos++];
        if (delimiter === close) return object ? out : arr;
        if (delimiter !== ',') throw new Error('JSON delimiter expected');
      }
      throw new Error('Unclosed JSON object');
    }
    const token = /^(?:true|false|null|-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?)/.exec(
      text.slice(pos),
    )?.[0];
    if (!token) throw new Error('Invalid JSON value');
    pos += token.length;
    const value = JSON.parse(token) as unknown;
    if (typeof value === 'number' && !Number.isFinite(value))
      throw new Error('Non-finite JSON number');
    return value;
  };
  const result = read(0);
  ws();
  if (pos !== text.length) throw new Error('Trailing JSON bytes');
  return result;
}
export function assertSafeData(
  value: unknown,
  arrayEntries: Readonly<Record<string, number>> = {},
): void {
  // The bounded encoder walks original values and keys before JSON escaping can
  // hide quoted assignments. Scan the result too for structured key/value pairs.
  const scan = (text: string) => {
    const hit = firstCredential(Buffer.from(text));
    if (hit) throw new SecretRefusal(locateInValue(value) ?? { rule: hit.rule });
  };
  scan(encodeCanonicalJson(value, {}, arrayEntries, scan));
}
export class SecretRefusal extends Error {
  constructor(readonly secretRefusal: SecretLocation) {
    super('Secret-looking material refused');
    this.name = 'SecretRefusal';
  }
}
type CredentialHit = Pick<SecretLocation, 'rule'> & { line: number };
function firstCredential(data: Buffer): CredentialHit | null {
  // Binary bundles are scanned too; NUL must not bypass the shared text scanner.
  let hit: CredentialHit | null = null;
  visitCredentials(data.toString('latin1').replaceAll('\0', ''), (line, rule) => {
    hit ??= { rule, line };
  });
  return hit;
}
const trips = (text: string): boolean => firstCredential(Buffer.from(text)) !== null;
/** Adds what names the place; a name that itself trips the scan is left out. */
export function secretAt(
  location: SecretLocation,
  place: { member?: string; path?: string; pointer?: string },
): SecretLocation {
  const safe = Object.entries(place).filter(
    ([, name]) => name !== undefined && name.length <= 1024 && !trips(name),
  );
  return { ...location, ...Object.fromEntries(safe) };
}
function locateInValue(value: unknown, keys: string[] = []): SecretLocation | null {
  const at = (rule: SecretLocation['rule'], segments: string[], line?: number): SecretLocation => {
    const location = { rule, ...(line === undefined ? {} : { line }) };
    // An escaped pointer can hide what a raw key shows, so the keys are checked too.
    if (!segments.length || segments.some(trips)) return location;
    const pointer = segments.map((k) => `/${k.replaceAll('~', '~0').replaceAll('/', '~1')}`);
    return secretAt(location, { pointer: pointer.join('') });
  };
  if (keys.length > PACK_LIMITS.depth) return null;
  if (typeof value === 'string') {
    const hit = firstCredential(Buffer.from(value));
    return hit ? at(hit.rule, keys, hit.line) : null;
  }
  if (!value || typeof value !== 'object') return null;
  for (const [key, child] of Object.entries(value)) {
    const own = firstCredential(Buffer.from(key));
    if (own) return at(own.rule, [...keys, key]);
    const found = locateInValue(child, [...keys, key]);
    if (found) return found;
    if (child === null || typeof child !== 'object') {
      const pair = firstCredential(Buffer.from(JSON.stringify({ [key]: child })));
      if (pair) return at(pair.rule, [...keys, key]);
    }
  }
  return null;
}
/** The first hit in stored bytes: a JSON pointer where they are a JSON document, else a line. */
export function locateCredential(data: Buffer): SecretLocation | null {
  const hit = firstCredential(data);
  if (!hit) return null;
  let value: unknown;
  try {
    value = JSON.parse(data.toString('utf8'));
  } catch {
    return hit;
  }
  return (value && typeof value === 'object' ? locateInValue(value) : null) ?? hit;
}
// A parent directory may be shared only with exactly the same spelling. Comparing
// every prefix also catches aliases whose leaves differ and file/directory conflicts.
function assertDistinctPaths(files: PackManifest['inputs']['files']): void {
  const nodes = new Map<string, { spelling: string; directory: boolean }>();
  for (const file of files) {
    const parts = file.path.split('/');
    for (let i = 1; i <= parts.length; i++) {
      const spelling = parts.slice(0, i).join('/');
      const folded = spelling.normalize('NFC').toUpperCase().toLowerCase().normalize('NFC');
      const directory = i < parts.length;
      const prior = nodes.get(folded);
      if (prior && (!prior.directory || !directory || prior.spelling !== spelling))
        throw new Error('Duplicate/colliding paths');
      nodes.set(folded, { spelling, directory });
    }
  }
}
function validateManifest(value: unknown, overrides: LimitOverrides): PackManifest {
  const limits = limitsOf(overrides);
  canonicalJson(value, limits);
  const manifest = packManifestSchema.parse(value);
  assertDistinctPaths(manifest.inputs.files);
  if (
    new Set(manifest.inputs.fixtures.map((f) => f.unitId)).size !== manifest.inputs.fixtures.length
  )
    throw new Error('Duplicate fixture unit');
  if (
    manifest.inputs.files.length > limits.sourceFiles ||
    manifest.inputs.files.reduce((sum, f) => sum + f.bytes, 0) > limits.sourceBytes
  )
    throw new Error('Source limit');
  if (manifest.inputs.files.some((f) => f.path.split('/').length > limits.depth))
    throw new Error('Path depth limit');
  if (
    manifest.inputHash !== sealManifest(manifest, limits).inputHash ||
    manifest.keyHash !== sealManifest(manifest, limits).keyHash
  )
    throw new Error('Manifest hash mismatch');
  assertSafeData(manifest);
  return manifest;
}
export function sealManifest(value: unknown, overrides: LimitOverrides = {}): PackManifest {
  canonicalJson(value, overrides);
  if (value === null || typeof value !== 'object' || Array.isArray(value))
    throw new Error('Manifest expected');
  const { inputHash: _input, keyHash: _key, ...body } = value as Record<string, unknown>;
  const parsed = manifestBodySchema.parse(body);
  assertDistinctPaths(parsed.inputs.files);
  const { key, ...inputs } = parsed;
  return {
    ...parsed,
    inputHash: sha256(canonicalJson(inputs, overrides)),
    keyHash: sha256(canonicalJson(key, overrides)),
  };
}
function references(manifest: PackManifest): ObjectRef[] {
  const refs: ObjectRef[] = [];
  const visit = (value: unknown) => {
    if (!value || typeof value !== 'object') return;
    if ('sha256' in value && 'bytes' in value) {
      refs.push(value as ObjectRef);
      return;
    }
    Object.values(value).forEach(visit);
  };
  visit(manifest);
  return refs;
}
export function validatePack(pack: Pack, overrides: LimitOverrides = {}): Pack {
  const limits = limitsOf(overrides);
  const manifest = validateManifest(pack.manifest, limits);
  const refs = references(manifest);
  const expected = new Set(refs.map((ref) => ref.sha256));
  if (pack.objects.size > limits.entries || pack.objects.size !== expected.size)
    throw new Error('Missing/unreferenced objects');
  let bytes = Buffer.byteLength(canonicalJson(manifest, limits));
  for (const [hash, data] of pack.objects) {
    bytes += data.length;
    if (bytes > limits.packBytes) throw new Error('Pack byte limit');
    if (
      !expected.has(hash) ||
      sha256(data) !== hash ||
      refs.some((r) => r.sha256 === hash && r.bytes !== data.length)
    )
      throw new Error('Object hash/size mismatch');
    const secret = locateCredential(data);
    if (secret) throw new SecretRefusal(secret);
  }
  for (const hash of expected) if (!pack.objects.has(hash)) throw new Error('Missing object');
  return { manifest, objects: pack.objects };
}
export async function readPackDirectory(
  anchor: string,
  relative: string,
  overrides: LimitOverrides = {},
): Promise<Pack> {
  const limits = limitsOf(overrides);
  const rel = toSafeRel(relative);
  const objects = new Map<string, Buffer>();
  let manifest: unknown;
  let count = 0;
  let total = 0;
  const walk = async (dir: string): Promise<void> => {
    const entries = await readdirNoFollow(anchor, [rel, dir].filter(Boolean).join('/'), {
      strict: true,
      strictNames: true,
      maxEntries: limits.entries,
    });
    if (entries === null) throw new Error('Missing pack directory');
    for (const entry of entries) {
      if (++count > limits.entries) throw new Error('Pack entry limit');
      const path = [dir, entry.name].filter(Boolean).join('/');
      if (entry.isDirectory() && ['objects', 'objects/sha256'].includes(path)) {
        await walk(path);
        continue;
      }
      if (
        !entry.isFile() ||
        (path !== 'manifest.json' && !/^objects\/sha256\/[a-f0-9]{64}$/.test(path))
      )
        throw new Error('Unexpected pack entry/link/special file');
      const max =
        path === 'manifest.json'
          ? Math.min(limits.jsonBytes, limits.packBytes - total)
          : limits.packBytes - total;
      const fh = await openFileNoFollow(anchor, [rel, path].filter(Boolean).join('/'), 'read', {
        strict: true,
      });
      if (!fh) throw new Error('Missing pack entry');
      let data: Buffer;
      try {
        const stat = await fh.stat();
        if (stat.nlink !== 1 || stat.size > max) throw new Error('Linked/oversize pack entry');
        data = Buffer.alloc(stat.size);
        let offset = 0;
        while (offset < data.length) {
          const { bytesRead } = await fh.read(data, offset, data.length - offset, offset);
          if (bytesRead === 0) throw new Error('Pack entry changed during read');
          offset += bytesRead;
        }
        const after = await fh.stat();
        if (
          after.size !== stat.size ||
          after.mtimeMs !== stat.mtimeMs ||
          after.ctimeMs !== stat.ctimeMs ||
          after.nlink !== 1
        )
          throw new Error('Pack entry changed during read');
      } finally {
        await fh.close();
      }
      total += data.length;
      if (path === 'manifest.json') manifest = parseStrictJson(data, limits);
      else objects.set(entry.name, data);
    }
  };
  await walk('');
  return validatePack({ manifest: manifest as PackManifest, objects }, limits);
}

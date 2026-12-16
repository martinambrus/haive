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
  const limits = limitsOf(overrides);
  if (Object.values(arrayEntries).some((n) => !Number.isSafeInteger(n) || n < 0))
    throw new Error('Invalid JSON array limits');
  const seen = new Set<object>();
  let usedBytes = 0;
  const charge = (token: string): string => {
    usedBytes += Buffer.byteLength(token);
    if (usedBytes > limits.jsonBytes) throw new Error('JSON byte limit');
    return token;
  };
  const quote = (text: string): string => {
    validString(text);
    if (text.length > limits.jsonBytes || Buffer.byteLength(text) > limits.jsonBytes)
      throw new Error('JSON byte limit');
    return charge(JSON.stringify(text));
  };
  const encode = (v: unknown, depth: number, path: string): string => {
    if (depth > limits.depth) throw new Error('JSON depth limit');
    if (v === null) return charge('null');
    if (typeof v === 'string') return quote(v);
    if (typeof v === 'boolean') return charge(JSON.stringify(v));
    if (typeof v === 'number' && Number.isFinite(v)) return charge(JSON.stringify(v));
    if (typeof v !== 'object' || seen.has(v)) throw new Error('Non-JSON value');
    seen.add(v);
    try {
      if (Array.isArray(v)) {
        if (
          v.length > (Object.hasOwn(arrayEntries, path) ? arrayEntries[path]! : limits.entries) ||
          Reflect.ownKeys(v).length !== v.length + 1
        )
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
        throw new Error('JSON field limit');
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
  if (Buffer.byteLength(result) > limits.jsonBytes) throw new Error('JSON byte limit');
  return result;
}

/** A bounded JSON reader: JSON.parse alone silently accepts duplicate (including escaped) keys. */
export function parseStrictJson(bytes: Buffer, overrides: LimitOverrides = {}): unknown {
  const limits = limitsOf(overrides);
  if (bytes.length > limits.jsonBytes) throw new Error('JSON byte limit');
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
    if (depth > limits.depth) throw new Error('JSON depth limit');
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
        if (++entries > limits.entries) throw new Error('JSON entry limit');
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
  assertSafeBytes(Buffer.from(canonicalJson(value, {}, arrayEntries)));
}
function assertSafeBytes(data: Buffer): void {
  // Binary bundles are scanned too; NUL must not bypass the shared text scanner.
  let secret = false;
  visitCredentials(data.toString('latin1').replaceAll('\0', ''), () => {
    secret = true;
  });
  if (secret) throw new Error('Secret-looking material refused');
}
// A parent directory may be shared only with exactly the same spelling. Comparing
// every prefix also catches aliases whose leaves differ and file/directory conflicts.
function assertDistinctPaths(files: PackManifest['inputs']['files']): void {
  const nodes = new Map<string, { spelling: string; directory: boolean }>();
  for (const file of files) {
    const parts = file.path.split('/');
    for (let i = 1; i <= parts.length; i++) {
      const spelling = parts.slice(0, i).join('/');
      const folded = spelling.normalize('NFC').toLowerCase();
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
    assertSafeBytes(data);
  }
  for (const hash of expected) if (!pack.objects.has(hash)) throw new Error('Missing object');
  return { manifest, objects: pack.objects };
}
/** Canonical in-memory envelope; directory transport remains manifest.json + raw objects. */
export function encodePack(pack: Pack, overrides: LimitOverrides = {}): Buffer {
  const limits = limitsOf(overrides);
  const valid = validatePack(pack, limits);
  const envelope = {
    manifest: valid.manifest,
    objects: [...valid.objects]
      .sort(([a], [b]) => compareKeys(a, b))
      .map(([sha256, data]) => ({ sha256, data: data.toString('base64') })),
  };
  const bytes = Buffer.from(canonicalJson(envelope, { ...limits, jsonBytes: limits.packBytes }));
  if (bytes.length > limits.packBytes) throw new Error('Pack byte limit');
  return bytes;
}
export function decodePack(bytes: Buffer, overrides: LimitOverrides = {}): Pack {
  const limits = limitsOf(overrides);
  if (bytes.length > limits.packBytes) throw new Error('Pack byte limit');
  const raw = parseStrictJson(bytes, { ...limits, jsonBytes: limits.packBytes }) as Record<
    string,
    unknown
  >;
  if (
    !raw ||
    typeof raw !== 'object' ||
    Object.keys(raw).sort().join(',') !== 'manifest,objects' ||
    !Array.isArray(raw.objects)
  )
    throw new Error('Invalid pack envelope');
  const objects = new Map<string, Buffer>();
  for (const item of raw.objects) {
    if (
      !item ||
      typeof item !== 'object' ||
      Object.keys(item).sort().join(',') !== 'data,sha256' ||
      typeof item.sha256 !== 'string' ||
      typeof item.data !== 'string'
    )
      throw new Error('Invalid object entry');
    if (objects.has(item.sha256)) throw new Error('Duplicate object entry');
    const data = Buffer.from(item.data, 'base64');
    if (data.toString('base64') !== item.data) throw new Error('Noncanonical base64');
    objects.set(item.sha256, data);
  }
  return validatePack({ manifest: raw.manifest as PackManifest, objects }, limits);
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

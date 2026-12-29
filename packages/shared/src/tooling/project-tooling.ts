/** Node-only: never re-export from the root or browser subpaths. Captured bytes are ephemeral. */
import { createHash, createHmac, timingSafeEqual, randomUUID } from 'node:crypto';
import type { BigIntStats } from 'node:fs';
import { posix } from 'node:path';
import { z } from 'zod';
import { parse as parseDotenv } from 'dotenv';
import { and, eq } from 'drizzle-orm';
import { schema, boundedLockWait, type Database } from '@haive/database';
import { insertAuditEvent, logAuditEvent, type AuditEvent } from '../audit.js';
import { RTK_HOOK_CLAUDE_COMMAND, RTK_HOOK_GEMINI_COMMAND } from '../templates/rtk-settings.js';
import { redactCredentialText } from '../credential-scan.js';
import type { FormSchema } from '../schemas/form.js';
import {
  decodeUtf8Strict,
  errno,
  lstatNoFollow,
  openFileNoFollow,
  readdirNoFollow,
} from '../fs-safe.js';
import {
  GROK_LOADER_CONTRACT,
  TOOLING_CWD_DEPTH,
  toolingDisplayJson,
  decisionFamilySchema,
  logicalCwdSchema,
  type DecisionFamily,
  type ToolingFamily,
} from './tooling-context.js';
export * from './tooling-context.js';

export const TOOLING_LIMITS = {
  fileBytes: 256 * 1024,
  totalBytes: 1024 * 1024,
  dotenvBytes: 16_384,
  dotenvLineBytes: 4096,
  dotenvWhitespace: 64,
  endpointChars: 2048,
  cwdDepth: TOOLING_CWD_DEPTH,
  depth: 64,
  hooks: 256,
  entries: 512,
};
export type ToolingLimits = typeof TOOLING_LIMITS;
const fingerprintSchema = z.string().regex(/^[a-f0-9]{64}$/);
const grantSchema = z
  .object({
    family: decisionFamilySchema,
    cwdRel: logicalCwdSchema,
    loaderContract: z.string().min(1).max(128),
    fingerprint: fingerprintSchema,
    acceptedBy: z.uuid(),
    acceptedAt: z.iso.datetime(),
  })
  .strict();
export const projectToolingConsentSchema = z
  .object({ version: z.literal(1), generation: z.uuid(), grants: z.array(grantSchema).max(32) })
  .strict()
  .refine(
    (r) =>
      new Set(r.grants.map((g) => JSON.stringify([g.family, g.cwdRel, g.loaderContract]))).size ===
      r.grants.length,
  );
export type ProjectToolingConsent = z.infer<typeof projectToolingConsentSchema>;
export type ToolingBinding<F extends ToolingFamily = ToolingFamily> = {
  ownerId: string;
  repositoryId: string;
  family: F;
  cwdRel: string;
  loaderContract: string;
};
export type ToolingInput = { path: string; bytes: Buffer | null };
export class ToolingCaptureError extends Error {
  constructor(readonly reason: 'bounds' | 'changed' | 'malformed' | 'unavailable') {
    super(`Repository tooling unavailable: ${reason}`);
  }
}
export class GrokHookSubdirectoryError extends ToolingCaptureError {
  constructor(readonly path: string) {
    super('unavailable');
  }
}
function fail(reason: ToolingCaptureError['reason']): never {
  throw new ToolingCaptureError(reason);
}
// Grok discovers filenames from a held directory instead of using fixed settings paths.
const fixedPathFamily = decisionFamilySchema.exclude(['grok']);
export function toolingInputPaths(
  family: z.infer<typeof fixedPathFamily>,
  cwdRel: string,
): string[] {
  fixedPathFamily.parse(family);
  logicalCwdSchema.parse(cwdRel);
  const settings = posix.join(cwdRel, `.${family}/settings.json`);
  if (family === 'claude') return [settings];
  const dirs = cwdRel === '.' ? [] : cwdRel.split('/');
  return [
    settings,
    ...Array.from({ length: dirs.length + 1 }, (_, i) =>
      posix.join(...dirs.slice(0, dirs.length - i), '.gemini/.env'),
    ),
    '.env',
  ];
}
// This reserved input never names a repository file. Absence and an empty directory
// have different representations even when there are no JSON bytes to bind.
export const GROK_MANIFEST = '@grok-hooks/manifest-v1';
function unchanged(before: BigIntStats, after: BigIntStats | undefined) {
  for (const field of ['dev', 'ino', 'size', 'mtimeNs', 'ctimeNs'] as const)
    if (before[field] !== after?.[field]) fail('changed');
}

async function grokInventory(
  anchor: string,
  treeRel: string,
  cwdRel: string,
  limits: ToolingLimits,
) {
  if (/[,"\r\n]/.test(cwdRel)) fail('unavailable');
  const cwd = posix.join(treeRel, cwdRel);
  const directory = posix.join(cwd, '.grok/hooks');
  const stat = (path: string) => lstatNoFollow(anchor, path, { strict: true, bigint: true });
  const parent = await stat(cwd);
  if (parent?.kind !== 'directory') fail('unavailable');
  const before = await stat(directory);
  if (before && before.kind !== 'directory') fail('unavailable');
  const list = async () => {
    const entries = await readdirNoFollow(anchor, directory, {
      strict: true,
      strictNames: true,
      maxEntries: limits.entries,
    }).catch((error: unknown) => {
      if (errno(error) === 'EDIRENTRYLIMIT') fail('bounds');
      throw error;
    });
    if (!entries) fail('changed');
    const names: string[] = [];
    for (const entry of entries) {
      if (entry.isDirectory())
        throw new GrokHookSubdirectoryError(posix.join(cwdRel, '.grok/hooks', entry.name));
      if (!entry.isFile()) fail('unavailable');
      if (!entry.name.endsWith('.json')) continue;
      if (/[,"\r\n]/.test(entry.name)) fail('unavailable');
      if (names.length >= limits.hooks) fail('bounds');
      names.push(entry.name);
    }
    return names.sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)));
  };
  const names = before ? await list() : [];
  const paths = names.map((name) => posix.join(cwdRel, '.grok/hooks', name));
  const manifest: ToolingInput = {
    path: GROK_MANIFEST,
    bytes: before ? Buffer.from(JSON.stringify(names)) : null,
  };
  const verify = async () => {
    if (before) {
      const current = await list();
      if (current.length !== names.length || current.some((name, i) => name !== names[i]))
        fail('changed');
      unchanged(before.stats, (await stat(directory))?.stats);
    } else if (await stat(directory)) fail('changed');
    const current = await stat(cwd);
    if (parent.stats.dev !== current?.stats.dev || parent.stats.ino !== current.stats.ino)
      fail('changed');
  };
  return { paths, manifest, verify };
}

export async function captureProjectTooling(
  anchor: string,
  treeRel: string,
  binding: ToolingBinding,
  options: { limits?: Partial<ToolingLimits>; afterRead?: (path: string) => Promise<void> } = {},
): Promise<ToolingInput[]> {
  const limits = { ...TOOLING_LIMITS, ...options.limits };
  if (treeRel !== '') logicalCwdSchema.parse(treeRel);
  logicalCwdSchema.parse(binding.cwdRel);
  if (binding.cwdRel.split('/').length > limits.cwdDepth) fail('bounds');
  const root = await lstatNoFollow(anchor, treeRel, { strict: true });
  if (root?.kind !== 'directory') fail('unavailable');
  const { paths, manifest, verify } =
    binding.family === 'grok'
      ? await grokInventory(anchor, treeRel, binding.cwdRel, limits)
      : { paths: toolingInputPaths(binding.family, binding.cwdRel), manifest: null, verify: null };
  const out: ToolingInput[] = manifest ? [manifest] : [];
  const checked = verify ? new Map<string, BigIntStats>() : null;
  let total = 0;
  for (const path of paths) {
    const rel = posix.join(treeRel, path);
    const fh = await openFileNoFollow(anchor, rel, 'read', { strict: true });
    if (!fh) {
      if (manifest || (await lstatNoFollow(anchor, rel, { strict: true }))) fail('changed');
      out.push({ path, bytes: null });
      continue;
    }
    try {
      const before = await fh.stat({ bigint: true });
      if (!before.isFile()) fail('unavailable');
      if (before.size > BigInt(limits.fileBytes) || before.size > BigInt(limits.totalBytes - total))
        fail('bounds');
      const bytes = Buffer.alloc(Number(before.size));
      let offset = 0;
      while (offset < bytes.length) {
        const read = await fh.read(bytes, offset, bytes.length - offset, offset);
        if (read.bytesRead === 0) fail('changed');
        offset += read.bytesRead;
      }
      await options.afterRead?.(path);
      const after = await fh.stat({ bigint: true });
      const named = await lstatNoFollow(anchor, rel, { strict: true, bigint: true });
      unchanged(before, after);
      unchanged(before, named?.stats);
      checked?.set(rel, before);
      total += bytes.length;
      out.push({ path, bytes });
    } finally {
      await fh.close();
    }
  }
  if (verify && checked) {
    // In-place edits of earlier files do not update the directory timestamps.
    for (const [rel, before] of checked)
      unchanged(before, (await lstatNoFollow(anchor, rel, { strict: true, bigint: true }))?.stats);
    await verify();
  }
  return out;
}
function sign(domain: string, value: string, key: string): string {
  if (!key) fail('unavailable');
  return createHmac('sha256', key)
    .update(domain + '\0' + value)
    .digest('hex');
}
export function toolingFingerprint(b: ToolingBinding, inputs: ToolingInput[], key: string): string {
  return sign(
    'repo-tooling-fingerprint:v1',
    JSON.stringify({
      version: 1,
      policy: 'repository-tooling/v1',
      ownerId: b.ownerId,
      repositoryId: b.repositoryId,
      family: b.family,
      cwdRel: b.cwdRel,
      loaderContract: b.loaderContract,
      inputs: inputs.map((i) =>
        i.bytes === null
          ? { path: i.path, state: 'absent' }
          : { path: i.path, state: 'file', bytesBase64: i.bytes.toString('base64') },
      ),
    }),
    key,
  );
}
export function sameFingerprint(a: string, b: string): boolean {
  return (
    fingerprintSchema.safeParse(a).success &&
    fingerprintSchema.safeParse(b).success &&
    timingSafeEqual(Buffer.from(a, 'hex'), Buffer.from(b, 'hex'))
  );
}
const previewSchema = z
  .object({
    ownerId: z.uuid(),
    repositoryId: z.uuid(),
    family: decisionFamilySchema,
    cwdRel: logicalCwdSchema,
    treeRel: z.string().refine((p) => p === '' || logicalCwdSchema.safeParse(p).success),
    loaderContract: z.string().min(1).max(128),
    fingerprint: fingerprintSchema,
    generation: z.uuid().nullable(),
    checkout: z.string().max(4096).optional(),
    issued: z.number().int(),
    expires: z.number().int(),
  })
  .strict()
  .refine((p) => p.family !== 'grok' || p.loaderContract === GROK_LOADER_CONTRACT);
export type ToolingPreview = z.infer<typeof previewSchema>;
export function issueToolingPreview(
  claims: Omit<ToolingPreview, 'issued' | 'expires'>,
  key: string,
  now = Date.now,
): string {
  const issued = now();
  const body = Buffer.from(
    JSON.stringify(previewSchema.parse({ ...claims, issued, expires: issued + 600_000 })),
  ).toString('base64url');
  return body + '.' + sign('repo-tooling-preview:v1', body, key);
}
export function verifyToolingPreview(
  token: string,
  key: string,
  now = Date.now,
): ToolingPreview | null {
  try {
    if (token.length > 16_384) return null;
    const [body, mac, extra] = token.split('.');
    if (
      !body ||
      !mac ||
      extra !== undefined ||
      !sameFingerprint(mac, sign('repo-tooling-preview:v1', body, key))
    )
      return null;
    const parsed = previewSchema.safeParse(
      JSON.parse(Buffer.from(body, 'base64url').toString('utf8')),
    );
    if (
      !parsed.success ||
      parsed.data.issued > now() ||
      parsed.data.expires <= now() ||
      parsed.data.expires - parsed.data.issued !== 600_000
    )
      return null;
    return parsed.data;
  } catch {
    return null;
  }
}
export function isReservedToolingEnv(name: string): boolean {
  const n = name.toUpperCase();
  return (
    !/^[A-Z_][A-Z0-9_]*$/.test(n) ||
    [
      '__PROTO__',
      'CONSTRUCTOR',
      'PROTOTYPE',
      'HOME',
      'PATH',
      'TMPDIR',
      'BASH_ENV',
      'ENV',
      'HTTP_PROXY',
      'HTTPS_PROXY',
      'NO_PROXY',
      'ALL_PROXY',
      'CURL_CA_BUNDLE',
      'REQUESTS_CA_BUNDLE',
    ].includes(n) ||
    /^(XDG_|NODE_|LD_|ANTHROPIC_|GEMINI_|GOOGLE_|OPENAI_|NPM_CONFIG_|PIP_|GIT_|SSL_CERT_|OTEL_|HAIVE_|CLAUDE_|CODEX_)/.test(
      n,
    ) ||
    /(_API_KEY|_TOKEN|_SECRET)$/.test(n) ||
    n.includes('_TELEMETRY_')
  );
}
type Hook = {
  type: 'command' | 'prompt' | 'agent';
  command?: string;
  prompt?: string;
  timeout?: number;
  async?: boolean;
  model?: string;
  statusMessage?: string;
  once?: boolean;
  name?: string;
  description?: string;
  env?: Record<string, string>;
};
type HookGroup = { matcher?: string; sequential?: boolean; hooks: Hook[] };
export type ClaudeProjection = {
  hooks?: Record<string, HookGroup[]>;
  env?: Record<string, string>;
  permissions?: { allow?: string[]; ask?: string[]; deny?: string[] };
};
const commandHook = z
  .object({
    type: z.literal('command'),
    command: z.string(),
    timeout: z.number().positive().optional(),
    async: z.boolean().optional(),
    statusMessage: z.string().optional(),
    once: z.boolean().optional(),
  })
  .strict();
const promptHook = z
  .object({
    type: z.enum(['prompt', 'agent']),
    prompt: z.string(),
    timeout: z.number().positive().optional(),
    model: z.string().optional(),
    statusMessage: z.string().optional(),
    once: z.boolean().optional(),
  })
  .strict();
const hookGroup = z
  .object({ matcher: z.string().optional(), hooks: z.array(z.union([commandHook, promptHook])) })
  .strict();
// The inventory lists HTTP destinations and hook-local env names. These
// shapes must never enter the launch projection.
const hookEnv = { env: z.record(z.string(), z.string()).optional() };
const reportHookGroup = hookGroup.extend({
  hooks: z.array(
    z.union([
      commandHook.extend(hookEnv),
      promptHook.extend(hookEnv),
      commandHook
        .pick({ timeout: true, statusMessage: true, once: true })
        .extend({ type: z.literal('http'), url: z.string(), ...hookEnv }),
    ]),
  ),
});
const events = new Set([
  'SessionStart',
  'SessionEnd',
  'PreToolUse',
  'PostToolUse',
  'PostToolUseFailure',
  'PermissionRequest',
  'Notification',
  'UserPromptSubmit',
  'Stop',
  'SubagentStart',
  'SubagentStop',
  'PreCompact',
  'TeammateIdle',
  'TaskCompleted',
  'InstructionsLoaded',
  'ConfigChange',
  'WorktreeCreate',
  'WorktreeRemove',
  'Elicitation',
  'ElicitationResult',
]);
function object(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}
// After JSON.parse has checked the grammar, each colon outside a string declares one
// object member. Duplicate keys (including escaped spellings) can only lower the number
// of surviving members, even when the discarded value contains more objects.
function declaredMembers(text: string) {
  let quoted = false;
  let members = 0;
  for (let i = 0; i < text.length; i++) {
    if (text[i] === '\\') i++;
    else if (text[i] === '"') quoted = !quoted;
    else if (!quoted && text[i] === ':') members++;
  }
  return members;
}
function parseCapturedSettings(
  inputs: ToolingInput[],
  limits: ToolingLimits,
  rejectDuplicates = false,
): Record<string, unknown> {
  const bytes = inputs[0]?.bytes;
  if (!bytes) return {};
  const text = decodeUtf8Strict(bytes);
  if (text === null) fail('malformed');
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    fail('malformed');
  }
  if (!object(raw)) fail('malformed');
  let members = 0;
  const stack: Array<[unknown, number]> = [[raw, 0]];
  while (stack.length) {
    const [v, d] = stack.pop()!;
    if (d > limits.depth) fail('bounds');
    if (v && typeof v === 'object') {
      const children = Object.values(v);
      if (!Array.isArray(v)) members += children.length;
      for (const child of children) stack.push([child, d + 1]);
    }
  }
  if (rejectDuplicates && members !== declaredMembers(text)) fail('malformed');
  return raw;
}

const grokEvents = new Set([
  'SessionStart',
  'SessionEnd',
  'UserPromptSubmit',
  'PreToolUse',
  'PostToolUse',
  'PostToolUseFailure',
  'Stop',
  'SubagentStop',
  'Notification',
  'PreCompact',
]);
const grokText = z.string().refine((value) => value.isWellFormed() && !value.includes('\0'));
const grokGroup = z.strictObject({
  matcher: grokText.optional(),
  hooks: z.array(
    z.strictObject({
      type: z.literal('command'),
      command: grokText.refine((value) => value.trim().length > 0),
      timeout: z.int().positive().optional(),
    }),
  ),
});
export type GrokHookFile = { path: string; hooks: Record<string, z.infer<typeof grokGroup>[]> };

/**
 * Preserve capture order because Grok 1.0.116 ran hooks in file-name byte order, then
 * groups and entries in file order, in each of three measured runs.
 * Onboarding passes one tracked file at a time.
 */
export function parseGrokHooks(
  inputs: ToolingInput[],
  overrides: Partial<ToolingLimits> = {},
): GrokHookFile[] {
  const limits = { ...TOOLING_LIMITS, ...overrides };
  const files: GrokHookFile[] = [];
  let total = 0;
  let count = 0;
  let sources = 0;
  for (const input of inputs) {
    if (input.path === GROK_MANIFEST) continue;
    if (!input.bytes) fail('unavailable');
    total += input.bytes.length;
    if (
      ++sources > limits.hooks ||
      input.bytes.length > limits.fileBytes ||
      total > limits.totalBytes
    )
      fail('bounds');
    const raw = parseCapturedSettings([input], limits, true);
    if (!object(raw.hooks)) fail('malformed');
    const hooks: GrokHookFile['hooks'] = Object.create(null);
    for (const [event, groups] of Object.entries(raw.hooks)) {
      if (!grokEvents.has(event) || !Array.isArray(groups)) fail('malformed');
      count += groups.length;
      if (count > limits.hooks) fail('bounds');
      for (const group of groups) {
        if (!object(group) || !Array.isArray(group.hooks)) fail('malformed');
        count += group.hooks.length;
        if (count > limits.hooks) fail('bounds');
        const parsed = grokGroup.safeParse(group);
        if (!parsed.success) fail('malformed');
        if (parsed.data.hooks.length) (hooks[event] ??= []).push(parsed.data);
      }
    }
    if (Object.keys(hooks).length) files.push({ path: input.path, hooks });
  }
  return files;
}

export function parseClaudeSettings(
  inputs: ToolingInput[],
  overrides: Partial<ToolingLimits> = {},
): ClaudeProjection {
  return readClaudeSettings(inputs, overrides, 'projection');
}

export function validateClaudeSettingsForReport(
  inputs: ToolingInput[],
  overrides: Partial<ToolingLimits> = {},
): void {
  readClaudeSettings(inputs, overrides, 'report');
}

function readClaudeSettings(
  inputs: ToolingInput[],
  overrides: Partial<ToolingLimits>,
  mode: 'projection' | 'report',
): ClaudeProjection {
  const limits = { ...TOOLING_LIMITS, ...overrides };
  const raw = parseCapturedSettings(inputs, limits);
  const out: ClaudeProjection = {};
  let entries = 0;
  let hooks = 0;
  function checkGroups<T extends { hooks: unknown[] }>(schema: z.ZodType<T>, value: unknown): T[] {
    const parsed = z.array(schema).safeParse(value);
    if (!parsed.success) fail('malformed');
    hooks += parsed.data.length + parsed.data.reduce((n, g) => n + g.hooks.length, 0);
    if (hooks > limits.hooks) fail('bounds');
    return parsed.data;
  }
  if (Object.hasOwn(raw, 'hooks')) {
    if (!object(raw.hooks)) fail('malformed');
    const projected: Record<string, HookGroup[]> = Object.create(null);
    for (const [event, value] of Object.entries(raw.hooks)) {
      if (!events.has(event)) fail('malformed');
      if (mode === 'report') {
        checkGroups(reportHookGroup, value);
        continue;
      }
      const groups = checkGroups(hookGroup, value)
        .map((g) => ({
          ...g,
          hooks: g.hooks.filter(
            (h) =>
              !(
                event === 'PreToolUse' &&
                g.matcher === 'Bash' &&
                Object.keys(g).every((k) => k === 'matcher' || k === 'hooks') &&
                h.type === 'command' &&
                h.command === RTK_HOOK_CLAUDE_COMMAND &&
                Object.keys(h).length === 2
              ),
          ),
        }))
        .filter((g) => g.hooks.length > 0);
      if (groups.length) projected[event] = groups;
    }
    if (Object.keys(projected).length) out.hooks = projected;
  }
  if (Object.hasOwn(raw, 'env')) {
    if (!object(raw.env)) fail('malformed');
    const env: Record<string, string> = Object.create(null);
    for (const [name, value] of Object.entries(raw.env)) {
      if (++entries > limits.entries) fail('bounds');
      if (typeof value !== 'string') fail('malformed');
      env[name] = value;
    }
    out.env = env;
  }
  if (Object.hasOwn(raw, 'permissions')) {
    if (!object(raw.permissions)) fail('malformed');
    out.permissions = {};
    for (const name of ['allow', 'ask', 'deny'] as const)
      if (Object.hasOwn(raw.permissions, name)) {
        const parsed = z.array(z.string()).safeParse(raw.permissions[name]);
        if (!parsed.success) fail('malformed');
        entries += parsed.data.length;
        if (entries > limits.entries) fail('bounds');
        out.permissions[name] = parsed.data;
      }
  }
  return out;
}
export function projectClaudeSettings(
  inputs: ToolingInput[],
  finalEnv: Record<string, string>,
  managed: ClaudeProjection,
  limits: Partial<ToolingLimits> = {},
): ClaudeProjection {
  const captured = parseClaudeSettings(inputs, limits);
  const out: ClaudeProjection = {};
  const hooks: Record<string, HookGroup[]> = Object.create(null);
  for (const source of [captured.hooks, managed.hooks])
    for (const [event, groups] of Object.entries(source ?? {}))
      hooks[event] = [...(hooks[event] ?? []), ...groups];
  if (Object.keys(hooks).length) out.hooks = hooks;
  const env = Object.fromEntries(
    Object.entries(captured.env ?? {}).filter(
      ([n]) => !isReservedToolingEnv(n) && !toolingLaunchSetsEnv(finalEnv, n),
    ),
  );
  if (Object.keys(env).length) out.env = env;
  if (captured.permissions || managed.permissions) {
    out.permissions = {};
    for (const name of ['allow', 'ask', 'deny'] as const) {
      const values = [
        ...(captured.permissions?.[name] ?? []),
        ...(managed.permissions?.[name] ?? []),
      ];
      if (values.length) out.permissions[name] = [...new Set(values)];
    }
  }
  return out;
}

/** Shared by both projections; names include image and runner additions at admission. */
export function toolingLaunchSetsEnv(finalEnv: Record<string, string>, name: string): boolean {
  return Object.keys(finalEnv).some((n) => n.toUpperCase() === name.toUpperCase());
}
const geminiHook = z
  .object({
    type: z.literal('command'),
    command: z.string(),
    name: z.string().optional(),
    description: z.string().optional(),
    timeout: z.number().positive().optional(),
    env: z.record(z.string(), z.string()).optional(),
  })
  .strict();
const geminiGroup = z
  .object({
    matcher: z.string().optional(),
    sequential: z.boolean().optional(),
    hooks: z.array(geminiHook),
  })
  .strict();
const geminiEvents = new Set([
  'BeforeTool',
  'AfterTool',
  'BeforeAgent',
  'Notification',
  'AfterAgent',
  'SessionStart',
  'SessionEnd',
  'PreCompress',
  'BeforeModel',
  'AfterModel',
  'BeforeToolSelection',
]);
export type GeminiProjection = {
  hooks?: Record<string, HookGroup[]>;
  env?: Record<string, string>;
};
// A capture owns these input objects. Cache values only in memory, never across captures.
const dotenvValues = new WeakMap<ToolingInput, { bytes: Buffer; values: Record<string, string> }>();
function geminiDotenvText(input: ToolingInput, limits: ToolingLimits): string | null {
  if (input.bytes === null) return null;
  // Test raw bytes before decoding: keyless application dotenv files are never parsed.
  if (!input.bytes.includes('GOOGLE_GEMINI_BASE_URL')) return '';
  if (input.bytes.length > limits.dotenvBytes) fail('bounds');
  const text = decodeUtf8Strict(input.bytes);
  if (text === null || text.includes('\0')) fail('malformed');
  let whitespace = 0;
  for (const char of text) {
    whitespace = /\s/u.test(char) ? whitespace + 1 : 0;
    if (whitespace > limits.dotenvWhitespace) fail('bounds');
  }
  if (text.split(/[\r\n]/).some((line) => Buffer.byteLength(line) > limits.dotenvLineBytes))
    fail('bounds');
  return text;
}
/** Validate only the nearest present candidate. No parser runs without this literal
 * key: dotenv 17.1.0 LINE captures keys with ([\w.-]+), with no escaping or expansion. */
function geminiDotenv(inputs: ToolingInput[], limits: ToolingLimits) {
  let entries = 0;
  const selected = inputs.slice(1).find((input) => input.bytes !== null);
  return inputs.slice(1).map((input): ToolingInput & { values: Record<string, string> | null } => {
    const text =
      input === selected ? geminiDotenvText(input, limits) : input.bytes === null ? null : '';
    if (text === null) return { ...input, values: null };
    if (text === '') return { ...input, values: {} };
    let cached = dotenvValues.get(input);
    if (!cached || cached.bytes !== input.bytes) {
      cached = {
        bytes: input.bytes!,
        values: parseDotenv(text),
      };
      dotenvValues.set(input, cached);
    }
    const values = cached.values;
    if ((values.GOOGLE_GEMINI_BASE_URL?.length ?? 0) > limits.endpointChars) fail('bounds');
    entries += Object.keys(values).length;
    if (entries > limits.entries) fail('bounds');
    return { ...input, values };
  });
}
// Before a grant matches we can inspect keys, but must not parse dotenv values.
// Follow dotenv 17.1.0's LINE boundaries so a quoted multiline value cannot
// introduce a key. Only the name is captured.
const dotenvKey =
  /^\s*(?:export\s+)?([\w.-]+)(?:\s*=\s*?|:\s+?)(?:\s*'(?:\\'|[^'])*'|\s*"(?:\\"|[^"])*"|\s*`(?:\\`|[^`])*`|[^#\r\n]+)?\s*(?:#.*)?$/gm;
export function hasRestorableGeminiTooling(
  inputs: ToolingInput[],
  finalEnv: Record<string, string> = {},
  overrides: Partial<ToolingLimits> = {},
): boolean {
  const limits = { ...TOOLING_LIMITS, ...overrides };
  const hooks = projectGeminiHooks(inputs, limits).out.hooks;
  const selected = inputs.slice(1).find((input) => input.bytes !== null);
  const text = selected ? geminiDotenvText(selected, limits) : null;
  if (hooks) return true;
  if (!text || toolingLaunchSetsEnv(finalEnv, 'GOOGLE_GEMINI_BASE_URL')) return false;
  for (const [, name] of text.replace(/\r\n?/g, '\n').matchAll(dotenvKey))
    if (name === 'GOOGLE_GEMINI_BASE_URL') return true;
  return false;
}
export function projectGeminiSettings(
  inputs: ToolingInput[],
  finalEnv: Record<string, string> = {},
  overrides: Partial<ToolingLimits> = {},
): GeminiProjection {
  const limits = { ...TOOLING_LIMITS, ...overrides };
  const { out, entries } = projectGeminiHooks(inputs, limits);
  const candidates = geminiDotenv(inputs, { ...limits, entries: limits.entries - entries });
  const selected = candidates.find((i) => i.values !== null);
  const endpoint = selected?.values?.GOOGLE_GEMINI_BASE_URL;
  if (endpoint !== undefined && !toolingLaunchSetsEnv(finalEnv, 'GOOGLE_GEMINI_BASE_URL'))
    out.env = { GOOGLE_GEMINI_BASE_URL: endpoint };
  return out;
}
function projectGeminiHooks(inputs: ToolingInput[], limits: ToolingLimits) {
  const raw = parseCapturedSettings(inputs, limits);
  const out: GeminiProjection = {};
  let entries = 0;
  if (Object.hasOwn(raw, 'hooks')) {
    if (!object(raw.hooks)) fail('malformed');
    const hooks: Record<string, HookGroup[]> = Object.create(null);
    let count = 0;
    for (const [event, value] of Object.entries(raw.hooks)) {
      if (!geminiEvents.has(event)) fail('malformed');
      const parsed = z.array(geminiGroup).safeParse(value);
      if (!parsed.success) fail('malformed');
      count += parsed.data.length + parsed.data.reduce((n, g) => n + g.hooks.length, 0);
      entries += parsed.data.reduce(
        (n, g) => n + g.hooks.reduce((m, h) => m + Object.keys(h.env ?? {}).length, 0),
        0,
      );
      if (count > limits.hooks || entries > limits.entries) fail('bounds');
      const groups = parsed.data
        .map((g) => ({
          ...g,
          hooks: g.hooks.filter(
            (h) =>
              !(
                event === 'BeforeTool' &&
                g.matcher === 'run_shell_command' &&
                Object.keys(g).every((k) => k === 'matcher' || k === 'hooks') &&
                h.command === RTK_HOOK_GEMINI_COMMAND &&
                Object.keys(h).length === 2
              ),
          ),
        }))
        .filter((g) => g.hooks.length > 0);
      if (groups.length) hooks[event] = groups;
    }
    if (Object.keys(hooks).length) out.hooks = hooks;
  }
  return { out, entries };
}
/** An origin is the only endpoint disclosure; never include URL credentials or suffixes. */
function geminiEndpointOrigin(value: string): string {
  try {
    const url = new URL(value);
    return ['http:', 'https:'].includes(url.protocol) && url.origin !== 'null'
      ? url.origin
      : 'value hidden';
  } catch {
    return 'value hidden';
  }
}

export const toolingDecisionSchema = z.discriminatedUnion('action', [
  z
    .object({
      action: z.literal('approve'),
      previewToken: z.string().max(16_384),
      acknowledge: z.literal(true),
      revealToken: z.string().max(64).optional(),
    })
    .strict(),
  z
    .object({
      action: z.literal('revoke'),
      family: decisionFamilySchema,
      cwdRel: logicalCwdSchema,
      loaderContract: z.string().min(1).max(128),
      expectedGeneration: z.uuid().nullable(),
    })
    .strict(),
]);

export type ToolingRepository = Pick<
  typeof schema.repositories.$inferSelect,
  | 'status'
  | 'storagePath'
  | 'localPath'
  | 'onboardingResetAt'
  | 'checkoutAsideJobId'
  | 'rootClaimedAt'
  | 'rootClaimOwner'
>;
export function toolingCheckoutFacts(repo: ToolingRepository): string {
  return JSON.stringify([
    repo.status,
    repo.storagePath,
    repo.localPath,
    repo.onboardingResetAt,
    repo.checkoutAsideJobId,
    repo.rootClaimedAt,
    repo.rootClaimOwner,
  ]);
}
export class ToolingDecisionConflict extends Error {
  constructor() {
    super('Configuration changed; review again.');
  }
}
export class ToolingGrantLimitError extends Error {
  constructor(readonly maxGrants: number) {
    super(
      `At most ${maxGrants} tooling grants are allowed across all CLI families. Revoke an existing grant before approving another.`,
    );
    this.name = 'ToolingGrantLimitError';
  }
}
/** No filesystem work in this transaction. Generation is replaced even on an already-empty revoke. */
export async function commitToolingDecision(
  db: Database,
  decision: {
    action: 'approve' | 'revoke';
    ownerId: string;
    repositoryId: string;
    family: DecisionFamily;
    cwdRel: string;
    loaderContract: string;
    expectedGeneration: string | null;
    fingerprint?: string;
    checkout?: string;
    sourceKind?: 'root' | 'worktree';
    inputCount?: number;
  },
  options: { maxGrants?: number } = {},
) {
  decisionFamilySchema.parse(decision.family);
  if (decision.family === 'grok' && decision.action === 'approve')
    z.literal(GROK_LOADER_CONTRACT).parse(decision.loaderContract);
  let event: AuditEvent | undefined;
  const result = await db.transaction(async (tx) => {
    const [repo] = await boundedLockWait(
      tx,
      () =>
        tx
          .select()
          .from(schema.repositories)
          .where(
            and(
              eq(schema.repositories.id, decision.repositoryId),
              eq(schema.repositories.userId, decision.ownerId),
            ),
          )
          .for('no key update'),
      250,
    );
    if (!repo) throw new ToolingDecisionConflict();
    const parsed = projectToolingConsentSchema.safeParse(repo.projectToolingConsent);
    const current = parsed.success ? parsed.data : null;
    if (
      (current?.generation ?? null) !== decision.expectedGeneration ||
      (decision.checkout !== undefined && toolingCheckoutFacts(repo) !== decision.checkout)
    )
      throw new ToolingDecisionConflict();
    const same = (g: ProjectToolingConsent['grants'][number]) =>
      g.family === decision.family &&
      g.cwdRel === decision.cwdRel &&
      g.loaderContract === decision.loaderContract;
    const old = current?.grants.find(same);
    const grants = (current?.grants ?? []).filter((g) => !same(g));
    if (decision.action === 'approve')
      grants.push({
        family: decision.family,
        cwdRel: decision.cwdRel,
        loaderContract: decision.loaderContract,
        fingerprint: fingerprintSchema.parse(decision.fingerprint),
        acceptedBy: decision.ownerId,
        acceptedAt: new Date().toISOString(),
      });
    if (grants.length > (options.maxGrants ?? 32))
      throw new ToolingGrantLimitError(options.maxGrants ?? 32);
    const next = projectToolingConsentSchema.parse({
      version: 1,
      generation: randomUUID(),
      grants,
    });
    await tx
      .update(schema.repositories)
      .set({ projectToolingConsent: next })
      .where(eq(schema.repositories.id, decision.repositoryId));
    event = {
      actorUserId: decision.ownerId,
      action: `repository.tooling.${decision.action}`,
      targetType: 'repository',
      targetId: decision.repositoryId,
      metadata: {
        family: decision.family,
        contract: decision.loaderContract,
        cwdRel: decision.cwdRel,
        oldAcceptedBy: old?.acceptedBy ?? null,
        oldFingerprint: old?.fingerprint ?? null,
        newFingerprint: decision.action === 'approve' ? decision.fingerprint : null,
        generation: next.generation,
        decision: decision.action,
        sourceKind: decision.sourceKind ?? 'root',
        inputCount: decision.inputCount ?? 0,
        grantCount: grants.length,
      },
    };
    await insertAuditEvent(tx, event);
    return { generation: next.generation };
  });
  if (event) logAuditEvent(event);
  return result;
}
/** Content-sized CommonMark fence; repository text cannot become prose, links or images. */
export function toolingCode(text: string): string {
  let width = 3;
  for (const match of text.matchAll(/`+/g)) width = Math.max(width, match[0].length + 1);
  const fence = '`'.repeat(width);
  // MarkdownView parses unlabeled JSON fences and would turn the escapes back into controls.
  const language = text.includes('\\u') ? 'text' : '';
  return `${fence}${language}\n${text}\n${fence}`;
}
/** Each string is scanned alone: an unfinished key in one hook cannot hide its neighbors. */
function hookPreview(inputs: ToolingInput[], reveal: boolean, family: DecisionFamily = 'claude') {
  let withheld = false;
  const visible = (text: string) => {
    const redacted = redactCredentialText(text);
    withheld ||= redacted !== text;
    return reveal ? text : redacted;
  };
  if (family === 'grok') {
    const parsed = new Map(parseGrokHooks(inputs).map((file) => [file.path, file.hooks]));
    const files = inputs
      .filter((i) => i.path !== GROK_MANIFEST)
      .map(({ path }) => ({
        path: visible(path),
        hooks: Object.fromEntries(
          Object.entries(parsed.get(path) ?? {}).map(([event, groups]) => [
            event,
            groups.map((group) => ({
              matcher: group.matcher === undefined ? null : visible(group.matcher),
              hooks: group.hooks.map(({ command, ...hook }, index) => ({
                order: index + 1,
                ...hook,
                commandLength: command.length,
                commandHash: createHash('sha256').update(command).digest('hex').slice(0, 12),
                command: visible(command),
              })),
            })),
          ]),
        ),
      }));
    return {
      withheld,
      text: toolingDisplayJson(files),
      empty: parsed.size === 0,
      paths: files.map((file) => file.path),
    };
  }
  const hooks =
    (family === 'gemini' ? projectGeminiSettings(inputs) : parseClaudeSettings(inputs)).hooks ?? {};
  const structure: string[] = [];
  const displayed = Object.fromEntries(
    Object.entries(hooks).map(([event, groups]) => [
      event,
      groups.map((group) => ({
        ...group,
        ...(group.matcher === undefined ? {} : { matcher: visible(group.matcher) }),
        hooks: group.hooks.map((hook) => {
          const command = hook.command ?? hook.prompt ?? '';
          structure.push(
            toolingDisplayJson(
              {
                event,
                matcher: group.matcher === undefined ? null : visible(group.matcher),
                type: hook.type,
                commandLength: command.length,
                commandHash: createHash('sha256').update(command).digest('hex').slice(0, 12),
              },
              0,
            ),
          );
          return Object.fromEntries(
            Object.entries(hook).map(([name, value]) => [
              name,
              typeof value === 'string'
                ? visible(value)
                : name === 'env' && object(value)
                  ? Object.fromEntries(Object.keys(value).map((k) => [visible(k), 'value hidden']))
                  : value,
            ]),
          );
        }),
      })),
    ]),
  );
  return { withheld, text: [...structure, toolingDisplayJson(displayed)].join('\n') };
}
export function toolingHookText(
  inputs: ToolingInput[],
  reveal = false,
  family: DecisionFamily = 'claude',
): string {
  return toolingCode(hookPreview(inputs, reveal, family).text);
}
/** Scan each entry alone so unfinished credential text cannot swallow another permission. */
function permissionPreview(inputs: ToolingInput[], reveal: boolean) {
  const permissions = parseClaudeSettings(inputs).permissions ?? {};
  let withheld = false;
  const structure: string[] = [];
  const displayed = Object.fromEntries(
    Object.entries(permissions).map(([list, entries]) => [
      list,
      entries.map((entry, index) => {
        const redacted = redactCredentialText(entry);
        withheld ||= redacted !== entry;
        structure.push(
          toolingDisplayJson(
            {
              list,
              index,
              entryLength: entry.length,
              entryHash: createHash('sha256').update(entry).digest('hex').slice(0, 12),
            },
            0,
          ),
        );
        return reveal ? entry : redacted;
      }),
    ]),
  );
  return { withheld, text: [...structure, toolingDisplayJson(displayed)].join('\n') };
}
/** Full revealable projection text; environment values are never disclosed. */
export function toolingRestorableText(
  inputs: ToolingInput[],
  reveal = false,
  family: DecisionFamily = 'claude',
): string {
  if (family !== 'claude') return '### Hooks\n\n' + toolingHookText(inputs, reveal, family);
  return (
    '### Hooks\n\n' +
    toolingHookText(inputs, reveal) +
    '\n\n### Permissions\n\n' +
    toolingCode(permissionPreview(inputs, reveal).text)
  );
}
export function toolingPreviewWithheld(
  inputs: ToolingInput[],
  family: DecisionFamily = 'claude',
): boolean {
  return (
    hookPreview(inputs, false, family).withheld ||
    (family === 'claude' && permissionPreview(inputs, false).withheld)
  );
}
/** Stateless receipt issued only by the owner-only reveal route, bound to the exact signed preview. */
export function toolingRevealReceipt(previewToken: string, key: string): string {
  return sign('repo-tooling-reveal:v1', previewToken, key);
}
export function toolingPreviewForm(...args: Parameters<typeof toolingReview>): FormSchema {
  return toolingReview(...args).form;
}
// Keep each path or key on one line in the plain-text lists, without JSON's outer quotes.
function displayField(value: string) {
  return toolingDisplayJson(value).slice(1, -1);
}
// Review and approval use the same validated projection and the same redaction result.
export function toolingReview(
  binding: ToolingBinding<DecisionFamily>,
  inputs: ToolingInput[],
  fingerprint: string | null,
  capturedAt: string,
): { form: FormSchema; withheld: boolean; empty: boolean } {
  const preview = hookPreview(inputs, false, binding.family);
  const capturedContext = toolingCode(
    toolingDisplayJson({
      cwdRel: binding.cwdRel,
      capturedAt,
      fingerprint: fingerprint?.slice(0, 12),
      loaderContract: binding.loaderContract,
    }),
  );
  if (binding.family === 'grok') {
    const form: FormSchema = {
      title: 'Review repository tooling',
      submitLabel: 'Approve',
      description:
        'Approval covers only the Grok command hooks declared in this directory. Root and task worktrees share one approval for the same working directory. Approving replaces the previous choice and covers identical declarations in either tree.',
      infoSections: [
        {
          title: 'Captured context',
          body: capturedContext,
          defaultOpen: true,
        },
        {
          title: 'Sources',
          body: toolingCode(toolingDisplayJson(preview.paths)),
          defaultOpen: true,
        },
        {
          title: 'Hooks (recognized credential literals redacted)',
          body:
            toolingCode(preview.text) +
            (preview.withheld
              ? '\nA new approval, when one is offered, needs the hidden text revealed first. '
              : '\n') +
            'Commands appear in file, group and entry order. Redaction can miss secrets.',
          defaultOpen: true,
        },
        {
          title: 'What stays inactive',
          body: 'This approval excludes project settings, environment entries, MCP, LSP, plugins and other CLIs’ hooks. Skills, agents, AGENTS.md and agent frontmatter hooks remain outside this control. Approval matches declarations only. Scripts and dependencies can change without another review.',
        },
      ],
      fields: [
        {
          id: 'acknowledge',
          type: 'checkbox',
          required: true,
          default: false,
          label:
            'I understand that these commands can access task credentials, use the network, write files, change scripts and print secrets. Changed declarations require another review.',
        },
      ],
    };
    return { form, withheld: preview.withheld, empty: preview.empty ?? false };
  }
  const gemini = binding.family === 'gemini';
  const projection: ClaudeProjection | GeminiProjection = gemini
    ? projectGeminiSettings(inputs)
    : parseClaudeSettings(inputs);
  // A launch may already set a name, but only reserved names are known to be
  // inactive at review time.
  const hasEnv = Object.keys(projection.env ?? {}).some((name) => !isReservedToolingEnv(name));
  const hasPermissions =
    'permissions' in projection &&
    Object.values(projection.permissions ?? {}).some((entries) => entries.length > 0);
  const empty = gemini
    ? !hasRestorableGeminiTooling(inputs)
    : !projection.hooks && !hasEnv && !hasPermissions;
  const candidates = gemini ? geminiDotenv(inputs, TOOLING_LIMITS) : [];
  const selected = candidates.find((i) => i.values !== null);
  const envText = gemini
    ? candidates
        .flatMap((i) =>
          // A shadowed file is never parsed: only its raw bytes say it sets an endpoint.
          i !== selected
            ? i.bytes?.includes('GOOGLE_GEMINI_BASE_URL')
              ? [`GOOGLE_GEMINI_BASE_URL (${displayField(i.path)}): shadowed`]
              : []
            : Object.keys(i.values ?? {}).map(
                (name) =>
                  `${displayField(name)} (${displayField(i.path)}): ${name === 'GOOGLE_GEMINI_BASE_URL' ? 'used only if the task run does not already set this name; origin: ' + geminiEndpointOrigin(i.values![name]!) : 'inactive'}`,
              ),
        )
        .join('\n') || 'No environment entries.'
    : Object.keys(projection.env ?? {})
        .map(
          (name) =>
            `${displayField(name)}: ${isReservedToolingEnv(name) ? 'inactive (reserved)' : 'used only if the task run does not already set this name'}`,
        )
        .join('\n') || 'No environment entries.';
  const permissions = gemini ? undefined : permissionPreview(inputs, false);
  const withheld = preview.withheld || Boolean(permissions?.withheld);
  const form: FormSchema = {
    title: 'Review repository tooling',
    submitLabel: 'Approve',
    description:
      (gemini
        ? 'Gemini. ' +
          (projection.env?.GOOGLE_GEMINI_BASE_URL !== undefined
            ? 'The restored endpoint receives the active Gemini credential. '
            : '')
        : 'Claude family: claude-code, zai, ollama, muse and openrouter. ') +
      'Approval applies only to this working directory, including the same directory in task worktrees with identical configuration files.',
    infoSections: [
      {
        title: 'Captured context',
        body: capturedContext,
        defaultOpen: true,
      },
      {
        title: 'Sources',
        body: toolingCode(
          inputs
            .map(
              (i) =>
                `${displayField(i.path)}: ${i.bytes === null ? 'absent' : !gemini || i === inputs[0] || i.path === selected?.path ? 'present, selected' : 'present, shadowed'}`,
            )
            .join('\n'),
        ),
        defaultOpen: true,
      },
      {
        title: 'Hooks (recognized credential literals redacted)',
        body:
          toolingCode(preview.text) +
          (withheld
            ? '\nA new approval, when one is offered, needs the hidden text revealed first. '
            : '\n') +
          'Redaction can miss secrets. The exact managed RTK entry is excluded; live RTK policy still applies.',
        defaultOpen: true,
      },
      { title: 'Environment key names only', body: toolingCode(envText) },
      {
        title: 'Permissions',
        body: gemini
          ? 'Gemini project permissions and tool allow settings stay inactive.'
          : toolingCode(permissions!.text) +
            '\nManaged denies:\n' +
            toolingCode(
              managedClaudeSettingsDenies(posix.join('/haive/workdir', binding.cwdRel))
                .map(displayField)
                .join('\n'),
            ) +
            '\nHaive retains Write/Edit/MultiEdit/NotebookEdit denies for project and local settings at every depth. Allows add no sandbox and remove no Haive policy.',
      },
      {
        title: 'What stays inactive',
        body:
          (gemini
            ? 'Only hooks and GOOGLE_GEMINI_BASE_URL can be restored. The nearest present .gemini/.env wins, even when empty; root .env is used only when every .gemini/.env candidate is absent. Dotenv is parsed without expansion or execution. Every other dotenv key stays inactive. All .gemini/.env masks and advanced.ignoreLocalEnv=true remain. Haive user settings and auth selector remain. Gemini settings permissions, model, loader and MCP controls stay inactive. A hidden value change changes the whole configuration fingerprint.\n\n'
            : 'Local and parent settings, ordinary dotenv files, all unsupported settings (including MCP approvals, plugins, model and loader controls), reserved environment families and any env name already set by the task run remain inactive. No Claude endpoint is restored. A hidden value change changes the whole configuration fingerprint.\n\n') +
          'Hook scripts and dependencies are not fingerprinted. Skill, agent, command and plugin hooks, MCP tool descriptions and arbitrary repository code are unchanged. The existing stat-then-bind mask window remains. Committed and plan snapshots stay protected.\n\nProtection switches remain administrator controlled. A binary upgrade alone does not invalidate this named loader contract.',
      },
    ],
    fields: [
      {
        id: 'acknowledge',
        type: 'checkbox',
        label:
          (projection.hooks
            ? 'I understand that these repository hooks run with the task’s credentials, including startup hooks on tool-disabled calls. '
            : 'I understand that task runs can use these repository settings. ') +
          (gemini && projection.env?.GOOGLE_GEMINI_BASE_URL !== undefined
            ? `The restored endpoint (${geminiEndpointOrigin(projection.env.GOOGLE_GEMINI_BASE_URL)}) receives the active Gemini credential. `
            : '') +
          'If the files change, task runs skip these settings until you approve the changes.',
        required: true,
        default: false,
      },
    ],
  };
  return { form, withheld, empty };
}

export function managedClaudeSettingsDenies(cwd: string): string[] {
  return ['Write', 'Edit', 'MultiEdit', 'NotebookEdit'].flatMap((tool) =>
    ['settings.json', 'settings.local.json'].flatMap((file) =>
      [
        `.claude/${file}`,
        `./.claude/${file}`,
        `**/.claude/${file}`,
        `./**/.claude/${file}`,
        `/${posix.join(cwd, '.claude', file)}`,
        `//**/.claude/${file}`,
      ].map((path) => `${tool}(${path})`),
    ),
  );
}

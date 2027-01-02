import { randomBytes } from 'node:crypto';
import { open, rename, unlink } from 'node:fs/promises';
import { stripAnsi } from '@haive/shared';
import type { ReleaseManifest } from '@haive/shared/release';
import { inInstall } from './install-files.js';
import { UpgradeRefusal } from './refusal.js';
import { assertStackLease, isLeaseLoss } from './lease-fence.js';

type EnvKeys = NonNullable<ReleaseManifest['bundle']>['env'];

/** Read assignments, skipping comments and assignment-shaped lines inside quoted values.
 * The required-key writer exposes names only; display readers select literals below. A key whose unquoted or
 * double-quoted value holds a `$` reference goes into `interpolated`: Compose substitutes it
 * when it reads `.env`, so the written text says nothing about the value it will use. */
function values(
  text: string,
  interpolated: Set<string>,
  parseError = 'could not read required env keys',
  diagnostics?: Set<string>,
): Map<string, string> {
  const result = new Map<string, string>();
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const match = lines[i]!.match(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*[=:]\s*(.*)$/);
    if (!match) {
      // An unknown assignment syntax could hide a value that Compose understood.
      if (diagnostics && !/^\s*(?:#|$)/.test(lines[i]!)) throw new Error(parseError);
      continue;
    }
    let value = match[2]!.trim();
    const quote = value[0];
    if (quote === '"' || quote === "'") {
      let end = 1;
      for (;;) {
        while (end < value.length) {
          if (
            value[end] === '\\' &&
            (quote === '"' || value[end + 1] === quote || value[end + 1] === '\\')
          )
            end += 2;
          else if (value[end] === quote) break;
          else end++;
        }
        if (end < value.length) break;
        if (++i >= lines.length) throw new Error(`${parseError}; check .env syntax`);
        value += '\n' + lines[i];
      }
      value = value.slice(1, end);
    } else value = value.replace(/(?:^|\s)#.*$/, '').trim();
    if (quote !== "'" && /\$[{A-Za-z_]/.test(value.replaceAll('$$', '')))
      interpolated.add(match[1]!);
    else interpolated.delete(match[1]!);
    // Compose can quote even a superseded assignment in a diagnostic.
    if (diagnostics && value.length >= 8) {
      // The resolved text can depend on the caller's environment, outside this file.
      if (interpolated.has(match[1]!)) throw new Error(parseError);
      diagnostics.add(value);
      if (quote === "'") diagnostics.add(value.replaceAll("\\'", "'"));
      else diagnostics.add(value.replaceAll('$$', '$'));
      if (quote === '"') {
        // Decode one escape at a time so a literal backslash before n stays literal.
        const decoded = value.replace(/\\(["\\$nrt])/g, (_, ch: string) =>
          ch === 'n' ? '\n' : ch === 'r' ? '\r' : ch === 't' ? '\t' : ch,
        );
        diagnostics.add(decoded);
        diagnostics.add(decoded.replaceAll('$$', '$'));
      }
    }
    result.set(match[1]!, value);
  }
  return result;
}

export const DIAGNOSTIC_ENV_MAX_BYTES = 256 * 1024;

/** The display read can run without the stack lock, so never follow a replaced file. */
export async function readDiagnosticEnv(
  installDir: string,
  maxBytes = DIAGNOSTIC_ENV_MAX_BYTES,
): Promise<string> {
  const file = await inInstall(installDir, async (dir) => {
    if (!(await dir.entry('.env'))) return undefined;
    return dir.read('.env', maxBytes);
  });
  if (!file || file.bytes.length > maxBytes) throw new Error('unread install settings');
  return file.bytes.toString('utf8');
}

// Keep tabs and line breaks because a quoted setting can contain both.
function diagnosticText(text: string): string {
  return stripAnsi(text).replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, '');
}

/** Match literal values before clipping the diagnostic, including values spanning the cut. */
export async function redactInstallValues(
  installDir: string,
  text: string,
  oneShotValues: readonly string[] = [],
): Promise<string> {
  const sensitive = new Set(oneShotValues);
  values(await readDiagnosticEnv(installDir), new Set(), undefined, sensitive);
  // A shorter value can be a prefix of a longer one. Strip controls on both sides
  // before matching so a colour change inside a value cannot defeat redaction.
  text = diagnosticText(text);
  const forms = new Set<string>();
  for (const value of sensitive) {
    forms.add(diagnosticText(value));
    // A one-shot that logs JSON escapes quotes, backslashes and controls inside the value.
    forms.add(diagnosticText(JSON.stringify(value).slice(1, -1)));
  }
  for (const value of [...forms].sort((a, b) => b.length - a.length))
    if (value) text = text.replaceAll(value, '[redacted]');
  return text;
}

/** Read one assignment with the same quote, comment and duplicate rules as required keys. */
export function envValue(text: string, key: string, caller = 'envValue'): string | null {
  return values(text, new Set(), `${caller}: could not parse .env`).get(key) ?? null;
}

/** Display-only literals: an interpolated value needs Compose and is deliberately unresolved. */
export function literalEnvValues(
  text: string,
  keys: readonly string[],
): Record<string, string | undefined> {
  const interpolated = new Set<string>();
  const current = values(text, interpolated);
  return Object.fromEntries(
    keys.map((key) => [key, interpolated.has(key) ? undefined : (current.get(key) ?? '')]),
  );
}

export class EnvKeyMissing extends UpgradeRefusal {
  constructor(public readonly key: string) {
    super('env-key-missing', `required .env key ${key} is missing or empty`);
  }
}

export class EnvKeyInterpolated extends UpgradeRefusal {
  constructor(public readonly key: string) {
    super(
      'env-key-interpolated',
      `required .env key ${key} refers to another variable; replace it with the literal value docker compose config resolves for it today`,
    );
  }
}

/** Validate every never key before generating anything. The operator's install is not a
 * sandbox-writable repository; match the updater's existing node:fs convention. */
export async function ensureEnvKeys(
  file: string,
  keys: EnvKeys,
  options: {
    check?: boolean;
    emit?: (event: string, fields: Record<string, unknown>) => void;
  } = {},
): Promise<string[]> {
  const input = await open(file, 'r');
  let text: string;
  let owner: Awaited<ReturnType<typeof input.stat>>;
  try {
    text = await input.readFile('utf8');
    owner = await input.stat();
  } finally {
    await input.close();
  }
  const interpolated = new Set<string>();
  const current = values(text, interpolated);
  for (const { key } of keys) if (interpolated.has(key)) throw new EnvKeyInterpolated(key);
  const missing = keys.filter(({ key }) => !current.get(key));
  for (const entry of missing) if (entry.generate === 'never') throw new EnvKeyMissing(entry.key);
  if (options.check || missing.length === 0) return [];
  await assertStackLease();
  const added = missing.map(({ key }) => key);
  const lines = missing.map((entry) => {
    if (entry.generate !== 'hex') throw new EnvKeyMissing(entry.key);
    return `${entry.key}=${randomBytes(entry.bytes).toString('hex')}\n`;
  });
  const temp = `${file}.haive-tmp`;
  // Unlink crash leftovers without following links; wx still refuses a raced-in entry.
  await unlink(temp).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error;
  });
  const output = await open(temp, 'wx', owner.mode & 0o7777);
  try {
    await output.chown(owner.uid, owner.gid);
    await output.chmod(owner.mode & 0o7777);
    await output.writeFile(text + (text && !text.endsWith('\n') ? '\n' : '') + lines.join(''));
    await output.sync();
    await output.close();
    await assertStackLease();
    await rename(temp, file);
  } catch (error) {
    if (isLeaseLoss(error)) throw error;
    // Never propagate a write/encoding error that might quote a generated value.
    throw new Error('could not atomically add required .env keys');
  } finally {
    await output.close().catch(() => {});
    await assertStackLease();
    await unlink(temp).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT')
        throw new Error('could not remove required env keys temporary file');
    });
  }
  options.emit?.('env-added', { envAdded: added });
  return added;
}

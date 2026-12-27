import { VOLUME_TEXT_READER } from './volume-file-reader.js';
import { shellQuote } from './shell-quote.js';
import { buildGeminiSettingsJson, cliAuthTaskVolumeName, logger } from '@haive/shared';
import { safeErrorDetails } from '@haive/shared/logger';
import { defaultDockerRunner, type DockerRunner, type DockerVolumeMount } from './docker-runner.js';
import { SANDBOX_GID, SANDBOX_UID, SANDBOX_USER_HOME } from './sandbox-identity.js';

export const geminiSettingsLog: typeof logger = logger.child({ module: 'gemini-settings' });

export const GEMINI_USER_HOME = `${SANDBOX_USER_HOME}/.gemini`;

// Closed helper statuses distinguish invalid user input from I/O and image failures.
// Never forward stderr or JSON.parse diagnostics, which can include settings bytes.
export const MALFORMED_SETTINGS_EXIT = 65;
const OVERSIZED_SETTINGS_EXIT = 66;
const NON_REGULAR_SETTINGS_EXIT = 67;
export const GEMINI_SETTINGS_READ_LIMIT = 1_048_576;

/** Embedded in the settings helpers. Claude requires strict JSON, Gemini allows comments.
 * Only an absent file can start a merge from scratch. */
export const USER_SETTINGS_READER = String.raw`
${VOLUME_TEXT_READER}
function readUserSettings(file, {
  allowMissing = false, comments = true, terminal = false, maxBytes = ${GEMINI_SETTINGS_READ_LIMIT},
} = {}) {
  let raw;
  if (terminal) {
    // Interactive homes can have linked or large settings. Only task helpers restrict the read.
    try { raw = fs.readFileSync(file, "utf8"); }
    catch (error) { if (allowMissing && error.code === "ENOENT") return {}; throw error; }
  } else {
    raw = readVolumeText(file, maxBytes, reason =>
      process.exit(reason === "non_regular" ? ${NON_REGULAR_SETTINGS_EXIT} : ${OVERSIZED_SETTINGS_EXIT}));
    if (raw === null) {
      if (allowMissing) return {};
      throw Error("Missing user settings");
    }
  }
  // Keep quoted strings intact and leave unclosed strings and block comments for JSON.parse to reject.
  const text = comments ? raw.replace(
    /"(?:[^"\\]|\\[\s\S])*"?|\/\/[^\r\n]*|\/\*[\s\S]*?(\*\/|$)/g,
    (part, end) => part.startsWith("/") && end !== "" ? " " : part,
  ) : raw;
  let settings;
  try { settings = JSON.parse(text); }
  catch { process.exit(${MALFORMED_SETTINGS_EXIT}); }
  if (!settings || typeof settings !== "object" || Array.isArray(settings)) process.exit(${MALFORMED_SETTINGS_EXIT});
  return settings;
}
`;

export const USER_SETTINGS_WRITER = String.raw`
function writeUserSettings(file, settings, beforeRename) {
  const temp = file + ".haive-" + require("node:crypto").randomUUID();
  try {
    fs.writeFileSync(temp, JSON.stringify(settings, null, 2), { flag: "wx", mode: 0o600 });
    beforeRename?.();
    fs.renameSync(temp, file);
  } finally { fs.rmSync(temp, { force: true }); }
}
`;

/**
 * Gemini 0.74.1 prefers a user definition even when the system file owns the same
 * name. Remove collisions only in the copied home. Summaries clear the whole map.
 */
export function geminiMcpPrelude(home: string, allowlist?: string): string {
  const script = String.raw`
const fs = require('node:fs');
${USER_SETTINGS_READER}
const file = process.argv[1];
const stat = fs.lstatSync(file, { throwIfNoEntry: false });
if (stat) {
  if (!stat.isFile() || stat.size > ${GEMINI_SETTINGS_READ_LIMIT}) process.exit(1);
  const settings = readUserSettings(file);
  const names = ${JSON.stringify(allowlist?.split(',') ?? null)};
  if (names === null) settings.mcpServers = {};
  else if (settings.mcpServers) {
    for (const name of names) delete settings.mcpServers[name];
  }
  fs.writeFileSync(file, JSON.stringify(settings));
}
`;
  // A parse error can quote settings. Keep the error out of the invocation log.
  return `node -e ${shellQuote(script)} ${shellQuote(home + '/settings.json')} 2>/dev/null || {
    if [ "$?" -eq ${MALFORMED_SETTINGS_EXIT} ]; then
      echo 'haive: malformed Gemini settings.json, cannot prepare private MCP settings' >&2
    else
      echo 'haive: could not prepare private Gemini MCP settings' >&2
    fi
    exit 98
  }; `;
}

/** The gemini-cli release whose system policy behaviour was measured. */
export const MEASURED_GEMINI_CLI_VERSION = '0.73.0';
/** Carries the image's gemini-cli version beside the policy; never part of the returned settings. */
const VERSION_KEY = 'haiveGeminiCliVersion';

class GeminiUserSettingsError extends Error {
  constructor(
    readonly kind:
      'malformed user settings' | 'oversized user settings' | 'non-regular user settings',
  ) {
    super(
      kind === 'oversized user settings'
        ? 'too large (maximum 1 MiB)'
        : kind === 'non-regular user settings'
          ? 'not a regular file'
          : 'malformed',
    );
  }
}

export function geminiUserSettingsError(
  exitCode: number | null,
): GeminiUserSettingsError | undefined {
  if (exitCode === MALFORMED_SETTINGS_EXIT)
    return new GeminiUserSettingsError('malformed user settings');
  if (exitCode === OVERSIZED_SETTINGS_EXIT)
    return new GeminiUserSettingsError('oversized user settings');
  if (exitCode === NON_REGULAR_SETTINGS_EXIT)
    return new GeminiUserSettingsError('non-regular user settings');
}

/** Image/helper and owned-file failures need worker repair, not repository edits. */
export class GeminiSettingsPreparationError extends Error {
  readonly code = 'GEMINI_PROJECT_SETTINGS_FAILED';
  readonly kind: GeminiUserSettingsError['kind'] | 'system policy preparation failure';
  constructor(cause: unknown) {
    const userSettings = cause instanceof GeminiUserSettingsError;
    super(
      userSettings
        ? `Haive refused RTK preparation because this task's Gemini settings.json is ${cause.message}. ` +
            "Ask an administrator to repair the file in this task's Gemini auth volume."
        : 'Gemini project settings protection refused dispatch: system policy preparation failure. ' +
            'Ask an administrator to check worker Docker access, execution image settings and root ownership permissions, then Retry.',
      { cause: safeErrorDetails(cause) },
    );
    this.kind = userSettings ? cause.kind : 'system policy preparation failure';
    this.name = 'GeminiSettingsPreparationError';
  }
}

/** Runs without a repository or network. Read the actual execution image's system settings,
 * then drop privileges before merging Haive's hook into the existing user settings. Never
 * read project settings or copy their keys into either trusted settings layer. */
export function buildGeminiSettingsPrepareScript(maxBytes = GEMINI_SETTINGS_READ_LIMIT): string {
  return String.raw`
const fs = require('node:fs');
${USER_SETTINGS_READER}
const path = require('node:path');
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
function readSystemSettings(file, required) {
  let stat;
  try { stat = fs.lstatSync(file); }
  catch (error) { if (!required && error.code === 'ENOENT') return {}; throw error; }
  if (!stat.isFile() || stat.size > ${maxBytes} || stat.uid !== 0 || (stat.mode & 0o022)) throw Error('Invalid settings file');
  const value = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (!object(value)) throw Error('Invalid settings object');
  return value;
}
// Read from the installed package, so the CLI itself is never started.
function cliVersion() {
  for (const bin of (process.env.PATH || '').split(':').filter(path.isAbsolute)) {
    let dir;
    try { dir = fs.realpathSync(path.join(bin, 'gemini')); } catch { continue; }
    while (dir !== path.dirname(dir)) {
      dir = path.dirname(dir);
      try {
        const pkg = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'));
        if (pkg.name === '@google/gemini-cli')
          return /^[0-9]+\.[0-9]+\.[0-9A-Za-z.+-]{1,64}$/.test(pkg.version) ? pkg.version : null;
      } catch {}
    }
    return null;
  }
  return null;
}
const managedHook = ${buildGeminiSettingsJson().trim()}.hooks.BeforeTool[0];
const hookCommand = managedHook.hooks[0].command;
const selected = process.env.GEMINI_CLI_SYSTEM_SETTINGS_PATH;
const system = readSystemSettings(selected || '/etc/gemini-cli/settings.json', Boolean(selected));
if (system.advanced !== undefined && !object(system.advanced)) throw Error('Invalid advanced settings');
if (process.env.HAIVE_GEMINI_PROTECT !== 'false')
  system.advanced = { ...system.advanced, ignoreLocalEnv: true };
if (process.env.HAIVE_GEMINI_RTK === 'true') {
  process.setgid(${SANDBOX_GID}); process.setuid(${SANDBOX_UID});
  const file = path.join(process.env.HOME, '.gemini/settings.json');
  const user = readUserSettings(file, { allowMissing: true, maxBytes: ${maxBytes} });
  if (user.hooks !== undefined && !object(user.hooks)) process.exit(${MALFORMED_SETTINGS_EXIT});
  user.hooks ??= {};
  if (user.hooks.BeforeTool !== undefined && !Array.isArray(user.hooks.BeforeTool)) process.exit(${MALFORMED_SETTINGS_EXIT});
  user.hooks.BeforeTool ??= [];
  if (!user.hooks.BeforeTool.some(entry => Array.isArray(entry?.hooks) && entry.hooks.some(hook => hook?.command === hookCommand))) {
    user.hooks.BeforeTool.push(managedHook);
    const temp = file + '.haive-' + require('node:crypto').randomUUID();
    try {
      fs.writeFileSync(temp, JSON.stringify(user, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
      fs.renameSync(temp, file);
    } finally { fs.rmSync(temp, { force: true }); }
  }
}
process.stdout.write(JSON.stringify({ ...system, ${VERSION_KEY}: cliVersion() }));
`;
}
export const GEMINI_SETTINGS_PREPARE_SCRIPT = buildGeminiSettingsPrepareScript();

// Coordinate Haive's settings merges by task volume or private terminal file.
const settingsLocks = new Map<string, Promise<void>>();
export async function withGeminiSettingsLock<T>(
  volume: string,
  work: () => Promise<T>,
): Promise<T> {
  const previous = settingsLocks.get(volume);
  let release!: () => void;
  const turn = new Promise<void>((resolve) => {
    release = resolve;
  });
  settingsLocks.set(volume, turn);
  try {
    await previous;
    return await work();
  } finally {
    release();
    if (settingsLocks.get(volume) === turn) settingsLocks.delete(volume);
  }
}

/** Successful helper results, per image id, selected policy path and merged volume. In-process,
 *  like the lock above; never a failure. */
const prepared = new Map<string, { volume?: string; content: string }>();
const warnedImages = new Set<string>();

/** Forget the merges into a task's gemini volumes, which were recreated or dropped. With no task,
 *  forget everything. */
export function forgetGeminiSettings(taskId?: string): void {
  // Every path index of the task's gemini volumes shares this prefix.
  const prefix = taskId && cliAuthTaskVolumeName(taskId, 'gemini', 0).slice(0, -1);
  for (const [key, entry] of prepared) {
    if (!prefix || entry.volume?.startsWith(prefix)) prepared.delete(key);
  }
}

async function imageIdOf(image: string, runner: DockerRunner): Promise<string | null> {
  if (/^sha256:[a-f0-9]{64}$/.test(image)) return image;
  try {
    return (await runner.inspect(image)).imageId;
  } catch {
    return null;
  }
}

function warnUnmeasuredVersion(image: string, version: unknown): void {
  const majorMinor = (v: string) => v.split('.', 2).join('.');
  const found = typeof version === 'string' ? version : null;
  if (found && majorMinor(found) === majorMinor(MEASURED_GEMINI_CLI_VERSION)) return;
  if (warnedImages.has(image)) return;
  warnedImages.add(image);
  geminiSettingsLog.warn(
    { image, geminiCliVersion: found, measuredGeminiCliVersion: MEASURED_GEMINI_CLI_VERSION },
    'gemini-cli version differs from the one its system policy was measured on',
  );
}

export async function prepareGeminiSettings(
  image: string,
  selectedPath: string | undefined,
  authMounts: DockerVolumeMount[],
  rtk: boolean,
  runner: DockerRunner = defaultDockerRunner,
  signal?: AbortSignal,
  protectProject = true,
): Promise<string> {
  const mounts = rtk ? authMounts.filter((m) => m.target === GEMINI_USER_HOME) : [];
  if (rtk && mounts.length !== 1) throw new Error('Gemini user settings mount unavailable');
  const volume = mounts[0]?.source;
  const imageId = await imageIdOf(image, runner);
  const key =
    imageId && JSON.stringify([imageId, selectedPath ?? null, volume ?? null, protectProject]);
  const work = async () => {
    signal?.throwIfAborted();
    const known = key ? prepared.get(key) : undefined;
    if (known) return known.content;
    let result;
    try {
      result = await runner.run({
        image: imageId ?? image,
        cmd: ['node', '-e', GEMINI_SETTINGS_PREPARE_SCRIPT],
        user: 'root',
        entrypoint: '',
        pull: 'never',
        network: 'none',
        mounts,
        env: {
          HOME: SANDBOX_USER_HOME,
          HAIVE_GEMINI_RTK: String(rtk),
          HAIVE_GEMINI_PROTECT: String(protectProject),
          ...(selectedPath === undefined ? {} : { GEMINI_CLI_SYSTEM_SETTINGS_PATH: selectedPath }),
        },
        timeoutMs: 15_000,
        maxOutputBytes: GEMINI_SETTINGS_READ_LIMIT + 4096,
        signal,
      });
    } finally {
      // An aborted run is the abort, whatever the killed helper reported.
      signal?.throwIfAborted();
    }
    if (rtk && !result.timedOut) {
      const error = geminiUserSettingsError(result.exitCode);
      if (error) throw error;
    }
    if (result.timedOut || result.exitCode !== 0)
      throw new Error('Gemini settings preparation failed');
    // Validate the helper contract before trusting it as an effective system policy.
    const resultSettings = JSON.parse(result.stdout);
    if (!resultSettings || typeof resultSettings !== 'object' || Array.isArray(resultSettings))
      throw new Error('Gemini system policy missing');
    const { [VERSION_KEY]: version, ...settings } = resultSettings;
    if (protectProject && settings.advanced?.ignoreLocalEnv !== true)
      throw new Error('Gemini system policy missing');
    warnUnmeasuredVersion(imageId ?? image, version);
    const content = `${JSON.stringify(settings, null, 2)}\n`;
    if (key) prepared.set(key, { volume, content });
    return content;
  };
  return volume ? withGeminiSettingsLock(volume, work) : work();
}

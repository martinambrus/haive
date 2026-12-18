import { buildGeminiSettingsJson } from '@haive/shared';
import { safeErrorDetails } from '@haive/shared/logger';
import { defaultDockerRunner, type DockerRunner, type DockerVolumeMount } from './docker-runner.js';
import { SANDBOX_GID, SANDBOX_UID, SANDBOX_USER_HOME } from './sandbox-identity.js';

/** Image/helper and owned-file failures need worker repair, not repository edits. */
export class GeminiSettingsPreparationError extends Error {
  readonly code = 'GEMINI_PROJECT_SETTINGS_FAILED';
  readonly kind = 'system policy preparation failure';
  constructor(cause: unknown) {
    super(
      'Gemini project settings protection refused dispatch: system policy preparation failure. ' +
        'Ask an administrator to check worker Docker access, execution image settings and root ownership permissions, then Retry.',
      { cause: safeErrorDetails(cause) },
    );
    this.name = 'GeminiSettingsPreparationError';
  }
}

/** Runs without a repository or network. Read the actual execution image's system settings,
 * then drop privileges before merging Haive's hook into the existing user settings. Never
 * read project settings or copy their keys into either trusted settings layer. */
export const GEMINI_SETTINGS_READ_LIMIT = 1_048_576;
export function buildGeminiSettingsPrepareScript(maxBytes = GEMINI_SETTINGS_READ_LIMIT): string {
  return String.raw`
const fs = require('node:fs');
const path = require('node:path');
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
function read(file, required, trusted) {
  let stat;
  try { stat = fs.lstatSync(file); }
  catch (error) { if (!required && error.code === 'ENOENT') return {}; throw error; }
  if (!stat.isFile() || stat.size > ${maxBytes} || (trusted && (stat.uid !== 0 || (stat.mode & 0o022)))) throw Error('Invalid settings file');
  const value = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (!object(value)) throw Error('Invalid settings object');
  return value;
}
const managedHook = ${buildGeminiSettingsJson().trim()}.hooks.BeforeTool[0];
const hookCommand = managedHook.hooks[0].command;
const selected = process.env.GEMINI_CLI_SYSTEM_SETTINGS_PATH;
const system = read(selected || '/etc/gemini-cli/settings.json', Boolean(selected), true);
if (system.advanced !== undefined && !object(system.advanced)) throw Error('Invalid advanced settings');
system.advanced = { ...system.advanced, ignoreLocalEnv: true };
if (process.env.HAIVE_GEMINI_RTK === 'true') {
  process.setgid(${SANDBOX_GID}); process.setuid(${SANDBOX_UID});
  const file = path.join(process.env.HOME, '.gemini/settings.json');
  const user = read(file, false, false);
  if (user.hooks !== undefined && !object(user.hooks)) throw Error('Invalid user hooks');
  user.hooks ??= {};
  if (user.hooks.BeforeTool !== undefined && !Array.isArray(user.hooks.BeforeTool)) throw Error('Invalid BeforeTool hooks');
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
process.stdout.write(JSON.stringify(system));
`;
}
export const GEMINI_SETTINGS_PREPARE_SCRIPT = buildGeminiSettingsPrepareScript();

// Coordinate Haive's RTK and MCP settings merges in this worker.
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

export async function prepareGeminiSettings(
  image: string,
  selectedPath: string | undefined,
  authMounts: DockerVolumeMount[],
  rtk: boolean,
  runner: DockerRunner = defaultDockerRunner,
): Promise<string> {
  const mounts = rtk ? authMounts.filter((m) => m.target === `${SANDBOX_USER_HOME}/.gemini`) : [];
  if (rtk && mounts.length !== 1) throw new Error('Gemini user settings mount unavailable');
  const work = async () => {
    const result = await runner.run({
      image,
      cmd: ['node', '-e', GEMINI_SETTINGS_PREPARE_SCRIPT],
      user: 'root',
      entrypoint: '',
      pull: 'never',
      network: 'none',
      mounts,
      env: {
        HOME: SANDBOX_USER_HOME,
        HAIVE_GEMINI_RTK: String(rtk),
        ...(selectedPath === undefined ? {} : { GEMINI_CLI_SYSTEM_SETTINGS_PATH: selectedPath }),
      },
      timeoutMs: 15_000,
      maxOutputBytes: GEMINI_SETTINGS_READ_LIMIT + 4096,
    });
    if (result.exitCode !== 0) throw new Error('Gemini settings preparation failed');
    // Validate the helper contract before trusting it as an effective system policy.
    const settings = JSON.parse(result.stdout);
    if (settings?.advanced?.ignoreLocalEnv !== true)
      throw new Error('Gemini system policy missing');
    return `${JSON.stringify(settings, null, 2)}\n`;
  };
  return rtk ? withGeminiSettingsLock(mounts[0]!.source, work) : work();
}

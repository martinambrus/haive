import { isAbsolute } from 'node:path';
import {
  CHILD_ENV_KEYS,
  CHILD_REFUSED_EXIT_CODE,
  CHILD_REFUSED_KIND,
  isScopeRepoRoot,
  type ChildLaunchConfig,
} from './child-protocol.js';
import {
  HARNESS_ENV_ALLOWLIST,
  ResourceRefusal,
  assertBenchmarkInstall,
} from './resource-guards.js';

/**
 * Entry of a fresh observation child. Its static imports stay free of naming consumers, config,
 * database and Redis: those freeze names from HAIVE_INSTALL_ID when they load, so the preflight
 * below decides first and only then loads `observation-child-main`.
 */

const MAX_CONFIG_BYTES = 16 * 1024;

class LaunchConfigError extends Error {}

function readFirstLine(): Promise<string> {
  return new Promise((resolve, reject) => {
    let text = '';
    const stdin = process.stdin;
    stdin.setEncoding('utf8');
    const onData = (chunk: string): void => {
      text += chunk;
      const at = text.indexOf('\n');
      if (at >= 0 || Buffer.byteLength(text) > MAX_CONFIG_BYTES)
        done(at >= 0 ? text.slice(0, at) : undefined);
    };
    const onEnd = (): void => done(undefined);
    const done = (line: string | undefined): void => {
      stdin.off('data', onData);
      stdin.off('end', onEnd);
      stdin.off('error', onEnd);
      stdin.pause();
      if (line === undefined || Buffer.byteLength(line) > MAX_CONFIG_BYTES) {
        reject(new LaunchConfigError());
      } else resolve(line);
    };
    stdin.on('data', onData);
    stdin.on('end', onEnd);
    stdin.on('error', onEnd);
  });
}

const isString = (v: unknown): v is string => typeof v === 'string' && v !== '';
const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

function parseConfig(line: string): ChildLaunchConfig {
  let value: unknown;
  try {
    value = JSON.parse(line);
  } catch {
    throw new LaunchConfigError();
  }
  if (!isObject(value)) throw new LaunchConfigError();
  const { observation, liveInstallId, db, redis } = value;
  if (!isString(observation) || !isString(liveInstallId) || !isObject(db) || !isObject(redis)) {
    throw new LaunchConfigError();
  }
  const ports = redis.forbiddenPorts;
  if (
    !isString(db.database) ||
    !isString(db.role) ||
    !isString(db.nonce) ||
    !isString(db.startedAt) ||
    !isString(redis.nonce) ||
    !isString(redis.runId) ||
    !Array.isArray(ports) ||
    !ports.every((p) => Number.isInteger(p))
  ) {
    throw new LaunchConfigError();
  }
  return {
    observation,
    liveInstallId,
    db: { database: db.database, role: db.role, nonce: db.nonce, startedAt: db.startedAt },
    redis: { nonce: redis.nonce, runId: redis.runId, forbiddenPorts: ports as number[] },
  };
}

const env = process.env;

async function preflight(): Promise<ChildLaunchConfig> {
  // (a) the install id, before the live id is known.
  assertBenchmarkInstall(env.HAIVE_INSTALL_ID, '');

  // (b) no preload, (c) no key outside the allowed set, (d) a private absolute HOME.
  const { execArgv } = process;
  const loaderOk =
    execArgv.length === 0 ||
    (execArgv.length === 2 && execArgv[0] === '--import' && execArgv[1] === 'tsx');
  if (env.NODE_OPTIONS !== undefined || !loaderOk) {
    throw new ResourceRefusal('env_poison', 'a node preload is present');
  }
  const allowed: readonly string[] = [...CHILD_ENV_KEYS, ...HARNESS_ENV_ALLOWLIST];
  if (Object.keys(env).some((key) => !allowed.includes(key))) {
    throw new ResourceRefusal('env_poison', 'a key outside the allowed set');
  }
  if (env.HOME === undefined || !isAbsolute(env.HOME)) {
    throw new ResourceRefusal('env_poison', 'HOME is not absolute');
  }
  if (env.REPO_STORAGE_ROOT !== undefined && !isScopeRepoRoot(env.HOME, env.REPO_STORAGE_ROOT)) {
    throw new ResourceRefusal('env_poison', 'REPO_STORAGE_ROOT is not the scope repos directory');
  }

  // (e) the launch config, then the install id against the live one it names.
  const config = parseConfig(await readFirstLine());
  assertBenchmarkInstall(env.HAIVE_INSTALL_ID, config.liveInstallId);
  return config;
}

let config: ChildLaunchConfig | undefined;
let refusal: string | undefined;
try {
  config = await preflight();
} catch (e) {
  if (e instanceof ResourceRefusal) refusal = e.code;
  else if (e instanceof LaunchConfigError) refusal = 'launch_config';
  else throw e;
}

if (config === undefined) {
  process.stdout.write(`${JSON.stringify({ kind: CHILD_REFUSED_KIND, code: refusal })}\n`, () =>
    process.exit(CHILD_REFUSED_EXIT_CODE),
  );
} else {
  const { runObservationChild } = await import('./observation-child-main.js');
  const code = await runObservationChild(config, env);
  process.stdout.write('', () => process.exit(code));
}

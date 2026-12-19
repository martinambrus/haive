import type { RetrievalServiceConfig } from './retrieval-service.js';
import type { LexicalCorpus } from './payloads.js';

export const RETRIEVAL_ALIAS = 'bench-rag';
export const RETRIEVAL_STORE_ALIAS = 'bench-rag-db';
export const RETRIEVAL_PORT = 8080;
export const RETRIEVAL_URL = `http://${RETRIEVAL_ALIAS}:${RETRIEVAL_PORT}`;
export const RETRIEVAL_ENTRY_PATH = '/app/retrieval.mjs';
export const RETRIEVAL_IMAGE_USER = '65534:65534';

export const RETRIEVAL_ENV = {
  storeUrl: 'HAIVE_RETRIEVAL_STORE_URL',
  storePassword: 'HAIVE_RETRIEVAL_STORE_PASSWORD',
  signingKey: 'HAIVE_RETRIEVAL_SIGNING_KEY',
  taskId: 'HAIVE_RETRIEVAL_TASK_ID',
  repositoryId: 'HAIVE_RETRIEVAL_REPOSITORY_ID',
  settings: 'HAIVE_RETRIEVAL_SETTINGS',
  port: 'HAIVE_RETRIEVAL_PORT',
} as const;

export const RETRIEVAL_SECRET_ENV = [
  RETRIEVAL_ENV.storePassword,
  RETRIEVAL_ENV.signingKey,
] as const;

const MIN_SIGNING_KEY_CHARS = 32;
const MAX_PORT = 65535;

export type RetrievalConfigCode = 'config_missing' | 'config_invalid';

export class RetrievalConfigError extends Error {
  constructor(readonly code: RetrievalConfigCode) {
    super(code);
    this.name = 'RetrievalConfigError';
  }
}

const invalid = () => new RetrievalConfigError('config_invalid');

function postgresUrl(text: string): URL {
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    throw invalid();
  }
  if (url.protocol !== 'postgres:' && url.protocol !== 'postgresql:') throw invalid();
  return url;
}

export interface RetrievalEnvInput {
  storeUrl: string;
  storePassword: string;
  signingKey: string;
  taskId: string;
  repositoryId: string;
  settings: LexicalCorpus['settings'];
}

export function retrievalEnv(input: RetrievalEnvInput): Record<string, string> {
  if (postgresUrl(input.storeUrl).password !== '') throw invalid();
  return {
    [RETRIEVAL_ENV.storeUrl]: input.storeUrl,
    [RETRIEVAL_ENV.storePassword]: input.storePassword,
    [RETRIEVAL_ENV.signingKey]: input.signingKey,
    [RETRIEVAL_ENV.taskId]: input.taskId,
    [RETRIEVAL_ENV.repositoryId]: input.repositoryId,
    [RETRIEVAL_ENV.settings]: JSON.stringify(input.settings),
  };
}

function required(env: Record<string, string | undefined>, name: string): string {
  const value = env[name];
  if (value === undefined || value === '') throw new RetrievalConfigError('config_missing');
  return value;
}

function readPort(raw: string | undefined): number {
  if (raw === undefined) return RETRIEVAL_PORT;
  if (!/^\d+$/.test(raw)) throw invalid();
  const port = Number(raw);
  if (port > MAX_PORT) throw invalid();
  return port;
}

function readSettings(raw: string): LexicalCorpus['settings'] {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    throw invalid();
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw invalid();
  if ((value as { lexicalOnly?: unknown }).lexicalOnly !== true) throw invalid();
  return value as LexicalCorpus['settings'];
}

export function readRetrievalConfig(env: Record<string, string | undefined>): {
  cfg: RetrievalServiceConfig;
  port: number;
} {
  const storeUrl = required(env, RETRIEVAL_ENV.storeUrl);
  const storePassword = required(env, RETRIEVAL_ENV.storePassword);
  const signingKey = required(env, RETRIEVAL_ENV.signingKey);
  const taskId = required(env, RETRIEVAL_ENV.taskId);
  const repositoryId = required(env, RETRIEVAL_ENV.repositoryId);
  const rawSettings = required(env, RETRIEVAL_ENV.settings);
  if (signingKey.length < MIN_SIGNING_KEY_CHARS) throw invalid();
  const url = postgresUrl(storeUrl);
  url.password = storePassword;
  const settings = readSettings(rawSettings);
  const port = readPort(env[RETRIEVAL_ENV.port]);
  return {
    cfg: { storeUrl: url.toString(), settings, repositoryId, signingKey, taskId },
    port,
  };
}

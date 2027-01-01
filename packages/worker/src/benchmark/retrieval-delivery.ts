import type { CliCommandSpec, CliProviderName } from '../cli-adapters/types.js';
import { buildDefaultMcpServers, buildMcpConfigForCli } from '../sandbox/mcp-config.js';
import { RAG_MCP_SERVER_JS, RAG_MCP_SERVER_PATH } from '../sandbox/rag-mcp-server.js';
import { SANDBOX_USER_HOME } from '../sandbox/sandbox-identity.js';

export type RetrievalDeliveryCode =
  'delivery_rag_disabled' | 'delivery_invalid' | 'delivery_unsupported' | 'delivery_conflict';

/** The message is the code only: a url or token never reaches a log through it. */
export class RetrievalDeliveryRefusal extends Error {
  constructor(readonly code: RetrievalDeliveryCode) {
    super(code);
    this.name = 'RetrievalDeliveryRefusal';
  }
}

const MAX_TOKEN_CHARS = 4096;
/** Production agy discovers its bound config without an argv flag. Keep this explicit. */
const FILE_DISCOVERY_CLIS = new Set<CliProviderName>(['antigravity']);
const OWNED_FLAGS = new Set(['mcp-config', 'strict-mcp-config']);
/** A placeholder the dry delivery check signs nothing with; it only has to be a valid, non-empty token. */
export const DRY_DELIVERY_TOKEN = 'dry-delivery-check';

const refuse = (code: RetrievalDeliveryCode): never => {
  throw new RetrievalDeliveryRefusal(code);
};

function plainHttpUrl(value: string): boolean {
  if (value.includes('?') || value.includes('#')) return false;
  try {
    const url = new URL(value);
    return (
      url.protocol === 'http:' && url.hostname !== '' && url.username === '' && url.password === ''
    );
  } catch {
    return false;
  }
}

const isRetrievalOwnedFlag = (arg: string): boolean =>
  OWNED_FLAGS.has(arg.replace(/^-+/, '').split('=')[0]!.toLowerCase().replaceAll('_', '-'));

/** A copy of the frozen spec that carries the retrieval url and token; the frozen spec, and so its delivery hash, is never written. */
export function withRetrievalDelivery(
  frozen: Readonly<CliCommandSpec>,
  delivery: { url: string; token: string },
  opts: { cli: CliProviderName; ragEnabled: boolean; lspAvailable?: boolean },
): CliCommandSpec {
  if (!opts.ragEnabled) refuse('delivery_rag_disabled');
  if (
    !plainHttpUrl(delivery.url) ||
    delivery.token === '' ||
    delivery.token.length > MAX_TOKEN_CHARS
  )
    refuse('delivery_invalid');

  const servers = buildDefaultMcpServers({
    repoPath: '',
    includeFilesystem: false,
    includeGit: false,
    includeRagSearch: true,
    ragServerPath: RAG_MCP_SERVER_PATH,
    ragApiUrl: delivery.url,
    ragToken: delivery.token,
    ragLspAvailable: opts.lspAvailable === true,
  });
  const config = buildMcpConfigForCli(opts.cli, servers, SANDBOX_USER_HOME);
  if (
    !config ||
    config.delivery !== 'bind' ||
    (!config.cliArgs?.length && !FILE_DISCOVERY_CLIS.has(opts.cli)) ||
    servers.length !== 1 ||
    servers[0]!.name !== 'haive-rag'
  )
    return refuse('delivery_unsupported');

  const files = frozen.configFiles ?? [];
  if (
    frozen.args.some(isRetrievalOwnedFlag) ||
    files.some((f) => f.containerPath === config.path || f.containerPath === RAG_MCP_SERVER_PATH)
  )
    refuse('delivery_conflict');

  return {
    ...frozen,
    args: [...frozen.args, ...(config.cliArgs ?? [])],
    configFiles: [
      ...files,
      { containerPath: config.path, content: config.content },
      { containerPath: RAG_MCP_SERVER_PATH, content: RAG_MCP_SERVER_JS },
    ],
  };
}

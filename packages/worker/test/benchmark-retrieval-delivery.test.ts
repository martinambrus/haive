import { randomBytes } from 'node:crypto';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ClaudeCodeAdapter } from '../src/cli-adapters/claude-code.js';
import type { TransportPolicy } from '../src/cli-adapters/transport-policy.js';
import type { CliCommandSpec, CliProviderRecord } from '../src/cli-adapters/types.js';
import {
  CHILD_ENV_KEYS,
  CHILD_RUN_KIND,
  encodeRunFrame,
  parseRunFrameLine,
  type RunFrame,
} from '../src/benchmark/child-protocol.js';
import { buildChildEnv } from '../src/benchmark/isolated-runtime.js';
import { deliveryHash } from '../src/benchmark/prepare-unit.js';
import {
  RetrievalDeliveryRefusal,
  withRetrievalDelivery,
} from '../src/benchmark/retrieval-delivery.js';
import { verifyDeliveredPolicy } from '../src/queues/cli-exec/transport-policy-verify.js';
import { RAG_MCP_SERVER_JS, RAG_MCP_SERVER_PATH } from '../src/sandbox/rag-mcp-server.js';
import { SANDBOX_USER_HOME } from '../src/sandbox/sandbox-identity.js';
import type { DispatchPlan } from '../src/orchestrator/dispatcher.js';

const calls = vi.hoisted(() => ({ servers: 0, config: 0 }));
vi.mock('../src/sandbox/mcp-config.js', async (original) => {
  const real = await original<typeof import('../src/sandbox/mcp-config.js')>();
  return {
    ...real,
    buildDefaultMcpServers: (...a: Parameters<typeof real.buildDefaultMcpServers>) => {
      calls.servers++;
      return real.buildDefaultMcpServers(...a);
    },
    buildMcpConfigForCli: (...a: Parameters<typeof real.buildMcpConfigForCli>) => {
      calls.config++;
      return real.buildMcpConfigForCli(...a);
    },
  };
});

const MCP_PATH = '/haive/mcp.json';
const URL_OK = 'http://haive-retrieval.bench-alias:3001';
const TOKEN = randomBytes(24).toString('hex');
const OPTS = { cli: 'claude-code', ragEnabled: true } as const;
const deliver = (frozen: CliCommandSpec, over: Partial<{ url: string; token: string }> = {}) =>
  withRetrievalDelivery(frozen, { url: URL_OK, token: TOKEN, ...over }, OPTS);

function deepFreeze<T>(value: T): T {
  if (value && typeof value === 'object') {
    for (const v of Object.values(value)) deepFreeze(v);
    Object.freeze(value);
  }
  return value;
}
const frozenSpec = (): CliCommandSpec =>
  deepFreeze({
    command: 'claude',
    args: ['-p', '--model', 'm', '--output-format', 'stream-json'],
    env: { LANG: 'C' },
    cwd: '/work/a',
    configFiles: [{ containerPath: '/haive/other.txt', content: 'x' }],
  }) as CliCommandSpec;
const plan = (spec: CliCommandSpec) =>
  ({ invocation: { kind: 'cli', spec } }) as unknown as DispatchPlan;

function code(fn: () => unknown): string {
  try {
    fn();
  } catch (e) {
    expect(e).toBeInstanceOf(RetrievalDeliveryRefusal);
    expect((e as Error).message).toBe((e as RetrievalDeliveryRefusal).code);
    expect((e as Error).message).not.toContain(TOKEN);
    return (e as RetrievalDeliveryRefusal).code;
  }
  throw new Error('expected a refusal');
}

beforeEach(() => {
  calls.servers = 0;
  calls.config = 0;
});

describe('delivery hash', () => {
  it('the frozen hash is unchanged by the call and differs from the filled one', () => {
    const frozen = frozenSpec();
    const before = deliveryHash(plan(frozen));
    const filled = deliver(frozen);
    expect(deliveryHash(plan(frozen))).toBe(before);
    expect(deliveryHash(plan(filled))).not.toBe(before);
  });

  it('negative control: an in-place variant changes the hash, and throws on a frozen input', () => {
    const inPlace = (spec: CliCommandSpec) => {
      spec.args.push('--mcp-config', MCP_PATH);
      return spec;
    };
    const loose = structuredClone(frozenSpec());
    const before = deliveryHash(plan(loose));
    inPlace(loose);
    expect(deliveryHash(plan(loose))).not.toBe(before);
    expect(() => inPlace(frozenSpec())).toThrow(TypeError);
  });
});

describe('purity', () => {
  it('shares no mutable array and stripping the additions restores the frozen spec', () => {
    const frozen = frozenSpec();
    const filled = deliver(frozen);
    expect(filled.args).not.toBe(frozen.args);
    expect(filled.configFiles).not.toBe(frozen.configFiles);
    const { cwd, command, env } = frozen;
    expect(filled.cwd).toBe(cwd);
    expect(filled.command).toBe(command);
    expect(filled.env).toBe(env);
    const stripped = {
      ...filled,
      args: filled.args.slice(0, frozen.args.length),
      configFiles: filled.configFiles!.slice(0, frozen.configFiles!.length),
    };
    expect(stripped).toEqual(frozen);
    expect(filled.args.slice(frozen.args.length)).toEqual([
      '--mcp-config',
      MCP_PATH,
      '--strict-mcp-config',
    ]);
    expect(
      filled.configFiles!.slice(frozen.configFiles!.length).map((f) => f.containerPath),
    ).toEqual([MCP_PATH, RAG_MCP_SERVER_PATH]);
    expect(filled.configFiles!.at(-1)!.content).toBe(RAG_MCP_SERVER_JS);
  });

  it('a spec without configFiles gets exactly the two added files', () => {
    const { configFiles: _drop, ...bare } = frozenSpec();
    expect(deliver(bare as CliCommandSpec).configFiles).toHaveLength(2);
  });
});

describe('leak', () => {
  it('the token and url occur only inside the mcp.json content', () => {
    const frozen = frozenSpec();
    const filled = deliver(frozen);
    const mcp = filled.configFiles!.find((f) => f.containerPath === MCP_PATH)!;
    expect(mcp.content.split(TOKEN)).toHaveLength(2);
    expect(mcp.content.split(URL_OK)).toHaveLength(2);
    expect(JSON.stringify(filled).split(TOKEN)).toHaveLength(2);
    expect(JSON.stringify(filled).split(URL_OK)).toHaveLength(2);
    expect(JSON.stringify(filled.env)).not.toMatch(/bench-alias/);
    expect(JSON.stringify(filled.env) + JSON.stringify(filled.args)).not.toContain(TOKEN);
    const rest = JSON.stringify({ ...filled, configFiles: undefined });
    expect(rest).not.toContain(TOKEN);
    expect(rest).not.toContain(URL_OK);
    expect(JSON.stringify(frozen)).not.toContain(TOKEN);
  });
});

describe('run frame', () => {
  const frameOf = (spec: CliCommandSpec): RunFrame => ({
    kind: CHILD_RUN_KIND,
    spec: spec as unknown as Record<string, unknown>,
    image: `sha256:${'a'.repeat(64)}`,
    names: { cli: 'bench-cli', helpers: [] },
    leaseEnv: {},
    leaseSeal: [],
    leaseSealRead: null,
    limits: { timeoutMs: 1000, maxRawBytes: 1000 },
    resources: {
      labels: {},
      wrappers: { volume: 'v', workerPath: '/w', sandboxPath: '/s' },
      npmCacheVolume: 'n',
      networks: {},
      caps: { memoryMb: 1, cpus: 1, pidsLimit: 1 },
      tmpfsBytes: 1,
      owned: { volumes: [], networks: [], bindRoots: [] },
    },
  });

  it('the token travels on the stdin line only, inside configFiles content', () => {
    const line = encodeRunFrame(frameOf(deliver(frozenSpec())));
    const parsed = parseRunFrameLine(line);
    expect(parsed.ok).toBe(true);
    const spec = (parsed as { frame: RunFrame }).frame.spec as unknown as CliCommandSpec;
    expect(spec.args.slice(-3)).toEqual(['--mcp-config', MCP_PATH, '--strict-mcp-config']);
    const holders = spec.configFiles!.filter((f) => f.content.includes(TOKEN));
    expect(holders.map((f) => f.containerPath)).toEqual([MCP_PATH]);
    expect(line.split(TOKEN)).toHaveLength(2);

    const launches: Array<{ argv: string[]; env: Record<string, string> }> = [];
    const launch = (argv: string[], env: Record<string, string>) => launches.push({ argv, env });
    launch(
      ['node', 'observation-child-main.js'],
      buildChildEnv({
        installId: 'bench_t4',
        liveInstallId: 'live_t4',
        home: '/tmp/bench-home',
        databaseUrl: 'postgres://u@h/db',
        redisUrl: 'redis://h:6379',
      }),
    );
    const seen = JSON.stringify(launches);
    expect(seen).not.toContain(TOKEN);
    expect(seen).not.toContain(URL_OK);
    expect(
      Object.keys(launches[0]!.env).every((k) => (CHILD_ENV_KEYS as readonly string[]).includes(k)),
    ).toBe(true);
  });
});

describe('transport policy', () => {
  it.each([
    ['mcp none', { mcp: 'none', toolsOff: false }],
    ['tools off', { mcp: 'inherit', toolsOff: true }],
  ] as const)('refuses a real claude spec with %s', (_label, override) => {
    const policy: TransportPolicy = {
      model: null,
      effort: null,
      nativeWebDenied: false,
      ...override,
    };
    const built = new ClaudeCodeAdapter().buildCliInvocation(
      { label: 't', model: null } as unknown as CliProviderRecord,
      'p',
      { transportPolicy: policy },
    );
    expect(built.args).toContain('--strict-mcp-config');
    expect(code(() => deliver(built))).toBe('delivery_conflict');
  });

  it('a claude spec built under mcp inherit still verifies once the delivery is added', () => {
    const policy: TransportPolicy = {
      model: null,
      effort: null,
      nativeWebDenied: false,
      toolsOff: false,
      mcp: 'inherit',
    };
    const built = new ClaudeCodeAdapter().buildCliInvocation(
      { label: 't', model: null } as unknown as CliProviderRecord,
      'p',
      { transportPolicy: policy },
    );
    const filled = deliver(built);
    expect(
      verifyDeliveredPolicy(built.transportPolicy!, {
        command: filled.command,
        args: filled.args,
        env: filled.env,
        files: filled.configFiles,
      }).enforcement,
    ).toBe('verified');
  });

  it('under mcp none the caller passes ragEnabled false and is refused', () => {
    expect(
      code(() =>
        withRetrievalDelivery(
          frozenSpec(),
          { url: URL_OK, token: TOKEN },
          { ...OPTS, ragEnabled: false },
        ),
      ),
    ).toBe('delivery_rag_disabled');
  });
});

describe('refusals', () => {
  it.each([
    ['userinfo', 'http://u:p@host:3001'],
    ['https', 'https://host:3001'],
    ['query', 'http://host:3001/?a=1'],
    ['fragment', 'http://host:3001/#f'],
    ['empty query mark', 'http://host:3001/?'],
    ['no host', 'http://'],
    ['not a url', 'host:3001'],
    ['empty', ''],
  ])('url %s is delivery_invalid', (_n, url) => {
    expect(code(() => deliver(frozenSpec(), { url }))).toBe('delivery_invalid');
    expect(calls.servers + calls.config).toBe(0);
  });

  it.each([
    ['empty', ''],
    ['too long', 'a'.repeat(4097)],
  ])('token %s is delivery_invalid', (_n, token) => {
    expect(code(() => deliver(frozenSpec(), { token }))).toBe('delivery_invalid');
  });

  it('a token of 4096 chars is accepted', () => {
    expect(() => deliver(frozenSpec(), { token: 'a'.repeat(4096) })).not.toThrow();
  });

  it('rag disabled builds nothing', () => {
    expect(
      code(() =>
        withRetrievalDelivery(
          frozenSpec(),
          { url: URL_OK, token: TOKEN },
          { ...OPTS, ragEnabled: false },
        ),
      ),
    ).toBe('delivery_rag_disabled');
    expect(calls.servers + calls.config).toBe(0);
  });

  it.each(['gemini', 'codex', 'amp'] as const)('%s is delivery_unsupported', (cli) => {
    expect(
      code(() =>
        withRetrievalDelivery(
          frozenSpec(),
          { url: URL_OK, token: TOKEN },
          { cli, ragEnabled: true },
        ),
      ),
    ).toBe('delivery_unsupported');
    expect(calls.servers).toBeLessThanOrEqual(1);
    expect(calls.config).toBeLessThanOrEqual(1);
  });

  it.each([
    ['--mcp-config'],
    ['--mcp-config=/x.json'],
    ['--strict-mcp-config'],
    ['--strict-mcp-config=true'],
    ['--MCP-CONFIG=/x.json'],
    ['-mcp-config'],
    ['--mcp_config=/x.json'],
  ])('frozen arg %s is delivery_conflict', (arg) => {
    const spec = deepFreeze({ ...frozenSpec(), args: ['-p', arg] }) as CliCommandSpec;
    expect(code(() => deliver(spec))).toBe('delivery_conflict');
    expect(calls.servers).toBeLessThanOrEqual(1);
    expect(calls.config).toBeLessThanOrEqual(1);
  });

  it.each([MCP_PATH, RAG_MCP_SERVER_PATH])('frozen config file at %s is delivery_conflict', (p) => {
    const spec = deepFreeze({
      ...frozenSpec(),
      configFiles: [{ containerPath: p, content: 'x' }],
    }) as CliCommandSpec;
    expect(code(() => deliver(spec))).toBe('delivery_conflict');
  });

  it('a refusal leaves the frozen input untouched', () => {
    const frozen = frozenSpec();
    const copy = structuredClone(frozen);
    code(() => deliver(frozen, { url: 'https://x' }));
    expect(frozen).toEqual(copy);
  });

  it('a successful call builds each thing once', () => {
    deliver(frozenSpec());
    expect(calls).toEqual({ servers: 1, config: 1 });
  });
});

describe('production bind delivery', () => {
  const agyPath = `${SANDBOX_USER_HOME}/.gemini/config/mcp_config.json`;
  const expectedContent = () =>
    JSON.stringify(
      {
        mcpServers: {
          'haive-rag': {
            command: 'node',
            args: [RAG_MCP_SERVER_PATH],
            env: { RAG_API_URL: URL_OK, RAG_TASK_TOKEN: TOKEN, HAIVE_LSP_AVAILABLE: '0' },
          },
        },
      },
      null,
      2,
    );

  it('keeps Claude delivery byte-identical', () => {
    const frozen = frozenSpec();
    const expected = {
      ...frozen,
      args: [...frozen.args, '--mcp-config', MCP_PATH, '--strict-mcp-config'],
      configFiles: [
        ...frozen.configFiles!,
        { containerPath: MCP_PATH, content: expectedContent() },
        { containerPath: RAG_MCP_SERVER_PATH, content: RAG_MCP_SERVER_JS },
      ],
    };
    // Compare booleans so a failed assertion cannot print the generated token.
    expect(JSON.stringify(deliver(frozen)) === JSON.stringify(expected)).toBe(true);
  });

  it('delivers Antigravity files at the production path without args or frozen mutations', () => {
    const frozen = deepFreeze({ ...frozenSpec(), command: 'agy', args: ['--print', 'prompt'] });
    const before = JSON.stringify(frozen);
    const filled = withRetrievalDelivery(
      frozen,
      { url: URL_OK, token: TOKEN },
      {
        cli: 'antigravity',
        ragEnabled: true,
      },
    );
    expect(filled.args).toEqual(frozen.args);
    expect(filled.args).not.toBe(frozen.args);
    expect(filled.configFiles).not.toBe(frozen.configFiles);
    expect(JSON.stringify(frozen) === before).toBe(true);
    const added = filled.configFiles!.slice(frozen.configFiles!.length);
    expect(added.map((f) => f.containerPath)).toEqual([agyPath, RAG_MCP_SERVER_PATH]);
    expect(added[0]!.content === expectedContent()).toBe(true);
    expect(added[1]!.content === RAG_MCP_SERVER_JS).toBe(true);
    const withoutConfig = {
      ...filled,
      configFiles: filled.configFiles!.filter((f) => f.containerPath !== agyPath),
    };
    for (const value of [TOKEN, URL_OK]) {
      expect(added[0]!.content.split(value).length).toBe(2);
      expect(JSON.stringify(withoutConfig).includes(value)).toBe(false);
      expect(before.includes(value)).toBe(false);
    }
  });

  it.each([agyPath, RAG_MCP_SERVER_PATH])(
    'refuses Antigravity file conflict at %s',
    (containerPath) => {
      const frozen = deepFreeze({
        ...frozenSpec(),
        configFiles: [{ containerPath, content: 'existing' }],
      });
      const before = JSON.stringify(frozen);
      expect(
        code(() =>
          withRetrievalDelivery(
            frozen,
            { url: URL_OK, token: TOKEN },
            {
              cli: 'antigravity',
              ragEnabled: true,
            },
          ),
        ),
      ).toBe('delivery_conflict');
      expect(JSON.stringify(frozen) === before).toBe(true);
    },
  );
});

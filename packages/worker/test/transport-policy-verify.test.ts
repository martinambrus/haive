import { describe, expect, it } from 'vitest';
import {
  isVerifiedEvidence,
  resolveTransportPolicy,
  TRANSPORT_MECHANISMS,
  TransportPolicyRefusal,
  type PolicyCapability,
  type PolicyTransport,
  type TransportPolicy,
  type TransportPolicyStamp,
} from '../src/cli-adapters/transport-policy.js';
import {
  observeDeliveredPolicy,
  parseArgGroups,
  verifyDeliveredPolicy,
  type DeliveredSpec,
} from '../src/queues/cli-exec/transport-policy-verify.js';

const SCALE = { values: ['low', 'medium', 'high'], max: 'high' } as const;
const SETTINGS = '/haive/claude-policy/settings.json';
const MCP = '/haive/mcp.json';
const GEMINI_SETTINGS = '/haive/gemini-policy/settings.json';
const EMPTY_MCP = { containerPath: MCP, content: '{"mcpServers":{}}' };
const OWN_SETTINGS = { containerPath: SETTINGS, content: '{"permissions":{}}' };

const POLICY: TransportPolicy = {
  model: 'm-1',
  effort: 'high',
  nativeWebDenied: true,
  toolsOff: true,
  mcp: 'none',
};

function stampFor(
  transport: PolicyTransport,
  policy: TransportPolicy,
  command: string,
  extra: { stepDenials?: string[]; ownEnv?: Record<string, string> } = {},
): TransportPolicyStamp {
  return resolveTransportPolicy(transport, policy, { effortScale: SCALE, command, ...extra }).stamp;
}

function refusal(fn: () => unknown): TransportPolicyRefusal {
  try {
    fn();
  } catch (err) {
    expect(err).toBeInstanceOf(TransportPolicyRefusal);
    return err as TransportPolicyRefusal;
  }
  throw new Error('expected a TransportPolicyRefusal');
}

// --- hand-built claude deliveries
const claudeArgs = (
  o: { model?: string; stream?: boolean; web?: boolean; tools?: boolean } = {},
) => [
  '--dangerously-skip-permissions',
  ...(o.stream
    ? ['-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose']
    : ['-p', 'the prompt', '--output-format', 'stream-json', '--verbose']),
  '--disallowedTools',
  'Agent',
  ...(o.web === false ? [] : ['WebSearch', 'WebFetch']),
  ...(o.tools === false ? [] : ['--tools', '']),
  '--model',
  o.model ?? 'm-1',
  '--strict-mcp-config',
  '--mcp-config',
  MCP,
  '--strict-mcp-config',
  '--setting-sources',
  'user,project',
  '--settings',
  SETTINGS,
];
const claudeSpec = (over: Partial<DeliveredSpec> = {}): DeliveredSpec => ({
  command: 'claude',
  args: claudeArgs(),
  env: { CLAUDE_CODE_EFFORT_LEVEL: 'high' },
  files: [EMPTY_MCP, OWN_SETTINGS],
  ...over,
});
const claudeStamp = () => stampFor('claude-code', POLICY, 'claude', { stepDenials: ['Agent'] });
const withEnv = (env: Record<string, string>) =>
  claudeSpec({ env: { CLAUDE_CODE_EFFORT_LEVEL: 'high', ...env } });
const withArgs = (extra: string[]) => claudeSpec({ args: [...claudeArgs(), ...extra] });

// --- hand-built codex deliveries
const CODEX_CFG = [
  '-c',
  'features.multi_agent_v2=false',
  '-c',
  'skills.bundled.enabled=false',
  '-c',
  'project_doc_max_bytes=131072',
];
const codexExecArgs = (extra: string[] = []) => [
  'exec',
  '--json',
  '--dangerously-bypass-approvals-and-sandbox',
  ...CODEX_CFG,
  '-c',
  'model_reasoning_effort="high"',
  '-c',
  'web_search="disabled"',
  '--model',
  'm-1',
  '--skip-git-repo-check',
  ...extra,
];
const CODEX_POLICY: TransportPolicy = { ...POLICY, toolsOff: false, mcp: 'inherit' };
const codexExecStamp = () => stampFor('codex-exec', CODEX_POLICY, 'codex');
const codexExec = (extra: string[] = [], env: Record<string, string> = {}): DeliveredSpec => ({
  command: 'codex',
  args: codexExecArgs(extra),
  env,
});

describe('control 1: delivery verified per transport', () => {
  it('claude-code one-shot', () => {
    const rec = verifyDeliveredPolicy(claudeStamp(), claudeSpec());
    expect(rec).toEqual({
      version: 1,
      transport: 'claude-code',
      model: 'm-1',
      effort: 'high',
      nativeWebDenials: ['WebFetch', 'WebSearch'],
      toolsOff: true,
      mcpInventory: [],
      enforcement: 'verified',
    });
  });

  it('claude-code stream-json input form', () => {
    const rec = verifyDeliveredPolicy(
      claudeStamp(),
      claudeSpec({ args: claudeArgs({ stream: true }) }),
    );
    expect(rec.enforcement).toBe('verified');
    expect(rec.mcpInventory).toEqual([]);
  });

  it('claude-code with a null model and effort does not demand them', () => {
    const stamp = stampFor('claude-code', { ...POLICY, model: null, effort: null }, 'claude', {
      stepDenials: ['Agent'],
    });
    const rec = verifyDeliveredPolicy(
      stamp,
      claudeSpec({ env: {}, args: claudeArgs({ model: 'whatever' }) }),
    );
    expect(rec.enforcement).toBe('verified');
    expect(rec.effort).toBeNull();
  });

  it('claude mcpInventory is null when MCP is not strict', () => {
    const stamp = stampFor(
      'claude-code',
      { ...POLICY, toolsOff: false, mcp: 'inherit' },
      'claude',
      {
        stepDenials: ['Agent'],
      },
    );
    const args = claudeArgs({ tools: false }).filter((a) => a !== '--strict-mcp-config');
    const rec = verifyDeliveredPolicy(stamp, claudeSpec({ args }));
    expect(rec.mcpInventory).toBeNull();
  });

  it('ollama-claude with ownEnv', () => {
    const stamp = stampFor('ollama-claude', POLICY, 'claude', {
      stepDenials: ['Agent'],
      ownEnv: { ANTHROPIC_BASE_URL: 'http://ollama:11434' },
    });
    const rec = verifyDeliveredPolicy(
      stamp,
      withEnv({ ANTHROPIC_BASE_URL: 'http://ollama:11434', ANTHROPIC_MODEL: 'm-1' }),
    );
    expect(rec).toMatchObject({
      transport: 'ollama-claude',
      model: 'm-1',
      enforcement: 'verified',
    });
  });

  it('codex-exec', () => {
    const rec = verifyDeliveredPolicy(codexExecStamp(), codexExec());
    expect(rec).toEqual({
      version: 1,
      transport: 'codex-exec',
      model: 'm-1',
      effort: 'high',
      nativeWebDenials: ['web_search'],
      toolsOff: false,
      mcpInventory: null,
      enforcement: 'verified',
    });
  });

  it('codex-exec with a stdin-prompt marker after the last -c', () => {
    const args = [
      'exec',
      '--json',
      '--dangerously-bypass-approvals-and-sandbox',
      ...CODEX_CFG,
      '--model',
      'm-1',
      '--skip-git-repo-check',
      '-c',
      'model_reasoning_effort="high"',
      '-c',
      'web_search="disabled"',
      '-',
    ];
    const rec = verifyDeliveredPolicy(codexExecStamp(), { command: 'codex', args, env: {} });
    expect(rec.enforcement).toBe('verified');
  });

  it('codex-app-server', () => {
    const stamp = stampFor('codex-app-server', CODEX_POLICY, 'codex');
    const rec = verifyDeliveredPolicy(stamp, {
      command: 'codex',
      args: ['app-server', ...CODEX_CFG, '-c', 'web_search="disabled"'],
      env: {},
      appServer: { model: 'm-1', effort: 'high' },
    });
    expect(rec).toMatchObject({
      transport: 'codex-app-server',
      model: 'm-1',
      effort: 'high',
      nativeWebDenials: ['web_search'],
      enforcement: 'verified',
    });
  });

  it('gemini', () => {
    const stamp = stampFor(
      'gemini',
      { ...POLICY, effort: null, nativeWebDenied: false, toolsOff: false, mcp: 'inherit' },
      'gemini',
    );
    const rec = verifyDeliveredPolicy(stamp, {
      command: 'gemini',
      args: ['--yolo', '--model', 'm-1', '-p', 'prompt'],
      env: {},
    });
    expect(rec).toMatchObject({
      transport: 'gemini',
      model: 'm-1',
      effort: null,
      enforcement: 'verified',
    });
  });

  it('antigravity', () => {
    const stamp = stampFor('antigravity', { ...NO_PIN, model: 'm-1' }, 'agy');
    const rec = verifyDeliveredPolicy(stamp, {
      command: 'agy',
      args: ['--dangerously-skip-permissions', '--model', 'm-1', '-p', 'prompt'],
      env: {},
    });
    expect(rec).toMatchObject({ transport: 'antigravity', model: 'm-1', enforcement: 'verified' });
  });
});

const NO_PIN: TransportPolicy = {
  model: null,
  effort: null,
  nativeWebDenied: false,
  toolsOff: false,
  mcp: 'inherit',
};

describe('control 2: claude override channels', () => {
  const cases: Array<[string, () => DeliveredSpec, string]> = [
    ['--model twice', () => withArgs(['--model', 'm-1']), 'raw-override'],
    ['--model other', () => claudeSpec({ args: claudeArgs({ model: 'other' }) }), 'raw-override'],
    ['--fallback-model', () => withArgs(['--fallback-model', 'x']), 'raw-override'],
    ['--allowedTools', () => withArgs(['--allowedTools', 'Bash']), 'raw-override'],
    ['--agent', () => withArgs(['--agent', 'x']), 'raw-override'],
    ['--effort', () => withArgs(['--effort', 'low']), 'raw-override'],
    ['--permission-mode', () => withArgs(['--permission-mode', 'plan']), 'raw-override'],
    ['--tools Bash', () => withArgs(['--tools', 'Bash']), 'raw-override'],
    [
      'missing --strict-mcp-config',
      () => claudeSpec({ args: claudeArgs().filter((a) => a !== '--strict-mcp-config') }),
      'not-delivered',
    ],
    [
      'non-empty --mcp-config file',
      () =>
        claudeSpec({
          files: [{ containerPath: MCP, content: '{"mcpServers":{"x":{}}}' }, OWN_SETTINGS],
        }),
      'mcp-not-empty',
    ],
    ['unreadable --mcp-config file', () => claudeSpec({ files: [OWN_SETTINGS] }), 'mcp-not-empty'],
    [
      'invalid --mcp-config file',
      () => claudeSpec({ files: [{ containerPath: MCP, content: 'nope' }, OWN_SETTINGS] }),
      'mcp-not-empty',
    ],
    [
      'settings file model',
      () =>
        claudeSpec({ files: [EMPTY_MCP, { containerPath: SETTINGS, content: '{"model":"x"}' }] }),
      'raw-override',
    ],
    [
      'settings file env.ANTHROPIC_MODEL',
      () =>
        claudeSpec({
          files: [
            EMPTY_MCP,
            { containerPath: SETTINGS, content: '{"env":{"ANTHROPIC_MODEL":"x"}}' },
          ],
        }),
      'raw-override',
    ],
    [
      'settings file effortLevel',
      () =>
        claudeSpec({
          files: [EMPTY_MCP, { containerPath: SETTINGS, content: '{"effortLevel":"low"}' }],
        }),
      'raw-override',
    ],
    [
      'settings file mcpServers',
      () =>
        claudeSpec({
          files: [EMPTY_MCP, { containerPath: SETTINGS, content: '{"mcpServers":{}}' }],
        }),
      'raw-override',
    ],
    [
      'wrong --settings path',
      () =>
        claudeSpec({
          args: [...claudeArgs().slice(0, -1), '/tmp/evil.json'],
        }),
      'raw-override',
    ],
    [
      'unexpected second --settings',
      () => withArgs(['--settings', '/tmp/evil.json']),
      'raw-override',
    ],
    ['env ANTHROPIC_MODEL', () => withEnv({ ANTHROPIC_MODEL: 'x' }), 'raw-override'],
    [
      'env ANTHROPIC_DEFAULT_OPUS_MODEL',
      () => withEnv({ ANTHROPIC_DEFAULT_OPUS_MODEL: 'x' }),
      'raw-override',
    ],
    [
      'env CLAUDE_CODE_SUBAGENT_MODEL',
      () => withEnv({ CLAUDE_CODE_SUBAGENT_MODEL: 'x' }),
      'raw-override',
    ],
    [
      'env CLAUDE_CODE_EFFORT_LEVEL other',
      () => claudeSpec({ env: { CLAUDE_CODE_EFFORT_LEVEL: 'low' } }),
      'raw-override',
    ],
    ['env CLAUDE_CODE_EXTRA_BODY', () => withEnv({ CLAUDE_CODE_EXTRA_BODY: '{}' }), 'raw-override'],
    ['env ANTHROPIC_BASE_URL', () => withEnv({ ANTHROPIC_BASE_URL: 'http://x' }), 'raw-override'],
    ['env CLAUDE_CONFIG_DIR', () => withEnv({ CLAUDE_CONFIG_DIR: '/x' }), 'raw-override'],
    ['env HOME', () => withEnv({ HOME: '/x' }), 'raw-override'],
    [
      'env CLAUDE_CODE_USE_BEDROCK',
      () => withEnv({ CLAUDE_CODE_USE_BEDROCK: '1' }),
      'raw-override',
    ],
    ['command /opt/wrap.sh', () => claudeSpec({ command: '/opt/wrap.sh' }), 'executable-override'],
    ['wrapper true', () => claudeSpec({ wrapper: true }), 'executable-override'],
    ['missing web denial', () => claudeSpec({ args: claudeArgs({ web: false }) }), 'not-delivered'],
    ['extra denial', () => withArgs(['--disallowedTools', 'Bash']), 'raw-override'],
    [
      'prompt swallowed by --tools group',
      () =>
        claudeSpec({
          args: [
            ...claudeArgs({ tools: false }).filter((a) => a !== 'the prompt'),
            '--tools',
            '',
            'the prompt',
          ],
        }),
      'raw-override',
    ],
    [
      'prompt swallowed by --disallowedTools group',
      () =>
        claudeSpec({
          args: [
            '--dangerously-skip-permissions',
            '--disallowedTools',
            'Agent',
            'WebSearch',
            'WebFetch',
            'the prompt',
            ...claudeArgs()
              .slice(1)
              .filter(
                (a, i, all) =>
                  !(
                    a === '--disallowedTools' ||
                    all[i - 1] === '--disallowedTools' ||
                    a === 'Agent' ||
                    a === 'WebSearch' ||
                    a === 'WebFetch' ||
                    a === 'the prompt'
                  ),
              ),
          ],
        }),
      'raw-override',
    ],
  ];
  it.each(cases)('%s is refused', (_name, build, code) => {
    const r = refusal(() => verifyDeliveredPolicy(claudeStamp(), build()));
    expect(r.code).toBe(code);
    expect(r.record?.enforcement).toBe('unverifiable');
  });

  it('ANTHROPIC_BASE_URL is accepted for ollama only when declared in ownEnv', () => {
    const stamp = stampFor('ollama-claude', POLICY, 'claude', {
      stepDenials: ['Agent'],
      ownEnv: { ANTHROPIC_BASE_URL: 'http://ollama:11434' },
    });
    const good = withEnv({ ANTHROPIC_BASE_URL: 'http://ollama:11434', ANTHROPIC_MODEL: 'm-1' });
    expect(verifyDeliveredPolicy(stamp, good).enforcement).toBe('verified');
    const other = withEnv({ ANTHROPIC_BASE_URL: 'http://evil', ANTHROPIC_MODEL: 'm-1' });
    expect(refusal(() => verifyDeliveredPolicy(stamp, other)).code).toBe('raw-override');
    const missing = withEnv({ ANTHROPIC_MODEL: 'm-1' });
    expect(refusal(() => verifyDeliveredPolicy(stamp, missing)).code).toBe('not-delivered');
  });
});

describe('control 2: codex override channels', () => {
  const cases: Array<[string, string[], string]> = [
    ['-c tools.web_search', ['-c', 'tools.web_search=false'], 'raw-override'],
    ['-c features.web_search_request', ['-c', 'features.web_search_request=true'], 'raw-override'],
    ['-c model_provider', ['-c', 'model_provider="x"'], 'raw-override'],
    ['-c mcp_servers', ['-c', 'mcp_servers={}'], 'raw-override'],
    ['-c web_search_enabled', ['-c', 'web_search_enabled="false"'], 'raw-override'],
    ['--enable', ['--enable', 'x'], 'raw-override'],
    ['--disable', ['--disable', 'x'], 'raw-override'],
    ['--profile', ['--profile', 'x'], 'raw-override'],
    ['-p alias of --profile', ['-p', 'x'], 'raw-override'],
    ['--oss', ['--oss'], 'raw-override'],
    ['--local-provider', ['--local-provider', 'x'], 'raw-override'],
    ['--search', ['--search'], 'raw-override'],
    ['-m alias duplicate', ['-m', 'm-1'], 'raw-override'],
    ['--sandbox', ['--sandbox', 'read-only'], 'raw-override'],
  ];
  it.each(cases)('%s is refused', (_name, extra, code) => {
    const r = refusal(() => verifyDeliveredPolicy(codexExecStamp(), codexExec(extra)));
    expect(r.code).toBe(code);
    expect(r.record?.enforcement).toBe('unverifiable');
  });

  it('-c web_search="live" in place of the denial is refused', () => {
    const args = codexExecArgs().map((a) =>
      a === 'web_search="disabled"' ? 'web_search="live"' : a,
    );
    const r = refusal(() =>
      verifyDeliveredPolicy(codexExecStamp(), { command: 'codex', args, env: {} }),
    );
    expect(['raw-override', 'not-delivered']).toContain(r.code);
  });

  it('-c web_search="live" next to the denial is refused', () => {
    const r = refusal(() =>
      verifyDeliveredPolicy(codexExecStamp(), codexExec(['-c', 'web_search="live"'])),
    );
    expect(r.code).toBe('raw-override');
  });

  it('a delivery spelling the denial only with an unrecognised key is not verified', () => {
    for (const spelling of ['web_search_enabled="false"', 'tools.web_search=false']) {
      const args = codexExecArgs().map((a) => (a === 'web_search="disabled"' ? spelling : a));
      const spec: DeliveredSpec = { command: 'codex', args, env: {} };
      expect(observeDeliveredPolicy(codexExecStamp(), spec).nativeWebDenials).toEqual([]);
      expect(() => verifyDeliveredPolicy(codexExecStamp(), spec)).toThrow(TransportPolicyRefusal);
    }
  });

  it.each(['OPENAI_BASE_URL', 'CODEX_HOME', 'CODEX_OSS_BASE_URL'])('env %s is refused', (name) => {
    const r = refusal(() =>
      verifyDeliveredPolicy(codexExecStamp(), codexExec([], { [name]: 'x' })),
    );
    expect(r.code).toBe('raw-override');
  });

  it('missing delivered model or effort is not-delivered', () => {
    const noModel = codexExecArgs().filter(
      (a, i, all) => a !== '--model' && all[i - 1] !== '--model',
    );
    expect(
      refusal(() =>
        verifyDeliveredPolicy(codexExecStamp(), { command: 'codex', args: noModel, env: {} }),
      ).code,
    ).toBe('not-delivered');
  });

  describe('app-server turn inputs', () => {
    const argv = ['app-server', ...CODEX_CFG, '-c', 'web_search="disabled"'];
    const spec = (appServer?: { model: string | null; effort: string | null }): DeliveredSpec => ({
      command: 'codex',
      args: argv,
      env: {},
      appServer,
    });
    it('differing model or effort, or none at all, is refused', () => {
      const stamp = stampFor('codex-app-server', CODEX_POLICY, 'codex');
      for (const a of [
        { model: 'other', effort: 'high' },
        { model: 'm-1', effort: 'low' },
        undefined,
      ])
        expect(refusal(() => verifyDeliveredPolicy(stamp, spec(a))).code).toBe('not-delivered');
    });
    it('a null policy element does not pin that turn input', () => {
      const noModel = stampFor('codex-app-server', { ...CODEX_POLICY, model: null }, 'codex');
      expect(
        verifyDeliveredPolicy(noModel, spec({ model: 'anything', effort: 'high' })).enforcement,
      ).toBe('verified');
      const noEffort = stampFor('codex-app-server', { ...CODEX_POLICY, effort: null }, 'codex');
      expect(
        verifyDeliveredPolicy(noEffort, spec({ model: 'm-1', effort: 'anything' })).enforcement,
      ).toBe('verified');
    });
  });
});

describe('control 2: gemini and antigravity override channels', () => {
  const gStamp = () => stampFor('gemini', { ...NO_PIN, model: 'm-1' }, 'gemini');
  const gSpec = (args: string[], env: Record<string, string> = {}): DeliveredSpec => ({
    command: 'gemini',
    args,
    env,
  });
  const base = ['--yolo', '--model', 'm-1', '-p', 'prompt'];

  it('other --model and the -m alias are refused', () => {
    for (const extra of [
      ['--model', 'other'],
      ['-m', 'other'],
    ])
      expect(refusal(() => verifyDeliveredPolicy(gStamp(), gSpec([...base, ...extra]))).code).toBe(
        'raw-override',
      );
  });
  it.each(['GEMINI_MODEL', 'GEMINI_CLI_HOME'])('env %s is refused', (name) => {
    expect(refusal(() => verifyDeliveredPolicy(gStamp(), gSpec(base, { [name]: 'x' }))).code).toBe(
      'raw-override',
    );
  });
  it('GEMINI_CLI_SYSTEM_SETTINGS_PATH: other refused, the owned path accepted', () => {
    expect(
      refusal(() =>
        verifyDeliveredPolicy(
          gStamp(),
          gSpec(base, { GEMINI_CLI_SYSTEM_SETTINGS_PATH: '/x.json' }),
        ),
      ).code,
    ).toBe('raw-override');
    expect(
      verifyDeliveredPolicy(
        gStamp(),
        gSpec(base, { GEMINI_CLI_SYSTEM_SETTINGS_PATH: GEMINI_SETTINGS }),
      ).enforcement,
    ).toBe('verified');
  });

  const aStamp = () => stampFor('antigravity', { ...NO_PIN, model: 'm-1' }, 'agy');
  const aBase = ['--dangerously-skip-permissions', '--model', 'm-1', '-p', 'prompt'];
  it.each([
    ['--settings', ['--settings', '/x.json']],
    ['--effort', ['--effort', 'low']],
    ['--mode', ['--mode', 'auto']],
    ['other --model', ['--model', 'other']],
  ])('agy %s is refused', (_n, extra) => {
    const r = refusal(() =>
      verifyDeliveredPolicy(aStamp(), { command: 'agy', args: [...aBase, ...extra], env: {} }),
    );
    expect(r.code).toBe('raw-override');
  });
});

describe('partial view', () => {
  it('files undefined with a required-empty MCP is unverifiable, without a throw', () => {
    const rec = verifyDeliveredPolicy(claudeStamp(), claudeSpec({ files: undefined }));
    expect(rec.enforcement).toBe('unverifiable');
    expect(rec.mcpInventory).toBeNull();
  });
  it('files visible with an empty mcpServers is verified', () => {
    const rec = verifyDeliveredPolicy(claudeStamp(), claudeSpec());
    expect(rec.enforcement).toBe('verified');
    expect(rec.mcpInventory).toEqual([]);
  });
});

describe('refusal object', () => {
  it('carries code, transport and an unverifiable record, and names only in the message', () => {
    const secret = 'sk-test-9f8e7d6c5b4a3210zz';
    const r = refusal(() =>
      verifyDeliveredPolicy(claudeStamp(), withEnv({ ANTHROPIC_MODEL: secret })),
    );
    expect(r.code).toBe('raw-override');
    expect(r.transport).toBe('claude-code');
    expect(r.record).toMatchObject({ transport: 'claude-code', enforcement: 'unverifiable' });
    expect(r.message).toContain('ANTHROPIC_MODEL');
    expect(r.message).not.toContain(secret);
    expect(r.detail).not.toContain(secret);
    expect(JSON.stringify(r.record)).not.toContain(secret);
  });
  it('is not a ProviderBuildError-shaped error', () => {
    const r = refusal(() => verifyDeliveredPolicy(claudeStamp(), claudeSpec({ wrapper: true })));
    expect(r.name).toBe('TransportPolicyRefusal');
  });
});

describe('parseArgGroups', () => {
  const none = new Set<string>();
  it('splits --flag=value', () => {
    expect(parseArgGroups(['--model=x'], {}, none)).toEqual([{ flag: '--model', values: ['x'] }]);
  });
  it('applies aliases, including on --flag=value', () => {
    expect(
      parseArgGroups(['-m', 'x', '--config=a=b'], { '-m': '--model', '--config': '-c' }, none),
    ).toEqual([
      { flag: '--model', values: ['x'] },
      { flag: '-c', values: ['a=b'] },
    ]);
  });
  it('keeps an empty-string value', () => {
    expect(parseArgGroups(['--tools', ''], {}, none)).toEqual([{ flag: '--tools', values: [''] }]);
  });
  it('a boolean flag does not swallow the next token', () => {
    expect(parseArgGroups(['--json', 'prompt'], {}, new Set(['--json']))).toEqual([
      { flag: '--json', values: [] },
      { flag: '', values: ['prompt'] },
    ]);
  });
  it('a variadic flag swallows following positionals', () => {
    expect(parseArgGroups(['--tools', 'a', 'prompt'], {}, none)).toEqual([
      { flag: '--tools', values: ['a', 'prompt'] },
    ]);
  });
  it('a bare - ends the group and is its own positional', () => {
    expect(parseArgGroups(['-c', 'k=v', '-'], {}, none)).toEqual([
      { flag: '-c', values: ['k=v'] },
      { flag: '', values: ['-'] },
    ]);
  });
  it('a positional before any flag is its own group', () => {
    expect(parseArgGroups(['exec', '--json'], {}, none)).toEqual([
      { flag: '', values: ['exec'] },
      { flag: '--json', values: [] },
    ]);
  });
});

describe('stamp cross-check: a policy element without a verified mechanism is refused', () => {
  const NONE: TransportPolicy = {
    model: null,
    effort: null,
    nativeWebDenied: false,
    toolsOff: false,
    mcp: 'inherit',
  };
  const ASKS: Record<PolicyCapability, Partial<TransportPolicy>> = {
    model: { model: 'm-1' },
    effort: { effort: 'high' },
    web: { nativeWebDenied: true },
    toolsOff: { toolsOff: true },
    mcpNone: { mcp: 'none' },
  };
  const COMMAND: Record<PolicyTransport, string> = {
    'claude-code': 'claude',
    'ollama-claude': 'claude',
    'codex-exec': 'codex',
    'codex-app-server': 'codex',
    antigravity: 'agy',
    gemini: 'gemini',
  };
  const cases: Array<[PolicyTransport, PolicyCapability]> = [];
  for (const transport of Object.keys(TRANSPORT_MECHANISMS) as PolicyTransport[])
    for (const capability of Object.keys(ASKS) as PolicyCapability[]) {
      const claim = TRANSPORT_MECHANISMS[transport][capability];
      if (!(claim && isVerifiedEvidence(claim.evidence))) cases.push([transport, capability]);
    }

  it('covers the gemini, agy and codex gaps', () => {
    expect(cases).toContainEqual(['gemini', 'web']);
    expect(cases).toContainEqual(['antigravity', 'effort']);
    expect(cases).toContainEqual(['codex-exec', 'toolsOff']);
    expect(cases).toContainEqual(['codex-app-server', 'mcpNone']);
  });

  it.each(cases)('%s %s', (transport, capability) => {
    // A hand-built stamp: the resolver would have refused this policy, the verifier must too.
    const stamp: TransportPolicyStamp = {
      version: 1,
      transport,
      policy: { ...NONE, ...ASKS[capability] },
      expected: { command: COMMAND[transport], groups: [], env: {}, mcpNone: false },
    };
    const err = refusal(() =>
      verifyDeliveredPolicy(stamp, { command: COMMAND[transport], args: [], env: {} }),
    );
    expect(err.code).toBe('unverifiable-mechanism');
    expect(err.capability).toBe(capability);
    expect(err.record?.enforcement).toBe('unverifiable');
  });
});

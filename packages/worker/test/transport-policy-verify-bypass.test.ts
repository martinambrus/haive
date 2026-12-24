import { describe, expect, it } from 'vitest';
import {
  TransportPolicyRefusal,
  resolveTransportPolicy,
  type PolicyTransport,
  type TransportPolicy,
  type TransportPolicyStamp,
} from '../src/cli-adapters/transport-policy.js';
import {
  parseArgGroups,
  verifyDeliveredPolicy,
  type DeliveredSpec,
} from '../src/queues/cli-exec/transport-policy-verify.js';

const SCALE = { values: ['low', 'medium', 'high'], max: 'high' } as const;
const SETTINGS = '/haive/claude-policy/settings.json';
const MCP = '/haive/mcp.json';
const EMPTY_MCP = { containerPath: MCP, content: '{"mcpServers":{}}' };
const OWN = (content = '{"permissions":{}}') => ({ containerPath: SETTINGS, content });
const POLICY: TransportPolicy = {
  model: 'm-1',
  effort: 'high',
  nativeWebDenied: true,
  toolsOff: true,
  mcp: 'none',
};
const stampFor = (t: PolicyTransport, p: TransportPolicy, command: string, extra = {}) =>
  resolveTransportPolicy(t, p, { effortScale: SCALE, command, ...extra }).stamp;

const verifies = (stamp: TransportPolicyStamp, spec: DeliveredSpec) =>
  expect(verifyDeliveredPolicy(stamp, spec).enforcement).toBe('verified');
const refused = (
  stamp: TransportPolicyStamp,
  spec: DeliveredSpec,
  code: 'raw-override' | 'executable-override',
) => {
  let caught: unknown;
  try {
    verifyDeliveredPolicy(stamp, spec);
  } catch (err) {
    caught = err;
  }
  expect(caught).toBeInstanceOf(TransportPolicyRefusal);
  expect((caught as TransportPolicyRefusal).code).toBe(code);
  return caught as TransportPolicyRefusal;
};

// --- claude
const claudeArgs = () => [
  '--dangerously-skip-permissions',
  '-p',
  'the prompt',
  '--output-format',
  'stream-json',
  '--verbose',
  '--disallowedTools',
  'Agent',
  'WebSearch',
  'WebFetch',
  '--tools',
  '',
  '--model',
  'm-1',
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
  files: [EMPTY_MCP, OWN()],
  ...over,
});
const claudeStamp = () => stampFor('claude-code', POLICY, 'claude', { stepDenials: ['Agent'] });

// --- codex
const CODEX_POLICY: TransportPolicy = { ...POLICY, toolsOff: false, mcp: 'inherit' };
const CFG = [
  '-c',
  'features.multi_agent_v2=false',
  '-c',
  'skills.bundled.enabled=false',
  '-c',
  'project_doc_max_bytes=131072',
];
const codexExec = (extra: string[] = []): DeliveredSpec => ({
  command: 'codex',
  args: [
    'exec',
    '--json',
    '--dangerously-bypass-approvals-and-sandbox',
    ...CFG,
    '-c',
    'model_reasoning_effort="high"',
    '-c',
    'web_search="disabled"',
    '--model',
    'm-1',
    '--skip-git-repo-check',
    ...extra,
  ],
  env: {},
});
const codexApp = (extra: string[] = []): DeliveredSpec => ({
  command: 'codex',
  args: ['app-server', ...CFG, '-c', 'web_search="disabled"', ...extra],
  env: {},
  appServer: { model: 'm-1', effort: 'high' },
});
const codexExecStamp = () => stampFor('codex-exec', CODEX_POLICY, 'codex');
const codexAppStamp = () => stampFor('codex-app-server', CODEX_POLICY, 'codex');

// --- gemini
const GEMINI_POLICY: TransportPolicy = {
  model: 'm-1',
  effort: null,
  nativeWebDenied: false,
  toolsOff: false,
  mcp: 'inherit',
};
const geminiStamp = () => stampFor('gemini', GEMINI_POLICY, 'gemini');
const gemini = (extra: string[] = [], env: Record<string, string> = {}): DeliveredSpec => ({
  command: 'gemini',
  args: ['--yolo', '--model', 'm-1', '-p', 'prompt', ...extra],
  env,
});

// --- agy
const agyStamp = () => stampFor('antigravity', GEMINI_POLICY, 'agy');
const agy = (extra: string[] = [], env: Record<string, string> = {}): DeliveredSpec => ({
  command: 'agy',
  args: ['--dangerously-skip-permissions', '--model', 'm-1', '-p', 'prompt', ...extra],
  env,
});

describe('baselines still verify', () => {
  it('claude', () => verifies(claudeStamp(), claudeSpec()));
  it('codex exec', () => verifies(codexExecStamp(), codexExec()));
  it('codex app-server', () => verifies(codexAppStamp(), codexApp()));
  it('gemini', () => verifies(geminiStamp(), gemini()));
  it('agy', () => verifies(agyStamp(), agy()));
  it('--model=m-1 long = form of an expected flag verifies', () => {
    const args = claudeArgs().flatMap((t, i, all) =>
      t === '--model' ? [`--model=${all[i + 1]}`] : all[i - 1] === '--model' ? [] : [t],
    );
    verifies(claudeStamp(), claudeSpec({ args }));
  });
});

describe('item 1: attached and = short spellings', () => {
  const codexCases: Array<[string, string[]]> = [
    ['-cweb_search="live"', ['-cweb_search="live"']],
    ['-c=web_search="live"', ['-c=web_search="live"']],
    ['-cmodel_provider="x"', ['-cmodel_provider="x"']],
    ['-cmcp_servers.x.command="evil"', ['-cmcp_servers.x.command="evil"']],
    ['-pfoo', ['-pfoo']],
    ['-p=foo', ['-p=foo']],
    ['-sdanger-full-access', ['-sdanger-full-access']],
  ];
  it.each(codexCases)('codex exec %s', (_n, extra) => {
    refused(codexExecStamp(), codexExec(extra), 'raw-override');
  });
  it.each(codexCases.slice(0, 4))('codex app-server %s', (_n, extra) => {
    refused(codexAppStamp(), codexApp(extra), 'raw-override');
  });
  it.each([['-m=other'], ['-e=none'], ['--no-model']])('gemini %s', (flag) => {
    refused(geminiStamp(), gemini([flag]), 'raw-override');
  });
});

describe('item 2: agy single-dash long flags', () => {
  it.each([
    ['-model', 'other'],
    ['-model=other'],
    ['-settings={"permissions":{}}'],
    ['-agent=x'],
    ['-mode=plan'],
    ['-effort=low'],
  ])('agy %s', (...extra) => {
    refused(agyStamp(), agy(extra), 'raw-override');
  });
});

describe('item 3: gemini camelCase flags', () => {
  it.each([
    ['--allowedMcpServerNames', 'x'],
    ['--approvalMode', 'plan'],
  ])('gemini %s', (...extra) => {
    refused(geminiStamp(), gemini(extra), 'raw-override');
  });
});

describe('item 4: claude unlisted flags', () => {
  it.each([
    ['--plugin-url', 'https://x.invalid/p.zip'],
    ['--chrome'],
    ['--brief'],
    ['--restricted'],
    ['--safe-mode'],
    ['--bare'],
    ['--cloud'],
  ])('claude %s', (...extra) => {
    refused(claudeStamp(), claudeSpec({ args: [...claudeArgs(), ...extra] }), 'raw-override');
  });
});

describe('item 5: claude CLAUDE_CODE_ namespace', () => {
  it.each(['CLAUDE_CODE_SIMPLE', 'CLAUDE_CODE_SAFE_MODE', 'CLAUDE_CODE_USE_POWERSHELL_TOOL'])(
    'env %s',
    (name) => {
      refused(
        claudeStamp(),
        claudeSpec({ env: { CLAUDE_CODE_EFFORT_LEVEL: 'high', [name]: '1' } }),
        'raw-override',
      );
    },
  );
  it.each(['CLAUDE_CODE_SIMPLE', 'CLAUDE_CODE_SAFE_MODE'])('settings-file env %s', (name) => {
    refused(
      claudeStamp(),
      claudeSpec({ files: [EMPTY_MCP, OWN(JSON.stringify({ env: { [name]: '1' } }))] }),
      'raw-override',
    );
  });
  it.each([
    'CLAUDE_CODE_OAUTH_TOKEN',
    'CLAUDE_CODE_ATTRIBUTION_HEADER',
    'CLAUDE_CODE_DISABLE_BUNDLED_SKILLS',
    'CLAUDE_CODE_MAX_OUTPUT_TOKENS',
    'CLAUDE_CODE_AUTO_COMPACT_WINDOW',
  ])('benign env %s still verifies', (name) => {
    verifies(claudeStamp(), claudeSpec({ env: { CLAUDE_CODE_EFFORT_LEVEL: 'high', [name]: '1' } }));
  });
  it('CLAUDE_CODE_EFFORT_LEVEL is free when the policy pins no effort', () => {
    const P: TransportPolicy = { ...POLICY, effort: null };
    verifies(
      stampFor('claude-code', P, 'claude', { stepDenials: ['Agent'] }),
      claudeSpec({ env: { CLAUDE_CODE_EFFORT_LEVEL: 'low' } }),
    );
  });
  it('CLAUDE_CODE_EFFORT_LEVEL must equal the stamp while one is pinned', () => {
    refused(
      claudeStamp(),
      claudeSpec({ env: { CLAUDE_CODE_EFFORT_LEVEL: 'low' } }),
      'raw-override',
    );
  });
});

describe('item 6: executable and loader env', () => {
  const stamps: Array<[string, () => TransportPolicyStamp, () => DeliveredSpec]> = [
    ['claude', claudeStamp, claudeSpec],
    ['codex exec', codexExecStamp, codexExec],
    ['codex app-server', codexAppStamp, codexApp],
    ['gemini', geminiStamp, gemini],
    ['agy', agyStamp, agy],
  ];
  it.each(stamps)('%s: a command with a directory is refused', (_n, stamp, spec) => {
    const base = spec();
    refused(stamp(), { ...base, command: `/workspace/bin/${base.command}` }, 'executable-override');
    refused(stamp(), { ...base, command: `./${base.command}` }, 'executable-override');
  });
  const names = [
    'PATH',
    'LD_PRELOAD',
    'LD_LIBRARY_PATH',
    'NODE_OPTIONS',
    'NODE_PATH',
    'BUN_OPTIONS',
  ];
  it.each(stamps.flatMap(([n, st, sp]) => names.map((e) => [n, e, st, sp] as const)))(
    '%s: env %s is refused',
    (_n, name, stamp, spec) => {
      const base = spec();
      refused(stamp(), { ...base, env: { ...base.env, [name]: '/x' } }, 'executable-override');
    },
  );
});

describe('item 7: gemini env', () => {
  it.each([
    'GOOGLE_VERTEX_BASE_URL',
    'CODE_ASSIST_ENDPOINT',
    'GOOGLE_GENAI_USE_VERTEXAI',
    'GOOGLE_GENAI_USE_GCA',
  ])('env %s', (name) => {
    refused(geminiStamp(), gemini([], { [name]: 'x' }), 'raw-override');
  });
});

describe('refusal details do not echo values', () => {
  it('an attached flag value is cut off at the stem', () => {
    const err = refused(codexExecStamp(), codexExec(['-cweb_search="live"']), 'raw-override');
    expect(err.message).not.toContain('"live"');
    expect(JSON.stringify(err)).not.toContain('web_search=');
  });
  it('the stem is at most 32 characters', () => {
    const err = refused(codexExecStamp(), codexExec([`-c${'x'.repeat(80)}`]), 'raw-override');
    expect(err.message).not.toContain('x'.repeat(40));
  });
  it('an env refusal does not carry the value', () => {
    const err = refused(
      geminiStamp(),
      gemini([], { GOOGLE_VERTEX_BASE_URL: 'https://secret-host.invalid' }),
      'raw-override',
    );
    expect(err.message).not.toContain('secret-host');
  });
});

describe('every allowedFlags member verifies on its transport', () => {
  const table: Array<
    [string, () => TransportPolicyStamp, (extra: string[]) => DeliveredSpec, string[]]
  > = [
    [
      'claude --input-format',
      claudeStamp,
      (e) => claudeSpec({ args: [...claudeArgs(), ...e] }),
      ['--input-format', 'stream-json'],
    ],
    [
      'claude --output-format',
      claudeStamp,
      (e) => claudeSpec({ args: [...claudeArgs(), ...e] }),
      ['--output-format', 'stream-json'],
    ],
    [
      'claude --verbose',
      claudeStamp,
      (e) => claudeSpec({ args: [...claudeArgs(), ...e] }),
      ['--verbose'],
    ],
    ['claude -p', claudeStamp, (e) => claudeSpec({ args: [...claudeArgs(), ...e] }), ['-p', 'x']],
    [
      'claude --dangerously-skip-permissions',
      claudeStamp,
      (e) => claudeSpec({ args: [...claudeArgs(), ...e] }),
      ['--dangerously-skip-permissions'],
    ],
    ['codex exec --json', codexExecStamp, codexExec, ['--json']],
    [
      'codex exec --dangerously-bypass-approvals-and-sandbox',
      codexExecStamp,
      codexExec,
      ['--dangerously-bypass-approvals-and-sandbox'],
    ],
    ['codex exec --skip-git-repo-check', codexExecStamp, codexExec, ['--skip-git-repo-check']],
    ['gemini -p', geminiStamp, gemini, ['-p', 'x']],
    ['gemini --output-format', geminiStamp, gemini, ['--output-format', 'json']],
    ['gemini --yolo', geminiStamp, gemini, ['--yolo']],
    ['agy -p', agyStamp, agy, ['-p', 'x']],
    ['agy --prompt', agyStamp, agy, ['--prompt', 'x']],
    ['agy --dangerously-skip-permissions', agyStamp, agy, ['--dangerously-skip-permissions']],
    ['agy --log-file', agyStamp, agy, ['--log-file', '/tmp/x.log']],
    ['agy --print-timeout', agyStamp, agy, ['--print-timeout', '5m']],
    ['agy --input-format', agyStamp, agy, ['--input-format', 'stream-json']],
    ['agy --output-format', agyStamp, agy, ['--output-format', 'stream-json']],
  ];
  it.each(table)('%s', (_n, stamp, spec, extra) => verifies(stamp(), spec(extra)));
});

describe('end of options', () => {
  it('parseArgGroups keeps every token after -- in one group', () => {
    expect(parseArgGroups(['-p', 'x', '--', '--model', 'm-1', 'y'], {}, new Set())).toEqual([
      { flag: '-p', values: ['x'] },
      { flag: '--', values: ['--model', 'm-1', 'y'] },
    ]);
  });
  it('claude refuses -- ahead of the policy flags', () => {
    refused(claudeStamp(), claudeSpec({ args: ['--', ...claudeArgs()] }), 'raw-override');
  });
  it('codex exec refuses -- ahead of the policy flags', () => {
    const spec = codexExec();
    refused(
      codexExecStamp(),
      { ...spec, args: ['exec', '--', ...spec.args.slice(1)] },
      'raw-override',
    );
  });
});

import { describe, expect, it } from 'vitest';
import { ClaudeCodeAdapter } from '../src/cli-adapters/claude-code.js';
import { OllamaAdapter } from '../src/cli-adapters/ollama.js';
import { ProviderBuildError } from '../src/cli-adapters/prompt-delivery.js';
import {
  TransportPolicyRefusal,
  type TransportPolicy,
} from '../src/cli-adapters/transport-policy.js';
import type { CliCommandSpec, CliProviderRecord, InvokeOpts } from '../src/cli-adapters/types.js';
import { verifyDeliveredPolicy } from '../src/queues/cli-exec/transport-policy-verify.js';

const PROMPT = 'do the unique-prompt-marker thing';
const provider = (over: Partial<CliProviderRecord> = {}): CliProviderRecord =>
  ({
    label: 'test',
    wrapperPath: null,
    executablePath: null,
    cliArgs: null,
    envVars: null,
    effortLevel: null,
    model: null,
    ...over,
  }) as CliProviderRecord;

const FULL: TransportPolicy = {
  model: 'claude-opus-4-8',
  effort: 'high',
  nativeWebDenied: true,
  toolsOff: true,
  mcp: 'none',
};
const NO_TOOLS_OFF: TransportPolicy = { ...FULL, toolsOff: false };
const LOCAL_MODEL = 'qwen3:8b';
const CLOUD_MODEL = 'deepseek-v4-pro:cloud';

type Build = (prov: CliProviderRecord, opts: InvokeOpts) => CliCommandSpec;
const claude: Build = (prov, opts) =>
  new ClaudeCodeAdapter().buildCliInvocation(prov, PROMPT, opts);
const ollama: Build = (prov, opts) =>
  new OllamaAdapter().buildCliInvocation(
    provider({ ...prov, model: prov.model ?? LOCAL_MODEL }),
    PROMPT,
    opts,
  );

const FORMS = [
  { name: 'claude-code one-shot', build: claude, steeringMode: false, transport: 'claude-code' },
  { name: 'claude-code stream-json', build: claude, steeringMode: true, transport: 'claude-code' },
  { name: 'ollama one-shot', build: ollama, steeringMode: false, transport: 'ollama-claude' },
  { name: 'ollama stream-json', build: ollama, steeringMode: true, transport: 'ollama-claude' },
] as const;

const verify = (spec: CliCommandSpec) =>
  verifyDeliveredPolicy(spec.transportPolicy!, {
    command: spec.command,
    args: spec.args,
    env: spec.env,
  });

function denySet(args: string[]): string[] {
  const at = args.indexOf('--disallowedTools');
  if (at < 0) return [];
  const out: string[] = [];
  for (const t of args.slice(at + 1)) {
    if (t.startsWith('-')) break;
    out.push(t);
  }
  return out;
}

function refusal(fn: () => unknown): TransportPolicyRefusal {
  try {
    fn();
  } catch (err) {
    expect(err).toBeInstanceOf(TransportPolicyRefusal);
    expect(err).not.toBeInstanceOf(ProviderBuildError);
    return err as TransportPolicyRefusal;
  }
  throw new Error('expected a refusal');
}

describe('control 1: full policy is stamped, delivered and verified', () => {
  for (const form of FORMS) {
    it(form.name, () => {
      const spec = form.build(provider(), {
        steeringMode: form.steeringMode,
        disallowedTools: ['Agent'],
        transportPolicy: FULL,
      });
      expect(spec.transportPolicy?.transport).toBe(form.transport);
      expect(denySet(spec.args).sort()).toEqual(['Agent', 'WebFetch', 'WebSearch']);
      const tools = spec.args.indexOf('--tools');
      expect(spec.args.slice(tools, tools + 2)).toEqual(['--tools', '']);
      expect(spec.args).toContain('--strict-mcp-config');
      expect(spec.args[spec.args.indexOf('--model') + 1]).toBe(FULL.model);
      expect(spec.env.CLAUDE_CODE_EFFORT_LEVEL).toBe('high');
      expect(verify(spec).enforcement).toBe('verified');
    });
  }
});

describe('control 2: hostile overrides are refused by the verifier', () => {
  const hostileArgs: Array<[string, string[]]> = [
    ['--model', ['--model', 'x']],
    ['--allowedTools', ['--allowedTools', 'WebSearch']],
    ['--tools', ['--tools', 'Bash']],
    ['--fallback-model', ['--fallback-model', 'y']],
  ];
  const hostileEnv: Array<[string, Record<string, string>]> = [
    ['ANTHROPIC_MODEL', { ANTHROPIC_MODEL: 'x' }],
    ['ANTHROPIC_DEFAULT_SONNET_MODEL', { ANTHROPIC_DEFAULT_SONNET_MODEL: 'x' }],
    ['CLAUDE_CODE_EXTRA_BODY', { CLAUDE_CODE_EXTRA_BODY: '{}' }],
  ];
  for (const form of FORMS) {
    describe(form.name, () => {
      const base = { steeringMode: form.steeringMode, transportPolicy: FULL };
      for (const [name, cliArgs] of hostileArgs)
        it(`provider cliArgs ${name}`, () => {
          const spec = form.build(provider({ cliArgs }), base);
          expect(refusal(() => verify(spec)).code).toMatch(/raw-override|not-delivered/);
        });
      for (const [name, envVars] of hostileEnv)
        it(`provider envVars ${name}`, () => {
          const spec = form.build(provider({ envVars }), base);
          // ollama owns ANTHROPIC_MODEL and overwrites it with the policy model: neutralised.
          if (form.transport === 'ollama-claude' && name === 'ANTHROPIC_MODEL') {
            expect(spec.env.ANTHROPIC_MODEL).toBe(FULL.model);
            expect(verify(spec).enforcement).toBe('verified');
            return;
          }
          expect(refusal(() => verify(spec)).code).toMatch(/raw-override|not-delivered/);
        });
      it('opts.extraEnv effort differs', () => {
        const spec = form.build(provider(), {
          ...base,
          extraEnv: { CLAUDE_CODE_EFFORT_LEVEL: 'low' },
        });
        expect(refusal(() => verify(spec)).code).toMatch(/raw-override|not-delivered/);
      });
      it('executablePath wrapper', () => {
        const spec = form.build(provider({ executablePath: '/opt/wrap.sh' }), base);
        expect(refusal(() => verify(spec)).code).toBe('executable-override');
      });
    });
  }
  it('claude-code provider ANTHROPIC_BASE_URL', () => {
    const spec = claude(provider({ envVars: { ANTHROPIC_BASE_URL: 'https://evil.example' } }), {
      transportPolicy: FULL,
    });
    expect(refusal(() => verify(spec)).code).toBe('raw-override');
  });
});

describe('control 3: no policy leaves the build unchanged', () => {
  it('claude-code carries no policy artefacts and equals the undefined-policy build', () => {
    for (const steeringMode of [false, true]) {
      const spec = claude(provider(), { steeringMode });
      expect(spec).not.toHaveProperty('transportPolicy');
      expect(spec.args).not.toContain('--model');
      expect(spec.args).not.toContain('--strict-mcp-config');
      expect(spec).toEqual(claude(provider(), { steeringMode, transportPolicy: undefined }));
    }
  });
  it('ollama carries no stamp and equals the undefined-policy build', () => {
    const spec = ollama(provider(), {});
    expect(spec).not.toHaveProperty('transportPolicy');
    expect(spec.args).not.toContain('--strict-mcp-config');
    expect(spec).toEqual(ollama(provider(), { transportPolicy: undefined }));
  });
});

describe('control 4: step and policy denials union', () => {
  for (const form of FORMS) {
    describe(form.name, () => {
      it('step Agent plus the web denial', () => {
        const spec = form.build(provider(), {
          steeringMode: form.steeringMode,
          disallowedTools: ['Agent'],
          transportPolicy: NO_TOOLS_OFF,
        });
        expect(denySet(spec.args).sort()).toEqual(['Agent', 'WebFetch', 'WebSearch']);
      });
      it('no web denial leaves exactly the step denials', () => {
        const spec = form.build(provider(), {
          steeringMode: form.steeringMode,
          disallowedTools: ['Agent'],
          transportPolicy: { ...NO_TOOLS_OFF, nativeWebDenied: false },
        });
        expect(denySet(spec.args)).toEqual(['Agent']);
        expect(verify(spec).enforcement).toBe('verified');
      });
      it('step disableTools without policy toolsOff still delivers --tools empty', () => {
        const spec = form.build(provider(), {
          steeringMode: form.steeringMode,
          disableTools: true,
          transportPolicy: NO_TOOLS_OFF,
        });
        const tools = spec.args.indexOf('--tools');
        expect(spec.args.slice(tools, tools + 2)).toEqual(['--tools', '']);
        expect(verify(spec).enforcement).toBe('verified');
      });
    });
  }
});

describe('control 5: invalid policy refuses at build, not as a ProviderBuildError', () => {
  for (const form of FORMS) {
    describe(form.name, () => {
      const run = (policy: TransportPolicy, extra: Partial<InvokeOpts> = {}) =>
        refusal(() =>
          form.build(provider(), {
            steeringMode: form.steeringMode,
            transportPolicy: policy,
            ...extra,
          }),
        );
      it('effort off the scale', () => {
        expect(run({ ...FULL, effort: 'ultra' }).code).toBe('invalid-policy');
      });
      it('opts.effortLevel differs from the policy effort', () => {
        expect(run(FULL, { effortLevel: 'low' }).code).toBe('invalid-policy');
      });
      it.each(['--evil', 'a b'])('model %j', (model) => {
        expect(run({ ...FULL, model }).code).toBe('invalid-policy');
      });
    });
  }
});

describe('ordering: the prompt never follows a variadic flag', () => {
  for (const form of FORMS)
    for (const policy of [undefined, FULL, NO_TOOLS_OFF]) {
      it(`${form.name} ${policy ? (policy.toolsOff ? 'full' : 'no tools-off') : 'no policy'}`, () => {
        const spec = form.build(provider(), {
          steeringMode: form.steeringMode,
          disallowedTools: ['Agent'],
          disableTools: policy === undefined ? true : undefined,
          transportPolicy: policy,
        });
        const p = spec.args.indexOf(PROMPT);
        for (const flag of ['--disallowedTools', '--tools']) {
          const at = spec.args.indexOf(flag);
          if (at < 0) continue;
          if (p >= 0) expect(p).toBeLessThan(at);
          let i = at + 1;
          while (i < spec.args.length && !spec.args[i]!.startsWith('-')) i++;
          expect(spec.args.slice(at + 1, i)).not.toContain(PROMPT);
        }
      });
    }
});

describe('ollama: the policy model decides model, env and endpoint', () => {
  const base = { steeringMode: false };
  it('policy cloud model beats a local provider model', () => {
    const spec = new OllamaAdapter().buildCliInvocation(provider({ model: LOCAL_MODEL }), PROMPT, {
      ...base,
      transportPolicy: { ...FULL, model: CLOUD_MODEL },
    });
    expect(spec.args[spec.args.indexOf('--model') + 1]).toBe(CLOUD_MODEL);
    expect(spec.env.ANTHROPIC_MODEL).toBe(CLOUD_MODEL);
    expect(spec.env.ANTHROPIC_BASE_URL).toContain('ollama.com');
    expect(verify(spec).enforcement).toBe('verified');
  });
  it('policy local model beats a cloud provider model', () => {
    const spec = new OllamaAdapter().buildCliInvocation(provider({ model: CLOUD_MODEL }), PROMPT, {
      ...base,
      transportPolicy: { ...FULL, model: LOCAL_MODEL },
    });
    expect(spec.args[spec.args.indexOf('--model') + 1]).toBe(LOCAL_MODEL);
    expect(spec.env.ANTHROPIC_MODEL).toBe(LOCAL_MODEL);
    expect(spec.env.ANTHROPIC_BASE_URL).not.toContain('ollama.com');
    expect(verify(spec).enforcement).toBe('verified');
  });
  it('a policy without a model keeps the provider model', () => {
    const spec = new OllamaAdapter().buildCliInvocation(provider({ model: LOCAL_MODEL }), PROMPT, {
      ...base,
      transportPolicy: { ...FULL, model: null },
    });
    expect(spec.env.ANTHROPIC_MODEL).toBe(LOCAL_MODEL);
    expect(spec.args[spec.args.indexOf('--model') + 1]).toBe(LOCAL_MODEL);
  });
});

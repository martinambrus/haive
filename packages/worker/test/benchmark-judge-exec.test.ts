import { randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { judgeRequestManifestSchema, type FamilyMap } from '@haive/module-benchmarks/judge';
import { canonicalJson, sha256 } from '@haive/module-benchmarks/pack-codec';
import { TRANSPORT_MECHANISMS, isVerifiedEvidence } from '../src/cli-adapters/transport-policy.js';
import type { CliCommandSpec } from '../src/cli-adapters/types.js';
import { verifyDeliveredPolicy } from '../src/queues/cli-exec/transport-policy-verify.js';
import {
  JUDGE_EXEC_LIMITS,
  JUDGE_SPEC_KEYS,
  JUDGE_TRANSPORTS,
  JudgeSpecRefusal,
  assertJudgeSpec,
  buildJudgeSpec,
  checkJudgeProfile,
  judgeDispatchManifest,
  judgeToolsPolicySha256,
  judgeTransportPolicy,
  type JudgeProfile,
} from '../src/benchmark/judge-exec.js';

const models = { 'judge-served-a': 'zai' } as const;
const MAP: FamilyMap = {
  version: 'test-family-v1',
  models,
  sha256: sha256(canonicalJson({ version: 'test-family-v1', models })),
};

const IMAGE = `sha256:${'a'.repeat(64)}`;
const profileFor = (transport: JudgeProfile['transport']): JudgeProfile =>
  transport === 'claude-code'
    ? {
        transport,
        cli: 'claude',
        adapter: 'claude-code',
        requestedModel: 'judge-requested-a',
        servedModel: 'judge-served-a',
        effort: 'high',
        effortSource: 'step',
        cliVersion: '1.2.3',
        imageIdentity: IMAGE,
        build: 'build-1',
        configSha256: 'b'.repeat(64),
        credentialRef: 'lease-ref-1',
        limits: { ...JUDGE_EXEC_LIMITS },
      }
    : {
        transport,
        cli: 'claude',
        adapter: 'ollama',
        requestedModel: 'qwen3:8b',
        servedModel: 'judge-served-a',
        effort: 'high',
        effortSource: 'step',
        cliVersion: '1.2.3',
        imageIdentity: IMAGE,
        build: 'build-1',
        configSha256: 'b'.repeat(64),
        credentialRef: 'lease-ref-1',
        limits: { ...JUDGE_EXEC_LIMITS },
      };

const built = (prompt: string) => ({ prompt, promptSha256: sha256(prompt) });
const SHORT = built('Judge é中😀 [[HAIVE_X]] decide each fact.\nReturn JSON only.');
const LONG = built('é'.repeat(33_000)); // 66000 bytes, over the 65536 argv limit
const clone = (spec: CliCommandSpec): CliCommandSpec => structuredClone(spec);
const codeOf = (fn: () => unknown): string => {
  try {
    fn();
  } catch (err) {
    expect(err).toBeInstanceOf(JudgeSpecRefusal);
    return (err as JudgeSpecRefusal).code;
  }
  throw new Error('expected a refusal');
};
const verifyRecord = (spec: CliCommandSpec) =>
  verifyDeliveredPolicy(spec.transportPolicy!, {
    command: spec.command,
    args: spec.args,
    env: spec.env,
    files: [],
  });
const delivered = (spec: CliCommandSpec) =>
  spec.stdinPrompt ?? spec.args.find((a) => a.length > 0 && a === SHORT.prompt);

describe.each(JUDGE_TRANSPORTS)('judge spec on %s', (transport) => {
  const profile = profileFor(transport);

  it('S1 delivers the prompt bytes verbatim in argv when short', () => {
    const spec = buildJudgeSpec({ built: SHORT, profile });
    expect(spec.stdinPrompt).toBeUndefined();
    expect(spec.args.filter((a) => a === SHORT.prompt)).toHaveLength(1);
    expect(sha256(delivered(spec)!)).toBe(SHORT.promptSha256);
  });

  it('S1 delivers a prompt over 65536 bytes as stdinPrompt, hash-equal', () => {
    expect(Buffer.byteLength(LONG.prompt)).toBeGreaterThan(65_536);
    const spec = buildJudgeSpec({ built: LONG, profile });
    expect(spec.args).not.toContain(LONG.prompt);
    expect(sha256(spec.stdinPrompt!)).toBe(LONG.promptSha256);
  });

  it('S2 proves tools off and an empty MCP inventory from the delivered spec', () => {
    const record = verifyRecord(buildJudgeSpec({ built: SHORT, profile }));
    expect(record.enforcement).toBe('verified');
    expect(record.toolsOff).toBe(true);
    expect(record.nativeWebDenials.length).toBeGreaterThan(0);
    expect(record.mcpInventory).toEqual([]);
    expect(record.model).toBe(profile.requestedModel);
    expect(record.effort).toBe('high');
  });

  it('S3 carries no steering, cwd, prompt file or secret', () => {
    const spec = buildJudgeSpec({ built: SHORT, profile });
    expect(spec.steerable).toBeFalsy();
    expect(spec.stdinInitial).toBeUndefined();
    expect(spec.cwd).toBeUndefined();
    expect(spec.promptFile).toBeUndefined();
    expect(spec.transportPolicy!.transport).toBe(transport);
  });

  describe('S4 negatives', () => {
    const good = () => buildJudgeSpec({ built: SHORT, profile });
    const refused = (mutate: (s: CliCommandSpec) => void, b = SHORT) => {
      const spec = clone(good());
      mutate(spec);
      return codeOf(() => assertJudgeSpec(spec, b, profile));
    };

    it('one prompt byte changed', () => {
      expect(
        refused((s) => {
          s.args = s.args.map((a) => (a === SHORT.prompt ? `${a}!` : a));
        }),
      ).toBe('prompt_not_delivered');
    });
    it('delivered prompt equals built.prompt but the claimed hash differs', () => {
      expect(refused(() => {}, { prompt: SHORT.prompt, promptSha256: 'f'.repeat(64) })).toBe(
        'prompt_not_delivered',
      );
    });
    it('prompt in argv and stdinPrompt', () => {
      expect(
        refused((s) => {
          s.stdinPrompt = SHORT.prompt;
        }),
      ).toBe('prompt_not_delivered');
    });
    it('a resolveDispatch-style prefixed prompt', () => {
      const prefixed = built(`[MCP surface]\nno servers\n\n${SHORT.prompt}`);
      const spec = buildJudgeSpec({ built: prefixed, profile });
      expect(codeOf(() => assertJudgeSpec(spec, SHORT, profile))).toBe('prompt_not_delivered');
    });
    it('stamp deleted', () => {
      expect(
        refused((s) => {
          delete s.transportPolicy;
        }),
      ).toBe('policy_unstamped');
    });
    it('stamp of another policy', () => {
      expect(
        refused((s) => {
          s.transportPolicy!.policy.model = 'other-model';
        }),
      ).toBe('policy_unstamped');
    });
    it('stamp of another transport', () => {
      expect(
        refused((s) => {
          s.transportPolicy!.transport =
            transport === 'claude-code' ? 'ollama-claude' : 'claude-code';
        }),
      ).toBe('policy_unstamped');
    });
    it('steerable true', () => {
      expect(
        refused((s) => {
          s.steerable = true;
        }),
      ).toBe('steering_present');
    });
    it('stdinInitial set', () => {
      expect(
        refused((s) => {
          s.stdinInitial = '{}';
        }),
      ).toBe('steering_present');
    });
    it('steerFlag set', () => {
      expect(
        refused((s) => {
          s.steerFlag = true;
        }),
      ).toBe('steering_present');
    });
    it('an extra --tools Bash argv', () => {
      expect(
        refused((s) => {
          s.args.push('--tools', 'Bash');
        }),
      ).toBe('raw_override');
    });
    it('an extra --model argv', () => {
      expect(
        refused((s) => {
          s.args.push('--model', 'other');
        }),
      ).toBe('raw_override');
    });
    it('an extra --mcp-config argv', () => {
      expect(
        refused((s) => {
          s.args.push('--mcp-config', 'x');
        }),
      ).toBe('mcp_not_empty');
    });
    it('the tools-off pair removed from argv', () => {
      expect(
        refused((s) => {
          const at = s.args.indexOf('--tools');
          s.args.splice(at, 2);
        }),
      ).toBe('tools_not_off');
    });
    it('command changed', () => {
      expect(
        refused((s) => {
          s.command = '/usr/bin/other';
        }),
      ).toBe('raw_override');
    });
    it('cwd set', () => {
      expect(
        refused((s) => {
          s.cwd = '/work';
        }),
      ).toBe('raw_override');
    });
    it.each([
      ['repoMirrors', []],
      ['captureFile', { containerPath: '/x', content: 'y' }],
      ['secretTokenAlias', 'ALIAS'],
      ['codexAppServer', true],
      ['sandboxToolchain', {}],
      ['planSnapshot', {}],
      ['configFiles', [{ containerPath: '/etc/x', content: 'y' }]],
      ['promptFile', { containerPath: '/p', content: 'y' }],
      ['maskAgentDefinitions', true],
      ['pastedPersonaPaths', ['a']],
    ])('a spec carrying %s is refused as spec_field', (field, value) => {
      expect(
        refused((s) => {
          (s as unknown as Record<string, unknown>)[field] = value;
        }),
      ).toBe('spec_field');
    });
    it('the keys the real adapters set are inside JUDGE_SPEC_KEYS', () => {
      for (const b of [SHORT, LONG]) {
        const keys = Object.entries(buildJudgeSpec({ built: b, profile }))
          .filter(([, v]) => v !== undefined)
          .map(([k]) => k);
        expect(JUDGE_SPEC_KEYS).toEqual(expect.arrayContaining(keys));
      }
      expect([...JUDGE_SPEC_KEYS]).toEqual([...JUDGE_SPEC_KEYS].sort());
    });
    it('a credential-shaped env value', () => {
      const name = ['CUSTOM', 'API', 'KEY'].join('_');
      const value = randomBytes(24).toString('hex');
      expect(
        refused((s) => {
          s.env[name] = value;
        }),
      ).toBe('secret_in_spec');
    });
  });
});

describe('S5 profile', () => {
  const ok = profileFor('claude-code');

  it('accepts a valid profile of each transport', () => {
    for (const t of JUDGE_TRANSPORTS) {
      const p = profileFor(t);
      expect(checkJudgeProfile(p, MAP)).toEqual({ ok: true, profile: p });
    }
  });
  it('refuses every unsupported transport', () => {
    for (const t of ['codex-exec', 'codex-app-server', 'gemini', 'antigravity', 'nope'])
      expect(checkJudgeProfile({ ...ok, transport: t }, MAP)).toEqual({
        ok: false,
        code: 'unsupported_transport',
      });
  });
  it('refuses an unknown served model', () => {
    expect(checkJudgeProfile({ ...ok, servedModel: 'not-in-map' }, MAP)).toEqual({
      ok: false,
      code: 'unknown_served_model',
    });
  });
  it.each(['cliArgs', 'envVars', 'executablePath', 'wrapperPath', 'extra'])(
    'refuses the forbidden key %s',
    (key) => {
      expect(checkJudgeProfile({ ...ok, [key]: 'x' }, MAP)).toEqual({
        ok: false,
        code: 'invalid_profile',
      });
    },
  );
  it.each([
    ['bad image id', { imageIdentity: 'sha256:abc' }],
    ['image without prefix', { imageIdentity: 'a'.repeat(64) }],
    ['bad config hash', { configSha256: 'Z'.repeat(64) }],
    ['empty string', { build: '' }],
    ['blank string', { cliVersion: '   ' }],
    ['zero timeout', { limits: { timeoutMs: 0, maxOutputBytes: 10 } }],
    ['negative output cap', { limits: { timeoutMs: 10, maxOutputBytes: -1 } }],
    ['huge timeout', { limits: { timeoutMs: 1e12, maxOutputBytes: 10 } }],
    ['huge output cap', { limits: { timeoutMs: 10, maxOutputBytes: 2 ** 40 } }],
    ['fractional timeout', { limits: { timeoutMs: 1.5, maxOutputBytes: 10 } }],
    ['unknown effort', { effort: 'turbo' }],
    ['limits extra key', { limits: { timeoutMs: 10, maxOutputBytes: 10, x: 1 } }],
  ])('refuses %s', (_name, over) => {
    expect(checkJudgeProfile({ ...ok, ...over }, MAP)).toEqual({
      ok: false,
      code: 'invalid_profile',
    });
  });
  it('refuses non-objects', () => {
    for (const v of [null, 'x', 3, []])
      expect(checkJudgeProfile(v, MAP)).toEqual({ ok: false, code: 'invalid_profile' });
  });
  it('refuses an effort the adapter has no level for', () => {
    expect(checkJudgeProfile({ ...profileFor('ollama-claude'), effort: 'xhigh' }, MAP)).toEqual({
      ok: false,
      code: 'effort_dropped',
    });
  });
  it('refuses effort none on an adapter that has an effort scale', () => {
    expect(checkJudgeProfile({ ...profileFor('claude-code'), effort: 'none' }, MAP)).toEqual({
      ok: false,
      code: 'effort_dropped',
    });
  });
  it('buildJudgeSpec refuses an effort the adapter scale lacks', () => {
    expect(
      codeOf(() =>
        buildJudgeSpec({
          built: SHORT,
          profile: { ...profileFor('ollama-claude'), effort: 'xhigh' },
        }),
      ),
    ).toBe('invalid_profile');
  });
  it('buildJudgeSpec refuses an unsupported transport and an unknown adapter', () => {
    expect(
      codeOf(() =>
        buildJudgeSpec({ built: SHORT, profile: { ...ok, transport: 'gemini' } as never }),
      ),
    ).toBe('unsupported_transport');
    expect(
      codeOf(() => buildJudgeSpec({ built: SHORT, profile: { ...ok, adapter: 'nope' } })),
    ).toBe('unsupported_transport');
  });
  it('buildJudgeSpec refuses an adapter that does not match the transport', () => {
    expect(
      codeOf(() => buildJudgeSpec({ built: SHORT, profile: { ...ok, adapter: 'ollama' } })),
    ).toBe('policy_unstamped');
  });
});

describe('S6 dispatch manifest and policy', () => {
  const profile = profileFor('claude-code');
  it('is deterministic and canonical-equal to a rebuilt copy', () => {
    const a = judgeDispatchManifest(profile, MAP);
    const b = judgeDispatchManifest(structuredClone(profile), MAP);
    expect(canonicalJson(a)).toBe(canonicalJson(b));
  });
  it('carries the profile and family map pins and parses inside a manifest', () => {
    const d = judgeDispatchManifest(profile, MAP);
    expect(d).toMatchObject({
      requestedModel: profile.requestedModel,
      cli: profile.cli,
      adapter: profile.adapter,
      cliVersion: profile.cliVersion,
      imageIdentity: profile.imageIdentity,
      build: profile.build,
      effort: 'high',
      effortSource: 'step',
      configSha256: profile.configSha256,
      familyMapVersion: MAP.version,
      familyMapSha256: MAP.sha256,
    });
    const h = 'c'.repeat(64);
    const span = {
      field: '$',
      sourceSha256: h,
      originalChars: 1,
      originalBytes: 1,
      sourceStartByte: 0,
      sourceEndByte: 1,
      excerptStartByte: 0,
      excerptEndByte: 1,
    };
    for (const dispatch of [
      d,
      judgeDispatchManifest({ ...profile, egressHash: 'e'.repeat(64) }, MAP),
    ])
      expect(
        judgeRequestManifestSchema.safeParse({
          schemaVersion: 1,
          protocolVersion: 'p1',
          rubricVersion: 'r1',
          excerptVersion: 'e1',
          sourcePromptSha256: h,
          finalPromptSha256: h,
          factsSha256: h,
          groundingSha256: h,
          mappingSha256: h,
          seed: 's',
          permutation: [{ criterionId: 'c1', requestId: 'q0001' }],
          excerpts: [{ criterionId: 'c1', sourceSha256: h, excerptSha256: h, spans: [span] }],
          artifactRef: 'artifact:a1',
          dispatch,
        }).success,
      ).toBe(true);
  });
  it('carries the egress hash when the profile has one, and no key when it has none', () => {
    const egressHash = 'e'.repeat(64);
    const withHash = judgeDispatchManifest({ ...profile, egressHash }, MAP);
    expect(withHash.egressHash).toBe(egressHash);
    expect(judgeDispatchManifest(profile, MAP)).not.toHaveProperty('egressHash');
    expect(canonicalJson(withHash)).not.toBe(canonicalJson(judgeDispatchManifest(profile, MAP)));
  });
  it('policy is exact and toolsPolicySha256 is the canonical hash of it', () => {
    const expected = {
      model: 'judge-requested-a',
      effort: 'high',
      nativeWebDenied: true,
      toolsOff: true,
      mcp: 'none',
    };
    expect(judgeTransportPolicy(profile)).toEqual(expected);
    expect(judgeToolsPolicySha256(profile)).toBe(sha256(canonicalJson(expected)));
    expect(judgeTransportPolicy({ ...profile, effort: 'none' }).effort).toBeNull();
  });
  it('toolsPolicySha256 changes when the model or effort changes', () => {
    const base = judgeToolsPolicySha256(profile);
    expect(judgeToolsPolicySha256({ ...profile, requestedModel: 'other' })).not.toBe(base);
    expect(judgeToolsPolicySha256({ ...profile, effort: 'low' })).not.toBe(base);
  });
});

describe('S7 pins', () => {
  it('pins the limits and transports', () => {
    expect(JUDGE_EXEC_LIMITS).toEqual({ timeoutMs: 300_000, maxOutputBytes: 4_194_304 });
    expect([...JUDGE_TRANSPORTS]).toEqual(['claude-code', 'ollama-claude']);
  });
  it('only the judge transports have a verified tools-off mechanism', () => {
    const verified = (t: keyof typeof TRANSPORT_MECHANISMS) => {
      const claim = TRANSPORT_MECHANISMS[t].toolsOff;
      return claim !== null && isVerifiedEvidence(claim.evidence);
    };
    for (const t of JUDGE_TRANSPORTS) expect(verified(t)).toBe(true);
    for (const t of ['codex-exec', 'codex-app-server', 'antigravity', 'gemini'] as const)
      expect(verified(t)).toBe(false);
  });
});

import { providerCredentialEnv } from '../secrets/provider-secrets.js';
import {
  hasMuseCodeDestinationOverride,
  MUSE_CODE_EFFORT_SCALE,
  normalizeCliArgsArray,
} from '@haive/shared';
import { BaseCliAdapter, dropArgsAlreadyInBase } from './base-adapter.js';
import { deliverPrompt, ProviderBuildError } from './prompt-delivery.js';
import type { CliCommandSpec, CliProviderRecord, InvokeOpts } from './types.js';

// exec help marks config/image repeatable; the other valued options accept only one value.
const SINGLE_VALUE_FLAGS = new Set([
  '--prompt-file',
  '--provider',
  '--preset',
  '--permission-profile',
  '--model',
  '--contributor-mode',
  '--reasoning-effort',
  '--base-url',
  '--workspace',
  '--worktree',
  '--worktree-base',
  '--worktree-existing',
  '--context-compaction-strategy',
  '--context-compaction-soft-threshold',
  '--context-compaction-hard-threshold',
  '--output-schema',
  '--max-model-steps',
  '--max-tool-output-bytes',
  '--session-id',
  '--approval-mode',
  '--approval-judge',
  '--sandbox-network',
]);

function execArgs(provider: CliProviderRecord, base: string[]): string[] {
  const stored = normalizeCliArgsArray(provider.cliArgs ?? []);
  const groups: { flag: string; args: string[] }[] = [];
  const last = new Map<string, number>();
  for (let i = 0; i < stored.length; i++) {
    const token = stored[i]!;
    const equal = token.indexOf('=');
    const name = equal < 0 ? token : token.slice(0, equal);
    const flag = name === '--effort' ? '--reasoning-effort' : name === '-w' ? '--worktree' : name;
    if (!SINGLE_VALUE_FLAGS.has(flag)) {
      groups.push({ flag, args: [token] });
      continue;
    }
    const value = equal < 0 ? stored[i + 1] : token.slice(equal + 1);
    const hasValue = value !== undefined && (equal >= 0 || !/^--?[A-Za-z]/.test(value));
    if (equal < 0 && hasValue) i++;
    last.set(flag, groups.length);
    groups.push({ flag, args: hasValue ? [flag, value!] : [flag] });
  }
  // Muse rejects repeated valued flags, even with different values. Base wins; stored-only
  // singleton options keep their last occurrence. The prompt is merged separately from options.
  const baseFlags = new Set(base.filter((flag) => SINGLE_VALUE_FLAGS.has(flag)));
  const kept = groups.flatMap(({ flag, args }, i) =>
    baseFlags.has(flag) || (last.has(flag) && last.get(flag) !== i) ? [] : args,
  );
  return [...dropArgsAlreadyInBase(kept, base), ...base];
}

export class MuseCodeAdapter extends BaseCliAdapter {
  readonly providerName = 'muse-code' as const;
  readonly defaultExecutable = 'muse';
  readonly supportsSubagents = false;
  readonly supportsCliAuth = true;
  readonly supportsMcp = false;
  readonly supportsPlugins = false;
  readonly defaultAuthMode = 'subscription' as const;
  readonly apiKeyEnvName = 'META_API_KEY';
  override readonly defaultEgressDomains = ['auth.meta.com'];
  readonly defaultModel = 'muse-spark-1.2';
  readonly rulesFile = 'AGENTS.md';
  readonly rulesFileMode = 'native' as const;
  override readonly effortScale = MUSE_CODE_EFFORT_SCALE;

  buildCliInvocation(
    provider: CliProviderRecord,
    prompt: string,
    opts: InvokeOpts,
  ): CliCommandSpec {
    if (
      opts.transportPolicy !== undefined ||
      opts.requireToolsOff ||
      opts.disallowedTools?.length
    ) {
      throw new ProviderBuildError(
        this.providerName,
        'Muse Code cannot enforce bounded tool or transport policies yet',
      );
    }
    if (
      hasMuseCodeDestinationOverride({
        ...provider,
        envVars: { ...provider.envVars, ...opts.extraEnv },
      })
    )
      throw new ProviderBuildError(
        this.providerName,
        'Muse Code endpoint/config overrides are not verified',
      );
    const env = providerCredentialEnv(provider, this.mergedEnv(provider, opts));
    const effort = this.resolveEffortLevel(provider, opts);
    if (effort === null)
      throw new ProviderBuildError(this.providerName, 'Unsupported Muse Code effort level');
    const delivery = deliverPrompt(prompt, {
      adapter: this.providerName,
      stdin: false,
      fileFlag: '--prompt-file',
    });
    return {
      command: this.resolveExecutable(provider),
      // Stored exec options must follow the subcommand; base values take precedence.
      args: [
        'exec',
        ...execArgs(provider, [
          '--json',
          '--model',
          provider.model ?? this.defaultModel,
          '--reasoning-effort',
          effort,
          '--approval-mode',
          'never',
          '--approval-judge',
          'off',
          '--disable-request-user-input',
          '--disable-reminders',
          ...(delivery.promptFile ? delivery.argv : []),
        ]),
        ...(delivery.promptFile ? [] : ['--', ...delivery.argv]),
      ],
      ...(delivery.promptFile ? { promptFile: delivery.promptFile } : {}),
      env,
      cwd: opts.cwd,
      outputFormat: 'muse-code-jsonl',
    };
  }
}

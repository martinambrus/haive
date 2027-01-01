import { MUSE_CODE_EFFORT_SCALE } from '@haive/shared';
import { BaseCliAdapter } from './base-adapter.js';
import { deliverPrompt, ProviderBuildError } from './prompt-delivery.js';
import type { CliCommandSpec, CliProviderRecord, InvokeOpts } from './types.js';

export class MuseCodeAdapter extends BaseCliAdapter {
  readonly providerName = 'muse-code' as const;
  readonly defaultExecutable = 'muse';
  readonly supportsSubagents = false;
  readonly supportsCliAuth = true;
  readonly supportsMcp = false;
  readonly supportsPlugins = false;
  readonly defaultAuthMode = 'subscription' as const;
  readonly apiKeyEnvName = 'META_API_KEY';
  readonly defaultModel = 'muse-spark-1.2';
  readonly rulesFile = 'AGENTS.md';
  readonly rulesFileMode = 'native' as const;
  override readonly effortScale = MUSE_CODE_EFFORT_SCALE;

  buildCliInvocation(
    provider: CliProviderRecord,
    prompt: string,
    opts: InvokeOpts,
  ): CliCommandSpec {
    if (opts.transportPolicy !== undefined || opts.disableTools || opts.disallowedTools?.length) {
      throw new ProviderBuildError(
        this.providerName,
        'Muse Code cannot enforce bounded tool or transport policies yet',
      );
    }
    const env = this.mergedEnv(provider, opts);
    if (provider.authMode === 'api_key' && !env.META_API_KEY?.trim()) {
      throw new ProviderBuildError(this.providerName, 'Muse Code API key is required');
    }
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
      // Stored exec options must follow the subcommand; the base merge retains base precedence.
      args: [
        'exec',
        ...this.mergedArgs(provider, [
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
          ...delivery.argv,
        ]),
      ],
      ...(delivery.promptFile ? { promptFile: delivery.promptFile } : {}),
      env,
      cwd: opts.cwd,
      outputFormat: 'muse-code-jsonl',
    };
  }
}

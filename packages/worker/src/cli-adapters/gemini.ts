import { BaseCliAdapter } from './base-adapter.js';
import type { CliCommandSpec, CliProviderRecord, InvokeOpts } from './types.js';
import { deliverPrompt } from './prompt-delivery.js';

/** A headless gemini run has to be told the workspace is trusted AND that its tools are
 *  pre-approved. MEASURED on 0.60.0 against a zero-token recorder: without the env var every run
 *  exits 55 before its first request ("Gemini CLI is not running in a trusted directory"); with it
 *  but no approval flag, non-interactive mode drops every tool that needs one, leaving 8 read-only
 *  tools — no `activate_skill`, `write_file`, `replace` or `run_shell_command`. `--yolo` (the flag
 *  the auth probe already passes) brings all of them back. Across the builds that can run
 *  (0.6.0-0.60.0): the trust gate exists from 0.39.1, skills reach the model from 0.26.0, and no
 *  build measured from 0.18.4 on declares the write tools without `--yolo`. */
const GEMINI_HEADLESS_ENV: Readonly<Record<string, string>> = {
  GEMINI_CLI_TRUST_WORKSPACE: 'true',
};

export class GeminiAdapter extends BaseCliAdapter {
  readonly providerName = 'gemini' as const;
  readonly defaultExecutable = 'gemini';
  readonly supportsSubagents = false;
  // Gemini is BYOK/API-key only (no subscription CLI login). Like zai, the
  // dispatcher's CLI path is gated on supportsCliAuth and assertUserAuthReady
  // short-circuits when authMode is 'api_key', so keeping this true keeps
  // gemini dispatchable without forcing a login. defaultAuthMode='api_key'
  // (below) is what removes the subscription option from the UI/API.
  readonly supportsCliAuth = true;
  readonly supportsMcp = true;
  readonly supportsPlugins = false;
  readonly defaultAuthMode = 'api_key' as const;
  readonly apiKeyEnvName = 'GEMINI_API_KEY';
  readonly defaultModel = 'gemini-2.5-pro';
  readonly rulesFile = 'GEMINI.md';
  readonly rulesFileMode = 'import' as const;
  override readonly defaultEgressDomains = [
    'generativelanguage.googleapis.com',
    'oauth2.googleapis.com',
  ];

  buildCliInvocation(
    provider: CliProviderRecord,
    prompt: string,
    opts: InvokeOpts,
  ): CliCommandSpec {
    // Over the argv cap: gemini reads piped stdin as the whole prompt, so no `-p` is passed.
    const delivery = deliverPrompt(prompt, { adapter: 'gemini', stdin: true });
    // A policy delivers only its model (`--model`, which beats env GEMINI_MODEL); effort, web, tools
    // and MCP have no verifiable mechanism on this build and are refused by resolvePolicy.
    const resolved = this.resolvePolicy('gemini', opts);
    // A policy model wins over the row's; with neither, the CLI default applies.
    const model = resolved?.model ?? provider.model;
    return {
      command: this.resolveExecutable(provider),
      geminiFamily: true,
      // JSON output mode wraps the answer in {response, stats}; exec-core
      // unwraps `response` for the step parsers and reads token usage from
      // `stats.models`. Older binaries that ignore the flag fall back to the
      // plain-text path.
      //
      // KNOWN LIMITATION (max output tokens): the Gemini CLI has no flag or env to
      // raise the model's output cap, so the API default (8192) applies and long
      // single responses truncate silently (extractGeminiJsonOutput reads no finish reason, so
      // nothing here detects it). The only lever is a settings.json
      // `modelConfigs.aliases.<alias>.modelConfig.generateContentConfig.maxOutputTokens`
      // override that must ALSO be explicitly selected — version-bound, and a wrong
      // key silently no-ops (google-gemini/gemini-cli#23081), so it is deliberately
      // NOT injected here. Mitigation is the same as for any capped CLI: keep
      // per-invocation output small (e.g. the 09_5 skill loop emits one skill per
      // call). If a large-output gemini step truncates, add the override in the
      // runtime settings.json writer and VERIFY it against the pinned CLI version.
      // Auto-compaction keeps BaseCliAdapter's autoCompactWindow=null: checked 0.6.0
      // (model.chatCompression.contextPercentageThreshold, 0.7) and 0.73.0
      // (model.compressionThreshold, 0.5 fallback; remote experiments can override).
      // These are fractions, not tokens. No scalar env/flag exists. A user-level key is
      // overridden by project settings; GEMINI_CLI_SYSTEM_SETTINGS_PATH can select a
      // private system file (trusted owner required), but Haive writes no compaction key.
      args: this.mergedArgs(provider, [
        ...(delivery.stdinPrompt === undefined ? ['-p', ...delivery.argv] : []),
        '--output-format',
        'json',
        '--yolo',
        ...(model ? ['--model', model] : []),
      ]),
      ...(delivery.stdinPrompt === undefined ? {} : { stdinPrompt: delivery.stdinPrompt }),
      env: { ...GEMINI_HEADLESS_ENV, ...this.mergedEnv(provider, opts) },
      cwd: opts.cwd,
      outputFormat: 'gemini-json',
      ...(resolved ? { transportPolicy: resolved.stamp } : {}),
    };
  }
}

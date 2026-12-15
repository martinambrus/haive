import { BaseCliAdapter } from './base-adapter.js';
import type { CliCommandSpec, CliProviderRecord, InvokeOpts } from './types.js';
import { deliverPrompt } from './prompt-delivery.js';
import { steeringUserMessageLine } from './steering.js';

export class AmpAdapter extends BaseCliAdapter {
  readonly providerName = 'amp' as const;
  readonly defaultExecutable = 'amp';
  // autoCompactWindow stays inherited null: checked 0.0.1788264042-g14606a.
  // Auto-compaction defaults to 90%; amp.internal.compactionThresholdPercent is
  // a JSON percentage setting. No scalar threshold env/flag was found. Haive already
  // passes --settings-file /etc/haive-amp-settings.json (its reject rules, built in the
  // sandbox Dockerfile), so a per-run threshold file would have to replace or merge it,
  // and workspace settings can override a custom user file anyway.
  // Plugin compactionThresholdTokens defines an agent, not a CLI config override.
  readonly supportsSubagents = false;
  // Both inspected builds (0.0.1788264042-g14606a and 0.0.1789200043-gdb3b35)
  // require EOF BEFORE result. Their completed top-level assistant end_turn is the
  // verified signal exec-core uses to close steering stdin; see steering.md.
  override readonly supportsSteering = true;
  readonly supportsCliAuth = true;
  readonly supportsMcp = false;
  readonly supportsPlugins = false;
  readonly defaultAuthMode = 'subscription' as const;
  readonly apiKeyEnvName = null;
  readonly defaultModel = null;
  readonly rulesFile = 'AGENTS.md';
  readonly rulesFileMode = 'native' as const;
  override readonly defaultEgressDomains = ['ampcode.com', '*.ampcode.com'];

  buildCliInvocation(
    provider: CliProviderRecord,
    prompt: string,
    opts: InvokeOpts,
  ): CliCommandSpec {
    if (opts.steeringMode === true) {
      return {
        command: this.resolveExecutable(provider),
        // amp's own --help: `--stream-json-input` "Read JSON Lines user messages from stdin.
        // Requires both --execute and --stream-json." It holds the session open until stdin
        // CLOSES and the assistant is done. The collector latches the forwarder on Amp's
        // completed assistant end_turn, since waiting for result here deadlocks.
        //
        // `-x` stays but carries no value: `-x, --execute [message]` takes an OPTIONAL one,
        // and bare `-x` with the message on stdin is not a new shape here — it is what this
        // adapter has shipped all along for a prompt over the argv limit (delivery.argv is
        // empty there, see the one-shot branch below).
        args: this.mergedArgs(provider, [
          '--dangerously-allow-all',
          '--settings-file',
          '/etc/haive-amp-settings.json',
          '-x',
          '--stream-json',
          '--stream-json-input',
        ]),
        env: this.mergedEnv(provider, opts),
        cwd: opts.cwd,
        outputFormat: 'claude-stream-json',
        streamJsonProvider: 'amp',
        steerable: true,
        // Unflagged, like the claude family: `steer: true` means "apply at the next
        // interruption point while the agent is busy", and at the initial message there is no
        // turn to interrupt.
        stdinInitial: steeringUserMessageLine(prompt),
        // Every LATER stdin message IS mid-turn, and amp needs the marker to queue it there
        // rather than treat it as the next turn.
        steerFlag: true,
      };
    }
    // amp's own --help: the prompt arrives "as an argument, or via stdin".
    const delivery = deliverPrompt(prompt, { adapter: 'amp', stdin: true });
    return {
      command: this.resolveExecutable(provider),
      // amp auto-promotes to execute mode when stdout is redirected, but
      // requires the prompt to arrive via `-x <message>` or stdin — a bare
      // positional is treated as the REPL's initial user message, which
      // doesn't work under non-TTY exec. `--dangerously-allow-all` mirrors
      // claude's `--dangerously-skip-permissions` so tool calls don't block.
      // `--stream-json` emits the Claude Code-compatible NDJSON stream that
      // cli-exec-queue's shared collector parses (tool-use progress + final
      // result event); plain `-x` returned empty stdout for some prompts.
      args: this.mergedArgs(provider, [
        '--dangerously-allow-all',
        // Blanket allow baked into base image so stream-json mode doesn't
        // abort on librarian/tool approval requests.
        '--settings-file',
        '/etc/haive-amp-settings.json',
        '-x',
        ...delivery.argv,
        '--stream-json',
      ]),
      env: this.mergedEnv(provider, opts),
      cwd: opts.cwd,
      outputFormat: 'claude-stream-json',
      streamJsonProvider: 'amp',
      // Set only when the prompt was too large for argv; `-x` then carries no
      // value and amp reads the message from stdin, which its --help documents.
      ...(delivery.stdinPrompt ? { stdinPrompt: delivery.stdinPrompt } : {}),
    };
  }
}

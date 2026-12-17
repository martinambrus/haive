import { CLI_PROVIDER_CATALOG } from '@haive/shared';
import { describe, expect, it } from 'vitest';
import { GeminiAdapter } from '../src/cli-adapters/gemini.js';
import type { CliProviderRecord, InvokeOpts } from '../src/cli-adapters/types.js';

const provider = (model: string | null): CliProviderRecord =>
  ({
    wrapperPath: null,
    executablePath: null,
    cliArgs: null,
    envVars: null,
    effortLevel: null,
    model,
  }) as CliProviderRecord;

const build = (model: string | null, opts: InvokeOpts = {}) =>
  new GeminiAdapter().buildCliInvocation(provider(model), 'do x', opts);

const modelFlags = (args: string[]) => args.filter((a) => a === '--model');

describe('gemini row model reaches the CLI', () => {
  it('(a) a row model yields --model <model> exactly once', () => {
    const { args } = build('gemini-row-model');
    expect(modelFlags(args)).toHaveLength(1);
    expect(args[args.indexOf('--model') + 1]).toBe('gemini-row-model');
  });

  it('(b) a row without a model passes no --model and no stamp', () => {
    const spec = build(null);
    expect(spec.args).not.toContain('--model');
    expect(spec.transportPolicy).toBeUndefined();
  });

  it('(c) a policy model beats the row model and is the one stamped', () => {
    const spec = build('gemini-row-model', {
      transportPolicy: {
        model: 'policy-model',
        effort: null,
        nativeWebDenied: false,
        toolsOff: false,
        mcp: 'inherit',
      },
    });
    expect(modelFlags(spec.args)).toHaveLength(1);
    expect(spec.args[spec.args.indexOf('--model') + 1]).toBe('policy-model');
    expect(spec.transportPolicy?.transport).toBe('gemini');
  });

  it('(d) the catalog marks gemini model-selectable', () => {
    expect(CLI_PROVIDER_CATALOG.gemini.supportsModelSelection).toBe(true);
  });
});

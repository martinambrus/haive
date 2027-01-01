import { expect, it } from 'vitest';
import { cliAdapterRegistry } from '../src/cli-adapters/registry.js';

it('shows exactly the default egress domains of every registered adapter in the provider form', async () => {
  // Load the web mirror only in this test so neither package builds the other's sources.
  const client = new URL('../../web/src/lib/api-client.ts', import.meta.url);
  const { CLI_DEFAULT_EGRESS_DOMAINS } = await import(client.href);
  const defaults: Record<string, readonly string[]> = Object.fromEntries(
    cliAdapterRegistry
      .list()
      .map((adapter) => [adapter.providerName, adapter.defaultEgressDomains]),
  );
  // A provider with no registered adapter yet (native muse-code) runs nothing, so it shows none.
  for (const name of Object.keys(CLI_DEFAULT_EGRESS_DOMAINS)) defaults[name] ??= [];
  expect(CLI_DEFAULT_EGRESS_DOMAINS).toEqual(defaults);
});

import { expect, it } from 'vitest';
import { HAIVE_MCP_SERVER_NAMES } from '@haive/shared/stats';
import { managedMcpServerNames } from '../src/sandbox/mcp-config.js';
it('reserves the shared Haive server registry except postgres', () => {
  expect(new Set(managedMcpServerNames())).toEqual(
    new Set(HAIVE_MCP_SERVER_NAMES.filter((name) => name !== 'postgres')),
  );
});

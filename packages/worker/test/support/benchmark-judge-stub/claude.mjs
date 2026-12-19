#!/usr/bin/env node
import assert from 'node:assert/strict';
const args = process.argv.slice(2);
assert.equal(args[args.indexOf('--tools') + 1], '');
assert.ok(args.includes('--strict-mcp-config'));
assert.equal(process.cwd(), '/haive/workdir');
process.stdout.write(
  JSON.stringify({ type: 'system', subtype: 'init', claude_code_version: '2.1.0' }) + '\n',
);
process.stdout.write(
  JSON.stringify({ type: 'result', subtype: 'success', result: 'offline stub judge result' }) +
    '\n',
);

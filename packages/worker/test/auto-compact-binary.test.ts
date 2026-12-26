import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { describe, expect, it } from 'vitest';

// Optional binary artifacts, gated by file presence like the installed-tool controls.
// Supply the Claude/Codex/Grok/agy executables at these ignored paths before running this
// file. They are read as bytes only: no login, auth volume, process or model call.
const claude = new URL('./fixtures/auto-compact-binaries/claude', import.meta.url);
const codex = new URL('./fixtures/auto-compact-binaries/codex', import.meta.url);
describe.skipIf(!existsSync(claude))('Claude binary auto-compact contract', () => {
  it('still reads the per-invocation environment lever', async () => {
    expect((await readFile(claude)).includes(Buffer.from('CLAUDE_CODE_AUTO_COMPACT_WINDOW'))).toBe(
      true,
    );
  });
});
describe.skipIf(!existsSync(codex))('Codex binary auto-compact contract', () => {
  it('still reads the per-invocation config lever', async () => {
    expect((await readFile(codex)).includes(Buffer.from('model_auto_compact_token_limit'))).toBe(
      true,
    );
  });
});

const grok = new URL('./fixtures/auto-compact-binaries/grok', import.meta.url);
describe.skipIf(!existsSync(grok))('Grok binary auto-compact contract', () => {
  it('still reads the per-invocation percentage environment lever', async () => {
    expect(
      (await readFile(grok)).includes(Buffer.from('GROK_AUTO_COMPACT_THRESHOLD_PERCENT')),
    ).toBe(true);
  });
});

const agy = new URL('./fixtures/auto-compact-binaries/agy', import.meta.url);
describe.skipIf(!existsSync(agy))('Antigravity binary auto-compact contract', () => {
  it('still reads the per-invocation environment lever', async () => {
    expect((await readFile(agy)).includes(Buffer.from('AGY_CLI_AUTO_COMPACT_OVERRIDE'))).toBe(true);
  });
});

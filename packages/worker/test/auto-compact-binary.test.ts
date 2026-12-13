import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { describe, expect, it } from 'vitest';

// Optional binary artifacts, gated by file presence like the installed-tool controls.
// Supply the pinned Claude/Codex executables at these ignored paths before running this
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

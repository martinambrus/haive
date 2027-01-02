import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { listFilesMatching } from '../src/step-engine/steps/onboarding/_helpers.js';
import {
  collectRepoBasenames,
  collectRepoSymbols,
  REPO_SYMBOL_CAP,
  REPO_SYMBOL_FILE_CAP,
} from '../src/step-engine/steps/onboarding/08-knowledge-acquisition.js';

vi.mock('../src/step-engine/steps/onboarding/_helpers.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/step-engine/steps/onboarding/_helpers.js')>()),
  listFilesMatching: vi.fn(),
}));

// The walker returns `readdir` order, which the FILESYSTEM decides: ext4 lists a large directory
// in hash order, so two checkouts of one tree can list it differently. Once a repo passes the
// file cap, what the scrub's collectors keep must not depend on that order. MEASURED on a real
// 18,008-file WordPress repo: its walker order and its sorted order kept different subsets.

const FIRST = 'a/alpha_helpers.php';
const LAST = 'z/omega_helpers.php';
const LISTED = [FIRST, 'm/filler.php', LAST];

describe('the scrub collectors under the file cap', () => {
  it('keeps the production scan limits', () => {
    expect(REPO_SYMBOL_CAP).toBe(40_000);
    expect(REPO_SYMBOL_FILE_CAP).toBe(4_000);
  });

  it('keep the same basenames whatever order the walker lists files in', async () => {
    vi.mocked(listFilesMatching).mockResolvedValueOnce([...LISTED]);
    const forward = await collectRepoBasenames('/repo', 1);
    vi.mocked(listFilesMatching).mockResolvedValueOnce([...LISTED].reverse());
    const reversed = await collectRepoBasenames('/repo', 1);

    expect([...reversed].sort()).toEqual([...forward].sort());
    // The cap must actually bind, or equal sets prove nothing.
    expect(forward.has('alpha_helpers.php')).toBe(true);
    expect(forward.has('omega_helpers.php')).toBe(false);
  });

  it('keep the same symbols whatever order the walker lists files in', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'scan-order-'));
    await mkdir(path.join(dir, 'a'));
    await mkdir(path.join(dir, 'z'));
    await writeFile(path.join(dir, FIRST), '<?php\nfunction alpha_invoice_builder() {}\n', 'utf8');
    await writeFile(path.join(dir, LAST), '<?php\nfunction omega_invoice_builder() {}\n', 'utf8');

    vi.mocked(listFilesMatching).mockResolvedValueOnce([...LISTED]);
    const forward = await collectRepoSymbols(dir, null, 1);
    vi.mocked(listFilesMatching).mockResolvedValueOnce([...LISTED].reverse());
    const reversed = await collectRepoSymbols(dir, null, 1);

    expect([...reversed].sort()).toEqual([...forward].sort());
    expect([...forward]).toEqual(['alpha_invoice_builder']);
  });
});

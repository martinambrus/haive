import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as fsSafe from '@haive/shared/fs-safe';
import * as scan from '../src/step-engine/steps/onboarding/_kb-scan-reads.js';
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

  afterEach(() => vi.restoreAllMocks());

  it('bounds both collectors when callers omit the caps', async () => {
    // Only names are synthetic. No production-sized tree is created or read.
    const files = Array.from({ length: REPO_SYMBOL_CAP + 2 }, (_, i) => i + '.php');
    vi.mocked(listFilesMatching).mockResolvedValueOnce(files);
    expect((await collectRepoBasenames('/repo')).size).toBe(REPO_SYMBOL_CAP + 1);
    const read = vi.spyOn(scan, 'readKbScanText').mockResolvedValue(null);
    vi.mocked(listFilesMatching).mockResolvedValueOnce(files.slice(0, REPO_SYMBOL_FILE_CAP + 1));
    await collectRepoSymbols('/repo', 'php');
    expect(read).toHaveBeenCalledTimes(REPO_SYMBOL_FILE_CAP);
  });

  it('skips a file that disappeared after listing and reads the next one', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'scan-missing-'));
    await writeFile(path.join(dir, 'later.php'), 'function invoice_builder() {}');
    vi.mocked(listFilesMatching).mockResolvedValueOnce(['gone.php', 'later.php']);
    expect([...(await collectRepoSymbols(dir, 'php'))]).toEqual(['invoice_builder']);
  });

  it('skips a proved refusal but propagates a failed verification', async () => {
    const refused = new fsSafe.PathContainmentError('link', '/repo', FIRST, 'a');
    const unknown = new fsSafe.PathContainmentError('unverifiable', '/repo', FIRST, 'a');
    vi.spyOn(fsSafe, 'readTextNoFollow')
      .mockRejectedValueOnce(refused)
      .mockRejectedValueOnce(unknown);
    await expect(scan.readKbScanText('/repo', FIRST)).resolves.toBeNull();
    await expect(scan.readKbScanText('/repo', FIRST)).rejects.toBe(unknown);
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

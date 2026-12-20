import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { expect, it, vi } from 'vitest';
import * as inventories from '../src/benchmark/cohort-inventory.js';
import {
  primeInstallation,
  installationForAdmission,
} from '../src/benchmark/installation-measurement.js';
it('refuses code changed between the CLI startup snapshot and admission without rescanning bytes', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'bench-epoch-'));
  for (const role of ['worker', 'libraries', 'module']) {
    await mkdir(path.join(root, role));
    await writeFile(path.join(root, role, 'code.js'), 'before');
  }
  const resolve = vi.spyOn(inventories, 'resolveInstallation').mockImplementation(async () => ({
    executionMode: 'source',
    worker: [{ anchor: root, rel: 'worker', logical: 'worker' }],
    libraries: [{ anchor: root, rel: 'libraries', logical: 'libraries' }],
    module: [{ anchor: root, rel: 'module', logical: 'module' }],
  }));
  const reads = vi.spyOn(inventories, 'readInventory');
  try {
    await primeInstallation();
    expect(reads).toHaveBeenCalledTimes(3);
    await installationForAdmission();
    expect(reads).toHaveBeenCalledTimes(3);
    await writeFile(path.join(root, 'worker/code.js'), 'changed while execution modules loaded');
    await expect(installationForAdmission()).rejects.toMatchObject({
      code: 'cohort_measurement_changed',
    });
    expect(reads).toHaveBeenCalledTimes(3);
  } finally {
    resolve.mockRestore();
    reads.mockRestore();
    await rm(root, { recursive: true, force: true });
  }
});

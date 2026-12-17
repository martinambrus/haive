import { describe, expect, it } from 'vitest';
import { verifyRuntimeEvidence, type RuntimeEvidence } from '../src/benchmark/runtime-evidence.js';

const id = process.env.BENCHMARK_RUNTIME_IMAGE_ID ?? '';

describe.skipIf(!process.env.BENCHMARK_RUNTIME_IMAGE_ID)(
  'runtime evidence against local Docker',
  () => {
    const make = (imageId: string): RuntimeEvidence => ({
      version: 's4b-runtime-evidence-v1',
      preparationImageId: imageId,
      verificationImageId: imageId,
      toolchain: null,
    });
    it('verifies an already-present image with the default inspector', async () => {
      await expect(verifyRuntimeEvidence(make(id))).resolves.toEqual([id]);
    });
    it('refuses the same ID with one hex digit flipped', async () => {
      const last = id.at(-1) === '0' ? '1' : '0';
      await expect(verifyRuntimeEvidence(make(`${id.slice(0, -1)}${last}`))).rejects.toThrow(
        /not present|differs/,
      );
    });
  },
);

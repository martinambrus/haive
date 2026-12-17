import { defineConfig } from 'vitest/config';

export default defineConfig({
  // Pack round-trip tests take ~0.5 s locally and over 5 s on a slow CI runner; a hung test still fails, later.
  test: { testTimeout: 20_000 },
});

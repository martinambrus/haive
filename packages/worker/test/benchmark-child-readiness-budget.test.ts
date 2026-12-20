import { readFile } from 'node:fs/promises';
import { expect, it } from 'vitest';
import { OBSERVATION_PORT_TIMEOUTS } from '../src/benchmark/observation-port.js';

it.each(['benchmark-runtime-db.test.ts', 'benchmark-observation-exec-docker.test.ts'])(
  '%s gives the real scanning child the production ready budget',
  async (file) => {
    const source = await readFile(new URL(file, import.meta.url), 'utf8');
    const ready = source.match(/readyMs: ([\d_]+)/);
    expect(Number(ready?.[1]?.replaceAll('_', ''))).toBe(OBSERVATION_PORT_TIMEOUTS.childReadyMs);
  },
);

import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { drive, quiet, reached } from './support/real-io.js';

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

describe('real-io helpers', () => {
  it('fails at the deadline of its clock while the fake clock stands still', async () => {
    // A stepping clock: each read is 10 ms later, so the 50 ms deadline passes after a few turns
    // without any real time having to expire.
    const stepping = () => {
      let t = 0;
      return () => (t += 10);
    };
    await expect(reached(() => false, { deadlineMs: 50, now: stepping() })).rejects.toThrow(
      'the awaited point was never reached',
    );
    await expect(
      drive(new Promise<void>(() => undefined), { deadlineMs: 50, now: stepping() }),
    ).rejects.toThrow('the promise never settled');
    let n = 0;
    await expect(quiet(() => n++, 5, { deadlineMs: 50, now: stepping() })).rejects.toThrow(
      'the activity never went quiet',
    );
  });

  it('passes once real file io has completed', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'real-io-'));
    const file = path.join(dir, 'x');
    let wrote = false;
    const writing = writeFile(file, 'x').then(() => (wrote = true));
    await reached(() => wrote);
    await expect(drive(writing)).resolves.toBe(true);
    await quiet(() => 0, 3);
    await rm(dir, { recursive: true, force: true });
  });
});

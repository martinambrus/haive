import { describe, expect, it } from 'vitest';
import { withProjectStateTurn } from './turn.js';

const ID = '0aa63cbf-b9da-4ddc-93a4-3a6f4c2d0b11';
const OTHER = '6f1d2c34-5e6a-4b7c-8d9e-0f1a2b3c4d5e';

/** A turn held open until `release`, recording when it began and ended. */
function held(log: string[], name: string, id: string) {
  let release!: () => void;
  const released = new Promise<void>((resolve) => (release = resolve));
  const done = withProjectStateTurn(id, async () => {
    log.push(`${name} in`);
    await released;
    log.push(`${name} out`);
    return name;
  });
  return { release, done };
}
const tick = () => new Promise<void>((resolve) => setImmediate(resolve));

describe('project state turn', () => {
  it('runs one repository in arrival order, whatever the id spelling', async () => {
    const log: string[] = [];
    const a = held(log, 'a', ID);
    const b = held(log, 'b', ID.toUpperCase());
    const c = held(log, 'c', ID.replaceAll('-', ''));
    await tick();
    expect(log).toEqual(['a in']);
    a.release();
    await a.done;
    await tick();
    expect(log).toEqual(['a in', 'a out', 'b in']);
    b.release();
    c.release();
    expect(await Promise.all([b.done, c.done])).toEqual(['b', 'c']);
    expect(log).toEqual(['a in', 'a out', 'b in', 'b out', 'c in', 'c out']);
  });

  it('does not make another repository wait', async () => {
    const log: string[] = [];
    const a = held(log, 'a', ID);
    const b = held(log, 'b', OTHER);
    await tick();
    expect(log).toEqual(['a in', 'b in']);
    a.release();
    b.release();
    await Promise.all([a.done, b.done]);
  });

  it('hands the next turn over after one that threw, and keeps the error its own', async () => {
    const failed = withProjectStateTurn(ID, async () => {
      throw new Error('boom');
    });
    const next = withProjectStateTurn(ID, async () => 'ran');
    await expect(failed).rejects.toThrow('boom');
    expect(await next).toBe('ran');
    expect(await withProjectStateTurn(ID, async () => 'again')).toBe('again');
  });
});

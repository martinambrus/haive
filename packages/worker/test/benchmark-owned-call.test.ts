import { randomBytes, randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EgressRefusal } from '../src/benchmark/egress-refusal.js';
import {
  OWNED_CALL_COMMAND_TIMEOUT_MS,
  ownedCall,
  type OwnedCall,
} from '../src/benchmark/owned-call.js';
import {
  ResourceJournal,
  ownershipLabels,
  resolveIdentity,
  type DockerPort,
} from '../src/benchmark/resource-owner.js';
import { OWNED_LOCAL_DEADLINE_MS } from '../src/sandbox/owned-container.js';
import { FakeEgressDocker } from './support/benchmark-egress-fake-docker.js';

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

const flush = () => vi.advanceTimersByTimeAsync(0);
const hex = (n = 16) => randomBytes(n).toString('hex');

function world() {
  const identity = resolveIdentity(
    { owner: 't867p5-test', experiment: randomUUID(), observation: randomUUID() },
    'live_a',
  );
  const journal = new ResourceJournal(identity);
  const fake = new FakeEgressDocker();
  const call = (extra: Partial<Parameters<typeof ownedCall>[0]> = {}): OwnedCall =>
    ownedCall({ docker: fake.port, journal, ...extra });
  /** A labelled container the fake knows, journalled as created. */
  const container = async (role: string): Promise<{ name: string; id: string }> => {
    const name = `${identity.installId}-${role}-${hex(8)}`;
    await journal.intend('container', name, role);
    const labels = Object.entries(ownershipLabels(identity, role)).flatMap(([k, v]) => [
      '--label',
      `${k}=${v}`,
    ]);
    const r = await fake.port(['create', '--name', name, ...labels, 'img']);
    const id = r.stdout.trim();
    await journal.created(name, id);
    return { name, id };
  };
  return { identity, journal, fake, call, container };
}

const caught = (p: Promise<unknown>): Promise<unknown> =>
  p.then(
    () => undefined,
    (e: unknown) => e,
  );

describe('ownedCall docker and stage', () => {
  it('pins the production defaults', () => {
    expect(OWNED_CALL_COMMAND_TIMEOUT_MS).toBe(30_000);
    expect(OWNED_LOCAL_DEADLINE_MS).toBe(120_000);
  });

  it('gives up on a hanging docker call at the default command timeout', async () => {
    const w = world();
    w.fake.hooks.push({ match: (a) => a[0] === 'ps', action: 'hang' });
    const c = w.call();
    const p = c.docker(['ps']);
    await flush();
    expect(w.fake.calls).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(OWNED_CALL_COMMAND_TIMEOUT_MS);
    await expect(p).resolves.toMatchObject({ timedOut: true, exitCode: null });
    c.end();
  });

  it('passes opts through and caps the call timeout at the command timeout', async () => {
    const w = world();
    const c = w.call({ limits: { commandTimeoutMs: 500 } });
    await c.docker(['ps'], { timeoutMs: 9_999, env: { A: 'b' } });
    expect(w.fake.callOpts[0]).toEqual({ timeoutMs: 500, env: { A: 'b' } });
    c.end();
  });

  it('stage returns the value and rethrows its own error unchanged', async () => {
    const w = world();
    const c = w.call();
    await expect(c.stage(async () => 7)).resolves.toBe(7);
    const own = new Error('mine');
    expect(await caught(c.stage(() => Promise.reject(own)))).toBe(own);
    c.end();
  });

  it('stops a stage that never settles at totalMs with egress_deadline total', async () => {
    const w = world();
    const c = w.call({ limits: { totalMs: 5_000 } });
    let started = false;
    const p = caught(
      c.stage(() => {
        started = true;
        return new Promise<never>(() => undefined);
      }),
    );
    await flush();
    expect(started).toBe(true);
    await vi.advanceTimersByTimeAsync(5_000);
    const e = (await p) as EgressRefusal;
    expect(e).toBeInstanceOf(EgressRefusal);
    expect([e.code, e.detail]).toEqual(['egress_deadline', 'total']);
    c.end();
  });

  it('stops on the caller signal with detail aborted, also when already aborted', async () => {
    const w = world();
    const ac = new AbortController();
    const c = w.call({ signal: ac.signal });
    const p = caught(c.stage(() => new Promise<never>(() => undefined)));
    await flush();
    ac.abort();
    const e = (await p) as EgressRefusal;
    expect([e.code, e.detail]).toEqual(['egress_deadline', 'aborted']);
    c.end();

    const pre = new AbortController();
    pre.abort();
    const d = w.call({ signal: pre.signal });
    let ran = false;
    const e2 = (await caught(
      d.stage(async () => {
        ran = true;
      }),
    )) as EgressRefusal;
    expect(ran).toBe(false);
    expect(e2.detail).toBe('aborted');
    d.end();
  });

  it('after the stop fired, stage throws the stop reason first and docker refuses without a call', async () => {
    const w = world();
    const c = w.call({ limits: { totalMs: 100 } });
    await vi.advanceTimersByTimeAsync(100);
    let ran = false;
    const e = (await caught(
      c.stage(async () => {
        ran = true;
      }),
    )) as EgressRefusal;
    expect(ran).toBe(false);
    expect(e.detail).toBe('total');
    expect(await caught(c.docker(['ps']))).toBe(e);
    expect(w.fake.calls).toHaveLength(0);
    c.end();
  });

  it('end clears the total timer and the signal listener', async () => {
    const w = world();
    const ac = new AbortController();
    const c = w.call({ signal: ac.signal });
    expect(vi.getTimerCount()).toBe(1);
    c.end();
    expect(vi.getTimerCount()).toBe(0);
    ac.abort();
    await expect(c.stage(async () => 'still fine')).resolves.toBe('still fine');
  });
});

describe('ownedCall own, freeze and teardown', () => {
  it('own() holds only docker entries journalled after the call started, read lazily', async () => {
    const w = world();
    const before = await w.container('before');
    await w.journal.intend('database', 'a-db', 'core');
    const c = w.call();
    expect(c.own()).toEqual([]);
    await w.journal.intend('container', 'late-intent', 'x');
    await w.journal.intend('network', 'net-a', 'x');
    await w.journal.intend('volume', 'vol-a', 'x');
    await w.journal.intend('role', 'a-role', 'x');
    const names = c.own().map((e) => e.name);
    expect(names).toEqual(['late-intent', 'net-a', 'vol-a']);
    expect(names).not.toContain(before.name);
    // the id is the journal's: a name-only entry stays name-only, a created one carries it
    expect(c.own()[0]!.id).toBeUndefined();
    await w.journal.created('late-intent', 'f'.repeat(64));
    expect(c.own()[0]).toMatchObject({ status: 'created', id: 'f'.repeat(64) });
    c.end();
  });

  it('teardown removes this call own container by exact id, once, and leaves the earlier one', async () => {
    const w = world();
    const foreign = await w.container('foreign');
    const c = w.call();
    const mine = await w.container('mine');
    const first = c.teardown();
    expect(c.teardown()).toBe(first);
    const result = await first;
    expect(result).toEqual({ status: 'verified-absent', removed: [mine.name], unverified: [] });
    const rms = w.fake.calls.filter((a) => a[0] === 'rm');
    expect(rms).toEqual([['rm', '-f', '-v', mine.id]]);
    expect(w.fake.containers.map((x) => x.id)).toEqual([foreign.id]);
    const calls = w.fake.calls.length;
    await c.teardown();
    expect(w.fake.calls).toHaveLength(calls);
    c.end();
  });

  it('teardown waits for a call the race gave up on before it lists, and removes what it made', async () => {
    const w = world();
    const c = w.call({ limits: { commandTimeoutMs: 1_000 } });
    const name = `${w.identity.installId}-late-${hex(8)}`;
    await w.journal.intend('container', name, 'late');
    const labels = Object.entries(ownershipLabels(w.identity, 'late')).flatMap(([k, v]) => [
      '--label',
      `${k}=${v}`,
    ]);
    const hook = { match: (a: string[]) => a[0] === 'create', action: 'late' as const };
    w.fake.hooks.push(hook);
    const given = c.docker(['create', '--name', name, ...labels, 'img']);
    await flush();
    await vi.advanceTimersByTimeAsync(1_000);
    await expect(given).resolves.toMatchObject({ timedOut: true });
    expect(w.fake.containers).toHaveLength(0);

    const torn = c.teardown();
    await flush();
    expect(w.fake.calls.filter((a) => a[0] === 'ps')).toHaveLength(0);
    (hook as { release?: () => void }).release!();
    const result = await torn;
    expect(result.status).toBe('verified-absent');
    expect(w.fake.calls.filter((a) => a[0] === 'ps').length).toBeGreaterThan(0);
    expect(w.fake.isEmpty()).toBe(true);
    c.end();
  });

  it('settled stays pending while a call the race gave up on is unsettled', async () => {
    const w = world();
    const c = w.call({ limits: { commandTimeoutMs: 1_000 } });
    await expect(c.settled()).resolves.toBeUndefined();
    const hook = { match: (a: string[]) => a[0] === 'create', action: 'late' as const };
    w.fake.hooks.push(hook);
    const given = c.docker(['create', '--name', `${w.identity.installId}-x-${hex(8)}`, 'img']);
    await flush();
    await vi.advanceTimersByTimeAsync(1_000);
    await expect(given).resolves.toMatchObject({ timedOut: true });
    let done = false;
    void c.settled().then(() => {
      done = true;
    });
    await flush();
    expect(done).toBe(false);
    (hook as { release?: () => void }).release!();
    await flush();
    expect(done).toBe(true);
    c.end();
  });

  it('freeze snapshots the names now: a later entry of other code is never touched', async () => {
    const w = world();
    const c = w.call();
    const mine = await w.container('mine');
    const freeze = c.freeze();
    const other = await w.container('other');
    const first = freeze();
    expect(freeze()).toBe(first);
    const result = await first;
    expect(result.removed).toEqual([mine.name]);
    expect(w.fake.containers.map((x) => x.id)).toEqual([other.id]);
    expect(w.journal.entries().find((e) => e.name === other.name)?.status).toBe('created');
    const calls = w.fake.calls.length;
    await freeze();
    expect(w.fake.calls).toHaveLength(calls);
    c.end();
  });

  it('a hanging rm gives egress_cleanup_unverified within the cleanup limits', async () => {
    const w = world();
    const c = w.call({ limits: { cleanup: { commandTimeoutMs: 1_000, totalMs: 10_000 } } });
    await w.container('mine');
    w.fake.hooks.push({ match: (a) => a[0] === 'rm', action: 'hang' });
    const p = c.teardown();
    await flush();
    expect(w.fake.calls.some((a) => a[0] === 'rm')).toBe(true);
    await vi.advanceTimersByTimeAsync(2_000);
    const result = await p;
    expect(result.status).toBe('egress_cleanup_unverified');
    expect(result.unverified).toHaveLength(1);
    c.end();
  });
});

describe('ownedCall journal reads', () => {
  it('reads the journal through the port it was given', async () => {
    const w = world();
    const calls: string[][] = [];
    const spy: DockerPort = async (args, opts) => {
      calls.push(args);
      return w.fake.port(args, opts);
    };
    const c = ownedCall({ docker: spy, journal: w.journal });
    await w.container('mine');
    await c.teardown();
    expect(calls.some((a) => a[0] === 'ps')).toBe(true);
    c.end();
  });
});

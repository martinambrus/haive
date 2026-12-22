import { randomBytes } from 'node:crypto';
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_SOURCE_ANCHOR,
  VERIFIER_UNWIRED_RECORD,
} from '../src/benchmark/contestant-composition.js';
import { INSTALLATION_ROOT } from '../src/benchmark/cohort-inventory.js';
import { ResourceJournal } from '../src/benchmark/resource-owner.js';
import type { ObservationEvidence } from '../src/benchmark/run.js';
import { openRunBundle, RUN_MEMBER } from '../src/benchmark/run-bundle.js';
import { parseVerifierEvidence } from '../src/benchmark/verifier-evidence.js';
import { removeTempDirs } from './support/benchmark-bench-support.js';
import { cleanupAll } from './support/benchmark-verify-kit.js';
import { drive, pump, reached } from './support/real-io.js';
import {
  ANSWER,
  FIXED_APP,
  TIMEOUTS,
  gradeThroughReplay,
  implementExample,
  verificationWorld,
  type VerificationWorld,
  type WorldOptions,
} from './support/benchmark-verification-world.js';

beforeAll(async () => {
  await implementExample();
});
beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(async () => {
  vi.useRealTimers();
  await cleanupAll();
  removeTempDirs();
});
afterAll(removeTempDirs);

const hex = (n = 16) => randomBytes(n).toString('hex');
/** Real file io and the fake clock: no fake time passes. */
const go = <T>(p: Promise<T>) => drive(p, { deadlineMs: 60_000 });

async function proven(w: VerificationWorld) {
  const out = await go(w.port.prove!(w.req, {}));
  if (!out.ok) throw new Error(`prove refused: ${out.code}`);
  return out.proof;
}
/** prove, execute, release. */
async function run(w: VerificationWorld): Promise<ObservationEvidence> {
  const proof = await proven(w);
  const ev = await go(w.port.execute(w.req, { proof }));
  await go(proof.release());
  return ev;
}
const evidenceOf = (ev: ObservationEvidence) => parseVerifierEvidence(ev.verifierEvidence!)!;
const scopeDirOf = (w: VerificationWorld): string => {
  const [name] = readdirSync(w.scopes);
  return path.join(w.scopes, name!);
};
const keepsAnswerAndCandidate = (ev: ObservationEvidence) => {
  expect(ev.answer).toEqual(Buffer.from(ANSWER));
  expect([...ev.candidate!.blobs.values()]).toEqual([Buffer.from(FIXED_APP)]);
  expect(ev.candidate!.result.files.some((f) => f.path === 'src/App.php')).toBe(true);
};
const gradeOf = async (w: VerificationWorld, ev: ObservationEvidence) =>
  (await go(gradeThroughReplay(w, ev))).result.grade;
const clean = (w: VerificationWorld) => {
  expect(readdirSync(w.scopes)).toEqual([]);
  expect(w.egress.isEmpty()).toBe(true);
  expect(w.verify.table.size).toBe(0);
};

describe('1 ok', () => {
  it('measures recorded sources at the same installation root contestant prepare inspects', () => {
    expect(INSTALLATION_ROOT).toBe(DEFAULT_SOURCE_ANCHOR);
    expect(INSTALLATION_ROOT).toBe(path.resolve(import.meta.dirname, '../../..'));
  });

  it('writes members that replay grades as the plan expects', async () => {
    const w = await verificationWorld({ reference: true });
    const ev = await run(w);
    expect('incomplete' in ev).toBe(false);
    keepsAnswerAndCandidate(ev);
    expect(evidenceOf(ev)).toMatchObject({
      verdict: 'ok',
      reason: null,
      candidateFaults: 0,
      canary: { status: 'passed', reason: null },
      planSha256: w.planSha256,
    });
    expect(ev.verifier).not.toEqual(Buffer.from(VERIFIER_UNWIRED_RECORD));
    const { result, bundle } = await go(gradeThroughReplay(w, ev));
    expect(result.status).toBe('appended');
    expect(result.grade.status).toBe('graded');
    const view = openRunBundle(bundle);
    expect(await view.answer()).toEqual(Buffer.from(ANSWER));
    expect(await view.mutationManifest()).not.toBeNull();
    expect(await view.verifier()).toEqual(ev.verifier);
    expect(await view.verifierEvidence()).toEqual(ev.verifierEvidence);
    for (const name of [
      RUN_MEMBER.answer,
      RUN_MEMBER.mutationManifest,
      RUN_MEMBER.verifier,
      RUN_MEMBER.verifierEvidence,
    ])
      expect(view.isComplete(name)).toBe(true);
    clean(w);
  });
});

describe('2 candidate fault', () => {
  it('after a passing canary grades failed, below the ok run', async () => {
    const w = await verificationWorld({ reference: true });
    w.verify.script = [{}, { exit: 255, report: null }];
    const ev = await run(w);
    keepsAnswerAndCandidate(ev);
    expect(evidenceOf(ev)).toMatchObject({
      verdict: 'ok',
      candidateFaults: 1,
      canary: { status: 'passed', reason: null },
    });
    const faulted = await gradeOf(w, ev);
    expect(faulted.status).toBe('graded');
    const good = await verificationWorld({ reference: true });
    const ok = await gradeOf(good, await run(good));
    expect(ok.status).toBe('graded');
    expect(faulted.score!).toBeLessThan(ok.score!);
    clean(w);
  });

  it('the same fault without a reference grades unavailable', async () => {
    const w = await verificationWorld();
    w.verify.script = [{}, { exit: 255, report: null }];
    const ev = await run(w);
    keepsAnswerAndCandidate(ev);
    expect(evidenceOf(ev)).toMatchObject({
      verdict: 'ok',
      candidateFaults: 0,
      canary: { status: 'absent' },
    });
    expect((await gradeOf(w, ev)).status).toBe('unavailable');
  });
});

describe('3 harness fault', () => {
  it('a failing listing grades unavailable and keeps the answer and candidate members', async () => {
    const w = await verificationWorld();
    w.verify.script = [{ onStart: () => void (w.verify.failListing = true) }];
    const proof = await proven(w);
    const ev = await go(w.port.execute(w.req, { proof }));
    expect(ev.verifier ?? null).toBeNull();
    expect(evidenceOf(ev)).toMatchObject({ verdict: 'unavailable', reason: 'cleanup_unverified' });
    keepsAnswerAndCandidate(ev);
    const { result, bundle } = await go(gradeThroughReplay(w, ev));
    expect(result.grade.status).toBe('unavailable');
    const view = openRunBundle(bundle);
    expect(await view.answer()).toEqual(Buffer.from(ANSWER));
    expect(await view.mutationManifest()).not.toBeNull();
    expect(await view.verifier()).toBeNull();
    // The containers could not be proven gone: the scope keeps them until its own cleanup can list.
    expect(w.verify.table.size).toBeGreaterThan(0);
    w.verify.failListing = false;
    await go(proof.release());
    clean(w);
  });
});

describe('4 verification that hangs or throws', () => {
  const lostOnlyTheVerifier = async (w: VerificationWorld, ev: ObservationEvidence) => {
    expect(ev.verifier ?? null).toBeNull();
    expect(evidenceOf(ev)).toMatchObject({ verdict: 'unavailable', reason: 'verification_failed' });
    keepsAnswerAndCandidate(ev);
    expect('incomplete' in ev).toBe(false);
    const { result, bundle } = await go(gradeThroughReplay(w, ev));
    expect(result.grade.status).toBe('unavailable');
    const view = openRunBundle(bundle);
    expect(await view.answer()).toEqual(Buffer.from(ANSWER));
    expect(await view.mutationManifest()).not.toBeNull();
    expect(view.isComplete(RUN_MEMBER.verifierEvidence)).toBe(true);
  };

  it('a hang past verifyMs loses only the verifier; the abandoned work is waited for and its containers removed', async () => {
    const w = await verificationWorld();
    w.verify.script = [{ hang: true }];
    // The abandoned work's own cleanup is held here, so the scope's release has something to wait for.
    w.closeRmGate();
    const proof = await proven(w);
    let state: 'pending' | 'done' = 'pending';
    const call = w.port.execute(w.req, { proof });
    void call.then(() => (state = 'done'));
    // The hang itself, not only the `run` call: the fake creates the container after real file io, and a
    // deadline that fires first leaves the cleanup nothing to remove, so `rm` never comes.
    await reached(() => [...w.verify.table.values()].some((b) => b.release !== undefined));
    await vi.advanceTimersByTimeAsync(TIMEOUTS.verifyMs - 1);
    await pump(20);
    expect(state).toBe('pending');
    await vi.advanceTimersByTimeAsync(1);
    const ev = await go(call);
    await lostOnlyTheVerifier(w, ev);
    // The role-filtered cleanup of the abandoned work is what is removing the verify container.
    await reached(() => w.rmWaiting() > 0);
    const verifyIds = [...w.verify.table.values()].map((b) => b.id);
    expect(verifyIds).toHaveLength(1);
    await pump(40);
    const seen = w.dockerCalls();
    const releasing = proof.release();
    let released = false;
    void releasing.then(() => (released = true));
    await pump(200);
    // The scope's own cleanup has not touched docker while the abandoned work is still running.
    expect(w.dockerCalls()).toBe(seen);
    expect(released).toBe(false);
    expect(w.egress.isEmpty()).toBe(false);
    w.openRmGate();
    await go(releasing);
    clean(w);
    const scope = w.finishes[0]!.scope!;
    expect(scope.journal.entries().every((e) => e.status === 'removed')).toBe(true);
    expect(w.verify.calls.some((c) => c[0] === 'rm' && c.at(-1) === verifyIds[0])).toBe(true);
    expect(w.egress.calls.some((c) => c.includes(verifyIds[0]!))).toBe(false);
  });

  it('work that ignores the abort stays tracked: the scope release waits for it', async () => {
    const w = await verificationWorld({ reference: true });
    w.holdVerifyRestore();
    const proof = await proven(w);
    const call = w.port.execute(w.req, { proof });
    await reached(() => w.restoreWaiting() > 0);
    await vi.advanceTimersByTimeAsync(TIMEOUTS.verifyMs);
    const ev = await go(call);
    await lostOnlyTheVerifier(w, ev);
    await pump(40);
    const seen = w.dockerCalls();
    const releasing = proof.release();
    let released = false;
    void releasing.then(() => (released = true));
    await pump(200);
    expect(w.dockerCalls()).toBe(seen);
    expect(released).toBe(false);
    w.openVerifyRestore();
    await go(releasing);
    clean(w);
  });

  it('a run abort during verification stops it and keeps the paid answer and the candidate', async () => {
    const w = await verificationWorld();
    w.verify.script = [{ hang: true }];
    const proof = await proven(w);
    const ctl = new AbortController();
    const call = w.port.execute(w.req, { proof, signal: ctl.signal });
    await reached(() => w.verify.runs === 1 && w.verify.table.size === 1);
    ctl.abort();
    const ev = await go(call);
    await lostOnlyTheVerifier(w, ev);
    // The fake run ignores the abort, so the given-up work holds the release for its bound only.
    const armed = vi.getTimerCount();
    const releasing = proof.release();
    await reached(() => vi.getTimerCount() > armed);
    await vi.advanceTimersByTimeAsync(TIMEOUTS.releaseMs);
    await go(releasing);
    clean(w);
  });

  it('a verification that throws loses only the verifier', async () => {
    const w = await verificationWorld({ reference: true, verifyRestoreFails: true });
    const ev = await run(w);
    await lostOnlyTheVerifier(w, ev);
    expect(w.verify.runs).toBe(0);
    clean(w);
  });
});

describe('5 refused before any spend', () => {
  const cases: [string, WorldOptions, string][] = [
    ['a missing verification section', { pack: { section: 'drop' } }, 'prepare_failed'],
    [
      'an invalid plan',
      { pack: { section: { replace: { plan: { nope: 1 }, reference: null } } } },
      'prepare_failed',
    ],
    [
      'plan.image != cohort.images.verifier',
      {
        cohort: (c) => {
          c.images.verifier = `sha256:${hex(32)}`;
        },
      },
      'image_mismatch',
    ],
    [
      'plan.image != inputs.runtime.image',
      { pack: { runtimeImage: `sha256:${hex(32)}` } },
      'prepare_failed',
    ],
    ['an image not present locally', { imageAbsent: true }, 'prepare_failed'],
    [
      'a vendor tree with another hash',
      { mutateVendor: (dir) => writeFileSync(path.join(dir, 'extra.php'), `<?php // ${hex(4)}`) },
      'prepare_failed',
    ],
    ['hidden texts != key.tests.hidden', { pack: { flipHiddenByte: true } }, 'prepare_failed'],
    [
      'cohort.implementation.verifierHash != the plan identity',
      {
        cohort: (c) => {
          c.implementation.verifierHash = hex(32);
        },
      },
      'prepare_failed',
    ],
  ];

  it('the unmodified world proves (the refusals below are not vacuous)', async () => {
    const w = await verificationWorld();
    const proof = await proven(w);
    expect(w.broker.acquires).toBe(1);
    await go(proof.release());
    clean(w);
  });

  it.each(cases)('%s', async (_name, options, code) => {
    const w = await verificationWorld(options);
    const out = await go(w.port.prove!(w.req, {}));
    expect(out).toEqual({ ok: false, code });
    expect(w.egress.created).toEqual([]);
    expect(w.broker.acquires).toBe(0);
    expect(w.broker.finishCalls).toEqual([]);
    expect(w.verify.calls).toEqual([]);
    expect(w.childCalls).toEqual([]);
    expect(readdirSync(w.scopes)).toEqual([]);
  });
});

describe('6 journal', () => {
  it('verify containers are journalled under role verify; the scope keeps everything else until its release', async () => {
    const w = await verificationWorld({ reference: true });
    const proof = await proven(w);
    const ev = await go(w.port.execute(w.req, { proof }));
    expect(evidenceOf(ev).verdict).toBe('ok');
    await pump(20);
    const scope = w.finishes[0]!.scope!;
    const entries = scope.journal.entries();
    const verify = entries.filter((e) => e.role === 'verify');
    expect(verify.length).toBeGreaterThan(0);
    expect(verify.every((e) => e.kind === 'container' && e.status === 'removed')).toBe(true);
    const rest = entries.filter((e) => e.role !== 'verify');
    expect(rest.some((e) => e.kind === 'network')).toBe(true);
    expect(rest.some((e) => e.kind === 'container' && e.role === 'gateway')).toBe(true);
    expect(rest.some((e) => e.status === 'removed')).toBe(false);
    expect(w.egress.networks.length).toBeGreaterThan(0);
    expect(w.egress.containers.length).toBeGreaterThan(0);
    expect(w.verify.table.size).toBe(0);
    // Each fake was asked only about its own objects.
    const verifyNames = verify.map((e) => e.name);
    expect(w.egress.calls.flat().some((a) => verifyNames.some((n) => a.includes(n)))).toBe(false);
    const restNames = rest.map((e) => e.name);
    expect(w.verify.calls.flat().some((a) => restNames.some((n) => a.includes(n)))).toBe(false);
    // A recovered journal still lists every entry, the unremoved ones included.
    const onDisk = JSON.parse(readFileSync(path.join(scopeDirOf(w), 'journal.json'), 'utf8'));
    const recovered = ResourceJournal.restore(scope.journal.identity, onDisk);
    expect(recovered.entries()).toEqual(entries);
    expect(recovered.entries().filter((e) => e.status !== 'removed')).toEqual(
      entries.filter((e) => e.status !== 'removed'),
    );
    await go(proof.release());
    clean(w);
    expect(scope.journal.entries().every((e) => e.status === 'removed')).toBe(true);
  });
});

describe('7 duration', () => {
  it('a verification that advances the clock leaves durationMs at the model span', async () => {
    const w = await verificationWorld({ reference: true, modelMs: 1234 });
    w.verify.script = [{ onStart: () => w.advanceClock(9_000_000) }];
    const ev = await run(w);
    expect(evidenceOf(ev).verdict).toBe('ok');
    expect(w.verify.runs).toBeGreaterThan(0);
    expect(ev.durationMs).toBe(1234);
  });
});

describe('8 verification not wired', () => {
  it('keeps the 5c-1 members: the unwired record, incomplete, no evidence', async () => {
    const w = await verificationWorld({ unwired: true });
    const ev = await run(w);
    expect(ev.verifier).toEqual(Buffer.from(VERIFIER_UNWIRED_RECORD));
    expect(ev.incomplete).toEqual([RUN_MEMBER.verifier]);
    expect('verifierEvidence' in ev).toBe(false);
    keepsAnswerAndCandidate(ev);
    expect(w.verify.calls).toEqual([]);
    await expect(go(gradeThroughReplay(w, ev))).rejects.toMatchObject({
      code: 'artifact_incomplete',
    });
  });
});

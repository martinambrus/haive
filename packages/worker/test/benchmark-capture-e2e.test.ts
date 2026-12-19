import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Socket } from 'node:net';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

const services = vi.hoisted(() => ({
  database: vi.fn(() => {
    throw new Error('Forbidden database');
  }),
  redis: vi.fn(() => {
    throw new Error('Forbidden Redis');
  }),
  executor: vi.fn(() => {
    throw new Error('Forbidden model executor');
  }),
  boot: vi.fn(() => {
    throw new Error('Forbidden worker boot import');
  }),
}));
vi.mock('postgres', () => ({ default: services.database }));
vi.mock('ioredis', () => ({ default: services.redis, Redis: services.redis }));
vi.mock('../src/index.js', () => services.boot());
vi.mock('../src/bootstrap.js', () => services.boot());
vi.mock('../src/queues/cli-exec/exec-core.js', () => ({
  executeByKind: services.executor,
  executeCliSpec: services.executor,
}));

import { canonicalJson, validatePack } from '@haive/module-benchmarks/pack-codec';
import { checkPackCaptureReadiness } from '@haive/module-benchmarks/pack-admission';
import type { Pack } from '@haive/module-benchmarks/contracts';
import {
  runCapture,
  type CaptureDeps,
  type CaptureRequest,
} from '../src/benchmark/capture-controller.js';
import {
  CAPTURE_UNIT_IDS,
  decodeAuthoring,
  type LoadedAuthoring,
} from '../src/benchmark/authored-inputs.js';
import { promptBytes } from '../src/benchmark/capture.js';
import { derivePeer } from '../src/benchmark/derive/peer.js';
import { DERIVATIONS } from '../src/benchmark/derive/registry.js';
import type { UnitDerivation } from '../src/benchmark/derive/types.js';
import { WORKSPACE_SENTINEL } from '../src/benchmark/preparation-payload.js';
import {
  attestDeps,
  buildCaptureFixture,
  BUILD,
  evidence,
  inspectImage,
} from './support/benchmark-capture-fixture.js';

const SPEC_BODY = '# Spec\n\n## Approach\nExport the widget registry.';
const SPEC_SUMMARY = 'Registry export summary.';
const GATE_FEEDBACK = 'Keep the registry export additive.';

let scratch: string;
let fixturePack: Pack;
let authored: LoadedAuthoring;

async function scratchParent() {
  return mkdtemp(path.join(scratch, 'parent-'));
}
const request = (parent: string, over: Partial<CaptureRequest> = {}): CaptureRequest => ({
  pack: fixturePack,
  authored,
  producerBuild: BUILD,
  runtimeEvidence: evidence,
  provenance: 'public-authored',
  scratchParent: parent,
  derivations: DERIVATIONS,
  ...over,
});
const deps = (): CaptureDeps => ({ inspectImage, attestDeps });
const objectHashes = (p: Pack) => [...p.objects.keys()].sort();
const fds = () => readdirSync('/proc/self/fd').length;

const fixtureOf = (p: Pack, unitId: string) =>
  p.manifest.inputs.fixtures.find((f) => f.unitId === unitId)!;
const prompt = (p: Pack, unitId: string) => {
  const fixture = fixtureOf(p, unitId);
  return promptBytes(
    { packId: p.manifest.packId, fixture, objects: p.objects },
    fixture.finalPrompt,
  );
};
const readJson = (p: Pack, ref: { sha256: string }) =>
  JSON.parse(p.objects.get(ref.sha256)!.toString());

beforeAll(async () => {
  scratch = await mkdtemp(path.join(tmpdir(), 'bench-e2e-'));
  const built = await buildCaptureFixture(scratch, { realPlanTarget: true });
  fixturePack = built.fixturePack;
  const authoring = structuredClone(built.authoring) as typeof built.authoring;
  const documents = new Map(built.documents);
  documents.set('spec/approved.md', Buffer.from(SPEC_BODY));
  const implementA = authoring.units['implement-a']!;
  implementA.spec = { stage: 'approved', path: '.haive/spec.md' } as never;
  implementA.overlay = ['.haive/spec.md', ...implementA.overlay];
  implementA.documents['.haive/spec.md'] = 'spec/approved.md';
  implementA.summary = SPEC_SUMMARY;
  implementA.feedback = GATE_FEEDBACK;
  authored = decodeAuthoring(authoring, { pack: fixturePack, documents });
}, 60_000);
afterAll(async () => {
  if (scratch) await rm(scratch, { recursive: true, force: true });
});

describe('capture end to end with the seven real derivations', () => {
  it('captures a pack that validates, is runnable and holds no placeholder (1)', async () => {
    const parent = await scratchParent();
    const result = await runCapture(request(parent), deps());
    validatePack(result.pack);
    expect(checkPackCaptureReadiness(result.pack).runnable).toBe(true);
    expect(result.units.map((u) => u.unitId)).toEqual([...CAPTURE_UNIT_IDS]);
    for (const [, bytes] of result.pack.objects) expect(bytes.includes('TODO_S4b')).toBe(false);
    expect(await readdir(parent)).toEqual([]);
  }, 240_000);

  it('builds each final prompt from its own unit inputs (2)', async () => {
    const { pack } = await runCapture(request(await scratchParent()), deps());
    const triageA = prompt(pack, 'triage-a');
    expect(triageA).toContain('Task A');
    expect(triageA).toContain('Requested behavior A.');
    expect(triageA).not.toContain('Requested behavior B.');
    expect(triageA).not.toContain('Requested behavior C.');
    const implementA = prompt(pack, 'implement-a');
    expect(implementA).toContain('Export the widget registry.');
    expect(
      readJson(pack, fixtureOf(pack, 'implement-a').preparation).readSet.detect.specSummary,
    ).toBe(SPEC_SUMMARY);
    expect(implementA).toContain(GATE_FEEDBACK);
    expect(prompt(pack, 'implement-b')).toContain('Requested behavior B.');
    const plan = prompt(pack, 'plan-expand-c');
    expect(plan).toContain(`node:${authored.logicalIds.target}`);
    expect(plan).toContain('## Your node\nTask C (');
    expect(plan).not.toContain(`node:${authored.logicalIds.root}\`, version`);
    expect(readJson(pack, fixtureOf(pack, 'plan-expand-c').preparation).readSet.detect.brief).toBe(
      'Requested behavior C.',
    );
    const peer = prompt(pack, 'peer-review-c');
    const changed = peer
      .split('Changed files to review (read each in full):\n')[1]!
      .split('\n\n')[0]!;
    expect(changed).toContain('- src/added.php');
    expect(changed).not.toMatch(/\.haive/);
  }, 240_000);

  it('stores no host path and holds the workspace sentinel for the peer (3)', async () => {
    const parent = await scratchParent();
    const { pack } = await runCapture(request(parent), deps());
    const forbidden = [parent, scratch, tmpdir(), '/proc/self/fd'];
    for (const [hash, bytes] of pack.objects) {
      const text = bytes.toString('utf8');
      for (const needle of forbidden)
        expect(text.includes(needle), `${hash} ${needle}`).toBe(false);
    }
    const peer = fixtureOf(pack, 'peer-review-c');
    const preparation = readJson(pack, peer.preparation);
    expect(preparation.readSet.detect.worktreePath).toBe(WORKSPACE_SENTINEL);
    expect(preparation.hostPathBindings).toEqual(['/detect/worktreePath']);
  }, 240_000);

  it('is byte-identical across scratch parents and idempotent over its own output (4)', async () => {
    const a = await runCapture(request(await scratchParent()), deps());
    const b = await runCapture(request(await scratchParent()), deps());
    expect(canonicalJson(a.pack.manifest)).toBe(canonicalJson(b.pack.manifest));
    expect(objectHashes(a.pack)).toEqual(objectHashes(b.pack));
    const again = await runCapture(request(await scratchParent(), { pack: a.pack }), deps());
    expect(canonicalJson(again.pack.manifest)).toBe(canonicalJson(a.pack.manifest));
    expect(objectHashes(again.pack)).toEqual(objectHashes(a.pack));
  }, 240_000);

  it('changes only the unit whose overlay byte changed (5)', async () => {
    const a = await runCapture(request(await scratchParent()), deps());
    const changed = structuredClone(authored);
    changed.units['peer-review-c'].overlay[0]!.content += ' ';
    const b = await runCapture(request(await scratchParent(), { authored: changed }), deps());
    const hashes = (r: typeof a) =>
      Object.fromEntries(r.units.map((u) => [u.unitId, u.finalPromptSha256]));
    const before = hashes(a);
    const after = hashes(b);
    for (const id of CAPTURE_UNIT_IDS)
      if (id !== 'peer-review-c') expect(after[id], id).toBe(before[id]);
    const preparation = (r: typeof a, id: string) => fixtureOf(r.pack, id).preparation.sha256;
    expect(preparation(b, 'peer-review-c')).not.toBe(preparation(a, 'peer-review-c'));
  }, 240_000);

  it('points every read set at the pack catalog with its own snapshot (6)', async () => {
    const { pack } = await runCapture(request(await scratchParent()), deps());
    for (const fixture of pack.manifest.inputs.fixtures) {
      const prep = readJson(pack, fixture.preparation);
      expect(prep.readSet.retrieval.corpus).toEqual(pack.manifest.inputs.retrieval);
      expect(prep.readSet.retrieval.settings.snapshotId).toBe(fixture.unitId);
      expect(pack.objects.has(fixture.retrievalSnapshot!.sha256)).toBe(true);
    }
  }, 240_000);

  it('freezes the authored seeds, the preparation image and the baseline decisions on every read set', async () => {
    const { pack } = await runCapture(request(await scratchParent()), deps());
    for (const fixture of pack.manifest.inputs.fixtures) {
      const { readSet } = readJson(pack, fixture.preparation);
      expect(readSet.seeds, fixture.unitId).toEqual({ clock: authored.clock, seed: authored.seed });
      expect(readSet.runtime.image, fixture.unitId).toBe(evidence.preparationImageId);
      expect(readSet.rules, fixture.unitId).toEqual({
        provider: '',
        injection: false,
        isolation: false,
      });
      expect(readSet.config, fixture.unitId).toEqual({
        terseness: 'off',
        checksInImplementation: false,
      });
    }
  }, 240_000);

  it('derives the worktree git boundary per unit from the production mount decision (carry 53)', async () => {
    const { pack } = await runCapture(request(await scratchParent()), deps());
    const boundary = Object.fromEntries(
      pack.manifest.inputs.fixtures.map((fixture) => [
        fixture.unitId,
        readJson(pack, fixture.preparation).readSet.runtime.worktreeGitBoundary,
      ]),
    );
    expect(boundary).toEqual({
      'triage-a': false,
      'triage-b': false,
      'triage-c': false,
      'implement-a': true,
      'implement-b': true,
      'plan-expand-c': false,
      'peer-review-c': true,
    });
  }, 240_000);

  it('opens no network, database, Redis or executor (7)', async () => {
    const fetch = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('Forbidden network'));
    const connect = vi.spyOn(Socket.prototype, 'connect').mockImplementation(() => {
      throw new Error('Forbidden socket');
    });
    try {
      await runCapture(request(await scratchParent()), deps());
      expect(fetch).not.toHaveBeenCalled();
      expect(connect).not.toHaveBeenCalled();
      for (const service of Object.values(services)) expect(service).not.toHaveBeenCalled();
    } finally {
      fetch.mockRestore();
      connect.mockRestore();
    }
  }, 240_000);

  it('discards every restoration and leaks no descriptor, on success and on a peer failure (8)', async () => {
    const parent = await scratchParent();
    const before = fds();
    await runCapture(request(parent), deps());
    expect(await readdir(parent)).toEqual([]);
    expect(fds()).toBeLessThanOrEqual(before);
    const failing: UnitDerivation = async (input) => {
      await derivePeer(input);
      throw new Error('peer derivation exploded');
    };
    await expect(
      runCapture(
        request(parent, { derivations: { ...DERIVATIONS, 'peer-review-c': failing } }),
        deps(),
      ),
    ).rejects.toThrow('peer derivation exploded');
    expect(await readdir(parent)).toEqual([]);
    expect(fds()).toBeLessThanOrEqual(before);
  }, 240_000);
});

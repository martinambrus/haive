import { basename, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { beforeAll, describe, expect, it } from 'vitest';
import { readFileNoFollow } from '@haive/shared/fs-safe';
import type { Pack } from '../src/contracts.js';
import { selectContestantBundle } from '../src/contestant-bundle.js';
import { checkPackCaptureReadiness } from '../src/pack-admission.js';
import {
  canonicalJson,
  parseStrictJson,
  readPackDirectory,
  sealManifest,
  validatePack,
} from '../src/pack-codec.js';
import {
  assertAuthoredPack,
  document,
  inspectBundle,
  type Facts,
  type PackProfile,
} from './fixtures/reference-pack.js';

const testDir = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(testDir, '../../..');
const customPackEnv = process.env.BENCHMARK_GEMINI_PACK;
const packPath = customPackEnv
  ? resolve(customPackEnv)
  : resolve(repoRoot, 'benchmarks/packs/php-reference-gemini-v1');

const PUBLIC_PROFILE: PackProfile = {
  fileCount: 29,
  reviewFileCount: 31,
  publicCount: 2,
  extraFindingIds: [
    'extra-schema-request-key',
    'extra-marker-callsite',
    'extra-dispatcher-float-conversion',
    'extra-repo-ctor-no-clock',
    'extra-repo-float-param',
    'extra-service-project-root',
    'extra-service-float-param',
    'extra-service-rebate-bounds',
    'extra-dispatcher-no-clock',
    'extra-dispatcher-project-root',
    'extra-dispatcher-route-entry',
  ],
  falseCauseDiscrimination: /false-premise/,
  documentationMarker: 'extractFencedCommands',
  causeEvidence: false,
  negativeMode: 'file-unchanged',
};

describe('Gemini-authored shared PHP reference pack', () => {
  let pack: Pack;
  let profile: PackProfile;

  beforeAll(async () => {
    pack = await readPackDirectory(dirname(packPath), basename(packPath));
    if (customPackEnv) {
      const facts = document<Facts & { review: { addedFiles?: { path: string; mode: string }[] } }>(
        pack,
        pack.manifest.key.facts,
      );
      const fileCount = pack.manifest.inputs.files.length;
      const addedCount = facts.review.addedFiles?.length ?? 0;
      const publicCount = pack.manifest.inputs.files.filter((f) =>
        f.path.startsWith('tests/'),
      ).length;
      profile = {
        fileCount,
        reviewFileCount: fileCount + addedCount,
        publicCount,
        extraFindingIds: facts.allowedExtraFindings.map((e) => e.id),
        falseCauseDiscrimination: /false-premise/,
        documentationMarker: 'extractFencedCommands',
        causeEvidence: false,
        negativeMode: 'file-unchanged',
      };
    } else {
      profile = PUBLIC_PROFILE;
    }
  });

  it('passes codec round trip, authored pack assertions, and generator provenance', async () => {
    assertAuthoredPack(pack, profile);
    expect(pack.manifest.inputs.files.length).toBeGreaterThanOrEqual(20);
    expect(pack.manifest.inputs.files.length).toBeLessThanOrEqual(40);
    expect(pack.manifest.generator).toEqual({
      kind: 'model',
      family: 'google',
      model: 'gemini-4-neon-high',
    });
    expect(pack.manifest.provenance).toBe(customPackEnv ? 'private-authored' : 'public-authored');

    const reparsed = validatePack({
      manifest: sealManifest(parseStrictJson(Buffer.from(canonicalJson(pack.manifest)))),
      objects: new Map(pack.objects),
    });
    expect(reparsed.manifest).toEqual(pack.manifest);

    if (!customPackEnv) {
      const rawIdentity = await readFileNoFollow(
        testDir,
        'fixtures/gemini-reference-identity.json',
        { strict: true },
      );
      expect(rawIdentity).not.toBeNull();
      const identity = JSON.parse(rawIdentity!.data.toString('utf8')) as {
        packId: string;
        provenance: string;
        generator: { kind: string; family: string; model: string };
        initialCommit: string;
        initialTree: string;
        reviewCommit: string;
        reviewTree: string;
        inputHash: string;
        keyHash: string;
      };
      const facts = document<Facts>(pack, pack.manifest.key.facts);
      expect({
        packId: pack.manifest.packId,
        provenance: pack.manifest.provenance,
        generator: pack.manifest.generator,
        initialCommit: pack.manifest.repository.commit,
        initialTree: pack.manifest.repository.tree,
        reviewCommit: facts.review.commit,
        reviewTree: facts.review.tree,
        inputHash: pack.manifest.inputHash,
        keyHash: pack.manifest.keyHash,
      }).toEqual(identity);
    }
  });

  it('separates contestant bundles and resolves every key span in both Git trees', async () => {
    const initialUnits = [
      'triage-a',
      'triage-b',
      'triage-c',
      'implement-a',
      'implement-b',
      'plan-expand-c',
    ];
    const initialBundle = selectContestantBundle(pack, 'implement-a');
    for (const unitId of initialUnits) {
      const selected = selectContestantBundle(pack, unitId);
      expect(selected.ref).toBe('refs/tags/initial');
      expect(selected.commit).toBe(pack.manifest.repository.commit);
      expect(selected.bytes).toEqual(initialBundle.bytes);
    }
    const reviewBundle = selectContestantBundle(pack, 'peer-review-c');
    expect(reviewBundle.ref).toBe('refs/tags/review');
    expect(reviewBundle.commit).not.toBe(initialBundle.commit);

    const trees = await inspectBundle(pack, profile);
    expect(trees.get('initial')?.size).toBe(profile.fileCount);
    expect(trees.get('review')?.size).toBe(profile.reviewFileCount);
  });

  it('stays non-runnable until S4b capture fills placeholder slots', () => {
    const capture = checkPackCaptureReadiness(pack);
    expect(capture.runnable).toBe(false);
    expect(capture.issues.some((i) => i.reason === 'sentinel')).toBe(true);
    expect(capture.issues.some((i) => i.reason === 'TODO_S4b')).toBe(true);
  });
});

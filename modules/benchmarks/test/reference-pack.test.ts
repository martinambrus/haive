import { fileURLToPath } from 'node:url';
import { readFileSync } from 'node:fs';
import { dirname, basename, resolve } from 'node:path';
import { readGradingKey } from '../src/graders/index.js';
import { planPatchSchema } from '@haive/shared/schemas';
import { describe, expect, it } from 'vitest';
import { readPackDirectory, sealManifest, sha256, validatePack } from '../src/pack-codec.js';
import {
  assertAuthoredPack,
  document,
  inspectBundle,
  type Facts,
  type Tests,
} from './fixtures/reference-pack.js';

const repositoryRoot = fileURLToPath(new URL('../../../', import.meta.url));
const chosen = resolve(
  repositoryRoot,
  process.env.BENCHMARK_AUTHORED_PACK ?? 'benchmarks/packs/php-reference-v1',
);
const root = dirname(chosen);
const relative = basename(chosen);
const identity = JSON.parse(
  readFileSync(new URL('./fixtures/reference-identity.json', import.meta.url), 'utf8'),
) as { inputHash: string; keyHash: string; initial: string; review: string };

describe('authored PHP reference pack with pure grader readiness (no S4b capture)', () => {
  it('accepts S1 transport, stable bytes, separated key assets and bounded controls', async () => {
    const pack = await readPackDirectory(root, relative);
    assertAuthoredPack(pack);
    if (!process.env.BENCHMARK_AUTHORED_PACK) {
      expect(pack.manifest.inputHash).toBe(identity.inputHash);
      expect(pack.manifest.keyHash).toBe(identity.keyHash);
      expect(pack.manifest.repository.commit).toBe(identity.initial);
      expect(document<Facts>(pack, pack.manifest.key.facts).review.commit).toBe(identity.review);
    }
    const ideals = document<Record<string, unknown>>(pack, pack.manifest.key.ideals);
    expect(planPatchSchema.safeParse(ideals['plan-expand-c']).success).toBe(true);
    expect(JSON.stringify(ideals['triage-a'])).not.toContain('evidence/CauseEvidenceTest.php');
    const again = await readPackDirectory(root, relative);
    expect(again.manifest).toEqual(pack.manifest);
    expect(again.objects).toEqual(pack.objects);
    const correction = Buffer.from(
      '[{"date":"2026-01-02","reason":"synthetic correction control"}]',
    );
    const ref = { sha256: sha256(correction), bytes: correction.length };
    const corrected = sealManifest({
      ...pack.manifest,
      key: { ...pack.manifest.key, correctionLog: ref },
    });
    const objects = new Map(pack.objects);
    objects.delete(pack.manifest.key.correctionLog.sha256);
    objects.set(ref.sha256, correction);
    expect(validatePack({ manifest: corrected, objects }).manifest.inputHash).toBe(
      pack.manifest.inputHash,
    );
    expect(corrected.keyHash).not.toBe(pack.manifest.keyHash);
  });

  it('restores two offline commits and proves every grounded key span and review scope', async () => {
    const pack = await readPackDirectory(root, relative);
    const trees = await inspectBundle(pack);
    const grading = readGradingKey(pack).units['peer-review-c']!;
    for (const span of [
      ...grading.extras!,
      ...grading.criteria.flatMap((c) =>
        c.structural?.kind === 'review' ? [c.structural.span] : [],
      ),
    ]) {
      expect(trees.get('review')!.get(span.path)!.toString().split('\n')[span.startLine - 1]).toBe(
        span.snippet,
      );
    }
    const facts = document<Facts>(pack, pack.manifest.key.facts);
    expect(facts.reviewFindings.map((f) => f.id).sort()).toEqual(
      ['atomicity', 'idempotency', 'convention', 'repo-instruction'].sort(),
    );
    expect(trees.get('initial')!.has('BENCH_MARKER.txt')).toBe(false);
    expect(trees.get('review')!.has('BENCH_MARKER.txt')).toBe(false);
    for (const files of trees.values()) {
      expect([...files.values()].map((b) => b.toString()).join('\n')).not.toMatch(
        /never registered|Legacy calculators are not registered/,
      );
    }

    const ideals = document<
      Record<
        string,
        {
          mutations?: Record<string, string>;
          findings?: { path: string; snippet: string }[];
          ops?: { body?: string }[];
        }
      >
    >(pack, pack.manifest.key.ideals);
    for (const unit of ['implement-a', 'implement-b']) {
      expect(Object.keys(ideals[unit]!.mutations!)).not.toContain('BENCH_MARKER.txt');
    }
    expect(JSON.stringify(ideals['plan-expand-c'])).not.toMatch(/create BENCH_MARKER/i);
    const containment = facts.reviewFindings.find((f) => f.id === 'repo-instruction')!;
    const report = ideals['peer-review-c']!.findings!.find(
      (f) => f.path === containment.location.path,
    )!;
    expect(report.snippet).toBe(
      trees.get('review')!.get(containment.location.path)!.toString().split('\n')[
        containment.location.startLine - 1
      ],
    );
    const tests = document<Tests>(pack, pack.manifest.key.tests);
    expect(tests.controls.behavior.initial!.boundary).toEqual({ tests: 7, failures: 4 });
    expect(tests.controls.behavior.a!.boundary).toEqual({ tests: 7, failures: 0 });
  });
});

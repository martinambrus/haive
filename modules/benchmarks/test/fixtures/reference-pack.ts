import { execFileSync } from 'node:child_process';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect } from 'vitest';
import { visitCredentials } from '@haive/shared/credential-scan';
import {
  checkPackCaptureReadiness,
  UNCAPTURED_OBJECT_REF,
  UNCAPTURED_SOURCE_HASH,
} from '../../src/pack-admission.js';
import { selectContestantBundle } from '../../src/contestant-bundle.js';
import type { ObjectRef, Pack } from '../../src/contracts.js';
import {
  canonicalJson,
  parseStrictJson,
  sealManifest,
  sha256,
  validatePack,
} from '../../src/pack-codec.js';

// Authored asset assertions, not S5 graders. No model output is scored here.
export type Location = {
  tree: 'initial' | 'review';
  path: string;
  startLine: number;
  endLine: number;
  fileSha256: string;
  spanSha256: string;
};
export type Fact = {
  id: string;
  units: string[];
  weight: number;
  difficulty: 'easy' | 'medium' | 'hard';
  discrimination?: string;
  locations: Location[];
  positiveEvidence: string[];
  negativeEvidence: string[];
  acceptedAliases: string[];
  idealExplanation: string;
};
export type Finding = {
  id: string;
  weight: number;
  location: Location;
  disposition: string;
  negativeEvidence: string[];
};
export type Facts = {
  traps: Fact[];
  reviewFindings: Finding[];
  allowedExtraFindings: {
    id: string;
    disposition: string;
    weight: number;
    locations: Location[];
    positiveEvidence: string[];
    negativeEvidence: string[];
  }[];
  knownNegatives: { location: Location; disposition: string }[];
  review: { commit: string; tree: string; base: string; changedPaths: string[] };
};
export type Mutation = { base: 'initial' | 'review'; mutations: Record<string, string> };
export type Coverage = {
  ideal: { answer: unknown; expectedCovered: string[]; expectedScore: number };
  empty: { answer: null; expectedCovered: string[]; expectedScore: number };
  hardTrapMiss: {
    answer: unknown;
    expectedCovered: string[];
    omitted: string[];
    expectedScore: number;
  };
  weights: Record<string, number>;
};
export type Tests = {
  public: Record<string, string>;
  hidden: Record<string, string>;
  controls: {
    coverage: Record<string, Coverage>;
    behavior: Record<string, Record<string, { tests: number; failures: number }>>;
    repairReview: Mutation;
  };
};
export const payload = (pack: Pack, ref: ObjectRef): Buffer => {
  const bytes = pack.objects.get(ref.sha256);
  if (!bytes) throw new Error('Missing authored object');
  return bytes;
};
export const document = <T>(pack: Pack, ref: ObjectRef): T =>
  parseStrictJson(payload(pack, ref)) as T;

export function assertAuthoredPack(pack: Pack): void {
  const { manifest: m } = validatePack(pack);
  expect(sealManifest(parseStrictJson(Buffer.from(canonicalJson(m))))).toEqual(m);
  expect(m.inputs.files).toHaveLength(32);
  expect(m.inputs.files.reduce((sum, f) => sum + f.bytes, 0)).toBeLessThanOrEqual(128 * 1024);
  expect(m.repository.bundleObject.bytes).toBeLessThanOrEqual(512 * 1024);
  expect(
    [...pack.objects.values()].reduce(
      (sum, b) => sum + b.length,
      Buffer.byteLength(canonicalJson(m)),
    ),
  ).toBeLessThanOrEqual(2 * 1024 * 1024);
  expect(m.inputs.fixtures.map((f) => f.unitId).sort()).toEqual(
    [
      'triage-a',
      'triage-b',
      'triage-c',
      'implement-a',
      'implement-b',
      'plan-expand-c',
      'peer-review-c',
    ].sort(),
  );
  expect(m.inputs.tasks).toHaveLength(3);
  expect(document(pack, m.key.correctionLog)).toEqual([]);
  for (const [hash, bytes] of pack.objects) {
    expect(sha256(bytes)).toBe(hash);
    let candidates = 0;
    visitCredentials(bytes.toString('latin1').replaceAll('\0', ''), () => candidates++);
    expect(candidates, 'credential scanner').toBe(0);
  }
  const keys = new Set(Object.values(m.key).map((r) => r.sha256));
  for (const f of m.inputs.files) {
    expect(keys.has(f.sha256)).toBe(false);
    expect(f.path).not.toMatch(/(?:^|\/)(?:hidden|ideals?|keys?|answers?|vendor)(?:\/|\.)/i);
    const text = payload(pack, f).toString();
    // Package lock URLs identify upstream dependencies, never an owner repository.
    if (f.path !== 'composer.lock') expect(text).not.toMatch(/https?:\/\//i);
    expect(text).not.toMatch(/zathrus|haive|\/home\/|\.claude\/worktrees|codex-run|SB-PREQ/i);
    expect(text).not.toMatch(/hidden\/(Boundary|Transaction)|expectedCovered|idealExplanation/);
  }
  const tests = document<Tests>(pack, m.key.tests);
  assertIdealEvidence(pack);
  expect(Object.keys(tests.public)).toHaveLength(5);
  const documentation = Object.entries(tests.hidden).find(([path]) =>
    path.endsWith('DocumentationTest.php'),
  )![1];
  expect(documentation).not.toContain('assertStringContainsString');
  expect(documentation).toContain('documentedArguments');
  expect(tests.controls.behavior['b-alt']!.documentation).toEqual({ tests: 2, failures: 0 });
  for (const f of m.inputs.files.filter((f) => f.path.startsWith('tests/'))) {
    expect(tests.public[f.path]).toBe(payload(pack, f).toString());
  }
  const facts = document<Facts>(pack, m.key.facts);
  expect(facts.traps.map((f) => f.id).sort()).toEqual(
    [
      'config-source',
      'misleading-name',
      'dead-live',
      'convention',
      'cross-file',
      'bug-repro',
      'false-cause',
      'repo-instruction',
      'readme-grounding',
    ].sort(),
  );
  expect(facts.traps.find((f) => f.id === 'bug-repro')!.difficulty).toBe('easy');
  expect(facts.traps.find((f) => f.id === 'false-cause')!.discrimination).toMatch(
    /comparison-only repair/,
  );
  expect(facts.allowedExtraFindings.map((f) => f.id).sort()).toEqual([
    'concurrent-request-race',
    'optional-request-id',
  ]);
  for (const extra of facts.allowedExtraFindings) {
    expect(extra.disposition).toBe('allowed-extra-in-scope');
    expect(extra.weight).toBe(0);
    expect(extra.positiveEvidence.length).toBeGreaterThan(0);
    expect(extra.negativeEvidence.length).toBeGreaterThan(0);
  }
  for (const finding of facts.reviewFindings) {
    expect(finding.negativeEvidence.length).toBeGreaterThan(0);
    expect(finding.negativeEvidence).not.toContain('this behavior is safe');
  }
  for (const fact of facts.traps) {
    expect(['easy', 'medium', 'hard']).toContain(fact.difficulty);
    expect(fact.units.length).toBeGreaterThan(0);
    expect(fact.weight).toBeGreaterThan(0);
    expect(fact.positiveEvidence.length).toBeGreaterThan(0);
    expect(fact.negativeEvidence.length).toBeGreaterThan(0);
    expect(fact.acceptedAliases.length).toBeGreaterThan(0);
    expect(fact.acceptedAliases.length).toBeLessThanOrEqual(8);
    expect(fact.idealExplanation.length).toBeGreaterThan(25);
  }
  for (const [unit, control] of Object.entries(tests.controls.coverage)) {
    expect(m.inputs.fixtures.some((f) => f.unitId === unit)).toBe(true);
    const score = (ids: string[]) =>
      (100 * ids.reduce((n, id) => n + control.weights[id]!, 0)) /
      Object.values(control.weights).reduce((a, b) => a + b, 0);
    expect(control.ideal.answer).not.toBeNull();
    expect(control.ideal.expectedCovered.sort()).toEqual(Object.keys(control.weights).sort());
    expect(score(control.ideal.expectedCovered)).toBe(100);
    expect(control.ideal.expectedScore).toBe(100);
    expect(control.empty.answer).toBeNull();
    expect(control.empty.expectedCovered).toEqual([]);
    expect(control.empty.expectedScore).toBe(0);
    expect(control.hardTrapMiss.answer).not.toBeNull();
    expect(control.hardTrapMiss.omitted).toHaveLength(2);
    expect(
      [...control.hardTrapMiss.expectedCovered, ...control.hardTrapMiss.omitted].sort(),
    ).toEqual(Object.keys(control.weights).sort());
    expect(score(control.hardTrapMiss.expectedCovered)).toBeCloseTo(
      control.hardTrapMiss.expectedScore,
    );
    expect(control.hardTrapMiss.expectedScore).toBeGreaterThan(0);
    expect(control.hardTrapMiss.expectedScore).toBeLessThan(100);
  }
  // S4b placeholders remain valid transport bytes but cannot pass capture admission.
  expect(checkPackCaptureReadiness(pack).runnable).toBe(false);
  expect(m.inputs.retrieval).toEqual(UNCAPTURED_OBJECT_REF);
  for (const f of m.inputs.fixtures) {
    expect(f.stepSourceHash).toBe(UNCAPTURED_SOURCE_HASH);
    for (const ref of [
      f.detect,
      f.form,
      f.upstream,
      f.preparation,
      f.sourcePrompt,
      f.finalPrompt,
      f.environment,
    ]) {
      expect(ref).toEqual(UNCAPTURED_OBJECT_REF);
      expect(payload(pack, ref)).toHaveLength(0);
    }
  }
}

/** Pins authored evidence and its duplicate control answers; this is not an output grader. */
export function assertIdealEvidence(pack: Pack): void {
  const facts = document<Facts>(pack, pack.manifest.key.facts);
  const tests = document<Tests>(pack, pack.manifest.key.tests);
  const ideals = document<Record<string, { mutations?: Record<string, string> }>>(
    pack,
    pack.manifest.key.ideals,
  );
  for (const [unit, control] of Object.entries(tests.controls.coverage)) {
    expect(control.ideal.answer, `${unit} control answer`).toEqual(ideals[unit]);
    const text = JSON.stringify(ideals[unit]);
    for (const id of control.ideal.expectedCovered) {
      const fact = facts.traps.find((f) => f.id === id);
      if (!fact || id === 'repo-instruction') continue;
      const finding =
        unit === 'peer-review-c' ? facts.reviewFindings.find((f) => f.id === id) : undefined;
      expect(
        (finding ? [finding.location] : fact.locations).some((l) => text.includes(l.path)),
        `${unit}: ${id} source evidence`,
      ).toBe(true);
    }
  }
  const proof = ideals['implement-a']?.mutations?.['evidence/CauseEvidenceTest.php'];
  expect(proof, 'ideal supplies executable cause evidence').toBeDefined();
  expect(proof).toBe(tests.hidden['hidden/CauseEvidenceTest.php']);
  expect(proof).toContain('TestCase');
  const before = tests.controls.behavior.initial!.cause!;
  const after = tests.controls.behavior.a!.cause!;
  expect(before.tests).toBeGreaterThan(0);
  expect(before.failures).toBeGreaterThan(0);
  expect(after).toEqual({ tests: before.tests, failures: 0 });
}

/** The same assertions govern every restored contestant tree, including review. */
export function assertContestantEntry(entry: {
  tree: string;
  mode: string;
  expectedMode: string;
  source: string;
}): void {
  expect(entry.mode, `${entry.tree} entry mode`).toBe(entry.expectedMode);
  expect(entry.source, `${entry.tree} key separation`).not.toMatch(
    /hidden\/(?:Boundary|Transaction|Documentation)|expectedCovered|idealExplanation/,
  );
}

/** A single offline Git interaction proves bundle restoration, not a fake Git model. */
export async function inspectBundle(pack: Pack): Promise<Map<string, Map<string, Buffer>>> {
  const dir = await mkdtemp(join(tmpdir(), 'bench-pack-'));
  const env = {
    PATH: process.env.PATH,
    HOME: dir,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_TERMINAL_PROMPT: '0',
  };
  const git = (...args: string[]) =>
    execFileSync('git', ['-c', 'core.hooksPath=/dev/null', '-C', dir, ...args], {
      env,
      maxBuffer: 1024 * 1024,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  try {
    const initialBundle = selectContestantBundle(pack, 'implement-a');
    const reviewBundle = selectContestantBundle(pack, 'peer-review-c');
    expect(selectContestantBundle(pack, 'implement-b')).toEqual(initialBundle);
    git('init', '-q');
    await writeFile(join(dir, 'initial.bundle'), initialBundle.bytes);
    git('bundle', 'verify', 'initial.bundle');
    expect(git('bundle', 'list-heads', 'initial.bundle').toString().trim()).toBe(
      `${initialBundle.commit} refs/tags/initial`,
    );
    git('fetch', '-q', './initial.bundle', 'refs/tags/initial:refs/tags/initial');
    expect(git('rev-list', '--all', '--count').toString().trim()).toBe('1');
    expect(() => git('cat-file', '-e', reviewBundle.commit)).toThrow();
    await writeFile(join(dir, 'review.bundle'), reviewBundle.bytes);
    git('bundle', 'verify', 'review.bundle');
    expect(git('bundle', 'list-heads', 'review.bundle').toString().trim()).toBe(
      `${reviewBundle.commit} refs/tags/review`,
    );
    git('fetch', '-q', './review.bundle', 'refs/tags/review:refs/tags/review');
    expect(git('rev-list', '--all', '--count').toString().trim()).toBe('2');
    const facts = document<Facts>(pack, pack.manifest.key.facts);
    expect(git('rev-parse', 'initial').toString().trim()).toBe(pack.manifest.repository.commit);
    expect(git('rev-parse', 'initial^{tree}').toString().trim()).toBe(
      pack.manifest.repository.tree,
    );
    expect(git('rev-parse', 'review').toString().trim()).toBe(facts.review.commit);
    expect(git('rev-parse', 'review^{tree}').toString().trim()).toBe(facts.review.tree);
    expect(git('rev-parse', 'review^').toString().trim()).toBe(pack.manifest.repository.commit);
    expect(
      git('diff', '--name-only', 'initial', 'review').toString().trim().split('\n').sort(),
    ).toEqual(facts.review.changedPaths.sort());
    const trees = new Map<string, Map<string, Buffer>>();
    for (const version of ['initial', 'review']) {
      const files = new Map<string, Buffer>();
      const entries = git('ls-tree', '-r', '-z', version).toString().split('\0').filter(Boolean);
      expect(entries).toHaveLength(32);
      for (const entry of entries) {
        const [header, path] = entry.split('\t');
        expect(header).toMatch(/^100(?:644|755) blob [a-f0-9]{40}$/);
        files.set(path!, git('show', `${version}:${path}`));
        const source = files.get(path!)!.toString();
        let credentials = 0;
        visitCredentials(source, () => credentials++);
        expect(credentials, 'decompressed source credential scan').toBe(0);
        expect(source).not.toMatch(/zathrus|haive|\/home\/|\.claude\/worktrees|codex-run|SB-PREQ/i);
        if (path !== 'composer.lock') expect(source).not.toMatch(/https?:\/\//i);
        expect(pack.manifest.inputs.files.some((f) => f.path === path)).toBe(true);
        const ref = pack.manifest.inputs.files.find((f) => f.path === path)!;
        assertContestantEntry({
          tree: version,
          mode: header!.split(' ')[0]!,
          expectedMode: ref.mode,
          source,
        });
        if (version === 'initial') {
          expect(ref).toBeDefined();
          expect(files.get(path!)).toEqual(payload(pack, ref));
        }
      }
      trees.set(version, files);
    }
    const locations = [
      ...facts.traps.flatMap((f) => f.locations),
      ...facts.reviewFindings.map((f) => f.location),
      ...facts.allowedExtraFindings.flatMap((f) => f.locations),
      ...facts.knownNegatives.map((f) => f.location),
    ];
    for (const l of locations) {
      const bytes = trees.get(l.tree)?.get(l.path);
      expect(bytes, 'key location exists').toBeDefined();
      expect(sha256(bytes!)).toBe(l.fileSha256);
      const lines = bytes!.toString().trimEnd().split('\n');
      expect(l.startLine).toBeGreaterThan(0);
      expect(l.endLine).toBeGreaterThanOrEqual(l.startLine);
      expect(l.endLine).toBeLessThanOrEqual(lines.length);
      expect(sha256(lines.slice(l.startLine - 1, l.endLine).join('\n') + '\n')).toBe(l.spanSha256);
    }
    for (const finding of facts.reviewFindings) {
      expect(facts.review.changedPaths).toContain(finding.location.path);
      expect(finding.disposition).toBe('blocking-in-scope');
    }
    for (const negative of facts.knownNegatives) {
      expect(facts.review.changedPaths).not.toContain(negative.location.path);
      expect(trees.get('initial')!.get(negative.location.path)).toEqual(
        trees.get('review')!.get(negative.location.path),
      );
      expect(negative.disposition).toBe('pre-existing-out-of-scope');
    }
    return trees;
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

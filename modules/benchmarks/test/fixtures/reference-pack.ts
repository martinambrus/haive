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
import { checkPackGraderReadiness } from '../../src/graders/index.js';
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
/** What differs between authored packs; the defaults keep the first reference pack's checks. */
export type PackProfile = {
  fileCount: number;
  reviewFileCount: number;
  publicCount: number;
  extraFindingIds: string[];
  falseCauseDiscrimination: RegExp;
  documentationMarker: string;
  causeEvidence: boolean;
  /** Review coverage keys are finding ids, not trap ids. */
  findingCoverage: boolean;
  /** 'span-unchanged': the file may change, the known negative's lines may not. */
  negativeMode: 'file-unchanged' | 'span-unchanged';
};
export const REFERENCE_PROFILE: PackProfile = {
  fileCount: 32,
  reviewFileCount: 32,
  publicCount: 5,
  extraFindingIds: ['concurrent-request-race', 'optional-request-id'],
  falseCauseDiscrimination: /comparison-only repair/,
  documentationMarker: 'documentedArguments',
  causeEvidence: true,
  findingCoverage: false,
  negativeMode: 'file-unchanged',
};
export const payload = (pack: Pack, ref: ObjectRef): Buffer => {
  const bytes = pack.objects.get(ref.sha256);
  if (!bytes) throw new Error('Missing authored object');
  return bytes;
};
export const document = <T>(pack: Pack, ref: ObjectRef): T =>
  parseStrictJson(payload(pack, ref)) as T;

export function assertAuthoredPack(pack: Pack, profile: PackProfile = REFERENCE_PROFILE): void {
  const { manifest: m } = validatePack(pack);
  expect(sealManifest(parseStrictJson(Buffer.from(canonicalJson(m))))).toEqual(m);
  expect(m.inputs.files).toHaveLength(profile.fileCount);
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
  expect(
    document<{ previousKeyHash: string; date: string; reason: string }[]>(
      pack,
      m.key.correctionLog,
    ).every((c) => /^[a-f0-9]{64}$/.test(c.previousKeyHash) && c.date && c.reason),
  ).toBe(true);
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
    expect(text).not.toMatch(/hidden\/\w+Test|expectedCovered|idealExplanation/);
  }
  const tests = document<Tests>(pack, m.key.tests);
  assertCauseEvidence(pack, profile);
  const readiness = checkPackGraderReadiness(pack);
  expect(readiness.graderReady, JSON.stringify(readiness.units)).toBe(true);
  expect(readiness.runnable).toBe(false);
  expect(Object.keys(tests.public)).toHaveLength(profile.publicCount);
  const documentation = Object.entries(tests.hidden).find(([path]) =>
    path.endsWith('DocumentationTest.php'),
  )![1];
  expect(documentation).not.toContain('assertStringContainsString');
  expect(documentation).toContain(profile.documentationMarker);
  expect(tests.controls.behavior['b-alt']!.documentation).toEqual({ tests: 2, failures: 0 });
  for (const f of m.inputs.files.filter((f) => f.path.startsWith('tests/'))) {
    expect(tests.public[f.path]).toBe(payload(pack, f).toString());
  }
  const ideals = document<Record<string, unknown>>(pack, m.key.ideals);
  for (const [id, control] of Object.entries(tests.controls.coverage))
    expect(control.ideal.answer, id).toEqual(ideals[id]);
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
    profile.falseCauseDiscrimination,
  );
  expect(facts.allowedExtraFindings.map((f) => f.id).sort()).toEqual(
    [...profile.extraFindingIds].sort(),
  );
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

/** Executable cause-evidence fixture identity, separate from output grading. */
export function assertCauseEvidence(pack: Pack, profile: PackProfile = REFERENCE_PROFILE): void {
  if (!profile.causeEvidence) return;
  const tests = document<Tests>(pack, pack.manifest.key.tests);
  const ideals = document<Record<string, { mutations?: Record<string, string> }>>(
    pack,
    pack.manifest.key.ideals,
  );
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
    /hidden\/\w+Test|expectedCovered|idealExplanation/,
  );
}

/** A single offline Git interaction proves bundle restoration, not a fake Git model. */
export async function inspectBundle(
  pack: Pack,
  profile: PackProfile = REFERENCE_PROFILE,
): Promise<Map<string, Map<string, Buffer>>> {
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
      expect(entries).toHaveLength(
        version === 'initial' ? profile.fileCount : profile.reviewFileCount,
      );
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
        const allowed = [
          ...pack.manifest.inputs.files,
          ...(version === 'review'
            ? ((facts as Facts & { review: { addedFiles?: { path: string; mode: string }[] } })
                .review.addedFiles ?? [])
            : []),
        ];
        expect(allowed.some((f) => f.path === path)).toBe(true);
        const ref = allowed.find((f) => f.path === path)! as { mode: string };
        assertContestantEntry({
          tree: version,
          mode: header!.split(' ')[0]!,
          expectedMode: ref.mode,
          source,
        });
        if (version === 'initial') {
          expect(ref).toBeDefined();
          expect(files.get(path!)).toEqual(
            payload(
              pack,
              pack.manifest.inputs.files.find((f) => f.path === path)!,
            ),
          );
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
      if (profile.negativeMode === 'file-unchanged') {
        expect(facts.review.changedPaths).not.toContain(negative.location.path);
        expect(trees.get('initial')!.get(negative.location.path)).toEqual(
          trees.get('review')!.get(negative.location.path),
        );
      } else {
        const l = negative.location;
        const lines = trees.get('review')!.get(l.path)!.toString().trimEnd().split('\n');
        expect(sha256(lines.slice(l.startLine - 1, l.endLine).join('\n') + '\n')).toBe(
          l.spanSha256,
        );
      }
      expect(negative.disposition).toBe('pre-existing-out-of-scope');
    }
    return trees;
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

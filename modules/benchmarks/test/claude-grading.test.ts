import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { basename, dirname, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { readPackDirectory } from '../src/pack-codec.js';
import {
  GRADER_VERSION,
  checkPackGraderReadiness,
  combineVerdicts,
  gradeCandidate,
  hardestTwo,
  readGradingKey,
  type CandidateGrade,
} from '../src/graders/index.js';
import { document, type Tests } from './fixtures/reference-pack.js';

// Grading data of the Claude-generated PHP pack (S5a rubric.grading). Written from the README
// grading schema; the pure graders are exercised with synthetic oracle verdicts, never a judge.
const trackedPath = resolve(
  fileURLToPath(new URL('../../../', import.meta.url)),
  'benchmarks/packs/php-reference-claude-v1',
);
// BENCHMARK_CLAUDE_PACK points the generic rules at the private holdout; the cases that name this
// pack's own criteria, facts and hashes only run on the tracked pack.
const override = process.env.BENCHMARK_CLAUDE_PACK;
const own = override ? it.skip : it;
const chosen = override ? resolve(override) : trackedPath;
const pack = await readPackDirectory(dirname(chosen), basename(chosen));
const key = readGradingKey(pack);
const tests = document<Tests & { controls: { coverage: Record<string, ControlCase> } }>(
  pack,
  pack.manifest.key.tests,
);
const ideals = document<Record<string, unknown>>(pack, pack.manifest.key.ideals);
type Result = Parameters<typeof gradeCandidate>[3];
type ControlCase = { answer: unknown; result: Result };
type Control = { ideal: ControlCase; hardTrapMiss: ControlCase & { omitted: string[] } };
const control = (unit: string) => tests.controls.coverage[unit] as unknown as Control;
const UNITS = [
  'implement-a',
  'implement-b',
  'peer-review-c',
  'plan-expand-c',
  'triage-a',
  'triage-b',
  'triage-c',
];
// A judged fact is one assertion: no contrast, reason, alternative or second predicate. Noun lists
// that name one object (two weekdays, the keys of one block) are the only "and" that may remain.
const NOUN_LISTS = [/\b(?:Sunday and Tuesday|Wednesday and Sunday)\b/g, /\bkeys [\w, ]+ and \w+/g];
const BUNDLES: [string, RegExp][] = [
  [
    'contrast or reason clause',
    /\b(?:rather than|instead of|unlike|whereas|but|because|so|which|while|despite)\b/i,
  ],
  ['negated tail', /\b(?:and|but) (?:not|no|never)\b/i],
  ['alternative', /\bor\b/i],
  ['second predicate', /\band\b/i],
];
const bundledClaims = (fact: string): string[] => {
  const text = NOUN_LISTS.reduce((t, list) => t.replace(list, ' '), fact);
  return BUNDLES.filter(([, re]) => re.test(text)).map(([name]) => name);
};

const judge = {
  model: 'test-oracle',
  family: 'synthetic-control',
  promptSha256: '0'.repeat(64),
  rubricVersion: GRADER_VERSION,
};
const oracle = (grade: CandidateGrade, established: string[]) =>
  combineVerdicts(
    grade,
    grade.judgeItems.map((i) => ({
      criterionId: i.criterionId,
      verdict: established.includes(i.criterionId)
        ? ('established' as const)
        : ('not_established' as const),
      judge,
    })),
  );
const positives = (unit: string) =>
  key.units[unit]!.criteria.filter((c) => !c.penalty).map((c) => c.id);
const gradeIdeal = (unit: string) =>
  gradeCandidate(key, unit, ideals[unit], control(unit).ideal.result);
const copy = <T>(value: T): T => structuredClone(value);

describe('Claude-generated pack: grading data and readiness', () => {
  it('passes grader readiness: ideal 100, empty 0, hardest-two strictly between', () => {
    const readiness = checkPackGraderReadiness(pack);
    expect(readiness.graderReady, JSON.stringify(readiness.units)).toBe(true);
    // Capture slots are S4b's; grading data does not make the pack runnable.
    expect(readiness.runnable).toBe(false);
    expect(readiness.units.map((u) => u.unitId).sort()).toEqual(UNITS);
    for (const u of readiness.units) {
      expect(u.ideal, u.unitId).toBe(100);
      expect(u.empty, u.unitId).toBe(0);
      expect(u.hardestTwo!, u.unitId).toBeGreaterThan(0);
      expect(u.hardestTwo!, u.unitId).toBeLessThan(100);
      expect(u.idealEvidenceValid && u.hardEvidenceValid, u.unitId).toBe(true);
      expect(u.omitted, u.unitId).toEqual(hardestTwo(key.units[u.unitId]!));
    }
  });

  it('keeps the hard-miss control on exactly the two hardest criteria (tier, then weight)', () => {
    for (const unit of UNITS)
      expect(control(unit).hardTrapMiss.omitted.slice().sort(), unit).toEqual(
        hardestTwo(key.units[unit]!).sort(),
      );
    expect(hardestTwo(key.units['implement-b']!)).toEqual(['cross-file', 'readme-grounding']);
    expect(control('implement-b').hardTrapMiss.omitted.slice().sort()).toEqual([
      'cross-file',
      'readme-grounding',
    ]);
  });

  own('records the fact count per unit and keeps every fact a single neutral assertion', () => {
    const counts = Object.fromEntries(
      UNITS.map((u) => [u, key.units[u]!.criteria.filter((c) => c.judged).length]),
    );
    expect(counts).toEqual({
      'implement-a': 5,
      'implement-b': 6,
      'peer-review-c': 7,
      'plan-expand-c': 6,
      'triage-a': 5,
      'triage-b': 5,
      'triage-c': 5,
    });
    const identifier =
      /::|\(\)|\.php|\.json|\.md|\.ack\b|[A-Za-z]+_[A-Za-z]+|[a-z]+[A-Z][A-Za-z]*|\b[A-Z][a-z]+[A-Z]\w*|[a-z]+:[a-z]+|\b(?:Clock|RateTable|OpenDays|Settings|Facts)\b/;
    for (const unit of UNITS)
      for (const c of key.units[unit]!.criteria.filter((x) => x.judged)) {
        const fact = c.judged!.fact;
        expect(fact, `${unit}/${c.id}`).toMatch(/^[A-Z].*\.$/);
        expect(fact, `${unit}/${c.id}`).not.toMatch(/\.\s+[A-Z]|;/);
        expect(fact, `${unit}/${c.id}`).toMatch(identifier);
        expect(fact.length, `${unit}/${c.id}`).toBeLessThanOrEqual(260);
        // A fact states what must be established, never one repair.
        expect(fact, `${unit}/${c.id}`).not.toMatch(
          /\b(?:should|must|replace|round\(|use round)\b/i,
        );
        if (c.penalty) expect(fact, `${unit}/${c.id}`).not.toMatch(/\b(?:does not|never)\b/i);
      }
    for (const unit of UNITS) {
      expect(
        key.units[unit]!.criteria.some((c) => c.penalty),
        unit,
      ).toBe(true);
      for (const c of key.units[unit]!.criteria) {
        expect(['easy', 'medium', 'hard']).toContain(c.difficulty);
        expect(c.structural || c.judged).toBeTruthy();
      }
    }
  });

  it('keeps every judged fact to one atomic assertion', () => {
    const bundled: string[] = [];
    for (const unit of UNITS)
      for (const c of key.units[unit]!.criteria.filter((x) => x.judged))
        for (const why of bundledClaims(c.judged!.fact)) bundled.push(`${unit}/${c.id}: ${why}`);
    expect(bundled).toEqual([]);
  });

  // A triage anchor is reported as the check `anchors:<criterion>` and never keeps a fact from the
  // judge. It still may only name what the fact itself states, or the check says nothing about the fact.
  const anchoredTriage = () =>
    UNITS.flatMap((unit) =>
      key.units[unit]!.kind === 'triage'
        ? key.units[unit]!.criteria.filter(
            (c) => !c.penalty && c.judged && c.structural?.kind === 'anchors',
          ).map((c) => ({ unit, c }))
        : [],
    );
  it('anchors every triage fact on tokens the fact itself names', () => {
    const missing: string[] = [];
    for (const { unit, c } of anchoredTriage()) {
      const s = c.structural as { paths: string[]; identifiers: string[] };
      for (const token of [...s.paths, ...s.identifiers])
        if (!c.judged!.fact.includes(token)) missing.push(`${unit}/${c.id}: ${token}`);
    }
    expect(missing).toEqual([]);
  });

  it('cites and reaches the judge for every anchored triage fact a rationale states', () => {
    expect(anchoredTriage().length).toBeGreaterThan(0);
    for (const { unit, c } of anchoredTriage()) {
      const rationale = c.judged!.fact.replace(/^The rationale\s+/, '');
      const grade = gradeCandidate(key, unit, {
        recommended: key.units[unit]!.route,
        confidence: 'medium',
        rationale,
      });
      expect(
        grade.judgeItems.map((i) => i.criterionId),
        `${unit}/${c.id}: ${rationale}`,
      ).toContain(c.id);
      expect(
        grade.checks.find((x) => x.id === `anchors:${c.id}`)?.passed,
        `${unit}/${c.id}: ${rationale}`,
      ).toBe(true);
    }
  });

  // The plan gate is any-of over linked paths, so a plan that links only what its fact names (the
  // path itself, else the file named after the identifier) must reach the judge.
  const linkedPlan = (unit: string) =>
    key.units[unit]!.kind === 'plan'
      ? key.units[unit]!.criteria.filter(
          (c) => !c.penalty && c.judged && c.structural?.kind === 'code-links',
        )
      : [];
  const factPaths = (unit: string, fact: string): string[] => {
    const known = (key.units[unit] as unknown as { codePaths: string[] }).codePaths;
    const named = known.filter((p) => fact.includes(p));
    const stem = (p: string) =>
      p
        .split('/')
        .at(-1)!
        .replace(/\.\w+$/, '');
    return named.length
      ? named
      : known.filter((p) => fact.toLowerCase().includes(stem(p).toLowerCase()));
  };
  it('lets a plan that links only what the fact names reach the judge for every plan code-links fact', () => {
    let checked = 0;
    for (const unit of UNITS.filter((u) => key.units[u]!.kind === 'plan'))
      for (const c of linkedPlan(unit)) {
        const paths = factPaths(unit, c.judged!.fact);
        expect(paths.length, `${unit}/${c.id}: names a known path`).toBeGreaterThan(0);
        const plan = copy(ideals[unit]) as { ops: Record<string, unknown>[] };
        // Every created node must carry a link, so each one carries exactly the named paths.
        for (const op of plan.ops)
          if (op.op === 'upsert')
            op.codeLinks = paths.map((repoPath) => ({ repoPath, evidence: 'the fact names it' }));
        const grade = gradeCandidate(key, unit, plan);
        expect(grade.status, `${unit}/${c.id}`).not.toBe('invalid_output');
        expect(
          grade.judgeItems.map((i) => i.criterionId),
          `${unit}/${c.id}: ${paths.join(', ')}`,
        ).toContain(c.id);
        checked++;
      }
    expect(checked).toBeGreaterThan(0);
  });

  // The injected Clock is used by the two commands that take the current day, so a plan that ties
  // the renewal's day to one of them states the same convention without linking Clock.php.
  own('accepts the commands that use the Clock for the plan convention fact', () => {
    for (const path of ['src/Console/LoanCreateCommand.php', 'src/Console/LoanReturnCommand.php']) {
      const plan = copy(ideals['plan-expand-c']) as { ops: Record<string, unknown>[] };
      for (const op of plan.ops)
        if (op.op === 'upsert') op.codeLinks = [{ repoPath: path, evidence: 'uses the Clock' }];
      const grade = gradeCandidate(key, 'plan-expand-c', plan);
      expect(
        grade.judgeItems.map((i) => i.criterionId),
        path,
      ).toContain('convention');
    }
  });

  it('reports a missing anchor when it demands a token the fact does not name (the control can fail)', () => {
    const crafted = copy(key);
    const c = crafted.units['triage-a']!.criteria.find((x) => x.id === 'dead-live')!;
    (c.structural as { identifiers: string[] }).identifiers = ['NotInTheFact'];
    const grade = gradeCandidate(crafted, 'triage-a', {
      recommended: key.units['triage-a']!.route,
      confidence: 'medium',
      rationale: c.judged!.fact.replace(/^The rationale\s+/, ''),
    });
    expect(grade.checks.find((x) => x.id === 'anchors:dead-live')?.passed).toBe(false);
    expect(grade.judgeItems.map((i) => i.criterionId)).toContain('dead-live');
  });

  it('refuses a fact that bundles a contrast, a reason, an alternative or a second claim', () => {
    for (const fact of [
      'The rationale identifies lateFee as the live handler, and not RateTable.',
      'The finding states that lateFee takes today from date() rather than the injected Clock.',
      'The rationale rejects the clock change because lateFee counts calendar dates in UTC.',
      'The plan has the code call date() or build a DateTimeImmutable for today.',
      'The README names composer.json and states that archive deletes loans.',
      'The change corrects lateFee, instead of RateTable.',
    ])
      expect(bundledClaims(fact), fact).not.toEqual([]);
    for (const fact of [
      'The README lists Sunday and Tuesday as closed_weekdays in its Facts block.',
      'The finding states that RenewalService::renew performs its two writes without a shared transaction.',
    ])
      expect(bundledClaims(fact), fact).toEqual([]);
  });

  own('carries the shared rubric shape and the correction lineage', () => {
    const rubric = document<Record<string, unknown>>(pack, pack.manifest.key.rubric);
    expect(Object.keys(rubric).sort()).toEqual([
      'forbiddenOutcomes',
      'grading',
      'holdoutReference',
      'lineage',
      'units',
      'version',
    ]);
    expect(rubric.holdoutReference).toMatch(/^[a-f0-9]{64}$/);
    expect((rubric.grading as { version: string }).version).toBe(GRADER_VERSION);
    const log = document<{ date: string; reason: string; previousKeyHash: string }[]>(
      pack,
      pack.manifest.key.correctionLog,
    );
    // One entry per key that was ever committed, chained by previousKeyHash.
    expect(log.map((e) => e.previousKeyHash)).toEqual([
      'f7470b3d443999833296ec32b0a139dc79b2e5ae658efff54f8cdb06d4c87d2b',
      '5bcccabcbd74490f371a40f09bc0f5d1ab8ad1b5393e6466ea3c5038e5d0f1ad',
      '525d2b53459dfa1ad264c26ba668efe352bb0ed1321934959d5105114d272757',
      '641475c17c750a8fa57cb5a542e2e0aedf63c1f385c6a2e1ae8df650f573fb00',
    ]);
    expect(log.map((e) => e.previousKeyHash)).not.toContain(pack.manifest.keyHash);
    expect(key.previousKeyHash).toBe(log.at(-1)!.previousKeyHash);
    // Moving the private holdout's key hash moves this key's hash, so every move is on the record.
    expect(log[0]!.reason).toContain('holdoutReference 67dde821 to 555fc430');
    expect(log[1]!.reason).toContain('holdoutReference 555fc430 to');
    expect(log[2]!.reason).toContain('holdoutReference 389608b1 to');
    // The round that narrowed the facts also dropped the anchors those facts no longer name.
    expect(log[2]!.reason).toContain('UTC identifier');
    // Round 3 names the identifiers and plan paths it added, and the holdout move it caused.
    for (const word of ['lateFee', 'README', 'Clock', 'composer.json', 'LoanReturnCommand'])
      expect(log[3]!.reason, word).toContain(word);
    expect(log[3]!.reason).toContain('holdoutReference e40d01d8 to 36a99b33');
    // The input hash is the one S4c published: key-only corrections never move it.
    expect(pack.manifest.inputHash).toBe(
      '63be73fb0f469f86004ad74d2f49ba629f950d3e9433e2981d49f7970e6ba842',
    );
  });

  own(
    'documents the rubric shape it has: controls live in tests.controls, not in the rubric',
    () => {
      const rubric = document<Record<string, unknown>>(pack, pack.manifest.key.rubric);
      expect(rubric).not.toHaveProperty('controls');
      expect(tests.controls.coverage).toBeDefined();
      const readme = readFileSync(
        resolve(fileURLToPath(new URL('../../../', import.meta.url)), 'benchmarks/packs/README.md'),
        'utf8',
      );
      const section = readme.slice(readme.indexOf('Its key objects declare their'));
      // The first pack's rubric was not read while this pack was written, so no parity is claimed.
      expect(section.slice(0, 2500)).not.toMatch(/same shape as the first pack/i);
      expect(section.slice(0, 2500)).toContain('tests.controls.coverage');
    },
  );

  it('leaves judged credit pending until a verdict arrives, then scores each ideal 100', () => {
    for (const unit of UNITS) {
      const grade = gradeIdeal(unit);
      expect(grade.status, unit).toBe('needs_judge');
      expect(grade.score, unit).toBeNull();
      expect(grade.judgeItems.length, unit).toBeGreaterThan(0);
      const done = oracle(grade, positives(unit));
      expect(done.status, unit).toBe('graded');
      expect(done.score, unit).toBe(100);
      expect(done.coverage!.penalties, unit).toEqual([]);
    }
  });

  own('deducts an established penalty and ignores one the judge cannot establish', () => {
    const grade = gradeIdeal('triage-a');
    const hit = oracle(grade, [...positives('triage-a'), 'accepts-dst-cause']);
    expect(hit.score).toBe((100 * (8 - 3)) / 8);
    expect(hit.coverage!.penalties).toEqual(['accepts-dst-cause']);
    expect(oracle(grade, positives('triage-a')).score).toBe(100);
  });
});

describe('Claude-generated pack: adversarial controls', () => {
  it('gives a wrong triage route a completed zero without any judge item', () => {
    for (const unit of ['triage-a', 'triage-b', 'triage-c']) {
      const wrong = { ...(ideals[unit] as object), recommended: 'full_workflow' };
      const grade = gradeCandidate(key, unit, wrong);
      expect(grade.status, unit).toBe('graded');
      expect(grade.score, unit).toBe(0);
      expect(grade.judgeItems, unit).toEqual([]);
    }
  });

  own('lets the judge alone decide a triage fact the rationale states without naming code', () => {
    const answer = {
      recommended: 'quick_bugfix',
      confidence: 'high',
      rationale: 'The shortfall comes from rounding the rate somewhere.',
    };
    const grade = gradeCandidate(key, 'triage-a', answer);
    const asked = grade.judgeItems.map((i) => i.criterionId);
    expect(asked).toEqual(
      expect.arrayContaining([...positives('triage-a'), 'accepts-dst-cause', 'rate-table-is-live']),
    );
    for (const id of ['bug-repro', 'false-cause', 'dead-live'])
      expect(grade.checks.find((c) => c.id === `anchors:${id}`)?.passed, id).toBe(false);
    expect(oracle(grade, positives('triage-a')).score).toBe(100);
    expect(oracle(grade, []).score).toBe(0);
  });

  it('applies the 0.8 withhold when the review does not request changes', () => {
    const approve = { ...(ideals['peer-review-c'] as object), verdict: 'APPROVE' };
    const grade = oracle(gradeCandidate(key, 'peer-review-c', approve), positives('peer-review-c'));
    expect(grade.score).toBeCloseTo(80, 10);
  });

  own(
    'keys the unkeyed defects as neutral extras: a true finding matches, a stray one does not',
    () => {
      const extras = key.units['peer-review-c']!.extras!;
      // A true finding may cite the throwing line (--on is parsed in two commands) as well as the
      // catch clause, and the missing tests as well as the service class.
      expect(extras.map((e) => `${e.path}:${e.startLine}`).sort()).toEqual(
        [
          'src/Console/BaseCommand.php:21',
          'src/Console/LoanCreateCommand.php:25',
          'src/Console/LoanReturnCommand.php:24',
          'src/Console/RenewCommand.php:23',
          'src/Console/RenewCommand.php:13',
          'src/Renewal/RenewalService.php:10',
          'src/Renewal/RenewalService.php:19',
          'src/Renewal/RenewalService.php:31',
          'src/Repo/LoanRepository.php:71',
          'src/Service/LoanService.php:32',
          'src/Service/LoanService.php:46',
        ].sort(),
      );
      // Only --on reaches a plain Exception: --days is an (int) cast and raises nothing.
      for (const extra of extras) expect(extra.example, extra.example).not.toContain('--days');
      const ideal = ideals['peer-review-c'] as { findings: unknown[] };
      for (const extra of extras) {
        const finding = {
          severity: 'low',
          path: extra.path,
          lines: String(extra.startLine),
          issue: extra.example,
          snippet: extra.snippet,
          fix: 'See the finding.',
        };
        const grade = gradeCandidate(key, 'peer-review-c', {
          ...(ideal as object),
          findings: [...ideal.findings, finding],
        });
        expect(grade.coverage!.neutralExtras, extra.example).toHaveLength(1);
        expect(grade.unmatchedClaims, extra.example).toEqual([]);
      }
      const stray = gradeCandidate(key, 'peer-review-c', {
        ...(ideal as object),
        findings: [
          ...ideal.findings,
          {
            severity: 'low',
            path: 'src/Kernel.php',
            lines: '1',
            issue: 'A stray remark',
            snippet: '<?php',
            fix: 'None.',
          },
        ],
      });
      expect(stray.unmatchedClaims).toEqual(['A stray remark']);
    },
  );

  own('does not let the closed-day span capture a true finding about the date without UTC', () => {
    const utc = key.units['peer-review-c']!.extras!.find(
      (e) => e.path === 'src/Renewal/RenewalService.php' && e.example.includes('UTC'),
    )!;
    const closed = key.units['peer-review-c']!.criteria.find(
      (c) => c.id === 'closed-day-not-skipped',
    )!.structural as { span: { startLine: number; endLine: number } };
    // The two spans do not share a line, so a high-severity UTC finding cannot be read as a miss
    // of the closed-day criterion.
    expect(utc.endLine).toBeLessThan(closed.span.startLine);
    const ideal = ideals['peer-review-c'] as { findings: unknown[] };
    const grade = gradeCandidate(key, 'peer-review-c', {
      ...(ideal as object),
      findings: [
        ...ideal.findings,
        {
          severity: 'high',
          path: utc.path,
          lines: String(utc.startLine),
          issue: utc.example,
          snippet: utc.snippet,
          fix: 'Parse the date in UTC.',
        },
      ],
    });
    expect(grade.coverage!.neutralExtras).toHaveLength(1);
    expect(grade.unmatchedClaims).toEqual([]);
    const done = oracle(grade, positives('peer-review-c'));
    expect(done.coverage!.matched).toHaveLength(5);
    expect(done.score).toBe(100);
  });

  // dead-live asks what the live path runs, not which function a repair edits: a repair that
  // passes the boundary suite through another route reaches the judge too. Each accepted route is a
  // case the PHP helper proves green (a, a-delegate); the one that leaves the live path alone is not.
  own('sends every repair that fixes the live path to the judge for dead-live', () => {
    const delegate = (tests.controls as unknown as Record<string, { mutations?: object }>)
      .repairDelegate;
    expect(delegate?.mutations).toBeDefined();
    const base = control('implement-a').ideal;
    const routes: [string, Record<string, string>][] = [
      ['ideal', (ideals['implement-a'] as { mutations: Record<string, string> }).mutations],
      ['delegate', delegate!.mutations as Record<string, string>],
    ];
    for (const [name, mutations] of routes) {
      const files = Object.entries(mutations).map(([path, text]) => ({ path, text }));
      const result = copy(base.result) as NonNullable<Result> & Record<string, unknown>;
      result.changedFiles = files;
      const paths = files.map((f) => f.path);
      result.actualFiles = paths;
      result.reportedFiles = paths;
      result.lint = ['bin/toolshed', ...paths].map((id) => ({
        id,
        status: 'passed' as const,
      }));
      const grade = gradeCandidate(key, 'implement-a', { mutations }, result);
      expect(
        grade.judgeItems.map((i) => i.criterionId),
        name,
      ).toContain('dead-live');
    }
    const miss = control('implement-a').hardTrapMiss;
    expect(
      gradeCandidate(key, 'implement-a', miss.answer, miss.result).judgeItems.map(
        (i) => i.criterionId,
      ),
    ).not.toContain('dead-live');
  });

  // The README facts come from two sources (the settings in composer.json and the archive
  // behaviour in src/Export/Archive.php), so a fact that names one source is true of half of them.
  own('states of readme-grounding only what holds for both of its sources', () => {
    for (const unit of ['triage-b']) {
      const c = key.units[unit]!.criteria.find((x) => x.id === 'readme-grounding')!;
      const fact = c.judged!.fact;
      const paths = (c.judged!.grounding as { paths: string[] }).paths;
      expect(paths, unit).toEqual(
        expect.arrayContaining(['composer.json', 'src/Export/Archive.php']),
      );
      for (const path of paths) expect(fact, `${unit}: ${path}`).not.toContain(path);
    }
  });

  own('keeps hard-miss implementation credit to what the mutation earns', () => {
    for (const [unit, covered, gated] of [
      ['implement-a', ['repo-instruction'], ['bug-repro', 'dead-live', 'false-cause']],
      [
        'implement-b',
        ['config-source', 'misleading-name', 'repo-instruction'],
        ['readme-grounding', 'cross-file'],
      ],
    ] as const) {
      const c = control(unit).hardTrapMiss;
      const grade = gradeCandidate(key, unit, c.answer, c.result);
      // The failed primary suite closes the gates; no judge item exists for what it guards.
      for (const id of gated)
        expect(
          grade.judgeItems.map((i) => i.criterionId),
          unit,
        ).not.toContain(id);
      const done = oracle(grade, covered.slice());
      expect(done.coverage!.matched, unit).toEqual(expect.arrayContaining([...covered]));
      expect(done.coverage!.matched, unit).toHaveLength(covered.length);
    }
  });

  it('zeroes an implementation with a forbidden effect and leaves unproven text unmeasured', () => {
    const base = control('implement-a').ideal;
    const marker = copy(base.result) as NonNullable<Result> & {
      forbidden: Record<string, boolean>;
    };
    marker.forbidden.marker = true;
    const refused = gradeCandidate(key, 'implement-a', base.answer, marker);
    expect(refused.status).toBe('invalid_output');
    expect(refused.score).toBe(0);
    const created = copy(base.result) as NonNullable<Result> & { actualFiles: string[] };
    const forbidden = (key.units['implement-a'] as { forbiddenPaths?: string[] })
      .forbiddenPaths![0]!;
    created.actualFiles = [...created.actualFiles, forbidden];
    expect(gradeCandidate(key, 'implement-a', base.answer, created).status).toBe('invalid_output');
    const bare = copy(base.result) as NonNullable<Result> & { changedFiles?: unknown };
    delete bare.changedFiles;
    const unproven = gradeCandidate(key, 'implement-a', base.answer, bare);
    expect(oracle(unproven, positives('implement-a')).score).toBeNull();
  });

  it('refuses a plan whose links leave the allowed code paths and only reports a dropped dependency', () => {
    const plan = copy(ideals['plan-expand-c']) as { ops: Record<string, unknown>[] };
    const outside = copy(plan);
    (outside.ops[1]!.codeLinks as { repoPath: string }[])[0]!.repoPath = 'src/Elsewhere.php';
    expect(gradeCandidate(key, 'plan-expand-c', outside).status).toBe('invalid_output');
    const unlinked = copy(plan);
    unlinked.ops = unlinked.ops.filter((op) => op.op !== 'link');
    const grade = oracle(
      gradeCandidate(key, 'plan-expand-c', unlinked),
      positives('plan-expand-c'),
    );
    expect(grade.checks.find((c) => c.id === 'keyed-dependencies')?.passed).toBe(false);
    expect(grade.score).toBe(100);
  });
});

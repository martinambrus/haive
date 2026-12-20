import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { IMPLEMENT_UNIT, bench, cleanAuthoring } from './support/benchmark-authoring-kit.js';
import { getObject } from '../src/benchmark/manifest-inputs.js';
import {
  calCorpus,
  changeTests,
  withCalibrationGradingKey,
  cleanCalibration,
  CAL_UNIT,
} from './support/benchmark-calibration-authoring.js';
import { publishTo, readPackAt } from './support/benchmark-authoring-kit.js';
import { loadVerificationSource } from '../src/benchmark/verification-source.js';
import { planJudgeCalibration } from '../src/benchmark/judge-calibration.js';
import { CONTESTANT, familyMap, judgeProfile } from './support/benchmark-judge-evidence-fixture.js';
import { canaryWorld, cleanCanary } from './support/benchmark-canary-world.js';

afterEach(() => {
  cleanCanary();
  cleanAuthoring();
  return cleanCalibration();
});

// The two authoring commands meet in one pack: what `key-verification` writes is what `verify-canary` reads.
describe('key-verification, then verify-canary', () => {
  it('a pack with no section is refused, the pack key-verification writes passes the canary', async () => {
    const w = await canaryWorld({ section: 'missing' });
    const unit = ['--unit', IMPLEMENT_UNIT, '--vendor-dir', w.vendorDir];

    const before = await bench(['verify-canary', '--pack', w.packDir, ...unit], w.deps);
    expect(before.code).toBe(3);
    expect(before.raw).toEqual([
      JSON.stringify({ result: 'refused', code: 'verification_missing' }),
    ]);

    const sectionFile = path.join(w.root, 'section.json');
    await writeFile(sectionFile, JSON.stringify(w.section));
    const out = path.join(w.root, 'out');
    const partialArgv = [
      'key-verification',
      '--pack',
      w.packDir,
      '--section',
      sectionFile,
      '--out',
      out,
    ];
    expect((await bench(partialArgv, w.deps)).code).toBe(2); // --author is required

    const done = await bench([...partialArgv, '--author', 'chain-author'], w.deps);
    expect(done.code).toBe(0);
    expect(done.lines[0]).toMatchObject({ result: 'written', packId: w.pack.manifest.packId });

    const after = await bench(['verify-canary', '--pack', out, ...unit], w.deps);
    expect(after.code).toBe(0);
    expect(after.lines).toEqual([
      expect.objectContaining({
        result: 'canary',
        ok: true,
        canary: expect.objectContaining({ status: 'passed', reason: null }),
        candidate: expect.objectContaining({ status: 'ok', passesAll: false }),
        cleanup: 'verified',
      }),
    ]);
  });
});

describe('verification -> calibration -> planning -> canary', () => {
  it('preserves verification identity and enables real calibration planning without executing it', async () => {
    const w = await canaryWorld();
    const originalTests = getObject(w.pack.objects, w.pack.manifest.key.tests) as Record<
      string,
      unknown
    >;
    const input = changeTests(withCalibrationGradingKey(w.pack), (tests) => {
      tests.hidden = originalTests.hidden;
      tests.verification = originalTests.verification;
    });
    const packDir = await publishTo(path.join(w.root, 'ready'), input);
    const target = (pack: typeof input) => ({
      pack,
      unitId: CAL_UNIT,
      profile: judgeProfile(),
      map: familyMap,
      eligibility: {
        contestant: { servedModel: CONTESTANT, cli: 'claude', observedModels: [CONTESTANT] },
        packAuthorFamily: 'openai' as const,
      },
    });
    expect(planJudgeCalibration(target(input))).toEqual({ ok: false, code: 'not_calibratable' });
    const corpusFile = path.join(w.root, 'corpus.json');
    await writeFile(corpusFile, JSON.stringify(calCorpus()));
    const out = path.join(w.root, 'calibrated');
    const forbidden = vi.fn(() => {
      throw new Error('Forbidden capability');
    });
    const result = await bench(
      [
        'key-calibration',
        '--pack',
        packDir,
        '--corpus',
        corpusFile,
        '--out',
        out,
        '--author',
        'chain-author',
      ],
      {
        ...w.deps,
        openStore: forbidden,
        openRunRuntime: forbidden,
        readSecret: forbidden,
        authoring: { ...w.deps.authoring, docker: forbidden },
      },
    );
    expect(result.code).toBe(0);
    expect(forbidden).not.toHaveBeenCalled();
    const next = await readPackAt(out);
    expect(loadVerificationSource(next).planSha256).toBe(loadVerificationSource(input).planSha256);
    expect(loadVerificationSource(next).verifierHash).toBe(
      loadVerificationSource(input).verifierHash,
    );
    const planned = planJudgeCalibration(target(next));
    expect(planned.ok).toBe(true);
    if (planned.ok) expect(planned.plan.entries).toHaveLength(14);
    const unit = ['--unit', IMPLEMENT_UNIT, '--vendor-dir', w.vendorDir];
    const canary = await bench(['verify-canary', '--pack', out, ...unit], w.deps);
    expect(canary.code).toBe(0);
    expect(canary.lines[0]).toMatchObject({ result: 'canary', ok: true, cleanup: 'verified' });
  });
});

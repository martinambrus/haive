import { execFileSync } from 'node:child_process';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import {
  canonicalJson,
  sealManifest,
  sha256,
  validatePack,
} from '@haive/module-benchmarks/pack-codec';
import { CAPTURE_UNIT_IDS, decodeAuthoring } from '../../src/benchmark/authored-inputs.js';
import type { RuntimeEvidence } from '../../src/benchmark/runtime-evidence.js';
import { authoredPacket } from './benchmark-authoring.js';

export const git = (cwd: string, ...args: string[]) =>
  execFileSync(
    'git',
    [
      '-c',
      'core.hooksPath=/dev/null',
      '-c',
      'user.name=Synthetic',
      '-c',
      'user.email=synthetic@invalid.test',
      ...args,
    ],
    {
      cwd,
      env: {
        PATH: process.env.PATH,
        GIT_CONFIG_NOSYSTEM: '1',
        GIT_CONFIG_GLOBAL: '/dev/null',
        GIT_CONFIG_SYSTEM: '/dev/null',
      },
      encoding: 'utf8',
    },
  ).trim();

export const BUILD = `commit:${'a'.repeat(40)}`;
export const PREP_IMAGE = `sha256:${sha256('prep')}`;
export const VERIFY_IMAGE = `sha256:${sha256('verify')}`;
export const uuid = '22222222-2222-4222-8222-222222222222';
export const evidence: RuntimeEvidence = {
  version: 's4b-runtime-evidence-v1',
  preparationImageId: PREP_IMAGE,
  verificationImageId: VERIFY_IMAGE,
  toolchain: null,
};
export const inspectImage = async (id: string) => ({ exists: true, imageId: id });
export const attestDeps = { computeStamp: async () => BUILD };

export const identityOf = (unitId: string, planTarget: string = uuid) => ({
  stepId: unitId.startsWith('implement-')
    ? '07-phase-2-implement'
    : unitId === 'plan-expand-c'
      ? '01-plan-build'
      : unitId === 'peer-review-c'
        ? '08c-code-review'
        : '00-triage',
  shape:
    unitId === 'plan-expand-c' || unitId === 'peer-review-c'
      ? ('mining' as const)
      : ('llm' as const),
  agentId:
    unitId === 'plan-expand-c'
      ? `plan-expand-${planTarget}-p1`
      : unitId === 'peer-review-c'
        ? 'peer-reviewer'
        : null,
  seat: unitId === 'plan-expand-c' ? 'expand' : unitId === 'peer-review-c' ? 'peer-reviewer' : null,
});

/** A miniature two-commit repository, its bundles and a sealed pack whose fixture slots still hold the capture placeholder. */
export async function buildCaptureFixture(
  scratch: string,
  options: { realPlanTarget?: boolean; sourcePadLines?: number } = {},
) {
  const indexPhp = `<?php // baseline\n${Array.from(
    { length: options.sourcePadLines ?? 0 },
    (_, i) => `// Padding line ${i} for a larger corpus snapshot.\n`,
  ).join('')}`;
  const source = path.join(scratch, 'source');
  await mkdir(path.join(source, 'src'), { recursive: true });
  git(source, 'init', '-q');
  await writeFile(path.join(source, 'src/index.php'), indexPhp);
  await writeFile(path.join(source, 'README.md'), '# Synthetic\n\nA tiny app.\n');
  git(source, 'add', '.');
  git(source, 'commit', '-qm', 'Initial');
  git(source, 'tag', 'initial');
  const initialTree = git(source, 'rev-parse', 'HEAD^{tree}');
  const initialCommit = git(source, 'rev-parse', 'HEAD');
  git(source, 'bundle', 'create', path.join(scratch, 'initial.bundle'), 'refs/tags/initial');
  await writeFile(path.join(source, 'src/added.php'), '<?php // review addition\n');
  git(source, 'add', '-A');
  git(source, 'commit', '-qm', 'Review');
  git(source, 'tag', 'review');
  const reviewTree = git(source, 'rev-parse', 'HEAD^{tree}');
  const reviewCommit = git(source, 'rev-parse', 'HEAD');
  git(source, 'bundle', 'create', path.join(scratch, 'review.bundle'), 'refs/tags/review');
  const initialBytes = await readFile(path.join(scratch, 'initial.bundle'));
  const reviewBytes = await readFile(path.join(scratch, 'review.bundle'));

  const p = authoredPacket();
  const documents = p.documents;
  const objects = new Map<string, Buffer>();
  const put = (value: Buffer | string | object) => {
    const data = Buffer.isBuffer(value)
      ? value
      : Buffer.from(typeof value === 'string' ? value : canonicalJson(value));
    const ref = { sha256: sha256(data), bytes: data.length };
    objects.set(ref.sha256, data);
    return ref;
  };
  const files = [
    ['README.md', '# Synthetic\n\nA tiny app.\n'],
    ['src/index.php', indexPhp],
  ].map(([file, text]) => ({ path: file!, mode: '100644' as const, ...put(text!) }));
  const bundleObject = put(initialBytes);
  const facts = put({
    review: {
      commit: reviewCommit,
      bundle: {
        encoding: 'base64',
        data: reviewBytes.toString('base64'),
        bytes: reviewBytes.length,
        sha256: sha256(reviewBytes),
      },
    },
  });
  const todo = put({ todo: 'TODO_S4b' });
  let planTarget = uuid;
  if (options.realPlanTarget) {
    const first = decodeAuthoring(p.authoring, p);
    planTarget = first.logicalIds[first.plan.find((n) => n.target)!.logicalId]!;
  }
  const { inputHash: _i, keyHash: _k, ...body } = p.pack.manifest;
  const base = p.pack.manifest.inputs.fixtures[0]!;
  const tasks = p.pack.manifest.inputs.tasks;
  for (const [hash, bytes] of p.pack.objects) objects.set(hash, bytes);
  const runtime = put({
    image: VERIFY_IMAGE,
    php: '8.3.0',
    composerLockSha256: sha256('lock'),
    composerPharSha256: sha256('composer'),
    vendorSha256: sha256('vendor'),
    packages: [],
    vendorBytesTracked: false,
    installPolicy: { networkDuringSamples: false, plugins: false, scripts: false },
  });
  const manifest = sealManifest({
    ...body,
    repository: { commit: initialCommit, tree: initialTree, bundleObject },
    inputs: {
      tasks,
      files,
      fixtures: CAPTURE_UNIT_IDS.map((unitId) => ({
        ...base,
        unitId,
        ...identityOf(unitId, planTarget),
        detect: todo,
        form: todo,
        upstream: todo,
        preparation: todo,
        sourcePrompt: todo,
        finalPrompt: todo,
        environment: todo,
        applyMode: unitId.startsWith('implement-') ? ('isolated-once' as const) : ('none' as const),
      })),
      state: todo,
      retrieval: todo,
      runtime,
    },
    key: { ...body.key, facts },
  });
  const referenced = new Set<string>();
  const visit = (v: unknown) => {
    if (!v || typeof v !== 'object') return;
    if ('sha256' in v && 'bytes' in v) referenced.add(String(v.sha256));
    else Object.values(v).forEach(visit);
  };
  visit(manifest);
  for (const hash of [...objects.keys()]) if (!referenced.has(hash)) objects.delete(hash);
  const fixturePack = validatePack({ manifest, objects });
  const authoring = {
    ...p.authoring,
    repository: {
      initial: { commit: initialCommit, gitTree: initialTree },
      review: { commit: reviewCommit, gitTree: reviewTree },
    },
  };
  const authored = decodeAuthoring(authoring, { pack: fixturePack, documents });
  return { fixturePack, authoring, authored, documents };
}

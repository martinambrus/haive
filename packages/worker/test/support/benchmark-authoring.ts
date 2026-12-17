import { sealManifest, sha256 } from '@haive/module-benchmarks/pack-codec';
import { fixture } from './benchmark-fixture.js';

export function authoredPacket() {
  const pack = fixture();
  const taskRefs = ['A', 'B', 'C'].map((letter) => {
    const body = Buffer.from(
      JSON.stringify({ title: `Task ${letter}`, statement: `Requested behavior ${letter}.` }),
    );
    const ref = { sha256: sha256(body), bytes: body.length };
    pack.objects.set(ref.sha256, body);
    return ref;
  });
  const { inputHash: _i, keyHash: _k, ...body } = sealManifest(pack.manifest);
  body.inputs.tasks = taskRefs;
  const units = [
    'triage-a',
    'triage-b',
    'triage-c',
    'implement-a',
    'implement-b',
    'plan-expand-c',
    'peer-review-c',
  ] as const;
  body.inputs.fixtures = units.map((unitId) => ({ ...pack.manifest.inputs.fixtures[0]!, unitId }));
  const sealed = { ...pack, manifest: sealManifest(body) };
  const documents = new Map([
    ['kb/index-background.md', Buffer.from('[Background](background.md)')],
    ['kb/index-planning.md', Buffer.from('[Planning](planning.md)')],
    ['kb/background.md', Buffer.from('Ordinary architecture and conventions.')],
    ['kb/planning.md', Buffer.from('# Task C\n\nRequested behavior C.')],
  ]);
  const authoring = {
    version: 's4b-authoring-v1' as const,
    packId: sealed.manifest.packId,
    family: null,
    repository: {
      initial: {
        commit: sealed.manifest.repository.commit,
        gitTree: sealed.manifest.repository.tree,
      },
      review: { commit: 'c'.repeat(40), gitTree: 'd'.repeat(40) },
    },
    clock: '2026-12-16T00:00:00.000Z',
    seed: 'synthetic',
    tasks: {
      a: {
        input: 0,
        title: { kind: 'pointer', value: '/title' },
        description: { kind: 'pointer', value: '/statement' },
        category: null,
      },
      b: {
        input: 1,
        title: { kind: 'pointer', value: '/title' },
        description: { kind: 'pointer', value: '/statement' },
        category: null,
      },
      c: {
        input: 2,
        title: { kind: 'pointer', value: '/title' },
        description: { kind: 'pointer', value: '/statement' },
        category: null,
      },
    },
    documents: {
      '.haive-data/knowledge_base/background.md': 'kb/background.md',
      '.haive-data/knowledge_base/planning.md': 'kb/planning.md',
    } as Record<string, string>,
    plan: [
      {
        logicalId: 'root',
        parentLogicalId: null,
        title: 'Project',
        body: '',
        kind: 'component',
        taskable: false,
        ordinal: 0,
        target: false,
      },
      {
        logicalId: 'target',
        parentLogicalId: 'root',
        title: 'Task C',
        body: 'Requested behavior C.',
        kind: 'component',
        taskable: false,
        ordinal: 0,
        target: true,
      },
    ],
    units: Object.fromEntries(
      units.map((unitId) => [
        unitId,
        {
          task: unitId.endsWith('-a') ? 'a' : unitId.endsWith('-b') ? 'b' : 'c',
          overlay: [
            '.haive-data/knowledge_base/index.md',
            unitId === 'plan-expand-c'
              ? '.haive-data/knowledge_base/planning.md'
              : '.haive-data/knowledge_base/background.md',
          ],
          documents: {
            '.haive-data/knowledge_base/index.md':
              unitId === 'plan-expand-c' ? 'kb/index-planning.md' : 'kb/index-background.md',
          } as Record<string, string>,
          spec: { stage: 'absent' },
          summary: '',
          feedback: '',
          form: {},
        },
      ]),
    ),
  };
  return { pack: sealed, documents, authoring };
}

// Kept in step with packages/worker/test/support/benchmark-fixture.ts; the module must not import worker files.
import { createHash, randomBytes } from 'node:crypto';
export const hash = (bytes: string | Buffer) => createHash('sha256').update(bytes).digest('hex');
export function fixture() {
  const data = Buffer.from('synthetic input\n');
  const answer = Buffer.from('synthetic answer\n');
  const ref = { sha256: hash(data), bytes: data.length };
  const snapshot = Buffer.from('{"synthetic":"snapshot"}');
  const snapshotRef = { sha256: hash(snapshot), bytes: snapshot.length };
  const keyRef = { sha256: hash(answer), bytes: answer.length };
  const manifest = {
    schemaVersion: 1 as const,
    packId: 'synthetic-v1',
    topicTags: ['php'],
    stack: ['php:8.3'],
    provenance: 'public-authored' as const,
    generator: { kind: 'human' as const, family: null, model: null },
    repository: { commit: 'a'.repeat(40), tree: 'b'.repeat(40), bundleObject: ref },
    inputs: {
      tasks: [ref],
      fixtures: [
        {
          unitId: 'triage-a',
          stepId: '00-triage',
          shape: 'llm' as const,
          agentId: null,
          seat: null,
          detect: ref,
          form: ref,
          upstream: ref,
          preparation: ref,
          sourcePrompt: ref,
          finalPrompt: ref,
          stepSourceHash: hash('step'),
          environment: ref,
          applyMode: 'none' as const,
          retrievalSnapshot: snapshotRef,
        },
      ],
      files: [{ ...ref, path: 'src/main.php', mode: '100644' as const }],
      state: ref,
      retrieval: ref,
      runtime: ref,
    },
    key: { facts: keyRef, tests: keyRef, ideals: keyRef, rubric: keyRef, correctionLog: keyRef },
  };
  return {
    manifest,
    objects: new Map([
      [ref.sha256, data],
      [keyRef.sha256, answer],
      [snapshotRef.sha256, snapshot],
    ]),
  };
}
export const secret = () => randomBytes(24).toString('hex');

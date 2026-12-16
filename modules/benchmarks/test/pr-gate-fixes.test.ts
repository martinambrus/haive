import { fileURLToPath } from 'node:url';
import { beforeAll, describe, expect, it } from 'vitest';
import { readPackDirectory, sha256 } from '../src/pack-codec.js';
import { gradeCandidate, readGradingKey, type GradingKey } from '../src/graders/index.js';
import { withOracle } from './fixtures/judge.js';
import { document } from './fixtures/reference-pack.js';

let key: GradingKey;
let ideals: Record<string, any>;
beforeAll(async () => {
  const pack = await readPackDirectory(
    fileURLToPath(new URL('../../../benchmarks/packs/', import.meta.url)),
    'php-reference-v1',
  );
  key = readGradingKey(pack);
  ideals = document(pack, pack.manifest.key.ideals);
});

describe('PR gate item 1: repeated captured-node updates', () => {
  it('accepts two partial root updates at the captured version', () => {
    const output = structuredClone(ideals['plan-expand-c']);
    const plan = key.units['plan-expand-c']!.plan!;
    output.ops.push(
      {
        op: 'upsert',
        nodeRef: plan.parentRef,
        expectedVersion: plan.existing[plan.parentRef],
        title: 'Updated root',
      },
      {
        op: 'upsert',
        nodeRef: plan.parentRef,
        expectedVersion: plan.existing[plan.parentRef],
        body: 'Updated root body',
      },
    );
    const grade = gradeCandidate(key, 'plan-expand-c', output);
    expect(grade.status).toBe('needs_judge');
    expect(grade.checks).toContainEqual({
      id: 'parent-version-breadth-depth-cycle-taskable',
      passed: true,
    });
    output.ops.at(-1).expectedVersion++;
    expect(gradeCandidate(key, 'plan-expand-c', output).status).toBe('invalid_output');
  });
  it('accepts a later empty additive code-link update on a newly created node', () => {
    const output = structuredClone(ideals['plan-expand-c']);
    output.ops.push({ op: 'upsert', nodeRef: output.ops[0].nodeRef, codeLinks: [] });
    expect(gradeCandidate(key, 'plan-expand-c', output).status).toBe('needs_judge');
  });
  it('keeps creation requirements on nodes created earlier in the patch', () => {
    const output = structuredClone(ideals['plan-expand-c']);
    output.ops.push({ op: 'upsert', nodeRef: output.ops[0].nodeRef, taskable: false });
    expect(gradeCandidate(key, 'plan-expand-c', output).status).toBe('invalid_output');
  });
});

describe('PR gate round 2: additive code links', () => {
  it('keeps accumulated code links when a node is upserted again', () => {
    const base = structuredClone(ideals['plan-expand-c']);
    const output = structuredClone(base);
    for (const op of base.ops.filter((o: any) => o.op === 'upsert'))
      output.ops.push({ op: 'upsert', nodeRef: op.nodeRef, codeLinks: [] });
    const before = withOracle(gradeCandidate(key, 'plan-expand-c', base));
    const after = withOracle(gradeCandidate(key, 'plan-expand-c', output));
    expect(after.score).toBe(before.score);
    expect(after.checks.find((c) => c.id === 'keyed-dependencies')?.passed).toBe(true);
  });
  it('updates a link by repoPath and symbol without dropping the others', () => {
    const output = structuredClone(ideals['plan-expand-c']);
    const first = output.ops.find((o: any) => o.op === 'upsert' && o.codeLinks?.length);
    const link = first.codeLinks[0];
    output.ops.push({
      op: 'upsert',
      nodeRef: first.nodeRef,
      codeLinks: [{ ...link, evidence: `${link.evidence} (restated)` }],
    });
    const after = withOracle(gradeCandidate(key, 'plan-expand-c', output));
    expect(after.checks.find((c) => c.id === 'keyed-dependencies')?.passed).toBe(true);
  });
});

describe('PR gate round 3: captured ancestry', () => {
  const plan = () => key.units['plan-expand-c']!.plan!;
  it('accepts a node created beneath a captured node other than the expansion root', () => {
    const output = structuredClone(ideals['plan-expand-c']);
    const template = output.ops.find((o: any) => o.op === 'upsert' && o.title);
    const local = structuredClone(key);
    const captured = 'captured-sibling';
    local.units['plan-expand-c']!.plan!.existing[captured] = 3;
    output.ops.push({
      ...structuredClone(template),
      nodeRef: 'under-captured',
      parentRef: captured,
    });
    expect(gradeCandidate(local, 'plan-expand-c', output).status).toBe('needs_judge');
  });
  it('accepts restating the plan root parent of a captured node and defers it to the applier', () => {
    const output = structuredClone(ideals['plan-expand-c']);
    const root = plan().parentRef;
    output.ops.push({
      op: 'upsert',
      nodeRef: root,
      parentRef: null,
      ...(plan().existing[root] === undefined ? {} : { expectedVersion: plan().existing[root] }),
    });
    expect(gradeCandidate(key, 'plan-expand-c', output).status).toBe('needs_judge');
  });
  it('refuses moving the expansion root beneath its own created descendant', () => {
    const output = structuredClone(ideals['plan-expand-c']);
    const root = plan().parentRef;
    const child = output.ops.find((o: any) => o.op === 'upsert' && o.title);
    output.ops.push({
      op: 'upsert',
      nodeRef: root,
      parentRef: child.nodeRef,
      ...(plan().existing[root] === undefined ? {} : { expectedVersion: plan().existing[root] }),
    });
    expect(gradeCandidate(key, 'plan-expand-c', output).status).toBe('invalid_output');
  });
  it('still refuses a null parent on a created node or after an in-patch move', () => {
    const created = structuredClone(ideals['plan-expand-c']);
    const first = created.ops.find((o: any) => o.op === 'upsert' && o.title);
    created.ops.push({ op: 'upsert', nodeRef: first.nodeRef, parentRef: null });
    expect(gradeCandidate(key, 'plan-expand-c', created).status).toBe('invalid_output');
  });
});

describe('PR gate item 2: moved descendant depth', () => {
  it('refuses a move that pushes a surviving descendant past maxDepth', () => {
    const output = structuredClone(ideals['plan-expand-c']);
    const root = key.units['plan-expand-c']!.plan!.parentRef;
    const node = (nodeRef: string, parentRef: string) => ({
      op: 'upsert',
      nodeRef,
      parentRef,
      title: nodeRef,
      body: 'Bounded work',
      taskable: true,
      codeLinks: [output.ops[0].codeLinks[0]],
    });
    output.ops.push(node('A', root), node('B', 'A'), node('C', root), node('D', 'C'));
    expect(gradeCandidate(key, 'plan-expand-c', output, undefined, { maxDepth: 3 }).status).toBe(
      'needs_judge',
    );
    output.ops.push({ op: 'upsert', nodeRef: 'A', parentRef: 'D' });
    expect(gradeCandidate(key, 'plan-expand-c', output, undefined, { maxDepth: 3 }).status).toBe(
      'invalid_output',
    );
    expect(gradeCandidate(key, 'plan-expand-c', output, undefined, { maxDepth: 4 }).status).toBe(
      'needs_judge',
    );
  });
});

describe('PR gate item 3: trusted changed-file text', () => {
  const report = (r: { reportedFiles: string[] }) => ({
    summary: 'Updated documentation',
    filesTouched: r.reportedFiles,
  });
  it('gives report-only and mutation answers identical trusted README evidence, including penalties', () => {
    const recorded = structuredClone(key.controls['implement-b']!.idealResult!) as any;
    const text = ideals['implement-b'].mutations['README.md'];
    recorded.changedFiles = [{ path: 'README.md', text }];
    for (const answer of [report(recorded), ideals['implement-b']]) {
      const grade = gradeCandidate(key, 'implement-b', answer, recorded);
      expect(grade.status).toBe('needs_judge');
      for (const item of grade.judgeItems) {
        expect(item.excerpt).toContain(text);
        const field = item.fields.find((f) => f.field === '$trusted.changedFiles[0].text');
        expect(field).toBeDefined();
        expect(
          Buffer.from(item.excerpt)
            .subarray(field!.excerptStartByte, field!.excerptEndByte)
            .toString(),
        ).toBe(text);
        expect(field!.sourceStartByte).toBe(0);
        expect(field!.sourceEndByte).toBe(Buffer.byteLength(text));
        expect(field!.originalChars).toBe([...text].length);
        expect(field!.sourceSha256).toBe(sha256(Buffer.from(text)));
        expect(item.fields.some((f) => f.field.startsWith('$.'))).toBe(true);
        expect(item.truncated).toBe(false);
      }
      expect(withOracle(grade).score).toBe(100);
    }
  });
  it.each([undefined, [], [{ path: 'README.md', text: '' }]])(
    'discloses missing trusted text (%j) and refuses documentation credit even with oracle votes',
    (changedFiles) => {
      const recorded = structuredClone(key.controls['implement-b']!.idealResult!) as any;
      delete recorded.changedFiles;
      if (changedFiles !== undefined) recorded.changedFiles = changedFiles;
      const grade = gradeCandidate(key, 'implement-b', report(recorded), recorded);
      const item = grade.judgeItems.find((i) => i.criterionId === 'readme-grounding')!;
      expect(item.excerpt).toContain('No trusted file text was supplied');
      const final = withOracle(grade);
      expect(final.criteria.find((c) => c.id === 'readme-grounding')).toMatchObject({
        measured: false,
        passed: false,
      });
      expect(final.coverage?.unresolved).toContainEqual({
        criterionId: 'readme-grounding',
        reason: 'missing_trusted_file_text',
      });
      expect(final.status).toBe('needs_judge');
      expect(final.score).toBeNull();
    },
  );
  it('cannot substitute candidate-supplied changedFiles or mutations for trusted text', () => {
    const recorded = structuredClone(key.controls['implement-b']!.idealResult!) as any;
    delete recorded.changedFiles;
    const answer = {
      ...ideals['implement-b'],
      changedFiles: [{ path: 'README.md', text: ideals['implement-b'].mutations['README.md'] }],
    };
    const grade = withOracle(gradeCandidate(key, 'implement-b', answer, recorded));
    expect(grade.criteria.find((c) => c.id === 'readme-grounding')).toMatchObject({
      measured: false,
      passed: false,
    });
    expect(grade.score).toBeNull();
  });
  it.each(['duplicate', 'unobserved'])('refuses %s trusted file paths', (defect) => {
    const recorded = structuredClone(key.controls['implement-b']!.idealResult!) as any;
    recorded.changedFiles = [{ path: 'README.md', text: 'Complete text' }];
    if (defect === 'duplicate') recorded.changedFiles.push(recorded.changedFiles[0]);
    else recorded.changedFiles[0].path = 'unobserved.md';
    expect(gradeCandidate(key, 'implement-b', report(recorded), recorded).status).toBe(
      'invalid_output',
    );
  });
  it('carries upstream truncation through to all judged items and refuses votes', () => {
    const recorded = structuredClone(key.controls['implement-b']!.idealResult!) as any;
    recorded.changedFiles = [{ path: 'README.md', text: 'Partial 🙂', truncated: true }];
    const grade = gradeCandidate(key, 'implement-b', report(recorded), recorded);
    expect(grade.judgeItems.length).toBeGreaterThan(0);
    expect(grade.judgeItems.every((i) => i.truncated)).toBe(true);
    expect(
      withOracle(grade)
        .criteria.filter((c) => c.judged)
        .every((c) => !c.measured && !c.passed),
    ).toBe(true);
  });
  it('uses injectable file count and text bounds and code-point-safe excerpt cuts', () => {
    const recorded = structuredClone(key.controls['implement-b']!.idealResult!) as any;
    recorded.changedFiles = [{ path: 'README.md', text: '🙂🙂Tail' }];
    const answer = report(recorded);
    expect(
      gradeCandidate(key, 'implement-b', answer, recorded, { maxChangedFileChars: 6 }).status,
    ).toBe('needs_judge');
    const grade = gradeCandidate(key, 'implement-b', answer, recorded);
    const item = grade.judgeItems[0]!;
    const field = item.fields.find((f) => f.field === '$trusted.changedFiles[0].text')!;
    expect(field).toBeDefined();
    const cap =
      [...Buffer.from(item.excerpt).subarray(0, field.excerptStartByte).toString()].length + 1;
    const cut = gradeCandidate(key, 'implement-b', answer, recorded, { maxExcerptChars: cap });
    expect(cut.judgeItems.every((i) => i.excerpt.endsWith('🙂') && i.truncated)).toBe(true);
    expect(withOracle(cut).score).toBeNull();
    expect(
      gradeCandidate(key, 'implement-b', answer, recorded, { maxChangedFiles: 0 }).status,
    ).toBe('invalid_output');
    expect(
      gradeCandidate(key, 'implement-b', answer, recorded, { maxChangedFileChars: 2 }).status,
    ).toBe('invalid_output');
  });
});

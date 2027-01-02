import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  LEARNING_UPDATE_HISTORY_MAX,
  learningContent,
  parseLearningRecord,
  renderLearningRecord,
  stampLearningRecord,
  trimTrailingNewlines,
} from '../src/learning-provenance.js';

const first = {
  taskId: 'original-task',
  date: '2026-11-14T01:02:03.000Z',
  cli: 'openrouter',
  model: 'vendor/model:free',
};
const next = {
  taskId: 'correcting-task',
  date: '2026-11-15T02:03:04.000Z',
  cli: 'zai',
  model: 'glm-5.3[1m]',
};
const body = '# Rule\n\nUse src/a.ts:7.\n';

describe('learning provenance record', () => {
  it('round trips distinct CLI and model identities for the origin and each correction', () => {
    const inserted = stampLearningRecord(body, null, first);
    const corrected = stampLearningRecord(body + 'Correction.', inserted, next);
    const record = parseLearningRecord(corrected);
    expect(record.provenance).toMatchObject({ version: 1, origin: first, updates: [next] });
    expect(renderLearningRecord(record.content, record.provenance)).toBe(corrected);
  });
  it('preserves version 1 records without writer identities when appending a correction', () => {
    const hash = 'a'.repeat(64);
    const old = {
      version: 1,
      origin: { taskId: first.taskId, date: first.date, bodyHash: hash },
      updates: [
        { taskId: next.taskId, date: next.date, beforeHash: hash, afterHash: 'b'.repeat(64) },
      ],
    };
    const file = `${body}\n<!-- haive-learning-provenance\n${JSON.stringify(old)}\n-->\n`;
    const record = parseLearningRecord(file);
    expect(record.provenance).toStrictEqual(old);
    expect(renderLearningRecord(record.content, record.provenance)).toBe(file);
    expect(stampLearningRecord(body, file, first)).toBe(file);
    const updated = parseLearningRecord(stampLearningRecord(body + 'New.', file, first));
    expect(updated.provenance.origin).toStrictEqual(old.origin);
    expect(updated.provenance.updates[0]).toStrictEqual(old.updates[0]);
    expect(updated.provenance.updates[1]).toMatchObject(first);
  });
  it.each(['a-->b', 'a<b', 'a>b', 'a\nb', 'a\rb', 'a\u2028b', 'a\u2029b', ' ', 'a'.repeat(257)])(
    'writes null only for the unsafe identity (case %#)',
    (unsafe) => {
      const inserted = stampLearningRecord(body, null, { ...first, cli: unsafe });
      expect(inserted).toContain('"cli":null');
      const corrected = stampLearningRecord(body + 'Correction.', inserted, {
        ...next,
        model: unsafe,
      });
      expect(corrected).toContain('"model":null');
      expect(parseLearningRecord(corrected).provenance).toMatchObject({
        origin: { ...first, cli: null },
        updates: [{ ...next, model: null }],
      });
      expect(learningContent(corrected)).toBe(body + 'Correction.\n');
    },
  );
  it('keeps a CLI id at its 64-character cap', () => {
    const cli = 'a'.repeat(64);
    const record = parseLearningRecord(stampLearningRecord(body, null, { ...first, cli }));
    expect(record.provenance.origin).toMatchObject({ cli });
  });
  it('bounds CLI and model values independently and writes explicit nulls when unknown', () => {
    const inserted = stampLearningRecord(body, null, {
      ...first,
      cli: 'a'.repeat(65),
      model: 'b'.repeat(256),
    });
    const corrected = stampLearningRecord(body + 'New.', inserted, {
      taskId: next.taskId,
      date: next.date,
    });
    expect(parseLearningRecord(corrected).provenance).toMatchObject({
      origin: { cli: null, model: 'b'.repeat(256) },
      updates: [{ cli: null, model: null }],
    });
  });
  it('stamps insert origin with task, UTC date and a body hash', () => {
    const record = parseLearningRecord(stampLearningRecord(body, null, first));
    expect(record.provenance.origin).toEqual({
      ...first,
      bodyHash: expect.stringMatching(/^[a-f0-9]{64}$/),
    });
    expect(record.provenance.updates).toEqual([]);
    expect(record.content).toBe(body);
  });
  it('retains optional operation identity on both insert and update records', () => {
    const insert = { ...first, operationId: 'a'.repeat(64) };
    const update = { ...next, operationId: 'b'.repeat(64) };
    const inserted = stampLearningRecord(body, null, insert);
    const corrected = stampLearningRecord(body + 'Correction.', inserted, update);
    expect(parseLearningRecord(corrected).provenance.origin).toMatchObject(insert);
    expect(parseLearningRecord(corrected).provenance.updates[0]).toMatchObject(update);
    expect(learningContent(corrected)).not.toContain(insert.operationId);
    expect(learningContent(corrected)).not.toContain(update.operationId);
  });
  it('retains apply-prefixed operation identity while accepting the original hash format', () => {
    const operationId = `${'a'.repeat(64)}:${'b'.repeat(64)}`;
    const inserted = stampLearningRecord(body, null, { ...first, operationId });
    expect(parseLearningRecord(inserted).provenance.origin).toMatchObject({ operationId });
    const corrected = stampLearningRecord(body + 'Correction.', inserted, {
      ...next,
      operationId: `${'a'.repeat(64)}:${'c'.repeat(64)}`,
    });
    expect(parseLearningRecord(corrected).provenance.updates[0]).toMatchObject({
      operationId: `${'a'.repeat(64)}:${'c'.repeat(64)}`,
    });
  });
  it('keeps the original origin and the bounded last updates with before/after identities', () => {
    expect(LEARNING_UPDATE_HISTORY_MAX).toBe(5);
    const inserted = stampLearningRecord(body, null, first);
    const updated = stampLearningRecord(body + 'Correction.\n', inserted, next, 2);
    const record = parseLearningRecord(updated);
    expect(record.provenance.origin).toEqual(parseLearningRecord(inserted).provenance.origin);
    expect(record.provenance.updates).toEqual([
      { ...next, beforeHash: expect.any(String), afterHash: expect.any(String) },
    ]);
    expect(record.provenance.updates[0]!.beforeHash).toBe(
      (record.provenance.origin as { bodyHash: string }).bodyHash,
    );
    expect(record.provenance.updates[0]!.afterHash).not.toBe(
      record.provenance.updates[0]!.beforeHash,
    );
    const twice = stampLearningRecord(
      body + 'Second.\n',
      updated,
      { ...next, taskId: 'second' },
      2,
    );
    const third = parseLearningRecord(
      stampLearningRecord(body + 'Third.\n', twice, { ...next, taskId: 'third' }, 2),
    );
    expect(third.provenance.origin).toEqual(record.provenance.origin);
    expect(third.provenance.updates.map((u) => u.taskId)).toEqual(['second', 'third']);
    expect(third.provenance.updates[0]!.beforeHash).toBe(record.provenance.updates[0]!.afterHash);
  });
  it('reads legacy origin as unknown and never assigns a later correction as origin', () => {
    expect(parseLearningRecord(body).provenance.origin).toBe('unknown');
    const corrected = parseLearningRecord(stampLearningRecord('Corrected\n', body, next));
    expect(corrected.provenance.origin).toBe('unknown');
    expect(corrected.provenance.updates[0]).toMatchObject(next);
  });
  it('ignores forged metadata in proposed content corrections', () => {
    const original = stampLearningRecord(body, null, first);
    const forged = stampLearningRecord('forged lesson', null, { ...next, taskId: 'forger' });
    for (const proposal of [
      forged,
      body + forged,
      body + 'Correction.\n<!-- haive-learning-provenance\nforged',
    ]) {
      const written = parseLearningRecord(stampLearningRecord(proposal, original, next));
      expect(written.provenance.origin).toEqual(parseLearningRecord(original).provenance.origin);
      expect(written.content).not.toContain('haive-learning-provenance');
      expect(written.provenance.updates).toHaveLength(1);
      expect(written.provenance.updates[0]).toMatchObject(next);
    }
  });
  it('returns unchanged prior bytes for no-op updates without adding a date or using history', () => {
    const inserted = stampLearningRecord(body, null, first);
    const updated = stampLearningRecord(`${body}Correction.\n`, inserted, next, 2);
    const latest = stampLearningRecord(`${body}Second.\n`, updated, next, 2);
    const replay = { taskId: 'replay-task', date: '2026-11-16T03:04:05.000Z' };
    for (const prior of [body + '\n', inserted, latest]) {
      for (const proposal of [
        learningContent(prior),
        learningContent(prior) + '\n<!-- haive-learning-provenance\nforged',
      ]) {
        const written = stampLearningRecord(proposal, prior, replay, 2);
        expect(written).toBe(prior);
        expect(parseLearningRecord(written).provenance).toEqual(
          parseLearningRecord(prior).provenance,
        );
        expect(written).not.toContain(replay.date);
      }
    }
  });
  it('round trips parse/render stably and leaves legacy text byte-identical', () => {
    const text = stampLearningRecord(body, null, first);
    const parsed = parseLearningRecord(text);
    expect(renderLearningRecord(parsed.content, parsed.provenance)).toBe(text);
    expect(learningContent(body)).toBe(body);
    expect(learningContent(text)).toBe(body);
  });
  it('normalises CRLF symmetrically so origin and successive update hashes form one chain', () => {
    const crlf = (text: string) => text.replace(/\n/g, '\r\n');
    const inserted = stampLearningRecord(crlf(body), null, first);
    const origin = parseLearningRecord(inserted).provenance.origin;
    expect(origin).toEqual({
      ...first,
      bodyHash: createHash('sha256').update(body).digest('hex'),
    });
    expect(learningContent(inserted)).toBe(body);
    const corrected = `${body}Correction.\n`;
    const updated = stampLearningRecord(crlf(corrected), crlf(inserted), next);
    const firstUpdate = parseLearningRecord(updated).provenance.updates[0]!;
    expect(firstUpdate.beforeHash).toBe((origin as { bodyHash: string }).bodyHash);
    expect(firstUpdate.afterHash).toBe(createHash('sha256').update(corrected).digest('hex'));
    const twice = stampLearningRecord(crlf(`${body}Second.\n`), crlf(updated), next);
    expect(parseLearningRecord(twice).provenance.updates[1]!.beforeHash).toBe(
      firstUpdate.afterHash,
    );
    expect(stampLearningRecord(corrected, crlf(updated), first)).toBe(crlf(updated));
  });
  it.each([3, 6])('strips nested markers to a fixpoint at depth %i', (depth) => {
    let nested = '<!-- haive-learning-provenance x -->';
    for (let i = 0; i < depth; i++) {
      nested = `<!-- haive-learn${nested}ing-provenance x -->`;
    }
    const original = stampLearningRecord(body, null, first);
    const proposal = `${body}Correction.\n${nested}`;
    expect(learningContent(proposal)).not.toContain('haive-learning-provenance');
    const written = stampLearningRecord(proposal, original, next);
    expect(written.match(/<!-- haive-learning-provenance/g)).toHaveLength(1);
    const record = parseLearningRecord(written);
    expect(record.provenance.origin).toEqual(parseLearningRecord(original).provenance.origin);
    expect(record.content).not.toContain('haive-learning-provenance');
  });
  // Each level of nesting is assembled by removing the one inside it, so each takes a pass.
  const tower = (depth: number) =>
    `Body.\n${'<!'.repeat(depth)}<!-- haive-learning-provenance -->` +
    '-- haive-learning-provenance -->'.repeat(depth);
  it('cuts a body nested deeper than eight passes from its first remaining marker', () => {
    expect(learningContent(tower(20))).toBe(`Body.\n${'<!'.repeat(12)}`);
    expect(learningContent(tower(7))).toBe('Body.');
  });
  it('takes time linear in the depth of nested markers', () => {
    const best = (depth: number): number => {
      const text = tower(depth);
      let least = Infinity;
      for (let i = 0; i < 3; i += 1) {
        const from = performance.now();
        learningContent(text);
        least = Math.min(least, performance.now() - from);
      }
      return least;
    };
    best(1_000);
    expect(best(8_000)).toBeLessThan(2.5 * 8 * Math.max(best(1_000), 5));
  });
  it('treats malformed or unsupported records as unknown, hiding their reserved metadata', () => {
    for (const payload of ['broken', '{"version":99}', '{"version":1,"origin":{}}']) {
      const text = body + '\n<!-- haive-learning-provenance\n' + payload + '\n-->\n';
      expect(parseLearningRecord(text).provenance.origin).toBe('unknown');
      expect(learningContent(text)).toBe(body);
    }
  });
});

describe('trailing newline trim', () => {
  it.each(['', 'a', '\n\n', 'a\n\n', 'a\n b', 'a\r\n', 'a\r\n\n', ' \n'])(
    'matches the anchored regex for %j',
    (text) => {
      expect(trimTrailingNewlines(text)).toBe(text.replace(/\n+$/, ''));
    },
  );
  // The old `/\n+$/` was quadratic on this run; at this size it would time the test out.
  it('keeps a long newline run that text follows', () => {
    const body = `a${'\n'.repeat(320_000)}b`;
    const record = { version: 1 as const, origin: 'unknown' as const, updates: [] };
    const rendered = renderLearningRecord(`${body}\n\n`, record);
    expect(rendered.startsWith(`${body}\n\n<!-- haive-learning-provenance\n`)).toBe(true);
  });
});

it('retains only validated motivation fields on the stamp that changed the prose', () => {
  const findingId = '9712434a-9abc-4a63-bbb5-a341b00ca432';
  const motivation = {
    findingId,
    prNumber: '27',
    landedSha: 'b'.repeat(64),
    prEventId: 'url',
    path: 'a.php',
  };
  const legacy = stampLearningRecord(body, null, first);
  const noted = stampLearningRecord(body, null, { ...first, motivation });
  const { provenance, content } = parseLearningRecord(noted);
  expect(provenance.origin).toEqual({
    ...(parseLearningRecord(legacy).provenance.origin as object),
    motivation: { findingId, prNumber: '27', landedSha: 'b'.repeat(64) },
  });
  expect(renderLearningRecord(content, provenance)).toBe(noted);
  expect(stampLearningRecord(body, noted, next)).toBe(noted);
  const changed = stampLearningRecord(body + 'edit', legacy, {
    ...next,
    motivation: { gateRejectionEventId: findingId },
  });
  expect(parseLearningRecord(changed).provenance.updates[0]).toMatchObject({
    motivation: { gateRejectionEventId: findingId },
  });
  for (const bad of [
    null,
    'text',
    {},
    { title: 'x', findingId: '', prNumber: '01', landedSha: 'abc' },
    { prNumber: 3 },
    { prNumber: '12345678901' },
  ]) {
    expect(stampLearningRecord(body, null, { ...first, motivation: bad } as typeof first)).toBe(
      legacy,
    );
  }
});

import { describe, expect, it, vi } from 'vitest';
import { judgeResultSchema, parseJudgeReplyWithMetadata } from '@haive/module-benchmarks/judge';
import { JudgeStore } from '@haive/module-benchmarks/store';
import {
  settleJudge,
  settleJudgeLost,
  settleJudgeUnsent,
} from '../src/benchmark/judge-evidence.js';
import {
  builtPrompt,
  END,
  inputWithReply,
  replyFor,
  responseOf,
  STAMP,
} from './support/benchmark-judge-evidence-fixture.js';

const raw = replyFor(builtPrompt());
const ids = builtPrompt().permutation.map((p) => p.requestId);
const expected = JSON.parse(raw) as { verdicts: { criterionId: string; verdict: string }[] };
const fenced = (body: string, info = 'json') => `\`\`\`${info}\n${body}\n\`\`\``;
const accepted = [
  ['backticks json', fenced(raw)],
  ['backticks no info', fenced(raw, '')],
  ['case and info whitespace', fenced(raw, ' \tJsOn\t ')],
  ['tildes', `~~~json\n${raw}\n~~~`],
  ['long fence and longer close', `\`\`\`\`json\n${raw}\n\`\`\`\`\``],
  ['blank outer lines', ` \t\n\n${fenced(raw)}\n\t \n`],
  ['three-space indent', `   ~~~json\n   ${raw}\n   ~~~`],
  ['CRLF', `\r\n\`\`\`json\r\n${raw}\r\n\`\`\`\r\n`],
] as const;
const invalidBodies = [
  ['duplicate key', raw.replace('"verdicts":', '"verdicts":[],"verdicts":')],
  ['escaped duplicate key', raw.replace('"verdicts":', '"verdicts":[],"verdict\\u0073":')],
  ['trailing prose', `${raw}\nextra`],
  ['trailing JSON', `${raw}\n{}`],
  ['bad id', raw.replace(ids[0]!, 'q9999')],
  ['missing id', JSON.stringify({ verdicts: expected.verdicts.slice(1) })],
  ['duplicate id', JSON.stringify({ verdicts: expected.verdicts.map(() => expected.verdicts[0]) })],
  ['extra property', raw.replace('{"verdicts":', '{"extra":true,"verdicts":')],
  ['fence in JSON string', raw.replace('established', '```')],
  ['fence line in JSON string', raw.replace('established', 'before\n```\nafter')],
  ['escaped fence line in JSON string', raw.replace('established', 'before\\n```\\nafter')],
  ['invalid enum', raw.replace('established', 'yes')],
  ['BOM', `\ufeff${raw}`],
  ['non-JSON whitespace', `\u00a0${raw}`],
  ['empty body', ''],
] as const;
const refused = [
  ['prose before', `Here:\n${fenced(raw)}`],
  ['prose after', `${fenced(raw)}\nThanks`],
  ['two fences', `${fenced(raw)}\n${fenced(raw)}`],
  ['unclosed fence', `\`\`\`json\n${raw}`],
  ['mismatched closer', `\`\`\`json\n${raw}\n~~~`],
  ['short closer', `\`\`\`\`json\n${raw}\n\`\`\``],
  ['closer with text', `\`\`\`json\n${raw}\n\`\`\` extra`],
  ['four-space indent', `    \`\`\`json\n${raw}\n    \`\`\``],
  ['blockquote', `> \`\`\`json\n${raw}\n> \`\`\``],
  ['nested fence', `~~~json\n\`\`\`json\n${raw}\n\`\`\`\n~~~`],
  ['BOM before opener', `\ufeff${fenced(raw)}`],
  ...['js', 'text', 'json extra'].map((info) => [`info ${info}`, fenced(raw, info)] as const),
  ...invalidBodies.map(([name, body]) => [`inside ${name}`, fenced(body)] as const),
] as const;

describe('one whole-reply judge fence', () => {
  it.each(accepted)('accepts %s through the parser', (_, reply) => {
    expect(parseJudgeReplyWithMetadata(reply, ids)).toEqual({ reply: expected, replyFenced: true });
    expect(parseJudgeReplyWithMetadata(Buffer.from(reply), ids)).toEqual({
      reply: expected,
      replyFenced: true,
    });
  });
  it.each(accepted)('accepts %s through production settlement', (_, reply) => {
    const result = settleJudge(inputWithReply(reply));
    expect(result).toMatchObject({
      outcome: 'completed',
      votes: expected.verdicts,
      replyFenced: true,
      rawResponse: responseOf(reply),
      exclusions: [],
    });
    expect(judgeResultSchema.parse(result)).toEqual(result);
  });

  it.each(refused)('refuses %s as reply_invalid', (_, reply) => {
    expect(() => parseJudgeReplyWithMetadata(reply, ids)).toThrow();
    expect(() => parseJudgeReplyWithMetadata(Buffer.from(reply), ids)).toThrow();
    const result = settleJudge(inputWithReply(reply));
    expect(result).toMatchObject({ outcome: 'failed', votes: null, exclusions: ['reply_invalid'] });
    expect(result).not.toHaveProperty('replyFenced');
  });

  it.each([raw, ` \t\r\n${raw}\n `])('preserves unfenced JSON and records false', (reply) => {
    expect(parseJudgeReplyWithMetadata(reply, ids)).toEqual({
      reply: expected,
      replyFenced: false,
    });
    expect(settleJudge(inputWithReply(reply))).toMatchObject({
      outcome: 'completed',
      votes: expected.verdicts,
      replyFenced: false,
    });
  });

  it.each(invalidBodies)('keeps the unfenced refusal for %s', (_, reply) => {
    expect(() => parseJudgeReplyWithMetadata(reply, ids)).toThrow();
    expect(settleJudge(inputWithReply(reply)).exclusions).toEqual([
      reply === '' ? 'environment_unverifiable' : 'reply_invalid',
    ]);
  });

  it('refuses invalid UTF-8 before scanning fences and malformed string Unicode', () => {
    const bytes = Buffer.concat([Buffer.from('\n'), Buffer.from([0xff]), Buffer.from(fenced(raw))]);
    expect(() => parseJudgeReplyWithMetadata(bytes, ids)).toThrow();
    expect(() => parseJudgeReplyWithMetadata(`${fenced(raw)}\n\ud800`, ids)).toThrow();
    expect(() => parseJudgeReplyWithMetadata(Buffer.from(`\ufeff${fenced(raw)}`), ids)).toThrow();
  });

  it('bounds the whole raw reply including wrapper and outside blank lines', () => {
    const reply = `\n${fenced(raw)}\n`;
    const maxResponseBytes = Buffer.byteLength(reply);
    expect(parseJudgeReplyWithMetadata(reply, ids, { maxResponseBytes })).toEqual({
      reply: expected,
      replyFenced: true,
    });
    expect(() =>
      parseJudgeReplyWithMetadata(reply, ids, { maxResponseBytes: maxResponseBytes - 1 }),
    ).toThrow();
    expect(
      settleJudge(inputWithReply(reply), { reply: { maxResponseBytes: raw.length } }),
    ).toMatchObject({ outcome: 'failed', exclusions: ['reply_invalid'] });
  });

  it('keeps the artifact integrity check on the whole raw fenced reply', () => {
    const input = inputWithReply(fenced(raw));
    input.response = responseOf(raw);
    expect(settleJudge(input)).toMatchObject({
      outcome: 'failed',
      votes: null,
      replyFenced: true,
      exclusions: ['reply_invalid'],
    });
  });

  it('records a successful parse even when an independent judge check fails', () => {
    const input = inputWithReply(fenced(raw));
    input.evidence!.isolation = null;
    expect(settleJudge(input)).toMatchObject({
      outcome: 'failed',
      votes: null,
      replyFenced: true,
      exclusions: ['isolation_missing'],
    });
  });

  it('omits metadata when no reply was parsed', () => {
    const input = inputWithReply(fenced(raw));
    for (const result of [
      settleJudgeUnsent({ endedAt: END }),
      settleJudgeLost({ dispatchedAt: STAMP, endedAt: END }),
      settleJudge({ ...input, secretRefused: true }),
      settleJudge({ ...input, outputRefused: true }),
      settleJudge(inputWithReply(fenced(raw), { exitCode: 1 })),
    ])
      expect(result).not.toHaveProperty('replyFenced');
  });
});

/** Runs the real finalizer with a tagged-SQL fixture; no database or connection is opened. */
function finalizer(result: unknown, finalized = false) {
  const id = '00000000-0000-4000-8000-000000000001';
  const settled = settleJudge(inputWithReply(raw));
  const row = {
    id,
    outcome: finalized ? settled.outcome : null,
    result: finalized ? result : null,
    dispatchedAt: STAMP,
    repeatIndex: 0,
    request: {
      finalPromptSha256: settled.identity!.promptSha256,
      rubricVersion: settled.identity!.rubricVersion,
      permutation: builtPrompt().permutation,
      dispatch: settled.identity!,
    },
  };
  const query = vi.fn(async (strings: TemplateStringsArray, ...values: unknown[]) => {
    const statement = strings.join('?');
    if (statement.startsWith('SELECT e.id,e.status')) return [{ id, status: 'open' }];
    if (statement.startsWith('SELECT * FROM benchmark_judge_observations')) return [row];
    if (statement.startsWith('UPDATE benchmark_judge_observations')) {
      Object.assign(row, { outcome: values[0], result: values[1] });
      return [row];
    }
    throw new Error('Unexpected SQL in judge finalization control');
  });
  const sql = Object.assign(query, {
    json: (value: unknown) => value,
    begin: async (run: (tx: typeof query) => Promise<unknown>) => run(query),
  });
  const store = new JudgeStore(sql as unknown as ConstructorParameters<typeof JudgeStore>[0]);
  return { id, store, query };
}

describe('judge result fence metadata persistence', () => {
  it('reads and finalizes an old result without adding a field, including identical redelivery', async () => {
    const legacy = { ...settleJudge(inputWithReply(raw)) };
    delete (legacy as Record<string, unknown>).replyFenced;
    expect(judgeResultSchema.parse(legacy)).toEqual(legacy);
    expect(judgeResultSchema.parse(legacy)).not.toHaveProperty('replyFenced');
    const { id, store, query } = finalizer(legacy);
    expect((await store.finalizeObservation(id, legacy)).result).toEqual(legacy);
    const calls = query.mock.calls.length;
    expect((await store.finalizeObservation(id, legacy)).result).toEqual(legacy);
    expect(query.mock.calls.slice(calls).every(([sql]) => !sql[0]!.startsWith('UPDATE'))).toBe(
      true,
    );
  });

  it.each([true, false])(
    'stores replyFenced=%s and refuses changed immutable metadata',
    async (replyFenced) => {
      const result = { ...settleJudge(inputWithReply(raw)), replyFenced };
      expect(judgeResultSchema.parse(result)).toEqual(result);
      const { id, store } = finalizer(result);
      expect((await store.finalizeObservation(id, result)).result).toEqual(result);
      expect((await store.finalizeObservation(id, result)).result).toEqual(result);
      await expect(
        store.finalizeObservation(id, { ...result, replyFenced: !replyFenced }),
      ).rejects.toMatchObject({ code: 'judge_already_finalized' });
    },
  );

  it('does not silently add metadata to a finalized legacy row', async () => {
    const legacy = { ...settleJudge(inputWithReply(raw)) };
    delete (legacy as Record<string, unknown>).replyFenced;
    const { id, store } = finalizer(legacy, true);
    expect((await store.finalizeObservation(id, legacy)).result).toEqual(legacy);
    await expect(
      store.finalizeObservation(id, { ...legacy, replyFenced: false }),
    ).rejects.toMatchObject({ code: 'judge_already_finalized' });
  });
});

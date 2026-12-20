import { Readable } from 'node:stream';
import { createInterface } from 'node:readline';
import { expect, it } from 'vitest';
import { condenseDocument } from '../src/step-engine/steps/_doc-view.js';

it.each([
  ['', 0, false],
  ['# Section\n', 0, false],
  ['# Section\nfirst\nsecond\n', 2, false],
  ['# Section\r\nfirst\r\nsecond\r\n', 2, false],
  ['# Section\nfirst\nsecond\n\n', 2, true],
  ['# Section\nfirst\nsecond\nthird\n', 2, true],
])('matches the document reader on %j with a %i-line lead', async (text, headLines, dropped) => {
  const lines: string[] = [];
  for await (const line of createInterface({ input: Readable.from([text]), crlfDelay: Infinity }))
    lines.push(line);
  const bodyLines = lines.filter((line) => !/^#{1,6}\s/.test(line));
  expect(bodyLines.length > headLines).toBe(dropped);
  const view = condenseDocument(text, { headLines });
  expect(view.dropped).toBe(dropped);
  if (!dropped) expect(view.text).toBe(text);
});

import { mkdtemp, mkdir, writeFile, rm, symlink, link } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { beforeAll, afterAll, describe, expect, it } from 'vitest';
import { canonicalJson } from '@haive/module-benchmarks/pack-codec';
import { loadAuthoring } from '../src/benchmark/authored-inputs.js';
import { authoredPacket } from './support/benchmark-authoring.js';

describe('authored packet held-descriptor reads', () => {
  let scratch: string;
  const packet = authoredPacket();
  beforeAll(async () => {
    scratch = await mkdtemp(path.join(os.tmpdir(), 'bench-authoring-'));
    await mkdir(path.join(scratch, 'kb'));
    await writeFile(path.join(scratch, 'authoring.json'), canonicalJson(packet.authoring));
    for (const [source, body] of packet.documents)
      await writeFile(path.join(scratch, source), body);
    await symlink(path.join(scratch, 'authoring.json'), path.join(scratch, 'linked.json'));
    await link(path.join(scratch, 'authoring.json'), path.join(scratch, 'hardlinked.json'));
  });
  afterAll(async () => {
    if (scratch) await rm(scratch, { recursive: true, force: true });
  });
  it('refuses symlink/hardlinked packets and document links rather than following them', async () => {
    await expect(loadAuthoring(scratch, 'linked.json', packet.pack)).rejects.toThrow();
    await expect(loadAuthoring(scratch, 'hardlinked.json', packet.pack)).rejects.toThrow('Linked');
    await rm(path.join(scratch, 'hardlinked.json'));
    expect((await loadAuthoring(scratch, 'authoring.json', packet.pack)).tasks.c.title).toBe(
      'Task C',
    );
    await rm(path.join(scratch, 'kb', 'background.md'));
    await symlink(
      path.join(scratch, 'kb', 'planning.md'),
      path.join(scratch, 'kb', 'background.md'),
    );
    await expect(loadAuthoring(scratch, 'authoring.json', packet.pack)).rejects.toThrow();
  });
  it('bounds a packet before allocating its body', async () => {
    await expect(
      loadAuthoring(scratch, 'authoring.json', packet.pack, { authoringBytes: 4 }),
    ).rejects.toThrow('oversize');
  });
  it('counts the packet bytes read, not its canonical size, in the combined budget', async () => {
    for (const [source, body] of packet.documents) {
      await rm(path.join(scratch, source), { force: true });
      await writeFile(path.join(scratch, source), body);
    }
    const pretty = Buffer.from(JSON.stringify(packet.authoring, null, 2));
    await writeFile(path.join(scratch, 'pretty.json'), pretty);
    const documentBytes = [...new Set(Object.values(packet.authoring.documents))]
      .map((source) => packet.documents.get(source)!.length)
      .reduce((a, b) => a + b, 0);
    const exact = pretty.length + documentBytes;
    expect(Buffer.byteLength(canonicalJson(packet.authoring))).toBeLessThan(pretty.length);
    await expect(
      loadAuthoring(scratch, 'pretty.json', packet.pack, { authoringBytes: exact - 1 }),
    ).rejects.toThrow();
    expect(
      (await loadAuthoring(scratch, 'pretty.json', packet.pack, { authoringBytes: exact })).tasks.c
        .title,
    ).toBe('Task C');
  });
});

import { afterEach, describe, expect, it, vi } from 'vitest';
import { FAMILY_MAP } from '@haive/module-benchmarks/judge';
import { canonicalJson, sha256 } from '@haive/module-benchmarks/pack-codec';
import { ArtifactRefusal } from '../src/benchmark/artifacts.js';
import {
  judgingPolicyHash,
  judgingPolicySchema,
  loadJudgingPolicy,
  publishJudgingPolicy,
} from '../src/benchmark/judging-policy.js';

const policy = judgingPolicySchema.parse({
  schemaVersion: 1,
  familyMap: FAMILY_MAP,
  judgeOptions: { maxContextChars: 512 },
  corpus: {},
  context: { recipe: 'calibration-neutral-v1' },
});
const bytes = Buffer.from(canonicalJson(policy));
const hash = judgingPolicyHash(policy);
afterEach(() => vi.restoreAllMocks());

describe('stored judging policy', () => {
  it('publishes canonical bytes and loads them under the checked hash', async () => {
    const blobs = new Map<string, Buffer>();
    const artifacts = {
      putBlob: async (value: Buffer) => {
        const ref = `artifact:blob:sha256:${sha256(value)}`;
        blobs.set(ref, Buffer.from(value));
        return ref;
      },
      getBlob: async (ref: string) => {
        const value = blobs.get(ref);
        if (!value) throw new ArtifactRefusal('missing');
        return value;
      },
    };
    expect(await publishJudgingPolicy(artifacts, policy)).toBe(hash);
    expect([...blobs.values()]).toEqual([bytes]);
    expect(await loadJudgingPolicy(artifacts, hash)).toEqual(policy);
    expect(judgingPolicyHash(await loadJudgingPolicy(artifacts, hash))).toBe(hash);
    blobs.set(
      `artifact:blob:sha256:${hash}`,
      Buffer.from(canonicalJson({ ...policy, corpus: { ...policy.corpus, maxUnits: 1 } })),
    );
    await expect(loadJudgingPolicy(artifacts, hash)).rejects.toMatchObject({
      code: 'judging_policy_invalid',
    });
  });

  it.each(['missing', 'corrupt'] as const)('maps the %s artifact refusal', async (code) => {
    await expect(
      loadJudgingPolicy(
        {
          getBlob: async () => {
            throw new ArtifactRefusal(code);
          },
        },
        hash,
      ),
    ).rejects.toMatchObject({
      code: code === 'missing' ? 'judging_policy_missing' : 'judging_policy_invalid',
    });
  });

  it.each([
    Buffer.from('{'),
    Buffer.from('{"x":1,"x":2}'),
    Buffer.from('{}'),
    Buffer.concat([bytes, Buffer.from(' ')]),
  ])('refuses malformed, invalid or noncanonical policy bytes (%#)', async (value) => {
    await expect(loadJudgingPolicy({ getBlob: async () => value }, hash)).rejects.toMatchObject({
      code: 'judging_policy_invalid',
    });
  });

  it('propagates faults reading the artifact', async () => {
    const fault = new TypeError('artifact programming fault');
    await expect(
      loadJudgingPolicy(
        {
          getBlob: async () => {
            throw fault;
          },
        },
        hash,
      ),
    ).rejects.toBe(fault);
  });

  it('propagates programming faults during policy validation', async () => {
    const fault = new TypeError('validation programming fault');
    vi.spyOn(judgingPolicySchema, 'parse').mockImplementation(() => {
      throw fault;
    });
    await expect(loadJudgingPolicy({ getBlob: async () => bytes }, hash)).rejects.toBe(fault);
  });
});

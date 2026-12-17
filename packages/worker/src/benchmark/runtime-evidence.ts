import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { computeBuildStamp } from '../build-stamp.js';
import { defaultDockerRunner } from '../sandbox/docker-runner.js';
import { environmentSchema, type CaptureEnvironment } from './capture.js';
import { readObject } from './manifest-inputs.js';
import {
  baselineDispatchSchema,
  boundedPayload,
  captureRuntimeSchema,
  decodeCaptureRuntime,
  inspectedImageIdSchema,
  toolchainSchema,
  toolPolicySchema,
  type BaselineDispatch,
  type CaptureRuntime,
} from './payloads.js';

const EVIDENCE_MAX_BYTES = 16 * 1024;
const TODO_MARKER = 'TODO_S4b';
const COMMIT_STAMP = /^commit:[0-9a-f]{40}(?:[0-9a-f]{24})?$/;

export const runtimeEvidenceSchema = z
  .strictObject({
    version: z.literal('s4b-runtime-evidence-v1'),
    preparationImageId: inspectedImageIdSchema,
    verificationImageId: inspectedImageIdSchema,
    toolchain: toolchainSchema,
  })
  .superRefine((v, ctx) => {
    if (v.toolchain && v.toolchain.imageId !== v.preparationImageId)
      ctx.addIssue({
        code: 'custom',
        message: 'Toolchain image must be the preparation image',
      });
  });
export type RuntimeEvidence = z.infer<typeof runtimeEvidenceSchema>;

export async function loadRuntimeEvidence(anchor: string, rel: string): Promise<RuntimeEvidence> {
  const { data } = await readObject(anchor, rel, EVIDENCE_MAX_BYTES);
  return runtimeEvidenceSchema.parse(boundedPayload(data));
}

export type ImageInspector = (
  imageId: string,
) => Promise<{ exists: boolean; imageId: string | null }>;

const defaultInspect: ImageInspector = (imageId) => defaultDockerRunner.inspect(imageId);

export async function verifyRuntimeEvidence(
  evidence: RuntimeEvidence,
  inspect: ImageInspector = defaultInspect,
): Promise<string[]> {
  const checked = runtimeEvidenceSchema.parse(evidence);
  const ids = [...new Set([checked.preparationImageId, checked.verificationImageId])].sort();
  for (const id of ids) {
    const seen = await inspect(id);
    if (!seen.exists) throw new Error('Runtime image is not present locally');
    if (seen.imageId !== id) throw new Error('Inspected image ID differs from the evidence');
  }
  return ids;
}

const containsTodo = (value: unknown): boolean =>
  value === TODO_MARKER ||
  (value !== null &&
    typeof value === 'object' &&
    Object.values(value).some((member) => containsTodo(member)));

export function buildCaptureRuntime(
  existing: unknown,
  evidence: RuntimeEvidence,
  verifiedIds: readonly string[],
  extras: { baselineDispatch: BaselineDispatch; toolPolicy: z.infer<typeof toolPolicySchema> },
): CaptureRuntime {
  const checked = runtimeEvidenceSchema.parse(evidence);
  if (existing === null || typeof existing !== 'object' || Array.isArray(existing))
    throw new Error('Existing runtime pins incomplete');
  const pins: Record<string, unknown> = {};
  for (const key of Object.keys(captureRuntimeSchema.shape)) {
    if (key === 'capture' || !Object.hasOwn(existing, key)) continue;
    const value = (existing as Record<string, unknown>)[key];
    if (!containsTodo(value)) pins[key] = value;
  }
  const { capture: _capture, ...pinSchema } = captureRuntimeSchema.shape;
  if (!z.strictObject(pinSchema).safeParse(pins).success)
    throw new Error('Existing runtime pins incomplete');
  if (checked.verificationImageId !== pins.image)
    throw new Error('Verification image differs from the pack runtime pin');
  return decodeCaptureRuntime({
    ...pins,
    capture: {
      preparationImageId: checked.preparationImageId,
      verificationImageId: checked.verificationImageId,
      inspectedImageIds: [...verifiedIds].sort(),
      toolchain: checked.toolchain,
      baselineDispatch: baselineDispatchSchema.parse(extras.baselineDispatch),
      toolPolicy: toolPolicySchema.parse(extras.toolPolicy),
    },
  });
}

export interface ProducerAttestation {
  nodeVersion: string;
  platform: 'linux';
  architecture: 'x64' | 'arm64';
  build: string;
}

export async function attestProducer(
  expectedBuild: string,
  deps: {
    computeStamp?: (opts: { startDir: string }) => Promise<string>;
    startDir?: string;
    process?: Pick<NodeJS.Process, 'version' | 'platform' | 'arch'>;
  } = {},
): Promise<ProducerAttestation> {
  const running = deps.process ?? process;
  if (!COMMIT_STAMP.test(expectedBuild))
    throw new Error('Producer build must be a clean commit stamp');
  if (running.platform !== 'linux') throw new Error('Producer platform must be linux');
  if (running.arch !== 'x64' && running.arch !== 'arm64')
    throw new Error('Producer architecture must be x64 or arm64');
  const stamp = await (deps.computeStamp ?? computeBuildStamp)({
    startDir: deps.startDir ?? path.dirname(fileURLToPath(import.meta.url)),
  });
  if (stamp !== expectedBuild) throw new Error('Producer build differs from the expected commit');
  return {
    nodeVersion: running.version,
    platform: running.platform,
    architecture: running.arch,
    build: stamp,
  };
}

export function attestedEnvironment(
  attestation: ProducerAttestation,
  preparationImageId: string,
  cliVersion: string | null,
): CaptureEnvironment {
  return environmentSchema.parse({
    ...attestation,
    cliVersion,
    imageIdentity: preparationImageId,
  });
}

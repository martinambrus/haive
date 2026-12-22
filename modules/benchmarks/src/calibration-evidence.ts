import type { JudgeObservationRow } from './judge-store.js';
import { canonicalJson, sha256 } from './pack-codec.js';
import { CALIBRATION_OBSERVATION_LIMIT } from './judge/control-kinds.js';

/** Digest of retained evidence, not artifact availability. The worker authenticates the blobs
 * through its read-only artifact reader before it admits reuse. Each row is hashed separately
 * to keep canonical codec bounds per observation; arrival order cannot change the digest. */
export function calibrationEvidenceDigest(rows: readonly JudgeObservationRow[]): string {
  const identities = rows
    .map((row) => ({
      id: row.id,
      sha256: sha256(
        canonicalJson({
          id: row.id,
          slotId: row.slotId,
          controlId: row.controlId,
          factOrder: row.factOrder,
          calibrationIdentity: row.calibrationIdentity,
          judgePolicyHash: row.judgePolicyHash,
          request: {
            finalPromptSha256: row.request.finalPromptSha256,
            artifactRef: row.request.artifactRef,
            dispatch: {
              requestedModel: row.request.dispatch.requestedModel,
              cli: row.request.dispatch.cli,
              adapter: row.request.dispatch.adapter,
              cliVersion: row.request.dispatch.cliVersion,
              imageIdentity: row.request.dispatch.imageIdentity,
              build: row.request.dispatch.build,
              effort: row.request.dispatch.effort,
              effortSource: row.request.dispatch.effortSource,
              configSha256: row.request.dispatch.configSha256,
              toolsPolicySha256: row.request.dispatch.toolsPolicySha256,
              familyMapVersion: row.request.dispatch.familyMapVersion,
              familyMapSha256: row.request.dispatch.familyMapSha256,
              ...(row.request.dispatch.egressHash === undefined
                ? {}
                : { egressHash: row.request.dispatch.egressHash }),
            },
          },
          result:
            row.result === null
              ? null
              : {
                  outcome: row.result.outcome,
                  identity:
                    row.result.identity === null
                      ? null
                      : {
                          servedModel: row.result.identity.servedModel,
                          family: row.result.identity.family,
                          familyMapVersion: row.result.identity.familyMapVersion,
                          familyMapSha256: row.result.identity.familyMapSha256,
                          cli: row.result.identity.cli,
                          adapter: row.result.identity.adapter,
                          promptSha256: row.result.identity.promptSha256,
                          rubricVersion: row.result.identity.rubricVersion,
                          repeatIndex: row.result.identity.repeatIndex,
                        },
                  rawResponse:
                    row.result.rawResponse === null
                      ? null
                      : {
                          artifactRef: row.result.rawResponse.artifactRef,
                          sha256: row.result.rawResponse.sha256,
                        },
                },
        }),
      ),
    }))
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  return sha256(
    canonicalJson(
      { schemaVersion: 1, observations: identities },
      {},
      {
        '/observations': CALIBRATION_OBSERVATION_LIMIT,
      },
    ),
  );
}

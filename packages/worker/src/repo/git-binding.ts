import { envelopeDecrypt, envelopeEncrypt, secretsService } from '@haive/shared';
import { gitRemoteIdentity, hasAmbiguousGitUserinfo } from '@haive/shared/schemas';

// This prefix cannot be a Git transport URL. A withheld binding must still identify
// the approved destination after the checkout or the saved remote changes.
const SEALED = '[withheld] ';

export async function sealGitBinding(value: string): Promise<string> {
  const envelope = envelopeEncrypt(value, await secretsService.getMasterKek());
  return SEALED + JSON.stringify(envelope);
}

export async function readGitBinding(value: string): Promise<string> {
  if (!value.startsWith(SEALED)) return value;
  const key = await secretsService.getMasterKek();
  try {
    return envelopeDecrypt(JSON.parse(value.slice(SEALED.length)), key);
  } catch {
    throw new Error('Cannot read the approved Git address.');
  }
}

/** A legacy approval may retain only the binding and the original display decision. */
export async function prOriginBinding(value: string, withheld = false): Promise<string> {
  if (value.startsWith(SEALED)) return value;
  const identity = gitRemoteIdentity(value);
  return withheld || hasAmbiguousGitUserinfo(value) ? sealGitBinding(identity) : identity;
}

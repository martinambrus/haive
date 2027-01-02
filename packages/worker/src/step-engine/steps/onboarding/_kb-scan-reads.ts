import { isPathContainmentError, readdirNoFollow, readTextNoFollow } from '@haive/shared/fs-safe';

// A link or other proved refusal is outside the scan. A failed verification or I/O error
// leaves the repository vocabulary unknown, so a shared draft cannot use the partial result.
function skipRefusedPath(err: unknown): null {
  if (isPathContainmentError(err) && err.reason !== 'unverifiable') return null;
  throw err;
}

export function readKbScanDirectory(anchor: string, rel: string) {
  return readdirNoFollow(anchor, rel, { strict: true }).catch(skipRefusedPath);
}

export function readKbScanText(anchor: string, rel: string) {
  return readTextNoFollow(anchor, rel, { strict: true }).catch(skipRefusedPath);
}

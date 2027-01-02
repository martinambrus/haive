import { createHash } from 'node:crypto';
import {
  redactEditableGitUrl,
  gitRemoteIdentity,
  hasAmbiguousGitUserinfo,
  redactGitUrl,
} from './schemas/git-url.js';

/** A push can reach more than the first fetch URL. Keep the display restriction
 *  from that URL because its identity can lose the suffix that hid the host. */
export function originIdentities(urls: string[]) {
  return {
    identities: [...new Set(urls.map(gitRemoteIdentity))],
    withheld: hasAmbiguousGitUserinfo(urls[0]!),
  };
}

export function matchesOrigin(
  origin: ReturnType<typeof originIdentities> | null,
  identity: string | null,
) {
  return origin?.identities.length === 1 && origin.identities[0] === identity;
}

export function describePushOrigin(
  urls: { fetch: string[]; push: string[] },
  saved?: string | null,
) {
  const first = urls.fetch[0]!;

  // A second URL can repeat the binding without the suffix that made it unsafe to show.
  const all = urls.fetch.concat(urls.push);
  const redacted = (url: string) => redactGitUrl(gitRemoteIdentity(url));
  // Display-only: fold the spellings git treats as one address (letter case, a trailing
  // slash, ssh's explicit default port, which the URL parser keeps) so a withheld value
  // cannot reappear under another spelling. The approved identity is never normalized.
  const key = (address: string) =>
    address
      .toLowerCase()
      .replace(/^(ssh:\/\/[^/]*?):22(?=\/|$)/, '$1')
      .replace(/\/$/, '');
  const hidden = new Map<string, string>();
  for (const url of saved ? [...all, saved] : all) {
    if (hasAmbiguousGitUserinfo(url)) hidden.set(key(redacted(url)), url);
  }
  const display = (url: string) => {
    const address = redacted(url);
    return hidden.has(key(address)) ? 'address withheld' : address;
  };
  const origin = originIdentities(all);
  const approved = origin.identities[0]!;
  return {
    identity: approved,
    hidden: hidden.get(key(redacted(first))) ?? null,
    addresses: {
      fetch: urls.fetch.map(display),
      push: urls.push.map(display),
      pushDiffers: urls.push.some((url) => url !== first),
      mismatch: !matchesOrigin(origin, approved),
    },
  };
}

/** A save request can refer to the exact identity without putting a withheld address
 * in the browser or the queue. The worker compares it with a fresh Git read. */
export function pushApproval(identity: string) {
  return createHash('sha256').update(identity).digest('hex');
}

export function previewPushOrigin(
  urls: { fetch: string[]; push: string[] },
  saved?: string | null,
) {
  const { addresses, identity, hidden } = describePushOrigin(urls, saved);
  return {
    originUrl: redactEditableGitUrl(hidden ?? urls.fetch[0]!),
    pushPreview: { ...addresses, approval: pushApproval(identity) },
  };
}

export type PushPreview = ReturnType<typeof previewPushOrigin>['pushPreview'];

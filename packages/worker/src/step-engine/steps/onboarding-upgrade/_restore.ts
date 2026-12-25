import {
  decodeUtf8Strict,
  errno,
  isPathContainmentError,
  rewriteFileIfNoFollow,
  writeFileNoFollow,
} from '@haive/shared/fs-safe';
import { readUpgradeFile, RULES_FILE_READ_CAP } from '@haive/shared/rules-files';
import {
  CLI_RULES_END,
  CLI_RULES_START,
  CLI_RULES_TEMPLATE_KIND,
  extractRegion,
  normalizeContent,
  sha256Hex,
  upsertRegion,
} from '@haive/shared';

/** Put back what an upgrade removed, only where nothing stands now: a file there, a region in
 *  AGENTS.md, or AGENTS.md gone altogether is what someone did since, and stays. What stands there
 *  already holding the restore is an earlier attempt of this rollback, and counts as put back.
 *  What cannot be read there, past the cap or not a regular file, is left as it is.
 *  `regionAt` puts a region back in its place while the file is as the removal left it. */
export async function restoreRemoved(
  repoPath: string,
  rel: string,
  templateKind: string,
  content: string,
  regionAt?: { at: number; left: string },
): Promise<'restored' | 'changed' | 'unread' | 'undecodable'> {
  const unreadable = (err: unknown) =>
    isPathContainmentError(err) &&
    ['link', 'not-directory', 'not-regular-file'].includes(err.reason);
  if (templateKind !== CLI_RULES_TEMPLATE_KIND) {
    try {
      await writeFileNoFollow(repoPath, rel, content, {
        mode: 'create-exclusive',
        createParents: true,
      });
      return 'restored';
    } catch (err) {
      if (unreadable(err)) return 'unread';
      if (errno(err) !== 'EEXIST') throw err;
      const read = await readUpgradeFile(repoPath, rel);
      if (read.kind === 'unread') return read.reason === 'undecodable' ? 'undecodable' : 'unread';
      return read.kind === 'text' && read.text === content ? 'restored' : 'changed';
    }
  }
  let judged = false;
  let undecodable = false;
  let alreadyBack = false;
  let result;
  try {
    result = await rewriteFileIfNoFollow(
      repoPath,
      rel,
      (data) => {
        judged = true;
        const current = decodeUtf8Strict(data);
        if (current === null) {
          undecodable = true;
          return null;
        }
        const region = extractRegion(current, CLI_RULES_START, CLI_RULES_END);
        if (region !== null) {
          alreadyBack = region === content;
          return null;
        }
        if (regionAt && sha256Hex(current) === regionAt.left) {
          const { at } = regionAt;
          return Buffer.from(current.slice(0, at) + content + current.slice(at), 'utf8');
        }
        return Buffer.from(upsertRegion(current, content, CLI_RULES_START, CLI_RULES_END), 'utf8');
      },
      { maxBytes: RULES_FILE_READ_CAP },
    );
  } catch (err) {
    if (unreadable(err)) return 'unread';
    throw err;
  }
  if (result === 'rewritten' || alreadyBack) return 'restored';
  if (undecodable) return 'undecodable';
  return result === 'kept' && !judged ? 'unread' : 'changed';
}

/** Put `restore` over a render an attempt of the upgrade wrote, only while the exact bytes of one
 *  (`renders`, their hashes) still stand. `seen` is what stood there instead: null for no rules
 *  region, undefined for no file or one that could not be judged. */
export async function putBackOverwritten(
  repoPath: string,
  rel: string,
  { rules, renders, restore }: { rules: boolean; renders: ReadonlySet<string>; restore: string },
): Promise<{ restored: boolean; seen: { content: string; hash: string } | null | undefined }> {
  let restored = false;
  // What the held file showed when the callback declined: the bytes the Keep records.
  let seen: { content: string; hash: string } | null | undefined;
  // Checked and written on one held file, so a save landing meanwhile is kept.
  await rewriteFileIfNoFollow(
    repoPath,
    rel,
    (data) => {
      const text = data.toString('utf8');
      if (!Buffer.from(text, 'utf8').equals(data)) return null;
      const standing = rules ? extractRegion(text, CLI_RULES_START, CLI_RULES_END) : text;
      // The exact bytes written, not a normalized match: a save differing only in line
      // endings or trailing space is the person's, and stays.
      if (standing === null || !renders.has(sha256Hex(standing))) {
        seen =
          standing === null
            ? null
            : { content: standing, hash: sha256Hex(normalizeContent(standing)) };
        return null;
      }
      restored = true;
      return Buffer.from(
        rules ? upsertRegion(text, restore, CLI_RULES_START, CLI_RULES_END) : restore,
        'utf8',
      );
    },
    { maxBytes: RULES_FILE_READ_CAP },
  );
  return { restored, seen };
}

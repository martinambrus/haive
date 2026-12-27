import { posix } from 'node:path';
import { lstatNoFollow, readdirNoFollow, readFileNoFollow } from '@haive/shared/fs-safe';
import { workspaceAnchor } from '../repo/worktree-paths.js';

export const PHP_PLUGIN_BASE = '.claude/plugins/drupal-php-lsp';

type PluginTree = { kind: 'missing' | 'different' } | { kind: 'match'; files: Buffer[] };

export async function inspectPhpPluginTree(workspace: string): Promise<PluginTree> {
  const { anchor, prefix } = workspaceAnchor(workspace);
  const base = prefix + PHP_PLUGIN_BASE;
  const root = await lstatNoFollow(anchor, base, { strict: true }).catch(() => undefined);
  if (root === null) return { kind: 'missing' };
  if (root?.kind !== 'directory') return { kind: 'different' };

  // Load the generator only when needed. Its step dependencies also import composed evidence.
  const { DRUPAL_LSP_FILES } = await import('../step-engine/steps/onboarding/07-generate-files.js');
  const files: Buffer[] = [];
  // Walk only directories named by the template. Each listing is capped at its exact
  // child count, so even an extra empty directory makes the comparison fail.
  const children = new Map<string, Set<string>>();
  for (const { rel, content } of DRUPAL_LSP_FILES) {
    if (!rel.startsWith(PHP_PLUGIN_BASE + '/')) continue;
    const file = prefix + rel;
    for (let child = file; child !== base; child = posix.dirname(child)) {
      const parent = posix.dirname(child);
      const names = children.get(parent) ?? new Set<string>();
      names.add(posix.basename(child));
      children.set(parent, names);
    }
    const entry = await lstatNoFollow(anchor, file);
    if (entry?.kind !== 'file' || entry.stats.nlink !== 1) return { kind: 'different' };
    // Onboarding and template upgrades both terminate the JSON with a newline.
    const expected = Buffer.from(content + '\n');
    const read = await readFileNoFollow(anchor, file, { maxBytes: expected.length });
    if (!read || read.truncated || !read.data.equals(expected)) return { kind: 'different' };
    files.push(read.data);
  }
  for (const [dir, names] of children) {
    const entries = await readdirNoFollow(anchor, dir, {
      maxEntries: names.size,
      strictNames: true,
    });
    if (entries?.length !== names.size || entries.some((entry) => !names.has(entry.name)))
      return { kind: 'different' };
  }
  return files.length ? { kind: 'match', files } : { kind: 'different' };
}

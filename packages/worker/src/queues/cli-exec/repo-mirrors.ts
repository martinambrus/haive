import { lstatNoFollow, readdirNoFollow, readFileNoFollow } from '@haive/shared/fs-safe';
import type { CliCommandSpec } from '../../cli-adapters/types.js';
import { splitRepoSubpath } from '../../repo/worktree-paths.js';
import type { DockerVolumeMount } from '../../sandbox/docker-runner.js';
import type { SandboxExtraFile } from '../../sandbox/sandbox-runner.js';
import { AGENT_FILE_MAX_BYTES, agentMdMirrorFile } from './agent-md.js';
import { WORKER_REPO_STORAGE_ROOT } from './resolvers.js';

export { agentMdForAgy } from './agent-md.js';

export interface RepoMirrorResolution {
  mounts: DockerVolumeMount[];
  files: SandboxExtraFile[];
}

/**
 * The mounts and files that carry a spec's `repoMirrors` into the sandbox, taken from the same
 * tree the invocation mounts at the workdir (`repoMount.subpath`: the worktree when there is one),
 * in the shape `resolveTaskUploadsMount` uses. Existence is checked first — docker refuses to
 * start on a missing subpath — with the lookup anchored at the repository root and walked a
 * component at a time, so a directory reached through a link is skipped rather than mounted.
 */
export async function resolveRepoMirrors(
  mirrors: CliCommandSpec['repoMirrors'],
  repoMount: DockerVolumeMount | null,
  storageRoot: string = WORKER_REPO_STORAGE_ROOT,
  opts: { maskAgentDefinitions?: boolean } = {},
): Promise<RepoMirrorResolution> {
  const out: RepoMirrorResolution = { mounts: [], files: [] };
  if (!mirrors?.length || !repoMount?.subpath) return out;
  const { anchor, rel } = splitRepoSubpath(storageRoot, repoMount.subpath);
  for (const mirror of mirrors) {
    // An isolated invocation gets NO agent mirror. agy ignores the workspace `.agents/` in a
    // headless run and loads definitions from `~/.gemini/config` instead, so mirroring them there
    // hands it every persona the workspace mask hides and leaves isolation inert for that provider.
    // The skills mirror stays: skills are not what isolation withholds.
    if (opts.maskAgentDefinitions === true && mirror.layout === 'agentMdDirs') continue;
    const dirRel = rel ? `${rel}/${mirror.repoDir}` : mirror.repoDir;
    const dir = await lstatNoFollow(anchor, dirRel);
    if (dir?.kind !== 'directory') continue;
    if (mirror.layout === 'agentMdDirs') {
      out.files.push(...(await agentMdFiles(anchor, dirRel, mirror.containerDir)));
      continue;
    }
    out.mounts.push({
      source: repoMount.source,
      target: mirror.containerDir,
      subpath: `${repoMount.subpath}/${mirror.repoDir}`,
      readOnly: true,
    });
  }
  return out;
}

async function agentMdFiles(
  anchor: string,
  dirRel: string,
  containerDir: string,
): Promise<SandboxExtraFile[]> {
  const entries = await readdirNoFollow(anchor, dirRel);
  if (!entries) return [];
  const files: SandboxExtraFile[] = [];
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith('.md')) continue;
    const read = await readFileNoFollow(anchor, `${dirRel}/${entry.name}`, {
      maxBytes: AGENT_FILE_MAX_BYTES,
    });
    if (!read || read.truncated) continue;
    const file = agentMdMirrorFile(entry.name, read.data.toString('utf8'), containerDir);
    if (file) files.push(file);
  }
  return files;
}

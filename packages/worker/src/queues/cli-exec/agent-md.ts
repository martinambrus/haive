/** What an agent definition becomes for a CLI that reads definitions from its home: a leaf module,
 *  since both the worktree mirrors and a judging step's starting mirror need it. */
import type { SandboxExtraFile } from '../../sandbox/sandbox-runner.js';
import { readFrontmatterFields, yamlScalar } from '../../step-engine/steps/_yaml-scalar.js';

/** Far above any agent definition Haive writes (~4-7 KB); a file past it is skipped, not cut. */
export const AGENT_FILE_MAX_BYTES = 256 * 1024;
/** A file stem that is safe as one path segment of the container target. */
const AGENT_ID = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

/** The `agent.md` a file of an agent directory is mirrored as, or null when it is none. */
export function agentMdMirrorFile(
  name: string,
  text: string,
  containerDir: string,
): SandboxExtraFile | null {
  if (!name.endsWith('.md')) return null;
  const id = name.slice(0, -'.md'.length);
  if (id.toLowerCase() === 'readme' || !AGENT_ID.test(id)) return null;
  const content = agentMdForAgy(id, text);
  return content ? { containerPath: `${containerDir}/${id}/agent.md`, content } : null;
}

/**
 * An agent definition in the only shape agy loads: frontmatter reduced to `name` (the file stem,
 * which is also the directory it sits in) and `description`, body unchanged. MEASURED on agy
 * 1.2.2: the same file carrying Haive's claude keys (`model: opus`, `allowed-tools`, …) was not
 * loaded. A file without a description is skipped.
 */
export function agentMdForAgy(id: string, text: string): string | null {
  const frontmatter = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(text);
  if (!frontmatter) return null;
  const description = readFrontmatterFields(frontmatter[1]!).description?.trim();
  if (!description) return null;
  const body = text.slice(frontmatter[0].length);
  return `---\nname: ${yamlScalar(id)}\ndescription: ${yamlScalar(description)}\n---\n${body}`;
}

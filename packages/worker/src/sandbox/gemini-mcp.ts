export const GEMINI_MCP_FLAG = '--allowed-mcp-server-names';
// Gemini treats an empty allowlist as unrestricted. Reserve this name even in the private home.
const NONE = '__haive_no_mcp__';

export function acceptsGeminiMcpName(name: string): boolean {
  // A comma would turn one entry into two. A leading dash can start another option.
  return name !== NONE && name !== '__proto__' && /^[A-Za-z0-9_][A-Za-z0-9_.-]*$/.test(name);
}

export function geminiMcpAllowlist(servers: Record<string, unknown>): string {
  const names = Object.keys(servers);
  if (!names.every(acceptsGeminiMcpName)) throw new Error('Invalid Gemini MCP allowlist');
  return names.join(',') || NONE;
}

export function geminiMcpArgs(args: string[], allowlist: string): string[] {
  // Repeated options can extend the list, and an end-of-options marker would hide ours.
  if (
    args.some(
      (arg) =>
        arg === '--' ||
        /^--(?:no-)?(?:allowed-mcp-server-names|allowedMcpServerNames)(?:=|$)/.test(arg),
    )
  )
    throw new Error('Provider arguments conflict with the Gemini MCP allowlist');
  return [...args, GEMINI_MCP_FLAG, allowlist];
}

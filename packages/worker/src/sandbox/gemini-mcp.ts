export const GEMINI_MCP_FLAG = '--allowed-mcp-server-names';
// Gemini treats an empty allowlist as unrestricted. Summaries clear the whole private map.
export const GEMINI_MCP_SENTINEL = '__haive_no_mcp__';

export function acceptsGeminiMcpName(name: string): boolean {
  // A comma would turn one entry into two. A leading dash can start another option.
  return (
    name !== GEMINI_MCP_SENTINEL &&
    name !== '__proto__' &&
    /^[A-Za-z0-9_][A-Za-z0-9_.-]*$/.test(name)
  );
}

export function geminiMcpArgs(args: string[], summary: boolean): string[] {
  // Repeated options can extend the list, and an end-of-options marker would hide ours.
  if (
    args.some(
      (arg) =>
        arg === '--' ||
        /^--(?:no-)?(?:allowed-mcp-server-names|allowedMcpServerNames)(?:=|$)/.test(arg),
    )
  )
    throw new Error('Provider arguments conflict with the Gemini MCP allowlist');
  return summary ? [...args, GEMINI_MCP_FLAG, GEMINI_MCP_SENTINEL] : args;
}

export const GEMINI_MCP_FLAG = '--allowed-mcp-server-names';
// Gemini treats an empty allowlist as unrestricted. Summaries clear the whole private map.
export const GEMINI_MCP_SENTINEL = '__haive_no_mcp__';

export function acceptsGeminiMcpName(name: string): boolean {
  // Normal runs use literal JSON keys. Assigning this key would change the merge object's prototype.
  return name !== '__proto__';
}

export function geminiSummaryArgs(args: string[]): string[] {
  // Repeated options can extend the list, and an end-of-options marker would hide ours.
  if (
    args.some(
      (arg) =>
        arg === '--' ||
        /^--(?:no-)?(?:allowed-mcp-server-names|allowedMcpServerNames)(?:=|$)/.test(arg),
    )
  )
    throw new Error('Provider arguments conflict with the Gemini step summary MCP allowlist');
  return [...args, GEMINI_MCP_FLAG, GEMINI_MCP_SENTINEL];
}

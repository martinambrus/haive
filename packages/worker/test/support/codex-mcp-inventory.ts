/** Read the invocation's native `codex mcp add` argv as server specs for delivery assertions. */
export function codexInventoryServers(files: Array<{ containerPath: string; content: string }>) {
  const file = files.find((f) => f.containerPath === '/haive/codex-mcp.json');
  const inventory = JSON.parse(file!.content) as Array<{ argv: string[] }>;
  return inventory.map(({ argv }) => {
    const separator = argv.indexOf('--');
    const env: Record<string, string> = {};
    for (let i = 2; i < separator - 1; i += 2) {
      const assignment = argv[i + 1]!;
      const eq = assignment.indexOf('=');
      env[assignment.slice(0, eq)] = assignment.slice(eq + 1);
    }
    return {
      name: argv[separator - 1]!,
      command: argv[separator + 1]!,
      args: argv.slice(separator + 2),
      ...(Object.keys(env).length ? { env } : {}),
    };
  });
}

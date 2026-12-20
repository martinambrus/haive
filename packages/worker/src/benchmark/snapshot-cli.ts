export function snapshotCli(snapshot: unknown): string {
  if (!snapshot || typeof snapshot !== 'object') return 'unknown';
  const provider = snapshot as Record<string, unknown>;
  for (const value of [provider.cli, provider.name])
    if (typeof value === 'string' && value !== '') return value;
  return 'unknown';
}

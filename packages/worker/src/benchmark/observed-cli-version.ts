const VERSION = /^[0-9A-Za-z._+-]{1,64}$/;

/** The version of the first stream-json init line; structural fields only, never throws. */
export function observedCliVersionOf(raw: Buffer): string | null {
  for (const line of raw.toString('utf8').split('\n')) {
    if (!line.startsWith('{')) continue;
    let doc: unknown;
    try {
      doc = JSON.parse(line);
    } catch {
      continue;
    }
    if (typeof doc !== 'object' || doc === null) continue;
    const d = doc as Record<string, unknown>;
    if (d.type !== 'system' || d.subtype !== 'init') continue;
    const v = d.claude_code_version;
    return typeof v === 'string' && VERSION.test(v) ? v : null;
  }
  return null;
}

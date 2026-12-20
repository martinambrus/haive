import { z } from 'zod';
import {
  lstatNoFollow,
  readFileNoFollow,
  readdirNoFollow,
  removeNoFollow,
} from '@haive/shared/fs-safe';

export { RUNTIME_PROBE_LIFETIME_MS } from './runtime-probe-limits.js';

export const RUNTIME_PROBE_MAX_ENTRIES = 1024;
export const RUNTIME_PROBE_MAX_BYTES = 1024;

export interface RuntimeProbeJournalLimits {
  maxEntries?: number;
  maxBytes?: number;
}

const uuid = z.uuid().refine((id) => id === id.toLowerCase());
export const runtimeProbeSchema = z.strictObject({
  experimentId: uuid,
  observationId: uuid,
  startedAt: z.iso.datetime(),
});
export type RuntimeProbe = z.infer<typeof runtimeProbeSchema>;
export const runtimeProbeFile = (id: string): string => `.runtime-probe-${uuid.parse(id)}.json`;

export interface InvalidRuntimeProbe {
  file: string;
  modifiedAt: number | null;
}

export async function listRuntimeProbes(
  root: string,
  onInvalid?: (entry: InvalidRuntimeProbe) => void,
  limits: RuntimeProbeJournalLimits = {},
): Promise<RuntimeProbe[]> {
  const entries = await readdirNoFollow(root, '', {
    strict: true,
    strictNames: true,
    maxEntries: limits.maxEntries ?? RUNTIME_PROBE_MAX_ENTRIES,
  });
  const probes: RuntimeProbe[] = [];
  for (const entry of entries ?? []) {
    const match = /^\.runtime-probe-(.+)\.json$/.exec(entry.name);
    if (!match || !uuid.safeParse(match[1]).success) continue;
    let modifiedAt: number | null = null;
    try {
      const stat = await lstatNoFollow(root, entry.name, { strict: true });
      if (!stat) continue;
      const read = await readFileNoFollow(root, entry.name, {
        strict: true,
        maxBytes: limits.maxBytes ?? RUNTIME_PROBE_MAX_BYTES,
      });
      if (!read) continue;
      if (read.truncated) throw new Error('probe_journal_invalid');
      modifiedAt = stat.stats.mtimeMs;
      const probe = runtimeProbeSchema.parse(JSON.parse(read.data.toString('utf8')));
      if (entry.name !== runtimeProbeFile(probe.observationId))
        throw new Error('probe_journal_invalid');
      probes.push(probe);
    } catch {
      onInvalid?.({ file: entry.name, modifiedAt });
    }
  }
  return probes;
}

export async function forgetRuntimeProbe(root: string, probe: RuntimeProbe): Promise<void> {
  await removeNoFollow(root, runtimeProbeFile(probe.observationId));
}

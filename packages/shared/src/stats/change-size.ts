import { deliveredSizeSchema, type DeliveredSize } from '../delivered-size.js';
import { CHANGE_SIZE_VERSION, changeSizeLanguage } from '../change-size-contract.js';

export interface DeliveryEvent {
  id: string;
  taskId: string;
  eventType: string;
  payload: unknown;
  createdAt?: Date | string;
}
export interface ChangeSizeOptions {
  fromMs: number;
  toMs: number;
  cliProviderId?: string | null;
}
type Attribution = 'pure' | 'mixed' | 'not_recorded' | 'unclassified';
export interface ChangeSizeRow {
  attribution: Attribution;
  cliName: string | null;
  served: string | null;
  medianNet: number | null;
  medianChurn: number | null;
  n: number;
  medianFixRounds: number | null;
  fixRoundsN: number;
  lowSample: boolean;
}
type Exclusion =
  | 'outside_measured_languages'
  | 'unreadable_terminal'
  | 'no_implementation_language'
  | 'invalid_measurement'
  | 'invalidated'
  | 'reverted'
  | 'not_accepted'
  | 'ambiguous'
  | 'partial'
  | 'approximate'
  | 'unsupported_version'
  | 'missing_author'
  | 'missing_measurement'
  | 'not_recorded'
  | 'unclassified';
function median(values: number[]): number | null {
  if (!values.length) return null;
  const sorted = values.slice().sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid]! : sorted[mid - 1]! / 2 + sorted[mid]! / 2;
}
function classify(writers: NonNullable<DeliveredSize['writers']>) {
  if (writers.some((w) => w.role === 'unclassified' || !w.invocationId)) return 'unclassified';
  if (writers.some((w) => !w.cliName || !w.served)) return 'not_recorded';
  return new Set(writers.map((w) => JSON.stringify([w.cliName, w.served]))).size === 1
    ? 'pure'
    : 'mixed';
}
function compare(a: DeliveredSize, b: DeliveredSize) {
  return a.epoch - b.epoch || a.round - b.round || a.generation - b.generation;
}

/** One terminal task snapshot per language; event insertion clocks do not order reset transactions. */
export function buildDeliveredChangeSizes(
  events: readonly DeliveryEvent[],
  options: ChangeSizeOptions,
) {
  const excluded: Record<Exclusion, number> = {
    outside_measured_languages: 0,
    unreadable_terminal: 0,
    invalid_measurement: 0,
    no_implementation_language: 0,
    invalidated: 0,
    reverted: 0,
    not_accepted: 0,
    ambiguous: 0,
    partial: 0,
    approximate: 0,
    unsupported_version: 0,
    missing_author: 0,
    missing_measurement: 0,
    not_recorded: 0,
    unclassified: 0,
  };
  const excludedRecords = { legacy: 0, malformed: 0, unsupported_version: 0 };
  const tasks = new Map<string, { event: DeliveryEvent; value: DeliveredSize }[]>();
  const tombstones = new Map<string, DeliveredSize[]>();
  const reverted = new Map<string, Set<string>>();
  const seen = new Set<string>();
  const unreadableTasks = new Map<string, DeliveryEvent[]>();
  for (const event of events) {
    if (seen.has(event.id)) continue;
    seen.add(event.id);
    if (event.eventType === 'change_size.delivery_reverted') {
      const p = event.payload as { version?: unknown; deliveryEventId?: unknown } | null;
      if (p?.version === 1 && typeof p.deliveryEventId === 'string') {
        const ids = reverted.get(event.taskId) ?? new Set<string>();
        ids.add(p.deliveryEventId);
        reverted.set(event.taskId, ids);
      }
      continue;
    }
    if (!['change_size.delivered', 'change_size.delivery_invalidated'].includes(event.eventType))
      continue;
    const parsed = deliveredSizeSchema.safeParse(event.payload);
    if (!parsed.success || parsed.data.taskId !== event.taskId) {
      const raw = event.payload as {
        version?: unknown;
        terminal?: unknown;
        taskId?: unknown;
      } | null;
      if (
        raw?.terminal === true &&
        raw.taskId === event.taskId &&
        typeof raw.version === 'number' &&
        raw.version >= 2
      ) {
        const records = unreadableTasks.get(event.taskId) ?? [];
        records.push(event);
        unreadableTasks.set(event.taskId, records);
        if (!tasks.has(event.taskId)) tasks.set(event.taskId, []);
      }
      const version = (event.payload as { version?: unknown } | null)?.version;
      excludedRecords[
        version === undefined ? 'legacy' : version === 2 ? 'malformed' : 'unsupported_version'
      ]++;
      continue;
    }
    const value = parsed.data;
    if (
      value.measurement.result?.files.some(
        ({ size }) =>
          size &&
          (size.net !== size.added - size.deleted ||
            size.churn !== size.added + size.deleted ||
            !Number.isFinite(size.net) ||
            !Number.isFinite(size.churn)),
      )
    )
      excludedRecords.malformed++;
    if (!value.terminal) continue;
    if (event.eventType === 'change_size.delivery_invalidated') {
      const list = tombstones.get(event.taskId) ?? [];
      list.push(value);
      tombstones.set(event.taskId, list);
    } else {
      const list = tasks.get(event.taskId) ?? [];
      list.push({ event, value });
      tasks.set(event.taskId, list);
    }
  }
  type Sample = { net: number; churn: number; fixes: number | null };
  const panels = new Map<
    string,
    {
      language: string;
      counterVersion: number;
      runtimeVersion: string;
      grammarPackageVersion: string;
      rows: Map<
        string,
        {
          attribution: Attribution;
          cliName: string | null;
          served: string | null;
          samples: Sample[];
        }
      >;
    }
  >();
  const panelExclusions = new Map<string, Partial<Record<Exclusion, number>>>();
  const inScope = (
    event: DeliveryEvent,
    value: { accepted?: unknown; acceptedAt?: unknown; writers?: unknown },
  ) => {
    const instant =
      value.accepted === true && typeof value.acceptedAt === 'string'
        ? Date.parse(value.acceptedAt)
        : new Date(event.createdAt ?? NaN).getTime();
    const authors = Array.isArray(value.writers)
      ? value.writers.filter(
          (w) => w && typeof w === 'object' && !['read_only', 'base_sync_fixer'].includes(w.role),
        )
      : [];
    return (
      Number.isFinite(instant) &&
      instant >= options.fromMs &&
      instant < options.toMs &&
      (!options.cliProviderId || authors.some((w) => w.providerId === options.cliProviderId))
    );
  };
  for (const [taskId, candidates] of tasks) {
    candidates.sort((a, b) => compare(b.value, a.value));
    const unreadable = unreadableTasks.get(taskId);
    if (unreadable) {
      const scopes = candidates.length
        ? candidates
            .filter((c) => compare(c.value, candidates[0]!.value) === 0)
            .map((c) => ({ event: c.event, value: c.value }))
        : unreadable.map((event) => ({ event, value: event.payload as Record<string, unknown> }));
      if (scopes.some((c) => inScope(c.event, c.value))) excluded.unreadable_terminal++;
      continue;
    }
    const { event, value: v } = candidates[0]!;
    if (candidates[1] && compare(v, candidates[1].value) === 0) {
      if (candidates.some((c) => compare(v, c.value) === 0 && inScope(c.event, c.value)))
        excluded.ambiguous++;
      continue;
    }
    if (!inScope(event, v)) continue;
    if (
      (tombstones.get(taskId) ?? []).some((t) =>
        t.invalidatedEventIds
          ? t.invalidatedEventIds.includes(event.id)
          : t.taskStepId === v.taskStepId && t.generation >= v.generation,
      )
    ) {
      excluded.invalidated++;
      continue;
    }
    if (reverted.get(taskId)?.has(event.id)) {
      excluded.reverted++;
      continue;
    }
    if (!v.accepted) {
      excluded.not_accepted++;
      continue;
    }
    const writers = v.writers?.filter((w) => !['read_only', 'base_sync_fixer'].includes(w.role));
    const attribution: Attribution = writers?.length ? classify(writers) : 'unclassified';
    const files = v.measurement.result?.files ?? v.measurement.files ?? [];
    if (files.some((f) => !changeSizeLanguage(f.path))) excluded.outside_measured_languages++;
    const filesByLanguage = new Map<string, typeof files>();
    for (const f of files) {
      const language = changeSizeLanguage(f.path);
      if (!language) continue;
      const group = filesByLanguage.get(language) ?? [];
      group.push(f);
      filesByLanguage.set(language, group);
    }
    const panelKey = (language: string) =>
      JSON.stringify([language, v.counterVersion, v.runtimeVersion, v.grammarPackageVersion]);
    const excludePanel = (language: string, reason: Exclusion) => {
      const key = panelKey(language);
      const counts = panelExclusions.get(key) ?? {};
      counts[reason] = (counts[reason] ?? 0) + 1;
      panelExclusions.set(key, counts);
    };
    let reason: Exclusion | undefined;
    if (v.measurement.state !== 'measured' || !v.measurement.result) {
      reason = 'missing_measurement';
    } else if (
      v.counterVersion !== CHANGE_SIZE_VERSION ||
      !v.runtimeVersion ||
      !v.grammarPackageVersion ||
      v.measurement.result.version !== v.counterVersion
    ) {
      reason = 'unsupported_version';
    }
    if (reason) {
      excluded[reason]++;
      for (const language of filesByLanguage.keys()) excludePanel(language, reason);
      continue;
    }
    const languages = new Map<string, { net: number; churn: number }>();
    const reasons = new Set<Exclusion>(writers?.length ? [] : ['missing_author']);
    for (const [language, group] of filesByLanguage) {
      let languageReason: Exclusion | undefined;
      if (group.some((f) => !('size' in f) || f.size === null)) {
        languageReason = 'partial';
      } else if (group.some((f) => 'size' in f && f.size?.approximate)) {
        languageReason = 'approximate';
      } else if (!writers?.length) {
        languageReason = 'missing_author';
      }
      let net = 0;
      let churn = 0;
      if (!languageReason) {
        for (const f of group) {
          const size = 'size' in f ? f.size : null;
          if (
            !size ||
            size.net !== size.added - size.deleted ||
            size.churn !== size.added + size.deleted ||
            !Number.isFinite(size.net) ||
            !Number.isFinite(size.churn)
          ) {
            languageReason = 'invalid_measurement';
            break;
          }
          net += size.net;
          churn += size.churn;
        }
      }
      if (languageReason) {
        reasons.add(languageReason);
        if (languageReason !== 'invalid_measurement') excludePanel(language, languageReason);
      } else {
        languages.set(language, { net, churn });
      }
    }
    if (!languages.size || reasons.has('invalid_measurement')) {
      const taskReason = (
        ['partial', 'approximate', 'missing_author', 'invalid_measurement'] as const
      ).find((r) => reasons.has(r));
      excluded[taskReason ?? 'no_implementation_language']++;
      continue;
    }
    if (attribution === 'not_recorded' || attribution === 'unclassified') excluded[attribution]++;
    for (const [language, size] of languages) {
      const key = JSON.stringify([
        language,
        v.counterVersion,
        v.runtimeVersion,
        v.grammarPackageVersion,
      ]);
      const panel = panels.get(key) ?? {
        language,
        counterVersion: v.counterVersion!,
        runtimeVersion: v.runtimeVersion!,
        grammarPackageVersion: v.grammarPackageVersion!,
        rows: new Map(),
      };
      const cliName = attribution === 'pure' ? writers![0]!.cliName : null;
      const served = attribution === 'pure' ? writers![0]!.served : null;
      const rowKey = JSON.stringify([attribution, cliName, served]);
      const row = panel.rows.get(rowKey) ?? {
        attribution,
        cliName,
        served,
        samples: [] as Sample[],
      };
      row.samples.push({ ...size, fixes: v.outerFixRounds });
      panel.rows.set(rowKey, row);
      panels.set(key, panel);
    }
  }
  return {
    label: 'Unpaired: different tasks' as const,
    observationUnit: 'task-language',
    caveat:
      'Gate-3 accepted deliveries; no recorded implementation revert. Haive does not currently record general code reversions; external git reversions and later edits are not detected.',
    excluded,
    excludedRecords,
    excludedPanels: [...panelExclusions.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([key, counts]) => {
        const [language, counterVersion, runtimeVersion, grammarPackageVersion] = JSON.parse(
          key,
        ) as [string, number | null, string | null, string | null];
        return {
          language,
          counterVersion,
          runtimeVersion,
          grammarPackageVersion,
          excluded: counts,
        };
      }),
    panels: [...panels.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([, p]) => ({
        excluded:
          panelExclusions.get(
            JSON.stringify([
              p.language,
              p.counterVersion,
              p.runtimeVersion,
              p.grammarPackageVersion,
            ]),
          ) ?? {},
        language: p.language,
        counterVersion: p.counterVersion,
        runtimeVersion: p.runtimeVersion,
        grammarPackageVersion: p.grammarPackageVersion,
        rows: [...p.rows.values()]
          .map((r): ChangeSizeRow => {
            const fixes = r.samples.flatMap((s) => (s.fixes === null ? [] : [s.fixes]));
            return {
              attribution: r.attribution,
              cliName: r.cliName,
              served: r.served,
              medianNet: median(r.samples.map((s) => s.net)),
              medianChurn: median(r.samples.map((s) => s.churn)),
              n: r.samples.length,
              medianFixRounds: median(fixes),
              fixRoundsN: fixes.length,
              lowSample: r.samples.length < 5,
            };
          })
          .sort(
            (a, b) =>
              (b.medianChurn ?? 0) - (a.medianChurn ?? 0) ||
              JSON.stringify(a).localeCompare(JSON.stringify(b)),
          ),
      })),
  };
}

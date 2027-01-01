import type { SettledOutcome } from './settlement.js';

export class OutcomeInvalidError extends Error {
  constructor() {
    super('outcome_invalid');
    this.name = 'OutcomeInvalidError';
  }
}

const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

const bad = (): never => {
  throw new OutcomeInvalidError();
};
const num = (v: unknown): boolean => typeof v === 'number' && Number.isFinite(v);
const str = (v: unknown): boolean => typeof v === 'string';
const orNull = (check: (v: unknown) => boolean) => (v: unknown) => v === null || check(v);
const optional = (check: (v: unknown) => boolean) => (v: unknown) => v === undefined || check(v);
const oneOf =
  (...allowed: readonly unknown[]) =>
  (v: unknown) =>
    allowed.includes(v);
const arrayOf = (check: (v: unknown) => boolean) => (v: unknown) =>
  Array.isArray(v) && v.every(check);
const shape =
  (fields: Record<string, (v: unknown) => boolean>, strict = false) =>
  (v: unknown): boolean =>
    isObject(v) &&
    Object.entries(fields).every(([k, check]) => check(v[k])) &&
    (!strict || Object.keys(v).every((k) => k in fields));
const record = (check: (v: unknown) => boolean) => (v: unknown) =>
  isObject(v) && Object.values(v).every(check);
const callRows = (extra: Record<string, (v: unknown) => boolean>) =>
  arrayOf(shape({ calls: num, ...extra }));

/** Every field settlement, the judge evidence and the run controller read, checked by type and value. */
const OUTCOME_FIELDS: Record<string, (v: unknown) => boolean> = {
  exitCode: orNull(Number.isInteger),
  rawOutput: orNull(str),
  errorMessage: orNull(str),
  tokenUsage: optional(
    orNull(
      shape({
        inputTokens: num,
        outputTokens: orNull(num),
        totalTokens: num,
        cacheReadTokens: optional(num),
        cacheCreationTokens: optional(num),
      }),
    ),
  ),
  requestUsage: optional(
    shape({
      coverage: oneOf('complete', 'incomplete', 'unknown'),
      inputConvention: oneOf('exclusive', 'inclusive', 'unknown'),
      requestCount: orNull(num),
      modelCoverage: oneOf('single', 'mixed', 'unknown'),
      reasons: arrayOf(str),
    }),
  ),
  modelIdentity: optional(
    orNull(
      shape({
        requested: orNull(str),
        served: orNull(str),
        billed: arrayOf(str),
        match: oneOf('exact', 'differs', 'unknown'),
        rawLabels: optional(arrayOf(str)),
      }),
    ),
  ),
  toolUsage: optional(
    orNull(
      shape({
        coverage: oneOf('full', 'partial', 'none'),
        tools: record(num),
        mcp: callRows({ server: str, tool: str }),
        subagents: callRows({ type: orNull(str) }),
        skills: shape({
          invoked: callRows({ id: orNull(str) }),
          read: arrayOf(shape({ id: str, reads: num })),
        }),
        agents: shape({
          assigned: arrayOf(str),
          read: arrayOf(shape({ id: str, reads: num })),
        }),
        loaded: optional(orNull(shape({ mcpServers: arrayOf(str), toolCount: num }))),
      }),
    ),
  ),
  codexAppServer: optional(shape({ failure: orNull(str), binaryVersion: orNull(str) })),
  transportPolicy: optional(
    shape({
      effort: orNull(str),
      toolsOff: (v) => typeof v === 'boolean',
      nativeWebDenials: arrayOf(str),
      mcpInventory: orNull(arrayOf(str)),
      enforcement: oneOf('verified', 'unverifiable'),
    }),
  ),
  transportPolicyRefusal: optional(shape({ code: str, capability: orNull(str) })),
  streamErrorCode: optional(str),
  streamFailureClass: optional(oneOf('rate_limit', 'auth', 'server_error', 'content_filter')),
};

const cleanupEvidence = shape({
  status: oneOf('verified-absent', 'unknown', 'failed'),
  id: optional(str),
  name: optional(str),
  installId: optional(str),
  reason: optional(str),
});

const EVIDENCE_FIELDS: Record<string, (v: unknown) => boolean> = {
  raw: shape({ retainedBytes: num, observedBytes: num, complete: (v) => typeof v === 'boolean' }),
  termination: shape({
    cause: orNull(oneOf('exit', 'deadline', 'cancel', 'overflow')),
    phase: oneOf('before-create', 'creating', 'after-create'),
  }),
  send: shape({
    stdinWritten: (v) => typeof v === 'boolean',
    stdinClosed: (v) => typeof v === 'boolean',
    turnSent: (v) => typeof v === 'boolean',
    turnAccepted: (v) => typeof v === 'boolean',
  }),
  models: arrayOf(
    shape({
      channel: oneOf('requested', 'served', 'billed', 'used', 'label'),
      model: str,
      source: oneOf(
        'stream-json',
        'codex-app-server',
        'gemini-stats',
        'antigravity-log',
        'muse-code-jsonl',
      ),
    }),
  ),
  cleanup: optional(cleanupEvidence),
  cleanupChecks: arrayOf(cleanupEvidence),
  cleanupFailures: arrayOf(oneOf('input-teardown', 'runtime-cleanup', 'steering-teardown')),
};

/** The inverse of the executor's `outcomeDocument`: the frame bytes are re-sliced from the raw file. */
export function parseOutcomeDocument(doc: string, raw: Buffer): SettledOutcome {
  let value: unknown;
  try {
    value = JSON.parse(doc);
  } catch {
    return bad();
  }
  if (!isObject(value) || !isObject(value.evidence) || !isObject(value.evidence.raw)) return bad();
  const { evidence } = value;
  // The executor writes this document, so a key it does not write is not ours.
  const known = (o: Record<string, unknown>, fields: Record<string, unknown>, extra: string[]) =>
    Object.keys(o).every((k) => k in fields || extra.includes(k));
  if (!known(value, OUTCOME_FIELDS, ['evidence'])) return bad();
  if (!known(evidence, EVIDENCE_FIELDS, [])) return bad();
  if (
    !known(
      evidence.raw as Record<string, unknown>,
      { retainedBytes: 0, observedBytes: 0, complete: 0 },
      ['frames'],
    )
  )
    return bad();
  for (const [k, check] of Object.entries(OUTCOME_FIELDS)) if (!check(value[k])) return bad();
  for (const [k, check] of Object.entries(EVIDENCE_FIELDS)) if (!check(evidence[k])) return bad();
  const listed = (evidence.raw as Record<string, unknown>).frames;
  if (!Array.isArray(listed)) return bad();
  let at = 0;
  const frames = listed.map((f: unknown) => {
    if (!isObject(f) || (f.stream !== 'stdout' && f.stream !== 'stderr')) return bad();
    const { length } = f;
    if (typeof length !== 'number' || !Number.isSafeInteger(length) || length < 0) return bad();
    const bytes = Buffer.from(raw.subarray(at, at + length));
    at += length;
    return { stream: f.stream, bytes };
  });
  if (at !== raw.length) return bad();
  return {
    ...value,
    evidence: { ...evidence, raw: { ...(evidence.raw as object), frames } },
  } as unknown as SettledOutcome;
}

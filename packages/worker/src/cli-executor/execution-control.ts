/** Execution-only hooks. No database, Redis, worker boot or repository IO. */
export interface MonotonicDeadline {
  /** Absolute milliseconds in the supplied monotonic clock's domain. */
  atMs: number;
  now(): number;
}

export interface ExecutionSupervision {
  /** Explicit nondefault namespace for every container created by this invocation. */
  installId: string;
  /** The exact name the owner reserved for the one container this supervision creates; absent, the supervisor mints one. */
  containerName?: string;
  maxRawBytes?: number;
  cleanupTimeoutMs?: number;
  killGraceMs?: number;
  /** When set, it REPLACES process.env for every host command run under this supervision; `opts.env` entries are still merged on top. */
  commandEnv?: Readonly<Record<string, string>>;
}

export type ExecutionLifecycleEvent =
  | { type: 'creating' }
  | { type: 'deadline' }
  | { type: 'cancel' }
  | { type: 'overflow' }
  | { type: 'created'; id: string; name: string; installId: string }
  | { type: 'stdin-written' }
  | { type: 'stdin-closed' }
  | { type: 'exit'; exitCode: number | null; timedOut: boolean };

export interface ExecutionControl {
  /** Revalidate a queued prompt after setup, immediately before starting its container. */
  beforePromptStart?(): Promise<void>;
  /** Called before UTF-8 decoding. The receiver must copy any bytes it retains. */
  onOutputBytes?(stream: 'stdout' | 'stderr', bytes: Buffer): void;
  onLifecycle?(event: ExecutionLifecycleEvent): void;
  deadline?: MonotonicDeadline;
  supervision?: ExecutionSupervision;
}

export interface OwnedCleanupEvidence {
  status: 'verified-absent' | 'unknown' | 'failed';
  /** Exact journalled container identity, never a prefix sweep. */
  id?: string;
  name?: string;
  installId?: string;
  reason?: string;
}

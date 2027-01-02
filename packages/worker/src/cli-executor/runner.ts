import { onChildText } from '../child-output.js';
import { spawn } from 'node:child_process';
import type { ExecutionControl, OwnedCleanupEvidence } from './execution-control.js';
import type { CliCommandSpec } from '../cli-adapters/types.js';
import type { TransportPolicyRecord } from '../cli-adapters/transport-policy.js';

export interface CliExecutionResult {
  containerRemoval?: 'gone' | 'unknown';
  exitCode: number | null;
  stdout: string;
  stderr: string;
  durationMs: number;
  timedOut: boolean;
  error?: string;
  /** Tail of a CLI's own log file captured out of the sandbox when the spec set
   *  `captureFile` (antigravity only — agy logs provider-fatal errors there while
   *  exiting 0 with empty stdout). Null/undefined for every other invocation. */
  capturedLog?: string | null;
  /** Bounded whole-log identity evidence; null is incomplete, undefined uses legacy capturedLog. */
  capturedModelLog?: string | null;
  cleanup?: OwnedCleanupEvidence;
  /** False means the bounded supervisor could not confirm attached-client death. */
  clientClosed?: boolean;
  /** Set by the sandbox spawner for a spec built under a transport policy: the record verified
   *  against the delivered files, which wins over the kernel's partial-view record. */
  transportPolicy?: TransportPolicyRecord;
}

export interface SpawnOptions extends ExecutionControl {
  timeoutMs?: number;
  signal?: AbortSignal;
  onStdoutChunk?: (chunk: string) => void;
  onStderrChunk?: (chunk: string) => void;
  /** Interactive mode: open a writable stdin pipe instead of ignoring stdin,
   *  so the caller can stream input to the running CLI (mid-run steering).
   *  Default off keeps stdin 'ignore' (the proven one-shot path). */
  interactive?: boolean;
  /** Written to the child's stdin immediately after spawn (e.g. the prompt as
   *  an NDJSON user-message). Only used when interactive. */
  stdinInitial?: string;
  /** Receives the child's writable stdin so a caller can inject more input
   *  mid-run. Only invoked when interactive. */
  onStdinWritable?: (writable: NodeJS.WritableStream) => void;
  /** Sandbox runs only: asked once the container exists and before it starts. A string says why
   *  it must not, and is then the run's stderr; the container is removed unstarted. */
  startRefusal?: () => Promise<string | null>;
}

export type CliSpawner = (spec: CliCommandSpec, opts?: SpawnOptions) => Promise<CliExecutionResult>;

const DEFAULT_TIMEOUT_MS = 10 * 60 * 1000;

export const defaultCliSpawner: CliSpawner = (spec, opts = {}) => {
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  return new Promise<CliExecutionResult>((resolve) => {
    const startedAt = Date.now();
    let settled = false;
    let timedOut = false;
    let stdout = '';
    let stderr = '';

    const interactive = opts.interactive === true;
    const child = spawn(spec.command, spec.args, {
      cwd: spec.cwd,
      env: { ...process.env, ...spec.env },
      stdio: [interactive ? 'pipe' : 'ignore', 'pipe', 'pipe'],
    });

    if (interactive && child.stdin) {
      // Swallow EPIPE on stdin: a steer write may race the stream closing
      // (process exits / we end it), and an unhandled 'error' on the stdin
      // stream would crash the worker process.
      child.stdin.on('error', () => {});
      if (opts.stdinInitial) child.stdin.write(opts.stdinInitial);
      opts.onStdinWritable?.(child.stdin);
    }

    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGKILL');
    }, timeoutMs);

    const abortHandler = () => {
      child.kill('SIGTERM');
    };
    opts.signal?.addEventListener('abort', abortHandler, { once: true });

    onChildText(child, 'stdout', (text) => {
      stdout += text;
      opts.onStdoutChunk?.(text);
    });
    onChildText(child, 'stderr', (text) => {
      stderr += text;
      opts.onStderrChunk?.(text);
    });

    const finish = (result: CliExecutionResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      opts.signal?.removeEventListener('abort', abortHandler);
      resolve(result);
    };

    child.on('error', (err) => {
      finish({
        exitCode: null,
        stdout,
        stderr,
        durationMs: Date.now() - startedAt,
        timedOut,
        error: err.message,
      });
    });
    child.on('close', (code) => {
      finish({
        exitCode: code,
        stdout,
        stderr,
        durationMs: Date.now() - startedAt,
        timedOut,
      });
    });
  });
};

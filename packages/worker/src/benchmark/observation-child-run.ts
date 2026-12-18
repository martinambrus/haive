import {
  CHILD_RESULT_KIND,
  MAX_RUN_FRAME_BYTES,
  MAX_RUN_HELPER_NAMES,
  encodeResultFrame,
  parseRunFrameLine,
  type FrameRefusalCode,
  type ResultFrame,
  type RunFrame,
} from './child-protocol.js';

/**
 * The child's run phase: one run frame in, one result frame out. Nothing here prints, returns or
 * keeps the frame text, a parse error or the lease content.
 */

export interface RunPhaseDeps {
  stdin: NodeJS.ReadableStream;
  writeLine(line: string): Promise<void>;
  onTerminate(cb: () => void): () => void;
  execute(frame: RunFrame, signal: AbortSignal): Promise<ResultFrame>;
  maxFrameBytes?: number;
  maxHelperNames?: number;
}

export async function silenceChildLogs(): Promise<void> {
  const { logger } = await import('@haive/shared/logger');
  logger.level = 'silent';
}

const bare = (status: 'refused' | 'failed', code: string): ResultFrame => ({
  kind: CHILD_RESULT_KIND,
  status,
  code,
  created: [],
  cleaned: [],
});

type Intake = { line: string } | { refused: FrameRefusalCode } | 'idle';

function readLine(deps: RunPhaseDeps, max: number, abort: () => void): Promise<Intake> {
  const { stdin } = deps;
  return new Promise<Intake>((resolve) => {
    let pending = '';
    let bytes = 0;
    const stopTerminate = deps.onTerminate(() => finish('idle'));
    const onData = (chunk: string | Buffer): void => {
      const text = typeof chunk === 'string' ? chunk : chunk.toString('utf8');
      const nl = text.indexOf('\n');
      const part = nl === -1 ? text : text.slice(0, nl);
      bytes += Buffer.byteLength(part);
      if (bytes > max) return finish({ refused: 'frame_too_large' });
      pending += part;
      if (nl !== -1) finish({ line: pending });
    };
    const onEnd = (): void => finish('idle');
    function finish(outcome: Intake): void {
      stdin.off('data', onData);
      stdin.off('end', onEnd);
      stdin.off('close', onEnd);
      stdin.off('error', onEnd);
      if (typeof outcome === 'object' && 'line' in outcome) listenForEnd(stdin, abort);
      stopTerminate();
      pending = '';
      resolve(outcome);
    }
    stdin.setEncoding('utf8');
    stdin.on('data', onData);
    stdin.once('end', onEnd);
    stdin.once('close', onEnd);
    stdin.once('error', onEnd);
    stdin.resume();
  });
}

function listenForEnd(stdin: NodeJS.ReadableStream, abort: () => void): void {
  stdin.once('end', abort);
  stdin.once('close', abort);
  stdin.once('error', abort);
}

async function execute(
  deps: RunPhaseDeps,
  frame: RunFrame,
  controller: AbortController,
  abort: () => void,
): Promise<ResultFrame> {
  const { stdin } = deps;
  const discard = (): void => undefined;
  stdin.on('data', discard);
  const stopTerminate = deps.onTerminate(abort);
  try {
    return await deps.execute(frame, controller.signal);
  } catch {
    return bare('failed', 'child_failed');
  } finally {
    stdin.off('data', discard);
    stopTerminate();
  }
}

export async function runChildRunPhase(deps: RunPhaseDeps): Promise<'idle' | 'answered'> {
  const controller = new AbortController();
  const abort = (): void => controller.abort();
  const intake = await readLine(deps, deps.maxFrameBytes ?? MAX_RUN_FRAME_BYTES, abort);
  if (intake === 'idle') return 'idle';
  try {
    return await answer(deps, intake, controller, abort);
  } finally {
    for (const e of ['end', 'close', 'error']) deps.stdin.off(e, abort);
  }
}

async function answer(
  deps: RunPhaseDeps,
  intake: Exclude<Intake, 'idle'>,
  controller: AbortController,
  abort: () => void,
): Promise<'answered'> {
  let result: ResultFrame;
  if ('refused' in intake) {
    result = bare('refused', intake.refused);
  } else {
    const parsed = parseRunFrameLine(
      intake.line,
      deps.maxFrameBytes ?? MAX_RUN_FRAME_BYTES,
      deps.maxHelperNames ?? MAX_RUN_HELPER_NAMES,
    );
    result = parsed.ok
      ? await execute(deps, parsed.frame, controller, abort)
      : bare('refused', parsed.code);
  }

  let encoded: string;
  try {
    encoded = encodeResultFrame(result);
  } catch {
    encoded = encodeResultFrame(bare('failed', 'result_invalid'));
  }
  await deps.writeLine(encoded);
  return 'answered';
}

export function processRunIo(): Pick<RunPhaseDeps, 'stdin' | 'writeLine' | 'onTerminate'> {
  return {
    stdin: process.stdin,
    writeLine: (line) =>
      new Promise<void>((resolve, reject) => {
        process.stdout.write(`${line}\n`, (err) => (err ? reject(err) : resolve()));
      }),
    onTerminate: (cb) => {
      process.once('SIGTERM', cb);
      return () => {
        process.off('SIGTERM', cb);
      };
    },
  };
}

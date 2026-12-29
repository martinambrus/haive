import pino from 'pino';
import {
  boundQueryError,
  needsSafeLog,
  serializeError,
  safeErrorDetails,
  safeErrorMessage,
} from './errors.js';

export { redactToolOutput, scrubControlOutput } from './tool-output.js';
export {
  LOG_DETAILS_ONLY,
  SERIALIZE_CAUSE,
  boundQueryError,
  safeErrorDetails,
  safeErrorMessage,
  scrubErrorPaths,
  serializeError,
} from './errors.js';

export const logger = pino({
  level: process.env.LOG_LEVEL ?? 'info',
  serializers: {
    err: serializeError,
    // Ordinary errors under `error` retain their existing JSON serialization.
    error: (err: unknown) => (needsSafeLog(err) ? serializeError(err) : err),
  },
  hooks: {
    logMethod(args, method) {
      // Pino copies err.message into msg before running serializers, even for bare errors.
      const [first, ...rest] = args;
      if (first instanceof Error && needsSafeLog(first)) {
        return method.apply(this, [{ err: serializeError(first) }, ...rest] as typeof args);
      }
      if (first && typeof first === 'object' && 'err' in first && needsSafeLog(first.err)) {
        return method.apply(this, [
          { ...first, err: serializeError(first.err) },
          ...rest,
        ] as typeof args);
      }
      return method.apply(this, args);
    },
  },
});

/** Log while the error still has structure, before BullMQ reduces it to message/stack. */
export function safeErrorForTransport(err: unknown, job?: { name: string; id?: string }): unknown {
  if (!boundQueryError(err)) return err;
  logger.error({ err, name: job?.name, jobId: job?.id }, 'database job failed');
  const { code } = safeErrorDetails(err);
  return new Error(`${safeErrorMessage(err)}${code === undefined ? '' : ` (${code})`}`);
}

import pino from 'pino';

const sanitizedErrors = new WeakSet<object>();

/** Walk wrappers without trusting their messages, and stop on cycles. */
function* errorChain(err: unknown): Generator<Record<string, unknown>> {
  const seen = new Set<object>();
  const pending: unknown[] = [err];
  while (pending.length) {
    const current = pending.pop();
    if (current === null || typeof current !== 'object' || seen.has(current)) continue;
    seen.add(current);
    const node = current as Record<string, unknown>;
    yield node;
    if (Array.isArray(node.errors)) {
      for (let i = node.errors.length - 1; i >= 0; i--) pending.push(node.errors[i]);
    }
    pending.push(node.cause);
  }
}

/** Drivers decorate unbound connection failures too; only actual bound values need hiding. */
export function boundQueryError(err: unknown): Record<string, unknown> | undefined {
  for (const current of errorChain(err)) {
    if (
      (Array.isArray(current.params) && current.params.length > 0) ||
      (Array.isArray(current.parameters) && current.parameters.length > 0)
    ) {
      return current;
    }
  }
  return undefined;
}

// A tool error may carry a redacted diagnosis for the owner that must still
// stay out of logs. Pino also appends nested cause messages to a wrapper.
export const LOG_DETAILS_ONLY = Symbol.for('haive.log-details-only');

function detailsOnly(err: unknown): boolean {
  for (const current of errorChain(err)) {
    if (current instanceof Error && LOG_DETAILS_ONLY in current) return true;
  }
  return false;
}

export function needsSafeLog(err: unknown): boolean {
  return !!boundQueryError(err) || detailsOnly(err);
}

/** Keep diagnostics without serializing query messages, bound params or stacks. */
export function safeErrorDetails(err: unknown): { name: string; code?: string | number } {
  const name = err instanceof Error ? err.constructor.name : 'UnknownError';
  // A wrapper or another aggregate member can carry an unrelated filesystem code.
  // Attribute diagnostics to the same bound query we serialize and its driver cause.
  for (const { code } of errorChain(boundQueryError(err) ?? err)) {
    if (typeof code === 'string' || typeof code === 'number') return { name, code };
  }
  return { name };
}

/** Pino normally appends the entire cause to the message and stack. Errors that
 * retain sensitive diagnostics must supply their own safe representation instead,
 * as a method under this registered symbol. A symbol rather than a base class: the
 * error's module then needs nothing from the logger when it loads, so a test that
 * mocks the logger can still import it. */
export const SERIALIZE_CAUSE = Symbol.for('haive.serialize-cause');

function causeSerializer(err: unknown): (() => unknown) | undefined {
  if (!(err instanceof Error)) return undefined;
  const serialize = (err as unknown as Record<symbol, unknown>)[SERIALIZE_CAUSE];
  return typeof serialize === 'function' ? (serialize as () => unknown).bind(err) : undefined;
}

/** Allow-list DB diagnostics: even the driver's detail/stack can quote a failing row. */
export function serializeError(err: unknown): unknown {
  if (err !== null && typeof err === 'object' && sanitizedErrors.has(err)) return err;
  const queryError = boundQueryError(err);
  if (!queryError && !detailsOnly(err)) {
    const serializeCause = causeSerializer(err);
    if (!serializeCause) return pino.stdSerializers.err(err as Error);
    const { message, stack } = err as Error;
    return { type: (err as Error).constructor.name, message, stack, cause: serializeCause() };
  }
  const { name, code } = safeErrorDetails(err);
  const sanitized = {
    type: name,
    // A custom cause serializer can include display text. A marked chain permits
    // only the cause's structural fields, even when the wrapper normally opts in.
    ...(!queryError && err instanceof Error && err.cause && causeSerializer(err)
      ? { cause: safeErrorDetails(err.cause) }
      : {}),
    ...(code === undefined ? {} : { code }),
    ...(typeof queryError?.query === 'string' ? { query: queryError.query } : {}),
  };
  sanitizedErrors.add(sanitized);
  return sanitized;
}

/** Response text must not expose query text, bound values or driver diagnostics. */
export function safeErrorMessage(err: unknown): string {
  if (boundQueryError(err)) return 'Database operation failed';
  return err instanceof Error ? err.message : String(err);
}

/** Display copy for filesystem/git failures: retain the diagnosis and URLs, hide absolute
 *  POSIX, drive and UNC paths. Quoted paths may contain spaces; unquoted tokens end at
 *  whitespace or diagnostic punctuation. The placeholder contains no path, so repairs converge.
 *  Optional roots restrict removal to those directories and their descendants, preserving
 *  container paths needed for repair diagnoses. A caller with a known runner project directory
 *  can show simple paths inside it relative to that directory. Keep safeErrorMessage's ordinary-error contract
 *  unchanged for other diagnostic sinks. The URL
 *  scheme is bounded to 32 characters: an unbounded one restarts at every letter of a long token,
 *  which is quadratic (a 200,000-character token took about 40 s). Each quote kind has its own
 *  alternative whose body excludes that quote, rather than a lazy body closed by a backreference:
 *  same matches, and no pattern CodeQL reads as polynomial (js/polynomial-redos). */
export function scrubErrorPaths(
  err: unknown,
  roots?: readonly string[],
  projectDir?: string,
): string {
  const normalizedRoots = roots?.map(
    (root) => root.replaceAll('\\', '/').replace(/\/+$/, '') || '/',
  );
  return safeErrorMessage(err).replace(
    /[a-zA-Z][a-zA-Z0-9+.-]{0,31}:\/\/[^\s"'`<>]+|"(?:[a-zA-Z]:[\\/]|\\\\|\/)[^"\r\n]*"|'(?:[a-zA-Z]:[\\/]|\\\\|\/)[^'\r\n]*'|`(?:[a-zA-Z]:[\\/]|\\\\|\/)[^`\r\n]*`|(?<![\w./\\:-])(?:[a-zA-Z]:[\\/]|\\\\|\/)[^\s"'`<>:,;!?()[\]{}]*/g,
    (token: string) => {
      if (/^[a-zA-Z][a-zA-Z0-9+.-]{0,31}:\/\//.test(token)) return token;
      const quote = /^["'`]/.test(token) ? token[0] : '';
      const path = (quote ? token.slice(1, -1) : token).replaceAll('\\', '/');
      if (
        normalizedRoots &&
        !normalizedRoots.some(
          (root) => path === root || path.startsWith(root === '/' ? root : root + '/'),
        )
      )
        return token;
      if (projectDir && path.startsWith(projectDir + '/')) {
        const rel = path.slice(projectDir.length + 1);
        // Reject traversal, doubled separators and quoted tokens containing a second path.
        if (
          rel.split('/').every((part) => /^[\w.@+-]+$/.test(part) && part !== '..' && part !== '.')
        )
          return `${quote}${rel}${quote}`;
      }
      return `${quote}[path]${quote}`;
    },
  );
}

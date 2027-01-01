import { AGY_MODEL_LABEL_RE } from '../cli-executor/antigravity-model-label.js';

export const CAPTURE_TAIL_LIMIT = 32_768;
export const CAPTURE_IDENTITY_LINE_LIMIT = 128;
export const CAPTURE_LINE_LENGTH_LIMIT = 4_096;
export const CAPTURE_CHUNK_BYTES = 16_384;

export interface CaptureLogLimits {
  tailLimit?: number;
  maxIdentityLines?: number;
  maxLineLength?: number;
  chunkBytes?: number;
}

/** A bounded single pass: diagnostics keep their original tail, identity keeps whole lines.
 * An unexaminable line or excess distinct line makes identity incomplete; never report an
 * exact model from partial evidence. Incomplete evidence must be warned about by the caller.
 * Even a newline-free log cannot grow the pending line beyond maxLineLength. */
export async function collectCapturedLog(
  chunks: AsyncIterable<string>,
  limits: CaptureLogLimits = {},
): Promise<{ capturedLog: string; capturedModelLog: string | null }> {
  const tailLimit = limits.tailLimit ?? CAPTURE_TAIL_LIMIT;
  const maxIdentityLines = limits.maxIdentityLines ?? CAPTURE_IDENTITY_LINE_LIMIT;
  const maxLineLength = limits.maxLineLength ?? CAPTURE_LINE_LENGTH_LIMIT;
  for (const limit of [tailLimit, maxIdentityLines, maxLineLength]) {
    if (!Number.isSafeInteger(limit) || limit < 1)
      throw new RangeError('Invalid capture log limit');
  }
  let tail = '';
  let line = '';
  let incomplete = false;
  const identityLines = new Set<string>();
  const finishLine = () => {
    if (!incomplete && AGY_MODEL_LABEL_RE.test(line) && !identityLines.has(line)) {
      if (identityLines.size === maxIdentityLines) incomplete = true;
      else identityLines.add(line);
    }
    line = '';
  };
  for await (const chunk of chunks) {
    tail = (tail + chunk).slice(-tailLimit);
    if (incomplete) continue;
    let offset = 0;
    while (offset < chunk.length) {
      const newline = chunk.indexOf('\n', offset);
      const end = newline === -1 ? chunk.length : newline;
      if (line.length + end - offset > maxLineLength) {
        incomplete = true;
        line = '';
        break;
      }
      line += chunk.slice(offset, end);
      if (newline === -1) break;
      finishLine();
      if (incomplete) break;
      offset = newline + 1;
    }
  }
  if (!incomplete) finishLine();
  return { capturedLog: tail, capturedModelLog: incomplete ? null : [...identityLines].join('\n') };
}

import { constants } from 'node:fs';
import { open, type FileHandle } from 'node:fs/promises';
import { StringDecoder } from 'node:string_decoder';
import { AGY_MODEL_LABEL_RE } from '../cli-executor/antigravity-model-label.js';

export const CAPTURE_TAIL_LIMIT = 32_768;
export const CAPTURE_IDENTITY_LINE_LIMIT = 128;
export const CAPTURE_LINE_LENGTH_LIMIT = 4_096;
export const CAPTURE_CHUNK_BYTES = 16_384;

// 256 MiB allows long, verbose agy runs with margin while bounding post-run scanning.
export const CAPTURE_TOTAL_BYTE_LIMIT = 256 * 1024 * 1024;

export interface CaptureLogLimits {
  maxBytes?: number;
  tailLimit?: number;
  maxIdentityLines?: number;
  maxLineLength?: number;
  chunkBytes?: number;
}

/** A bounded single pass: diagnostics keep their original tail, identity keeps one matched statement per distinct label.
 * Excess distinct labels make identity incomplete; never report an
 * exact model from partial evidence. Incomplete evidence must be warned about by the caller.
 * Each line is examined only through maxLineLength; a cut label does not match.
 * Even a newline-free log cannot grow the pending line beyond maxLineLength. */
export async function collectCapturedLog(
  chunks: AsyncIterable<string>,
  limits: CaptureLogLimits = {},
): Promise<{ capturedLog: string; capturedModelLog: string | null }> {
  const { tailLimit, maxIdentityLines, maxLineLength } = validateCaptureLogLimits(limits);
  let tail = '';
  let line = '';
  let incomplete = false;
  const identityLines = new Map<string, string>();
  const finishLine = () => {
    // Most lines carry no label: test once before building the global matcher.
    if (!AGY_MODEL_LABEL_RE.test(line)) {
      line = '';
      return;
    }
    for (const match of line.matchAll(new RegExp(AGY_MODEL_LABEL_RE.source, 'gi'))) {
      const label = match[1];
      if (!incomplete && label !== undefined && !identityLines.has(label)) {
        if (identityLines.size === maxIdentityLines) incomplete = true;
        else identityLines.set(label, match[0]);
      }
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
      line += chunk.slice(offset, Math.min(end, offset + maxLineLength - line.length));
      if (newline === -1) break;
      finishLine();
      if (incomplete) break;
      offset = newline + 1;
    }
  }
  if (!incomplete) finishLine();
  return {
    capturedLog: tail,
    capturedModelLog: incomplete ? null : [...identityLines.values()].join('\n'),
  };
}

/** Validate every injected limit before acquiring any descriptor. */
export function validateCaptureLogLimits(limits: CaptureLogLimits = {}) {
  const resolved = {
    tailLimit: limits.tailLimit ?? CAPTURE_TAIL_LIMIT,
    maxIdentityLines: limits.maxIdentityLines ?? CAPTURE_IDENTITY_LINE_LIMIT,
    maxLineLength: limits.maxLineLength ?? CAPTURE_LINE_LENGTH_LIMIT,
    chunkBytes: limits.chunkBytes ?? CAPTURE_CHUNK_BYTES,
    maxBytes: limits.maxBytes ?? CAPTURE_TOTAL_BYTE_LIMIT,
  };
  for (const limit of Object.values(resolved)) {
    if (!Number.isSafeInteger(limit) || limit < 1)
      throw new RangeError('Invalid capture log limit');
  }
  return resolved;
}

/** Positional reads stop at a fixed end, even if a writer keeps appending. */
async function* readRange(file: FileHandle, start: number, end: number, chunkBytes: number) {
  const decoder = new StringDecoder('utf8');
  const buffer = Buffer.alloc(Math.min(chunkBytes, end - start));
  for (let position = start; position < end;) {
    const { bytesRead } = await file.read(
      buffer,
      0,
      Math.min(buffer.length, end - position),
      position,
    );
    if (!bytesRead) throw new Error('Captured log changed during read');
    position += bytesRead;
    yield decoder.write(buffer.subarray(0, bytesRead));
  }
  yield decoder.end();
}

/** The capture is sandbox-writable: trust only a held regular-file descriptor.
 * Scan at most maxBytes; an oversized file has no complete identity evidence.
 * Its diagnostics are read separately from the end, preserving fatal messages. */
export async function readCapturedLog(path: string, limits: CaptureLogLimits = {}) {
  const resolved = validateCaptureLogLimits(limits);
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await file.stat();
    if (!stat.isFile()) throw new Error('Captured log is not a regular file');
    if (stat.size <= resolved.maxBytes) {
      const captured = await collectCapturedLog(
        readRange(file, 0, stat.size, resolved.chunkBytes),
        resolved,
      );
      if ((await file.stat()).size <= resolved.maxBytes) return captured;
    }
    const end = (await file.stat()).size;
    // Four UTF-8 bytes per retained character cover astral code points too.
    const start = Math.max(0, end - Math.min(end, resolved.tailLimit * 4));
    const tail = await collectCapturedLog(
      readRange(file, start, end, resolved.chunkBytes),
      resolved,
    );
    return { capturedLog: tail.capturedLog, capturedModelLog: null };
  } finally {
    await file.close();
  }
}

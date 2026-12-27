import { randomUUID } from 'node:crypto';
import { stripAnsi } from '@haive/shared';
import {
  CREDENTIAL_WITHHELD,
  createCredentialRecordScanner,
  redactCredentialText,
} from '@haive/shared/credential-scan';

export function redactRunnerText(output: string): string {
  if (!output.includes('\0')) {
    const raw = redactCredentialText(output);
    if (!output.includes('\x1b')) return raw;
    // Colour can interrupt a name, but removing an escape can also hide a
    // raw match. Keep both verdicts and preserve the stream's line indices.
    const plain = stripAnsi(output);
    const safe = redactCredentialText(plain);
    if (safe === plain) return raw;
    const lines = plain.split('\n');
    const original = raw.split('\n');
    if (lines.length !== original.length) {
      // A stripped hit cannot be mapped to one line. Keep the original
      // endings so a complete stdout line cannot swallow the start of stderr.
      // The raw scan may already have dropped a final lone carriage return.
      return output
        .split('\n')
        .map((line, i, records) => {
          if (!line && i === records.length - 1) return '';
          return line.endsWith('\r') ? CREDENTIAL_WITHHELD + '\r' : CREDENTIAL_WITHHELD;
        })
        .join('\n');
    }
    return safe
      .split('\n')
      .map((line, i) => (line === lines[i] ? original[i] : line))
      .join('\n');
  }
  // A visible marker can split a credential. Scan the joined text as a whole
  // so a split private-key header also withholds the following lines.
  // Remove the NULs before stripping ANSI, so a NUL cannot split an escape.
  const joined = stripAnsi(output.replaceAll('\0', ''));
  const lines = joined.split('\n');
  const safe = redactCredentialText(joined).split('\n');
  const raw = output.split('\n');
  const marked = redactCredentialText(stripAnsi(output).replaceAll('\0', '[NUL]')).split('\n');
  // A NUL can stand for a space inside a key label or command. Scan this
  // reading across lines too, so masking a single field covers its body.
  const spaced = stripAnsi(output.replaceAll('\0', ' '));
  const spacedLines = spaced.split('\n');
  const spacedSafe = redactCredentialText(spaced).split('\n');
  return marked
    .map((line, i) => {
      if (lines[i] !== safe[i]) return safe[i];
      if (spacedLines[i] !== spacedSafe[i]) return spacedSafe[i];
      // An env -0 dump can also contain several records on one line.
      if (raw[i]?.includes('\0')) {
        const reading = stripAnsi(raw[i].replaceAll('\0', '\n'));
        if (redactCredentialText(reading) !== reading) return CREDENTIAL_WITHHELD;
      }
      return line;
    })
    .join('\n');
}

// Keep the expected END even when redacting a JSON string removes its BEGIN
// before the batch scan. A key can span array elements, lines or the pipe join.
function pendingKeyEnd(text: string, end?: string): string | undefined {
  if (!text.includes('-----')) return end;
  for (const [marker, action] of text.matchAll(
    /-----(BEGIN|END) (?:[A-Z0-9]+ )*PRIVATE KEY-----/g,
  )) {
    if (action === 'BEGIN') end ??= marker.replace('BEGIN ', 'END ');
    else if (marker === end) end = undefined;
  }
  return end;
}

// Test the name independently of the value. The probe also covers Authorization
// headers and the scanner's length threshold for names ending in Source.
function credentialField(key: string): boolean {
  // A key can carry its own separator or flag dashes ("password:", "--token").
  const name = key.replace(/^\s*-{1,2}/, '').replace(/[\s:=]+$/, '');
  if (!name) return false;
  const field = name + ': "Bearer ' + '0'.repeat(24) + '"';
  return redactCredentialText(field) !== field;
}

// An argument list can hold a name and its value as two elements:
// ["password=", value] or ["--password", value].
function namesNextElement(item: unknown): boolean {
  if (typeof item !== 'string') return false;
  const stripped = stripAnsi(item);
  const assigned = /(?:^|[\s,;&?])-{0,2}([A-Za-z_][\w.-]*)\s*[:=]\s*$/.exec(stripped);
  const flag = /^\s*-{1,2}([A-Za-z_][\w-]*)\s*$/.exec(stripped);
  const name = assigned?.[1] ?? flag?.[1];
  return !!name && credentialField(name);
}

// Visit the original report before the replacer can skip a masked subtree
// or replace an array argument. Array indices aren't part of the output.
function visitStrings(value: unknown, visit: (text: string, key?: boolean) => void): void {
  if (typeof value === 'string') visit(value);
  else if (Array.isArray(value)) {
    for (const item of value) visitStrings(item, visit);
  } else if (value && typeof value === 'object') {
    for (const [key, child] of Object.entries(value)) {
      visit(key, true);
      visitStrings(child, visit);
    }
  }
}

function redactPipe(text: string, protect: (clean: string, source?: string) => string) {
  // Decoding a report can change which braces are quoted or hide a command
  // fragment. Preserve the raw scan's cross-line hits, but let the replacer
  // mask self-contained hits without losing the rest of the report.
  const rawLines = redactRunnerText(text).split('\n');
  const isMarker = (line: string | undefined) =>
    line === CREDENTIAL_WITHHELD || line === CREDENTIAL_WITHHELD + '\r';
  // In a NUL pipe the raw scan strips ANSI before splitting, which can join
  // lines, and its three readings strip different text (ESC NUL keeps a newline
  // that ESC LF drops). Stripping never adds a line, so equal counts in every
  // reading mean aligned. When not aligned, any raw hit counts for every line.
  const count = (value: string) => value.split('\n').length;
  const lineCount = count(text);
  const aligned =
    rawLines.length === lineCount &&
    (!text.includes('\0') ||
      (count(stripAnsi(text.replaceAll('\0', ''))) === lineCount &&
        count(stripAnsi(text.replaceAll('\0', ' '))) === lineCount &&
        count(stripAnsi(text)) === lineCount));
  const anyRaw = rawLines.some(isMarker);
  const rawWithheld = (record: number) => (aligned ? isMarker(rawLines[record]) : anyRaw);
  // A raw hit is carried when the line is clean alone, or when the line before
  // was withheld too: the raw scan may then have had a map, key or command open
  // on entry, and the line can also hold a hit of its own. Overreaching here
  // withholds a report line whole, even after a self-contained hit. A pending
  // assignment leaves its own line clean; the record scanners cover that
  // (`hasPendingAssignment` for an object line, the joined scan for the rest).
  const carriedFrom = (line: string, record: number) =>
    rawWithheld(record) &&
    ((record > 0 && rawWithheld(record - 1)) || !isMarker(redactRunnerText(line)));
  const joinedScan = createCredentialRecordScanner();
  // Also read values alone, with NULs separating environment entries.
  const valueScan = createCredentialRecordScanner();
  let end: string | undefined;

  function scanPart(source: string, record: number, key = false): boolean {
    let withheld = !!end;
    const pieces = source.split('\n');
    if (source.endsWith('\n')) pieces.pop();
    const lines = pieces.map((piece) => {
      const raw = piece.replace(/\r$/, '');
      const line = stripAnsi(raw.replaceAll('\0', ''));
      end = pendingKeyEnd(line, end);
      return line;
    });
    const joined = joinedScan.scan(lines, record);
    if (!key) {
      const values = source.includes('\0')
        ? pieces.map((piece) => stripAnsi(piece.replace(/\r$/, '').replaceAll('\0', ' ')))
        : lines;
      const value = valueScan.scan(values, record);
      if (value.block || value.composer) withheld = true;
    }
    return withheld || !!end || joined.block || joined.composer;
  }

  function redactLine(line: string, record: number): string {
    const cr = line.endsWith('\r') ? '\r' : '';
    const carried = carriedFrom(line, record);
    let report: unknown;
    if (/^[ \t]*[\[{]/.test(line)) {
      try {
        report = JSON.parse(line);
      } catch {
        // A fragment of a pretty-printed map is still a plain output line.
      }
    }
    if (!report) {
      const withheld =
        scanPart(line, record) ||
        (line.includes('\x1b') && isMarker(redactRunnerText(stripAnsi(line))));
      return carried || (withheld && line) ? protect(CREDENTIAL_WITHHELD, line) + cr : line;
    }
    try {
      const raw: string[] = [];
      // An entire object can be the pending value. Its outer braces are
      // absent from the decoded strings, which still need scanning below.
      let withheld =
        carried ||
        (!Array.isArray(report) &&
          (joinedScan.hasPendingAssignment() || valueScan.hasPendingAssignment()));
      visitStrings(report, (part, key) => {
        raw.push(stripAnsi(part));
        if (scanPart(part, record, key)) withheld = true;
      });
      if (!raw.length && scanPart('', record)) withheld = true;
      const joined = raw.join('\n');
      // Keep the batch comparison too. It can see a command assembled from
      // several pieces, including arguments before a continuation.
      if (
        withheld ||
        redactRunnerText(joined) !== raw.map((part) => redactRunnerText(part)).join('\n')
      ) {
        return protect(CREDENTIAL_WITHHELD, joined) + cr;
      }
      const clean = JSON.stringify(report, (key, value: unknown) => {
        // A key can itself contain a credential. A replacer can only omit it.
        const name = stripAnsi(key);
        if (redactRunnerText(name) !== name) return undefined;
        if (key && credentialField(name)) return '***';
        if (Array.isArray(value)) {
          return value.map((item: unknown, i) =>
            i > 0 && namesNextElement(value[i - 1]) ? '***' : item,
          );
        }
        return typeof value === 'string' ? redactRunnerText(stripAnsi(value)) : value;
      });
      return protect(clean, joined) + cr;
    } catch {
      // A deeply nested value can exceed the serializer's call stack.
      return CREDENTIAL_WITHHELD + cr;
    }
  }
  const prepared = text.split('\n').map(redactLine).join('\n');
  return { output: redactRunnerText(prepared), end };
}

// An END still visible after stderr's own scan has no corresponding BEGIN
// there. Only carry an open stdout key into that pipe for a matching label.
function redactKeyContinuation(end: string | undefined, err: string): string {
  if (!end || !err.includes(end)) return err;
  const begin = end.replace('END ', 'BEGIN ');
  return redactRunnerText(begin + '\n' + err).slice(CREDENTIAL_WITHHELD.length + 1);
}

// Scan each pipe independently first, then cover credentials recognizable only
// where two unfinished words meet. If stdout already hid the start of a value,
// its marker would mask the flag from that second scan. Withhold the adjoining
// fragment through the line end. Every joined-pipe reader goes through here.
export function redactRunnerPipes(stdout = '', stderr = ''): string {
  // Escaped newlines and tabs can turn unrelated words into a credential URL.
  // Keep decoded reports out of both the batch and join scans. Leave a map for
  // a preceding COMPOSER_AUTH assignment and any END labels for an open key.
  const reports: string[] = [];
  let nonce: string | undefined;
  function protect(clean: string, source = clean): string {
    const ends = source.match(/-----END (?:[A-Z0-9]+ )*PRIVATE KEY-----/g) ?? [];
    // Leave a withheld tail visible to joinPipes so it also drops the
    // adjoining stderr fragment when stdout has no final newline.
    if (clean === CREDENTIAL_WITHHELD && !ends.length) return clean;
    nonce ??= randomUUID();
    return `{"${nonce}${ends.join(' ')}":${reports.push(clean) - 1}}`;
  }
  const { output: out, end } = redactPipe(stdout, protect);
  const err = redactKeyContinuation(end, redactPipe(stderr, protect).output);
  const joined = joinPipes(out, err);
  if (!reports.length) return joined;
  const marker = new RegExp(`{"${nonce}[^"]*":(\\d+)}`, 'g');
  return joined.replace(marker, (_, index: string) => reports[Number(index)]!);
}

function joinPipes(out: string, err: string): string {
  if (!out || !err || out.endsWith('\n') || err.startsWith('\n')) return out + err;
  if (out.endsWith(CREDENTIAL_WITHHELD)) return out + err.replace(/^[^\r\n]*/, '');
  const joined = out + err;
  const clean = redactRunnerText(joined);
  if (clean !== joined) return clean;
  // A flag and its value can arrive without a separating blank on either
  // pipe. Only use this reading if it withholds the joined line.
  const spaced = out + ' ' + err;
  const checked = redactRunnerText(spaced);
  return checked === spaced ? joined : checked;
}

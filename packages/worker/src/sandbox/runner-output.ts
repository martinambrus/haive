import { stripAnsi } from '@haive/shared';
import { CREDENTIAL_WITHHELD, redactCredentialText } from '@haive/shared/credential-scan';

export function redactRunnerText(output: string): string {
  if (!output.includes('\0')) return redactCredentialText(output);
  // A visible marker can split a credential. Scan the joined text as a whole
  // so a split private-key header also withholds the following lines.
  // Remove the NULs before stripping ANSI, so a NUL cannot split an escape.
  const joined = stripAnsi(output.replaceAll('\0', ''));
  const lines = joined.split('\n');
  const safe = redactCredentialText(joined).split('\n');
  const raw = output.split('\n');
  const marked = redactCredentialText(stripAnsi(output).replaceAll('\0', '[NUL]')).split('\n');
  // Removing the NULs glues an `env -0` dump's records together. Read each such
  // line again with a NUL as a space and as a line break; any hit withholds it.
  const split = (line: string) =>
    line.includes('\0') &&
    [' ', '\n'].some((sep) => {
      const reading = stripAnsi(line.replaceAll('\0', sep));
      return redactCredentialText(reading) !== reading;
    });
  return marked
    .map((line, i) =>
      lines[i] !== safe[i] ? safe[i] : split(raw[i] ?? '') ? CREDENTIAL_WITHHELD : line,
    )
    .join('\n');
}

// Keep the expected END even when redacting a JSON string removes its BEGIN
// before the batch scan. A key can span array elements, lines or the pipe join.
function pendingKeyEnd(text: string, end?: string): string | undefined {
  if (!text.includes('-----') && !text.includes('\0')) return end;
  const raw = stripAnsi(text.replaceAll('\0', ''));
  for (const [marker, action] of raw.matchAll(
    /-----(BEGIN|END) (?:[A-Z0-9]+ )*PRIVATE KEY-----/g,
  )) {
    if (action === 'BEGIN') end ??= marker.replace('BEGIN ', 'END ');
    else if (marker === end) end = undefined;
  }
  return end;
}

// Probe and login reports occupy one line. Decode escapes before scanning their
// string values, then scan the whole pipe for multiline credentials.
function redactPipe(text: string) {
  let end: string | undefined;
  function redactLine(line: string): string {
    if (end) {
      end = pendingKeyEnd(line, end);
      return CREDENTIAL_WITHHELD + (line.endsWith('\r') ? '\r' : '');
    }
    if (!/^[ \t]*[\[{]/.test(line)) return line;
    let report: unknown;
    try {
      report = JSON.parse(line);
    } catch {
      return line;
    }
    try {
      const clean = JSON.stringify(report, (key, value: unknown) => {
        if (typeof value !== 'string') return value;
        const inside = !!end;
        end = pendingKeyEnd(value, end);
        if (inside) return CREDENTIAL_WITHHELD;
        const safe = redactRunnerText(value);
        // A raw password in describe -j is sensitive only with its field name.
        // Use a scanner-recognized placeholder so the batch pass keeps the record.
        const field = JSON.stringify({ [key]: safe });
        return redactCredentialText(field) === field ? safe : '***';
      });
      return line.endsWith('\r') ? clean + '\r' : clean;
    } catch {
      // A deeply nested value can exceed the serializer's call stack.
      return CREDENTIAL_WITHHELD;
    }
  }
  const prepared = text.replace(/[^\n]+/g, redactLine);
  return { output: redactRunnerText(prepared), end: end ?? pendingKeyEnd(prepared) };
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
  const { output: out, end } = redactPipe(stdout);
  const err = redactKeyContinuation(end, redactPipe(stderr).output);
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

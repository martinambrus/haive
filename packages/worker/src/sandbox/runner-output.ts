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

// Probe and login reports occupy one line. Decode escapes before scanning their
// string values, then scan the whole pipe so a surrounding key or Composer block
// still covers even a line which happens to be valid JSON.
function redactReport(line: string): string {
  let report: unknown;
  try {
    report = JSON.parse(line);
  } catch {
    return line;
  }
  try {
    const clean = JSON.stringify(report, (key, value: unknown) => {
      if (typeof value !== 'string') return value;
      const text = redactRunnerText(value);
      // A raw password in describe -j is sensitive only with its field name.
      // Use a scanner-recognized placeholder so the batch pass keeps the record.
      const field = JSON.stringify({ [key]: text });
      return redactCredentialText(field) === field ? text : '***';
    });
    return line.endsWith('\r') ? clean + '\r' : clean;
  } catch {
    // A deeply nested value can exceed the serializer's call stack.
    return CREDENTIAL_WITHHELD;
  }
}

function redactPipe(text: string): string {
  return redactRunnerText(text.replace(/^[ \t]*[\[{][^\n]*/gm, redactReport));
}

// Scan each pipe independently first, then cover credentials recognizable only
// where two unfinished words meet. If stdout already hid the start of a value,
// its marker would mask the flag from that second scan. Withhold the adjoining
// fragment through the line end. Every joined-pipe reader goes through here.
export function redactRunnerPipes(stdout = '', stderr = ''): string {
  const out = redactPipe(stdout);
  const err = redactPipe(stderr);
  if (!out || !err || out.endsWith('\n') || err.startsWith('\n')) return out + err;
  if (out.endsWith(CREDENTIAL_WITHHELD)) return out + err.replace(/^[^\r\n]*/, '');
  return redactRunnerText(out + err);
}

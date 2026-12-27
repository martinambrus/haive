import { randomUUID } from 'node:crypto';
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
  const assigned = /(?:^|[\s,;&?])-{0,2}([A-Za-z_][\w.-]*)\s*[:=]\s*$/.exec(item);
  const flag = /^\s*-{1,2}([A-Za-z_][\w-]*)\s*$/.exec(item);
  const name = assigned?.[1] ?? flag?.[1];
  return !!name && credentialField(name);
}

// Probe and login reports occupy one line. Decode escapes before scanning their
// string values, then scan the whole pipe for multiline credentials.
function redactPipe(text: string, protect: (clean: string, source?: string) => string) {
  let end: string | undefined;
  // The replacer skips children of a masked field. Track their decoded key
  // markers too, since an escape (including a NUL) can split the opener.
  function trackHidden(value: unknown): void {
    if (typeof value === 'string') end = pendingKeyEnd(value, end);
    else if (value && typeof value === 'object') {
      for (const [key, child] of Object.entries(value)) {
        end = pendingKeyEnd(key, end);
        trackHidden(child);
      }
    }
  }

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
    // Every key and string in visit order, decoded, for the cross-string check.
    const raw: string[] = [];
    try {
      const clean = JSON.stringify(report, (key, value: unknown) => {
        if (key) raw.push(key);
        if (typeof value === 'string') raw.push(value);
        // A key can itself contain a credential. A replacer can only omit it.
        const omit = redactRunnerText(key) !== key;
        if (omit) end = pendingKeyEnd(key, end);
        if (omit || (key && credentialField(key))) {
          trackHidden(value);
          return omit ? undefined : '***';
        }
        if (Array.isArray(value)) {
          return value.map((item: unknown, i) => {
            if (i === 0 || !namesNextElement(value[i - 1])) return item;
            trackHidden(item);
            return '***';
          });
        }
        if (typeof value !== 'string') return value;
        const inside = !!end;
        end = pendingKeyEnd(value, end);
        if (inside) return CREDENTIAL_WITHHELD;
        return redactRunnerText(value);
      });
      // A credential can span strings (a COMPOSER_AUTH map or a key block across
      // console lines), where each string's own scan sees only a piece. If the
      // strings scanned as consecutive lines redact differently, withhold the line.
      const joined = raw.join('\n');
      if (redactRunnerText(joined) !== raw.map((part) => redactRunnerText(part)).join('\n')) {
        // Keep any END label visible for a key opened earlier in the other pipe.
        return protect(CREDENTIAL_WITHHELD, joined) + (line.endsWith('\r') ? '\r' : '');
      }
      return protect(clean) + (line.endsWith('\r') ? '\r' : '');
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
  // Escaped newlines and tabs can turn unrelated words into a credential URL.
  // Keep decoded reports out of both the batch and join scans. Leave a map for
  // a preceding COMPOSER_AUTH assignment and any END labels for an open key.
  const reports: string[] = [];
  let nonce: string | undefined;
  function protect(clean: string, source = clean): string {
    nonce ??= randomUUID();
    const ends = source.match(/-----END (?:[A-Z0-9]+ )*PRIVATE KEY-----/g) ?? [];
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

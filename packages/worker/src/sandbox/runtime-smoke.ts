import { redactRunnerPipes } from './runner-output.js';

export interface SmokeReport {
  ran: boolean;
  /** A 4xx without a runtime-error signature needs human review. */
  passed: boolean | null;
  httpStatus: number | null;
  errorExcerpt: string;
}

export interface RunnerExecResult {
  exitCode: number;
  output: string;
  smoke?: SmokeReport;
}

// A legacy app can render a database failure at HTTP 200. Keep the signatures
// conservative so an ordinary page does not trigger a failure.
const FATAL_PATTERNS =
  /Fatal error:|Parse error:|Uncaught\b|Call to undefined function|SQLSTATE|Connection (?:refused|was refused)|No such file or directory/i;

// curl appends its final status after the body, even when the response had no
// trailing newline. DDEV passes this format through a second shell.
export const SMOKE_STATUS_MARKER = 'HAIVE_HTTP_CODE=';
const STATUS = new RegExp(`${SMOKE_STATUS_MARKER}(\\d{3}|0)\\s*$`);

/** Decide on the complete response while it is still inside the runner.
 * Redact both pipes before taking the excerpt, even when curl failed. */
export function parseRuntimeSmokeOutput(stdout = '', stderr = ''): SmokeReport {
  const marker = STATUS.exec(stdout);
  const body = marker ? stdout.slice(0, marker.index) : stdout;
  const text = body + stderr;
  let code = marker ? Number(marker[1]) : null;
  if (!marker) {
    // Older probes only supplied headers. Use the last response in a redirect chain.
    for (const match of text.matchAll(/HTTP\/\d(?:\.\d)?\s+(\d{3})/g)) code = Number(match[1]);
  }
  // curl writes 000 when it ran but received no response.
  const ran =
    code !== null ||
    !/command not found|executable file not found|not installed|:\s*not found/i.test(text);
  const httpStatus = code === 0 ? null : code;
  const passed =
    httpStatus === null || httpStatus >= 500 || FATAL_PATTERNS.test(text)
      ? false
      : httpStatus >= 400
        ? null
        : true;
  const errorExcerpt = redactRunnerPipes(body, stderr).trim().slice(-1500);
  return { ran, passed, httpStatus, errorExcerpt };
}

export function smokeResult(exitCode: number, stdout?: string, stderr?: string): RunnerExecResult {
  const smoke = parseRuntimeSmokeOutput(stdout, stderr);
  return { exitCode, output: smoke.errorExcerpt, smoke };
}

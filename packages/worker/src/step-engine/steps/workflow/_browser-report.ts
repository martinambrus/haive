export interface BrowserReport {
  comparison?: number;
  finalUrl?: string;
  directGet?: boolean;
  pageTitle: string | null;
  /** Rendered text of the page, truncated. Absent on reports from a runner built before the
   *  probe returned it — the DDEV image BAKES the script while the app-runner docker-cp's it at
   *  startup, so the two runtimes pick this up at different times. Its absence disables the
   *  stack-trace trigger and nothing else. */
  bodyText?: string;
  /** Character limit used by the default probe, absent on older runners. */
  bodyTextLimit?: number;
  /** Only newer desktop probes distinguish goto from page errors. */
  navigation?: 'settled' | 'timeout' | 'failed';
  /** Null covers same-document navigation and, on older probes, a timeout
   *  after a response. Legacy reports may omit the field entirely. */
  httpStatus?: number | null;
  consoleErrors: string[];
  consoleWarnings: string[];
  networkErrors: string[];
  passed: boolean;
}

/** Pull the single-line JSON report the browser check prints, ignoring any
 *  surrounding noise (ddev/docker exec banners, stderr). */
export function extractReport(output: string): BrowserReport | null {
  const lines = output
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);
  for (let i = lines.length - 1; i >= 0; i--) {
    const l = lines[i];
    if (!l) continue;
    if (l.startsWith('{') && l.includes('"passed"')) {
      try {
        return JSON.parse(l) as BrowserReport;
      } catch {
        /* keep looking */
      }
    }
  }
  return null;
}

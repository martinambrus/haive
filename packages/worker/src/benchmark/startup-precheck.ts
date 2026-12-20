import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

// Runs this Node executable (`process.execPath`) on the precheck entry, never git or a shell.
const execFileAsync = promisify(execFile);

/** A refusal-only, read-only process: it cannot give the controller an admission or a plan.
 * Keeping its module cache separate preserves the controller's measure-before-load epoch.
 * The controller repeats all reads, derivations and enforcing gates after its own scan. */
export async function precheckStartup(argv: readonly string[]): Promise<number> {
  try {
    const source = import.meta.url.endsWith('.ts');
    const entry = fileURLToPath(
      new URL(
        source ? './approval-precheck-entry.ts' : './approval-precheck-entry.js',
        import.meta.url,
      ),
    );
    const { stdout } = await execFileAsync(
      process.execPath,
      // The loader resolves from this installation, not from the caller's working directory.
      [...(source ? ['--import', import.meta.resolve('tsx')] : []), entry, ...argv],
      {
        env: {
          PATH: process.env.PATH ?? '',
          LANG: process.env.LANG ?? 'C',
          ...(process.env.INIT_CWD ? { INIT_CWD: process.env.INIT_CWD } : {}),
        },
        timeout: 300_000,
        maxBuffer: 64 * 1024,
      },
    );
    const result = JSON.parse(stdout) as { exitCode: number; stdout: string[]; stderr: string[] };
    if (
      ![0, 1, 2, 3].includes(result.exitCode) ||
      !Array.isArray(result.stdout) ||
      !Array.isArray(result.stderr)
    )
      throw new Error('invalid');
    for (const line of result.stdout) process.stdout.write(`${line}\n`);
    for (const line of result.stderr) process.stderr.write(`${line}\n`);
    return result.exitCode;
  } catch {
    process.stdout.write(
      `${JSON.stringify({ result: 'refused', code: 'cohort_measurement_unavailable' })}\n`,
    );
    return 3;
  }
}

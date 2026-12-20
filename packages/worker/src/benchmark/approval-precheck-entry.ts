import { precheckBenchCommand } from './bench-commands.js';
// No environment credentials, stores, runtime opener or execution port are provided.
const stdout: string[] = [];
const stderr: string[] = [];
const exitCode = await precheckBenchCommand(process.argv.slice(2), {
  stdout: (line) => stdout.push(line),
  stderr: (line) => stderr.push(line),
});
process.stdout.write(JSON.stringify({ exitCode, stdout, stderr }));

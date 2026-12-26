/** Development entry: pnpm --filter @haive/worker exec tsx scripts/mirror-codex-task-credentials.ts
 * Release: node /app/packages/worker/dist/sandbox/mirror-codex-task-credentials.js
 * Pause dispatch and drain runs first. Never prints credentials.
 */
import { mirrorCodexTaskCredentials } from '../src/sandbox/mirror-codex-task-credentials.js';
process.exitCode = (await mirrorCodexTaskCredentials()).failed ? 1 : 0;

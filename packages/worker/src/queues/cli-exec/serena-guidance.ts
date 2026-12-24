import { eq, sql } from 'drizzle-orm';
import { schema, type Database } from '@haive/database';
import type { CliCommandSpec } from '../../cli-adapters/types.js';
import { SERENA_SWAPS } from '../../step-engine/steps/_retrieval-guidance.js';

// antigravity carries its prompt inside an NDJSON frame, so the block is JSON-escaped there.
const escaped = (text: string) => JSON.stringify(text).slice(1, -1);

/** Add the haive-serena lines to a run that declares the server. The stored prompt is written
 *  before the run, so it matches what the CLI is sent. */
export async function addSerenaGuidance(
  db: Database,
  spec: CliCommandSpec,
  invocationId: string | null,
): Promise<CliCommandSpec> {
  const swap = (text: string) =>
    SERENA_SWAPS.reduce(
      (out, [plain, serena]) =>
        out.replaceAll(plain, () => serena).replaceAll(escaped(plain), () => escaped(serena)),
      text,
    );
  const args = spec.args.map(swap);
  const stdinPrompt = spec.stdinPrompt === undefined ? undefined : swap(spec.stdinPrompt);
  const turn = spec.codexAppServer;
  const turnPrompt = turn === undefined ? undefined : swap(turn.prompt);
  if (
    args.every((arg, i) => arg === spec.args[i]) &&
    stdinPrompt === spec.stdinPrompt &&
    turnPrompt === turn?.prompt
  )
    return spec;

  if (invocationId) {
    const stored = SERENA_SWAPS.reduce(
      (prompt, [plain, serena]) => sql`replace(${prompt}, ${plain}, ${serena})`,
      sql`${schema.cliInvocations.prompt}`,
    );
    await db
      .update(schema.cliInvocations)
      .set({ prompt: stored })
      .where(eq(schema.cliInvocations.id, invocationId));
  }
  return {
    ...spec,
    args,
    ...(stdinPrompt === undefined ? {} : { stdinPrompt }),
    ...(turn === undefined ? {} : { codexAppServer: { ...turn, prompt: turnPrompt! } }),
  };
}

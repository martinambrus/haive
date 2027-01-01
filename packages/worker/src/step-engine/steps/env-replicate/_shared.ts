import { createHash } from 'node:crypto';
import { and, eq, ne, notInArray } from 'drizzle-orm';
import { schema, type Database } from '@haive/database';
import { readTaskEnvTemplateId } from '../workflow/_task-reads.js';

export type EnvTemplateRow = typeof schema.envTemplates.$inferSelect;

// Go and Rust runtime defaults are PINNED, for opposite reasons.
//
// The Go install URL used to carry a bare `go1.23.0` literal: not a knob, so a project
// could not ask for a newer Go and nothing signalled that the value was ageing. Rust used
// `--default-toolchain stable`, the other failure — two images built weeks apart got
// different compilers with no commit of ours. Both are now a recorded default that a
// declared `versions.go` / `versions.rust` overrides. Same reasoning as DDEV_VERSION and
// PUPPETEER_CORE_VERSION in packages/worker/docker/ddev-runner/Dockerfile.
//
// They live here rather than in 02-generate-dockerfile because 01-declare-deps offers the
// same numbers as the form's placeholder, and 02 already imports 01 — importing back would
// be a cycle whose const initialisation order decides whether the worker boots.
//
// Bump deliberately. `curl -s https://go.dev/dl/?mode=json` lists the two supported Go lines;
// `curl -s https://static.rust-lang.org/dist/channel-rust-stable.toml` names current Rust
// stable under [pkg.rust]. VERIFIED 2026-08-23: Go's supported lines were 1.26.7 and 1.27.0,
// Rust stable was 1.98.0. The Go default takes the mature line's latest patch rather than the
// then-five-day-old 1.27.0, because every Go environment that declares no version inherits it.
export const DEFAULT_GO_VERSION = '1.26.7';
export const DEFAULT_RUST_VERSION = '1.98.0';

/** Generation and verification must agree even when the package and PDO names differ. */
export function phpDatabaseDriver(kind: string | undefined) {
  switch (kind) {
    case 'sqlite':
      return { packageSuffix: 'sqlite3', module: 'pdo_sqlite' };
    case 'postgres':
      return { packageSuffix: 'pgsql', module: 'pdo_pgsql' };
    case 'mysql':
    case 'mariadb':
      return { packageSuffix: 'mysql', module: 'pdo_mysql' };
    default:
      return null;
  }
}

export async function getTaskEnvTemplate(
  db: Database,
  taskId: string,
): Promise<EnvTemplateRow | null> {
  const task = await readTaskEnvTemplateId(db, taskId);
  if (!task?.envTemplateId) return null;
  const row = await db.query.envTemplates.findFirst({
    where: eq(schema.envTemplates.id, task.envTemplateId),
  });
  return row ?? null;
}

export async function linkTaskToEnvTemplate(
  db: Pick<Database, 'update'>,
  taskId: string,
  envTemplateId: string,
): Promise<void> {
  await db
    .update(schema.tasks)
    .set({ envTemplateId, updatedAt: new Date() })
    .where(eq(schema.tasks.id, taskId));
}

/** The template of this user carrying `dockerfileHash`, or null. At most one can
 *  exist: `env_templates_user_hash_idx` is UNIQUE on (user_id, dockerfile_hash).
 *  That constraint is why the stored hash covers the declared deps as well as the
 *  Dockerfile text — see `envTemplateHash` in 02-generate-dockerfile. */
export async function findEnvTemplateByHash(
  db: Database,
  userId: string,
  dockerfileHash: string,
): Promise<EnvTemplateRow | null> {
  const row = await db.query.envTemplates.findFirst({
    where: and(
      eq(schema.envTemplates.userId, userId),
      eq(schema.envTemplates.dockerfileHash, dockerfileHash),
    ),
  });
  return row ?? null;
}

export function deriveEnvTemplateName(taskId: string): string {
  return `task-${taskId.slice(0, 8)}`;
}

export function hashDockerfile(content: string): string {
  return createHash('sha256').update(content, 'utf8').digest('hex');
}

/** Task statuses whose `env_template_id` link is disposable — i.e. the only ones a
 *  sibling task's teardown may delete an env template out from under.
 *
 *  Only `cancelled` qualifies. Retry resumes a failed task at its failed step.
 *  Completed tasks also keep their environment when a sibling edits or cancels.
 *  The FK is `ON DELETE SET NULL`, so deleting a shared row silently clears that
 *  link. 09-gate-2-verify-approval derives `browserTesting` from the row, so a
 *  failed task can come back with its live-browser panel
 *  silently gone while its runner is up and serving. Observed 2026-08-16: cancelling one
 *  task reaped the template a second, `failed` task shared, and that task's next gate
 *  round (after a reset-resume) rendered without the VNC browser. */
export const DISPOSABLE_TASK_STATUSES = ['cancelled'] as const;

/** Whether a sibling task must preserve this task's template. */
export function pinsEnvTemplate(status: string): boolean {
  return !(DISPOSABLE_TASK_STATUSES as readonly string[]).includes(status);
}

/** Boot only reaps non-ready rows. Completed tasks cannot retry, so those rows
 *  can be collected even though sibling edits and teardown preserve the link. */
export function pinsEnvTemplateAtBoot(status: string): boolean {
  return status !== 'completed' && pinsEnvTemplate(status);
}

/** Ids of OTHER still-live tasks whose `env_template_id` points at `templateId`.
 *
 *  A row with sharers defines THEIR environment too, so it may be neither deleted
 *  (02's dedupe) nor rewritten in place (01's re-declaration) on one task's behalf.
 *
 *  The dedupe path in apply() is not free to delete the row it superseded: that row can
 *  be shared. 02 relinks a task onto ANOTHER task's template whenever the hashes and
 *  declared deps both match, so one row can define many tasks' environments (which is
 *  also why 01-declare-deps forks rather than rewriting a shared row in place — its
 *  `existing` is just `getTaskEnvTemplate`). `tasks.env_template_id`
 *  is `ON DELETE SET NULL`, so deleting a row a live task still points at silently nulls
 *  that task's link — no error, no event on the victim. The victim only finds out much
 *  later and indirectly: 09-gate-2-verify-approval computes `browserTesting` off the
 *  template row, so a nulled link makes it false and the gate quietly stops offering its
 *  live browser on a task whose runner is up and serving.
 *
 *  As in cancel cleanup, a failed or completed task still counts. */
export async function liveTasksSharingEnvTemplate(
  db: Database,
  templateId: string,
  exceptTaskId: string,
): Promise<string[]> {
  const rows = await db
    .select({ id: schema.tasks.id })
    .from(schema.tasks)
    .where(
      and(
        eq(schema.tasks.envTemplateId, templateId),
        ne(schema.tasks.id, exceptTaskId),
        notInArray(schema.tasks.status, [...DISPOSABLE_TASK_STATUSES]),
      ),
    );
  return rows.map((r) => r.id);
}

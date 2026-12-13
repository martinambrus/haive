-- Rollback: roll forward with a new migration; image rollback may retain these additive objects.
-- 0258 is reserved for PR #1430 and is absent on this branch; this file also applies after 0257.
CREATE TABLE IF NOT EXISTS task_claims (
  task_id uuid PRIMARY KEY NOT NULL,
  repository_id uuid NOT NULL,
  claimed_at timestamp DEFAULT now() NOT NULL,
  expected_files jsonb DEFAULT '[]'::jsonb NOT NULL,
  actual_files jsonb DEFAULT '[]'::jsonb NOT NULL,
  actual_files_read_at timestamp,
  component_ids jsonb DEFAULT '[]'::jsonb NOT NULL
);
DO $$ BEGIN
  ALTER TABLE task_claims ADD CONSTRAINT task_claims_task_id_tasks_id_fk
    FOREIGN KEY (task_id) REFERENCES tasks(id) ON DELETE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  ALTER TABLE task_claims ADD CONSTRAINT task_claims_repository_id_repositories_id_fk
    FOREIGN KEY (repository_id) REFERENCES repositories(id) ON DELETE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
CREATE INDEX IF NOT EXISTS task_claims_repository_id_idx ON task_claims (repository_id);
CREATE UNIQUE INDEX IF NOT EXISTS task_claims_repository_order_idx ON task_claims (repository_id, claimed_at);
ALTER TABLE repositories ADD COLUMN IF NOT EXISTS claim_hotspots jsonb DEFAULT '[]'::jsonb NOT NULL;

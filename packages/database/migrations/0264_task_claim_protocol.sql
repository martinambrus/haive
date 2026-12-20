-- Rollback: roll forward with a new migration; retain these additive objects on image rollback.
CREATE TABLE IF NOT EXISTS task_claim_dependencies (
  waiter_task_id uuid NOT NULL,
  planning_generation uuid NOT NULL,
  unit_kind text NOT NULL,
  unit_key text NOT NULL,
  repository_id uuid NOT NULL,
  holder_claimed_at timestamp NOT NULL,
  holder_task_id uuid NOT NULL,
  overlap_files jsonb DEFAULT '[]'::jsonb NOT NULL,
  state text DEFAULT 'unresolved' NOT NULL,
  resolved_at timestamp,
  created_at timestamp DEFAULT now() NOT NULL,
  resolved_by_park_id uuid,
  CONSTRAINT task_claim_dependencies_pk
    PRIMARY KEY (waiter_task_id, planning_generation, unit_kind, unit_key, repository_id, holder_claimed_at)
);
DO $$ BEGIN
  ALTER TABLE task_claim_dependencies ADD CONSTRAINT task_claim_dependencies_waiter_task_id_tasks_id_fk
    FOREIGN KEY (waiter_task_id) REFERENCES tasks(id) ON DELETE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
CREATE INDEX IF NOT EXISTS task_claim_dependencies_waiter_unresolved_idx
  ON task_claim_dependencies (waiter_task_id) WHERE state = 'unresolved';
CREATE INDEX IF NOT EXISTS task_claim_dependencies_holder_unresolved_idx
  ON task_claim_dependencies (repository_id, holder_claimed_at) WHERE state = 'unresolved';

CREATE TABLE IF NOT EXISTS task_claim_releases (
  repository_id uuid NOT NULL,
  claimed_at timestamp NOT NULL,
  holder_task_id uuid NOT NULL,
  outcome text NOT NULL,
  landed_commit text,
  landed_base text,
  released_at timestamp DEFAULT now() NOT NULL,
  CONSTRAINT task_claim_releases_repository_id_claimed_at_pk PRIMARY KEY (repository_id, claimed_at)
);

CREATE TABLE IF NOT EXISTS task_claim_parks (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  waiter_task_id uuid NOT NULL,
  task_step_id uuid NOT NULL,
  planning_generation uuid NOT NULL,
  wait_started_at timestamp NOT NULL,
  state text DEFAULT 'waiting' NOT NULL,
  resume_state jsonb,
  proceeded_by uuid,
  proceeded_at timestamp,
  created_at timestamp DEFAULT now() NOT NULL,
  CONSTRAINT task_claim_parks_wait_key UNIQUE (waiter_task_id, task_step_id, planning_generation, wait_started_at)
);
DO $$ BEGIN
  ALTER TABLE task_claim_parks ADD CONSTRAINT task_claim_parks_waiter_task_id_tasks_id_fk
    FOREIGN KEY (waiter_task_id) REFERENCES tasks(id) ON DELETE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  ALTER TABLE task_claim_parks ADD CONSTRAINT task_claim_parks_task_step_id_task_steps_id_fk
    FOREIGN KEY (task_step_id) REFERENCES task_steps(id) ON DELETE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  ALTER TABLE task_claim_parks ADD CONSTRAINT task_claim_parks_proceeded_by_users_id_fk
    FOREIGN KEY (proceeded_by) REFERENCES users(id) ON DELETE SET NULL;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
CREATE INDEX IF NOT EXISTS task_claim_parks_waiter_unresolved_idx
  ON task_claim_parks (waiter_task_id) WHERE state IN ('waiting', 'resuming');
CREATE UNIQUE INDEX IF NOT EXISTS task_claim_parks_step_live_idx
  ON task_claim_parks (task_step_id) WHERE state IN ('waiting', 'resuming');

ALTER TABLE task_claim_dependencies ADD COLUMN IF NOT EXISTS resolved_by_park_id uuid;
DO $$ BEGIN
  ALTER TABLE task_claim_dependencies ADD CONSTRAINT task_claim_dependencies_resolved_by_park_id_task_claim_parks_id_fk
    FOREIGN KEY (resolved_by_park_id) REFERENCES task_claim_parks(id) ON DELETE SET NULL;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

ALTER TABLE task_steps ADD COLUMN IF NOT EXISTS claim_wait_id uuid;
ALTER TABLE task_dag_plans ADD COLUMN IF NOT EXISTS execution_batch jsonb;

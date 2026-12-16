CREATE TABLE IF NOT EXISTS user_task_budget_settings (
  user_id uuid PRIMARY KEY,
  token_limit bigint,
  cost_limit_usd numeric(12,4),
  updated_at timestamp NOT NULL DEFAULT now()
);

DO $$ BEGIN
  ALTER TABLE user_task_budget_settings
    ADD CONSTRAINT user_task_budget_settings_user_id_users_id_fk
    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

ALTER TABLE tasks ADD COLUMN IF NOT EXISTS budget_token_limit bigint;
ALTER TABLE tasks ADD COLUMN IF NOT EXISTS budget_cost_limit_usd numeric(12,4);
ALTER TABLE tasks ADD COLUMN IF NOT EXISTS budget_parked_at timestamp;
COMMENT ON COLUMN tasks.budget_parked_at IS 'Reserved for P2.1b enforcement; storage only in P2.1a.';

-- Durable terminal credential obligations survive deletion of every mutable owner row.
-- No credential bytes belong in this table. No production producer is enabled in PR 1.
CREATE TABLE IF NOT EXISTS codex_terminal_auth (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  scope text NOT NULL,
  generation uuid NOT NULL DEFAULT gen_random_uuid(),
  terminal_scope text NOT NULL,
  owner_key text NOT NULL,
  user_id uuid NOT NULL,
  provider_id uuid NOT NULL,
  repository_id uuid NOT NULL,
  task_id uuid,
  source_volume text NOT NULL,
  credential_volume text NOT NULL,
  container_name text NOT NULL,
  container_id text,
  source_labels jsonb NOT NULL,
  destinations jsonb NOT NULL,
  login_generation uuid NOT NULL,
  state text NOT NULL DEFAULT 'draining',
  reason_code text,
  created_at timestamp NOT NULL DEFAULT now(),
  updated_at timestamp NOT NULL DEFAULT now(),
  released_at timestamp
);
CREATE UNIQUE INDEX IF NOT EXISTS codex_terminal_auth_generation_idx ON codex_terminal_auth (generation);
CREATE UNIQUE INDEX IF NOT EXISTS codex_terminal_auth_scope_unresolved_idx ON codex_terminal_auth (scope) WHERE state <> 'released';

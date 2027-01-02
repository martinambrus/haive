-- Roll forward on rollback. The source task owns its history across claim and step replacements.
CREATE TABLE IF NOT EXISTS task_claim_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  publication_key varchar(256) NOT NULL,
  version smallint DEFAULT 1 NOT NULL,
  kind varchar(32) NOT NULL,
  announce_kind varchar(32),
  repository_id uuid NOT NULL,
  source_task_id uuid NOT NULL,
  source_user_id uuid NOT NULL,
  source_claimed_at timestamp,
  created_at timestamp DEFAULT clock_timestamp() NOT NULL,
  source_step_id uuid,
  source_invocation_id uuid,
  park_id uuid,
  data jsonb DEFAULT '{}'::jsonb NOT NULL,
  summary varchar(512),
  summary_scrubbed_at timestamp,
  CONSTRAINT task_claim_events_publication_key UNIQUE (publication_key),
  CONSTRAINT task_claim_events_kind CHECK (
    kind IN ('made', 'grown', 'landed', 'ended_without_landing', 'proceeded', 'announce')
  ),
  CONSTRAINT task_claim_events_announce_kind CHECK (
    (kind = 'announce') = (announce_kind IS NOT NULL)
    AND announce_kind IN ('contract_change', 'rename', 'removal', 'new_api')
  ),
  CONSTRAINT task_claim_events_data CHECK (
    jsonb_typeof(data) = 'object' AND octet_length(data::text) <= 262144
  ),
  CONSTRAINT task_claim_events_summary CHECK (
    summary IS NULL OR (kind = 'announce' AND octet_length(summary) <= 512 AND summary_scrubbed_at IS NULL)
  )
);
DO $$ BEGIN
  ALTER TABLE task_claim_events ADD CONSTRAINT task_claim_events_source_task_id_tasks_id_fk
    FOREIGN KEY (source_task_id) REFERENCES tasks(id) ON DELETE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
CREATE INDEX IF NOT EXISTS task_claim_events_source_time_idx
  ON task_claim_events (source_task_id, created_at);

CREATE TABLE IF NOT EXISTS task_claim_event_deliveries (
  event_id uuid NOT NULL,
  receiver_task_id uuid NOT NULL,
  receiver_claimed_at timestamp NOT NULL,
  matched_paths jsonb DEFAULT '[]'::jsonb NOT NULL,
  component_names jsonb DEFAULT '[]'::jsonb NOT NULL,
  same_owner_at_send boolean NOT NULL,
  order_key bigserial NOT NULL,
  state varchar(24) NOT NULL,
  target_invocation_id uuid,
  attempt_id uuid,
  deadline_at timestamp,
  steer_written_at timestamp,
  steer_consumed_at timestamp,
  prompt_invocation_id uuid,
  prompt_reserved_at timestamp,
  prompted_at timestamp,
  replayed_at timestamp,
  settled_at timestamp,
  reason varchar(32),
  CONSTRAINT task_claim_event_deliveries_pk PRIMARY KEY (event_id, receiver_task_id),
  CONSTRAINT task_claim_event_deliveries_matches CHECK (
    jsonb_typeof(matched_paths) = 'array' AND octet_length(matched_paths::text) <= 262144
    AND jsonb_typeof(component_names) = 'array' AND octet_length(component_names::text) <= 65536
  ),
  CONSTRAINT task_claim_event_deliveries_state CHECK (
    state IN ('visible', 'pending', 'steering', 'steered', 'prompt_pending', 'prompt_reserved',
              'prompted', 'undelivered', 'uncertain', 'expired', 'disabled')
  ),
  CONSTRAINT task_claim_event_deliveries_reason CHECK (
    reason IN ('no_target', 'publish_failed', 'rejected', 'superseded', 'no_evidence',
               'receiver_ended', 'tenure_changed', 'no_match', 'disabled', 'uncertain')
  )
);
DO $$ BEGIN
  ALTER TABLE task_claim_event_deliveries ADD CONSTRAINT task_claim_event_deliveries_event_id_task_claim_events_id_fk
    FOREIGN KEY (event_id) REFERENCES task_claim_events(id) ON DELETE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  ALTER TABLE task_claim_event_deliveries ADD CONSTRAINT task_claim_event_deliveries_receiver_task_id_tasks_id_fk
    FOREIGN KEY (receiver_task_id) REFERENCES tasks(id) ON DELETE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
CREATE UNIQUE INDEX IF NOT EXISTS task_claim_event_deliveries_receiver_order_idx
  ON task_claim_event_deliveries (receiver_task_id, order_key);
CREATE INDEX IF NOT EXISTS task_claim_event_deliveries_outstanding_idx
  ON task_claim_event_deliveries (state, deadline_at)
  WHERE state IN ('pending', 'steering', 'prompt_pending', 'prompt_reserved');

ALTER TABLE cli_invocations ADD COLUMN IF NOT EXISTS claim_context jsonb;

ALTER TABLE task_claim_event_deliveries
  ADD COLUMN IF NOT EXISTS matches_incomplete boolean NOT NULL DEFAULT false;

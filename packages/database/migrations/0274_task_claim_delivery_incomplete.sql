ALTER TABLE task_claim_event_deliveries
  ADD COLUMN IF NOT EXISTS matches_incomplete boolean NOT NULL DEFAULT false;

-- Older writers recorded omissions only on the event. Preserve that warning for existing receivers.
UPDATE task_claim_event_deliveries AS d
SET matches_incomplete = true
FROM task_claim_events AS e
WHERE d.event_id = e.id
  AND NOT d.matches_incomplete
  AND e.data->>'matchesIncomplete' = 'true';

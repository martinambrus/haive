-- Opt-in only: existing repositories retain their implementation prompts.
ALTER TABLE repositories
  ADD COLUMN IF NOT EXISTS checks_in_implementation boolean NOT NULL DEFAULT false;

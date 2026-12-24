-- Rollback: roll forward with a new migration; the column is additive, so keep it on image rollback.
ALTER TABLE repositories ADD COLUMN IF NOT EXISTS onboarding_reset_removals jsonb;

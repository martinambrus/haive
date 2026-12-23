-- Rollback: roll forward with a new migration; both columns are additive, so keep them on image rollback.
ALTER TABLE tasks ADD COLUMN IF NOT EXISTS verification_stamp jsonb;
ALTER TABLE repositories ADD COLUMN IF NOT EXISTS verification_trailer_enabled boolean NOT NULL DEFAULT false;

-- Rollback: roll forward with a new migration; both columns are additive, so keep them on image rollback.
ALTER TABLE tasks ADD COLUMN IF NOT EXISTS worktree_base_branch text;
ALTER TABLE tasks ADD COLUMN IF NOT EXISTS worktree_base_commit text;

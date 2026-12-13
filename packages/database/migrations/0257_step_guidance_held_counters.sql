-- step_guidance: counts of what the host observed about injected guidance (not proof it works).
ALTER TABLE step_guidance ADD COLUMN IF NOT EXISTS injected_tasks integer NOT NULL DEFAULT 0;
ALTER TABLE step_guidance ADD COLUMN IF NOT EXISTS re_raised_after_injection integer NOT NULL DEFAULT 0;

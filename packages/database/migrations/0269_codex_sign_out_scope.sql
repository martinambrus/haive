-- A worker crash must not let terminal intent overtake an unfinished sign-out.
ALTER TABLE cli_providers ADD COLUMN IF NOT EXISTS auth_sign_out_scope text;

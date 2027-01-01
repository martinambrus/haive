-- Rollback: disable Muse Code, clear acceptance IDs, retain this migration, enum value and rows.
ALTER TYPE cli_provider_name ADD VALUE IF NOT EXISTS 'muse-code';

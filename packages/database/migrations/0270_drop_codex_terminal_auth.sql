-- Owner decision 174 stopped the private Codex terminal login before any release wrote a claim; the
-- last reader and writer went in T1028 phase 1, so the table is dropped (its indexes go with it).
-- Undo: a later migration re-runs 0268's CREATE TABLE IF NOT EXISTS and its two indexes.
DROP TABLE IF EXISTS codex_terminal_auth;

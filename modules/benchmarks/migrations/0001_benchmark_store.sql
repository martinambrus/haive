-- Module-owned schema. Applied files are immutable; reverse by a later migration.
CREATE TABLE IF NOT EXISTS benchmark_packs (
  pack_id text NOT NULL,
  input_hash text NOT NULL CHECK (input_hash ~ '^[a-f0-9]{64}$'),
  key_hash text NOT NULL CHECK (key_hash ~ '^[a-f0-9]{64}$'),
  schema_version integer NOT NULL CHECK (schema_version = 1),
  manifest jsonb NOT NULL CHECK (jsonb_typeof(manifest) = 'object'),
  provenance text NOT NULL CHECK (provenance IN ('public-authored', 'private-authored', 'private-captured')),
  origin text NOT NULL DEFAULT 'local' CHECK (origin = 'local'),
  artifact_ref text NOT NULL CHECK (artifact_ref ~ '^artifact:[a-zA-Z0-9_.:-]+$'),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (pack_id, input_hash, key_hash)
);
CREATE TABLE IF NOT EXISTS benchmark_experiments (
  id uuid PRIMARY KEY,
  pack_id text NOT NULL,
  input_hash text NOT NULL,
  key_hash text NOT NULL,
  cohort jsonb NOT NULL CHECK (jsonb_typeof(cohort) = 'object'),
  cohort_hash text NOT NULL CHECK (cohort_hash ~ '^[a-f0-9]{64}$'),
  policy jsonb NOT NULL CHECK (jsonb_typeof(policy) = 'object'),
  status text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'completed', 'cancelled')),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  ended_at timestamptz,
  FOREIGN KEY (pack_id, input_hash, key_hash) REFERENCES benchmark_packs (pack_id, input_hash, key_hash),
  UNIQUE (id, pack_id, input_hash, key_hash, cohort_hash),
  CHECK ((status = 'open') = (ended_at IS NULL))
);
CREATE TABLE IF NOT EXISTS benchmark_runs (
  id uuid PRIMARY KEY,
  experiment_id uuid NOT NULL,
  slot_id text NOT NULL,
  phase text NOT NULL,
  run_index integer NOT NULL CHECK (run_index >= 0),
  pack_id text NOT NULL,
  input_hash text NOT NULL,
  key_hash text NOT NULL,
  cohort_hash text NOT NULL,
  snapshot jsonb NOT NULL CHECK (jsonb_typeof(snapshot) = 'object'),
  outcome text CHECK (outcome IN ('succeeded', 'failed', 'timed_out', 'cancelled', 'unknown')),
  result jsonb,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  ended_at timestamptz,
  dispatched_at timestamptz,
  UNIQUE (experiment_id, slot_id),
  UNIQUE (id, pack_id, input_hash),
  FOREIGN KEY (experiment_id, pack_id, input_hash, key_hash, cohort_hash)
    REFERENCES benchmark_experiments (id, pack_id, input_hash, key_hash, cohort_hash),
  CHECK ((outcome IS NULL AND result IS NULL AND ended_at IS NULL) OR
    (outcome IS NOT NULL AND result IS NOT NULL AND ended_at IS NOT NULL AND jsonb_typeof(result) = 'object' AND result->>'outcome' IS NOT NULL AND result->>'outcome' = outcome))
);
CREATE TABLE IF NOT EXISTS benchmark_grades (
  run_id uuid NOT NULL,
  grader_version text NOT NULL,
  key_hash text NOT NULL,
  replay_identity text NOT NULL CHECK (replay_identity ~ '^[a-f0-9]{64}$'),
  pack_id text NOT NULL,
  input_hash text NOT NULL,
  status text NOT NULL CHECK (status IN ('graded', 'invalid_output', 'not_run', 'unavailable')),
  score double precision CHECK (score >= 0 AND score <= 100),
  breakdown jsonb NOT NULL CHECK (jsonb_typeof(breakdown) = 'object'),
  apply_build text,
  grader_build text NOT NULL,
  superseded_grader_version text,
  superseded_key_hash text,
  superseded_replay_identity text,
  artifact_ref text,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (run_id, grader_version, key_hash, replay_identity),
  FOREIGN KEY (run_id, pack_id, input_hash) REFERENCES benchmark_runs (id, pack_id, input_hash),
  FOREIGN KEY (pack_id, input_hash, key_hash) REFERENCES benchmark_packs (pack_id, input_hash, key_hash),
  FOREIGN KEY (run_id, superseded_grader_version, superseded_key_hash, superseded_replay_identity)
    REFERENCES benchmark_grades (run_id, grader_version, key_hash, replay_identity),
  CHECK ((superseded_grader_version IS NULL AND superseded_key_hash IS NULL AND superseded_replay_identity IS NULL) OR
    (superseded_grader_version IS NOT NULL AND superseded_key_hash IS NOT NULL AND superseded_replay_identity IS NOT NULL)),
  CONSTRAINT benchmark_grade_not_self_superseding CHECK (
    superseded_grader_version IS NULL OR
    (superseded_grader_version, superseded_key_hash, superseded_replay_identity) <>
      (grader_version, key_hash, replay_identity)),
  CHECK ((status = 'graded' AND score IS NOT NULL) OR (status = 'invalid_output' AND score = 0 AND score IS NOT NULL) OR
    (status IN ('not_run', 'unavailable') AND score IS NULL)),
  CHECK (breakdown->>'status' IS NOT NULL AND breakdown->>'status' = status)
);
CREATE OR REPLACE FUNCTION benchmark_immutable() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'benchmark history is immutable';
END $$;
CREATE OR REPLACE FUNCTION benchmark_experiment_transition() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.status <> 'open' OR NEW.status = 'open' OR
    (to_jsonb(OLD) - ARRAY['status','ended_at']) IS DISTINCT FROM (to_jsonb(NEW) - ARRAY['status','ended_at']) THEN
    RAISE EXCEPTION 'invalid benchmark experiment transition';
  END IF;
  RETURN NEW;
END $$;
CREATE OR REPLACE FUNCTION benchmark_run_transition() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.outcome IS NULL AND OLD.dispatched_at IS NULL AND NEW.dispatched_at IS NOT NULL AND
    (to_jsonb(OLD) - 'dispatched_at') IS NOT DISTINCT FROM (to_jsonb(NEW) - 'dispatched_at') THEN
    RETURN NEW;
  END IF;
  IF OLD.outcome IS NOT NULL OR NEW.outcome IS NULL OR
    (to_jsonb(OLD) - ARRAY['outcome','result','ended_at']) IS DISTINCT FROM (to_jsonb(NEW) - ARRAY['outcome','result','ended_at']) THEN
    RAISE EXCEPTION 'invalid benchmark run transition';
  END IF;
  RETURN NEW;
END $$;
CREATE OR REPLACE FUNCTION benchmark_grade_finalized() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM benchmark_runs WHERE id = NEW.run_id AND outcome IS NOT NULL) THEN
    RAISE EXCEPTION 'benchmark run is not finalized';
  END IF;
  RETURN NEW;
END $$;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgname = 'benchmark_packs_immutable' AND tgrelid = 'benchmark_packs'::regclass) THEN
    CREATE TRIGGER benchmark_packs_immutable BEFORE UPDATE OR DELETE ON benchmark_packs FOR EACH ROW EXECUTE FUNCTION benchmark_immutable();
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgname = 'benchmark_grades_immutable' AND tgrelid = 'benchmark_grades'::regclass) THEN
    CREATE TRIGGER benchmark_grades_immutable BEFORE UPDATE OR DELETE ON benchmark_grades FOR EACH ROW EXECUTE FUNCTION benchmark_immutable();
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgname = 'benchmark_experiment_transition' AND tgrelid = 'benchmark_experiments'::regclass) THEN
    CREATE TRIGGER benchmark_experiment_transition BEFORE UPDATE ON benchmark_experiments FOR EACH ROW EXECUTE FUNCTION benchmark_experiment_transition();
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgname = 'benchmark_experiments_no_delete' AND tgrelid = 'benchmark_experiments'::regclass) THEN
    CREATE TRIGGER benchmark_experiments_no_delete BEFORE DELETE ON benchmark_experiments FOR EACH ROW EXECUTE FUNCTION benchmark_immutable();
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgname = 'benchmark_run_transition' AND tgrelid = 'benchmark_runs'::regclass) THEN
    CREATE TRIGGER benchmark_run_transition BEFORE UPDATE ON benchmark_runs FOR EACH ROW EXECUTE FUNCTION benchmark_run_transition();
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgname = 'benchmark_runs_no_delete' AND tgrelid = 'benchmark_runs'::regclass) THEN
    CREATE TRIGGER benchmark_runs_no_delete BEFORE DELETE ON benchmark_runs FOR EACH ROW EXECUTE FUNCTION benchmark_immutable();
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgname = 'benchmark_grade_finalized' AND tgrelid = 'benchmark_grades'::regclass) THEN
    CREATE TRIGGER benchmark_grade_finalized BEFORE INSERT ON benchmark_grades FOR EACH ROW EXECUTE FUNCTION benchmark_grade_finalized();
  END IF;
END $$;

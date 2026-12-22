-- A1 structural persistence only: the pure validator recomputes qualification and the
-- canonical evidence digest. This trigger grants no execution or paid fallback.
-- Legacy rows/policies are untouched. Undo only with a later numbered migration.
CREATE OR REPLACE FUNCTION benchmark_calibration_source_insert() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  d jsonb; scope jsonb; source benchmark_experiments%ROWTYPE;
  ids uuid[]; selected integer; declared integer; field text; ordered uuid[];
BEGIN
  IF NOT (NEW.policy ? 'calibrationSource') THEN RETURN NEW; END IF;
  d := NEW.policy->'calibrationSource';
  scope := d->'scope';
  IF jsonb_typeof(d) IS DISTINCT FROM 'object' OR
    d->'schemaVersion' IS DISTINCT FROM '1'::jsonb OR
    NOT (d ?& ARRAY['schemaVersion','experimentId','observationIds','evidenceDigest','scope','provenance','execution']) OR
    (d - ARRAY['schemaVersion','experimentId','observationIds','evidenceDigest','scope','provenance','execution']) <> '{}'::jsonb OR
    jsonb_typeof(scope) IS DISTINCT FROM 'object' OR
    NOT (scope ?& ARRAY['packId','inputHash','keyHash','unitId','qualificationKey','judgePolicyHash','bindingHash','familyMapVersion','familyMapHash','judgeConfigHash']) OR
    (scope - ARRAY['packId','inputHash','keyHash','unitId','qualificationKey','judgePolicyHash','bindingHash','familyMapVersion','familyMapHash','judgeConfigHash']) <> '{}'::jsonb OR
    NOT coalesce(d->>'evidenceDigest' ~ '^[a-f0-9]{64}$', false) OR
    jsonb_typeof(d->'observationIds') IS DISTINCT FROM 'array' THEN
    RAISE EXCEPTION USING ERRCODE = 'PB006', MESSAGE = 'calibration source declaration invalid';
  END IF;
  FOREACH field IN ARRAY ARRAY['inputHash','keyHash','qualificationKey','judgePolicyHash','bindingHash','familyMapHash','judgeConfigHash'] LOOP
    IF NOT coalesce(scope->>field ~ '^[a-f0-9]{64}$', false) THEN
      RAISE EXCEPTION USING ERRCODE = 'PB006', MESSAGE = 'calibration source scope invalid';
    END IF;
  END LOOP;
  -- Frozen SQL mirror of CALIBRATION_OBSERVATION_LIMIT (ALL_CONTROL_KINDS x 2), pinned by a contract test.
  IF jsonb_array_length(d->'observationIds') NOT BETWEEN 1 AND 20 OR
    EXISTS (SELECT 1 FROM jsonb_array_elements(d->'observationIds') v WHERE jsonb_typeof(v) <> 'string') THEN
    RAISE EXCEPTION USING ERRCODE = 'PB006', MESSAGE = 'calibration source observations invalid';
  END IF;
  SELECT array_agg(v::uuid ORDER BY n) INTO ids
    FROM jsonb_array_elements_text(d->'observationIds') WITH ORDINALITY AS a(v,n);
  IF (SELECT count(DISTINCT id) FROM unnest(ids) id) <> cardinality(ids) THEN
    RAISE EXCEPTION USING ERRCODE = 'PB006', MESSAGE = 'calibration source observations duplicated';
  END IF;
  SELECT * INTO source FROM benchmark_experiments WHERE id = (d->>'experimentId')::uuid;
  IF NOT FOUND OR source.id = NEW.id OR
    source.pack_id IS DISTINCT FROM NEW.pack_id OR source.input_hash IS DISTINCT FROM NEW.input_hash OR
    source.key_hash IS DISTINCT FROM NEW.key_hash OR scope->>'packId' IS DISTINCT FROM NEW.pack_id OR
    scope->>'inputHash' IS DISTINCT FROM NEW.input_hash OR scope->>'keyHash' IS DISTINCT FROM NEW.key_hash OR
    d->'provenance' IS DISTINCT FROM jsonb_build_object('keyHash', NEW.key_hash) OR
    source.policy->'judgeExecution' IS NULL OR source.policy->'judgeExecution' = 'null'::jsonb OR
    source.policy->'judgeExecution' IS DISTINCT FROM d->'execution' OR
    (NEW.policy ? 'judgeExecution' AND NEW.policy->'judgeExecution' IS DISTINCT FROM d->'execution') THEN
    RAISE EXCEPTION USING ERRCODE = 'PB006', MESSAGE = 'calibration source experiment mismatch';
  END IF;
  IF source.cohort->'judge'->>'policyHash' IS DISTINCT FROM scope->>'judgePolicyHash' OR
    source.cohort->'judge'->>'bindingHash' IS DISTINCT FROM scope->>'bindingHash' OR
    source.cohort->'judge'->>'calibrationHash' IS DISTINCT FROM scope->>'qualificationKey' OR
    source.cohort->'judge'->>'familyMapHash' IS DISTINCT FROM scope->>'familyMapHash' OR
    NEW.cohort->'judge'->>'policyHash' IS DISTINCT FROM scope->>'judgePolicyHash' OR
    NEW.cohort->'judge'->>'bindingHash' IS DISTINCT FROM scope->>'bindingHash' OR
    NEW.cohort->'judge'->>'calibrationHash' IS DISTINCT FROM scope->>'qualificationKey' OR
    NEW.cohort->'judge'->>'familyMapHash' IS DISTINCT FROM scope->>'familyMapHash' THEN
    RAISE EXCEPTION USING ERRCODE = 'PB006', MESSAGE = 'calibration source cohort mismatch';
  END IF;
  IF jsonb_typeof(NEW.policy->'admission'->'judgeSlots') IS DISTINCT FROM 'array' OR EXISTS (
    SELECT 1 FROM jsonb_array_elements(NEW.policy->'admission'->'judgeSlots') s
    WHERE s->>'kind' IS DISTINCT FROM 'candidate' OR s->>'unitId' IS DISTINCT FROM scope->>'unitId' OR
      s->>'calibrationIdentity' IS DISTINCT FROM scope->>'qualificationKey' OR
      s->>'judgePolicyHash' IS DISTINCT FROM scope->>'judgePolicyHash'
  ) THEN
    RAISE EXCEPTION USING ERRCODE = 'PB006', MESSAGE = 'calibration source declared slots mismatch';
  END IF;
  SELECT count(*) INTO declared FROM jsonb_array_elements(source.policy->'admission'->'judgeSlots') s
    WHERE s->>'kind' = 'calibration' AND s->>'unitId' = scope->>'unitId' AND
      s->>'calibrationIdentity' = scope->>'qualificationKey';
  SELECT count(*), array_agg(o.id ORDER BY o.control_id COLLATE "C", o.fact_order COLLATE "C", o.id)
    INTO selected, ordered FROM benchmark_judge_observations o
    WHERE o.id = ANY(ids) AND o.experiment_id = source.id AND o.kind = 'calibration' AND
      o.target_run_id IS NULL AND o.repeat_index = 0 AND o.unit_id = scope->>'unitId' AND
      o.pack_id = NEW.pack_id AND o.input_hash = NEW.input_hash AND o.key_hash = NEW.key_hash AND
      o.cohort_hash = source.cohort_hash AND o.calibration_identity = scope->>'qualificationKey' AND
      o.judge_policy_hash = scope->>'judgePolicyHash' AND
      o.request->'dispatch'->>'familyMapVersion' = scope->>'familyMapVersion' AND
      o.request->'dispatch'->>'familyMapSha256' = scope->>'familyMapHash' AND
      o.dispatched_at IS NOT NULL AND o.ended_at IS NOT NULL AND o.outcome = 'completed' AND
      o.result->>'outcome' = 'completed' AND o.result->'exclusions' = '[]'::jsonb AND EXISTS (
        SELECT 1 FROM jsonb_array_elements(source.policy->'admission'->'judgeSlots') s
        WHERE s->>'id' = o.slot_id AND s->>'kind' = 'calibration' AND s->>'controlId' = o.control_id AND
          s->>'unitId' = o.unit_id AND s->>'order' = o.fact_order AND s->>'repeatIndex' = '0' AND
          s->>'calibrationIdentity' = o.calibration_identity AND s->>'judgePolicyHash' = o.judge_policy_hash
      );
  IF selected <> cardinality(ids) OR declared <> selected OR ordered IS DISTINCT FROM ids OR
    (SELECT count(DISTINCT (o.control_id,o.fact_order)) FROM benchmark_judge_observations o WHERE o.id = ANY(ids)) <> selected OR
    (SELECT count(*) FROM benchmark_judge_observations o WHERE o.experiment_id = source.id AND
      o.kind = 'calibration' AND o.unit_id = scope->>'unitId' AND o.calibration_identity = scope->>'qualificationKey') <> selected THEN
    RAISE EXCEPTION USING ERRCODE = 'PB006', MESSAGE = 'calibration source observations incomplete';
  END IF;
  RETURN NEW;
EXCEPTION WHEN invalid_text_representation OR numeric_value_out_of_range THEN
  RAISE EXCEPTION USING ERRCODE = 'PB006', MESSAGE = 'calibration source declaration invalid';
END $$;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgname = 'benchmark_calibration_source_insert' AND tgrelid = 'benchmark_experiments'::regclass) THEN
    CREATE TRIGGER benchmark_calibration_source_insert BEFORE INSERT ON benchmark_experiments
      FOR EACH ROW EXECUTE FUNCTION benchmark_calibration_source_insert();
  END IF;
END $$;

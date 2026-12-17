-- C2 is storage/admission only. No expenditure is authorized by this schema.
-- PB001: exhausted cap; PB002: unknown envelope under a finite cap;
-- PB003: undeclared slot; PB004: binding mismatch; PB005: experiment not open.
CREATE OR REPLACE FUNCTION benchmark_usage_valid(value jsonb) RETURNS boolean
LANGUAGE plpgsql IMMUTABLE AS $$
BEGIN
  IF jsonb_typeof(value) IS DISTINCT FROM 'object' OR NOT (value ?& ARRAY['tokens','usd']) THEN RETURN false; END IF;
  IF value->'tokens' <> 'null'::jsonb AND
    (jsonb_typeof(value->'tokens') <> 'number' OR (value->>'tokens')::numeric < 0 OR
     (value->>'tokens')::numeric > 9007199254740991 OR mod((value->>'tokens')::numeric, 1) <> 0) THEN RETURN false; END IF;
  IF value->'usd' <> 'null'::jsonb AND
    (jsonb_typeof(value->'usd') <> 'number' OR (value->>'usd')::numeric < 0 OR
     (value->>'usd')::numeric > 9007199254740991) THEN RETURN false; END IF;
  RETURN true;
EXCEPTION WHEN invalid_text_representation OR numeric_value_out_of_range THEN RETURN false;
END $$;
CREATE OR REPLACE FUNCTION benchmark_admission_policy_valid(policy jsonb) RETURNS boolean
LANGUAGE plpgsql IMMUTABLE AS $$
DECLARE a jsonb; c jsonb; s jsonb; target jsonb;
BEGIN
  IF NOT (policy ? 'admission') THEN RETURN true; END IF;
  a := policy->'admission';
  IF jsonb_typeof(a) IS DISTINCT FROM 'object' OR a->>'schemaVersion' IS DISTINCT FROM '1' OR
    NOT coalesce(a->>'planHash' ~ '^[a-f0-9]{64}$', false) OR
    NOT benchmark_usage_valid(a->'contestantEnvelope') OR
    jsonb_typeof(a->'judgeSlots') IS DISTINCT FROM 'array' THEN RETURN false; END IF;
  FOR c IN SELECT v FROM (VALUES (a->'aggregate'), (a->'judge')) AS caps(v) LOOP
    IF NOT benchmark_usage_valid(c) OR jsonb_typeof(c->'calls') IS DISTINCT FROM 'number' OR
      NOT coalesce((c->>'calls')::numeric BETWEEN 0 AND 9007199254740991, false) OR
      mod((c->>'calls')::numeric, 1) <> 0 THEN RETURN false; END IF;
  END LOOP;
  IF jsonb_array_length(a->'judgeSlots') > 4096 OR
    (SELECT count(*) <> count(DISTINCT j->>'id') FROM jsonb_array_elements(a->'judgeSlots') j) THEN RETURN false; END IF;
  FOR s IN SELECT * FROM jsonb_array_elements(a->'judgeSlots') LOOP
    IF NOT coalesce(s->>'id' ~ '^[a-zA-Z0-9][a-zA-Z0-9_.:@-]{0,127}$', false) OR
      NOT coalesce(s->>'unitId' ~ '^[a-zA-Z0-9][a-zA-Z0-9_.:@-]{0,127}$', false) OR
      NOT coalesce(s->>'judgePolicyHash' ~ '^[a-f0-9]{64}$', false) OR
      NOT coalesce(s->>'calibrationIdentity' ~ '^[a-f0-9]{64}$', false) OR
      NOT coalesce(s->>'repeatIndex' IN ('0','1'), false) OR
      NOT coalesce(s->>'order' IN ('seeded','reversed'), false) OR
      NOT benchmark_usage_valid(s->'envelope') THEN RETURN false; END IF;
    IF s->>'kind' = 'candidate' THEN
      SELECT t INTO target FROM jsonb_array_elements(policy->'slots') t WHERE t->>'id' = s->>'targetSlotId';
      IF target IS NULL OR s->'controlId' IS DISTINCT FROM 'null'::jsonb OR NOT EXISTS (
        SELECT 1 FROM jsonb_array_elements(policy->'cells') cell
        WHERE cell->>'id' = target->>'cellId' AND cell->'snapshot'->>'unitId' = s->>'unitId'
      ) THEN RETURN false; END IF;
    ELSIF s->>'kind' = 'calibration' THEN
      IF s->'targetSlotId' IS DISTINCT FROM 'null'::jsonb OR
        NOT coalesce(s->>'controlId' ~ '^[a-zA-Z0-9][a-zA-Z0-9_.:@-]{0,127}$', false) THEN RETURN false; END IF;
    ELSE RETURN false; END IF;
  END LOOP;
  RETURN true;
EXCEPTION WHEN invalid_text_representation OR numeric_value_out_of_range THEN RETURN false;
END $$;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'benchmark_admission_policy_check' AND conrelid = 'benchmark_experiments'::regclass) THEN
    ALTER TABLE benchmark_experiments ADD CONSTRAINT benchmark_admission_policy_check CHECK (benchmark_admission_policy_valid(policy));
  END IF;
END $$;

DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'benchmark_run_sent_usage_check' AND conrelid = 'benchmark_runs'::regclass) THEN
    -- S1 results have no admissionUsage and pass unchanged. Only a cancellation
    -- without a dispatch stamp proves that a normalized zero cost is safe.
    ALTER TABLE benchmark_runs ADD CONSTRAINT benchmark_run_sent_usage_check CHECK (
      (dispatched_at IS NULL AND outcome = 'cancelled') OR
      (result->'admissionUsage'->'tokens' IS DISTINCT FROM '0'::jsonb AND
       result->'admissionUsage'->'usd' IS DISTINCT FROM '0'::jsonb));
  END IF;
END $$;

CREATE OR REPLACE FUNCTION benchmark_judge_request_valid(r jsonb) RETURNS boolean
LANGUAGE plpgsql IMMUTABLE AS $$
DECLARE k text; item jsonb; span jsonb;
BEGIN
  IF jsonb_typeof(r) IS DISTINCT FROM 'object' OR r->>'schemaVersion' IS DISTINCT FROM '1' THEN RETURN false; END IF;
  FOREACH k IN ARRAY ARRAY['sourcePromptSha256','finalPromptSha256','factsSha256','groundingSha256','mappingSha256'] LOOP
    IF NOT coalesce(r->>k ~ '^[a-f0-9]{64}$', false) THEN RETURN false; END IF;
  END LOOP;
  FOREACH k IN ARRAY ARRAY['protocolVersion','rubricVersion','excerptVersion','seed'] LOOP
    IF NOT coalesce(length(r->>k) BETWEEN 1 AND 256, false) THEN RETURN false; END IF;
  END LOOP;
  IF NOT coalesce(r->>'artifactRef' ~ '^artifact:[a-zA-Z0-9_.:-]+$', false) OR
    jsonb_typeof(r->'permutation') IS DISTINCT FROM 'array' OR jsonb_typeof(r->'excerpts') IS DISTINCT FROM 'array' OR
    jsonb_typeof(r->'dispatch') IS DISTINCT FROM 'object' THEN RETURN false; END IF;
  IF jsonb_array_length(r->'permutation') NOT BETWEEN 1 AND 128 OR
    jsonb_array_length(r->'excerpts') <> jsonb_array_length(r->'permutation') OR
    (SELECT count(*) <> count(DISTINCT v->>'criterionId') OR count(*) <> count(DISTINCT v->>'requestId') FROM jsonb_array_elements(r->'permutation') v) OR
    (SELECT count(*) <> count(DISTINCT v->>'criterionId') FROM jsonb_array_elements(r->'excerpts') v) THEN RETURN false; END IF;
  FOR item IN SELECT * FROM jsonb_array_elements(r->'permutation') LOOP
    IF NOT coalesce(item->>'criterionId' ~ '^[a-zA-Z0-9][a-zA-Z0-9_.:@-]{0,127}$', false) OR
      NOT coalesce(item->>'requestId' ~ '^q[0-9]{4}$', false) THEN RETURN false; END IF;
  END LOOP;
  FOR item IN SELECT * FROM jsonb_array_elements(r->'excerpts') LOOP
    IF NOT EXISTS (SELECT 1 FROM jsonb_array_elements(r->'permutation') p WHERE p->>'criterionId' = item->>'criterionId') OR
      NOT coalesce(item->>'sourceSha256' ~ '^[a-f0-9]{64}$', false) OR
      NOT coalesce(item->>'excerptSha256' ~ '^[a-f0-9]{64}$', false) OR
      jsonb_typeof(item->'spans') IS DISTINCT FROM 'array' THEN RETURN false; END IF;
    IF jsonb_array_length(item->'spans') NOT BETWEEN 1 AND 128 THEN RETURN false; END IF;
    FOR span IN SELECT * FROM jsonb_array_elements(item->'spans') LOOP
      IF NOT coalesce(length(span->>'field') BETWEEN 1 AND 4096, false) OR NOT coalesce(span->>'sourceSha256' ~ '^[a-f0-9]{64}$', false) THEN RETURN false; END IF;
      FOREACH k IN ARRAY ARRAY['originalChars','originalBytes','sourceStartByte','sourceEndByte','excerptStartByte','excerptEndByte'] LOOP
        IF jsonb_typeof(span->k) IS DISTINCT FROM 'number' OR NOT coalesce((span->>k)::numeric BETWEEN 0 AND 9007199254740991, false) OR mod((span->>k)::numeric,1) <> 0 THEN RETURN false; END IF;
      END LOOP;
      IF (span->>'sourceEndByte')::numeric < (span->>'sourceStartByte')::numeric OR
        (span->>'sourceEndByte')::numeric > (span->>'originalBytes')::numeric OR
        (span->>'excerptEndByte')::numeric < (span->>'excerptStartByte')::numeric OR
        (span->>'sourceEndByte')::numeric - (span->>'sourceStartByte')::numeric <>
        (span->>'excerptEndByte')::numeric - (span->>'excerptStartByte')::numeric THEN RETURN false; END IF;
    END LOOP;
  END LOOP;
  FOREACH k IN ARRAY ARRAY['requestedModel','cli','adapter','cliVersion','imageIdentity','build','effort','effortSource','familyMapVersion'] LOOP
    IF NOT coalesce(length(r->'dispatch'->>k) BETWEEN 1 AND 256, false) THEN RETURN false; END IF;
  END LOOP;
  FOREACH k IN ARRAY ARRAY['configSha256','toolsPolicySha256','familyMapSha256'] LOOP
    IF NOT coalesce(r->'dispatch'->>k ~ '^[a-f0-9]{64}$', false) THEN RETURN false; END IF;
  END LOOP;
  RETURN true;
EXCEPTION WHEN invalid_text_representation OR numeric_value_out_of_range THEN RETURN false;
END $$;
CREATE OR REPLACE FUNCTION benchmark_judge_result_valid(r jsonb, request jsonb, repeat_index integer) RETURNS boolean
LANGUAGE plpgsql IMMUTABLE AS $$
DECLARE vote jsonb; identity jsonb;
BEGIN
  IF jsonb_typeof(r) IS DISTINCT FROM 'object' OR NOT benchmark_usage_valid(r->'admissionUsage') THEN RETURN false; END IF;
  IF r->>'outcome' = 'completed' AND
    (jsonb_typeof(r->'rawResponse') IS DISTINCT FROM 'object' OR jsonb_typeof(r->'votes') IS DISTINCT FROM 'array' OR
     jsonb_typeof(r->'identity') IS DISTINCT FROM 'object') THEN RETURN false; END IF;
  identity := r->'identity';
  IF identity IS DISTINCT FROM 'null'::jsonb AND (
    jsonb_typeof(identity) IS DISTINCT FROM 'object' OR
    identity->>'promptSha256' IS DISTINCT FROM request->>'finalPromptSha256' OR
    identity->>'rubricVersion' IS DISTINCT FROM request->>'rubricVersion' OR
    identity->>'repeatIndex' IS DISTINCT FROM repeat_index::text OR
    identity->>'cli' IS DISTINCT FROM request->'dispatch'->>'cli' OR
    identity->>'adapter' IS DISTINCT FROM request->'dispatch'->>'adapter' OR
    identity->>'familyMapVersion' IS DISTINCT FROM request->'dispatch'->>'familyMapVersion' OR
    identity->>'familyMapSha256' IS DISTINCT FROM request->'dispatch'->>'familyMapSha256'
  ) THEN RETURN false; END IF;
  IF r->'rawResponse' <> 'null'::jsonb AND
    (NOT coalesce(r->'rawResponse'->>'sha256' ~ '^[a-f0-9]{64}$', false) OR
     NOT coalesce(r->'rawResponse'->>'artifactRef' ~ '^artifact:[a-zA-Z0-9_.:-]+$', false)) THEN RETURN false; END IF;
  IF r->'votes' <> 'null'::jsonb THEN
    IF jsonb_typeof(r->'votes') <> 'array' OR jsonb_array_length(r->'votes') <> jsonb_array_length(request->'permutation') OR
      (SELECT count(*) <> count(DISTINCT v->>'criterionId') FROM jsonb_array_elements(r->'votes') v) THEN RETURN false; END IF;
    FOR vote IN SELECT * FROM jsonb_array_elements(r->'votes') LOOP
      IF NOT coalesce(vote->>'verdict' IN ('established','not_established','unclear'), false) OR
        NOT EXISTS (SELECT 1 FROM jsonb_array_elements(request->'permutation') p WHERE p->>'requestId' = vote->>'criterionId') THEN RETURN false; END IF;
    END LOOP;
  END IF;
  RETURN true;
END $$;
CREATE TABLE IF NOT EXISTS benchmark_judge_observations (
  id uuid PRIMARY KEY,
  experiment_id uuid NOT NULL,
  slot_id text NOT NULL,
  kind text NOT NULL CHECK (kind IN ('calibration','candidate')),
  target_run_id uuid REFERENCES benchmark_runs(id),
  unit_id text NOT NULL,
  pack_id text NOT NULL,
  input_hash text NOT NULL,
  key_hash text NOT NULL,
  cohort_hash text NOT NULL,
  control_id text,
  repeat_index integer NOT NULL CHECK (repeat_index IN (0,1)),
  fact_order text NOT NULL CHECK (fact_order IN ('seeded','reversed')),
  judge_policy_hash text NOT NULL CHECK (judge_policy_hash ~ '^[a-f0-9]{64}$'),
  calibration_identity text NOT NULL CHECK (calibration_identity ~ '^[a-f0-9]{64}$'),
  request jsonb NOT NULL CHECK (benchmark_judge_request_valid(request)),
  outcome text CHECK (outcome IN ('completed','failed','timed_out','cancelled','unknown')),
  result jsonb,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  dispatched_at timestamptz,
  ended_at timestamptz,
  UNIQUE (experiment_id, slot_id),
  FOREIGN KEY (experiment_id,pack_id,input_hash,key_hash,cohort_hash)
    REFERENCES benchmark_experiments(id,pack_id,input_hash,key_hash,cohort_hash),
  CHECK ((kind = 'candidate' AND target_run_id IS NOT NULL AND control_id IS NULL) OR
    (kind = 'calibration' AND target_run_id IS NULL AND control_id IS NOT NULL)),
  CHECK ((outcome IS NULL AND result IS NULL AND ended_at IS NULL) OR
    (outcome IS NOT NULL AND result IS NOT NULL AND ended_at IS NOT NULL AND
     coalesce(result->>'outcome' = outcome, false) AND benchmark_judge_result_valid(result, request, repeat_index))),
  CHECK (outcome IS NULL OR dispatched_at IS NOT NULL OR outcome = 'cancelled'),
  -- Only an unsent cancellation can establish that no usage occurred. A dispatch
  -- stamp is possibly-sent evidence, even when the caller reports failure/timeout.
  -- JSONB compares numbers numerically: 0, 0.0, 0e0 and -0.0 are the same zero.
  -- Refuse either zero dimension, even when the other is unknown or positive.
  CONSTRAINT benchmark_judge_sent_usage_check CHECK (dispatched_at IS NULL OR
    (result->'admissionUsage'->'tokens' IS DISTINCT FROM '0'::jsonb AND
     result->'admissionUsage'->'usd' IS DISTINCT FROM '0'::jsonb))
);
CREATE INDEX IF NOT EXISTS benchmark_judge_pending ON benchmark_judge_observations(experiment_id, slot_id) WHERE outcome IS NULL;

-- Append-only reservation evidence. Settlement is derived from immutable source results,
-- so no separately writable balance can drift from paid observations.
CREATE TABLE IF NOT EXISTS benchmark_call_reservations (
  id uuid PRIMARY KEY,
  experiment_id uuid NOT NULL REFERENCES benchmark_experiments(id),
  family text NOT NULL CHECK (family IN ('contestant','judge')),
  run_id uuid UNIQUE REFERENCES benchmark_runs(id),
  observation_id uuid UNIQUE REFERENCES benchmark_judge_observations(id),
  reserved_tokens numeric CHECK (reserved_tokens >= 0 AND reserved_tokens <= 9007199254740991 AND mod(reserved_tokens,1) = 0),
  reserved_usd numeric CHECK (reserved_usd >= 0 AND reserved_usd <= 9007199254740991),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CHECK ((family = 'contestant' AND run_id IS NOT NULL AND observation_id IS NULL AND id = run_id) OR
    (family = 'judge' AND run_id IS NULL AND observation_id IS NOT NULL AND id = observation_id))
);
CREATE INDEX IF NOT EXISTS benchmark_reservations_experiment ON benchmark_call_reservations(experiment_id);
CREATE OR REPLACE VIEW benchmark_admission_ledger AS
  SELECT c.*, source.outcome,
    CASE WHEN source.outcome IS NULL OR source.outcome = 'unknown' OR source.result->'admissionUsage'->>'tokens' IS NULL
      THEN CASE WHEN c.reserved_tokens IS NULL THEN NULL ELSE greatest(c.reserved_tokens, (source.result->'admissionUsage'->>'tokens')::numeric) END
      ELSE (source.result->'admissionUsage'->>'tokens')::numeric END AS charged_tokens,
    CASE WHEN source.outcome IS NULL OR source.outcome = 'unknown' OR source.result->'admissionUsage'->>'usd' IS NULL
      THEN CASE WHEN c.reserved_usd IS NULL THEN NULL ELSE greatest(c.reserved_usd, (source.result->'admissionUsage'->>'usd')::numeric) END
      ELSE (source.result->'admissionUsage'->>'usd')::numeric END AS charged_usd
  FROM benchmark_call_reservations c
  JOIN LATERAL (
    SELECT r.outcome, r.result FROM benchmark_runs r WHERE r.id = c.run_id
    UNION ALL SELECT o.outcome, o.result FROM benchmark_judge_observations o WHERE o.id = c.observation_id
  ) source ON true;

CREATE OR REPLACE FUNCTION benchmark_reservation_admit() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE e benchmark_experiments; envelope jsonb; caps jsonb; scope text; used record;
BEGIN
  SELECT * INTO e FROM benchmark_experiments WHERE id = NEW.experiment_id FOR UPDATE;
  IF e.status IS DISTINCT FROM 'open' THEN RAISE EXCEPTION USING ERRCODE = 'PB005', MESSAGE = 'experiment not open'; END IF;
  IF NOT (e.policy ? 'admission') THEN RAISE EXCEPTION USING ERRCODE = 'PB003', MESSAGE = 'no declared admission policy'; END IF;
  IF NEW.family = 'contestant' THEN
    IF NOT EXISTS (SELECT 1 FROM benchmark_runs WHERE id = NEW.run_id AND experiment_id = e.id) THEN RAISE EXCEPTION USING ERRCODE = 'PB004', MESSAGE = 'run binding mismatch'; END IF;
    envelope := e.policy->'admission'->'contestantEnvelope';
  ELSE
    SELECT s->'envelope' INTO envelope FROM benchmark_judge_observations o,
      jsonb_array_elements(e.policy->'admission'->'judgeSlots') s
      WHERE o.id = NEW.observation_id AND o.experiment_id = e.id AND o.slot_id = s->>'id';
  END IF;
  IF envelope IS NULL OR NEW.reserved_tokens IS DISTINCT FROM (envelope->>'tokens')::numeric OR
    NEW.reserved_usd IS DISTINCT FROM (envelope->>'usd')::numeric THEN RAISE EXCEPTION USING ERRCODE = 'PB004', MESSAGE = 'reservation envelope mismatch'; END IF;
  FOREACH scope IN ARRAY ARRAY['aggregate','judge'] LOOP
    IF scope = 'judge' AND NEW.family <> 'judge' THEN CONTINUE; END IF;
    caps := e.policy->'admission'->scope;
    SELECT count(*) AS calls, sum(charged_tokens) AS tokens, sum(charged_usd) AS usd,
      count(*) FILTER (WHERE charged_tokens IS NULL) AS unknown_tokens,
      count(*) FILTER (WHERE charged_usd IS NULL) AS unknown_usd INTO used
      FROM benchmark_admission_ledger WHERE experiment_id = e.id AND (scope = 'aggregate' OR family = 'judge');
    IF (caps->>'tokens' IS NOT NULL AND (NEW.reserved_tokens IS NULL OR used.unknown_tokens > 0)) OR
      (caps->>'usd' IS NOT NULL AND (NEW.reserved_usd IS NULL OR used.unknown_usd > 0)) THEN
      RAISE EXCEPTION USING ERRCODE = 'PB002', MESSAGE = 'unknown reservation under finite cap'; END IF;
    IF used.calls + 1 > (caps->>'calls')::numeric OR
      (caps->>'tokens' IS NOT NULL AND coalesce(used.tokens,0) + NEW.reserved_tokens > (caps->>'tokens')::numeric) OR
      (caps->>'usd' IS NOT NULL AND coalesce(used.usd,0) + NEW.reserved_usd > (caps->>'usd')::numeric) THEN
      RAISE EXCEPTION USING ERRCODE = 'PB001', MESSAGE = 'admission budget exceeded'; END IF;
  END LOOP;
  RETURN NEW;
END $$;
CREATE OR REPLACE FUNCTION benchmark_judge_insert() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE e benchmark_experiments; s jsonb; r benchmark_runs;
BEGIN
  SELECT * INTO e FROM benchmark_experiments WHERE id = NEW.experiment_id FOR UPDATE;
  IF e.status IS DISTINCT FROM 'open' THEN RAISE EXCEPTION USING ERRCODE = 'PB005', MESSAGE = 'experiment not open'; END IF;
  SELECT v INTO s FROM jsonb_array_elements(e.policy->'admission'->'judgeSlots') v WHERE v->>'id' = NEW.slot_id;
  IF s IS NULL THEN RAISE EXCEPTION USING ERRCODE = 'PB003', MESSAGE = 'undeclared judge slot'; END IF;
  IF NEW.kind IS DISTINCT FROM s->>'kind' OR NEW.unit_id IS DISTINCT FROM s->>'unitId' OR
    NEW.control_id IS DISTINCT FROM s->>'controlId' OR NEW.repeat_index IS DISTINCT FROM (s->>'repeatIndex')::integer OR
    NEW.fact_order IS DISTINCT FROM s->>'order' OR NEW.judge_policy_hash IS DISTINCT FROM s->>'judgePolicyHash' OR
    NEW.calibration_identity IS DISTINCT FROM s->>'calibrationIdentity' OR
    NEW.outcome IS NOT NULL OR NEW.result IS NOT NULL OR NEW.dispatched_at IS NOT NULL OR NEW.ended_at IS NOT NULL THEN
    RAISE EXCEPTION USING ERRCODE = 'PB004', MESSAGE = 'judge slot binding mismatch'; END IF;
  IF NEW.kind = 'candidate' THEN
    SELECT * INTO r FROM benchmark_runs WHERE id = NEW.target_run_id;
    IF r.id IS NULL OR r.experiment_id IS DISTINCT FROM e.id OR r.slot_id IS DISTINCT FROM s->>'targetSlotId' OR
      r.snapshot->>'unitId' IS DISTINCT FROM NEW.unit_id OR r.pack_id IS DISTINCT FROM NEW.pack_id OR
      r.input_hash IS DISTINCT FROM NEW.input_hash OR r.key_hash IS DISTINCT FROM NEW.key_hash THEN
      RAISE EXCEPTION USING ERRCODE = 'PB004', MESSAGE = 'candidate run binding mismatch'; END IF;
  END IF;
  RETURN NEW;
END $$;
CREATE OR REPLACE FUNCTION benchmark_call_reserve() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE e benchmark_experiments; envelope jsonb;
BEGIN
  SELECT * INTO e FROM benchmark_experiments WHERE id = NEW.experiment_id AND policy ? 'admission' FOR UPDATE;
  IF NOT FOUND THEN RETURN NEW; END IF;
  IF TG_TABLE_NAME = 'benchmark_runs' THEN
    envelope := e.policy->'admission'->'contestantEnvelope';
    INSERT INTO benchmark_call_reservations(id,experiment_id,family,run_id,reserved_tokens,reserved_usd)
      VALUES (NEW.id, e.id, 'contestant', NEW.id, (envelope->>'tokens')::numeric, (envelope->>'usd')::numeric);
  ELSE
    SELECT s->'envelope' INTO envelope FROM jsonb_array_elements(e.policy->'admission'->'judgeSlots') s WHERE s->>'id' = NEW.slot_id;
    INSERT INTO benchmark_call_reservations(id,experiment_id,family,observation_id,reserved_tokens,reserved_usd)
      VALUES (NEW.id, e.id, 'judge', NEW.id, (envelope->>'tokens')::numeric, (envelope->>'usd')::numeric);
  END IF;
  RETURN NEW;
END $$;
CREATE OR REPLACE FUNCTION benchmark_judge_transition() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE e benchmark_experiments;
BEGIN
  SELECT * INTO e FROM benchmark_experiments WHERE id = NEW.experiment_id FOR UPDATE;
  IF OLD.outcome IS NULL AND OLD.dispatched_at IS NULL AND NEW.dispatched_at IS NOT NULL AND
    (to_jsonb(OLD) - 'dispatched_at') IS NOT DISTINCT FROM (to_jsonb(NEW) - 'dispatched_at') THEN
    IF e.status <> 'open' THEN RAISE EXCEPTION USING ERRCODE = 'PB005', MESSAGE = 'experiment not open'; END IF;
    RETURN NEW;
  END IF;
  IF OLD.outcome IS NOT NULL OR NEW.outcome IS NULL OR
    (to_jsonb(OLD) - ARRAY['outcome','result','ended_at']) IS DISTINCT FROM (to_jsonb(NEW) - ARRAY['outcome','result','ended_at']) THEN
    RAISE EXCEPTION 'invalid judge observation transition'; END IF;
  RETURN NEW;
END $$;
CREATE OR REPLACE FUNCTION benchmark_run_admission_lock() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  -- BEFORE INSERT precedes the FK's KEY SHARE. Otherwise concurrent raw inserts
  -- can each hold KEY SHARE and deadlock while upgrading to the admission lock.
  -- Legacy experiments retain S1's insertion behavior, without this extra lock.
  IF TG_OP = 'INSERT' THEN
    PERFORM 1 FROM benchmark_experiments WHERE id = NEW.experiment_id AND policy ? 'admission' FOR UPDATE;
    -- Admission runs are reserved unfinalized and settle through UPDATE, so a row
    -- born finalized cannot bypass the settlement checks.
    IF FOUND AND (NEW.outcome IS NOT NULL OR NEW.result IS NOT NULL) THEN
      RAISE EXCEPTION USING ERRCODE = 'PB004', MESSAGE = 'admission run inserted finalized'; END IF;
  -- Dispatch already holds S1's experiment SHARE claim; do not upgrade that lock.
  -- Only finalization changes the exposure read by admission.
  ELSIF OLD.outcome IS NULL AND NEW.outcome IS NOT NULL THEN
    PERFORM 1 FROM benchmark_experiments WHERE id = NEW.experiment_id AND policy ? 'admission' FOR UPDATE;
  END IF;
  IF NEW.result ? 'admissionUsage' AND NOT benchmark_usage_valid(NEW.result->'admissionUsage') THEN
    RAISE EXCEPTION USING ERRCODE = 'PB004', MESSAGE = 'invalid contestant admission usage'; END IF;
  RETURN NEW;
END $$;
-- Extend the existing guard without changing legacy policy/grade contracts.
CREATE OR REPLACE FUNCTION benchmark_experiment_transition() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.status <> 'open' OR NEW.status = 'open' OR
    (to_jsonb(OLD) - ARRAY['status','ended_at']) IS DISTINCT FROM (to_jsonb(NEW) - ARRAY['status','ended_at']) THEN
    RAISE EXCEPTION 'invalid benchmark experiment transition'; END IF;
  IF NEW.status = 'completed' AND OLD.policy ? 'admission' AND (
    (SELECT count(*) FROM benchmark_judge_observations WHERE experiment_id = OLD.id AND outcome IS NOT NULL) <>
      jsonb_array_length(OLD.policy->'admission'->'judgeSlots') OR
    (SELECT count(*) FROM benchmark_runs WHERE experiment_id = OLD.id AND outcome IS NOT NULL) <>
      jsonb_array_length(OLD.policy->'slots')) THEN RAISE EXCEPTION 'unfinished benchmark slots'; END IF;
  RETURN NEW;
END $$;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgname = 'benchmark_judge_insert' AND tgrelid = 'benchmark_judge_observations'::regclass) THEN
    CREATE TRIGGER benchmark_judge_insert BEFORE INSERT ON benchmark_judge_observations FOR EACH ROW EXECUTE FUNCTION benchmark_judge_insert();
    CREATE TRIGGER benchmark_judge_reserve AFTER INSERT ON benchmark_judge_observations FOR EACH ROW EXECUTE FUNCTION benchmark_call_reserve();
    CREATE TRIGGER benchmark_judge_transition BEFORE UPDATE ON benchmark_judge_observations FOR EACH ROW EXECUTE FUNCTION benchmark_judge_transition();
    CREATE TRIGGER benchmark_judge_no_delete BEFORE DELETE ON benchmark_judge_observations FOR EACH ROW EXECUTE FUNCTION benchmark_immutable();
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgname = 'benchmark_reservation_admit' AND tgrelid = 'benchmark_call_reservations'::regclass) THEN
    CREATE TRIGGER benchmark_reservation_admit BEFORE INSERT ON benchmark_call_reservations FOR EACH ROW EXECUTE FUNCTION benchmark_reservation_admit();
    CREATE TRIGGER benchmark_reservations_immutable BEFORE UPDATE OR DELETE ON benchmark_call_reservations FOR EACH ROW EXECUTE FUNCTION benchmark_immutable();
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgname = 'benchmark_run_reserve' AND tgrelid = 'benchmark_runs'::regclass) THEN
    CREATE TRIGGER benchmark_run_reserve AFTER INSERT ON benchmark_runs FOR EACH ROW EXECUTE FUNCTION benchmark_call_reserve();
    CREATE TRIGGER benchmark_run_admission_lock BEFORE UPDATE ON benchmark_runs FOR EACH ROW EXECUTE FUNCTION benchmark_run_admission_lock();
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgname = 'benchmark_run_admission_insert_lock' AND tgrelid = 'benchmark_runs'::regclass) THEN
    CREATE TRIGGER benchmark_run_admission_insert_lock BEFORE INSERT ON benchmark_runs FOR EACH ROW EXECUTE FUNCTION benchmark_run_admission_lock();
  END IF;
END $$;

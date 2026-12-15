-- Purpose: P0 step benchmark sizing, measured 2026-12-15 on dev history.
-- Read-only, metadata only. Run using:
-- docker exec -i -e PGOPTIONS='-c default_transaction_read_only=on' haive-postgres \
--   psql -X -U haive -d haive -v ON_ERROR_STOP=1 -At < benchmarks/step-benchmark-p0.sql
-- Success predicate: ended_at IS NOT NULL AND exit_code = 0 AND
-- nullif(trim(error_message), '') IS NULL AND superseded_at IS NULL.
-- error_message is used ONLY inside that predicate; no prose, secrets or task ids emitted.
-- Pilot samples require task_step_id; recaps are attributed separately.
-- Full history before 2026-12-16 UTC; one statement snapshot for the main report.
-- Source expressions verified BEFORE querying:
-- packages/database/src/schema/tasks.ts:938-951 task/step/recap/provider joins, mode;
-- :983-994 token_usage keys (cache write is cacheCreationTokens);
-- :1019-1068 cost costUsd/source/billable; :1076-1107 identity and effort;
-- :1123-1127 error predicate, timestamp window/duration and supersession.
-- packages/database/src/schema/cli-providers.ts:55-59 provider kind (name, NOT label).
-- modules/statistics/src/routes.ts:78-85 non-superseded attributed population;
-- :1148-1187 window, timestamps, coalesced step attribution and spend aggregation;
-- :1203-1223 four bucket SQL (output null retained).
-- packages/shared/src/stats/tokens.ts:73-95 normalized known-bucket totals;
-- packages/shared/src/cli-providers/model-pricing.ts:501 codex/gemini inclusive input.
-- packages/shared/src/stats-server/cost.ts:34-48,88-102 statistics cost CASEs;
-- catalog.ts:154-156,180-182,209-211,390-395 metered kinds for legacy branch.
-- packages/worker/src/step-engine/step-runner.ts:882-887 success/error rule;
-- tasks.ts:1127 and step-runner.ts:864 superseded filter.
-- usage-window.ts:20-46 provider_id and unique latest-snapshot constraint.

SELECT jsonb_build_object(
  'inventory', jsonb_build_object(
    'invocations', count(*), 'first_created_utc', min(created_at),
    'first_started_utc', min(started_at), 'last_started_utc', max(started_at),
    'last_ended_utc', max(ended_at),
    'direct_rows', count(*) FILTER (WHERE task_step_id IS NOT NULL),
    'recap_only_rows', count(*) FILTER (WHERE task_step_id IS NULL AND summary_for_step_id IS NOT NULL),
    'unattributed_rows', count(*) FILTER (WHERE task_step_id IS NULL AND summary_for_step_id IS NULL),
    'without_start', count(*) FILTER (WHERE started_at IS NULL),
    'usage_snapshot_rows', (SELECT count(*) FROM usage_window_snapshots),
    'usage_snapshot_providers', (SELECT count(DISTINCT provider_id) FROM usage_window_snapshots)
  )
) FROM cli_invocations WHERE created_at < timestamp '2026-12-16';

WITH raw AS MATERIALIZED (
  SELECT s.step_id, c.task_id, c.mode::text AS mode,
    c.task_step_id IS NOT NULL AS direct,
    c.superseded_at IS NULL AS current_run,
    coalesce(c.ended_at IS NOT NULL AND c.exit_code = 0
      AND nullif(trim(c.error_message), '') IS NULL
      AND c.superseded_at IS NULL, false) AS success,
    c.started_at, c.ended_at,
    coalesce(p.name::text, 'unknown') AS provider,
    coalesce(c.model_identity ->> 'served', c.model_identity ->> 'requested', 'unknown') AS model,
    c.effort IS NULL AS effort_unrecorded,
    CASE WHEN c.effort IS NULL THEN 'unrecorded'
      ELSE coalesce(c.effort ->> 'level', 'null') || '/' || coalesce(c.effort ->> 'source', 'unknown') END AS effort,
    (c.token_usage ->> 'inputTokens')::numeric AS input_tokens,
    (c.token_usage ->> 'outputTokens')::numeric AS output_tokens,
    CASE WHEN c.token_usage IS NOT NULL THEN coalesce((c.token_usage ->> 'cacheReadTokens')::numeric, 0) END AS cache_read,
    CASE WHEN c.token_usage IS NOT NULL THEN coalesce((c.token_usage ->> 'cacheCreationTokens')::numeric, 0) END AS cache_write,
    CASE WHEN c.started_at IS NOT NULL AND c.ended_at IS NOT NULL
      THEN greatest(0, extract(epoch FROM (c.ended_at - c.started_at))) END AS wall_seconds,
    CASE WHEN c.cost ->> 'source' <> 'none' AND c.cost ->> 'billable' = 'true'
      THEN (c.cost ->> 'costUsd')::numeric END AS real_usd,
    CASE WHEN c.cost ->> 'source' <> 'none' AND c.cost ->> 'billable' = 'false'
      THEN (c.cost ->> 'costUsd')::numeric END AS notional_usd
  FROM cli_invocations c
  INNER JOIN tasks t ON t.id = c.task_id
  INNER JOIN task_steps s ON s.id = coalesce(c.task_step_id, c.summary_for_step_id)
  LEFT JOIN cli_providers p ON p.id = c.cli_provider_id
  WHERE c.created_at < timestamp '2026-12-16'
), base AS MATERIALIZED (
  SELECT *, CASE WHEN input_tokens IS NOT NULL THEN
    CASE WHEN provider IN ('codex', 'gemini') THEN greatest(0, input_tokens - cache_read)
      ELSE input_tokens END + coalesce(output_tokens, 0) + cache_read + cache_write END AS tokens
  FROM raw
), samples AS MATERIALIZED (
  SELECT * FROM base WHERE direct AND success
), groups AS (
  SELECT step_id, provider, model, effort,
    count(*) AS n, count(tokens) AS token_n, count(output_tokens) AS output_n,
    count(wall_seconds) AS wall_n,
    count(real_usd) AS real_n, count(notional_usd) AS notional_n,
    count(*) - count(real_usd) - count(notional_usd) AS unpriced_n,
    sum(tokens) AS total_tokens,
    percentile_cont(0.5) WITHIN GROUP (ORDER BY input_tokens) AS input_tokens_median,
    percentile_cont(0.8) WITHIN GROUP (ORDER BY input_tokens) AS input_tokens_p80,
    percentile_cont(0.5) WITHIN GROUP (ORDER BY output_tokens) AS output_tokens_median,
    percentile_cont(0.8) WITHIN GROUP (ORDER BY output_tokens) AS output_tokens_p80,
    percentile_cont(0.5) WITHIN GROUP (ORDER BY cache_read) AS cache_read_median,
    percentile_cont(0.8) WITHIN GROUP (ORDER BY cache_read) AS cache_read_p80,
    percentile_cont(0.5) WITHIN GROUP (ORDER BY cache_write) AS cache_write_median,
    percentile_cont(0.8) WITHIN GROUP (ORDER BY cache_write) AS cache_write_p80,
    percentile_cont(0.5) WITHIN GROUP (ORDER BY wall_seconds) AS wall_seconds_median,
    percentile_cont(0.8) WITHIN GROUP (ORDER BY wall_seconds) AS wall_seconds_p80,
    percentile_cont(0.5) WITHIN GROUP (ORDER BY tokens) AS tokens_median,
    percentile_cont(0.8) WITHIN GROUP (ORDER BY tokens) AS tokens_p80,
    percentile_cont(0.5) WITHIN GROUP (ORDER BY real_usd) AS real_usd_median,
    percentile_cont(0.8) WITHIN GROUP (ORDER BY real_usd) AS real_usd_p80,
    percentile_cont(0.5) WITHIN GROUP (ORDER BY notional_usd) AS notional_usd_median,
    percentile_cont(0.8) WITHIN GROUP (ORDER BY notional_usd) AS notional_usd_p80,
    sum(real_usd) AS real_usd_sum, sum(notional_usd) AS notional_usd_sum
  FROM samples GROUP BY step_id, provider, model, effort
), rollup AS (
  SELECT step_id, count(*) AS attributed_n,
    count(*) FILTER (WHERE direct AND success) AS n,
    count(tokens) FILTER (WHERE direct AND success) AS token_n,
    sum(tokens) FILTER (WHERE direct AND success) AS tokens,
    sum(real_usd) FILTER (WHERE direct AND success) AS real_usd,
    sum(notional_usd) FILTER (WHERE direct AND success) AS notional_usd,
    count(*) FILTER (WHERE direct AND success AND real_usd IS NULL AND notional_usd IS NULL) AS unpriced_n,
    count(*) FILTER (WHERE direct AND NOT success) AS excluded_n,
    count(*) FILTER (WHERE direct AND NOT current_run) AS superseded_n,
    count(*) FILTER (WHERE direct AND current_run AND NOT success) AS failed_partial_n,
    sum(real_usd) FILTER (WHERE direct AND NOT success) AS excluded_real_usd,
    sum(notional_usd) FILTER (WHERE direct AND NOT success) AS excluded_notional_usd,
    count(*) FILTER (WHERE direct AND NOT success AND real_usd IS NULL AND notional_usd IS NULL) AS excluded_unpriced_n,
    count(*) FILTER (WHERE NOT direct AND current_run) AS recap_n,
    sum(real_usd) FILTER (WHERE NOT direct AND current_run) AS recap_real_usd,
    sum(notional_usd) FILTER (WHERE NOT direct AND current_run) AS recap_notional_usd,
    count(*) FILTER (WHERE NOT direct AND current_run AND real_usd IS NULL AND notional_usd IS NULL) AS recap_unpriced_n,
    count(*) FILTER (WHERE NOT direct AND NOT current_run) AS superseded_recap_n,
    count(*) FILTER (WHERE direct AND success AND effort_unrecorded) AS effort_unrecorded_n,
    count(*) FILTER (WHERE direct AND success AND model = 'unknown') AS model_unknown_n,
    count(*) FILTER (WHERE direct AND success AND (effort_unrecorded OR model = 'unknown')) AS either_unknown_n,
    count(*) FILTER (WHERE direct AND effort_unrecorded) AS all_effort_unrecorded_n,
    count(*) FILTER (WHERE direct AND model = 'unknown') AS all_model_unknown_n,
    count(*) FILTER (WHERE direct AND success AND mode = 'agent_mining') AS mining_n,
    count(*) FILTER (WHERE direct AND success AND mode = 'dag_parallel') AS dag_n,
    count(*) FILTER (WHERE direct AND success AND provider = 'unknown') AS provider_unknown_n
  FROM base GROUP BY step_id
), task_repeats AS (
  SELECT step_id, task_id, count(*) FILTER (WHERE success) AS n,
    count(*) AS all_n FROM base WHERE direct GROUP BY step_id, task_id
), repeats AS (
  SELECT step_id, count(*) FILTER (WHERE n > 0) AS tasks,
    percentile_cont(0.5) WITHIN GROUP (ORDER BY n) FILTER (WHERE n > 0) AS median,
    percentile_cont(0.8) WITHIN GROUP (ORDER BY n) FILTER (WHERE n > 0) AS p80,
    max(n) AS max, count(*) AS all_tasks,
    percentile_cont(0.5) WITHIN GROUP (ORDER BY all_n) AS all_median,
    percentile_cont(0.8) WITHIN GROUP (ORDER BY all_n) AS all_p80,
    max(all_n) AS all_max
  FROM task_repeats GROUP BY step_id
), matrix AS (
  SELECT *, tokens_median::numeric * 2 * 1.2 AS budget_tokens,
    tokens_median::numeric * 2.2 AS literal_third_run_budget,
    model <> 'unknown' AND effort <> 'unrecorded' AND effort NOT LIKE '%/dropped'
      AND provider <> 'unknown' AS identifiable
  FROM groups WHERE step_id IN (
    '01-env-detect', '06_5-agent-discovery', '08-knowledge-acquisition',
    '09_5-skill-generation', '10_8-plan-build', '01-plan-build', '00-triage',
    '04-phase-0b-pre-planning', '07-phase-2-implement', '08c-code-review', '10-gate-3-commit'
  )
), check_statistics AS (
  -- Literal SQL expansion of /steps' stepRows aggregation:
  -- modules/statistics/src/routes.ts:1148-1187 and stats-server/cost.ts:34-48,88-102.
  -- allUsers=true, no repository/class/provider facets; 30 UTC days on started_at.
  -- No success predicate: statistics intentionally retains failed/partial runs.
  SELECT s.step_id, count(*)::int AS invocations,
    coalesce(sum(greatest(0, extract(epoch FROM (c.ended_at - c.started_at)) * 1000)), 0)::double precision AS agent_ms,
    coalesce(sum(CASE WHEN c.cost IS NOT NULL THEN
      CASE WHEN c.cost ->> 'billable' = 'true' THEN coalesce((c.cost ->> 'costUsd')::numeric, 0) ELSE 0 END
      WHEN p.name::text IN ('claude-code','codex','gemini','grok') AND p.auth_mode = 'api_key'
        THEN coalesce((c.token_usage ->> 'costUsd')::numeric, 0) ELSE 0 END), 0)::double precision AS real_usd,
    coalesce(sum(CASE WHEN c.cost IS NOT NULL THEN
      CASE WHEN c.cost ->> 'billable' = 'false' AND c.cost ->> 'source' <> 'none'
        THEN coalesce((c.cost ->> 'costUsd')::numeric, 0) ELSE 0 END
      WHEN p.name::text IN ('claude-code','codex','gemini','grok') AND p.auth_mode = 'subscription'
        THEN coalesce((c.token_usage ->> 'costUsd')::numeric, 0) ELSE 0 END), 0)::double precision AS notional_usd,
    count(*) FILTER (WHERE c.cost ->> 'source' = 'none')::int AS unpriced_invocations,
    count(DISTINCT c.task_id)::int AS task_count
  FROM cli_invocations c
  INNER JOIN tasks t ON t.id = c.task_id
  INNER JOIN task_steps s ON s.id = coalesce(c.task_step_id, c.summary_for_step_id)
  LEFT JOIN cli_providers p ON p.id = c.cli_provider_id
  WHERE c.superseded_at IS NULL
    AND (c.task_step_id IS NOT NULL OR c.summary_for_step_id IS NOT NULL)
    AND c.started_at >= timestamp '2026-11-15' AND c.started_at < timestamp '2026-12-15'
  GROUP BY s.step_id
), check_partition AS (
  SELECT step_id,
    count(*) FILTER (WHERE direct AND success) AS sample_n,
    sum(real_usd) FILTER (WHERE direct AND success) AS sample_real_usd,
    sum(notional_usd) FILTER (WHERE direct AND success) AS sample_notional_usd,
    count(*) FILTER (WHERE NOT direct) AS recap_n,
    sum(real_usd) FILTER (WHERE NOT direct) AS recap_real_usd,
    sum(notional_usd) FILTER (WHERE NOT direct) AS recap_notional_usd,
    count(*) FILTER (WHERE direct AND NOT success) AS excluded_n,
    sum(real_usd) FILTER (WHERE direct AND NOT success) AS excluded_real_usd,
    sum(notional_usd) FILTER (WHERE direct AND NOT success) AS excluded_notional_usd
  FROM base WHERE current_run
    AND started_at >= timestamp '2026-11-15' AND started_at < timestamp '2026-12-15'
  GROUP BY step_id
)
SELECT jsonb_build_object(
  'counts', (SELECT jsonb_build_object(
    'attributed_joined', count(*), 'steps', count(DISTINCT step_id),
    'success_samples', count(*) FILTER (WHERE direct AND success),
    'sample_tokens_known', count(tokens) FILTER (WHERE direct AND success),
    'sample_output_unknown', count(*) FILTER (WHERE direct AND success AND output_tokens IS NULL),
    'sample_wall_unknown', count(*) FILTER (WHERE direct AND success AND wall_seconds IS NULL),
    'excluded_direct', count(*) FILTER (WHERE direct AND NOT success),
    'failed_partial_direct', count(*) FILTER (WHERE direct AND current_run AND NOT success),
    'superseded_direct', count(*) FILTER (WHERE direct AND NOT current_run),
    'recaps', count(*) FILTER (WHERE NOT direct AND current_run),
    'superseded_recaps', count(*) FILTER (WHERE NOT direct AND NOT current_run),
    'first_sample_started_utc', min(started_at) FILTER (WHERE direct AND success),
    'last_sample_started_utc', max(started_at) FILTER (WHERE direct AND success),
    'sample_tokens', sum(tokens) FILTER (WHERE direct AND success),
    'sample_real_usd', sum(real_usd) FILTER (WHERE direct AND success),
    'sample_notional_usd', sum(notional_usd) FILTER (WHERE direct AND success)
  ) FROM base),
  'groups', (SELECT jsonb_agg(to_jsonb(g) ORDER BY total_tokens DESC NULLS LAST, step_id, provider, model, effort) FROM groups g),
  'rollup', (SELECT jsonb_agg(to_jsonb(r) ORDER BY tokens DESC NULLS LAST, step_id) FROM rollup r),
  'repeats', (SELECT jsonb_agg(to_jsonb(r) ORDER BY step_id) FROM repeats r),
  'matrix', (SELECT jsonb_agg(to_jsonb(m) ORDER BY budget_tokens DESC NULLS LAST, step_id, provider, model, effort) FROM matrix m),
  'checks', (SELECT jsonb_agg(to_jsonb(s) || jsonb_build_object('partition', to_jsonb(p)) ORDER BY s.step_id)
    FROM check_statistics s JOIN check_partition p USING (step_id))
);

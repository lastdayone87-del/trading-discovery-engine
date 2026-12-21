-- Migration 219: query lifecycle state machine + per-arm result counters.
--
-- Adds explicit lifecycle state to query_library (NEVER_RUN / EXPLORING /
-- MATURE_PRODUCTIVE / MATURE_WEAK / DORMANT / REPROBE / RETIRED_EXHAUSTED),
-- per-arm explored-result counters (provider-invariant evidence: results,
-- not pages — official pages carry 50 results, InnerTube 20), and the
-- lifecycle-v2 selector switch (live at deploy; thresholds validated
-- against historical data in the accompanying PR).
--
-- Backfill is deliberately conservative: never-run queries are NEVER_RUN,
-- queries with saturation-proven dormancy (generation_metadata saturation
-- state='DORMANT') are DORMANT — unrelated legacy next_eligible_at /
-- novelty cooldowns are NOT lifecycle dormancy and backfill EXPLORING —
-- everything else starts EXPLORING. MATURE_* assignment happens through
-- the saturation sweep once coverage evidence exists, never by fiat here.

ALTER TABLE query_library
  ADD COLUMN IF NOT EXISTS lifecycle_state TEXT NOT NULL DEFAULT 'EXPLORING'
    CHECK (lifecycle_state IN ('NEVER_RUN','EXPLORING','MATURE_PRODUCTIVE','MATURE_WEAK','DORMANT','REPROBE','RETIRED_EXHAUSTED')),
  ADD COLUMN IF NOT EXISTS state_changed_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  ADD COLUMN IF NOT EXISTS reprobe_count INT NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS last_reprobe_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS dormancy_cycles INT NOT NULL DEFAULT 0;

ALTER TABLE query_discovery_arms
  ADD COLUMN IF NOT EXISTS results_explored BIGINT NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS pages_explored INT NOT NULL DEFAULT 0;

ALTER TABLE query_discovery_arm_runs
  ADD COLUMN IF NOT EXISTS results_explored BIGINT NOT NULL DEFAULT 0;

-- Backfill per-run results from page observations (results are counted
-- from raw_result_count so evidence is provider-invariant), including
-- novelty-unmeasured runs (their volume is real even when novelty failed).
UPDATE query_discovery_arm_runs ar
   SET results_explored = COALESCE((
         SELECT SUM(o.raw_result_count)
           FROM autonomous_query_page_observations o
          WHERE o.query_run_id = ar.query_run_id), 0);

-- Backfill per-arm counters FROM the per-run ledger the writer aggregates
-- (query_discovery_arm_runs), so the migrated values match writer semantics
-- exactly: results sum over all recorded runs; pages sum over
-- novelty-observed runs only.
UPDATE query_discovery_arms a
   SET results_explored = COALESCE((
         SELECT SUM(ar.results_explored)
           FROM query_discovery_arm_runs ar
           JOIN query_runs r ON r.id = ar.query_run_id
          WHERE ar.query_id = a.query_id
            AND r.retrieval_lane = a.retrieval_lane
            AND r.search_ordering = a.search_ordering), 0),
       pages_explored = COALESCE((
         SELECT SUM(COALESCE(r.pages_completed,0))
           FROM query_discovery_arm_runs ar
           JOIN query_runs r ON r.id = ar.query_run_id
          WHERE ar.query_id = a.query_id
            AND r.retrieval_lane = a.retrieval_lane
            AND r.search_ordering = a.search_ordering
            AND ar.novelty_observed = true), 0);

-- Initial lifecycle states from existing durable evidence only.
-- DORMANT requires saturation provenance (generation_metadata saturation
-- state): a future next_eligible_at alone is also set by unrelated legacy
-- cooldowns, and marking those DORMANT would route them into the
-- reprobe→retire path on expiry instead of normal scheduling.
UPDATE query_library
   SET lifecycle_state = CASE
         WHEN times_executed = 0 THEN 'NEVER_RUN'
         WHEN generation_metadata->'saturation'->>'state' = 'DORMANT' THEN 'DORMANT'
         ELSE 'EXPLORING'
       END,
       state_changed_at = now()
 WHERE status = 'ACTIVE';

-- Enable lifecycle v2 on first deploy only: DO NOTHING preserves a later
-- operator-set 'false' (kill-switch) across migration re-runs. Rollback
-- lever remains the setting itself; there is no shadow phase by design.
INSERT INTO app_settings(setting_key, setting_value) VALUES
  ('query_lifecycle_v2_enabled', 'true')
ON CONFLICT(setting_key) DO NOTHING;

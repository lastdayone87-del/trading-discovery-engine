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
-- queries inside an existing novelty/next-eligible dormancy are DORMANT,
-- everything else starts EXPLORING. MATURE_* assignment happens through
-- the saturation sweep once coverage evidence exists, never by fiat here.

ALTER TABLE query_library
  ADD COLUMN IF NOT EXISTS lifecycle_state TEXT NOT NULL DEFAULT 'EXPLORING',
  ADD COLUMN IF NOT EXISTS state_changed_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  ADD COLUMN IF NOT EXISTS reprobe_count INT NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS last_reprobe_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS dormancy_cycles INT NOT NULL DEFAULT 0;

ALTER TABLE query_discovery_arms
  ADD COLUMN IF NOT EXISTS results_explored BIGINT NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS pages_explored INT NOT NULL DEFAULT 0;

ALTER TABLE query_discovery_arm_runs
  ADD COLUMN IF NOT EXISTS results_explored BIGINT NOT NULL DEFAULT 0;

-- Backfill per-arm counters from page observations (results are counted
-- from raw_result_count so evidence is provider-invariant). Only runs the
-- arm writer would count (novelty-observed) are included, matching the
-- writer's aggregate semantics exactly — no inflated GREATEST-preserved values.
UPDATE query_discovery_arms a
   SET results_explored = COALESCE((
         SELECT SUM(o.raw_result_count)
           FROM autonomous_query_page_observations o
           JOIN query_runs r ON r.id = o.query_run_id
          WHERE r.query_id = a.query_id
            AND r.retrieval_lane = a.retrieval_lane
            AND r.search_ordering = a.search_ordering
            AND EXISTS (SELECT 1 FROM autonomous_query_page_observations n
                         WHERE n.query_run_id = r.id AND n.novelty IS NOT NULL)), 0),
       pages_explored = COALESCE((
         SELECT COUNT(*)
           FROM autonomous_query_page_observations o
           JOIN query_runs r ON r.id = o.query_run_id
          WHERE r.query_id = a.query_id
            AND r.retrieval_lane = a.retrieval_lane
            AND r.search_ordering = a.search_ordering
            AND EXISTS (SELECT 1 FROM autonomous_query_page_observations n
                         WHERE n.query_run_id = r.id AND n.novelty IS NOT NULL)), 0);

UPDATE query_discovery_arm_runs ar
   SET results_explored = COALESCE((
         SELECT SUM(o.raw_result_count)
           FROM autonomous_query_page_observations o
          WHERE o.query_run_id = ar.query_run_id), 0)
 WHERE EXISTS (SELECT 1 FROM autonomous_query_page_observations n
                WHERE n.query_run_id = ar.query_run_id AND n.novelty IS NOT NULL);

-- Initial lifecycle states from existing durable evidence only.
UPDATE query_library
   SET lifecycle_state = CASE
         WHEN times_executed = 0 THEN 'NEVER_RUN'
         WHEN novelty_cooldown_until > now() OR next_eligible_at > now() THEN 'DORMANT'
         ELSE 'EXPLORING'
       END,
       state_changed_at = now()
 WHERE status = 'ACTIVE';

INSERT INTO app_settings(setting_key, setting_value) VALUES
  ('query_lifecycle_v2_enabled', 'true')
ON CONFLICT(setting_key) DO UPDATE SET setting_value = EXCLUDED.setting_value;

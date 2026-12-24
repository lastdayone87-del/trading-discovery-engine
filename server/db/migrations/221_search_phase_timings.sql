-- Migration 221: persist per-phase wall-time breakdown for SEARCH pages.
-- Observability only: additive nullable JSONB; existing rows remain valid.

ALTER TABLE autonomous_query_page_observations
  ADD COLUMN IF NOT EXISTS phase_timings_ms JSONB;

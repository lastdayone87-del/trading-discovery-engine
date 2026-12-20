-- Migration 221: enable extracted-term query discovery collection.
--
-- The extracted-candidate ledger (extracted_query_candidates) has never
-- filled in production because collection is gated by this setting at the
-- writer (deterministic candidates from creator titles/descriptions plus
-- the AI extraction "queries" field). Enabling it starts collection as a
-- separately measured cohort: promoted rows carry the EXTRACTED_STANDALONE
-- template so page-1 yield can be compared against autocomplete/LLM cohorts
-- before any scaling decision. Existing selection paths already filter
-- extracted rows out while disabled; with this on, they enter the normal
-- governed admission/selection flow.

INSERT INTO app_settings(setting_key, setting_value) VALUES
  ('extracted_query_discovery_enabled', 'true')
ON CONFLICT(setting_key) DO UPDATE SET setting_value = EXCLUDED.setting_value;

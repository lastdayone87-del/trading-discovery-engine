-- Migration 220: official search page size 25 -> 50 results.
--
-- search.list costs a flat 100 quota units per call regardless of
-- maxResults, so 50/page covers the same ~500-result token universe in
-- half the calls. Pagination evidence thresholds in the coordinated
-- redesign are denominated in RESULTS explored (provider-invariant:
-- official 50/page, InnerTube 20/page), so this change does not alter
-- evidence semantics — only page boundaries move.

INSERT INTO app_settings(setting_key, setting_value) VALUES
  ('youtube_discovery_max_results', '50')
ON CONFLICT(setting_key) DO UPDATE SET setting_value = EXCLUDED.setting_value
 WHERE app_settings.setting_value = '25';

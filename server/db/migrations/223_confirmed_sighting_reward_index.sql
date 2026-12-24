-- Migration 223: partial index for confirmed sighting reward counts.
--
-- Query selection and per-run reward compute COUNT(DISTINCT channel_id) over
-- persisted, new, confirmed sightings. Indexing only that confirmed subset
-- keeps the per-run probes tiny and avoids touching every sighting in a run.
--
-- The runner builds this index CONCURRENTLY before the transactional loop
-- (ensureConfirmedSightingRewardIndex); this file only adopts a valid index or
-- verifies an empty confirmed set, mirroring migrations 170/214/215/222.
SET LOCAL lock_timeout = '10s';

DO $$
DECLARE
  index_oid oid;
  index_valid boolean;
  index_ready boolean;
BEGIN
  SELECT c.oid, i.indisvalid, i.indisready
    INTO index_oid, index_valid, index_ready
    FROM pg_class c
    JOIN pg_index i ON i.indexrelid = c.oid
   WHERE c.oid = to_regclass('public.idx_channel_sightings_confirmed_reward');

  IF index_oid IS NOT NULL THEN
    IF NOT index_valid OR NOT index_ready THEN
      RAISE EXCEPTION 'idx_channel_sightings_confirmed_reward exists but is not valid/ready; rebuild it CONCURRENTLY out-of-band before applying migration 223';
    END IF;
    -- Verify the complete structural definition, not just a predicate
    -- substring: target table, method, uniqueness, key columns, and the full
    -- partial predicate for the confirmed reward slice.
    IF NOT EXISTS (
      SELECT 1
        FROM pg_index i
        JOIN pg_class ic ON ic.oid = i.indexrelid
        JOIN pg_am am ON am.oid = ic.relam
       WHERE i.indexrelid = index_oid
         AND i.indrelid = 'public.channel_sightings'::regclass
         AND NOT i.indisunique
         AND am.amname = 'btree'
         AND i.indnkeyatts = 2
         AND i.indnatts = 2
         AND pg_get_expr(i.indpred, i.indrelid) = '(persisted AND (NOT was_known) AND (country_outcome = ANY (ARRAY[''CONFIRMED''::text, ''LIKELY''::text])) AND (funnel_outcome = ''TRADING_CONFIRMED''::text))'
         AND ARRAY(
               SELECT pg_get_indexdef(i.indexrelid, k, true)
                 FROM generate_series(1, i.indnatts) k
                ORDER BY k
             ) = ARRAY['query_run_id', 'channel_id']
    ) THEN
      RAISE EXCEPTION 'idx_channel_sightings_confirmed_reward exists with an unexpected definition; rebuild it CONCURRENTLY out-of-band before applying migration 223';
    END IF;
  END IF;

  IF index_oid IS NULL THEN
    IF EXISTS (
      SELECT 1 FROM public.channel_sightings
       WHERE persisted AND NOT was_known
         AND country_outcome IN ('CONFIRMED','LIKELY')
         AND funnel_outcome = 'TRADING_CONFIRMED'
       LIMIT 1
    ) THEN
      RAISE EXCEPTION 'confirmed sightings exist and idx_channel_sightings_confirmed_reward is absent; create it CONCURRENTLY out-of-band before applying migration 223';
    END IF;
    CREATE INDEX IF NOT EXISTS idx_channel_sightings_confirmed_reward
      ON public.channel_sightings (query_run_id, channel_id)
      WHERE persisted AND NOT was_known
        AND country_outcome IN ('CONFIRMED','LIKELY')
        AND funnel_outcome = 'TRADING_CONFIRMED';
  END IF;
END $$;

-- Migration 225: adjudicator deferral partial index on jobs.
--
-- Supports the reversed getAdjudicatorDeferralMetrics resolved-count query,
-- replacing a Parallel Seq Scan over all channels plus per-row jobs JSONB
-- probes with a tiny partial index lookup over deferred jobs joined by
-- channels_pkey.
--
-- Locking safety mirrors migrations 170/214/215/222/223/224: the runner's
-- pre-migration helper (ensureJobsAdjudicatorDeferralIndex) builds this index
-- CONCURRENTLY before the transactional loop; this file only adopts a valid
-- index or verifies an empty matching set, and fails closed otherwise.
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
   WHERE c.oid = to_regclass('public.idx_jobs_adjudicator_deferral_channel');

  IF index_oid IS NOT NULL THEN
    IF NOT index_valid OR NOT index_ready THEN
      RAISE EXCEPTION 'idx_jobs_adjudicator_deferral_channel exists but is not valid/ready; rebuild it CONCURRENTLY out-of-band before applying migration 225';
    END IF;
    IF NOT EXISTS (
      SELECT 1
        FROM pg_index i
        JOIN pg_class ic ON ic.oid = i.indexrelid
        JOIN pg_am am ON am.oid = ic.relam
       WHERE i.indexrelid = index_oid
         AND i.indrelid = 'public.jobs'::regclass
         AND NOT i.indisunique
         AND am.amname = 'btree'
         AND i.indnkeyatts = 1
         AND i.indnatts = 1
         AND pg_get_expr(i.indpred, i.indrelid) = '(((payload ->> ''adjudicatorDeferralReason''::text) IS NOT NULL) AND ((payload ->> ''channelId''::text) IS NOT NULL))'
         AND ARRAY(
               SELECT pg_get_indexdef(i.indexrelid, k, true)
                 FROM generate_series(1, i.indnatts) k
                ORDER BY k
             ) = ARRAY['(payload ->> ''channelId''::text)']
    ) THEN
      RAISE EXCEPTION 'idx_jobs_adjudicator_deferral_channel exists with an unexpected definition; rebuild it CONCURRENTLY out-of-band before applying migration 225';
    END IF;
  END IF;

  IF index_oid IS NULL THEN
    IF EXISTS (
      SELECT 1 FROM public.jobs
       WHERE (payload->>'adjudicatorDeferralReason') IS NOT NULL
         AND (payload->>'channelId') IS NOT NULL
       LIMIT 1
    ) THEN
      RAISE EXCEPTION 'adjudicator-deferred jobs exist and idx_jobs_adjudicator_deferral_channel is absent; create it CONCURRENTLY out-of-band before applying migration 225';
    END IF;
    CREATE INDEX IF NOT EXISTS idx_jobs_adjudicator_deferral_channel
      ON public.jobs ((payload->>'channelId'))
      WHERE (payload->>'adjudicatorDeferralReason') IS NOT NULL
        AND (payload->>'channelId') IS NOT NULL;
  END IF;
END $$;

-- Migration 224: active job channel/type partial index.
--
-- Supports batched and per-channel active-job lookups on Stage 1 search pages
-- (getActiveJobsForChannels, hasActiveAdmissionJob, hasActiveClassificationJob,
-- and hasActiveEnrichmentJob). Previously those queries had no active-job index
-- keyed by payload->>'channelId', causing repeated scans across PENDING
-- VERIFY_CHANNEL_ADMISSION / CLASSIFY_DISCOVERED_CHANNEL / ENRICH_CHANNEL rows.
--
-- Locking safety mirrors migrations 170/214/215/222: the runner's
-- pre-migration helper (ensureActiveChannelTypeIndex) builds this index
-- CONCURRENTLY before the transactional loop; this file only adopts a valid
-- index or verifies an empty live set, and fails closed otherwise.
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
   WHERE c.oid = to_regclass('public.idx_jobs_active_channel_type');

  IF index_oid IS NOT NULL THEN
    IF NOT index_valid OR NOT index_ready THEN
      RAISE EXCEPTION 'idx_jobs_active_channel_type exists but is not valid/ready; rebuild it CONCURRENTLY out-of-band before applying migration 224';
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
         AND i.indnkeyatts = 2
         AND i.indnatts = 2
         AND pg_get_expr(i.indpred, i.indrelid) = '((status = ANY (ARRAY[''PENDING''::text, ''PROCESSING''::text])) AND ((payload ->> ''channelId''::text) IS NOT NULL))'
         AND ARRAY(
               SELECT pg_get_indexdef(i.indexrelid, k, true)
                 FROM generate_series(1, i.indnatts) k
                ORDER BY k
             ) = ARRAY['(payload ->> ''channelId''::text)', 'type']
    ) THEN
      RAISE EXCEPTION 'idx_jobs_active_channel_type exists with an unexpected definition; rebuild it CONCURRENTLY out-of-band before applying migration 224';
    END IF;
  END IF;

  IF index_oid IS NULL THEN
    IF EXISTS (
      SELECT 1 FROM public.jobs
       WHERE status IN ('PENDING','PROCESSING')
         AND (payload->>'channelId') IS NOT NULL
       LIMIT 1
    ) THEN
      RAISE EXCEPTION 'active channel jobs exist and idx_jobs_active_channel_type is absent; create it CONCURRENTLY out-of-band before applying migration 224';
    END IF;
    CREATE INDEX IF NOT EXISTS idx_jobs_active_channel_type
      ON public.jobs ((payload->>'channelId'), type)
      WHERE status IN ('PENDING','PROCESSING')
        AND (payload->>'channelId') IS NOT NULL;
  END IF;
END $$;

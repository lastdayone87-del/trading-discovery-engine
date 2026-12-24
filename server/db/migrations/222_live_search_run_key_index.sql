-- Migration 222: live search-run key index.
--
-- Supports the getActiveQueryRunQueryIds selector gate. Previously the query
-- probed the pending queue once per active query run, rescanning every pending
-- job and taking 15s+ on production. The partial expression index lets the
-- selector materialize the handful of live search-run keys in one index scan.
--
-- Locking safety mirrors migrations 170/214/215: the runner's pre-migration
-- helper (ensureLiveSearchRunKeyIndex) builds this index CONCURRENTLY before the
-- transactional loop; this file only adopts a valid index or verifies an empty
-- live set, and fails closed otherwise.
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
   WHERE c.oid = to_regclass('public.idx_jobs_live_search_run_keys');

  IF index_oid IS NOT NULL THEN
    IF NOT index_valid OR NOT index_ready THEN
      RAISE EXCEPTION 'idx_jobs_live_search_run_keys exists but is not valid/ready; rebuild it CONCURRENTLY out-of-band before applying migration 222';
    END IF;
    -- Verify the complete structural definition, not just the index name or
    -- one expression substring: target table, method, uniqueness, key/include
    -- columns, and the full partial predicate.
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
         AND i.indnatts = 3
         AND pg_get_expr(i.indpred, i.indrelid) = '((status = ANY (ARRAY[''PENDING''::text, ''PROCESSING''::text])) AND (idempotency_key ~~ ''search-run:%''::text))'
         AND ARRAY(
               SELECT pg_get_indexdef(i.indexrelid, k, true)
                 FROM generate_series(1, i.indnatts) k
                ORDER BY k
             ) = ARRAY['split_part(idempotency_key, '':''::text, 2)', 'id', 'idempotency_key']
    ) THEN
      RAISE EXCEPTION 'idx_jobs_live_search_run_keys exists with an unexpected definition; rebuild it CONCURRENTLY out-of-band before applying migration 222';
    END IF;
  END IF;

  IF index_oid IS NULL THEN
    IF EXISTS (
      SELECT 1 FROM public.jobs
       WHERE status IN ('PENDING','PROCESSING')
         AND idempotency_key LIKE 'search-run:%'
       LIMIT 1
    ) THEN
      RAISE EXCEPTION 'live search-run jobs exist and idx_jobs_live_search_run_keys is absent; create it CONCURRENTLY out-of-band before applying migration 222';
    END IF;
    CREATE INDEX IF NOT EXISTS idx_jobs_live_search_run_keys
      ON public.jobs (split_part(idempotency_key, ':', 2), id) INCLUDE (idempotency_key)
      WHERE status IN ('PENDING','PROCESSING') AND idempotency_key LIKE 'search-run:%';
  END IF;
END $$;

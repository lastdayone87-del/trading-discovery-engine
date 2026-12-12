-- Migration 215: terminal-jobs retention index.
--
-- Supports the hourly batched prune of COMPLETED/FAILED jobs older than
-- 30 days (operational maintenance retention sweep). The prune predicate
-- (status terminal + completed_at horizon) must never touch PENDING,
-- PROCESSING, or otherwise retryable/claimed work.
--
-- Locking safety mirrors migrations 170/214: the runner's pre-migration
-- helper (ensureTerminalJobsRetentionIndex) builds this index
-- CONCURRENTLY before the transactional loop; this file only adopts a
-- valid index or verifies an empty table, and fails closed otherwise.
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
   WHERE c.oid = to_regclass('public.idx_jobs_terminal_completed_at');

  IF index_oid IS NOT NULL AND (NOT index_valid OR NOT index_ready) THEN
    RAISE EXCEPTION 'idx_jobs_terminal_completed_at exists but is not valid/ready; rebuild it CONCURRENTLY out-of-band before applying migration 215';
  END IF;

  IF index_oid IS NOT NULL AND pg_get_indexdef(index_oid) NOT ILIKE '%coalesce(completed_at, updated_at)%' THEN
    RAISE EXCEPTION 'idx_jobs_terminal_completed_at exists with an unexpected definition; rebuild it CONCURRENTLY out-of-band before applying migration 215';
  END IF;

  IF index_oid IS NULL THEN
    IF EXISTS (SELECT 1 FROM public.jobs WHERE status IN ('COMPLETED','FAILED') AND completed_at IS NOT NULL LIMIT 1) THEN
      RAISE EXCEPTION 'jobs has terminal rows and idx_jobs_terminal_completed_at is absent; create it CONCURRENTLY out-of-band before applying migration 215';
    END IF;
    CREATE INDEX IF NOT EXISTS idx_jobs_terminal_completed_at
      ON public.jobs ((COALESCE(completed_at, updated_at))) WHERE status IN ('COMPLETED','FAILED');
  END IF;
END $$;

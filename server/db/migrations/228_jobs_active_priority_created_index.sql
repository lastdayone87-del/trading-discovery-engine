-- Migration 228: partial index supporting the pending/processing job listing query.
--
-- Supports loadQueueStatus() in server/dbCore.ts:
--   SELECT id,type,status,priority,run_after,created_at,last_error
--     FROM jobs
--    WHERE status IN ('PENDING','PROCESSING')
--    ORDER BY priority DESC, created_at ASC
--    LIMIT 100
--
-- Existing indexes cannot satisfy this query:
--   - idx_jobs_pending_queue_age orders by first_enqueued_at and excludes PROCESSING
--   - idx_jobs_status_run_after leads with (status, run_after), forcing a
--     Gather Merge + top-N heapsort across all ~63k PENDING+PROCESSING rows
--   - idx_jobs_discovery_claim and idx_jobs_pending_type_priority_clock lead with type
--
-- Intentionally does NOT INCLUDE last_error or other mutable payload columns
-- so heap updates stay compact and the index remains ~2–3 MB.
--
-- Locking safety mirrors migrations 225/226/227: ensureActivePriorityCreatedIndex()
-- builds this index CONCURRENTLY before opening this transaction (both pre-loop
-- and inside the migration loop for version 228 after earlier migrations commit).
-- This file only adopts a valid/ready index matching the exact definition or
-- creates it on an empty matching set, and fails closed otherwise.
--
-- Rollback (online, non-blocking):
--   To permanently revert, roll back application code / disable migration runs
--   that include 228 BEFORE removing the index (otherwise the next boot with
--   228 in code treats the missing ledger entry as pending and recreates it):
--   DROP INDEX CONCURRENTLY IF EXISTS public.idx_jobs_active_priority_created;
--   DELETE FROM public.schema_migrations WHERE version = 228;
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
   WHERE c.oid = to_regclass('public.idx_jobs_active_priority_created');

  IF index_oid IS NOT NULL THEN
    IF NOT index_valid OR NOT index_ready THEN
      RAISE EXCEPTION 'idx_jobs_active_priority_created exists but is not valid/ready; rebuild it CONCURRENTLY out-of-band before applying migration 228';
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
         AND pg_get_expr(i.indpred, i.indrelid) = '(status = ANY (ARRAY[''PENDING''::text, ''PROCESSING''::text]))'
         AND pg_get_indexdef(i.indexrelid, 1, true) = 'priority'
         AND (i.indoption[0] & 3) = 3
         AND pg_get_indexdef(i.indexrelid, 2, true) = 'created_at'
         AND (i.indoption[1] & 3) = 0
    ) THEN
      RAISE EXCEPTION 'idx_jobs_active_priority_created exists with an unexpected definition; rebuild it CONCURRENTLY out-of-band before applying migration 228';
    END IF;
  ELSE
    IF EXISTS (
      SELECT 1 FROM public.jobs WHERE status IN ('PENDING', 'PROCESSING') LIMIT 1
    ) THEN
      RAISE EXCEPTION 'PENDING/PROCESSING jobs exist and idx_jobs_active_priority_created is absent; create it CONCURRENTLY out-of-band before applying migration 228';
    END IF;
    CREATE INDEX IF NOT EXISTS idx_jobs_active_priority_created
      ON public.jobs (priority DESC, created_at ASC)
      WHERE status IN ('PENDING', 'PROCESSING');
  END IF;
END $$;

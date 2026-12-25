-- Migration 226: type-leading partial claim index on jobs.
--
-- Supports claimNextJob with ACQUISITION_JOB_CLOCK_V2_ENABLED=true
-- (ORDER BY priority DESC, first_enqueued_at ASC) scoped to a job type without
-- scanning past tens of thousands of higher-priority unrelated PENDING rows in
-- idx_jobs_pending_queue_age.
--
-- Intentionally does NOT create a legacy created_at index while production
-- runs ACQUISITION_JOB_CLOCK_V2_ENABLED=true.
--
-- Locking safety mirrors migrations 170/214/215/222/223/224/225: the runner's
-- pre-migration helper (ensurePendingTypePriorityClockIndex) builds this index
-- CONCURRENTLY before the transactional loop; this file only adopts a valid
-- index or verifies an empty PENDING set, and fails closed otherwise.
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
   WHERE c.oid = to_regclass('public.idx_jobs_pending_type_priority_clock');

  IF index_oid IS NOT NULL THEN
    IF NOT index_valid OR NOT index_ready THEN
      RAISE EXCEPTION 'idx_jobs_pending_type_priority_clock exists but is not valid/ready; rebuild it CONCURRENTLY out-of-band before applying migration 226';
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
         AND i.indnkeyatts = 3
         AND i.indnatts = 3
         AND pg_get_expr(i.indpred, i.indrelid) = '(status = ''PENDING''::text)'
         AND pg_get_indexdef(i.indexrelid, 1, true) = 'type'
         AND pg_get_indexdef(i.indexrelid, 2, true) = 'priority'
         AND (i.indoption[1] & 1) = 1
         AND pg_get_indexdef(i.indexrelid, 3, true) = 'first_enqueued_at'
         AND (i.indoption[2] & 3) = 0
    ) THEN
      RAISE EXCEPTION 'idx_jobs_pending_type_priority_clock exists with an unexpected definition; rebuild it CONCURRENTLY out-of-band before applying migration 226';
    END IF;
  END IF;

  IF index_oid IS NULL THEN
    IF EXISTS (
      SELECT 1 FROM public.jobs WHERE status = 'PENDING' LIMIT 1
    ) THEN
      RAISE EXCEPTION 'PENDING jobs exist and idx_jobs_pending_type_priority_clock is absent; create it CONCURRENTLY out-of-band before applying migration 226';
    END IF;
    CREATE INDEX IF NOT EXISTS idx_jobs_pending_type_priority_clock
      ON public.jobs (type, priority DESC, first_enqueued_at ASC)
      WHERE status = 'PENDING';
  END IF;
END $$;

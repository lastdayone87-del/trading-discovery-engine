-- Migration 227: time-window indexes on job_attempts for throughput diagnostics.
--
-- Supports the existing 6-hour OR predicate in enrichmentBacklogDiagnostics.ts:
--   (ja.started_at >= now() - interval '6 hours'
--    OR ja.finished_at >= now() - interval '6 hours')
-- allowing PostgreSQL 18 to use BitmapOr across both indexes instead of a
-- Parallel Seq Scan over historical job_attempts. Intentionally keeps the
-- existing OR query (no UNION rewrite).
--
-- Locking safety mirrors migrations 170/214/215/222/223/224/225/226: the
-- runner's helper (ensureJobAttemptsTimeWindowIndexes) builds both indexes
-- CONCURRENTLY before opening this transaction (both pre-loop and inside the
-- migration loop for version 227 after earlier migrations commit). This file
-- only adopts valid/ready indexes matching the exact definition or creates
-- them on an empty job_attempts table, and fails closed otherwise.
--
-- Rollback (online, non-blocking):
--   To permanently revert, roll back application code / disable migration runs
--   that include 227 BEFORE removing the indexes (otherwise the next boot with
--   227 in code treats the missing ledger entry as pending and recreates them):
--   DROP INDEX CONCURRENTLY IF EXISTS public.idx_job_attempts_started_at;
--   DROP INDEX CONCURRENTLY IF EXISTS public.idx_job_attempts_finished_at;
--   DELETE FROM public.schema_migrations WHERE version = 227;
SET LOCAL lock_timeout = '10s';

DO $$
DECLARE
  started_oid oid;
  started_valid boolean;
  started_ready boolean;
  finished_oid oid;
  finished_valid boolean;
  finished_ready boolean;
  has_rows boolean;
BEGIN
  SELECT EXISTS (SELECT 1 FROM public.job_attempts LIMIT 1) INTO has_rows;

  -- 1. idx_job_attempts_started_at ON public.job_attempts (started_at)
  SELECT c.oid, i.indisvalid, i.indisready
    INTO started_oid, started_valid, started_ready
    FROM pg_class c
    JOIN pg_index i ON i.indexrelid = c.oid
   WHERE c.oid = to_regclass('public.idx_job_attempts_started_at');

  IF started_oid IS NOT NULL THEN
    IF NOT started_valid OR NOT started_ready THEN
      RAISE EXCEPTION 'idx_job_attempts_started_at exists but is not valid/ready; rebuild it CONCURRENTLY out-of-band before applying migration 227';
    END IF;
    IF NOT EXISTS (
      SELECT 1
        FROM pg_index i
        JOIN pg_class ic ON ic.oid = i.indexrelid
        JOIN pg_am am ON am.oid = ic.relam
       WHERE i.indexrelid = started_oid
         AND i.indrelid = 'public.job_attempts'::regclass
         AND NOT i.indisunique
         AND am.amname = 'btree'
         AND i.indnkeyatts = 1
         AND i.indnatts = 1
         AND i.indpred IS NULL
         AND pg_get_indexdef(i.indexrelid, 1, true) = 'started_at'
         AND (i.indoption[0] & 3) = 0
    ) THEN
      RAISE EXCEPTION 'idx_job_attempts_started_at exists with an unexpected definition; rebuild it CONCURRENTLY out-of-band before applying migration 227';
    END IF;
  ELSE
    IF has_rows THEN
      RAISE EXCEPTION 'job_attempts rows exist and idx_job_attempts_started_at is absent; create it CONCURRENTLY out-of-band before applying migration 227';
    END IF;
    CREATE INDEX IF NOT EXISTS idx_job_attempts_started_at
      ON public.job_attempts (started_at);
  END IF;

  -- 2. idx_job_attempts_finished_at ON public.job_attempts (finished_at) WHERE finished_at IS NOT NULL
  SELECT c.oid, i.indisvalid, i.indisready
    INTO finished_oid, finished_valid, finished_ready
    FROM pg_class c
    JOIN pg_index i ON i.indexrelid = c.oid
   WHERE c.oid = to_regclass('public.idx_job_attempts_finished_at');

  IF finished_oid IS NOT NULL THEN
    IF NOT finished_valid OR NOT finished_ready THEN
      RAISE EXCEPTION 'idx_job_attempts_finished_at exists but is not valid/ready; rebuild it CONCURRENTLY out-of-band before applying migration 227';
    END IF;
    IF NOT EXISTS (
      SELECT 1
        FROM pg_index i
        JOIN pg_class ic ON ic.oid = i.indexrelid
        JOIN pg_am am ON am.oid = ic.relam
       WHERE i.indexrelid = finished_oid
         AND i.indrelid = 'public.job_attempts'::regclass
         AND NOT i.indisunique
         AND am.amname = 'btree'
         AND i.indnkeyatts = 1
         AND i.indnatts = 1
         AND pg_get_expr(i.indpred, i.indrelid) = '(finished_at IS NOT NULL)'
         AND pg_get_indexdef(i.indexrelid, 1, true) = 'finished_at'
         AND (i.indoption[0] & 3) = 0
    ) THEN
      RAISE EXCEPTION 'idx_job_attempts_finished_at exists with an unexpected definition; rebuild it CONCURRENTLY out-of-band before applying migration 227';
    END IF;
  ELSE
    IF has_rows THEN
      RAISE EXCEPTION 'job_attempts rows exist and idx_job_attempts_finished_at is absent; create it CONCURRENTLY out-of-band before applying migration 227';
    END IF;
    CREATE INDEX IF NOT EXISTS idx_job_attempts_finished_at
      ON public.job_attempts (finished_at)
      WHERE finished_at IS NOT NULL;
  END IF;
END $$;

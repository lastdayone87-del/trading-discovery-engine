-- Migration 214: adaptive-scheduler measurement + video-cache indexes.
--
-- Locking safety mirrors migration 170:
-- * Where an index already exists and is valid/ready, the DO block is a
--   catalog no-op.
-- * On a populated database where an index is unexpectedly absent, this
--   migration fails closed instead of holding a write-blocking lock. The
--   runner's pre-migration helper (ensureSearchCapacityIndexes) builds each
--   index with CREATE INDEX CONCURRENTLY before this transactional file runs.
-- * The runner wraps each migration file in BEGIN/COMMIT, so the SQL itself
--   must not request a concurrent build.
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
   WHERE c.oid = to_regclass('public.idx_jobs_search_completed_at');

  IF index_oid IS NOT NULL AND (NOT index_valid OR NOT index_ready) THEN
    RAISE EXCEPTION 'idx_jobs_search_completed_at exists but is not valid/ready; rebuild it CONCURRENTLY out-of-band before applying migration 214';
  END IF;

  IF index_oid IS NULL THEN
    IF EXISTS (SELECT 1 FROM public.jobs WHERE type='SEARCH_YOUTUBE' AND status='COMPLETED' LIMIT 1) THEN
      RAISE EXCEPTION 'jobs has completed SEARCH_YOUTUBE rows and idx_jobs_search_completed_at is absent; create it CONCURRENTLY out-of-band before applying migration 214';
    END IF;
    CREATE INDEX IF NOT EXISTS idx_jobs_search_completed_at
      ON public.jobs (completed_at) WHERE type='SEARCH_YOUTUBE' AND status='COMPLETED';
  END IF;
END $$;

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
   WHERE c.oid = to_regclass('public.idx_jobs_pending_type');

  IF index_oid IS NOT NULL AND (NOT index_valid OR NOT index_ready) THEN
    RAISE EXCEPTION 'idx_jobs_pending_type exists but is not valid/ready; rebuild it CONCURRENTLY out-of-band before applying migration 214';
  END IF;

  IF index_oid IS NULL THEN
    IF EXISTS (SELECT 1 FROM public.jobs WHERE status='PENDING' LIMIT 1) THEN
      RAISE EXCEPTION 'jobs has PENDING rows and idx_jobs_pending_type is absent; create it CONCURRENTLY out-of-band before applying migration 214';
    END IF;
    CREATE INDEX IF NOT EXISTS idx_jobs_pending_type
      ON public.jobs (type) WHERE status='PENDING';
  END IF;
END $$;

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
   WHERE c.oid = to_regclass('public.idx_evidence_docs_video_native');

  IF index_oid IS NOT NULL AND (NOT index_valid OR NOT index_ready) THEN
    RAISE EXCEPTION 'idx_evidence_docs_video_native exists but is not valid/ready; rebuild it CONCURRENTLY out-of-band before applying migration 214';
  END IF;

  IF index_oid IS NULL THEN
    IF EXISTS (SELECT 1 FROM public.evidence_documents WHERE document_type='VIDEO_DESCRIPTION' LIMIT 1) THEN
      RAISE EXCEPTION 'evidence_documents has VIDEO_DESCRIPTION rows and idx_evidence_docs_video_native is absent; create it CONCURRENTLY out-of-band before applying migration 214';
    END IF;
    CREATE INDEX IF NOT EXISTS idx_evidence_docs_video_native
      ON public.evidence_documents (channel_id, provider_native_id, observed_at DESC)
      WHERE document_type='VIDEO_DESCRIPTION';
  END IF;
END $$;

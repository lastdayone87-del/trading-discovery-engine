-- Indexes for the adaptive discovery scheduler's per-cycle measurements
-- (trailing-hour SEARCH_YOUTUBE completions + PENDING backlog counts) and
-- recent-video description cache lookups by provider-native video ID.
CREATE INDEX IF NOT EXISTS idx_jobs_search_completed_at
  ON jobs (completed_at) WHERE type='SEARCH_YOUTUBE' AND status='COMPLETED';

CREATE INDEX IF NOT EXISTS idx_jobs_pending_type
  ON jobs (type) WHERE status='PENDING';

CREATE INDEX IF NOT EXISTS idx_evidence_docs_video_native
  ON evidence_documents (channel_id, provider_native_id, observed_at DESC)
  WHERE document_type='VIDEO_DESCRIPTION';

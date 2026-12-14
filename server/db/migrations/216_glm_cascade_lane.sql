-- GLM cascade lane: durable async batch results (T-only authority).
-- Expand-only; NON_TRADING/UNCERTAIN rows are FALLTHROUGH records and never
-- become final database decisions from this lane.

CREATE TABLE IF NOT EXISTS glm_classification_results (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  channel_id TEXT NOT NULL,
  job_id TEXT,
  evidence_checksum TEXT NOT NULL,
  model_version TEXT NOT NULL,
  prompt_version TEXT NOT NULL,
  status TEXT NOT NULL,
  route_action TEXT NOT NULL,
  failure_reason TEXT,
  sufficiency_tier TEXT NOT NULL,
  language_group TEXT NOT NULL,
  latency_ms INTEGER,
  prompt_tokens INTEGER,
  completion_tokens INTEGER,
  attempts INTEGER,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_glm_results_channel_time
  ON glm_classification_results(channel_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_glm_results_action_time
  ON glm_classification_results(route_action, created_at DESC);
-- Idempotent persistence: a handoff-failure retry of the same job must not
-- append a second row for the same evidence.
CREATE UNIQUE INDEX IF NOT EXISTS uq_glm_results_job_checksum
  ON glm_classification_results(job_id, evidence_checksum)
  WHERE job_id IS NOT NULL;

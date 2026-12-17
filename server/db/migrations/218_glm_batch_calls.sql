-- Batch-level GLM token ledger: one row per provider batch call.
-- Per-channel glm_classification_results rows deliberately carry no token
-- totals (copying request-wide usage onto every channel would inflate usage
-- by the batch size); this table is the auditable quota-consumption record.
CREATE TABLE IF NOT EXISTS glm_batch_calls (
  id BIGSERIAL PRIMARY KEY,
  batch_key TEXT NOT NULL UNIQUE,
  model_version TEXT NOT NULL,
  channel_count INTEGER NOT NULL DEFAULT 0,
  prompt_tokens INTEGER,
  completion_tokens INTEGER,
  latency_ms INTEGER,
  attempts INTEGER,
  outcome TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_glm_batch_calls_created_at ON glm_batch_calls(created_at DESC);

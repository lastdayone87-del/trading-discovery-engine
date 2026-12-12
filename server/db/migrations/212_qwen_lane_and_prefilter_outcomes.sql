-- Target architecture: Qwen advisory lane results (shadow until validated) and
-- durable semantic-prefilter outcomes. Expand-only; no existing rows rewritten.

CREATE TABLE IF NOT EXISTS qwen_classification_results (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  channel_id TEXT NOT NULL,
  job_id TEXT,
  evidence_checksum TEXT NOT NULL,
  model_version TEXT NOT NULL,
  prompt_version TEXT NOT NULL,
  status TEXT NOT NULL,
  primary_focus TEXT,
  finance_signals JSONB NOT NULL DEFAULT '[]'::jsonb,
  counter_signals JSONB NOT NULL DEFAULT '[]'::jsonb,
  cited_refs JSONB NOT NULL DEFAULT '[]'::jsonb,
  raw_confidence INTEGER,
  sufficiency_tier TEXT NOT NULL,
  language_group TEXT NOT NULL,
  content_type TEXT NOT NULL,
  stratum_key TEXT NOT NULL,
  route_action TEXT NOT NULL,
  latency_ms INTEGER,
  prompt_tokens INTEGER,
  completion_tokens INTEGER,
  load_at_call NUMERIC,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_qwen_results_channel_time
  ON qwen_classification_results(channel_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_qwen_results_action_time
  ON qwen_classification_results(route_action, created_at DESC);

CREATE TABLE IF NOT EXISTS semantic_prefilter_outcomes (
  id BIGSERIAL PRIMARY KEY,
  provider TEXT NOT NULL,
  channel_id TEXT,
  disposition TEXT NOT NULL,
  reason_codes JSONB NOT NULL DEFAULT '[]'::jsonb,
  matched_signals JSONB NOT NULL DEFAULT '[]'::jsonb,
  mode TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_prefilter_outcomes_time
  ON semantic_prefilter_outcomes(created_at DESC);

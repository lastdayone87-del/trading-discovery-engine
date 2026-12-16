-- Unified admission/classification evaluator.
--
-- One evaluation is stored per (channel, evidence checksum, policy version).
-- The table is append-only: a later evidence version or a fallback engine
-- decision adds a row instead of replacing history. Classification reads the
-- latest row for the current checksum so Admission and Classification share
-- the same semantic evaluation.

-- Self-contained: create the ledger with its 182 schema first so this
-- migration also applies cleanly on an upgrade path where 182 has not run
-- yet (production-clone validation holds 182/183 back for a first pass).
CREATE TABLE IF NOT EXISTS semantic_admission_model_calls (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  role text NOT NULL,
  provider text NOT NULL,
  model text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS semantic_admission_model_calls_day_idx
  ON semantic_admission_model_calls (created_at);

ALTER TABLE semantic_admission_model_calls
  ADD COLUMN IF NOT EXISTS channel_id text,
  ADD COLUMN IF NOT EXISTS evidence_hash text,
  ADD COLUMN IF NOT EXISTS outcome text,
  ADD COLUMN IF NOT EXISTS latency_ms integer,
  ADD COLUMN IF NOT EXISTS input_tokens integer,
  ADD COLUMN IF NOT EXISTS output_tokens integer,
  ADD COLUMN IF NOT EXISTS error_code text,
  ADD COLUMN IF NOT EXISTS request_metadata jsonb NOT NULL DEFAULT '{}'::jsonb;

CREATE INDEX IF NOT EXISTS semantic_admission_model_calls_channel_idx
  ON semantic_admission_model_calls (channel_id, created_at DESC);

CREATE TABLE IF NOT EXISTS unified_admission_evaluations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  evaluation_key text NOT NULL UNIQUE,
  channel_id text NOT NULL,
  evidence_checksum text NOT NULL,
  policy_version text NOT NULL,
  decision text NOT NULL,
  decision_source text NOT NULL,
  model text,
  provider text,
  probability numeric,
  activity_probability numeric,
  citations jsonb NOT NULL DEFAULT '[]'::jsonb,
  reason_codes jsonb NOT NULL DEFAULT '[]'::jsonb,
  second_opinion jsonb,
  evidence_snapshot jsonb,
  prompt_version text,
  latency_ms integer,
  input_tokens integer,
  output_tokens integer,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS unified_admission_evaluations_lookup_idx
  ON unified_admission_evaluations (channel_id, evidence_checksum, created_at DESC);

CREATE INDEX IF NOT EXISTS unified_admission_evaluations_source_idx
  ON unified_admission_evaluations (decision_source, created_at DESC);

CREATE INDEX IF NOT EXISTS unified_admission_evaluations_decision_idx
  ON unified_admission_evaluations (decision, created_at DESC);

-- Retire the Qwen-on-Lightning projection lane. The worker has been dead since
-- 2026-12-13, leaving inert PENDING jobs behind. Mark only those frozen jobs
-- terminal; historical qwen_classification_results rows and every read-only
-- lookup remain intact. The default-off QWEN_PROJECTOR_ENABLED gate is what
-- actually prevents the lane from restarting; consuming the attempt budget
-- additionally keeps these rows out of generic retry sweeps.
UPDATE jobs
   SET status = 'FAILED',
       attempts = GREATEST(attempts, max_attempts),
       last_error = 'QWEN_LANE_RETIRED',
       terminal_failure_class = COALESCE(terminal_failure_class, 'POLICY_TERMINAL'),
       locked_by = NULL,
       locked_at = NULL,
       completed_at = COALESCE(completed_at, now()),
       updated_at = now()
 WHERE type = 'QWEN_CLASSIFY_CHANNEL'
   AND status = 'PENDING'
   -- Only the frozen pre-outage backlog (worker dead since 2026-12-13):
   -- anything legitimately queued after the cutoff is left untouched.
   AND COALESCE(first_enqueued_at, created_at) < TIMESTAMPTZ '2026-12-14 00:00:00+00';

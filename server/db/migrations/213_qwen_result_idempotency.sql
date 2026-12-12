-- Idempotent remote-worker result submission: one result per (job, evidence).
CREATE UNIQUE INDEX IF NOT EXISTS idx_qwen_results_job_checksum
  ON qwen_classification_results(job_id, evidence_checksum)
  WHERE job_id IS NOT NULL;

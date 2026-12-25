import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const serverDir = path.dirname(fileURLToPath(import.meta.url));

test('prunePrefilterAndQwenRetention excludes closed_at IS NOT NULL in both inner select and outer delete while preserving all 18 FK checks', () => {
  const src = fs.readFileSync(path.join(serverDir, 'operationalMaintenanceScheduler.ts'), 'utf8');
  const start = src.indexOf('prunePrefilterAndQwenRetention: async () => {');
  assert.ok(start >= 0, 'prunePrefilterAndQwenRetention must exist');
  const end = src.indexOf('runQwenProjectorSweep: async () => {', start);
  const body = src.slice(start, end);

  assert.match(body, /AND closed_at IS NULL/);
  assert.match(body, /AND j\.closed_at IS NULL/);
  assert.equal((body.match(/NOT EXISTS \(SELECT 1 FROM /g) || []).length, 18, 'all 18 existing NOT EXISTS FK guards must remain intact');

  // Verify migration 167 immutable closure guard remains intact and untouched.
  const migration = fs.readFileSync(
    path.join(serverDir, 'db/migrations/167_job_closure_evidence.sql'),
    'utf8',
  );
  assert.match(migration, /JOB_CLOSURE_IMMUTABLE: closure evidence cannot be deleted/);
  assert.match(migration, /CREATE TRIGGER jobs_closure_evidence_guard/);
});

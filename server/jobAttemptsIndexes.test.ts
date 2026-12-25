import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { ENRICHMENT_DIAGNOSTIC_QUERIES, CLASSIFICATION_DIAGNOSTIC_QUERIES } from './enrichmentBacklogDiagnostics';

test('migration 227 follows concurrent pre-builder pattern, includes rollback SQL, and only adds the two job_attempts indexes', () => {
  const migration = readFileSync(
    new URL('./db/migrations/227_job_attempts_time_window_indexes.sql', import.meta.url),
    'utf8',
  );
  const dbCore = readFileSync(new URL('./dbCore.ts', import.meta.url), 'utf8');

  assert.match(migration, /SET LOCAL lock_timeout = '10s';/);
  assert.match(migration, /ON public\.job_attempts \(started_at\);/);
  assert.match(migration, /ON public\.job_attempts \(finished_at\)\s+WHERE finished_at IS NOT NULL;/);
  assert.match(migration, /DROP INDEX CONCURRENTLY IF EXISTS public\.idx_job_attempts_started_at;/);
  assert.match(migration, /DROP INDEX CONCURRENTLY IF EXISTS public\.idx_job_attempts_finished_at;/);
  assert.match(migration, /\(i\.indoption\[0\] & 3\) = 0/);
  assert.match(migration, /pg_get_expr\(i\.indpred, i\.indrelid\) = '\(finished_at IS NOT NULL\)'/);
  assert.match(migration, /i\.indpred IS NULL/);
  assert.equal((migration.match(/CREATE INDEX IF NOT EXISTS/g) || []).length, 2, 'must create only the two approved indexes');

  const helperStart = dbCore.indexOf('async function ensureJobAttemptsTimeWindowIndexes(');
  const helperEnd = dbCore.indexOf('/**\n * Confirmed-sighting reward index', helperStart);
  const helper = dbCore.slice(helperStart, helperEnd);
  assert.match(helper, /to_regclass\('public\.job_attempts'\)::oid AS oid/);
  assert.match(helper, /pg_attribute WHERE attrelid = \$1 AND attname IN \('started_at', 'finished_at'\) AND NOT attisdropped/);
  assert.match(helper, /if \(\(cols\.rowCount \|\| 0\) < 2\) return;/);
  assert.match(helper, /CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_job_attempts_started_at ON public\.job_attempts \(started_at\)/);
  assert.match(helper, /CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_job_attempts_finished_at ON public\.job_attempts \(finished_at\) WHERE finished_at IS NOT NULL/);
  assert.match(helper, /DROP INDEX CONCURRENTLY IF EXISTS public\.\$\{spec\.name\}/);
  assert.match(helper, /\(i\.indoption\[0\] & 3\) AS k1_opts/);

  assert.match(dbCore, /if \(!migration227\.rowCount\) await ensureJobAttemptsTimeWindowIndexes\(client\);/);
  const loopStart = dbCore.indexOf('for (const file of files) {');
  const loopEnd = dbCore.indexOf('const corpusIndexMigration = await client.query(', loopStart);
  const loopBody = dbCore.slice(loopStart, loopEnd);
  assert.match(
    loopBody,
    /if \(version === 227\) \{\s*await ensureJobAttemptsTimeWindowIndexes\(client\);\s*\}[\s\S]*await client\.query\('BEGIN'\);/,
    'migration loop must invoke ensureJobAttemptsTimeWindowIndexes(client) for version 227 before BEGIN',
  );
});

test('enrichmentBacklogDiagnostics keeps the existing OR predicate without a UNION rewrite', () => {
  for (const q of [ENRICHMENT_DIAGNOSTIC_QUERIES, CLASSIFICATION_DIAGNOSTIC_QUERIES]) {
    assert.match(q.throughput, /ja\.started_at >= now\(\) - interval '6 hours'\s+OR ja\.finished_at >= now\(\) - interval '6 hours'/);
    assert.equal(/\bUNION\b/i.test(q.throughput), false, 'must not introduce a UNION rewrite');
  }
});

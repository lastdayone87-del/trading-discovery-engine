import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

test('migration 228 follows concurrent pre-builder pattern, includes safe rollback SQL, and targets loadQueueStatus listing order', () => {
  const migration = readFileSync(
    new URL('./db/migrations/228_jobs_active_priority_created_index.sql', import.meta.url),
    'utf8',
  );
  const dbCore = readFileSync(new URL('./dbCore.ts', import.meta.url), 'utf8');

  assert.match(migration, /SET LOCAL lock_timeout = '10s';/);
  assert.match(migration, /ON public\.jobs \(priority DESC, created_at ASC\)\s+WHERE status IN \('PENDING', 'PROCESSING'\);/);
  assert.match(migration, /DROP INDEX CONCURRENTLY IF EXISTS public\.idx_jobs_active_priority_created;/);
  assert.match(migration, /DELETE FROM public\.schema_migrations WHERE version = 228;/);
  assert.match(migration, /roll back application code \/ disable migration runs/i);
  assert.match(migration, /\(i\.indoption\[0\] & 3\) = 3/);
  assert.match(migration, /\(i\.indoption\[1\] & 3\) = 0/);
  assert.match(migration, /pg_get_expr\(i\.indpred, i\.indrelid\) = '\(status = ANY \(ARRAY\[''PENDING''::text, ''PROCESSING''::text\]\)\)'/);
  assert.equal((migration.match(/CREATE INDEX IF NOT EXISTS/g) || []).length, 1);

  const helperStart = dbCore.indexOf('async function ensureActivePriorityCreatedIndex(');
  const helperEnd = dbCore.indexOf('/**\n * Confirmed-sighting reward index', helperStart);
  const helper = dbCore.slice(helperStart, helperEnd);
  assert.match(helper, /to_regclass\('public\.jobs'\)::oid AS oid/);
  assert.match(helper, /pg_attribute WHERE attrelid = \$1 AND attname IN \('status', 'priority', 'created_at'\) AND NOT attisdropped/);
  assert.match(helper, /if \(\(cols\.rowCount \|\| 0\) < 3\) return;/);
  assert.match(helper, /CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_jobs_active_priority_created ON public\.jobs \(priority DESC, created_at ASC\) WHERE status IN \('PENDING', 'PROCESSING'\)/);
  assert.match(helper, /DROP INDEX CONCURRENTLY IF EXISTS public\.idx_jobs_active_priority_created/);
  assert.match(helper, /\(i\.indoption\[0\] & 3\) AS p_opts, \(i\.indoption\[1\] & 3\) AS c_opts/);

  assert.match(dbCore, /if \(!migration228\.rowCount\) await ensureActivePriorityCreatedIndex\(client\);/);
  const loopStart = dbCore.indexOf('for (const file of files) {');
  const loopEnd = dbCore.indexOf('const corpusIndexMigration = await client.query(', loopStart);
  const loopBody = dbCore.slice(loopStart, loopEnd);
  assert.match(
    loopBody,
    /if \(version === 228\) \{\s*await ensureActivePriorityCreatedIndex\(client\);\s*\}[\s\S]*await client\.query\('BEGIN'\);/,
    'migration loop must invoke ensureActivePriorityCreatedIndex(client) for version 228 before BEGIN',
  );

  // Confirm loadQueueStatus listing query matches the exact index order and predicate.
  const statusFn = dbCore.slice(
    dbCore.indexOf('async function loadQueueStatus('),
    dbCore.indexOf('export const QUEUE_STATUS_CACHE_TTL_MS'),
  );
  assert.match(
    statusFn,
    /SELECT id,type,status,priority,run_after,created_at,last_error FROM jobs WHERE status IN \('PENDING','PROCESSING'\) ORDER BY priority DESC,created_at ASC LIMIT 100/,
  );
});

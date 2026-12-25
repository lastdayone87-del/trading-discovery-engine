import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { buildClaimJobLockByIdSql, buildClaimJobSelectSql, buildMultiTypeClaimPeekSql } from './dbCore';
import { nonAiClassificationEligibilitySql } from './classificationDecoupling';

test('migration 226 follows concurrent pre-builder pattern and does not add a legacy created_at index', () => {
  const migration = readFileSync(
    new URL('./db/migrations/226_jobs_pending_type_priority_clock_index.sql', import.meta.url),
    'utf8',
  );
  const dbCore = readFileSync(new URL('./dbCore.ts', import.meta.url), 'utf8');

  assert.match(migration, /SET LOCAL lock_timeout = '10s';/);
  assert.match(migration, /idx_jobs_pending_type_priority_clock/);
  assert.match(migration, /ON public\.jobs \(type, priority DESC, first_enqueued_at ASC\)\s+WHERE status = 'PENDING';/);
  assert.match(migration, /\(i\.indoption\[1\] & 1\) = 1/);
  assert.match(migration, /\(i\.indoption\[2\] & 3\) = 0/);
  assert.equal(/ON public\.jobs \(type, priority DESC, created_at/i.test(migration), false);

  const helperStart = dbCore.indexOf('async function ensurePendingTypePriorityClockIndex(');
  const helperEnd = dbCore.indexOf('/**\n * Confirmed-sighting reward index', helperStart);
  const helper = dbCore.slice(helperStart, helperEnd);
  assert.match(helper, /to_regclass\('public\.jobs'\)/, 'helper must return early on empty DB before jobs table exists');
  assert.match(helper, /pg_attribute WHERE attrelid = \$1 AND attname = 'first_enqueued_at' AND NOT attisdropped/, 'helper must skip pre-162 jobs table lacking first_enqueued_at');
  assert.match(helper, /CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_jobs_pending_type_priority_clock/);
  assert.match(helper, /ensureConcurrentIndex\(client, 'idx_jobs_pending_type_priority_clock', 'jobs'/);
  assert.match(helper, /columns: \['type', 'priority', 'first_enqueued_at'\]/);
  assert.match(helper, /\(i\.indoption\[1\] & 1\) AS p_desc/);
  assert.match(helper, /\(i\.indoption\[2\] & 3\) AS c_opts/);
  assert.match(dbCore, /if \(!migration226\.rowCount\) await ensurePendingTypePriorityClockIndex\(client\);/);
  const loopStart = dbCore.indexOf('for (const file of files) {');
  const loopEnd = dbCore.indexOf("const corpusIndexMigration = await client.query(", loopStart);
  const loopBody = dbCore.slice(loopStart, loopEnd);
  assert.match(
    loopBody,
    /if \(version === 226\) \{\s*await ensurePendingTypePriorityClockIndex\(client\);\s*\}[\s\S]*await client\.query\('BEGIN'\);/,
    'migration loop must invoke ensurePendingTypePriorityClockIndex(client) for version 226 before BEGIN (after 162 commits)',
  );
});

test('buildClaimJobSelectSql uses type = $1 for single-type fast path and preserves = ANY($1) for multi-type', () => {
  const nonAi = nonAiClassificationEligibilitySql('$7', '$8');
  const singleSql = buildClaimJobSelectSql('priority DESC,first_enqueued_at ASC', nonAi, true);
  const multiSql = buildClaimJobSelectSql('priority DESC,first_enqueued_at ASC', nonAi, false);
  const peekSql = buildMultiTypeClaimPeekSql(nonAi);
  const lockSql = buildClaimJobLockByIdSql(nonAi);

  assert.match(singleSql, /AND type=\$1::text AND/);
  assert.equal(/type=ANY\(\$1\)/.test(singleSql), false);
  assert.match(multiSql, /AND \(\$1::text\[\] IS NULL OR type=ANY\(\$1\)\) AND/);
  assert.equal((singleSql.match(/FOR UPDATE SKIP LOCKED/g) || []).length, 1);
  assert.equal((multiSql.match(/FOR UPDATE SKIP LOCKED/g) || []).length, 1);
  assert.equal(/FOR UPDATE/i.test(peekSql), false, 'multi-type peek must be lock-free so non-winning types are never locked');
  assert.match(peekSql, /CROSS JOIN LATERAL/);
  assert.equal((lockSql.match(/FOR UPDATE SKIP LOCKED/g) || []).length, 1);
  assert.match(lockSql, /id=\$1::uuid AND type=ANY\(\$9::text\[\]\)/, 'winner lock must revalidate requested type scope');
});

test('claimNextJob eliminates the duplicate SELECT and claims the already-locked row directly', () => {
  const dbCore = readFileSync(new URL('./dbCore.ts', import.meta.url), 'utf8');
  const claimBody = dbCore.slice(
    dbCore.indexOf('export async function claimNextJob('),
    dbCore.indexOf('export async function completeJob('),
  );

  assert.equal(/SELECT id,type,payload FROM jobs/.test(claimBody), false);
  assert.match(claimBody, /buildMultiTypeClaimPeekSql\(nonAiSql\)/);
  assert.match(claimBody, /buildClaimJobLockByIdSql\(nonAiSql\)/);
  assert.match(claimBody, /buildClaimJobSelectSql\(claimOrder, nonAiSql, singleType\)/);
  assert.match(claimBody, /row = lockRes\.rows\[0\];/);
  assert.match(claimBody, /claimedRow\s*=\s*row;/);
  assert.match(claimBody, /if \(!claimedRow\) \{ await client\.query\('COMMIT'\); return null; \}/);
  assert.match(claimBody, /WHERE id=\$2 RETURNING \*/, 'UPDATE still targets the exact locked row id');
  assert.match(claimBody, /\[workerId,job\.id\]/);
  assert.match(claimBody, /const singleType = effectiveTypes !== null && effectiveTypes\.length === 1;/);
});

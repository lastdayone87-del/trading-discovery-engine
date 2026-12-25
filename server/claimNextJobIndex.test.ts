import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

test('migration 226 follows concurrent pre-builder pattern and does not add a legacy created_at index', () => {
  const migration = readFileSync(
    new URL('./db/migrations/226_jobs_pending_type_priority_clock_index.sql', import.meta.url),
    'utf8',
  );
  const dbCore = readFileSync(new URL('./dbCore.ts', import.meta.url), 'utf8');

  assert.match(migration, /SET LOCAL lock_timeout = '10s';/);
  assert.match(migration, /idx_jobs_pending_type_priority_clock/);
  assert.match(migration, /ON public\.jobs \(type, priority DESC, first_enqueued_at ASC\)\s+WHERE status = 'PENDING';/);
  assert.equal(/ON public\.jobs \(type, priority DESC, created_at/i.test(migration), false);

  assert.match(dbCore, /async function ensurePendingTypePriorityClockIndex/);
  assert.match(dbCore, /if \(!migration226\.rowCount\) await ensurePendingTypePriorityClockIndex\(client\);/);
});

test('claimNextJob eliminates the duplicate SELECT and claims the already-locked row directly', () => {
  const dbCore = readFileSync(new URL('./dbCore.ts', import.meta.url), 'utf8');
  const claimFn = dbCore.slice(
    dbCore.indexOf('export async function claimNextJob('),
    dbCore.indexOf('export async function completeJob('),
  );

  assert.equal((claimFn.match(/FOR UPDATE SKIP LOCKED/g) || []).length, 1);
  assert.equal((claimFn.match(/SELECT \* FROM jobs WHERE status='PENDING'/g) || []).length, 1);
  assert.equal(/SELECT id,type,payload FROM jobs/.test(claimFn), false);
  assert.match(claimFn, /claimedRow\s*=\s*row;/);
  assert.match(claimFn, /if \(!claimedRow\) \{ await client\.query\('COMMIT'\); return null; \}/);
  assert.match(claimFn, /WHERE id=\$2 RETURNING \*/, 'UPDATE still targets the exact locked row id');
  assert.match(claimFn, /\[workerId,job\.id\]/);
});

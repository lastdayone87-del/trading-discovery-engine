import test from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';

const TEST_DB_URL = process.env.QWEN_RETENTION_TEST_DATABASE_URL || '';
const maybe = TEST_DB_URL ? test : test.skip;

maybe('prunePrefilterAndQwenRetention preserves closure-evidenced, FK-referenced, fresh, and non-prune-type jobs while deleting eligible terminal rows on PG18', async () => {
  process.env.DATABASE_URL = TEST_DB_URL;
  process.env.PGSSL = 'disable';
  const dbCore = await import('./dbCore');
  const { createDefaultDependencies } = await import('./operationalMaintenanceScheduler');
  const pool = new pg.Pool({ connectionString: TEST_DB_URL });

  const suffix = `${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
  const key = (label: string) => `qwen-ret-${label}-${suffix}`;
  const keys = {
    closedOld: key('closed-old'),
    eligibleCompleted: key('elig-completed'),
    eligibleFailed: key('elig-failed'),
    freshCompleted: key('fresh-completed'),
    excludedType: key('excluded-type'),
    fkProtected: key('fk-protected'),
  };
  let queryId: number | null = null;
  let runId: string | null = null;

  try {
    // 1. Oldest 30d+ terminal job WITH closure evidence (would stall the whole batch before the fix).
    const closedRes = await pool.query(
      `INSERT INTO jobs(
         type, status, priority, idempotency_key, payload,
         created_at, updated_at, completed_at, closed_at, closed_reason, closed_by, closed_evidence
       ) VALUES (
         'RETRY_COMMUNITY_ACQUISITION', 'COMPLETED', 15, $1, '{}'::jsonb,
         now() - interval '60 days', now() - interval '50 days', now() - interval '50 days',
         now() - interval '50 days', 'CHANNEL_TERMINAL', 'test-operator', '{}'::jsonb
       ) RETURNING id`,
      [keys.closedOld],
    );
    const closedJobId = String(closedRes.rows[0].id);

    // 2. Eligible 30d+ COMPLETED job (closed_at IS NULL, no FK refs).
    const eligCompRes = await pool.query(
      `INSERT INTO jobs(
         type, status, priority, idempotency_key, payload,
         created_at, updated_at, completed_at
       ) VALUES (
         'RETRY_COMMUNITY_ACQUISITION', 'COMPLETED', 15, $1, '{}'::jsonb,
         now() - interval '45 days', now() - interval '40 days', now() - interval '40 days'
       ) RETURNING id`,
      [keys.eligibleCompleted],
    );
    const eligCompId = String(eligCompRes.rows[0].id);

    // 3. Eligible 30d+ FAILED job (closed_at IS NULL, no FK refs).
    const eligFailRes = await pool.query(
      `INSERT INTO jobs(
         type, status, priority, idempotency_key, payload,
         created_at, updated_at, completed_at
       ) VALUES (
         'SEARCH_YOUTUBE', 'FAILED', 20, $1, '{}'::jsonb,
         now() - interval '45 days', now() - interval '39 days', now() - interval '39 days'
       ) RETURNING id`,
      [keys.eligibleFailed],
    );
    const eligFailId = String(eligFailRes.rows[0].id);

    // 4. Fresh (<30d) COMPLETED job -> must remain.
    const freshRes = await pool.query(
      `INSERT INTO jobs(
         type, status, priority, idempotency_key, payload,
         created_at, updated_at, completed_at
       ) VALUES (
         'SEARCH_YOUTUBE', 'COMPLETED', 20, $1, '{}'::jsonb,
         now() - interval '10 days', now() - interval '5 days', now() - interval '5 days'
       ) RETURNING id`,
      [keys.freshCompleted],
    );
    const freshId = String(freshRes.rows[0].id);

    // 5. Excluded recovery-marker type older than 30d -> must remain.
    const exclRes = await pool.query(
      `INSERT INTO jobs(
         type, status, priority, idempotency_key, payload,
         created_at, updated_at, completed_at
       ) VALUES (
         'CLASSIFY_DISCOVERED_CHANNEL', 'COMPLETED', 21, $1, '{}'::jsonb,
         now() - interval '45 days', now() - interval '40 days', now() - interval '40 days'
       ) RETURNING id`,
      [keys.excludedType],
    );
    const exclId = String(exclRes.rows[0].id);

    // 6. 30d+ terminal job referenced by a non-terminal query_run -> must remain (FK/NOT EXISTS protection).
    const fkRes = await pool.query(
      `INSERT INTO jobs(
         type, status, priority, idempotency_key, payload,
         created_at, updated_at, completed_at
       ) VALUES (
         'SEARCH_YOUTUBE', 'COMPLETED', 20, $1, '{}'::jsonb,
         now() - interval '45 days', now() - interval '40 days', now() - interval '40 days'
       ) RETURNING id`,
      [keys.fkProtected],
    );
    const fkId = String(fkRes.rows[0].id);

    const qRes = await pool.query(
      `INSERT INTO query_library(query, country, collection, intent, status, normalized_query, generation_mode)
       VALUES ($1, 'US', 'qwen_ret_test', 'discovery', 'ACTIVE', $2, 'MANUAL') RETURNING id`,
      [`qwen-ret-q-${suffix}`, `qwen-ret-q-${suffix}`],
    );
    queryId = Number(qRes.rows[0].id);

    const qrRes = await pool.query(
      `INSERT INTO query_runs(
         query_id, job_id, country, source, status, selection_strategy, selection_reason,
         retrieval_lane, search_ordering, provider_key, retrieval_surface, provider_capability,
         cost_domain, provider_allocation_snapshot
       ) VALUES (
         $1, $2::uuid, 'US', 'automated_query', 'RUNNING', 'BASELINE', 'qwen-ret-test',
         'VIDEO', 'RELEVANCE', 'youtube-search', 'YOUTUBE_NATIVE', 'SEARCH_YOUTUBE',
         'YOUTUBE_DATA_API', '{}'::jsonb
       ) RETURNING id`,
      [queryId, fkId],
    );
    runId = String(qrRes.rows[0].id);

    // Verify migration 167 trigger still rejects direct delete of the closed job.
    await assert.rejects(
      () => pool.query(`DELETE FROM jobs WHERE id = $1::uuid`, [closedJobId]),
      /JOB_CLOSURE_IMMUTABLE: closure evidence cannot be deleted/,
    );

    // Run actual prunePrefilterAndQwenRetention dependency twice (must succeed cleanly & idempotently).
    const deps = createDefaultDependencies();
    assert.ok(deps.prunePrefilterAndQwenRetention);
    await deps.prunePrefilterAndQwenRetention();
    await deps.prunePrefilterAndQwenRetention();

    const remaining = await pool.query(
      `SELECT id::text FROM jobs WHERE id = ANY($1::uuid[])`,
      [[closedJobId, eligCompId, eligFailId, freshId, exclId, fkId]],
    );
    const remainingIds = new Set(remaining.rows.map(r => r.id));

    assert.equal(remainingIds.has(closedJobId), true, 'closure-evidenced job must be preserved');
    assert.equal(remainingIds.has(fkId), true, 'FK-referenced job must be preserved');
    assert.equal(remainingIds.has(freshId), true, 'fresh (<30d) job must be preserved');
    assert.equal(remainingIds.has(exclId), true, 'excluded job type must be preserved');
    assert.equal(remainingIds.has(eligCompId), false, 'eligible 30d+ COMPLETED job must be pruned');
    assert.equal(remainingIds.has(eligFailId), false, 'eligible 30d+ FAILED job must be pruned');
  } finally {
    if (runId) await pool.query(`DELETE FROM query_runs WHERE id = $1::uuid`, [runId]).catch(() => undefined);
    if (queryId !== null) await pool.query(`DELETE FROM query_library WHERE id = $1`, [queryId]).catch(() => undefined);
    // Delete only non-closed test rows (closed test row stays harmless or remove only if test trigger allows? Leave closed row? Wait: test DB is ephemeral!)
    await pool.query(
      `DELETE FROM jobs WHERE idempotency_key = ANY($1::text[]) AND closed_at IS NULL`,
      [Object.values(keys)],
    ).catch(() => undefined);
    await pool.end();
    await (await dbCore.getDb()).end().catch(() => undefined);
  }
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { ENRICHMENT_DIAGNOSTIC_QUERIES, CLASSIFICATION_DIAGNOSTIC_QUERIES } from './enrichmentBacklogDiagnostics';

const TEST_DB_URL = process.env.JOB_ATTEMPTS_227_TEST_DATABASE_URL || '';
const maybe = TEST_DB_URL ? test : test.skip;
const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(THIS_DIR, '..');
const MIGRATIONS_DIR = path.join(THIS_DIR, 'db', 'migrations');

async function assertIndexesValid(db: InstanceType<typeof pg.Pool>): Promise<void> {
  const res = await db.query(`
    SELECT c.relname, i.indisvalid, i.indisready, i.indisunique, am.amname,
           i.indrelid = 'public.job_attempts'::regclass AS on_job_attempts,
           i.indnkeyatts, i.indnatts,
           pg_get_indexdef(i.indexrelid, 1, true) AS k1,
           (i.indoption[0] & 3) AS k1_opts,
           pg_get_expr(i.indpred, i.indrelid) AS pred
      FROM pg_class c
      JOIN pg_index i ON i.indexrelid = c.oid
      JOIN pg_am am ON am.oid = c.relam
     WHERE c.relname IN ('idx_job_attempts_started_at', 'idx_job_attempts_finished_at')
     ORDER BY c.relname
  `);
  assert.equal(res.rowCount, 2, 'both migration 227 indexes must exist');

  const [finished, started] = res.rows;
  assert.equal(finished.relname, 'idx_job_attempts_finished_at');
  assert.equal(finished.indisvalid, true);
  assert.equal(finished.indisready, true);
  assert.equal(finished.indisunique, false);
  assert.equal(finished.amname, 'btree');
  assert.equal(finished.on_job_attempts, true);
  assert.equal(Number(finished.indnkeyatts), 1);
  assert.equal(Number(finished.indnatts), 1);
  assert.equal(finished.k1, 'finished_at');
  assert.equal(Number(finished.k1_opts), 0, 'finished_at must be ASC NULLS LAST');
  assert.equal(finished.pred, '(finished_at IS NOT NULL)');

  assert.equal(started.relname, 'idx_job_attempts_started_at');
  assert.equal(started.indisvalid, true);
  assert.equal(started.indisready, true);
  assert.equal(started.indisunique, false);
  assert.equal(started.amname, 'btree');
  assert.equal(started.on_job_attempts, true);
  assert.equal(Number(started.indnkeyatts), 1);
  assert.equal(Number(started.indnatts), 1);
  assert.equal(started.k1, 'started_at');
  assert.equal(Number(started.k1_opts), 0, 'started_at must be ASC NULLS LAST');
  assert.equal(started.pred, null);
}

async function applyMigrationsUpTo(pool: InstanceType<typeof pg.Pool>, maxInclusiveVersion: number): Promise<void> {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      version INTEGER PRIMARY KEY,
      name TEXT NOT NULL,
      applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
    )
  `);
  const files = fs.readdirSync(MIGRATIONS_DIR)
    .filter((f) => f.endsWith('.sql') && Number(f.split('_')[0]) <= maxInclusiveVersion)
    .sort();
  const client = await pool.connect();
  try {
    for (const file of files) {
      const version = Number(file.split('_')[0]);
      const sql = fs.readFileSync(path.join(MIGRATIONS_DIR, file), 'utf8');
      await client.query('BEGIN');
      try {
        await client.query(sql);
        await client.query('INSERT INTO schema_migrations(version, name, applied_at) VALUES ($1, $2, now())', [version, file]);
        await client.query('COMMIT');
      } catch (err) {
        await client.query('ROLLBACK');
        throw err;
      }
    }
  } finally {
    client.release();
  }
}

maybe('fresh install records migration 227 after 226 with valid, exact job_attempts indexes', async () => {
  const pool = new pg.Pool({ connectionString: TEST_DB_URL });
  try {
    const mig = await pool.query(`SELECT version FROM schema_migrations WHERE version IN (225, 226, 227) ORDER BY version`);
    assert.deepEqual(mig.rows.map((r) => Number(r.version)), [225, 226, 227]);
    await assertIndexesValid(pool);
  } finally {
    await pool.end();
  }
});

maybe('upgrading from migration 226 with existing job_attempts rows and rebuilding a mismatched index succeeds cleanly', async () => {
  const adminUrl = new URL(TEST_DB_URL);
  adminUrl.pathname = '/postgres';
  const tempDbName = `m227_upgrade_${process.pid}_${Date.now()}`;
  const tempDbUrl = new URL(TEST_DB_URL);
  tempDbUrl.pathname = `/${tempDbName}`;

  const adminPool = new pg.Pool({ connectionString: adminUrl.toString() });
  let tempPool: InstanceType<typeof pg.Pool> | undefined;
  try {
    await adminPool.query(`CREATE DATABASE ${tempDbName}`);
    tempPool = new pg.Pool({ connectionString: tempDbUrl.toString() });
    await applyMigrationsUpTo(tempPool, 226);

    const jobId = '00000000-0000-4000-8000-000000002271';
    await tempPool.query(`
      INSERT INTO jobs(id, type, status, payload, priority, max_attempts, run_after, idempotency_key)
      VALUES ($1, 'ENRICH_CHANNEL', 'COMPLETED', '{}'::jsonb, 10, 3, now() - interval '1 day', 'm227-seed-job-1')
    `, [jobId]);
    await tempPool.query(`
      INSERT INTO job_attempts(job_id, attempt_number, generation, status, started_at, finished_at)
      VALUES
        ($1, 1, 0, 'COMPLETED', now() - interval '12 hours', now() - interval '10 minutes'),
        ($1, 2, 0, 'PROCESSING', now() - interval '5 minutes', NULL)
    `, [jobId]);

    // Simulate a pre-existing wrong definition (missing WHERE finished_at IS NOT NULL).
    await tempPool.query(`CREATE INDEX idx_job_attempts_finished_at ON public.job_attempts (finished_at)`);

    execFileSync('npx', ['tsx', 'scripts/runMigrations.ts'], {
      cwd: REPO_ROOT,
      env: { ...process.env, DATABASE_URL: tempDbUrl.toString(), PGSSL: 'disable' },
      stdio: 'pipe',
    });

    const mig = await tempPool.query(`SELECT version FROM schema_migrations WHERE version IN (226, 227) ORDER BY version`);
    assert.deepEqual(mig.rows.map((r) => Number(r.version)), [226, 227]);
    await assertIndexesValid(tempPool);

    const preserved = await tempPool.query(`SELECT attempt_number, status FROM job_attempts WHERE job_id = $1 ORDER BY attempt_number`, [jobId]);
    assert.deepEqual(preserved.rows, [
      { attempt_number: 1, status: 'COMPLETED' },
      { attempt_number: 2, status: 'PROCESSING' },
    ]);
  } finally {
    await tempPool?.end().catch(() => undefined);
    await adminPool.query(`DROP DATABASE IF EXISTS ${tempDbName} WITH (FORCE)`).catch(() => undefined);
    await adminPool.end();
  }
});

maybe('existing OR throughput query uses BitmapOr over both migration 227 indexes on PostgreSQL 18', async () => {
  const pool = new pg.Pool({ connectionString: TEST_DB_URL });
  const prefix = 'm227-plan-';
  try {
    await pool.query(`DELETE FROM job_attempts WHERE job_id IN (SELECT id FROM jobs WHERE idempotency_key LIKE $1)`, [`${prefix}%`]);
    await pool.query(`DELETE FROM jobs WHERE idempotency_key LIKE $1`, [`${prefix}%`]);

    await pool.query(`
      INSERT INTO jobs(id, type, status, payload, priority, max_attempts, run_after, idempotency_key, created_at, updated_at, completed_at)
      SELECT
        gen_random_uuid(),
        CASE WHEN g % 5 = 0 THEN 'CLASSIFY_DISCOVERED_CHANNEL' WHEN g % 10 = 1 THEN 'ENRICH_CHANNEL' ELSE 'VERIFY_CHANNEL_ADMISSION' END,
        CASE WHEN g % 50 = 0 THEN 'PENDING' ELSE 'COMPLETED' END,
        '{}'::jsonb, 10, 3,
        now() - ((30000 - g) * 20 || ' seconds')::interval,
        $1 || g,
        now() - ((30000 - g) * 20 || ' seconds')::interval,
        now() - ((30000 - g) * 20 || ' seconds')::interval,
        CASE WHEN g % 50 = 0 THEN NULL ELSE now() - ((30000 - g) * 20 || ' seconds')::interval END
      FROM generate_series(1, 30000) g
    `, [prefix]);

    await pool.query(`
      INSERT INTO job_attempts(job_id, attempt_number, generation, status, started_at, finished_at)
      SELECT j.id, a, 0, CASE WHEN j.status = 'PENDING' AND a = 2 THEN 'PROCESSING' ELSE 'COMPLETED' END,
             j.created_at + (a || ' seconds')::interval,
             CASE WHEN j.status = 'PENDING' AND a = 2 THEN NULL ELSE j.created_at + ((a + 5) || ' seconds')::interval END
        FROM jobs j
        CROSS JOIN generate_series(1, 4) a
       WHERE j.idempotency_key LIKE $1
    `, [`${prefix}%`]);

    // Add long-running edge rows started 12h ago and finished 10m ago.
    await pool.query(`
      INSERT INTO job_attempts(job_id, attempt_number, generation, status, started_at, finished_at)
      SELECT id, 99, 0, 'COMPLETED', now() - interval '12 hours', now() - interval '10 minutes'
        FROM (SELECT id FROM jobs WHERE idempotency_key LIKE $1 AND type = 'ENRICH_CHANNEL' LIMIT 20) s
    `, [`${prefix}%`]);

    await pool.query('ANALYZE jobs');
    await pool.query('ANALYZE job_attempts');

    for (const [label, q] of [
      ['CLASSIFY_DISCOVERED_CHANNEL', CLASSIFICATION_DIAGNOSTIC_QUERIES],
      ['ENRICH_CHANNEL', ENRICHMENT_DIAGNOSTIC_QUERIES],
    ] as const) {
      const naturalPlanRes = await pool.query(`EXPLAIN (ANALYZE, BUFFERS) ${q.throughput}`);
      const naturalPlanText = naturalPlanRes.rows.map((r: any) => r['QUERY PLAN']).join('\n');
      console.log(`--- PG 18 EXPLAIN (ANALYZE, BUFFERS) [MIGRATION 227 NATURAL PLAN: ${label}] ---\n${naturalPlanText}`);

      const rowsRes = await pool.query(q.throughput);
      assert.deepEqual(rowsRes.rows.map((r: any) => r.label), ['15m', '1h', '6h']);
      const row6h = rowsRes.rows[2];
      assert.ok(Number(row6h.attempts_started) > 0, `expected recent attempts_started > 0 for ${label}`);
      assert.ok(Number(row6h.attempts_finished) > 0, `expected recent attempts_finished > 0 for ${label}`);
      if (label === 'ENRICH_CHANNEL') {
        assert.ok(
          Number(row6h.attempts_finished) >= Number(row6h.attempts_started) + 20,
          `expected 20 long-running edge rows (12h->10m) in finished count for ENRICH_CHANNEL: ${JSON.stringify(row6h)}`,
        );
      }

      // Verify index eligibility deterministically without relying on runner cost drift.
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        await client.query('SET LOCAL enable_seqscan = off');
        const idxPlanRes = await client.query(`EXPLAIN ${q.throughput}`);
        await client.query('ROLLBACK');
        const idxPlanText = idxPlanRes.rows.map((r: any) => r['QUERY PLAN']).join('\n');
        assert.match(idxPlanText, /BitmapOr/, `expected BitmapOr in ${label} plan:\n${idxPlanText}`);
        assert.match(idxPlanText, /idx_job_attempts_started_at/, `expected started_at index in ${label} plan:\n${idxPlanText}`);
        assert.match(idxPlanText, /idx_job_attempts_finished_at/, `expected finished_at index in ${label} plan:\n${idxPlanText}`);
      } finally {
        client.release();
      }
    }
  } finally {
    await pool.query(`DELETE FROM job_attempts WHERE job_id IN (SELECT id FROM jobs WHERE idempotency_key LIKE $1)`, [`${prefix}%`]);
    await pool.query(`DELETE FROM jobs WHERE idempotency_key LIKE $1`, [`${prefix}%`]);
    await pool.end();
  }
});

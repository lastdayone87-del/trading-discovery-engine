import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';

const TEST_DB_URL = process.env.ACTIVE_PRIORITY_228_TEST_DATABASE_URL || '';
const maybe = TEST_DB_URL ? test : test.skip;
const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(THIS_DIR, '..');
const MIGRATIONS_DIR = path.join(THIS_DIR, 'db', 'migrations');

const LISTING_SQL = `SELECT id,type,status,priority,run_after,created_at,last_error FROM jobs WHERE status IN ('PENDING','PROCESSING') ORDER BY priority DESC,created_at ASC LIMIT 100`;

async function assertIndexValid(pool: InstanceType<typeof pg.Pool>): Promise<void> {
  const res = await pool.query(`
    SELECT c.relname, i.indisvalid, i.indisready, i.indisunique, am.amname,
           i.indrelid = 'public.jobs'::regclass AS on_jobs,
           i.indnkeyatts, i.indnatts,
           pg_get_indexdef(i.indexrelid, 1, true) AS k1,
           (i.indoption[0] & 3) AS k1_opts,
           pg_get_indexdef(i.indexrelid, 2, true) AS k2,
           (i.indoption[1] & 3) AS k2_opts,
           pg_get_expr(i.indpred, i.indrelid) AS pred
      FROM pg_class c
      JOIN pg_index i ON i.indexrelid = c.oid
      JOIN pg_am am ON am.oid = c.relam
     WHERE c.oid = to_regclass('public.idx_jobs_active_priority_created')
  `);
  assert.equal(res.rowCount, 1, 'idx_jobs_active_priority_created must exist');
  const row = res.rows[0];
  assert.equal(row.indisvalid, true);
  assert.equal(row.indisready, true);
  assert.equal(row.indisunique, false);
  assert.equal(row.amname, 'btree');
  assert.equal(row.on_jobs, true);
  assert.equal(Number(row.indnkeyatts), 2);
  assert.equal(Number(row.indnatts), 2);
  assert.equal(row.k1, 'priority');
  assert.equal(Number(row.k1_opts), 3, 'priority must be DESC NULLS FIRST');
  assert.equal(row.k2, 'created_at');
  assert.equal(Number(row.k2_opts), 0, 'created_at must be ASC NULLS LAST');
  assert.equal(row.pred, "(status = ANY (ARRAY['PENDING'::text, 'PROCESSING'::text]))");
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

maybe('fresh install records migration 228 after 227 with valid idx_jobs_active_priority_created', async () => {
  const pool = new pg.Pool({ connectionString: TEST_DB_URL });
  try {
    const mig = await pool.query(`SELECT version FROM schema_migrations WHERE version IN (225, 226, 227, 228) ORDER BY version`);
    assert.deepEqual(mig.rows.map((r) => Number(r.version)), [225, 226, 227, 228]);
    await assertIndexValid(pool);
  } finally {
    await pool.end();
  }
});

maybe('upgrading from migration 227 with active jobs and rebuilding a mismatched index succeeds cleanly', async () => {
  const adminUrl = new URL(TEST_DB_URL);
  adminUrl.pathname = '/postgres';
  const tempDbName = `m228_upgrade_${process.pid}_${Date.now()}`;
  const tempDbUrl = new URL(TEST_DB_URL);
  tempDbUrl.pathname = `/${tempDbName}`;

  const adminPool = new pg.Pool({ connectionString: adminUrl.toString() });
  let tempPool: InstanceType<typeof pg.Pool> | undefined;
  try {
    await adminPool.query(`CREATE DATABASE ${tempDbName}`);
    tempPool = new pg.Pool({ connectionString: tempDbUrl.toString() });
    await applyMigrationsUpTo(tempPool, 227);

    await tempPool.query(`
      INSERT INTO jobs(type, status, payload, priority, max_attempts, run_after, idempotency_key)
      VALUES
        ('ENRICH_CHANNEL', 'PENDING', '{}'::jsonb, 23, 3, now() - interval '1 minute', 'm228-seed-pending'),
        ('ENRICH_CHANNEL', 'PROCESSING', '{}'::jsonb, 40, 3, now() - interval '2 minutes', 'm228-seed-proc')
    `);

    // Wrong definition (missing PROCESSING from predicate) to verify self-heal rebuild.
    await tempPool.query(`
      CREATE INDEX idx_jobs_active_priority_created
        ON public.jobs (priority DESC, created_at ASC)
        WHERE status = 'PENDING'
    `);

    execFileSync('npx', ['tsx', 'scripts/runMigrations.ts'], {
      cwd: REPO_ROOT,
      env: { ...process.env, DATABASE_URL: tempDbUrl.toString(), PGSSL: 'disable' },
      stdio: 'pipe',
    });

    const mig = await tempPool.query(`SELECT version FROM schema_migrations WHERE version IN (227, 228) ORDER BY version`);
    assert.deepEqual(mig.rows.map((r) => Number(r.version)), [227, 228]);
    await assertIndexValid(tempPool);

    const preserved = await tempPool.query(`SELECT idempotency_key, status, priority FROM jobs WHERE idempotency_key LIKE 'm228-seed-%' ORDER BY priority DESC`);
    assert.deepEqual(preserved.rows, [
      { idempotency_key: 'm228-seed-proc', status: 'PROCESSING', priority: 40 },
      { idempotency_key: 'm228-seed-pending', status: 'PENDING', priority: 23 },
    ]);
  } finally {
    await tempPool?.end().catch(() => undefined);
    await adminPool.query(`DROP DATABASE IF EXISTS ${tempDbName} WITH (FORCE)`).catch(() => undefined);
    await adminPool.end();
  }
});

maybe('loadQueueStatus listing query uses idx_jobs_active_priority_created without Sort/Gather Merge and preserves strict FIFO priority ordering', async () => {
  const pool = new pg.Pool({ connectionString: TEST_DB_URL });
  const prefix = 'm228-plan-';
  try {
    await pool.query(`DELETE FROM jobs WHERE idempotency_key LIKE $1`, [`${prefix}%`]);
    await pool.query(`
      INSERT INTO jobs(type, status, payload, priority, max_attempts, run_after, idempotency_key, created_at)
      SELECT
        CASE WHEN g % 3 = 0 THEN 'VERIFY_CHANNEL_ADMISSION' WHEN g % 3 = 1 THEN 'RETRY_COMMUNITY_ACQUISITION' ELSE 'CLASSIFY_DISCOVERED_CHANNEL' END,
        CASE WHEN g % 200 = 0 THEN 'PROCESSING' WHEN g % 200 = 100 THEN 'PENDING' WHEN g % 5 = 0 THEN 'COMPLETED' ELSE 'PENDING' END,
        '{}'::jsonb,
        CASE WHEN g % 100 = 0 THEN 40 WHEN g % 10 = 0 THEN 23 ELSE 15 END,
        3,
        now() - interval '1 minute',
        $1 || g,
        now() - ((50000 - g) || ' seconds')::interval
      FROM generate_series(1, 50000) g
    `, [prefix]);
    await pool.query('ANALYZE jobs');

    const planRes = await pool.query(`EXPLAIN (ANALYZE, BUFFERS) ${LISTING_SQL}`);
    const planText = planRes.rows.map((r: any) => r['QUERY PLAN']).join('\n');
    console.log(`--- PG 18 EXPLAIN (ANALYZE, BUFFERS) [MIGRATION 228 loadQueueStatus LIMIT 100] ---\n${planText}`);
    assert.match(planText, /idx_jobs_active_priority_created/, `expected migration 228 index in plan:\n${planText}`);
    assert.equal(/\bSort\s+Key:/i.test(planText), false, `expected zero Sort node:\n${planText}`);
    assert.equal(/Gather Merge/i.test(planText), false, `expected zero Gather Merge node:\n${planText}`);

    // Confirm exact ordering and status filtering match unindexed sort.
    const rowsRes = await pool.query(LISTING_SQL);
    assert.equal(rowsRes.rows.length, 100);
    for (let i = 0; i < rowsRes.rows.length; i++) {
      assert.ok(rowsRes.rows[i].status === 'PENDING' || rowsRes.rows[i].status === 'PROCESSING');
      if (i > 0) {
        const prev = rowsRes.rows[i - 1];
        const curr = rowsRes.rows[i];
        const prevPrio = Number(prev.priority);
        const currPrio = Number(curr.priority);
        assert.ok(
          prevPrio > currPrio
          || (prevPrio === currPrio && new Date(prev.created_at).getTime() <= new Date(curr.created_at).getTime()),
          `row ${i} violated (priority DESC, created_at ASC) order`,
        );
      }
    }
    const hasProc = rowsRes.rows.some((r: any) => r.status === 'PROCESSING');
    const hasPend = rowsRes.rows.some((r: any) => r.status === 'PENDING');
    assert.ok(hasProc && hasPend, 'top-100 slice must preserve both PROCESSING and PENDING statuses');
  } finally {
    await pool.query(`DELETE FROM jobs WHERE idempotency_key LIKE $1`, [`${prefix}%`]);
    await pool.end();
  }
});

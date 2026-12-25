import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import pg from 'pg';
import { buildClaimJobSelectSql, claimNextJob, getDb } from './dbCore';
import { nonAiClassificationEligibilitySql } from './classificationDecoupling';

const TEST_DB_URL = process.env.CLAIM_NEXT_JOB_TEST_DATABASE_URL || '';
const maybe = TEST_DB_URL ? test : test.skip;

maybe('migration 226 index exists, is valid, and PG 18 plans the exact single-type claim SQL without sorting behind 10k unrelated higher-priority rows', async () => {
  process.env.DATABASE_URL = TEST_DB_URL;
  process.env.ACQUISITION_JOB_CLOCK_V2_ENABLED = 'true';
  const db = await getDb();

  // 1. Verify index exists, is valid/ready, and has exact key/direction/predicate definition.
  const idx = await db.query(`
    SELECT c.oid, i.indisvalid, i.indisready, i.indisunique, am.amname,
           pg_get_expr(i.indpred, i.indrelid) AS pred,
           pg_get_indexdef(i.indexrelid, 1, true) AS k1,
           pg_get_indexdef(i.indexrelid, 2, true) AS k2,
           pg_get_indexdef(i.indexrelid, 3, true) AS k3,
           (i.indoption[1] & 1) AS k2_desc,
           (i.indoption[2] & 3) AS k3_opts
    FROM pg_class c
    JOIN pg_index i ON i.indexrelid = c.oid
    JOIN pg_am am ON am.oid = c.relam
    WHERE c.oid = to_regclass('public.idx_jobs_pending_type_priority_clock')
  `);
  assert.equal(idx.rowCount, 1);
  assert.equal(idx.rows[0].indisvalid, true);
  assert.equal(idx.rows[0].indisready, true);
  assert.equal(idx.rows[0].indisunique, false);
  assert.equal(idx.rows[0].amname, 'btree');
  assert.equal(idx.rows[0].pred, "(status = 'PENDING'::text)");
  assert.equal(idx.rows[0].k1, 'type');
  assert.equal(idx.rows[0].k2, 'priority');
  assert.equal(Number(idx.rows[0].k2_desc), 1, 'priority must be DESC');
  assert.equal(idx.rows[0].k3, 'first_enqueued_at');
  assert.equal(Number(idx.rows[0].k3_opts), 0, 'first_enqueued_at must be ASC NULLS LAST');

  // 2. Seed 10,000 unrelated priority-40 rows + 100 target priority-23 rows inside try/finally.
  const targetType = 'EXPLAIN_TARGET_TYPE_226';
  const noiseType = 'EXPLAIN_NOISE_TYPE_226';
  const pool = new pg.Pool({ connectionString: TEST_DB_URL });
  let client: Awaited<ReturnType<typeof pool.connect>> | undefined;
  try {
    await db.query(`DELETE FROM jobs WHERE type = ANY($1::text[])`, [[targetType, noiseType]]);
    await db.query(`
      INSERT INTO jobs(type, status, payload, priority, max_attempts, run_after, idempotency_key, first_enqueued_at, created_at)
      SELECT $1, 'PENDING', '{}'::jsonb, 40, 3, now() - interval '1 minute', 'noise-226-' || g,
             now() - ((10001 - g) || ' seconds')::interval,
             now() - ((10001 - g) || ' seconds')::interval
      FROM generate_series(1, 10000) g
    `, [noiseType]);
    await db.query(`
      INSERT INTO jobs(type, status, payload, priority, max_attempts, run_after, idempotency_key, first_enqueued_at, created_at)
      SELECT $1, 'PENDING', jsonb_build_object('seq', g), 23, 3, now() - interval '1 minute', 'target-226-' || g,
             now() - ((200 - g) || ' seconds')::interval,
             now() - ((200 - g) || ' seconds')::interval
      FROM generate_series(1, 100) g
    `, [targetType]);
    await db.query('ANALYZE jobs');

    client = await pool.connect();
    const claimSql = buildClaimJobSelectSql(
      'priority DESC,first_enqueued_at ASC',
      nonAiClassificationEligibilitySql('$7', '$8'),
      true,
    );
    const planRes = await client.query(
      `EXPLAIN (ANALYZE, BUFFERS) ${claimSql}`,
      [targetType, null, ['RECONCILIATION_REQUIRED'], [], false, false, true, false],
    );
    const planText = planRes.rows.map((r: any) => r['QUERY PLAN']).join('\n');
    console.log('--- PG 18 EXPLAIN (ANALYZE, BUFFERS) [EXACT SINGLE-TYPE CLAIM SQL] ---\n' + planText);
    assert.match(planText, /idx_jobs_pending_type_priority_clock/, `expected migration 226 index in plan:\n${planText}`);
    assert.equal(/\bSort\s+Key:/i.test(planText), false, `expected zero Sort node on single-type fast path:\n${planText}`);
  } finally {
    client?.release();
    await pool.end();
    await db.query(`DELETE FROM jobs WHERE type = ANY($1::text[])`, [[targetType, noiseType]]);
  }
});

maybe('20 concurrent workers claim 20 distinct jobs with zero duplicates and preserve priority/FIFO ordering', async () => {
  process.env.DATABASE_URL = TEST_DB_URL;
  process.env.ACQUISITION_JOB_CLOCK_V2_ENABLED = 'true';
  const db = await getDb();
  const type = 'CONCURRENT_CLAIM_TEST_226';

  try {
    await db.query(`DELETE FROM jobs WHERE type = $1`, [type]);
    const expectedKeys: string[] = [];
    for (let i = 0; i < 20; i++) {
      const priority = i < 5 ? 25 : i < 12 ? 23 : 21;
      const key = `conc-226-${String(i).padStart(2, '0')}`;
      expectedKeys.push(key);
      const offsetSec = 1000 - i * 10;
      await db.query(`
        INSERT INTO jobs(type, status, payload, priority, max_attempts, run_after, idempotency_key, first_enqueued_at, created_at)
        VALUES ($1, 'PENDING', jsonb_build_object('seq', $2::int, 'key', $3::text), $4, 3, now() - interval '1 minute', $3,
                now() - ($5::int || ' seconds')::interval,
                now() - ($6::int || ' seconds')::interval)
      `, [type, i, key, priority, offsetSec, 500 + i]); // created_at intentionally reversed vs first_enqueued_at
    }

    const first3: string[] = [];
    for (let k = 0; k < 3; k++) {
      const c = await claimNextJob(`seq-worker-${k}`, [type]);
      assert.ok(c);
      first3.push(String(c.payload.key));
    }
    assert.deepEqual(first3, expectedKeys.slice(0, 3));

    const results = await Promise.all(
      Array.from({ length: 20 }, (_, w) => claimNextJob(`conc-worker-${w}`, [type])),
    );
    const claimed = results.filter((j): j is NonNullable<typeof j> => Boolean(j));
    assert.equal(claimed.length, 17, 'all 17 remaining jobs must be claimed exactly once');
    assert.equal(new Set(claimed.map((j) => j.id)).size, 17, 'zero duplicate claims allowed across 20 concurrent workers');
    assert.deepEqual([...first3, ...claimed.map((j) => String(j.payload.key))].sort(), expectedKeys.slice().sort());
  } finally {
    await db.query(`DELETE FROM job_attempts WHERE job_id IN (SELECT id FROM jobs WHERE type = $1)`, [type]);
    await db.query(`DELETE FROM jobs WHERE type = $1`, [type]);
  }
});

maybe('multi-type claimNextJob preserves exact global priority DESC, first_enqueued_at ASC FIFO ordering', async () => {
  process.env.DATABASE_URL = TEST_DB_URL;
  process.env.ACQUISITION_JOB_CLOCK_V2_ENABLED = 'true';
  const db = await getDb();
  const typeA = 'MULTI_TYPE_A_226';
  const typeB = 'MULTI_TYPE_B_226';

  try {
    await db.query(`DELETE FROM jobs WHERE type = ANY($1::text[])`, [[typeA, typeB]]);
    await db.query(`
      INSERT INTO jobs(type, status, payload, priority, max_attempts, run_after, idempotency_key, first_enqueued_at, created_at)
      VALUES
        ($1, 'PENDING', '{"tag":"b-p25-old"}'::jsonb, 25, 3, now() - interval '1 minute', 'mt-226-1', now() - interval '500 seconds', now() - interval '100 seconds'),
        ($2, 'PENDING', '{"tag":"a-p25-new"}'::jsonb, 25, 3, now() - interval '1 minute', 'mt-226-2', now() - interval '400 seconds', now() - interval '600 seconds'),
        ($2, 'PENDING', '{"tag":"a-p23-old"}'::jsonb, 23, 3, now() - interval '1 minute', 'mt-226-3', now() - interval '900 seconds', now() - interval '50 seconds'),
        ($1, 'PENDING', '{"tag":"b-p23-new"}'::jsonb, 23, 3, now() - interval '1 minute', 'mt-226-4', now() - interval '300 seconds', now() - interval '700 seconds'),
        ($1, 'PENDING', '{"tag":"b-p21"}'::jsonb,     21, 3, now() - interval '1 minute', 'mt-226-5', now() - interval '999 seconds', now() - interval '999 seconds')
    `, [typeB, typeA]);

    const order: string[] = [];
    for (let i = 0; i < 5; i++) {
      const c = await claimNextJob(`mt-worker-${i}`, [typeA, typeB]);
      assert.ok(c);
      order.push(String(c.payload.tag));
    }
    assert.deepEqual(order, ['b-p25-old', 'a-p25-new', 'a-p23-old', 'b-p23-new', 'b-p21']);
    assert.equal(await claimNextJob('mt-worker-done', [typeA, typeB]), null);
  } finally {
    await db.query(`DELETE FROM job_attempts WHERE job_id IN (SELECT id FROM jobs WHERE type = ANY($1::text[]))`, [[typeA, typeB]]);
    await db.query(`DELETE FROM jobs WHERE type = ANY($1::text[])`, [[typeA, typeB]]);
  }
});

maybe('claimNextJob claims the exact row admitted after skipping a budget-guard-denied row', async () => {
  process.env.DATABASE_URL = TEST_DB_URL;
  process.env.ACQUISITION_JOB_CLOCK_V2_ENABLED = 'true';
  const db = await getDb();
  const type = 'GUARD_CLAIM_TEST_226';

  try {
    await db.query(`DELETE FROM jobs WHERE type = $1`, [type]);
    await db.query(`
      INSERT INTO jobs(type, status, payload, priority, max_attempts, run_after, idempotency_key, first_enqueued_at, created_at)
      VALUES
        ($1, 'PENDING', '{"tag":"deny"}'::jsonb, 25, 3, now() - interval '1 minute', 'guard-226-deny', now() - interval '100 seconds', now() - interval '100 seconds'),
        ($1, 'PENDING', '{"tag":"allow"}'::jsonb, 25, 3, now() - interval '1 minute', 'guard-226-allow', now() - interval '50 seconds', now() - interval '50 seconds')
    `, [type]);

    const claimed = await claimNextJob('guard-worker', [type], undefined, undefined, [{
      types: [type],
      lockSql: 'SELECT 1',
      isAdmitted: async (_client: any, candidate: any) => ({
        admitted: candidate?.payload?.tag === 'allow',
        exhausted: false,
      }),
    }]);
    assert.ok(claimed);
    assert.equal(claimed.payload.tag, 'allow');

    const deniedRow = await db.query(`SELECT status, attempts FROM jobs WHERE idempotency_key = 'guard-226-deny'`);
    assert.equal(deniedRow.rows[0].status, 'PENDING');
    assert.equal(Number(deniedRow.rows[0].attempts), 0);
  } finally {
    await db.query(`DELETE FROM job_attempts WHERE job_id IN (SELECT id FROM jobs WHERE type = $1)`, [type]);
    await db.query(`DELETE FROM jobs WHERE type = $1`, [type]);
  }
});

maybe('upgrading a genuinely pre-162 database with PENDING jobs builds migration 226 index after migration 162 commits and preserves jobs', async () => {
  const baseUrl = new URL(TEST_DB_URL);
  const adminUrl = new URL(TEST_DB_URL);
  adminUrl.pathname = '/postgres';
  const tempDbName = `pre162_upgrade_226_${process.pid}_${Date.now()}`;
  const tempDbUrl = new URL(TEST_DB_URL);
  tempDbUrl.pathname = `/${tempDbName}`;

  const adminPool = new pg.Pool({ connectionString: adminUrl.toString() });
  let tempPool: InstanceType<typeof pg.Pool> | undefined;
  try {
    await adminPool.query(`CREATE DATABASE ${tempDbName}`);
    tempPool = new pg.Pool({ connectionString: tempDbUrl.toString() });

    await tempPool.query(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        version INTEGER PRIMARY KEY,
        name TEXT NOT NULL,
        applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
      )
    `);
    const migrationsDir = path.resolve(path.dirname(new URL(import.meta.url).pathname), 'db', 'migrations');
    const pre162Files = fs.readdirSync(migrationsDir)
      .filter((f) => f.endsWith('.sql') && Number(f.split('_')[0]) < 162)
      .sort();
    assert.ok(pre162Files.length > 0, 'expected pre-162 migrations on disk');

    const client = await tempPool.connect();
    try {
      for (const file of pre162Files) {
        const version = Number(file.split('_')[0]);
        const sql = fs.readFileSync(path.join(migrationsDir, file), 'utf8');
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

    const colBefore = await tempPool.query(`
      SELECT 1 FROM information_schema.columns
       WHERE table_schema = 'public' AND table_name = 'jobs' AND column_name = 'first_enqueued_at'
    `);
    assert.equal(colBefore.rowCount, 0, 'pre-162 database must not have first_enqueued_at yet');

    await tempPool.query(`
      INSERT INTO jobs(type, status, payload, priority, max_attempts, run_after, idempotency_key)
      VALUES ('PRE162_PENDING_JOB', 'PENDING', '{"origin":"pre162"}'::jsonb, 23, 3, now() - interval '1 minute', 'pre162-job-1')
    `);

    execFileSync('npx', ['tsx', 'scripts/runMigrations.ts'], {
      cwd: path.resolve(path.dirname(new URL(import.meta.url).pathname), '..'),
      env: { ...process.env, DATABASE_URL: tempDbUrl.toString(), PGSSL: 'disable' },
      stdio: 'pipe',
    });

    const applied = await tempPool.query(`SELECT version FROM schema_migrations WHERE version IN (162, 226) ORDER BY version`);
    assert.deepEqual(applied.rows.map((r) => Number(r.version)), [162, 226]);

    const idx = await tempPool.query(`
      SELECT i.indisvalid, i.indisready, (i.indoption[1] & 1) AS k2_desc, (i.indoption[2] & 3) AS k3_opts
        FROM pg_class c
        JOIN pg_index i ON i.indexrelid = c.oid
       WHERE c.oid = to_regclass('public.idx_jobs_pending_type_priority_clock')
    `);
    assert.equal(idx.rowCount, 1, 'idx_jobs_pending_type_priority_clock must exist after pre-162 upgrade');
    assert.equal(idx.rows[0].indisvalid, true);
    assert.equal(idx.rows[0].indisready, true);
    assert.equal(Number(idx.rows[0].k2_desc), 1);
    assert.equal(Number(idx.rows[0].k3_opts), 0);

    const preserved = await tempPool.query(`SELECT type, status, payload FROM jobs WHERE idempotency_key = 'pre162-job-1'`);
    assert.equal(preserved.rowCount, 1, 'pre-162 PENDING job must be preserved');
    assert.equal(preserved.rows[0].type, 'PRE162_PENDING_JOB');
    assert.equal(preserved.rows[0].status, 'PENDING');
    assert.deepEqual(preserved.rows[0].payload, { origin: 'pre162' });
  } finally {
    await tempPool?.end().catch(() => undefined);
    await adminPool.query(`DROP DATABASE IF EXISTS ${tempDbName} WITH (FORCE)`).catch(() => undefined);
    await adminPool.end();
    void baseUrl;
  }
});


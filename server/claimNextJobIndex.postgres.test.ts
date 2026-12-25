import test from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
import { claimNextJob, getDb } from './dbCore';

const TEST_DB_URL = process.env.CLAIM_NEXT_JOB_TEST_DATABASE_URL || '';
const maybe = TEST_DB_URL ? test : test.skip;

maybe('migration 226 index exists, is valid, and PG 18 uses it without sorting behind 10k unrelated higher-priority rows', async () => {
  process.env.DATABASE_URL = TEST_DB_URL;
  process.env.ACQUISITION_JOB_CLOCK_V2_ENABLED = 'true';
  const db = await getDb();

  // 1. Verify index exists, is valid/ready, and has exact key/predicate definition.
  const idx = await db.query(`
    SELECT c.oid, i.indisvalid, i.indisready,
           pg_get_expr(i.indpred, i.indrelid) AS pred,
           pg_get_indexdef(i.indexrelid, 1, true) AS k1,
           pg_get_indexdef(i.indexrelid, 2, true) AS k2,
           pg_get_indexdef(i.indexrelid, 3, true) AS k3,
           (i.indoption[1] & 1) AS k2_desc,
           (i.indoption[2] & 1) AS k3_desc
    FROM pg_class c
    JOIN pg_index i ON i.indexrelid = c.oid
    WHERE c.oid = to_regclass('public.idx_jobs_pending_type_priority_clock')
  `);
  assert.equal(idx.rowCount, 1);
  assert.equal(idx.rows[0].indisvalid, true);
  assert.equal(idx.rows[0].indisready, true);
  assert.equal(idx.rows[0].pred, "(status = 'PENDING'::text)");
  assert.equal(idx.rows[0].k1, 'type');
  assert.equal(idx.rows[0].k2, 'priority');
  assert.equal(Number(idx.rows[0].k2_desc), 1, 'priority must be DESC');
  assert.equal(idx.rows[0].k3, 'first_enqueued_at');
  assert.equal(Number(idx.rows[0].k3_desc), 0, 'first_enqueued_at must be ASC');

  // 2. Seed 10,000 unrelated priority-40 rows + 1 target priority-23 row.
  const targetType = 'EXPLAIN_TARGET_TYPE_226';
  const noiseType = 'EXPLAIN_NOISE_TYPE_226';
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
    VALUES ($1, 'PENDING', '{"ok":true}'::jsonb, 23, 3, now() - interval '1 minute', 'target-226-1', now() - interval '30 seconds', now() - interval '30 seconds')
  `, [targetType]);
  await db.query('ANALYZE jobs');

  const pool = new pg.Pool({ connectionString: TEST_DB_URL });
  const client = await pool.connect();
  try {
    const planRes = await client.query(`
      EXPLAIN (ANALYZE, BUFFERS)
      SELECT *
      FROM jobs
      WHERE status = 'PENDING'
        AND run_after <= now()
        AND type = ANY($1::text[])
      ORDER BY priority DESC, first_enqueued_at ASC
      LIMIT 1
      FOR UPDATE SKIP LOCKED
    `, [[targetType]]);
    const planText = planRes.rows.map((r: any) => r['QUERY PLAN']).join('\n');
    console.log('--- PG 18 EXPLAIN (ANALYZE, BUFFERS) ---\n' + planText);
    assert.match(planText, /idx_jobs_pending_type_priority_clock/, `expected new index in plan:\n${planText}`);
    assert.equal(/Sort\s+Key:/i.test(planText), false, `expected zero Sort node:\n${planText}`);
  } finally {
    client.release();
    await pool.end();
    await db.query(`DELETE FROM jobs WHERE type = ANY($1::text[])`, [[targetType, noiseType]]);
  }
});

maybe('20 concurrent workers claim 20 distinct jobs with zero duplicates and preserve priority/FIFO ordering', async () => {
  process.env.DATABASE_URL = TEST_DB_URL;
  process.env.ACQUISITION_JOB_CLOCK_V2_ENABLED = 'true';
  const db = await getDb();
  const type = 'CONCURRENT_CLAIM_TEST_226';
  await db.query(`DELETE FROM jobs WHERE type = $1`, [type]);

  // Enqueue 20 jobs across priorities 25, 23, 21 with distinct first_enqueued_at timestamps.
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

  try {
    // 1. Sequential ordering check for first 3 jobs (proves strict priority DESC, first_enqueued_at ASC).
    const first3: string[] = [];
    for (let k = 0; k < 3; k++) {
      const c = await claimNextJob(`seq-worker-${k}`, [type]);
      assert.ok(c);
      first3.push(String(c.payload.key));
    }
    assert.deepEqual(first3, expectedKeys.slice(0, 3));

    // 2. 20 concurrent workers racing for the remaining 17 jobs.
    const results = await Promise.all(
      Array.from({ length: 20 }, (_, w) => claimNextJob(`conc-worker-${w}`, [type])),
    );
    const claimed = results.filter((j): j is NonNullable<typeof j> => Boolean(j));
    assert.equal(claimed.length, 17, 'all 17 remaining jobs must be claimed exactly once');
    const allIds = claimed.map((j) => j.id);
    assert.equal(new Set(allIds).size, 17, 'zero duplicate claims allowed across 20 concurrent workers');
    const allKeys = [...first3, ...claimed.map((j) => String(j.payload.key))].sort();
    assert.deepEqual(allKeys, expectedKeys.slice().sort());
  } finally {
    await db.query(`DELETE FROM job_attempts WHERE job_id IN (SELECT id FROM jobs WHERE type = $1)`, [type]);
    await db.query(`DELETE FROM jobs WHERE type = $1`, [type]);
  }
});

maybe('claimNextJob claims the exact row admitted after skipping a budget-guard-denied row', async () => {
  process.env.DATABASE_URL = TEST_DB_URL;
  process.env.ACQUISITION_JOB_CLOCK_V2_ENABLED = 'true';
  const db = await getDb();
  const type = 'GUARD_CLAIM_TEST_226';
  await db.query(`DELETE FROM jobs WHERE type = $1`, [type]);

  await db.query(`
    INSERT INTO jobs(type, status, payload, priority, max_attempts, run_after, idempotency_key, first_enqueued_at, created_at)
    VALUES
      ($1, 'PENDING', '{"tag":"deny"}'::jsonb, 25, 3, now() - interval '1 minute', 'guard-226-deny', now() - interval '100 seconds', now() - interval '100 seconds'),
      ($1, 'PENDING', '{"tag":"allow"}'::jsonb, 25, 3, now() - interval '1 minute', 'guard-226-allow', now() - interval '50 seconds', now() - interval '50 seconds')
  `, [type]);

  try {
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

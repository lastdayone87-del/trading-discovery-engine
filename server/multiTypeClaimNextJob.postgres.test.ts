import test from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';

const TEST_DB_URL = process.env.MULTITYPE_CLAIM_TEST_DATABASE_URL || '';
const maybe = TEST_DB_URL ? test : test.skip;

const TYPES_AB = ['MULTITYPE_TEST_A', 'MULTITYPE_TEST_B'];
const TYPES_BC = ['MULTITYPE_TEST_B', 'MULTITYPE_TEST_C'];
const TYPES_ABC = ['MULTITYPE_TEST_A', 'MULTITYPE_TEST_B', 'MULTITYPE_TEST_C'];

async function seedJob(
  pool: InstanceType<typeof pg.Pool>,
  ids: string[],
  type: string,
  priority: number,
  firstEnqueuedAt: string,
  key: string,
  runAfterOffset = '-1 minute',
): Promise<string> {
  const res = await pool.query(
    `INSERT INTO jobs(type, status, payload, priority, max_attempts, run_after, idempotency_key, first_enqueued_at, created_at)
     VALUES ($1, 'PENDING', '{}'::jsonb, $2, 3, now() + $3::interval, $4, $5::timestamptz, $5::timestamptz)
     RETURNING id`,
    [type, priority, runAfterOffset, key, firstEnqueuedAt],
  );
  const id = String(res.rows[0].id);
  ids.push(id);
  return id;
}

maybe('multi-type claimNextJob preserves global priority, FIFO, deterministic id tie-break, winner-only SKIP LOCKED, and zero duplicates under concurrency', async () => {
  process.env.DATABASE_URL = TEST_DB_URL;
  process.env.PGSSL = 'disable';
  process.env.ACQUISITION_JOB_CLOCK_V2_ENABLED = 'true';
  const dbCore = await import('./dbCore');
  const pool = new pg.Pool({ connectionString: TEST_DB_URL, max: 30 });
  const runSuffix = `${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const key = (n: string) => `mt-claim-${n}-${runSuffix}`;
  const ids: string[] = [];

  try {
    // 1. Empty types & exhausted queues return null cleanly.
    assert.equal(await dbCore.claimNextJob('mt-empty', []), null);
    assert.equal(await dbCore.claimNextJob('mt-none', TYPES_ABC), null);

    // 2. Competing priorities, equal-priority FIFO, and deterministic id ASC tie-break.
    const t0 = '2026-12-25T10:00:00.000Z';
    const t1 = '2026-12-25T10:01:00.000Z';
    const t2 = '2026-12-25T10:02:00.000Z';
    const idA30 = await seedJob(pool, ids, 'MULTITYPE_TEST_A', 30, t2, key('a30'));
    const idB30Old = await seedJob(pool, ids, 'MULTITYPE_TEST_B', 30, t0, key('b30-old'));
    const idCTie1 = await seedJob(pool, ids, 'MULTITYPE_TEST_C', 20, t1, key('c20-tie1'));
    const idATie2 = await seedJob(pool, ids, 'MULTITYPE_TEST_A', 20, t1, key('a20-tie2'));
    const idBFuture = await seedJob(pool, ids, 'MULTITYPE_TEST_B', 99, t0, key('b99-future'), '+1 hour');
    const idC10 = await seedJob(pool, ids, 'MULTITYPE_TEST_C', 10, t0, key('c10'));

    const expectedTieOrder = [idCTie1, idATie2].sort();
    const expectedOrder = [idB30Old, idA30, ...expectedTieOrder, idC10];

    const claimedOrder: string[] = [];
    // Include duplicate type name to verify deduplication.
    for (let i = 0; i < 6; i += 1) {
      const job = await dbCore.claimNextJob(`mt-order-${i}`, [...TYPES_ABC, 'MULTITYPE_TEST_A']);
      if (job) claimedOrder.push(job.id);
    }
    assert.deepEqual(claimedOrder, expectedOrder);
    assert.equal(claimedOrder.includes(idBFuture), false, 'future job must never be claimed');
    assert.equal(await dbCore.claimNextJob('mt-order-done', TYPES_ABC), null);

    // 3. SKIP LOCKED without priority inversion or locking non-winning types.
    const lockA40 = await seedJob(pool, ids, 'MULTITYPE_TEST_A', 40, t0, key('lock-a40'));
    const lockA35 = await seedJob(pool, ids, 'MULTITYPE_TEST_A', 35, t1, key('lock-a35'));
    const lockB20 = await seedJob(pool, ids, 'MULTITYPE_TEST_B', 20, t0, key('lock-b20'));

    const holder = await pool.connect();
    try {
      await holder.query('BEGIN');
      const held = await holder.query(`SELECT id FROM jobs WHERE id = $1 FOR UPDATE`, [lockA40]);
      assert.equal(held.rowCount, 1);

      // Worker 2 must skip locked A(40) and pick A(35), NOT invert to B(20).
      const w2 = await dbCore.claimNextJob('mt-skip-w2', TYPES_AB);
      assert.equal(w2?.id, lockA35, 'SKIP LOCKED must pick next highest priority in type A, not invert to type B');

      // Type B's top row must remain unlocked and claimable by another worker.
      const w3 = await dbCore.claimNextJob('mt-skip-w3', TYPES_AB);
      assert.equal(w3?.id, lockB20, 'non-winning type B row must not remain locked');

      // After holder releases lockA40, A(40) is immediately claimable (zero starvation).
      await holder.query('ROLLBACK');
      const w4 = await dbCore.claimNextJob('mt-skip-w4', TYPES_AB);
      assert.equal(w4?.id, lockA40);
    } finally {
      await holder.query('ROLLBACK').catch(() => undefined);
      holder.release();
    }

    // 4. 20 concurrent workers claiming overlapping multi-type sets: zero duplicates, all jobs claimed.
    const concIds: string[] = [];
    for (let i = 0; i < 40; i += 1) {
      const t = TYPES_ABC[i % 3];
      const prio = [10, 15, 20, 25][i % 4];
      const ts = new Date(Date.UTC(2026, 11, 25, 11, 0, i)).toISOString();
      concIds.push(await seedJob(pool, ids, t, prio, ts, key(`conc-${i}`)));
    }
    const seen = new Set<string>();
    const results: string[] = [];
    await Promise.all(
      Array.from({ length: 20 }, async (_, idx) => {
        const subset = idx % 3 === 0 ? TYPES_AB : idx % 3 === 1 ? TYPES_BC : TYPES_ABC;
        for (;;) {
          const job = await dbCore.claimNextJob(`mt-conc-${idx}`, subset);
          if (!job) break;
          assert.equal(seen.has(job.id), false, `duplicate claim detected for ${job.id}`);
          seen.add(job.id);
          results.push(job.id);
        }
      }),
    );
    // Clean up any leftover type-A rows if all type-A workers finished first? Wait: TYPES_ABC workers drain A/B/C!
    assert.equal(results.length, 40, 'all 40 seeded jobs must be claimed with zero losses or duplicates');
    assert.equal(seen.size, 40);

    // 5. Query plan check on multi-type LATERAL peek uses idx_jobs_pending_type_priority_clock.
    // Seed enough pending rows + ANALYZE so PG 18's cost model evaluates the real index plan
    // even on a fresh, otherwise empty CI database.
    const planSeedRes = await pool.query(
      `INSERT INTO jobs(type, status, payload, priority, max_attempts, run_after, idempotency_key, first_enqueued_at, created_at)
       SELECT
         CASE WHEN g % 3 = 0 THEN 'MULTITYPE_TEST_A' WHEN g % 3 = 1 THEN 'MULTITYPE_TEST_B' ELSE 'MULTITYPE_TEST_C' END,
         'PENDING', '{}'::jsonb, 15, 3, now() - interval '1 minute',
         $1 || '-' || g,
         now() - ((600 - g) || ' seconds')::interval,
         now() - ((600 - g) || ' seconds')::interval
       FROM generate_series(1, 600) g
       RETURNING id`,
      [key('plan')],
    );
    for (const r of planSeedRes.rows) ids.push(String(r.id));
    await pool.query('ANALYZE jobs');

    const { nonAiClassificationEligibilitySql } = await import('./classificationDecoupling');
    const peekSql = dbCore.buildMultiTypeClaimPeekSql(nonAiClassificationEligibilitySql('$7', '$8'));
    const planRes = await pool.query(
      `EXPLAIN (ANALYZE, BUFFERS) ${peekSql}`,
      [TYPES_ABC, null, ['RECONCILIATION_REQUIRED'], [], false, false, false, false],
    );
    const planText = planRes.rows.map((r: any) => r['QUERY PLAN']).join('\n');
    console.log(`--- PG 18 MULTI-TYPE LATERAL PEEK PLAN ---\n${planText}`);
    assert.match(planText, /idx_jobs_pending_type_priority_clock|idx_jobs_pending_type/, `expected type-leading index:\n${planText}`);
    assert.doesNotMatch(planText, /idx_jobs_pending_queue_age/, `must not fall back to global queue-age scan:\n${planText}`);
  } finally {
    if (ids.length) {
      await pool.query(`DELETE FROM jobs WHERE id = ANY($1::uuid[])`, [ids]).catch(() => undefined);
    }
    await pool.end();
    await (await dbCore.getDb()).end().catch(() => undefined);
  }
});

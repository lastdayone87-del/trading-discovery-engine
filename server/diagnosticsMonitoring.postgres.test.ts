import test from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
import { ENRICHMENT_DIAGNOSTIC_QUERIES, CLASSIFICATION_DIAGNOSTIC_QUERIES } from './enrichmentBacklogDiagnostics';

const TEST_DB_URL = process.env.DIAGNOSTICS_TEST_DATABASE_URL || '';

test('diagnostics monitoring migrations and rewritten queries preserve parity on PostgreSQL 18', { skip: !TEST_DB_URL }, async () => {
  const pool = new pg.Pool({ connectionString: TEST_DB_URL });
  const client = await pool.connect();
  try {
    // 1. Verify migration 225 index exists, is valid/ready, and matches exact definition.
    const idxRes = await client.query(`
      SELECT c.oid, i.indisvalid, i.indisready, i.indisunique, am.amname,
             i.indrelid = 'public.jobs'::regclass AS correct_table,
             pg_get_indexdef(i.indexrelid, 1, true) AS key1,
             pg_get_expr(i.indpred, i.indrelid) AS pred,
             pg_get_indexdef(i.indexrelid) AS def
      FROM pg_class c
      JOIN pg_index i ON i.indexrelid = c.oid
      JOIN pg_am am ON am.oid = c.relam
      WHERE c.oid = to_regclass('public.idx_jobs_adjudicator_deferral_channel')
    `);
    assert.equal(idxRes.rowCount, 1, 'idx_jobs_adjudicator_deferral_channel must exist');
    assert.equal(idxRes.rows[0].indisvalid, true);
    assert.equal(idxRes.rows[0].indisready, true);
    assert.equal(idxRes.rows[0].indisunique, false);
    assert.equal(idxRes.rows[0].amname, 'btree');
    assert.equal(idxRes.rows[0].correct_table, true);
    assert.equal(idxRes.rows[0].key1, "(payload ->> 'channelId'::text)");
    assert.equal(
      idxRes.rows[0].pred,
      "(((payload ->> 'adjudicatorDeferralReason'::text) IS NOT NULL) AND ((payload ->> 'channelId'::text) IS NOT NULL))",
    );
    assert.match(idxRes.rows[0].def, /ON public\.jobs USING btree \(\(\(payload ->> 'channelId'::text\)\)\)/);

    // 2. Seed fixtures for parity checks (channels, jobs, job_attempts).
    const reason = 'PRECISION_ADJUDICATOR_UNAVAILABLE_DEFERRED';
    const chResolved = 'UC_DIAG_TEST_RESOLVED_1';
    const chUncertain = 'UC_DIAG_TEST_UNCERTAIN_1';
    const chOtherType = 'UC_DIAG_TEST_OTHER_TYPE_1';
    await client.query(`
      INSERT INTO channels(channel_id, channel_name, youtube_url, country_status, discord_status, scan_status, discovery_source, first_seen, trading_status)
      VALUES
        ($1, 'Resolved', 'https://youtube.com/channel/1', 'CONFIRMED', 'NOT_FOUND', 'COMPLETED', 'automated_query', now(), 'TRADING_CONFIRMED'),
        ($2, 'Uncertain', 'https://youtube.com/channel/2', 'CONFIRMED', 'NOT_FOUND', 'ENRICHMENT_PENDING', 'automated_query', now(), 'UNCERTAIN'),
        ($3, 'OtherType', 'https://youtube.com/channel/3', 'CONFIRMED', 'NOT_FOUND', 'COMPLETED', 'automated_query', now(), 'NOT_TRADING')
      ON CONFLICT (channel_id) DO NOTHING
    `, [chResolved, chUncertain, chOtherType]);

    const jEnrich1 = '00000000-0000-4000-8000-00000000d101';
    const jEnrich2 = '00000000-0000-4000-8000-00000000d102';
    const jOther = '00000000-0000-4000-8000-00000000d103';
    const jOldCompleted = '00000000-0000-4000-8000-00000000d104';
    const jProc = '00000000-0000-4000-8000-00000000d105';
    const jFailedRecent = '00000000-0000-4000-8000-00000000d106';
    const jClassifyDone = '00000000-0000-4000-8000-00000000d107';

    await client.query(`
      INSERT INTO jobs(id, type, status, payload, priority, max_attempts, run_after, idempotency_key, created_at, updated_at, completed_at)
      VALUES
        ($1, 'ENRICH_CHANNEL', 'COMPLETED', jsonb_build_object('channelId', $8::text, 'adjudicatorDeferralReason', $11::text), 10, 3, now() - interval '30 minutes', 'diag-test-1', now() - interval '2 hours', now() - interval '20 minutes', now() - interval '20 minutes'),
        ($2, 'ENRICH_CHANNEL', 'PENDING',   jsonb_build_object('channelId', $9::text, 'adjudicatorDeferralReason', $11::text), 10, 3, now() + interval '1 hour',     'diag-test-2', now() - interval '40 minutes', now() - interval '10 minutes', NULL),
        ($3, 'PROCESS_DISCOVERED_CHANNEL', 'COMPLETED', jsonb_build_object('channelId', $10::text, 'adjudicatorDeferralReason', $11::text), 14, 3, now() - interval '50 minutes', 'diag-test-3', now() - interval '3 hours', now() - interval '50 minutes', now() - interval '50 minutes'),
        ($4, 'ENRICH_CHANNEL', 'COMPLETED', '{}'::jsonb, 10, 3, now() - interval '2 days', 'diag-test-4', now() - interval '2 days', now() - interval '2 days', now() - interval '2 days'),
        ($5, 'ENRICH_CHANNEL', 'PROCESSING', '{}'::jsonb, 10, 3, now() - interval '3 hours', 'diag-test-5', now() - interval '3 hours', now() - interval '5 minutes', NULL),
        ($6, 'ENRICH_CHANNEL', 'FAILED', '{}'::jsonb, 10, 3, now() - interval '30 minutes', 'diag-test-6', now() - interval '3 hours', now() - interval '30 minutes', now() - interval '30 minutes'),
        ($7, 'CLASSIFY_DISCOVERED_CHANNEL', 'COMPLETED', '{}'::jsonb, 23, 3, now() - interval '10 minutes', 'diag-test-7', now() - interval '10 minutes', now() - interval '10 minutes', now() - interval '10 minutes')
      ON CONFLICT (id) DO NOTHING
    `, [jEnrich1, jEnrich2, jOther, jOldCompleted, jProc, jFailedRecent, jClassifyDone, chResolved, chUncertain, chOtherType, reason]);

    // Include a recent attempt on an older completed job (edge case!).
    await client.query(`
      INSERT INTO job_attempts(job_id, attempt_number, generation, status, started_at, finished_at)
      VALUES
        ($1, 1, 0, 'COMPLETED', now() - interval '25 minutes', now() - interval '20 minutes'),
        ($2, 1, 0, 'PROCESSING', now() - interval '10 minutes', NULL),
        ($3, 1, 0, 'COMPLETED', now() - interval '5 minutes', now() - interval '2 minutes'),
        ($4, 1, 0, 'COMPLETED', now() - interval '8 minutes', now() - interval '6 minutes')
    `, [jEnrich1, jEnrich2, jOldCompleted, jClassifyDone]);

    // 3. Parity check: old vs new getAdjudicatorDeferralMetrics resolved count.
    const oldResolved = await client.query(`
      SELECT COUNT(DISTINCT c.channel_id)::int AS count
      FROM channels c
      WHERE c.trading_status <> 'UNCERTAIN'
        AND EXISTS (SELECT 1 FROM jobs j WHERE j.payload->>'channelId'=c.channel_id AND j.payload->>'adjudicatorDeferralReason'=$1)
    `, [reason]);
    const newResolved = await client.query(`
      SELECT COUNT(DISTINCT (j.payload->>'channelId'))::int AS count
      FROM jobs j
      JOIN channels c ON c.channel_id = (j.payload->>'channelId')
      WHERE j.payload->>'adjudicatorDeferralReason'=$1
        AND (j.payload->>'channelId') IS NOT NULL
        AND c.trading_status <> 'UNCERTAIN'
    `, [reason]);
    assert.deepEqual(newResolved.rows, oldResolved.rows);
    assert.equal(newResolved.rows[0].count, 2, 'must count resolved ENRICH and non-ENRICH deferral rows while excluding UNCERTAIN');

    // EXPLAIN check: planner uses idx_jobs_adjudicator_deferral_channel when seqscan disabled.
    await client.query('BEGIN');
    await client.query('SET LOCAL enable_seqscan = off');
    const plan = await client.query(`
      EXPLAIN
      SELECT COUNT(DISTINCT (j.payload->>'channelId'))::int AS count
      FROM jobs j
      JOIN channels c ON c.channel_id = (j.payload->>'channelId')
      WHERE j.payload->>'adjudicatorDeferralReason'=$1
        AND (j.payload->>'channelId') IS NOT NULL
        AND c.trading_status <> 'UNCERTAIN'
    `, [reason]);
    await client.query('ROLLBACK');
    const planText = plan.rows.map((r: any) => r['QUERY PLAN']).join('\n');
    assert.match(planText, /idx_jobs_adjudicator_deferral_channel/, `expected partial index in plan:\n${planText}`);

    // 4. Parity check: old vs new enrichmentBacklogDiagnostics throughput SQL.
    for (const [label, q] of [
      ['ENRICH_CHANNEL', ENRICHMENT_DIAGNOSTIC_QUERIES],
      ['CLASSIFY_DISCOVERED_CHANNEL', CLASSIFICATION_DIAGNOSTIC_QUERIES],
    ] as const) {
      const oldThroughput = await client.query(`
        WITH windows(label, minutes) AS (VALUES ('15m',15),('1h',60),('6h',360))
        SELECT
          w.label,
          COUNT(DISTINCT ja.id) FILTER (WHERE ja.started_at>=now()-(w.minutes||' minutes')::interval)::int AS attempts_started,
          COUNT(DISTINCT ja.id) FILTER (WHERE ja.finished_at>=now()-(w.minutes||' minutes')::interval)::int AS attempts_finished,
          COUNT(DISTINCT j.id) FILTER (WHERE j.completed_at>=now()-(w.minutes||' minutes')::interval AND j.status='COMPLETED')::int AS jobs_completed,
          COUNT(DISTINCT j.id) FILTER (WHERE j.updated_at>=now()-(w.minutes||' minutes')::interval AND j.status='FAILED')::int AS jobs_failed_current,
          COUNT(DISTINCT j.id) FILTER (WHERE j.updated_at>=now()-(w.minutes||' minutes')::interval AND j.status='PENDING' AND j.run_after>now())::int AS currently_deferred_recently_updated
        FROM windows w
        CROSS JOIN jobs j
        LEFT JOIN job_attempts ja ON ja.job_id=j.id
        WHERE j.type='${label}'
        GROUP BY w.label,w.minutes
        ORDER BY w.minutes
      `);
      const newThroughput = await client.query(q.throughput);
      assert.deepEqual(newThroughput.rows, oldThroughput.rows, `throughput parity failed for ${label}`);
    }

    // 5. Parity check: old vs new classificationResolutionMonitoring enrichmentJobs query.
    const oldEnrichJobs = await client.query(`
      SELECT status AS key,count(*)::int AS count,
             COALESCE(MAX(EXTRACT(EPOCH FROM(now()-run_after))/3600) FILTER (WHERE status='PENDING' AND run_after<=now()),0) AS oldest_due_hours
      FROM jobs
      WHERE type IN ('ENRICH_CHANNEL','PROCESS_DISCOVERED_CHANNEL')
        AND (status IN('PENDING','PROCESSING') OR updated_at>=now()-interval '24 hours')
      GROUP BY status
      ORDER BY status
    `);
    const newEnrichJobs = await client.query(`
      SELECT status AS key,
             SUM(cnt)::int AS count,
             COALESCE(MAX(oldest_due_hours),0) AS oldest_due_hours
      FROM (
        SELECT status,
               count(*)::int AS cnt,
               COALESCE(MAX(EXTRACT(EPOCH FROM(now()-run_after))/3600) FILTER (WHERE status='PENDING' AND run_after<=now()),0) AS oldest_due_hours
        FROM jobs
        WHERE type IN ('ENRICH_CHANNEL','PROCESS_DISCOVERED_CHANNEL')
          AND status IN ('PENDING','PROCESSING')
        GROUP BY status
        UNION ALL
        SELECT status,
               count(*)::int AS cnt,
               0::double precision AS oldest_due_hours
        FROM jobs
        WHERE type IN ('ENRICH_CHANNEL','PROCESS_DISCOVERED_CHANNEL')
          AND status IN ('COMPLETED','FAILED')
          AND COALESCE(completed_at, updated_at) >= now() - interval '24 hours'
        GROUP BY status
      ) scoped
      GROUP BY status
      ORDER BY status
    `);
    assert.equal(newEnrichJobs.rows.length, oldEnrichJobs.rows.length);
    for (let i = 0; i < oldEnrichJobs.rows.length; i++) {
      assert.equal(newEnrichJobs.rows[i].key, oldEnrichJobs.rows[i].key);
      assert.equal(newEnrichJobs.rows[i].count, oldEnrichJobs.rows[i].count);
      const oldHours = Number(oldEnrichJobs.rows[i].oldest_due_hours);
      const newHours = Number(newEnrichJobs.rows[i].oldest_due_hours);
      assert.ok(
        Math.abs(newHours - oldHours) < 1e-3,
        `oldest_due_hours mismatch for ${oldEnrichJobs.rows[i].key}: old=${oldHours} new=${newHours}`,
      );
    }
  } finally {
    client.release();
    await pool.end();
  }
});

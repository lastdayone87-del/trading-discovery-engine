import assert from 'node:assert/strict';
import test from 'node:test';
import { getActiveJobsForChannels, getAppSettings, getDb, recordQueryRunSightings, type QueryRunSighting } from './dbCore';

const dedicatedDatabaseUrl = process.env.STAGE1_BATCHING_TEST_DATABASE_URL;
if (dedicatedDatabaseUrl) process.env.DATABASE_URL = dedicatedDatabaseUrl;
const enabled = Boolean(dedicatedDatabaseUrl);
const maybe = enabled ? test : test.skip;

maybe('migration 224 creates a valid idx_jobs_active_channel_type index used by getActiveJobsForChannels', async () => {
  const db = await getDb();
  const jobIds: string[] = [];
  try {
    const idxCheck = await db.query(
      `SELECT i.indisvalid, i.indisready
         FROM pg_class c
         JOIN pg_index i ON i.indexrelid = c.oid
        WHERE c.oid = to_regclass('public.idx_jobs_active_channel_type')`,
    );
    assert.equal(idxCheck.rowCount, 1, 'idx_jobs_active_channel_type must exist');
    assert.equal(idxCheck.rows[0].indisvalid, true);
    assert.equal(idxCheck.rows[0].indisready, true);

    const insertJob = async (type: string, status: string, channelId: string | null, tag: string) => {
      const payload = channelId ? { channelId } : {};
      const res = await db.query(
        `INSERT INTO jobs(type, payload, priority, max_attempts, status, attempts, run_after, idempotency_key)
         VALUES($1, $2::jsonb, 20, 3, $3, 0, now(), $4)
         RETURNING id`,
        [type, JSON.stringify(payload), status, `s1batch-${tag}-${Date.now()}-${Math.random().toString(16).slice(2)}`],
      );
      jobIds.push(String(res.rows[0].id));
    };

    await insertJob('VERIFY_CHANNEL_ADMISSION', 'PENDING', 'UCbatchA', 'a-ver');
    await insertJob('ENRICH_CHANNEL', 'PROCESSING', 'UCbatchA', 'a-enr');
    await insertJob('CLASSIFY_DISCOVERED_CHANNEL', 'PENDING', 'UCbatchB', 'b-cls');
    await insertJob('VERIFY_CHANNEL_ADMISSION', 'COMPLETED', 'UCbatchC', 'c-done');
    await insertJob('ENRICH_CHANNEL', 'FAILED', 'UCbatchC', 'c-fail');
    await insertJob('VERIFY_CHANNEL_ADMISSION', 'PENDING', null, 'no-ch');

    const map = await getActiveJobsForChannels(['UCbatchA', 'UCbatchA', 'UCbatchB', 'UCbatchC', 'UCmissing']);
    assert.deepEqual([...(map.get('UCbatchA') || [])].sort(), ['ENRICH_CHANNEL', 'VERIFY_CHANNEL_ADMISSION']);
    assert.deepEqual([...(map.get('UCbatchB') || [])].sort(), ['CLASSIFY_DISCOVERED_CHANNEL']);
    assert.equal(map.has('UCbatchC'), false, 'terminal jobs must not appear as active');
    assert.equal(map.has('UCmissing'), false);

    // Run SET LOCAL + EXPLAIN on a single dedicated client inside a transaction
    // so PostgreSQL actually applies enable_seqscan = off on the small CI table.
    const planClient = await db.connect();
    let planText = '';
    try {
      await planClient.query('BEGIN');
      await planClient.query('SET LOCAL enable_seqscan = off');
      const planRes = await planClient.query(
        `EXPLAIN SELECT DISTINCT (payload->>'channelId') AS channel_id, type
           FROM jobs
          WHERE status IN ('PENDING','PROCESSING')
            AND (payload->>'channelId') IS NOT NULL
            AND type = ANY($1::text[])
            AND (payload->>'channelId') = ANY($2::text[])`,
        [['VERIFY_CHANNEL_ADMISSION', 'ENRICH_CHANNEL', 'CLASSIFY_DISCOVERED_CHANNEL'], ['UCbatchA', 'UCbatchB']],
      );
      planText = planRes.rows.map((r: any) => String(r['QUERY PLAN'] || '')).join('\n');
      await planClient.query('ROLLBACK');
    } finally {
      planClient.release();
    }
    assert.match(planText, /idx_jobs_active_channel_type/, `expected idx_jobs_active_channel_type in plan:\n${planText}`);
  } finally {
    if (jobIds.length) {
      await db.query(`DELETE FROM job_attempts WHERE job_id = ANY($1::uuid[])`, [jobIds]);
      await db.query(`DELETE FROM jobs WHERE id = ANY($1::uuid[])`, [jobIds]);
    }
  }
});

maybe('getAppSettings returns stored values and omits missing keys', async () => {
  const db = await getDb();
  const keyA = `test_s1_batch_a_${Date.now()}`;
  const keyB = `test_s1_batch_b_${Date.now()}`;
  try {
    await db.query(
      `INSERT INTO app_settings(setting_key, setting_value) VALUES($1,'true'),($2,'42')`,
      [keyA, keyB],
    );
    const map = await getAppSettings([keyA, keyA, keyB, `missing_${Date.now()}`]);
    assert.equal(map.get(keyA), 'true');
    assert.equal(map.get(keyB), '42');
    assert.equal(map.size, 2);
  } finally {
    await db.query(`DELETE FROM app_settings WHERE setting_key = ANY($1::text[])`, [[keyA, keyB]]);
  }
});

maybe('recordQueryRunSightings bulk unnest inserts 50 rows atomically and stays idempotent on replay', async () => {
  const db = await getDb();
  const uniqueQuery = `s1 batch test ${Date.now()}`;
  const qRes = await db.query(
    `INSERT INTO query_library(query, country, collection, intent, status, normalized_query, generation_mode)
     VALUES($1, 'US', 'batch_test', 'discovery', 'ACTIVE', $2, 'MANUAL')
     RETURNING id`,
    [uniqueQuery, uniqueQuery.toLowerCase()],
  );
  const queryId = Number(qRes.rows[0].id);
  const rRes = await db.query(
    `INSERT INTO query_runs(
       query_id, country, source, status, selection_strategy, selection_reason,
       provider_key, retrieval_surface, provider_capability, cost_domain, provider_allocation_snapshot
     )
     VALUES(
       $1, 'US', 'automated_query', 'RUNNING', 'TEST', 'stage1 page batching integration test',
       'youtube-search', 'YOUTUBE_NATIVE', 'SEARCH_YOUTUBE', 'YOUTUBE_DATA_API',
       '{"providerKey":"youtube-search","retrievalSurface":"YOUTUBE_NATIVE","capability":"SEARCH_YOUTUBE","costDomain":"YOUTUBE_DATA_API","continuationOwner":"PHASE_9"}'::jsonb
     )
     RETURNING id`,
    [queryId],
  );
  const runId = String(rRes.rows[0].id);

  const sightings: QueryRunSighting[] = Array.from({ length: 50 }, (_, idx) => ({
    channelId: `UCbatchSight${String(idx).padStart(4, '0')}`,
    resultRank: idx + 1,
    searchLane: 'CHANNEL',
    pageNumber: 1,
    wasKnown: idx % 2 === 0,
    persisted: idx % 3 === 0,
    countryOutcome: 'CONFIRMED',
    tradingOutcome: 'UNCERTAIN',
    funnelOutcome: 'CLASSIFICATION_PENDING',
    metadata: {
      country: 'US',
      channelName: idx === 0 ? '北斗交易系统 ✨' : `Channel ${idx}`,
      note: idx === 1 ? null : 'ok',
    },
  }));

  const prevFlag = process.env.STAGE1_PAGE_BATCHING_ENABLED;
  delete process.env.STAGE1_PAGE_BATCHING_ENABLED;
  try {
    await recordQueryRunSightings(runId, queryId, sightings);
    // Re-insert the exact same 50 rows to verify ON CONFLICT DO NOTHING idempotency.
    await recordQueryRunSightings(runId, queryId, sightings);
  } finally {
    if (prevFlag !== undefined) process.env.STAGE1_PAGE_BATCHING_ENABLED = prevFlag;
  }

  const csCount = await db.query(`SELECT COUNT(*)::int AS n FROM channel_sightings WHERE query_run_id = $1`, [runId]);
  const oeCount = await db.query(`SELECT COUNT(*)::int AS n FROM outcome_events WHERE query_run_id = $1 AND event_type = 'CHANNEL_OBSERVED'`, [runId]);
  assert.equal(csCount.rows[0].n, 50);
  assert.equal(oeCount.rows[0].n, 50);

  const unicodeRow = await db.query(`SELECT metadata->>'channelName' AS name FROM channel_sightings WHERE query_run_id = $1 AND channel_id = 'UCbatchSight0000'`, [runId]);
  assert.equal(unicodeRow.rows[0].name, '北斗交易系统 ✨');
  // outcome_events is append-only (rejects DELETE and ON DELETE SET NULL updates);
  // the CI job runs against a disposable PostgreSQL 17 service database.
});

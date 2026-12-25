import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import pg from 'pg';

const TEST_DB_URL = process.env.RECURRING_IO_LOOPS_TEST_DATABASE_URL || '';
const maybe = TEST_DB_URL ? test : test.skip;

maybe('reconcileStaleClassificationSightings preserves exact semantics, per-kind limits, and NULL safety on PG18', async () => {
  process.env.DATABASE_URL = TEST_DB_URL;
  process.env.PGSSL = 'disable';
  const dbCore = await import('./dbCore');
  const pool = new pg.Pool({ connectionString: TEST_DB_URL });
  const suffix = `${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
  const cid = (name: string) => `UCrio_${name}_${suffix}`;
  const runId = crypto.randomUUID();

  let queryId: number | null = null;
  const channelIds = [
    cid('confirmed'),
    cid('country_rej'),
    cid('non_trading'),
    cid('null_trading'),
    cid('still_pending'),
    cid('blocked_cls'),
    cid('blocked_proc'),
    cid('blocked_enrich'),
    cid('null_job_cid'),
    cid('orphan_old1'),
    cid('orphan_old2'),
    cid('orphan_fresh'),
    cid('orphan_ancient'),
    cid('orphan_blocked'),
    cid('stale_old2'),
  ];
  const jobKeys = [
    `rio-cls-${suffix}`,
    `rio-proc-${suffix}`,
    `rio-enrich-${suffix}`,
    `rio-null-${suffix}`,
    `rio-orphan-blk-${suffix}`,
  ];

  try {
    const qRes = await pool.query(
      `INSERT INTO query_library(query, country, collection, intent, status, normalized_query, generation_mode)
       VALUES ($1, 'US', 'rio_test', 'discovery', 'ACTIVE', $2, 'MANUAL') RETURNING id`,
      [`rio-stale-query-${suffix}`, `rio-stale-query-${suffix}`],
    );
    queryId = Number(qRes.rows[0].id);

    await pool.query(
      `INSERT INTO query_runs(
         id, query_id, country, source, status, selection_strategy, selection_reason,
         retrieval_lane, search_ordering, provider_key, retrieval_surface, provider_capability,
         cost_domain, provider_allocation_snapshot, started_at, completed_at
       ) VALUES (
         $1::uuid, $2, 'US', 'automated_query', 'COMPLETED', 'BASELINE', 'rio-test',
         'VIDEO', 'RELEVANCE', 'youtube-search', 'YOUTUBE_NATIVE', 'SEARCH_YOUTUBE',
         'YOUTUBE_DATA_API', '{}'::jsonb, now() - interval '2 hours', now() - interval '1 hour'
       )`,
      [runId, queryId],
    );

    const insertChannel = async (
      channelId: string,
      scanStatus: string,
      countryStatus: string,
      tradingStatus: string | null,
    ) => {
      await pool.query(
        `INSERT INTO channels(channel_id, channel_name, youtube_url, country, country_status, discord_status, trading_status, scan_status, discovery_source, first_seen)
         VALUES ($1, $2, $3, 'US', $4, 'UNKNOWN', $5, $6, 'rio-test', now())`,
        [channelId, `Name ${channelId}`, `https://youtube.com/channel/${channelId}`, countryStatus, tradingStatus, scanStatus],
      );
    };

    await insertChannel(cid('confirmed'), 'COMPLETED', 'CONFIRMED', 'TRADING_CONFIRMED');
    await insertChannel(cid('country_rej'), 'SKIPPED_NON_TRADING', 'REJECTED', 'TRADING_CONFIRMED');
    await insertChannel(cid('non_trading'), 'SKIPPED_NON_TRADING', 'CONFIRMED', 'HUMAN_REJECTED');
    await insertChannel(cid('null_trading'), 'NEEDS_REVIEW', 'CONFIRMED', null);
    await insertChannel(cid('still_pending'), 'CLASSIFICATION_PENDING', 'CONFIRMED', 'TRADING_CONFIRMED');
    await insertChannel(cid('blocked_cls'), 'COMPLETED', 'CONFIRMED', 'TRADING_CONFIRMED');
    await insertChannel(cid('blocked_proc'), 'COMPLETED', 'CONFIRMED', 'TRADING_CONFIRMED');
    await insertChannel(cid('blocked_enrich'), 'COMPLETED', 'CONFIRMED', 'TRADING_CONFIRMED');
    await insertChannel(cid('null_job_cid'), 'COMPLETED', 'CONFIRMED', 'TRADING_CONFIRMED');
    await insertChannel(cid('stale_old2'), 'COMPLETED', 'CONFIRMED', 'TRADING_CONFIRMED');

    const insertJob = async (key: string, type: string, status: string, payload: Record<string, unknown>) => {
      await pool.query(
        `INSERT INTO jobs(type, status, priority, idempotency_key, payload)
         VALUES ($1, $2, 21, $3, $4::jsonb)`,
        [type, status, key, JSON.stringify(payload)],
      );
    };

    await insertJob(jobKeys[0], 'CLASSIFY_DISCOVERED_CHANNEL', 'PENDING', { channelId: cid('blocked_cls') });
    await insertJob(jobKeys[1], 'PROCESS_DISCOVERED_CHANNEL', 'PROCESSING', { channelId: cid('blocked_proc') });
    await insertJob(jobKeys[2], 'ENRICH_CHANNEL', 'PENDING', { channelId: cid('blocked_enrich') });
    await insertJob(jobKeys[3], 'CLASSIFY_DISCOVERED_CHANNEL', 'PENDING', { channelId: null });
    await insertJob(jobKeys[4], 'CLASSIFY_DISCOVERED_CHANNEL', 'PENDING', { channelId: cid('orphan_blocked') });

    const insertSighting = async (channelId: string, page: number, ageSql: string) => {
      const r = await pool.query(
        `INSERT INTO channel_sightings(
           query_run_id, query_id, channel_id, result_rank, search_lane, page_number,
           was_known, persisted, country_outcome, trading_outcome, funnel_outcome, metadata, observed_at
         ) VALUES ($1::uuid, $2, $3, 1, 'VIDEO', $4, false, false, 'UNKNOWN', 'UNCERTAIN', 'CLASSIFICATION_PENDING', '{}'::jsonb, now() - ($5)::interval)
         RETURNING id`,
        [runId, queryId, channelId, page, ageSql],
      );
      return String(r.rows[0].id);
    };

    // Stale candidates (oldest -> newest)
    const sConfirmed = await insertSighting(cid('confirmed'), 1, '120 minutes');
    const sStaleOld2 = await insertSighting(cid('stale_old2'), 2, '110 minutes');
    const sCountryRej = await insertSighting(cid('country_rej'), 3, '100 minutes');
    const sNonTrading = await insertSighting(cid('non_trading'), 4, '90 minutes');
    const sNullTrading = await insertSighting(cid('null_trading'), 5, '80 minutes');
    const sNullJobCid = await insertSighting(cid('null_job_cid'), 6, '70 minutes');
    // Must stay pending
    const sStillPending = await insertSighting(cid('still_pending'), 7, '60 minutes');
    const sBlockedCls = await insertSighting(cid('blocked_cls'), 9, '50 minutes');
    const sBlockedProc = await insertSighting(cid('blocked_proc'), 10, '45 minutes');
    const sBlockedEnrich = await insertSighting(cid('blocked_enrich'), 11, '40 minutes');
    // Orphan candidates (oldest -> newest)
    const sOrphanOld1 = await insertSighting(cid('orphan_old1'), 12, '120 minutes');
    const sOrphanOld2 = await insertSighting(cid('orphan_old2'), 13, '100 minutes');
    // Must stay pending
    const sOrphanFresh = await insertSighting(cid('orphan_fresh'), 14, '2 minutes');
    const sOrphanAncient = await insertSighting(cid('orphan_ancient'), 15, '15 days');
    const sOrphanBlocked = await insertSighting(cid('orphan_blocked'), 16, '130 minutes');

    // limit=1 verifies independent per-kind capping (oldest 1 stale + oldest 1 orphan).
    const first = await dbCore.reconcileStaleClassificationSightings(1);
    assert.deepEqual(first, { reconciled: 1, orphaned: 1 });

    const rowsAfterFirst = await pool.query(
      `SELECT id::text, funnel_outcome, country_outcome, trading_outcome, persisted, metadata->>'reconciledBy' AS by
         FROM channel_sightings WHERE query_run_id = $1::uuid`,
      [runId],
    );
    const byId1 = new Map(rowsAfterFirst.rows.map(r => [r.id, r]));
    assert.equal(byId1.get(sConfirmed)?.funnel_outcome, 'TRADING_CONFIRMED');
    assert.equal(byId1.get(sConfirmed)?.country_outcome, 'CONFIRMED');
    assert.equal(byId1.get(sConfirmed)?.trading_outcome, 'TRADING_CONFIRMED');
    assert.equal(byId1.get(sConfirmed)?.persisted, true);
    assert.equal(byId1.get(sConfirmed)?.by, 'MAINTENANCE_SWEEP');
    assert.equal(byId1.get(sStaleOld2)?.funnel_outcome, 'CLASSIFICATION_PENDING');

    assert.equal(byId1.get(sOrphanOld1)?.funnel_outcome, 'UNCERTAIN');
    assert.equal(byId1.get(sOrphanOld1)?.persisted, false);
    assert.equal(byId1.get(sOrphanOld1)?.by, 'MAINTENANCE_SWEEP');
    assert.equal(byId1.get(sOrphanOld2)?.funnel_outcome, 'CLASSIFICATION_PENDING');

    // Drain remaining eligible sightings (5 stale + 1 orphan).
    const second = await dbCore.reconcileStaleClassificationSightings(200);
    assert.deepEqual(second, { reconciled: 5, orphaned: 1 });

    const rowsAfterSecond = await pool.query(
      `SELECT id::text, funnel_outcome, country_outcome, trading_outcome, persisted
         FROM channel_sightings WHERE query_run_id = $1::uuid`,
      [runId],
    );
    const byId2 = new Map(rowsAfterSecond.rows.map(r => [r.id, r]));
    assert.equal(byId2.get(sCountryRej)?.funnel_outcome, 'COUNTRY_REJECTED');
    assert.equal(byId2.get(sNonTrading)?.funnel_outcome, 'NON_TRADING');
    assert.equal(byId2.get(sNullTrading)?.funnel_outcome, 'UNCERTAIN');
    assert.equal(byId2.get(sNullTrading)?.trading_outcome, 'UNCERTAIN');
    assert.equal(byId2.get(sNullJobCid)?.funnel_outcome, 'TRADING_CONFIRMED');
    assert.equal(byId2.get(sOrphanOld2)?.funnel_outcome, 'UNCERTAIN');
    assert.equal(byId2.get(sOrphanOld2)?.persisted, false);

    for (const untouched of [sStillPending, sBlockedCls, sBlockedProc, sBlockedEnrich, sOrphanFresh, sOrphanAncient, sOrphanBlocked]) {
      assert.equal(byId2.get(untouched)?.funnel_outcome, 'CLASSIFICATION_PENDING', `expected untouched id=${untouched}`);
    }

    // Repeated call must be an idempotent no-op.
    const third = await dbCore.reconcileStaleClassificationSightings(200);
    assert.deepEqual(third, { reconciled: 0, orphaned: 0 });
  } finally {
    await pool.query(`DELETE FROM jobs WHERE idempotency_key = ANY($1::text[])`, [jobKeys]).catch(() => undefined);
    await pool.query(`DELETE FROM channel_sightings WHERE query_run_id = $1::uuid`, [runId]).catch(() => undefined);
    await pool.query(`DELETE FROM channels WHERE channel_id = ANY($1::text[])`, [channelIds]).catch(() => undefined);
    await pool.query(`DELETE FROM query_runs WHERE id = $1::uuid`, [runId]).catch(() => undefined);
    if (queryId !== null) await pool.query(`DELETE FROM query_library WHERE id = $1`, [queryId]).catch(() => undefined);
    await pool.end();
  }
});

test.after(async () => {
  if (!TEST_DB_URL) return;
  const dbCore = await import('./dbCore');
  await (await dbCore.getDb()).end().catch(() => undefined);
});

maybe('recordQueryArmOutcome and reconcileQueryArmOutcomes preserve exact metrics, skip unchanged work, and detect delayed confirmations on PG18', async () => {
  process.env.DATABASE_URL = TEST_DB_URL;
  process.env.PGSSL = 'disable';
  const { recordQueryArmOutcome, reconcileQueryArmOutcomes } = await import('./queryDiscoveryArms');
  const pool = new pg.Pool({ connectionString: TEST_DB_URL });
  const suffix = `${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;

  const queryIds: number[] = [];
  const runIds: string[] = [];
  const channelIds = [
    `UCarm_fresh_${suffix}`,
    `UCarm_seen_${suffix}`,
    `UCarm_delayed_${suffix}`,
  ];

  const makeQuery = async (label: string): Promise<number> => {
    const q = `rio-arm-${label}-${suffix}`;
    const r = await pool.query(
      `INSERT INTO query_library(query, country, collection, intent, status, normalized_query, generation_mode)
       VALUES ($1, 'US', 'rio_test', 'discovery', 'ACTIVE', $2, 'MANUAL') RETURNING id`,
      [q, q],
    );
    const id = Number(r.rows[0].id);
    queryIds.push(id);
    return id;
  };

  const makeRun = async (queryId: number, completedInterval: string, quotaUsed = 100): Promise<string> => {
    const id = crypto.randomUUID();
    runIds.push(id);
    await pool.query(
      `INSERT INTO query_runs(
         id, query_id, country, source, status, selection_strategy, selection_reason,
         retrieval_lane, search_ordering, provider_key, retrieval_surface, provider_capability,
         cost_domain, provider_allocation_snapshot, quota_used, started_at, completed_at
       ) VALUES (
         $1::uuid, $2, 'US', 'automated_query', 'COMPLETED', 'BASELINE', 'rio-test',
         'VIDEO', 'RELEVANCE', 'youtube-search', 'YOUTUBE_NATIVE', 'SEARCH_YOUTUBE',
         'YOUTUBE_DATA_API', '{}'::jsonb, $3, now() - ($4)::interval - interval '5 minutes', now() - ($4)::interval
       )`,
      [id, queryId, quotaUsed, completedInterval],
    );
    return id;
  };

  const addPage = async (runId: string, pageNum: number, rawCount: number, hasNovelty: boolean) => {
    await pool.query(
      `INSERT INTO autonomous_query_page_observations(
         query_run_id, page_number, retrieval_lane, search_ordering, raw_result_count,
         should_continue, primary_reason, decision_reason_codes, page_metrics, continuation_decision_v2, novelty
       ) VALUES ($1::uuid, $2, 'VIDEO', 'RELEVANCE', $3, false, 'RIO_TEST', '[]'::jsonb, '{}'::jsonb, '{}'::jsonb, $4::jsonb)`,
      [runId, pageNum, rawCount, hasNovelty ? JSON.stringify({ ratio: 0.5 }) : null],
    );
  };

  const addSighting = async (runId: string, queryId: number, channelId: string, outcome: string, persisted: boolean, ageInterval: string) => {
    await pool.query(
      `INSERT INTO channel_sightings(
         query_run_id, query_id, channel_id, result_rank, search_lane, page_number,
         was_known, persisted, country_outcome, trading_outcome, funnel_outcome, metadata, observed_at
       ) VALUES ($1::uuid, $2, $3, 1, 'VIDEO', 1, false, $4, 'CONFIRMED', $5, $6, '{}'::jsonb, now() - ($7)::interval)`,
      [runId, queryId, channelId, persisted, outcome === 'TRADING_CONFIRMED' ? 'TRADING_CONFIRMED' : 'UNCERTAIN', outcome, ageInterval],
    );
  };

  try {
    // Seed one globally-seen channel created long before all test runs.
    await pool.query(
      `INSERT INTO channels(channel_id, channel_name, youtube_url, country, country_status, discord_status, trading_status, scan_status, discovery_source, first_seen, created_at)
       VALUES ($1, 'Seen', $2, 'US', 'CONFIRMED', 'UNKNOWN', 'TRADING_CONFIRMED', 'COMPLETED', 'rio-test', now() - interval '3 days', now() - interval '3 days')`,
      [channelIds[1], `https://youtube.com/channel/${channelIds[1]}`],
    );

    // 1. Missing runId is a clean no-op.
    await recordQueryArmOutcome(crypto.randomUUID(), pool);

    // 2. Run with collapsed page aggregate (1 page with novelty + 1 without) & mixed fresh/seen channels.
    const qSettled = await makeQuery('settled');
    const rSettled = await makeRun(qSettled, '3 hours', 100);
    await addPage(rSettled, 1, 25, true);
    await addPage(rSettled, 2, 15, false);
    await addSighting(rSettled, qSettled, channelIds[0], 'UNCERTAIN', true, '3 hours');
    await addSighting(rSettled, qSettled, channelIds[1], 'UNCERTAIN', true, '3 hours');
    await recordQueryArmOutcome(rSettled, pool);

    const armRun1 = (await pool.query(`SELECT * FROM query_discovery_arm_runs WHERE query_run_id = $1::uuid`, [rSettled])).rows[0];
    assert.equal(armRun1.distinct_creators, 2);
    assert.equal(armRun1.global_seen_creators, 1);
    assert.equal(armRun1.fresh_candidates, 1);
    assert.equal(armRun1.fresh_confirmed, 0);
    assert.equal(Number(armRun1.results_explored), 40);
    assert.equal(armRun1.novelty_observed, true);

    // Repeated unchanged call advances last_checked_at, keeps recorded_at, and skips aggregate/latest queries.
    const recordedAtBefore = armRun1.recorded_at.getTime();
    await pool.query(`UPDATE query_discovery_arm_runs SET last_checked_at = now() - interval '2 minutes' WHERE query_run_id = $1::uuid`, [rSettled]);
    let queryCount = 0;
    const spyRunner = {
      query: async (sql: string, params?: unknown[]) => {
        queryCount += 1;
        return pool.query(sql, params);
      },
    };
    await recordQueryArmOutcome(rSettled, spyRunner);
    assert.equal(queryCount, 4, 'unchanged PRODUCTIVE call with existing summary must only run outcome SELECT, previous+status SELECT, arm_runs upsert, and conditional cooldown cleanup');
    const armRun2 = (await pool.query(`SELECT recorded_at, last_checked_at FROM query_discovery_arm_runs WHERE query_run_id = $1::uuid`, [rSettled])).rows[0];
    assert.equal(armRun2.recorded_at.getTime(), recordedAtBefore);
    assert.ok(armRun2.last_checked_at.getTime() > recordedAtBefore);

    // Unchanged PRODUCTIVE run repairs a stale query-level cooldown installed after the summary was written.
    await pool.query(`UPDATE query_library SET novelty_cooldown_until = now() + interval '7 days', novelty_state = 'LOW_NOVELTY' WHERE id = $1`, [qSettled]);
    await recordQueryArmOutcome(rSettled, pool);
    const repairedQuery = (await pool.query(`SELECT novelty_cooldown_until, novelty_state FROM query_library WHERE id = $1`, [qSettled])).rows[0];
    assert.equal(repairedQuery.novelty_cooldown_until, null);
    assert.equal(repairedQuery.novelty_state, 'PRODUCTIVE');

    // Deleting the summary row forces repair even when run metrics are unchanged.
    await pool.query(`DELETE FROM query_discovery_arms WHERE query_id = $1`, [qSettled]);
    await recordQueryArmOutcome(rSettled, pool);
    const repairedSummary = await pool.query(`SELECT completed_runs, results_explored FROM query_discovery_arms WHERE query_id = $1`, [qSettled]);
    assert.equal(repairedSummary.rowCount, 1);
    assert.equal(Number(repairedSummary.rows[0].results_explored), 40);

    // 3. No-novelty run does not create a summary row.
    const qNoNov = await makeQuery('nonovelty');
    const rNoNov = await makeRun(qNoNov, '3 hours', 50);
    await addPage(rNoNov, 1, 10, false);
    await recordQueryArmOutcome(rNoNov, pool);
    assert.equal((await pool.query(`SELECT novelty_observed FROM query_discovery_arm_runs WHERE query_run_id = $1::uuid`, [rNoNov])).rows[0].novelty_observed, false);
    assert.equal((await pool.query(`SELECT 1 FROM query_discovery_arms WHERE query_id = $1`, [qNoNov])).rowCount, 0);

    // 3b. No-novelty run checked 5 minutes ago must be SKIPPED by the 30-min cadence gate.
    const qNoNovRecent = await makeQuery('nonovelty_recent');
    const rNoNovRecent = await makeRun(qNoNovRecent, '3 hours', 50);
    await addPage(rNoNovRecent, 1, 10, false);
    await recordQueryArmOutcome(rNoNovRecent, pool);
    await pool.query(`UPDATE query_discovery_arm_runs SET last_checked_at = now() - interval '5 minutes' WHERE query_run_id = $1::uuid`, [rNoNovRecent]);

    // 4. Verify reconcileQueryArmOutcomes eligibility rules on PG18.
    // 4a. Settled zero-confirmation run checked 45m ago must be SKIPPED.
    await pool.query(`UPDATE query_discovery_arm_runs SET last_checked_at = now() - interval '45 minutes' WHERE query_run_id = $1::uuid`, [rSettled]);
    // 4b. Make rNoNov checked 45m ago -> must be INCLUDED (novelty_observed = false past 30m).
    await pool.query(`UPDATE query_discovery_arm_runs SET last_checked_at = now() - interval '45 minutes' WHERE query_run_id = $1::uuid`, [rNoNov]);

    // 4b2. Measured run missing summary checked 5m ago -> SKIPPED; checked 45m ago -> INCLUDED.
    const qMissRecent = await makeQuery('miss_recent');
    const rMissRecent = await makeRun(qMissRecent, '3 hours', 100);
    await addPage(rMissRecent, 1, 20, true);
    await addSighting(rMissRecent, qMissRecent, channelIds[0], 'UNCERTAIN', true, '3 hours');
    await recordQueryArmOutcome(rMissRecent, pool);
    await pool.query(`DELETE FROM query_discovery_arms WHERE query_id = $1`, [qMissRecent]);
    await pool.query(`UPDATE query_discovery_arm_runs SET last_checked_at = now() - interval '5 minutes' WHERE query_run_id = $1::uuid`, [rMissRecent]);

    const qMissOld = await makeQuery('miss_old');
    const rMissOld = await makeRun(qMissOld, '3 hours', 100);
    await addPage(rMissOld, 1, 20, true);
    await addSighting(rMissOld, qMissOld, channelIds[0], 'UNCERTAIN', true, '3 hours');
    await recordQueryArmOutcome(rMissOld, pool);
    await pool.query(`DELETE FROM query_discovery_arms WHERE query_id = $1`, [qMissOld]);
    await pool.query(`UPDATE query_discovery_arm_runs SET last_checked_at = now() - interval '45 minutes' WHERE query_run_id = $1::uuid`, [rMissOld]);

    // 4c. Recent completed run (<= 60m) checked 45m ago -> INCLUDED.
    const qRecent = await makeQuery('recent');
    const rRecent = await makeRun(qRecent, '50 minutes', 100);
    await addPage(rRecent, 1, 20, true);
    await addSighting(rRecent, qRecent, channelIds[0], 'UNCERTAIN', true, '50 minutes');
    await recordQueryArmOutcome(rRecent, pool);
    await pool.query(`UPDATE query_discovery_arm_runs SET last_checked_at = now() - interval '45 minutes' WHERE query_run_id = $1::uuid`, [rRecent]);

    // 4d. Delayed confirmation run (0 -> 1) on a fresh channel checked 45m ago -> INCLUDED.
    const qDelayed = await makeQuery('delayed');
    const rDelayed = await makeRun(qDelayed, '4 hours', 100);
    await addPage(rDelayed, 1, 20, true);
    await addSighting(rDelayed, qDelayed, channelIds[2], 'UNCERTAIN', true, '4 hours');
    await recordQueryArmOutcome(rDelayed, pool);
    await pool.query(`UPDATE query_discovery_arm_runs SET last_checked_at = now() - interval '45 minutes' WHERE query_run_id = $1::uuid`, [rDelayed]);
    await pool.query(`UPDATE channel_sightings SET funnel_outcome = 'TRADING_CONFIRMED', trading_outcome = 'TRADING_CONFIRMED' WHERE query_run_id = $1::uuid`, [rDelayed]);

    // 4d2. Confirmed sighting on an already globally-seen channel stays SKIPPED at 45m (6h backstop).
    const qSeenConfirmed = await makeQuery('seen_confirmed');
    const rSeenConfirmed = await makeRun(qSeenConfirmed, '4 hours', 100);
    await addPage(rSeenConfirmed, 1, 20, true);
    await addSighting(rSeenConfirmed, qSeenConfirmed, channelIds[1], 'TRADING_CONFIRMED', true, '4 hours');
    await recordQueryArmOutcome(rSeenConfirmed, pool);
    await pool.query(`UPDATE query_discovery_arm_runs SET last_checked_at = now() - interval '45 minutes' WHERE query_run_id = $1::uuid`, [rSeenConfirmed]);

    // 4e. Settled zero-confirmation run checked 7h ago (6h safety backstop) -> INCLUDED.
    const qBackstop = await makeQuery('backstop');
    const rBackstop = await makeRun(qBackstop, '8 hours', 100);
    await addPage(rBackstop, 1, 20, true);
    await addSighting(rBackstop, qBackstop, channelIds[0], 'UNCERTAIN', true, '8 hours');
    await recordQueryArmOutcome(rBackstop, pool);
    await pool.query(`UPDATE query_discovery_arm_runs SET last_checked_at = now() - interval '7 hours' WHERE query_run_id = $1::uuid`, [rBackstop]);

    // 4f. Quota-mismatch run checked 45m ago -> INCLUDED (mutate arm_runs since completed query_runs are immutable).
    const qQuota = await makeQuery('quota');
    const rQuota = await makeRun(qQuota, '4 hours', 100);
    await addPage(rQuota, 1, 20, true);
    await addSighting(rQuota, qQuota, channelIds[0], 'UNCERTAIN', true, '4 hours');
    await recordQueryArmOutcome(rQuota, pool);
    await pool.query(`UPDATE query_discovery_arm_runs SET quota_units = 50, last_checked_at = now() - interval '45 minutes' WHERE query_run_id = $1::uuid`, [rQuota]);

    // Run reconciliation using a spy that records which run IDs were selected.
    const seenIds = new Set<string>();
    const captureRunner = {
      query: async (sql: string, params?: unknown[]) => {
        const res = await pool.query(sql, params);
        if (/ORDER BY COALESCE\(r\.last_checked_at,qr\.completed_at\)/i.test(sql)) {
          for (const row of res.rows) seenIds.add(String(row.id));
        }
        return res;
      },
    };
    const reconciled = await reconcileQueryArmOutcomes(50, captureRunner);
    assert.ok(reconciled >= 6);
    assert.equal(seenIds.has(rSettled), false, 'settled zero-confirmation run checked 45m ago must be skipped');
    assert.equal(seenIds.has(rNoNovRecent), false, 'no-novelty run checked 5m ago must be skipped until 30m elapse');
    assert.equal(seenIds.has(rMissRecent), false, 'measured missing-summary run checked 5m ago must be skipped until 30m elapse');
    assert.equal(seenIds.has(rSeenConfirmed), false, 'confirmed sighting on globally-seen channel must stay on 6h backstop');
    assert.equal(seenIds.has(rNoNov), true, 'no-novelty run checked 45m ago must be eligible');
    assert.equal(seenIds.has(rMissOld), true, 'measured missing-summary run checked 45m ago must be repaired');
    assert.equal(seenIds.has(rRecent), true, 'recently completed run (<=60m) must stay on 30-min cadence');
    assert.equal(seenIds.has(rDelayed), true, '0->1 delayed confirmation must be picked up immediately');
    assert.equal(seenIds.has(rBackstop), true, '7h-old settled run must hit 6-hour safety backstop');
    assert.equal(seenIds.has(rQuota), true, 'quota mismatch must trigger reconciliation');

    // Confirm delayed confirmation actually updated fresh_confirmed to 1 without double-counting.
    const delayedAfter = (await pool.query(`SELECT fresh_confirmed FROM query_discovery_arm_runs WHERE query_run_id = $1::uuid`, [rDelayed])).rows[0];
    assert.equal(delayedAfter.fresh_confirmed, 1);
    const quotaAfter = (await pool.query(`SELECT quota_units FROM query_discovery_arm_runs WHERE query_run_id = $1::uuid`, [rQuota])).rows[0];
    assert.equal(quotaAfter.quota_units, 100);

    // 4g. Now that rDelayed has fresh_confirmed = 1, once it ages past 30m it stays eligible (catches 1 -> 0 downgrade).
    await pool.query(`UPDATE query_discovery_arm_runs SET last_checked_at = now() - interval '45 minutes' WHERE query_run_id = $1::uuid`, [rDelayed]);
    await pool.query(`UPDATE channel_sightings SET funnel_outcome = 'NON_TRADING', trading_outcome = 'NON_TRADING' WHERE query_run_id = $1::uuid`, [rDelayed]);
    seenIds.clear();
    await reconcileQueryArmOutcomes(50, captureRunner);
    assert.equal(seenIds.has(rDelayed), true, 'fresh_confirmed > 0 run must stay on 30-min cadence to catch downgrades');
    const downgradedAfter = (await pool.query(`SELECT fresh_confirmed FROM query_discovery_arm_runs WHERE query_run_id = $1::uuid`, [rDelayed])).rows[0];
    assert.equal(downgradedAfter.fresh_confirmed, 0);
  } finally {
    if (runIds.length > 0) {
      await pool.query(`DELETE FROM channel_sightings WHERE query_run_id = ANY($1::uuid[])`, [runIds]).catch(() => undefined);
      await pool.query(`DELETE FROM autonomous_query_page_observations WHERE query_run_id = ANY($1::uuid[])`, [runIds]).catch(() => undefined);
      await pool.query(`DELETE FROM query_discovery_arm_runs WHERE query_run_id = ANY($1::uuid[])`, [runIds]).catch(() => undefined);
      await pool.query(`DELETE FROM query_runs WHERE id = ANY($1::uuid[])`, [runIds]).catch(() => undefined);
    }
    if (queryIds.length > 0) {
      await pool.query(`DELETE FROM query_discovery_arms WHERE query_id = ANY($1::int[])`, [queryIds]).catch(() => undefined);
      await pool.query(`DELETE FROM query_library WHERE id = ANY($1::int[])`, [queryIds]).catch(() => undefined);
    }
    await pool.query(`DELETE FROM channels WHERE channel_id = ANY($1::text[])`, [channelIds]).catch(() => undefined);
    await pool.end();
  }
});

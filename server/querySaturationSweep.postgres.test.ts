import test from 'node:test';
import assert from 'node:assert/strict';
import { Pool } from 'pg';
import { runQuerySaturationSweep, evaluateLifecycleReprobes } from './querySaturationSweep';

const databaseUrl = process.env.QUERY_SATURATION_TEST_DATABASE_URL || process.env.DATABASE_URL;
const maybe = databaseUrl ? test : test.skip;

/**
 * Executes the production saturation SQL against a real PostgreSQL fixture.
 * Stored completion snapshots deliberately disagree with current sightings so
 * a stale implementation cannot pass these assertions.
 */
maybe('saturation sweep reads current sightings, excludes degraded runs, and writes reversible dormancy', async t => {
  const pool = new Pool({ connectionString: databaseUrl! });
  const client = await pool.connect();
  t.after(async () => {
    client.release();
    await pool.end();
  });
  await client.query(`
    CREATE TEMP TABLE query_library (
      id int primary key, status text, collection text,
      query text, primary_term text, intent text,
      next_eligible_at timestamptz, generation_metadata jsonb,
      lifecycle_state text default 'EXPLORING', dormancy_cycles int default 0,
      state_changed_at timestamptz default now(), reprobe_count int default 0, last_reprobe_at timestamptz
    );
    CREATE TEMP TABLE query_discovery_arms (
      query_id int, retrieval_lane text, search_ordering text,
      completed_runs int, results_explored bigint
    );
    CREATE TEMP TABLE query_runs (
      id int primary key, query_id int, country text, status text,
      completed_at timestamptz, distinct_results int, known_channels int,
      duplicate_results int, quota_used int, raw_results int, performance_details jsonb
    );
    CREATE TEMP TABLE channel_sightings (
      query_run_id int, channel_id text, persisted boolean, was_known boolean,
      funnel_outcome text, country_outcome text
    );
    CREATE TEMP TABLE channels (channel_id text primary key, quality_score int);
  `);

  const insertLibrary = `INSERT INTO query_library(id,status,collection,query,primary_term,intent,next_eligible_at,generation_metadata)
    VALUES($1,'ACTIVE','EXPERIMENTAL','day trading stocks for beginners','stocks','LEARN',NULL,'{}'::jsonb)`;
  const insertRun = `INSERT INTO query_runs(
    id,query_id,country,status,completed_at,distinct_results,known_channels,
    duplicate_results,quota_used,raw_results,performance_details
  ) VALUES($1,$2,'Canada','COMPLETED',now()-interval '3 days',30,$3,$4,100,30,$5::jsonb)`;

  // Query 101: eight clean, exhausted runs. Stored snapshot claims zero
  // pending, but current sightings contain 60 unresolved classifications.
  await client.query(insertLibrary, [101]);
  for (let i = 0; i < 8; i++) {
    await client.query(insertRun, [1010 + i, 101, 29, 10, { providerRequestsFailed: 0, providerRateLimited: 0, classificationPending: 0 }]);
  }
  for (let i = 0; i < 60; i++) {
    await client.query(`INSERT INTO channel_sightings VALUES(1010,$1,true,true,'CLASSIFICATION_PENDING',NULL)`, [`pending-${i}`]);
  }

  // Query 102: six clean runs plus one provider-degraded run. If the degraded
  // run is counted, the query reaches the seven-run maturity threshold.
  await client.query(insertLibrary, [102]);
  for (let i = 0; i < 6; i++) {
    await client.query(insertRun, [1020 + i, 102, 29, 10, { providerRequestsFailed: 0, providerRateLimited: 0 }]);
  }
  await client.query(insertRun, [1029, 102, 29, 10, { providerRequestsFailed: 1, providerRateLimited: 0 }]);

  // Query 103: eight clean runs with fresh, quality-confirmed creators.
  await client.query(insertLibrary, [103]);
  for (let i = 0; i < 8; i++) {
    await client.query(insertRun, [1030 + i, 103, 20, 2, { providerRequestsFailed: 0, providerRateLimited: 0 }]);
    await client.query(`INSERT INTO channels VALUES($1,80)`, [`fresh-${i}`]);
    await client.query(`INSERT INTO channel_sightings VALUES($1,$2,true,false,'TRADING_CONFIRMED','CONFIRMED')`, [1030 + i, `fresh-${i}`]);
  }

  // Query 104: eight clean, exhausted runs with no pending sightings. This is
  // the positive dormancy path.
  await client.query(insertLibrary, [104]);
  for (let i = 0; i < 8; i++) {
    await client.query(insertRun, [1040 + i, 104, 29, 10, { providerRequestsFailed: 0, providerRateLimited: 0 }]);
  }

  // Coverage-complete arm evidence (≥2 runs AND ≥200 results on every planned
  // arm) for the queries expected to clear the lifecycle coverage gate.
  // Queries 101/102 have no arm rows either, but they are insufficient for
  // their own pending/degraded reasons — the coverage gate is not what
  // keeps them out. Query 105 below isolates the coverage gate itself.
  for (const qid of [103, 104, 106, 107]) {
    for (const [lane, ordering] of [['VIDEO', 'RELEVANCE'], ['CHANNEL', 'RELEVANCE'], ['VIDEO', 'DATE']] as const) {
      await client.query(
        `INSERT INTO query_discovery_arms VALUES($1,$2,$3,2,200)`,
        [qid, lane, ordering],
      );
    }
  }

  // Query 105: clean exhausted runs like 104 but NO arm evidence — the
  // lifecycle coverage gate alone must keep it insufficient (not dormant).
  await client.query(insertLibrary, [105]);
  for (let i = 0; i < 8; i++) {
    await client.query(insertRun, [1050 + i, 105, 29, 10, { providerRequestsFailed: 0, providerRateLimited: 0 }]);
  }

  // Query 106: clean exhausted pre-reactivation runs + complete arms, but
  // reactivated 1h ago — the sweep must NOT re-dormant it on stale cohort
  // evidence (all mature runs predate the reactivation).
  await client.query(insertLibrary, [106]);
  for (let i = 0; i < 8; i++) {
    await client.query(insertRun, [1060 + i, 106, 29, 10, { providerRequestsFailed: 0, providerRateLimited: 0 }]);
  }
  await client.query(
    `UPDATE query_library SET lifecycle_state='EXPLORING', reprobe_count=0, dormancy_cycles=0,
            last_reprobe_at=now()-interval '1 hour', state_changed_at=now()-interval '1 hour'
      WHERE id=106`,
  );

  // Query 107: reactivated 10d ago with 8 mature post-reactivation runs —
  // sufficient post-reactivation evidence exists, so dormancy is allowed.
  await client.query(insertLibrary, [107]);
  for (let i = 0; i < 8; i++) {
    await client.query(insertRun, [1070 + i, 107, 29, 10, { providerRequestsFailed: 0, providerRateLimited: 0 }]);
  }
  await client.query(
    `UPDATE query_library SET lifecycle_state='EXPLORING', reprobe_count=0, dormancy_cycles=0,
            last_reprobe_at=now()-interval '10 days', state_changed_at=now()-interval '10 days'
      WHERE id=107`,
  );

  const readSetting = async (key: string, fallback: string) => key === 'query_lifecycle_v2_enabled' ? 'true' : fallback;
  const result = await runQuerySaturationSweep({
    db: client,
    readSetting,
    now: new Date('2026-11-16T00:00:00.000Z'),
    dormancyDays: 14,
  });

  assert.equal(result.insufficient, 3, 'pending-current, degraded-only, and coverage-incomplete queries are insufficient');
  assert.equal(result.active, 1, 'fresh creators keep their query active');
  assert.equal(result.dormant, 2, 'clean exhausted query and evidence-backed reactivated query become dormant');

  const dormant = (await client.query(`SELECT next_eligible_at, generation_metadata, lifecycle_state, dormancy_cycles FROM query_library WHERE id=104`)).rows[0];
  assert.ok(dormant.next_eligible_at);
  assert.equal(dormant.generation_metadata.saturation.state, 'DORMANT');
  assert.equal(dormant.lifecycle_state, 'DORMANT', 'dormancy writes lifecycle state');
  assert.equal(dormant.dormancy_cycles, 1);

  for (const id of [101, 102, 103, 105]) {
    const row = (await client.query(`SELECT next_eligible_at FROM query_library WHERE id=$1`, [id])).rows[0];
    assert.equal(row.next_eligible_at, null);
  }

  const reactivated = (await client.query(`SELECT next_eligible_at, lifecycle_state FROM query_library WHERE id=106`)).rows[0];
  assert.equal(reactivated.next_eligible_at, null, 'recently reactivated query is not re-dormanted on pre-reactivation evidence');
  assert.equal(reactivated.lifecycle_state, 'EXPLORING');

  const reactivatedWithEvidence = (await client.query(`SELECT next_eligible_at, lifecycle_state FROM query_library WHERE id=107`)).rows[0];
  assert.ok(reactivatedWithEvidence.next_eligible_at, 'reactivated query with sufficient mature post-reactivation runs may re-dormant');
  assert.equal(reactivatedWithEvidence.lifecycle_state, 'DORMANT');
});

maybe('reprobe evaluator snapshot guard survives microsecond round trip', async t => {
  const pool = new Pool({ connectionString: databaseUrl! });
  const client = await pool.connect();
  t.after(async () => {
    client.release();
    await pool.end();
  });
  await client.query(`
    CREATE TEMP TABLE query_library (
      id int primary key, lifecycle_state text, reprobe_count int, dormancy_cycles int,
      last_reprobe_at timestamptz, next_eligible_at timestamptz, state_changed_at timestamptz
    );
    CREATE TEMP TABLE query_runs (
      id uuid primary key, query_id int, selection_strategy text, status text,
      provider_requests_failed int, provider_rate_limited int,
      performance_details jsonb, started_at timestamptz, scheduled_at timestamptz
    );
    CREATE TEMP TABLE channel_sightings (
      query_run_id uuid, persisted boolean, was_known boolean,
      funnel_outcome text, country_outcome text
    );
    INSERT INTO query_library VALUES(201,'REPROBE',0,1,'2026-11-20T00:00:00.123456Z',NULL,now());
    INSERT INTO query_runs VALUES(
      '11111111-1111-1111-1111-111111111111',201,'LIFECYCLE_REPROBE','COMPLETED',0,0,'{}'::jsonb,
      '2026-11-20T01:00:00Z','2026-11-20T01:00:00Z');
  `);
  const counts = await evaluateLifecycleReprobes(client, new Date('2026-11-21T00:00:00.000Z'));
  assert.equal(counts.extended, 1, 'microsecond snapshot guard must match (a millisecond Date snapshot would match zero rows)');
  const row = (await client.query(`SELECT lifecycle_state, next_eligible_at FROM query_library WHERE id=201`)).rows[0];
  assert.equal(row.lifecycle_state, 'DORMANT');
  assert.ok(row.next_eligible_at, 'extension writes a new dormancy deadline');
});

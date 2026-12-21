import test from 'node:test';
import assert from 'node:assert/strict';
import { Pool } from 'pg';
import { GENERATED_ELIGIBLE_COUNT_SQL } from './autonomousDiscovery';

const databaseUrl = process.env.QUERY_SATURATION_TEST_DATABASE_URL
  || process.env.PHASE4_POSTGRES_URL
  || process.env.DATABASE_URL;
const maybe = databaseUrl ? test : test.skip;

/**
 * Behavioral fixture for GENERATED_ELIGIBLE_COUNT_SQL: executes the exact
 * production SQL against a temp query_library exercising every exclusion.
 */
maybe('generated eligible count excludes ineligible rows behaviorally', async t => {
  const pool = new Pool({ connectionString: databaseUrl! });
  const client = await pool.connect();
  t.after(async () => {
    client.release();
    await pool.end();
  });
  await client.query(`
    CREATE TEMP TABLE query_library (
      id int primary key, status text, collection text, country text,
      next_eligible_at timestamptz, novelty_cooldown_until timestamptz,
      lifecycle_state text, generation_metadata jsonb
    )`);
  const insert = (id: number, over: Record<string, unknown> = {}) => {
    const r = {
      status: 'ACTIVE', collection: 'EXPERIMENTAL', country: 'Canada',
      nextEligible: null, novelty: null, lifecycle: 'EXPLORING', meta: {},
      ...over,
    } as any;
    return client.query(
      `INSERT INTO query_library VALUES($1,$2,$3,$4,$5,$6,$7,$8::jsonb)`,
      [id, r.status, r.collection, r.country, r.nextEligible, r.novelty, r.lifecycle, r.meta === null ? null : JSON.stringify(r.meta)],
    );
  };
  await insert(1); // eligible
  await insert(2, { collection: 'REJECTED' });
  await insert(3, { lifecycle: 'RETIRED_EXHAUSTED' });
  await insert(4, { nextEligible: new Date(Date.now() + 86_400_000).toISOString() });
  await insert(5, { novelty: new Date(Date.now() + 86_400_000).toISOString() });
  await insert(6, { meta: { countryNativeAllocation: { targetNeighborhoodKey: 'k', materialized: 'false' } } });
  await insert(7, { meta: { queryTemplate: 'EXTRACTED_STANDALONE' } });
  await insert(8, { meta: { extractedQueryPaused: true } });
  await insert(9, { meta: { queryHold: { reason: 'operator' } } });
  await insert(10, { status: 'ARCHIVED' });
  await insert(11, { country: 'France' });
  await insert(12, { meta: { countryNativeAllocation: { targetNeighborhoodKey: 'k', materialized: true } } });
  await insert(13, { meta: null });

  const canada = await client.query(GENERATED_ELIGIBLE_COUNT_SQL, ['Canada']);
  assert.equal(Number(canada.rows[0].n), 3, 'eligible Canada rows count: plain, boolean-materialized allocation, and null metadata');
  const france = await client.query(GENERATED_ELIGIBLE_COUNT_SQL, ['France']);
  assert.equal(Number(france.rows[0].n), 1, 'country parameter scopes the count');
});

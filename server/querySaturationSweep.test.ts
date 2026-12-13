import test from 'node:test';
import assert from 'node:assert/strict';
import { runQuerySaturationSweep } from './querySaturationSweep';

const row = {
  query_id: 101,
  country: 'Canada',
  mature_runs: 10,
  distinct_results: 100,
  pending_classifications: 0,
  known_channels: 90,
  known_classified: 90,
  duplicate_results: 50,
  evaluated_raw_results: 150,
  official_quota_units: 1000,
  fresh_relevant: 0,
  fresh_quality: 0,
};

function makeDb(rows: any[], options: { rowCount?: number } = {}) {
  const updates: Array<{ sql: string; params: unknown[] }> = [];
  const queries: Array<{ sql: string; params: unknown[] }> = [];
  const db = {
    query: async (sql: string, params: unknown[]) => {
      queries.push({ sql, params });
      if (sql.includes('FROM grouped g')) {
        const afterId = params[0] as number | null;
        const afterCountry = params[1] as string | null;
        const withBaseline = params.length >= 5;
        const minimum = withBaseline ? Number(params[3]) : 0;
        const maximumPending = withBaseline ? Number(params[4]) : 0;
        const baseline = new Map<string, { fresh: number; runs: number }>();
        let globalFresh = 0;
        let globalRuns = 0;
        for (const candidate of rows) {
          if (candidate.mature_runs < minimum) continue;
          if (candidate.pending_classifications > candidate.distinct_results * maximumPending) continue;
          const current = baseline.get(candidate.country) || { fresh: 0, runs: 0 };
          current.fresh += candidate.fresh_relevant;
          current.runs += candidate.mature_runs;
          baseline.set(candidate.country, current);
          globalFresh += candidate.fresh_relevant;
          globalRuns += candidate.mature_runs;
        }
        const limited = rows
          .slice()
          .sort((a, b) => a.query_id - b.query_id || a.country.localeCompare(b.country))
          .filter(candidate => afterId === null
            || candidate.query_id > afterId
            || (candidate.query_id === afterId && candidate.country > String(afterCountry)))
          .slice(0, Number(params[2]))
          .map(candidate => ({
            ...candidate,
            baseline_fresh_country: withBaseline ? (baseline.get(candidate.country)?.fresh ?? null) : null,
            baseline_runs_country: withBaseline ? (baseline.get(candidate.country)?.runs ?? null) : null,
            baseline_fresh_global: withBaseline ? globalFresh : null,
            baseline_runs_global: withBaseline ? globalRuns : null,
            baseline_all_countries: withBaseline ? Object.fromEntries(baseline) : null,
          }));
        return { rows: limited };
      }
      updates.push({ sql, params });
      return { rowCount: options.rowCount ?? 1, rows: [] };
    },
  };
  return { updates, queries, db };
}

const readSetting = async (_key: string, fallback: string) => fallback;

test('mature exhausted query receives one reversible dormancy deadline with evidence', async () => {
  const { db, updates } = makeDb([{ ...row }]);
  const result = await runQuerySaturationSweep({
    db, readSetting, now: new Date('2026-11-16T00:00:00.000Z'), dormancyDays: 14,
  });
  assert.equal(result.evaluated, 1);
  assert.equal(result.dormant, 1);
  assert.equal(updates.length, 1);
  assert.match(updates[0].sql, /next_eligible_at/);
  assert.match(updates[0].sql, /next_eligible_at <= now\(\)/);
  assert.match(updates[0].sql, /NOT EXISTS/);
  assert.doesNotMatch(updates[0].sql, /REJECTED/);
  assert.equal(updates[0].params[0], 101);
  assert.equal(updates[0].params[1], '2026-11-30T00:00:00.000Z');
  const evidence = JSON.parse(String(updates[0].params[2]));
  assert.equal(evidence.state, 'DORMANT');
  assert.equal(evidence.dormancyDays, 14);
});

test('an existing future dormancy is preserved, not renewed', async () => {
  const { db, updates } = makeDb([{ ...row }], { rowCount: 0 });
  const result = await runQuerySaturationSweep({ db, readSetting, now: new Date('2026-11-16T00:00:00.000Z') });
  assert.equal(result.skippedExistingDormancy, 1);
  assert.equal(updates.length, 1);
});

test('productive mature query stays active and is not written', async () => {
  const { db, updates } = makeDb([{ ...row, fresh_relevant: 6, fresh_quality: 3, known_channels: 40, duplicate_results: 20 }]);
  const result = await runQuerySaturationSweep({ db, readSetting, now: new Date('2026-11-16T00:00:00.000Z') });
  assert.equal(result.active, 1);
  assert.equal(result.dormant, 0);
  assert.equal(updates.length, 0);
});

test('pending classification is insufficient evidence and is not written', async () => {
  const { db, updates } = makeDb([{ ...row, pending_classifications: 30 }]);
  const result = await runQuerySaturationSweep({ db, readSetting, now: new Date('2026-11-16T00:00:00.000Z') });
  assert.equal(result.insufficient, 1);
  assert.equal(updates.length, 0);
});

test('low-volume markets are evaluated against their own per-run baseline', async () => {
  const { db } = makeDb([
    { ...row, query_id: 1, country: 'Ireland', mature_runs: 8, fresh_relevant: 1, known_channels: 95 },
    { ...row, query_id: 2, country: 'Ireland', mature_runs: 8, fresh_relevant: 1, known_channels: 95 },
    { ...row, query_id: 3, country: 'Canada', mature_runs: 8, fresh_relevant: 10, known_channels: 20 },
  ]);
  const result = await runQuerySaturationSweep({ db, readSetting, now: new Date('2026-11-16T00:00:00.000Z') });
  assert.equal(result.active, 3);
  assert.equal(result.dormant, 0);
});

test('zero-valued known-share setting is honored, not replaced by the default', async () => {
  const settings = new Map([
    ['query_saturation_known_share', '0'],
    ['query_saturation_min_mature_runs', '7'],
    ['query_saturation_max_pending_share', '0.2'],
    ['query_saturation_max_lcb_baseline_ratio', '0.5'],
  ]);
  const { db } = makeDb([{ ...row, known_channels: 99 }]);
  const result = await runQuerySaturationSweep({
    db,
    readSetting: async (key, fallback) => settings.get(key) ?? fallback,
    now: new Date('2026-11-16T00:00:00.000Z'),
  });
  assert.equal(result.policy.minimumKnownCreatorShare, 0);
});



test('bounded sweep rotates through later query groups instead of pinning the first page', async () => {
  const { db, updates } = makeDb([
    { ...row, query_id: 1 },
    { ...row, query_id: 2 },
    { ...row, query_id: 3 },
  ]);
  let persisted = '';
  const result = await runQuerySaturationSweep({
    db,
    limit: 1,
    now: new Date('2026-11-16T00:00:00.000Z'),
    readSetting: async (key, fallback) => key === 'query_saturation_cursor' ? '1|Canada' : fallback,
    setSetting: async (key, value) => { if (key === 'query_saturation_cursor') persisted = value; },
  });
  assert.equal(result.dormant, 1);
  assert.equal(updates[0].params[0], 2);
  assert.equal(persisted, '2|Canada');
});


test('baseline and bounded decision batch share one materialized cohort query', async () => {
  const { db, queries } = makeDb([{ ...row }]);
  await runQuerySaturationSweep({ db, readSetting, limit: 25, now: new Date('2026-11-16T00:00:00.000Z') });
  const cohortQueries = queries.filter(entry => entry.sql.includes('FROM grouped g'));
  assert.equal(cohortQueries.length, 1);
  assert.match(cohortQueries[0].sql, /mature AS MATERIALIZED/);
  assert.match(cohortQueries[0].sql, /sight AS MATERIALIZED/);
  assert.match(cohortQueries[0].sql, /baseline_country AS MATERIALIZED/);
  assert.match(cohortQueries[0].sql, /LIMIT \$3/);
  assert.equal(cohortQueries[0].params[2], 26);
});

test('country baseline cache is complete across cursor pages and expires after an hour', async () => {
  const rows = [
    { ...row, query_id: 101, country: 'Canada' },
    { ...row, query_id: 102, country: 'Ireland', fresh_relevant: 6, fresh_quality: 3, known_channels: 40, duplicate_results: 20 },
  ];
  const { db, queries, updates } = makeDb(rows);
  const now = new Date('2026-11-16T00:00:00.000Z');
  // Page 1 contains only the Canada row, but the cached baseline map must
  // already include Ireland (complete-map JSON from the same query).
  const first = await runQuerySaturationSweep({ db, readSetting, limit: 1, now });
  assert.equal(first.baselineFromCache, false);
  assert.equal(first.dormant, 1);
  const cursorRead = async (key: string, fallback: string) => key === 'query_saturation_cursor' ? '101|Canada' : fallback;
  const second = await runQuerySaturationSweep({ db, readSetting: cursorRead, limit: 1, now: new Date(now.getTime() + 30 * 60_000) });
  assert.equal(second.baselineFromCache, true);
  // Control: a fresh handle recomputes baselines for the same page; the
  // cached sweep must reach the same decisions.
  const control = makeDb(rows);
  const controlResult = await runQuerySaturationSweep({ db: control.db, readSetting: cursorRead, limit: 1, now: new Date(now.getTime() + 30 * 60_000) });
  assert.equal(second.evaluated, controlResult.evaluated);
  assert.equal(second.active, controlResult.active);
  assert.equal(second.dormant, controlResult.dormant);
  const cohortQueries = queries.filter(entry => entry.sql.includes('FROM grouped g'));
  assert.equal(cohortQueries.length, 2);
  assert.doesNotMatch(cohortQueries[1].sql, /baseline_country AS MATERIALIZED/);
  assert.equal(cohortQueries[1].params.length, 3);
  // Every db call was recorded: cohort queries + dormancy updates, nothing else.
  assert.equal(queries.length, cohortQueries.length + updates.length);
  const third = await runQuerySaturationSweep({ db, readSetting: cursorRead, limit: 1, now: new Date(now.getTime() + 61 * 60_000) });
  assert.equal(third.baselineFromCache, false);
});


test('sweep passes classified-only known share to the evaluator', async () => {
  const { db, updates } = makeDb([{
    ...row,
    pending_classifications: 10,
    known_channels: 90,
    known_classified: 60,
  }]);
  const result = await runQuerySaturationSweep({
    db, readSetting, now: new Date('2026-11-16T00:00:00.000Z'),
  });
  assert.equal(result.active, 1);
  assert.equal(result.dormant, 0);
  assert.equal(updates.length, 0);
});

import { getAppSetting, setAppSetting } from './db';
import { evaluateQuerySaturation, type QuerySaturationPolicy } from './querySaturation';

export interface QuerySaturationSweepResult {
  baselineFromCache?: boolean;
  evaluated: number;
  dormant: number;
  active: number;
  insufficient: number;
  skippedExistingDormancy: number;
  policy: QuerySaturationPolicy;
  dormancyDays: number;
}

interface BaselineCacheEntry {
  signature: string;
  expiresAtMs: number;
  byCountry: Map<string, { fresh: number; runs: number }>;
  global: { fresh: number; runs: number };
}

/** Country baselines are cached for one hour per database handle. Keyed
 * weakly by the db object so independent handles (and tests) never share
 * baselines; the policy signature guards against stale parameterization. */
const baselineCacheByDb = new WeakMap<object, BaselineCacheEntry>();
const BASELINE_CACHE_TTL_MS = 3600_000;

interface SweepRow {
  query_id: number;
  country: string;
  mature_runs: number;
  distinct_results: number;
  pending_classifications: number;
  known_channels: number;
  /** Null when the run has no sighting evidence at all. */
  known_classified: number | null;
  duplicate_results: number;
  evaluated_raw_results: number;
  official_quota_units: number;
  fresh_relevant: number;
  fresh_quality: number;
  baseline_fresh_country?: number | null;
  baseline_runs_country?: number | null;
  baseline_fresh_global?: number | null;
  baseline_runs_global?: number | null;
  baseline_all_countries?: Record<string, { fresh: number; runs: number }> | null;
}

const boundedNumber = async (
  readSetting: (key: string, fallback: string) => Promise<string>,
  key: string,
  fallback: number,
  min: number,
  max: number,
): Promise<number> => {
  const parsed = Number(await readSetting(key, String(fallback)));
  return Number.isFinite(parsed) ? Math.min(max, Math.max(min, parsed)) : fallback;
};

/**
 * Evaluates mature query evidence and applies reversible dormancy through the
 * existing query_library.next_eligible_at eligibility gate.
 *
 * This never changes collection to REJECTED, never deletes a query, and never
 * reserves capacity. Once the dormancy date passes (or an operator clears it),
 * the query is eligible again and is re-evaluated on fresh mature evidence.
 */
export async function runQuerySaturationSweep(options: {
  db: any;
  now?: Date;
  policy?: QuerySaturationPolicy;
  dormancyDays?: number;
  limit?: number;
  readSetting?: (key: string, fallback: string) => Promise<string>;
  setSetting?: (key: string, value: string) => Promise<unknown>;
}): Promise<QuerySaturationSweepResult> {
  const db = options.db;
  const readSetting = options.readSetting || getAppSetting;
  const setSetting = options.setSetting;
  const dormancyDays = Math.max(1, Math.min(90, Math.trunc(
    options.dormancyDays ?? await boundedNumber(readSetting, 'query_saturation_dormancy_days', 14, 1, 90),
  )));
  const limit = Math.max(1, Math.min(1000, Math.trunc(options.limit ?? 500)));
  const policy = options.policy || {
    minimumMatureRuns: await boundedNumber(readSetting, 'query_saturation_min_mature_runs', 7, 1, 100),
    maximumPendingShare: await boundedNumber(readSetting, 'query_saturation_max_pending_share', 0.20, 0, 1),
    maximumLcbToBaselineRatio: await boundedNumber(readSetting, 'query_saturation_max_lcb_baseline_ratio', 0.5, 0.05, 1),
    minimumKnownCreatorShare: await boundedNumber(readSetting, 'query_saturation_known_share', 0.85, 0, 1),
  };

  // Single-pass cohort: `mature` runs are materialized once, sightings
  // are joined once (materialized `sight`), and both the per-run pending
  // counts and the fresh/known aggregates derive from that one pass.
  // The country baseline is computed from the same materialized
  // `grouped` CTE in the same statement (no second cohort execution),
  // and cached per database handle for one hour. Previously this sweep
  // executed the full cohort twice per run and joined the 848MB
  // sightings table four times (pending + fresh, baseline + batch),
  // taking hundreds of seconds per execution under load.
  const now = options.now || new Date();
  const baselineCacheSignature = `${policy.minimumMatureRuns}|${policy.maximumPendingShare}`;
  const cachedBaseline = baselineCacheByDb.get(db);
  const useBaselineCache = Boolean(
    cachedBaseline
    && cachedBaseline.signature === baselineCacheSignature
    && cachedBaseline.expiresAtMs > now.getTime(),
  );
  const cohortCtes = `
    WITH mature AS MATERIALIZED (
      SELECT qr.id, qr.query_id, qr.country, qr.distinct_results, qr.known_channels,
             qr.duplicate_results, qr.quota_used,
             COALESCE((qr.performance_details->>'evaluatedRawResults')::int, qr.raw_results, 0) AS evaluated_raw_results,
             COALESCE((qr.performance_details->>'classificationPending')::int, 0) AS stored_pending
      FROM query_runs qr
      WHERE qr.status='COMPLETED'
        AND qr.query_id IS NOT NULL
        AND qr.completed_at > now()-interval '30 days'
        AND qr.completed_at < now()-interval '48 hours'
        AND COALESCE((qr.performance_details->>'providerRequestsFailed')::int, 0)=0
        AND COALESCE((qr.performance_details->>'providerRateLimited')::int, 0)=0
        AND (COALESCE(qr.performance_details->>'providerRunOutcome','') = ''
             OR qr.performance_details->>'providerRunOutcome' LIKE 'SUCCESS%')
    ), sight AS MATERIALIZED (
      SELECT m.query_id, m.country, cs.query_run_id, cs.channel_id,
             cs.was_known, cs.persisted, cs.funnel_outcome, cs.country_outcome,
             c.quality_score
      FROM mature m
      JOIN channel_sightings cs ON cs.query_run_id=m.id
      LEFT JOIN channels c ON c.channel_id=cs.channel_id
        AND cs.persisted AND NOT cs.was_known
        AND cs.funnel_outcome='TRADING_CONFIRMED'
        AND cs.country_outcome IN ('CONFIRMED','LIKELY')
    ), pending AS MATERIALIZED (
      SELECT query_run_id,
             COUNT(DISTINCT channel_id) FILTER (
               WHERE funnel_outcome='CLASSIFICATION_PENDING'
             )::int AS pending_current
      FROM sight
      GROUP BY query_run_id
    ), fresh AS MATERIALIZED (
      SELECT query_id, country,
             COUNT(DISTINCT channel_id) FILTER (
               WHERE persisted AND NOT was_known
                 AND funnel_outcome='TRADING_CONFIRMED'
                 AND country_outcome IN ('CONFIRMED','LIKELY')
             )::int AS fresh_relevant,
             COUNT(DISTINCT channel_id) FILTER (
               WHERE persisted AND NOT was_known
                 AND funnel_outcome='TRADING_CONFIRMED'
                 AND country_outcome IN ('CONFIRMED','LIKELY')
                 AND quality_score >= 55
             )::int AS fresh_quality,
             COUNT(DISTINCT channel_id) FILTER (
               WHERE was_known
                 AND funnel_outcome <> 'CLASSIFICATION_PENDING'
             )::int AS known_classified
      FROM sight
      GROUP BY query_id, country
    ), grouped AS MATERIALIZED (
      SELECT m.query_id, m.country,
             COUNT(*)::int AS mature_runs,
             SUM(m.distinct_results)::int AS distinct_results,
             SUM(COALESCE(p.pending_current, m.stored_pending))::int AS pending_classifications,
             SUM(m.known_channels)::int AS known_channels,
             SUM(m.duplicate_results)::int AS duplicate_results,
             SUM(m.evaluated_raw_results)::int AS evaluated_raw_results,
             SUM(m.quota_used)::int AS official_quota_units,
             COALESCE(f.fresh_relevant, 0)::int AS fresh_relevant,
             COALESCE(f.fresh_quality, 0)::int AS fresh_quality,
             MAX(f.known_classified) AS known_classified
      FROM mature m
      LEFT JOIN pending p ON p.query_run_id=m.id
      LEFT JOIN fresh f ON f.query_id=m.query_id AND f.country=m.country
      GROUP BY m.query_id, m.country, f.fresh_relevant, f.fresh_quality
    )`;
  const baselineCtes = useBaselineCache ? '' : `, baseline_country AS MATERIALIZED (
      SELECT country,
             SUM(fresh_relevant)::int AS fresh,
             SUM(mature_runs)::int AS runs
      FROM grouped
      WHERE mature_runs >= $4
        AND pending_classifications <= distinct_results * $5::numeric
      GROUP BY country
    ), baseline_global AS MATERIALIZED (
      SELECT SUM(fresh_relevant)::int AS fresh,
             SUM(mature_runs)::int AS runs
      FROM grouped
      WHERE mature_runs >= $4
        AND pending_classifications <= distinct_results * $5::numeric
    )`;
  // On a cache miss the complete country-baseline map rides along as
  // JSON aggregated from the materialized baseline_country CTE, so the
  // hourly cache holds every country — not just the cursor page's.
  const baselineColumns = useBaselineCache
    ? `NULL::int AS baseline_fresh_country, NULL::int AS baseline_runs_country, NULL::int AS baseline_fresh_global, NULL::int AS baseline_runs_global, NULL::jsonb AS baseline_all_countries`
    : `bc.fresh AS baseline_fresh_country, bc.runs AS baseline_runs_country, bg.fresh AS baseline_fresh_global, bg.runs AS baseline_runs_global, (SELECT jsonb_object_agg(country, jsonb_build_object('fresh', fresh, 'runs', runs)) FROM baseline_country) AS baseline_all_countries`;
  const baselineJoins = useBaselineCache
    ? ''
    : `LEFT JOIN baseline_country bc ON bc.country=g.country CROSS JOIN baseline_global bg`;

  const parseCursor = (raw: string): { queryId: number; country: string } | null => {
    const match = /^(-?\d+)\|(.+)$/.exec(raw);
    if (!match) return null;
    const queryId = Number(match[1]);
    return Number.isSafeInteger(queryId) ? { queryId, country: match[2] } : null;
  };
  const cursor = parseCursor(String(await readSetting('query_saturation_cursor', '') || ''));
  const fetchBatch = async (after: { queryId: number; country: string } | null): Promise<SweepRow[]> => (
    (await db.query(
      `${cohortCtes}${baselineCtes}
       SELECT g.query_id, g.country, g.mature_runs, g.distinct_results,
              g.pending_classifications, g.known_channels, g.known_classified,
              g.duplicate_results, g.evaluated_raw_results, g.official_quota_units,
              g.fresh_relevant, g.fresh_quality,
              ${baselineColumns}
       FROM grouped g
       ${baselineJoins}
       WHERE ($1::int IS NULL OR (g.query_id, g.country) > ($1::int, $2::text))
       ORDER BY g.query_id, g.country
       LIMIT $3`,
      useBaselineCache
        ? [after?.queryId ?? null, after?.country ?? null, limit + 1]
        : [after?.queryId ?? null, after?.country ?? null, limit + 1, policy.minimumMatureRuns, policy.maximumPendingShare],
    )).rows as SweepRow[]
  );

  let fetched = await fetchBatch(cursor);
  if (fetched.length === 0 && cursor) {
    // The cursor was at the end of the cohort; wrap to the beginning in the
    // same sweep instead of waiting for another interval.
    fetched = await fetchBatch(null);
  }
  const hasMore = fetched.length > limit;
  const batch = fetched.slice(0, limit);
  if (setSetting) {
    const last = batch[batch.length - 1];
    await setSetting(
      'query_saturation_cursor',
      hasMore && last ? `${last.query_id}|${last.country}` : '',
    ).catch(() => undefined);
  }

  const countryBaseline = new Map<string, { fresh: number; runs: number }>();
  const global = { fresh: 0, runs: 0 };
  if (useBaselineCache && cachedBaseline) {
    for (const [country, value] of cachedBaseline.byCountry) countryBaseline.set(country, value);
    global.fresh = cachedBaseline.global.fresh;
    global.runs = cachedBaseline.global.runs;
  } else {
    // Prefer the complete country map aggregated in SQL; fall back to
    // per-row country baselines for rows that carry them.
    const completeMap = batch.find(row => row.baseline_all_countries && typeof row.baseline_all_countries === 'object')?.baseline_all_countries;
    if (completeMap) {
      for (const [country, value] of Object.entries(completeMap)) {
        countryBaseline.set(country, { fresh: Number(value?.fresh || 0), runs: Number(value?.runs || 0) });
      }
    }
    for (const row of batch) {
      if (!completeMap && row.baseline_fresh_country != null && row.baseline_runs_country != null) {
        countryBaseline.set(row.country, { fresh: Number(row.baseline_fresh_country), runs: Number(row.baseline_runs_country) });
      }
      if (row.baseline_fresh_global != null && row.baseline_runs_global != null) {
        global.fresh = Number(row.baseline_fresh_global);
        global.runs = Number(row.baseline_runs_global);
      }
    }
    // Never cache an empty page as zero baselines.
    if (batch.length > 0) {
      baselineCacheByDb.set(db, {
        signature: baselineCacheSignature,
        expiresAtMs: now.getTime() + BASELINE_CACHE_TTL_MS,
        byCountry: new Map(countryBaseline),
        global: { ...global },
      });
    }
  }

  const result: QuerySaturationSweepResult = {
    evaluated: 0, dormant: 0, active: 0, insufficient: 0,
    skippedExistingDormancy: 0, policy, dormancyDays, baselineFromCache: useBaselineCache,
  };
  for (const row of batch) {
    const baseline = countryBaseline.get(row.country) || global;
    const baselineFreshPerRun = baseline.runs > 0 ? baseline.fresh / baseline.runs : 0;
    const decision = evaluateQuerySaturation({
      matureRuns: row.mature_runs,
      pendingClassifications: row.pending_classifications,
      distinctResults: row.distinct_results,
      freshRelevantCreators: row.fresh_relevant,
      freshQualityCreators: row.fresh_quality,
      knownChannels: row.known_channels,
      knownClassifiedCreators: row.known_classified === null || row.known_classified === undefined
        ? undefined
        : Number(row.known_classified),
      duplicateResults: row.duplicate_results,
      evaluatedRawResults: row.evaluated_raw_results,
      officialQuotaUnits: row.official_quota_units,
      baselineFreshPerRun,
    }, policy);
    result.evaluated++;
    if (decision.state === 'INSUFFICIENT_EVIDENCE') {
      result.insufficient++;
      continue;
    }
    if (decision.state === 'ACTIVE') {
      result.active++;
      continue;
    }
    const updated = await db.query(
      `UPDATE query_library
       SET next_eligible_at = $2::timestamptz,
           generation_metadata = COALESCE(generation_metadata,'{}'::jsonb) || jsonb_build_object(
             'saturation', $3::jsonb
           )
       WHERE id=$1
         AND status='ACTIVE'
         AND collection IN ('EXPERIMENTAL','PROVEN')
         -- Never renew a future dormancy on every sweep; only write when the
         -- query is currently eligible for re-evaluation.
         AND (next_eligible_at IS NULL OR next_eligible_at <= now())
         -- A run already in flight will clear this deadline on completion.
         AND NOT EXISTS (
           SELECT 1 FROM query_runs qr
           WHERE qr.query_id=query_library.id
             AND qr.status IN ('SCHEDULED','RUNNING','RETRYING')
         )`,
      [
        row.query_id,
        new Date(now.getTime() + dormancyDays * 86_400_000).toISOString(),
        JSON.stringify({
          policyVersion: 'query-saturation-v1',
          evaluatedAt: now.toISOString(),
          state: decision.state,
          reasons: decision.reasons,
          metrics: decision.metrics,
          dormancyDays,
        }),
      ],
    );
    if (updated.rowCount) result.dormant++;
    else result.skippedExistingDormancy++;
  }
  return result;
}

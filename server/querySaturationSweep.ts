import { getAppSetting, setAppSetting } from './db';
import { evaluateQuerySaturation, type QuerySaturationPolicy } from './querySaturation';
import { coverageComplete as lifecycleCoverageComplete, reprobeOutcome, type ArmEvidence } from './queryLifecycle';
import { classifyQueryShape, discoveryArmPlan } from './queryDiscoveryArms';

export interface QuerySaturationSweepResult {
  baselineFromCache?: boolean;
  evaluated: number;
  dormant: number;
  active: number;
  insufficient: number;
  skippedExistingDormancy: number;
  policy: QuerySaturationPolicy;
  dormancyDays: number;
  reprobeReactivated?: number;
  reprobeExtended?: number;
  reprobeRetired?: number;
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
    reprobeReactivated: 0, reprobeExtended: 0, reprobeRetired: 0,
  };

  // Lifecycle v2 kill-switch: when disabled the sweep behaves exactly as
  // before (no coverage gate, no lifecycle writes, no reprobe evaluation).
  // Reprobe outcomes are evaluated AFTER the dormancy batch (below) so a
  // reactivated query cannot be re-dormanted by stale batch evidence in
  // the same sweep.
  const lifecycleEnabled = (await readSetting('query_lifecycle_v2_enabled', 'false')) === 'true';

  // Lifecycle coverage gate: dormancy requires every planned arm explored
  // (≥2 runs AND ≥200 results, shape-aware planned set). Loaded once for
  // the batch from the arm table.
  const coverageByQuery = new Map<number, boolean>();
  if (lifecycleEnabled && batch.length) {
    const [armRows, shapeRows] = await Promise.all([
      db.query(
        `SELECT query_id, retrieval_lane, search_ordering, completed_runs, results_explored
           FROM query_discovery_arms WHERE query_id = ANY($1::int[])`,
        [batch.map(r => r.query_id)],
      ).catch(() => ({ rows: [] as any[] })),
      db.query(
        `SELECT id, query, primary_term, intent FROM query_library WHERE id = ANY($1::int[])`,
        [batch.map(r => Number(r.query_id))],
      ).catch(() => ({ rows: [] as any[] })),
    ]);
    const armsByQuery = new Map<number, ArmEvidence[]>();
    for (const row of armRows.rows || []) {
      const qid = Number((row as any).query_id);
      const list = armsByQuery.get(qid) || [];
      list.push({
        lane: String((row as any).retrieval_lane),
        ordering: String((row as any).search_ordering),
        runs: Number((row as any).completed_runs || 0),
        results: Number((row as any).results_explored || 0),
      });
      armsByQuery.set(qid, list);
    }
    const plannedByQuery = new Map<number, Array<{ lane: string; ordering: string }>>();
    for (const row of shapeRows.rows || []) {
      const qid = Number((row as any).id);
      const shape = classifyQueryShape(String((row as any).query || ''), String((row as any).primary_term || ''), String((row as any).intent || ''));
      plannedByQuery.set(qid, discoveryArmPlan(shape, String((row as any).query || '')).map(a => ({ lane: a.lane, ordering: a.ordering })));
    }
    for (const row of batch) {
      const qid = Number(row.query_id);
      coverageByQuery.set(qid, lifecycleCoverageComplete(armsByQuery.get(qid) || [], 2, 200, plannedByQuery.get(qid)));
    }
  }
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
      coverageComplete: lifecycleEnabled ? (coverageByQuery.get(Number(row.query_id)) ?? false) : true,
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
           lifecycle_state = CASE WHEN $4::boolean THEN 'DORMANT' ELSE lifecycle_state END,
           dormancy_cycles = dormancy_cycles + CASE WHEN $4::boolean THEN 1 ELSE 0 END,
           state_changed_at = CASE WHEN $4::boolean THEN now() ELSE state_changed_at END,
           generation_metadata = COALESCE(generation_metadata,'{}'::jsonb) || jsonb_build_object(
             'saturation', $3::jsonb
           )
       WHERE id=$1
         AND status='ACTIVE'
         AND collection IN ('EXPERIMENTAL','PROVEN')
         -- Lifecycle DORMANT rows with a deadline are managed by reprobe
         -- dispatch/evaluation, never renewed here: renewing a due DORMANT
         -- row would push its reprobe out by another full dormancy period
         -- on every sweep. Stranded DORMANT rows (deadline cleared by a
         -- completion after an EXPLORING-tier dispatch) have no reprobe
         -- pending and must remain sweepable so they can re-dormant.
         AND (NOT $4::boolean OR (lifecycle_state NOT IN ('RETIRED_EXHAUSTED','REPROBE')
              AND (lifecycle_state <> 'DORMANT' OR next_eligible_at IS NULL)))
         -- Recently reactivated rows (state_changed_at = reactivation time,
         -- reprobe_count reset, last_reprobe_at retained) must not be
         -- re-dormanted by the pre-reprobe cohort: dormancy writes wait
         -- until at least $5 mature runs completed at/after reactivation
         -- exist, so the decision rests on post-reactivation evidence
         -- rather than expiring on a fixed clock while the cohort still
         -- contains only pre-reprobe history.
         AND (NOT $4::boolean OR NOT (lifecycle_state='EXPLORING' AND last_reprobe_at IS NOT NULL
              AND reprobe_count=0
              AND (SELECT count(*) FROM query_runs qr2
                    WHERE qr2.query_id=query_library.id AND qr2.status='COMPLETED'
                      AND qr2.completed_at >= state_changed_at
                      AND qr2.completed_at < now()-interval '48 hours') < $5::int))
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
        lifecycleEnabled,
        policy.minimumMatureRuns,
      ],
    );
    if (updated.rowCount) result.dormant++;
    else result.skippedExistingDormancy++;
  }
  if (lifecycleEnabled) {
    // Reprobe extensions scale from the configured saturation dormancy base
    // (query_saturation_dormancy_days, default 14d => 28d/56d extensions).
    const reprobes = await evaluateLifecycleReprobes(db, now, 500, dormancyDays).catch(error => {
      console.warn('[Lifecycle] reprobe evaluation failed:', error instanceof Error ? error.message : String(error));
      return { reactivated: 0, extended: 0, retired: 0 };
    });
    result.reprobeReactivated = reprobes.reactivated;
    result.reprobeExtended = reprobes.extended;
    result.reprobeRetired = reprobes.retired;
  }
  return result;
}

/**
 * Evaluate DATE-window reprobe runs for queries in REPROBE state.
 * Persisted brand-new creators reactivate regardless of provider dirtiness
 * (deferring would lose them to was_known on retry); only provider-clean
 * zero-yield runs count toward extension/retirement (FAILED or
 * provider-dirty zero-yield runs defer one day — outages must not retire
 * healthy queries). Judgment also defers while reprobe sightings remain
 * CLASSIFICATION_PENDING (bounded hold to 7d from the newest reprobe run,
 * then non-failure +1d deferral — pending is never judged zero yield).
 * Sightings are summed across
 * ALL reprobe runs/segments since last_reprobe_at. Stale REPROBE rows
 * (no reprobe run found for 7d+) recover to DORMANT. Bounded per sweep;
 * runs still in flight are left for a later pass. All outcome updates
 * are guarded on the observed last_reprobe_at snapshot, selected as text
 * (::text) so microsecond precision survives the round trip — a JS Date
 * snapshot would truncate to milliseconds and match zero rows.
 */
export async function evaluateLifecycleReprobes(
  db: any,
  now: Date = new Date(),
  limit: number = 500,
  baseDormancyDays?: number,
): Promise<{ reactivated: number; extended: number; retired: number }> {
  const counts = { reactivated: 0, extended: 0, retired: 0 };
  const pending = (await db.query(
    `SELECT id, reprobe_count, dormancy_cycles, last_reprobe_at::text AS last_reprobe_at
       FROM query_library
      WHERE lifecycle_state = 'REPROBE'
      ORDER BY last_reprobe_at ASC NULLS FIRST
      LIMIT $1`,
    [Math.max(1, Math.min(2000, Math.trunc(limit) || 500))],
  ).catch(() => ({ rows: [] as any[] }))).rows as Array<{ id: number; reprobe_count: number; dormancy_cycles: number; last_reprobe_at: string | null }>;
  for (const row of pending) {
    const lastReprobeAt = row.last_reprobe_at;
    // Never judge a reprobe while any of its segments is still in flight:
    // summing only terminal segments would discard the in-flight segment's
    // sightings when it lands.
    const inFlightRes = await db.query(
      `SELECT count(*)::int AS n FROM query_runs
        WHERE query_id = $1
          AND selection_strategy LIKE 'LIFECYCLE_REPROBE%'
          AND status IN ('SCHEDULED','RUNNING','RETRYING')
          AND COALESCE(started_at, scheduled_at) >= $2::timestamptz`,
      [row.id, lastReprobeAt],
    ).catch(error => {
      console.warn(`[Lifecycle] reprobe in-flight check failed for query ${row.id}:`, error instanceof Error ? error.message : String(error));
      return null;
    });
    if (!inFlightRes) continue;
    if (Number(inFlightRes.rows?.[0]?.n || 0) > 0) continue;
    const runRes = await db.query(
      `SELECT id, status, provider_requests_failed, provider_rate_limited,
              COALESCE(performance_details->>'providerRunOutcome','') AS provider_outcome,
              COALESCE(started_at, scheduled_at) AS ran_at
         FROM query_runs
        WHERE query_id = $1
          AND selection_strategy LIKE 'LIFECYCLE_REPROBE%'
          AND status IN ('COMPLETED','FAILED')
          AND COALESCE(started_at, scheduled_at) >= $2::timestamptz
        ORDER BY COALESCE(started_at, scheduled_at) DESC`,
      [row.id, lastReprobeAt],
    ).catch(error => {
      console.warn(`[Lifecycle] reprobe run lookup failed for query ${row.id}:`, error instanceof Error ? error.message : String(error));
      return null;
    });
    if (!runRes) continue;
    const runs = (runRes.rows || []) as Array<any>;
    if (!runs.length) {
      // No terminal reprobe run found: recover stale rows (scheduling failed
      // before a run was ever created/started) back to DORMANT eligibility.
      if (lastReprobeAt && now.getTime() - new Date(lastReprobeAt).getTime() > 7 * 86_400_000) {
        await db.query(
          `UPDATE query_library
              SET lifecycle_state='DORMANT', next_eligible_at=now(), state_changed_at=now()
            WHERE id=$1 AND lifecycle_state='REPROBE' AND last_reprobe_at=$2::timestamptz`,
          [row.id, lastReprobeAt],
        ).catch(() => undefined);
      }
      continue;
    }
    // Classification-pending sightings are not yet brand-new evidence:
    // judging now would read a productive reprobe as zero-yield (async
    // classification resolves funnel outcomes after run completion, the
    // same hazard the dormancy cohort's pending gate guards). Bounded
    // hold: defer judgment while pending remains and the newest reprobe
    // run is <7d old (the stale-recovery bound). Past the bound, pending
    // still defers — as a non-failure (+1d, uncounted) via
    // pendingDeferNonFailure below — never as judged zero yield.
    const pendingRes = await db.query(
      `SELECT count(*)::int AS n FROM channel_sightings
        WHERE query_run_id = ANY($1::uuid[]) AND funnel_outcome='CLASSIFICATION_PENDING'`,
      [runs.map((r: any) => r.id)],
    ).catch(error => {
      console.warn(`[Lifecycle] reprobe pending count failed for query ${row.id}:`, error instanceof Error ? error.message : String(error));
      return null;
    });
    if (!pendingRes) continue;
    let pendingDeferNonFailure = false;
    if (Number(pendingRes.rows?.[0]?.n || 0) > 0) {
      const newestRunAt = Math.max(...runs.map((r: any) => new Date(r.ran_at || 0).getTime()));
      if (now.getTime() - newestRunAt < 7 * 86_400_000) continue;
      pendingDeferNonFailure = true;
    }
    const clean = runs.every((r: any) => String(r.status) === 'COMPLETED'
      && !(Number(r.provider_requests_failed) > 0)
      && !(Number(r.provider_rate_limited) > 0)
      && (String(r.provider_outcome || '') === '' || String(r.provider_outcome).startsWith('SUCCESS')));
    const freshRes = await db.query(
      `SELECT count(*)::int AS n FROM channel_sightings
        WHERE query_run_id = ANY($1::uuid[]) AND persisted AND NOT was_known
          AND funnel_outcome='TRADING_CONFIRMED' AND country_outcome IN ('CONFIRMED','LIKELY')`,
      [runs.map((r: any) => r.id)],
    ).catch(error => {
      console.warn(`[Lifecycle] reprobe sightings count failed for query ${row.id}:`, error instanceof Error ? error.message : String(error));
      return null;
    });
    if (!freshRes) continue;
    const brandNew = Number(freshRes.rows?.[0]?.n || 0);
    if (brandNew > 0) {
      // Persisted, funnel-confirmed brand-new creators reactivate even when
      // the reprobe run was provider-dirty: deferring would re-observe those
      // channels as known (was_known) on retry and falsely record a
      // zero-yield failure toward extension/retirement.
      const updated = await db.query(
        `UPDATE query_library
            SET lifecycle_state='EXPLORING', next_eligible_at=NULL, reprobe_count=0,
                dormancy_cycles=0, state_changed_at=now()
          WHERE id=$1 AND lifecycle_state='REPROBE' AND last_reprobe_at=$2::timestamptz`,
        [row.id, lastReprobeAt],
      );
      if (updated.rowCount) counts.reactivated++;
      continue;
    }
    if (!clean || pendingDeferNonFailure) {
      // Provider-dirty attempt (or past-bound pending classifications) with
      // zero proven brand-new yield: retry the reprobe tomorrow; never
      // count it toward extension/retirement (outages and unresolved
      // classifications must not retire healthy queries).
      await db.query(
        `UPDATE query_library
            SET lifecycle_state='DORMANT', next_eligible_at=now()+interval '1 day', state_changed_at=now()
          WHERE id=$1 AND lifecycle_state='REPROBE' AND last_reprobe_at=$2::timestamptz`,
        [row.id, lastReprobeAt],
      ).catch(() => undefined);
      continue;
    }
    const outcome = reprobeOutcome({
      brandNewCreators: brandNew,
      reprobeCount: Number(row.reprobe_count || 0),
      dormancyCycles: Number(row.dormancy_cycles || 0),
      baseDormancyDays,
    });
    // brandNew===0 here (positive yield reactivated above), so the outcome
    // is EXTEND_DORMANCY or RETIRE only.
    if (outcome.action === 'RETIRE') {
      const updated = await db.query(
        `UPDATE query_library
            SET lifecycle_state='RETIRED_EXHAUSTED', next_eligible_at=NULL,
                reprobe_count=reprobe_count+1, state_changed_at=now()
          WHERE id=$1 AND lifecycle_state='REPROBE' AND last_reprobe_at=$2::timestamptz`,
        [row.id, lastReprobeAt],
      );
      if (updated.rowCount) counts.retired++;
    } else if (outcome.action === 'EXTEND_DORMANCY') {
      const days = outcome.nextDormancyDays;
      const updated = await db.query(
        `UPDATE query_library
            SET lifecycle_state='DORMANT', reprobe_count=reprobe_count+1,
                dormancy_cycles=dormancy_cycles+1,
                next_eligible_at=$2::timestamptz, state_changed_at=now()
          WHERE id=$1 AND lifecycle_state='REPROBE' AND last_reprobe_at=$3::timestamptz`,
        [row.id, new Date(now.getTime() + days * 86_400_000).toISOString(), lastReprobeAt],
      );
      if (updated.rowCount) counts.extended++;
    }
  }
  return counts;
}

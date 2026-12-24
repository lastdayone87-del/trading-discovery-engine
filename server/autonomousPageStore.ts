import { getDb } from './db';
import type { RetrievalLane } from './retrievalLanes';
import type { SearchOrdering } from './searchOrdering';
import {
  countTrailingContinuationStreaks,
  countTrailingLowYieldPages,
  parseContinuationDecisionV2,
  type ContinuationDecision,
  type ContinuationDecisionV2,
  type ContinuationStreaks,
} from './continuationPolicy';
import { creatorDiscoveryScoreFromComponents, QUALITY_CREATOR_SCORE_THRESHOLD, type QueryFunnelMetrics } from './queryPerformance';

export type AutonomousPageDecision = ContinuationDecision | ContinuationDecisionV2;

type PageStoreRunner = { query: (sql: string, params?: unknown[]) => Promise<{ rows: Array<Record<string, unknown>> }> };

export interface AutonomousPageObservation {
  queryRunId: string;
  pageNumber: number;
  inputPageToken: string | null;
  nextPageToken: string | null;
  retrievalLane: RetrievalLane;
  searchOrdering: SearchOrdering;
  rawResultCount: number;
  distinctCreatorCount: number;
  knownCreators: number;
  newCreators: number;
  confirmedCreators: number;
  qualityConfirmedCreators: number;
  averageQualityScore: number;
  countryPrecision: number;
  communityDiversity: number;
  noveltyRatio: number;
  duplicateRatio: number;
  quotaUnits: number;
  decision: AutonomousPageDecision;
  stoppingReason: string | null;
  pageMetrics: QueryFunnelMetrics;
  retrievalConfigKey?: string | null;
  retrievalTreatmentOrigin?: string | null;
  // Country Discovery Loop v2 page economics (all optional for legacy callers).
  elapsedMs?: number;
  retrievalMs?: number;
  processingMs?: number;
  marginalNewCreators?: number;
  marginalConfirmedCreators?: number;
  marginalQualityCreators?: number;
  marginalFreshConfirmedCreators?: number;
  marginalFreshQualityCreators?: number;
  novelty?: PageNoveltyMetrics;
  marginalNonTradingCreators?: number;
  novelCandidateTerms?: number;
  crossPageRepeatCreators?: number;
  cumulativeUniqueCreators?: number;
  providerPageCostUnits?: number;
  providerPageCostUsd?: number;
  relevance?: Record<string, unknown>;
  marginalUtilityV2?: number;
  continuationDecisionV2?: ContinuationDecisionV2 | null;
  resumeMode?: 'TOKEN' | 'REWALK' | 'OFFSET' | 'NONE';
  /** Wall-time breakdown of the SEARCH worker's serial phases (observability only). */
  phaseTimingsMs?: Record<string, number> | null;
  /**
   * ADMISSION is a provisional evidence wait: the page remains continuable and
   * is retried after the async admission verdicts settle. QUOTA/TIME are the
   * provider/worker budget deferrals.
   */
  deferredReason?: 'QUOTA' | 'TIME' | 'ADMISSION' | null;
}

function asContinuationDecisionV2(decision: AutonomousPageDecision): ContinuationDecisionV2 | null {
  return 'streaks' in decision && decision.streaks ? decision : null;
}

function normalizePhaseTimingsMs(value: Record<string, number>): Record<string, number> {
  const normalized: Record<string, number> = {};
  for (const [key, raw] of Object.entries(value)) {
    const numeric = Number(raw);
    if (Number.isFinite(numeric)) normalized[key] = Math.max(0, Math.round(numeric));
  }
  return normalized;
}

export async function recordAutonomousPage(p: AutonomousPageObservation): Promise<boolean> {
  const db = await getDb();
  const client = await db.connect();
  try {
    await client.query('BEGIN');
    const decisionV2 = p.continuationDecisionV2 ?? asContinuationDecisionV2(p.decision);
    const r = await client.query(
      `INSERT INTO autonomous_query_page_observations(
         query_run_id,page_number,input_page_token,next_page_token,retrieval_lane,search_ordering,
         raw_result_count,distinct_creator_count,known_creators,new_creators,confirmed_creators,
         quality_confirmed_creators,average_quality_score,country_precision,community_diversity,
         novelty_ratio,duplicate_ratio,quota_units,marginal_utility,should_continue,
         decision_reason_codes,primary_reason,stopping_reason,page_metrics,retrieval_config_key,
         retrieval_treatment_origin,elapsed_ms,retrieval_ms,processing_ms,marginal_new_creators,
         marginal_confirmed_creators,marginal_quality_creators,marginal_non_trading_creators,
         novel_candidate_terms,cross_page_repeat_creators,cumulative_unique_creators,
         provider_page_cost_units,provider_page_cost_usd,relevance,marginal_utility_v2,
         continuation_decision_v2,resume_mode,deferred_reason,
         marginal_fresh_confirmed_creators,marginal_fresh_quality_creators,novelty,phase_timings_ms
       ) VALUES(
         $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,
         $23,$24,$25,$26,$27,$28,$29,$30,$31,$32,$33,$34,$35,$36,$37,$38,$39,$40,$41,$42,$43,
         $44,$45,$46,$47
       ) ON CONFLICT(query_run_id,page_number) DO NOTHING RETURNING id`,
      [
        p.queryRunId, p.pageNumber, p.inputPageToken, p.nextPageToken, p.retrievalLane, p.searchOrdering,
        p.rawResultCount, p.distinctCreatorCount, p.knownCreators, p.newCreators, p.confirmedCreators,
        p.qualityConfirmedCreators, p.averageQualityScore, p.countryPrecision, p.communityDiversity,
        p.noveltyRatio, p.duplicateRatio, p.quotaUnits, p.decision.marginalUtility, p.decision.shouldContinue,
        JSON.stringify(p.decision.reasonCodes), p.decision.primaryReason, p.stoppingReason,
        JSON.stringify(p.pageMetrics), p.retrievalConfigKey || null, p.retrievalTreatmentOrigin || 'CONTROL',
        Math.max(0, Math.trunc(p.elapsedMs || 0)), Math.max(0, Math.trunc(p.retrievalMs || 0)),
        Math.max(0, Math.trunc(p.processingMs || 0)), Math.max(0, Math.trunc(p.marginalNewCreators || 0)),
        Math.max(0, Math.trunc(p.marginalConfirmedCreators || 0)), Math.max(0, Math.trunc(p.marginalQualityCreators || 0)),
        Math.max(0, Math.trunc(p.marginalNonTradingCreators || 0)), Math.max(0, Math.trunc(p.novelCandidateTerms || 0)),
        Math.max(0, Math.trunc(p.crossPageRepeatCreators || 0)), Math.max(0, Math.trunc(p.cumulativeUniqueCreators || 0)),
        Math.max(0, Math.trunc(p.providerPageCostUnits || 0)), Math.max(0, Number(p.providerPageCostUsd || 0)),
        JSON.stringify(p.relevance || {}), Number(p.marginalUtilityV2 ?? p.decision.marginalUtility ?? 0),
        JSON.stringify(decisionV2 || {}), p.resumeMode || 'NONE', p.deferredReason || null,
        p.marginalFreshConfirmedCreators === undefined ? null : Math.max(0, Math.trunc(p.marginalFreshConfirmedCreators)),
        p.marginalFreshQualityCreators === undefined ? null : Math.max(0, Math.trunc(p.marginalFreshQualityCreators)),
        p.novelty ? JSON.stringify(p.novelty) : null,
        p.phaseTimingsMs ? JSON.stringify(normalizePhaseTimingsMs(p.phaseTimingsMs)) : null,
      ],
    );
    if (r.rowCount) {
      const run = await client.query(`SELECT query_id,job_id,country FROM query_runs WHERE id=$1`, [p.queryRunId]);
      await client.query(
        `INSERT INTO outcome_events(
           event_key,subject_type,subject_id,event_type,event_version,source_event_key,query_id,
           query_run_id,job_id,country,retrieval_lane,verification_status,policy_version,
           feature_version,event_time,payload
         ) VALUES($1,'QUERY_PAGE',$2,'PAGE_FUNNEL_RECORDED',1,$3,$4,$9,$5,$6,$7,'PROVISIONAL',
           'passive-exploration-v1','query-page-funnel-v1',now(),$8)
         ON CONFLICT(event_key) DO NOTHING`,
        [
          `query-run:${p.queryRunId}:page:${p.pageNumber}:funnel:v1`, p.queryRunId,
          `query-run:${p.queryRunId}:selected:v1`, run.rows[0]?.query_id, run.rows[0]?.job_id,
          run.rows[0]?.country, p.retrievalLane,
          JSON.stringify({...p.pageMetrics,quotaUsed:p.quotaUnits,pageNumber:p.pageNumber}),p.queryRunId],
      );
      await client.query(
        `UPDATE query_runs
         SET pages_completed=GREATEST(pages_completed,$2), next_page_token=$3,
             last_page_at=now(), run_quota_consumed_units=run_quota_consumed_units+$4
         WHERE id=$1`,
        [p.queryRunId, p.pageNumber, p.nextPageToken, Math.max(0, Math.trunc(p.quotaUnits || 0))],
      );
    }
    await client.query('COMMIT');
    return !!r.rowCount;
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

/**
 * Persist the completed phase breakdown after the durable page insert. The
 * page-persistence phase itself can only be measured after the insert/replay
 * finishes, so recovery reads this follow-up snapshot instead of the pre-write
 * zero.
 */
export async function updateAutonomousPagePhaseTimings(
  runId: string,
  pageNumber: number,
  phaseTimingsMs: Record<string, number>,
  elapsedMs?: number,
): Promise<boolean> {
  const db = await getDb();
  const normalizedElapsedMs = elapsedMs !== undefined && Number.isFinite(elapsedMs)
    ? Math.max(0, Math.trunc(elapsedMs))
    : null;
  const r = await db.query(
    `UPDATE autonomous_query_page_observations
     SET phase_timings_ms=$3::jsonb,
         elapsed_ms=COALESCE($4::integer, elapsed_ms)
     WHERE query_run_id=$1 AND page_number=$2`,
    [
      runId,
      pageNumber,
      JSON.stringify(normalizePhaseTimingsMs(phaseTimingsMs)),
      normalizedElapsedMs,
    ],
  );
  return !!r.rowCount;
}

export async function autonomousPageExists(runId: string, pageNumber: number): Promise<boolean> {
  const db = await getDb();
  const r = await db.query('SELECT 1 FROM autonomous_query_page_observations WHERE query_run_id=$1 AND page_number=$2', [runId, pageNumber]);
  return !!r.rowCount;
}

export interface PersistedAutonomousPage {
  pageNumber: number;
  nextPageToken: string | null;
  shouldContinue: boolean;
  primaryReason: string;
  stoppingReason: string | null;
  continuationDecisionV2: ContinuationDecisionV2 | null;
  pageMetrics: QueryFunnelMetrics;
  resumeMode: 'TOKEN' | 'REWALK' | 'OFFSET' | 'NONE';
  deferredReason: 'QUOTA' | 'TIME' | 'ADMISSION' | null;
  elapsedMs: number;
  retrievalMs: number;
  processingMs: number;
  providerPageCostUnits: number;
  providerPageCostUsd: number;
  phaseTimingsMs: Record<string, number> | null;
}

/**
 * Re-read the durable post-page decision. A saved page is the retry point of
 * no return: re-running it would spend quota and double-count sightings, so a
 * retry replays the handoff from this record instead of the provider.
 */
export async function getAutonomousPageObservation(runId: string, pageNumber: number): Promise<PersistedAutonomousPage | null> {
  const db = await getDb();
  const r = await db.query(
    `SELECT page_number,next_page_token,should_continue,primary_reason,stopping_reason,continuation_decision_v2,
            page_metrics,resume_mode,deferred_reason,elapsed_ms,retrieval_ms,processing_ms,
            provider_page_cost_units,provider_page_cost_usd,phase_timings_ms
     FROM autonomous_query_page_observations
     WHERE query_run_id=$1 AND page_number=$2`,
    [runId, pageNumber],
  );
  const row = r.rows[0];
  if (!row) return null;
  const parse = <T>(value: unknown, fallback: T): T => {
    if (value === null || value === undefined) return fallback;
    if (typeof value !== 'string') return value as T;
    try { return JSON.parse(value) as T; } catch { return fallback; }
  };
  return {
    pageNumber: Number(row.page_number),
    nextPageToken: row.next_page_token ? String(row.next_page_token) : null,
    shouldContinue: row.should_continue === true,
    primaryReason: String(row.primary_reason || ''),
    stoppingReason: row.stopping_reason ? String(row.stopping_reason) : null,
    continuationDecisionV2: parseContinuationDecisionV2(parse<unknown>(row.continuation_decision_v2, null)),
    pageMetrics: parse<QueryFunnelMetrics>(row.page_metrics, {} as QueryFunnelMetrics),
    resumeMode: String(row.resume_mode || 'NONE') as PersistedAutonomousPage['resumeMode'],
    deferredReason: row.deferred_reason === 'QUOTA' || row.deferred_reason === 'TIME' || row.deferred_reason === 'ADMISSION'
      ? row.deferred_reason
      : null,
    elapsedMs: Math.max(0, Number(row.elapsed_ms || 0)),
    retrievalMs: Math.max(0, Number(row.retrieval_ms || 0)),
    processingMs: Math.max(0, Number(row.processing_ms || 0)),
    providerPageCostUnits: Math.max(0, Number(row.provider_page_cost_units || 0)),
    providerPageCostUsd: Math.max(0, Number(row.provider_page_cost_usd || 0)),
    phaseTimingsMs: (() => {
      const parsed = parse<unknown>(row.phase_timings_ms, null);
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
        ? normalizePhaseTimingsMs(parsed as Record<string, number>)
        : null;
    })(),
  };
}
/**
 * Re-open a page whose only stop cause was an admission verdict still pending.
 * The page is not terminal: preserving `should_continue=false` would make the
 * resume reconciler finalize the run instead of enqueueing the next page after
 * the admissions settle. The deferred_reason marker keeps the distinction
 * observable without rewriting the recorded continuation decision.
 */
export async function markAutonomousPageDeferredForAdmission(runId: string, pageNumber: number): Promise<boolean> {
  const db = await getDb();
  const result = await db.query(
    `UPDATE autonomous_query_page_observations
        SET should_continue=true,
            stopping_reason=NULL,
            deferred_reason='ADMISSION',
            decision_reason_codes=CASE
              WHEN COALESCE(decision_reason_codes,'[]'::jsonb) @> '["ADMISSION_PENDING_WAIT"]'::jsonb
                THEN COALESCE(decision_reason_codes,'[]'::jsonb)
              ELSE COALESCE(decision_reason_codes,'[]'::jsonb)||'["ADMISSION_PENDING_WAIT"]'::jsonb
            END
      WHERE query_run_id=$1 AND page_number=$2
        AND should_continue=true
        AND stopping_reason IS NULL`,
    [runId, pageNumber],
  );
  return (result.rowCount || 0) > 0;
}

/**
 * A page that already looks low-value is still not terminal while its
 * page-level admission verdicts are unresolved. Keep the recorded stop as a
 * provisional decision and mark the page for review, without pretending the
 * page is currently continuable. The resume boundary re-evaluates it after
 * settlement.
 */
export async function markAutonomousPageDeferredForAdmissionReview(runId: string, pageNumber: number): Promise<boolean> {
  const db = await getDb();
  const result = await db.query(
    `UPDATE autonomous_query_page_observations
        SET deferred_reason='ADMISSION',
            decision_reason_codes=CASE
              WHEN COALESCE(decision_reason_codes,'[]'::jsonb) @> '["ADMISSION_PENDING_WAIT"]'::jsonb
                THEN COALESCE(decision_reason_codes,'[]'::jsonb)
              ELSE COALESCE(decision_reason_codes,'[]'::jsonb)||'["ADMISSION_PENDING_WAIT"]'::jsonb
            END
      WHERE query_run_id=$1 AND page_number=$2
        AND deferred_reason IS NULL`,
    [runId, pageNumber],
  );
  return (result.rowCount || 0) > 0;
}

/**
 * Admission-deferred pages (bounded result, oldest first) for the settlement
 * sweep. The sweep owns finalization for pages whose pagination already
 * advanced past them (discovery decoupling): a page is settleable only
 * when it has no PENDING/VERIFYING candidates AND no unresolved
 * PROVIDER_DEFERRED ones. Ordering rotates by a persisted cursor
 * (app_settings) so unsettleable older pages cannot starve newer ones.
 */
export async function listAdmissionDeferredPages(limit = 200): Promise<Array<{ runId: string; pageNumber: number; shouldContinue: boolean }>> {
  const db = await getDb();
  const boundedLimit = Math.max(1, Math.min(1000, Math.trunc(limit) || 200));
  const cursorResult = await db.query(
    `SELECT setting_value FROM app_settings WHERE setting_key='admission_settlement_cursor' LIMIT 1`,
  ).catch(() => ({ rows: [] as any[] }));
  const cursor = String(cursorResult.rows?.[0]?.setting_value || '');
  const [cursorCreatedAt, cursorRunId, cursorPage] = splitSettlementCursor(cursor);
  const queryWindow = async (afterCreatedAt: string, afterRunId: string, afterPage: number) => db.query(
    `SELECT query_run_id, page_number, should_continue, created_at::text AS created_at_text
       FROM autonomous_query_page_observations
      WHERE deferred_reason='ADMISSION'
        AND ($2::text = '' OR (created_at, query_run_id, page_number) > ($2::timestamptz, $3::text::uuid, $4::int))
      ORDER BY created_at, query_run_id, page_number
      LIMIT $1`,
    [boundedLimit, afterCreatedAt, afterRunId, afterPage],
  );
  let result = await queryWindow(cursorCreatedAt, cursorRunId, cursorPage);
  if (!result.rows.length && cursor) {
    // Wrapped past the end: restart from the oldest deferred page so
    // unsettled pages skipped on the previous pass are revisited.
    result = await queryWindow('', '', 0);
  }
  const mapped = result.rows.map((row: any) => ({
    runId: String(row.query_run_id),
    pageNumber: Number(row.page_number),
    shouldContinue: row.should_continue === true,
  }));
  // Advance the rotation cursor past this window; reset to empty when the
  // window was short (end reached) so the next sweep wraps from the start.
  if (mapped.length) {
    const lastRow = result.rows[result.rows.length - 1] as any;
    const nextCursor = mapped.length < boundedLimit
      ? ''
      : `${lastRow.created_at_text}:${lastRow.query_run_id}:${lastRow.page_number}`;
    await db.query(
      `INSERT INTO app_settings(setting_key,setting_value) VALUES('admission_settlement_cursor',$1)
       ON CONFLICT(setting_key) DO UPDATE SET setting_value=EXCLUDED.setting_value`,
      [nextCursor],
    ).catch((error: any) => console.warn('[AdmissionSettlement] cursor advance failed:', error instanceof Error ? error.message : String(error)));
  }
  return mapped;
}

function splitSettlementCursor(cursor: string): [string, string, number] {
  const parts = cursor.split(':');
  if (parts.length < 3) return ['', '', 0];
  const page = Number(parts[parts.length - 1]);
  return [parts.slice(0, -2).join(':'), parts[parts.length - 2], Number.isFinite(page) ? page : 0];
}

/**
 * The resume boundary owns the final admission-deferral decision. Once the
 * page's verdicts are settled, either keep the page continuable (cursor
 * present and no guard stop) or record the real terminal decision. Clearing
 * deferred_reason prevents the page from being mistaken for an unresolved
 * admission wait on a later sweep.
 */
export async function settleAutonomousPageAdmissionDeferral(
  runId: string,
  pageNumber: number,
  shouldContinue: boolean,
  stoppingReason: string | null,
  reasonCodes: string[] = [],
  resetStreaks = false,
  marginalNewCreators: number | null = null,
): Promise<boolean> {
  const db = await getDb();
  // A page that becomes productive only after settlement must not leave its
  // provisional low-value streak behind for the next page. Append the
  // productive marker for v1 reconstruction and patch the v2 decision when a
  // real v2 payload exists.
  const codes = resetStreaks
    ? [...reasonCodes.filter(code => code !== 'CONTINUE_PRODUCTIVE'), 'CONTINUE_PRODUCTIVE']
    : reasonCodes;
  const result = await db.query(
    `UPDATE autonomous_query_page_observations
        SET should_continue=$3,
            stopping_reason=$4,
            deferred_reason=NULL,
            marginal_new_creators=COALESCE($7::int, marginal_new_creators),
            decision_reason_codes=CASE
              WHEN $5::jsonb='[]'::jsonb THEN decision_reason_codes
              ELSE COALESCE(decision_reason_codes,'[]'::jsonb)||$5::jsonb
            END,
            continuation_decision_v2=CASE
              WHEN $6::boolean
                AND COALESCE(continuation_decision_v2,'{}'::jsonb) ? 'streaks'
              THEN COALESCE(continuation_decision_v2,'{}'::jsonb)||jsonb_build_object(
                'shouldContinue',true,
                'defer',false,
                'deferReason',NULL,
                'lowValue',false,
                'duplicateHeavy',false,
                'wrongCountry',false,
                'productive',true,
                'primaryReason','CONTINUE_PRODUCTIVE',
                'reasonCodes',jsonb_build_array('CONTINUE_PRODUCTIVE'),
                'streaks',jsonb_build_object(
                  'lowValue',0,
                  'duplicateHeavy',0,
                  'wrongCountry',0
                )
              )
              ELSE continuation_decision_v2
            END
      WHERE query_run_id=$1 AND page_number=$2 AND deferred_reason='ADMISSION'`,
    [runId, pageNumber, shouldContinue, stoppingReason, JSON.stringify(codes), resetStreaks, marginalNewCreators],
  );
  return (result.rowCount || 0) > 0;
}

export interface AutonomousPageSettledGuardMetrics {
  distinctCreators: number;
  tradingConfirmed: number;
  qualityChannels: number;
  classificationPending: number;
  tradingPrecision: number;
}

/**
 * Guard metrics from the CURRENT sighting/channel projection, not the page
 * snapshot recorded before admissions settled. The resume boundary must not
 * stop a run using pre-settlement precision.
 */
export async function getAutonomousPageSettledGuardMetrics(
  runId: string,
  pageNumber: number,
): Promise<AutonomousPageSettledGuardMetrics> {
  const db = await getDb();
  const result = await db.query(
    `WITH page_channels AS (
       SELECT cs.channel_id,
              bool_or(cs.funnel_outcome='CLASSIFICATION_PENDING') AS classification_pending
         FROM channel_sightings cs
        WHERE cs.query_run_id=$1 AND cs.page_number=$2
        GROUP BY cs.channel_id
     )
     SELECT COUNT(*)::int AS distinct_creators,
            COUNT(*) FILTER (WHERE c.trading_status='TRADING_CONFIRMED')::int AS trading_confirmed,
            COUNT(*) FILTER (
              WHERE c.trading_status='TRADING_CONFIRMED'
                AND COALESCE(c.quality_score,0)>=${QUALITY_CREATOR_SCORE_THRESHOLD}
            )::int AS quality_channels,
            COUNT(*) FILTER (WHERE pc.classification_pending)::int AS classification_pending
       FROM page_channels pc
       LEFT JOIN channels c ON c.channel_id=pc.channel_id`,
    [runId, pageNumber],
  );
  const row = result.rows[0] || {};
  const distinctCreators = Math.max(0, Number(row.distinct_creators || 0));
  const tradingConfirmed = Math.max(0, Number(row.trading_confirmed || 0));
  return {
    distinctCreators,
    tradingConfirmed,
    qualityChannels: Math.max(0, Number(row.quality_channels || 0)),
    classificationPending: Math.max(0, Number(row.classification_pending || 0)),
    tradingPrecision: distinctCreators > 0 ? tradingConfirmed / distinctCreators : 0,
  };
}

/**
 * Current run-wide yield for the admission guard. Page snapshots are written
 * before late admission/classification verdicts settle, so they can remain
 * zero even after an earlier page produced confirmed or quality creators. Read
 * the live channel state instead, and expose pending classifications so the
 * guard can refuse permanent query rejection until that evidence settles.
 */
export async function getAutonomousRunSettledYield(
  runId: string,
  clientOverride?: PageStoreRunner,
): Promise<{ qualityChannels: number; tradingConfirmed: number; classificationPending: number }> {
  const db = clientOverride || await getDb();
  const result = await db.query(
    `SELECT
       COUNT(DISTINCT cs.channel_id) FILTER (
         WHERE c.trading_status='TRADING_CONFIRMED'
       )::int AS trading_confirmed,
       COUNT(DISTINCT cs.channel_id) FILTER (
         WHERE c.trading_status='TRADING_CONFIRMED'
           AND COALESCE(c.quality_score,0)>=${QUALITY_CREATOR_SCORE_THRESHOLD}
       )::int AS quality_channels,
       COUNT(DISTINCT cs.channel_id) FILTER (
         WHERE cs.funnel_outcome='CLASSIFICATION_PENDING'
       )::int AS classification_pending
     FROM channel_sightings cs
     LEFT JOIN channels c ON c.channel_id=cs.channel_id
     WHERE cs.query_run_id=$1`,
    [runId],
  );
  const row = result.rows[0] || {};
  return {
    qualityChannels: Math.max(0, Number(row.quality_channels || 0)),
    tradingConfirmed: Math.max(0, Number(row.trading_confirmed || 0)),
    classificationPending: Math.max(0, Number(row.classification_pending || 0)),
  };
}

export async function getAutonomousRunMetrics(runId: string, clientOverride?: PageStoreRunner): Promise<QueryFunnelMetrics> {
  const db = clientOverride || await getDb();
  // Page metrics count distinct creators per page. Summing them overcounts a
  // channel that appears on several pages, while the reward numerator is
  // run-wide distinct. Read the run-wide denominator from the same durable
  // sighting set so the ratio cannot be diluted by cross-page repeats.
  const [r, sightings] = await Promise.all([
    db.query(
      'SELECT page_metrics, cumulative_unique_creators FROM autonomous_query_page_observations WHERE query_run_id=$1 ORDER BY page_number',
      [runId],
    ),
    db.query(`SELECT COUNT(*)::int AS sightings,
      COUNT(DISTINCT channel_id)::int AS distinct_creators,
      COUNT(DISTINCT channel_id) FILTER (WHERE country_outcome='REJECTED')::int AS country_rejected,
      COUNT(DISTINCT channel_id) FILTER (WHERE funnel_outcome='CLASSIFICATION_PENDING')::int AS classification_pending
      FROM channel_sightings WHERE query_run_id=$1`, [runId]),
  ]);
  const metrics = aggregatePageMetrics(r.rows.map(row => {
    const pageMetrics = typeof row.page_metrics === 'string' ? JSON.parse(row.page_metrics) : row.page_metrics;
    // CDL pages persist the run-cumulative unique count in its own column.
    // Attach it so aggregation can prefer run-wide reach over overlapping
    // per-page populations; the sighting query below remains authoritative.
    const cumulative = row.cumulative_unique_creators === null || row.cumulative_unique_creators === undefined
      ? undefined
      : Math.max(0, Number(row.cumulative_unique_creators) || 0);
    return cumulative === undefined ? pageMetrics : { ...pageMetrics, cumulativeUniqueCreators: cumulative };
  }));
  const sightingCount = Number(sightings.rows[0]?.sightings || 0);
  // No run-wide sightings means there is nothing more authoritative than the
  // per-page sum. When sightings exist, always recompute: cross-page repeats
  // change duplicateResults even when the distinct total happens to match.
  if (!sightingCount) return metrics;
  const distinct = Number(sightings.rows[0]?.distinct_creators || 0);
  const rejected = Math.min(distinct, Number(sightings.rows[0]?.country_rejected || 0));
  // Pending sightings have no country verdict yet. The sighting set is
  // authoritative run-wide: creators reconciled since the pages were written
  // are evaluated now, while still-queued creators must stay out of the
  // country-precision denominator.
  const classificationPending = Math.min(distinct, Number(sightings.rows[0]?.classification_pending || 0));
  const countryEvaluated = Math.max(0, distinct - classificationPending);
  const evaluatedRawResults = Number(metrics.evaluatedRawResults ?? Math.max(0, metrics.rawResults - metrics.deferredResults));
  const noveltyRatio = distinct ? metrics.newChannels / distinct : metrics.noveltyRatio;
  const countryPrecision = countryEvaluated ? (countryEvaluated - rejected) / countryEvaluated : 1;
  const evaluatedCreators = metrics.nonTrading + metrics.uncertain + metrics.needsReview + metrics.tradingConfirmed;
  // The aggregate page score was computed before run-wide country corrections.
  // Recompute it from the same components so promotion/demotion never acts on
  // a stale country precision.
  const creatorDiscoveryScore = creatorDiscoveryScoreFromComponents({
    tradingPrecision: metrics.tradingPrecision,
    noveltyRatio,
    qualityYield: evaluatedCreators ? metrics.qualityChannels / evaluatedCreators : 0,
    countryPrecision,
  });
  return {
    ...metrics,
    distinctResults: distinct,
    // The page sum only counts duplicates inside each page. Recompute from the
    // run-wide evaluated total so creators repeated across pages are counted.
    duplicateResults: Math.max(0, evaluatedRawResults - distinct),
    // Keep the rejected count on the same run-wide distinct set as the
    // denominator: the page sum double-counts cross-page repeats, and
    // completeQueryRun recomputes precision from these two fields.
    countryRejected: rejected,
    classificationPending,
    noveltyRatio,
    countryPrecision,
    creatorDiscoveryScore,
  };
}

export interface PageNoveltyMetrics {
  distinctCreators: number;
  globalSeenCreators: number;
  laneSeenCreators: number;
  freshCandidates: number;
  freshConfirmed: number;
  globalSeenShare: number;
  laneSeenShare: number;
  unseenShare: number;
}

export interface AutonomousPageMarginalMetrics {
  pageDistinctCreators: number;
  marginalNewCreators: number;
  marginalConfirmedCreators: number;
  marginalQualityCreators: number;
  /** Fresh (first-seen) confirmed creators; used only for continuation yield. */
  marginalFreshConfirmedCreators: number;
  /** Fresh (first-seen) quality-confirmed creators; used only for continuation yield. */
  marginalFreshQualityCreators: number;
  marginalNonTradingCreators: number;
  crossPageRepeatCreators: number;
  cumulativeUniqueCreators: number;
  cumulativeCountryRejected: number;
  cumulativeConfirmedCreators: number;
  cumulativeQualityCreators: number;
  cumulativeNonTradingCreators: number;
}

/**
 * Deduplicated page-scoped and run-cumulative creator outcomes. A creator is
 * attributed to the page of its FIRST sighting in the run, even when the
 * trading/quality outcome resolves later. Cumulative distinct creators are
 * counted from channel_sightings, never by summing per-page distinct counts.
 */
export async function getAutonomousPageMarginalMetrics(runId: string, pageNumber: number, clientOverride?: PageStoreRunner): Promise<AutonomousPageMarginalMetrics> {
  const db = clientOverride || await getDb();
  const targetPage = Math.max(1, Math.trunc(pageNumber) || 1);
  const result = await db.query(
    `WITH first_sighting AS (
       SELECT s.channel_id, MIN(s.page_number) AS first_page,
              -- Productivity requires a persisted fresh creator. An unseen
              -- country-rejected candidate was never catalogued and must not
              -- excuse a low-value or wrong-country page from stopping.
              -- Read freshness from the FIRST sighting only: a later row can
              -- report was_known=false after a concurrent catalog insert and
              -- must not retroactively credit an earlier page.
              (array_agg(s.persisted AND NOT s.was_known ORDER BY s.page_number, s.id))[1] AS first_was_new,
              -- Outcome at the creator's first sighting: a creator rejected on
              -- page 1 and seen again on page 3 is still one rejection.
              (array_agg(s.funnel_outcome ORDER BY s.page_number, s.id))[1] AS first_outcome
       FROM channel_sightings s
       WHERE s.query_run_id=$1
       GROUP BY s.channel_id
     ),
     page_sightings AS (
       SELECT DISTINCT s.channel_id
       FROM channel_sightings s
       WHERE s.query_run_id=$1 AND s.page_number=$2
     )
     SELECT
       COUNT(*) FILTER (WHERE fs.first_page=$2)::int AS page_distinct,
       COUNT(*) FILTER (WHERE fs.first_page=$2 AND fs.first_was_new)::int AS marginal_new,
       COUNT(*) FILTER (WHERE fs.first_page=$2 AND c.trading_status='TRADING_CONFIRMED')::int AS marginal_confirmed,
       COUNT(*) FILTER (WHERE fs.first_page=$2 AND c.trading_status='TRADING_CONFIRMED' AND COALESCE(c.quality_score,0)>=55)::int AS marginal_quality,
       -- Continuation yield is fresh-only. These columns are separate from the
       -- health counters above, which intentionally include known creators.
       COUNT(*) FILTER (WHERE fs.first_page=$2 AND fs.first_was_new AND c.trading_status='TRADING_CONFIRMED')::int AS marginal_fresh_confirmed,
       COUNT(*) FILTER (WHERE fs.first_page=$2 AND fs.first_was_new AND c.trading_status='TRADING_CONFIRMED' AND COALESCE(c.quality_score,0)>=55)::int AS marginal_fresh_quality,
       COUNT(*) FILTER (WHERE fs.first_page=$2 AND c.trading_status IN ('NON_TRADING','HUMAN_REJECTED'))::int AS marginal_non_trading,
       COUNT(*) FILTER (WHERE fs.first_page < $2 AND ps.channel_id IS NOT NULL)::int AS cross_page_repeat,
       COUNT(*) FILTER (WHERE fs.first_page <= $2)::int AS cumulative_unique,
       COUNT(*) FILTER (WHERE fs.first_page <= $2 AND fs.first_outcome='COUNTRY_REJECTED')::int AS cumulative_country_rejected,
       COUNT(*) FILTER (WHERE fs.first_page <= $2 AND c.trading_status='TRADING_CONFIRMED')::int AS cumulative_confirmed,
       COUNT(*) FILTER (WHERE fs.first_page <= $2 AND c.trading_status='TRADING_CONFIRMED' AND COALESCE(c.quality_score,0)>=55)::int AS cumulative_quality,
       COUNT(*) FILTER (WHERE fs.first_page <= $2 AND c.trading_status IN ('NON_TRADING','HUMAN_REJECTED'))::int AS cumulative_non_trading
     FROM first_sighting fs
     LEFT JOIN channels c ON c.channel_id=fs.channel_id
     LEFT JOIN page_sightings ps ON ps.channel_id=fs.channel_id`,
    [runId, targetPage],
  );
  const row = result.rows[0] || {};
  return {
    pageDistinctCreators: Number(row.page_distinct || 0),
    marginalNewCreators: Number(row.marginal_new || 0),
    marginalConfirmedCreators: Number(row.marginal_confirmed || 0),
    marginalQualityCreators: Number(row.marginal_quality || 0),
    marginalFreshConfirmedCreators: Number(row.marginal_fresh_confirmed || 0),
    marginalFreshQualityCreators: Number(row.marginal_fresh_quality || 0),
    marginalNonTradingCreators: Number(row.marginal_non_trading || 0),
    crossPageRepeatCreators: Number(row.cross_page_repeat || 0),
    cumulativeUniqueCreators: Number(row.cumulative_unique || 0),
    cumulativeCountryRejected: Number(row.cumulative_country_rejected || 0),
    cumulativeConfirmedCreators: Number(row.cumulative_confirmed || 0),
    cumulativeQualityCreators: Number(row.cumulative_quality || 0),
    cumulativeNonTradingCreators: Number(row.cumulative_non_trading || 0),
  };
}

/**
 * Count literal candidate terms first observed on this page (novel to the
 * country's canonical vocabulary). A new canonical term is only counted when
 * an observation from a creator sighted on this page created/refreshed it
 * after the page began; existing canonical terms are never "novel".
 */
export async function countNovelCandidateTermsForPage(
  runId: string,
  pageNumber: number,
  since: Date,
): Promise<number> {
  const db = await getDb();
  const result = await db.query(
    `SELECT COUNT(DISTINCT t.id)::int AS novel_terms
     FROM terminology_observations o
     JOIN canonical_trading_terms t ON t.id=o.canonical_term_id
     WHERE o.query_run_id=$1
       AND o.query_page_number=$2
       AND o.observed_at >= $3
       AND COALESCE(t.first_observed_at, t.created_at) >= $3`,
    [runId, Math.max(1, Math.trunc(pageNumber) || 1), since.toISOString()],
  );
  return Number(result.rows[0]?.novel_terms || 0);
}

export interface AutonomousContinuationState {
  consecutiveLowYieldPages: number;
  cumulativeDistinctCreators: number;
  delayedConfirmedCreators: number;
  delayedNonTradingCreators: number;
  delayedQualityCreators: number;
  // v2: page-scoped outcomes and reconstructed consecutive streaks.
  pageConfirmedCreators: number;
  pageQualityCreators: number;
  pageNonTradingCreators: number;
  cumulativeConfirmedCreators: number;
  cumulativeQualityCreators: number;
  cumulativeNonTradingCreators: number;
  v2Streaks: ContinuationStreaks;
  lastDecisionV2: ContinuationDecisionV2 | null;
}

/**
 * Measures actual channel-ID novelty for one page against the global discovery
 * universe and the same query/lane/order arm. This is the primary duplicate
 * signal: lexical query similarity is deliberately not used here.
 */
export async function getPageNoveltyMetrics(
  runId: string,
  pageNumber: number,
  queryId: number,
  retrievalLane: string,
  searchOrdering: string,
  clientOverride?: PageStoreRunner,
): Promise<PageNoveltyMetrics> {
  const db = clientOverride || await getDb();
  const result = await db.query(
    `WITH run AS (
       SELECT COALESCE(started_at,scheduled_at,now()) AS cutoff
         FROM query_runs WHERE id=$1::uuid
     ), page_channels AS (
       SELECT cs.channel_id,
              bool_or(cs.was_known) AS was_known,
              bool_or(cs.persisted) AS persisted,
              bool_or(cs.funnel_outcome='TRADING_CONFIRMED') AS confirmed
         FROM channel_sightings cs
        WHERE cs.query_run_id=$1::uuid AND cs.page_number=$2
        GROUP BY cs.channel_id
     ), seen AS (
       SELECT pc.channel_id,pc.was_known,pc.persisted,pc.confirmed,
              EXISTS (
                SELECT 1 FROM channels c
                 WHERE c.channel_id=pc.channel_id
                   AND COALESCE(c.created_at,run.cutoff) < run.cutoff
              ) OR EXISTS (
                SELECT 1 FROM channel_sightings prior
                 WHERE prior.channel_id=pc.channel_id
                   AND prior.query_run_id<>$1::uuid
                   AND prior.observed_at < run.cutoff
              ) OR EXISTS (
                SELECT 1 FROM channel_sightings same
                 WHERE same.channel_id=pc.channel_id
                   AND same.query_run_id=$1::uuid
                   AND same.page_number<$2
              ) AS global_seen,
              EXISTS (
                SELECT 1 FROM channel_sightings prior
                  JOIN query_runs pr ON pr.id=prior.query_run_id
                 WHERE prior.channel_id=pc.channel_id
                   AND prior.query_run_id<>$1::uuid
                   AND pr.query_id=$3
                   AND pr.retrieval_lane=$4
                   AND pr.search_ordering=$5
                   AND prior.observed_at < run.cutoff
              ) AS lane_seen
         FROM page_channels pc CROSS JOIN run
     )
     SELECT
       COUNT(*)::int AS distinct_creators,
       COUNT(*) FILTER (WHERE global_seen)::int AS global_seen_creators,
       COUNT(*) FILTER (WHERE lane_seen)::int AS lane_seen_creators,
       COUNT(*) FILTER (WHERE NOT global_seen)::int AS fresh_candidates,
       COUNT(*) FILTER (WHERE NOT global_seen AND confirmed AND persisted)::int AS fresh_confirmed
     FROM seen`,
    [runId, pageNumber, queryId, retrievalLane, searchOrdering],
  );
  const row = result.rows[0] || {};
  const distinct = Math.max(0, Number(row.distinct_creators || 0));
  const globalSeen = Math.max(0, Number(row.global_seen_creators || 0));
  const laneSeen = Math.max(0, Number(row.lane_seen_creators || 0));
  const freshCandidates = Math.max(0, Number(row.fresh_candidates || 0));
  return {
    distinctCreators: distinct,
    globalSeenCreators: globalSeen,
    laneSeenCreators: laneSeen,
    freshCandidates,
    freshConfirmed: Math.max(0, Number(row.fresh_confirmed || 0)),
    globalSeenShare: distinct > 0 ? globalSeen / distinct : 0,
    laneSeenShare: distinct > 0 ? laneSeen / distinct : 0,
    unseenShare: distinct > 0 ? freshCandidates / distinct : 0,
  };
}

/**
 * Result-denominated evidence priors for continuation decisions, summed
 * over the linked-segment lineage (same continued_from_run_id recursion as
 * getAutonomousContinuationState) so minimum-depth and zero-new windows do
 * not reset at segment handoffs. Only settled pages denominate either sum
 * or the last-new reset point: ADMISSION-deferred pages are unsettled (yield
 * not yet established), while QUOTA/TIME-deferred pages carry settled
 * explored evidence and are included. Ancestor segments contribute all
 * settled pages; the current segment contributes settled pages before
 * pageNumber.
 */
export async function getAutonomousResultEvidencePriors(
  runId: string,
  pageNumber: number,
  clientOverride?: PageStoreRunner,
): Promise<{ priorResults: number; priorSinceLastNew: number }> {
  const db = clientOverride || await getDb();
  const res = await db.query(
    `WITH RECURSIVE lineage AS (
       SELECT qr.id, 0 AS depth
         FROM query_runs qr
        WHERE qr.id=$1::uuid
       UNION ALL
       SELECT parent.id, child.depth + 1
         FROM lineage child
         JOIN query_runs child_run ON child_run.id=child.id
         JOIN query_runs parent
           ON parent.id=NULLIF(child_run.continued_from_run_id,'')::uuid
     ), settled_pages AS (
       SELECT o.raw_result_count, o.marginal_new_creators,
              ROW_NUMBER() OVER (ORDER BY l.depth DESC, o.page_number ASC) AS seq
         FROM autonomous_query_page_observations o
         JOIN lineage l ON l.id=o.query_run_id
        WHERE o.deferred_reason IS DISTINCT FROM 'ADMISSION'
          AND ((l.depth=0 AND o.page_number < $2) OR l.depth > 0)
     )
     SELECT COALESCE(SUM(raw_result_count),0)::int AS prior_results,
            COALESCE(SUM(raw_result_count) FILTER (
              WHERE seq > COALESCE((SELECT MAX(seq) FROM settled_pages WHERE marginal_new_creators>0),0)
            ),0)::int AS prior_since_last_new
       FROM settled_pages`,
    [runId, Math.max(1, Math.trunc(pageNumber) || 1)],
  );
  const row = (res.rows?.[0] || {}) as any;
  return {
    priorResults: Number(row.prior_results || 0),
    priorSinceLastNew: Number(row.prior_since_last_new || 0),
  };
}

export async function getAutonomousContinuationState(runId: string, pageNumber?: number, clientOverride?: PageStoreRunner): Promise<AutonomousContinuationState> {
  const db = clientOverride || await getDb();
  const targetPage = Math.max(1, pageNumber || 1);
  // Streaks describe pages *before* the page being evaluated. Including the
  // current page would double-count a persisted decision when a page job is
  // retried and could stop the run before page+1 is queued.
  const [pagesRes, marginal] = await Promise.all([
    db.query(
      `WITH RECURSIVE lineage AS (
         SELECT qr.id, 0 AS depth
           FROM query_runs qr
          WHERE qr.id=$1::uuid
         UNION ALL
         SELECT parent.id, child.depth + 1
           FROM lineage child
           JOIN query_runs child_run ON child_run.id=child.id
           JOIN query_runs parent
             ON parent.id=NULLIF(child_run.continued_from_run_id,'')::uuid
       )
       SELECT o.distinct_creator_count,o.marginal_utility,o.decision_reason_codes,
              o.continuation_decision_v2
         FROM autonomous_query_page_observations o
         JOIN lineage l ON l.id=o.query_run_id
        WHERE (l.depth=0 AND o.page_number < $2)
           OR l.depth > 0
        ORDER BY l.depth ASC, o.page_number DESC
        -- The legacy v1 streak needs real ancestor pages, but the stop
        -- threshold is small. Bound the read to the most recent 200 pages so a
        -- long linked chain cannot make every page decision scan unbounded
        -- history while still covering four full 50-page segments.
        LIMIT 200`,
      [runId, targetPage],
    ),
    getAutonomousPageMarginalMetrics(runId, targetPage, db),
  ]);
  const rows = pagesRes.rows.map(row => {
    const codes = typeof row.decision_reason_codes === 'string'
      ? JSON.parse(row.decision_reason_codes)
      : row.decision_reason_codes;
    return {
      marginalUtility: Number(row.marginal_utility),
      reasonCodes: Array.isArray(codes) ? codes : [],
      continuationDecisionV2: typeof row.continuation_decision_v2 === 'string'
        ? JSON.parse(row.continuation_decision_v2)
        : row.continuation_decision_v2,
    };
  });
  const consecutive = countTrailingLowYieldPages(rows);
  const v2Streaks = countTrailingContinuationStreaks(rows);
  return {
    consecutiveLowYieldPages: consecutive,
    cumulativeDistinctCreators: marginal.cumulativeUniqueCreators,
    delayedConfirmedCreators: marginal.cumulativeConfirmedCreators,
    delayedNonTradingCreators: marginal.cumulativeNonTradingCreators,
    delayedQualityCreators: marginal.cumulativeQualityCreators,
    pageConfirmedCreators: marginal.marginalConfirmedCreators,
    pageQualityCreators: marginal.marginalQualityCreators,
    pageNonTradingCreators: marginal.marginalNonTradingCreators,
    cumulativeConfirmedCreators: marginal.cumulativeConfirmedCreators,
    cumulativeQualityCreators: marginal.cumulativeQualityCreators,
    cumulativeNonTradingCreators: marginal.cumulativeNonTradingCreators,
    v2Streaks,
    lastDecisionV2: rows.length ? parseContinuationDecisionV2(rows[0].continuationDecisionV2) : null,
  };
}

export interface PendingAutonomousRun {
  runId: string;
  queryId: number;
  query: string;
  country: string;
  source: string;
  pagesCompleted: number;
  nextPageToken: string | null;
  resumeMode: 'TOKEN' | 'REWALK' | 'OFFSET' | 'NONE';
  continuationStatus: string;
  /**
   * The linked child owns the next cursor. A parent with this set must never
   * be resumed as if it still owned its cursor; the reconciler only repairs
   * the child handoff and finalizes the parent.
   */
  continuedToRunId: string | null;
  deferredUntil: string | null;
  lastPageAt: string | null;
  /**
   * Age anchor used by the SQL shortlist: last_page_at, else started_at, else
   * scheduled_at. The reconciler must sort on the same value or its retained
   * candidates can disagree with the SQL ranking.
   */
  resumeAt: string | null;
  explorationPagesRemaining: number;
  retrievalLane: string | null;
  searchOrdering: string | null;
  retrievalConfigKey: string | null;
  retrievalTreatmentOrigin: string | null;
  requestedPageDepth: number | null;
  /** Run metadata carries the original trial/experiment linkage. */
  runMetadata: Record<string, unknown> | null;
  providerAllocationSnapshot: unknown;
  marginalUtility: number;
}

/**
 * Fallback candidates retained per country. A blocked top run (for example a
 * treatment page whose incremental reservation was denied) must not prevent
 * another eligible run in the same country from resuming, so the reconciler
 * receives a small ranked list per country and tries the next candidate when
 * one cannot be scheduled. At most one run per country is enqueued per sweep.
 */
export const AUTONOMOUS_CONTINUATION_CANDIDATES_PER_COUNTRY = 5;

/**
 * Runs eligible for the orphan reconciler: up to
 * `AUTONOMOUS_CONTINUATION_CANDIDATES_PER_COUNTRY` best candidates per
 * country, ordered by country and within a country by marginal utility
 * descending, then oldest pending age, then run ID. There is no global row
 * limit here: a limit applied before the fairness rotation would exclude
 * alphabetically later countries permanently when the pending-country count
 * exceeds the limit. The caller rotates over the full country set, bounds the
 * countries per sweep, and allows at most one successful enqueue per country.
 */
export async function listPendingAutonomousRuns(
  perCountryLimit = AUTONOMOUS_CONTINUATION_CANDIDATES_PER_COUNTRY,
  dbOverride?: { query: (sql: string, params?: unknown[]) => Promise<{ rows: any[] }> },
): Promise<PendingAutonomousRun[]> {
  const db = dbOverride || await getDb();
  const perCountry = Math.max(1, Math.min(20, Math.trunc(perCountryLimit) || AUTONOMOUS_CONTINUATION_CANDIDATES_PER_COUNTRY));
  const result = await db.query(
    // Rank within each country, then retain a small fallback list per country.
    // The caller's fairness cursor rotates across every country.
    `WITH candidates AS (
       SELECT qr.id, qr.query_id, ql.query, qr.country, qr.source, qr.pages_completed,
              qr.next_page_token, qr.resume_mode, qr.continuation_status, qr.deferred_until,
              qr.continued_to_run_id,
              qr.last_page_at, qr.exploration_pages_remaining, qr.retrieval_lane,
              qr.search_ordering, qr.retrieval_config_key, qr.retrieval_treatment_origin,
              qr.requested_page_depth, qr.metadata, qr.provider_allocation_snapshot,
              COALESCE(qr.last_page_at, qr.started_at, qr.scheduled_at) AS resume_at,
              -- Recompute creator-only utility for resume ranking. Persisted
              -- marginal_utility_v2 from before the community-removal change
              -- must not determine the ordering of pending runs.
              COALESCE((
                SELECT GREATEST(0, LEAST(1,
                  0.30 * COALESCE(COALESCE(p.marginal_fresh_quality_creators,p.marginal_quality_creators)::float / NULLIF(p.distinct_creator_count,0),0)
                  + 0.25 * COALESCE(COALESCE(p.marginal_fresh_confirmed_creators,p.marginal_confirmed_creators)::float / NULLIF(p.distinct_creator_count,0),0)
                  + 0.20 * COALESCE(p.marginal_new_creators::float / NULLIF(p.distinct_creator_count,0),0)
                  + 0.15 * COALESCE(p.country_precision,0)
                  - 0.20 * COALESCE(p.duplicate_ratio,0)
                  - 0.20 * COALESCE(p.marginal_non_trading_creators::float / NULLIF(p.distinct_creator_count,0),0)
                ))
                FROM autonomous_query_page_observations p
                WHERE p.query_run_id=qr.id
                ORDER BY p.page_number DESC LIMIT 1
              ),0) AS marginal_utility
       FROM query_runs qr
       JOIN query_library ql ON ql.id=qr.query_id
       -- Parents with continued_to_run_id are intentionally included: the
       -- reconciler never resumes their cursor, but it uses this shortlist to
       -- repair the child handoff and finalize the parent when the link
       -- committed before parent completion did.
       WHERE qr.continuation_status IN ('RUNNING','DEFERRED_QUOTA','DEFERRED_TIME')
         AND qr.status NOT IN ('COMPLETED','FAILED')
         AND (qr.deferred_until IS NULL OR qr.deferred_until <= now())
         -- A live page job already owns this run. Only PENDING/PROCESSING
         -- block recovery: a COMPLETED/FAILED job whose page observation is
         -- missing is a deferred page and must be reopenable.
         AND NOT EXISTS (
           SELECT 1 FROM jobs j
           WHERE j.status IN ('PENDING','PROCESSING')
             AND (
               j.idempotency_key = 'search-run:'||qr.id
               OR j.idempotency_key = 'search-run:'||qr.id||':page:1'
               OR j.idempotency_key = 'search-run:'||qr.id||':page:'||GREATEST(qr.pages_completed+1,1)
             )
         )
     ), ranked AS (
       SELECT candidates.*,
              ROW_NUMBER() OVER (
                PARTITION BY LOWER(candidates.country)
                ORDER BY candidates.marginal_utility DESC, candidates.resume_at ASC, candidates.id ASC
              ) AS country_rank
       FROM candidates
     )
     SELECT * FROM ranked
     WHERE country_rank <= $1
     ORDER BY LOWER(country) ASC,
              country_rank ASC,
              marginal_utility DESC,
              resume_at ASC,
              id ASC`,
    [perCountry],
  );
  return result.rows.map((row: Record<string, unknown>) => ({
    runId: String(row.id),
    queryId: Number(row.query_id),
    query: String(row.query || ''),
    country: String(row.country),
    source: String(row.source),
    pagesCompleted: Number(row.pages_completed || 0),
    nextPageToken: row.next_page_token ? String(row.next_page_token) : null,
    resumeMode: String(row.resume_mode || 'NONE') as PendingAutonomousRun['resumeMode'],
    continuationStatus: String(row.continuation_status || 'RUNNING'),
    continuedToRunId: row.continued_to_run_id ? String(row.continued_to_run_id) : null,
    deferredUntil: row.deferred_until ? new Date(row.deferred_until as string).toISOString() : null,
    lastPageAt: row.last_page_at ? new Date(row.last_page_at as string).toISOString() : null,
    resumeAt: row.resume_at ? new Date(row.resume_at as string).toISOString() : null,
    explorationPagesRemaining: Number(row.exploration_pages_remaining || 0),
    retrievalLane: row.retrieval_lane ? String(row.retrieval_lane) : null,
    searchOrdering: row.search_ordering ? String(row.search_ordering) : null,
    retrievalConfigKey: row.retrieval_config_key ? String(row.retrieval_config_key) : null,
    retrievalTreatmentOrigin: row.retrieval_treatment_origin ? String(row.retrieval_treatment_origin) : null,
    requestedPageDepth: row.requested_page_depth == null ? null : Number(row.requested_page_depth),
    runMetadata: row.metadata && typeof row.metadata === 'object'
      ? row.metadata as Record<string, unknown>
      : null,
    providerAllocationSnapshot: row.provider_allocation_snapshot,
    marginalUtility: Number(row.marginal_utility || 0),
  }));
}

export function aggregatePageMetrics(pages: QueryFunnelMetrics[]): QueryFunnelMetrics {
  const sum = (key: keyof QueryFunnelMetrics) => pages.reduce((n, p) => n + Number(p[key] || 0), 0);
  const weightedDistinct = sum('distinctResults');
  // The last measured cumulative value is the run's unique reach; per-page
  // distinct counts overlap across pages and cannot be summed. Weighted
  // averages still use per-page distinct counts as their weights.
  let cumulativeDistinct: number | undefined;
  let cumulativeCountryRejected: number | undefined;
  for (const page of pages) {
    if (page.cumulativeUniqueCreators !== undefined) {
      const value = Math.max(0, Number(page.cumulativeUniqueCreators) || 0);
      // Migration 161 defaults historical rows to 0. Zero is never a valid
      // cumulative reach once a run has seen creators, and a zero-result page
      // must not erase an earlier cumulative. Treat it as an unbackfilled
      // legacy default; the per-page fallback below stays authoritative when
      // every row is zero.
      if (value > 0) cumulativeDistinct = value;
    }
    if (page.cumulativeCountryRejected !== undefined) {
      cumulativeCountryRejected = Math.max(0, Number(page.cumulativeCountryRejected) || 0);
    }
  }
  const distinct = cumulativeDistinct ?? weightedDistinct;
  // A creator repeated on several pages is one distinct result and must also
  // be one country rejection. The cumulative counter supplies the unique
  // count for CDL pages; legacy pages without it keep the summed fallback but
  // are clamped so precision cannot go negative.
  const countryRejected = Math.min(distinct, cumulativeCountryRejected ?? sum('countryRejected'));
  const evaluated = sum('nonTrading') + sum('uncertain') + sum('needsReview') + sum('tradingConfirmed');
  // Carry the queued-classification count through multi-page aggregation. It
  // must be recomputed run-wide (not merely summed) because a creator can be
  // pending on more than one page; callers with sighting data override this
  // with the authoritative distinct count. Absence is preserved for legacy
  // page sets so downstream attribution can distinguish unknown from zero.
  const hasClassificationPending = pages.some(page => page.classificationPending !== undefined);
  const classificationPending = hasClassificationPending
    ? Math.min(distinct, sum('classificationPending'))
    : undefined;
  const countryEvaluated = Math.max(0, distinct - Number(classificationPending || 0));
  // Preserve the field's absence for all-legacy page sets. Materializing a
  // missing optional field as 0 makes run-wide duplicate accounting treat a
  // page with raw results as having none evaluated. Mixed-version runs still
  // contribute each page's raw-minus-deferred fallback.
  const hasEvaluatedRawResults = pages.some(page => page.evaluatedRawResults !== undefined);
  const evaluatedRawResults = hasEvaluatedRawResults
    ? pages.reduce((n, page) => n + Number(
      page.evaluatedRawResults ?? Math.max(0, Number(page.rawResults || 0) - Number(page.deferredResults || 0)),
    ), 0)
    : undefined;
  // Same unknown-vs-zero distinction for the fresh∩confirmed intersection:
  // legacy pages never measured it, and consumers already fall back with
  // `?? 0` at the persistence boundary.
  const hasFreshTradingConfirmed = pages.some(page => page.freshTradingConfirmed !== undefined);
  const weighted = (key: keyof QueryFunnelMetrics) => weightedDistinct ? pages.reduce((n, p) => n + p.distinctResults * Number(p[key] || 0), 0) / weightedDistinct : 0;
  // Scope weighting survives aggregation: pages carrying scope data sum
  // their in-scope counts while legacy pages without the field contribute
  // their full fresh count (neutral handling). The aggregate stays absent
  // only when NO page observed scope, preserving the legacy fallback.
  const scopedPages = pages.filter(p => p.inScopeNewChannels !== undefined);
  const inScopeAggregate = scopedPages.length
    ? pages.reduce((n, p) => n + Number(p.inScopeNewChannels ?? p.newChannels), 0)
    : undefined;
  return {
    rawResults: sum('rawResults'), deferredResults: sum('deferredResults'),
    evaluatedRawResults, distinctResults: distinct,
    duplicateResults: sum('duplicateResults'), knownChannels: sum('knownChannels'),
    newChannels: sum('newChannels'), inScopeNewChannels: inScopeAggregate,
    countryRejected, nonTrading: sum('nonTrading'),
    uncertain: sum('uncertain'), needsReview: sum('needsReview'),
    tradingConfirmed: sum('tradingConfirmed'),
    classificationPending,
    freshTradingConfirmed: hasFreshTradingConfirmed ? sum('freshTradingConfirmed') : undefined,
    qualityChannels: sum('qualityChannels'),
    communitiesDiscovered: sum('communitiesDiscovered'),
    averageQualityScore: weighted('averageQualityScore'),
    noveltyRatio: distinct ? sum('newChannels') / distinct : 0,
    countryPrecision: countryEvaluated ? (countryEvaluated - countryRejected) / countryEvaluated : 1,
    tradingPrecision: evaluated ? sum('tradingConfirmed') / evaluated : 0,
    performanceScore: Math.round(weighted('performanceScore')),
    creatorDiscoveryScore: creatorDiscoveryScoreFromComponents({
      tradingPrecision: evaluated ? sum('tradingConfirmed') / evaluated : 0,
      noveltyRatio: distinct ? sum('newChannels') / distinct : 0,
      qualityYield: evaluated ? sum('qualityChannels') / evaluated : 0,
      countryPrecision: countryEvaluated ? (countryEvaluated - countryRejected) / countryEvaluated : 1,
    }),
  };
}

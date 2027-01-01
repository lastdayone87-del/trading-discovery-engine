import type { ChannelRecord, DiscoverySource } from '../src/types';
import type { DiscoveredChannelRaw } from './youtube';
import type { FunnelOutcome } from './queryPerformance';

/**
 * Phase 3: search/classification decoupling.
 *
 * Search workers keep discovery cheap: they persist a nomination, apply the
 * existing preservation policy, and enqueue only candidates that genuinely
 * need country/trading classification. The durable
 * CLASSIFY_DISCOVERED_CHANNEL job runs the same unified ingestion pipeline in
 * the enrichment pool, so retrieval is no longer head-of-line blocked by
 * semantic provider waits.
 *
 * The durable admission path is the default. It never changes discovery
 * semantics: the pipeline, terminal projections, preservation rules, and
 * idempotency guards are shared with the inline path. Setting the flag to an
 * explicit false is the rollback switch and restores the legacy inline loop.
 */

export const CLASSIFICATION_JOB_TYPE = 'CLASSIFY_DISCOVERED_CHANNEL' as const;

/** Rollback switch. Explicit false restores the legacy inline channel loop. */
export const CLASSIFICATION_DECOUPLING_FLAG = 'SEARCH_CLASSIFICATION_DECOUPLING_ENABLED';

/** Global cap on PENDING/PROCESSING classification jobs. */
export const CLASSIFICATION_MAX_PENDING_DEFAULT = 1500;

/** Per query-run/query scope cap on PENDING/PROCESSING classification jobs. */
export const CLASSIFICATION_MAX_PER_QUERY_DEFAULT = 50;

/**
 * New discoveries outrank ENRICH backfill (10–20) and ordinary search (20).
 * Admission verification is protected at 30, and high-priority manual/operator
 * work at 25 remains above classification.
 */
export const CLASSIFICATION_JOB_PRIORITY_DEFAULT = 21;

/**
 * Verified non-AI-ready Stage 2 handoffs (DETERMINISTIC, CLASSIFIER_V13,
 * CLASSIFIER_V12, Stage-1 QWEN, HUMAN, checksum-verified unified sources
 * GLM / GEMINI_DECISION_2 / GLYPH_CLUSTER, checksum-verified SEMANTIC, and
 * verified glmCascadeDirect) outrank raw un-admitted NONE rows (21) while
 * staying below manual/operator work (25) and Stage 1 admission verification (30).
 */
export const CLASSIFICATION_NON_AI_HANDOFF_PRIORITY_DEFAULT = 23;

export const NON_AI_ADMISSION_SOURCES = [
  'DETERMINISTIC',
  'CLASSIFIER_V13',
  'CLASSIFIER_V12',
  'QWEN',
  'HUMAN',
] as const;

export const UNIFIED_VERIFIED_ADMISSION_SOURCES = [
  'GLM',
  'GEMINI_DECISION_2',
  'GLYPH_CLUSTER',
] as const;

function nonEmptyTrimmed(value: unknown): boolean {
  return typeof value === 'string' && value.trim().length > 0;
}

/**
 * Pure mirror of `nonAiClassificationEligibilitySql`: true only when a
 * CLASSIFY_DISCOVERED_CHANNEL payload carries a verified Stage 1 handoff path
 * that can resolve without calling a cloud semantic provider.
 *
 * - Admission shortcuts (`DETERMINISTIC`, `CLASSIFIER_V13`, `CLASSIFIER_V12`,
 *   `QWEN`, `HUMAN`) require `admissionModeActive === true`,
 *   `admissionConfirmedTrading === true`, and a non-empty `admissionDecisionId`
 *   (matching `admissionShortcutEligible` in `ingestionPipeline.ts`).
 * - Verified unified Stage-1 handoffs (`GLM`, `GEMINI_DECISION_2`,
 *   `GLYPH_CLUSTER`) additionally require `admissionClassified === true`,
 *   a non-empty `admissionEvidenceHash`, AND `admissionEvidenceHashVerified === true`
 *   (computed against the exact canonical snapshot serialized in the job payload
 *   at enqueue/re-enqueue time, so drifted rows never bypass cooldown).
 * - Verified `SEMANTIC` handoffs use a separate branch with the same strict
 *   requirements (`admissionClassified === true`, non-empty
 *   `admissionEvidenceHash`, AND `admissionEvidenceHashVerified === true`).
 *   Legacy hashless `SEMANTIC` rows and defaulted `SEMANTIC` labels without
 *   explicit semantic provenance never set `admissionEvidenceHashVerified` and
 *   stay blocked during cooldown, preserving their existing fallback behavior.
 * - `glmCascadeDirect === true` requires `glmOperational !== false`,
 *   `glmDirectVerified === true`, and a non-empty `glmDirectChecksum` (computed
 *   at enqueue/retry time against the serialized candidate snapshot, so
 *   drifted rows or disabled GLM never bypass cooldown).
 *
 * Untyped/plain `NONE` payloads (including `qwenLane/worker.ts` untagged
 * handoffs that can also be cloud fallbacks) return `false`.
 */
export const ALREADY_CONFIRMED_CHANNEL_SQL_GUARD = `EXISTS (
  SELECT 1 FROM channels c
  WHERE c.channel_id = NULLIF(COALESCE(
    NULLIF(btrim(payload->'candidate'->>'channelId'), ''),
    NULLIF(btrim(payload->'raw'->>'channelId'), ''),
    NULLIF(btrim(payload->>'channelId'), ''),
    ''
  ), '')
    AND c.trading_status = 'TRADING_CONFIRMED'
)`;

export function isNonAiClassificationJob(
  payload: unknown,
  options: { admissionModeActive: boolean; glmOperational?: boolean; alreadyConfirmedTrading?: boolean },
): boolean {
  if (options.alreadyConfirmedTrading === true) return true;
  if (!payload || typeof payload !== 'object') return false;
  const record = payload as Record<string, unknown>;
  if (
    options.glmOperational !== false
    && record.glmCascadeDirect === true
    && record.glmDirectVerified === true
    && nonEmptyTrimmed(record.glmDirectChecksum)
  ) {
    return true;
  }
  if (!options.admissionModeActive) return false;
  const candidate = record.candidate;
  if (!candidate || typeof candidate !== 'object') return false;
  const c = candidate as Record<string, unknown>;
  if (c.admissionConfirmedTrading !== true) return false;
  if (!nonEmptyTrimmed(c.admissionDecisionId)) return false;
  const source = String(c.admissionDecisionSource || '');
  if ((NON_AI_ADMISSION_SOURCES as readonly string[]).includes(source)) return true;
  if ((UNIFIED_VERIFIED_ADMISSION_SOURCES as readonly string[]).includes(source)) {
    return c.admissionClassified === true
      && c.admissionEvidenceHashVerified === true
      && nonEmptyTrimmed(c.admissionEvidenceHash);
  }
  if (source === 'SEMANTIC') {
    return c.admissionClassified === true
      && c.admissionEvidenceHashVerified === true
      && nonEmptyTrimmed(c.admissionEvidenceHash);
  }
  return false;
}

/** Priority for enqueuing/re-enqueuing a CLASSIFY_DISCOVERED_CHANNEL job. */
export function classificationHandoffPriority(
  payload: unknown,
  env: NodeJS.ProcessEnv = process.env,
): number {
  return isNonAiClassificationJob(payload, { admissionModeActive: true, glmOperational: true })
    ? CLASSIFICATION_NON_AI_HANDOFF_PRIORITY_DEFAULT
    : resolveClassificationDecouplingConfig(env).priority;
}

/**
 * SQL boolean predicate matching `isNonAiClassificationJob` (plus already
 * `TRADING_CONFIRMED` rows in `channels`, regardless of admitting provider)
 * for per-job cooldown claim filtering inside `claimNextJob`.
 */
export function nonAiClassificationEligibilitySql(
  admissionModeParam: string,
  glmOperationalParam: string,
): string {
  const sourceList = NON_AI_ADMISSION_SOURCES.map((source) => `'${source}'`).join(',');
  const unifiedSourceList = UNIFIED_VERIFIED_ADMISSION_SOURCES.map((source) => `'${source}'`).join(',');
  return `(
    ${ALREADY_CONFIRMED_CHANNEL_SQL_GUARD}
    OR (
      ${admissionModeParam}::boolean
      AND COALESCE(payload->'candidate'->>'admissionConfirmedTrading','') = 'true'
      AND NULLIF(btrim(COALESCE(payload->'candidate'->>'admissionDecisionId','')),'') IS NOT NULL
      AND (
        COALESCE(payload->'candidate'->>'admissionDecisionSource','') IN (${sourceList})
        OR (
          COALESCE(payload->'candidate'->>'admissionDecisionSource','') IN (${unifiedSourceList})
          AND COALESCE(payload->'candidate'->>'admissionClassified','') = 'true'
          AND COALESCE(payload->'candidate'->>'admissionEvidenceHashVerified','') = 'true'
          AND NULLIF(btrim(COALESCE(payload->'candidate'->>'admissionEvidenceHash','')),'') IS NOT NULL
        )
        OR (
          COALESCE(payload->'candidate'->>'admissionDecisionSource','') = 'SEMANTIC'
          AND COALESCE(payload->'candidate'->>'admissionClassified','') = 'true'
          AND COALESCE(payload->'candidate'->>'admissionEvidenceHashVerified','') = 'true'
          AND NULLIF(btrim(COALESCE(payload->'candidate'->>'admissionEvidenceHash','')),'') IS NOT NULL
        )
      )
    )
    OR (
      ${glmOperationalParam}::boolean
      AND COALESCE(payload->>'glmCascadeDirect','') = 'true'
      AND COALESCE(payload->>'glmDirectVerified','') = 'true'
      AND NULLIF(btrim(COALESCE(payload->>'glmDirectChecksum','')),'') IS NOT NULL
    )
  )`;
}

/** Classification + first ENRICH attempt per classification job. */
export const CLASSIFICATION_JOB_MAX_ATTEMPTS_DEFAULT = 4;

/**
 * Decision workers check the rendered browser gate briefly. If the dedicated
 * community consumer owns the single browser slot, classification defers instead
 * of occupying a worker for the global 90s wait. The community lane retains the
 * full wait and performs the deferred rendered work.
 */
export const CLASSIFICATION_RENDERED_FALLBACK_MAX_WAIT_MS_DEFAULT = 5_000;

export function classificationRenderedFallbackMaxWaitMs(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.CLASSIFICATION_RENDERED_FALLBACK_MAX_WAIT_MS;
  if (raw === undefined || raw === null || String(raw).trim() === '') return CLASSIFICATION_RENDERED_FALLBACK_MAX_WAIT_MS_DEFAULT;
  const value = Number(raw);
  if (!Number.isFinite(value) || value < 1_000 || value > 30_000) return CLASSIFICATION_RENDERED_FALLBACK_MAX_WAIT_MS_DEFAULT;
  return Math.floor(value);
}

/** Production search width; kept as a pure default for diagnostics. */
export const SEARCH_WORKER_CONCURRENCY_DEFAULT = 4;
/** Measured production enrichment width; Phase 3 preserves three workers. */
export const ENRICHMENT_WORKER_CONCURRENCY_DEFAULT = 3;

export interface ClassificationDecouplingConfig {
  enabled: boolean;
  maxPending: number;
  maxPerQuery: number;
  priority: number;
  maxAttempts: number;
}

function positiveInt(value: unknown, fallback: number, max = Number.MAX_SAFE_INTEGER): number {
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed <= 0) return fallback;
  return Math.min(max, Math.max(1, Math.floor(parsed)));
}

const warnedFlagValues = new Set<string>();

/**
 * Default-on feature switches still need an unambiguous rollback value.
 * Missing, empty, or unrecognized values keep the shipped default; only an
 * explicit falsey token disables the path. Unrecognized values are warned
 * about once per distinct token so a rollback written as `disabled` or `nope`
 * does not silently leave the queue active.
 */
function flagEnabled(value: unknown, fallback: boolean): boolean {
  if (value === undefined || value === null || String(value).trim() === '') return fallback;
  const raw = String(value).trim();
  const normalized = raw.toLowerCase();
  if (['false', '0', 'off', 'no'].includes(normalized)) return false;
  if (['true', '1', 'on', 'yes'].includes(normalized)) return true;
  if (!warnedFlagValues.has(normalized)) {
    warnedFlagValues.add(normalized);
    console.warn(
      `[Classification] Unrecognized ${CLASSIFICATION_DECOUPLING_FLAG} value "${raw}"; `
      + `keeping the default (${fallback ? 'enabled' : 'disabled'}). `
      + 'Use false/0/off to roll back.',
    );
  }
  return fallback;
}

/**
 * Worker-lane counts preserve the operator's historical validation: an
 * explicit zero or negative value still means "one worker", while a missing
 * or non-numeric value falls back to the measured default instead of letting
 * NaN collapse the pool to one worker by accident.
 */
function workerCount(value: unknown, fallback: number): number {
  if (value === undefined || value === null || String(value).trim() === '') return fallback;
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.max(1, Math.floor(parsed));
}

export function resolveClassificationDecouplingConfig(
  env: NodeJS.ProcessEnv = process.env,
): ClassificationDecouplingConfig {
  return {
    enabled: flagEnabled(env[CLASSIFICATION_DECOUPLING_FLAG], true),
    maxPending: positiveInt(env.CLASSIFY_DISCOVERED_CHANNEL_MAX_PENDING, CLASSIFICATION_MAX_PENDING_DEFAULT, 100_000),
    maxPerQuery: positiveInt(env.CLASSIFY_DISCOVERED_CHANNEL_MAX_PER_QUERY, CLASSIFICATION_MAX_PER_QUERY_DEFAULT, 10_000),
    priority: positiveInt(env.CLASSIFY_DISCOVERED_CHANNEL_PRIORITY, CLASSIFICATION_JOB_PRIORITY_DEFAULT, 1_000),
    maxAttempts: positiveInt(env.CLASSIFY_DISCOVERED_CHANNEL_MAX_ATTEMPTS, CLASSIFICATION_JOB_MAX_ATTEMPTS_DEFAULT, 20),
  };
}

/**
 * Dedicated discovery lanes. These replace the single total-size split so
 * admission and classification capacity cannot be throttled by the
 * enrichment/classification health gate. Defaults are the first staged
 * production allocation; operators raise them through the named env vars
 * without rebuilding.
 */
export interface DiscoveryWorkerLanePlan {
  admission: number;
  classification: number;
  process: number;
  enrichment: number;
  total: number;
}

export function resolveDiscoveryWorkerLanePlan(env: NodeJS.ProcessEnv = process.env): DiscoveryWorkerLanePlan {
  const lane = (name: string, fallback: number): number => Math.min(20, positiveInt(env[name], fallback));
  const admission = lane('ADMISSION_WORKER_CONCURRENCY', 10);
  const classification = lane('CLASSIFICATION_WORKER_CONCURRENCY', 4);
  const process = lane('PROCESS_DISCOVERY_WORKER_CONCURRENCY', 1);
  const enrichment = lane('ENRICHMENT_ONLY_WORKER_CONCURRENCY', 3);
  return {
    admission,
    classification,
    process,
    enrichment,
    total: admission + classification + process + enrichment,
  };
}

export function resolveSearchWorkerCount(env: NodeJS.ProcessEnv = process.env): number {
  return workerCount(env.SEARCH_WORKER_CONCURRENCY, SEARCH_WORKER_CONCURRENCY_DEFAULT);
}

export function resolveEnrichmentWorkerCount(env: NodeJS.ProcessEnv = process.env): number {
  // startWorkerPool historically capped one enrichment pool at 20 workers.
  // Decoupling starts two pools, so enforce the same total here before the
  // split; otherwise a large env value could launch up to 40 workers.
  return Math.min(20, workerCount(env.ENRICHMENT_WORKER_CONCURRENCY, ENRICHMENT_WORKER_CONCURRENCY_DEFAULT));
}

/**
 * Split the measured enrichment pool without changing its total size.
 *
 * Admission verification and classification must not share one priority-ordered
 * lane: admission sits at priority 40 while classification sits at 21, so a
 * large admission backlog would otherwise consume every classification-capable
 * worker. With three or more workers, the split reserves:
 *
 *   - at least one admission worker (also eligible for ENRICH fallback work);
 *   - at least one classification worker (also eligible for overflow and
 *     ENRICH fallback work);
 *   - one ENRICH-only worker so the pre-existing backlog keeps moving.
 *
 * Admission scales by one lane per three total workers; classification takes
 * the remaining lanes. The baseline three-worker pool is therefore 1/1/1,
 * and a five-worker pool is 1/3/1.
 *
 * At one or two workers there is no room for three lanes; the shared worker
 * keeps the historical combined admission/classification/ENRICH behavior.
 * With decoupling disabled, one shared worker drains old classification jobs
 * while the other workers stay dedicated to the ENRICH backlog.
 */
export function resolveEnrichmentWorkerSplit(totalWorkers: number, decouplingEnabled = true): {
  sharedWorkers: number;
  admissionWorkers: number;
  classificationWorkers: number;
  enrichmentOnlyWorkers: number;
} {
  // Do not impose a second, lower cap here: the resolver owns the historical
  // 20-worker startup ceiling, and direct callers expect their total preserved
  // through the split rather than silently dropped.
  const total = positiveInt(totalWorkers, ENRICHMENT_WORKER_CONCURRENCY_DEFAULT);
  if (total <= 1) {
    return { sharedWorkers: total, admissionWorkers: 0, classificationWorkers: 0, enrichmentOnlyWorkers: 0 };
  }
  if (!decouplingEnabled || total === 2) {
    return { sharedWorkers: 1, admissionWorkers: 0, classificationWorkers: 0, enrichmentOnlyWorkers: total - 1 };
  }
  const admissionWorkers = Math.max(1, Math.floor(total / 3));
  return {
    sharedWorkers: 0,
    admissionWorkers,
    classificationWorkers: total - admissionWorkers - 1,
    enrichmentOnlyWorkers: 1,
  };
}

/** Stable UTC day bucket: a channel may be retried on the next day, not forever. */
export function classificationDayBucket(now: number = Date.now()): string {
  return new Date(now).toISOString().slice(0, 10);
}

/**
 * Ordinary enrichment identity is stable per channel and stage. Rediscovery
 * cannot create a second job for the same stage or reopen a completed pass;
 * later stages and explicit operator rechecks use distinct keys. Ordinary
 * discovery pairs this key with preventCompletedReopen.
 */
export function enrichmentJobIdempotencyKey(
  channelId: string,
  stage: number,
  now: number = Date.now(),
  options: { explicitRecheck?: boolean; recheckNonce?: string | number } = {},
): string {
  const base = `enrich:${channelId}:stage:${Math.max(1, Math.floor(stage) || 1)}`;
  return options.explicitRecheck
    ? `${base}:recheck:${typeof options.recheckNonce === 'string' ? options.recheckNonce : Math.floor(options.recheckNonce ?? now)}`
    : base;
}

/**
 * Durable idempotency key. `preventReopen: true` must accompany this key so a
 * COMPLETED/FAILED job from the same day is never silently reopened; a later
 * day or an explicit operator recheck earns a new classification attempt.
 */
export function classificationJobIdempotencyKey(channelId: string, now: number = Date.now()): string {
  return `classify:${channelId}:${classificationDayBucket(now)}`;
}

/**
 * Scope for the per-query backpressure cap. A query-run is the closest unit
 * to "one query execution" when present; otherwise the query identity plus
 * country prevents two countries that share a phrase from sharing one cap.
 */
export function classificationQueryScopeKey(input: {
  queryRunId?: string | null;
  queryId?: number | null;
  query: string;
  country: string;
}): string {
  if (input.queryRunId) return `run:${input.queryRunId}`;
  if (typeof input.queryId === 'number' && Number.isFinite(input.queryId)) return `query:${input.queryId}:${input.country.trim().toUpperCase()}`;
  const normalizedQuery = input.query.normalize('NFKC').trim().replace(/\s+/g, ' ').toLowerCase();
  return `text:${normalizedQuery}:${input.country.trim().toUpperCase()}`;
}

export interface ClassificationBackpressureState {
  globalPending: number;
  scopedPending: number;
  maxPending: number;
  maxPerQuery: number;
}

export type ClassificationAdmission = 'ENQUEUE' | 'INLINE';

/**
 * Pure cap decision. At the cap the caller must process the candidate inline:
 * dropping the observation would lose a real discovery, while exceeding the
 * cap would let search outrun classification indefinitely. WORKING-style
 * slight overrun under concurrent search workers is acceptable and bounded by
 * one page per worker.
 */
export function classificationAdmission(
  state: ClassificationBackpressureState,
): ClassificationAdmission {
  if (state.globalPending >= state.maxPending) return 'INLINE';
  if (state.scopedPending >= state.maxPerQuery) return 'INLINE';
  return 'ENQUEUE';
}

/**
 * Per-channel routing for one search-page result. Extracted so the flag-off
 * and decoupled branches have an executable unit contract instead of relying
 * only on source-text assertions: flag off calls only the legacy containment
 * path; flag on delegates to durable admission (which may itself fall back
 * inline at a cap).
 */
export async function routeSearchPageChannel<T>(input: {
  decouplingEnabled: boolean;
  inline: () => Promise<T>;
  admit: () => Promise<{ outcome: T; pending: boolean }>;
}): Promise<{ outcome: T; pending: boolean }> {
  if (!input.decouplingEnabled) return { outcome: await input.inline(), pending: false };
  return input.admit();
}

export interface ClassificationJobPayload {
  channelId: string;
  candidate: DiscoveredChannelRaw;
  targetCountry: string;
  source: DiscoverySource;
  queryRunId?: string;
  queryId?: number;
  queryScopeKey: string;
  discoveryJobId: string;
  nominationId?: string;
  catalogPin?: unknown;
  quotaOrigin: 'NORMAL' | 'PROBE';
  forceExtraction: boolean;
  forceClassification?: boolean;
}

export function buildClassificationJobPayload(input: {
  candidate: DiscoveredChannelRaw;
  targetCountry: string;
  source: DiscoverySource;
  queryRunId?: string;
  queryId?: number;
  queryScopeKey: string;
  discoveryJobId: string;
  nominationId?: string;
  catalogPin?: unknown;
  quotaOrigin: 'NORMAL' | 'PROBE';
  forceExtraction: boolean;
  forceClassification?: boolean;
}): ClassificationJobPayload {
  return {
    channelId: input.candidate.channelId,
    candidate: input.candidate,
    targetCountry: input.targetCountry,
    source: input.source,
    ...(input.queryRunId ? { queryRunId: input.queryRunId } : {}),
    ...(typeof input.queryId === 'number' ? { queryId: input.queryId } : {}),
    queryScopeKey: input.queryScopeKey,
    discoveryJobId: input.discoveryJobId,
    ...(input.nominationId ? { nominationId: input.nominationId } : {}),
    ...(input.catalogPin !== undefined ? { catalogPin: input.catalogPin } : {}),
    quotaOrigin: input.quotaOrigin,
    forceExtraction: input.forceExtraction,
    ...(input.forceClassification ? { forceClassification: true } : {}),
  };
}

/**
 * Provisional row so page/query accounting can count the creator as new
 * without waiting for semantics. `insertChannelIfAbsent` is mandatory: a
 * classification that completed between the search worker's read and this
 * write must never be overwritten by a stale placeholder.
 *
 * Country is `UNKNOWN` with country_status UNCERTAIN. Retrieval context is
 * never creator evidence; the classification pipeline replaces it with the
 * creator-attributed country before any eligibility decision.
 */
export function buildProvisionalClassificationChannel(
  candidate: Pick<DiscoveredChannelRaw, 'channelId' | 'channelName' | 'youtubeUrl' | 'subscriberCount' | 'channelThumbnailUrl'>,
  source: DiscoverySource,
  now: string = new Date().toISOString(),
): ChannelRecord {
  return {
    channel_id: candidate.channelId,
    channel_name: candidate.channelName,
    youtube_url: candidate.youtubeUrl,
    // Retrieval context is not creator evidence. The pipeline is the only
    // writer allowed to assert channels.country; UNKNOWN keeps the placeholder
    // honest even if it is inspected before classification runs.
    country: 'UNKNOWN',
    country_status: 'UNCERTAIN',
    confidence_score: 0,
    discord_status: 'UNCERTAIN',
    discord_invite: null,
    scan_status: 'CLASSIFICATION_PENDING',
    scan_attempts: 0,
    discovery_source: source,
    first_seen: now,
    last_checked: null,
    inspection_trail: [{
      step: 'BIO',
      title: 'Classification Pending',
      status: 'SKIPPED',
      details: 'Discovered by a search worker; country/trading classification is queued durably.',
      timestamp: now,
    }],
    subscriber_count: candidate.subscriberCount,
    channel_thumbnail_url: candidate.channelThumbnailUrl
      || `https://ui-avatars.com/api/?name=${encodeURIComponent(candidate.channelName)}&background=0f172a&color=38bdf8&bold=true`,
    trading_status: 'UNCERTAIN',
    trading_confidence_score: 0,
    trading_category: 'General Trading',
  };
}

export function mapClassificationOutcomeToFunnelOutcome(outcome: {
  countryStatus: ChannelRecord['country_status'];
  tradingStatus: NonNullable<ChannelRecord['trading_status']>;
}): FunnelOutcome {
  if (outcome.countryStatus === 'REJECTED') return 'COUNTRY_REJECTED';
  if (outcome.tradingStatus === 'HUMAN_REJECTED') return 'NON_TRADING';
  return outcome.tradingStatus;
}

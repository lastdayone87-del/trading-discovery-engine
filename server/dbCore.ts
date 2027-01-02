import { isNuisanceVocabularySurface } from './terminologySearchability';
import { clampPersistedRetryAt } from './communityRetryPolicy';
import {
  COMMUNITY_RETRY_FRESH_WINDOW_HOURS,
  communityRetryFreshExistsSql,
  createCommunityRetryLaneScheduler,
  type CommunityRetryLane,
} from './communityRetryLanePolicy';
import fs from 'fs';
import path from 'path';
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { ChannelRecord, CountryVocabulary, ExcludedCountry, QueueStatus, QueryRecord, QueryExecutionLog, ExtractedTermRecord, DiscoverySource } from '../src/types';
import { INITIAL_COUNTRY_VOCABULARIES, INITIAL_EXCLUDED_COUNTRIES } from '../src/data/initial_countries';
import { allocateRetrievalLane, RetrievalLane } from './retrievalLanes';
import { allocateSearchOrdering, SearchOrdering } from './searchOrdering';
import { calculateEffectiveYouTubeBudget, calculateYouTubeDailyBudget, describeQuotaProjectMap } from './quotaPolicy';
import { scopeEligibilityForWrite } from './scopeEligibility';
import { getNextYouTubeQuotaResetAt, getYouTubeQuotaDay } from './youtubeQuotaDay';
import { ADAPTIVE_PILOT_POLICY_VERSION } from './adaptiveDiscoveryPilotPolicy';
import { getConfiguredYouTubeKeys, getConfiguredYouTubeProviders } from './youtubeKeyPool';
import { youtubeProviderCooldown, type YouTubeProviderOperationalStatus } from './youtubeProviderCooldown';
import type { AuditEvent } from './operatorAuth';
import { providerCooldownExpiryMs, getGeminiOrgSemanticCooldownExpiry, getGeminiSemanticCooldownExpiry, type ProviderCallEvent } from './providerResilience';
import { toWellFormedDeep, stringifyWellFormedJson } from './unicodeSafety';
import { ProbeQuotaUnavailableError, probeQuotaAdvisoryLockName, resolveShadowConfig, settleKeyCapReservation, settleProbeQuotaReservation, settleShadowLeaseWithSavepoint, YouTubeKeyCapUnavailableError, type KeyCapReservationContext, type QuotaSettlementContext } from './quotaKeyCapShadow';
import { isYouTubePermanentInputError } from './youtubeKeyHealth';
import { canonicalCountry } from './countryInference';
import { invalidateProviderCooldownCache, providerCooldownReadCache } from './cooldownReadCache';
import { sanitizeSubscriberCountText } from './lowAudienceGate';
import { countryIdentitySql } from './countryExclusionRules';
import { classifyDiscoveryVisibility } from './discoveryStateVisibility';
import { countryPolicySnapshotFromRow, countryPolicySnapshotMatches, isConfirmedTradingDowngrade, isConfirmedTradingProtectionError, type CountryPolicySnapshot } from './terminalPreservationPolicy';
import { safeCrawlerTelemetry, type CrawlerTelemetry } from './crawlerTelemetry';
import { admitBulkEnqueue, commitBulkEnqueue, releaseBulkEnqueue, BulkEnqueueGuardError } from './acquisitionBulkEnqueueGuard';
import { sanitizeAcquisitionAttribution, type AcquisitionAttribution } from './acquisitionLaneTaxonomy';
import { hasRetainedLastKnownGoodDiscordInvite, hasServingLastKnownGoodDiscordInvite } from './discordProjection';
import { validateLedgerInput, type ValidationKind, type ValidationStatus } from './phase3Validation';
import { browserCapabilityIsUnavailable } from './browserCapability';
import { acquisitionJobClockV2Enabled, claimOrderByClause, isCapacityLeaseFailure, isCommunityRetryOnlyClaim, reopenClockUpdateSql } from './acquisitionJobClockPolicy';
import { STALE_CHANNEL_LOCK_AFTER_MINUTES, STALE_CHANNEL_LOCK_RECOVERY_BATCH_SIZE } from './staleChannelLockRecovery';
import { assertMinimalPayload, compareMetrics, replayFunnel, REPLAY_FEATURE_VERSION, REPLAY_POLICY_VERSION, type FunnelMetrics, type OutcomeEventType, type VerificationStatus } from './replayMeasurement';
import { mapQueryRunToNeighborhood, createNeighborhoodKey, type DiscoveryNeighborhoodDimensions } from './discoveryNeighborhood';
import { laneAgnosticGeneratedLineage, lineageBaseDimensionsMatch, lineageBoundDimensions, shouldConsumeFrontierProposal } from './frontierLineage';
import { deriveNeighborhoodObservationMetrics } from './neighborhoodAnalytics';
import { buildRetrievalConfiguration } from './retrievalConfiguration';
import { evaluateShadowRetrievalRecommendation } from './retrievalPolicyShadow';
import { reserveRetrievalCanaryTreatment, commitRetrievalCanaryReservation, releaseRetrievalCanaryReservation, canaryTreatmentSkipReason } from './retrievalPolicyCanary';
import { recomputeNeighborhoodRetrievalEvidence } from './retrievalPolicyEvidence';
import { calculateObservedMarginalValue, calculateExpectedMarginalValue } from './neighborhoodValueModel';
import { calculateSegmentHealthFromHistory, classifyCreatorSizeBand, type SegmentType } from './segmentedDiscoveryHealth';
import { updateNeighborhoodFrontierStatePostRun } from './discoveryFrontierState';
import { calculateQueryFunnel, isQualityCreator, QUALITY_CREATOR_SCORE_THRESHOLD, type QueryFunnelMetrics } from './queryPerformance';
import { attributeTerminologyPerformance } from './terminologyIntelligence';
import { admitQueryRecord, parseGenerationMetadata, withQueryAdmission } from './queryQuality/admission';
import { deriveQueryFailureState, type QueryFailureStateRow } from './queryQuality/lifecycle';
import { buildAttribution, buildQueryQualityVector } from './queryQuality/accounting';
import { boundedPortfolioRatio, DECAY_HALF_LIFE_DAYS, portfolioContinuationAllowed } from './queryQuality/posterior';
import type { QueryQualityDashboardRunInput } from './queryQuality/dashboard';
import type { QueryAdmission } from './queryQuality/types';
import type { NativeEvidenceStatus, SourceProvenanceFamily } from './countryNativeIntelligence';
import { YOUTUBE_SEARCH_PROVIDER, providerSnapshot, providerSnapshotFromRegistryRow, isShadowBraveCanaryAllowed, isQuotaFreeSearchProviderRow, quotaFreeSearchProviderRows, rotateActiveProviderRow, applyDateOrderingProviderGuard, ledgerProviderToRegistryKey, providerCooldownObservationWindowSecs, type ProviderAllocation } from './providerAwareRetrieval';
import { fingerprintYouTubeKey, projectYouTubeQuotaUsage } from './youtubeQuotaAttribution';
import { resolveLaneProviderKey, innertubeQueryFallbackRequired, loadLaneRoutingContext, logInnertubeGuardrailTrip, INNERTUBE_RELEVANCE_SHARE_DEFAULT } from './innertubeLaneRouting';
import { sanitizeSchedulingError, type DiscoveryCandidateDiagnosticPatch } from './discoveryTelemetry';
import { schedulingErrorDiagnostics } from './discoverySchedulingDiagnostics';
import { classifyProviderCapacityFailure, classifyProviderRunOutcome, type ProviderRunOutcome } from './providerCapacityDiagnostics';
import { COMPLETED_JOB_FINALIZATION_GRACE_MINUTES, decideQueryRunJobLifecycle, type QueryJobLifecycleStatus, type QueryRunLifecycleStatus } from './queryRunJobLifecycle';
import { createBriefCache } from './briefCache';
import {
  createSingleFlightCache,
  DEFAULT_DIAGNOSTICS_STATEMENT_TIMEOUT_MS,
  runReadOnlyQueryWithTimeout,
} from './singleFlightCache';
import { CLASSIFICATION_JOB_TYPE, nonAiClassificationEligibilitySql, resolveClassificationDecouplingConfig, resolveSearchWorkerCount, type ClassificationBackpressureState } from './classificationDecoupling';
import type { SelectionExperimentObservation } from './querySelectionExperiments';
import {
  currentOfficialYouTubeQuotaOrigin,
  isOfficialYouTubeQuotaFenceError,
  persistedQuotaOrigin,
} from './officialYouTubeQuotaFence';
import {
  DEFAULT_NATIVE_VOCABULARY_AI_BUDGET,
  evaluateNativeVocabularyAiBudget,
  resolveNativeVocabularyAiBudgetPolicy,
  type NativeVocabularyAiBudgetPolicy,
  type NativeVocabularyAiBudgetSnapshot,
  type NativeVocabularyAiRunStatus,
} from './nativeVocabularyBudget';

const { Pool } = pg;
const MIGRATIONS_DIR = path.join(process.cwd(), 'server', 'db', 'migrations');
// One database-wide lock serializes deploy-time migrations across Railway replicas.
const MIGRATION_ADVISORY_LOCK = 741963284;

let pool: InstanceType<typeof Pool> | null = null;
let initPromise: Promise<InstanceType<typeof Pool>> | null = null;
/**
 * Heartbeats must not queue behind saturated general-purpose pools. Two
 * dedicated connections are enough for all workers at a 60s interval and keep
 * a healthy long-running job from being misclassified as stale.
 */
let heartbeatPool: InstanceType<typeof Pool> | null = null;
/**
 * Dedicated provider-outcome recovery pool. Late Gemini telemetry must not
 * queue behind the general-purpose pool when its only connection is retained
 * as an unsafe lock-holding lock session (DATABASE_POOL_MAX=1).
 */
let providerRecoveryPool: InstanceType<typeof Pool> | null = null;

const TRANSIENT_PG_STARTUP_CODES = new Set(['57P03','57P01','53300','08000','08001','08003','08006']);
const TRANSIENT_PG_NETWORK_CODES = new Set(['ECONNREFUSED','ECONNRESET','ETIMEDOUT','EAI_AGAIN','ENETUNREACH','EHOSTUNREACH']);

function isTransientPostgresStartupError(error: any): boolean {
  const code = String(error?.code || '');
  if (TRANSIENT_PG_STARTUP_CODES.has(code) || TRANSIENT_PG_NETWORK_CODES.has(code)) return true;
  const message = String(error?.message || error || '').toLowerCase();
  return message.includes('database system is starting up') ||
    message.includes('consistent recovery state has not been yet reached') ||
    message.includes('cannot connect now') ||
    message.includes('the database system is in recovery mode');
}

function sleep(ms: number): Promise<void> { return new Promise(resolve => setTimeout(resolve, ms)); }

async function waitForPostgresReady(db: InstanceType<typeof Pool>): Promise<void> {
  const configuredMaxWaitMs = Number(process.env.POSTGRES_STARTUP_MAX_WAIT_MS || '300000');
  const maxWaitMs = Number.isFinite(configuredMaxWaitMs) && configuredMaxWaitMs >= 30_000 ? configuredMaxWaitMs : 300_000;
  const started = Date.now();
  let attempt = 0;
  while (true) {
    attempt++;
    try {
      await db.query('SELECT 1');
      if (attempt > 1) console.log(`[PostgreSQL] Ready after ${attempt} startup checks.`);
      return;
    } catch (error: any) {
      if (!isTransientPostgresStartupError(error)) throw error;
      const elapsed = Date.now() - started;
      if (elapsed >= maxWaitMs) {
        console.error(`[PostgreSQL] Still unavailable after ${elapsed}ms; giving up startup retry.`, { code: error?.code, message: error?.message });
        throw error;
      }
      const delayMs = Math.min(10_000, 1_000 * Math.pow(2, Math.min(attempt - 1, 3)));
      console.warn(`[PostgreSQL] Database temporarily unavailable during startup (code=${error?.code || 'unknown'}). Retrying in ${delayMs}ms.`);
      await sleep(delayMs);
    }
  }
}

function requireDatabaseUrl(): string {
  const url = process.env.DATABASE_URL;
  if (!url) {
    throw new Error('DATABASE_URL is required. SQL.js fallback is disabled for Phase 1 PostgreSQL runtime. Run npm run migrate:sqljs after configuring PostgreSQL.');
  }
  return url;
}

/**
 * TLS policy shared by the runtime and operator-report pools in this module.
 * Scripts under scripts/ create their own pools and do not use this helper, so
 * a hardening change here must be mirrored there.
 */
function postgresSslOptions(): false | { rejectUnauthorized: false } | undefined {
  if (process.env.PGSSL === 'disable') return false;
  return process.env.NODE_ENV === 'production' ? { rejectUnauthorized: false } : undefined;
}

/**
 * Runtime pool sizing. The historical node-postgres default of 10 connections
 * is below the combined worker count once admission, classification, process,
 * enrichment, search and maintenance lanes run concurrently. Pool starvation
 * delays heartbeats and makes healthy jobs look stale, so size explicitly.
 */
export function databasePoolMax(env: NodeJS.ProcessEnv = process.env): number {
  const parsed = Number(env.DATABASE_POOL_MAX || '40');
  return Number.isFinite(parsed) && parsed >= 1 ? Math.min(50, Math.floor(parsed)) : 40;
}

/** Abort a transaction that was left idle by a caller bug. */
export function databaseIdleInTransactionTimeoutMs(env: NodeJS.ProcessEnv = process.env): number {
  const parsed = Number(env.DATABASE_IDLE_IN_TRANSACTION_TIMEOUT_MS || '60000');
  return Number.isFinite(parsed) && parsed >= 1_000
    ? Math.min(600_000, Math.floor(parsed))
    : 60_000;
}

function postgresSessionOptions(idleInTransactionTimeoutMs = databaseIdleInTransactionTimeoutMs()): string {
  return `-c idle_in_transaction_session_timeout=${idleInTransactionTimeoutMs}`;
}

function runtimePoolConfig(connectionString: string, max: number, applicationName: string) {
  return {
    connectionString,
    ssl: postgresSslOptions(),
    max,
    application_name: applicationName,
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 10_000,
    options: postgresSessionOptions(),
  };
}

function logPoolErrors(pool: InstanceType<typeof Pool>, event: string): InstanceType<typeof Pool> {
  // Idle-client failures are emitted on the pool, not the query promise.
  // Attach exactly once per pool, not once per heartbeat call.
  (pool as any).on('error', (error: unknown) => {
    console.error(JSON.stringify({
      event,
      error: error instanceof Error ? error.message : String(error),
      timestamp: new Date().toISOString(),
    }));
  });
  return pool;
}

function getHeartbeatDb(): InstanceType<typeof Pool> {
  if (!heartbeatPool) {
    heartbeatPool = logPoolErrors(new Pool({
      ...runtimePoolConfig(requireDatabaseUrl(), 2, 'trading-discovery-heartbeat'),
      connectionTimeoutMillis: 5_000,
    }), 'heartbeat_pool_error');
  }
  return heartbeatPool;
}

export function getProviderRecoveryDb(): InstanceType<typeof Pool> {
  if (!providerRecoveryPool) {
    providerRecoveryPool = logPoolErrors(new Pool({
      ...runtimePoolConfig(requireDatabaseUrl(), 2, 'trading-discovery-provider-recovery'),
      connectionTimeoutMillis: 5_000,
    }), 'provider_recovery_pool_error');
  }
  return providerRecoveryPool;
}

export async function getDb(): Promise<InstanceType<typeof Pool>> {
  // `pool` is assigned before connectivity checks, migrations, and default-data
  // seeding finish. Always join an in-flight initialization before exposing it;
  // otherwise concurrent HTTP/startup callers can query a partially migrated
  // database and make readiness fail permanently for an otherwise healthy DB.
  if (initPromise) return initPromise;
  if (pool) return pool;
  initPromise = (async () => {
    const connectionString = requireDatabaseUrl();
    pool = logPoolErrors(new Pool(runtimePoolConfig(connectionString, databasePoolMax(), 'trading-discovery-engine')), 'database_pool_error');
    try {
      await waitForPostgresReady(pool);
      await runMigrations();
      await seedDefaults();
      return pool;
    } catch (error) {
      const failedPool = pool;
      pool = null;
      initPromise = null;
      await failedPool.end().catch(() => undefined);
      throw error;
    }
  })();
  return initPromise;
}

/**
 * Dedicated operator-reporting pool. Unlike getDb(), this never runs
 * migrations or seeds defaults, so an advertised read-only report cannot
 * mutate the database during connection initialization. The server-side
 * default makes every transaction read-only as defense in depth; callers
 * should still open an explicit REPEATABLE READ READ ONLY snapshot.
 */
export function createReadOnlyDbPool(
  applicationName = 'phase0-url-work-ledger-report',
): InstanceType<typeof Pool> {
  return logPoolErrors(new Pool({
    ...runtimePoolConfig(requireDatabaseUrl(), 1, applicationName),
    options: `-c default_transaction_read_only=on -c idle_in_transaction_session_timeout=${databaseIdleInTransactionTimeoutMs()}`,
  }), 'read_only_pool_error');
}

/**
 * Dedicated operator write pool. Like the read-only report pool it never runs
 * migrations or seeds defaults, so a bounded operator command cannot trigger
 * schema initialization as a side effect. Writes are allowed only for
 * explicitly operator-gated maintenance; the caller owns transaction scope.
 */
export function createOperatorWriteDbPool(
  applicationName = 'phase0-operator-write',
): InstanceType<typeof Pool> {
  return logPoolErrors(new Pool(runtimePoolConfig(requireDatabaseUrl(), 1, applicationName)), 'operator_write_pool_error');
}

export function saveDb(): void {
  // PostgreSQL commits writes transactionally; retained as no-op compatibility shim.
}

export async function appendOperatorAuditEvent(event: AuditEvent): Promise<void> { const db=await getDb(); await db.query(`INSERT INTO operator_audit_events(actor_identifier,actor_hash,role,action,target,request_id,outcome,safe_metadata) VALUES($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT(request_id,action,target,outcome) DO NOTHING`,[event.actorId||null,event.actorHash||null,event.role||null,event.action,event.target,event.requestId,event.outcome,JSON.stringify(event.metadata||{})]); }
export async function getOperatorAuditEvents(limit=100):Promise<any[]>{const db=await getDb();const res=await db.query(`SELECT id,actor_identifier,actor_hash,role,action,target,request_id,outcome,safe_metadata,created_at FROM operator_audit_events ORDER BY created_at DESC LIMIT $1`,[Math.min(Math.max(limit,1),500)]);return res.rows;}
export async function appendProviderCallEvent(event:ProviderCallEvent):Promise<void>{
  const meta=event.requestMetadata||{};
  const localDeferral=meta.geminiFreeCooldownDeferral==='true'||meta.geminiCapacityDeferral==='true';
  const invalidate=()=>{if(event.status==='RATE_LIMITED'&&!localDeferral)invalidateProviderCooldownCache(event.provider,meta.geminiOrg);};
  // The provider outcome may already be durable before this event insert.
  // Clear the cache first so a failed insert cannot leave a cached healthy
  // result hiding the saved cooldown.
  invalidate();
  const db=await getDb();
  try{
    await db.query(`INSERT INTO provider_call_events(id,provider,operation,request_id,run_id,job_id,request_metadata,attempt,status,latency_ms,reserved_cost,actual_cost,error_class,policy_version,occurred_at) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15) ON CONFLICT(id) DO NOTHING`,[event.id,event.provider,event.operation,event.requestId||null,event.runId||null,event.jobId||null,JSON.stringify(event.requestMetadata||{}),event.attempt,event.status,event.latencyMs,event.reservedCost,event.actualCost,event.errorClass||null,event.policyVersion,event.occurredAt]);
  }finally{
    // Clear again after the write so a read that raced the insert cannot
    // repopulate the pre-event value.
    invalidate();
  }
}
export interface DiscordAttemptCandidate {candidateId?:string;rawLocator?:string;locatorType?:string;resolvedLocator?:string;sourceSurface?:string;sourceUrl?:string;observations?:Array<unknown>}
export interface DiscordInviteClaim {code:string;admitted:boolean;firstChannelId:string|null}
/**
 * Atomically claims canonical Discord invite codes for a channel. Each code
 * resolves to exactly one global winner via the registry primary key, so
 * concurrent first discoveries cannot create duplicate canonical claims.
 * A code is admitted when this channel claimed it now or already owns the
 * existing claim (same-channel rediscovery keeps its normal lifecycle);
 * codes owned by other channels are rejected for discard upstream.
 * Crash safety: the claim precedes candidate persistence by design (a later
 * loser must never write first), and a registry row without a candidate row
 * remains a truthful first-seen record — the owning channel's retry
 * rediscovers through the same-channel path and completes normally.
 */
export async function claimDiscordInvites(items:Array<{code:string;sourceSurface?:string|null;sourceUrl?:string|null;sources?:Array<{sourceSurface?:string|null;sourceUrl?:string|null}>}>,channelId:string):Promise<DiscordInviteClaim[]>{
  const seen=new Map<string,{surface:string|null;url:string|null}>();
  for(const item of items||[]){
    if(!item||typeof item.code!=='string'||!item.code)continue;
    if(!seen.has(item.code))seen.set(item.code,{surface:item.sourceSurface||null,url:item.sourceUrl||null});
  }
  const unique=[...seen.keys()];
  if(!unique.length||!channelId)return unique.map(code=>({code,admitted:false,firstChannelId:null}));
  const db=await getDb();
  // Registry claim and source retention commit atomically: a failed source
  // write must never strand a first-seen claim with no recorded relationship.
  const client=await db.connect();
  try{
    await client.query('BEGIN');
    const claimed=await client.query(
      `INSERT INTO discord_invite_registry(canonical_code,first_channel_id,first_seen_at,first_source_surface,first_source_url)
       SELECT code,$2,now(),surface,url FROM unnest($1::text[],$3::text[],$4::text[]) AS u(code,surface,url)
       ON CONFLICT(canonical_code) DO NOTHING RETURNING canonical_code`,
      [unique,channelId,unique.map(code=>seen.get(code)!.surface),unique.map(code=>seen.get(code)!.url)]);
    const won=new Set(claimed.rows.map((row:any)=>String(row.canonical_code)));
    const existing=won.size===unique.length?[]:(await client.query(
      `SELECT canonical_code,first_channel_id FROM discord_invite_registry WHERE canonical_code=ANY($1::text[])`,
      [unique])).rows;
    const owners=new Map(existing.map((row:any)=>[String(row.canonical_code),String(row.first_channel_id)]));
    // Global dedupe keeps one registry row, but every creator/affiliate/business
    // that published the same invite keeps a durable source relationship. This
    // runs for winners and losers alike; a loser's candidate row is still
    // removed, so no duplicate validation is created.
    const sourceRows=new Map<string,{code:string;surface:string;url:string}>();
    for(const item of items||[]){
      if(!item||typeof item.code!=='string'||!item.code)continue;
      const sources=item.sources?.length?item.sources:[{sourceSurface:item.sourceSurface,sourceUrl:item.sourceUrl}];
      for(const source of sources){
        const surface=source.sourceSurface||'';
        // The primary key is btree-indexed; 384 characters keeps even
        // 4-byte UTF-8 URLs well within PostgreSQL's index row bound.
        const url=(source.sourceUrl||'').slice(0,384);
        const key=`${item.code}\u0000${surface}\u0000${url}`;
        if(!sourceRows.has(key))sourceRows.set(key,{code:item.code,surface,url});
      }
    }
    if(sourceRows.size){
      const rows=[...sourceRows.values()];
      await client.query(
        `INSERT INTO discord_invite_sources(canonical_code,channel_id,source_surface,source_url,first_seen_at,last_seen_at)
         SELECT code,$2,surface,url,now(),now()
         FROM unnest($1::text[],$3::text[],$4::text[]) AS u(code,surface,url)
         ON CONFLICT(canonical_code,channel_id,source_surface,source_url)
         DO UPDATE SET last_seen_at=now()`,
        [rows.map(row=>row.code),channelId,rows.map(row=>row.surface),rows.map(row=>row.url)]);
    }
    await client.query('COMMIT');
    return unique.map(code=>({code,admitted:won.has(code)||owners.get(code)===channelId,firstChannelId:won.has(code)?channelId:(owners.get(code)||null)}));
  }catch(error){
    await client.query('ROLLBACK').catch(()=>undefined);
    throw error;
  }finally{
    client.release();
  }
}
/** Source relationships retained for a canonical invite, newest first. This is
 * the attribution/audit read path; admission still uses the single registry
 * owner so a shared invite is validated once. */
export async function listDiscordInviteSources(canonicalCode:string):Promise<Array<{channelId:string;sourceSurface:string;sourceUrl:string;firstSeenAt:string;lastSeenAt:string}>>{
  if(!canonicalCode)return[];
  const db=await getDb();
  const result=await db.query(
    `SELECT channel_id,source_surface,source_url,first_seen_at,last_seen_at
     FROM discord_invite_sources WHERE canonical_code=$1
     ORDER BY last_seen_at DESC, channel_id ASC`,
    [canonicalCode]);
  return result.rows.map((row:any)=>({
    channelId:String(row.channel_id),
    sourceSurface:String(row.source_surface||''),
    sourceUrl:String(row.source_url||''),
    firstSeenAt:new Date(row.first_seen_at).toISOString(),
    lastSeenAt:new Date(row.last_seen_at).toISOString(),
  }));
}
/** Releases the provisional first-seen registry claim after validation proves
 * the invite is non-trading, dead, or invalid. Source relationships remain in
 * discord_invite_sources, and another channel/source may claim the canonical
 * code on its next inspection. Only the first claimant can release it, and a
 * later successful attempt for the same channel blocks a stale rejection from
 * erasing the claim. */
export async function releaseDiscordInviteClaim(canonicalCode:string,channelId:string,rejectedCheckedAt?:string|null):Promise<boolean>{
  if(!canonicalCode||!channelId)return false;
  const db=await getDb();
  const result=await db.query(
    `DELETE FROM discord_invite_registry r
     WHERE r.canonical_code=$1
       AND r.first_channel_id=$2
       AND ($3::timestamptz IS NULL OR NOT EXISTS (
         SELECT 1 FROM discord_check_attempts a
         WHERE a.channel_id=$2
           AND lower(split_part(regexp_replace(regexp_replace(COALESCE(a.resolved_locator,a.invite_locator), '[?#].*$', ''), '^(https?://)?(discord\.gg|discord\.com/invite|discord\.app/invite|discordapp\.com/invite|discord\.(me|io)|dsc\.gg)/+', ''), '/', 1))=$1
           AND a.checked_at > $3::timestamptz
           AND a.semantic_status IN ('ACTIVE','ACTIVE_LOW_VOLUME')
           AND a.operational_outcome='SUCCEEDED'
       ))`,
    [canonicalCode,channelId,rejectedCheckedAt||null]);
  return (result.rowCount||0)>0;
}
/** Removes this channel's candidate rows for the given canonical codes.
 * Used after a lost global claim so a duplicate discovery leaves no residue:
 * validation never ran for removed rows (the candidate-attempt trigger only
 * fires on check inserts), so deletion is side-effect free. Returns removed
 * row count. */
/** Canonical invite code extracted from a stored locator, mirroring the
 * TypeScript canonicalizer (all supported Discord URL forms, stripped
 * query/fragment, first path segment, lowercased). Kept inline here and in
 * the registry backfill so loser cleanup matches exactly the rows the
 * registry can name. */
/** DB-side statement clock (UTC ISO). Loser-cleanup watermarks must come from
 * the same clock that writes `discovered_at`, so worker clock skew can never
 * widen or narrow the deletion window. */
export async function getDbStatementNow():Promise<string>{
  const db=await getDb();
  const res=await db.query(`SELECT now() AS now`);
  return new Date(res.rows[0]?.now||Date.now()).toISOString();
}
/** Removes only provisional candidate rows created by the current execution:
 * callers pass the exact candidate ids persisted by this execution AND the
 * DB-side timestamp captured before persisting provisional rows. Both bounds
 * are required, so pre-existing validated/selected/historical rows for the
 * same channel are never deleted merely because the channel later loses the
 * global claim (an upserted pre-existing row keeps its original
 * candidate_id/discovered_at and fails the window). Returns removed count. */
export async function deleteDiscordCandidates(channelId:string,codes:string[],candidateIds:string[],onlyNewerThan:string):Promise<number>{
  const unique=[...new Set((codes||[]).filter(code=>typeof code==='string'&&!!code))];
  const ids=[...new Set((candidateIds||[]).filter(id=>typeof id==='string'&&!!id))];
  if(!unique.length||!ids.length||!channelId||!onlyNewerThan)return 0;
  const db=await getDb();
  const res=await db.query(
    `DELETE FROM discord_candidates WHERE channel_id=$1 AND candidate_id=ANY($4::text[]) AND discovered_at>=$3::timestamptz AND lower(split_part(regexp_replace(regexp_replace(normalized_locator, '[?#].*$', ''), '^(https?://)?(discord\.gg|discord\.com/invite|discord\.app/invite|discordapp\.com/invite|discord\.(me|io)|dsc\.gg)/+', ''), '/', 1))=ANY($2::text[])`,
    [channelId,unique,onlyNewerThan,ids]);
  return res.rowCount||0;
}
export async function persistDiscordCandidates(channelId:string,candidates:DiscordAttemptCandidate[]):Promise<void>{const db=await getDb();for(const candidate of candidates){if(!candidate.candidateId)continue;await db.query(`INSERT INTO discord_candidates(channel_id,candidate_id,raw_locator,normalized_locator,locator_type,source_surface,source_url,source_observations) VALUES($1,$2,$3,lower($4),$5,$6,$7,$8) ON CONFLICT(channel_id,normalized_locator) DO UPDATE SET raw_locator=COALESCE(NULLIF(discord_candidates.raw_locator,''),excluded.raw_locator),locator_type=excluded.locator_type,source_surface=COALESCE(discord_candidates.source_surface,excluded.source_surface),source_url=COALESCE(discord_candidates.source_url,excluded.source_url),source_observations=COALESCE((SELECT jsonb_agg(DISTINCT observation) FROM jsonb_array_elements(discord_candidates.source_observations||excluded.source_observations) observation),'[]'::jsonb)`,[channelId,candidate.candidateId,candidate.rawLocator||'',candidate.resolvedLocator||candidate.rawLocator||'',candidate.locatorType||'UNKNOWN',candidate.sourceSurface||null,candidate.sourceUrl||null,JSON.stringify(candidate.observations||[{sourceSurface:candidate.sourceSurface,sourceUrl:candidate.sourceUrl,rawLocator:candidate.rawLocator}])]);}}
export async function selectDiscordCandidate(channelId:string,candidateId:string):Promise<void>{const db=await getDb();await db.query(`UPDATE discord_candidates SET selected=(candidate_id=$2) WHERE channel_id=$1`,[channelId,candidateId]);}
/** Explicit recovery audit row (P3 item 12): candidates recovered from cache
 * or historical evidence re-enter the normal admission path; this records
 * that the recovery happened. Best-effort by callers. */
export async function recordDiscoveryRecoveryAudit(input:{channelId:string;source:'CACHE'|'HISTORICAL';siteIdentity?:string|null;candidateIds:string[];detail?:string}):Promise<void>{
  const ids=[...(input.candidateIds||[])].filter(id=>typeof id==='string'&&!!id);
  if(!input.channelId)return;
  const db=await getDb();
  await db.query(`INSERT INTO discovery_recovery_audit(channel_id,source,site_identity,candidate_ids,candidate_count,detail) VALUES($1,$2,$3,$4::jsonb,$5,$6)`,[input.channelId,input.source==='HISTORICAL'?'HISTORICAL':'CACHE',input.siteIdentity||null,JSON.stringify(ids),ids.length,input.detail||'']);
}
/** LEGACY_UNCLASSIFIED visibility (P3 item 12): channels that never had a
 * discovery pass at all (no inspection trail, no candidate evidence, default
 * discovery state) are distinguishable from channels that were inspected and
 * cleanly found nothing. */
export async function countLegacyUnclassifiedChannels():Promise<number>{
  const db=await getDb();
  const res=await db.query(`SELECT COUNT(*)::int count FROM channels c WHERE c.discord_discovery_status='NOT_DISCOVERED' AND c.discord_validation_status='NOT_STARTED' AND (c.inspection_trail IS NULL OR c.inspection_trail::text IN ('[]','null')) AND NOT EXISTS(SELECT 1 FROM discord_candidates dc WHERE dc.channel_id=c.channel_id)`);
  return Number(res.rows[0]?.count||0);
}
export interface OrphanDiscordCandidateRow{candidateId:string;rawLocator:string;normalizedLocator:string;locatorType:string;sourceSurface:string|null;sourceUrl:string|null;observations:Array<unknown>;canonicalCode:string|null;discoveredAt:string;}
/** Candidates persisted (crash-safe ordering) but never processed by a claim:
 * the row exists while no validation attempt ever ran. These are invisible to
 * every discovery report today; the drain path (E6) re-admits them through the
 * normal global claim so a discovery cannot be permanently stranded. */
export async function listOrphanDiscordCandidates(channelId:string,limit=5,offset=0):Promise<OrphanDiscordCandidateRow[]>{
  if(!channelId)return[];
  const db=await getDb();
  const res=await db.query(
    `SELECT candidate_id,raw_locator,normalized_locator,locator_type,source_surface,source_url,source_observations,discovered_at,lower(split_part(regexp_replace(regexp_replace(normalized_locator, '[?#].*$', ''), '^(https?://)?(discord\.gg|discord\.com/invite|discord\.app/invite|discordapp\.com/invite|discord\.(me|io)|dsc\.gg)/+', ''), '/', 1)) AS canonical_code FROM discord_candidates WHERE channel_id=$1 AND candidate_status='DISCOVERED' AND validation_status='NOT_STARTED' AND selected IS NOT TRUE ORDER BY discovered_at ASC,candidate_id ASC LIMIT $2 OFFSET $3`,
    [channelId,Math.min(Math.max(limit,1),100),Math.max(0,Math.trunc(offset)||0)]);
  return res.rows.map(row=>({candidateId:row.candidate_id,rawLocator:row.raw_locator,normalizedLocator:row.normalized_locator,locatorType:row.locator_type||'UNKNOWN',sourceSurface:row.source_surface||null,sourceUrl:row.source_url||null,observations:Array.isArray(row.source_observations)?row.source_observations:[],canonicalCode:row.canonical_code||null,discoveredAt:new Date(row.discovered_at).toISOString()}));
}
/** Removes orphan rows (same predicate as listOrphanDiscordCandidates) by exact
 * candidate id. Used only when the global claim proves the code belongs to
 * another channel: the orphan can never be validated here, so it is residue
 * rather than a candidate. */
export async function deleteOrphanDiscordCandidates(channelId:string,candidateIds:string[]):Promise<number>{
  const ids=[...new Set((candidateIds||[]).filter(id=>typeof id==='string'&&!!id))];
  if(!ids.length||!channelId)return 0;
  const db=await getDb();
  const res=await db.query(`DELETE FROM discord_candidates WHERE channel_id=$1 AND candidate_id=ANY($2::text[]) AND candidate_status='DISCOVERED' AND validation_status='NOT_STARTED'`,[channelId,ids]);
  return res.rowCount||0;
}
export async function appendDiscordCheckAttempts(channelId:string,inviteLocator:string,semanticStatus:string,attempts:Array<{attemptNumber:number;operationalOutcome:string;retryable:boolean;httpStatus?:number;providerErrorClass?:string;providerErrorCode?:number;responseContentType?:string;reason:string;checkedAt:string}>,candidate:DiscordAttemptCandidate={}):Promise<void>{const db=await getDb();for(const attempt of attempts)await db.query(`INSERT INTO discord_check_attempts(attempt_key,channel_id,invite_locator,semantic_status,operational_outcome,retryable,attempt_number,http_status,provider_error_class,reason,provenance,policy_version,checked_at,candidate_id,raw_locator,locator_type,resolved_locator,source_surface,source_url,response_content_type,provider_error_code) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,'discord-check-policy-v2',$12,$13,$14,$15,$16,$17,$18,$19,$20) ON CONFLICT(attempt_key) DO NOTHING`,[`${channelId}:${candidate.candidateId||inviteLocator}:${attempt.checkedAt}:${attempt.attemptNumber}`,channelId,inviteLocator,semanticStatus,attempt.operationalOutcome,attempt.retryable,attempt.attemptNumber,attempt.httpStatus||null,attempt.providerErrorClass||null,attempt.reason,JSON.stringify({provider:'discord',operation:'invite-lookup',candidateLocatorPreserved:true}),attempt.checkedAt,candidate.candidateId||null,candidate.rawLocator||null,candidate.locatorType||null,candidate.resolvedLocator||inviteLocator,candidate.sourceSurface||null,candidate.sourceUrl||null,attempt.responseContentType||null,attempt.providerErrorCode||null]);}
export async function countDiscordInvalidObservations(channelId:string,candidateId:string|undefined,inviteLocator:string):Promise<number>{const db=await getDb();const result=await db.query(`SELECT count(*)::int count FROM discord_check_attempts WHERE channel_id=$1 AND (candidate_id=$2 OR (candidate_id IS NULL AND invite_locator=$3)) AND operational_outcome IN('INVALID_OBSERVED','CONFIRMED_INVALID')`,[channelId,candidateId||null,inviteLocator]);return Number(result.rows[0]?.count||0);}
/**
 * Durable observations of the bounded unexpected-404 Discord failure class
 * (PROVIDER_FAILURE with HTTP 404 that is not the known unknown-invite code
 * 10006, e.g. provider error code 50270). The validator uses this count to
 * classify the lookup terminal after a bounded number of observations instead
 * of looping RETRY_PENDING forever.
 */
export async function countDiscordProviderFailureObservations(channelId:string,candidateId:string|undefined,inviteLocator:string):Promise<number>{const db=await getDb();const result=await db.query(`SELECT count(*)::int count FROM discord_check_attempts WHERE channel_id=$1 AND (candidate_id=$2 OR (candidate_id IS NULL AND invite_locator=$3)) AND operational_outcome='PROVIDER_FAILURE' AND http_status=404`,[channelId,candidateId||null,inviteLocator]);return Number(result.rows[0]?.count||0);}
export async function appendExternalAcquisitionObservations(channelId:string,observations:Array<{requestedUrl:string;finalUrl?:string;wrapperUrl?:string;surface:string;required:boolean;outcome:string;retryable:boolean;httpStatus?:number;failureClass?:string;detail:string;observedAt:string;telemetry?:CrawlerTelemetry;staticTerminalNotFound?:boolean;staticTerminalNotFoundReason?:string;relevanceTier?:unknown;relevanceReason?:unknown;workLeaseToken?:string;retryAt?:string|number}>,attribution?:AcquisitionAttribution):Promise<void>{
  // Additive provenance only: the lane attribution is sanitized/bounded and
  // persisted under a distinct key. Historical rows are never rewritten and
  // absent attribution keeps the exact legacy provenance shape.
  const laneAttribution=sanitizeAcquisitionAttribution(attribution);
  const db=await getDb();
  for(const [index,observation] of observations.entries()){
    const telemetry=safeCrawlerTelemetry(observation.telemetry);
    const telemetryWithAttribution=telemetry&&laneAttribution?{...telemetry,acquisitionLane:laneAttribution.lane,...(laneAttribution.jobType?{acquisitionJobType:laneAttribution.jobType}:{}),...(laneAttribution.slicePass!==undefined?{acquisitionSlicePass:laneAttribution.slicePass}:{}),...(laneAttribution.workRemaining!==undefined?{acquisitionWorkRemaining:laneAttribution.workRemaining}:{})}:telemetry;
    const staticTerminalNotFound=observation.staticTerminalNotFound===true;
    const relevanceTier=typeof (observation as {relevanceTier?:unknown}).relevanceTier==='string'?(observation as {relevanceTier:string}).relevanceTier:undefined;
    const relevanceReason=typeof (observation as {relevanceReason?:unknown}).relevanceReason==='string'?(observation as {relevanceReason:string}).relevanceReason:undefined;
    await db.query(`INSERT INTO external_acquisition_observations(observation_key,channel_id,requested_url,final_url,outcome,retryable,http_status,failure_class,detail,provenance,policy_version,observed_at) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,'external-community-acquisition-v2',$11) ON CONFLICT(observation_key) DO NOTHING`,[`${channelId}:${observation.observedAt}:${index}:${observation.requestedUrl}`,channelId,observation.requestedUrl,observation.finalUrl||null,observation.outcome,observation.retryable,observation.httpStatus||null,observation.failureClass||null,observation.detail,JSON.stringify({provider:'external-link',boundedDepth:2,surface:observation.surface,required:observation.required,wrapperUrl:observation.wrapperUrl||null,...(laneAttribution?{acquisitionAttribution:laneAttribution}:{}),...(telemetryWithAttribution?{crawlerTelemetry:telemetryWithAttribution}:{}),...(staticTerminalNotFound?{staticTerminalNotFound:true,staticTerminalNotFoundReason:observation.staticTerminalNotFoundReason||null}:{}),...(relevanceTier?{relevanceTier,relevanceReason:relevanceReason||null,relevancePolicyVersion:'acquisition-relevance-v1'}:{}),...(observation.workLeaseToken?{workLeaseToken:observation.workLeaseToken}:{}),...(observation.retryAt?{retryAt:clampPersistedRetryAt(observation.retryAt)}:{})}),observation.observedAt]);
  }
}
const PROVIDER_METRICS_CACHE_TTL_MS = 30_000;
const providerMetricsCache = createSingleFlightCache<any>({
  ttlMs: PROVIDER_METRICS_CACHE_TTL_MS,
});

/** Test-only reset for the provider operational metrics cache. */
export function resetProviderOperationalMetricsCacheForTests(): void {
  providerMetricsCache.reset();
}

export function normalizeProviderMetricsHours(hours = 24): number {
  return Math.min(Math.max(Number.isFinite(hours) ? Math.trunc(hours) : 24, 1), 720);
}

/**
 * Merge index-only PENDING depth rows across all job types with the full
 * runnable/deferred/age breakdown computed for ENRICH_CHANNEL (the only type
 * whose detailed latency fields QueueMonitor renders).
 */
export function mergeQueueLatencyRows(
  depthRows: Array<{ type: string; depth: number }>,
  enrichRows: Array<Record<string, unknown>>,
): Array<Record<string, unknown>> {
  const detailByType = new Map<string, Record<string, unknown>>();
  for (const row of enrichRows) {
    const type = String(row.type || '');
    if (type) detailByType.set(type, row);
  }
  const merged = depthRows.map((row) => {
    const detail = detailByType.get(row.type);
    if (detail) return detail;
    return {
      type: row.type,
      depth: Number(row.depth || 0),
      average_age_ms: null,
      oldest_age_ms: null,
    };
  });
  for (const [type, detail] of detailByType.entries()) {
    if (!depthRows.some((row) => row.type === type)) merged.push(detail);
  }
  return merged.sort((a, b) => String(a.type || '').localeCompare(String(b.type || '')));
}

export const PROVIDER_METRICS_QUEUE_DEPTHS_SQL = `SELECT type,COUNT(*)::int depth FROM jobs WHERE status='PENDING' GROUP BY type ORDER BY type`;
export const PROVIDER_METRICS_ENRICH_LATENCY_SQL = `SELECT type,COUNT(*)::int depth,COUNT(*) FILTER(WHERE run_after<=now())::int runnable_depth,COUNT(*) FILTER(WHERE run_after>now())::int deferred_depth,MIN(run_after) FILTER(WHERE run_after>now()) next_run_at,COALESCE(ROUND(AVG(EXTRACT(EPOCH FROM(now()-COALESCE(first_enqueued_at,created_at)))*1000)),0)::bigint average_age_ms,COALESCE(ROUND(MAX(EXTRACT(EPOCH FROM(now()-COALESCE(first_enqueued_at,created_at)))*1000)),0)::bigint oldest_age_ms,COUNT(*) FILTER (WHERE COALESCE(first_enqueued_at,created_at) < now()-interval '1 hour')::int age_over_1h,COUNT(*) FILTER (WHERE COALESCE(first_enqueued_at,created_at) < now()-interval '24 hours')::int age_over_24h FROM jobs WHERE status='PENDING' AND type='ENRICH_CHANNEL' GROUP BY type`;

export async function getProviderOperationalMetrics(hours=24):Promise<any>{
  const bounded=normalizeProviderMetricsHours(hours);
  return providerMetricsCache.getOrLoad(`hours:${bounded}`, async () => {
    const db=await getDb();
    const [summary,queueDepths,enrichLatency]=await Promise.all([
      // Retain retired 'groq' route/deferral handling solely for historical read-only metrics windows.
      runReadOnlyQueryWithTimeout(db,`SELECT provider,operation,CASE WHEN provider='gemini' THEN COALESCE(NULLIF(request_metadata->>'geminiRoute',''),'legacy') WHEN provider='groq' THEN COALESCE(NULLIF(request_metadata->>'groqRoute',''),'legacy') ELSE NULL END route,COUNT(*)::int calls,COUNT(*) FILTER(WHERE status='SUCCESS')::int successes,COUNT(*) FILTER(WHERE status='TIMEOUT')::int timeouts,COUNT(*) FILTER(WHERE status NOT IN('SUCCESS','TIMEOUT'))::int errors,ROUND(AVG(latency_ms))::int average_latency_ms,COALESCE(SUM(reserved_cost),0)::float reserved_cost,COALESCE(SUM(actual_cost),0)::float actual_cost FROM provider_call_events WHERE occurred_at>=now()-($1||' hours')::interval AND COALESCE(request_metadata->>'groqCooldownDeferral','') <> 'true' AND COALESCE(request_metadata->>'${GEMINI_FREE_COOLDOWN_DEFERRAL_METADATA_KEY}','') <> 'true' GROUP BY provider,operation,route ORDER BY provider,operation,route`,[String(bounded)],DEFAULT_DIAGNOSTICS_STATEMENT_TIMEOUT_MS),
      runReadOnlyQueryWithTimeout(db,PROVIDER_METRICS_QUEUE_DEPTHS_SQL,undefined,DEFAULT_DIAGNOSTICS_STATEMENT_TIMEOUT_MS),
      runReadOnlyQueryWithTimeout(db,PROVIDER_METRICS_ENRICH_LATENCY_SQL,undefined,DEFAULT_DIAGNOSTICS_STATEMENT_TIMEOUT_MS),
    ]);
    const queueLatency=mergeQueueLatencyRows(queueDepths.rows as Array<{ type: string; depth: number }>, enrichLatency.rows as Array<Record<string, unknown>>);
    const routeHealth=await import('./semanticRouteHealth')
      .then(module=>module.getSemanticRouteHealth(Date.now(), {
        query: (sql, values) => runReadOnlyQueryWithTimeout(db, sql, values, DEFAULT_DIAGNOSTICS_STATEMENT_TIMEOUT_MS).then(res => res.rows),
      }))
      .catch(()=>undefined);
    // Let deferral metric errors reject the loader so singleFlightCache serves
    // the previous complete snapshot as stale instead of caching undefined.
    const adjudicatorDeferrals=await getAdjudicatorDeferralMetrics();
    return {windowHours:bounded,policyVersion:'provider-resilience-v1',providers:summary.rows,queueLatency,routeHealth,adjudicatorDeferrals,alertThresholds:{timeoutRate:Number(process.env.PROVIDER_TIMEOUT_ALERT_RATE||'0.05'),errorRate:Number(process.env.PROVIDER_ERROR_ALERT_RATE||'0.10')},runbook:'docs/phase-2-provider-resilience.md'};
  });
}

/**
 * Durable operational view of precision-adjudicator deferrals. The ENRICH_CHANNEL
 * job row is the record: payload carries attempts, first deferral time and the
 * next retry timestamp, while run_after is the queue-enforced schedule.
 */
export async function getAdjudicatorDeferralMetrics(now:number=Date.now()):Promise<import('./evidenceEngine/adjudicatorRetryPolicy').AdjudicatorDeferralMetrics>{
  const policy=await import('./evidenceEngine/adjudicatorRetryPolicy');
  const db=await getDb();
  const [rows,resolved]=await Promise.all([
    runReadOnlyQueryWithTimeout(db,`SELECT payload->>'channelId' AS channel_id,
      COALESCE((payload->>'adjudicatorDeferralAttempts')::int,1) AS attempts,
      COALESCE(payload->>'adjudicatorDeferralReason',$1) AS reason,
      COALESCE(run_after,(payload->>'adjudicatorNextRetryAt')::timestamptz) AS next_retry_at,
      (payload->>'adjudicatorFirstDeferredAt')::timestamptz AS first_deferred_at
    FROM jobs
    WHERE type='ENRICH_CHANNEL' AND status IN ('PENDING','PROCESSING')
      AND payload->>'adjudicatorDeferralReason'=$1`,[policy.ADJUDICATOR_DEFERRAL_REASON],DEFAULT_DIAGNOSTICS_STATEMENT_TIMEOUT_MS),
    // Drive from jobs using idx_jobs_adjudicator_deferral_channel joined to
    // channels_pkey instead of parallel-seq-scanning all channels.
    runReadOnlyQueryWithTimeout(db,`SELECT COUNT(DISTINCT (j.payload->>'channelId'))::int AS count
    FROM jobs j
    JOIN channels c ON c.channel_id = (j.payload->>'channelId')
    WHERE j.payload->>'adjudicatorDeferralReason'=$1
      AND (j.payload->>'channelId') IS NOT NULL
      AND c.trading_status <> 'UNCERTAIN'`,[policy.ADJUDICATOR_DEFERRAL_REASON],DEFAULT_DIAGNOSTICS_STATEMENT_TIMEOUT_MS),
  ]);
  const summary=policy.summarizeAdjudicatorDeferrals(rows.rows.map((row:any)=>({
    channelId:String(row.channel_id||''),
    attempts:Number(row.attempts)||1,
    reason:String(row.reason||policy.ADJUDICATOR_DEFERRAL_REASON),
    nextRetryAt:row.next_retry_at?new Date(row.next_retry_at).getTime():now,
    firstDeferredAt:row.first_deferred_at?new Date(row.first_deferred_at).getTime():undefined,
  })),now);
  return {...summary,resolved:Number(resolved.rows[0]?.count)||summary.resolved};
}

export async function getCrawlerReliabilityMetrics(hours=24):Promise<any>{const db=await getDb();const bounded=Math.min(Math.max(Number(hours)||24,1),720);const [result,breakdown]=await Promise.all([db.query(`WITH observations AS (SELECT COALESCE(provenance->>'surface','UNKNOWN') AS surface,outcome,retryable,provenance->'crawlerTelemetry' AS telemetry FROM external_acquisition_observations WHERE observed_at>=now()-($1||' hours')::interval), grouped AS (SELECT surface,COUNT(*)::int observations,COUNT(*) FILTER(WHERE outcome='FOUND')::int found,COUNT(*) FILTER(WHERE outcome='INSPECTED_NO_MATCH')::int inspected_no_match,COUNT(*) FILTER(WHERE outcome IN('PARTIALLY_INSPECTED','ACQUISITION_FAILED'))::int incomplete_or_failed,COUNT(*) FILTER(WHERE retryable)::int retryable,COUNT(*) FILTER(WHERE telemetry IS NOT NULL)::int telemetry_observations,COALESCE(SUM(CASE WHEN telemetry->>'redirectsFollowed'~'^[0-9]+$' THEN (telemetry->>'redirectsFollowed')::int ELSE 0 END),0)::int redirects_followed,COALESCE(SUM(CASE WHEN telemetry->>'pagesInspected'~'^[0-9]+$' THEN (telemetry->>'pagesInspected')::int ELSE 0 END),0)::int pages_inspected,COUNT(*) FILTER(WHERE telemetry->>'budgetExhausted'='true')::int budget_exhausted,COALESCE(SUM(CASE WHEN telemetry->>'clicksStarted'~'^[0-9]+$' THEN (telemetry->>'clicksStarted')::int ELSE 0 END),0)::int clicks_started,COALESCE(SUM(CASE WHEN telemetry->>'clicksSucceeded'~'^[0-9]+$' THEN (telemetry->>'clicksSucceeded')::int ELSE 0 END),0)::int clicks_succeeded,COALESCE(SUM(CASE WHEN telemetry->>'clicksFailed'~'^[0-9]+$' THEN (telemetry->>'clicksFailed')::int ELSE 0 END),0)::int clicks_failed,COALESCE(SUM(CASE WHEN telemetry->>'requestsFailed'~'^[0-9]+$' THEN (telemetry->>'requestsFailed')::int ELSE 0 END),0)::int requests_failed,COALESCE(SUM(CASE WHEN telemetry->>'navigationTimeouts'~'^[0-9]+$' THEN (telemetry->>'navigationTimeouts')::int ELSE 0 END),0)::int navigation_timeouts,COALESCE(SUM(CASE WHEN telemetry->>'blockedRequests'~'^[0-9]+$' THEN (telemetry->>'blockedRequests')::int ELSE 0 END),0)::int blocked_requests,COALESCE(SUM(CASE WHEN telemetry->>'hostBackoffsApplied'~'^[0-9]+$' THEN (telemetry->>'hostBackoffsApplied')::int ELSE 0 END),0)::int host_backoffs_applied FROM observations GROUP BY surface) SELECT surface,observations,found,inspected_no_match,incomplete_or_failed,retryable,telemetry_observations,redirects_followed,pages_inspected,budget_exhausted,clicks_started,clicks_succeeded,clicks_failed,requests_failed,navigation_timeouts,blocked_requests,host_backoffs_applied FROM grouped ORDER BY surface`,[String(bounded)]),db.query(`SELECT COALESCE(provenance->>'surface','UNKNOWN') AS surface,COALESCE(provenance->>'required','false')='true' AS required,outcome,retryable,COALESCE(NULLIF(failure_class,''),'UNCLASSIFIED') AS failure_class,COUNT(*)::int observations,COALESCE(SUM(CASE WHEN provenance->'crawlerTelemetry'->>'requestsFailed'~'^[0-9]+$' THEN (provenance->'crawlerTelemetry'->>'requestsFailed')::int ELSE 0 END),0)::int requests_failed,COALESCE(SUM(CASE WHEN provenance->'crawlerTelemetry'->>'navigationTimeouts'~'^[0-9]+$' THEN (provenance->'crawlerTelemetry'->>'navigationTimeouts')::int ELSE 0 END),0)::int navigation_timeouts,COALESCE(SUM(CASE WHEN provenance->'crawlerTelemetry'->>'blockedRequests'~'^[0-9]+$' THEN (provenance->'crawlerTelemetry'->>'blockedRequests')::int ELSE 0 END),0)::int blocked_requests,COUNT(*) FILTER(WHERE provenance->'crawlerTelemetry'->>'budgetExhausted'='true')::int budget_exhausted FROM external_acquisition_observations WHERE observed_at>=now()-($1||' hours')::interval GROUP BY surface,required,outcome,retryable,failure_class ORDER BY surface,required,outcome,retryable,failure_class`,[String(bounded)])]);const totals=result.rows.reduce((acc,row)=>{for(const key of Object.keys(row).filter(key=>key!=='surface'))acc[key]=(acc[key]||0)+Number(row[key]||0);return acc;},{surface:'ALL'} as Record<string,unknown>);return {windowHours:bounded,policyVersion:'external-community-acquisition-v2',surfaces:result.rows,totals,outcomeBreakdown:breakdown.rows};}

export async function appendValidationRun(run:{id:string;kind:ValidationKind;environment:string;status:ValidationStatus;policyVersion?:string;datasetVersion?:string;artifactChecksum:string;summary:unknown;startedAt:string;completedAt:string}):Promise<void>{validateLedgerInput(run);const db=await getDb();await db.query(`INSERT INTO validation_runs(id,kind,environment,status,policy_version,dataset_version,artifact_checksum,summary,started_at,completed_at) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) ON CONFLICT(id) DO NOTHING`,[run.id,run.kind,run.environment,run.status,run.policyVersion||null,run.datasetVersion||null,run.artifactChecksum,JSON.stringify(run.summary),run.startedAt,run.completedAt]);}
export async function getValidationRuns(limit=100):Promise<any[]>{const db=await getDb();const res=await db.query(`SELECT id,kind,environment,status,policy_version,dataset_version,artifact_checksum,summary,started_at,completed_at,created_at FROM validation_runs ORDER BY created_at DESC LIMIT $1`,[Math.min(Math.max(limit,1),500)]);return res.rows;}

type EventClient={query:(sql:string,values?:any[])=>Promise<any>};
export interface MeasurementLineage {eventKey:string;subjectType:string;subjectId:string;eventType:string;sourceEventKey?:string;queryId?:number;queryRunId?:string;jobId?:string;country?:string;retrievalLane?:string;eventTime?:string;payload:Record<string,unknown>}
async function appendDecisionWith(client:EventClient,event:MeasurementLineage):Promise<void>{assertMinimalPayload(event.payload);await client.query(`INSERT INTO decision_events(event_key,subject_type,subject_id,event_type,event_version,source_event_key,query_id,query_run_id,job_id,country,retrieval_lane,policy_version,feature_version,event_time,payload) VALUES($1,$2,$3,$4,1,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14) ON CONFLICT(event_key) DO NOTHING`,[event.eventKey,event.subjectType,event.subjectId,event.eventType,event.sourceEventKey||null,event.queryId||null,event.queryRunId||null,event.jobId||null,event.country||null,event.retrievalLane||null,REPLAY_POLICY_VERSION,REPLAY_FEATURE_VERSION,event.eventTime||new Date().toISOString(),JSON.stringify(event.payload)]);}
async function appendOutcomeWith(client:EventClient,event:MeasurementLineage&{eventType:OutcomeEventType;verificationStatus:VerificationStatus}):Promise<void>{assertMinimalPayload(event.payload);await client.query(`INSERT INTO outcome_events(event_key,subject_type,subject_id,event_type,event_version,source_event_key,query_id,query_run_id,job_id,country,retrieval_lane,verification_status,policy_version,feature_version,event_time,payload) VALUES($1,$2,$3,$4,1,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15) ON CONFLICT(event_key) DO NOTHING`,[event.eventKey,event.subjectType,event.subjectId,event.eventType,event.sourceEventKey||null,event.queryId||null,event.queryRunId||null,event.jobId||null,event.country||null,event.retrievalLane||null,event.verificationStatus,REPLAY_POLICY_VERSION,REPLAY_FEATURE_VERSION,event.eventTime||new Date().toISOString(),JSON.stringify(event.payload)]);}
export async function appendDecisionEvent(event:MeasurementLineage):Promise<void>{return appendDecisionWith(await getDb(),event);}
export async function appendOutcomeEvent(event:MeasurementLineage&{eventType:OutcomeEventType;verificationStatus:VerificationStatus}):Promise<void>{return appendOutcomeWith(await getDb(),event);}

/** Authorized report only; it is read-only and never invokes a provider. Legacy aggregates remain authoritative. */
export async function getReplayReport(from:string,to:string,tolerance=0):Promise<any>{
  const start=new Date(from),end=new Date(to);if(!Number.isFinite(start.getTime())||!Number.isFinite(end.getTime())||end<start)throw new Error('Replay window is invalid.');
  const db=await getDb();const [events,legacy]=await Promise.all([
    db.query(`SELECT event_key,subject_id,event_type,verification_status,event_time,recorded_at,country,retrieval_lane,payload FROM outcome_events WHERE event_time >= $1 AND event_time < $2 ORDER BY recorded_at,event_key`,[start.toISOString(),end.toISOString()]),
    db.query(`SELECT COALESCE(SUM(raw_results),0)::int "rawResults",COALESCE(SUM(distinct_results),0)::int "distinctResults",COALESCE(SUM(duplicate_results),0)::int "duplicateResults",COALESCE(SUM(known_channels),0)::int "knownChannels",COALESCE(SUM(new_channels),0)::int "newChannels",COALESCE(SUM(country_rejected),0)::int "countryRejected",COALESCE(SUM(non_trading),0)::int "nonTrading",COALESCE(SUM(uncertain),0)::int uncertain,COALESCE(SUM(needs_review),0)::int "needsReview",COALESCE(SUM(trading_confirmed),0)::int "tradingConfirmed",COALESCE(SUM(unique_channels),0)::int "uniqueChannels",COALESCE(SUM(quality_channels),0)::int "qualityChannels",COALESCE(SUM(communities_discovered),0)::int "communitiesDiscovered",COALESCE(SUM(quota_used),0)::int "quotaUsed" FROM query_runs WHERE status='COMPLETED' AND completed_at >= $1 AND completed_at < $2`,[start.toISOString(),end.toISOString()])
  ]);
  const replayed=replayFunnel(events.rows.map((r:any)=>({eventKey:r.event_key,subjectId:r.subject_id,eventType:r.event_type,verificationStatus:r.verification_status,eventTime:iso(r.event_time)!,recordedAt:iso(r.recorded_at)!,country:r.country,retrievalLane:r.retrieval_lane,payload:parseJson(r.payload,{})})));
  return {mode:'SHADOW',authoritativeSource:'legacy-query-aggregates',networkAccess:false,policyVersion:REPLAY_POLICY_VERSION,featureVersion:REPLAY_FEATURE_VERSION,window:{from:start.toISOString(),to:end.toISOString()},replay:replayed,reconciliation:compareMetrics(replayed.totals,legacy.rows[0] as FunnelMetrics,tolerance)};
}

function parseJson<T>(value: any, fallback: T): T {
  if (value == null) return fallback;
  if (typeof value === 'string') {
    try { return JSON.parse(value); } catch { return fallback; }
  }
  return value as T;
}

function iso(value: any): string | null {
  if (!value) return null;
  if (value instanceof Date) return value.toISOString();
  return new Date(value).toString() === 'Invalid Date' ? String(value) : new Date(value).toISOString();
}

function normalizeQueryText(value: string): string {
  return value.normalize('NFKC').trim().replace(/\s+/g, ' ').toLocaleLowerCase('en');
}

/**
 * Migration 157 adopts an index that production already has. If the index is
 * absent on a populated database, build it concurrently before the
 * transactional migration loop runs. CREATE INDEX CONCURRENTLY cannot run
 * inside a transaction, and this call happens before the loop's BEGIN.
 */
async function ensureJobsChannelPayloadIndex(client: { query: (text: string, values?: unknown[]) => Promise<{ rows: any[]; rowCount?: number | null }> }): Promise<void> {
  // A failed concurrent build can leave an invalid/not-ready catalog entry.
  // It cannot serve queries, so never treat mere name existence as success.
  const index = await client.query(`
    SELECT c.oid, i.indisvalid, i.indisready
      FROM pg_class c
      JOIN pg_index i ON i.indexrelid = c.oid
     WHERE c.oid = to_regclass('public.idx_jobs_channel_payload')
  `);
  const existing = index.rows[0];
  if (existing?.indisvalid && existing?.indisready) return;
  if (existing?.oid) {
    // The invalid index is unusable; drop it concurrently (outside the
    // migration transaction) and rebuild below when the table is populated.
    await client.query(`DROP INDEX CONCURRENTLY IF EXISTS public.idx_jobs_channel_payload`);
  }
  const jobs = await client.query(`SELECT to_regclass('public.jobs') AS oid`);
  if (!jobs.rows[0]?.oid) return;
  const populated = await client.query(`SELECT EXISTS(SELECT 1 FROM public.jobs LIMIT 1) AS populated`);
  if (!populated.rows[0]?.populated) return;
  await client.query(`CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_jobs_channel_payload ON public.jobs USING btree (((payload ->> 'channelId'::text)))`);
}

/**
 * Migration 160 indexes the cap monitor's rolling job_attempts window. An
 * ordinary CREATE INDEX inside the transactional migration loop would block
 * attempt writes for the full build on a populated execution-history table.
 * Build it concurrently before the loop's BEGIN; migration 160 then only
 * adopts the completed index or verifies an empty table.
 */
async function ensureJobAttemptsFinishedErrorIndex(client: { query: (text: string, values?: unknown[]) => Promise<{ rows: any[]; rowCount?: number | null }> }): Promise<void> {
  const index = await client.query(`
    SELECT c.oid, i.indisvalid, i.indisready
      FROM pg_class c
      JOIN pg_index i ON i.indexrelid = c.oid
     WHERE c.oid = to_regclass('public.idx_job_attempts_finished_error')
  `);
  const existing = index.rows[0];
  if (existing?.indisvalid && existing?.indisready) return;
  if (existing?.oid) {
    await client.query(`DROP INDEX CONCURRENTLY IF EXISTS public.idx_job_attempts_finished_error`);
  }
  const attempts = await client.query(`SELECT to_regclass('public.job_attempts') AS oid`);
  if (!attempts.rows[0]?.oid) return;
  const populated = await client.query(`SELECT EXISTS(SELECT 1 FROM public.job_attempts LIMIT 1) AS populated`);
  if (!populated.rows[0]?.populated) return;
  await client.query(`CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_job_attempts_finished_error ON public.job_attempts (finished_at) WHERE error IS NOT NULL`);
}

/**
 * Migration 162 adds the queue clocks as nullable columns with defaults. This
 * helper fills historical rows in bounded batches after the migration
 * transaction commits, so the ACCESS EXCLUSIVE lock from ALTER TABLE is never
 * held across a table scan.
 *
 * first_enqueued_at uses the earliest durable evidence available:
 *   * created_at, which the legacy five-hour capacity lease may already have
 *     re-aged;
 *   * payload.retryObservedAt, which is not immutable and may describe a later
 *     retry, so it is only accepted when it precedes the other candidates;
 *   * the first job_attempts.started_at, a durable execution floor that
 *     survives queue re-aging.
 *
 * last_enqueued_at falls back to created_at because legacy rows carry no
 * separate enqueue/reopen event. Clock-v2 writes the real value on reopen;
 * until then, the most recent legacy queue activity is the best available
 * reconstruction. The helper is idempotent and safe to rerun on every boot.
 */
function phase0PayloadEpochMs(payload: unknown): number | null {
  let value: unknown = payload;
  if (typeof value === 'string') {
    try { value = JSON.parse(value); } catch { return null; }
  }
  if (!value || typeof value !== 'object') return null;
  const raw = (value as Record<string, unknown>).retryObservedAt;
  if (typeof raw !== 'string' || !raw.trim()) return null;
  const parsed = Date.parse(raw);
  return Number.isFinite(parsed) ? parsed : null;
}

export async function backfillPhase0JobClocks(
  client: { query: (text: string, values?: unknown[]) => Promise<{ rows: any[]; rowCount?: number | null }> },
  batchSize = 1_000,
): Promise<number> {
  const jobs = await client.query(`SELECT to_regclass('public.jobs') AS oid`);
  if (!jobs.rows[0]?.oid) return 0;
  const bounded = Math.max(1, Math.min(Math.floor(batchSize) || 1_000, 5_000));
  let cursor = '00000000-0000-0000-0000-000000000000';
  let total = 0;
  for (;;) {
    const batch = await client.query(
      `SELECT id, created_at, payload
         FROM public.jobs
        WHERE (first_enqueued_at IS NULL OR last_enqueued_at IS NULL)
          AND id >= $1::uuid
        ORDER BY id
        LIMIT $2`,
      [cursor, bounded],
    );
    if (!batch.rowCount) break;
    const ids = batch.rows.map(row => row.id);
    const attempts = await client.query(
      `SELECT job_id, MIN(started_at) AS started_at
         FROM public.job_attempts
        WHERE job_id = ANY($1::uuid[])
        GROUP BY job_id`,
      [ids],
    );
    const firstAttemptStart = new Map<string, number>();
    for (const row of attempts.rows) {
      const started = new Date(row.started_at).getTime();
      if (Number.isFinite(started)) firstAttemptStart.set(String(row.job_id), started);
    }
    const values: unknown[] = [];
    const tuples: string[] = [];
    for (const row of batch.rows) {
      const created = new Date(row.created_at).getTime();
      const fallback = Number.isFinite(created) ? created : Date.now();
      let first = fallback;
      const observed = phase0PayloadEpochMs(row.payload);
      if (observed !== null) first = Math.min(first, observed);
      const attempt = firstAttemptStart.get(String(row.id));
      if (attempt !== undefined) first = Math.min(first, attempt);
      const offset = values.length;
      values.push(row.id, new Date(first).toISOString(), new Date(fallback).toISOString());
      tuples.push(`($${offset + 1}::uuid,$${offset + 2}::timestamptz,$${offset + 3}::timestamptz)`);
    }
    await client.query(
      `UPDATE public.jobs j
          SET first_enqueued_at=COALESCE(j.first_enqueued_at,v.first_enqueued_at),
              last_enqueued_at=COALESCE(j.last_enqueued_at,v.last_enqueued_at)
         FROM (VALUES ${tuples.join(',')}) AS v(id,first_enqueued_at,last_enqueued_at)
        WHERE j.id=v.id`,
      values,
    );
    total += ids.length;
    cursor = String(batch.rows[batch.rows.length - 1].id);
    if (batch.rows.length < bounded) break;
  }
  if (total > 0) {
    console.log(JSON.stringify({ event: 'phase0_job_clock_backfill', processed: total, timestamp: new Date().toISOString() }));
  }
  return total;
}

/**
 * Expected structural definition for a hot-table index. PostgreSQL has no
 * built-in index-definition equality operator, so both the migration runner
 * and the SQL migrations verify the same catalog facts: target table, access
 * method, uniqueness, key/include attributes, ordered column/expression
 * definitions, and the full partial predicate. A same-named index with a
 * different definition cannot serve the intended query and is never adopted.
 */
export interface ExpectedConcurrentIndex {
  keyAttributes: number;
  columns: readonly string[];
  predicate: string | null;
  unique?: boolean;
  accessMethod?: string;
}

export function concurrentIndexDefinitionMatches(
  row: Record<string, any> | undefined,
  expected: ExpectedConcurrentIndex,
): boolean {
  if (!row || row.indisvalid !== true || row.indisready !== true || row.correct_table !== true) return false;
  const normalize = (value: unknown) => String(value ?? '').replace(/\s+/g, ' ').trim();
  const actualColumns = Array.isArray(row.columns) ? row.columns.map(normalize) : [];
  const expectedColumns = expected.columns.map(normalize);
  const expectedPredicate = expected.predicate === null ? null : normalize(expected.predicate);
  const actualPredicate = row.predicate == null ? null : normalize(row.predicate);
  return row.indisunique === Boolean(expected.unique)
    && normalize(row.amname) === normalize(expected.accessMethod || 'btree')
    && Number(row.indnkeyatts) === expected.keyAttributes
    && Number(row.indnatts) === expectedColumns.length
    && actualColumns.length === expectedColumns.length
    && actualColumns.every((column, index) => column === expectedColumns[index])
    && actualPredicate === expectedPredicate;
}

export async function loadConcurrentIndexState(
  client: { query: (text: string, values?: unknown[]) => Promise<{ rows: any[] }> },
  name: string,
  table: string,
): Promise<Record<string, any> | undefined> {
  const index = await client.query(`
    SELECT c.oid, i.indisvalid, i.indisready, i.indisunique,
           i.indnatts, i.indnkeyatts, am.amname,
           CASE WHEN i.indrelid = to_regclass($2) THEN true ELSE false END AS correct_table,
           pg_get_expr(i.indpred, i.indrelid) AS predicate,
           ARRAY(
             SELECT pg_get_indexdef(i.indexrelid, k, true)
               FROM generate_series(1, i.indnatts) AS k
              ORDER BY k
           ) AS columns
      FROM pg_class c
      JOIN pg_index i ON i.indexrelid = c.oid
      JOIN pg_am am ON am.oid = c.relam
     WHERE c.oid = to_regclass($1)
  `, [`public.${name}`, `public.${table}`]);
  return index.rows[0];
}

/**
 * Adopt or build one hot-table index concurrently. A failed concurrent build
 * can leave an invalid/not-ready catalog entry that cannot serve queries, and
 * a valid same-named index with different columns or predicate is equally
 * unusable; name existence alone is never treated as success. No populated
 * check is used: a writer can race the check, and CREATE INDEX CONCURRENTLY
 * is safe on both empty and populated tables.
 */
async function ensureConcurrentIndex(
  client: { query: (text: string, values?: unknown[]) => Promise<{ rows: any[]; rowCount?: number | null }> },
  name: string,
  table: string,
  createSql: string,
  expected: ExpectedConcurrentIndex,
): Promise<void> {
  const existing = await loadConcurrentIndexState(client, name, table);
  if (concurrentIndexDefinitionMatches(existing, expected)) return;
  if (existing?.oid) {
    await client.query(`DROP INDEX CONCURRENTLY IF EXISTS public.${name}`);
  }
  const target = await client.query(`SELECT to_regclass($1) AS oid`, [`public.${table}`]);
  if (!target.rows[0]?.oid) return;
  await client.query(createSql);
  const built = await loadConcurrentIndexState(client, name, table);
  if (!concurrentIndexDefinitionMatches(built, expected)) {
    throw new Error(`Index ${name} on public.${table} does not match its expected definition after concurrent build.`);
  }
}

/**
 * Migration 162 adds the immutable queue clocks and capacity-lease columns to
 * the populated jobs table. Its supporting indexes are built concurrently
 * after the transactional migration commits; building them inside the
 * migration would hold a write-blocking lock on every queue write.
 */
async function ensurePhase0JobClockIndexes(client: { query: (text: string, values?: unknown[]) => Promise<{ rows: any[]; rowCount?: number | null }> }): Promise<void> {
  const jobs = await client.query(`SELECT to_regclass('public.jobs') AS oid`);
  if (!jobs.rows[0]?.oid) return;
  const indexes = [
    {
      name: 'idx_jobs_phase0_backfill_pending',
      create: `CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_jobs_phase0_backfill_pending ON public.jobs (id) WHERE first_enqueued_at IS NULL OR last_enqueued_at IS NULL`,
    },
    {
      name: 'idx_jobs_pending_queue_age',
      create: `CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_jobs_pending_queue_age ON public.jobs (priority DESC, first_enqueued_at ASC) WHERE status='PENDING'`,
    },
    {
      name: 'idx_jobs_capacity_lease_pending',
      create: `CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_jobs_capacity_lease_pending ON public.jobs (capacity_lease_expires_at) WHERE status='PENDING' AND capacity_lease_expires_at IS NOT NULL`,
    },
  ];
  for (const index of indexes) {
    const existing = await client.query(`
      SELECT c.oid, i.indisvalid, i.indisready
        FROM pg_class c
        JOIN pg_index i ON i.indexrelid = c.oid
       WHERE c.oid = to_regclass('public.${index.name}')
    `);
    const row = existing.rows[0];
    if (row?.indisvalid && row?.indisready) continue;
    if (row?.oid) {
      await client.query(`DROP INDEX CONCURRENTLY IF EXISTS public.${index.name}`);
    }
    await client.query(index.create);
  }
}

/**
 * Migration 161 adds columns to existing hot tables (`query_runs`,
 * `terminology_observations`, `external_osint_observations`,
 * `autonomous_query_page_observations`). Building those indexes inside the
 * transactional migration loop would hold a SHARE lock and block writes for
 * the full build. The migration creates only indexes on new (empty) tables;
 * the hot-table indexes are adopted or built concurrently here, after the
 * migration transaction commits.
 */
async function ensureCdlHotTableIndexes(client: { query: (text: string, values?: unknown[]) => Promise<{ rows: any[]; rowCount?: number | null }> }): Promise<void> {
  const indexes = [
    {
      name: 'idx_term_obs_promotion',
      table: 'terminology_observations',
      create: `CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_term_obs_promotion ON public.terminology_observations(canonical_term_id, promotion_eligible)`,
    },
    {
      name: 'idx_term_obs_run_page',
      table: 'terminology_observations',
      create: `CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_term_obs_run_page ON public.terminology_observations(query_run_id, query_page_number) WHERE query_run_id IS NOT NULL`,
    },
    {
      name: 'idx_external_osint_surface_country',
      table: 'external_osint_observations',
      create: `CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_external_osint_surface_country ON public.external_osint_observations(country, canonical_concept, observed_at DESC)`,
    },
    {
      name: 'idx_autonomous_pages_economics',
      table: 'autonomous_query_page_observations',
      create: `CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_autonomous_pages_economics ON public.autonomous_query_page_observations(query_run_id, page_number, marginal_quality_creators)`,
    },
    {
      name: 'idx_query_runs_resume_pending',
      table: 'query_runs',
      create: `CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_query_runs_resume_pending ON public.query_runs(continuation_status, deferred_until, last_page_at) WHERE continuation_status IN ('RUNNING', 'DEFERRED_QUOTA', 'DEFERRED_TIME')`,
    },
    {
      name: 'idx_query_runs_country_source',
      table: 'query_runs',
      create: `CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_query_runs_country_source ON public.query_runs(country, source, completed_at DESC)`,
    },
    {
      name: 'idx_query_runs_continuation_segment',
      table: 'query_runs',
      create: `CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_query_runs_continuation_segment ON public.query_runs(continued_from_run_id) WHERE continued_from_run_id IS NOT NULL`,
    },
  ];
  for (const index of indexes) {
    // A failed concurrent build can leave an invalid/not-ready catalog entry
    // that cannot serve queries; treat name existence as insufficient.
    const existing = await client.query(`
      SELECT c.oid, i.indisvalid, i.indisready
        FROM pg_class c
        JOIN pg_index i ON i.indexrelid = c.oid
       WHERE c.oid = to_regclass('public.${index.name}')
    `);
    const row = existing.rows[0];
    if (row?.indisvalid && row?.indisready) continue;
    if (row?.oid) {
      await client.query(`DROP INDEX CONCURRENTLY IF EXISTS public.${index.name}`);
    }
    const table = await client.query(`SELECT to_regclass('public.${index.table}') AS oid`);
    if (!table.rows[0]?.oid) continue;
    await client.query(index.create);
  }
}

/**
 * Corpus candidate scoring joins occurrences by `normalized_span`. Without an
 * index that predicate is a full scan of the multi-million-row occurrence
 * table, which made a single SCORE_CANDIDATES job run for tens of minutes and
 * blocked the single corpus worker. Build it concurrently; migration 206 only
 * adopts a valid index or verifies an empty table.
 */
async function ensureCorpusOccurrenceIndexes(client: { query: (text: string, values?: unknown[]) => Promise<{ rows: any[]; rowCount?: number | null }> }): Promise<void> {
  const name = 'idx_corpus_occurrences_normalized';
  const existing = await client.query(`
    SELECT c.oid, i.indisvalid, i.indisready, i.indnatts, i.indpred IS NULL AS no_predicate,
           i.indexprs IS NULL AS no_expressions,
           CASE WHEN to_regclass('public.corpus_candidate_occurrences') IS NULL THEN false
                ELSE i.indrelid = to_regclass('public.corpus_candidate_occurrences') END AS correct_table,
           pg_get_indexdef(i.indexrelid) AS definition
      FROM pg_class c
      JOIN pg_index i ON i.indexrelid = c.oid
     WHERE c.oid = to_regclass('public.${name}')
  `);
  const row = existing.rows[0];
  const definition = String(row?.definition || '');
  const correct = row?.correct_table === true
    && Number(row?.indnatts) === 3
    && row?.no_predicate === true
    && row?.no_expressions === true
    && definition.includes('USING btree (normalized_span, document_id, start_offset)');
  if (row?.indisvalid && row?.indisready && correct) return;
  if (row?.oid) {
    await client.query(`DROP INDEX CONCURRENTLY IF EXISTS public.${name}`);
  }
  const target = await client.query(`SELECT to_regclass('public.corpus_candidate_occurrences') AS oid`);
  if (!target.rows[0]?.oid) return;
  // A B-tree entry above ~2.7 KB cannot be built. New extraction is capped at
  // 2048 bytes, but legacy rows must be checked before the concurrent build.
  const oversized = await client.query(`SELECT 1 FROM corpus_candidate_occurrences WHERE octet_length(normalized_span)>2704 LIMIT 1`);
  if (oversized.rowCount) {
    console.warn(JSON.stringify({
      event: 'corpus_scoring_index_blocked',
      reason: 'OVERSIZED_NORMALIZED_SPAN',
      timestamp: new Date().toISOString(),
    }));
    return;
  }
  await client.query(`CREATE INDEX CONCURRENTLY IF NOT EXISTS ${name} ON public.corpus_candidate_occurrences(normalized_span, document_id, start_offset)`);
}

/**
 * Migration 168 indexes the maintenance sweep's pending-classification
 * predicate. `channel_sightings` is a populated hot table, so the runner
 * builds the index concurrently before the transactional migration, which
 * only adopts a valid index or verifies an empty table.
 */
async function ensureClassificationSightingIndex(client: { query: (text: string, values?: unknown[]) => Promise<{ rows: any[]; rowCount?: number | null }> }): Promise<void> {
  const name = 'idx_channel_sightings_classification_pending';
  const existing = await client.query(`
    SELECT c.oid, i.indisvalid, i.indisready
      FROM pg_class c
      JOIN pg_index i ON i.indexrelid = c.oid
     WHERE c.oid = to_regclass('public.${name}')
  `);
  const row = existing.rows[0];
  if (row?.indisvalid && row?.indisready) return;
  if (row?.oid) {
    await client.query(`DROP INDEX CONCURRENTLY IF EXISTS public.${name}`);
  }
  const table = await client.query(`SELECT to_regclass('public.channel_sightings') AS oid`);
  if (!table.rows[0]?.oid) return;
  await client.query(`CREATE INDEX CONCURRENTLY IF NOT EXISTS ${name} ON public.channel_sightings (observed_at) WHERE funnel_outcome='CLASSIFICATION_PENDING'`);
}

/**
 * Migration 207 indexes only the active reservation slice. The table retains
 * millions of historical rows; without a partial index every quota
 * reservation sequentially scanned the whole table and every expiry sweep
 * rewrote it while holding the singleton tracker lock.
 */
async function ensureQuotaReservationActiveIndex(client: { query: (text: string, values?: unknown[]) => Promise<{ rows: any[]; rowCount?: number | null }> }): Promise<void> {
  const name = 'idx_quota_reservations_reserved_expiry';
  const existing = await client.query(`
    SELECT c.oid, i.indisvalid, i.indisready, i.indisunique,
           i.indpred IS NOT NULL AS has_predicate, i.indnatts, i.indnkeyatts,
           CASE WHEN to_regclass('public.quota_reservations') IS NULL THEN false
                ELSE i.indrelid = to_regclass('public.quota_reservations') END AS correct_table,
           pg_get_expr(i.indpred, i.indrelid) AS predicate,
           pg_get_indexdef(i.indexrelid) AS definition
      FROM pg_class c
      JOIN pg_index i ON i.indexrelid = c.oid
     WHERE c.oid = to_regclass('public.${name}')
  `);
  const row = existing.rows[0];
  const definition = String(row?.definition || '');
  const predicate = String(row?.predicate || '').replace(/[()]/g, '').replace(/\s+/g, ' ').trim();
  const correct = row?.correct_table === true
    && row?.indisunique === false
    && row?.has_predicate === true
    && Number(row?.indnatts) === 4
    && Number(row?.indnkeyatts) === 1
    && definition.includes('USING btree (expires_at)')
    && definition.includes('INCLUDE (units, operation_type, operation_id)')
    && predicate === "status = 'RESERVED'::text";
  if (row?.indisvalid && row?.indisready && correct) return;
  if (row?.oid) {
    await client.query(`DROP INDEX CONCURRENTLY IF EXISTS public.${name}`);
  }
  const target = await client.query(`SELECT to_regclass('public.quota_reservations') AS oid`);
  if (!target.rows[0]?.oid) return;
  await client.query(`CREATE INDEX CONCURRENTLY IF NOT EXISTS ${name} ON public.quota_reservations (expires_at) INCLUDE (units, operation_type, operation_id) WHERE status='RESERVED'`);
}

/**
 * Migration 208 indexes the seven-day consumed-quota aggregate used by
 * autonomous admission. Without it every reservation scans the full
 * historical reservation table before taking the tracker lock.
 */
async function ensureQuotaReservationConsumedIndex(client: { query: (text: string, values?: unknown[]) => Promise<{ rows: any[]; rowCount?: number | null }> }): Promise<void> {
  const name = 'idx_quota_reservations_consumed_recent';
  const existing = await client.query(`
    SELECT c.oid, i.indisvalid, i.indisready, i.indisunique,
           i.indpred IS NOT NULL AS has_predicate, i.indnatts, i.indnkeyatts,
           CASE WHEN to_regclass('public.quota_reservations') IS NULL THEN false
                ELSE i.indrelid = to_regclass('public.quota_reservations') END AS correct_table,
           pg_get_expr(i.indpred, i.indrelid) AS predicate,
           pg_get_indexdef(i.indexrelid) AS definition
      FROM pg_class c
      JOIN pg_index i ON i.indexrelid = c.oid
     WHERE c.oid = to_regclass('public.${name}')
  `);
  const row = existing.rows[0];
  const definition = String(row?.definition || '');
  const predicate = String(row?.predicate || '').replace(/[()]/g, '').replace(/\s+/g, ' ').trim();
  const correct = row?.correct_table === true
    && row?.indisunique === false
    && row?.has_predicate === true
    && Number(row?.indnatts) === 3
    && Number(row?.indnkeyatts) === 1
    && definition.includes('USING btree (reserved_at)')
    && definition.includes('INCLUDE (allocation, units)')
    && predicate === "status = 'CONSUMED'::text";
  if (row?.indisvalid && row?.indisready && correct) return;
  if (row?.oid) {
    await client.query(`DROP INDEX CONCURRENTLY IF EXISTS public.${name}`);
  }
  const target = await client.query(`SELECT to_regclass('public.quota_reservations') AS oid`);
  if (!target.rows[0]?.oid) return;
  await client.query(`CREATE INDEX CONCURRENTLY IF NOT EXISTS ${name} ON public.quota_reservations (reserved_at) INCLUDE (allocation, units) WHERE status='CONSUMED'`);
}

/** Provider-call ledger indexes used by the per-account capacity gate and the
 * query-run completion accounting. The local capacity-deferral echoes are
 * excluded from the Gemini/Groq indexes; otherwise a provider outage grows the
 * index with rows that can never answer a capacity question. */
const PROVIDER_EVENT_INDEXES = [
  {
    name: 'idx_provider_events_gemini_active_org_time',
    create: `CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_provider_events_gemini_active_org_time ON public.provider_call_events ((request_metadata->>'geminiOrg'), occurred_at DESC) WHERE provider='gemini' AND COALESCE(request_metadata->>'geminiCapacityDeferral','') <> 'true'`,
    keyCount: 2,
    keyDefinition: "USING btree (((request_metadata ->> 'geminiOrg'::text)), occurred_at DESC)",
    predicate: "((provider = 'gemini'::text) AND (COALESCE((request_metadata ->> 'geminiCapacityDeferral'::text), ''::text) <> 'true'::text))",
  },
  {
    name: 'idx_provider_events_groq_rate_org_time',
    create: `CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_provider_events_groq_rate_org_time ON public.provider_call_events ((request_metadata->>'groqOrg'), occurred_at DESC) WHERE provider='groq' AND status='RATE_LIMITED' AND COALESCE(request_metadata->>'groqCooldownDeferral','') <> 'true'`,
    keyCount: 2,
    keyDefinition: "USING btree (((request_metadata ->> 'groqOrg'::text)), occurred_at DESC)",
    predicate: "((provider = 'groq'::text) AND (status = 'RATE_LIMITED'::text) AND (COALESCE((request_metadata ->> 'groqCooldownDeferral'::text), ''::text) <> 'true'::text))",
  },
  {
    name: 'idx_provider_events_rate_provider_time',
    create: `CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_provider_events_rate_provider_time ON public.provider_call_events (provider, occurred_at DESC) WHERE status='RATE_LIMITED'`,
    keyCount: 2,
    keyDefinition: "USING btree (provider, occurred_at DESC)",
    predicate: "(status = 'RATE_LIMITED'::text)",
  },
  {
    name: 'idx_provider_events_run_id',
    create: `CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_provider_events_run_id ON public.provider_call_events (run_id, provider, operation, status) WHERE run_id IS NOT NULL`,
    keyCount: 4,
    keyDefinition: "USING btree (run_id, provider, operation, status)",
    predicate: "(run_id IS NOT NULL)",
  },
] as const;

export async function ensureProviderEventIndexes(client: { query: (text: string, values?: unknown[]) => Promise<{ rows: any[]; rowCount?: number | null }> }): Promise<void> {
  const target = await client.query(`SELECT to_regclass('public.provider_call_events') AS oid`);
  const tableOid = target.rows[0]?.oid;
  if (!tableOid) return;
  for (const index of PROVIDER_EVENT_INDEXES) {
    const existing = await client.query(`
      SELECT c.oid, i.indisvalid, i.indisready, i.indisunique, i.indnkeyatts,
             i.indpred IS NOT NULL AS has_predicate,
             CASE WHEN to_regclass('public.provider_call_events') IS NULL THEN false
                  ELSE i.indrelid = to_regclass('public.provider_call_events') END AS correct_table,
             pg_get_expr(i.indpred, i.indrelid) AS predicate,
             pg_get_indexdef(i.indexrelid) AS definition
        FROM pg_class c
        JOIN pg_index i ON i.indexrelid = c.oid
       WHERE c.oid = to_regclass('public.${index.name}')
    `);
    const row = existing.rows[0];
    const definition = String(row?.definition || '');
    const predicate = String(row?.predicate || '');
    const correct = row?.correct_table === true
      && row?.indisunique === false
      && row?.has_predicate === true
      && Number(row?.indnkeyatts) === index.keyCount
      && definition.includes(index.keyDefinition)
      && predicate === index.predicate;
    if (row?.indisvalid && row?.indisready && correct) continue;
    if (row?.oid) {
      await client.query(`DROP INDEX CONCURRENTLY IF EXISTS public.${index.name}`);
    }
    await client.query(index.create);
  }
}

/**
 * Migration 185 indexes the mature saturation sweep. Build both indexes
 * concurrently before the transactional migration loop; migration 185 only
 * adopts a valid index or verifies an empty table.
 */
async function ensureQuerySaturationIndexes(client: { query: (text: string, values?: unknown[]) => Promise<{ rows: any[]; rowCount?: number | null }> }): Promise<void> {
  await ensureConcurrentIndex(client, 'idx_query_runs_saturation_mature', 'query_runs',
    `CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_query_runs_saturation_mature ON public.query_runs(status, completed_at, query_id) WHERE query_id IS NOT NULL`,
    { keyAttributes: 3, columns: ['status', 'completed_at', 'query_id'], predicate: '(query_id IS NOT NULL)' },
  );
  await ensureConcurrentIndex(client, 'idx_channel_sightings_query_run_funnel', 'channel_sightings',
    `CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_channel_sightings_query_run_funnel ON public.channel_sightings(query_run_id, funnel_outcome)`,
    { keyAttributes: 2, columns: ['query_run_id', 'funnel_outcome'], predicate: null },
  );
}

/**
 * Migration 170 indexes the enrichment throughput window and the semantic
 * cache retention sweep. `jobs` is a hot queue table: a transactional build
 * would block inserts, claims, heartbeats, and completions for the duration.
 * Build every index concurrently before the loop's BEGIN; migration 170 then
 * only adopts a valid index or verifies an empty table.
 */
async function ensureAcquisitionReliabilityIndexes(client: { query: (text: string, values?: unknown[]) => Promise<{ rows: any[]; rowCount?: number | null }> }): Promise<void> {
  await ensureConcurrentIndex(client, 'idx_jobs_retry_fair_claim', 'jobs',
    `CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_jobs_retry_fair_claim ON public.jobs (priority DESC, updated_at ASC, id ASC) WHERE status='PENDING' AND type='RETRY_COMMUNITY_ACQUISITION'`,
    { keyAttributes: 3, columns: ['priority', 'updated_at', 'id'], predicate: "((status = 'PENDING'::text) AND (type = 'RETRY_COMMUNITY_ACQUISITION'::text))" },
  );
  await ensureConcurrentIndex(client, 'idx_jobs_retry_channel_active', 'jobs',
    `CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_jobs_retry_channel_active ON public.jobs ((payload->>'channelId')) WHERE type='RETRY_COMMUNITY_ACQUISITION' AND status IN ('PENDING','PROCESSING')`,
    { keyAttributes: 1, columns: ["(payload ->> 'channelId'::text)"], predicate: "((type = 'RETRY_COMMUNITY_ACQUISITION'::text) AND (status = ANY (ARRAY['PENDING'::text, 'PROCESSING'::text])))" },
  );
  await ensureConcurrentIndex(client, 'idx_community_url_state_claim_v2', 'community_acquisition_url_state',
    `CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_community_url_state_claim_v2 ON public.community_acquisition_url_state (channel_id, priority DESC, never_executed DESC, first_observed_at ASC, work_key) WHERE state='PENDING'`,
    { keyAttributes: 5, columns: ['channel_id', 'priority', 'never_executed', 'first_observed_at', 'work_key'], predicate: "(state = 'PENDING'::text)" },
  );
}

async function ensurePhase4ScaleIndexes(client: { query: (text: string, values?: unknown[]) => Promise<{ rows: any[]; rowCount?: number | null }> }): Promise<void> {
  await ensureConcurrentIndex(client,
    'idx_jobs_enrich_created_at',
    'jobs',
    `CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_jobs_enrich_created_at ON public.jobs (created_at) WHERE type='ENRICH_CHANNEL'`,
    { keyAttributes: 1, columns: ['created_at'], predicate: "(type = 'ENRICH_CHANNEL'::text)" },
  );
  await ensureConcurrentIndex(client,
    'idx_jobs_enrich_completed_at',
    'jobs',
    `CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_jobs_enrich_completed_at ON public.jobs (completed_at) WHERE type='ENRICH_CHANNEL' AND completed_at IS NOT NULL`,
    { keyAttributes: 1, columns: ['completed_at'], predicate: "((type = 'ENRICH_CHANNEL'::text) AND (completed_at IS NOT NULL))" },
  );
  await ensureConcurrentIndex(client,
    'idx_semantic_cache_retention',
    'semantic_classification_cache',
    `CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_semantic_cache_retention ON public.semantic_classification_cache ((COALESCE(last_hit_at, created_at)))`,
    { keyAttributes: 1, columns: ['COALESCE(last_hit_at, created_at)'], predicate: null },
  );
  // Migration 169 pre-created this index before the retention query was
  // finalized. Drop it concurrently so the migration transaction does not
  // hold a table lock for cleanup.
  await client.query(`DROP INDEX CONCURRENTLY IF EXISTS public.idx_semantic_cache_created_at`);
}

/**
 * Live search-run key index (migration 222): lets getActiveQueryRunQueryIds
 * collect live search page jobs once instead of rescanning the whole pending
 * queue per active run.
 */
async function ensureLiveSearchRunKeyIndex(client: { query: (text: string, values?: unknown[]) => Promise<{ rows: any[]; rowCount?: number | null }> }): Promise<void> {
  await ensureConcurrentIndex(client,
    'idx_jobs_live_search_run_keys',
    'jobs',
    `CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_jobs_live_search_run_keys ON public.jobs (split_part(idempotency_key, ':', 2), id) INCLUDE (idempotency_key) WHERE status IN ('PENDING','PROCESSING') AND idempotency_key LIKE 'search-run:%'`,
    {
      keyAttributes: 2,
      columns: ["split_part(idempotency_key, ':'::text, 2)", 'id', 'idempotency_key'],
      predicate: "((status = ANY (ARRAY['PENDING'::text, 'PROCESSING'::text])) AND (idempotency_key ~~ 'search-run:%'::text))",
    },
  );
}

/**
 * Active job channel/type partial index (migration 224): turns Stage 1
 * batched and per-channel active-job lookups into narrow index scans instead
 * of scanning all PENDING/PROCESSING rows.
 */
async function ensureActiveChannelTypeIndex(client: { query: (text: string, values?: unknown[]) => Promise<{ rows: any[]; rowCount?: number | null }> }): Promise<void> {
  await ensureConcurrentIndex(client,
    'idx_jobs_active_channel_type',
    'jobs',
    `CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_jobs_active_channel_type ON public.jobs ((payload->>'channelId'), type) WHERE status IN ('PENDING','PROCESSING') AND (payload->>'channelId') IS NOT NULL`,
    {
      keyAttributes: 2,
      columns: ["(payload ->> 'channelId'::text)", 'type'],
      predicate: "((status = ANY (ARRAY['PENDING'::text, 'PROCESSING'::text])) AND ((payload ->> 'channelId'::text) IS NOT NULL))",
    },
  );
}

/**
 * Adjudicator deferral channel index (migration 225): supports the reversed
 * getAdjudicatorDeferralMetrics resolved-count query without a Parallel Seq
 * Scan over channels.
 */
async function ensureJobsAdjudicatorDeferralIndex(client: { query: (text: string, values?: unknown[]) => Promise<{ rows: any[]; rowCount?: number | null }> }): Promise<void> {
  await ensureConcurrentIndex(client,
    'idx_jobs_adjudicator_deferral_channel',
    'jobs',
    `CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_jobs_adjudicator_deferral_channel ON public.jobs ((payload->>'channelId')) WHERE (payload->>'adjudicatorDeferralReason') IS NOT NULL AND (payload->>'channelId') IS NOT NULL`,
    {
      keyAttributes: 1,
      columns: ["(payload ->> 'channelId'::text)"],
      predicate: "(((payload ->> 'adjudicatorDeferralReason'::text) IS NOT NULL) AND ((payload ->> 'channelId'::text) IS NOT NULL))",
    },
  );
}

/**
 * Type-leading partial claim index (migration 226): supports claimNextJob
 * with ACQUISITION_JOB_CLOCK_V2_ENABLED=true without scanning past unrelated
 * higher-priority PENDING rows in idx_jobs_pending_queue_age.
 */
async function ensurePendingTypePriorityClockIndex(client: { query: (text: string, values?: unknown[]) => Promise<{ rows: any[]; rowCount?: number | null }> }): Promise<void> {
  const target = await client.query(`SELECT to_regclass('public.jobs')::oid AS oid`);
  if (!target.rows[0]?.oid) return;
  const hasClockCol = await client.query(
    `SELECT 1 FROM pg_attribute WHERE attrelid = $1 AND attname = 'first_enqueued_at' AND NOT attisdropped`,
    [target.rows[0].oid],
  );
  if (!hasClockCol.rowCount) return;
  const createSql = `CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_jobs_pending_type_priority_clock ON public.jobs (type, priority DESC, first_enqueued_at ASC) WHERE status = 'PENDING'`;
  const expected: ExpectedConcurrentIndex = {
    keyAttributes: 3,
    columns: ['type', 'priority', 'first_enqueued_at'],
    predicate: "(status = 'PENDING'::text)",
  };
  const directionOk = async (): Promise<boolean> => {
    const res = await client.query(`
      SELECT (i.indoption[1] & 1) AS p_desc, (i.indoption[2] & 3) AS c_opts
        FROM pg_class c
        JOIN pg_index i ON i.indexrelid = c.oid
       WHERE c.oid = to_regclass('public.idx_jobs_pending_type_priority_clock')
         AND i.indisvalid AND i.indisready
    `);
    return Number(res.rows[0]?.p_desc) === 1 && Number(res.rows[0]?.c_opts) === 0;
  };
  const existing = await loadConcurrentIndexState(client, 'idx_jobs_pending_type_priority_clock', 'jobs');
  if (existing?.oid && (!concurrentIndexDefinitionMatches(existing, expected) || !(await directionOk()))) {
    await client.query(`DROP INDEX CONCURRENTLY IF EXISTS public.idx_jobs_pending_type_priority_clock`);
  }
  await ensureConcurrentIndex(client, 'idx_jobs_pending_type_priority_clock', 'jobs', createSql, expected);
  if (!(await directionOk())) {
    throw new Error('Index idx_jobs_pending_type_priority_clock on public.jobs does not match expected (type, priority DESC, first_enqueued_at ASC) ordering after concurrent build.');
  }
}

/**
 * Time-window indexes on job_attempts (migration 227): allow PostgreSQL 18
 * BitmapOr over the existing 6-hour OR predicate in
 * enrichmentBacklogDiagnostics.ts without a UNION rewrite.
 */
async function ensureJobAttemptsTimeWindowIndexes(client: { query: (text: string, values?: unknown[]) => Promise<{ rows: any[]; rowCount?: number | null }> }): Promise<void> {
  const target = await client.query(`SELECT to_regclass('public.job_attempts')::oid AS oid`);
  if (!target.rows[0]?.oid) return;
  const cols = await client.query(
    `SELECT attname FROM pg_attribute WHERE attrelid = $1 AND attname IN ('started_at', 'finished_at') AND NOT attisdropped`,
    [target.rows[0].oid],
  );
  if ((cols.rowCount || 0) < 2) return;

  const specs: Array<{ name: string; createSql: string; expected: ExpectedConcurrentIndex }> = [
    {
      name: 'idx_job_attempts_started_at',
      createSql: `CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_job_attempts_started_at ON public.job_attempts (started_at)`,
      expected: {
        keyAttributes: 1,
        columns: ['started_at'],
        predicate: null,
      },
    },
    {
      name: 'idx_job_attempts_finished_at',
      createSql: `CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_job_attempts_finished_at ON public.job_attempts (finished_at) WHERE finished_at IS NOT NULL`,
      expected: {
        keyAttributes: 1,
        columns: ['finished_at'],
        predicate: '(finished_at IS NOT NULL)',
      },
    },
  ];

  for (const spec of specs) {
    const directionOk = async (): Promise<boolean> => {
      const res = await client.query(
        `SELECT (i.indoption[0] & 3) AS k1_opts
           FROM pg_class c
           JOIN pg_index i ON i.indexrelid = c.oid
          WHERE c.oid = to_regclass($1)
            AND i.indisvalid AND i.indisready`,
        [`public.${spec.name}`],
      );
      return Number(res.rows[0]?.k1_opts) === 0;
    };
    const existing = await loadConcurrentIndexState(client, spec.name, 'job_attempts');
    if (existing?.oid && (!concurrentIndexDefinitionMatches(existing, spec.expected) || !(await directionOk()))) {
      await client.query(`DROP INDEX CONCURRENTLY IF EXISTS public.${spec.name}`);
    }
    await ensureConcurrentIndex(client, spec.name, 'job_attempts', spec.createSql, spec.expected);
    if (!(await directionOk())) {
      throw new Error(`Index ${spec.name} on public.job_attempts does not match expected valid/ready ASC NULLS LAST definition after concurrent build.`);
    }
  }
}

/**
 * Pending/processing queue-listing index (migration 228): supports
 * loadQueueStatus()'s ORDER BY priority DESC, created_at ASC LIMIT 100 query
 * without Gather Merge + top-N heapsort over all active jobs.
 */
async function ensureActivePriorityCreatedIndex(client: { query: (text: string, values?: unknown[]) => Promise<{ rows: any[]; rowCount?: number | null }> }): Promise<void> {
  const target = await client.query(`SELECT to_regclass('public.jobs')::oid AS oid`);
  if (!target.rows[0]?.oid) return;
  const cols = await client.query(
    `SELECT attname FROM pg_attribute WHERE attrelid = $1 AND attname IN ('status', 'priority', 'created_at') AND NOT attisdropped`,
    [target.rows[0].oid],
  );
  if ((cols.rowCount || 0) < 3) return;
  const createSql = `CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_jobs_active_priority_created ON public.jobs (priority DESC, created_at ASC) WHERE status IN ('PENDING', 'PROCESSING')`;
  const expected: ExpectedConcurrentIndex = {
    keyAttributes: 2,
    columns: ['priority', 'created_at'],
    predicate: "(status = ANY (ARRAY['PENDING'::text, 'PROCESSING'::text]))",
  };
  const directionOk = async (): Promise<boolean> => {
    const res = await client.query(`
      SELECT (i.indoption[0] & 3) AS p_opts, (i.indoption[1] & 3) AS c_opts
        FROM pg_class c
        JOIN pg_index i ON i.indexrelid = c.oid
       WHERE c.oid = to_regclass('public.idx_jobs_active_priority_created')
         AND i.indisvalid AND i.indisready
    `);
    return Number(res.rows[0]?.p_opts) === 3 && Number(res.rows[0]?.c_opts) === 0;
  };
  const existing = await loadConcurrentIndexState(client, 'idx_jobs_active_priority_created', 'jobs');
  if (existing?.oid && (!concurrentIndexDefinitionMatches(existing, expected) || !(await directionOk()))) {
    await client.query(`DROP INDEX CONCURRENTLY IF EXISTS public.idx_jobs_active_priority_created`);
  }
  await ensureConcurrentIndex(client, 'idx_jobs_active_priority_created', 'jobs', createSql, expected);
  if (!(await directionOk())) {
    throw new Error('Index idx_jobs_active_priority_created on public.jobs does not match expected valid/ready (priority DESC NULLS FIRST, created_at ASC NULLS LAST) definition after concurrent build.');
  }
}

/**
 * Confirmed-sighting reward index (migration 223): the selector and reward
 * queries count distinct confirmed channels per run. The partial covering
 * predicate turns the per-run lookup into a tiny index; rows outside the
 * confirmed set are never indexed.
 */
async function ensureConfirmedSightingRewardIndex(client: { query: (text: string, values?: unknown[]) => Promise<{ rows: any[]; rowCount?: number | null }> }): Promise<void> {
  await ensureConcurrentIndex(client,
    'idx_channel_sightings_confirmed_reward',
    'channel_sightings',
    `CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_channel_sightings_confirmed_reward ON public.channel_sightings (query_run_id, channel_id) WHERE persisted AND NOT was_known AND country_outcome IN ('CONFIRMED','LIKELY') AND funnel_outcome='TRADING_CONFIRMED'`,
    {
      keyAttributes: 2,
      columns: ['query_run_id', 'channel_id'],
      predicate: "(persisted AND (NOT was_known) AND (country_outcome = ANY (ARRAY['CONFIRMED'::text, 'LIKELY'::text])) AND (funnel_outcome = 'TRADING_CONFIRMED'::text))",
    },
  );
}

/**
 * Migration 215: terminal-jobs retention index (built concurrently before the
 * transactional migration loop; the SQL migration only adopts/verifies).
 */
async function ensureTerminalJobsRetentionIndex(client: { query: (text: string, values?: unknown[]) => Promise<{ rows: any[]; rowCount?: number | null }> }): Promise<void> {
  await ensureConcurrentIndex(client,
    'idx_jobs_terminal_completed_at',
    'jobs',
    `CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_jobs_terminal_completed_at ON public.jobs ((COALESCE(completed_at, updated_at))) WHERE status IN ('COMPLETED','FAILED')`,
    { keyAttributes: 1, columns: ['COALESCE(completed_at, updated_at)'], predicate: "(status = ANY (ARRAY['COMPLETED'::text, 'FAILED'::text]))" },
  );
  // Child-side job_id indexes so the retention prune's RESTRICT-reference
  // exclusions are index lookups, not per-batch child-table scans.
  for (const [name, table] of [
    ['idx_query_runs_job_id', 'query_runs'],
    ['idx_ext_provider_runs_job', 'external_provider_runs'],
    ['idx_adapter_runs_job', 'acquisition_adapter_runs'],
    ['idx_disc_action_links_job', 'discovery_action_execution_links'],
    ['idx_evidence_outcomes_job', 'evidence_acquisition_outcomes'],
    ['idx_creator_playlist_links_job', 'creator_playlist_canary_execution_links'],
    ['idx_creator_featured_links_job', 'creator_featured_channel_canary_execution_links'],
    ['idx_terminology_assignments_job', 'terminology_assignments'],
    ['idx_decision_events_job', 'decision_events'],
    ['idx_outcome_events_job', 'outcome_events'],
    ['idx_discovery_nominations_job', 'discovery_nominations'],
    ['idx_classification_diagnostics_job', 'production_classification_diagnostics'],
  ] as const) {
    await ensureConcurrentIndex(client, name, table,
      `CREATE INDEX CONCURRENTLY IF NOT EXISTS ${name} ON public.${table} (job_id)`,
      { keyAttributes: 1, columns: ['job_id'], predicate: null });
  }
  await ensureConcurrentIndex(client, 'idx_frontier_actions_source_job', 'frontier_actions',
    `CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_frontier_actions_source_job ON public.frontier_actions (source_job_id)`,
    { keyAttributes: 1, columns: ['source_job_id'], predicate: null });
  await ensureConcurrentIndex(client, 'idx_frontier_action_attempts_source_job', 'frontier_action_attempts',
    `CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_frontier_action_attempts_source_job ON public.frontier_action_attempts (source_job_id)`,
    { keyAttributes: 1, columns: ['source_job_id'], predicate: null });
  await ensureConcurrentIndex(client, 'idx_research_shadow_failures_source_job', 'research_shadow_write_failures',
    `CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_research_shadow_failures_source_job ON public.research_shadow_write_failures (source_job_id)`,
    { keyAttributes: 1, columns: ['source_job_id'], predicate: null });
  await ensureConcurrentIndex(client, 'idx_candidate_staging_resolution_job', 'discovery_candidate_staging',
    `CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_candidate_staging_resolution_job ON public.discovery_candidate_staging (resolution_job_id)`,
    { keyAttributes: 1, columns: ['resolution_job_id'], predicate: null });
}

/**
 * Migration 214 indexes (adaptive discovery scheduler measurements + video
 * description cache lookups). Built concurrently before the transactional
 * migration loop; the migration itself only adopts or verifies.
 */
async function ensureSearchCapacityIndexes(client: { query: (text: string, values?: unknown[]) => Promise<{ rows: any[]; rowCount?: number | null }> }): Promise<void> {
  await ensureConcurrentIndex(client,
    'idx_jobs_search_completed_at',
    'jobs',
    `CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_jobs_search_completed_at ON public.jobs (completed_at) WHERE type='SEARCH_YOUTUBE' AND status='COMPLETED'`,
    { keyAttributes: 1, columns: ['completed_at'], predicate: "((type = 'SEARCH_YOUTUBE'::text) AND (status = 'COMPLETED'::text))" },
  );
  await ensureConcurrentIndex(client,
    'idx_jobs_pending_type',
    'jobs',
    `CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_jobs_pending_type ON public.jobs (type) WHERE status='PENDING'`,
    { keyAttributes: 1, columns: ['type'], predicate: "(status = 'PENDING'::text)" },
  );
  await ensureConcurrentIndex(client,
    'idx_evidence_docs_video_native',
    'evidence_documents',
    `CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_evidence_docs_video_native ON public.evidence_documents (channel_id, provider_native_id, observed_at DESC) WHERE document_type='VIDEO_DESCRIPTION'`,
    { keyAttributes: 3, columns: ['channel_id', 'provider_native_id', 'observed_at'], predicate: "(document_type = 'VIDEO_DESCRIPTION'::text)" },
  );
}

export async function runMigrations(): Promise<Array<{ version: number; name: string; applied_at: string }>> {
  const db = pool || new Pool({ connectionString: requireDatabaseUrl(), ssl: process.env.PGSSL === 'disable' ? false : process.env.NODE_ENV === 'production' ? { rejectUnauthorized: false } : undefined });
  const client = await db.connect();
  try {
    await client.query('SELECT pg_advisory_lock($1)', [MIGRATION_ADVISORY_LOCK]);
    // Least-privilege compatible: only attempt CREATE when the table is
    // genuinely absent (fresh database). An unconditional CREATE TABLE fails
    // for roles without schema CREATE even though every migration is already
    // applied — blocking paths that need no DDL. Behavior is otherwise
    // identical: existing databases skip straight to the version scan below.
    const migrationTable = await client.query(`SELECT to_regclass('schema_migrations') AS oid`);
    if (!migrationTable.rows[0]?.oid) {
      await client.query(`CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at TIMESTAMPTZ NOT NULL DEFAULT now())`);
    }
    // Migration 157 must never take a write-blocking build on a populated
    // jobs table. Ensure the index concurrently before the transactional
    // migration loop; the migration itself only adopts it or verifies an
    // empty table.
    const migration157 = await client.query('SELECT 1 FROM schema_migrations WHERE version=157');
    if (!migration157.rowCount) await ensureJobsChannelPayloadIndex(client);
    const migration160 = await client.query('SELECT 1 FROM schema_migrations WHERE version=160');
    if (!migration160.rowCount) await ensureJobAttemptsFinishedErrorIndex(client);
    const migration168 = await client.query('SELECT 1 FROM schema_migrations WHERE version=168');
    if (!migration168.rowCount) await ensureClassificationSightingIndex(client);
    // Migration 170 indexes the hot jobs queue. Build concurrently before the
    // transactional loop; the migration itself only adopts or verifies.
    const migration170 = await client.query('SELECT 1 FROM schema_migrations WHERE version=170');
    if (!migration170.rowCount) await ensurePhase4ScaleIndexes(client);
    // Self-healing: unlike one-time pre-builders, these hot-path indexes are
    // verified (and rebuilt if dropped/invalid) on every migration pass so
    // scheduler measurements and video-cache lookups cannot silently degrade.
    await ensureSearchCapacityIndexes(client);
    // Retention indexes follow the standard one-time pre-build pattern:
    // building a dozen concurrent indexes on every pass races parallel
    // migration runners on shared test databases (deadlock detected).
    const migration215 = await client.query('SELECT 1 FROM schema_migrations WHERE version=215');
    if (!migration215.rowCount) await ensureTerminalJobsRetentionIndex(client);
    const migration222 = await client.query('SELECT 1 FROM schema_migrations WHERE version=222');
    if (!migration222.rowCount) await ensureLiveSearchRunKeyIndex(client);
    const migration223 = await client.query('SELECT 1 FROM schema_migrations WHERE version=223');
    if (!migration223.rowCount) await ensureConfirmedSightingRewardIndex(client);
    const migration224 = await client.query('SELECT 1 FROM schema_migrations WHERE version=224');
    if (!migration224.rowCount) await ensureActiveChannelTypeIndex(client);
    const migration225 = await client.query('SELECT 1 FROM schema_migrations WHERE version=225');
    if (!migration225.rowCount) await ensureJobsAdjudicatorDeferralIndex(client);
    const migration226 = await client.query('SELECT 1 FROM schema_migrations WHERE version=226');
    if (!migration226.rowCount) await ensurePendingTypePriorityClockIndex(client);
    const migration227 = await client.query('SELECT 1 FROM schema_migrations WHERE version=227');
    if (!migration227.rowCount) await ensureJobAttemptsTimeWindowIndexes(client);
    const migration228 = await client.query('SELECT 1 FROM schema_migrations WHERE version=228');
    if (!migration228.rowCount) await ensureActivePriorityCreatedIndex(client);
    const migration185 = await client.query('SELECT 1 FROM schema_migrations WHERE version=185');
    if (!migration185.rowCount) await ensureQuerySaturationIndexes(client);
    const migration206 = await client.query('SELECT 1 FROM schema_migrations WHERE version=206');
    if (!migration206.rowCount) await ensureCorpusOccurrenceIndexes(client);
    const migration207 = await client.query('SELECT 1 FROM schema_migrations WHERE version=207');
    if (!migration207.rowCount) await ensureQuotaReservationActiveIndex(client);
    const migration208 = await client.query('SELECT 1 FROM schema_migrations WHERE version=208');
    if (!migration208.rowCount) await ensureQuotaReservationConsumedIndex(client);
    const migration209 = await client.query('SELECT 1 FROM schema_migrations WHERE version=209');
    if (!migration209.rowCount) await ensureProviderEventIndexes(client);
    const files = fs.readdirSync(MIGRATIONS_DIR).filter(f => f.endsWith('.sql')).sort();
    const versions=new Map<number,string>();
    for(const file of files){const version=Number(file.split('_')[0]);const previous=versions.get(version);if(previous)throw new Error(`Duplicate migration version ${version}: ${previous} and ${file}`);versions.set(version,file);}
    for (const file of files) {
      const version = Number(file.split('_')[0]);
      const exists = await client.query('SELECT 1 FROM schema_migrations WHERE version=$1', [version]);
      if (exists.rowCount) continue;
      // On pre-162 databases, the pre-loop call returned early because
      // first_enqueued_at did not exist yet. Migration 162 has committed by
      // this iteration, so build the index CONCURRENTLY before opening 226's
      // transaction.
      if (version === 226) {
        await ensurePendingTypePriorityClockIndex(client);
      }
      // Build migration 227's job_attempts indexes CONCURRENTLY after all
      // prior migrations (including 226 and job_attempts creation) commit.
      if (version === 227) {
        await ensureJobAttemptsTimeWindowIndexes(client);
      }
      // Build migration 228's active queue-listing index CONCURRENTLY after all
      // prior migrations (including 227 and jobs creation) commit.
      if (version === 228) {
        await ensureActivePriorityCreatedIndex(client);
      }
      const sql = fs.readFileSync(path.join(MIGRATIONS_DIR, file), 'utf8');
      await client.query('BEGIN');
      try {
        await client.query(sql);
        await client.query('INSERT INTO schema_migrations(version,name,applied_at) VALUES($1,$2,now())', [version, file]);
        await client.query('COMMIT');
      } catch (err) {
        await client.query('ROLLBACK');
        throw err;
      }
    }
    // The migration has committed by now, so CONCURRENTLY is legal. This is
    // idempotent and also repairs a build that failed on a previous boot.
    const corpusIndexMigration = await client.query('SELECT 1 FROM schema_migrations WHERE version=206');
    if (corpusIndexMigration.rowCount) await ensureCorpusOccurrenceIndexes(client);
    // Verify/repair the reservation index on every boot, not only before the
    // first adoption. A dropped or invalid index would otherwise restore the
    // historical-row scan that the tracker lock used to serialize behind.
    const quotaReservationIndexMigration = await client.query('SELECT 1 FROM schema_migrations WHERE version=207');
    if (quotaReservationIndexMigration.rowCount) await ensureQuotaReservationActiveIndex(client);
    const quotaReservationConsumedIndexMigration = await client.query('SELECT 1 FROM schema_migrations WHERE version=208');
    if (quotaReservationConsumedIndexMigration.rowCount) await ensureQuotaReservationConsumedIndex(client);
    const providerEventIndexMigration = await client.query('SELECT 1 FROM schema_migrations WHERE version=209');
    if (providerEventIndexMigration.rowCount) await ensureProviderEventIndexes(client);
    const cdlMigration = await client.query('SELECT 1 FROM schema_migrations WHERE version=161');
    if (cdlMigration.rowCount) await ensureCdlHotTableIndexes(client);
    const acquisitionReliabilityMigration = await client.query('SELECT 1 FROM schema_migrations WHERE version=178');
    if (acquisitionReliabilityMigration.rowCount) await ensureAcquisitionReliabilityIndexes(client);
    // Phase 0 queue/capacity indexes and the partial backfill index require
    // migration 162's columns. Build them concurrently first, then run the
    // idempotent historical clock backfill in bounded batches. The partial
    // index keeps later boots O(1) once every clock is populated.
    const phase0ClockMigration = await client.query('SELECT 1 FROM schema_migrations WHERE version=162');
    if (phase0ClockMigration.rowCount) {
      await ensurePhase0JobClockIndexes(client);
      await backfillPhase0JobClocks(client);
    }
    const res = await client.query('SELECT version,name,applied_at FROM schema_migrations ORDER BY version');
    return res.rows.map(r => ({ version: r.version, name: r.name, applied_at: iso(r.applied_at)! }));
  } finally {
    await client.query('SELECT pg_advisory_unlock($1)', [MIGRATION_ADVISORY_LOCK]).catch(() => undefined);
    client.release();
    if (!pool) await db.end();
  }
}

async function seedDefaults(): Promise<void> {
  const db = await getDbNoInit();
  for (const q of ['search_jobs', 'channel_processing', 'discord_validation', 'recheck']) {
    await db.query(`INSERT INTO queue_controls(queue_name,is_paused) VALUES($1,false) ON CONFLICT(queue_name) DO NOTHING`, [q]);
  }
  const today = new Date().toISOString().split('T')[0];
  await db.query(`INSERT INTO quota_tracker(id,units_used,daily_limit,last_reset) VALUES('youtube',0,10000,$1) ON CONFLICT(id) DO NOTHING`, [today]);
  for (const v of INITIAL_COUNTRY_VOCABULARIES) await seedCountryVocabularyIfMissing(v);
  const excl = await db.query('SELECT COUNT(*)::int AS count FROM excluded_countries');
  if (excl.rows[0].count === 0) {
    for (const e of INITIAL_EXCLUDED_COUNTRIES) await addExcludedCountry(e);
  }
  await db.query(`INSERT INTO scheduler_state(name,is_enabled,is_running) VALUES('autonomous_discovery',true,false) ON CONFLICT(name) DO NOTHING`);
}

async function getDbNoInit(): Promise<InstanceType<typeof Pool>> {
  if (!pool) throw new Error('PostgreSQL pool not initialized.');
  return pool;
}

export function rowToChannel(row: any): ChannelRecord {
  const channel: ChannelRecord = {
    channel_id: row.channel_id,
    channel_name: row.channel_name,
    youtube_url: row.youtube_url,
    country: row.country,
    country_status: row.country_status,
    scope_eligibility: row.scope_eligibility === 'IN_SCOPE' || row.scope_eligibility === 'OUT_OF_SCOPE' || row.scope_eligibility === 'UNRESOLVED' ? row.scope_eligibility : null,
    confidence_score: row.confidence_score || 0,
    discord_status: row.discord_status,
    discord_invite: row.discord_invite || null,
    discord_invite_first_validated_at: iso(row.discord_invite_first_validated_at),
    discord_invite_last_verified_at: iso(row.discord_invite_last_verified_at),
    discord_invite_revalidation_uncertain: hasRetainedLastKnownGoodDiscordInvite(row),
    scan_status: row.scan_status,
    scan_attempts: row.scan_attempts || 0,
    admitted_at: iso(row.admitted_at),
    admission_status: ['ADMITTED','ADMITTED_AMBIGUOUS','LEGACY_ADMITTED','LEGACY_HOLD'].includes(row.admission_status) ? row.admission_status : null,
    admission_decision_id: row.admission_decision_id || null,
    discovery_source: row.discovery_source,
    quota_origin: row.quota_origin === 'PROBE' ? 'PROBE' : 'NORMAL',
    first_seen: iso(row.first_seen) || new Date().toISOString(),
    last_checked: iso(row.last_checked),
    inspection_trail: parseJson(row.inspection_trail, []),
    subscriber_count: row.subscriber_count || undefined,
    channel_thumbnail_url: row.channel_thumbnail_url || undefined,
    quality_score: row.quality_score || 0,
    quality_breakdown: parseJson(row.quality_breakdown, undefined),
    trading_status: row.trading_status || 'UNCERTAIN',
    trading_confidence_score: row.trading_confidence_score || 0,
    trading_category: row.trading_category || 'General Trading',
    trading_relevance_breakdown: parseJson(row.trading_relevance_breakdown, undefined),
    country_metadata_status: row.country_metadata_status || 'NOT_REQUESTED',
    country_metadata_checked_at: iso(row.country_metadata_checked_at),
    public_about_status: row.public_about_status || 'NOT_ATTEMPTED',
    public_about_checked_at: iso(row.public_about_checked_at),
    public_about_attempts: Number(row.public_about_attempts || 0),
    latest_upload_at: iso(row.latest_upload_at),
    uploads_last_30_days: row.uploads_last_30_days || 0,
    uploads_last_90_days: row.uploads_last_90_days || 0,
    uploads_last_365_days: row.uploads_last_365_days || 0,
    activity_band: row.activity_band || 'UNKNOWN', activity_score: row.activity_score ?? 50,
    activity_observed_at: iso(row.activity_observed_at),
    discord_discovery_status: row.discord_discovery_status || 'NOT_DISCOVERED',
    discord_candidate_locator: row.discord_candidate_locator || null,
    discord_candidate_id:row.discord_candidate_id||null,discord_candidate_raw_locator:row.discord_candidate_raw_locator||null,discord_candidate_type:row.discord_candidate_type||null,
    discord_resolution_status:row.discord_resolution_status||'NOT_ATTEMPTED',discord_liveness_status:row.discord_liveness_status||'NOT_CHECKED',discord_relevance_status:row.discord_relevance_status||'NOT_CHECKED',discord_validation_status:row.discord_validation_status||'NOT_STARTED',
    discord_candidates: parseJson(row.discord_candidates, []),
    community_discovery_status: row.community_discovery_status === 'COMMUNITY_INDICATED_NO_INVITE' || row.community_discovery_status === 'PAID_COMMUNITY_INDICATED' ? row.community_discovery_status : 'NONE',
    community_intents: parseJson(row.community_intents, null),
    discord_duplicate_owner_channel_id: row.discord_duplicate_owner_channel_id || null,
    discord_selected_invite_conflict: row.discord_selected_invite_conflict === true || row.discord_selected_invite_conflict === 't',
    discord_duplicate_owner_channel_name: row.discord_duplicate_owner_channel_name || null,
    post_approval_job_status: row.post_approval_job_status || undefined,
    post_approval_job_error: row.post_approval_job_error || undefined,
    community_retry_job_status: row.community_retry_job_status || undefined,
    community_retry_job_attempts: row.community_retry_job_attempts == null ? undefined : Number(row.community_retry_job_attempts),
    community_retry_job_max_attempts: row.community_retry_job_max_attempts == null ? undefined : Number(row.community_retry_job_max_attempts),
    community_retry_job_run_after: iso(row.community_retry_job_run_after),
    community_retry_job_error: row.community_retry_job_error || undefined,
    community_retry_job_execution_count: row.community_retry_job_execution_count == null ? undefined : Number(row.community_retry_job_execution_count),
    community_retry_job_deferral_count: row.community_retry_job_deferral_count == null ? undefined : Number(row.community_retry_job_deferral_count),
    community_retry_job_executed_count: row.community_retry_job_executed_count == null ? undefined : Number(row.community_retry_job_executed_count),
    community_retry_job_last_execution_at: iso(row.community_retry_job_last_execution_at),
    community_retry_job_last_execution_status: row.community_retry_job_last_execution_status || undefined,
    community_retry_job_retry_reason: row.community_retry_job_retry_reason || undefined,
    community_retry_job_retry_code: row.community_retry_job_retry_code || undefined,
    community_retry_job_reconciliation_status: row.community_retry_job_reconciliation_status || undefined,
    community_retry_job_reconciliation_code: row.community_retry_job_reconciliation_code || undefined,
    community_retry_job_reconciliation_reason: row.community_retry_job_reconciliation_reason || undefined,
  };
  // Retry projection (PR #434 items 8-9, review fix 5-6): the durable retry
  // payload is historical evidence and is always preserved here — terminal or
  // completed retry information must remain available. Whether an *active*
  // retry banner/state is projected is determined separately via
  // isActiveCommunityRetry (scan FAILED/FAILED_PERMANENT or legitimate
  // intermediate ENRICHMENT_PENDING recovery state, AND validation
  // RETRY_PENDING, AND latest job PENDING/PROCESSING), so historical
  // COMPLETED/FAILED jobs can never masquerade as active.
  return channel;
}

/** Projects the P3 item 12 visibility class for listings that selected the
 * inspection trail and the channel's candidate count. Other row readers must
 * not call this without those fields; a missing count would misclassify a
 * candidate-bearing legacy row as never inspected. */
function rowToChannelWithDiscoveryVisibility(row: any): ChannelRecord {
  const channel = rowToChannel(row);
  const trail = Array.isArray(channel.inspection_trail) ? channel.inspection_trail : [];
  return {
    ...channel,
    discovery_visibility: classifyDiscoveryVisibility({
      discordDiscoveryStatus: channel.discord_discovery_status,
      discordValidationStatus: channel.discord_validation_status,
      inspectionTrailPresent: trail.length > 0,
      candidateCount: Number(row.candidate_count || 0),
    }),
  };
}

/**
 * Separately determines whether an active retry should be projected for a
 * channel (PR #434 item 8, review fixes 5-6). History in `rowToChannel` output
 * is preserved regardless; callers and UI use this to decide active banners.
 * ENRICHMENT_PENDING is included because governed recovery explicitly
 * reactivates channels to ENRICHMENT_PENDING + RETRY_PENDING while a fresh
 * PENDING recovery retry owns the retry window (see
 * `reactivateCommunityRecovery`); hiding it would suppress a genuinely active
 * recovery retry.
 */
export function isActiveCommunityRetry(channel: {
  scan_status?: unknown;
  discord_validation_status?: unknown;
  community_retry_job_status?: unknown;
}): boolean {
  const scan = String(channel.scan_status || '');
  return (
    (scan === 'FAILED' || scan === 'FAILED_PERMANENT' || scan === 'ENRICHMENT_PENDING') &&
    channel.discord_validation_status === 'RETRY_PENDING' &&
    (channel.community_retry_job_status === 'PENDING' || channel.community_retry_job_status === 'PROCESSING')
  );
}

export async function getAllChannels(): Promise<ChannelRecord[]> {
  const db = await getDb();
  const res = await db.query(`SELECT *, ${DISCORD_SELECTED_INVITE_CONFLICT_SQL} AS discord_selected_invite_conflict FROM channels ORDER BY first_seen DESC`);
  return res.rows.map(rowToChannel);
}

// Rejected-view SQL pushdown: the predicate the
// /api/channels/diagnostics/rejected route previously applied in Node after
// loading every stored channel now runs in PostgreSQL, so non-matching rows
// are never transferred into Node. The matching result set itself is not
// capped (the route's legacy contract is the full rejected view); only the
// non-rejected rows are excluded at the database.
export async function listRejectedChannelDiagnostics(
  db?: Pick<InstanceType<typeof Pool>, 'query'>
): Promise<ChannelRecord[]> {
  const conn = db ?? await getDb();
  const res = await conn.query(`SELECT *, ${DISCORD_SELECTED_INVITE_CONFLICT_SQL} AS discord_selected_invite_conflict FROM channels WHERE country_status='REJECTED' OR scan_status='SKIPPED_EXCLUDED' OR trading_status='NON_TRADING' OR discord_status='NON_TRADING' ORDER BY first_seen DESC`);
  return res.rows.map(rowToChannel);
}

export interface ChannelListingFilter {includeRejected?:boolean;diagnosticsOnly?:boolean;search?:string;country?:string;countryStatus?:string;tradingStatus?:string;discordStatus?:string;scanStatus?:string;recentInvites?:boolean}
/** Canonical selected-invite code, matching the registry backfill/canonicalizer.
 * The channel's serving invite is the selected invite; the candidate locator is
 * only a fallback for projections that have not re-materialized the URL. */
export const DISCORD_SELECTED_INVITE_CODE_SQL = `lower(split_part(
    regexp_replace(
      regexp_replace(COALESCE(discord_invite,discord_candidate_locator), '[?#].*$', ''),
      '^(https?://)?(discord\\.gg|discord\\.com/invite|discord\\.app/invite|discordapp\\.com/invite|discord\\.(me|io)|dsc\\.gg)/+',
      ''
    ),
    '/', 1
  ))`;
/** A selected invite is owned elsewhere only when its canonical code has a
 * registry winner that is a different channel. The historical
 * discord_duplicate_owner_channel_id remains provenance for a discarded
 * candidate, not an eligibility verdict for the invite that is actually
 * served. */
export const DISCORD_SELECTED_INVITE_CONFLICT_SQL = `EXISTS (
    SELECT 1 FROM discord_invite_registry owner
    WHERE owner.canonical_code = ${DISCORD_SELECTED_INVITE_CODE_SQL}
      AND owner.first_channel_id <> channel_id
  )`;
/** The recently-confirmed view is an intersection, never a replacement: the
 * selected Discord category still applies, and every row must have a live
 * invite that was successfully validated. NOT_FOUND, PENDING, UNCERTAIN, DEAD,
 * selected-invite-owned-elsewhere, and otherwise unconfirmed rows are excluded.
 * NON_TRADING is retained so the existing category remains independently
 * selectable; its invite is normally withheld by the projection. */
export const CONFIRMED_DISCORD_INVITE_SQL = `discord_invite IS NOT NULL
  AND discord_validation_status IN ('SUCCEEDED','COMPLETED')
  AND discord_liveness_status='ACTIVE'
  AND discord_discovery_status='VALIDATED'
  AND discord_status IN ('ACTIVE','ACTIVE_LOW_VOLUME','NON_TRADING')
  AND NOT (${DISCORD_SELECTED_INVITE_CONFLICT_SQL})`;
/** Correlation-safe confirmation timestamp for the channel's selected
 * candidate. Candidate persistence retains the first id for an already-known
 * locator, so prefer the projected id and fall back to the selected locator
 * only when that id has no row. The column is only populated from a successful
 * check attempt; a NULL result is rendered as an explicitly unavailable date,
 * never guessed. */
export const DISCORD_INVITE_FIRST_VALIDATED_SQL = `(SELECT dc.first_validated_at
    FROM discord_candidates dc
   WHERE dc.channel_id=channels.channel_id
     AND (
       dc.candidate_id=channels.discord_candidate_id
       OR (
         dc.normalized_locator=lower(COALESCE(channels.discord_candidate_locator,channels.discord_invite))
         AND NOT EXISTS (
           SELECT 1 FROM discord_candidates selected
           WHERE selected.channel_id=channels.channel_id
             AND selected.candidate_id=channels.discord_candidate_id
         )
       )
     )
     AND dc.candidate_status='VALIDATED'
     AND dc.validation_status='COMPLETED'
     AND dc.liveness_status='ACTIVE'
   ORDER BY CASE WHEN dc.candidate_id=channels.discord_candidate_id THEN 0 ELSE 1 END,
            dc.selected DESC,dc.first_validated_at DESC NULLS LAST
   LIMIT 1)`;
/** Latest successful serving validation of the selected invite. Unlike
 * `discord_invite_first_validated_at` (earliest confirmation), this answers
 * "when was the currently served invite last verified?" from the append-only
 * attempt ledger. A1-retained invites keep their serving attempt timestamp
 * even after an ambiguous revalidation, so the UI can label them as previously
 * verified rather than freshly validated.
 *
 * Correlated against the invite the row actually serves, never candidate
 * identity: a retained older invite can coexist with candidate fields that
 * moved on, and a locator/id match on the current candidate could donate a
 * different candidate's successful timestamp. A creator-association promotion
 * turns an `UNCERTAIN` attempt into a serving `ACTIVE` invite after the attempt
 * row is written; the channel's `TRADING_RELEVANT` marker identifies that
 * effective serving state, so the promoted attempt still supplies the
 * timestamp. `NON_TRADING` successes count too: the confirmed-invite view
 * explicitly permits a `NON_TRADING` row with a serving invite, and the label
 * answers "verified live", not "verified as trading". When the served invite
 * has no successful ledger row the column is NULL (explicitly unavailable),
 * never another candidate's date.
 *
 * Parameterized by table alias so `/api/channels/:id` (alias `c`) can project
 * the same expression as the listing query (alias `channels`). */
export const discordInviteLastVerifiedSql = (alias = 'channels'): string => `(SELECT MAX(a.checked_at)
    FROM discord_check_attempts a
   WHERE a.channel_id=${alias}.channel_id
     AND a.operational_outcome='SUCCEEDED'
     AND (
       a.semantic_status IN ('ACTIVE','ACTIVE_LOW_VOLUME','NON_TRADING')
       OR (a.semantic_status='UNCERTAIN' AND ${alias}.discord_relevance_status='TRADING_RELEVANT')
     )
     AND ${alias}.discord_invite IS NOT NULL
     AND lower(COALESCE(a.resolved_locator,a.invite_locator))=lower(${alias}.discord_invite)
   )`;
export const DISCORD_INVITE_LAST_VERIFIED_SQL = discordInviteLastVerifiedSql();
export const RECENT_INVITE_ORDER_SQL = 'discord_invite_first_validated_at DESC NULLS LAST,channel_id DESC';
// This is the single definition of the operator-visible discovery corpus. Keep
// both the paginated listing and dashboard aggregates anchored to this policy.
// The NOT EXISTS check makes policy changes effective immediately, even for a
// channel whose denormalized validation statuses have not yet been refreshed.
export const OPERATOR_VISIBLE_CHANNEL_SQL = `country_status <> 'REJECTED'
  AND scan_status <> 'SKIPPED_EXCLUDED'
  AND scan_status <> 'CLASSIFICATION_PENDING'
  AND scan_status <> 'INTAKE_DEFERRED'
  AND trading_status <> 'NON_TRADING'
  AND NOT EXISTS (
    SELECT 1 FROM excluded_countries excluded
    WHERE ${countryIdentitySql('excluded.country_name')} =
      ${countryIdentitySql('channels.country')}
  )`;
// Defense in depth for legacy/preserved rows whose scan status was not
// refreshed after a known low audience count arrived. Unknown or unparseable
// values intentionally do not match and therefore remain visible.
export const KNOWN_LOW_AUDIENCE_SQL = `COALESCE((
  CASE
    WHEN subscriber_count IS NULL OR btrim(subscriber_count)='' THEN NULL
    WHEN upper(btrim(subscriber_count)) ~ '^[0-9]+([[:space:]]+SUBSCRIBERS?)?$' THEN regexp_replace(upper(btrim(subscriber_count)),'[^0-9]','','g')::numeric
    WHEN upper(btrim(subscriber_count)) ~ '^[0-9]+([.][0-9]+)?[[:space:]]*K([[:space:]]+SUBSCRIBERS?)?$' THEN regexp_replace(upper(btrim(subscriber_count)),'[^0-9.]','','g')::numeric*1000
    WHEN upper(btrim(subscriber_count)) ~ '^[0-9]+([.][0-9]+)?[[:space:]]*M([[:space:]]+SUBSCRIBERS?)?$' THEN regexp_replace(upper(btrim(subscriber_count)),'[^0-9.]','','g')::numeric*1000000
    ELSE NULL
  END < 30
), false)`;
async function dashboardServingPredicate(db:InstanceType<typeof Pool>):Promise<{predicate:string;scope:string}>{
  const result=await db.query(`SELECT s.setting_value,p.mode,p.activation_id,g.decision
    FROM app_settings s LEFT JOIN release5_rollout_projection p ON p.capability='DASHBOARD_CORPUS'
    LEFT JOIN decision_promotion_gates g ON g.id=p.promotion_gate_id
    WHERE s.setting_key='release5_dashboard_serving_mode'`);
  const control=result.rows[0];
  if(!control||control.setting_value==='OFF'||control.setting_value!==control.mode||control.decision!=='PROMOTE')return {predicate:OPERATOR_VISIBLE_CHANNEL_SQL,scope:'ELIGIBLE_OPERATOR_VISIBLE_CHANNELS'};
  const projected=`scan_status <> 'INTAKE_DEFERRED'
    AND scan_status <> 'CLASSIFICATION_PENDING'
    AND EXISTS(SELECT 1 FROM dashboard_corpus_projection dcp WHERE dcp.channel_id=channels.channel_id AND dcp.corpus IN('CONFIRMED','REVIEW'))`;
  if(control.mode==='ACTIVE')return {predicate:projected,scope:'RELEASE5_ACTIVE_DASHBOARD_CORPUS'};
  const assigned=`EXISTS(SELECT 1 FROM release5_serving_assignments rsa WHERE rsa.capability='DASHBOARD_CORPUS' AND rsa.channel_id=channels.channel_id AND rsa.activation_id=(SELECT activation_id FROM release5_rollout_projection WHERE capability='DASHBOARD_CORPUS') AND rsa.assigned=true)`;
  return {predicate:`((${assigned}) AND (${projected}) OR (NOT (${assigned}) AND (${OPERATOR_VISIBLE_CHANNEL_SQL})))`,scope:'RELEASE5_CANARY_DASHBOARD_CORPUS'};
}
export function resolveChannelListingServingScope(defaultServing:{predicate:string;scope:string},includeRejected:boolean,diagnosticsOnly=false):{predicate:string;scope:string}{
  if(diagnosticsOnly)return {predicate:`NOT (${defaultServing.predicate})`,scope:`DIAGNOSTICS_ONLY:${defaultServing.scope}`};
  if(includeRejected)return {predicate:'TRUE',scope:'ALL_CHANNELS'};
  return defaultServing;
}
export function buildChannelListingWhere(defaultServing:{predicate:string;scope:string},args:ChannelListingFilter):{where:string;values:string[];scope:string} {
  // The Channels Table remains the operational system of record. Low-audience
  // rows are retained for auditability, but are not part of the normal view.
  // An explicit scan-status selection (or the explicit diagnostics corpus)
  // opts into those stored rows without changing their status or qualification.
  // The normal view positively applies the operator-visible serving predicate
  // (rejected/excluded rows are never part of it); diagnostics-only returns
  // its exact complement, and includeRejected alone is the explicit
  // all-channel escape hatch. Explicit selections of statuses the serving
  // predicate excludes (REJECTED country status, NON_TRADING trading status,
  // SKIPPED_EXCLUDED scan status) are deliberate opt-ins to those diagnostic
  // slices — the dashboard exposes each as a filter — so they read the same
  // rejected corpus instead of returning silently empty views. Combinations
  // intersect naturally: every explicit filter still applies as an AND
  // clause on whichever corpus the base selects.
  const viewingRejectedSlice = !args.diagnosticsOnly && !args.includeRejected && args.countryStatus === 'REJECTED';
  const viewingNonTradingSlice = !args.diagnosticsOnly && !args.includeRejected && args.tradingStatus === 'NON_TRADING';
  const viewingSkippedExcludedSlice = !args.diagnosticsOnly && !args.includeRejected && args.scanStatus === 'SKIPPED_EXCLUDED';
  const viewingClassificationPendingSlice = !args.diagnosticsOnly && !args.includeRejected && args.scanStatus === 'CLASSIFICATION_PENDING';
  const viewingIntakeDeferredSlice = !args.diagnosticsOnly && !args.includeRejected && args.scanStatus === 'INTAKE_DEFERRED';
  const viewingDiagnosticSlice = viewingRejectedSlice || viewingNonTradingSlice || viewingSkippedExcludedSlice || viewingClassificationPendingSlice || viewingIntakeDeferredSlice;
  const clauses=[(args.diagnosticsOnly || viewingDiagnosticSlice)?`NOT (${defaultServing.predicate})`:args.includeRejected?'TRUE':`(${defaultServing.predicate})`]; const values:string[]=[];
  const explicitlyViewingLowAudience=args.scanStatus==='SKIPPED_LOW_AUDIENCE';
  // Diagnostic slices read the rejected corpus deliberately, so the audience
  // filter (a normal-view concern) does not apply to them either.
  if(!args.includeRejected&&!args.diagnosticsOnly&&!viewingDiagnosticSlice&&!explicitlyViewingLowAudience)clauses.push(`scan_status <> 'SKIPPED_LOW_AUDIENCE' AND NOT ${KNOWN_LOW_AUDIENCE_SQL}`);
  const add=(column:string,value:string|undefined)=>{if(value&&value!=='ALL'){values.push(value);clauses.push(`${column}=$${values.length}`);}};
  if(args.search){values.push(args.search);clauses.push(`(channel_name ILIKE '%'||$${values.length}||'%' OR youtube_url ILIKE '%'||$${values.length}||'%')`);}
  add('country',args.country); add('country_status',args.countryStatus); add('trading_status',args.tradingStatus);
  if(args.discordStatus==='INVITE_OWNED_BY_ANOTHER_CHANNEL')clauses.push('discord_duplicate_owner_channel_id IS NOT NULL');
  else add('discord_status',args.discordStatus);
  if(args.recentInvites)clauses.push(CONFIRMED_DISCORD_INVITE_SQL);
  if(args.scanStatus==='SKIPPED_LOW_AUDIENCE'){
    values.push(args.scanStatus);
    clauses.push(`(scan_status=$${values.length} OR ${KNOWN_LOW_AUDIENCE_SQL})`);
  }else add('scan_status',args.scanStatus);
  return {where:clauses.join(' AND '),values,scope:(args.diagnosticsOnly || viewingDiagnosticSlice)?`DIAGNOSTICS_ONLY:${defaultServing.scope}`:args.includeRejected?'ALL_CHANNELS':defaultServing.scope};
}
async function channelListingWhere(db:InstanceType<typeof Pool>,args:ChannelListingFilter):Promise<{where:string;values:string[];scope:string}> {
  return buildChannelListingWhere(await dashboardServingPredicate(db),args);
}

export async function listChannelsPage(args:ChannelListingFilter&{limit:number;offset:number}):Promise<{items:ChannelRecord[];total:number;revision:string|null}> {
  const db=await getDb(); const limit=Math.min(250,Math.max(1,args.limit)); const offset=Math.max(0,args.offset);
  const {where,values}=await channelListingWhere(db,args);
  const columns=`channel_id,channel_name,youtube_url,country,country_status,scope_eligibility,confidence_score,discord_status,discord_invite,scan_status,scan_attempts,admitted_at,admission_status,admission_decision_id,discovery_source,quota_origin,first_seen,last_checked,inspection_trail,subscriber_count,channel_thumbnail_url,quality_score,trading_status,trading_confidence_score,trading_category,trading_relevance_breakdown - 'reasoning' - 'ai_prompt_payload' - 'ai_raw_response' AS trading_relevance_breakdown,country_metadata_status,country_metadata_checked_at,latest_upload_at,uploads_last_30_days,uploads_last_90_days,uploads_last_365_days,activity_band,activity_score,activity_observed_at,discord_discovery_status,discord_candidate_locator,discord_candidate_id,discord_candidate_raw_locator,discord_candidate_type,discord_resolution_status,discord_liveness_status,discord_relevance_status,discord_validation_status,community_discovery_status,community_intents,discord_duplicate_owner_channel_id,
    ${DISCORD_SELECTED_INVITE_CONFLICT_SQL} AS discord_selected_invite_conflict,
    (SELECT owner.channel_name FROM channels owner WHERE owner.channel_id=channels.discord_duplicate_owner_channel_id) discord_duplicate_owner_channel_name,
    ${DISCORD_INVITE_FIRST_VALIDATED_SQL} AS discord_invite_first_validated_at,
    ${DISCORD_INVITE_LAST_VERIFIED_SQL} AS discord_invite_last_verified_at,
    (SELECT COUNT(*)::int FROM discord_candidates dc WHERE dc.channel_id=channels.channel_id) candidate_count,
    COALESCE((SELECT jsonb_agg((to_jsonb(dc) || jsonb_build_object('display_locator', (SELECT COALESCE(a.resolved_locator, a.invite_locator) FROM discord_check_attempts a WHERE a.channel_id=dc.channel_id AND lower(COALESCE(a.resolved_locator, a.invite_locator))=dc.normalized_locator ORDER BY a.checked_at DESC LIMIT 1))) ORDER BY dc.selected DESC,dc.last_checked DESC NULLS LAST,dc.discovered_at) FROM discord_candidates dc WHERE dc.channel_id=channels.channel_id AND dc.candidate_status='VALIDATED' AND dc.validation_status='COMPLETED' AND dc.liveness_status='ACTIVE'),'[]'::jsonb) discord_candidates,
    (SELECT status FROM jobs WHERE type='POST_APPROVAL_ENRICH' AND payload->>'channelId'=channels.channel_id ORDER BY created_at DESC LIMIT 1) post_approval_job_status,
    (SELECT last_error FROM jobs WHERE type='POST_APPROVAL_ENRICH' AND payload->>'channelId'=channels.channel_id ORDER BY created_at DESC LIMIT 1) post_approval_job_error,
    (SELECT attempts FROM jobs WHERE type='POST_APPROVAL_ENRICH' AND payload->>'channelId'=channels.channel_id ORDER BY created_at DESC LIMIT 1) post_approval_job_attempts,
    (SELECT max_attempts FROM jobs WHERE type='POST_APPROVAL_ENRICH' AND payload->>'channelId'=channels.channel_id ORDER BY created_at DESC LIMIT 1) post_approval_job_max_attempts,
    (SELECT run_after FROM jobs WHERE type='POST_APPROVAL_ENRICH' AND payload->>'channelId'=channels.channel_id ORDER BY created_at DESC LIMIT 1) post_approval_job_run_after,
    (SELECT status FROM jobs WHERE type='RETRY_COMMUNITY_ACQUISITION' AND payload->>'channelId'=channels.channel_id ORDER BY created_at DESC LIMIT 1) community_retry_job_status,
    (SELECT attempts FROM jobs WHERE type='RETRY_COMMUNITY_ACQUISITION' AND payload->>'channelId'=channels.channel_id ORDER BY created_at DESC LIMIT 1) community_retry_job_attempts,
    (SELECT max_attempts FROM jobs WHERE type='RETRY_COMMUNITY_ACQUISITION' AND payload->>'channelId'=channels.channel_id ORDER BY created_at DESC LIMIT 1) community_retry_job_max_attempts,
    (SELECT run_after FROM jobs WHERE type='RETRY_COMMUNITY_ACQUISITION' AND payload->>'channelId'=channels.channel_id ORDER BY created_at DESC LIMIT 1) community_retry_job_run_after,
    (SELECT last_error FROM jobs WHERE type='RETRY_COMMUNITY_ACQUISITION' AND payload->>'channelId'=channels.channel_id ORDER BY created_at DESC LIMIT 1) community_retry_job_error,
    (SELECT COUNT(*)::int FROM job_attempts a WHERE a.job_id=(SELECT id FROM jobs WHERE type='RETRY_COMMUNITY_ACQUISITION' AND payload->>'channelId'=channels.channel_id ORDER BY created_at DESC LIMIT 1)) community_retry_job_execution_count,
    (SELECT COUNT(*)::int FROM job_attempts a WHERE a.job_id=(SELECT id FROM jobs WHERE type='RETRY_COMMUNITY_ACQUISITION' AND payload->>'channelId'=channels.channel_id ORDER BY created_at DESC LIMIT 1) AND a.error LIKE '%Community acquisition deferred:%') community_retry_job_deferral_count,
    (SELECT COUNT(*)::int FROM job_attempts a WHERE a.job_id=(SELECT id FROM jobs WHERE type='RETRY_COMMUNITY_ACQUISITION' AND payload->>'channelId'=channels.channel_id ORDER BY created_at DESC LIMIT 1) AND a.logs ? 'communityInspectionStarted' AND (a.status='COMPLETED' OR (a.status='FAILED' AND COALESCE(a.error,'') NOT LIKE '%Community acquisition deferred:%' AND COALESCE(a.error,'') NOT LIKE '%Worker heartbeat expired%'))) community_retry_job_executed_count,
    (SELECT started_at FROM job_attempts a WHERE a.job_id=(SELECT id FROM jobs WHERE type='RETRY_COMMUNITY_ACQUISITION' AND payload->>'channelId'=channels.channel_id ORDER BY created_at DESC LIMIT 1) ORDER BY a.started_at DESC LIMIT 1) community_retry_job_last_execution_at,
    (SELECT status FROM job_attempts a WHERE a.job_id=(SELECT id FROM jobs WHERE type='RETRY_COMMUNITY_ACQUISITION' AND payload->>'channelId'=channels.channel_id ORDER BY created_at DESC LIMIT 1) ORDER BY a.started_at DESC LIMIT 1) community_retry_job_last_execution_status,
    (SELECT payload->>'retryReason' FROM jobs WHERE type='RETRY_COMMUNITY_ACQUISITION' AND payload->>'channelId'=channels.channel_id ORDER BY created_at DESC LIMIT 1) community_retry_job_retry_reason,
    (SELECT payload->>'retryCode' FROM jobs WHERE type='RETRY_COMMUNITY_ACQUISITION' AND payload->>'channelId'=channels.channel_id ORDER BY created_at DESC LIMIT 1) community_retry_job_retry_code,
    (SELECT COALESCE(payload->>'reconciliationStatus','NONE') FROM jobs WHERE type='RETRY_COMMUNITY_ACQUISITION' AND payload->>'channelId'=channels.channel_id ORDER BY created_at DESC LIMIT 1) community_retry_job_reconciliation_status,
    (SELECT payload->>'reconciliationCode' FROM jobs WHERE type='RETRY_COMMUNITY_ACQUISITION' AND payload->>'channelId'=channels.channel_id ORDER BY created_at DESC LIMIT 1) community_retry_job_reconciliation_code,
    (SELECT payload->>'reconciliationReason' FROM jobs WHERE type='RETRY_COMMUNITY_ACQUISITION' AND payload->>'channelId'=channels.channel_id ORDER BY created_at DESC LIMIT 1) community_retry_job_reconciliation_reason`;
  const orderBy=args.recentInvites?RECENT_INVITE_ORDER_SQL:'first_seen DESC,channel_id';
  const [page,summary]=await Promise.all([
    db.query(`SELECT ${columns} FROM channels WHERE ${where} ORDER BY ${orderBy} LIMIT $${values.length+1} OFFSET $${values.length+2}`,[...values,limit,offset]),
    db.query(`SELECT COUNT(*)::int total,MAX(updated_at) revision FROM channels WHERE ${where}`,values)
  ]);
  return {items:page.rows.map(rowToChannelWithDiscoveryVisibility),total:Number(summary.rows[0].total||0),revision:iso(summary.rows[0].revision)};
}

export async function getLegacyCommunityRetryDiagnostics(legacyBefore='2026-08-25T16:00:02.000Z'):Promise<{legacyBefore:string;rows:Array<Record<string,unknown>>}> {
  const db=await getDb();
  const cutoff=new Date(legacyBefore);
  if(!Number.isFinite(cutoff.getTime())) throw new Error('INVALID_LEGACY_CUTOFF');
  const result=await db.query(`
    WITH base AS (
      SELECT j.status,j.created_at,
             CASE
               WHEN NULLIF(btrim(j.payload->>'retryLifecycleVersion'),'') IS NULL THEN 'MISSING'
               WHEN btrim(j.payload->>'retryLifecycleVersion') ~ '^[0-9]+$'
                 THEN CASE WHEN btrim(j.payload->>'retryLifecycleVersion')::numeric < 2 THEN 'INTEGER_LT_2' ELSE 'INTEGER_GE_2' END
               ELSE 'NON_NUMERIC'
             END AS lifecycle_version_class,
             CASE j.payload->>'retrySource'
               WHEN 'INSPECTION' THEN 'INSPECTION'
               WHEN 'RECOVERY' THEN 'RECOVERY'
               WHEN 'LEGACY' THEN 'LEGACY'
               ELSE 'OTHER'
             END AS retry_source_class,
             CASE j.payload->>'retryReason'
               WHEN 'NO_SURFACE' THEN 'NO_SURFACE'
               WHEN 'BROWSER_RUNTIME_UNAVAILABLE' THEN 'BROWSER_RUNTIME_UNAVAILABLE'
               WHEN 'UPSTREAM_REQUIRED_ACQUISITION_FAILURE' THEN 'UPSTREAM_REQUIRED_ACQUISITION_FAILURE'
               WHEN 'COMMUNITY_REQUIRED_ACQUISITION_FAILURE' THEN 'COMMUNITY_REQUIRED_ACQUISITION_FAILURE'
               ELSE 'OTHER'
             END AS retry_reason_class,
             CASE COALESCE(j.payload->>'reconciliationStatus','NONE')
               WHEN 'NONE' THEN 'NONE'
               WHEN 'RECONCILIATION_REQUIRED' THEN 'RECONCILIATION_REQUIRED'
               ELSE 'OTHER'
             END AS reconciliation_status_class,
             CASE
               WHEN j.created_at < $1::timestamptz THEN 'BEFORE_CUTOFF'
               ELSE 'AT_OR_AFTER_CUTOFF'
             END AS created_at_class,
             CASE
               WHEN upper(COALESCE(j.last_error,'')) LIKE '%RECENT_VIDEO%'
                 OR upper(COALESCE(j.last_error,'')) LIKE '%YOUTUBE%' THEN 'UPSTREAM_VIDEO'
               WHEN upper(COALESCE(j.last_error,'')) LIKE '%BROWSER%'
                 OR upper(COALESCE(j.last_error,'')) LIKE '%PLAYWRIGHT%' THEN 'BROWSER_RUNTIME'
               WHEN upper(COALESCE(j.last_error,'')) LIKE '%CAPACITY%'
                 OR upper(COALESCE(j.last_error,'')) LIKE '%COOLING DOWN%' THEN 'CAPACITY'
               WHEN COALESCE(j.last_error,'')='' THEN 'NO_ERROR'
               ELSE 'OTHER'
             END AS error_class,
             EXISTS(
               SELECT 1 FROM (
                 SELECT DISTINCT ON (o.provenance->>'surface',lower(rtrim(COALESCE(o.requested_url,''),'/')))
                        o.provenance->>'surface' AS surface,o.outcome,o.retryable,o.failure_class,COALESCE(o.provenance->>'required','false') AS required
                   FROM external_acquisition_observations o
                  WHERE o.channel_id=j.payload->>'channelId'
                    AND o.observed_at >= COALESCE(c.last_checked,now()) - interval '5 minutes'
                    AND o.observed_at <= COALESCE(c.last_checked,now()) + interval '5 minutes'
                  ORDER BY o.provenance->>'surface',lower(rtrim(COALESCE(o.requested_url,''),'/')),
                           CASE o.outcome WHEN 'FOUND' THEN 3 WHEN 'INSPECTED_NO_MATCH' THEN 2 WHEN 'PARTIALLY_INSPECTED' THEN 1 ELSE 0 END DESC,
                           o.observed_at DESC
               ) effective
              WHERE effective.required='true' AND effective.outcome='ACQUISITION_FAILED' AND effective.retryable=true
                AND COALESCE(effective.failure_class,'') <> 'REDIRECT_LIMIT'
                AND effective.surface IN('CHANNEL_LINKS','EXTERNAL_LINKS','LINKED_WEBSITES','CUSTOM_DOMAINS','SOCIAL_PROFILES','SOCIAL_BIO')
             ) AS has_community_failure,
             EXISTS(
               SELECT 1 FROM (
                 SELECT DISTINCT ON (o.provenance->>'surface',lower(rtrim(COALESCE(o.requested_url,''),'/')))
                        o.provenance->>'surface' AS surface,o.outcome,o.retryable,o.failure_class,COALESCE(o.provenance->>'required','false') AS required
                   FROM external_acquisition_observations o
                  WHERE o.channel_id=j.payload->>'channelId'
                    AND o.observed_at >= COALESCE(c.last_checked,now()) - interval '5 minutes'
                    AND o.observed_at <= COALESCE(c.last_checked,now()) + interval '5 minutes'
                  ORDER BY o.provenance->>'surface',lower(rtrim(COALESCE(o.requested_url,''),'/')),
                           CASE o.outcome WHEN 'FOUND' THEN 3 WHEN 'INSPECTED_NO_MATCH' THEN 2 WHEN 'PARTIALLY_INSPECTED' THEN 1 ELSE 0 END DESC,
                           o.observed_at DESC
               ) effective
              WHERE effective.required='true' AND effective.outcome='ACQUISITION_FAILED' AND effective.retryable=true
                AND COALESCE(effective.failure_class,'') <> 'REDIRECT_LIMIT'
                AND effective.surface IN('YOUTUBE_ABOUT','RECENT_VIDEO_DESCRIPTIONS')
             ) AS has_upstream_failure
        FROM jobs j JOIN channels c ON c.channel_id=j.payload->>'channelId'
       WHERE j.type='RETRY_COMMUNITY_ACQUISITION' AND j.status='PENDING'
    )
    SELECT lifecycle_version_class,retry_source_class,retry_reason_class,reconciliation_status_class,created_at_class,error_class,
           CASE WHEN has_community_failure THEN 'COMMUNITY' WHEN has_upstream_failure THEN 'UPSTREAM_VIDEO' ELSE 'NO_CURRENT_RETRYABLE_FAILURE' END AS current_owner_class,
           COUNT(*)::int AS count
      FROM base
     GROUP BY lifecycle_version_class,retry_source_class,retry_reason_class,reconciliation_status_class,created_at_class,error_class,current_owner_class
     ORDER BY lifecycle_version_class,retry_source_class,retry_reason_class,reconciliation_status_class,created_at_class,error_class,current_owner_class`,[cutoff.toISOString()]);
  return {legacyBefore:cutoff.toISOString(),rows:result.rows};
}

export async function getChannelListingRevision(args:ChannelListingFilter):Promise<{total:number;revision:string|null}> {
  const db=await getDb(); const {where,values}=await channelListingWhere(db,args);
  const result=await db.query(`SELECT COUNT(*)::int total,MAX(updated_at) revision FROM channels WHERE ${where}`,values);
  return {total:Number(result.rows[0].total||0),revision:iso(result.rows[0].revision)};
}

export interface DashboardOperationalSummary {storedChannels:number;activeDiscords:number;pendingScans:number;deferredScans:number;pendingReviews:number;legacyUnclassifiedChannels:number;scope:{storedChannels:string;operationalMetrics:string;pendingReviews:string};deployment:{environment:string;service:string;instance:string}}
export async function getDashboardOperationalSummary(env:NodeJS.ProcessEnv=process.env):Promise<DashboardOperationalSummary> {
  const db=await getDb();
  // Stored means every durable channel row; serving eligibility is a separate policy.
  const result=await db.query(`SELECT COUNT(*)::int stored_channels,
    COUNT(*) FILTER(WHERE discord_status IN('ACTIVE','ACTIVE_LOW_VOLUME'))::int active_discords,
    COUNT(*) FILTER(WHERE scan_status IN('PENDING','LOCKED','ENRICHMENT_PENDING','ENRICHING','NEEDS_REVIEW','CLASSIFICATION_PENDING'))::int pending_scans,
    COUNT(*) FILTER(WHERE scan_status IN('INTAKE_DEFERRED','PROVIDER_DEFERRED'))::int deferred_scans,
    (SELECT COUNT(*)::int FROM channel_reviews WHERE state='PENDING') pending_reviews,
    (SELECT COUNT(*)::int FROM channels c WHERE c.discord_discovery_status='NOT_DISCOVERED' AND c.discord_validation_status='NOT_STARTED' AND (c.inspection_trail IS NULL OR c.inspection_trail::text IN ('[]','null')) AND NOT EXISTS(SELECT 1 FROM discord_candidates dc WHERE dc.channel_id=c.channel_id)) legacy_unclassified_channels
    FROM channels`);
  const row=result.rows[0];
  return {storedChannels:Number(row.stored_channels||0),activeDiscords:Number(row.active_discords||0),pendingScans:Number(row.pending_scans||0),deferredScans:Number(row.deferred_scans||0),pendingReviews:Number(row.pending_reviews||0),legacyUnclassifiedChannels:Number(row.legacy_unclassified_channels||0),
    scope:{storedChannels:'ALL_STORED_CHANNELS',operationalMetrics:'ALL_STORED_CHANNELS',pendingReviews:'DURABLE_REVIEW_QUEUE'},
    deployment:{environment:env.RAILWAY_ENVIRONMENT_NAME||env.DEPLOYMENT_ENVIRONMENT||env.NODE_ENV||'unknown',service:env.RAILWAY_SERVICE_NAME||env.SERVICE_NAME||'trading-discovery-engine',instance:env.RAILWAY_DEPLOYMENT_ID?.slice(0,12)||env.DEPLOYMENT_ID?.slice(0,12)||'local'}};
}
export async function getChannelById(channelId: string): Promise<ChannelRecord | null> {
  const db = await getDb();
  const res = await db.query(`SELECT c.*,
    ${DISCORD_SELECTED_INVITE_CONFLICT_SQL} AS discord_selected_invite_conflict,
    ${discordInviteLastVerifiedSql('c')} AS discord_invite_last_verified_at,
    (SELECT owner.channel_name FROM channels owner WHERE owner.channel_id=c.discord_duplicate_owner_channel_id) discord_duplicate_owner_channel_name,
    (SELECT COUNT(*)::int FROM discord_candidates dc WHERE dc.channel_id=c.channel_id) candidate_count
    FROM channels c WHERE c.channel_id=$1`, [channelId]);
  if (!res.rows[0]) return null;
  return rowToChannelWithDiscoveryVisibility(res.rows[0]);
}

/**
 * Batched variant of getChannelById for search pages: one round-trip for all
 * already-known creators instead of one correlated query per channel.
 * Missing ids are simply absent from the returned map.
 */
export async function getChannelsByIds(channelIds: string[]): Promise<Map<string, ChannelRecord>> {
  const ids = [...new Set(channelIds.filter(id => typeof id === 'string' && id.length > 0))];
  const out = new Map<string, ChannelRecord>();
  if (!ids.length) return out;
  const db = await getDb();
  const res = await db.query(`SELECT c.*,
    ${DISCORD_SELECTED_INVITE_CONFLICT_SQL} AS discord_selected_invite_conflict,
    ${discordInviteLastVerifiedSql('c')} AS discord_invite_last_verified_at,
    (SELECT owner.channel_name FROM channels owner WHERE owner.channel_id=c.discord_duplicate_owner_channel_id) discord_duplicate_owner_channel_name,
    (SELECT COUNT(*)::int FROM discord_candidates dc WHERE dc.channel_id=c.channel_id) candidate_count
    FROM channels c WHERE c.channel_id = ANY($1::text[])`, [ids]);
  for (const row of res.rows) {
    const channel = rowToChannelWithDiscoveryVisibility(row);
    if (channel.channel_id) out.set(channel.channel_id, channel);
  }
  return out;
}

const DISCORD_PROJECTION_WRITE_COLUMNS=[
  'discord_status','discord_invite','discord_discovery_status','discord_candidate_locator',
  'discord_candidate_id','discord_candidate_raw_locator','discord_candidate_type',
  'discord_resolution_status','discord_liveness_status','discord_relevance_status',
  'discord_validation_status','discord_duplicate_owner_channel_id',
] as const;

// The initial SELECT can miss a row that a concurrent writer inserts before
// this transaction reaches INSERT. The conflict path must therefore apply the
// same preserve rule as the locked-row overlay; otherwise a stale
// classification snapshot overwrites the newly inserted Discord projection.
const preserveDiscordOnConflictSql = (column: string) =>
  `${column}=CASE WHEN $49::boolean THEN channels.${column} ELSE excluded.${column} END`;

/**
 * Classification-only writes carry a Discord snapshot that may predate a
 * concurrent validation. When the caller opts in, the locked row's Discord
 * projection wins over that stale snapshot, so a validation result committed
 * while classification was running is never overwritten; every non-Discord
 * field still comes from the caller. Insert paths (no existing row) keep the
 * caller's defaults. Pure by design so the merge rule is directly testable.
 */
export function overlayLockedDiscordProjection<T extends Partial<ChannelRecord>>(proposed:T,locked:Partial<ChannelRecord>|null|undefined):T{
  if(!locked)return proposed;
  const merged:{[key:string]:unknown}={...proposed};
  for(const column of DISCORD_PROJECTION_WRITE_COLUMNS)merged[column]=locked[column];
  return merged as T;
}

/**
 * A1 targeted last-known-good guard for ordinary (non-classification) writes.
 * A caller may load a channel before a validation commits, then persist its
 * stale snapshot after it. When the locked row still serves a completed, live,
 * validated invite — including a retained last-known-good row whose mutable
 * status has become UNCERTAIN — an ordinary write must not clear it, replace
 * it with a different invite, or erase the uncertainty marker with a stale
 * ACTIVE snapshot. A stale snapshot cannot prove a terminal verdict either: its
 * `DEAD`/`NON_TRADING` status may predate the validation that just committed.
 * Only a fresh validation write (including a genuine `CONFIRMED_INVALID`
 * projection) or explicit intentional cleanup may bypass the guard. This is
 * deliberately narrower than making `preserveDiscordOnUpdate` the default: the
 * authoritative inspection upsert opts into `freshDiscordValidation` so its
 * latest status/evidence always reaches the row.
 */
export function shouldRetainLockedDiscordProjection(
  proposed:Partial<ChannelRecord>,
  locked:Partial<ChannelRecord>|null|undefined,
  options?:{allowDiscordClear?:boolean;freshDiscordValidation?:boolean},
):boolean{
  if(!locked||options?.allowDiscordClear||options?.freshDiscordValidation)return false;
  // A retained last-known-good invite can carry the mutable top-level status
  // UNCERTAIN after a later status reset (the relevance field keeps the
  // retention marker). The serving check alone would leave that row exposed to
  // a stale ordinary snapshot that clears the invite and its evidence.
  if(!hasServingLastKnownGoodDiscordInvite(locked)&&!hasRetainedLastKnownGoodDiscordInvite(locked))return false;
  // A stale ordinary snapshot cannot prove a terminal verdict either: its
  // DEAD/NON_TRADING status may predate the validation that just committed.
  // Genuine terminal transitions arrive through the fresh-validation or
  // explicit-cleanup options handled above.
  if(proposed.discord_status==='DEAD'||proposed.discord_status==='NON_TRADING')return true;
  const proposedInvite=proposed.discord_invite||null;
  const lockedInvite=locked.discord_invite||null;
  // No ordinary write may clear or replace a serving invite; only a fresh
  // validation, a terminal verdict, or explicit cleanup owns that transition.
  if(!proposedInvite||proposedInvite!==lockedInvite)return true;
  // Same invite: a stale ACTIVE snapshot would silently overwrite the
  // retained uncertainty marker and candidate identity. Recovery/reactivation
  // writes move the row to UNCERTAIN and must still apply.
  return hasRetainedLastKnownGoodDiscordInvite(locked)
    &&(proposed.discord_status==='ACTIVE'||proposed.discord_status==='ACTIVE_LOW_VOLUME');
}

type ChannelUpsertClient = { query: (text: string, params?: unknown[]) => Promise<{ rowCount?: number | null }> };

/**
 * Writes the channel row inside the caller's transaction. Kept separate from
 * the read/lock preamble so the PostgreSQL regression can reproduce the
 * read-misses-row, concurrent-insert, conflict-write interleaving without a
 * test-only hook in production code.
 */
export async function writeChannelUpsert(
  client: ChannelUpsertClient,
  channel: ChannelRecord,
  options?: { preserveDiscordOnUpdate?: boolean; insertOnly?: boolean },
): Promise<number> {
  // Normalize at the persistence boundary: upstream payloads can carry
  // unpaired UTF-16 surrogates, which JSON.stringify preserves and PostgreSQL
  // rejects for json/jsonb columns (and which cannot be encoded as UTF-8 text).
  channel = toWellFormedDeep(channel);
  // Write-path invariant (final country → final scope_eligibility): always
  // derived from the row's country. A stale stored value must never survive
  // a country attribution change; country, status and confidence flow
  // through untouched.
  const scopeEligibility = scopeEligibilityForWrite(channel);
  // INSERT may use the caller/ambient origin so a probe-created row starts
  // PROBE. The ON CONFLICT clause preserves the existing durable marker: a
  // probe run that rediscovers an established NORMAL channel must not rewrite
  // it, or later enrichment/recovery would be stranded on the probe bucket
  // (and defer daily while that allocation is disabled).
  const persistedOrigin = persistedQuotaOrigin(
    channel.quota_origin,
    currentOfficialYouTubeQuotaOrigin(),
  );
  const insertOnly = options?.insertOnly === true;
  // `$49` is the preserve-Discord flag; it only exists in the DO UPDATE
  // branch. The insert-only statement must therefore use a contiguous
  // parameter list, or PostgreSQL cannot infer the type of the unused slot
  // and rejects every provisional insert.
  const quotaOriginPlaceholder = insertOnly ? '$49' : '$50';
  const queryParams: unknown[] = [
  channel.channel_id, channel.channel_name, channel.youtube_url, channel.country, channel.country_status, channel.confidence_score || 0,
  channel.discord_status, channel.discord_invite || null, channel.scan_status, channel.scan_attempts || 0, channel.discovery_source,
  channel.first_seen || new Date().toISOString(), channel.last_checked || null, null, stringifyWellFormedJson(channel.inspection_trail || []),
  sanitizeSubscriberCountText(channel.subscriber_count) || null, channel.channel_thumbnail_url || null, channel.quality_score || 0,
  channel.quality_breakdown ? stringifyWellFormedJson(channel.quality_breakdown) : null, channel.trading_status || 'UNCERTAIN',
  channel.trading_confidence_score || 0, channel.trading_category || 'General Trading',
  channel.trading_relevance_breakdown ? stringifyWellFormedJson(channel.trading_relevance_breakdown) : null,
  channel.country_metadata_status || 'NOT_REQUESTED', channel.country_metadata_checked_at || null,
  channel.public_about_status || 'NOT_ATTEMPTED', channel.public_about_checked_at || null, channel.public_about_attempts || 0,
  channel.latest_upload_at || null, channel.uploads_last_30_days || 0, channel.uploads_last_90_days || 0,
  channel.uploads_last_365_days || 0, channel.activity_band || 'UNKNOWN', channel.activity_score ?? 50,
  channel.activity_observed_at || null,channel.discord_discovery_status||'NOT_DISCOVERED',channel.discord_candidate_locator||null,channel.discord_candidate_id||null,channel.discord_candidate_raw_locator||null,channel.discord_candidate_type||null,channel.discord_resolution_status||'NOT_ATTEMPTED',channel.discord_liveness_status||'NOT_CHECKED',channel.discord_relevance_status||'NOT_CHECKED',channel.discord_validation_status||'NOT_STARTED',scopeEligibility,channel.community_discovery_status||'NONE',stringifyWellFormedJson(channel.community_intents||[]),channel.discord_duplicate_owner_channel_id||null,options?.preserveDiscordOnUpdate===true,persistedOrigin
  ];
  if (insertOnly) queryParams.splice(48, 1);
  const result = await client.query(`INSERT INTO channels (
  channel_id,channel_name,youtube_url,country,country_status,confidence_score,discord_status,discord_invite,scan_status,scan_attempts,discovery_source,first_seen,last_checked,next_check,inspection_trail,subscriber_count,channel_thumbnail_url,quality_score,quality_breakdown,trading_status,trading_confidence_score,trading_category,trading_relevance_breakdown,country_metadata_status,country_metadata_checked_at,public_about_status,public_about_checked_at,public_about_attempts,latest_upload_at,uploads_last_30_days,uploads_last_90_days,uploads_last_365_days,activity_band,activity_score,activity_observed_at,discord_discovery_status,discord_candidate_locator,discord_candidate_id,discord_candidate_raw_locator,discord_candidate_type,discord_resolution_status,discord_liveness_status,discord_relevance_status,discord_validation_status,scope_eligibility,community_discovery_status,community_intents,discord_duplicate_owner_channel_id,quota_origin,updated_at
) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24,$25,$26,$27,$28,$29,$30,$31,$32,$33,$34,$35,$36,$37,$38,$39,$40,$41,$42,$43,$44,$45,$46,$47,$48,${quotaOriginPlaceholder},now())
${options?.insertOnly === true ? 'ON CONFLICT(channel_id) DO NOTHING' : `ON CONFLICT(channel_id) DO UPDATE SET
  channel_name=excluded.channel_name,youtube_url=excluded.youtube_url,country=excluded.country,country_status=excluded.country_status,confidence_score=excluded.confidence_score,${preserveDiscordOnConflictSql('discord_status')},${preserveDiscordOnConflictSql('discord_invite')},scan_status=excluded.scan_status,scan_attempts=excluded.scan_attempts,discovery_source=excluded.discovery_source,last_checked=excluded.last_checked,next_check=excluded.next_check,inspection_trail=excluded.inspection_trail,subscriber_count=COALESCE(excluded.subscriber_count,channels.subscriber_count),channel_thumbnail_url=excluded.channel_thumbnail_url,quality_score=excluded.quality_score,quality_breakdown=excluded.quality_breakdown,trading_status=excluded.trading_status,trading_confidence_score=excluded.trading_confidence_score,trading_category=excluded.trading_category,trading_relevance_breakdown=excluded.trading_relevance_breakdown,country_metadata_status=excluded.country_metadata_status,country_metadata_checked_at=excluded.country_metadata_checked_at,public_about_status=excluded.public_about_status,public_about_checked_at=excluded.public_about_checked_at,public_about_attempts=excluded.public_about_attempts,latest_upload_at=excluded.latest_upload_at,uploads_last_30_days=excluded.uploads_last_30_days,uploads_last_90_days=excluded.uploads_last_90_days,uploads_last_365_days=excluded.uploads_last_365_days,activity_band=excluded.activity_band,activity_score=excluded.activity_score,activity_observed_at=excluded.activity_observed_at,${preserveDiscordOnConflictSql('discord_discovery_status')},${preserveDiscordOnConflictSql('discord_candidate_locator')},${preserveDiscordOnConflictSql('discord_candidate_id')},${preserveDiscordOnConflictSql('discord_candidate_raw_locator')},${preserveDiscordOnConflictSql('discord_candidate_type')},${preserveDiscordOnConflictSql('discord_resolution_status')},${preserveDiscordOnConflictSql('discord_liveness_status')},${preserveDiscordOnConflictSql('discord_relevance_status')},${preserveDiscordOnConflictSql('discord_validation_status')},scope_eligibility=excluded.scope_eligibility,community_discovery_status=excluded.community_discovery_status,community_intents=excluded.community_intents,${preserveDiscordOnConflictSql('discord_duplicate_owner_channel_id')},quota_origin=channels.quota_origin,updated_at=now()`}`, queryParams);
  return result.rowCount || 0;
}

/**
 * Insert-only channel write for Phase 3 provisional classification rows.
 *
 * A search worker only needs a durable row so the classification job has an
 * authoritative quota origin and page accounting can count the creator. It
 * must never overwrite a classification that a concurrent worker already
 * committed: `ON CONFLICT DO NOTHING` makes the insert a no-op in that case.
 */
export async function insertChannelIfAbsent(channel: ChannelRecord): Promise<boolean> {
  const db = await getDb();
  const client = await db.connect();
  try {
    const inserted = await writeChannelUpsert(client, channel, { insertOnly: true });
    return inserted > 0;
  } finally {
    client.release();
  }
}

/**
 * Removes a provisional row only when classification produced no persisted
 * verdict (for example the retrieval triage withheld the candidate). The
 * guard proves the row is still the untouched placeholder created by the
 * search worker; a row any other writer enriched is preserved.
 */
export async function deleteClassificationPlaceholder(channelId: string): Promise<boolean> {
  const db = await getDb();
  const result = await db.query(
    `DELETE FROM channels
      WHERE channel_id=$1
        AND scan_status='CLASSIFICATION_PENDING'
        AND trading_status='UNCERTAIN'
        AND country_status='UNCERTAIN'`,
    [channelId],
  );
  return (result.rowCount || 0) > 0;
}

/**
 * Project a terminal classification failure without clobbering a verdict that
 * another worker committed after this job read the row. The update is a single
 * conditional statement against the untouched placeholder; the caller must
 * re-read the authoritative row before reconciling sightings.
 */
export async function projectClassificationFailureIfPending(
  channelId: string,
  attempts: number,
  scanStatus: 'FAILED' | 'PROVIDER_DEFERRED',
): Promise<boolean> {
  const db = await getDb();
  const result = await db.query(
    `UPDATE channels
        SET scan_status=$2,trading_status='UNCERTAIN',scan_attempts=GREATEST(scan_attempts,$3),last_checked=now(),updated_at=now()
      WHERE channel_id=$1
        AND scan_status='CLASSIFICATION_PENDING'
        AND trading_status='UNCERTAIN'
        AND country_status='UNCERTAIN'
      RETURNING channel_id`,
    [channelId, scanStatus, Math.max(0, Math.trunc(attempts) || 0)],
  );
  return (result.rowCount || 0) > 0;
}

/**
 * Durable classification backpressure for one query scope. Counts include
 * PENDING and PROCESSING jobs so a burst cannot overrun the cap simply by
 * having already been claimed.
 */
export async function getClassificationBackpressureState(queryScopeKey: string): Promise<ClassificationBackpressureState> {
  const config = resolveClassificationDecouplingConfig();
  const db = await getDb();
  const result = await db.query(
    `SELECT COUNT(*)::int AS global_pending,
       COUNT(*) FILTER (WHERE payload->>'queryScopeKey'=$1)::int AS scoped_pending
       FROM jobs
      WHERE type=$2 AND status IN ('PENDING','PROCESSING')`,
    [queryScopeKey, CLASSIFICATION_JOB_TYPE],
  );
  return {
    globalPending: Number(result.rows[0]?.global_pending || 0),
    scopedPending: Number(result.rows[0]?.scoped_pending || 0),
    maxPending: config.maxPending,
    maxPerQuery: config.maxPerQuery,
  };
}

/**
 * Admit one durable classification for a channel atomically. The advisory
 * transaction lock serializes ordinary discovery admission and the Discord
 * evidence pass, so a check-then-insert race cannot create two active
 * classification jobs for the same channel.
 */
export async function enqueueClassificationJobAtomic(
  channelId: string,
  payload: any,
  opts: Parameters<typeof enqueueJob>[2] = {},
  deps: { client?: any; jobType?: typeof CLASSIFICATION_JOB_TYPE | 'PROCESS_DISCOVERED_CHANNEL' } = {},
): Promise<DurableJob | null> {
  // The helper owns the transaction. `deps.client` exists only so tests can
  // drive the locking/admission branches; production callers must not pass a
  // client that is already inside a caller-owned transaction.
  const client = deps.client || await (await getDb()).connect();
  const ownsClient = !deps.client;
  try {
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`classification-admit:${channelId}`]);
    const active = await client.query(
      `SELECT 1 FROM jobs WHERE type=ANY($1::text[]) AND status IN ('PENDING','PROCESSING') AND payload->>'channelId'=$2 LIMIT 1`,
      [[CLASSIFICATION_JOB_TYPE, 'PROCESS_DISCOVERED_CHANNEL'], channelId],
    );
    if (active.rowCount) {
      await client.query('COMMIT');
      return null;
    }
    const job = await enqueueJob(deps.jobType || CLASSIFICATION_JOB_TYPE, payload, { ...opts, clientOverride: client });
    await client.query('COMMIT');
    return job;
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    if (ownsClient) client.release();
  }
}

export const ACTIVE_CLASSIFICATION_JOB_TYPES = [CLASSIFICATION_JOB_TYPE, 'PROCESS_DISCOVERED_CHANNEL'] as const;
export const ACTIVE_ENRICHMENT_JOB_TYPES = [
  'ENRICH_CHANNEL',
  'POST_APPROVAL_ENRICH',
  'FORCE_REVIEW_RESCAN',
  'RETRY_COMMUNITY_ACQUISITION',
  'PROCESS_DISCOVERED_CHANNEL',
  CLASSIFICATION_JOB_TYPE,
] as const;
export const STAGE1_ACTIVE_JOB_TYPES = [
  'VERIFY_CHANNEL_ADMISSION',
  ...ACTIVE_ENRICHMENT_JOB_TYPES,
] as const;

/** True while a durable classification for this channel is still claimable. */
export async function hasActiveClassificationJob(channelId: string): Promise<boolean> {
  const db = await getDb();
  const result = await db.query(
    `SELECT 1 FROM jobs WHERE type=ANY($1::text[]) AND status IN ('PENDING','PROCESSING') AND payload->>'channelId'=$2 LIMIT 1`,
    [ACTIVE_CLASSIFICATION_JOB_TYPES, channelId],
  );
  return (result.rowCount || 0) > 0;
}

/**
 * Batched page-scoped active-job lookup backed by idx_jobs_active_channel_type
 * (migration 224). Deduplicates channel IDs and short-circuits empty input.
 */
export async function getActiveJobsForChannels(
  channelIds: string[],
  types: readonly string[] = STAGE1_ACTIVE_JOB_TYPES,
): Promise<Map<string, Set<string>>> {
  const uniqueIds = [...new Set(channelIds.map(id => String(id || '').trim()).filter(Boolean))];
  const uniqueTypes = [...new Set(types.map(t => String(t || '').trim()).filter(Boolean))];
  const map = new Map<string, Set<string>>();
  if (!uniqueIds.length || !uniqueTypes.length) return map;
  const db = await getDb();
  const result = await db.query(
    `SELECT DISTINCT (payload->>'channelId') AS channel_id, type
       FROM jobs
      WHERE status IN ('PENDING','PROCESSING')
        AND (payload->>'channelId') IS NOT NULL
        AND type = ANY($1::text[])
        AND (payload->>'channelId') = ANY($2::text[])`,
    [uniqueTypes, uniqueIds],
  );
  for (const row of result.rows || []) {
    const channelId = String(row.channel_id || '');
    const type = String(row.type || '');
    if (!channelId || !type) continue;
    let set = map.get(channelId);
    if (!set) {
      set = new Set<string>();
      map.set(channelId, set);
    }
    set.add(type);
  }
  return map;
}

/**
 * Delayed query learning: classification completes after the search run has
 * already been closed, so the page's provisional sighting is reconciled to the
 * creator's real terminal outcome. Every pending sighting for this channel is
 * updated (a shared durable job may serve sightings from several runs), and
 * query-quality selection reads sightings rather than the historical page
 * counters, so correctness improves without double-counting page aggregates.
 */
export async function reconcileClassificationSighting(input: {
  channelId: string;
  funnelOutcome: string;
  countryOutcome: string;
  tradingOutcome: string;
  persisted: boolean;
  jobId?: string;
  metadata?: Record<string, unknown>;
  /** Only for rejected-country direct confirmations that skip channel insert. */
  includeAdmissionUncertain?: boolean;
}): Promise<number> {
  const db = await getDb();
  const includeAdmissionUncertain = input.includeAdmissionUncertain === true
    && input.persisted === false
    && input.funnelOutcome === 'COUNTRY_REJECTED';
  const result = await db.query(
    `UPDATE channel_sightings
        SET funnel_outcome=$2,country_outcome=$3,trading_outcome=$4,persisted=$5,
            metadata=(metadata - 'reconciledBy')||$6::jsonb
      WHERE channel_id=$1
        AND (
          funnel_outcome='CLASSIFICATION_PENDING'
          -- A maintenance sweep may finalize a sighting in the same instant a
          -- new classification is admitted. Let the newer authoritative job
          -- verdict revise that sweep-only projection once, inside a short
          -- window, then clear the marker so later jobs never rewrite
          -- historical sweep rows from unrelated runs.
          OR (
            metadata->>'reconciledBy'='MAINTENANCE_SWEEP'
            AND COALESCE((metadata->>'classificationReconciledAt')::timestamptz, observed_at)
              > now()-interval '1 hour'
          )
          OR (
            $7::boolean=true
            AND funnel_outcome='UNCERTAIN'
            AND EXISTS (
              SELECT 1
                FROM semantic_admission_sightings sas
                JOIN semantic_admission_candidates sac ON sac.id=sas.candidate_id
               WHERE sac.channel_id=channel_sightings.channel_id
                 AND sas.query_run_id=channel_sightings.query_run_id
                 AND sas.page_number IS NOT DISTINCT FROM channel_sightings.page_number
                 AND (sas.result_rank IS NULL OR sas.result_rank=channel_sightings.result_rank)
            )
          )
        )`,
    [
      input.channelId,
      input.funnelOutcome,
      input.countryOutcome,
      input.tradingOutcome,
      input.persisted,
      JSON.stringify({
        classificationReconciledAt: new Date().toISOString(),
        sightingOutcomeSource: 'CLASSIFICATION',
        ...(input.jobId ? { classificationJobId: input.jobId } : {}),
        ...(input.metadata || {}),
      }),
      includeAdmissionUncertain,
    ],
  );
  return result.rowCount || 0;
}

export interface UpsertChannelOptions {
  preserveDiscordOnUpdate?: boolean;
  allowDiscordClear?: boolean;
  freshDiscordValidation?: boolean;
  requireCountrySnapshot?: CountryPolicySnapshot;
  /** Refuse the write when a concurrent decision changed these projections. */
  requireStatusSnapshot?: {
    country?: string | null;
    country_status?: string | null;
    scan_status?: string | null;
    trading_status?: string | null;
  };
}

export async function upsertChannelWithResult(channel: ChannelRecord, options?: UpsertChannelOptions): Promise<boolean> {
  const db = await getDb();
  const client = await db.connect();
  try {
    await client.query('BEGIN');
    const prior = await client.query(
      `SELECT quality_score,trading_status,country,country_status,scan_status,${DISCORD_PROJECTION_WRITE_COLUMNS.join(',')} FROM channels WHERE channel_id=$1 FOR UPDATE`,
      [channel.channel_id]
    );
    // The row is locked above for this transaction. A classification-only write
    // must not push its stale Discord snapshot over a validation result that
    // committed while classification was running. Ordinary writes get the
    // narrower A1 guard: a stale snapshot cannot clear/replace a serving invite
    // or erase a retained uncertainty marker. The authoritative inspection
    // upsert passes `freshDiscordValidation` so fresh validation outcomes
    // (including operational failures and retry-pending evidence) apply.
    const locked = prior.rowCount ? prior.rows[0] : null;
    // A slow country revalidation must not write its snapshot over a
    // concurrent rejection or confirmation. The row lock makes this check and
    // the write one atomic decision.
    if (options?.requireCountrySnapshot && locked
      && !countryPolicySnapshotMatches(
        countryPolicySnapshotFromRow(locked),
        options.requireCountrySnapshot,
      )) {
      await client.query('COMMIT');
      return false;
    }
    if (options?.requireStatusSnapshot && locked) {
      const expected = options.requireStatusSnapshot;
      const changed = (expected.country !== undefined && String(locked.country || '') !== String(expected.country || ''))
        || (expected.country_status !== undefined && String(locked.country_status || '') !== String(expected.country_status || ''))
        || (expected.scan_status !== undefined && String(locked.scan_status || '') !== String(expected.scan_status || ''))
        || (expected.trading_status !== undefined && String(locked.trading_status || '') !== String(expected.trading_status || ''));
      if (changed) {
        await client.query('COMMIT');
        return false;
      }
    }
    // A confirmed trading decision is authoritative. A stale classifier,
    // composition policy, enrichment pass, or review projection must never
    // overwrite it through the ordinary upsert path. The lock makes this check
    // and the write atomic; the DB trigger is the backstop for direct SQL.
    if (locked && isConfirmedTradingDowngrade({
      lockedTradingStatus: locked.trading_status,
      incomingTradingStatus: channel.trading_status,
    })) {
      await client.query('COMMIT');
      return false;
    }
    const preserveDiscord = options?.preserveDiscordOnUpdate === true
      || shouldRetainLockedDiscordProjection(channel, locked, options);
    if (preserveDiscord && locked) {
      channel = overlayLockedDiscordProjection(channel, locked);
    }
    try {
      await writeChannelUpsert(client, channel, { preserveDiscordOnUpdate: preserveDiscord });
    } catch (error) {
      // The initial SELECT cannot lock a row that does not exist. If another
      // worker inserts a confirmed row before this conflict update, the DB
      // trigger refuses the downgrade. Treat that expected race as a preserved
      // write so callers can return the authoritative confirmed row.
      if (isConfirmedTradingProtectionError(error)) {
        await client.query('ROLLBACK');
        return false;
      }
      throw error;
    }
    if (prior.rowCount) {
      const before = isQualityCreator(prior.rows[0].trading_status, Number(prior.rows[0].quality_score || 0));
      const after = isQualityCreator(channel.trading_status || 'UNCERTAIN', Number(channel.quality_score || 0));
      if (before !== after) {
        const { refreshCountryNativeProjectionsForCreator } = await import('./countryNativeIntelligence');
        await refreshCountryNativeProjectionsForCreator(channel.channel_id, client);
      }
    }
    await client.query('COMMIT');
    return true;
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

/** Compatibility wrapper for callers that only need the write side effect. */
export async function upsertChannel(channel: ChannelRecord, options?: Omit<UpsertChannelOptions, 'requireCountrySnapshot' | 'requireStatusSnapshot'>): Promise<void> {
  await upsertChannelWithResult(channel, options);
}

/**
 * Targeted update for quality_score / quality_breakdown that avoids overwriting
 * unrelated channel columns while preserving upsertChannelWithResult's
 * isQualityCreator transition hook for COUNTRY_NATIVE projections.
 */
export async function updateChannelQuality(
  channelId: string,
  qualityScore: number,
  qualityBreakdown: ChannelRecord['quality_breakdown'],
): Promise<boolean> {
  const db = await getDb();
  const client = await db.connect();
  try {
    await client.query('BEGIN');
    const prior = await client.query(
      `SELECT quality_score, trading_status FROM channels WHERE channel_id=$1 FOR UPDATE`,
      [channelId],
    );
    if (!prior.rowCount) {
      await client.query('COMMIT');
      return false;
    }
    await client.query(
      `UPDATE channels SET quality_score=$2, quality_breakdown=$3, updated_at=now() WHERE channel_id=$1`,
      [channelId, qualityScore, qualityBreakdown ? stringifyWellFormedJson(qualityBreakdown) : null],
    );
    const before = isQualityCreator(prior.rows[0].trading_status, Number(prior.rows[0].quality_score || 0));
    const after = isQualityCreator(prior.rows[0].trading_status, Number(qualityScore || 0));
    if (before !== after) {
      const { refreshCountryNativeProjectionsForCreator } = await import('./countryNativeIntelligence');
      await refreshCountryNativeProjectionsForCreator(channelId, client);
    }
    await client.query('COMMIT');
    return true;
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

/**
 * Delayed reconciliation sweep for provisional sightings that a classification
 * job could not update itself (for example a completion racing the search
 * worker's page-end sighting insert, or a crashed reconciliation). Only
 * definitive channel projections are applied; placeholders with no active job
 * stay pending so a later-day classification can still fill in the truth.
 */
export async function reconcileStaleClassificationSightings(limit = 200): Promise<{reconciled:number;orphaned:number}> {
  const db = await getDb();
  const bounded = Math.min(Math.max(Math.trunc(Number(limit) || 200), 1), 1000);
  // Single pass over active jobs (materialized once for a Hash Anti Join
  // instead of per-sighting index probes) and pending sightings, joining
  // channels only for rows with no active job. Stale and orphan candidates are
  // disjoint (channel exists vs missing) and independently capped at `bounded`
  // in (observed_at, id) order, matching the prior two-query semantics.
  const res = await db.query(
    `WITH active_jobs AS MATERIALIZED (
       SELECT DISTINCT j.payload->>'channelId' AS channel_id
         FROM jobs j
        WHERE j.type=ANY($2::text[]) AND j.status IN ('PENDING','PROCESSING')
          AND j.payload->>'channelId' IS NOT NULL
     ), pending_sightings AS MATERIALIZED (
       SELECT s.id, s.channel_id, s.observed_at
         FROM channel_sightings s
        WHERE s.funnel_outcome='CLASSIFICATION_PENDING'
          AND s.observed_at > now()-interval '14 days'
     ), candidates AS (
       SELECT ps.id, ps.observed_at,
              CASE WHEN c.channel_id IS NULL THEN 'ORPHAN' ELSE 'STALE' END AS kind,
              c.country_status, c.trading_status
         FROM pending_sightings ps
         LEFT JOIN channels c ON c.channel_id=ps.channel_id
        WHERE NOT EXISTS (SELECT 1 FROM active_jobs aj WHERE aj.channel_id=ps.channel_id)
          AND (
            (c.channel_id IS NOT NULL AND c.scan_status <> 'CLASSIFICATION_PENDING')
            OR (c.channel_id IS NULL AND ps.observed_at < now()-interval '5 minutes')
          )
     ), bounded AS (
       SELECT id, kind, country_status, trading_status
         FROM (
           SELECT id, kind, country_status, trading_status,
                  ROW_NUMBER() OVER (PARTITION BY kind ORDER BY observed_at, id) AS rn
             FROM candidates
         ) ranked
        WHERE rn <= $1::int
     ), updated_stale AS (
       UPDATE channel_sightings s
          SET funnel_outcome=CASE
                WHEN b.country_status='REJECTED' THEN 'COUNTRY_REJECTED'
                WHEN b.trading_status IN ('HUMAN_REJECTED','NON_TRADING') THEN 'NON_TRADING'
                WHEN b.trading_status IS NULL THEN 'UNCERTAIN'
                ELSE b.trading_status
              END,
              country_outcome=b.country_status,
              trading_outcome=COALESCE(b.trading_status,'UNCERTAIN'),
              persisted=true,
              metadata=s.metadata||jsonb_build_object('classificationReconciledAt',now()::text,'reconciledBy','MAINTENANCE_SWEEP')
         FROM bounded b
        WHERE b.kind='STALE' AND s.id=b.id
        RETURNING s.id
     ), updated_orphans AS (
       UPDATE channel_sightings s
          SET funnel_outcome='UNCERTAIN',persisted=false,
              metadata=s.metadata||jsonb_build_object('classificationReconciledAt',now()::text,'reconciledBy','MAINTENANCE_SWEEP')
         FROM bounded b
        WHERE b.kind='ORPHAN' AND s.id=b.id
        RETURNING s.id
     )
     SELECT
       (SELECT COUNT(*)::int FROM updated_stale) AS reconciled,
       (SELECT COUNT(*)::int FROM updated_orphans) AS orphaned`,
    [bounded, [CLASSIFICATION_JOB_TYPE, 'PROCESS_DISCOVERED_CHANNEL', 'ENRICH_CHANNEL']],
  );
  const row = res.rows[0] || {};
  return { reconciled: Number(row.reconciled || 0), orphaned: Number(row.orphaned || 0) };
}

export async function getCountryVocabularies(): Promise<CountryVocabulary[]> {
  const db = await getDb();
  const res = await db.query('SELECT * FROM country_vocabularies ORDER BY country');
  return res.rows.map(r => ({ country: r.country, languages: parseJson(r.languages, []), native_trading_terminology: parseJson(r.native_trading_terminology, []), popular_instruments: parseJson(r.popular_instruments, []), local_market_phrases: parseJson(r.local_market_phrases, []), common_content_format_names: parseJson(r.common_content_format_names, []) }));
}

export async function saveCountryVocabulary(vocab: CountryVocabulary): Promise<void> {
  const db = await getDbNoInit().catch(getDb);
  await db.query(`INSERT INTO country_vocabularies(country,languages,native_trading_terminology,popular_instruments,local_market_phrases,common_content_format_names) VALUES($1,$2,$3,$4,$5,$6)
    ON CONFLICT(country) DO UPDATE SET languages=excluded.languages,native_trading_terminology=excluded.native_trading_terminology,popular_instruments=excluded.popular_instruments,local_market_phrases=excluded.local_market_phrases,common_content_format_names=excluded.common_content_format_names`, [vocab.country, JSON.stringify(vocab.languages), JSON.stringify(vocab.native_trading_terminology), JSON.stringify(vocab.popular_instruments), JSON.stringify(vocab.local_market_phrases), JSON.stringify(vocab.common_content_format_names)]);
}

/**
 * Startup-safe vocabulary seeding. Unlike saveCountryVocabulary (explicit
 * admin replacement), this never replaces a non-empty learned field: it
 * inserts missing country rows and fills only empty fields. Learned
 * vocabulary therefore survives every process restart.
 */
export async function seedCountryVocabularyIfMissing(vocab: CountryVocabulary): Promise<void> {
  const db = await getDbNoInit().catch(getDb);
  const empty = (column: string) => `(${column} IS NULL OR ${column} = '[]'::jsonb)`;
  await db.query(
    `INSERT INTO country_vocabularies(country,languages,native_trading_terminology,popular_instruments,local_market_phrases,common_content_format_names)
     VALUES($1,$2,$3,$4,$5,$6)
     ON CONFLICT(country) DO UPDATE SET
       languages = CASE WHEN ${empty('country_vocabularies.languages')} THEN EXCLUDED.languages ELSE country_vocabularies.languages END,
       native_trading_terminology = CASE WHEN ${empty('country_vocabularies.native_trading_terminology')} THEN EXCLUDED.native_trading_terminology ELSE country_vocabularies.native_trading_terminology END,
       popular_instruments = CASE WHEN ${empty('country_vocabularies.popular_instruments')} THEN EXCLUDED.popular_instruments ELSE country_vocabularies.popular_instruments END,
       local_market_phrases = CASE WHEN ${empty('country_vocabularies.local_market_phrases')} THEN EXCLUDED.local_market_phrases ELSE country_vocabularies.local_market_phrases END,
       common_content_format_names = CASE WHEN ${empty('country_vocabularies.common_content_format_names')} THEN EXCLUDED.common_content_format_names ELSE country_vocabularies.common_content_format_names END`,
    [vocab.country, JSON.stringify(vocab.languages), JSON.stringify(vocab.native_trading_terminology), JSON.stringify(vocab.popular_instruments), JSON.stringify(vocab.local_market_phrases), JSON.stringify(vocab.common_content_format_names)],
  );
}

export async function getExcludedCountries(): Promise<ExcludedCountry[]> { const db=await getDb(); const res=await db.query('SELECT * FROM excluded_countries ORDER BY country_name'); return res.rows; }
export async function addExcludedCountry(country: ExcludedCountry): Promise<void> { const db=await getDbNoInit().catch(getDb); await db.query('INSERT INTO excluded_countries(country_name,reason) VALUES($1,$2) ON CONFLICT(country_name) DO UPDATE SET reason=excluded.reason',[country.country_name,country.reason]); }
export async function removeExcludedCountry(countryName: string): Promise<void> { const db=await getDb(); await db.query('DELETE FROM excluded_countries WHERE country_name=$1',[countryName]); }

export type QueuePauseStates = {
  searchJobs: boolean;
  channelProcessing: boolean;
  discordValidation: boolean;
};

async function loadQueuePauseStates(): Promise<QueuePauseStates> {
  const db = await getDb();
  const controls = await db.query('SELECT queue_name,is_paused FROM queue_controls');
  const paused: Record<string, boolean> = {};
  controls.rows.forEach(r => { paused[r.queue_name] = !!r.is_paused; });
  return {
    searchJobs: !!paused.search_jobs,
    channelProcessing: !!paused.channel_processing,
    discordValidation: !!paused.discord_validation,
  };
}

async function loadCommunityRetryStatus(): Promise<QueueStatus['communityRetry']> {
  const db = await getDb();
  const retryDiagnostics = await db.query(`SELECT
    COUNT(*) FILTER (WHERE status='PENDING' AND run_after<=now())::int AS due_pending,
    COUNT(*) FILTER (WHERE status='PENDING' AND run_after<=now() AND COALESCE(last_error,'') LIKE '%BROWSER_RUNTIME_UNAVAILABLE%')::int AS due_browser_blocked,
    COUNT(*) FILTER (WHERE status='PENDING' AND run_after<=now() AND COALESCE(payload->>'reconciliationStatus','NONE')='RECONCILIATION_REQUIRED')::int AS due_reconciliation_blocked,
    COUNT(*) FILTER (WHERE status='PENDING' AND run_after<=now() AND (COALESCE(last_error,'') LIKE '%BROWSER_RUNTIME_UNAVAILABLE%' OR COALESCE(payload->>'reconciliationStatus','NONE')='RECONCILIATION_REQUIRED'))::int AS due_any_blocked,
    COUNT(*) FILTER (WHERE status='PROCESSING')::int AS processing,
    COUNT(*) FILTER (WHERE status='PROCESSING' AND locked_at < now()-interval '15 minutes')::int AS stale_processing,
    MIN(run_after) FILTER (WHERE status='PENDING' AND run_after<=now()) AS oldest_due_at,
    MIN(locked_at) FILTER (WHERE status='PROCESSING') AS oldest_processing_at
    FROM jobs WHERE type='RETRY_COMMUNITY_ACQUISITION' AND status IN ('PENDING','PROCESSING')`);
  const retry = retryDiagnostics.rows[0] || {};
  const duePending = Number(retry.due_pending || 0);
  const browserUnavailable = browserCapabilityIsUnavailable();
  const dueBrowserBlocked = browserUnavailable ? Number(retry.due_browser_blocked || 0) : 0;
  const dueReconciliationBlocked = Number(retry.due_reconciliation_blocked || 0);
  const dueBlockedUnion = browserUnavailable ? Number(retry.due_any_blocked || 0) : dueReconciliationBlocked;
  return {
    duePending,
    dueBrowserBlocked,
    dueReconciliationBlocked,
    dueClaimable: Math.max(0, duePending - dueBlockedUnion),
    processing: Number(retry.processing || 0),
    staleProcessing: Number(retry.stale_processing || 0),
    oldestDueAt: iso(retry.oldest_due_at),
    oldestProcessingAt: iso(retry.oldest_processing_at),
  };
}

async function loadQueueStatus(): Promise<QueueStatus> {
  const db=await getDb();
  const depths=await db.query(`SELECT type, COUNT(*)::int count FROM jobs WHERE status IN ('PENDING','PROCESSING') GROUP BY type`);
  const pauseStates=await loadQueuePauseStates();
  const typeCount=(types:string[])=>depths.rows.filter(r=>types.includes(r.type)).reduce((a,r)=>a+r.count,0);
  const pending=await db.query(`SELECT id,type,status,priority,run_after,created_at,last_error FROM jobs WHERE status IN ('PENDING','PROCESSING') ORDER BY priority DESC,created_at ASC LIMIT 100`);
  const communityRetry=await loadCommunityRetryStatus();
  const [classificationRows, searchWorkerRows] = await Promise.all([
    db.query(
      `SELECT status, COALESCE(payload->>'source','UNKNOWN') AS source, COUNT(*)::int AS count, MIN(created_at) AS oldest_created_at
         FROM jobs WHERE type=ANY($1::text[]) AND status IN ('PENDING','PROCESSING')
        GROUP BY status, COALESCE(payload->>'source','UNKNOWN')`,
      [[CLASSIFICATION_JOB_TYPE, 'PROCESS_DISCOVERED_CHANNEL']],
    ),
    db.query(`SELECT COUNT(DISTINCT locked_by)::int AS busy FROM jobs WHERE status='PROCESSING' AND type IN ('SEARCH_YOUTUBE','MANUAL_SEARCH_PAGE')`),
  ]);
  const classificationConfig = resolveClassificationDecouplingConfig();
  const classificationBySource = new Map<string, { source: string; pending: number; processing: number; oldestPendingAt: string | null }>();
  let classificationPending = 0;
  let classificationProcessing = 0;
  let classificationOldestPendingAt: string | null = null;
  for (const row of classificationRows.rows) {
    const count = Number(row.count || 0);
    const sourceKey = String(row.source || 'UNKNOWN');
    const bucket = classificationBySource.get(sourceKey) || { source: sourceKey, pending: 0, processing: 0, oldestPendingAt: null };
    const createdAt = iso(row.oldest_created_at);
    if (row.status === 'PENDING') {
      classificationPending += count;
      bucket.pending += count;
      if (createdAt && (!bucket.oldestPendingAt || createdAt < bucket.oldestPendingAt)) bucket.oldestPendingAt = createdAt;
      if (createdAt && (!classificationOldestPendingAt || createdAt < classificationOldestPendingAt)) classificationOldestPendingAt = createdAt;
    } else if (row.status === 'PROCESSING') {
      classificationProcessing += count;
      bucket.processing += count;
    }
    classificationBySource.set(sourceKey, bucket);
  }
  const searchConfigured = resolveSearchWorkerCount() + Math.max(1, Number(process.env.MANUAL_SEARCH_WORKER_CONCURRENCY || 1));
  const now=Date.now();
  const pendingWork=pending.rows.map(r=>({id:r.id,type:r.type,status:r.status,priority:r.priority||0,ageMs:Math.max(0,now-new Date(r.created_at).getTime()),waitingReason:r.status==='PROCESSING'?'waiting_for_worker':String(r.last_error||'').match(/BROWSER_RUNTIME_UNAVAILABLE/i)?'waiting_for_browser_runtime':new Date(r.run_after).getTime()>now?(String(r.last_error||'').match(/rate.?limit|429/i)?'waiting_for_youtube_rate_limit':String(r.last_error||'').match(/quota|provider.*cool/i)?'waiting_for_quota':'retry_at'):'waiting_for_worker',retryAt:r.status==='PENDING'&&new Date(r.run_after).getTime()>now?iso(r.run_after):null,lastProviderError:r.last_error||null}));
  return { searchJobs:{depth:typeCount(['SEARCH_YOUTUBE','MANUAL_SEARCH_PAGE','AUTONOMOUS_DISCOVERY_CYCLE']),isPaused:pauseStates.searchJobs}, channelProcessing:{depth:typeCount(['PROCESS_CHANNEL','ENRICH_CHANNEL']),isPaused:pauseStates.channelProcessing}, discordValidation:{depth:typeCount(['INSPECT_DISCORD']),isPaused:pauseStates.discordValidation}, communityRetry,pendingWork,classificationQueue:{pending:classificationPending,processing:classificationProcessing,oldestPendingAt:classificationOldestPendingAt,enabled:classificationConfig.enabled,maxPending:classificationConfig.maxPending,bySource:[...classificationBySource.values()].sort((a,b)=>a.source.localeCompare(b.source))},searchWorkers:{configured:searchConfigured,busy:Number(searchWorkerRows.rows[0]?.busy||0)} };
}

/**
 * Queue status is read by the status API and startup diagnostics. Each uncached
 * read issues several queries over the active jobs table, including diagnostic
 * aggregates for RETRY_COMMUNITY_ACQUISITION and classificationQueue.bySource.
 * A one-second cache removes fan-out while keeping queue pause changes
 * immediate: every queue-control mutation invalidates both caches explicitly.
 *
 * Workers that only need pause flags or community-retry post-claim state use
 * the narrower helpers below so they never pay for unrelated jobs scans.
 *
 * The cache is process-local, matching the current single-replica runtime. A
 * multi-replica deployment would need cross-process invalidation; until then
 * the TTL bounds any staleness caused by an out-of-band queue-control write.
 */
export const QUEUE_STATUS_CACHE_TTL_MS = 1_000;
const queueStatusCache = createBriefCache(loadQueueStatus, QUEUE_STATUS_CACHE_TTL_MS);
const queuePauseStatesCache = createBriefCache(loadQueuePauseStates, QUEUE_STATUS_CACHE_TTL_MS);

export function invalidateQueueStatusCache(): void {
  queueStatusCache.invalidate();
  queuePauseStatesCache.invalidate();
}

export async function getQueueStatus(): Promise<QueueStatus> {
  return queueStatusCache.get();
}

/** Cached pause-flag read for hot worker loops that do not need queue depths. */
export async function getQueuePauseStates(): Promise<QueuePauseStates> {
  return queuePauseStatesCache.get();
}

/** Uncached pause-flag read for maintenance checks that must bypass cache. */
export async function getQueuePauseStatesFresh(): Promise<QueuePauseStates> {
  return loadQueuePauseStates();
}

/** Uncached community-retry diagnostic read for post-claim worker checks. */
export async function getCommunityRetryStatusFresh(): Promise<QueueStatus['communityRetry']> {
  return loadCommunityRetryStatus();
}

/** Uncached status read for diagnostics that must reflect post-claim state. */
export async function getQueueStatusFresh(): Promise<QueueStatus> {
  return loadQueueStatus();
}

/**
 * Fresh production-depth read for recovery admission. This deliberately
 * bypasses the brief status cache: recovery work must not be admitted from a
 * backlog snapshot taken before newly arrived production jobs. The type set
 * covers the searchJobs, channelProcessing, and classificationQueue depths
 * reported by queue status. Classification is included intentionally: recovery
 * must not compete with a live discovery backlog that is still being
 * classified, even before those jobs reach ENRICH_CHANNEL.
 */
export async function getProductionBacklogDepth(): Promise<number> {
  const db=await getDb();
  const res=await db.query(`SELECT COUNT(*)::int AS count FROM jobs WHERE status IN ('PENDING','PROCESSING') AND type IN ('SEARCH_YOUTUBE','MANUAL_SEARCH_PAGE','AUTONOMOUS_DISCOVERY_CYCLE','PROCESS_CHANNEL','ENRICH_CHANNEL',$1,'PROCESS_DISCOVERED_CHANNEL')`,[CLASSIFICATION_JOB_TYPE]);
  return Number(res.rows[0]?.count||0);
}

/**
 * Active work that may still mutate a channel's scan/trading projection:
 * ordinary enrichment, post-approval/force rechecks, and an already-queued
 * classification. Rediscovery must not project a live row COMPLETED while any
 * of these still owns the channel.
 */
export async function hasActiveEnrichmentJob(channelId: string, excludeJobId?: string | null): Promise<boolean> {
  const db = await getDb();
  const res = await db.query(
    `SELECT 1 FROM jobs
      WHERE type IN ('ENRICH_CHANNEL','POST_APPROVAL_ENRICH','FORCE_REVIEW_RESCAN','RETRY_COMMUNITY_ACQUISITION','PROCESS_DISCOVERED_CHANNEL',$2)
        AND status IN ('PENDING','PROCESSING')
        AND payload->>'channelId'=$1
        AND ($3::uuid IS NULL OR id <> $3::uuid)
      LIMIT 1`,
    [channelId, CLASSIFICATION_JOB_TYPE, excludeJobId || null],
  );
  return Boolean(res.rowCount);
}

export async function toggleQueuePause(queueName:string,isPaused:boolean):Promise<void>{
  const db=await getDb();
  await db.query('INSERT INTO queue_controls(queue_name,is_paused) VALUES($1,$2) ON CONFLICT(queue_name) DO UPDATE SET is_paused=excluded.is_paused',[queueName,isPaused]);
  // Pause/resume must take effect on the next worker tick, not after the cache
  // TTL. Invalidate only after the write commits.
  invalidateQueueStatusCache();
}

export function getYouTubeKeyPool(): string[] { return getConfiguredYouTubeKeys(); }
/**
 * P0 group-aware budget (CORE infrastructure).
 * Uses distinct QUOTA_GROUP projects + ungrouped keys. Falls back to legacy
 * per-key sum when no groups are configured, preserving deterministic replay
 * for existing deployments. Per-key unit value remains E (pilot, not frozen).
 */
/**
 * Configured keys that can actually spend official quota. Suspended and
 * daily-exhausted keys contribute zero; temporary cooling keys are retained so
 * a short rate-limit window does not collapse the daily planning budget to 0.
 */
export function usableYouTubeProviders(){
  const configured=getConfiguredYouTubeProviders();
  const usable=configured.filter(provider=>{
    // Suspended keys have zero usable capacity. Daily-exhausted keys remain in
    // the budget because quota_tracker.units_used still includes their spend;
    // removing them would understate consumption and over-admit healthy keys.
    return youtubeProviderCooldown.status(provider.key).status!=='Suspended';
  });
  return usable;
}
export function getDailyYouTubeQuotaBudget():number{const perKey=Number(process.env.YOUTUBE_DAILY_QUOTA_PER_KEY||'10000');const providers=usableYouTubeProviders();const map=describeQuotaProjectMap(providers);if(map.projectCount===0)return calculateYouTubeDailyBudget(providers.length,perKey);return calculateEffectiveYouTubeBudget(providers,perKey);}
export function describeYouTubeQuotaProjectMap(){const providers=usableYouTubeProviders();const perKey=Math.max(1,Number(process.env.YOUTUBE_DAILY_QUOTA_PER_KEY||'10000'));const map=describeQuotaProjectMap(providers);return {...map,perKey,effectiveBudget:calculateEffectiveYouTubeBudget(providers,perKey),legacyKeySumBudget:calculateYouTubeDailyBudget(providers.length,perKey)};}
export interface KeyQuotaUsage { keyIndex:number; maskedKey:string; unitsUsed:number; remaining:number; limit:number; isActive:boolean; status:YouTubeProviderOperationalStatus; retryAt:string|null; /** Quota project attribution; remaining is project-level capacity when set. */ quotaGroup?:string|null; projectUnitsUsed?:number; }

export interface YouTubeInvalidInputQuarantine {
  inputKind: string;
  inputValue: string;
  operation: string;
  firstSeen: string | null;
  lastSeen: string | null;
  hits: number;
  expiresAt: string | null;
}

/** Durable memory of inputs that recently produced HTTP 400/404/422 from
 * YouTube (bad channel IDs, invalid query shapes). Readers must treat an
 * expired row as absent; writers prune expired rows opportunistically. */
export async function recordYouTubeInvalidInput(
  provider: string,
  inputKind: string,
  inputValue: string,
  operation: string,
  ttlMs: number,
  requestSignature: string,
): Promise<void> {
  if (!provider || !inputKind || !inputValue || !operation || !requestSignature || !Number.isFinite(ttlMs) || ttlMs <= 0) return;
  const db = await getDb();
  await db.query(`INSERT INTO youtube_invalid_input_quarantine(provider,input_kind,input_value,operation,request_signature,first_seen,last_seen,hits,expires_at)
    VALUES($1,$2,$3,$4,$5,now(),now(),1,now()+($6||' milliseconds')::interval)
    ON CONFLICT(provider,input_kind,input_value,operation,request_signature)
    DO UPDATE SET last_seen=now(),hits=youtube_invalid_input_quarantine.hits+1,expires_at=now()+($6||' milliseconds')::interval`,
    [provider, inputKind, inputValue, operation, requestSignature, String(Math.trunc(ttlMs))]);
  await db.query(`DELETE FROM youtube_invalid_input_quarantine WHERE expires_at <= now()`).catch(() => undefined);
}

export async function isYouTubeInputQuarantined(
  provider: string,
  inputKind: string,
  inputValue: string,
  operation: string,
  requestSignature: string,
): Promise<boolean> {
  if (!provider || !inputKind || !inputValue || !operation || !requestSignature) return false;
  const db = await getDb();
  const res = await db.query(
    `SELECT 1 FROM youtube_invalid_input_quarantine
      WHERE provider=$1 AND input_kind=$2 AND input_value=$3 AND operation=$4 AND request_signature=$5
        AND expires_at > now() LIMIT 1`,
    [provider, inputKind, inputValue, operation, requestSignature],
  );
  return (res.rowCount || 0) > 0;
}

export interface YouTubeProviderSuspensionRow {
  keyFingerprint: string;
  keyIndex: number;
  envName: string;
  quotaGroup: string;
  status: string;
  observedAt: string | null;
  retryAfter: string | null;
  reason: string;
  probeCount: number;
}

/** Durably records a suspended/dead provider key by fingerprint (never the
 * key itself) so restarts cannot cause reprobing. Re-recording bumps the
 * probe count and refreshes the retry horizon. */
export async function recordYouTubeProviderSuspension(row: { keyFingerprint: string; keyIndex?: number; envName?: string; quotaGroup?: string; status?: string; retryAfterMs?: number; reason?: string }): Promise<void> {
  if (!row.keyFingerprint) return;
  const db = await getDb();
  await db.query(`INSERT INTO youtube_provider_suspension(key_fingerprint,key_index,env_name,quota_group,status,observed_at,retry_after,reason,probe_count)
    VALUES($1,$2,$3,$4,$5,now(),now()+($6||' milliseconds')::interval,$7,1)
    ON CONFLICT(key_fingerprint) DO UPDATE SET key_index=excluded.key_index,env_name=excluded.env_name,quota_group=excluded.quota_group,status=excluded.status,observed_at=now(),retry_after=now()+($6||' milliseconds')::interval,reason=excluded.reason,probe_count=youtube_provider_suspension.probe_count+1`,
    [row.keyFingerprint, row.keyIndex || 0, row.envName || '', row.quotaGroup || '', row.status || 'SUSPENDED', String(Math.trunc(row.retryAfterMs && row.retryAfterMs > 0 ? row.retryAfterMs : 24 * 60 * 60_000)), row.reason || '']);
}

export async function clearYouTubeProviderSuspension(keyFingerprint: string): Promise<void> {
  if (!keyFingerprint) return;
  const db = await getDb();
  await db.query(`DELETE FROM youtube_provider_suspension WHERE key_fingerprint=$1`, [keyFingerprint]);
}

/** Suspension rows whose retry horizon has not passed (hydrate at startup).
 * Prunes ancient rows opportunistically so removed keys do not accumulate. */
export async function loadActiveYouTubeProviderSuspensions(): Promise<YouTubeProviderSuspensionRow[]> {
  const db = await getDb();
  const res = await db.query(`SELECT key_fingerprint,key_index,env_name,quota_group,status,observed_at,retry_after,reason,probe_count FROM youtube_provider_suspension WHERE retry_after > now() ORDER BY observed_at`);
  await db.query(`DELETE FROM youtube_provider_suspension WHERE retry_after < now() - interval '30 days'`).catch(() => undefined);
  return res.rows.map(item => ({
    keyFingerprint: String(item.key_fingerprint),
    keyIndex: Number(item.key_index || 0),
    envName: String(item.env_name || ''),
    quotaGroup: String(item.quota_group || ''),
    status: String(item.status || 'SUSPENDED'),
    observedAt: item.observed_at ? new Date(item.observed_at).toISOString() : null,
    retryAfter: item.retry_after ? new Date(item.retry_after).toISOString() : null,
    reason: String(item.reason || ''),
    probeCount: Number(item.probe_count || 0),
  }));
}
export interface QuotaInfoExtended { unitsUsed:number; dailyLimit:number; lastReset:string; totalKeys:number; keyUsage:KeyQuotaUsage[]; }

type QueryExecutor={query:(text:string,values?:any[])=>Promise<any>};
async function ensureYouTubeQuotaDay(db:QueryExecutor, today:string, limit:number):Promise<void>{
  await db.query(`INSERT INTO quota_tracker(id,units_used,daily_limit,last_reset) VALUES('youtube',0,$1,$2)
    ON CONFLICT(id) DO UPDATE SET units_used=CASE WHEN quota_tracker.last_reset<>excluded.last_reset THEN 0 ELSE quota_tracker.units_used END,daily_limit=excluded.daily_limit,last_reset=excluded.last_reset`,[limit,today]);
}

async function ensureYouTubeKeyRows(db:QueryExecutor, today:string, keys:string[], perKey:number):Promise<void>{
  for(const [index,key] of keys.entries()) await db.query(`INSERT INTO youtube_key_quota_usage(quota_day,key_fingerprint,key_index,units_used,daily_limit) VALUES($1,$2,$3,0,$4)
    ON CONFLICT(quota_day,key_fingerprint) DO UPDATE SET key_index=excluded.key_index,daily_limit=excluded.daily_limit,updated_at=now()`,[today,fingerprintYouTubeKey(key),index+1,perKey]);
}

/**
 * Charge exactly one per-key/day row inside the official-charge transaction.
 * The old all-keys upsert locked every configured key before the singleton
 * tracker update. A charge that paused between statements then held those key
 * rows while a second charge held the tracker and waited for a key row,
 * creating a lock-order convoy across every YouTube worker. This statement
 * touches only the charged key and increments atomically.
 */
async function incrementYouTubeKeyQuota(db:QueryExecutor, quotaDay:string, keyFingerprint:string, keyIndex:number, units:number, perKey:number):Promise<void>{
  await db.query(`INSERT INTO youtube_key_quota_usage(quota_day,key_fingerprint,key_index,units_used,daily_limit)
    VALUES($1,$2,$3,$4,$5)
    ON CONFLICT(quota_day,key_fingerprint) DO UPDATE SET
      units_used=youtube_key_quota_usage.units_used+excluded.units_used,
      key_index=excluded.key_index,
      daily_limit=excluded.daily_limit,
      updated_at=now()`,[quotaDay,keyFingerprint,keyIndex,units,perKey]);
}

/**
 * Lock the singleton tracker first, then sample the Pacific day. A reservation
 * that waited on the tracker across midnight must roll over to the new day, not
 * write the prior day back and erase usage recorded by the newer-day writer.
 */
async function lockAndRollYouTubeQuotaTracker(db:QueryExecutor, dailyBudget:number):Promise<string>{
  await db.query(`INSERT INTO quota_tracker(id,units_used,daily_limit,last_reset)
    VALUES('youtube',0,$1,$2)
    ON CONFLICT(id) DO NOTHING`,[dailyBudget,getYouTubeQuotaDay()]);
  const locked=await db.query(`SELECT last_reset FROM quota_tracker WHERE id='youtube' FOR UPDATE`);
  const quotaDay=getYouTubeQuotaDay();
  if (String(locked.rows[0]?.last_reset||'')!==quotaDay) {
    await db.query(`UPDATE quota_tracker SET units_used=0,daily_limit=$1,last_reset=$2 WHERE id='youtube'`,[dailyBudget,quotaDay]);
  } else {
    await db.query(`UPDATE quota_tracker SET daily_limit=$1 WHERE id='youtube'`,[dailyBudget]);
  }
  return quotaDay;
}

/**
 * SQL expression for live PROBE-origin leases. It is embedded in the same
 * statement as the tracker/reservation totals so all three share one snapshot;
 * the per-day advisory lock separately serializes probe lease insertion.
 */
async function activeProbeLeaseUnitsExpression(db:QueryExecutor):Promise<string>{
  const table=await db.query(`SELECT to_regclass('public.youtube_key_cap_shadow_leases') AS oid`);
  return table.rows[0]?.oid
    ? `COALESCE((SELECT SUM(reserved_units) FROM youtube_key_cap_shadow_leases WHERE allocation='PROBE' AND expires_at>now()),0)::int`
    : `0::int`;
}

/**
 * Atomic Pacific-day rollover plus charge for the singleton quota tracker.
 * The row lock is acquired before the day is sampled, so a lock wait that
 * crosses Pacific midnight cannot write the prior day back over a newer-day
 * tracker. The lock is held only for the final update and commit.
 */
async function incrementYouTubeQuotaTracker(db:QueryExecutor, limit:number, units:number):Promise<void>{
  await db.query(`INSERT INTO quota_tracker(id,units_used,daily_limit,last_reset)
    VALUES('youtube',0,$1,$2)
    ON CONFLICT(id) DO NOTHING`,[limit,getYouTubeQuotaDay()]);
  await db.query(`SELECT id FROM quota_tracker WHERE id='youtube' FOR UPDATE`);
  const trackerDay=getYouTubeQuotaDay();
  await db.query(`UPDATE quota_tracker
    SET units_used=CASE WHEN last_reset<>$1 THEN $2 ELSE units_used+$2 END,
        daily_limit=$3,
        last_reset=$1
    WHERE id='youtube'`,[trackerDay,units,limit]);
}

export async function getQuota():Promise<QuotaInfoExtended>{
  const db=await getDb(); const today=getYouTubeQuotaDay(); const keys=getYouTubeKeyPool(); const perKey=Math.max(1,Number(process.env.YOUTUBE_DAILY_QUOTA_PER_KEY||'10000')); const limit=getDailyYouTubeQuotaBudget();
  const quotaGroups=getConfiguredYouTubeProviders().map(provider=>provider.quotaGroup);
  await ensureYouTubeQuotaDay(db,today,limit); await ensureYouTubeKeyRows(db,today,keys,perKey);
  const [aggregate,keyRows]=await Promise.all([db.query("SELECT units_used,last_reset FROM quota_tracker WHERE id='youtube'"),db.query('SELECT key_fingerprint,key_index,units_used,daily_limit FROM youtube_key_quota_usage WHERE quota_day=$1 ORDER BY key_index',[today])]);
  const row=aggregate.rows[0]||{units_used:0,last_reset:today}; const projection=projectYouTubeQuotaUsage(keys,keyRows.rows.map(row=>({keyFingerprint:String(row.key_fingerprint),keyIndex:Number(row.key_index),unitsUsed:Number(row.units_used||0),dailyLimit:Number(row.daily_limit||perKey)})),perKey,quotaGroups);
  return {unitsUsed:Number(row.units_used||0),dailyLimit:limit,lastReset:row.last_reset,totalKeys:keys.length,keyUsage:projection.map((item,index)=>{const key=keys[index];const provider=youtubeProviderCooldown.status(key);return {...item,maskedKey:'****',isActive:provider.status==='Active',status:provider.status,retryAt:provider.retryAt===null?null:new Date(provider.retryAt).toISOString()};})};
}

/** Claims one accounting operation ID inside the caller's transaction.
 * Returns true when the caller must proceed with the charge, false when this
 * operation ID already accounted the response (retry after an unknown commit
 * outcome: skip the duplicate charge). Uses a savepoint so a guard failure
 * never poisons the surrounding transaction: without it, any guard error
 * (notably undefined_table before migration 133 applies) aborts the whole
 * transaction and every later statement fails with in_failed_sql_transaction.
 * Pre-migration databases fall through to the plain charge (42P01 only).
 * Exported for focused regression tests; production callers go through
 * incrementQuota(). */
export async function claimYouTubeQuotaOperation(client:QueryExecutor, operationId:string, today:string, keyFingerprint:string, units:number):Promise<boolean>{
  await client.query('SAVEPOINT youtube_quota_op_guard');
  try {
    const seen = await client.query(`INSERT INTO youtube_quota_accounting_ops(op_id,quota_day,key_fingerprint,units) VALUES($1,$2,$3,$4) ON CONFLICT(op_id) DO NOTHING RETURNING op_id`,[operationId,today,keyFingerprint,units]);
    await client.query('RELEASE SAVEPOINT youtube_quota_op_guard');
    return (seen.rowCount || 0) > 0;
  } catch (guardError) {
    await client.query('ROLLBACK TO SAVEPOINT youtube_quota_op_guard').catch(()=>undefined);
    await client.query('RELEASE SAVEPOINT youtube_quota_op_guard').catch(()=>undefined);
    if ((guardError as { code?: unknown } | null)?.code !== '42P01') throw guardError;
    return true;
  }
}

export async function incrementQuota(
  units:number,
  providerKey:string,
  operationId?: string,
  shadowOperationIdOrReservation?: string | KeyCapReservationContext | QuotaSettlementContext
):Promise<void>{
  const objectArg = typeof shadowOperationIdOrReservation === 'object' && shadowOperationIdOrReservation !== null
    ? shadowOperationIdOrReservation as KeyCapReservationContext | QuotaSettlementContext
    : undefined;
  const composite = objectArg && ('keyCap' in objectArg || 'probe' in objectArg)
    ? objectArg as QuotaSettlementContext
    : undefined;
  const reservation = composite ? composite.keyCap : objectArg as KeyCapReservationContext | undefined;
  const probeReservation = composite?.probe;
  const shadowOperationId = typeof shadowOperationIdOrReservation === 'string'
    ? shadowOperationIdOrReservation
    : composite?.shadowOperationId;
  if(!Number.isSafeInteger(units)||units<=0)throw new Error('YouTube quota charge must be a positive integer.');
  const keys=getYouTubeKeyPool(); const keyIndex=keys.indexOf(providerKey)+1; if(keyIndex<1)throw new Error('YouTube quota charge provider key is not configured.');
  const keyFingerprint=fingerprintYouTubeKey(providerKey);
  // Per-key usage and lease settlement use the dispatch day, so a response
  // that settles after Pacific midnight (or across a DST boundary) remains
  // attributed to the day that admitted it. The single-row quota_tracker is a
  // current-day aggregate; give it the current day so a late prior-day charge
  // can never rewind last_reset and zero the current day's usage.
  const keyQuotaDay=reservation?.quotaDay||probeReservation?.quotaDay||getYouTubeQuotaDay();
  if(reservation?.mode==='enforce'&&reservation.keyFingerprint!==keyFingerprint){
    throw new YouTubeKeyCapUnavailableError('YouTube key cap reservation key does not match the charged provider key.',{
      quotaDay:reservation.quotaDay,keyFingerprint:reservation.keyFingerprint,operationId:reservation.operationId,
    });
  }
  if(reservation?.mode==='enforce'&&reservation.units!==units){
    throw new YouTubeKeyCapUnavailableError('YouTube key cap reservation units do not match the official charge.',{
      quotaDay:reservation.quotaDay,keyFingerprint:keyFingerprint,operationId:reservation.operationId,
    });
  }
  if(probeReservation&&(probeReservation.keyFingerprint!==keyFingerprint||probeReservation.units!==units)){
    throw new ProbeQuotaUnavailableError('Probe allocation reservation does not match the charged key/units.',{
      quotaDay:probeReservation.quotaDay,operationId:probeReservation.operationId,
    });
  }
  const shadowConfig=(reservation||probeReservation)?null:await resolveShadowConfig(getAppSetting).catch(()=>null); const db=await getDb(); const client=await db.connect(); const perKey=Math.max(1,Number(process.env.YOUTUBE_DAILY_QUOTA_PER_KEY||'10000')); const limit=getDailyYouTubeQuotaBudget();
  try{
    await client.query('BEGIN');
    if (operationId) {
      // Idempotency guard: one row per accounted provider response, written
      // in the same transaction as the charge. A retry after an unknown
      // commit outcome finds its own operation ID and skips the duplicate
      // charge instead of double-counting the same response.
      if (!await claimYouTubeQuotaOperation(client, operationId, keyQuotaDay, keyFingerprint, units)) { await client.query('COMMIT'); return; }
    }
    // Lock and charge the single per-key row before the global tracker. A
    // charge must never hold the singleton tracker while waiting for a per-key
    // row; that inversion serialized every YouTube worker behind one paused
    // settlement.
    await incrementYouTubeKeyQuota(client,keyQuotaDay,keyFingerprint,keyIndex,units,perKey);
    if(reservation){
      // Settle the exact lease in the SAME transaction as the official
      // charge. Enforce failures roll the charge back (fail closed); shadow
      // failures stay savepoint-guarded and never poison the charge.
      await settleKeyCapReservation(client,reservation);
    }
    if(probeReservation){
      // Probe usage and lease removal commit with the charge. A settlement
      // failure rolls back the charge so the allocation cannot silently drift.
      await settleProbeQuotaReservation(client,probeReservation);
    }
    if(!reservation && !probeReservation && shadowConfig?.enabled){
      // Legacy shadow settlement (no reservation context): release the
      // exact operation lease when the caller supplied one, otherwise the
      // legacy unit-matched lease. Savepoint-guarded.
      await settleShadowLeaseWithSavepoint(client,{quotaDay:keyQuotaDay,keyFingerprint,units,operationId:shadowOperationId});
    }
    // The tracker is the last lock acquired. Its critical section is just the
    // rollover/increment and the commit, so a slow lease settlement can never
    // queue every other quota reservation behind it.
    await incrementYouTubeQuotaTracker(client,limit,units);
    await client.query('COMMIT');}catch(error){await client.query('ROLLBACK');throw error;}finally{client.release();}
}

export async function getSchemaInfo(): Promise<{currentVersion:number;migrations:Array<{version:number;name:string;applied_at:string}>;channelCount:number}> { const db=await getDb(); const mig=await db.query('SELECT version,name,applied_at FROM schema_migrations ORDER BY version'); const cnt=await db.query('SELECT COUNT(*)::int count FROM channels'); return {currentVersion:mig.rows.at(-1)?.version||0,migrations:mig.rows.map(r=>({version:r.version,name:r.name,applied_at:iso(r.applied_at)!})),channelCount:cnt.rows[0].count}; }

export function rowToQuery(r:any):QueryRecord{return {id:r.id,query:r.query,country:r.country,collection:r.collection,intent:r.intent,times_executed:r.times_executed||0,last_executed:iso(r.last_executed),total_channels_found:r.total_channels_found||0,unique_channels_found:r.unique_channels_found||0,quality_channels_found:r.quality_channels_found||0,community_channels_found:r.community_channels_found||0,avg_quality_score:r.avg_quality_score||0,performance_score:r.performance_score||0,created_at:iso(r.created_at)||new Date().toISOString(),status:r.status||'ACTIVE',knowledge_tiers:r.knowledge_tiers||[1],generation_mode:r.generation_mode||'LEGACY',generation_reason:r.generation_reason||'Legacy query',discovery_objective:r.discovery_objective||'Discover relevant trading creators.',primary_term:r.primary_term||undefined,generation_metadata:parseJson(r.generation_metadata,{}),reserved_until:iso(r.reserved_until),next_eligible_at:iso(r.next_eligible_at),novelty_cooldown_until:iso(r.novelty_cooldown_until),novelty_state:r.novelty_state||null,lifecycle_state:r.lifecycle_state||'EXPLORING',state_changed_at:iso(r.state_changed_at),reprobe_count:Number(r.reprobe_count||0),last_reprobe_at:iso(r.last_reprobe_at),dormancy_cycles:Number(r.dormancy_cycles||0)} as QueryRecord;}
export async function getAllQueries():Promise<QueryRecord[]>{const db=await getDb(); const res=await db.query('SELECT * FROM query_library ORDER BY performance_score DESC,times_executed DESC'); return res.rows.map(rowToQuery);}
/** Bounded Query Library page for dashboard transport. */
export async function getQueryLibraryPage(country?:string,collection?:string,limit=500,offset=0):Promise<QueryRecord[]>{const db=await getDb(); const bounded=Math.max(1,Math.min(1000,Math.trunc(limit))); const skipped=Math.max(0,Math.min(100000,Math.trunc(offset))); const res=await db.query(`SELECT * FROM query_library WHERE ($1::text IS NULL OR (LOWER(country)=LOWER($1) AND status='ACTIVE')) AND ($2::text IS NULL OR collection=$2) ORDER BY performance_score DESC,times_executed DESC,id DESC LIMIT $3 OFFSET $4`,[country||null,collection||null,bounded,skipped]); return res.rows.map(rowToQuery);}
/** Bounded vocabulary page for dashboard transport. */
export async function getVocabularyPage(country:string|undefined,limit=300,offset=0):Promise<ExtractedTermRecord[]>{const db=await getDb(); const bounded=Math.max(1,Math.min(1000,Math.trunc(limit))); const skipped=Math.max(0,Math.min(100000,Math.trunc(offset))); const res=country?await db.query('SELECT * FROM extracted_trading_vocabulary WHERE country=$1 ORDER BY trust_tier ASC,occurrences DESC,last_extracted DESC,id DESC LIMIT $2 OFFSET $3',[canonicalCountry(country),bounded,skipped]):await db.query('SELECT * FROM extracted_trading_vocabulary ORDER BY trust_tier ASC,occurrences DESC,last_extracted DESC,id DESC LIMIT $1 OFFSET $2',[bounded,skipped]); return res.rows.map(r=>({id:r.id,country:r.country,term:r.term,category:r.category,source_channel_id:r.source_channel_id||undefined,occurrences:r.occurrences||1,first_extracted:iso(r.first_extracted)||'',last_extracted:iso(r.last_extracted)||'',trust_tier:r.trust_tier||3,validation_count:r.validation_count||0}));}
export interface QueryIntelligenceSummary { queryCount:number; provenCount:number; experimentalCount:number; rejectedCount:number; vocabularyCount:number; terminologyCount:number; searchEligibleTerminologyCount:number; executionLogCount:number; }
const QUERY_INTELLIGENCE_SUMMARY_TTL_MS=15_000;
let queryIntelligenceSummaryCache:{at:number;value:QueryIntelligenceSummary}|null=null;
export function resetQueryIntelligenceSummaryCacheForTests():void{queryIntelligenceSummaryCache=null;}
export function isQueryIntelligenceSummaryCacheFresh(cachedAt:number|null,now:number,ttlMs=QUERY_INTELLIGENCE_SUMMARY_TTL_MS):boolean{return cachedAt!==null&&Number.isFinite(cachedAt)&&Number.isFinite(now)&&now-cachedAt>=0&&now-cachedAt<Math.max(1,ttlMs);}
/** One small aggregate row so the dashboard does not need a 1.8 MB payload for its tab counts. */
export async function getQueryIntelligenceSummary(options:{now?:number;force?:boolean}={}):Promise<QueryIntelligenceSummary>{const now=options.now??Date.now(); if(!options.force&&queryIntelligenceSummaryCache&&isQueryIntelligenceSummaryCacheFresh(queryIntelligenceSummaryCache.at,now))return queryIntelligenceSummaryCache.value; const db=await getDb(); const res=await db.query(`SELECT
  (SELECT COUNT(*)::int FROM query_library) AS query_count,
  (SELECT COUNT(*)::int FROM query_library WHERE collection='PROVEN') AS proven_count,
  (SELECT COUNT(*)::int FROM query_library WHERE collection='EXPERIMENTAL') AS experimental_count,
  (SELECT COUNT(*)::int FROM query_library WHERE collection='REJECTED') AS rejected_count,
  (SELECT COUNT(*)::int FROM extracted_trading_vocabulary) AS vocabulary_count,
  (SELECT COUNT(*)::int FROM canonical_trading_terms) AS terminology_count,
  (SELECT COUNT(*)::int FROM canonical_trading_terms WHERE search_eligible) AS search_eligible_count,
  (SELECT COUNT(*)::int FROM query_execution_logs) AS execution_log_count`); const r=res.rows[0]||{}; const value={queryCount:Number(r.query_count||0),provenCount:Number(r.proven_count||0),experimentalCount:Number(r.experimental_count||0),rejectedCount:Number(r.rejected_count||0),vocabularyCount:Number(r.vocabulary_count||0),terminologyCount:Number(r.terminology_count||0),searchEligibleTerminologyCount:Number(r.search_eligible_count||0),executionLogCount:Number(r.execution_log_count||0)}; queryIntelligenceSummaryCache={at:now,value}; return value;}
export async function getQueriesByCountry(country:string):Promise<QueryRecord[]>{const db=await getDb(); const res=await db.query(`SELECT * FROM query_library WHERE LOWER(country)=LOWER($1) AND status='ACTIVE' ORDER BY performance_score DESC,times_executed ASC`,[country]); return res.rows.map(rowToQuery);}

export interface ExtractedQueryCandidateRecord {
  id: number;
  candidateKey: string;
  country: string;
  language: string;
  script: string;
  candidateText: string;
  normalizedText: string;
  sourceKind: string;
  sourceChannelId: string | null;
  sourceVideoId: string | null;
  sourceTitle: string | null;
  intent: string;
  confidence: number;
  decision: 'ACCEPTED' | 'REJECTED';
  rejectionReasons: string[];
  standaloneEligible: boolean;
  duplicateCount: number;
  duplicateSources: Array<{ kind?: string; channelId?: string | null; videoId?: string | null; title?: string | null }>;
  queryId: number | null;
  createdAt: string;
}

/**
 * Persist the integrated extraction ledger. A candidate is unique per country
 * and language; repeated sightings increment duplicate metadata instead of
 * creating another planner surface.
 */
export async function persistExtractedQueryCandidates(
  candidates: Array<{
    candidateKey: string;
    candidateText: string;
    normalizedText: string;
    country: string;
    language: string;
    script: string;
    sourceKind: string;
    sourceChannelId?: string | null;
    sourceVideoId?: string | null;
    sourceTitle?: string | null;
    intent?: string;
    confidence?: number;
    accepted: boolean;
    standaloneEligible: boolean;
    reasons?: string[];
  }>,
): Promise<{ accepted: number; rejected: number; duplicates: number }> {
  const db = await getDb();
  let accepted = 0;
  let rejected = 0;
  let duplicates = 0;
  for (const candidate of candidates) {
    const source = {
      kind: candidate.sourceKind,
      channelId: candidate.sourceChannelId || null,
      videoId: candidate.sourceVideoId || null,
      title: candidate.sourceTitle || null,
    };
    // One atomic upsert per candidate: repeated sightings only update duplicate
    // metadata, and two workers extracting the same surface cannot race into
    // the unique constraint. `xmax = 0` distinguishes an insert from an update.
    const result = await db.query(
      `INSERT INTO extracted_query_candidates(
         candidate_key,country,language,script,candidate_text,normalized_text,source_kind,source_channel_id,source_video_id,source_title,intent,confidence,decision,rejection_reasons,standalone_eligible,duplicate_sources
       ) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14::jsonb,$15,$16::jsonb)
       ON CONFLICT (country, language, candidate_key) DO UPDATE SET
         duplicate_count=CASE
           WHEN extracted_query_candidates.duplicate_sources @> EXCLUDED.duplicate_sources
             THEN extracted_query_candidates.duplicate_count
           WHEN jsonb_array_length(extracted_query_candidates.duplicate_sources) < 20
             THEN extracted_query_candidates.duplicate_count+1
           ELSE extracted_query_candidates.duplicate_count
         END,
         -- The counter tracks the bounded distinct-source sample, so an
         -- identity beyond the cap cannot inflate retries as new sightings.
         duplicate_sources=CASE
           WHEN extracted_query_candidates.duplicate_sources @> EXCLUDED.duplicate_sources
             THEN extracted_query_candidates.duplicate_sources
           WHEN jsonb_array_length(extracted_query_candidates.duplicate_sources) < 20
             THEN extracted_query_candidates.duplicate_sources || EXCLUDED.duplicate_sources
           ELSE extracted_query_candidates.duplicate_sources
         END,
         decision=CASE WHEN EXCLUDED.decision='ACCEPTED' THEN 'ACCEPTED' ELSE extracted_query_candidates.decision END,
         confidence=CASE WHEN EXCLUDED.decision='ACCEPTED' THEN GREATEST(extracted_query_candidates.confidence, EXCLUDED.confidence) ELSE extracted_query_candidates.confidence END,
         standalone_eligible=CASE WHEN EXCLUDED.decision='ACCEPTED' THEN EXCLUDED.standalone_eligible ELSE extracted_query_candidates.standalone_eligible END,
         rejection_reasons=CASE
           WHEN EXCLUDED.decision='ACCEPTED' THEN '[]'::jsonb
           WHEN extracted_query_candidates.decision='ACCEPTED' THEN extracted_query_candidates.rejection_reasons
           ELSE EXCLUDED.rejection_reasons
         END,
         updated_at=now()
       RETURNING (xmax = 0) AS inserted`,
      [
        candidate.candidateKey, canonicalCountry(candidate.country), candidate.language, candidate.script,
        candidate.candidateText, candidate.normalizedText, candidate.sourceKind, candidate.sourceChannelId || null,
        candidate.sourceVideoId || null, candidate.sourceTitle || null, candidate.intent || 'strategy',
        Number.isFinite(candidate.confidence) ? candidate.confidence : 0, candidate.accepted ? 'ACCEPTED' : 'REJECTED',
        JSON.stringify(candidate.reasons || []), candidate.standaloneEligible, JSON.stringify([source]),
      ],
    );
    if (result.rows[0]?.inserted === true) {
      if (candidate.accepted) accepted += 1; else rejected += 1;
    } else {
      duplicates += 1;
    }
  }
  return { accepted, rejected, duplicates };
}

function mapExtractedCandidate(row: any): ExtractedQueryCandidateRecord {
  return {
    id: Number(row.id), candidateKey: String(row.candidate_key || ''), country: String(row.country || ''),
    language: String(row.language || 'und'), script: String(row.script || 'Zyyy'),
    candidateText: String(row.candidate_text || ''), normalizedText: String(row.normalized_text || ''),
    sourceKind: String(row.source_kind || ''), sourceChannelId: row.source_channel_id ? String(row.source_channel_id) : null,
    sourceVideoId: row.source_video_id ? String(row.source_video_id) : null, sourceTitle: row.source_title ? String(row.source_title) : null,
    intent: String(row.intent || 'strategy'), confidence: Number(row.confidence || 0),
    decision: row.decision === 'ACCEPTED' ? 'ACCEPTED' : 'REJECTED',
    rejectionReasons: Array.isArray(row.rejection_reasons) ? row.rejection_reasons.map(String) : [],
    standaloneEligible: row.standalone_eligible === true,
    duplicateCount: Number(row.duplicate_count || 0),
    duplicateSources: Array.isArray(row.duplicate_sources) ? row.duplicate_sources : [],
    queryId: row.query_id ? Number(row.query_id) : null, createdAt: iso(row.created_at) || '',
  };
}

export async function getStandaloneExtractedQueryCandidates(country: string, limit = 20): Promise<ExtractedQueryCandidateRecord[]> {
  const db = await getDb();
  // Exclude rows already represented by a live query and rotate rows that
  // were offered to the planner but could not be selected. Without this a
  // permanently blocked high-confidence row would occupy the bounded serving
  // window on every generation.
  const res = await db.query(
    `SELECT c.* FROM extracted_query_candidates c
     WHERE c.country=$1 AND c.decision='ACCEPTED' AND c.standalone_eligible=true
       AND c.query_id IS NULL
       AND (c.last_attempted_at IS NULL OR c.last_attempted_at < now() - interval '1 hour')
       AND NOT EXISTS (
         SELECT 1 FROM query_library ql
         WHERE LOWER(ql.country)=LOWER($1)
           AND ql.collection <> 'REJECTED'
           AND ql.status = 'ACTIVE'
           AND ql.normalized_query = c.normalized_text
       )
     ORDER BY c.last_cap_deferred_at NULLS FIRST, c.last_attempted_at NULLS FIRST,
       c.confidence DESC, c.updated_at DESC, c.id ASC
     LIMIT $2`,
    [canonicalCountry(country), Math.max(1, Math.min(100, Math.trunc(limit)))],
  );
  return res.rows.map(mapExtractedCandidate);
}

/**
 * Lower the priority of candidates deferred by the actual-batch cap. They stay
 * eligible (no cooldown), but move behind rows that have never been deferred.
 */
export async function markExtractedQueryCandidatesCapDeferred(ids: number[]): Promise<void> {
  const values = ids.filter(id => Number.isSafeInteger(id) && id > 0);
  if (!values.length) return;
  const db = await getDb();
  await db.query(
    `UPDATE extracted_query_candidates
     SET last_cap_deferred_at=now(), cap_deferral_count=cap_deferral_count+1, updated_at=now()
     WHERE id = ANY($1::bigint[])`,
    [values],
  );
}

/** Record that the planner was offered these candidates, so it can rotate. */
export async function markExtractedQueryCandidatesAttempted(ids: number[]): Promise<void> {
  const values = ids.filter(id => Number.isSafeInteger(id) && id > 0);
  if (!values.length) return;
  const db = await getDb();
  await db.query(
    `UPDATE extracted_query_candidates
     SET last_attempted_at=now(), attempt_count=attempt_count+1, updated_at=now()
     WHERE id = ANY($1::bigint[])`,
    [values],
  );
}

/**
 * Link ledger rows whose text already exists in the country's live query
 * library. This heals a transient failure between query creation and linking,
 * and prevents existing text from consuming the extracted serving window.
 */
export async function reconcileExtractedQueryCandidates(country: string): Promise<number> {
  const db = await getDb();
  const result = await db.query(
    `UPDATE extracted_query_candidates c
     SET query_id=q.id, updated_at=now()
     FROM query_library q
     WHERE LOWER(c.country)=LOWER($1) AND c.decision='ACCEPTED' AND c.standalone_eligible=true
       AND c.query_id IS NULL AND LOWER(q.country)=LOWER($1)
       AND q.collection <> 'REJECTED' AND q.status = 'ACTIVE' AND q.normalized_query = c.normalized_text`,
    [canonicalCountry(country)],
  );
  return result.rowCount || 0;
}

export async function linkExtractedQueryCandidate(candidateId: number, queryId: number): Promise<void> {
  const db = await getDb();
  await db.query('UPDATE extracted_query_candidates SET query_id=$2,updated_at=now() WHERE id=$1 AND query_id IS NULL', [candidateId, queryId]);
}

export async function getExtractedQueryCandidates(country?: string, limit = 100, offset = 0, before?: string | null): Promise<Array<ExtractedQueryCandidateRecord & { collection: string | null; runs: number; quota: number; newChannels: number; qualityCreators: number }>> {
  const db = await getDb();
  const bounded = Math.max(1, Math.min(500, Math.trunc(limit)));
  const skipped = Math.max(0, Math.min(100000, Math.trunc(offset)));
  const res = await db.query(
    `SELECT c.*, ql.collection,
       COALESCE(r.runs,0)::int AS runs, COALESCE(r.quota,0)::float AS quota,
       COALESCE(l.new_channels,0)::int AS new_channels, COALESCE(l.quality_creators,0)::int AS quality_creators
     FROM extracted_query_candidates c
     LEFT JOIN query_library ql ON ql.id=c.query_id
     LEFT JOIN LATERAL (SELECT count(*)::int runs, COALESCE(SUM(quota_used),0)::float/100.0 AS quota FROM query_runs WHERE query_id=c.query_id) r ON true
     LEFT JOIN LATERAL (SELECT COALESCE(SUM(unique_new_channels),0)::int new_channels, COALESCE(SUM(quality_creators_discovered),0)::int quality_creators FROM query_execution_logs WHERE query_id=c.query_id) l ON true
     WHERE ($1::text IS NULL OR LOWER(c.country)=LOWER($1))
       AND ($4::timestamptz IS NULL OR c.created_at <= $4::timestamptz)
     ORDER BY c.created_at DESC, c.id DESC LIMIT $2 OFFSET $3`,
    [country ? canonicalCountry(country) : null, bounded, skipped, before || null],
  );
  return res.rows.map((row: any) => ({ ...mapExtractedCandidate(row), collection: row.collection || null, runs: Number(row.runs || 0), quota: Number(row.quota || 0), newChannels: Number(row.new_channels || 0), qualityCreators: Number(row.quality_creators || 0) }));
}

export interface QueryTerminologyCurrentStatus {
  queryId: number;
  termId: number;
  term: string;
  lifecycleStatus: string;
  searchEligible: boolean;
}

/**
 * Current canonical-term status for saved queries that carry a terminologyId.
 * Selection uses this to digest stale attribution without discarding a query
 * whose full composition is still valid.
 */
export async function getQueryTerminologyCurrentStatuses(queryIds:number[]):Promise<Map<number,QueryTerminologyCurrentStatus>>{
  const ids = [...new Set(queryIds.map(Number).filter(id=>Number.isSafeInteger(id)&&id>0))];
  if (!ids.length) return new Map();
  const db=await getDb();
  const res=await db.query(`WITH linked AS (
      SELECT ql.id AS query_id,
             CASE WHEN ql.generation_metadata->>'terminologyId' ~ '^[0-9]{1,18}$'
                  THEN (ql.generation_metadata->>'terminologyId')::bigint END AS term_id
      FROM query_library ql WHERE ql.id=ANY($1::int[])
    )
    SELECT l.query_id,t.id AS term_id,t.canonical_term AS term,t.lifecycle_status AS lifecycle_status,t.search_eligible AS search_eligible
    FROM linked l JOIN canonical_trading_terms t ON t.id=l.term_id`,[ids]);
  return new Map(res.rows.map((row:any)=>[Number(row.query_id),{queryId:Number(row.query_id),termId:Number(row.term_id),term:String(row.term||''),lifecycleStatus:String(row.lifecycle_status||''),searchEligible:row.search_eligible===true}]));
}

/** Persist a digested runtime record so completion accounting sees the same
 * decision and cannot re-attribute results to a stale terminology id. */
export async function persistQueryTerminologyDigest(queryId:number,expectedTermId:string|number,metadata:Record<string,unknown>):Promise<boolean>{
  const db=await getDb();
  const res=await db.query(`UPDATE query_library SET generation_metadata=$3::jsonb WHERE id=$1 AND generation_metadata->>'terminologyId'=$2::text RETURNING id`,[queryId,String(expectedTermId),JSON.stringify(metadata)]);
  return Boolean(res.rowCount);
}

/** Q5 per-run reward rows. Global newness and quality are read from
 * sighting-level truth, never from query_library cumulative counters. */
export interface QueryQualityRunRow{queryId:number;confirmed:number;quality:number;quotaUnits:number;ageDays:number;}
export async function getQueryQualityRunRows(country?:string):Promise<QueryQualityRunRow[]>{const db=await getDb();const res=await db.query(`SELECT qr.query_id,EXTRACT(EPOCH FROM (now()-qr.completed_at))/86400.0 AS age_days,COALESCE(s.confirmed,0)::int AS confirmed,COALESCE(s.quality,0)::int AS quality,GREATEST(0,qr.quota_used)::float/100.0 AS quota_units FROM query_runs qr LEFT JOIN LATERAL (SELECT COUNT(DISTINCT cs.channel_id)::int AS confirmed,COUNT(DISTINCT cs.channel_id) FILTER (WHERE c.quality_score>=${QUALITY_CREATOR_SCORE_THRESHOLD})::int AS quality FROM channel_sightings cs LEFT JOIN channels c ON c.channel_id=cs.channel_id WHERE cs.query_run_id=qr.id AND cs.persisted AND NOT cs.was_known AND cs.country_outcome IN ('CONFIRMED','LIKELY') AND cs.funnel_outcome='TRADING_CONFIRMED') s ON true WHERE qr.status='COMPLETED' AND qr.query_id IS NOT NULL AND qr.completed_at IS NOT NULL AND qr.completed_at>now()-interval '180 days' AND COALESCE((qr.performance_details->>'providerRequestsFailed')::int,0)=0 AND COALESCE((qr.performance_details->>'providerRateLimited')::int,0)=0 AND (COALESCE(qr.performance_details->>'providerRunOutcome','') = '' OR qr.performance_details->>'providerRunOutcome' LIKE 'SUCCESS%') AND ($1::text IS NULL OR LOWER(qr.country)=LOWER($1)) ORDER BY qr.completed_at DESC`,[country||null]);return res.rows.map((r:any)=>({queryId:Number(r.query_id),confirmed:Number(r.confirmed||0),quality:Number(r.quality||0),quotaUnits:Number(r.quota_units||0),ageDays:Number(r.age_days||0)}));}
/**
 * Decayed reward counts aggregated in SQL. Selection runs on the scheduler hot
 * path, so reading one row per completed run over 180 days (each with a
 * per-row sighting LATERAL) does not scale with history. This returns at most
 * one row per query id and applies the same half-life weight as
 * decayArmCounts, provider-failure exclusion and zero-quota exclusion.
 * `queryId` narrows the aggregate when only one arm's history is needed.
 */
export interface QueryQualityDecayedCounts{queryId:number;counts:{confirmed:number;quality:number;quotaUnits:number;runs:number};}
export async function getQueryQualityDecayedCounts(country?:string,queryId?:number,halfLifeDays=30):Promise<QueryQualityDecayedCounts[]>{
  const db=await getDb();
  const halfLife=Number.isFinite(halfLifeDays)&&halfLifeDays>0?halfLifeDays:30;
  const res=await db.query(`SELECT qr.query_id,SUM(COALESCE(s.confirmed,0)*power(0.5::float8,GREATEST(0,EXTRACT(EPOCH FROM (now()-qr.completed_at))/86400.0)/$2::float8))::float8 AS confirmed,SUM(COALESCE(s.quality,0)*power(0.5::float8,GREATEST(0,EXTRACT(EPOCH FROM (now()-qr.completed_at))/86400.0)/$2::float8))::float8 AS quality,SUM((GREATEST(0,qr.quota_used)::float8/100.0)*power(0.5::float8,GREATEST(0,EXTRACT(EPOCH FROM (now()-qr.completed_at))/86400.0)/$2::float8))::float8 AS quota_units,COUNT(*)::int AS runs FROM query_runs qr LEFT JOIN LATERAL (SELECT COUNT(DISTINCT cs.channel_id)::int AS confirmed,COUNT(DISTINCT cs.channel_id) FILTER (WHERE c.quality_score>=${QUALITY_CREATOR_SCORE_THRESHOLD})::int AS quality FROM channel_sightings cs LEFT JOIN channels c ON c.channel_id=cs.channel_id WHERE cs.query_run_id=qr.id AND cs.persisted AND NOT cs.was_known AND cs.country_outcome IN ('CONFIRMED','LIKELY') AND cs.funnel_outcome='TRADING_CONFIRMED') s ON true WHERE qr.status='COMPLETED' AND qr.query_id IS NOT NULL AND qr.completed_at IS NOT NULL AND qr.completed_at>now()-interval '180 days' AND COALESCE((qr.performance_details->>'providerRequestsFailed')::int,0)=0 AND COALESCE((qr.performance_details->>'providerRateLimited')::int,0)=0 AND (COALESCE(qr.performance_details->>'providerRunOutcome','') = '' OR qr.performance_details->>'providerRunOutcome' LIKE 'SUCCESS%') AND GREATEST(0,qr.quota_used)>0 AND ($1::text IS NULL OR LOWER(qr.country)=LOWER($1)) AND ($3::int IS NULL OR qr.query_id=$3) GROUP BY qr.query_id`,[country||null,halfLife,queryId??null]);
  return res.rows.map((r:any)=>({queryId:Number(r.query_id),counts:{confirmed:Number(r.confirmed||0),quality:Number(r.quality||0),quotaUnits:Number(r.quota_units||0),runs:Number(r.runs||0)}}));
}
/**
 * All attributable quota spend in the accounting window, including runs that
 * are still scheduled/running and runs excluded from reward by a provider
 * failure. Share caps must see every family/source spend, including queries
 * that are currently cooling down or otherwise unselectable.
 */
export interface QueryQuotaSpendRow{queryId:number;quotaUnits:number;ageDays:number;}
export async function getQueryQuotaSpendRows(country?:string):Promise<QueryQuotaSpendRow[]>{
  const db=await getDb();
  const res=await db.query(`SELECT query_id,GREATEST(0,GREATEST(quota_reserved,quota_used))::float/100.0 AS quota_units,EXTRACT(EPOCH FROM (now()-COALESCE(completed_at,scheduled_at)))/86400.0 AS age_days FROM query_runs WHERE query_id IS NOT NULL AND status IN ('SCHEDULED','RUNNING','RETRYING','COMPLETED','FAILED') AND COALESCE(completed_at,scheduled_at)>now()-interval '180 days' AND ($1::text IS NULL OR LOWER(country)=LOWER($1))`,[country||null]);
  return res.rows.map((r:any)=>({queryId:Number(r.query_id),quotaUnits:Number(r.quota_units||0),ageDays:Math.max(0,Number(r.age_days||0))}));
}
/** In-flight (scheduled/running/retrying) uses per primary term. */
export interface QueryPrimaryTermUsageRow{primaryTerm:string;uses:number;}
export async function getInFlightPrimaryTermUsage(country:string|undefined,sinceIso:string):Promise<QueryPrimaryTermUsageRow[]>{
  const db=await getDb();
  const res=await db.query(`SELECT ql.primary_term,COUNT(*)::int AS uses FROM query_runs qr JOIN query_library ql ON ql.id=qr.query_id WHERE qr.query_id IS NOT NULL AND qr.status IN ('SCHEDULED','RUNNING','RETRYING') AND COALESCE(qr.scheduled_at,now()) >= $2 AND ql.primary_term IS NOT NULL AND btrim(ql.primary_term)<>'' AND ($1::text IS NULL OR LOWER(qr.country)=LOWER($1)) GROUP BY ql.primary_term`,[country||null,sinceIso]);
  return res.rows.map((r:any)=>({primaryTerm:String(r.primary_term),uses:Number(r.uses||0)}));
}
/**
 * Query IDs that already have a non-terminal query run. The scheduler selector
 * and the query_library reservation both need this same exclusion; without it
 * the selector repeatedly picks a query that the reservation SQL must reject.
 */
export async function getActiveQueryRunQueryIds(country?:string,completedJobGraceMinutes=COMPLETED_JOB_FINALIZATION_GRACE_MINUTES):Promise<number[]>{
  const db=await getDb();
  // Exclude a completed-job orphan that is past its finalization grace window
  // and is not a deliberate quota/time deferral. The selector must let that
  // query reach lifecycle reconciliation; otherwise the active-run gate hides
  // the only path that can close the orphan. A deferred run stays in this set:
  // the resume sweep owns it and its saved cursor.
  // Materialize the live search-page keys once. Probing the pending queue
  // per active run rescanned every pending community job and took 15s+ on
  // production. The partial jobs index (migration 222) keeps this to the
  // handful of live search-run keys.
  const res=await db.query(`WITH live_search_jobs AS MATERIALIZED (
      SELECT id, idempotency_key, split_part(idempotency_key, ':', 2) AS run_id
      FROM jobs
      WHERE status IN ('PENDING','PROCESSING')
        AND idempotency_key LIKE 'search-run:%'
    )
    SELECT DISTINCT qr.query_id
    FROM query_runs qr
    LEFT JOIN jobs j ON j.id=qr.job_id
    WHERE qr.query_id IS NOT NULL
      AND qr.status IN ('SCHEDULED','RUNNING','RETRYING')
      AND ($1::text IS NULL OR LOWER(qr.country)=LOWER($1))
      AND NOT (
        COALESCE(qr.continuation_status,'') NOT LIKE 'DEFERRED_%'
        AND NOT EXISTS (
          SELECT 1 FROM live_search_jobs live
          WHERE live.id <> qr.job_id
            AND live.run_id = qr.id::text
            AND (
              live.idempotency_key = 'search-run:' || qr.id::text
              OR live.idempotency_key LIKE 'search-run:' || qr.id::text || ':page:%'
            )
        )
        AND (
          COALESCE(j.status,'')='FAILED'
          OR (
            COALESCE(j.status,'')='COMPLETED'
            AND j.completed_at IS NOT NULL
            AND j.completed_at < now() - ($2::text || ' minutes')::interval
          )
        )
      )`,[country||null,String(Math.max(1,completedJobGraceMinutes))]);
  return res.rows.map((r:any)=>Number(r.query_id)).filter((id:number)=>Number.isFinite(id));
}
/** Consecutive terminal query failures, newest first, with provider failures exempt. */
export interface QueryFailureState{queryId:number;consecutiveFailures:number;backoffUntil:string|null;}
export async function getQueryFailureStates(country?:string):Promise<QueryFailureState[]>{
  const db=await getDb();
  const res=await db.query(`SELECT query_id,status,completed_at,COALESCE(performance_details->>'failureKind','') AS failure_kind FROM (SELECT query_id,status,completed_at,performance_details,ROW_NUMBER() OVER (PARTITION BY query_id ORDER BY completed_at DESC) AS rn FROM query_runs WHERE query_id IS NOT NULL AND status IN ('COMPLETED','FAILED') AND completed_at IS NOT NULL AND ($1::text IS NULL OR LOWER(country)=LOWER($1))) ordered WHERE rn<=10 ORDER BY query_id,completed_at DESC`,[country||null]);
  const grouped=new Map<number,QueryFailureStateRow[]>();
  for(const row of res.rows){
    const queryId=Number(row.query_id);
    const list=grouped.get(queryId)||[];
    list.push({status:String(row.status||''),completedAt:iso(row.completed_at),failureKind:row.failure_kind?String(row.failure_kind):null});
    grouped.set(queryId,list);
  }
  return [...grouped.entries()].map(([queryId,rows])=>({queryId,...deriveQueryFailureState(rows)}));
}
/** Current-run reward truth, matching getQueryQualityRunRows' sighting definition. */
export async function getQueryRunReward(runId:string):Promise<{confirmed:number;quality:number}>{
  const db=await getDb();
  const res=await db.query(`SELECT COUNT(DISTINCT cs.channel_id)::int AS confirmed,COUNT(DISTINCT cs.channel_id) FILTER (WHERE c.quality_score>=${QUALITY_CREATOR_SCORE_THRESHOLD})::int AS quality FROM channel_sightings cs LEFT JOIN channels c ON c.channel_id=cs.channel_id WHERE cs.query_run_id=$1 AND cs.persisted AND NOT cs.was_known AND cs.country_outcome IN ('CONFIRMED','LIKELY') AND cs.funnel_outcome='TRADING_CONFIRMED'`,[runId]);
  return {confirmed:Number(res.rows[0]?.confirmed||0),quality:Number(res.rows[0]?.quality||0)};
}
// Continuation pages increment quota_reserved on a run that may have been
// scheduled before UTC midnight, so the day filter cannot rely on
// scheduled_at alone: active runs always count against today's bound, and
// terminal runs count when either their schedule or their completion was
// today. Each run is counted once with its current reservation.
const PORTFOLIO_UNITS_SQL=`SELECT COALESCE(SUM(GREATEST(quota_reserved,quota_used)),0)::float/100.0 AS units FROM query_runs WHERE (scheduled_at>=(date_trunc('day',now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC') OR status IN ('SCHEDULED','RUNNING','RETRYING') OR completed_at>=(date_trunc('day',now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC')) AND status IN ('SCHEDULED','RUNNING','RETRYING','COMPLETED','FAILED') AND (selection_strategy IN ('UCB_PORTFOLIO','UCB1_EXPLORATION','COLD_START_GENERATION') OR selection_reason LIKE 'Bounded portfolio%')`;
/**
 * Shared portfolio budget plus an optional country breakdown. The budget the
 * selector enforces is global; a country-filtered total must never be
 * compared against the global reservation (that would report budget available
 * after other countries exhausted it). Callers that pass a country receive
 * `countryUnitsUsed` alongside the authoritative global `portfolioUnitsUsed`.
 */
export async function getQueryPortfolioBudgetState(country?:string):Promise<{portfolioUnitsUsed:number;dailyQuotaUnits:number;portfolioUnitsReserved:number;countryUnitsUsed?:number}>{
  const db=await getDb();
  const [quota,used,countryUsed,configuredRatio]=await Promise.all([
    db.query(`SELECT daily_limit FROM quota_tracker WHERE id='youtube'`),
    db.query(PORTFOLIO_UNITS_SQL),
    country
      ? db.query(`${PORTFOLIO_UNITS_SQL} AND LOWER(country)=LOWER($1)`,[country])
      : Promise.resolve({rows:[{units:null}]}),
    // The dashboard must report the same bounded allocation the selector uses;
    // a hard-coded 15% would disagree at either configured band edge.
    getAppSetting('query_intelligence_portfolio_ratio',process.env.QUERY_INTELLIGENCE_PORTFOLIO_RATIO||'0.15'),
  ]);
  const dailyQuotaUnits=Math.max(1,Number(quota.rows[0]?.daily_limit||10000)/100);
  const portfolioUnitsUsed=Math.max(0,Number(used.rows[0]?.units||0));
  return {
    portfolioUnitsUsed,
    dailyQuotaUnits,
    portfolioUnitsReserved:dailyQuotaUnits*boundedPortfolioRatio(configuredRatio),
    ...(country?{countryUnitsUsed:Math.max(0,Number(countryUsed.rows[0]?.units||0))}:{}),
  };
}

/**
 * Whether the provider registry can serve exploration without official quota.
 *
 * Selection must not infer this from environment flags or from prior run
 * outcomes: the authoritative capability is the same `discovery_provider_registry`
 * row that ordinary allocation rotates over. Only an ACTIVE SEARCH_YOUTUBE row
 * in the free quota domain grants this. Any lookup failure fails closed, so an
 * unreadable registry can never open official exploration after budget
 * exhaustion.
 */
export async function isQuotaFreeProviderAvailable():Promise<boolean>{
  try {
    const db=await getDb();
    const res=await db.query(
      `SELECT provider_key,provider_family,capabilities,quota_domain,mode FROM discovery_provider_registry WHERE mode='ACTIVE' AND capabilities ? 'SEARCH_YOUTUBE'`
    );
    return res.rows.some((row:any)=>isQuotaFreeSearchProviderRow({
      mode:row.mode,
      quota_domain:row.quota_domain,
      capabilities:row.capabilities,
    }));
  } catch(error) {
    console.warn('[QuerySelection] Quota-free provider capability lookup failed; failing closed.', error);
    return false;
  }
}

/**
 * Authorize one more official page for a portfolio-selected run.
 *
 * Selection reserves the first page; every continuation page must clear the
 * same shared portfolio floor before it is enqueued. The check and the
 * reservation increment run under one advisory lock so two workers cannot
 * both spend the last unit. The reservation is addressed by target page
 * number, which makes a retried continuation idempotent instead of
 * over-reserving the run.
 *
 * Quota-free providers spend no official units and are always allowed.
 */
export async function reservePortfolioContinuationPage(input: {
  queryRunId: string;
  pageNumber: number;
  providerQuotaUnits: number;
  /**
   * When supplied, the caller owns the transaction: this function neither
   * begins, commits, rolls back, nor releases. The queue uses this to commit
   * the page reservation atomically with the child-job enqueue.
   */
  clientOverride?: any;
}): Promise<{authorized:boolean;reason:string}> {
  const pageUnits = Number(input.providerQuotaUnits);
  if (!Number.isFinite(pageUnits) || pageUnits <= 0) return {authorized:true,reason:'NO_OFFICIAL_QUOTA'};
  if (!Number.isFinite(input.pageNumber) || input.pageNumber < 1) return {authorized:false,reason:'INVALID_PAGE_NUMBER'};
  const db=await getDb();
  const client=input.clientOverride||await db.connect();
  const ownsTransaction=!input.clientOverride;
  try {
    if (ownsTransaction) await client.query('BEGIN');
    await client.query(`SELECT pg_advisory_xact_lock(hashtext($1))`,['query-portfolio-budget']);
    const run=await client.query(`SELECT selection_strategy,selection_reason,quota_reserved,quota_used FROM query_runs WHERE id=$1 FOR UPDATE`,[input.queryRunId]);
    if(!run.rowCount){if(ownsTransaction)await client.query('ROLLBACK');return {authorized:false,reason:'QUERY_RUN_NOT_FOUND'};}
    const row=run.rows[0];
    const strategy=String(row.selection_strategy||'');
    const selectionReason=String(row.selection_reason||'');
    const portfolioRun=['UCB_PORTFOLIO','UCB1_EXPLORATION','COLD_START_GENERATION'].includes(strategy)
      || selectionReason.startsWith('Bounded portfolio');
    if(!portfolioRun){if(ownsTransaction)await client.query('COMMIT');return {authorized:true,reason:'NOT_PORTFOLIO_RUN'};}

    const targetReserved=Math.max(0,input.pageNumber*pageUnits);
    const currentReserved=Math.max(0,Number(row.quota_reserved||0),Number(row.quota_used||0));
    if(currentReserved>=targetReserved){
      // This page was already authorized (job retry or duplicate delivery).
      if(ownsTransaction)await client.query('COMMIT');
      return {authorized:true,reason:'ALREADY_RESERVED'};
    }

    const [quota,used,configuredRatio]=await Promise.all([
      client.query(`SELECT daily_limit FROM quota_tracker WHERE id='youtube'`),
      client.query(PORTFOLIO_UNITS_SQL),
      client.query(`SELECT setting_value FROM app_settings WHERE setting_key='query_intelligence_portfolio_ratio'`),
    ]);
    const dailyQuotaUnits=Math.max(1,Number(quota.rows[0]?.daily_limit||10000)/100);
    const portfolioUnitsReserved=dailyQuotaUnits*boundedPortfolioRatio(
      configuredRatio.rows[0]?.setting_value ?? process.env.QUERY_INTELLIGENCE_PORTFOLIO_RATIO ?? '0.15',
    );
    const portfolioUnitsUsed=Math.max(0,Number(used.rows[0]?.units||0));
    const additionalUnits=(targetReserved-currentReserved)/100;
    if(!portfolioContinuationAllowed({portfolioUnitsUsed,portfolioUnitsReserved,nextPageUnits:additionalUnits})){
      if(ownsTransaction)await client.query('ROLLBACK');
      return {authorized:false,reason:'PORTFOLIO_BUDGET_EXHAUSTED'};
    }
    await client.query(`UPDATE query_runs SET quota_reserved=GREATEST(COALESCE(quota_reserved,0),COALESCE(quota_used,0),$2) WHERE id=$1`,[input.queryRunId,targetReserved]);
    if(ownsTransaction)await client.query('COMMIT');
    return {authorized:true,reason:'RESERVED'};
  } catch(error) {
    if(ownsTransaction)await client.query('ROLLBACK').catch(()=>undefined);
    console.warn('[QueryPortfolio] Failed to reserve continuation page:',error);
    return {authorized:false,reason:'RESERVATION_FAILED'};
  } finally {
    if(ownsTransaction) client.release();
  }
}
/** Q6 read-only projection over query runs + stored attribution JSONB. */
export async function getQueryQualityDashboardRows(country?:string,limit=200):Promise<QueryQualityDashboardRunInput[]>{const db=await getDb();const res=await db.query(`SELECT qr.id::text AS run_id,qr.query_id,COALESCE(ql.query,'') AS query,qr.country,qr.status,qr.selection_strategy,qr.selection_reason,qr.quota_used,qr.completed_at,qr.performance_details,COALESCE(a.metrics,'{}'::jsonb) AS metrics,COALESCE(qr.metadata,'{}'::jsonb) AS run_metadata,(SELECT apo.stopping_reason FROM autonomous_query_page_observations apo WHERE apo.query_run_id=qr.id ORDER BY apo.page_number DESC LIMIT 1) AS stop_reason FROM query_runs qr LEFT JOIN query_library ql ON ql.id=qr.query_id LEFT JOIN query_run_accounting_attributions a ON a.query_run_id=qr.id WHERE ($1::text IS NULL OR LOWER(qr.country)=LOWER($1)) ORDER BY qr.scheduled_at DESC LIMIT $2`,[country||null,Math.max(1,Math.min(500,Math.floor(limit)))]);return res.rows.map((r:any)=>{const metrics=parseJson<Record<string,any>>(r.metrics,{});const metadata=parseGenerationMetadata(r.run_metadata);const admission=metadata.queryAdmission||null;return {runId:String(r.run_id||''),queryId:Number(r.query_id||0),query:String(r.query||''),country:String(r.country||''),status:String(r.status||''),selectionStrategy:String(r.selection_strategy||'UNKNOWN'),selectionReason:String(r.selection_reason||''),stopReason:r.stop_reason?String(r.stop_reason):null,quotaUsed:Number(r.quota_used||0),completedAt:iso(r.completed_at),performanceScore:Number(r.performance_details?.performanceScore||metrics.performanceScore||0),qualityVector:metrics.qualityVector||null,admission:admission?{tier:admission.tier,compositionFamily:admission.compositionFamily,reasonCodes:Array.isArray(admission.reasonCodes)?admission.reasonCodes:[],source:admission.source,eligible:admission.eligible}:null};});}
export async function getQueryByText(queryText:string):Promise<QueryRecord|null>{const db=await getDb(); const res=await db.query('SELECT * FROM query_library WHERE LOWER(query)=LOWER($1)',[queryText.trim()]); return res.rows[0]?rowToQuery(res.rows[0]):null;}
export interface QueryDuplicateHistoryItem {query:string;country:string;aliasOf?:string;}
export type UpsertQueryRecordResult = QueryRecord & {
  /** The insert collided with a preserved row instead of creating a new one. */
  preservedExistingRow?: boolean;
  /** Generation metadata as persisted on the preserved row, before fresh admission. */
  storedGenerationMetadata?: Record<string, unknown>;
};
export async function upsertQueryRecord(record:{query:string;country:string;collection:'PROVEN'|'EXPERIMENTAL'|'REJECTED';intent:string;knowledgeTiers?:number[];generationMode?:string;generationReason?:string;discoveryObjective?:string;primaryTerm?:string;generationMetadata?:Record<string,unknown>;},options:{/** Still-current same-country rows, preloaded by a batch producer. */history?:QueryDuplicateHistoryItem[];/** Never mutate an existing (country, normalized_query) row. */preserveExistingRow?:boolean;/** Optional caller transaction, used when scope validation and the write must be atomic. */db?:{query:(text:string,params?:unknown[])=>Promise<{rows:any[];rowCount?:number|null}>}}={}):Promise<UpsertQueryRecordResult>{
  const db=options.db||await getDb();
  const query=record.query.normalize('NFKC').trim().replace(/\s+/g,' ');
  const normalized=normalizeQueryText(query);
  // Canonical country identity keeps the case-sensitive (country, normalized_query)
  // uniqueness constraint from creating a second row for an alias/casing variant.
  const country=canonicalCountry(record.country);
  const admissionMetadata=parseGenerationMetadata(record.generationMetadata as Record<string,unknown>||{});
  // Country-scoped duplicate suppression compares against every other row,
  // including cooling/rejected rows. The current row is excluded so an
  // in-place update never rejects itself. Batch producers pass the history
  // once instead of rescanning the whole country per candidate.
  const history=(options.history
    ? options.history
    : (await db.query(`SELECT query,country,generation_metadata FROM query_library WHERE LOWER(country)=LOWER($1) AND normalized_query<>$2`,[country,normalized])).rows.map((row:any)=>{
        const metadata=parseGenerationMetadata(row.generation_metadata);
        const aliasOf=typeof metadata.aliasOf==='string'?metadata.aliasOf:undefined;
        return {query:String(row.query||''),country:String(row.country||''),...(aliasOf?{aliasOf}:{})};
      })
  ).filter((item:QueryDuplicateHistoryItem)=>item.query&&normalizeQueryText(item.query)!==normalized);
  const admission=admitQueryRecord({query,country,primary_term:record.primaryTerm,generation_metadata:admissionMetadata},{history,now:new Date().toISOString()});
  const generationMetadata=withQueryAdmission(admissionMetadata,admission.admission);
  const values=[query,normalized,country,record.collection,record.intent,record.knowledgeTiers||[1],record.generationMode||'LEGACY',record.generationReason||'Legacy query',record.discoveryObjective||'Discover relevant trading creators.',record.primaryTerm||null,JSON.stringify(generationMetadata)];
  if (options.preserveExistingRow) {
    // Compare country case-insensitively as well as through the canonical
    // value, so legacy rows written before canonicalization still protect.
    const existing=await db.query(`SELECT * FROM query_library WHERE LOWER(country)=LOWER($1) AND normalized_query=$2 LIMIT 1`,[country,normalized]);
    if (existing.rowCount) {
      // The persisted row is preserved, but authorization must evaluate the
      // fresh admission decision for this proposal, not stale row metadata.
      const stored = rowToQuery(existing.rows[0]);
      return {
        ...stored,
        country,
        generation_metadata: generationMetadata,
        preservedExistingRow: true,
        storedGenerationMetadata: stored.generation_metadata,
      };
    }
  }
  const res=options.preserveExistingRow
    ? await db.query(`INSERT INTO query_library(query,normalized_query,country,collection,intent,knowledge_tiers,generation_mode,generation_reason,discovery_objective,primary_term,generation_metadata,created_at) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,now()) ON CONFLICT(country,normalized_query) DO NOTHING RETURNING *`,values)
    : await db.query(`INSERT INTO query_library(query,normalized_query,country,collection,intent,knowledge_tiers,generation_mode,generation_reason,discovery_objective,primary_term,generation_metadata,created_at) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,now()) ON CONFLICT(country,normalized_query) DO UPDATE SET query=excluded.query,collection=CASE WHEN COALESCE(query_library.generation_metadata,'{}'::jsonb) ? 'queryHold' THEN 'REJECTED' ELSE excluded.collection END,intent=excluded.intent,knowledge_tiers=excluded.knowledge_tiers,generation_mode=excluded.generation_mode,generation_reason=excluded.generation_reason,discovery_objective=excluded.discovery_objective,primary_term=excluded.primary_term,generation_metadata=CASE WHEN COALESCE(query_library.generation_metadata,'{}'::jsonb) ? 'queryHold' THEN query_library.generation_metadata ELSE COALESCE(excluded.generation_metadata,'{}'::jsonb) || CASE WHEN COALESCE(query_library.generation_metadata,'{}'::jsonb) ? 'lineageFailure' AND NOT (COALESCE(excluded.generation_metadata,'{}'::jsonb) ? 'lineageFailure') THEN jsonb_build_object('lineageFailure', query_library.generation_metadata->'lineageFailure') ELSE '{}'::jsonb END END RETURNING *`,values);
  if (options.preserveExistingRow && !res.rowCount) {
    const existing=await db.query('SELECT * FROM query_library WHERE LOWER(country)=LOWER($1) AND normalized_query=$2 LIMIT 1',[country,normalized]);
    const stored = rowToQuery(existing.rows[0]);
    return {
      ...stored,
      country,
      generation_metadata: generationMetadata,
      preservedExistingRow: true,
      storedGenerationMetadata: stored.generation_metadata,
    };
  }
  return rowToQuery(res.rows[0]);
}
export async function updateQueryExecutionStats(queryId:number,stats:{totalChannelsFound:number;uniqueChannelsFound:number;qualityChannelsFound:number;communityChannelsFound:number;avgQualityScore:number;performanceScore:number;newCollection?:'PROVEN'|'EXPERIMENTAL'|'REJECTED';}):Promise<void>{const db=await getDb(); await db.query(`UPDATE query_library SET times_executed=times_executed+1,last_executed=now(),total_channels_found=total_channels_found+$1,unique_channels_found=unique_channels_found+$2,quality_channels_found=quality_channels_found+$3,community_channels_found=community_channels_found+$4,avg_quality_score=ROUND(((avg_quality_score*times_executed)+$5)/(times_executed+1)),performance_score=$6,lifecycle_state=CASE WHEN lifecycle_state='NEVER_RUN' THEN 'EXPLORING' ELSE lifecycle_state END,state_changed_at=CASE WHEN lifecycle_state='NEVER_RUN' THEN now() ELSE state_changed_at END,collection=CASE WHEN collection='REJECTED' AND (COALESCE(generation_metadata,'{}'::jsonb) ? 'queryHold' OR COALESCE(generation_metadata,'{}'::jsonb) ? 'extractedQueryPaused') THEN collection ELSE COALESCE($7,collection) END WHERE id=$8`,[stats.totalChannelsFound,stats.uniqueChannelsFound,stats.qualityChannelsFound,stats.communityChannelsFound,stats.avgQualityScore,stats.performanceScore,stats.newCollection||null,queryId]);}
export async function setQueryCollection(queryId:number,collection:'PROVEN'|'EXPERIMENTAL'|'REJECTED'):Promise<void>{const db=await getDb(); await db.query('UPDATE query_library SET collection=$1 WHERE id=$2',[collection,queryId]);}
/**
 * Quarantine a query after a post-retrieval consistency failure. The collection
 * is terminal for autonomous selection; the hold evidence is retained in
 * generation_metadata and on the run for review. Idempotent and never deletes
 * evidence.
 */
export async function holdQueryForResultConsistency(queryId:number,runId:string|null,details:{
  policyVersion:string; reasonCodes:string[]; incompatibleShare:number; sampleSize:number;
  incompatibleScripts?:string[]; expectedScripts?:string[]; country?:string; query?:string;
}):Promise<void>{
  const db=await getDb();
  const client=await db.connect();
  const payload={queryHold:{...details,at:new Date().toISOString()}};
  try{
    await client.query('BEGIN');
    await client.query(
      `UPDATE query_library
       SET collection='REJECTED',
           generation_metadata=jsonb_set(
             COALESCE(generation_metadata,'{}'::jsonb)||$2::jsonb,
             '{queryHold,at}',
             to_jsonb(COALESCE(generation_metadata->'queryHold'->>'at', $2::jsonb->'queryHold'->>'at'))
           )
       WHERE id=$1`,
      [queryId,JSON.stringify(payload)],
    );
    if(runId){
      await client.query(
        `UPDATE query_runs
         SET next_page_token=NULL,
             performance_details=jsonb_set(
               COALESCE(performance_details,'{}'::jsonb)||$2::jsonb,
               '{queryHold,at}',
               to_jsonb(COALESCE(performance_details->'queryHold'->>'at', $2::jsonb->'queryHold'->>'at'))
             )
         WHERE id=$1`,
        [runId,JSON.stringify(payload)],
      );
    }
    await client.query('COMMIT');
  }catch(error){
    await client.query('ROLLBACK').catch(()=>undefined);
    throw error;
  }finally{
    client.release();
  }
}
export async function addQueryExecutionLog(log:{query_id?:number;query_run_id?:string;query:string;country:string;executed_at:string;channels_discovered:number;unique_new_channels:number;quality_creators_discovered:number;communities_discovered:number;cycle_quality_score:number;logs?:string[];}):Promise<void>{const db=await getDb(); await db.query(`INSERT INTO query_execution_logs(query_run_id,query_id,query,country,executed_at,channels_discovered,unique_new_channels,quality_creators_discovered,communities_discovered,cycle_quality_score,logs) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) ON CONFLICT(query_run_id) WHERE query_run_id IS NOT NULL DO NOTHING`,[log.query_run_id||null,log.query_id||null,log.query,log.country,log.executed_at,log.channels_discovered,log.unique_new_channels,log.quality_creators_discovered,log.communities_discovered,log.cycle_quality_score,JSON.stringify(log.logs||[])]);}
export async function getRecentQueryExecutionLogs(limit=20):Promise<QueryExecutionLog[]>{const db=await getDb(); const res=await db.query('SELECT * FROM query_execution_logs ORDER BY executed_at DESC LIMIT $1',[limit]); return res.rows.map(r=>({id:r.id,query_id:r.query_id||undefined,query:r.query,country:r.country,executed_at:iso(r.executed_at)||'',channels_discovered:r.channels_discovered||0,unique_new_channels:r.unique_new_channels||0,quality_creators_discovered:r.quality_creators_discovered||0,communities_discovered:r.communities_discovered||0,cycle_quality_score:r.cycle_quality_score||0,logs:parseJson(r.logs,[])}));}
export async function saveExtractedTerm(country:string,term:string,category:'terminology'|'instrument'|'phrase'|'format',sourceChannelId?:string,clientOverride?:{query:(text:string,params?:unknown[])=>Promise<{rows:Array<Record<string,unknown>>}>}):Promise<void>{const outerRunner=clientOverride||await getDb();const poolLike='connect' in (outerRunner as object)&&typeof (outerRunner as {connect?:unknown}).connect==='function'&&!('release' in (outerRunner as object));const client=poolLike?await (outerRunner as unknown as import('pg').Pool).connect():null;const runner=((client??outerRunner)as unknown as {query:(text:string,params?:unknown[])=>Promise<{rows:Array<Record<string,unknown>>}>});try{if(client)await runner.query('BEGIN');const db={query:(text:string,params?:unknown[])=>runner.query(text,params)};const clean=term.trim(); if(!clean){if(client)await runner.query('COMMIT');return;}
if(isNuisanceVocabularySurface(clean)){if(client)await runner.query('COMMIT');return;}
const countryCanon=canonicalCountry(country);await runner.query(`SELECT pg_advisory_xact_lock(hashtext($1))`,[`extracted-vocab:${countryCanon}:${clean.normalize('NFKC').trim().replace(/\s+/gu,' ').toLocaleLowerCase('en')}`]);const fold=(value:string)=>value.normalize('NFKC').trim().replace(/\s+/gu,' ').toLocaleLowerCase('en');/* keep in sync with normalizeTerm() in terminologyIntelligence.ts (inlined here to avoid a dbCore import cycle) */const normalized=fold(clean);const candidates=await db.query(`SELECT id, term FROM extracted_trading_vocabulary WHERE country=$1 ORDER BY id ASC`,[countryCanon]);let reuseId:number|null=null; for(const row of candidates.rows||[]){if(fold(String((row as Record<string,unknown>).term))===normalized){reuseId=Number((row as Record<string,unknown>).id);break;}}let savedId:number;if(reuseId!==null){const updated=await db.query(`UPDATE extracted_trading_vocabulary SET occurrences=occurrences+1,last_extracted=now(),source_channel_id=COALESCE($2,source_channel_id) WHERE id=$1 RETURNING id`,[reuseId,sourceChannelId||null]); savedId=Number(updated.rows[0].id);}else{const saved=await db.query(`INSERT INTO extracted_trading_vocabulary(country,term,category,source_channel_id,occurrences,first_extracted,last_extracted,trust_tier,validation_count) VALUES($1,$2,$3,$4,1,now(),now(),3,0) ON CONFLICT(country,term) DO UPDATE SET occurrences=extracted_trading_vocabulary.occurrences+1,last_extracted=now(),source_channel_id=COALESCE($4,extracted_trading_vocabulary.source_channel_id) RETURNING id`,[countryCanon,clean,category,sourceChannelId||null]); savedId=Number(saved.rows[0].id);} if(sourceChannelId){await db.query(`INSERT INTO extracted_vocabulary_sources(term_id,channel_id) SELECT $1,$2 WHERE EXISTS(SELECT 1 FROM channels WHERE channel_id=$2 AND trading_status='TRADING_CONFIRMED') ON CONFLICT DO NOTHING`,[savedId,sourceChannelId]); await db.query(`UPDATE extracted_trading_vocabulary v SET validation_count=s.confirmed_sources,trust_tier=CASE WHEN s.confirmed_sources>=2 THEN 2 ELSE 3 END FROM (SELECT COUNT(DISTINCT evs.channel_id)::int confirmed_sources FROM extracted_vocabulary_sources evs JOIN channels c ON c.channel_id=evs.channel_id AND c.trading_status='TRADING_CONFIRMED' WHERE evs.term_id=$1) s WHERE v.id=$1`,[savedId]);}await db.query(`UPDATE extracted_trading_vocabulary v SET occurrences=s.n FROM (SELECT COUNT(*)::int n FROM terminology_observations o JOIN canonical_trading_terms t ON t.id=o.canonical_term_id WHERE t.country=$2 AND t.normalized_term=$3) s WHERE v.id=$1 AND EXISTS(SELECT 1 FROM canonical_trading_terms t WHERE t.country=$2 AND t.normalized_term=$3)`,[savedId,countryCanon,normalized]);if(client)await runner.query('COMMIT');}catch(error){if(client)await runner.query('ROLLBACK').catch(()=>undefined);throw error;}finally{if(client)client.release();}}
export async function getExtractedVocabulary(country?:string,clientOverride?:{query:(text:string,params?:unknown[])=>Promise<{rows:Array<Record<string,unknown>>}>}):Promise<ExtractedTermRecord[]>{const db=clientOverride||await getDb(); const res=country?await db.query('SELECT * FROM extracted_trading_vocabulary WHERE country=$1 ORDER BY trust_tier ASC,occurrences DESC,last_extracted DESC',[canonicalCountry(country)]):await db.query('SELECT * FROM extracted_trading_vocabulary ORDER BY trust_tier ASC,occurrences DESC,last_extracted DESC'); return res.rows.map(r=>({id:r.id,country:r.country,term:r.term,category:r.category,source_channel_id:r.source_channel_id||undefined,occurrences:r.occurrences||1,first_extracted:iso(r.first_extracted)||'',last_extracted:iso(r.last_extracted)||'',trust_tier:r.trust_tier||3,validation_count:r.validation_count||0}));}
export async function getAppSetting(key:string,defaultValue=''):Promise<string>{const db=await getDb(); const res=await db.query('SELECT setting_value FROM app_settings WHERE setting_key=$1',[key]); return res.rows[0]?.setting_value ?? defaultValue;}
export async function getAppSettings(keys:string[]):Promise<Map<string,string>>{
  const uniqueKeys=[...new Set(keys.map(k=>String(k||'').trim()).filter(Boolean))];
  const map=new Map<string,string>();
  if(!uniqueKeys.length)return map;
  const db=await getDb();
  const res=await db.query('SELECT setting_key,setting_value FROM app_settings WHERE setting_key=ANY($1::text[])',[uniqueKeys]);
  for(const row of res.rows||[]){
    if(row.setting_key!=null&&row.setting_value!=null)map.set(String(row.setting_key),String(row.setting_value));
  }
  return map;
}
export async function setAppSetting(key:string,value:string):Promise<void>{const db=await getDb(); await db.query('INSERT INTO app_settings(setting_key,setting_value) VALUES($1,$2) ON CONFLICT(setting_key) DO UPDATE SET setting_value=excluded.setting_value',[key,value]);}

export interface ProviderRequestReservation {
  requestId: string;
  reservationId: string;
  providerKey: string;
  reservedCents: number;
  costUsd: number;
  pricingVersion: string;
  budgetDay: string;
  cycleKey: string;
}

/** Phase 8/9 provider-neutral reservation ledger. The row lock is the distributed
 * authority for provider cost, per-cycle requests, daily cost, and concurrency. */
export async function reserveProviderRequest(args:{provider:ProviderAllocation;requestId:string;queryRunId?:string|null}):Promise<ProviderRequestReservation>{
  const db=await getDb(); const client=await db.connect();
  try{
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock(hashtext($1))',[`provider-budget:${args.provider.providerKey}`]);
    const settings=await client.query(`SELECT setting_key,setting_value FROM app_settings WHERE setting_key LIKE 'brave_%'`);
    const setting=new Map<string,string>(settings.rows.map((r:any)=>[r.setting_key,String(r.setting_value??'')]));
    const reg=await client.query(`SELECT mode FROM discovery_provider_registry WHERE provider_key=$1 FOR SHARE`,[args.provider.providerKey]);
    const mode=String(reg.rows[0]?.mode||'OFF');
    if(['OFF','PAUSED','RETIRED'].includes(mode)) throw Object.assign(new Error('PROVIDER_DISABLED'),{code:'PROVIDER_DISABLED',retryable:false});
    const cooldownUntil=Date.parse(setting.get('brave_cooldown_until')||'');
    if(Number.isFinite(cooldownUntil)&&cooldownUntil>Date.now()) throw Object.assign(new Error('PROVIDER_COOLDOWN'),{code:'PROVIDER_COOLDOWN',retryable:true,retryAfterMs:cooldownUntil-Date.now()});
    const costUsd=Number(setting.get('brave_cost_per_request_usd')||process.env.BRAVE_COST_PER_REQUEST_USD||'0.005');
    const pricingVersion=setting.get('brave_pricing_version')||'UNVERSIONED';
    if(!Number.isFinite(costUsd)||costUsd<0) throw new Error('INVALID_PROVIDER_PRICE');
    const reservedCents=Math.max(0,Math.ceil(costUsd*100));
    const budgetDay=new Date().toISOString().slice(0,10);
    const cycleKey=setting.get('brave_cycle_key')||'default';
    const dailyCapCents=Math.max(0,Math.round(Number(setting.get('brave_daily_cost_cap_usd')||'0')*100));
    const cycleCap=Math.max(0,Math.floor(Number(setting.get('brave_per_cycle_request_cap')||'0')));
    const concurrencyCap=Math.max(0,Math.floor(Number(setting.get('brave_concurrency_cap')||'1')));
    const prior=await client.query(`SELECT * FROM provider_request_ledger WHERE request_id=$1 FOR UPDATE`,[args.requestId]);
    if(prior.rowCount){
      const r=prior.rows[0];
      if(['RESERVED','SUCCEEDED'].includes(r.status)){await client.query('COMMIT');return {requestId:r.request_id,reservationId:r.reservation_id,providerKey:r.provider_key,reservedCents:Number(r.reserved_cents),costUsd:Number(r.reserved_cents)/100,pricingVersion:r.pricing_version,budgetDay:String(r.budget_day),cycleKey:r.cycle_key};}
      throw Object.assign(new Error('PROVIDER_REQUEST_ALREADY_SETTLED'),{code:'PROVIDER_REQUEST_ALREADY_SETTLED'});
    }
    await client.query(`INSERT INTO provider_budget_ledger(provider_key,budget_day,cycle_key) VALUES($1,$2,$3) ON CONFLICT DO NOTHING`,[args.provider.providerKey,budgetDay,cycleKey]);
    await client.query(`SELECT provider_key FROM provider_budget_ledger WHERE provider_key=$1 AND budget_day=$2 AND cycle_key=$3 FOR UPDATE`,[args.provider.providerKey,budgetDay,cycleKey]);
    await client.query(`SELECT provider_key,budget_day,cycle_key FROM provider_budget_ledger WHERE provider_key=$1 AND budget_day=$2 FOR UPDATE`,[args.provider.providerKey,budgetDay]);
    const current=await client.query(`SELECT COALESCE(SUM(reserved_cents+consumed_cents),0)::bigint AS daily_cost, COALESCE(SUM(requests_attempted),0)::int AS cycle_requests FROM provider_budget_ledger WHERE provider_key=$1 AND budget_day=$2 AND cycle_key=$3`,[args.provider.providerKey,budgetDay,cycleKey]);
    const active=await client.query(`SELECT COALESCE(SUM(active_requests),0)::int AS active_requests FROM provider_budget_ledger WHERE provider_key=$1 AND budget_day=$2`,[args.provider.providerKey,budgetDay]);
    if(dailyCapCents>0&&Number(current.rows[0].daily_cost)+reservedCents>dailyCapCents) throw Object.assign(new Error('PROVIDER_DAILY_COST_CAP_EXCEEDED'),{code:'PROVIDER_DAILY_COST_CAP_EXCEEDED'});
    if(cycleCap>0&&Number(current.rows[0].cycle_requests)>=cycleCap) throw Object.assign(new Error('PROVIDER_PER_CYCLE_REQUEST_CAP_EXCEEDED'),{code:'PROVIDER_PER_CYCLE_REQUEST_CAP_EXCEEDED'});
    if(Number(active.rows[0].active_requests)>=concurrencyCap) throw Object.assign(new Error('PROVIDER_CONCURRENCY_CAP_EXCEEDED'),{code:'PROVIDER_CONCURRENCY_CAP_EXCEEDED',retryable:true,retryAfterMs:1000});
    const reservationId=`provider:${args.provider.providerKey}:${args.requestId}`;
    await client.query(`INSERT INTO provider_request_ledger(request_id,provider_key,query_run_id,reservation_id,budget_day,cycle_key,status,reserved_cents,pricing_version) VALUES($1,$2,$3,$4,$5,$6,'RESERVED',$7,$8)`,[args.requestId,args.provider.providerKey,args.queryRunId||null,reservationId,budgetDay,cycleKey,reservedCents,pricingVersion]);
    await client.query(`UPDATE provider_budget_ledger SET reserved_cents=reserved_cents+$4,requests_attempted=requests_attempted+1,active_requests=active_requests+1,updated_at=now() WHERE provider_key=$1 AND budget_day=$2 AND cycle_key=$3`,[args.provider.providerKey,budgetDay,cycleKey,reservedCents]);
    await client.query('COMMIT');
    return {requestId:args.requestId,reservationId,providerKey:args.provider.providerKey,reservedCents,costUsd,pricingVersion,budgetDay,cycleKey};
  }catch(error){await client.query('ROLLBACK');throw error;}finally{client.release();}
}

export async function settleProviderRequest(requestId:string,status:'SUCCEEDED'|'FAILED'|'RATE_LIMITED',actualCostUsd=0,errorCode?:string):Promise<boolean>{
  const db=await getDb(); const client=await db.connect();
  try{
    await client.query('BEGIN');
    const row=await client.query(`SELECT * FROM provider_request_ledger WHERE request_id=$1 FOR UPDATE`,[requestId]);
    if(!row.rowCount){await client.query('ROLLBACK');return false;}
    const r=row.rows[0]; if(r.status!=='RESERVED'){await client.query('COMMIT');return false;}
    const consumedCents=status==='SUCCEEDED'?Math.max(0,Math.ceil(Number(actualCostUsd)*100)):0;
    await client.query(`UPDATE provider_request_ledger SET status=$2,consumed_cents=$3,reserved_cents=0,settled_at=now(),error_code=$4 WHERE request_id=$1`,[requestId,status,consumedCents,errorCode||null]);
    await client.query(`UPDATE provider_budget_ledger SET reserved_cents=GREATEST(0,reserved_cents-$4),consumed_cents=consumed_cents+$5,requests_succeeded=requests_succeeded+$6,requests_failed=requests_failed+$7,rate_limited=rate_limited+$8,active_requests=GREATEST(0,active_requests-1),updated_at=now() WHERE provider_key=$1 AND budget_day=$2 AND cycle_key=$3`,[r.provider_key,r.budget_day,r.cycle_key,Number(r.reserved_cents),consumedCents,status==='SUCCEEDED'?1:0,status==='FAILED'?1:0,status==='RATE_LIMITED'?1:0]);
    await client.query('COMMIT');return true;
  }catch(error){await client.query('ROLLBACK');throw error;}finally{client.release();}
}
export async function purgeSyntheticTestChannels():Promise<number>{const db=await getDb(); const res=await db.query("DELETE FROM channels WHERE channel_id LIKE 'UC_STRESS_TEST_%' RETURNING channel_id"); return res.rowCount||0;}

/** Retains at most `retentionMs` of quota-accounting idempotency rows (7-day
 * default). Retries reference an operation ID only within seconds of the
 * response, so a 7-day buffer is conservative. Runs at startup, never inside
 * the accounting transaction, and tolerates a pre-migration database
 * (undefined_table) so pruning can never break accounting. Deletes in
 * oldest-first bounded batches (indexed created_at scan) so a large
 * accumulated ledger cannot become one unbounded startup statement; each
 * batch commits independently, so an interrupted prune keeps its progress.
 * Returns total rows removed for startup logging. */
const YOUTUBE_QUOTA_ACCOUNTING_PRUNE_BATCH_SIZE = 1000;
const YOUTUBE_QUOTA_ACCOUNTING_PRUNE_BATCH_MAX = 10_000;

/** Sanitizes an explicit prune batch size: defaults when absent/invalid,
 * clamps to the safety maximum. Pure for unit tests. */
export function quotaAccountingPruneBatchSize(requested?: number): number {
  if (requested === undefined) return YOUTUBE_QUOTA_ACCOUNTING_PRUNE_BATCH_SIZE;
  if (!Number.isSafeInteger(requested) || requested <= 0) return YOUTUBE_QUOTA_ACCOUNTING_PRUNE_BATCH_SIZE;
  return Math.min(requested, YOUTUBE_QUOTA_ACCOUNTING_PRUNE_BATCH_MAX);
}

type QuotaAccountingPruneDb = {
  query: (text: string, values?: unknown[]) => Promise<{ rowCount: number | null }>;
};

/** One bounded prune statement (oldest-first, at most perBatch rows).
 * Exported for unit tests; production callers use the looping wrapper. */
export async function deleteQuotaAccountingBatch(db: QuotaAccountingPruneDb, retentionMs: number, perBatch: number): Promise<number> {
  const res = await db.query(
    `DELETE FROM youtube_quota_accounting_ops WHERE ctid IN (SELECT ctid FROM youtube_quota_accounting_ops WHERE created_at < now() - ($1||' milliseconds')::interval ORDER BY created_at LIMIT $2)`,
    [String(Math.trunc(retentionMs)), perBatch],
  );
  return res.rowCount || 0;
}

export async function pruneYouTubeQuotaAccountingOps(
  retentionMs = 7 * 24 * 60 * 60_000,
  batchSize?: number,
  dbOverride?: QuotaAccountingPruneDb,
):Promise<number>{
  if (!Number.isFinite(retentionMs) || retentionMs <= 0) return 0;
  const perBatch = quotaAccountingPruneBatchSize(batchSize);
  const db = dbOverride || await getDb();
  let removed = 0;
  try {
    for (;;) {
      const deleted = await deleteQuotaAccountingBatch(db, retentionMs, perBatch);
      removed += deleted;
      if (deleted < perBatch) break;
    }
    return removed;
  } catch (error) {
    if ((error as { code?: unknown } | null)?.code === '42P01') return 0;
    throw error;
  }
}

export interface SiteInspectionRow {
  siteIdentity: string;
  identityTier: string;
  identityBasis: string;
  canonicalUrl: string;
  finalUrl: string | null;
  outcome: string;
  retryable: boolean;
  httpStatus: number | null;
  failureClass: string;
  detail: string;
  payloadChecksum: string | null;
  candidates: Array<Record<string, unknown>>;
  observations: Array<Record<string, unknown>>;
  /** Platform-community evidence observed while inspecting this site. It is
   * replayed on cache hits; it is never an invite or ownership attribution. */
  communityIntents?: Array<Record<string, unknown>>;
  renderedCovered: boolean;
  /** Recording channel for same-owner candidate recovery (E3). Optional so
   * legacy fixtures/rows type-check; production mapping always populates it
   * (null when absent). */
  sourceChannelId?: string | null;
  /** Cache->queue claim handshake (E2): PENDING rows with candidates are
   * never reusable until admission flips them to CLAIMED/DISCARDED. Optional
   * for the same reason; absent/unknown is treated fail-closed by consumers. */
  claimStatus?: string;
  /** Per-channel unclaimed candidates (migration 150). A non-empty map keeps
   * the row PENDING and preserves every channel's crash-window evidence even
   * when another channel later rewrites the site facts. Legacy rows without
   * the column fall back to sourceChannelId + candidates. */
  pendingClaims?: Record<string, Array<Record<string, unknown>>>;
  provenance: Record<string, unknown>;
  firstObservedAt: string | null;
  lastObservedAt: string | null;
  observedCount: number;
}

/** Parses the migration-150 pending-claims map. Unknown/invalid shapes are
 * treated as an empty map (fail closed toward the legacy row fields). */
function pendingClaimsFromColumn(value: unknown): Record<string, Array<Record<string, unknown>>> {
  let source = value;
  if (typeof source === 'string') {
    try { source = JSON.parse(source); } catch { return {}; }
  }
  if (!source || typeof source !== 'object' || Array.isArray(source)) return {};
  const parsed: Record<string, Array<Record<string, unknown>>> = {};
  for (const [channelId, candidates] of Object.entries(source as Record<string, unknown>)) {
    if (!channelId || !Array.isArray(candidates)) continue;
    const records = candidates.filter((candidate): candidate is Record<string, unknown> => !!candidate && typeof candidate === 'object');
    if (records.length) parsed[channelId] = records;
  }
  return parsed;
}

function rowToSiteInspection(item: Record<string, unknown>): SiteInspectionRow {
  const text = (value: unknown): string => (typeof value === 'string' ? value : '');
  return {
    siteIdentity: text(item.site_identity),
    identityTier: text(item.identity_tier) || 'A',
    identityBasis: text(item.identity_basis),
    canonicalUrl: text(item.canonical_url),
    finalUrl: typeof item.final_url === 'string' ? item.final_url : null,
    outcome: text(item.outcome) || 'INSPECTED_NO_MATCH',
    retryable: item.retryable === true,
    httpStatus: typeof item.http_status === 'number' ? item.http_status : null,
    failureClass: text(item.failure_class),
    detail: text(item.detail),
    payloadChecksum: typeof item.payload_checksum === 'string' ? item.payload_checksum : null,
    candidates: Array.isArray(item.candidates) ? item.candidates as Array<Record<string, unknown>> : [],
    observations: Array.isArray(item.observations) ? item.observations as Array<Record<string, unknown>> : [],
    communityIntents: Array.isArray(item.community_intents) ? item.community_intents as Array<Record<string, unknown>> : [],
    renderedCovered: item.rendered_covered === true,
    sourceChannelId: typeof item.source_channel_id === 'string' ? item.source_channel_id : null,
    claimStatus: text(item.claim_status),
    pendingClaims: pendingClaimsFromColumn(item.pending_claims),
    provenance: (item.provenance && typeof item.provenance === 'object' ? item.provenance : {}) as Record<string, unknown>,
    firstObservedAt: typeof item.first_observed_at === 'string' ? item.first_observed_at : (item.first_observed_at instanceof Date ? item.first_observed_at.toISOString() : null),
    lastObservedAt: typeof item.last_observed_at === 'string' ? item.last_observed_at : (item.last_observed_at instanceof Date ? item.last_observed_at.toISOString() : null),
    observedCount: Number(item.observed_count || 0),
  };
}

/** Reads cached site inspections for a batch of site identities. Returns
 * only rows present; misses are simply absent. Never throws for a missing
 * table (pre-migration): callers treat that as a full miss and crawl. */
export async function getSiteInspections(identities: string[]): Promise<SiteInspectionRow[]> {
  const unique = Array.from(new Set((identities || []).filter(identity => typeof identity === 'string' && identity)));
  if (!unique.length) return [];
  const db = await getDb();
  try {
    const res = await db.query(`SELECT * FROM site_inspections WHERE site_identity = ANY($1)`, [unique]);
    return (res.rows || []).map(rowToSiteInspection);
  } catch (error) {
    if ((error as { code?: unknown } | null)?.code === '42P01') return [];
    throw error;
  }
}

/** Stores the site-facts learned by crawling one site. Site facts are
 * last-writer-wins (fresher payload replaces older), but unclaimed candidates
 * are NOT: each recording channel keeps its own pending list in
 * `pending_claims`, and multiple seed writes from the same channel merge by
 * candidate id, so a later crawl or seed can never erase an unclaimed
 * crash-window discovery before admission. Never carries creator attribution. */
export async function upsertSiteInspection(row: {
  siteIdentity: string; identityTier: string; identityBasis: string;
  canonicalUrl: string; finalUrl?: string | null; outcome: string; retryable: boolean;
  httpStatus?: number | null; failureClass?: string; detail?: string; payloadChecksum?: string | null;
  candidates: Array<Record<string, unknown>>; observations: Array<Record<string, unknown>>;
  communityIntents?: Array<Record<string, unknown>>;
  renderedCovered: boolean; sourceChannelId?: string | null; claimStatus?: string; provenance?: Record<string, unknown>;
}): Promise<void> {
  if (!row.siteIdentity) return;
  const db = await getDb();
  const claimChannel = typeof row.sourceChannelId === 'string' && row.sourceChannelId ? row.sourceChannelId : '';
  const initialPendingClaims = (row.claimStatus || 'NONE') === 'PENDING' && claimChannel && Array.isArray(row.candidates) && row.candidates.length
    ? { [claimChannel]: row.candidates }
    : {};
  const arrOrEmpty = (col: string) => `(CASE WHEN jsonb_typeof(${col}) = 'array' THEN ${col} ELSE '[]'::jsonb END)`;
  const cappedMergedObs = (keyExpr: string, distinctOrderExpr = 'ord DESC') => `COALESCE((
          SELECT jsonb_agg(obs ORDER BY ord ASC)
            FROM (
              SELECT obs, ord
                FROM (
                  SELECT DISTINCT ON (${keyExpr}) obs, ord
                    FROM jsonb_array_elements(${arrOrEmpty('site_inspections.observations')} || ${arrOrEmpty('excluded.observations')}) WITH ORDINALITY AS t(obs, ord)
                   ORDER BY ${keyExpr}, ${distinctOrderExpr}
                ) deduped
               ORDER BY ord DESC
               LIMIT 50
            ) capped
        ), excluded.observations)`;
  // Rank existing vs incoming facts so weaker writes (e.g., RENDERED_TIMEOUT,
  // unrendered FOUND retry, or a REDIRECTED alias) never erase fresh stronger
  // facts. Demote discarded/non-borrowable rows so fresh clean coverage can
  // replace them. Stale rows past trust TTL (30d complete, 24h incomplete)
  // may always be replaced.
  const existingBorrowable = `(COALESCE(site_inspections.provenance->>'coverageBorrowable','') <> 'false' AND site_inspections.claim_status <> 'DISCARDED')`;
  const existingFresh = `(
    ${existingBorrowable} AND
    CASE
      WHEN site_inspections.retryable
        OR site_inspections.outcome = 'PARTIALLY_INSPECTED'
        OR (site_inspections.outcome = 'ACQUISITION_FAILED' AND site_inspections.failure_class = 'REDIRECT_LIMIT')
        THEN site_inspections.last_observed_at >= now() - interval '24 hours'
      ELSE site_inspections.last_observed_at >= now() - interval '30 days'
    END
  )`;
  const rankExpr = (prefix: string) => `(
    CASE
      WHEN ${prefix}.outcome = 'FOUND' AND ${prefix}.rendered_covered AND NOT ${prefix}.retryable THEN 5
      WHEN ${prefix}.outcome = 'FOUND' AND NOT ${prefix}.retryable THEN 4
      WHEN ${prefix}.outcome = 'FOUND' THEN 3
      WHEN ${prefix}.outcome = 'INSPECTED_NO_MATCH' AND ${prefix}.rendered_covered AND NOT ${prefix}.retryable THEN 2
      WHEN ${prefix}.outcome IN ('INSPECTED_NO_MATCH','PARTIALLY_INSPECTED') THEN 1
      ELSE 0
    END
  )`;
  const incomingCleanRendered = `(excluded.outcome = 'INSPECTED_NO_MATCH' AND excluded.rendered_covered AND NOT excluded.retryable)`;
  const keepExistingFacts = `(
    (${existingFresh} AND ${rankExpr('excluded')} < ${rankExpr('site_inspections')})
    OR (${existingFresh} AND excluded.outcome = 'REDIRECTED' AND site_inspections.outcome NOT IN ('REDIRECTED','ACQUISITION_FAILED'))
    OR (${existingFresh} AND site_inspections.outcome = 'REDIRECTED' AND excluded.outcome NOT IN ('FOUND','INSPECTED_NO_MATCH','REDIRECTED'))
  )`;
  const mergeRedirectBindings = `(
    excluded.outcome = 'REDIRECTED' AND site_inspections.outcome = 'REDIRECTED'
  )`;
  const mergeCleanObservations = `(
    ${existingFresh} AND ${incomingCleanRendered}
    AND site_inspections.outcome = 'INSPECTED_NO_MATCH'
    AND site_inspections.rendered_covered
    AND NOT site_inspections.retryable
  )`;
  const normalizeObsKey = (rawExpr: string) => `(CASE WHEN (${rawExpr}) ~* '^https?://[^/?#]+' THEN LOWER(COALESCE(SUBSTRING((${rawExpr}) FROM '(?i)^https?://[^/?#]+'), '')) || REGEXP_REPLACE(COALESCE(SUBSTRING((${rawExpr}) FROM '(?i)^https?://[^/?#]+(.*)$'), ''), '/+$', '') ELSE (${rawExpr}) END)`;
  const obsKeyExpr = normalizeObsKey(`COALESCE(NULLIF(obs->>'requestedUrl',''), NULLIF(obs->>'finalUrl',''), 'ord:'||ord)`);
  const redirectKeyExpr = normalizeObsKey(`COALESCE(NULLIF(obs->>'requestedUrl',''), 'ord:'||ord)`);
  await db.query(`INSERT INTO site_inspections(site_identity,identity_tier,identity_basis,canonical_url,final_url,outcome,retryable,http_status,failure_class,detail,payload_checksum,candidates,observations,rendered_covered,source_channel_id,claim_status,community_intents,provenance,pending_claims,first_observed_at,last_observed_at,observed_count)
    VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,now(),now(),1)
    ON CONFLICT(site_identity) DO UPDATE SET
      identity_tier=CASE WHEN ${keepExistingFacts} THEN site_inspections.identity_tier ELSE excluded.identity_tier END,
      identity_basis=CASE WHEN ${keepExistingFacts} THEN site_inspections.identity_basis ELSE excluded.identity_basis END,
      canonical_url=CASE WHEN ${keepExistingFacts} THEN site_inspections.canonical_url ELSE excluded.canonical_url END,
      final_url=CASE WHEN ${keepExistingFacts} THEN site_inspections.final_url ELSE excluded.final_url END,
      outcome=CASE WHEN ${keepExistingFacts} THEN site_inspections.outcome ELSE excluded.outcome END,
      retryable=CASE WHEN ${keepExistingFacts} THEN site_inspections.retryable ELSE excluded.retryable END,
      http_status=CASE WHEN ${keepExistingFacts} THEN site_inspections.http_status ELSE excluded.http_status END,
      failure_class=CASE WHEN ${keepExistingFacts} THEN site_inspections.failure_class ELSE excluded.failure_class END,
      detail=CASE WHEN ${keepExistingFacts} THEN site_inspections.detail ELSE excluded.detail END,
      payload_checksum=CASE WHEN ${keepExistingFacts} THEN site_inspections.payload_checksum ELSE excluded.payload_checksum END,
      candidates=CASE
        WHEN site_inspections.claim_status='PENDING' AND jsonb_array_length(${arrOrEmpty('site_inspections.candidates')})>0 AND jsonb_array_length(${arrOrEmpty('excluded.candidates')})=0 THEN site_inspections.candidates
        WHEN ${keepExistingFacts} THEN site_inspections.candidates
        ELSE excluded.candidates END,
      observations=CASE
        WHEN ${mergeRedirectBindings} THEN ${cappedMergedObs(redirectKeyExpr, "NULLIF(obs->>'observedAt','') DESC NULLS LAST, ord DESC")}
        WHEN ${mergeCleanObservations} THEN ${cappedMergedObs(obsKeyExpr)}
        WHEN ${keepExistingFacts} THEN site_inspections.observations
        ELSE excluded.observations END,
      rendered_covered=CASE WHEN ${keepExistingFacts} THEN site_inspections.rendered_covered ELSE excluded.rendered_covered END,
      source_channel_id=CASE
        WHEN site_inspections.claim_status='PENDING' AND jsonb_array_length(${arrOrEmpty('site_inspections.candidates')})>0 AND jsonb_array_length(${arrOrEmpty('excluded.candidates')})=0 THEN site_inspections.source_channel_id
        WHEN ${keepExistingFacts} THEN site_inspections.source_channel_id
        ELSE excluded.source_channel_id END,
      community_intents=CASE
        WHEN jsonb_array_length(${arrOrEmpty('excluded.community_intents')})=0 AND jsonb_array_length(${arrOrEmpty('site_inspections.community_intents')})>0 THEN site_inspections.community_intents
        ELSE excluded.community_intents END,
      provenance=CASE WHEN ${keepExistingFacts} THEN site_inspections.provenance ELSE excluded.provenance END,
      pending_claims=CASE
        WHEN excluded.claim_status='PENDING' AND excluded.source_channel_id IS NOT NULL AND jsonb_array_length(${arrOrEmpty('excluded.candidates')})>0
        THEN (
          CASE WHEN COALESCE(site_inspections.pending_claims,'{}'::jsonb)='{}'::jsonb
                    AND site_inspections.claim_status='PENDING'
                    AND site_inspections.source_channel_id IS NOT NULL
                    AND jsonb_array_length(${arrOrEmpty('site_inspections.candidates')})>0
               THEN jsonb_build_object(site_inspections.source_channel_id,site_inspections.candidates)
               ELSE COALESCE(site_inspections.pending_claims,'{}'::jsonb) END
        ) || jsonb_build_object(
          excluded.source_channel_id,
          COALESCE((
            SELECT jsonb_agg(candidate ORDER BY ord)
              FROM (
                SELECT DISTINCT ON (COALESCE(NULLIF(candidate->>'candidateId',''), 'ord:'||ord))
                       candidate, ord
                  FROM jsonb_array_elements(
                         ${arrOrEmpty("site_inspections.pending_claims->excluded.source_channel_id")}
                         || ${arrOrEmpty('excluded.candidates')}
                       ) WITH ORDINALITY AS t(candidate, ord)
                 ORDER BY COALESCE(NULLIF(candidate->>'candidateId',''), 'ord:'||ord), ord DESC
              ) merged
          ), '[]'::jsonb)
        )
        ELSE COALESCE(site_inspections.pending_claims,'{}'::jsonb) END,
      claim_status=CASE
        WHEN excluded.claim_status='PENDING' AND excluded.source_channel_id IS NOT NULL AND jsonb_array_length(${arrOrEmpty('excluded.candidates')})>0 THEN 'PENDING'
        WHEN COALESCE(site_inspections.pending_claims,'{}'::jsonb) <> '{}'::jsonb THEN 'PENDING'
        WHEN site_inspections.claim_status='PENDING' AND jsonb_array_length(${arrOrEmpty('site_inspections.candidates')})>0 AND jsonb_array_length(${arrOrEmpty('excluded.candidates')})=0 THEN 'PENDING'
        WHEN ${keepExistingFacts} THEN site_inspections.claim_status
        ELSE excluded.claim_status END,
      last_observed_at=CASE WHEN ${keepExistingFacts} THEN site_inspections.last_observed_at ELSE now() END,
      observed_count=site_inspections.observed_count+1`,
    [row.siteIdentity, row.identityTier || 'A', row.identityBasis || '', row.canonicalUrl, row.finalUrl || null, row.outcome, row.retryable, row.httpStatus ?? null, row.failureClass || '', row.detail || '', row.payloadChecksum || null, JSON.stringify(row.candidates || []), JSON.stringify(row.observations || []), row.renderedCovered, row.sourceChannelId || null, row.claimStatus || 'NONE', JSON.stringify(row.communityIntents || []), JSON.stringify(row.provenance || {}), JSON.stringify(initialPendingClaims)]);
}

/** Finalizes one channel's pending cache candidates after admission. Only the
 * executing channel's candidate ids are removed; candidates recorded by any
 * other channel stay pending (finding: a second crawl must never erase an
 * unclaimed invite). When no pending evidence remains the row becomes the
 * supplied terminal state; a DISCARDED result also clears the stale candidate
 * payload so the site becomes reusable coverage. Legacy PENDING rows written
 * before migration 150 are finalized through their source_channel_id +
 * candidates pair. Best-effort on pre-migration databases: missing columns
 * resolve to zero. */
async function finalizeSiteInspectionClaims(
  channelId: string,
  candidateIds: string[],
  terminalStatus: 'CLAIMED' | 'DISCARDED',
  provenancePatch: Record<string, unknown> = {},
): Promise<number> {
  const ids = new Set((candidateIds || []).filter(id => typeof id === 'string' && !!id));
  if (!channelId || !ids.size) return 0;
  const db = await getDb();
  let client: Awaited<ReturnType<typeof db.connect>> | null = null;
  try {
    client = await db.connect();
    await client.query('BEGIN');
    const res = await client.query(
      `SELECT site_identity,source_channel_id,claim_status,candidates,pending_claims
         FROM site_inspections
        WHERE claim_status='PENDING'
          AND (pending_claims ? $1 OR (source_channel_id=$1 AND jsonb_array_length(candidates)>0))
        FOR UPDATE`,
      [channelId],
    );
    let updated = 0;
    for (const raw of res.rows || []) {
      const row = raw as Record<string, unknown>;
      const siteIdentity = typeof row.site_identity === 'string' ? row.site_identity : '';
      if (!siteIdentity) continue;
      const claims = pendingClaimsFromColumn(row.pending_claims);
      const ownClaims = Array.isArray(claims[channelId]) ? claims[channelId] : null;
      let changed = false;
      let rowCandidates = Array.isArray(row.candidates)
        ? row.candidates.filter((candidate): candidate is Record<string, unknown> => !!candidate && typeof candidate === 'object')
        : [];
      if (ownClaims) {
        const remaining = ownClaims.filter(candidate => !ids.has(String(candidate.candidateId || '')));
        changed = remaining.length !== ownClaims.length;
        if (remaining.length) claims[channelId] = remaining;
        else delete claims[channelId];
      }
      if (row.source_channel_id === channelId) {
        const remaining = rowCandidates.filter(candidate => !ids.has(String(candidate.candidateId || '')));
        if (!ownClaims) changed = remaining.length !== rowCandidates.length;
        rowCandidates = remaining;
      }
      if (!changed) continue;
      const hasPending = Object.keys(claims).length > 0
        || (row.source_channel_id === channelId && rowCandidates.length > 0);
      const nextStatus = hasPending ? 'PENDING' : terminalStatus;
      // DISCARDED is terminal: no stale candidate payload may remain to
      // resurrect a foreign-owned discovery. A country-rejected caller adds
      // coverageBorrowable:false so the FOUND observations cannot become
      // borrowed coverage either; an ordinary discard remains reusable.
      const nextCandidates = !hasPending && terminalStatus === 'DISCARDED' ? [] : rowCandidates;
      await client.query(
        `UPDATE site_inspections
            SET pending_claims=$2::jsonb,claim_status=$3,candidates=$4::jsonb,
                provenance=CASE WHEN $5::jsonb='{}'::jsonb THEN provenance
                                ELSE COALESCE(provenance,'{}'::jsonb)||$5::jsonb END
          WHERE site_identity=$1`,
        [siteIdentity, JSON.stringify(claims), nextStatus, JSON.stringify(nextCandidates), JSON.stringify(provenancePatch)],
      );
      updated++;
    }
    await client.query('COMMIT');
    return updated;
  } catch (error) {
    if (client) await client.query('ROLLBACK').catch(() => undefined);
    const code = (error as { code?: unknown } | null)?.code;
    if (code === '42P01' || code === '42703') return 0;
    throw error;
  } finally {
    client?.release();
  }
}

/** Marks this channel's PENDING site-inspection rows as CLAIMED after the
 * authoritative Discord admission committed (E2). Callers pass every
 * candidate id from the execution, not only admitted winners: the whole
 * execution is final, so an admitted row becomes reusable while an all-losing
 * execution uses markSiteInspectionsDiscarded instead. Best-effort: a
 * pre-migration database missing the column resolves to zero. */
export async function markSiteInspectionsClaimed(channelId: string, admittedCandidateIds: string[] = []): Promise<number> {
  return finalizeSiteInspectionClaims(channelId, admittedCandidateIds, 'CLAIMED');
}

/** Marks this channel's PENDING site-inspection rows as DISCARDED when every
 * candidate was rejected (duplicate-owned or otherwise not admitted). The
 * row's candidate payload is cleared once no channel still has pending work,
 * making the site reusable terminal coverage instead of a permanent recrawl
 * target. */
export async function markSiteInspectionsDiscarded(channelId: string, discardedCandidateIds: string[] = []): Promise<number> {
  return finalizeSiteInspectionClaims(channelId, discardedCandidateIds, 'DISCARDED');
}

/** Finalizes a terminal country rejection's pending cache claims while
 * marking the row non-borrowable. Unlike an ordinary admission discard, these
 * FOUND observations were never admitted by any creator: borrowing them as
 * coverage would let a later allowed creator skip the crawl and miss the
 * still-unclaimed invite. A fresh crawl overwrites provenance and restores
 * normal reuse. */
export async function markSiteInspectionsRejected(channelId: string, rejectedCandidateIds: string[] = []): Promise<number> {
  return finalizeSiteInspectionClaims(channelId, rejectedCandidateIds, 'DISCARDED', {
    coverageBorrowable: false,
    discardedReason: 'COUNTRY_REJECTED',
  });
}

/** Records creator -> site references (never ownership). Written on every
 * inspection whether the crawl ran or was served from cache, so association
 * is complete even on hits. Idempotent per (channel, site, surface). */
export async function recordCreatorSiteLinks(channelId: string, links: Array<{ siteIdentity: string; sourceSurface: string; sourceUrl: string }>): Promise<void> {
  if (!channelId || !Array.isArray(links) || !links.length) return;
  const db = await getDb();
  for (const link of links) {
    if (!link || !link.siteIdentity) continue;
    try {
      await db.query(`INSERT INTO creator_site_links(channel_id,site_identity,source_surface,source_url,first_seen,last_seen)
        VALUES($1,$2,$3,$4,now(),now())
        ON CONFLICT(channel_id,site_identity,source_surface) DO UPDATE SET source_url=excluded.source_url,last_seen=now()`,
        [channelId, link.siteIdentity, link.sourceSurface || '', link.sourceUrl || '']);
    } catch (error) {
      if ((error as { code?: unknown } | null)?.code === '42P01') return;
      throw error;
    }
  }
}

/** Bounds the site-inspection ledger: removes rows not observed within
 * retentionMs (default two freshness cycles) plus creator_site_links that
 * are both stale (same cutoff) and orphaned (identity no longer cached).
 * Links are re-recorded with fresh last_seen on every inspection, so a
 * current association can never satisfy both predicates. Runs at startup,
 * never in a crawl path. Pre-migration databases resolve to zero pruned.
 * Idempotent: repeated runs remove nothing further. */
export async function pruneSiteInspections(retentionMs = 2 * 30 * 24 * 60 * 60_000): Promise<number> {
  if (!Number.isFinite(retentionMs) || retentionMs <= 0) return 0;
  const db = await getDb();
  try {
    const res = await db.query(`DELETE FROM site_inspections WHERE last_observed_at < now() - ($1||' milliseconds')::interval`, [String(Math.trunc(retentionMs))]);
    try {
      await db.query(`DELETE FROM creator_site_links WHERE last_seen < now() - ($1||' milliseconds')::interval AND NOT EXISTS (SELECT 1 FROM site_inspections s WHERE s.site_identity = creator_site_links.site_identity)`, [String(Math.trunc(retentionMs))]);
    } catch (linkError) {
      if ((linkError as { code?: unknown } | null)?.code === '42P01') return res.rowCount || 0;
      throw linkError;
    }
    return res.rowCount || 0;

  } catch (error) {
    if ((error as { code?: unknown } | null)?.code === '42P01') return 0;
    throw error;
  }
}

export interface SiteProfileRow {
  siteIdentity: string;
  identityTier: string;
  robotsState: string;
  robotsFetchedAt: string | null;
  sitemapInventory: Array<Record<string, unknown>>;
  feedInventory: Array<Record<string, unknown>>;
  structuredData: Record<string, unknown>;
  pageType: string;
  politeness: Record<string, unknown>;
  profile: Record<string, unknown>;
  policyVersion: string;
  firstObservedAt: string | null;
  lastObservedAt: string | null;
  observedCount: number;
}

function rowToSiteProfile(item: Record<string, unknown>): SiteProfileRow {
  const text = (value: unknown): string => (typeof value === 'string' ? value : '');
  const jsonArray = (value: unknown): Array<Record<string, unknown>> => (Array.isArray(value) ? value as Array<Record<string, unknown>> : []);
  const jsonObject = (value: unknown): Record<string, unknown> =>
    (value && typeof value === 'object' && !Array.isArray(value) ? value : {}) as Record<string, unknown>;
  const instant = (value: unknown): string | null => {
    if (typeof value === 'string') return value;
    return value instanceof Date ? value.toISOString() : null;
  };
  return {
    siteIdentity: text(item.site_identity),
    identityTier: text(item.identity_tier),
    robotsState: text(item.robots_state) || 'UNKNOWN',
    robotsFetchedAt: instant(item.robots_fetched_at),
    sitemapInventory: jsonArray(item.sitemap_inventory),
    feedInventory: jsonArray(item.feed_inventory),
    structuredData: jsonObject(item.structured_data),
    pageType: text(item.page_type) || 'UNKNOWN',
    politeness: jsonObject(item.politeness),
    profile: jsonObject(item.profile),
    policyVersion: text(item.policy_version),
    firstObservedAt: instant(item.first_observed_at),
    lastObservedAt: instant(item.last_observed_at),
    observedCount: Number(item.observed_count || 0),
  };
}

/** Reads cached site profiles by identity. Misses are simply absent;
 * unknown profiles fail open toward normal acquisition. Never throws for
 * a missing table (pre-migration): callers treat that as a full miss. */
export async function getSiteProfiles(identities: string[]): Promise<SiteProfileRow[]> {
  const unique = Array.from(new Set((identities || []).filter(identity => typeof identity === 'string' && identity)));
  if (!unique.length) return [];
  const db = await getDb();
  try {
    const res = await db.query(`SELECT * FROM site_profiles WHERE site_identity = ANY($1)`, [unique]);
    return (res.rows || []).map(rowToSiteProfile);
  } catch (error) {
    if ((error as { code?: unknown } | null)?.code === '42P01') return [];
    throw error;
  }
}

/** Stores a profiler inventory run. Last-writer-wins on repeat profiles
 * (fresher inventory replaces older); first-seen clock and count advance.
 * Never carries creator attribution: profiles describe sites, not owners. */
export async function upsertSiteProfile(row: {
  siteIdentity: string; identityTier: string;
  robotsState: string; robotsFetchedAt?: string | null;
  sitemapInventory: Array<Record<string, unknown>>; feedInventory: Array<Record<string, unknown>>;
  structuredData: Record<string, unknown>; pageType: string;
  politeness: Record<string, unknown>; profile: Record<string, unknown>;
  policyVersion: string;
}): Promise<void> {
  if (!row.siteIdentity) return;
  const db = await getDb();
  await db.query(`INSERT INTO site_profiles(site_identity,identity_tier,robots_state,robots_fetched_at,sitemap_inventory,feed_inventory,structured_data,page_type,politeness,profile,policy_version,first_observed_at,last_observed_at,observed_count)
    VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,now(),now(),1)
    ON CONFLICT(site_identity) DO UPDATE SET identity_tier=excluded.identity_tier,robots_state=excluded.robots_state,robots_fetched_at=excluded.robots_fetched_at,sitemap_inventory=excluded.sitemap_inventory,feed_inventory=excluded.feed_inventory,structured_data=excluded.structured_data,page_type=excluded.page_type,politeness=excluded.politeness,profile=excluded.profile,policy_version=excluded.policy_version,last_observed_at=now(),observed_count=site_profiles.observed_count+1`,
    [row.siteIdentity, row.identityTier || '', row.robotsState || 'UNKNOWN', row.robotsFetchedAt || null, JSON.stringify(row.sitemapInventory || []), JSON.stringify(row.feedInventory || []), JSON.stringify(row.structuredData || {}), row.pageType || 'UNKNOWN', JSON.stringify(row.politeness || {}), JSON.stringify(row.profile || {}), row.policyVersion || '']);
}

export interface FrontierQueueRow {
  siteIdentity: string;
  urlKey: string;
  url: string;
  expectedValue: number;
  politenessNotBefore: string | null;
  attempts: number;
  state: string;
  nominatingSource: string;
  sourceDetail: Record<string, unknown>;
  weightVersion: string;
  scorerInputs: Record<string, unknown>;
  decisionLog: Array<Record<string, unknown>>;
  firstObservedAt: string | null;
  lastUpdatedAt: string | null;
}

/** Admits or refreshes one frontier queue entry. Working state (mutable
 * lifecycle by design); every admission records its nominating source,
 * scorer inputs, and weight version for replay. Pre-migration databases
 * resolve quietly so callers fail open toward legacy crawling. */
export async function upsertFrontierQueueItem(row: {
  siteIdentity: string; urlKey: string; url: string; expectedValue: number;
  politenessNotBefore?: string | null; nominatingSource: string;
  sourceDetail?: Record<string, unknown>; weightVersion?: string;
  scorerInputs?: Record<string, unknown>; decision?: Record<string, unknown>;
}): Promise<void> {
  if (!row.siteIdentity || !row.urlKey || !row.url) return;
  const db = await getDb();
  try {
    await db.query(`INSERT INTO site_frontier(site_identity,url_key,url,expected_value,politeness_not_before,attempts,state,nominating_source,source_detail,weight_version,scorer_inputs,decision_log,first_observed_at,last_updated_at)
      VALUES($1,$2,$3,$4,$5,0,'QUEUED',$6,$7::jsonb,$8,$9::jsonb,COALESCE($10::jsonb,'[]'::jsonb),now(),now())
      ON CONFLICT(site_identity,url_key) DO UPDATE SET url=excluded.url,expected_value=excluded.expected_value,politeness_not_before=excluded.politeness_not_before,nominating_source=excluded.nominating_source,source_detail=excluded.source_detail,weight_version=excluded.weight_version,scorer_inputs=excluded.scorer_inputs,decision_log=site_frontier.decision_log||excluded.decision_log,last_updated_at=now()`,
      [row.siteIdentity, row.urlKey, row.url, Number.isFinite(row.expectedValue) ? row.expectedValue : 0, row.politenessNotBefore || null, row.nominatingSource || '', JSON.stringify(row.sourceDetail || {}), row.weightVersion || '', JSON.stringify(row.scorerInputs || {}), JSON.stringify(row.decision ? [row.decision] : [])]);
  } catch (error) {
    if ((error as { code?: unknown } | null)?.code === '42P01') return;
    throw error;
  }
}

/** Counts queued frontier entries for one site (cap enforcement input).
 * Zero when unknown or pre-migration. */
export async function countFrontierQueue(siteIdentity: string): Promise<number> {
  if (!siteIdentity) return 0;
  const db = await getDb();
  try {
    const res = await db.query(`SELECT count(*)::int n FROM site_frontier WHERE site_identity=$1 AND state='QUEUED'`, [siteIdentity]);
    return Number(res.rows?.[0]?.n || 0);
  } catch (error) {
    if ((error as { code?: unknown } | null)?.code === '42P01') return 0;
    throw error;
  }
}

/** Reads a site's queued frontier entries in priority order. Empty when
 * unknown or pre-migration: callers fall back to legacy crawl order. */
export async function getFrontierQueue(siteIdentity: string, limit = 50): Promise<FrontierQueueRow[]> {
  if (!siteIdentity) return [];
  const db = await getDb();
  try {
    const res = await db.query(
      `SELECT * FROM site_frontier WHERE site_identity=$1 AND state='QUEUED' ORDER BY expected_value DESC, url_key ASC LIMIT $2`,
      [siteIdentity, Math.min(500, Math.max(1, Math.trunc(limit) || 50))],
    );
    return (res.rows || []).map((item: Record<string, unknown>) => ({
      siteIdentity: String(item.site_identity || ''),
      urlKey: String(item.url_key || ''),
      url: String(item.url || ''),
      expectedValue: Number(item.expected_value || 0),
      politenessNotBefore: item.politeness_not_before instanceof Date ? item.politeness_not_before.toISOString() : (typeof item.politeness_not_before === 'string' ? item.politeness_not_before : null),
      attempts: Number(item.attempts || 0),
      state: String(item.state || 'QUEUED'),
      nominatingSource: String(item.nominating_source || ''),
      sourceDetail: (item.source_detail && typeof item.source_detail === 'object' ? item.source_detail : {}) as Record<string, unknown>,
      weightVersion: String(item.weight_version || ''),
      scorerInputs: (item.scorer_inputs && typeof item.scorer_inputs === 'object' ? item.scorer_inputs : {}) as Record<string, unknown>,
      decisionLog: (Array.isArray(item.decision_log) ? item.decision_log : []) as Array<Record<string, unknown>>,
      firstObservedAt: item.first_observed_at instanceof Date ? item.first_observed_at.toISOString() : (typeof item.first_observed_at === 'string' ? item.first_observed_at : null),
      lastUpdatedAt: item.last_updated_at instanceof Date ? item.last_updated_at.toISOString() : (typeof item.last_updated_at === 'string' ? item.last_updated_at : null),
    }));
  } catch (error) {
    if ((error as { code?: unknown } | null)?.code === '42P01') return [];
    throw error;
  }
}

export interface PageCoverageRow {
  siteIdentity: string;
  pageKey: string;
  pageUrl: string;
  terminalState: string;
  acquisitionMethod: string;
  evidenceUnits: number;
  policyVersion: string;
  weightVersion: string;
  observedAt: string | null;
}

/** Appends one per-page terminal-state record. Append-only: re-inspection
 * adds a superseding row (latest timestamp wins); states are never rewritten
 * in place. Best-effort at call sites like all observational writes. */
export async function recordPageCoverage(row: {
  siteIdentity: string; pageKey: string; pageUrl: string; terminalState: string;
  acquisitionMethod: string; evidenceUnits: number;
  policyVersion?: string; weightVersion?: string;
}): Promise<void> {
  if (!row.siteIdentity || !row.pageKey || !row.pageUrl) return;
  const db = await getDb();
  try {
    await db.query(`INSERT INTO page_coverage(site_identity,page_key,page_url,terminal_state,acquisition_method,evidence_units,policy_version,weight_version,observed_at)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8,now())`,
      [row.siteIdentity, row.pageKey, row.pageUrl, row.terminalState || 'NOT_INSPECTED', row.acquisitionMethod || '', Math.max(0, Math.trunc(row.evidenceUnits) || 0), row.policyVersion || '', row.weightVersion || '']);
  } catch (error) {
    if ((error as { code?: unknown } | null)?.code === '42P01') return;
    throw error;
  }
}

/** Accumulates one observed page outcome into a route's counters. Counters
 * only — never a routing decision. Pre-migration databases resolve quietly. */
export async function accumulateRouteStats(row: {
  siteIdentity: string; routePattern: string; evidenceUnits: number; observedAt?: string | null;
}): Promise<void> {
  if (!row.siteIdentity || !row.routePattern) return;
  const db = await getDb();
  try {
    await db.query(`INSERT INTO domain_route_stats(site_identity,route_pattern,attempts,evidence_hits,evidence_units,first_observed_at,last_observed_at)
      VALUES($1,$2,1,$3,$4,COALESCE($5,now()),COALESCE($5,now()))
      ON CONFLICT(site_identity,route_pattern) DO UPDATE SET attempts=domain_route_stats.attempts+1,evidence_hits=domain_route_stats.evidence_hits+EXCLUDED.evidence_hits,evidence_units=domain_route_stats.evidence_units+EXCLUDED.evidence_units,last_observed_at=GREATEST(domain_route_stats.last_observed_at,EXCLUDED.last_observed_at)`,
      [row.siteIdentity, row.routePattern, Math.max(0, Math.trunc(row.evidenceUnits) || 0) > 0 ? 1 : 0, Math.max(0, Math.trunc(row.evidenceUnits) || 0), row.observedAt || null]);
  } catch (error) {
    if ((error as { code?: unknown } | null)?.code === '42P01') return;
    throw error;
  }
}

/** Reads a site's route counters for offline batch learning. Empty when
 * unknown or pre-migration. */
export async function getRouteStats(siteIdentity: string): Promise<Array<{
  siteIdentity: string; routePattern: string; attempts: number;
  evidenceHits: number; evidenceUnits: number; lastObservedAt: string | null;
}>> {
  if (!siteIdentity) return [];
  const db = await getDb();
  try {
    const res = await db.query(
      `SELECT site_identity,route_pattern,attempts,evidence_hits,evidence_units,last_observed_at FROM domain_route_stats WHERE site_identity=$1 ORDER BY route_pattern`,
      [siteIdentity],
    );
    return (res.rows || []).map((item: Record<string, unknown>) => ({
      siteIdentity: String(item.site_identity || ''),
      routePattern: String(item.route_pattern || ''),
      attempts: Number(item.attempts || 0),
      evidenceHits: Number(item.evidence_hits || 0),
      evidenceUnits: Number(item.evidence_units || 0),
      lastObservedAt: item.last_observed_at instanceof Date ? item.last_observed_at.toISOString() : (typeof item.last_observed_at === 'string' ? item.last_observed_at : null),
    }));
  } catch (error) {
    if ((error as { code?: unknown } | null)?.code === '42P01') return [];
    throw error;
  }
}

/** Persists a learner snapshot. Always DRAFT on write: approval is a
 * separate explicit human act (approveWeightSnapshot). Version-keyed
 * idempotency makes retried batch runs converge without duplicates. */
export async function recordWeightSnapshot(snapshot: {
  version: string; siteIdentity: string; weights: Record<string, number>;
  trainingWindow: Record<string, unknown>; metrics: Record<string, unknown>; codeVersion: string;
}): Promise<void> {
  if (!snapshot.version || !snapshot.siteIdentity) return;
  const db = await getDb();
  try {
    await db.query(`INSERT INTO domain_weight_snapshots(version,site_identity,weights,training_window,metrics,code_version,status)
      VALUES($1,$2,$3,$4,$5,$6,'DRAFT')
      ON CONFLICT(version) DO NOTHING`,
      [snapshot.version, snapshot.siteIdentity, JSON.stringify(snapshot.weights || {}), JSON.stringify(snapshot.trainingWindow || {}), JSON.stringify(snapshot.metrics || {}), snapshot.codeVersion || '']);
  } catch (error) {
    if ((error as { code?: unknown } | null)?.code === '42P01') return;
    throw error;
  }
}

/** Human approval gate: marks one snapshot APPROVED with approver identity.
 * The only path by which learner output becomes consumable. Rejected
 * snapshots are left queryable; approval never deletes or rewrites. */
export async function approveWeightSnapshot(version: string, approver: string): Promise<boolean> {
  if (!version || !approver.trim()) return false;
  const db = await getDb();
  try {
    const res = await db.query(
      `UPDATE domain_weight_snapshots SET status='APPROVED',approved_by=$2,approved_at=now() WHERE version=$1 AND status='DRAFT'`,
      [version, approver.trim()],
    );
    return (res.rowCount || 0) > 0;
  } catch (error) {
    if ((error as { code?: unknown } | null)?.code === '42P01') return false;
    throw error;
  }
}

/** Resolves the latest APPROVED weights for a site, or null. DRAFT snapshots
 * are never consumable through this path regardless of recency. */
export async function getApprovedWeights(siteIdentity: string): Promise<{
  version: string; weights: Record<string, number>;
} | null> {
  if (!siteIdentity) return null;
  const db = await getDb();
  try {
    const res = await db.query(
      `SELECT version,weights FROM domain_weight_snapshots WHERE site_identity=$1 AND status='APPROVED' ORDER BY approved_at DESC NULLS LAST,created_at DESC LIMIT 1`,
      [siteIdentity],
    );
    const row = res.rows?.[0] as Record<string, unknown> | undefined;
    if (!row || typeof row.version !== 'string') return null;
    return {
      version: row.version,
      weights: (row.weights && typeof row.weights === 'object' ? row.weights : {}) as Record<string, number>,
    };
  } catch (error) {
    if ((error as { code?: unknown } | null)?.code === '42P01') return null;
    throw error;
  }
}
export async function performManualDatabaseBackup():Promise<{success:boolean;timestamp:string;backupPath:string}>{throw new Error('Manual SQL.js file backup is disabled after PostgreSQL migration. Use PostgreSQL/Railway backups or pg_dump.');}

export type JobStatus='PENDING'|'PROCESSING'|'COMPLETED'|'FAILED';
export interface DurableJob{ id:string; type:string; status:JobStatus; payload:any; attempts:number; max_attempts:number; run_after:string; locked_by?:string|null; locked_at?:string|null; last_error?:string|null; created_at:string; reopen_generation?:number; reopen_blocked?:boolean; }
/** Minimal client surface for budget guards evaluated inside the claim transaction. */
export interface ClaimBudgetClient { query: (text: string, params?: any[]) => Promise<{ rows: any[] }>; }
/**
 * Daily-budget admission evaluated atomically inside the claim transaction.
 * The lock row serializes check-then-claim across replicas/processes: every
 * claimant takes the same lock before reading budget state, so two replicas
 * cannot both observe headroom and overshoot the cap. Admission is decided
 * per candidate row in global priority order (see claimNextJob): denial
 * skips that row or, when the budget is exhausted for the whole type, the
 * type — jobs stay queued for the next window instead of burning attempts
 * on budget throws.
 */
export interface ClaimBudgetGuard {
  types: string[];
  lockSql: string;
  isAdmitted: (client: ClaimBudgetClient, job?: { id: string; payload: any }) => Promise<BudgetAdmission>;
}
/** Guard verdict: admission of one candidate row, plus whether any later row
 * of the same guarded types could still be admitted on this call. */
export interface BudgetAdmission { admitted: boolean; exhausted: boolean; }
/**
 * Evaluates one budget guard with savepoint recovery: a transient guard-query
 * failure fails closed (denied, type treated as exhausted for this call)
 * without leaving the claim transaction aborted — subsequent statements in
 * the same transaction keep working.
 */
export async function evaluateClaimGuard(client: ClaimBudgetClient, guard: ClaimBudgetGuard, job?: { id: string; payload: any }): Promise<BudgetAdmission> {
  await client.query('SAVEPOINT claim_guard');
  try {
    const verdict = await guard.isAdmitted(client, job);
    await client.query('RELEASE SAVEPOINT claim_guard');
    return verdict;
  } catch {
    try { await client.query('ROLLBACK TO SAVEPOINT claim_guard'); } catch { /* transaction already unusable; caller fails closed */ }
    return { admitted: false, exhausted: true };
  }
}
export async function enqueueJob(type:string,payload:any,opts:{priority?:number;maxAttempts?:number;runAfter?:string;idempotencyKey?:string;clientOverride?:any;preventReopen?:boolean;preventCompletedReopen?:boolean}={}):Promise<DurableJob>{
  // Default-off bulk admission. When disabled this only counts and warns.
  // When enabled it enforces the explicit withBulkEnqueueTransaction scope or
  // the rolling 60s window before an unbounded burst reaches the queue.
  // The reservation is released below when the durable insert fails or the
  // reopen guard returns a still-terminal owner. Idempotent upserts still
  // consume a slot; exact new-vs-reopen accounting needs a Postgres-only CTE
  // and is deferred while the guard remains default-off.
  const bulkAdmission=admitBulkEnqueue({label:`enqueueJob:${String(type||'UNKNOWN')}`});
  if(!bulkAdmission.allowed)throw new BulkEnqueueGuardError(bulkAdmission.kind||'transaction',bulkAdmission.limit||0);
  let db:any;
  let res:any;
  try{
  db=opts.clientOverride||await getDb();
  const reopenClockSql=reopenClockUpdateSql(acquisitionJobClockV2Enabled());
  const reopenSet=`payload=CASE WHEN jobs.status IN ('COMPLETED','FAILED') THEN CASE WHEN jobs.type='RETRY_COMMUNITY_ACQUISITION' AND jobs.status='FAILED' AND COALESCE(jobs.payload->>'gate3CrawlCompleted','')='true' AND COALESCE(excluded.payload->>'postAdmissionSettle','')='true' THEN excluded.payload || jsonb_build_object('gate3CrawlCompleted', true) || CASE WHEN COALESCE(jobs.payload->>'postAdmissionSettleFailed','')='true' THEN jsonb_build_object('postAdmissionSettleFailed', true) ELSE '{}'::jsonb END ELSE excluded.payload END ELSE jobs.payload END,status=CASE WHEN jobs.status IN ('COMPLETED','FAILED') THEN 'PENDING' ELSE jobs.status END,priority=CASE WHEN jobs.status IN ('COMPLETED','FAILED') THEN excluded.priority ELSE jobs.priority END,max_attempts=CASE WHEN jobs.status IN ('COMPLETED','FAILED') THEN excluded.max_attempts ELSE jobs.max_attempts END,attempts=CASE WHEN jobs.status IN ('COMPLETED','FAILED') THEN 0 ELSE jobs.attempts END,run_after=CASE WHEN jobs.status IN ('COMPLETED','FAILED') THEN excluded.run_after ELSE jobs.run_after END,locked_by=CASE WHEN jobs.status IN ('COMPLETED','FAILED') THEN NULL ELSE jobs.locked_by END,locked_at=CASE WHEN jobs.status IN ('COMPLETED','FAILED') THEN NULL ELSE jobs.locked_at END,last_error=CASE WHEN jobs.status IN ('COMPLETED','FAILED') THEN NULL ELSE jobs.last_error END,completed_at=CASE WHEN jobs.status IN ('COMPLETED','FAILED') THEN NULL ELSE jobs.completed_at END,terminal_failure_class=CASE WHEN jobs.status IN ('COMPLETED','FAILED') THEN NULL ELSE jobs.terminal_failure_class END,capacity_deferrals=CASE WHEN jobs.status IN ('COMPLETED','FAILED') THEN 0 ELSE jobs.capacity_deferrals END,capacity_wait_started_at=CASE WHEN jobs.status IN ('COMPLETED','FAILED') THEN NULL ELSE jobs.capacity_wait_started_at END,parked_reason=CASE WHEN jobs.status IN ('COMPLETED','FAILED') THEN NULL ELSE jobs.parked_reason END,parked_at=CASE WHEN jobs.status IN ('COMPLETED','FAILED') THEN NULL ELSE jobs.parked_at END,last_progress_at=CASE WHEN jobs.status IN ('COMPLETED','FAILED') THEN now() ELSE jobs.last_progress_at END,updated_at=CASE WHEN jobs.status IN ('COMPLETED','FAILED') THEN now() ELSE jobs.updated_at END${reopenClockSql}`;
  // Three explicit conflict policies:
  //  - preventReopen: never reopen any terminal row (explicit recovery only).
  //  - preventCompletedReopen: keep a completed job terminal, but still let a
  //    failed job retry. Ordinary rediscovery must not turn finished enrichment
  //    work back into PENDING, while genuine retries must remain possible.
  //  - default: legacy reopen of both COMPLETED and FAILED work.
  const sql=opts.preventReopen
    ?`INSERT INTO jobs(type,payload,priority,max_attempts,run_after,idempotency_key,catalog_version_id,catalog_policy_version) VALUES($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT(idempotency_key) DO UPDATE SET updated_at=jobs.updated_at RETURNING *`
    :opts.preventCompletedReopen
      ?`INSERT INTO jobs(type,payload,priority,max_attempts,run_after,idempotency_key,catalog_version_id,catalog_policy_version) VALUES($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT(idempotency_key) DO UPDATE SET ${reopenSet} WHERE jobs.status <> 'COMPLETED' RETURNING *`
      :`INSERT INTO jobs(type,payload,priority,max_attempts,run_after,idempotency_key,catalog_version_id,catalog_policy_version) VALUES($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT(idempotency_key) DO UPDATE SET ${reopenSet} RETURNING *`;
  res=await db.query(sql,[type,JSON.stringify(payload),opts.priority||0,opts.maxAttempts||3,opts.runAfter||new Date().toISOString(),opts.idempotencyKey||null,payload?.catalogPin?.catalogVersionId||null,payload?.catalogPin?.policyVersion||null]);
  }catch(error){
    releaseBulkEnqueue(bulkAdmission);
    throw error;
  }
  if(res.rows[0]){
    commitBulkEnqueue(bulkAdmission);
    return rowToJob(res.rows[0]);
  }
  // No row means the insert did not create durable work. Release the slot
  // before the reopen-guard/lost-row paths below.
  releaseBulkEnqueue(bulkAdmission);
  // Migration 165's reopen trigger can suppress a terminal-to-pending update
  // when the per-channel cap is reached. Return the still-terminal durable
  // owner and leave an audit log instead of pretending a new job exists.
  if(opts.idempotencyKey){
    const existing=await db.query(`SELECT * FROM jobs WHERE idempotency_key=$1`,[opts.idempotencyKey]);
    const row=existing.rows[0];
    if(row&&(row.status==='COMPLETED'||row.status==='FAILED')){
      const existingPayload=typeof row.payload==='string'?parseJson(row.payload,{}):(row.payload||{});
      console.warn(JSON.stringify({event:'job_reopen_guard_blocked',jobId:row.id,type:row.type,channelId:existingPayload.channelId||null,reopenGeneration:row.reopen_generation??null,status:row.status,timestamp:new Date().toISOString()}));
      return {...rowToJob(row),reopen_blocked:true};
    }
  }
  throw new Error('JOB_ENQUEUE_LOST_ROW');
}
/** Exact durable owner of an idempotency key, including terminal rows. */
export async function getJobByIdempotencyKey(idempotencyKey: string): Promise<DurableJob | null> {
  if (!idempotencyKey) return null;
  const db = await getDb();
  const res = await db.query('SELECT * FROM jobs WHERE idempotency_key=$1 LIMIT 1', [idempotencyKey]);
  return res.rows[0] ? rowToJob(res.rows[0]) : null;
}

function rowToJob(r:any):DurableJob{return {id:r.id,type:r.type,status:r.status,payload:parseJson(r.payload,{}),attempts:r.attempts,max_attempts:r.max_attempts,run_after:iso(r.run_after)||'',locked_by:r.locked_by,locked_at:iso(r.locked_at),last_error:r.last_error,created_at:iso(r.created_at)||'',reopen_generation:r.reopen_generation==null?0:Number(r.reopen_generation)};}
const CLOCK_V2_CLAIM_ORDER = 'priority DESC,first_enqueued_at ASC';

const COMMUNITY_RETRY_FRESH_AGE_CACHE_TTL_MS = 30_000;
const COMMUNITY_RETRY_FRESH_AGE_CACHE_MAX_KEYS = 16;
const communityRetryLaneScheduler = createCommunityRetryLaneScheduler();
const communityRetryOldestFreshCache = new Map<string, { cachedAtMs: number; oldestEnqueuedAtMs: number }>();

export function resetCommunityRetryLaneStateForTests(): void {
  communityRetryLaneScheduler.reset();
  communityRetryOldestFreshCache.clear();
}

/**
 * Lane-scoped single-row claim query for RETRY_COMMUNITY_ACQUISITION.
 * - `fresh`: uses `first_enqueued_at >= now() - 24h` as an index-backed
 *   superset bound on `idx_jobs_pending_type_priority_clock` alongside the
 *   authoritative `channels.admitted_at >= now() - 24h` EXISTS predicate.
 * - `backlog`: exact mathematical complement of `fresh`, using
 *   `idx_jobs_retry_fair_claim` (`updated_at ASC`) so reopened/NULL rows are
 *   never orphaned between lanes.
 */
export function buildCommunityRetryLaneSelectSql(lane: CommunityRetryLane | 'fresh_untouched', nonAiSql: string): string {
  const eligibility = claimJobEligibilityPredicatesSql(nonAiSql);
  const freshPredicate = communityRetryFreshExistsSql('jobs');
  const freshWindowPredicate = `first_enqueued_at >= now() - interval '${COMMUNITY_RETRY_FRESH_WINDOW_HOURS} hours' AND ${freshPredicate}`;
  if (lane === 'fresh_untouched') {
    // Uses idx_jobs_pending_type_priority_clock + idx_job_attempts_job_started
    // (13ms cold / <1ms warm on prod EXPLAIN ANALYZE) so rescheduled slices whose
    // attempts/deferrals were reset cannot jump ahead of never-claimed fresh jobs.
    return `SELECT * FROM jobs WHERE status='PENDING' AND run_after<=now() AND type=$1::text AND ${freshWindowPredicate} AND capacity_deferrals = 0 AND attempts = 0 AND NOT EXISTS (SELECT 1 FROM job_attempts ja WHERE ja.job_id = jobs.id AND ja.generation = COALESCE(jobs.reopen_generation, 0)) AND ${eligibility} AND NOT (id = ANY($4::uuid[])) ORDER BY priority DESC,first_enqueued_at ASC,id ASC LIMIT 1 FOR UPDATE SKIP LOCKED`;
  }
  if (lane === 'fresh') {
    // Fair rotation for fresh jobs that have already been attempted, deferred, or
    // rescheduled (updated_at > first_enqueued_at avoids a 1.2s job_attempts SubPlan
    // scan across 2.3k untouched rows while still catching rescheduled slices).
    return `SELECT * FROM jobs WHERE status='PENDING' AND run_after<=now() AND type=$1::text AND ${freshWindowPredicate} AND (capacity_deferrals > 0 OR attempts > 0 OR updated_at > COALESCE(first_enqueued_at, '-infinity'::timestamptz)) AND ${eligibility} AND NOT (id = ANY($4::uuid[])) ORDER BY priority DESC,updated_at ASC,id ASC LIMIT 1 FOR UPDATE SKIP LOCKED`;
  }
  return `SELECT * FROM jobs WHERE status='PENDING' AND run_after<=now() AND type=$1::text AND NOT (COALESCE(first_enqueued_at, '-infinity'::timestamptz) >= now() - interval '${COMMUNITY_RETRY_FRESH_WINDOW_HOURS} hours' AND ${freshPredicate}) AND ${eligibility} AND NOT (id = ANY($4::uuid[])) ORDER BY priority DESC,updated_at ASC,id ASC LIMIT 1 FOR UPDATE SKIP LOCKED`;
}

async function resolveCachedOldestFreshAgeMs(client: any, nonAiSql: string, params: unknown[]): Promise<number | null> {
  const nowMs = Date.now();
  const hasDeniedIds = Array.isArray(params[3]) && params[3].length > 0;
  const cacheKey = JSON.stringify([params[1] ?? null, params[2] ?? null]);
  if (!hasDeniedIds) {
    const cached = communityRetryOldestFreshCache.get(cacheKey);
    if (cached && (nowMs - cached.cachedAtMs) < COMMUNITY_RETRY_FRESH_AGE_CACHE_TTL_MS) {
      return Math.max(0, nowMs - cached.oldestEnqueuedAtMs);
    }
  }
  const eligibility = claimJobEligibilityPredicatesSql(nonAiSql);
  const freshPredicate = communityRetryFreshExistsSql('jobs');
  const ageSql = `SELECT min(first_enqueued_at) AS oldest_fresh_at FROM jobs WHERE type=$1::text AND status='PENDING' AND run_after<=now() AND first_enqueued_at >= now() - interval '${COMMUNITY_RETRY_FRESH_WINDOW_HOURS} hours' AND ${freshPredicate} AND ${eligibility} AND NOT (id = ANY($4::uuid[]))`;
  const ageRes = await client.query(ageSql, params);
  const raw = ageRes.rows?.[0]?.oldest_fresh_at;
  const parsedMs = raw ? Date.parse(String(raw)) : NaN;
  if (!Number.isFinite(parsedMs)) {
    // Never cache negative results: newly enqueued fresh jobs or looser-filter
    // callers must see fresh work immediately on the next poll.
    if (!hasDeniedIds) communityRetryOldestFreshCache.delete(cacheKey);
    return null;
  }
  if (!hasDeniedIds) {
    if (communityRetryOldestFreshCache.size >= COMMUNITY_RETRY_FRESH_AGE_CACHE_MAX_KEYS) {
      communityRetryOldestFreshCache.clear();
    }
    communityRetryOldestFreshCache.set(cacheKey, { cachedAtMs: nowMs, oldestEnqueuedAtMs: parsedMs });
  }
  return Math.max(0, nowMs - parsedMs);
}

function claimJobEligibilityPredicatesSql(nonAiSql: string): string {
  return `($2::text[] IS NULL OR NOT (type='RETRY_COMMUNITY_ACQUISITION' AND EXISTS (SELECT 1 FROM unnest($2::text[]) pattern WHERE COALESCE(last_error,'') LIKE pattern))) AND ($3::text[] IS NULL OR NOT (type='RETRY_COMMUNITY_ACQUISITION' AND COALESCE(payload->>'reconciliationStatus','NONE')=ANY($3::text[]))) AND NOT (type='RETRY_COMMUNITY_ACQUISITION' AND CASE WHEN btrim(COALESCE(payload->>'retryLifecycleVersion','')) ~ '^[0-9]+$' THEN btrim(payload->>'retryLifecycleVersion')::numeric ELSE 0 END < 2 AND COALESCE(payload->>'retryReason','') <> 'COMMUNITY_REQUIRED_ACQUISITION_FAILURE') AND (NOT $5::boolean OR type <> 'ENRICH_CHANNEL' OR (COALESCE((payload->>'enrichmentStage')::int,1)<=2 AND NOT (COALESCE((payload->'candidate'->>'enrichmentStage')::int,0) >= COALESCE((payload->>'enrichmentStage')::int,1)))) AND (NOT $6::boolean OR type NOT IN ('${CLASSIFICATION_JOB_TYPE}','PROCESS_DISCOVERED_CHANNEL') OR ${nonAiSql})`;
}

/**
 * Build the single unified claim SELECT statement for `claimNextJob`.
 *
 * When claiming a single job type (`singleType = true`), emits `type = $1`
 * instead of `type = ANY($1::text[])` so PostgreSQL 18 can satisfy
 * `ORDER BY priority DESC, first_enqueued_at ASC LIMIT 1` directly from
 * `idx_jobs_pending_type_priority_clock` with zero Sort node.
 */
export function buildClaimJobSelectSql(
  claimOrder: string,
  nonAiSql: string,
  singleType: boolean,
): string {
  const typePredicate = singleType
    ? `type=$1::text`
    : `($1::text[] IS NULL OR type=ANY($1))`;
  const eligibility = claimJobEligibilityPredicatesSql(nonAiSql);
  return `SELECT * FROM jobs WHERE status='PENDING' AND run_after<=now() AND ${typePredicate} AND ${eligibility} AND NOT (id = ANY($4::uuid[])) ORDER BY ${claimOrder} LIMIT 1 FOR UPDATE SKIP LOCKED`;
}

/**
 * Lock-free per-type candidate peek for multi-type clock-v2 claims.
 *
 * Using `CROSS JOIN LATERAL` over `DISTINCT unnest($1::text[])` forces
 * PostgreSQL 18 to seek `idx_jobs_pending_type_priority_clock` once per type
 * (unlike literal `UNION ALL`, where the planner can fall back to scanning
 * `idx_jobs_pending_queue_age` for skewed types). Keeping the peek lock-free
 * avoids locking non-winning types; the caller then locks ONLY the winning
 * row via `buildClaimJobLockByIdSql` and retries on contention.
 */
export function buildMultiTypeClaimPeekSql(nonAiSql: string): string {
  const eligibility = claimJobEligibilityPredicatesSql(nonAiSql);
  return `SELECT j.id, j.type FROM (SELECT DISTINCT job_type FROM unnest($1::text[]) AS raw(job_type)) AS t CROSS JOIN LATERAL (SELECT id, type, priority, first_enqueued_at FROM jobs WHERE status='PENDING' AND run_after<=now() AND type=t.job_type AND ${eligibility} AND NOT (id = ANY($4::uuid[])) ORDER BY priority DESC, first_enqueued_at ASC, id ASC LIMIT 1) j ORDER BY j.priority DESC, j.first_enqueued_at ASC, j.id ASC LIMIT 1`;
}

/**
 * Winner-only lock query paired with `buildMultiTypeClaimPeekSql`. Re-checks
 * every eligibility predicate under `FOR UPDATE SKIP LOCKED` so concurrent
 * mutations between peek and lock cannot admit an ineligible or already-locked row.
 */
export function buildClaimJobLockByIdSql(nonAiSql: string): string {
  const eligibility = claimJobEligibilityPredicatesSql(nonAiSql);
  return `SELECT * FROM jobs WHERE id=$1::uuid AND type=ANY($9::text[]) AND status='PENDING' AND run_after<=now() AND ${eligibility} AND NOT (id = ANY($4::uuid[])) FOR UPDATE SKIP LOCKED`;
}

export async function claimNextJob(workerId:string,types?:string[],excludedErrorPatterns?:string[],excludedReconciliationStatuses?:string[],budgetGuards:ClaimBudgetGuard[]=[],enrichProbeOnly=false,classificationCooldownOptions?:{nonAiOnly:boolean;admissionModeActive:boolean;glmOperational?:boolean}):Promise<DurableJob|null>{const db=await getDb(); const client=await db.connect(); const claimOrder=claimOrderByClause(process.env,{communityRetryFairness:isCommunityRetryOnlyClaim(types)}); const nonAiClassificationOnly=classificationCooldownOptions?.nonAiOnly===true; const admissionModeActive=classificationCooldownOptions?.admissionModeActive===true; const glmOperational=classificationCooldownOptions?.glmOperational===true; const nonAiSql=nonAiClassificationEligibilitySql('$7','$8'); let claimed:DurableJob|null=null; let activeRetryLanePlan: ReturnType<typeof communityRetryLaneScheduler.reserve> | null = null; try{await client.query('BEGIN');
    // Single priority-preserving claim loop: always consider the globally
    // highest-priority pending candidate first. Unguarded candidates claim
    // immediately; guarded candidates evaluate their budget guard atomically
    // in this same transaction (control-row lock serializes check-then-claim
    // across replicas). A denied row is skipped via its id; a budget-exhausted
    // type is filtered out so lower-priority admittable work still claims.
    // Every iteration either claims or excludes at least one row/type, so the
    // loop terminates. Denied jobs stay queued without consuming attempts.
    let effectiveTypes: string[] | null = types || null;
    const deniedIds: string[] = [];
    const lockedGuards = new Set<ClaimBudgetGuard>();
    let claimedRow: any = null;
    for (;;) {
      const singleType = effectiveTypes !== null && effectiveTypes.length === 1;
      const retryOnlyClaim = singleType && isCommunityRetryOnlyClaim(effectiveTypes || undefined);
      const multiTypeClockV2 = effectiveTypes !== null && effectiveTypes.length > 1 && claimOrder === CLOCK_V2_CLAIM_ORDER;
      let row: any;
      if (retryOnlyClaim) {
        const retryParams = [effectiveTypes![0], excludedErrorPatterns||null, excludedReconciliationStatuses||null, deniedIds, enrichProbeOnly, nonAiClassificationOnly, admissionModeActive, glmOperational];
        const oldestFreshAgeMs = await resolveCachedOldestFreshAgeMs(client, nonAiSql, retryParams);
        const lanePlan = communityRetryLaneScheduler.reserve(oldestFreshAgeMs);
        activeRetryLanePlan = lanePlan;
        const orderedLanes: CommunityRetryLane[] = lanePlan.fallback ? [lanePlan.primary, lanePlan.fallback] : [lanePlan.primary];
        const freshOrder = lanePlan.preferFreshRetry
          ? (['fresh', 'fresh_untouched'] as const)
          : (['fresh_untouched', 'fresh'] as const);
        const lanesToTry: Array<CommunityRetryLane | 'fresh_untouched'> = orderedLanes.flatMap(l => (l === 'fresh' ? freshOrder : [l]));
        for (const lane of lanesToTry) {
          const laneSql = buildCommunityRetryLaneSelectSql(lane, nonAiSql);
          const res = await client.query(laneSql, retryParams);
          if (res.rowCount) {
            row = res.rows[0];
            break;
          }
          // Do NOT write a negative cache entry on empty fresh pick: SKIP LOCKED
          // contention or concurrent enqueues do not prove zero fresh work exists.
        }
        if (!row) break;
      } else if (multiTypeClockV2) {
        const peekSql = buildMultiTypeClaimPeekSql(nonAiSql);
        const peekRes = await client.query(peekSql, [effectiveTypes, excludedErrorPatterns||null, excludedReconciliationStatuses||null, deniedIds, enrichProbeOnly, nonAiClassificationOnly, admissionModeActive, glmOperational]);
        if (!peekRes.rowCount) break;
        const peekId = String(peekRes.rows[0].id);
        const lockSql = buildClaimJobLockByIdSql(nonAiSql);
        const lockRes = await client.query(lockSql, [peekId, excludedErrorPatterns||null, excludedReconciliationStatuses||null, deniedIds, enrichProbeOnly, nonAiClassificationOnly, admissionModeActive, glmOperational, effectiveTypes]);
        if (!lockRes.rowCount) { deniedIds.push(peekId); continue; }
        row = lockRes.rows[0];
      } else {
        const claimSql = buildClaimJobSelectSql(claimOrder, nonAiSql, singleType);
        const typeParam = singleType ? effectiveTypes![0] : (effectiveTypes || null);
        const res = await client.query(claimSql, [typeParam, excludedErrorPatterns||null, excludedReconciliationStatuses||null, deniedIds, enrichProbeOnly, nonAiClassificationOnly, admissionModeActive, glmOperational]);
        if (!res.rowCount) break;
        row = res.rows[0];
      }
      const guard = budgetGuards.find(g => g.types.includes(String(row.type)) && (!effectiveTypes || effectiveTypes.some(t => g.types.includes(t))));
      if (!guard) { claimedRow = row; break; }
      if (!lockedGuards.has(guard)) { await client.query(guard.lockSql); lockedGuards.add(guard); }
      const candidate = { id: String(row.id), payload: parseJson(row.payload,{}) };
      const verdict = await evaluateClaimGuard(client, guard, candidate);
      if (verdict.admitted) { claimedRow = row; break; }
      if (activeRetryLanePlan) {
        communityRetryLaneScheduler.release(activeRetryLanePlan);
        activeRetryLanePlan = null;
      }
      deniedIds.push(candidate.id);
      if (verdict.exhausted && effectiveTypes) effectiveTypes = effectiveTypes.filter(t => !guard.types.includes(t));
      if (effectiveTypes !== null && !effectiveTypes.length) break;
    }
    if (!claimedRow && activeRetryLanePlan) { communityRetryLaneScheduler.release(activeRetryLanePlan); activeRetryLanePlan = null; }
    if (!claimedRow) { await client.query('COMMIT'); return null; }
    const job=claimedRow;const upd=await client.query(`UPDATE jobs SET status='PROCESSING',locked_by=$1,locked_at=now(),attempts=attempts+1,updated_at=now() WHERE id=$2 RETURNING *`,[workerId,job.id]);await client.query(`INSERT INTO job_attempts(job_id,attempt_number,generation,status) VALUES($1,$2,$3,'PROCESSING')`,[job.id,upd.rows[0].attempts,Number(upd.rows[0].reopen_generation||0)]); await client.query('COMMIT');activeRetryLanePlan=null;claimed=rowToJob(upd.rows[0]);
    }catch(e){if(activeRetryLanePlan){communityRetryLaneScheduler.release(activeRetryLanePlan);activeRetryLanePlan=null;}await client.query('ROLLBACK'); throw e;}finally{client.release();}
  // Trace persistence is deliberately outside the claim transaction. The old
  // implementation inserted diagnostic rows before COMMIT, so any trace-only
  // failure rolled back the PROCESSING transition and the worker could never
  // reach its dispatcher (or the first provider request).
  const traceId=String(claimed?.payload?.traceId||'');
  if(traceId){try{await db.query(`INSERT INTO discovery_execution_trace(trace_id,stage,outcome,detail) VALUES($1,'WORKER_POLLING','REACHED',$2),($1,'QUEUE_CLAIM','REACHED',$3)`,[traceId,JSON.stringify({workerId,claimableTypes:types||null}),JSON.stringify({workerId,jobId:claimed!.id,type:claimed!.type})]);}catch(error){console.warn('[Execution Trace] Claim trace unavailable; discovery claim remains committed.',error instanceof Error?error.message:error);}}
  return claimed;}
export async function completeJob(jobId:string):Promise<void>{const db=await getDb(); await db.query(`UPDATE jobs SET status='COMPLETED',completed_at=now(),locked_by=NULL,locked_at=NULL,terminal_failure_class=NULL,capacity_deferrals=0,capacity_wait_started_at=NULL,parked_reason=NULL,parked_at=NULL,last_progress_at=now(),updated_at=now() WHERE id=$1`,[jobId]); await db.query(`UPDATE job_attempts SET status='COMPLETED',finished_at=now() WHERE job_id=$1 AND finished_at IS NULL`,[jobId]);}
/**
 * Return a batch-owner job to PENDING after a completed bounded slice. The
 * slice owner (per-URL ledger or scoring cursor) owns the real progress, so the
 * job-level claim is refunded; otherwise long work would exhaust its bounded
 * attempts before the remaining slices could run. An optional payload update
 * persists the continuation cursor atomically with the reschedule.
 */
export async function rescheduleJob(
  jobId:string,
  runAfter:string,
  note:string,
  claim?:{workerId?:string|null;attemptNumber?:number;generation?:number},
  payload?:any,
  payloadMerge?:Record<string,unknown>,
):Promise<boolean>{
  const db=await getDb();
  const client=await db.connect();
  try{
    await client.query('BEGIN');
    const message=note.slice(0,2000);
    const updated=await client.query(
      `UPDATE jobs
          SET status='PENDING',
              attempts=GREATEST(0,attempts-1),
              last_error=$2,
              locked_by=NULL,
              locked_at=NULL,
              run_after=$3,
              capacity_deferrals=0,
              capacity_wait_started_at=NULL,
              parked_reason=NULL,
              parked_at=NULL,
              last_progress_at=now(),
              updated_at=now(),
              payload=CASE
                WHEN $8::jsonb IS NOT NULL THEN COALESCE($7::jsonb,payload) || $8::jsonb
                ELSE COALESCE($7::jsonb,payload)
              END
        WHERE id=$1
          AND status='PROCESSING'
          AND ($4::text IS NULL OR locked_by=$4)
          AND ($5::int IS NULL OR attempts=$5)
          AND ($6::int IS NULL OR reopen_generation=$6)
      RETURNING id`,
      [jobId,message,runAfter,claim?.workerId??null,claim?.attemptNumber??null,claim?.generation??null,payload===undefined?null:JSON.stringify(payload),payloadMerge===undefined?null:JSON.stringify(payloadMerge)],
    );
    if(!updated.rowCount){await client.query('ROLLBACK');return false;}
    await client.query(
      `UPDATE job_attempts
          SET status='COMPLETED',finished_at=now(),error=$2
        WHERE job_id=$1
          AND ($3::int IS NULL OR attempt_number=$3)
          AND ($4::int IS NULL OR generation=$4)
          AND finished_at IS NULL`,
      [jobId,message,claim?.attemptNumber??null,claim?.generation??null],
    );
    await client.query('COMMIT');
    return true;
  }catch(error){
    await client.query('ROLLBACK').catch(()=>undefined);
    throw error;
  }finally{
    client.release();
  }
}

/**
 * Durable affirmative proof that community inspection genuinely began for one
 * exact claimed attempt of a retry job. Appends to the attempt's `logs` array
 * (same established `logs ||` pattern as relationship-canary attempt logs; no
 * schema change), bound to the open PROCESSING row of that attempt number.
 *
 * A FAILED attempt row is therefore NOT evidence of execution by itself: the
 * worker can fail before dispatch (`recordExecutionStage`), while loading the
 * channel, on terminal/pause early returns, or on a stale/pre-dispatch crash.
 *
 * Attempt-scoping (relationship-canary pattern): a recovered worker waking up
 * late must never mark a newer replacement attempt, and a zero-row update
 * means the claim was already recovered or completed — the caller aborts
 * before inspection instead of running unmarked. Deliberately throws instead
 * of warning: running an unmarked inspection would silently undercount
 * execution, while failing fast retries the job with the marker intact.
 */
export const COMMUNITY_INSPECTION_STARTED_MARKER = 'communityInspectionStarted';
export async function markCommunityInspectionStarted(jobId:string,attemptNumber:number,generation?:number):Promise<void>{
  const db=await getDb();
  // attempt_number restarts at 1 after a reopen, so a late marker from an older
  // generation must also match the claimed generation when the caller knows it.
  const res=await db.query(`UPDATE job_attempts SET logs = logs || $3::jsonb WHERE job_id=$1 AND attempt_number=$2 AND ($4::int IS NULL OR generation=$4) AND status='PROCESSING' AND finished_at IS NULL`,[jobId,attemptNumber,JSON.stringify(COMMUNITY_INSPECTION_STARTED_MARKER),generation??null]);
  if(!res.rowCount) throw new Error(`Community inspection marker found no open attempt (job ${jobId} attempt ${attemptNumber}); claim was recovered or completed before inspection.`);
}
export type JobFailureDisposition='RETRYING_WITHOUT_ATTEMPT'|'RETRYING'|'FAILED';
const TRANSIENT_PROVIDER_CODES=new Set(['QUOTA_ALLOCATION_EXHAUSTED','YOUTUBE_PROVIDERS_COOLING_DOWN','YOUTUBE_PROVIDER_POOL_EXHAUSTED','ETIMEDOUT','ECONNRESET','ECONNREFUSED','EAI_AGAIN','ENETUNREACH','EHOSTUNREACH','UND_ERR_CONNECT_TIMEOUT','UND_ERR_HEADERS_TIMEOUT','UND_ERR_BODY_TIMEOUT','PROVIDER_COOLDOWN','PROVIDER_CONCURRENCY_CAP_EXCEEDED','BRAVE_API_RATE_LIMIT_429','BRAVE_API_TIMEOUT','BRAVE_API_NETWORK_FAILURE','BRAVE_API_HTTP_500','BRAVE_API_HTTP_502','BRAVE_API_HTTP_503','BRAVE_API_HTTP_504']);
const TRANSIENT_HTTP_STATUS=new Set([408,425,429,500,502,503,504]);
const MAX_TRANSIENT_RETRY_AGE_MS=(()=>{const raw=process.env.MAX_TRANSIENT_RETRY_AGE_MS;if(raw===undefined||raw===null||raw==='')return 6*60*60_000;const parsed=Number(raw);return Number.isFinite(parsed)&&parsed>=60_000?parsed:6*60*60_000;})();
export function geminiSemanticCooldownMs():number{const raw=process.env.GEMINI_SEMANTIC_RATE_LIMIT_COOLDOWN_MS;if(raw===undefined||raw===null||raw==='')return 90_000;const parsed=Number(raw);return Number.isFinite(parsed)&&parsed>=0?parsed:90_000;}
export function geminiFreeSemanticCooldownMs():number{const raw=process.env.GEMINI_FREE_RATE_LIMIT_COOLDOWN_MS;if(raw===undefined||raw===null||raw==='')return 90_000;const parsed=Number(raw);return Number.isFinite(parsed)&&parsed>=0?parsed:90_000;}
/**
 * request_metadata key marking Gemini Free local cooldown-deferral echoes.
 * A deferral is emitted when classification short-circuits on an active
 * cooldown WITHOUT any upstream Gemini request, so it must never count as
 * an upstream attempt in metrics nor re-arm the persisted cooldown window.
 * Writer (GeminiFreeSemanticProvider), cooldown resolver, and operational
 * metrics below all reference this constant — never a duplicated literal —
 * so the tag cannot drift apart across sites.
 */
export const GEMINI_FREE_COOLDOWN_DEFERRAL_METADATA_KEY='geminiFreeCooldownDeferral';
/**
 * True when a provider-call event row represents an actual upstream attempt.
 * Local cooldown-deferral echoes (tagged, no upstream request) return false;
 * every untagged row — including genuine upstream 429s from any provider —
 * returns true. Accepts both client-side (requestMetadata) and row
 * (request_metadata) shapes. Mirrors the SQL exclusion used by the
 * cooldown resolver and operational metrics.
 */
export function isUpstreamProviderCallEvent(event:{requestMetadata?:unknown;request_metadata?:unknown}):boolean{
  const meta=((event as {requestMetadata?:unknown}).requestMetadata ?? (event as {request_metadata?:unknown}).request_metadata ?? {}) as Record<string,unknown>;
  return meta[GEMINI_FREE_COOLDOWN_DEFERRAL_METADATA_KEY]!=='true';
}
export async function resolveGeminiFreeSemanticCooldownExpiryMs(nowMs:number=Date.now()):Promise<number|undefined>{
  const load=async():Promise<number|undefined>=>{
    const cooldownMs=geminiFreeSemanticCooldownMs();
    const db=await getDb();
    const res=await db.query(`SELECT occurred_at, MAX((request_metadata->>'cooldownUntilMs')::bigint) FILTER (WHERE request_metadata->>'cooldownUntilMs' ~ '^[0-9]+$') OVER () AS cooldown_until_ms FROM provider_call_events WHERE provider='gemini-free' AND status='RATE_LIMITED' AND COALESCE(request_metadata->>'${GEMINI_FREE_COOLDOWN_DEFERRAL_METADATA_KEY}','') <> 'true' AND occurred_at >= now() - interval '2 days' ORDER BY occurred_at DESC LIMIT 1`);
    const row=res.rows[0];
    if(!row?.occurred_at)return undefined;
    return providerCooldownExpiryMs(row.occurred_at,row.cooldown_until_ms,cooldownMs,nowMs);
  };
  try{return await providerCooldownReadCache.get('gemini-free:pool',nowMs,load);}catch{return undefined;}
}
/**
 * Pool-wide Gemini semantic cooldown. Delegates to the provider-boundary
 * resolver so failover and the queue gate can never drift apart.
 */
export async function resolveGeminiSemanticCooldownExpiryMs(nowMs:number=Date.now()):Promise<number|undefined>{
  return getGeminiSemanticCooldownExpiry(nowMs);
}
/**
 * Per-account Gemini cooldown expiry. Each account's window derives only from
 * RATE_LIMITED rows tagged with its own org label; untagged rows cool no
 * account. A 429 on one account never affects another's window. Delegates to
 * the provider-boundary resolver (single cooldown rule).
 */
export async function resolveGeminiOrgSemanticCooldownExpiryMs(orgId:string,nowMs:number=Date.now()):Promise<number|undefined>{
  return getGeminiOrgSemanticCooldownExpiry(orgId,nowMs);
}
/**
 * Earliest moment the failed account's rolling token bucket frees a slot.
 * Counts only rows that actually reached Google (deferral echoes excluded),
 * matching acquireGeminiCapacity's bucket query. Used by retry scheduling so
 * GEMINI_ORG_TOKEN_BUCKET_EMPTY wakes on its own window instead of a generic
 * backoff that generates more deferrals.
 */
export async function resolveGeminiOrgBucketExpiryMs(orgId:string,nowMs:number=Date.now()):Promise<number|undefined>{
  const windowRaw=process.env.GEMINI_ORG_RATE_WINDOW_MS;
  const parsedWindow=windowRaw===undefined||String(windowRaw).trim()===''?60000:Number(windowRaw);
  const windowMs=Number.isFinite(parsedWindow)&&parsedWindow>0?parsedWindow:60000;
  try{
    const db=await getDb();
    const res=await db.query(`SELECT occurred_at FROM provider_call_events WHERE provider='gemini' AND request_metadata->>'geminiOrg'=$1 AND COALESCE(request_metadata->>'geminiCapacityDeferral','') <> 'true' AND occurred_at > now() - ($2::int * interval '1 millisecond') ORDER BY occurred_at ASC LIMIT 1`,[orgId,Math.floor(windowMs)]);
    if(!res.rows[0]?.occurred_at)return undefined;
    const oldestMs=new Date(res.rows[0].occurred_at).getTime();
    if(!Number.isFinite(oldestMs))return undefined;
    const expiry=oldestMs+windowMs;
    return expiry>nowMs?expiry:undefined;
  }catch{return undefined;}
}
/**
 * True when the account's rolling token bucket is at its configured call cap.
 * A recent call alone is not pressure; the count must reach the same cap used
 * by acquireGeminiCapacity.
 */
export async function isGeminiOrgBucketFull(orgId:string,nowMs:number=Date.now()):Promise<boolean>{
  const windowRaw=process.env.GEMINI_ORG_RATE_WINDOW_MS;
  const parsedWindow=windowRaw===undefined||String(windowRaw).trim()===''?60000:Number(windowRaw);
  const windowMs=Number.isFinite(parsedWindow)&&parsedWindow>0?parsedWindow:60000;
  const maxRaw=String(process.env.GEMINI_ORG_MAX_CALLS_PER_MINUTE ?? '').trim();
  const parsedMax=maxRaw===''?10:Number(maxRaw);
  // Match geminiCapacityConfig(): blank/negative/garbage falls back to 10;
  // an explicit 0 disables the bucket.
  const maxCalls=Number.isFinite(parsedMax)&&parsedMax>=0?parsedMax:10;
  if(maxCalls<=0)return false;
  try{
    const db=await getDb();
    const res=await db.query(`SELECT count(*)::int AS n FROM provider_call_events WHERE provider='gemini' AND request_metadata->>'geminiOrg'=$1 AND COALESCE(request_metadata->>'geminiCapacityDeferral','') <> 'true' AND occurred_at > now() - ($2::int * interval '1 millisecond')`,[orgId,Math.floor(windowMs)]);
    return Number(res.rows[0]?.n||0)>=maxCalls;
  }catch{return false;}
}
export function failedProviderOrg(error:any,reasonCodes:string[],providers?:string[]):string|undefined{
  const entries=Array.isArray(error?.providerFailures)?error.providerFailures:[];
  for(const entry of entries){
    const codes=Array.isArray(entry?.reasonCodes)?entry.reasonCodes.map(String):[];
    if(reasonCodes.some(code=>codes.includes(code))&&(!providers||providers.includes(String(entry?.provider||'')))&&typeof entry?.orgId==='string'&&entry.orgId)return entry.orgId;
  }
  const geminiSide=(error as any)?.geminiOrg;
  if(typeof geminiSide==='string'&&geminiSide)return geminiSide;
  return undefined;
}
export function isRetryableInfrastructureFailure(error:any):boolean{
  const code=String(error?.code||error?.cause?.code||'').toUpperCase();
  const status=Number(error?.status||error?.statusCode||error?.response?.status);
  const name=String(error?.name||'');
  const errorClass=String(error?.errorClass||'').toUpperCase();
  if(TRANSIENT_PROVIDER_CODES.has(code)||TRANSIENT_HTTP_STATUS.has(status))return true;
  if(name==='TimeoutError')return true;
  if(error?.retryable===true)return true;
  if(error?.retryable===true&&['TIMEOUT','CANCELLED','RATE_LIMIT','TRANSIENT','CREDENTIALS_EXHAUSTED'].includes(errorClass))return true;
  return false;
}
export function decideJobFailure(error:any,attempts:number,maxAttempts:number,now=Date.now(),firstFailureAt=now,geminiSemanticCooldownExpiryMs?:number,groqSemanticCooldownExpiryMs?:number,geminiFreeSemanticCooldownExpiryMs?:number):{disposition:JobFailureDisposition;runAfter?:number;operationallyBlocked?:boolean}{
  // The quota fence is a policy terminal, not a provider failure. It must
  // never retry, cool a provider, or consume the job retry budget.
  if(isOfficialYouTubeQuotaFenceError(error))return {disposition:'FAILED'};
  // Probe allocation policy terminals defer without consuming an attempt and
  // without turning the channel into a human-review case. Match only the
  // probe-specific markers: QUOTA_ALLOCATION_EXHAUSTED also identifies the
  // pre-existing normal allocation error, which must keep its six-hour
  // transient age limit. PROBE_QUOTA_UNAVAILABLE is retryable infrastructure
  // and also keeps that age limit.
  if(error?.probeQuotaExceeded===true||error?.probeQuotaDisabled===true){
    const retryAt=Number(error?.retryAt);
    return {disposition:'RETRYING_WITHOUT_ATTEMPT',runAfter:Number.isFinite(retryAt)&&retryAt>now?retryAt:now+60_000};
  }
  // A permanent invalid input (deleted channel/playlist, malformed request)
  // is rejected identically by every key and every retry. Terminal without
  // consuming a retry budget or creating operational-review work.
  if(isYouTubePermanentInputError(error))return {disposition:'FAILED'};
  const failureCode=String(error?.code||'');
  if(failureCode==='YOUTUBE_KEY_CAP_EXCEEDED'){
    // Capacity exhaustion is a policy wait, not a job failure. Wait for the
    // Pacific reset without consuming an attempt or creating review work.
    return {disposition:'RETRYING_WITHOUT_ATTEMPT',runAfter:getNextYouTubeQuotaResetAt(new Date(now))};
  }
  if(failureCode==='YOUTUBE_KEY_POOL_CAPACITY_EXHAUSTED'){
    // No key can serve this request now. Honor a live producer hint; a stale
    // hint means capacity was expected earlier but not confirmed, so re-check
    // after a bounded delay instead of parking until the Pacific reset.
    const retryAt=Number((error as any)?.retryAt);
    return {
      disposition:'RETRYING_WITHOUT_ATTEMPT',
      runAfter:Number.isFinite(retryAt)
        ? (retryAt>now?retryAt:now+60_000)
        : getNextYouTubeQuotaResetAt(new Date(now))
    };
  }
  if(failureCode==='INVESTIGATION_DEADLINE_EXCEEDED')return {disposition:'FAILED'};
  // Provider-capacity circuit: the row's reset time is authoritative and may
  // be many hours away. Park without consuming an attempt or applying the
  // generic six-hour transient-age terminal rule.
  if((error as any)?.providerCapacityExhausted===true){
    const capacityResumeAt=Number((error as any)?.retryAt);
    return {disposition:'RETRYING_WITHOUT_ATTEMPT',runAfter:Number.isFinite(capacityResumeAt)&&capacityResumeAt>now?capacityResumeAt:now+60_000};
  }
  if(isRetryableInfrastructureFailure(error)){
    if(now-firstFailureAt>=MAX_TRANSIENT_RETRY_AGE_MS)return {disposition:'FAILED',operationallyBlocked:true};
    const retryAt=Number(error?.retryAt);
    const retryAfterMs=Number(error?.retryAfterMs);
    const exponentialMs=Math.min(15*60_000,30_000*Math.pow(2,Math.max(0,attempts-1)));
    let scheduled=Number.isFinite(retryAt)?Math.max(now,retryAt):Number.isFinite(retryAfterMs)&&retryAfterMs>0?now+retryAfterMs:now+exponentialMs;
    const providerCode=String(error?.code||'').toUpperCase();
    const boundedCooldown=providerCode==='YOUTUBE_PROVIDERS_COOLING_DOWN'||providerCode==='YOUTUBE_PROVIDER_POOL_EXHAUSTED';
    // Provider cooling/pool exhaustion terminals are machine-owned operational
    // failures, never semantic verdicts: mark them operationallyBlocked so the
    // persisted message carries the OPERATIONALLY_BLOCKED_RETRY_REQUIRED:
    // marker that the operational enrichment recovery gate matches. Without
    // this marker the recovery SQL EXISTS predicate never fires for these rows.
    if(boundedCooldown&&attempts>=maxAttempts)return {disposition:'FAILED',operationallyBlocked:true};
    const providerReasons=Array.isArray(error?.providerReasons)?error.providerReasons.map(String):[];
    const isGeminiSemanticDefer=providerReasons.includes('SEMANTIC_DEFERRED_RATE_PRESSURE')||providerReasons.includes('GEMINI_CAPACITY_DEFERRED')||providerReasons.includes('GEMINI_ORG_TOKEN_BUCKET_EMPTY');
    if(isGeminiSemanticDefer&&typeof geminiSemanticCooldownExpiryMs==='number'&&Number.isFinite(geminiSemanticCooldownExpiryMs)&&geminiSemanticCooldownExpiryMs>now){
      scheduled=Math.max(scheduled,geminiSemanticCooldownExpiryMs);
    }
    const isGeminiFreeRateLimited=providerReasons.includes('GEMINI_FREE_RATE_LIMITED');
    if(isGeminiFreeRateLimited&&typeof geminiFreeSemanticCooldownExpiryMs==='number'&&Number.isFinite(geminiFreeSemanticCooldownExpiryMs)&&geminiFreeSemanticCooldownExpiryMs>now){
      scheduled=Math.max(scheduled,geminiFreeSemanticCooldownExpiryMs);
    }
    return {disposition:'RETRYING_WITHOUT_ATTEMPT',runAfter:scheduled};
  }
  return {disposition:attempts>=maxAttempts?'FAILED':'RETRYING'};
}
export async function failJob(jobId:string,error:any):Promise<JobFailureDisposition|null>{const db=await getDb(); const res=await db.query('SELECT attempts,max_attempts,created_at FROM jobs WHERE id=$1',[jobId]); if(!res.rowCount)return null; const {attempts,max_attempts,created_at}=res.rows[0]; const msg=String(error?.message||error).slice(0,2000); let geminiSemanticCooldownExpiryMs: number|undefined=undefined; let geminiFreeSemanticCooldownExpiryMs: number|undefined=undefined; const providerReasons=Array.isArray(error?.providerReasons)?error.providerReasons.map(String):[]; if(providerReasons.includes('SEMANTIC_DEFERRED_RATE_PRESSURE')||providerReasons.includes('GEMINI_CAPACITY_DEFERRED')||(providerReasons.includes('PROVIDER_RATE_LIMIT')&&failedProviderOrg(error,['PROVIDER_RATE_LIMIT'],['gemini_semantic'])!==undefined)){const failedGeminiOrg=failedProviderOrg(error,['SEMANTIC_DEFERRED_RATE_PRESSURE','GEMINI_CAPACITY_DEFERRED','PROVIDER_RATE_LIMIT'],['gemini_semantic']);geminiSemanticCooldownExpiryMs=failedGeminiOrg?await resolveGeminiOrgSemanticCooldownExpiryMs(failedGeminiOrg,Date.now()):await resolveGeminiSemanticCooldownExpiryMs(Date.now());} if(providerReasons.includes('GEMINI_ORG_TOKEN_BUCKET_EMPTY')){const failedGeminiOrg=failedProviderOrg(error,['GEMINI_ORG_TOKEN_BUCKET_EMPTY'],['gemini_semantic']);const bucketExpiry=failedGeminiOrg?await resolveGeminiOrgBucketExpiryMs(failedGeminiOrg,Date.now()):undefined;if(bucketExpiry!==undefined)geminiSemanticCooldownExpiryMs=bucketExpiry;} if(providerReasons.includes('GEMINI_FREE_RATE_LIMITED')){geminiFreeSemanticCooldownExpiryMs=await resolveGeminiFreeSemanticCooldownExpiryMs(Date.now());}const decision=decideJobFailure(error,attempts,max_attempts,Date.now(),new Date(created_at).getTime(),geminiSemanticCooldownExpiryMs,undefined,geminiFreeSemanticCooldownExpiryMs);const persistedMessage=decision.operationallyBlocked?`OPERATIONALLY_BLOCKED_RETRY_REQUIRED: ${msg}`:msg;const capacityLease=isCapacityLeaseFailure(error);
    if(decision.disposition==='RETRYING_WITHOUT_ATTEMPT'){
      const fallbackRunAfter=Date.now()+Math.min(15*60_000,30_000*Math.pow(2,Math.max(0,attempts-1)));
      const retryRunAfter=new Date(Number.isFinite(decision.runAfter)?decision.runAfter!:fallbackRunAfter).toISOString();
      if(capacityLease){
        await db.query(`UPDATE jobs
             SET status='PENDING',
                 attempts=GREATEST(0,attempts-1),
                 last_error=$2,
                 locked_by=NULL,
                 locked_at=NULL,
                 run_after=CASE
                   WHEN capacity_deferrals+1>=10
                     OR (capacity_wait_started_at IS NOT NULL AND capacity_wait_started_at < now()-interval '24 hours')
                   THEN now()+interval '6 hours'
                   ELSE $3
                 END,
                 capacity_deferrals=capacity_deferrals+1,
                 capacity_wait_started_at=COALESCE(capacity_wait_started_at,now()),
                 parked_reason=CASE
                   WHEN capacity_deferrals+1>=10
                     OR (capacity_wait_started_at IS NOT NULL AND capacity_wait_started_at < now()-interval '24 hours')
                   THEN 'CAPACITY_WAIT'
                   ELSE parked_reason
                 END,
                 parked_at=CASE
                   WHEN capacity_deferrals+1>=10
                     OR (capacity_wait_started_at IS NOT NULL AND capacity_wait_started_at < now()-interval '24 hours')
                   THEN now()
                   ELSE parked_at
                 END,
                 updated_at=now()
           WHERE id=$1`,[jobId,persistedMessage,retryRunAfter]);
      }else{
        await db.query(`UPDATE jobs SET status='PENDING',attempts=GREATEST(0,attempts-1),last_error=$2,locked_by=NULL,locked_at=NULL,run_after=$3,updated_at=now() WHERE id=$1`,[jobId,persistedMessage,retryRunAfter]);
      }
    }else if(decision.disposition==='FAILED'){
      await db.query(`UPDATE jobs SET status='FAILED',last_error=$2,locked_by=NULL,locked_at=NULL,updated_at=now() WHERE id=$1`,[jobId,persistedMessage]);
    }else{
      const seconds=Math.min(900,30*Math.pow(2,Math.max(0,attempts-1)));
      await db.query(`UPDATE jobs SET status='PENDING',last_error=$2,locked_by=NULL,locked_at=NULL,run_after=now()+($3||' seconds')::interval,capacity_deferrals=0,capacity_wait_started_at=NULL,parked_reason=NULL,parked_at=NULL,last_progress_at=now(),updated_at=now() WHERE id=$1`,[jobId,persistedMessage,String(seconds)]);
    }
    await db.query(`UPDATE job_attempts SET status='FAILED',finished_at=now(),error=$2 WHERE job_id=$1 AND finished_at IS NULL`,[jobId,persistedMessage]);return decision.disposition;}
export async function recoverStaleJobs(staleAfterMinutes=15):Promise<number>{const db=await getDb(); const client=await db.connect(); try{await client.query('BEGIN'); const stuck=await client.query(`SELECT id,type,locked_by,locked_at,attempts FROM jobs WHERE status='PROCESSING' AND locked_at < now()-($1||' minutes')::interval FOR UPDATE`,[String(staleAfterMinutes)]); const res=await client.query(`UPDATE jobs SET status='PENDING',locked_by=NULL,locked_at=NULL,updated_at=now(),last_error=COALESCE(last_error,'Recovered stale processing lock') WHERE id=ANY($1::uuid[])`,[stuck.rows.map(row=>row.id)]); if(res.rowCount) await client.query(`UPDATE job_attempts SET status='FAILED',finished_at=now(),error=COALESCE(error,'Worker heartbeat expired; job recovered for retry') WHERE finished_at IS NULL AND job_id=ANY($1::uuid[])`,[stuck.rows.map(row=>row.id)]); await client.query('COMMIT'); const summary=summarizeRecoveredStaleJobs(stuck.rows,Date.now()); if(summary.recovered>0)console.warn(JSON.stringify({event:'stale_jobs_recovered',...summary,staleAfterMinutes,timestamp:new Date().toISOString()})); return res.rowCount||0;}catch(error){await client.query('ROLLBACK');throw error;}finally{client.release();}}

/**
 * Reconciles channel-level LOCKED projections whose durable owner is gone.
 * The jobs table is authoritative: a live PROCESSING job for the same channel
 * always protects the lock, even when the row is older than the grace period.
 * The age bound covers legacy/search-worker scans that do not carry a
 * per-channel job id, so a normal in-flight scan is never cleared. Each sweep
 * is capped and skips rows already claimed by another sweep; the next tick
 * continues the backlog.
 */
export async function recoverStaleChannelLocks(staleAfterMinutes=STALE_CHANNEL_LOCK_AFTER_MINUTES,batchSize=STALE_CHANNEL_LOCK_RECOVERY_BATCH_SIZE):Promise<number>{
  const db=await getDb();
  const res=await db.query(
    `WITH eligible AS (
        SELECT c.channel_id
          FROM channels c
         WHERE c.scan_status='LOCKED'
           AND c.updated_at < now()-($1||' minutes')::interval
           AND NOT EXISTS (
             SELECT 1 FROM jobs live
             WHERE live.status='PROCESSING'
               AND live.payload->>'channelId'=c.channel_id
           )
         ORDER BY c.updated_at, c.channel_id
         LIMIT ($2)::bigint
         FOR UPDATE SKIP LOCKED
      )
      UPDATE channels c
        SET scan_status = CASE
            WHEN c.trading_status = 'NEEDS_REVIEW' THEN 'NEEDS_REVIEW'
            WHEN c.trading_status = 'UNCERTAIN'
              AND EXISTS (
                SELECT 1 FROM jobs pending
                WHERE pending.type='ENRICH_CHANNEL'
                  AND pending.status='PENDING'
                  AND pending.payload->>'channelId'=c.channel_id
              ) THEN 'ENRICHMENT_PENDING'
            ELSE 'PENDING'
          END,
          updated_at = now()
        FROM eligible e
       WHERE c.channel_id = e.channel_id
      RETURNING c.channel_id`,
    [String(staleAfterMinutes),String(batchSize)]
  );
  const recovered=res.rowCount||0;
  if(recovered>0)console.warn(JSON.stringify({event:'stale_channel_locks_recovered',recovered,staleAfterMinutes,batchSize,timestamp:new Date().toISOString()}));
  return recovered;
}

/**
 * Pure aggregation for stale-job recovery observability (no I/O): per-type
 * counts plus the oldest stuck-lock age so slowdown triage can separate
 * worker stalls from queue depth. Recovery behavior itself is unchanged.
 */
export function summarizeRecoveredStaleJobs(rows:Array<{type?:unknown;locked_at?:unknown}>,nowMs=Date.now()):{recovered:number;byType:Record<string,number>;oldestStuckMs:number}{const byType:Record<string,number>={};let oldestStuckMs=0;for(const row of rows){const type=typeof row.type==='string'&&row.type?row.type:'UNKNOWN';byType[type]=(byType[type]||0)+1;const lockedAt=typeof row.locked_at==='string'?Date.parse(row.locked_at):row.locked_at instanceof Date?row.locked_at.getTime():NaN;if(Number.isFinite(lockedAt))oldestStuckMs=Math.max(oldestStuckMs,nowMs-lockedAt);}return {recovered:rows.length,byType,oldestStuckMs};}
export async function heartbeatJob(jobId:string,workerId:string):Promise<void>{
  // Dedicated pool: a busy general pool must never delay the lease update and
  // turn an actively progressing job into a stale one.
  const db=getHeartbeatDb();
  await db.query(`UPDATE jobs SET locked_at=now(),updated_at=now() WHERE id=$1 AND status='PROCESSING' AND locked_by=$2`,[jobId,workerId]);
}

export async function getSchedulerState(name='autonomous_discovery'):Promise<any>{const db=await getDb(); const res=await db.query('SELECT * FROM scheduler_state WHERE name=$1',[name]); return res.rows[0]||null;}
export async function updateSchedulerState(name:string,patch:Record<string,any>):Promise<void>{const db=await getDb(); const current=await getSchedulerState(name); if(!current) await db.query('INSERT INTO scheduler_state(name) VALUES($1) ON CONFLICT DO NOTHING',[name]); const sets=Object.keys(patch).map((k,i)=>`${k}=$${i+2}`).join(','); if(sets) await db.query(`UPDATE scheduler_state SET ${sets},updated_at=now() WHERE name=$1`,[name,...Object.values(patch).map(v=>typeof v==='object'&&v!==null?JSON.stringify(v):v)]);}
export async function acquireSchedulerLock(name:string,workerId:string,staleAfterMinutes=15):Promise<boolean>{const db=await getDb(); const res=await db.query(`UPDATE scheduler_state SET is_running=true,locked_by=$2,locked_at=now(),updated_at=now() WHERE name=$1 AND is_enabled=true AND (locked_at IS NULL OR locked_at < now()-($3||' minutes')::interval OR is_running=false)`,[name,workerId,String(staleAfterMinutes)]); return !!res.rowCount;}
export async function releaseSchedulerLock(name:string,report?:any,nextRunAt?:string):Promise<void>{const db=await getDb(); await db.query(`UPDATE scheduler_state SET is_running=false,locked_by=NULL,locked_at=NULL,last_run_at=now(),next_run_at=$2,last_report=$3,updated_at=now() WHERE name=$1`,[name,nextRunAt||null,report?JSON.stringify(report):null]);}

export interface AutonomousQueryCandidate {
  query: QueryRecord;
  strategy: string;
  reason: string;
  allocationProvenance?: Record<string, unknown>;
  allocationOrigin?: 'FRONTIER_CANARY' | 'LEGACY';
  frontierDecisionId?: string;
  targetNeighborhoodDimensions?: DiscoveryNeighborhoodDimensions;
  /** Explicit novelty-arm lane/order. Frontier allocations keep target dimensions authoritative. */
  retrievalLane?: 'VIDEO' | 'CHANNEL';
  searchOrdering?: 'RELEVANCE' | 'DATE';
  /** Lifecycle reprobe window (DATE lane, official provider only). */
  searchWindow?: { publishedAfter: string; publishedBefore: string };
  provider?: ProviderAllocation;
  /**
   * Selection proved the official portfolio floor is exhausted and chose this
   * arm for quota-free capacity. Scheduling must allocate an ACTIVE
   * SEARCH_YOUTUBE provider in the free quota domain or fail closed; it may
   * never fall back to the official provider.
   */
  quotaFreeRequired?: boolean;
  allowShadowProvider?: boolean;
  /**
   * Opt-in selection-experiment observation (Thompson/Contextual/CONTROL).
   * Absent means a legacy run: no envelope is persisted anywhere.
   */
  experiment?: SelectionExperimentObservation | null;
  /**
   * Opt-in canary-trial request. Absent means no trial lifecycle runs for
   * this candidate; trial initiation never blocks or fails scheduling.
   */
  trialRequest?: {
    proposalId: string;
    maxQuota?: number;
    pageDepth?: number;
    trialKey?: string;
  } | null;
}

export interface AutonomousSchedulingSnapshot {
  queueDepth: number;
  autonomousUnitsUsed: number;
  autonomousUnitsReserved: number;
}

export interface ScheduledAutonomousRun {
  runId: string;
  jobId: string;
  query: QueryRecord;
  retrievalLane: RetrievalLane;
  searchOrdering: SearchOrdering;
}

function queryComponents(query: QueryRecord): Array<{ type: string; term: string; tier: number; position: number }> {
  const metadata = query.generation_metadata || {};
  const attributedAtoms = Array.isArray(metadata.atoms)
    ? (metadata.atoms as Array<Record<string, unknown>>).map((item, index) => ({
        type: String(item.type || 'ATOM'),
        term: typeof item.term === 'string' ? item.term : undefined,
        tier: Number(item.tier) || 1,
        position: Number.isInteger(item.position) ? Number(item.position) : index
      }))
    : [];
  const components = [
    { type: 'QUERY_TEXT', term: query.query, tier: 1, position: -1 },
    ...attributedAtoms,
    { type: 'PRIMARY_TERM', term: query.primary_term, tier: 1, position: 0 },
    { type: 'LOCAL_TERM', term: metadata.localTier1Term as string | undefined, tier: 1, position: 1 },
    { type: 'LEARNED_TERM', term: metadata.learnedTerm as string | undefined, tier: query.knowledge_tiers?.includes(2) ? 2 : 3, position: 2 },
    { type: 'CONTENT_FORMAT', term: metadata.contentFormat as string | undefined, tier: 1, position: 3 }
  ];
  return components
    .filter((component): component is { type: string; term: string; tier: number; position: number } => !!component.term?.trim())
    .filter((component, index, all) => all.findIndex(other => other.type === component.type && other.term.trim().toLocaleLowerCase('en') === component.term.trim().toLocaleLowerCase('en')) === index);
}

export async function getAutonomousSchedulingSnapshot(): Promise<AutonomousSchedulingSnapshot> {
  const db = await getDb();
  await db.query(`UPDATE quota_reservations SET status='EXPIRED' WHERE status='RESERVED' AND expires_at <= now()`);
  const [depth, used, reserved] = await Promise.all([
    db.query(`SELECT COUNT(*)::int AS count FROM jobs WHERE type='SEARCH_YOUTUBE' AND status IN ('PENDING','PROCESSING') AND payload->>'source'='automated_query'`),
    db.query(`SELECT COALESCE(SUM(quota_used),0)::int AS units FROM query_runs WHERE source='automated_query' AND scheduled_at >= date_trunc('day', now() AT TIME ZONE 'UTC')`),
    db.query(`SELECT COALESCE(SUM(quota_reserved),0)::int AS units FROM query_runs WHERE source='automated_query' AND status IN ('SCHEDULED','RUNNING','RETRYING')`)
  ]);
  return {
    queueDepth: depth.rows[0]?.count || 0,
    autonomousUnitsUsed: used.rows[0]?.units || 0,
    autonomousUnitsReserved: reserved.rows[0]?.units || 0
  };
}

export interface ScheduleAutonomousQueryDiagnosticContext {
  onDiagnostic: (diagnostic: DiscoveryCandidateDiagnosticPatch) => void;
}

/**
 * Reconcile the proven query-run/job ownership invariant. A pending retry is
 * made explicit as RETRYING; a failed job closes its active run and releases
 * its reservation. This is scoped to the query being considered, does not
 * delete history, and never bypasses an active/non-terminal job.
 */
export interface QueryRunJobLifecycleReconciliation {
  retryOwnershipAligned: number;
  terminalRunsClosed: number;
}

/**
 * Reconcile the durable owner of an autonomous query execution without
 * weakening reservation or retry controls. A pending job with a scheduled
 * retry keeps the query run active as RETRYING and keeps its reservation. A
 * legacy FAILED job is requeued only when its persisted operational-retry
 * marker and remaining attempt budget prove that it was meant to retry. All
 * other FAILED jobs close the active query run and release its reservation.
 */
export async function reconcileQueryRunJobLifecycleForQuery(client: any, queryId: number): Promise<QueryRunJobLifecycleReconciliation> {
  const result = await client.query(`
    SELECT qr.id AS query_run_id, qr.query_id, qr.status AS query_run_status,
           qr.error AS query_run_error, qr.continuation_status, qr.deferred_until,
           j.id AS job_id, j.status AS job_status,
           j.attempts, j.max_attempts, j.last_error, j.run_after,
           j.completed_at AS job_completed_at,
           EXISTS (
             SELECT 1 FROM jobs live
             WHERE live.status IN ('PENDING','PROCESSING')
               AND live.id <> j.id
               AND (
                 live.idempotency_key = 'search-run:' || qr.id::text
                 OR live.idempotency_key LIKE 'search-run:' || qr.id::text || ':page:%'
               )
           ) AS has_live_page_job
    FROM query_runs qr
    JOIN jobs j ON j.id = qr.job_id
    WHERE qr.query_id = $1
      AND qr.status IN ('SCHEDULED','RUNNING','RETRYING')
      AND j.type = 'SEARCH_YOUTUBE'
    FOR UPDATE OF qr, j`, [queryId]);

  const summary: QueryRunJobLifecycleReconciliation = {
    retryOwnershipAligned: 0,
    terminalRunsClosed: 0
  };
  const terminalQueryIds = new Set<number>();

  for (const row of result.rows || []) {
    const decision = decideQueryRunJobLifecycle({
      queryRunStatus: row.query_run_status as QueryRunLifecycleStatus,
      jobStatus: row.job_status as QueryJobLifecycleStatus,
      jobLastError: row.last_error,
      jobRunAfter: row.run_after,
      jobCompletedAt: row.job_completed_at,
      now: new Date().toISOString(),
      continuationStatus: row.continuation_status,
      deferredUntil: row.deferred_until,
      hasLivePageJob: row.has_live_page_job === true,
    });

    if (decision.action === 'ALIGN_RETRY_WAIT') {
      await client.query(`
        UPDATE query_runs
        SET status='RETRYING',
            performance_details=COALESCE(performance_details,'{}'::jsonb)||$2::jsonb
        WHERE id=$1 AND status IN ('SCHEDULED','RUNNING','RETRYING')`, [row.query_run_id, JSON.stringify({ retryOwnership: 'JOB_RETRY_PENDING', retryOwnershipReason: decision.reasonCode })]);
      summary.retryOwnershipAligned++;
      continue;
    }

    if (decision.action !== 'TERMINALIZE_QUERY_RUN') continue;
    // Preserve the established failed-job marker byte-for-byte; a completed
    // job that lost its finalizer is a distinct operational failure.
    const failureKind = decision.reasonCode === 'ORPHANED_COMPLETED_JOB_STATE'
      ? 'ORPHANED_COMPLETED_JOB_STATE'
      : 'ORPHANED_FAILED_JOB_STATE';
    const closed = await client.query(`
      UPDATE query_runs
      SET status='FAILED', continuation_status='FAILED', completed_at=COALESCE(completed_at,now()),
          error=COALESCE(error,$2),
          performance_details=COALESCE(performance_details,'{}'::jsonb)||$3::jsonb
      WHERE id=$1 AND status IN ('SCHEDULED','RUNNING','RETRYING')
      RETURNING query_id`, [row.query_run_id, row.query_run_error || row.last_error || failureKind, JSON.stringify({ failureKind, retryOwnership: 'RELEASED' })]);
    if (!closed.rowCount) continue;
    summary.terminalRunsClosed++;
    terminalQueryIds.add(Number(closed.rows[0].query_id));
    await client.query(`
      UPDATE quota_reservations
      SET status='RELEASED'
      WHERE status='RESERVED'
        AND ((operation_type='AUTONOMOUS_QUERY_PAGE' AND operation_id LIKE $1 || ':%')
          OR (operation_type='SEARCH_YOUTUBE' AND operation_id=$1))`, [String(row.query_run_id)]);
  }

  if (terminalQueryIds.size) {
    await client.query(`
      UPDATE query_library q
      SET reserved_at=NULL,reserved_until=NULL,reserved_by=NULL
      WHERE q.id=ANY($1::int[])
        AND NOT EXISTS (
          SELECT 1 FROM query_runs active
          WHERE active.query_id=q.id
            AND active.status IN ('SCHEDULED','RUNNING','RETRYING')
        )`, [[...terminalQueryIds]]);
  }
  return summary;
}

/** Backward-compatible count for callers that only report terminal recovery. */
export async function reconcileTerminalQueryRunsForQuery(client: any, queryId: number): Promise<number> {
  const summary = await reconcileQueryRunJobLifecycleForQuery(client, queryId);
  return summary.terminalRunsClosed;
}

export async function scheduleAutonomousQueryRuns(
  candidates: AutonomousQueryCandidate[],
  workerId: string,
  cooldownMinutes: number,
  diagnosticContext?: ScheduleAutonomousQueryDiagnosticContext
): Promise<ScheduledAutonomousRun[]> {
  const db = await getDb();
  const configuredVideoPercent = Number(await getAppSetting('discovery_video_lane_percent', process.env.DISCOVERY_VIDEO_LANE_PERCENT || '70'));
  const videoLanePercent = Math.min(100, Math.max(0, Number.isFinite(configuredVideoPercent) ? configuredVideoPercent : 70));
  const configuredDatePercent = Number(await getAppSetting('discovery_date_ordering_video_percent', process.env.DISCOVERY_DATE_ORDERING_VIDEO_PERCENT || '10'));
  const datePercent = Math.min(100, Math.max(0, Number.isFinite(configuredDatePercent) ? configuredDatePercent : 10));
  const client = await db.connect();
  const scheduled: ScheduledAutonomousRun[] = [];
  // Success diagnostics are emitted only after COMMIT: a commit failure must
  // replace any tentative success in the one-shot candidate report.
  const committedDiagnostics: DiscoveryCandidateDiagnosticPatch[] = [];
  let candidateDiagnostic: DiscoveryCandidateDiagnosticPatch = {};
  let activeOperation = 'scheduling_transaction';
  const setDiagnostic = (patch: DiscoveryCandidateDiagnosticPatch) => { candidateDiagnostic = { ...candidateDiagnostic, ...patch }; };
  const flushDiagnostic = (patch: DiscoveryCandidateDiagnosticPatch = {}) => diagnosticContext?.onDiagnostic({ ...candidateDiagnostic, ...patch });
  const failStep = async (operation: string, error: unknown): Promise<never> => {
    const sanitized = sanitizeSchedulingError(error);
    const details = schedulingErrorDiagnostics(error);
    flushDiagnostic({ schedulingOutcome: 'FAILED', schedulingOperation: operation, sanitizedErrorClass: sanitized.errorClass, errorCode: details.errorCode, errorMessageCode: details.errorMessageCode, disposition: 'FAILED', reasonCode: sanitized.reasonCode });
    throw error;
  };
  try {
    await client.query('BEGIN');
    for (const candidate of candidates) {
      candidateDiagnostic = {};
      if (candidate.frontierDecisionId) setDiagnostic({ frontierDecisionId: candidate.frontierDecisionId });
      activeOperation = 'provider_lineage_lookup';
      let allocatedProvider=providerSnapshot(candidate.provider||YOUTUBE_SEARCH_PROVIDER);
      if (!candidate.provider && !candidate.frontierDecisionId) {
        // Ordinary (non-frontier) allocations carry no explicit provider and
        // would otherwise always default to the official API, leaving
        // YouTube.js idle whenever the frontier gate rejects. Rotate across
        // ACTIVE SEARCH_YOUTUBE providers instead (stable per query), so even
        // a single eligible ACTIVE provider is selected explicitly rather
        // than inherited from the default; official default preserved only on
        // query failure or an empty registry. Cooling providers (recent
        // RATE_LIMITED ledger rows) are excluded while a healthy alternative
        // remains; the lookup fails open to the full pool.
        try {
          const rotationRes = await client.query(
            `SELECT provider_key,provider_family,capabilities,quota_domain,mode FROM discovery_provider_registry WHERE mode='ACTIVE' AND capabilities ? 'SEARCH_YOUTUBE' ORDER BY provider_key FOR SHARE`
          );
          const coolingRes = await client.query(
            `SELECT DISTINCT provider FROM provider_call_events WHERE provider IN ('youtube','youtube-innertube') AND status='RATE_LIMITED' AND occurred_at > now() - ($1||' seconds')::interval`,
            [String(providerCooldownObservationWindowSecs())]
          ).catch(() => ({ rows: [] as any[] }));
          const coolingKeys = (coolingRes.rows || []).map((row: any) => ledgerProviderToRegistryKey(String(row.provider)));
          const quarantinedProviders = await getQuarantinedQueryProviders(candidate.query.id, client)
            .catch(() => new Set<string>());
          if (Array.isArray(rotationRes.rows) && rotationRes.rows.length > 0) {
            // A quota-free exploration decision must be served by quota-free
            // capacity. Filtering here prevents the stable rotation key from
            // selecting the official provider and failing later against the
            // exhausted portfolio floor.
            const baseRows = candidate.quotaFreeRequired
              ? quotaFreeSearchProviderRows(rotationRes.rows)
              : rotationRes.rows;
            const allocationRows = baseRows.filter((row: any) => !quarantinedProviders.has(String(row.provider_key)));
            if (allocationRows.length === 0) {
              throw new Error(baseRows.length === 0 ? 'QUOTA_FREE_PROVIDER_UNAVAILABLE' : 'QUERY_PROVIDER_QUARANTINED');
            }
            const rotationKey = `scheduled:${candidate.query.id}:${candidate.query.country}`;
            let picked = rotateActiveProviderRow(allocationRows, rotationKey, coolingKeys);
            if (!candidate.quotaFreeRequired) {
              // Lane-based routing: RELEVANCE work goes to InnerTube by the
              // configured share; DATE/windowed work stays official; the
              // hourly-transient guardrail and the per-query two-strike
              // fallback force official. Reads run on a pool connection
              // (never the scheduling txn client) so a lane-read failure
              // cannot abort the candidate transaction; failures keep the
              // rotation pick EXCEPT a forced-official decision with no
              // official row allocatable, which skips the candidate
              // (LANE_FORCED_OFFICIAL_UNAVAILABLE) even on degraded reads.
              // Cooling providers are never re-selected
              // over a healthy alternative. Strikes only count InnerTube
              // runs after the query's last official run (reset semantics).
              try {
                const orderingInput = candidate.targetNeighborhoodDimensions?.searchOrdering || candidate.searchOrdering;
                const { resolveScheduledSearchWindow } = await import('./querySelectionExperiments');
                const laneWindow = candidate.experiment ? resolveScheduledSearchWindow(candidate.experiment.ordering) : undefined;
                const hasSearchWindow = laneWindow !== undefined
                  || (candidate as any).searchWindow !== undefined
                  || ((candidate as any).experiment?.ordering?.arm === 'TREATMENT' && Boolean((candidate as any).experiment?.ordering?.experimentId));
                const predeterminedOfficial = String(orderingInput || '').toUpperCase() === 'DATE' || hasSearchWindow;
                let guardrailTripped = false;
                let queryFallbackRequired = false;
                let strikeHistoryFailed = false;
                let innertubeShare = INNERTUBE_RELEVANCE_SHARE_DEFAULT;
                let laneDegraded = false;
                if (!predeterminedOfficial) {
                  const laneDb = await getDb();
                  const context = await loadLaneRoutingContext(laneDb);
                  laneDegraded = context.degraded === true;
                  innertubeShare = context.share;
                  guardrailTripped = context.guardrailTripped;
                  if (guardrailTripped) {
                    logInnertubeGuardrailTrip({ totalCalls: context.guardTotal, failureCalls: context.guardFailures, transientRate: context.guardTotal > 0 ? context.guardFailures / context.guardTotal : 0 });
                  }
                  const recentRes = await laneDb.query(
                    `SELECT provider_key, started_at, status, provider_requests_succeeded, provider_requests_failed, provider_rate_limited FROM (
                       (SELECT provider_key, started_at, status, provider_requests_succeeded, provider_requests_failed, provider_rate_limited FROM query_runs WHERE query_id=$1 AND provider_key='youtube-innertube' AND status IN ('COMPLETED','FAILED') AND started_at IS NOT NULL ORDER BY COALESCE(started_at, scheduled_at) DESC NULLS LAST LIMIT 2)
                       UNION ALL
                       (SELECT provider_key, started_at, status, provider_requests_succeeded, provider_requests_failed, provider_rate_limited FROM query_runs WHERE query_id=$1 AND provider_key='youtube-search' AND started_at IS NOT NULL ORDER BY COALESCE(started_at, scheduled_at) DESC NULLS LAST LIMIT 1)
                     ) recent ORDER BY started_at DESC NULLS LAST`,
                    [candidate.query.id],
                  ).catch(error => {
                    // A failed strike-history read must not silently become
                    // "no strikes": degrade the lane decision AND fail closed
                    // to official (fallback-required below) — a rotation pick
                    // could otherwise re-select InnerTube for a query whose
                    // strike history is merely unreadable.
                    console.warn(`[LaneRouting] recent-runs read failed for query ${candidate.query.id}; lane decision degraded, forcing official:`, error instanceof Error ? error.message : String(error));
                    laneDegraded = true;
                    strikeHistoryFailed = true;
                    return { rows: [] as any[] };
                  });
                  const rows = (recentRes.rows || []) as any[];
                  const lastOfficialAt = rows
                    .filter(r => String(r.provider_key) === 'youtube-search')
                    .map(r => new Date(r.started_at).getTime())
                    .sort((a, b) => b - a)[0] ?? null;
                  const innertubeRecent = rows.filter(r => String(r.provider_key) === 'youtube-innertube'
                    && (lastOfficialAt === null || new Date(r.started_at).getTime() > lastOfficialAt));
                  queryFallbackRequired = innertubeQueryFallbackRequired(innertubeRecent.map(r => ({
                    status: r.status,
                    providerRequestsSucceeded: r.provider_requests_succeeded,
                    providerRequestsFailed: r.provider_requests_failed,
                    providerRateLimited: r.provider_rate_limited,
                  }))) || strikeHistoryFailed;
                }
                const laneDecision = resolveLaneProviderKey({
                  ordering: orderingInput,
                  hasSearchWindow,
                  innertubeShare,
                  rotationKey,
                  guardrailTripped,
                  queryFallbackRequired,
                });
                const laneRow = allocationRows.find((row: any) => String(row.provider_key) === laneDecision.providerKey);
                const laneIsCooling = coolingKeys.includes(laneDecision.providerKey);
                const healthyAlternative = allocationRows.some((row: any) => String(row.provider_key) !== laneDecision.providerKey && !coolingKeys.includes(String(row.provider_key)));
                // Cooling exclusion is a soft preference and never overrides a
                // forced-official safety decision (guardrail/two-strike/DATE/
                // window): those select the official row even while cooling.
                const forcedOfficial = laneDecision.providerKey === 'youtube-search' && laneDecision.reason !== 'LANE_SHARE_OFFICIAL';
                // Degraded context (lane reads failed): never apply a
                // discretionary lane decision on defaulted inputs — keep the
                // rotation pick. Forced-official safety decisions still apply
                // (a degraded guardrail read fails closed to official).
                let laneApplied = false;
                if (laneRow && (forcedOfficial || (!laneDegraded && !(laneIsCooling && healthyAlternative)))) { picked = laneRow; laneApplied = true; }
                // Fail closed even on degraded reads: a forced-official
                // decision with no official row allocatable must skip the
                // candidate, never fall back to a rotation pick that may be
                // InnerTube (a degraded guardrail read trips the guardrail).
                if (!laneRow && laneDecision.providerKey === 'youtube-search'
                  && (laneDecision.reason === 'GUARDRAIL_OFFICIAL' || laneDecision.reason === 'QUERY_FALLBACK_OFFICIAL' || laneDecision.reason === 'DATE_OR_WINDOW_OFFICIAL')) {
                  // Forced official but no official row is allocatable: skip
                  // this candidate instead of letting the rotation pick run
                  // InnerTube against a safety decision.
                  throw new Error('LANE_FORCED_OFFICIAL_UNAVAILABLE');
                }
                setDiagnostic({
                  laneRouting: {
                    providerKey: laneDecision.providerKey,
                    reason: laneDecision.reason,
                    innertubeShare,
                    guardrailTripped,
                    queryFallbackRequired,
                    degraded: laneDegraded,
                    orderingInput: orderingInput ?? null,
                    applied: laneApplied,
                  },
                });
              } catch (laneError) {
                // Forced-official-unavailable must escape to the outer catch
                // (candidate skip), never degrade to the rotation pick.
                if (String((laneError as Error)?.message || '') === 'LANE_FORCED_OFFICIAL_UNAVAILABLE') throw laneError;
                /* keep rotation pick */
              }
            }
            // Registry rows carry quota_domain (there is no cost_domain
            // column); providerSnapshotFromRegistryRow derives the allocation
            // costDomain from it and validates the snapshot, so a bad column
            // fails loudly here instead of silently pinning traffic to official.
            allocatedProvider = providerSnapshotFromRegistryRow(picked, 'SEARCH_YOUTUBE');
          } else if (candidate.quotaFreeRequired) {
            throw new Error('QUOTA_FREE_PROVIDER_UNAVAILABLE');
          }
        } catch (error) {
          if (String((error as Error)?.message || '') === 'QUERY_PROVIDER_QUARANTINED') {
            flushDiagnostic({ selectedQueryId: candidate.query.id, reservationOutcome: 'SKIPPED', reservationReasonCode: 'QUERY_PROVIDER_QUARANTINED', schedulingOutcome: 'NOT_REACHED', disposition: 'SKIPPED', reasonCode: 'COOLDOWN_OR_ELIGIBILITY_SKIP' });
            continue;
          }
          if (String((error as Error)?.message || '') === 'LANE_FORCED_OFFICIAL_UNAVAILABLE') {
            flushDiagnostic({ selectedQueryId: candidate.query.id, reservationOutcome: 'SKIPPED', reservationReasonCode: 'LANE_FORCED_OFFICIAL_UNAVAILABLE', schedulingOutcome: 'NOT_REACHED', disposition: 'SKIPPED', reasonCode: 'COOLDOWN_OR_ELIGIBILITY_SKIP' });
            continue;
          }
          // Normal allocation keeps its historical fail-open default to the
          // official provider. A quota-free requirement cannot: falling back
          // would spend official budget the selector already found exhausted.
          if (candidate.quotaFreeRequired) await failStep('quota_free_provider_allocation', error);
          allocatedProvider = providerSnapshot(YOUTUBE_SEARCH_PROVIDER);
        }
      }
      if(candidate.frontierDecisionId){
        const lineage=await client.query(`SELECT provider_key,retrieval_surface,provider_capability,cost_domain,continuation_owner FROM frontier_allocation_decisions WHERE decision_id=$1 FOR UPDATE`,[candidate.frontierDecisionId]);
        if(!lineage.rowCount)throw new Error('PROVIDER_ALLOCATION_LINEAGE_MISSING');
        allocatedProvider=providerSnapshot({providerKey:lineage.rows[0].provider_key,retrievalSurface:lineage.rows[0].retrieval_surface,capability:lineage.rows[0].provider_capability,costDomain:lineage.rows[0].cost_domain,continuationOwner:lineage.rows[0].continuation_owner});
      }
      const allowShadowBraveCanary = candidate.allowShadowProvider === true &&
        candidate.allocationOrigin === 'FRONTIER_CANARY' &&
        allocatedProvider.providerKey === 'brave-search' &&
        allocatedProvider.capability === 'SEARCH_BRAVE_DIRECT';
      let eligibleProvider;
      activeOperation = 'provider_registry_query';
      try {
        eligibleProvider = await client.query(`SELECT mode FROM discovery_provider_registry WHERE provider_key=$1 AND (mode IN ('ACTIVE','ACTIVE_GLOBAL','CANARY') OR (mode='SHADOW' AND $4::boolean AND provider_key='brave-search' AND capabilities ? 'SEARCH_BRAVE_DIRECT')) AND quota_domain=$2 AND capabilities ? $3 FOR SHARE`,[allocatedProvider.providerKey,allocatedProvider.costDomain,allocatedProvider.capability,allowShadowBraveCanary]);
      } catch (error) { await failStep('provider_registry_query', error); }
      setDiagnostic({ provider: { providerKey: allocatedProvider.providerKey, capability: allocatedProvider.capability, quotaDomain: allocatedProvider.costDomain }, providerRegistryOutcome: eligibleProvider.rowCount ? 'ELIGIBLE' : 'INELIGIBLE', providerRegistryReasonCode: eligibleProvider.rowCount ? undefined : 'ALLOCATED_PROVIDER_NO_LONGER_ELIGIBLE' });
      if(!eligibleProvider.rowCount) await failStep('provider_registry_eligibility', new Error('ALLOCATED_PROVIDER_NO_LONGER_ELIGIBLE'));
      if(!isShadowBraveCanaryAllowed({mode: eligibleProvider.rows[0].mode, providerKey: allocatedProvider.providerKey, capability: allocatedProvider.capability, allowShadowProvider: candidate.allowShadowProvider})) {
        if (eligibleProvider.rows[0].mode === 'SHADOW') throw new Error('SHADOW_PROVIDER_REQUIRES_EXPLICIT_BRAVE_CANARY');
      }
      const nativeLineage = (candidate.query.generation_metadata?.countryNativeAllocation || {}) as Record<string, unknown>;
      // Frontier allocations and generated queries materialized into the normal
      // library both carry immutable target-neighborhood lineage. Legacy queries
      // without lineage remain unchanged.
      const allocatedDimensions = lineageBoundDimensions(
        candidate.allocationOrigin,
        nativeLineage,
        candidate.targetNeighborhoodDimensions,
      );
      // Lane-agnostic materialized lineage treats lane/order as execution
      // arms, not immutable dimensions — base-match applies regardless of
      // allocation origin. (Frontier runs previously took the exact-key
      // path and threw FRONTIER_ALLOCATION_NEIGHBORHOOD_LINEAGE_MISMATCH
      // whenever the allocator proposed a different arm (e.g. DATE) than
      // the lineage's original RELEVANCE key, starving whole countries
      // whose materialized portfolio was generated RELEVANCE-first.)
      const laneAgnosticLineage = laneAgnosticGeneratedLineage(nativeLineage);
      if (nativeLineage.targetNeighborhoodKey && (!allocatedDimensions ||
          (laneAgnosticLineage
            ? (nativeLineage.targetNeighborhoodDimensions
                ? !lineageBaseDimensionsMatch(nativeLineage.targetNeighborhoodDimensions as DiscoveryNeighborhoodDimensions, allocatedDimensions)
                : createNeighborhoodKey(allocatedDimensions) !== nativeLineage.targetNeighborhoodKey)
            : createNeighborhoodKey(allocatedDimensions) !== nativeLineage.targetNeighborhoodKey))) {
        throw new Error('FRONTIER_ALLOCATION_NEIGHBORHOOD_LINEAGE_MISMATCH');
      }
      activeOperation = 'query_run_orphan_reconciliation';
      const lifecycleRecovery = await reconcileQueryRunJobLifecycleForQuery(client, candidate.query.id);
      if (lifecycleRecovery.retryOwnershipAligned) setDiagnostic({ reservationRecoveryOutcome: 'RETRY_WAIT_OWNERSHIP_ALIGNED' });
      if (lifecycleRecovery.terminalRunsClosed) setDiagnostic({ reservationRecoveryOutcome: 'ORPHANED_FAILED_RUNS_RECONCILED' });

      activeOperation = 'query_library_reservation';
      const reserved = await client.query(
        `UPDATE query_library
         SET reserved_at=now(), reserved_until=now()+interval '20 minutes', reserved_by=$2, last_queued_at=now()
         WHERE id=$1 AND status='ACTIVE' AND collection<>'REJECTED'
           -- Authoritative lifecycle gate (covers targeted/experimental/
           -- research dispatch paths that bypass selector pools): retired
           -- rows never reserve; in-flight REPROBE rows reserve only for a
           -- labeled LIFECYCLE_REPROBE dispatch (which transitions from
           -- DORMANT, so legit reprobes pass and evaluator races cannot).
           AND lifecycle_state<>'RETIRED_EXHAUSTED'
           AND (lifecycle_state<>'REPROBE' OR $4 LIKE 'LIFECYCLE_REPROBE%')
           AND (reserved_until IS NULL OR reserved_until <= now())
           AND (next_eligible_at IS NULL OR next_eligible_at <= now())
           AND (novelty_cooldown_until IS NULL OR novelty_cooldown_until <= now())
           AND (last_executed IS NULL OR last_executed <= now()-($3||' minutes')::interval)
           AND NOT EXISTS (SELECT 1 FROM query_runs qr WHERE qr.query_id=query_library.id AND qr.status IN ('SCHEDULED','RUNNING','RETRYING'))
         RETURNING *`,
        [candidate.query.id, workerId, String(cooldownMinutes), String(candidate.strategy || '')]
      );
      if(!reserved.rowCount) {
        flushDiagnostic({ selectedQueryId: candidate.query.id, provider: { providerKey: allocatedProvider.providerKey, capability: allocatedProvider.capability, quotaDomain: allocatedProvider.costDomain }, reservationOutcome: 'SKIPPED', reservationReasonCode: 'RESERVATION_PRECONDITION_ZERO_ROWS', disposition: 'SKIPPED', reasonCode: 'RESERVATION_PRECONDITION_ZERO_ROWS' });
        continue;
      }
      setDiagnostic({ selectedQueryId: candidate.query.id, provider: { providerKey: allocatedProvider.providerKey, capability: allocatedProvider.capability, quotaDomain: allocatedProvider.costDomain }, reservationOutcome: 'RESERVED', reservationReasonCode: 'RESERVED' });

      // Allocate one search lane per run, so dual-lane learning does not double
      // traffic. The deficit allocator converges to the configured mix and gives
      // VIDEO the primary share by default.
      activeOperation = 'retrieval_lane_counts';
      const laneCounts = await client.query(
        `SELECT COUNT(*) FILTER (WHERE retrieval_lane='VIDEO')::int AS video,
                COUNT(*)::int AS total
         FROM query_runs WHERE scheduled_at >= date_trunc('day', now() AT TIME ZONE 'UTC')`
      );
      const video = laneCounts.rows[0]?.video || 0;
      const total = laneCounts.rows[0]?.total || 0;
      const requestedLane = allocatedDimensions?.retrievalLane || candidate.retrievalLane;
      const controlRetrievalLane = requestedLane === 'CHANNEL' || requestedLane === 'VIDEO'
        ? requestedLane as RetrievalLane
        : allocateRetrievalLane(video, total, videoLanePercent);
      activeOperation = 'search_ordering_counts';
      const orderingCounts = await client.query(
        `SELECT COUNT(*) FILTER (WHERE search_ordering='DATE')::int AS date, COUNT(*)::int AS total
         FROM query_runs WHERE retrieval_lane='VIDEO' AND scheduled_at >= date_trunc('day', now() AT TIME ZONE 'UTC')`
      );
      // InnerTube has no date ordering, and quota-free exploration cannot be
      // retargeted to the official provider after the portfolio floor is
      // exhausted. Pin these candidates to RELEVANCE before the ordering draw
      // rather than drawing DATE and failing closed.
      const requestedOrdering = allocatedDimensions?.searchOrdering || candidate.searchOrdering;
      const controlSearchOrdering: SearchOrdering = candidate.quotaFreeRequired
        ? 'RELEVANCE'
        : requestedOrdering === 'DATE' || requestedOrdering === 'RELEVANCE'
          ? requestedOrdering as SearchOrdering
          : allocateSearchOrdering(controlRetrievalLane, orderingCounts.rows[0]?.date || 0, orderingCounts.rows[0]?.total || 0, datePercent);

      setDiagnostic({
        lineageBound: Boolean(allocatedDimensions),
        allocatedLane: allocatedDimensions?.retrievalLane,
        allocatedOrdering: allocatedDimensions?.searchOrdering,
        controlLane: controlRetrievalLane,
        controlOrdering: controlSearchOrdering,
      });

      const controlConfig = buildRetrievalConfiguration({
        searchOrdering: controlSearchOrdering,
        retrievalLane: controlRetrievalLane,
        requestedPageDepth: 1
      });

      let retrievalLane = controlRetrievalLane;
      let searchOrdering = controlSearchOrdering;
      let retrievalConfigKey = controlConfig.configKey;
      let treatmentOrigin: 'CONTROL' | 'CANARY_TREATMENT' = 'CONTROL';
      let requestedPageDepth = 1;
      let canaryReservationId: string | undefined;

      const { neighborhood: mappedNeighborhood } = mapQueryRunToNeighborhood(
        { runId: 'pending', queryId: candidate.query.id, country: candidate.query.country, retrievalLane: controlRetrievalLane, searchOrdering: controlSearchOrdering, source: 'automated_query' },
        candidate.query
      );
      const neighborhood = allocatedDimensions
        ? { neighborhoodKey: createNeighborhoodKey(allocatedDimensions), dimensions: allocatedDimensions }
        : mappedNeighborhood;

      const oppKey = candidate.frontierDecisionId || (candidate.allocationProvenance?.assignmentKey ? String(candidate.allocationProvenance.assignmentKey) : `opp:q${candidate.query.id}:strat_${candidate.strategy}:n${candidate.query.times_executed || 0}`);

      // Query actual Phase 8 neighborhood frontier state and saturation evidence
      activeOperation = 'frontier_state_lookup';
      const fsRes = await client.query(
        `SELECT
           COALESCE(fs.state, 'UNEXPLORED') AS frontier_state,
           COALESCE(obs.known_creator_ratio, 0)::float AS known_creator_ratio,
           COALESCE(obs.result_set_overlap, 0)::float AS result_set_overlap,
           COALESCE((fs.evidence->>'isSaturating')::boolean, false) AS is_saturating
         FROM discovery_neighborhoods dn
         LEFT JOIN discovery_neighborhood_frontier_states fs ON fs.neighborhood_key = dn.neighborhood_key
         LEFT JOIN LATERAL (
           SELECT known_creator_ratio, result_set_overlap
           FROM neighborhood_observations
           WHERE neighborhood_key = dn.neighborhood_key
           ORDER BY observed_at DESC LIMIT 1
         ) obs ON true
         WHERE dn.neighborhood_key = $1`,
        [neighborhood.neighborhoodKey]
      );

      const frontierState = fsRes.rows[0]?.frontier_state || 'UNEXPLORED';
      const isSaturating = Boolean(fsRes.rows[0]?.is_saturating) || (
        Number(fsRes.rows[0]?.result_set_overlap || 0) >= 0.85 &&
        Number(fsRes.rows[0]?.known_creator_ratio || 0) >= 0.85
      );

      // Phase 9 Canary Treatment Reservation under transaction advisory lock
      activeOperation = 'phase9_treatment_reservation';
      // A quota-free run cannot accept a DATE treatment config: the free
      // provider has no date ordering and there is no official budget left to
      // retarget. Keep these exceptional runs on RELEVANCE.
      // Lineage-bound runs cannot change lane/order without invalidating the
      // neighborhood key. Legacy novelty arms are not lineage-bound: Phase 9
      // may override them, and the arm that actually ran is recorded from
      // query_runs, so canary learning continues for ordinary queries.
      const canarySkipReason = canaryTreatmentSkipReason({
        lineageBound: Boolean(allocatedDimensions),
        quotaFreeRequired: candidate.quotaFreeRequired === true,
        lifecycleReprobe: String(candidate.strategy || '').startsWith('LIFECYCLE_REPROBE'),
      });
      const canaryTreatment = canarySkipReason
        ? { authorized: false, reason: canarySkipReason }
        : await reserveRetrievalCanaryTreatment({
          opportunityKey: oppKey,
          neighborhoodKey: neighborhood.neighborhoodKey,
          retrievalLane: controlRetrievalLane,
          defaultOrdering: controlSearchOrdering,
          frontierState,
          isSaturating,
          providerQuotaUnits: allocatedProvider.costDomain==='YOUTUBE_DATA_API' ? 100 : 0,
          clientOverride: client
        });

      setDiagnostic({ phase9TreatmentOutcome: canaryTreatment.authorized ? 'AUTHORIZED' : 'NOT_AUTHORIZED', phase9TreatmentReasonCode: canaryTreatment.reason });
      if (canaryTreatment.authorized && canaryTreatment.config && canaryTreatment.reservation) {
        retrievalLane = canaryTreatment.config.retrievalLane;
        searchOrdering = canaryTreatment.config.searchOrdering;
        retrievalConfigKey = canaryTreatment.config.configKey;
        requestedPageDepth = canaryTreatment.config.requestedPageDepth;
        treatmentOrigin = 'CANARY_TREATMENT';
        canaryReservationId = canaryTreatment.reservation.reservationId;
      }

      if (allocatedDimensions && (retrievalLane !== allocatedDimensions.retrievalLane ||
          searchOrdering !== allocatedDimensions.searchOrdering)) {
        throw new Error('PHASE9_TREATMENT_CHANGED_PHASE8_NEIGHBORHOOD');
      }

      // Quota-free candidates are pinned to RELEVANCE before the ordering
      // draw, so this guard is unreachable on the normal path. It remains
      // fail-closed for a frontier lineage or any future caller that
      // reintroduces DATE.
      if (candidate.quotaFreeRequired && searchOrdering === 'DATE') {
        await failStep('quota_free_provider_capability', new Error('QUOTA_FREE_PROVIDER_CANNOT_SERVE_DATE_ORDERING'));
      }
      // The selector's free-capacity proof is an ACTIVE SEARCH_YOUTUBE row in
      // the free quota domain. Re-check the full row shape here: frontier
      // lineage or an explicit provider can override the rotation pick, and a
      // canary/global or non-search row must not satisfy the requirement.
      if (candidate.quotaFreeRequired && (
        allocatedProvider.costDomain !== 'YOUTUBE_INNERTUBE_FREE' ||
        allocatedProvider.capability !== 'SEARCH_YOUTUBE' ||
        eligibleProvider.rows[0]?.mode !== 'ACTIVE'
      )) {
        await failStep('quota_free_provider_capability', new Error('QUOTA_FREE_PROVIDER_REQUIRED'));
      }
      // InnerTube has no publishedAfter/Before support. A quota-free run
      // assigned a windowed ordering treatment would be persisted as a
      // treatment observation while executing unwindowed, contaminating the
      // benchmark comparison. There is no official budget left to serve the
      // window, so fail closed instead of recording a treatment that did not
      // run.
      if (candidate.quotaFreeRequired &&
          candidate.experiment?.ordering?.arm === 'TREATMENT' &&
          candidate.experiment.ordering.windowApplied) {
        await failStep('quota_free_provider_capability', new Error('QUOTA_FREE_PROVIDER_CANNOT_SERVE_ORDERING_WINDOW'));
      }

      // DATE-ordering capability guard: InnerTube exposes no sort-by-date, so
      // a DATE allocation served by YouTube.js would execute relevance order
      // while labeled DATE (mislabeled retrieval experiments). Re-target such
      // runs to the official provider explicitly; RELEVANCE runs are
      // unaffected. The switch re-checks daily caps with the official 100
      // units BEFORE any reservation is amended, and amends amount fields so
      // canary, run, and consumption records agree on the official amount. A
      // cap breach fails this candidate's scheduling loudly (same backpressure
      // semantics as every other cap) instead of silently over-allocating.
      // Frontier lineage note: frontier_allocation_decisions provider identity
      // columns are trigger-immutable (migration 111
      // protect_provider_allocation_lineage), so the frontier row keeps the
      // Phase 8-authorized innertube identity while its amount fields reflect
      // actual official consumption; the run row carries official identity.
      if (searchOrdering === 'DATE' && allocatedProvider.costDomain === 'YOUTUBE_INNERTUBE_FREE') {
        activeOperation = 'date_ordering_provider_guard';
        const guarded = applyDateOrderingProviderGuard(allocatedProvider, searchOrdering);
        allocatedProvider = guarded.provider;
        const recheck = await client.query(
          `SELECT mode FROM discovery_provider_registry WHERE provider_key=$1 AND (mode IN ('ACTIVE','ACTIVE_GLOBAL','CANARY')) AND quota_domain=$2 AND capabilities ? $3 FOR SHARE`,
          [allocatedProvider.providerKey, allocatedProvider.costDomain, allocatedProvider.capability]
        );
        if (!recheck.rowCount) await failStep('provider_registry_eligibility', new Error('ALLOCATED_PROVIDER_NO_LONGER_ELIGIBLE'));
        // Frontier caps/amounts apply only to frontier-authorized runs: legacy
        // runs have no frontier decision row and consume no frontier allowance.
        if (candidate.frontierDecisionId) {
          const [frontierCapRes, frontierUseRes] = await Promise.all([
            client.query(`SELECT setting_value FROM app_settings WHERE setting_key = 'frontier_allocation_daily_quota_cap'`),
            client.query(
              `SELECT COALESCE(SUM(GREATEST(provider_reserved_amount, provider_consumed_amount)), 0)::int AS daily_official_quota_used
               FROM frontier_allocation_decisions
               WHERE quota_day = $1 AND allocation_origin = 'FRONTIER_CANARY' AND decision_status IN ('RESERVED', 'COMMITTED')`,
              [getYouTubeQuotaDay(new Date())]
            ),
          ]);
          const frontierQuotaCap = Number(frontierCapRes.rows[0]?.setting_value ?? 1000);
          if (Number(frontierUseRes.rows[0]?.daily_official_quota_used || 0) + 100 > frontierQuotaCap) {
            await failStep('provider_guard_quota', new Error(`FRONTIER_CANARY_DAILY_CAP_EXCEEDED (date-ordering retarget needs official units)`));
          }
          await client.query(
            `UPDATE frontier_allocation_decisions SET quota_reserved=100, provider_reserved_amount=100 WHERE decision_id=$1 AND decision_status IN ('RESERVED','COMMITTED')`,
            [candidate.frontierDecisionId]
          );
        }
        if (canaryReservationId) {
          const canaryCapRes = await client.query(`SELECT setting_value FROM app_settings WHERE setting_key = 'retrieval_canary_daily_quota_cap'`);
          const canaryUseRes = await client.query(
            `SELECT COALESCE(SUM(GREATEST(quota_reserved, quota_consumed)), 0)::int AS daily_quota_used
             FROM retrieval_canary_reservations
             WHERE quota_day = $1 AND reservation_status IN ('RESERVED', 'COMMITTED')`,
            [getYouTubeQuotaDay(new Date())]
          );
          const canaryQuotaCap = Number(canaryCapRes.rows[0]?.setting_value ?? 1000);
          if (Number(canaryUseRes.rows[0]?.daily_quota_used || 0) + 100 > canaryQuotaCap) {
            await failStep('provider_guard_quota', new Error(`RETRIEVAL_CANARY_DAILY_CAP_EXCEEDED (date-ordering retarget needs official units)`));
          }
          await client.query(`UPDATE retrieval_canary_reservations SET quota_reserved = quota_reserved + 100 WHERE reservation_id=$1`, [canaryReservationId]);
        }
        setDiagnostic({ provider: { providerKey: allocatedProvider.providerKey, capability: allocatedProvider.capability, quotaDomain: allocatedProvider.costDomain }, providerRegistryReasonCode: 'DATE_ORDERING_RETARGETED_OFFICIAL' });
      }

      const executedConfig = buildRetrievalConfiguration({
        searchOrdering,
        retrievalLane,
        requestedPageDepth
      });

      const origin = candidate.allocationOrigin || 'LEGACY';
      // Quota-free providers (YouTube.js/InnerTube) reserve 0 official units;
      // the official YouTube path keeps its 100-unit page reservation.
      const scheduledProviderUnits = allocatedProvider.costDomain==='YOUTUBE_DATA_API' ? 100 : 0;

      // Selection is an advisory snapshot, so the first page's portfolio
      // reservation is enforced again here, atomically with the run insert.
      // Without this, two concurrent selectors could both observe one
      // remaining unit and reserve 100 units each. The advisory lock is the
      // same one continuation pages use, so first and later pages share one
      // budget. Quota-free runs spend no official units and skip the check.
      const portfolioRunStrategy = ['UCB_PORTFOLIO','UCB1_EXPLORATION','COLD_START_GENERATION'].includes(String(candidate.strategy))
        || String(candidate.reason || '').startsWith('Bounded portfolio');
      if (portfolioRunStrategy && scheduledProviderUnits > 0) {
        await client.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, ['query-portfolio-budget']);
        const [portfolioQuota, portfolioUsed, portfolioRatioSetting] = await Promise.all([
          client.query(`SELECT daily_limit FROM quota_tracker WHERE id='youtube'`),
          client.query(PORTFOLIO_UNITS_SQL),
          client.query(`SELECT setting_value FROM app_settings WHERE setting_key='query_intelligence_portfolio_ratio'`),
        ]);
        const dailyQuotaUnits = Math.max(1, Number(portfolioQuota.rows[0]?.daily_limit || 10000) / 100);
        const portfolioUnitsReserved = dailyQuotaUnits * boundedPortfolioRatio(
          portfolioRatioSetting.rows[0]?.setting_value ?? process.env.QUERY_INTELLIGENCE_PORTFOLIO_RATIO ?? '0.15',
        );
        const portfolioUnitsUsed = Math.max(0, Number(portfolioUsed.rows[0]?.units || 0));
        if (!portfolioContinuationAllowed({ portfolioUnitsUsed, portfolioUnitsReserved, nextPageUnits: scheduledProviderUnits / 100 })) {
          if (canaryReservationId) {
            await releaseRetrievalCanaryReservation(canaryReservationId, 'PORTFOLIO_BUDGET_EXHAUSTED', client);
          }
          // Release the frontier allocation in this transaction, not after it
          // commits. The caller also retries the release, but a crash between
          // commit and that call must not strand a reserved decision.
          if (candidate.frontierDecisionId) {
            const { releaseAllocationDecision } = await import('./discoveryFrontierAllocator');
            if (!await releaseAllocationDecision(candidate.frontierDecisionId, 'PORTFOLIO_BUDGET_EXHAUSTED', client)) {
              throw new Error('FRONTIER_ALLOCATION_RELEASE_FAILED');
            }
          }
          await client.query(`UPDATE query_library SET reserved_at=NULL,reserved_until=NULL,reserved_by=NULL WHERE id=$1`, [candidate.query.id]);
          flushDiagnostic({ selectedQueryId: candidate.query.id, provider: { providerKey: allocatedProvider.providerKey, capability: allocatedProvider.capability, quotaDomain: allocatedProvider.costDomain }, reservationOutcome: 'SKIPPED', reservationReasonCode: 'PORTFOLIO_BUDGET_EXHAUSTED', disposition: 'SKIPPED', reasonCode: 'PORTFOLIO_BUDGET_EXHAUSTED' });
          continue;
        }
      }

      // Opt-in canary-trial initiation. The existing gate (kill switch, caps,
      // protections) stays fail-closed inside initiateCanaryTrial; a rejection
      // or error here is recorded on the run but never fails scheduling.
      // Lifecycle boundary: initiation joins THIS scheduling transaction via
      // the caller-supplied client, so a scheduling rollback rolls the trial
      // back with it — an initiated trial can never orphan on rollback.
      // Linkage boundary: a trial must represent its proposal, and proposals
      // are consumed exclusively through frontier decisions, so a request
      // without a frontier decision fails closed instead of attaching to an
      // unrelated run.
      let trialLink:
        | { trialId: string; trialKey: string; proposalId: string; quotaReserved: number; status: 'INITIATED' }
        | { proposalId: string; status: 'NOT_INITIATED'; reason: string }
        | undefined;
      if (candidate.trialRequest && typeof candidate.trialRequest.proposalId === 'string' && candidate.trialRequest.proposalId.trim()) {
        const trialProposalId = candidate.trialRequest.proposalId.trim();
        const { initiateCanaryTrial, resolveTrialLinkage, isTrialQuotaSufficient } = await import('./discoveryFrontierTrials');
        if (!candidate.frontierDecisionId) {
          trialLink = { proposalId: trialProposalId, status: 'NOT_INITIATED', reason: 'TRIAL_REQUIRES_FRONTIER_DECISION' };
        } else {
          try {
            const decisionProposal = await client.query(
              `SELECT proposal_id FROM frontier_allocation_decisions WHERE decision_id=$1`,
              [candidate.frontierDecisionId]
            );
            const linkage = resolveTrialLinkage({
              requestedProposalId: trialProposalId,
              decisionProposalId: typeof decisionProposal.rows[0]?.proposal_id === 'string' ? decisionProposal.rows[0].proposal_id : null,
            });
            if (linkage.proceed === false) throw new Error(linkage.reason);
            const maxQuota = candidate.trialRequest.maxQuota ?? 100;
            // The reservation must cover at least the first page's cost, or
            // execution could never stay within budget (reservations record
            // budgets; they must also constrain spend — see worker cap).
            if (!isTrialQuotaSufficient(maxQuota, scheduledProviderUnits)) {
              throw new Error('TRIAL_QUOTA_BELOW_FIRST_PAGE_COST');
            }
            const initiated = await initiateCanaryTrial(trialProposalId, {
              maxQuota,
              pageDepth: candidate.trialRequest.pageDepth,
              trialKey: candidate.trialRequest.trialKey,
            }, client);
            if (!initiated.trialId) throw new Error('TRIAL_INITIATION_MISSING_ID');
            trialLink = { trialId: initiated.trialId, trialKey: initiated.trialKey, proposalId: initiated.proposalId, quotaReserved: initiated.quotaReserved, status: 'INITIATED' };
          } catch (error) {
            trialLink = { proposalId: trialProposalId, status: 'NOT_INITIATED', reason: error instanceof Error ? error.message : String(error) };
          }
        }
      }
      const { resolveScheduledSearchWindow, resolveFrozenBenchmarkScheduleOrdering } = await import('./querySelectionExperiments');
      let experimentMetadata = candidate.experiment ? { selectionExperiment: candidate.experiment } : {};
      const trialMetadata = trialLink ? { trial: trialLink } : {};
      let run;
      try {
        run = await client.query(
          `INSERT INTO query_runs(query_id,country,source,selection_strategy,selection_reason,retrieval_lane,search_ordering,quota_reserved,metadata,allocation_origin,retrieval_config_key,retrieval_treatment_origin,provider_key,retrieval_surface,provider_capability,cost_domain,provider_allocation_snapshot,requested_page_depth)
           VALUES($1,$2,'automated_query',$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17) RETURNING id, scheduled_at`,
          [candidate.query.id,candidate.query.country,candidate.strategy,candidate.reason,retrievalLane,searchOrdering,scheduledProviderUnits,JSON.stringify({...(candidate.query.generation_metadata||{}),...(candidate.allocationProvenance?{creatorIntelligenceAllocation:candidate.allocationProvenance}:{}),...experimentMetadata,...trialMetadata}),origin,retrievalConfigKey,treatmentOrigin,allocatedProvider.providerKey,allocatedProvider.retrievalSurface,allocatedProvider.capability,allocatedProvider.costDomain,JSON.stringify(allocatedProvider),requestedPageDepth]
        );
      } catch (error) { await failStep('query_run_insert', error); }
      const runId = run.rows[0].id;
      // Frozen benchmark P2 path (benchmark-preregistration-v1 §3A/§6): the
      // executed window derives from the run's STORED scheduled_at —
      // PostgreSQL now() returned by the INSERT above — never an application
      // clock. The in-transaction metadata row and the in-memory envelope are
      // both overwritten with the derived bounds, so recorded and executed
      // retrieval agree exactly. Every other experiment identity skips this
      // block (resolver returns the input reference) and uses the legacy
      // envelope path byte-identically. Caller-supplied or selection-time
      // bounds never reach execution on the frozen path.
      const frozenPatched = resolveFrozenBenchmarkScheduleOrdering(
        candidate.experiment?.ordering,
        new Date(String(run.rows[0].scheduled_at))
      );
      if (candidate.experiment && frozenPatched && frozenPatched !== candidate.experiment.ordering && frozenPatched.window) {
        candidate.experiment = { ...candidate.experiment, ordering: frozenPatched };
        experimentMetadata = { selectionExperiment: candidate.experiment };
        await client.query(
          `UPDATE query_runs SET metadata = jsonb_set(jsonb_set(metadata, '{selectionExperiment,ordering,window}', $2::jsonb), '{selectionExperiment,ordering,windowApplied}', 'true'::jsonb) WHERE id = $1`,
          [runId, JSON.stringify(frozenPatched.window)]
        ).catch(async (error: unknown) => { await failStep('benchmark_window_persistence', error); });
      }
      // The job-payload window derives from the persisted ordering envelope
      // and is present only for TREATMENT arms with an applied window, so
      // recorded propensity/arm state always matches executed retrieval.
      const orderingWindow = candidate.searchWindow
        ? { ...candidate.searchWindow, lifecycleReprobe: true }
        : (candidate.experiment ? resolveScheduledSearchWindow(candidate.experiment.ordering) : undefined);
      if (orderingWindow) {
        // Persist the exact window used for this run. An orphan-resumed page
        // rebuilds its job payload from query_runs.metadata, so dropping the
        // window here would silently change a frozen experiment's retrieval.
        await client.query(
          `UPDATE query_runs SET metadata=jsonb_set(metadata,'{searchWindow}',$2::jsonb) WHERE id=$1`,
          [runId, JSON.stringify(orderingWindow)],
        ).catch(async (error: unknown) => { await failStep('benchmark_window_metadata', error); });
      }

      if (canaryReservationId) {
        const committed = await commitRetrievalCanaryReservation(canaryReservationId, runId, client);
        if (!committed) await failStep('retrieval_canary_commit', new Error(`RETRIEVAL_CANARY_COMMIT_FAILED: Reservation ${canaryReservationId} could not be committed for run ${runId}`));
      }

      // Shadow recommendation recording at scheduling boundary (zero serving authority)
      await evaluateShadowRetrievalRecommendation({
        opportunityKey: `opp:${runId}`,
        queryRunId: runId,
        neighborhoodKey: neighborhood.neighborhoodKey,
        controlConfig,
        executedConfig,
        clientOverride: client
      }).catch(err => console.warn('[RetrievalPolicyShadow] Shadow recommendation recording error:', err));

      if (candidate.frontierDecisionId && origin === 'FRONTIER_CANARY') {
        const commitRes = await client.query(
          `UPDATE frontier_allocation_decisions
           SET decision_status = 'COMMITTED',
               query_run_id = $2::uuid
           WHERE decision_id = $1::text
             AND allocation_origin = 'FRONTIER_CANARY'
             AND decision_status = 'RESERVED'
             AND (query_run_id IS NULL OR query_run_id = $2::uuid)
           RETURNING id, proposal_id`,
          [candidate.frontierDecisionId, runId]
        );
        if (!commitRes.rowCount) {
          throw new Error(`FRONTIER_ALLOCATION_COMMIT_FAILED: Decision ${candidate.frontierDecisionId} is not an active RESERVED canary decision.`);
        }
        if (shouldConsumeFrontierProposal({
          hasNeighborhoodLineage: Boolean(nativeLineage.targetNeighborhoodKey),
          proposalId: commitRes.rows[0]?.proposal_id,
        })) {
          const consumed = await client.query(
            `UPDATE frontier_discovery_proposals p SET trial_status='TRIED'
             FROM frontier_allocation_decisions d
             WHERE d.decision_id=$1 AND d.proposal_id=p.proposal_id
               AND d.decision_status='COMMITTED' AND p.trial_status='PENDING'
               AND p.proposal_family IN ('COUNTRY_NATIVE','EXTERNAL_OSINT','CREATOR_DERIVED')
               AND (p.proposal_family <> 'CREATOR_DERIVED' OR (
                 p.supporting_evidence->>'pilotArm' = 'TREATMENT'
                 AND p.supporting_evidence->>'pilotQuotaDay' = d.quota_day
                 AND p.supporting_evidence->>'pilotPolicyVersion' = $2
                 AND (p.expires_at IS NULL OR p.expires_at > now())
               ))
             RETURNING p.proposal_id`, [candidate.frontierDecisionId, ADAPTIVE_PILOT_POLICY_VERSION]
          );
          if (!consumed.rowCount) throw new Error(`FRONTIER_PROPOSAL_CONSUME_FAILED: ${candidate.frontierDecisionId}`);
        }
      }
      for (const component of queryComponents(candidate.query)) {
        try {
          await client.query(
            `INSERT INTO query_run_components(query_run_id,component_type,term,normalized_term,knowledge_tier,position)
             VALUES($1,$2,$3,$4,$5,$6) ON CONFLICT DO NOTHING`,
            [runId, component.type, component.term.trim(), component.term.normalize('NFKC').trim().toLocaleLowerCase('en'), component.tier, component.position]
          );
        } catch (error) { await failStep('query_run_component_insert', error); }
      }
      let job: any;
      try {
        job = await client.query(
        `INSERT INTO jobs(type,payload,priority,max_attempts,idempotency_key)
         VALUES('SEARCH_YOUTUBE',$1,20,3,$2) RETURNING id`,
        [JSON.stringify({
          queryRunId: runId,
          queryId: candidate.query.id,
          query: candidate.query.query,
          country: candidate.query.country,
          source: 'automated_query',
          retrievalLane,
          searchOrdering,
          retrievalConfigKey,
          retrievalTreatmentOrigin: treatmentOrigin,
          requestedPageDepth
          ,provider:allocatedProvider
          ,...(candidate.experiment ? { selectionExperiment: candidate.experiment } : {})
          ,...(trialLink ? { trial: trialLink } : {})
          ,...(orderingWindow ? { searchWindow: orderingWindow } : {})
        }), `search-run:${runId}`]
        );
      } catch (error) { await failStep('child_job_insert', error); }
      const jobId = job.rows[0].id;
      try { await client.query('UPDATE query_runs SET job_id=$2 WHERE id=$1', [runId, jobId]); }
      catch (error) { await failStep('query_run_job_linkage', error); }
      if (String(candidate.strategy || '').startsWith('LIFECYCLE_REPROBE')) {
        // Mark the in-flight reprobe so the sweep evaluates exactly this
        // run's outcome and the selector does not re-dispatch it. Inside the
        // scheduling transaction a swallowed error would abort the txn at
        // the next statement anyway — fail the step explicitly instead.
        try {
          await client.query(
            `UPDATE query_library SET lifecycle_state='REPROBE', last_reprobe_at=now(), state_changed_at=now() WHERE id=$1`,
            [candidate.query.id],
          );
        } catch (error) { await failStep('lifecycle_reprobe_mark', error); }
      }

      try {
        await appendDecisionWith(client,{eventKey:`query-run:${runId}:selected:v1`,subjectType:'QUERY_RUN',subjectId:runId,eventType:'QUERY_SELECTED',queryId:candidate.query.id,queryRunId:runId,jobId,country:candidate.query.country,retrievalLane,eventTime:new Date().toISOString(),payload:{query:candidate.query.query,selectionStrategy:candidate.strategy,selectionReason:candidate.reason,searchOrdering,quotaReserved:scheduledProviderUnits,provider:allocatedProvider,generationMode:candidate.query.generation_mode,...(candidate.allocationProvenance?{creatorIntelligenceAllocation:candidate.allocationProvenance}:{}),...experimentMetadata,...trialMetadata}});
      } catch (error) { await failStep('decision_event_persistence', error); }
      committedDiagnostics.push({
        ...candidateDiagnostic,
        selectedQueryId: candidate.query.id,
        queryRunId: runId,
        jobId,
        provider: { providerKey: allocatedProvider.providerKey, capability: allocatedProvider.capability, quotaDomain: allocatedProvider.costDomain },
        reservationOutcome: 'RESERVED',
        reservationReasonCode: 'QUERY_LIBRARY_RESERVED',
        schedulingOutcome: 'SCHEDULED',
        schedulingOperation: 'query_run_job_and_selection_commit',
        disposition: 'SCHEDULED',
        reasonCode: 'SCHEDULED',
      });
      scheduled.push({ runId, jobId, query: rowToQuery(reserved.rows[0]), retrievalLane, searchOrdering });
    }
    activeOperation = 'scheduling_commit';
    await client.query('COMMIT');
    for (const diagnostic of committedDiagnostics) {
      try { diagnosticContext?.onDiagnostic(diagnostic); }
      catch { /* diagnostics must never break committed scheduling */ }
    }

    // Observation persistence runs AFTER scheduling transaction commit.
    // Failures here cannot abort or roll back scheduled query runs or jobs.
    for (const item of scheduled) {
      try {
        const candidate = candidates.find(c => c.query.id === item.query.id);
        if (candidate) {
          const genMeta = candidate.query.generation_metadata || {};
          const observedLanguage = (genMeta.language || genMeta.locale || null) as string | null;
          await recordNeighborhoodObservation(
            null,
            { runId: item.runId, queryId: item.query.id, country: item.query.country, retrievalLane: item.retrievalLane, searchOrdering: item.searchOrdering, source: 'automated_query' },
            candidate.query,
            observedLanguage,
            candidate.query.generation_metadata?.countryNativeAllocation
              ? candidate.targetNeighborhoodDimensions
              : undefined
          );
        }
      } catch (error) {
        console.warn('[Discovery Neighborhood] Post-commit observation persistence error:', error);
      }
    }

    return scheduled;
  } catch (error) {
    const sanitized = sanitizeSchedulingError(error);
    const details = schedulingErrorDiagnostics(error);
    flushDiagnostic({ schedulingOutcome: 'FAILED', schedulingOperation: activeOperation, sanitizedErrorClass: sanitized.errorClass, errorCode: details.errorCode, errorMessageCode: details.errorMessageCode, disposition: 'FAILED', reasonCode: sanitized.reasonCode });
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

export async function recordNeighborhoodObservation(
  client: any,
  queryRun: { runId: string; queryId?: number; country: string; retrievalLane: string; searchOrdering: string; source?: string },
  queryRecord: Partial<QueryRecord> & { query: string; intent?: string; primary_term?: string; country: string },
  language?: string | null,
  authoritativeDimensions?: DiscoveryNeighborhoodDimensions
): Promise<{ neighborhoodKey: string; retrievalActionKey: string }> {
  const db = client || await getDb();
  const mapped = mapQueryRunToNeighborhood(queryRun, queryRecord, { language });
  const neighborhood = authoritativeDimensions
    ? { ...mapped.neighborhood, neighborhoodKey: createNeighborhoodKey(authoritativeDimensions), dimensions: authoritativeDimensions }
    : mapped.neighborhood;
  const lineage = { ...mapped.lineage, neighborhoodKey: neighborhood.neighborhoodKey,
    retrievalActionKey: `retrieval_action:${queryRun.runId}:${neighborhood.neighborhoodKey}` };

  await db.query(
    `INSERT INTO discovery_neighborhoods(
       neighborhood_key, neighborhood_checksum, country, language, query_intent,
       primary_term_family, retrieval_lane, search_ordering, instrument_or_theme,
       source_family, metadata, last_observed_at
     )
     VALUES($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, now())
     ON CONFLICT(neighborhood_key) DO UPDATE
     SET last_observed_at = now(),
         metadata = discovery_neighborhoods.metadata || EXCLUDED.metadata`,
    [
      neighborhood.neighborhoodKey,
      neighborhood.neighborhoodChecksum,
      neighborhood.dimensions.country,
      neighborhood.dimensions.language,
      neighborhood.dimensions.queryIntent,
      neighborhood.dimensions.primaryTermFamily,
      neighborhood.dimensions.retrievalLane,
      neighborhood.dimensions.searchOrdering,
      neighborhood.dimensions.instrumentOrTheme,
      neighborhood.dimensions.sourceFamily,
      JSON.stringify(neighborhood.metadata || {})
    ]
  );

  await db.query(
    `INSERT INTO retrieval_action_neighborhoods(
       query_run_id, query_id, neighborhood_key, retrieval_action_key, observed_at, metadata
     )
     VALUES($1, $2, $3, $4, $5, $6)
     ON CONFLICT(retrieval_action_key) DO UPDATE
     SET observed_at = EXCLUDED.observed_at,
         metadata = retrieval_action_neighborhoods.metadata || EXCLUDED.metadata`,
    [
      lineage.queryRunId,
      lineage.queryId,
      lineage.neighborhoodKey,
      lineage.retrievalActionKey,
      lineage.observedAt,
      JSON.stringify(lineage.metadata || {})
    ]
  );

  return { neighborhoodKey: neighborhood.neighborhoodKey, retrievalActionKey: lineage.retrievalActionKey };
}

export async function getNeighborhoodForQueryRun(queryRunId: string): Promise<any | null> {
  const db = await getDb();
  const res = await db.query(
    `SELECT ran.query_run_id, ran.retrieval_action_key, ran.observed_at, dn.*
     FROM retrieval_action_neighborhoods ran
     JOIN discovery_neighborhoods dn ON ran.neighborhood_key = dn.neighborhood_key
     WHERE ran.query_run_id = $1`,
    [queryRunId]
  );
  return res.rows[0] || null;
}

export async function recordNeighborhoodAnalyticsAfterRun(
  queryRunId: string,
  metrics: {
    rawResults: number;
    distinctResults: number;
    duplicateResults: number;
    knownChannels: number;
    newChannels: number;
    countryRejected: number;
    nonTrading: number;
    uncertain: number;
    needsReview: number;
    tradingConfirmed: number;
    qualityChannels: number;
    quotaUsed: number;
  }
): Promise<void> {
  try {
    const db = await getDb();
    const neighborhoodInfo = await getNeighborhoodForQueryRun(queryRunId);
    if (!neighborhoodInfo) return;

  const neighborhoodKey = neighborhoodInfo.neighborhood_key;

  const channelSightingsRes = await db.query(
    `SELECT channel_id FROM channel_sightings WHERE query_run_id = $1`,
    [queryRunId]
  );
  const currentChannelIds = channelSightingsRes.rows.map(r => r.channel_id);

  const recentRunsRes = await db.query(
    `SELECT ran.query_run_id
     FROM retrieval_action_neighborhoods ran
     WHERE ran.neighborhood_key = $1 AND ran.query_run_id <> $2
     ORDER BY ran.observed_at DESC LIMIT 5`,
    [neighborhoodKey, queryRunId]
  );
  const priorRunIds = recentRunsRes.rows.map(r => r.query_run_id);

  let previousChannelIds: string[] = [];
  let recentNeighborhoodChannelIds: string[] = [];

  if (priorRunIds.length > 0) {
    const priorSightingsRes = await db.query(
      `SELECT DISTINCT channel_id, query_run_id FROM channel_sightings WHERE query_run_id = ANY($1)`,
      [priorRunIds]
    );
    recentNeighborhoodChannelIds = [...new Set(priorSightingsRes.rows.map(r => r.channel_id))];
    previousChannelIds = priorSightingsRes.rows
      .filter(r => r.query_run_id === priorRunIds[0])
      .map(r => r.channel_id);
  }

  // Calculate actual new ∩ trading-confirmed and new ∩ quality-qualified creator counts
  const newIntersectionsRes = await db.query(
    `SELECT
       COUNT(*) FILTER (WHERE s.was_known = false AND c.trading_status = 'TRADING_CONFIRMED')::int AS relevant_new,
       COUNT(*) FILTER (WHERE s.was_known = false AND c.trading_status = 'TRADING_CONFIRMED' AND c.quality_score >= ${QUALITY_CREATOR_SCORE_THRESHOLD})::int AS quality_new
     FROM channel_sightings s
     JOIN channels c ON c.channel_id = s.channel_id
     WHERE s.query_run_id = $1`,
    [queryRunId]
  );

  const relevantNewCreatorsCount = newIntersectionsRes.rows[0]?.relevant_new || 0;
  const qualityNewCreatorsCount = newIntersectionsRes.rows[0]?.quality_new || 0;

  // Calculate per-size-band new creator and quality-new creator breakdown for this run
  const sightingsDetailRes = await db.query(
    `SELECT
       c.subscriber_count,
       (s.was_known = false AND c.trading_status = 'TRADING_CONFIRMED' AND c.quality_score >= ${QUALITY_CREATOR_SCORE_THRESHOLD}) AS is_quality_new,
       (s.was_known = false AND c.trading_status = 'TRADING_CONFIRMED') AS is_relevant_new
     FROM channel_sightings s
     JOIN channels c ON c.channel_id = s.channel_id
     WHERE s.query_run_id = $1`,
    [queryRunId]
  );

  const totalRunSightings = sightingsDetailRes.rows.length;
  const sizeBandBreakdown: Record<string, { quality_new_count: number; relevant_new_count: number; total_count: number; attributed_quota: number }> = {};
  for (const row of sightingsDetailRes.rows) {
    const band = classifyCreatorSizeBand(row.subscriber_count);
    if (!sizeBandBreakdown[band]) {
      sizeBandBreakdown[band] = { quality_new_count: 0, relevant_new_count: 0, total_count: 0, attributed_quota: 0 };
    }
    sizeBandBreakdown[band].total_count++;
    if (row.is_quality_new) sizeBandBreakdown[band].quality_new_count++;
    if (row.is_relevant_new) sizeBandBreakdown[band].relevant_new_count++;
  }

  // Attribute proportional share of actual run quota to each size band without duplicating cost
  for (const band of Object.keys(sizeBandBreakdown)) {
    const share = totalRunSightings > 0 ? sizeBandBreakdown[band].total_count / totalRunSightings : 1.0;
    sizeBandBreakdown[band].attributed_quota = Math.round(share * metrics.quotaUsed);
  }

  const obsMetadata = {
    relevant_new_count: relevantNewCreatorsCount,
    quality_new_count: qualityNewCreatorsCount,
    size_band_breakdown: sizeBandBreakdown
  };

  // Derive observation metrics using exact new-creator intersections
  const obsMetrics = deriveNeighborhoodObservationMetrics(
    {
      rawResults: metrics.rawResults,
      distinctResults: metrics.distinctResults,
      duplicateResults: metrics.duplicateResults,
      knownChannels: metrics.knownChannels,
      newChannels: metrics.newChannels
    },
    {
      relevantNewCreatorsCount,
      qualityNewCreatorsCount
    },
    currentChannelIds,
    previousChannelIds.length ? previousChannelIds : null,
    recentNeighborhoodChannelIds.length ? recentNeighborhoodChannelIds : null,
    {
      quotaConsumed: metrics.quotaUsed,
      retrievalDepth: 1,
      searchOrdering: neighborhoodInfo.search_ordering || 'RELEVANCE'
    }
  );

  // Idempotent upsert into neighborhood_observations
  await db.query(
    `INSERT INTO neighborhood_observations(
       neighborhood_key, query_run_id, total_results, duplicate_ratio, known_creator_ratio,
       new_creator_ratio, relevant_new_creator_ratio, quality_new_creator_ratio,
       jaccard_similarity, result_set_overlap, quota_consumed, retrieval_depth, search_ordering, metadata
     )
     VALUES($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)
     ON CONFLICT(query_run_id) DO UPDATE
     SET total_results = EXCLUDED.total_results,
         duplicate_ratio = EXCLUDED.duplicate_ratio,
         known_creator_ratio = EXCLUDED.known_creator_ratio,
         new_creator_ratio = EXCLUDED.new_creator_ratio,
         relevant_new_creator_ratio = EXCLUDED.relevant_new_creator_ratio,
         quality_new_creator_ratio = EXCLUDED.quality_new_creator_ratio,
         jaccard_similarity = EXCLUDED.jaccard_similarity,
         result_set_overlap = EXCLUDED.result_set_overlap,
         quota_consumed = EXCLUDED.quota_consumed,
         retrieval_depth = EXCLUDED.retrieval_depth,
         search_ordering = EXCLUDED.search_ordering,
         metadata = neighborhood_observations.metadata || EXCLUDED.metadata,
         observed_at = now()`,
    [
      neighborhoodKey,
      queryRunId,
      obsMetrics.totalResults,
      obsMetrics.duplicateRatio,
      obsMetrics.knownCreatorRatio,
      obsMetrics.newCreatorRatio,
      obsMetrics.relevantNewCreatorRatio,
      obsMetrics.qualityNewCreatorRatio,
      obsMetrics.jaccardSimilarity,
      obsMetrics.resultSetOverlap,
      obsMetrics.quotaConsumed,
      obsMetrics.retrievalDepth,
      obsMetrics.searchOrdering,
      JSON.stringify(obsMetadata)
    ]
  );

  // Calculate PREDICTIVE expected value based strictly on prior neighborhood observations before current run
  const priorObsRes = await db.query(
    `SELECT
       COALESCE(AVG(relevant_new_creator_ratio), 0)::float AS prior_relevant_ratio,
       COALESCE(AVG(quality_new_creator_ratio), 0)::float AS prior_quality_ratio,
       COALESCE(AVG(result_set_overlap), 0)::float AS prior_avg_overlap,
       COUNT(*)::int AS prior_count
     FROM neighborhood_observations
     WHERE neighborhood_key = $1 AND query_run_id <> $2`,
    [neighborhoodKey, queryRunId]
  );

  const expectedVal = calculateExpectedMarginalValue({
    priorRelevantNewRatio: priorObsRes.rows[0]?.prior_relevant_ratio || 0,
    priorQualityNewRatio: priorObsRes.rows[0]?.prior_quality_ratio || 0,
    priorAverageOverlap: priorObsRes.rows[0]?.prior_avg_overlap || 0,
    priorExecutionsCount: priorObsRes.rows[0]?.prior_count || 0
  }, metrics.quotaUsed);

  // Calculate OBSERVED marginal value from completed current run outcomes
  const observedVal = calculateObservedMarginalValue({
    relevantNewCreators: relevantNewCreatorsCount,
    qualityNewCreators: qualityNewCreatorsCount,
    coverageGain: obsMetrics.newCreatorRatio,
    informationGain: obsMetrics.qualityNewCreatorRatio,
    frontierExpansionGain: Math.max(0, 1.0 - (obsMetrics.resultSetOverlap || 0)),
    uncertaintyReduction: 0.0, // no fabricated positive default
    providerQuotaCost: metrics.quotaUsed,
    reviewUnitsCost: 0,
    redundancyRatio: obsMetrics.resultSetOverlap || 0
  });

  // Idempotent upsert into neighborhood_marginal_values
  await db.query(
    `INSERT INTO neighborhood_marginal_values(
       neighborhood_key, query_run_id, expected_marginal_value, observed_marginal_value,
       coverage_gain, information_gain, frontier_expansion_gain, uncertainty_reduction,
       quota_cost, review_cost, redundancy_penalty
     )
     VALUES($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
     ON CONFLICT(query_run_id) DO UPDATE
     SET expected_marginal_value = EXCLUDED.expected_marginal_value,
         observed_marginal_value = EXCLUDED.observed_marginal_value,
         coverage_gain = EXCLUDED.coverage_gain,
         information_gain = EXCLUDED.information_gain,
         frontier_expansion_gain = EXCLUDED.frontier_expansion_gain,
         uncertainty_reduction = EXCLUDED.uncertainty_reduction,
         quota_cost = EXCLUDED.quota_cost,
         review_cost = EXCLUDED.review_cost,
         redundancy_penalty = EXCLUDED.redundancy_penalty,
         calculated_at = now()`,
    [
      neighborhoodKey,
      queryRunId,
      expectedVal,
      observedVal.totalValue,
      observedVal.coverageGain,
      observedVal.informationGain,
      observedVal.frontierExpansionGain,
      observedVal.uncertaintyReduction,
      metrics.quotaUsed,
      0,
      observedVal.redundancyPenalty
    ]
  );

  // Update multi-dimensional segmented health diagnostics for all active dimensions in the run
  const activeSegments: Array<{ type: SegmentType; key: string | null }> = [
    { type: 'COUNTRY', key: neighborhoodInfo.country || null },
    { type: 'LANGUAGE', key: neighborhoodInfo.language && neighborhoodInfo.language !== 'none' ? neighborhoodInfo.language : null },
    { type: 'INTENT', key: neighborhoodInfo.query_intent || null },
    { type: 'INSTRUMENT', key: neighborhoodInfo.instrument_or_theme && neighborhoodInfo.instrument_or_theme !== 'none' ? neighborhoodInfo.instrument_or_theme : null },
    { type: 'SOURCE', key: neighborhoodInfo.source_family || null },
    { type: 'ORDERING', key: neighborhoodInfo.search_ordering || null },
    { type: 'NEIGHBORHOOD', key: neighborhoodKey }
  ];

  // Also include creator-size bands observed in new channel sightings
  const subscriberRes = await db.query(
    `SELECT c.subscriber_count
     FROM channel_sightings s
     JOIN channels c ON c.channel_id = s.channel_id
     WHERE s.query_run_id = $1`,
    [queryRunId]
  );
  const observedBands = new Set<string>(subscriberRes.rows.map(r => classifyCreatorSizeBand(r.subscriber_count)));
  for (const band of observedBands) {
    activeSegments.push({ type: 'CREATOR_SIZE', key: band });
  }

  for (const seg of activeSegments) {
    if (!seg.key) continue;

    // Aggregate bounded historical window (past 30 days) for this segment
    const windowRes = seg.type === 'CREATOR_SIZE'
      ? await db.query(
          `SELECT
             COUNT(DISTINCT no.query_run_id)::int AS total_executions,
             COALESCE(SUM((no.metadata->'size_band_breakdown'->$1::text->>'attributed_quota')::int), 0)::int AS total_quota,
             COALESCE(SUM((no.metadata->'size_band_breakdown'->$1::text->>'quality_new_count')::int), 0)::int AS valuable_new,
             COALESCE(AVG(no.result_set_overlap), 0)::float AS avg_overlap,
             ARRAY_AGG(DISTINCT dn.source_family) AS sources
           FROM neighborhood_observations no
           JOIN discovery_neighborhoods dn ON dn.neighborhood_key = no.neighborhood_key
           WHERE no.observed_at >= now() - interval '30 days'
             AND (no.metadata->'size_band_breakdown'->$1::text) IS NOT NULL`,
          [seg.key]
        )
      : await db.query(
          `SELECT
             COUNT(DISTINCT no.query_run_id)::int AS total_executions,
             COALESCE(SUM(no.quota_consumed), 0)::int AS total_quota,
             COALESCE(SUM((no.metadata->>'quality_new_count')::int), 0)::int AS valuable_new,
             COALESCE(AVG(no.result_set_overlap), 0)::float AS avg_overlap,
             ARRAY_AGG(DISTINCT dn.source_family) AS sources
           FROM neighborhood_observations no
           JOIN discovery_neighborhoods dn ON dn.neighborhood_key = no.neighborhood_key
           WHERE no.observed_at >= now() - interval '30 days'
             AND (
               ($1::text = 'COUNTRY' AND dn.country = $2::text) OR
               ($1::text = 'LANGUAGE' AND dn.language = $2::text) OR
               ($1::text = 'INTENT' AND dn.query_intent = $2::text) OR
               ($1::text = 'INSTRUMENT' AND dn.instrument_or_theme = $2::text) OR
               ($1::text = 'SOURCE' AND dn.source_family = $2::text) OR
               ($1::text = 'ORDERING' AND dn.search_ordering = $2::text) OR
               ($1::text = 'NEIGHBORHOOD' AND dn.neighborhood_key = $2::text)
             )`,
          [seg.type, seg.key]
        );

    const historyRow = windowRes.rows[0];
    const totalExecutions = Math.max(1, historyRow?.total_executions ?? 1);
    const fallbackQuota = seg.type === 'CREATOR_SIZE' && sizeBandBreakdown[seg.key]
      ? sizeBandBreakdown[seg.key].attributed_quota
      : metrics.quotaUsed;
    const totalQuota = Math.max(1, historyRow?.total_quota ?? fallbackQuota);
    const fallbackValuableNew = seg.type === 'CREATOR_SIZE' && sizeBandBreakdown[seg.key]
      ? sizeBandBreakdown[seg.key].quality_new_count
      : qualityNewCreatorsCount;
    const valuableNew = historyRow?.valuable_new ?? fallbackValuableNew;
    const sources = Array.isArray(historyRow?.sources) ? historyRow.sources.filter(Boolean) : [neighborhoodInfo.source_family || 'automated_query'];

    const health = calculateSegmentHealthFromHistory({
      segmentType: seg.type,
      segmentKey: seg.key,
      totalExecutions,
      totalQuotaConsumed: totalQuota,
      valuableNewCreators: valuableNew,
      totalNewCreators: metrics.newChannels,
      totalDistinctCreators: metrics.distinctResults,
      uniqueSources: sources,
      averageOverlap: historyRow?.avg_overlap || 0,
      underexploredQuotaConsumed: Math.round(totalQuota * Math.max(0, 1.0 - (historyRow?.avg_overlap || 0)))
    });

    await db.query(
      `INSERT INTO neighborhood_health_diagnostics(
         segment_type, segment_key, valuable_new_creators, quota_consumed,
         yield_per_1000_quota, saturation_score, frontier_expansion_rate,
         underexplored_quota_percent, provenance_diversity, coverage_gap_identified
       )
       VALUES($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
       ON CONFLICT(segment_type, segment_key) DO UPDATE
       SET valuable_new_creators = EXCLUDED.valuable_new_creators,
           quota_consumed = EXCLUDED.quota_consumed,
           yield_per_1000_quota = EXCLUDED.yield_per_1000_quota,
           saturation_score = EXCLUDED.saturation_score,
           frontier_expansion_rate = EXCLUDED.frontier_expansion_rate,
           underexplored_quota_percent = EXCLUDED.underexplored_quota_percent,
           provenance_diversity = EXCLUDED.provenance_diversity,
           coverage_gap_identified = EXCLUDED.coverage_gap_identified,
           calculated_at = now()`,
      [
        health.segmentType,
        health.segmentKey,
        health.valuableNewCreators,
        health.quotaConsumed,
        health.yieldPer1000Quota,
        health.saturationScore,
        health.frontierExpansionRate,
        health.underexploredQuotaPercent,
        health.provenanceDiversity,
        health.coverageGapIdentified
      ]
    );
  }

  // Phase 5: Shadow update of neighborhood frontier state
  await updateNeighborhoodFrontierStatePostRun(neighborhoodKey).catch(error =>
    console.warn('[Neighborhood Analytics] Failed to update frontier state:', error instanceof Error ? error.message : error)
  );
  } catch (error) {
    console.warn('[Neighborhood Analytics] Failed to record observation analytics:', error instanceof Error ? error.message : error);
  }
}

export async function getNeighborhoodByKey(neighborhoodKey: string): Promise<any | null> {
  const db = await getDb();
  const res = await db.query(
    `SELECT * FROM discovery_neighborhoods WHERE neighborhood_key = $1`,
    [neighborhoodKey]
  );
  return res.rows[0] || null;
}

export async function getQueryById(queryId: number): Promise<QueryRecord | null> {
  const db = await getDb();
  const res = await db.query('SELECT * FROM query_library WHERE id=$1', [queryId]);
  return res.rows[0] ? rowToQuery(res.rows[0]) : null;
}

export async function startQueryRun(runId: string): Promise<boolean> {
  const db = await getDb();
  const started = await db.query(`UPDATE query_runs
    SET status='RUNNING',started_at=COALESCE(started_at,now())
    WHERE id=$1 AND status IN ('SCHEDULED','RETRYING')
    RETURNING status`, [runId]);
  if (started.rowCount) {
    await db.query(`UPDATE quota_reservations SET expires_at=now()+interval '20 minutes' WHERE operation_type='SEARCH_YOUTUBE' AND operation_id=$1 AND status='RESERVED'`, [runId]);
    return true;
  }
  const current = await db.query(`SELECT status FROM query_runs WHERE id=$1`, [runId]);
  if (!current.rowCount) throw new Error('QUERY_RUN_NOT_FOUND');
  const status = String(current.rows[0].status);
  if (status === 'RUNNING') return true;
  if (status === 'COMPLETED' || status === 'FAILED') return false;
  throw new Error(`QUERY_RUN_INVALID_START_STATE:${status}`);
}

async function attributeCompletedCountryNativeRun(client: EventClient, runId: string, metrics: {
  rawResults: number; distinctResults: number; newChannels: number; tradingConfirmed: number;
  qualityChannels: number; quotaUsed: number;
}): Promise<void> {
  const lineage = await client.query(
    `SELECT d.decision_id, d.proposal_id, d.coverage_gain, r.query_id, r.country,
            d.proposal_evidence_snapshot
     FROM frontier_allocation_decisions d
     JOIN query_runs r ON r.id=d.query_run_id
     WHERE d.query_run_id=$1
       AND d.allocation_origin='FRONTIER_CANARY'
       AND d.decision_status='COMMITTED'
       AND d.proposal_evidence_snapshot->>'proposalFamily'='COUNTRY_NATIVE'
     ORDER BY d.created_at, d.decision_id
     LIMIT 1`,
    [runId]
  );
  if (!lineage.rowCount) return;
  const row = lineage.rows[0];
  const snapshot = typeof row.proposal_evidence_snapshot === 'string' ? JSON.parse(row.proposal_evidence_snapshot) : row.proposal_evidence_snapshot || {};
  const evidence = snapshot.supportingEvidence || {};
  const canonicalTermId = Number(evidence.canonicalTermId);
  const nativeEvidenceStatus = String(evidence.nativeEvidenceStatus || '');
  const sourceProvenanceFamily = String(evidence.sourceProvenanceFamily || '');
  if ((nativeEvidenceStatus === 'NATIVE_OBSERVED' && (!Number.isSafeInteger(canonicalTermId) || canonicalTermId <= 0)) ||
      !['NATIVE_OBSERVED', 'BOOTSTRAP_SEED', 'TRANSLATED_SEED'].includes(nativeEvidenceStatus) ||
      !['CREATOR_METADATA', 'STRUCTURED_LOCAL_ENTITY', 'COUNTRY_VOCABULARY', 'STATIC_BOOTSTRAP', 'TRANSLATED_QUERY'].includes(sourceProvenanceFamily)) return;

  const exact = await client.query(
    `SELECT
       COUNT(DISTINCT s.channel_id) FILTER (
         WHERE s.persisted AND NOT s.was_known
           AND s.funnel_outcome IN ('TRADING_CONFIRMED','NEEDS_REVIEW')
       )::int AS relevant_new_creators,
       COUNT(DISTINCT s.channel_id) FILTER (
         WHERE s.persisted AND NOT s.was_known
           AND s.funnel_outcome='TRADING_CONFIRMED' AND c.quality_score>=${QUALITY_CREATOR_SCORE_THRESHOLD}
       )::int AS quality_new_creators
     FROM channel_sightings s
     LEFT JOIN channels c ON c.channel_id=s.channel_id
     WHERE s.query_run_id=$1`,
    [runId]
  );
  const observed = exact.rows[0] || {};
  const { attributeCountryNativePerformance } = await import('./countryNativeIntelligence');
  await attributeCountryNativePerformance({
    attributionKey: `country-native:${runId}:${row.proposal_id}:v1`,
    canonicalTermId: Number.isSafeInteger(canonicalTermId) && canonicalTermId > 0 ? canonicalTermId : null,
    proposalId: row.proposal_id,
    allocationDecisionId: row.decision_id,
    queryId: Number(row.query_id),
    queryRunId: runId,
    country: row.country,
    nativeEvidenceStatus: nativeEvidenceStatus as NativeEvidenceStatus,
    sourceProvenanceFamily: sourceProvenanceFamily as SourceProvenanceFamily,
    isCodeSwitched: Boolean(evidence.isCodeSwitched),
    structuredEntityMatched: Boolean(evidence.structuredEntityMatched),
    rawResults: metrics.rawResults,
    uniqueCreators: metrics.distinctResults,
    newCreators: metrics.newChannels,
    relevantNewCreators: Number(observed.relevant_new_creators || 0),
    qualityCreators: Number(observed.quality_new_creators || 0),
    confirmedTradingCreators: metrics.tradingConfirmed,
    quotaConsumed: metrics.quotaUsed,
    yieldScore: metrics.distinctResults > 0 ? metrics.newChannels / metrics.distinctResults : 0,
    coverageExpansionGain: metrics.distinctResults > 0 ? metrics.newChannels / metrics.distinctResults : 0
  }, client);
}

async function attributeCompletedExternalOsintRun(client: EventClient, runId: string, metrics: {
  rawResults: number; distinctResults: number; newChannels: number; tradingConfirmed: number;
  qualityChannels: number; countryRejected: number; quotaUsed: number;
}): Promise<void> {
  const lineage = await client.query(
    `SELECT d.decision_id
     FROM frontier_allocation_decisions d
     WHERE d.query_run_id=$1 AND d.allocation_origin='FRONTIER_CANARY'
       AND d.decision_status='COMMITTED'
       AND d.proposal_evidence_snapshot->>'proposalFamily'='EXTERNAL_OSINT'
     ORDER BY d.created_at,d.decision_id LIMIT 1`, [runId]
  );
  if (!lineage.rowCount) return;
  const exact = await client.query(
    `SELECT COUNT(DISTINCT s.channel_id) FILTER (
       WHERE s.persisted AND NOT s.was_known
         AND s.funnel_outcome IN ('TRADING_CONFIRMED','NEEDS_REVIEW'))::int relevant_new_creators,
       COUNT(DISTINCT s.channel_id) FILTER (
       WHERE s.persisted AND NOT s.was_known AND s.funnel_outcome='TRADING_CONFIRMED'
         AND c.quality_score>=${QUALITY_CREATOR_SCORE_THRESHOLD})::int quality_new_creators
     FROM channel_sightings s LEFT JOIN channels c ON c.channel_id=s.channel_id
     WHERE s.query_run_id=$1`, [runId]
  );
  const observed = exact.rows[0] || {};
  const { attributeExternalOsintOutcome } = await import('./externalOsint');
  await attributeExternalOsintOutcome({
    decisionId: lineage.rows[0].decision_id,
    queryRunId: runId,
    quotaConsumed: metrics.quotaUsed,
    rawResults: metrics.rawResults,
    distinctCreators: metrics.distinctResults,
    newCreators: metrics.newChannels,
    relevantNewCreators: Number(observed.relevant_new_creators || 0),
    qualityNewCreators: Number(observed.quality_new_creators || 0),
    confirmedCreators: metrics.tradingConfirmed,
    wrongCountryResults: metrics.countryRejected,
    coverageExpansion: metrics.distinctResults > 0 ? metrics.newChannels / metrics.distinctResults : 0
  }, client);
}

export async function completeQueryRun(runId: string, metrics: {
  rawResults: number;
  distinctResults: number;
  duplicateResults: number;
  knownChannels: number;
  newChannels: number;
  /** Optional scope-weighted fresh count; absent means unknown scope (neutral). */
  inScopeNewChannels?: number;
  countryRejected: number;
  nonTrading: number;
  uncertain: number;
  needsReview: number;
  tradingConfirmed: number;
  /** Observations whose classification job is still queued; never a verdict. */
  classificationPending?: number;
  /** Exact fresh ∩ trading-confirmed count; absent on legacy callers. */
  freshTradingConfirmed?: number;
  uniqueChannels: number;
  qualityChannels: number;
  communitiesDiscovered: number;
  quotaUsed: number;
  providerCostUsd?: number;
  providerRequestsAttempted?: number;
  providerRequestsSucceeded?: number;
  providerRequestsFailed?: number;
  providerRateLimited?: number;
  providerPagesRetrieved?: number;
  averageQualityScore?: number;
  performanceScore?: number;
  newCollection?: 'PROVEN' | 'EXPERIMENTAL' | 'REJECTED';
  providerRunOutcome?: ProviderRunOutcome;
  /**
   * Opt-in canary-trial linkage (trialId recorded on the job payload at
   * schedule time). Absent means no trial completion runs for this run.
   */
  trialCompletion?: { trialId: string };
  /**
   * Worker wall-time split (observability only): quota-wait vs retrieval vs
   * per-channel processing vs total worker time. Persisted inside
   * performance_details via the metrics JSON; never affects scoring.
   */
  /** Observability only: quota-wait vs retrieval vs per-channel processing vs total worker time. */
  latencyBreakdownMs?: { workerTotalMs: number; quotaWaitMs: number; retrievalMs: number; channelProcessingMs: number; phases?: Record<string, number> };
  /** Post-retrieval consistency hold, persisted atomically with completion. */
  queryHold?: { hold?: boolean } | null;
}): Promise<void> {
  const db = await getDb();
  const client = await db.connect();
  try {
    await client.query('BEGIN');
    const run = await client.query(
      `UPDATE query_runs SET status='COMPLETED',continuation_status='COMPLETE',raw_results=$2,distinct_results=$3,duplicate_results=$4,
       known_channels=$5,new_channels=$6,country_rejected=$7,non_trading=$8,uncertain=$9,needs_review=$10,
       trading_confirmed=$11,unique_channels=$12,quality_channels=$13,communities_discovered=$14,quota_used=$15,
       provider_cost_usd=COALESCE($16,provider_cost_usd),
       provider_requests_attempted=CASE WHEN provider_key='youtube-search' THEN (SELECT COUNT(*)::int FROM provider_call_events e WHERE e.run_id=$1::text AND e.provider='youtube' AND e.operation='search') ELSE COALESCE($17,provider_requests_attempted) END,
       provider_requests_succeeded=CASE WHEN provider_key='youtube-search' THEN (SELECT COUNT(*)::int FROM provider_call_events e WHERE e.run_id=$1::text AND e.provider='youtube' AND e.operation='search' AND e.status='SUCCESS') ELSE COALESCE($18,provider_requests_succeeded) END,
       provider_requests_failed=CASE WHEN provider_key='youtube-search' THEN (SELECT COUNT(*)::int FROM provider_call_events e WHERE e.run_id=$1::text AND e.provider='youtube' AND e.operation='search' AND e.status NOT IN ('SUCCESS','RATE_LIMITED')) ELSE COALESCE($19,provider_requests_failed) END,
       provider_rate_limited=CASE WHEN provider_key='youtube-search' THEN (SELECT COUNT(*)::int FROM provider_call_events e WHERE e.run_id=$1::text AND e.provider='youtube' AND e.operation='search' AND e.status='RATE_LIMITED') ELSE COALESCE($20,provider_rate_limited) END,
       provider_pages_retrieved=CASE WHEN provider_key='youtube-search' THEN (SELECT COUNT(*)::int FROM provider_call_events e WHERE e.run_id=$1::text AND e.provider='youtube' AND e.operation='search' AND e.status='SUCCESS') ELSE COALESCE($21,provider_pages_retrieved) END,
       performance_details=$22,completed_at=now() WHERE id=$1 AND status NOT IN ('COMPLETED','FAILED')
       AND (provider_key IS NULL OR provider_key <> 'youtube-search' OR EXISTS (
         SELECT 1 FROM provider_call_events e
         WHERE e.run_id=$1::text AND e.provider='youtube' AND e.operation='search' AND e.status='SUCCESS'
       )) RETURNING query_id`,
      [runId, metrics.rawResults, metrics.distinctResults, metrics.duplicateResults, metrics.knownChannels,
       metrics.newChannels, metrics.countryRejected, metrics.nonTrading, metrics.uncertain, metrics.needsReview,
       metrics.tradingConfirmed, metrics.uniqueChannels, metrics.qualityChannels, metrics.communitiesDiscovered,
       metrics.quotaUsed, metrics.providerCostUsd ?? null, metrics.providerRequestsAttempted ?? null,
       metrics.providerRequestsSucceeded ?? null, metrics.providerRequestsFailed ?? null, metrics.providerRateLimited ?? null,
       metrics.providerPagesRetrieved ?? null, JSON.stringify(metrics)]
    );
    if (!run.rowCount) {
      const state = await client.query(`SELECT status FROM query_runs WHERE id=$1`, [runId]);
      if (!state.rowCount) throw new Error('QUERY_RUN_NOT_FOUND');
      const status = String(state.rows[0].status);
      if (status === 'COMPLETED' || status === 'FAILED') {
        await client.query('COMMIT');
        return;
      }
      throw new Error('QUERY_RUN_COMPLETION_REQUIRES_SUCCESSFUL_PROVIDER_ATTEMPT');
    }
    if (run.rowCount) await client.query(`UPDATE query_run_components SET performance_details=$2 WHERE query_run_id=$1`, [runId, JSON.stringify(metrics)]);
    if (run.rowCount) {
      await client.query(
        `UPDATE query_library SET reserved_at=NULL,reserved_until=NULL,reserved_by=NULL,
         next_eligible_at=NULL
         WHERE id=$1`, [run.rows[0].query_id]
      );
    }
    if(run.rowCount){
      const context=await client.query(`SELECT qr.country,qr.retrieval_lane,qr.search_ordering,qr.job_id,qr.completed_at,q.* FROM query_runs qr JOIN query_library q ON q.id=qr.query_id WHERE qr.id=$1`,[runId]);
      const row=context.rows[0];
      await appendOutcomeWith(client,{eventKey:`query-run:${runId}:funnel:v1`,subjectType:'QUERY_RUN',subjectId:runId,eventType:'QUERY_FUNNEL_RECORDED',verificationStatus:'PROVISIONAL',sourceEventKey:`query-run:${runId}:selected:v1`,queryId:run.rows[0].query_id,queryRunId:runId,jobId:row.job_id,country:row.country,retrievalLane:row.retrieval_lane,eventTime:iso(row.completed_at)!,payload:{...metrics}});
      await attributeCompletedCountryNativeRun(client,runId,metrics);
      await attributeCompletedExternalOsintRun(client,runId,metrics);
      // Q5 reward truth is result-level, not a page-local or cumulative
      // counter: globally new (never seen before), persisted, confirmed
      // creators attributed to this run, plus the quality subset.
      const sightingTruth = await client.query(
        `SELECT COUNT(DISTINCT s.channel_id) FILTER (
           WHERE s.persisted AND NOT s.was_known AND s.country_outcome IN ('CONFIRMED','LIKELY') AND s.funnel_outcome='TRADING_CONFIRMED')::int AS confirmed_new,
         COUNT(DISTINCT s.channel_id) FILTER (
           WHERE s.persisted AND NOT s.was_known AND s.country_outcome IN ('CONFIRMED','LIKELY') AND s.funnel_outcome='TRADING_CONFIRMED'
             AND c.quality_score>=${QUALITY_CREATOR_SCORE_THRESHOLD})::int AS quality_new,
         COUNT(DISTINCT s.channel_id) FILTER (
           WHERE s.persisted AND s.country_outcome IN ('CONFIRMED','LIKELY'))::int AS target_market_confirmed
         FROM channel_sightings s LEFT JOIN channels c ON c.channel_id=s.channel_id
         WHERE s.query_run_id=$1`, [runId]
      );
      const newConfirmedCreators = Number(sightingTruth.rows[0]?.confirmed_new || 0);
      const newQualityCreators = Number(sightingTruth.rows[0]?.quality_new || 0);
      const qualityVector = buildQueryQualityVector({
        rawResults: metrics.rawResults,
        distinctResults: metrics.distinctResults,
        duplicateResults: metrics.duplicateResults,
        knownChannels: metrics.knownChannels,
        newChannels: metrics.newChannels,
        newConfirmedCreators,
        newQualityCreators,
        countryRejected: metrics.countryRejected,
        tradingConfirmed: metrics.tradingConfirmed,
        qualityChannels: metrics.qualityChannels,
        quotaUsed: metrics.quotaUsed,
        // A rate-limited-only recovered run is degraded too: it paid for a
        // provider failure and must not become an eligible reward sample.
        providerDegraded: (metrics.providerRequestsFailed || 0) > 0
          || (metrics.providerRateLimited || 0) > 0
          || (!!metrics.providerRunOutcome && !/^SUCCESS(?:_|$)/.test(String(metrics.providerRunOutcome))),
        failed: false,
        // Target-market precision uses the explicit membership allow-list
        // (CONFIRMED/LIKELY), matching the reward contract. UNKNOWN/UNCERTAIN
        // results are not silently promoted to confirmed, so a run whose
        // creators all have unknown countries reports 0% rather than 100%.
        targetMarketConfirmed: Number(sightingTruth.rows[0]?.target_market_confirmed || 0),
        languageMatchedConfirmed: null,
      });
      const generationMetadata = parseGenerationMetadata(row.generation_metadata);
      const admission = generationMetadata.queryAdmission as QueryAdmission | undefined;
      const attribution = buildAttribution({
        termSense: String(row.primary_term || row.query || row.query_id || ''),
        relation: String(generationMetadata.queryTemplate || 'SURFACE'),
        compositionFamily: admission?.compositionFamily || 'family:UNKNOWN',
        surface: String(row.query || ''),
        country: String(row.country || ''),
        market: admission?.market || 'UNKNOWN',
        language: admission?.language || 'und',
        vector: qualityVector,
      });
      const attributionMetrics: QueryFunnelMetrics & { qualityVector: typeof qualityVector; attribution: typeof attribution } = {
        rawResults: metrics.rawResults, distinctResults: metrics.distinctResults, duplicateResults: metrics.duplicateResults,
        knownChannels: metrics.knownChannels, newChannels: metrics.newChannels, inScopeNewChannels: metrics.inScopeNewChannels, countryRejected: metrics.countryRejected,
        nonTrading: metrics.nonTrading, uncertain: metrics.uncertain, needsReview: metrics.needsReview,
        tradingConfirmed: metrics.tradingConfirmed,
        classificationPending: metrics.classificationPending,
        freshTradingConfirmed: metrics.freshTradingConfirmed ?? 0,
        qualityChannels: metrics.qualityChannels,
        communitiesDiscovered: metrics.communitiesDiscovered, averageQualityScore: metrics.averageQualityScore || 0,
        noveltyRatio: metrics.distinctResults ? metrics.newChannels / metrics.distinctResults : 0,
        countryPrecision: (() => {
          const evaluatedCountry = Math.max(0, metrics.distinctResults - (metrics.classificationPending || 0));
          return evaluatedCountry ? (evaluatedCountry - metrics.countryRejected) / evaluatedCountry : 1;
        })(),
        tradingPrecision: (metrics.nonTrading + metrics.uncertain + metrics.needsReview + metrics.tradingConfirmed) ? metrics.tradingConfirmed / (metrics.nonTrading + metrics.uncertain + metrics.needsReview + metrics.tradingConfirmed) : 0,
        performanceScore: metrics.performanceScore || 0,
        qualityVector,
        attribution,
      };
      const marker = await client.query(`INSERT INTO query_run_accounting_attributions(query_run_id,query_id,attribution_version,performance_score,metrics) VALUES($1,$2,'query-run-accounting-v1',$3,$4) ON CONFLICT(query_run_id) DO NOTHING RETURNING query_run_id`, [runId, run.rows[0].query_id, metrics.performanceScore || 0, JSON.stringify(attributionMetrics)]);
      if (marker.rowCount) {
        await client.query(`UPDATE query_library SET times_executed=times_executed+1,last_executed=now(),total_channels_found=total_channels_found+$1,unique_channels_found=unique_channels_found+$2,quality_channels_found=quality_channels_found+$3,community_channels_found=community_channels_found+$4,avg_quality_score=ROUND(((avg_quality_score*times_executed)+$5)/(times_executed+1)),performance_score=$6,lifecycle_state=CASE WHEN lifecycle_state='NEVER_RUN' THEN 'EXPLORING' ELSE lifecycle_state END,state_changed_at=CASE WHEN lifecycle_state='NEVER_RUN' THEN now() ELSE state_changed_at END,collection=CASE WHEN collection='REJECTED' AND (COALESCE(generation_metadata,'{}'::jsonb) ? 'queryHold' OR COALESCE(generation_metadata,'{}'::jsonb) ? 'extractedQueryPaused') THEN collection ELSE COALESCE($7,collection) END WHERE id=$8`, [metrics.distinctResults, metrics.newChannels, metrics.qualityChannels, metrics.communitiesDiscovered, metrics.averageQualityScore || 0, metrics.performanceScore || 0, metrics.newCollection || null, run.rows[0].query_id]);
        await client.query(`INSERT INTO query_execution_logs(query_run_id,query_id,query,country,executed_at,channels_discovered,unique_new_channels,quality_creators_discovered,communities_discovered,cycle_quality_score,logs) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) ON CONFLICT(query_run_id) WHERE query_run_id IS NOT NULL DO NOTHING`, [runId, run.rows[0].query_id, row.query, row.country, iso(row.completed_at)!, metrics.distinctResults, metrics.newChannels, metrics.qualityChannels, metrics.communitiesDiscovered, metrics.performanceScore || 0, JSON.stringify([`Durable autonomous ${row.retrieval_lane} lane run ${runId} completed via linked query-run accounting.`])]);
        await attributeTerminologyPerformance(rowToQuery(row), attributionMetrics, metrics.quotaUsed, row.retrieval_lane, row.search_ordering, client);
      }
    }
    if (run.rowCount) await client.query(
      `UPDATE quota_reservations SET status='CONSUMED',consumed_at=now()
       WHERE operation_type='SEARCH_YOUTUBE' AND operation_id=$1 AND status='RESERVED'`, [runId]
    );
    // Frontier consumption attributes by run linkage, not by provider
    // equality: same-provider runs always match, and the documented
    // DATE-ordering retarget (frontier decision keeps its immutable
    // youtube-innertube identity while the run executes/consumes as official
    // youtube-search) must also attribute — otherwise retargeted consumption
    // is silently dropped (under-count). Every other provider mismatch still
    // attributes nothing. Mirrors frontierCompletionMatchesRun in
    // providerAwareRetrieval.ts; keep the two in sync.
    if(run.rowCount)await client.query(`UPDATE frontier_allocation_decisions
      SET quota_consumed=$2::int,provider_consumed_amount=$3::bigint
      WHERE query_run_id=$1 AND decision_status='COMMITTED' AND (provider_key=(SELECT provider_key FROM query_runs WHERE id=$1) OR (provider_key='youtube-innertube' AND (SELECT provider_key FROM query_runs WHERE id=$1)='youtube-search'))`,[runId,metrics.quotaUsed,metrics.quotaUsed]);
    await client.query('COMMIT');

    // Await post-commit best-effort observation analytics (Phases 2-4).
    // Any analytics error is caught inside recordNeighborhoodAnalyticsAfterRun,
    // ensuring analytics failures never roll back or abort completed runs.
    if (run.rowCount) await recordNeighborhoodAnalyticsAfterRun(runId, metrics);
    // Phase 12 is observation-only. Failure must never interrupt autonomous
    // discovery or change the authoritative completion transaction.
    {
      const { captureCompletedRunObservation } = await import('./discoveryTrustEvaluation');
      await captureCompletedRunObservation(runId).catch(error => console.warn('[DiscoveryTrustEvaluation] Observation capture failed:', error));
    }
    // Opt-in canary-trial completion. Best-effort like the observation
    // capture above: trial failures never roll back or abort completed runs.
    if (run.rowCount && metrics.trialCompletion?.trialId) {
      const { completeFrontierTrialForRun } = await import('./discoveryFrontierTrials');
      await completeFrontierTrialForRun(metrics.trialCompletion.trialId, runId, {
        rawResults: metrics.rawResults,
        distinctResults: metrics.distinctResults,
        knownChannels: metrics.knownChannels,
        newChannels: metrics.newChannels,
        tradingConfirmed: metrics.tradingConfirmed,
        qualityChannels: metrics.qualityChannels,
        quotaUsed: metrics.quotaUsed,
      }).catch(error => console.warn('[FrontierTrials] Trial completion failed:', error));
    }
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

export interface QueryRunSighting {
  channelId: string;
  resultRank: number;
  searchLane?: string;
  pageNumber?: number;
  wasKnown: boolean;
  persisted: boolean;
  countryOutcome: string;
  tradingOutcome: string;
  funnelOutcome: string;
  metadata?: Record<string, unknown>;
}

/** Rollback switch for Stage 1 page-level batching (default enabled). */
export function stage1PageBatchingEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = String(env.STAGE1_PAGE_BATCHING_ENABLED ?? '').trim().toLowerCase();
  if (!raw) return true;
  if (['false', '0', 'off', 'no'].includes(raw)) return false;
  return true;
}

async function appendOutcomesWith(
  client: EventClient,
  events: Array<MeasurementLineage & { eventType: OutcomeEventType; verificationStatus: VerificationStatus }>,
): Promise<void> {
  if (!events.length) return;
  const fallbackEventTime = new Date().toISOString();
  const eventKeys: string[] = [];
  const subjectTypes: string[] = [];
  const subjectIds: string[] = [];
  const eventTypes: string[] = [];
  const eventVersions: number[] = [];
  const sourceEventKeys: Array<string | null> = [];
  const queryIds: Array<number | null> = [];
  const queryRunIds: Array<string | null> = [];
  const jobIds: Array<string | null> = [];
  const countries: Array<string | null> = [];
  const retrievalLanes: Array<string | null> = [];
  const verificationStatuses: string[] = [];
  const policyVersions: string[] = [];
  const featureVersions: string[] = [];
  const eventTimes: string[] = [];
  const payloads: string[] = [];
  for (const event of events) {
    assertMinimalPayload(event.payload);
    eventKeys.push(event.eventKey);
    subjectTypes.push(event.subjectType);
    subjectIds.push(event.subjectId);
    eventTypes.push(event.eventType);
    eventVersions.push(1);
    sourceEventKeys.push(event.sourceEventKey || null);
    queryIds.push(event.queryId ?? null);
    queryRunIds.push(event.queryRunId || null);
    jobIds.push(event.jobId || null);
    countries.push(event.country || null);
    retrievalLanes.push(event.retrievalLane || null);
    verificationStatuses.push(event.verificationStatus);
    policyVersions.push(REPLAY_POLICY_VERSION);
    featureVersions.push(REPLAY_FEATURE_VERSION);
    eventTimes.push(event.eventTime || fallbackEventTime);
    payloads.push(JSON.stringify(event.payload));
  }
  await client.query(
    `INSERT INTO outcome_events(
       event_key,subject_type,subject_id,event_type,event_version,source_event_key,
       query_id,query_run_id,job_id,country,retrieval_lane,verification_status,
       policy_version,feature_version,event_time,payload
     )
     SELECT * FROM unnest(
       $1::text[],$2::text[],$3::text[],$4::text[],$5::smallint[],$6::text[],
       $7::int[],$8::uuid[],$9::uuid[],$10::text[],$11::text[],$12::text[],
       $13::text[],$14::text[],$15::timestamptz[],$16::jsonb[]
     )
     ON CONFLICT(event_key) DO NOTHING`,
    [
      eventKeys, subjectTypes, subjectIds, eventTypes, eventVersions, sourceEventKeys,
      queryIds, queryRunIds, jobIds, countries, retrievalLanes, verificationStatuses,
      policyVersions, featureVersions, eventTimes, payloads,
    ],
  );
}

export async function recordQueryRunSightings(runId: string, queryId: number, sightings: QueryRunSighting[]): Promise<void> {
  if (!sightings.length) return;
  const db = await getDb();
  const client = await db.connect();
  try {
    await client.query('BEGIN');
    if (stage1PageBatchingEnabled()) {
      const eventTime = new Date().toISOString();
      const runIds: string[] = [];
      const queryIds: number[] = [];
      const channelIds: string[] = [];
      const resultRanks: number[] = [];
      const searchLanes: string[] = [];
      const pageNumbers: number[] = [];
      const wasKnowns: boolean[] = [];
      const persistedFlags: boolean[] = [];
      const countryOutcomes: string[] = [];
      const tradingOutcomes: string[] = [];
      const funnelOutcomes: string[] = [];
      const metadataList: string[] = [];
      const outcomeEvents: Array<MeasurementLineage & { eventType: OutcomeEventType; verificationStatus: VerificationStatus }> = [];

      for (const sighting of sightings) {
        const searchLane = sighting.searchLane || 'CHANNEL';
        const pageNumber = sighting.pageNumber || 1;
        runIds.push(runId);
        queryIds.push(queryId);
        channelIds.push(sighting.channelId);
        resultRanks.push(sighting.resultRank);
        searchLanes.push(searchLane);
        pageNumbers.push(pageNumber);
        wasKnowns.push(sighting.wasKnown);
        persistedFlags.push(sighting.persisted);
        countryOutcomes.push(sighting.countryOutcome);
        tradingOutcomes.push(sighting.tradingOutcome);
        funnelOutcomes.push(sighting.funnelOutcome);
        metadataList.push(JSON.stringify(sighting.metadata || {}));
        outcomeEvents.push({
          eventKey: `query-run:${runId}:page:${pageNumber}:lane:${searchLane}:channel:${sighting.channelId}:v1`,
          subjectType: 'CHANNEL',
          subjectId: sighting.channelId,
          eventType: 'CHANNEL_OBSERVED',
          verificationStatus: 'PROVISIONAL',
          sourceEventKey: `query-run:${runId}:selected:v1`,
          queryId,
          queryRunId: runId,
          country: typeof sighting.metadata?.country === 'string' ? sighting.metadata.country : undefined,
          retrievalLane: sighting.searchLane,
          eventTime,
          payload: {
            resultRank: sighting.resultRank,
            pageNumber,
            wasKnown: sighting.wasKnown,
            persisted: sighting.persisted,
            countryOutcome: sighting.countryOutcome,
            tradingOutcome: sighting.tradingOutcome,
            funnelOutcome: sighting.funnelOutcome,
          },
        });
      }

      await client.query(
        `INSERT INTO channel_sightings(
           query_run_id,query_id,channel_id,result_rank,search_lane,page_number,
           was_known,persisted,country_outcome,trading_outcome,funnel_outcome,metadata
         )
         SELECT * FROM unnest(
           $1::uuid[],$2::int[],$3::text[],$4::int[],$5::text[],$6::int[],
           $7::boolean[],$8::boolean[],$9::text[],$10::text[],$11::text[],$12::jsonb[]
         )
         ON CONFLICT(query_run_id,channel_id,search_lane,page_number) DO NOTHING`,
        [
          runIds, queryIds, channelIds, resultRanks, searchLanes, pageNumbers,
          wasKnowns, persistedFlags, countryOutcomes, tradingOutcomes, funnelOutcomes, metadataList,
        ],
      );
      await appendOutcomesWith(client, outcomeEvents);
    } else {
      for (const sighting of sightings) {
        await client.query(
          `INSERT INTO channel_sightings(query_run_id,query_id,channel_id,result_rank,search_lane,page_number,
           was_known,persisted,country_outcome,trading_outcome,funnel_outcome,metadata)
           VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)
           ON CONFLICT(query_run_id,channel_id,search_lane,page_number) DO NOTHING`,
          [runId, queryId, sighting.channelId, sighting.resultRank, sighting.searchLane || 'CHANNEL', sighting.pageNumber || 1,
           sighting.wasKnown, sighting.persisted, sighting.countryOutcome, sighting.tradingOutcome, sighting.funnelOutcome,
           JSON.stringify(sighting.metadata || {})]
        );
        await appendOutcomeWith(client,{eventKey:`query-run:${runId}:page:${sighting.pageNumber||1}:lane:${sighting.searchLane||'CHANNEL'}:channel:${sighting.channelId}:v1`,subjectType:'CHANNEL',subjectId:sighting.channelId,eventType:'CHANNEL_OBSERVED',verificationStatus:'PROVISIONAL',sourceEventKey:`query-run:${runId}:selected:v1`,queryId,queryRunId:runId,country:typeof sighting.metadata?.country==='string'?sighting.metadata.country:undefined,retrievalLane:sighting.searchLane,eventTime:new Date().toISOString(),payload:{resultRank:sighting.resultRank,pageNumber:sighting.pageNumber||1,wasKnown:sighting.wasKnown,persisted:sighting.persisted,countryOutcome:sighting.countryOutcome,tradingOutcome:sighting.tradingOutcome,funnelOutcome:sighting.funnelOutcome}});
      }
    }
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

/**
 * A quarantined search input is a provider-input defect, not a novelty result.
 * Cool the query until the quarantine expires so the UCB selector cannot keep
 * spending cycles on the same invalid surface while other queries are eligible.
 * The cooldown is reversible and never shortens a later existing cooldown.
 */
export async function quarantineQueryProvider(
  queryId: number,
  provider: string,
  until: Date,
  runner?: { query: (text: string, params?: unknown[]) => Promise<{ rows: any[] }> },
): Promise<void> {
  if (!Number.isFinite(queryId) || queryId <= 0 || !provider || !until || !Number.isFinite(until.getTime())) return;
  const db = runner || await getDb();
  await db.query(
    `INSERT INTO query_provider_quarantine(query_id,provider,until)
     VALUES($1,$2,$3)
     ON CONFLICT(query_id,provider) DO UPDATE SET until=GREATEST(query_provider_quarantine.until,excluded.until)`,
    [queryId, provider, until.toISOString()],
  );
  await db.query(`DELETE FROM query_provider_quarantine WHERE until<=now()`).catch(() => undefined);
}

export async function getQuarantinedQueryProviders(
  queryId: number,
  runner?: { query: (text: string, params?: unknown[]) => Promise<{ rows: any[] }> },
): Promise<Set<string>> {
  if (!Number.isFinite(queryId) || queryId <= 0) return new Set();
  const db = runner || await getDb();
  const res = await db.query(
    `SELECT provider FROM query_provider_quarantine WHERE query_id=$1 AND until>now()`,
    [queryId],
  );
  return new Set(res.rows.map(row => String(row.provider)));
}

export async function coolQueryForProviderQuarantine(
  queryId: number,
  inputKind: string,
  inputValue: string,
  runner?: { query: (text: string, params?: unknown[]) => Promise<{ rows: any[] }> },
  identity?: { provider?: string; operation?: string; signature?: string },
): Promise<void> {
  if (!Number.isFinite(queryId) || queryId <= 0 || !inputKind || !inputValue) return;
  if (inputKind !== 'searchQuery') return;
  const rawProvider = String(identity?.provider || '');
  const provider = ledgerProviderToRegistryKey(rawProvider);
  const operation = String(identity?.operation || '');
  const signature = String(identity?.signature || '');
  if (!provider || !operation || !signature) return;
  const db = runner || await getDb();
  const quarantine = await db.query(
    `SELECT expires_at FROM youtube_invalid_input_quarantine
      WHERE provider=$1 AND input_kind=$2 AND input_value=$3 AND operation=$4 AND request_signature=$5
        AND expires_at>now() LIMIT 1`,
    [rawProvider, inputKind, inputValue, operation, signature],
  );
  if (!quarantine.rows[0]?.expires_at) return;
  // Scope the cooldown to this query/provider pair. The scheduler filters the
  // provider; other healthy providers and retrieval shapes remain eligible.
  await quarantineQueryProvider(queryId, provider, new Date(quarantine.rows[0].expires_at), db);
}

export async function failQueryRun(runId: string, error: unknown, terminal: boolean): Promise<void> {
  const db = await getDb();
  const message = String((error as any)?.message || error).slice(0, 2000);
  const capacity = classifyProviderCapacityFailure(error);
  const capacityMetadata = capacity ? { providerCapacityReason: capacity.reason, providerCapacityRetryable: capacity.retryable, ...(capacity.retryAt ? { providerCapacityRetryAt: capacity.retryAt } : {}) } : {};
  const runProvider = await db.query(`SELECT provider_key FROM query_runs WHERE id=$1`, [runId]);
  // Provider-ledger identity per run: the official path reads provider='youtube',
  // InnerTube reads its own provider='youtube-innertube' ledger. No run ever
  // reads the other provider's events. Static queries only (no interpolation).
  const runProviderKey = String(runProvider.rows[0]?.provider_key || '');
  const isYouTubeRun = runProviderKey === 'youtube-search';
  const isInnertubeRun = runProviderKey === 'youtube-innertube';
  const providerCounts = isYouTubeRun
    ? await db.query(`SELECT COUNT(*)::int AS attempted, COUNT(*) FILTER (WHERE status='SUCCESS')::int AS succeeded, COUNT(*) FILTER (WHERE status NOT IN ('SUCCESS','RATE_LIMITED'))::int AS failed, COUNT(*) FILTER (WHERE status='RATE_LIMITED')::int AS rate_limited FROM provider_call_events WHERE run_id=$1 AND provider='youtube' AND operation='search'`, [runId])
    : isInnertubeRun
      ? await db.query(`SELECT COUNT(*)::int AS attempted, COUNT(*) FILTER (WHERE status='SUCCESS')::int AS succeeded, COUNT(*) FILTER (WHERE status NOT IN ('SUCCESS','RATE_LIMITED'))::int AS failed, COUNT(*) FILTER (WHERE status='RATE_LIMITED')::int AS rate_limited FROM provider_call_events WHERE run_id=$1 AND provider='youtube-innertube' AND operation='search'`, [runId])
      : { rows: [{}] } as { rows: Array<Record<string, unknown>> };
  const counts = providerCounts.rows[0] || {};
  const hasProviderOutcome = (isYouTubeRun || isInnertubeRun) && (Boolean(capacity) || Number(counts.attempted || 0) > 0);
  const providerRunOutcome = hasProviderOutcome ? classifyProviderRunOutcome({
    rawResults: 0,
    providerRequestsAttempted: Number(counts.attempted || 0),
    providerRequestsSucceeded: Number(counts.succeeded || 0),
    providerRequestsFailed: Number(counts.failed || 0),
    providerRateLimited: Number(counts.rate_limited || 0),
    capacityDeferred: Boolean(capacity),
    terminalFailure: terminal
  }) : undefined;
  const outcomeMetadata = providerRunOutcome ? {
    providerRunOutcome,
    providerAttempted: Number(counts.attempted || 0),
    providerSucceeded: Number(counts.succeeded || 0),
    providerFailed: Number(counts.failed || 0),
    providerRateLimited: Number(counts.rate_limited || 0)
  } : {};
  const capacityJson = JSON.stringify({ ...capacityMetadata, ...outcomeMetadata });
  if (!terminal) {
    await db.query(`UPDATE query_runs SET status='RETRYING',error=$2,performance_details=COALESCE(performance_details,'{}'::jsonb)||$3::jsonb
       WHERE id=$1 AND status NOT IN ('COMPLETED','FAILED')`, [runId, message, capacityJson]);
    return;
  }
  const code=String((error as any)?.code||'').toUpperCase();
  const failureKind=['INVALID_QUERY','QUERY_INVALID','INVALID_SEARCH_QUERY'].includes(code)?'INVALID_QUERY':capacity ? 'PROVIDER_CAPACITY' : 'PROVIDER_FAILURE';
  const failureMetadata = JSON.stringify({ failureKind, ...capacityMetadata, ...outcomeMetadata });
  // Terminal failure records status AND attribution atomically: a worker
  // crash between the FAILED update and the attribution insert must never
  // leave a terminal run without its accounting row (benchmark
  // observations require both). All-or-nothing in one transaction; a late
  // failure on an already-terminal run mutates nothing (ROLLBACK, no
  // status/attribution/library/quota writes) but still falls through to the
  // best-effort observation capture below, so a previously missed
  // observation can be recovered by a later call.
  const client = await db.connect();
  try {
    await client.query('BEGIN');
    const run = await client.query(`UPDATE query_runs SET status='FAILED',continuation_status='FAILED',error=$2,completed_at=now(),
    provider_requests_attempted=CASE WHEN provider_key='youtube-search' THEN (SELECT COUNT(*)::int FROM provider_call_events e WHERE e.run_id=$1::text AND e.provider='youtube' AND e.operation='search') WHEN provider_key='youtube-innertube' THEN (SELECT COUNT(*)::int FROM provider_call_events e WHERE e.run_id=$1::text AND e.provider='youtube-innertube' AND e.operation='search') ELSE provider_requests_attempted END,
    provider_requests_succeeded=CASE WHEN provider_key='youtube-search' THEN (SELECT COUNT(*)::int FROM provider_call_events e WHERE e.run_id=$1::text AND e.provider='youtube' AND e.operation='search' AND e.status='SUCCESS') WHEN provider_key='youtube-innertube' THEN (SELECT COUNT(*)::int FROM provider_call_events e WHERE e.run_id=$1::text AND e.provider='youtube-innertube' AND e.operation='search' AND e.status='SUCCESS') ELSE provider_requests_succeeded END,
    provider_requests_failed=CASE WHEN provider_key='youtube-search' THEN (SELECT COUNT(*)::int FROM provider_call_events e WHERE e.run_id=$1::text AND e.provider='youtube' AND e.operation='search' AND e.status NOT IN ('SUCCESS','RATE_LIMITED')) WHEN provider_key='youtube-innertube' THEN (SELECT COUNT(*)::int FROM provider_call_events e WHERE e.run_id=$1::text AND e.provider='youtube-innertube' AND e.operation='search' AND e.status NOT IN ('SUCCESS','RATE_LIMITED')) ELSE provider_requests_failed END,
    provider_rate_limited=CASE WHEN provider_key='youtube-search' THEN (SELECT COUNT(*)::int FROM provider_call_events e WHERE e.run_id=$1::text AND e.provider='youtube' AND e.operation='search' AND e.status='RATE_LIMITED') WHEN provider_key='youtube-innertube' THEN (SELECT COUNT(*)::int FROM provider_call_events e WHERE e.run_id=$1::text AND e.provider='youtube-innertube' AND e.operation='search' AND e.status='RATE_LIMITED') ELSE provider_rate_limited END,
    provider_pages_retrieved=CASE WHEN provider_key='youtube-search' THEN (SELECT COUNT(*)::int FROM provider_call_events e WHERE e.run_id=$1::text AND e.provider='youtube' AND e.operation='search' AND e.status='SUCCESS') WHEN provider_key='youtube-innertube' THEN (SELECT COUNT(*)::int FROM provider_call_events e WHERE e.run_id=$1::text AND e.provider='youtube-innertube' AND e.operation='search' AND e.status='SUCCESS') ELSE provider_pages_retrieved END,
    performance_details=COALESCE(performance_details,'{}'::jsonb)||$3::jsonb
    WHERE id=$1 AND status NOT IN ('COMPLETED','FAILED') RETURNING query_id`, [runId, message, failureMetadata]);
  if (!run.rowCount) {
    // Already terminal: mutate nothing, but do NOT return here — the
    // best-effort observation capture below must stay reachable so a later
    // call can recover an observation missed by an earlier capture failure.
    await client.query('ROLLBACK');
  } else {
  await client.query(`UPDATE query_library SET reserved_at=NULL,reserved_until=NULL,reserved_by=NULL WHERE id=$1`, [run.rows[0].query_id]);
  await client.query(`UPDATE quota_reservations SET status='RELEASED' WHERE operation_type='SEARCH_YOUTUBE' AND operation_id=$1 AND status='RESERVED'`, [runId]);
  // Benchmark attribution conformance (benchmark-preregistration-v1 §8/§9):
  // terminally failed runs must be deterministically attributable to their
  // assigned arm and countable in arm denominators. Successful completions
  // insert this row in completeQueryRun; failures previously left none,
  // silently dropping provider/network/quota failures from measurement.
  // The zero-funnel row marks the run as a failed observation (quality 0).
  // Deliberately does NOT touch query_library aggregates: UCB1/Thompson
  // counters observe completed runs only (production behavior unchanged).
  // Same-transaction insert: status and attribution commit together, so a
  // crash can never strand a terminal run without its accounting row.
  await client.query(
    `INSERT INTO query_run_accounting_attributions(query_run_id,query_id,attribution_version,performance_score,metrics)
     VALUES($1,$2,'query-run-accounting-v1',0,$3) ON CONFLICT(query_run_id) DO NOTHING`,
    [runId, run.rows[0].query_id, JSON.stringify({
      failed: true, terminal: true, failureKind,
      rawResults: 0, distinctResults: 0, duplicateResults: 0,
      knownChannels: 0, newChannels: 0, countryRejected: 0,
      nonTrading: 0, uncertain: 0, needsReview: 0,
      tradingConfirmed: 0, qualityChannels: 0, communitiesDiscovered: 0,
      averageQualityScore: 0, noveltyRatio: 0, countryPrecision: 0,
      tradingPrecision: 0, qualityYield: 0, communityYield: 0, performanceScore: 0,
    })]
  );
  await client.query('COMMIT');
  }
  } catch (error) {
    try { await client.query('ROLLBACK'); } catch { /* already closed */ }
    throw error;
  } finally {
    client.release();
  }
  {
    const { captureCompletedRunObservation } = await import('./discoveryTrustEvaluation');
    await captureCompletedRunObservation(runId).catch(captureError => console.warn('[DiscoveryTrustEvaluation] Failure observation capture failed:', captureError));
  }
}

export interface EnrichmentQuotaProtectionInput {
  dailyBudget: number;
  actualUsed: number;
  reservedTotal: number;
  dueStage1: number;
  dueStage2: number;
  recentAutonomousUnits: number;
  recentEnrichmentUnits: number;
}

export interface EnrichmentQuotaProtection {
  remainingUnits: number;
  dueDemandUnits: number;
  reserveUnits: number;
  protectedShare: number;
  discoveryAvailableUnits: number;
  reasonCodes: string[];
}

/**
 * Backlog-aware, demand-driven enrichment quota protection.
 *
 * The reserve is not a fixed partition. It is the smaller of:
 *   - the actual estimated units needed by due stage-1/stage-2 enrichment;
 *   - a fairness share derived from recent actual consumption (10%-50%).
 *
 * Stage 1 costs 2 units; stage 2 costs 103 units. Already-hydrated jobs cost 0
 * and are excluded by the caller's due counts. When the backlog falls, the
 * reserve falls with it; when demand rises, the reserve rises up to the
 * fairness ceiling while discovery keeps at least half of the remaining pool.
 */
export function calculateEnrichmentQuotaReserve(input: EnrichmentQuotaProtectionInput): EnrichmentQuotaProtection {
  const dailyBudget = Math.max(0, Number(input.dailyBudget) || 0);
  const actualUsed = Math.max(0, Number(input.actualUsed) || 0);
  const reservedTotal = Math.max(0, Number(input.reservedTotal) || 0);
  const remainingUnits = Math.max(0, dailyBudget - actualUsed - reservedTotal);
  const dueDemandUnits = Math.max(0, Math.floor(
    Math.max(0, input.dueStage1) * 2
    + Math.max(0, input.dueStage2) * 103
  ));
  const recentAutonomous = Math.max(0, Number(input.recentAutonomousUnits) || 0);
  const recentEnrichment = Math.max(0, Number(input.recentEnrichmentUnits) || 0);
  const recentTotal = recentAutonomous + recentEnrichment;
  const recentEnrichmentShare = recentTotal > 0 ? recentEnrichment / recentTotal : 0.10;
  const protectedShare = Math.min(0.50, Math.max(0.10, recentEnrichmentShare));
  const reserveUnits = dueDemandUnits <= 0
    ? 0
    : Math.min(remainingUnits, dueDemandUnits, Math.floor(remainingUnits * protectedShare));
  return {
    remainingUnits,
    dueDemandUnits,
    reserveUnits,
    protectedShare,
    discoveryAvailableUnits: Math.max(0, remainingUnits - reserveUnits),
    reasonCodes: [
      dueDemandUnits > 0 ? 'ENRICHMENT_BACKLOG_DEMAND' : 'NO_DUE_ENRICHMENT',
      recentTotal > 0 ? 'RECENT_CONSUMPTION_SHARE' : 'NO_RECENT_CONSUMPTION_HISTORY',
    ],
  };
}

interface EnrichmentQuotaDemand {
  dueStage1: number;
  dueStage2: number;
  recentAutonomousUnits: number;
  recentEnrichmentUnits: number;
}

/**
 * Read the demand estimate outside the quota_tracker row lock. The estimate is
 * intentionally allowed to be a few milliseconds stale: holding the singleton
 * admission lock while scanning the enrichment backlog serializes every quota
 * reservation in the process.
 */
export async function readEnrichmentQuotaDemand(runner: any): Promise<EnrichmentQuotaDemand> {
  const [dueEnrichment, recentConsumption] = await Promise.all([
    runner.query(
      `SELECT
         count(*) FILTER (WHERE COALESCE((job.payload->>'enrichmentStage')::int,1)<=1
           AND NOT (COALESCE((job.payload->'candidate'->>'enrichmentStage')::int,0) >= COALESCE((job.payload->>'enrichmentStage')::int,1)))::int AS stage1,
         count(*) FILTER (WHERE COALESCE((job.payload->>'enrichmentStage')::int,1)>=2
           AND NOT (COALESCE((job.payload->'candidate'->>'enrichmentStage')::int,0) >= COALESCE((job.payload->>'enrichmentStage')::int,1)))::int AS stage2
       FROM jobs job
      WHERE job.type='ENRICH_CHANNEL'
        AND (
          (job.status='PENDING' AND job.run_after<=now())
          OR (job.status='PROCESSING' AND NOT EXISTS(
            SELECT 1 FROM quota_reservations qr
             WHERE qr.operation_type='ENRICH_CHANNEL' AND qr.operation_id=job.id::text AND qr.status='RESERVED'
          ))
        )`,
    ),
    runner.query(
      `SELECT allocation,COALESCE(SUM(units),0)::int AS units
         FROM quota_reservations
        WHERE status='CONSUMED' AND reserved_at>=now()-interval '7 days'
        GROUP BY allocation`,
    ),
  ]);
  const recentByAllocation = new Map<string, number>(recentConsumption.rows.map((item: any) => [String(item.allocation), Number(item.units) || 0]));
  return {
    dueStage1: Number(dueEnrichment.rows[0]?.stage1) || 0,
    dueStage2: Number(dueEnrichment.rows[0]?.stage2) || 0,
    recentAutonomousUnits: recentByAllocation.get('AUTONOMOUS') || 0,
    recentEnrichmentUnits: recentByAllocation.get('ENRICHMENT') || 0,
  };
}

function protectedEnrichmentUnitsForAutonomous(
  dailyBudget: number,
  actualUsed: number,
  reservedTotal: number,
  demand: EnrichmentQuotaDemand,
): number {
  return calculateEnrichmentQuotaReserve({
    dailyBudget,
    actualUsed,
    reservedTotal,
    ...demand,
  }).reserveUnits;
}

export async function tryReserveQuota(args: {
  operationType: string;
  operationId: string;
  allocation: 'MANUAL' | 'ENRICHMENT' | 'AUTONOMOUS';
  units: number;
  dailyBudget: number;
  allocationPercent: number;
}, dbOverride?: Pick<InstanceType<typeof Pool>, 'query' | 'connect'>): Promise<boolean> {
  const db = dbOverride || await getDb();
  // Retries of an already-funded operation should not repeat the backlog and
  // seven-day consumption scans before the transaction's cheap re-check.
  const alreadyReserved = await db.query(
    `SELECT 1 FROM quota_reservations
      WHERE operation_type=$1 AND operation_id=$2 AND status='RESERVED'
        AND expires_at>now() AND units>=$3 LIMIT 1`,
    [args.operationType, args.operationId, args.units],
  );
  if (alreadyReserved.rowCount) return true;
  const demand = args.allocation === 'AUTONOMOUS' ? await readEnrichmentQuotaDemand(db) : null;
  // Expire stale leases before taking the singleton tracker lock. The sweep can
  // touch every historical reservation, and doing it inside the transaction
  // held the tracker for the full scan.
  await db.query(`UPDATE quota_reservations SET status='EXPIRED' WHERE status='RESERVED' AND expires_at<=now()`);
  const client = await db.connect();
  try {
    await client.query('BEGIN');
    // Lock the tracker before sampling the day; rollover belongs to admission
    // so the first worker after the YouTube Pacific quota-day rollover can
    // recover without relying on a dashboard/read request.
    const quotaDay = await lockAndRollYouTubeQuotaTracker(client, args.dailyBudget);
    // Serialize with probe lease insertion, then read tracker, reservations and
    // live probe leases in one statement so the capacity snapshot is consistent.
    await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [probeQuotaAdvisoryLockName(quotaDay)]);
    const probeUnitsExpression = await activeProbeLeaseUnitsExpression(client);
    const existing = await client.query(
      `SELECT status,units FROM quota_reservations
        WHERE operation_type=$1 AND operation_id=$2
          AND status='RESERVED' AND expires_at>now()
        FOR UPDATE`,
      [args.operationType, args.operationId]
    );
    const existingUnits = existing.rows[0]?.status === 'RESERVED' ? Number(existing.rows[0].units) : 0;
    if (existingUnits >= args.units) {
      await client.query('COMMIT');
      return true;
    }
    // Restrict the aggregate to the partial active-reservation index. The old
    // FILTER over the whole table forced a parallel sequential scan of every
    // historical reservation while the singleton tracker lock was held.
    const totals = await client.query(
      `SELECT
         COALESCE((SELECT units_used FROM quota_tracker WHERE id='youtube'),0)::int AS actual_used,
         COALESCE((SELECT SUM(units) FROM quota_reservations
                    WHERE status='RESERVED' AND expires_at>now()
                      AND NOT (operation_type=$1 AND operation_id=$2)),0)::int AS reserved_total,
         ${probeUnitsExpression} AS probe_reserved_total`,
      [args.operationType, args.operationId]
    );
    const row = totals.rows[0];
    const probeReservedUnits = Number(row.probe_reserved_total)||0;
    const protectedEnrichmentUnits = demand
      ? protectedEnrichmentUnitsForAutonomous(
          args.dailyBudget,
          Number(row.actual_used) || 0,
          Number(row.reserved_total) || 0,
          demand,
        )
      : 0;
    // Allocation percentages are scheduling preferences, not hard partitions.
    // The dynamic reserve protects only the actual demand of the due enrichment
    // backlog; it is released as the backlog falls. Discovery keeps the rest.
    if (row.actual_used + row.reserved_total + probeReservedUnits + args.units + protectedEnrichmentUnits > args.dailyBudget) {
      await client.query('ROLLBACK');
      return false;
    }
    await client.query(
      `INSERT INTO quota_reservations(operation_type,operation_id,allocation,units,expires_at)
       VALUES($1,$2,$3,$4,now()+interval '20 minutes')
       ON CONFLICT(operation_type,operation_id) DO UPDATE SET status='RESERVED',units=excluded.units,reserved_at=now(),expires_at=excluded.expires_at`,
      [args.operationType, args.operationId, args.allocation, args.units]
    );
    await client.query('COMMIT');
    return true;
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

export async function topUpQuotaReservation(args: {
  operationType: string;
  operationId: string;
  allocation: 'MANUAL' | 'ENRICHMENT' | 'AUTONOMOUS';
  additionalUnits: number;
  dailyBudget: number;
  allocationPercent: number;
}): Promise<boolean> {
  if (!Number.isFinite(args.additionalUnits) || args.additionalUnits <= 0) return false;

  const db = await getDb();
  // A top-up for a missing/expired reservation cannot succeed. Check that
  // cheaply before paying for the backlog and seven-day demand scans.
  const reservationExists = await db.query(
    `SELECT 1 FROM quota_reservations
      WHERE operation_type=$1 AND operation_id=$2 AND allocation=$3
        AND status='RESERVED' AND expires_at>now() LIMIT 1`,
    [args.operationType, args.operationId, args.allocation],
  );
  if (!reservationExists.rowCount) return false;
  const demand = args.allocation === 'AUTONOMOUS' ? await readEnrichmentQuotaDemand(db) : null;
  const client = await db.connect();
  try {
    await client.query('BEGIN');
    // Use the same tracker lock as initial admission so reservations, top-ups,
    // actual usage, and Pacific quota-day rollover share one serialization point.
    const quotaDay = await lockAndRollYouTubeQuotaTracker(client, args.dailyBudget);
    await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [probeQuotaAdvisoryLockName(quotaDay)]);
    const probeUnitsExpression = await activeProbeLeaseUnitsExpression(client);

    const existing = await client.query(
      `SELECT units
       FROM quota_reservations
       WHERE operation_type=$1 AND operation_id=$2
         AND allocation=$3 AND status='RESERVED' AND expires_at>now()
       FOR UPDATE`,
      [args.operationType, args.operationId, args.allocation]
    );
    if (!existing.rowCount) {
      await client.query('ROLLBACK');
      return false;
    }

    const totals = await client.query(
      `SELECT
         COALESCE((SELECT units_used FROM quota_tracker WHERE id='youtube'),0)::int AS actual_used,
         COALESCE((SELECT SUM(units) FROM quota_reservations
                    WHERE status='RESERVED' AND expires_at>now()
                      AND NOT (operation_type=$1 AND operation_id=$2)),0)::int AS other_reserved_total,
         ${probeUnitsExpression} AS probe_reserved_total`,
      [args.operationType, args.operationId]
    );
    const currentUnits = Number(existing.rows[0].units);
    const { actual_used: actualUsed, other_reserved_total: otherReservedTotal, probe_reserved_total: probeReservedTotal } = totals.rows[0];
    const probeReservedUnits = Number(probeReservedTotal)||0;
    const protectedEnrichmentUnits = demand
      ? protectedEnrichmentUnitsForAutonomous(
          args.dailyBudget,
          Number(actualUsed) || 0,
          Number(otherReservedTotal) || 0,
          demand,
        )
      : 0;
    if (Number(actualUsed) + Number(otherReservedTotal) + probeReservedUnits + currentUnits + args.additionalUnits + protectedEnrichmentUnits > args.dailyBudget) {
      await client.query('ROLLBACK');
      return false;
    }

    await client.query(
      `UPDATE quota_reservations
       SET units=units+$4,expires_at=now()+interval '20 minutes'
       WHERE operation_type=$1 AND operation_id=$2
         AND allocation=$3 AND status='RESERVED'`,
      [args.operationType, args.operationId, args.allocation, args.additionalUnits]
    );
    await client.query('COMMIT');
    return true;
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

export async function finishQuotaReservation(operationType: string, operationId: string, consumed: boolean): Promise<void> {
  const db = await getDb();
  await db.query(
    `UPDATE quota_reservations SET status=$3,consumed_at=CASE WHEN $3='CONSUMED' THEN now() ELSE NULL END
     WHERE operation_type=$1 AND operation_id=$2 AND status='RESERVED'`,
    [operationType, operationId, consumed ? 'CONSUMED' : 'RELEASED']
  );
}

// ---------------------------------------------------------------------------
// Country Discovery Loop (CDL): AI budget ledger, optional demand signals, and
// resumable query-run progress. Additive helpers only; legacy callers keep
// their existing behavior.
// ---------------------------------------------------------------------------

export interface NativeVocabularyAiRunRecord {
  requestId: string;
  channelId: string | null;
  country: string;
  metadataHash: string;
  budgetDay: string;
  status: NativeVocabularyAiRunStatus;
  provider: string | null;
  attempts: number;
  reservedCostMicrounits: number;
  actualCostMicrounits: number;
  /** Parsed provider output retained for admission replay after a crash. */
  responsePayload: Record<string, unknown> | null;
  leaseExpiresAt: string | null;
  /** Current reservation owner; null after completion/reclaim. */
  leaseToken: string | null;
  createdAt: string;
  completedAt: string | null;
}

function rowToNativeVocabularyAiRun(row: Record<string, unknown>): NativeVocabularyAiRunRecord {
  const payload = typeof row.response_payload === 'string'
    ? (() => { try { return JSON.parse(row.response_payload as string); } catch { return null; } })()
    : row.response_payload;
  return {
    requestId: String(row.request_id),
    channelId: row.channel_id ? String(row.channel_id) : null,
    country: String(row.country),
    metadataHash: String(row.metadata_hash),
    budgetDay: String(row.budget_day),
    status: String(row.status) as NativeVocabularyAiRunStatus,
    provider: row.provider ? String(row.provider) : null,
    attempts: Number(row.attempts || 0),
    reservedCostMicrounits: Number(row.reserved_cost_microunits || 0),
    actualCostMicrounits: Number(row.actual_cost_microunits || 0),
    responsePayload: payload && typeof payload === 'object' && !Array.isArray(payload)
      ? payload as Record<string, unknown>
      : null,
    leaseExpiresAt: iso(row.lease_expires_at),
    leaseToken: row.lease_token ? String(row.lease_token) : null,
    createdAt: iso(row.created_at) || new Date().toISOString(),
    completedAt: iso(row.completed_at),
  };
}

export async function getNativeVocabularyAiRun(requestId: string): Promise<NativeVocabularyAiRunRecord | null> {
  const db = await getDb();
  const result = await db.query(`SELECT * FROM native_vocabulary_ai_runs WHERE request_id=$1`, [requestId]);
  return result.rows[0] ? rowToNativeVocabularyAiRun(result.rows[0]) : null;
}

export async function getNativeVocabularyAiBudgetSnapshot(budgetDay: string, country?: string): Promise<NativeVocabularyAiBudgetSnapshot> {
  const db = await getDb();
  const result = await db.query(
    `SELECT
       COUNT(*) FILTER (WHERE status IN ('RESERVED','SUCCEEDED','FAILED'))::int AS global_calls,
       COUNT(*) FILTER (WHERE status IN ('RESERVED','SUCCEEDED','FAILED') AND ($2::text IS NULL OR country=$2))::int AS country_calls,
       -- Retained actual spend survives a reopen (RESERVED after FAILED), so
       -- the snapshot must count it regardless of status, exactly like
       -- admission. Filtering by status would report less spend than the cap
       -- enforcement used.
       COALESCE(SUM(actual_cost_microunits),0)::bigint AS actual_cost,
       COALESCE(SUM(reserved_cost_microunits) FILTER (WHERE status='RESERVED'),0)::bigint AS outstanding
     FROM native_vocabulary_ai_runs WHERE budget_day=$1`,
    [budgetDay, country || null],
  );
  const row = result.rows[0] || {};
  return {
    globalCalls: Number(row.global_calls || 0),
    countryCalls: Number(row.country_calls || 0),
    actualCostMicrounits: Number(row.actual_cost || 0),
    outstandingReservationMicrounits: Number(row.outstanding || 0),
  };
}

async function readNativeVocabularyAiBudgetPolicy(client: { query: (sql: string, params?: any[]) => Promise<any> }): Promise<NativeVocabularyAiBudgetPolicy> {
  const keys = [
    'native_vocabulary_ai_daily_calls',
    'native_vocabulary_ai_country_daily_calls',
    'native_vocabulary_ai_daily_cost_microunits',
  ];
  const result = await client.query(`SELECT setting_key,setting_value FROM app_settings WHERE setting_key = ANY($1)`, [keys]);
  const values = new Map<string, string>((result.rows || []).map((row: Record<string, unknown>) => [String(row.setting_key), String(row.setting_value)]));
  const numberOr = (key: string, fallback: number) => {
    const parsed = Number(values.get(key));
    return Number.isFinite(parsed) && parsed >= 0 ? Math.floor(parsed) : fallback;
  };
  return {
    dailyCalls: numberOr('native_vocabulary_ai_daily_calls', DEFAULT_NATIVE_VOCABULARY_AI_BUDGET.dailyCalls),
    countryDailyCalls: numberOr('native_vocabulary_ai_country_daily_calls', DEFAULT_NATIVE_VOCABULARY_AI_BUDGET.countryDailyCalls),
    dailyCostMicrounits: numberOr('native_vocabulary_ai_daily_cost_microunits', DEFAULT_NATIVE_VOCABULARY_AI_BUDGET.dailyCostMicrounits),
    reservationMicrounits: DEFAULT_NATIVE_VOCABULARY_AI_BUDGET.reservationMicrounits,
  };
}

/** Reservation lease. Long enough for the bounded Groq pool plus Gemini
 * fallback, short enough that a crashed worker's call slot is recoverable the
 * same day. Reclaiming charges the reserved cost as actual spend because the
 * provider call may already have occurred. */
export const NATIVE_VOCABULARY_AI_LEASE_SECONDS = 15 * 60;

export interface NativeVocabularyAiReservation {
  admitted: boolean;
  status: NativeVocabularyAiRunStatus;
  reason: string;
  requestId: string;
  /**
   * Fencing token owned by this reservation. Response and completion writes
   * must present it; a stale worker cannot mutate a reclaimed/replayed row.
   */
  leaseToken?: string | null;
  /** Parsed output from an interrupted call: replay admission, no provider call. */
  replayPayload?: Record<string, unknown> | null;
  provider?: string | null;
  attempts?: number;
}

/**
 * Reserve one logical AI extraction call. The advisory lock serializes the
 * count/insert across replicas; the request id makes same-day re-ingestion
 * idempotent. A skipped call never consumes budget.
 *
 * A RESERVED row carries a lease. Stale reservations are reclaimed as FAILED
 * with their reserved cost charged as actual spend (the provider call may have
 * happened), so a crashed worker can neither hold a call slot all day nor
 * overlap a retry. A fresh RESERVED row that already has a stored response is
 * replayed without another provider call.
 */
export async function reserveNativeVocabularyAiRun(args: {
  requestId: string;
  channelId: string;
  country: string;
  metadataHash: string;
  budgetDay: string;
  policy?: Partial<NativeVocabularyAiBudgetPolicy>;
}): Promise<NativeVocabularyAiReservation> {
  const db = await getDb();
  const client = await db.connect();
  try {
    await client.query('BEGIN');
    await client.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [`native-vocab-ai-budget:${args.budgetDay}`]);
    // Every admission (including a replay) owns a fresh fencing token. Writes
    // from an earlier worker whose lease was reclaimed are rejected.
    const leaseToken = randomUUID();
    let existing = await client.query(`SELECT * FROM native_vocabulary_ai_runs WHERE request_id=$1`, [args.requestId]);
    let existingRow = existing.rows[0] ? rowToNativeVocabularyAiRun(existing.rows[0]) : null;
    // A stored response is authoritative even after the lease expired. The
    // provider call already happened, so reclaiming the row as FAILED and
    // re-admitting it below would clear response_payload and buy the same
    // output twice. Rotate the lease and replay the durable payload instead.
    if (existingRow?.status === 'RESERVED' && existingRow.responsePayload) {
      // The response is durable, but the previous owner may still be
      // finishing admission. Rotate the lease so only this replay worker can
      // write the response/completion; the old worker's token is now stale.
      await client.query(
        `UPDATE native_vocabulary_ai_runs
         SET lease_token=$2, lease_expires_at=now()+($3||' seconds')::interval
         WHERE request_id=$1 AND status='RESERVED'`,
        [args.requestId, leaseToken, String(NATIVE_VOCABULARY_AI_LEASE_SECONDS)],
      );
      await client.query('COMMIT');
      return {
        admitted: false,
        status: 'RESERVED',
        reason: 'REPLAY_RESPONSE',
        requestId: args.requestId,
        leaseToken,
        replayPayload: existingRow.responsePayload,
        provider: existingRow.provider,
        attempts: existingRow.attempts,
      };
    }
    if (existingRow?.status === 'RESERVED' && (existingRow.leaseExpiresAt === null || Date.parse(existingRow.leaseExpiresAt) <= Date.now())) {
      // Reclaim this request's abandoned lease, then re-admit it below. The
      // reserved cost is retained as actual spend in the ledger row.
      await client.query(
        `UPDATE native_vocabulary_ai_runs
         SET status='FAILED', actual_cost_microunits=GREATEST(actual_cost_microunits,reserved_cost_microunits),
             completed_at=now(), lease_expires_at=NULL, lease_token=NULL
         WHERE request_id=$1 AND status='RESERVED'`,
        [args.requestId],
      );
      existingRow = null;
    }
    if (existingRow) {
      await client.query('COMMIT');
      return { admitted: false, status: existingRow.status, reason: `IDEMPOTENT_${existingRow.status}`, requestId: args.requestId };
    }
    // Reclaim every other abandoned reservation for the day before counting
    // caps: outstanding cost must not include work whose worker is gone.
    // Rows that already hold a stored provider response are excluded: that
    // response is durable output for a *different* request id, and marking it
    // FAILED would discard a paid call that its own retry can still replay.
    await client.query(
      `UPDATE native_vocabulary_ai_runs
       SET status='FAILED', actual_cost_microunits=GREATEST(actual_cost_microunits,reserved_cost_microunits),
           completed_at=now(), lease_expires_at=NULL, lease_token=NULL
       WHERE budget_day=$1 AND status='RESERVED' AND response_payload IS NULL
         AND (lease_expires_at IS NULL OR lease_expires_at <= now())`,
      [args.budgetDay],
    );
    const counts = await client.query(
      `SELECT
         COUNT(*) FILTER (WHERE status IN ('RESERVED','SUCCEEDED','FAILED'))::int AS global_calls,
         COUNT(*) FILTER (WHERE status IN ('RESERVED','SUCCEEDED','FAILED') AND country=$2)::int AS country_calls,
         -- Retained actual spend survives a reopen (RESERVED after FAILED), so
         -- count it regardless of status; only outstanding reservations are
         -- limited to RESERVED. Filtering actual cost by status would hide the
         -- earlier charge until the replacement reservation completes.
         COALESCE(SUM(actual_cost_microunits),0)::bigint AS actual_cost,
         COALESCE(SUM(reserved_cost_microunits) FILTER (WHERE status='RESERVED'),0)::bigint AS outstanding
       FROM native_vocabulary_ai_runs WHERE budget_day=$1`,
      [args.budgetDay, args.country],
    );
    const policy = resolveNativeVocabularyAiBudgetPolicy({
      ...(await readNativeVocabularyAiBudgetPolicy(client)),
      ...(args.policy || {}),
    });
    const row = counts.rows[0] || {};
    const decision = evaluateNativeVocabularyAiBudget({
      requestId: args.requestId,
      snapshot: {
        globalCalls: Number(row.global_calls || 0),
        countryCalls: Number(row.country_calls || 0),
        actualCostMicrounits: Number(row.actual_cost || 0),
        outstandingReservationMicrounits: Number(row.outstanding || 0),
      },
      policy,
    });
    if (!decision.admit) {
      await client.query(
        `INSERT INTO native_vocabulary_ai_runs(request_id,channel_id,country,metadata_hash,budget_day,status,provider,attempts,reserved_cost_microunits,actual_cost_microunits,completed_at)
         VALUES($1,$2,$3,$4,$5,'BUDGET_SKIPPED',NULL,0,0,0,now()) ON CONFLICT(request_id) DO NOTHING`,
        [args.requestId, args.channelId, args.country, args.metadataHash, args.budgetDay],
      );
      await client.query('COMMIT');
      return { admitted: false, status: 'BUDGET_SKIPPED', reason: decision.reason, requestId: args.requestId };
    }
    await client.query(
      `INSERT INTO native_vocabulary_ai_runs(request_id,channel_id,country,metadata_hash,budget_day,status,provider,attempts,reserved_cost_microunits,actual_cost_microunits,lease_expires_at,lease_token)
       VALUES($1,$2,$3,$4,$5,'RESERVED',NULL,0,$6,0,now()+($7||' seconds')::interval,$8)
       ON CONFLICT(request_id) DO UPDATE SET
         status='RESERVED',provider=NULL,attempts=0,response_payload=NULL,
         reserved_cost_microunits=EXCLUDED.reserved_cost_microunits,
         lease_expires_at=EXCLUDED.lease_expires_at,lease_token=EXCLUDED.lease_token,
         completed_at=NULL
       WHERE native_vocabulary_ai_runs.status='FAILED'`,
      [args.requestId, args.channelId, args.country, args.metadataHash, args.budgetDay, policy.reservationMicrounits, String(NATIVE_VOCABULARY_AI_LEASE_SECONDS), leaseToken],
    );
    await client.query('COMMIT');
    return { admitted: true, status: 'RESERVED', reason: 'RESERVED', requestId: args.requestId, leaseToken };
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

/**
 * Store the parsed provider output while the reservation is still open. A
 * retry that finds this payload replays admission without a second provider
 * call; the lease is refreshed because persistence work is still in progress.
 */
export async function recordNativeVocabularyAiResponse(args: {
  requestId: string;
  leaseToken: string;
  responsePayload: Record<string, unknown>;
  attempts?: number;
  provider?: string | null;
}): Promise<boolean> {
  const db = await getDb();
  const result = await db.query(
    `UPDATE native_vocabulary_ai_runs
     SET response_payload=$2::jsonb,
         provider=COALESCE($5,provider),
         attempts=GREATEST(attempts,$3),
         lease_expires_at=now()+($4||' seconds')::interval
     WHERE request_id=$1 AND status='RESERVED' AND lease_token=$6
     RETURNING request_id`,
    [
      args.requestId,
      JSON.stringify(args.responsePayload),
      Math.max(0, Math.trunc(args.attempts || 0)),
      String(NATIVE_VOCABULARY_AI_LEASE_SECONDS),
      args.provider || null,
      args.leaseToken,
    ],
  );
  return Boolean(result.rowCount);
}

export async function completeNativeVocabularyAiRun(args: {
  requestId: string;
  leaseToken: string;
  status: 'SUCCEEDED' | 'FAILED';
  provider?: string | null;
  attempts?: number;
  actualCostMicrounits?: number;
}): Promise<boolean> {
  const db = await getDb();
  const result = await db.query(
    `UPDATE native_vocabulary_ai_runs
     SET status=$2,provider=$3,attempts=GREATEST(attempts,$4),
         actual_cost_microunits=actual_cost_microunits+$5,
         completed_at=now(),lease_expires_at=NULL,lease_token=NULL
     WHERE request_id=$1 AND status='RESERVED' AND lease_token=$6
     RETURNING request_id`,
    [args.requestId, args.status, args.provider || null, Math.max(0, Math.trunc(args.attempts || 0)), Math.max(0, Math.trunc(args.actualCostMicrounits || 0)), args.leaseToken],
  );
  return Boolean(result.rowCount);
}

/**
 * Release an admitted reservation that never reached a provider (for example
 * when neither Groq nor Gemini is configured, or every route deferred before
 * a request). A fresh reservation stops counting toward the call cap and
 * retains no reservation or actual cost.
 *
 * A reopened reservation may already carry actual spend from its expired
 * owner. That spend and its call-cap slot must survive this release: zeroing
 * either would let later calls reuse budget that was already spent. Such a
 * row stays FAILED. A reservation with no retained spend is deleted rather
 * than left as a terminal BUDGET_SKIPPED row, so a later retry for the same
 * metadata/day can admit a fresh reservation after a temporary route
 * deferral instead of being rejected as idempotent for the rest of the day.
 * The lease token fences a stale worker from releasing a replacement owner.
 */
export async function releaseNativeVocabularyAiRun(args: {
  requestId: string;
  leaseToken: string;
}): Promise<boolean> {
  const db = await getDb();
  const result = await db.query(
    `WITH released AS (
       DELETE FROM native_vocabulary_ai_runs
       WHERE request_id=$1 AND status='RESERVED' AND lease_token=$2
         AND actual_cost_microunits <= 0
       RETURNING request_id
     ), retained AS (
       UPDATE native_vocabulary_ai_runs
       SET status='FAILED',provider=NULL,attempts=0,
           reserved_cost_microunits=0,
           response_payload=NULL,completed_at=now(),lease_expires_at=NULL,lease_token=NULL
       WHERE request_id=$1 AND status='RESERVED' AND lease_token=$2
         AND actual_cost_microunits > 0
       RETURNING request_id
     )
     SELECT request_id FROM released
     UNION ALL
     SELECT request_id FROM retained`,
    [args.requestId, args.leaseToken],
  );
  return result.rowCount > 0;
}

export interface QueryRunProgress {
  runId: string;
  pagesCompleted: number;
  nextPageToken: string | null;
  resumeMode: 'TOKEN' | 'REWALK' | 'OFFSET' | 'NONE';
  runQuotaBudgetUnits: number;
  runQuotaConsumedUnits: number;
  continuationStatus: 'RUNNING' | 'DEFERRED_QUOTA' | 'DEFERRED_TIME' | 'COMPLETE' | 'FAILED' | 'RESUME_UNAVAILABLE';
  deferredUntil: string | null;
  lastPageAt: string | null;
  explorationPagesRemaining: number;
  effectiveMaxPages: number | null;
  effectiveBindingBound: 'SAFETY' | 'PROVIDER' | 'RUN_BUDGET' | 'TREATMENT' | 'TRIAL' | null;
  resumeCount: number;
  resumeRewalkCount: number;
  continuedFromRunId: string | null;
  continuedToRunId: string | null;
  continuationSegment: number;
}

function rowToQueryRunProgress(row: Record<string, unknown>): QueryRunProgress {
  return {
    runId: String(row.id),
    pagesCompleted: Number(row.pages_completed || 0),
    nextPageToken: row.next_page_token ? String(row.next_page_token) : null,
    resumeMode: (String(row.resume_mode || 'NONE') as QueryRunProgress['resumeMode']),
    runQuotaBudgetUnits: Number(row.run_quota_budget_units || 0),
    runQuotaConsumedUnits: Number(row.run_quota_consumed_units || 0),
    continuationStatus: (String(row.continuation_status || 'RUNNING') as QueryRunProgress['continuationStatus']),
    deferredUntil: iso(row.deferred_until),
    lastPageAt: iso(row.last_page_at),
    explorationPagesRemaining: Number(row.exploration_pages_remaining || 0),
    effectiveMaxPages: row.effective_max_pages == null ? null : Number(row.effective_max_pages),
    effectiveBindingBound: (row.effective_binding_bound
      ? String(row.effective_binding_bound)
      : null) as QueryRunProgress['effectiveBindingBound'],
    resumeCount: Number(row.resume_count || 0),
    resumeRewalkCount: Number(row.resume_rewalk_count || 0),
    continuedFromRunId: row.continued_from_run_id ? String(row.continued_from_run_id) : null,
    continuedToRunId: row.continued_to_run_id ? String(row.continued_to_run_id) : null,
    continuationSegment: Number(row.continuation_segment || 0),
  };
}

export async function getQueryRunProgress(runId: string): Promise<QueryRunProgress | null> {
  const db = await getDb();
  const result = await db.query(`SELECT * FROM query_runs WHERE id=$1`, [runId]);
  return result.rows[0] ? rowToQueryRunProgress(result.rows[0]) : null;
}

export async function updateQueryRunProgress(runId: string, patch: Partial<{
  pagesCompleted: number;
  nextPageToken: string | null;
  resumeMode: 'TOKEN' | 'REWALK' | 'OFFSET' | 'NONE';
  runQuotaBudgetUnits: number;
  runQuotaConsumedUnits: number;
  continuationStatus: QueryRunProgress['continuationStatus'];
  deferredUntil: string | null;
  lastPageAt: string | null;
  explorationPagesRemaining: number;
  effectiveMaxPages: number | null;
  effectiveBindingBound: QueryRunProgress['effectiveBindingBound'];
  resumeCount: number;
  resumeRewalkCount: number;
}>, clientOverride?: { query: (sql: string, params?: unknown[]) => Promise<unknown> }): Promise<void> {
  const columns: string[] = [];
  const values: unknown[] = [];
  const add = (column: string, value: unknown) => {
    values.push(value);
    columns.push(`${column}=$${values.length + 1}`);
  };
  if (patch.pagesCompleted !== undefined) add('pages_completed', patch.pagesCompleted);
  if (patch.nextPageToken !== undefined) add('next_page_token', patch.nextPageToken);
  if (patch.resumeMode !== undefined) add('resume_mode', patch.resumeMode);
  if (patch.runQuotaBudgetUnits !== undefined) add('run_quota_budget_units', patch.runQuotaBudgetUnits);
  if (patch.runQuotaConsumedUnits !== undefined) add('run_quota_consumed_units', patch.runQuotaConsumedUnits);
  if (patch.continuationStatus !== undefined) add('continuation_status', patch.continuationStatus);
  if (patch.deferredUntil !== undefined) add('deferred_until', patch.deferredUntil);
  if (patch.lastPageAt !== undefined) add('last_page_at', patch.lastPageAt);
  if (patch.explorationPagesRemaining !== undefined) add('exploration_pages_remaining', patch.explorationPagesRemaining);
  if (patch.effectiveMaxPages !== undefined) add('effective_max_pages', patch.effectiveMaxPages);
  if (patch.effectiveBindingBound !== undefined) add('effective_binding_bound', patch.effectiveBindingBound);
  if (patch.resumeCount !== undefined) add('resume_count', patch.resumeCount);
  if (patch.resumeRewalkCount !== undefined) add('resume_rewalk_count', patch.resumeRewalkCount);
  if (!columns.length) return;
  const runner = clientOverride || await getDb();
  await runner.query(`UPDATE query_runs SET ${columns.join(',')} WHERE id=$1`, [runId, ...values]);
}

export async function markQueryRunDeferred(runId: string, status: 'DEFERRED_QUOTA' | 'DEFERRED_TIME', deferredUntil: string): Promise<void> {
  const db = await getDb();
  await db.query(
    `UPDATE query_runs SET continuation_status=$2,deferred_until=$3 WHERE id=$1 AND status NOT IN ('COMPLETED','FAILED')`,
    [runId, status, deferredUntil],
  );
}

export async function markQueryRunResumeUnavailable(runId: string, reason: string): Promise<void> {
  const db = await getDb();
  const current = await db.query(`SELECT status FROM query_runs WHERE id=$1`, [runId]);
  const status = String(current.rows[0]?.status || '');
  // Terminal runs own their outcome. A stale reconciler candidate must never
  // relabel a completed run or overwrite a genuine failure.
  if (status === 'COMPLETED' || status === 'FAILED') return;
  const message = reason.slice(0, 2000);
  // Reuse the terminal-failure path so the query reservation, quota
  // reservation, accounting attribution, and best-effort observation capture
  // all run exactly as they do for a provider failure.
  await failQueryRun(runId, new Error(message), true);
  await db.query(
    `UPDATE query_runs SET continuation_status='RESUME_UNAVAILABLE',error=$2
     WHERE id=$1 AND status='FAILED' AND continuation_status='FAILED' AND error=$2`,
    [runId, message],
  );
}

export interface ContinuationRunSegment {
  parentRunId: string;
  childRunId: string;
  segment: number;
  nextPageToken: string | null;
  resumeMode: 'TOKEN' | 'REWALK' | 'OFFSET' | 'NONE';
}

/**
 * Linked continuation segment for the hard page ceiling. The parent run
 * completes truthfully at PAGE_CEILING and the child carries the preserved
 * provider cursor/mode plus the exploration/trial/depth linkage. The child is
 * a new run, so it must compute and store its own fair-share quota budget at
 * its first page (report §6.4); copying the parent's full budget would let the
 * segment spend the same allocation twice. This is what makes the 50-page
 * ceiling a safety boundary instead of a dead end.
 *
 * The child is created and linked while the parent is still active. The
 * caller enqueues the child job and only then completes the parent, so a
 * transient create/enqueue failure leaves the parent retryable instead of
 * permanently dropping the continuation.
 */
export async function createContinuationRunSegment(args: {
  parentRunId: string;
  nextPageToken: string | null;
  resumeMode: 'TOKEN' | 'REWALK' | 'OFFSET' | 'NONE';
  explorationPagesRemaining?: number;
  /**
   * Provider handoff for the official-quota fallback. Absent means the child
   * inherits the parent allocation exactly as before.
   */
  providerOverride?: ProviderAllocation;
  metadataPatch?: Record<string, unknown>;
}): Promise<ContinuationRunSegment> {
  const db = await getDb();
  const client = await db.connect();
  try {
    await client.query('BEGIN');
    const parentResult = await client.query(`SELECT * FROM query_runs WHERE id=$1 FOR UPDATE`, [args.parentRunId]);
    if (!parentResult.rows[0]) throw new Error('QUERY_RUN_NOT_FOUND');
    const parent = parentResult.rows[0];
    if (parent.continued_to_run_id) {
      await client.query('COMMIT');
      return {
        parentRunId: args.parentRunId,
        childRunId: String(parent.continued_to_run_id),
        segment: Number(parent.continuation_segment || 0) + 1,
        nextPageToken: args.nextPageToken,
        resumeMode: args.resumeMode,
      };
    }
    const segment = Number(parent.continuation_segment || 0) + 1;
    const inheritedProvider = providerSnapshot(parent.provider_allocation_snapshot as ProviderAllocation);
    const provider = args.providerOverride ? providerSnapshot(args.providerOverride) : inheritedProvider;
    const quotaReserved = args.providerOverride && provider.costDomain === 'YOUTUBE_INNERTUBE_FREE'
      ? 0
      : Number(parent.quota_reserved || 0);
    const parentMetadata = parent.metadata && typeof parent.metadata === 'object' ? parent.metadata : {};
    const metadata = args.metadataPatch
      ? { ...parentMetadata, ...args.metadataPatch }
      : parentMetadata;
    const child = await client.query(
      `INSERT INTO query_runs(
         query_id,country,source,selection_strategy,selection_reason,retrieval_lane,search_ordering,
         quota_reserved,metadata,allocation_origin,retrieval_config_key,retrieval_treatment_origin,
         provider_key,retrieval_surface,provider_capability,cost_domain,provider_allocation_snapshot,
         status,scheduled_at,pages_completed,next_page_token,resume_mode,run_quota_budget_units,
         run_quota_consumed_units,continuation_status,exploration_pages_remaining,continued_from_run_id,
         continuation_segment,requested_page_depth
       )
       SELECT query_id,country,source,selection_strategy,selection_reason,retrieval_lane,search_ordering,
         $7,$8::jsonb,allocation_origin,retrieval_config_key,retrieval_treatment_origin,
         $9,$10,$11,$12,$13::jsonb,
         'SCHEDULED',now(),0,$2,$3,0,0,'RUNNING',$4,$1::text,$5,requested_page_depth
       FROM query_runs WHERE id=$6::uuid RETURNING id`,
      [
        args.parentRunId, args.nextPageToken, args.resumeMode,
        Math.max(0, Math.trunc(args.explorationPagesRemaining || 0)), segment,
        args.parentRunId, quotaReserved, JSON.stringify(metadata),
        provider.providerKey, provider.retrievalSurface, provider.capability,
        provider.costDomain, JSON.stringify(provider),
      ],
    );
    const childRunId = String(child.rows[0].id);
    // Link while the parent is still active. completeQueryRun() owns the
    // parent's terminal status and metrics, so this transaction must not mark
    // it COMPLETED (doing so would make the later completion a silent no-op).
    await client.query(
      `UPDATE query_runs SET next_page_token=$2,resume_mode=$3,continued_to_run_id=$4,
         last_page_at=COALESCE(last_page_at,now())
       WHERE id=$1`,
      [args.parentRunId, args.nextPageToken, args.resumeMode, childRunId],
    );
    await client.query('COMMIT');
    return { parentRunId: args.parentRunId, childRunId, segment, nextPageToken: args.nextPageToken, resumeMode: args.resumeMode };
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

/** Persist the durable job that currently owns a query_run. */
export async function setQueryRunJobId(runId: string, jobId: string): Promise<void> {
  const db = await getDb();
  await db.query('UPDATE query_runs SET job_id=$2 WHERE id=$1', [runId, jobId]);
}

export interface QuotaFallbackRunState {
  runId: string;
  providerKey: string;
  costDomain: string;
  pagesCompleted: number;
  allocationOrigin: string;
  searchOrdering: string;
  retrievalTreatmentOrigin: string;
  hasSearchWindow: boolean;
  status: string;
  continuationStatus: string;
  continuedToRunId: string | null;
  continuedFromRunId: string | null;
  explorationPagesRemaining: number;
}

/** Registry proof that the quota-free fallback provider is still servable. */
export async function isInnertubeQuotaFallbackAvailable(): Promise<boolean> {
  const db = await getDb();
  const result = await db.query(
    `SELECT mode,quota_domain,capabilities
       FROM discovery_provider_registry
      WHERE provider_key='youtube-innertube'`,
  );
  const row = result.rows[0];
  return Boolean(row && isQuotaFreeSearchProviderRow(row));
}

export async function getQuotaFallbackRunState(runId: string): Promise<QuotaFallbackRunState | null> {
  const db = await getDb();
  const result = await db.query(
    `SELECT id,provider_key,cost_domain,pages_completed,allocation_origin,search_ordering,
            retrieval_treatment_origin,status,continuation_status,continued_to_run_id,
            continued_from_run_id,exploration_pages_remaining,
            COALESCE(metadata ? 'searchWindow',false) AS has_search_window
       FROM query_runs WHERE id=$1`,
    [runId],
  );
  const row = result.rows[0];
  if (!row) return null;
  return {
    runId: String(row.id),
    providerKey: String(row.provider_key),
    costDomain: String(row.cost_domain),
    pagesCompleted: Number(row.pages_completed || 0),
    allocationOrigin: String(row.allocation_origin || 'LEGACY'),
    searchOrdering: String(row.search_ordering || 'RELEVANCE'),
    retrievalTreatmentOrigin: String(row.retrieval_treatment_origin || 'CONTROL'),
    hasSearchWindow: row.has_search_window === true,
    status: String(row.status || ''),
    continuationStatus: String(row.continuation_status || 'RUNNING'),
    continuedToRunId: row.continued_to_run_id ? String(row.continued_to_run_id) : null,
    continuedFromRunId: row.continued_from_run_id ? String(row.continued_from_run_id) : null,
    explorationPagesRemaining: Number(row.exploration_pages_remaining || 0),
  };
}

/**
 * First-page official quota fallback. A run with zero completed pages has not
 * spent official units, so moving its provider identity to InnerTube is safe
 * and keeps a single-provider run (no mixed official/InnerTube accounting).
 * The migration 201 trigger permits only this marker-gated transition.
 */
export async function retargetQuotaBlockedRunToInnertube(args: {
  runId: string;
  jobId: string;
  provider: ProviderAllocation;
  expectedProviderKey?: string;
}): Promise<boolean> {
  const db = await getDb();
  const client = await db.connect();
  try {
    await client.query('BEGIN');
    const current = await client.query(
      `SELECT provider_key,cost_domain,pages_completed,allocation_origin,search_ordering,
              retrieval_treatment_origin,status,continuation_status,continued_to_run_id,
              continued_from_run_id,
              COALESCE(metadata ? 'searchWindow',false) AS has_search_window
         FROM query_runs WHERE id=$1 FOR UPDATE`,
      [args.runId],
    );
    const row = current.rows[0];
    if (!row
      || String(row.provider_key) !== (args.expectedProviderKey || 'youtube-search')
      || Number(row.pages_completed || 0) !== 0
      || String(row.allocation_origin || 'LEGACY') === 'FRONTIER_CANARY'
      || String(row.search_ordering || 'RELEVANCE') !== 'RELEVANCE'
      || String(row.retrieval_treatment_origin || 'CONTROL') !== 'CONTROL'
      || row.has_search_window === true
      || ['COMPLETED', 'FAILED'].includes(String(row.status || ''))
      || row.continued_to_run_id
      || row.continued_from_run_id) {
      await client.query('COMMIT');
      return false;
    }
    const registry = await client.query(
      `SELECT mode,quota_domain,capabilities
         FROM discovery_provider_registry
        WHERE provider_key=$1 FOR SHARE`,
      [args.provider.providerKey],
    );
    if (!registry.rows[0] || !isQuotaFreeSearchProviderRow(registry.rows[0])) {
      await client.query('COMMIT');
      return false;
    }
    const provider = args.provider;
    const marker = JSON.stringify({ quotaFallbackFrom: 'youtube-search', quotaFallbackAt: new Date().toISOString() });
    await client.query(
      `UPDATE query_runs
          SET provider_key=$2,
              retrieval_surface=$3,
              provider_capability=$4,
              cost_domain=$5,
              provider_allocation_snapshot=$6::jsonb,
              quota_reserved=0,
              provider_reserved_amount=0,
              provider_reservation_id=NULL,
              provider_cursor=COALESCE(provider_cursor,'{}'::jsonb)||$7::jsonb,
              metadata=COALESCE(metadata,'{}'::jsonb)||$8::jsonb,
              resume_mode='REWALK',
              next_page_token=NULL
        WHERE id=$1`,
      [
        args.runId, provider.providerKey, provider.retrievalSurface,
        provider.capability, provider.costDomain, JSON.stringify(provider), marker,
        JSON.stringify({ providerQuotaFallback: { fromProvider: 'youtube-search', toProvider: provider.providerKey, reason: 'OFFICIAL_QUOTA_EXHAUSTED', pagesCompleted: 0, appliedAt: new Date().toISOString() } }),
      ],
    );
    await client.query(
      `UPDATE jobs
          SET payload=payload||jsonb_build_object(
                'provider',$2::jsonb,
                'pageNumber',1,
                'pageToken',NULL
              ),
              updated_at=now()
        WHERE id=$1`,
      [args.jobId, JSON.stringify(provider)],
    );
    await client.query('COMMIT');
    return true;
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

export interface AutonomousQuotaAvailability {
  dailyBudget: number;
  autonomousUnitsUsed: number;
  autonomousUnitsReserved: number;
  remainingAutonomousQuota: number;
}

export async function getAutonomousQuotaAvailability(): Promise<AutonomousQuotaAvailability> {
  const snapshot = await getAutonomousSchedulingSnapshot();
  const dailyBudget = getDailyYouTubeQuotaBudget();
  return {
    dailyBudget,
    autonomousUnitsUsed: snapshot.autonomousUnitsUsed,
    autonomousUnitsReserved: snapshot.autonomousUnitsReserved,
    remainingAutonomousQuota: Math.max(0, dailyBudget - snapshot.autonomousUnitsUsed - snapshot.autonomousUnitsReserved),
  };
}

export interface QueryDemandSignalRecord {
  country: string;
  language: string;
  surface: string;
  normalizedSurface: string;
  provider: string;
  providerSignalId: string | null;
  demandScore: number;
  metadata: Record<string, unknown>;
  observedAt: string;
  expiresAt: string | null;
}

export async function getQueryDemandSignals(country: string, freshOnly = true): Promise<QueryDemandSignalRecord[]> {
  const db = await getDb();
  const result = await db.query(
    `SELECT country,language,signal_surface,normalized_surface,provider,provider_signal_id,demand_score,metadata,observed_at,expires_at
     FROM query_demand_signals WHERE country=$1 AND ($2::boolean IS NOT TRUE OR expires_at IS NULL OR expires_at > now())
     ORDER BY demand_score DESC, observed_at DESC`,
    [canonicalCountry(country), freshOnly],
  );
  return result.rows.map((row: Record<string, unknown>) => ({
    country: String(row.country),
    language: String(row.language || 'und'),
    surface: String(row.signal_surface),
    normalizedSurface: String(row.normalized_surface),
    provider: String(row.provider),
    providerSignalId: row.provider_signal_id ? String(row.provider_signal_id) : null,
    demandScore: Number(row.demand_score || 0),
    metadata: (row.metadata && typeof row.metadata === 'object' ? row.metadata : {}) as Record<string, unknown>,
    observedAt: iso(row.observed_at) || new Date().toISOString(),
    expiresAt: iso(row.expires_at),
  }));
}

export async function upsertQueryDemandSignals(signals: Array<Omit<QueryDemandSignalRecord, 'observedAt'> & { observedAt?: string }>): Promise<number> {
  if (!signals.length) return 0;
  const db = await getDb();
  let written = 0;
  // Refresh the full mutable payload on the identity index. DO NOTHING left a
  // stale score/expiry in place forever, so a recovered provider signal could
  // never displace the degraded row that shared its identity.
  for (const signal of signals) {
    const result = await db.query(
      `INSERT INTO query_demand_signals(country,language,signal_surface,normalized_surface,provider,provider_signal_id,demand_score,metadata,observed_at,expires_at)
       VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
       ON CONFLICT (country, normalized_surface, provider, (COALESCE(provider_signal_id, '')))
       DO UPDATE SET
         language=EXCLUDED.language,
         signal_surface=EXCLUDED.signal_surface,
         demand_score=EXCLUDED.demand_score,
         metadata=EXCLUDED.metadata,
         observed_at=EXCLUDED.observed_at,
         expires_at=EXCLUDED.expires_at`,
      [
        canonicalCountry(signal.country), signal.language, signal.surface, signal.normalizedSurface,
        signal.provider, signal.providerSignalId || null, signal.demandScore,
        JSON.stringify(signal.metadata || {}), signal.observedAt || new Date().toISOString(), signal.expiresAt || null,
      ],
    );
    written += result.rowCount || 0;
  }
  return written;
}

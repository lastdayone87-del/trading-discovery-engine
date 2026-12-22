import {
  acquireSchedulerLock,
  getAppSetting,
  getCountryVocabularies,
  getDb,
  getExcludedCountries,
  getSchedulerState,
  recoverStaleJobs,
  releaseSchedulerLock,
  scheduleAutonomousQueryRuns,
  setAppSetting,
  setQueryCollection,
  updateSchedulerState,
  getDailyYouTubeQuotaBudget
} from './db';
import { SUPPORTED_DORMANT_COUNTRIES, SUPPORTED_PRODUCTION_COUNTRIES } from '../src/data/initial_countries';
import { assertCountryAllowed } from './countryExclusion';
import { countryIdentityKey } from './countryExclusionRules';
import { authorizeCountryNativeAllocationQuery, selectNextQueryForCountry } from './queryIntelligence';
import { NATIVE_QUERY_REFRESH_MIN_ACTIVE } from './queryPlanner';
import {
  selectExperimentalQueryForCountry,
  normalizeSelectionExperimentRequest,
  type NormalizedSelectionExperiment,
  type SelectionExperimentObservation,
  type SelectionExperimentRequest,
} from './querySelectionExperiments';
import { calculateDiscoveryCapacity, resolveAdaptiveDiscoverySizing, resolveAdaptiveIntervalMs, type AdaptiveDiscoverySizing } from './discoverySchedulerPolicy';
import { getAllocatedResearchQuery, markResearchActionQueued, rejectResearchAction } from './persistentResearch';
import { sweepRelationshipCanarySeeds } from './relationshipCanarySeeds';
import { materializeGeneratedQueryProposalsForCountry } from './discoveryProposalGenerators';
import { materializeAdmittedGeneratedQueriesForCountry, materializedGeneratedTargetDimensions } from './generatedQueryMaterialization';
import { promoteStrandedProposedCandidates } from './strandedQueryPromotion';
import { frontierNeighborhoodMismatchFor, laneAgnosticGeneratedLineage, lineageBaseDimensionsMatch } from './frontierLineage';
import { createNeighborhoodKey } from './discoveryNeighborhood';
import { discoveryDiversityKeys } from './discoveryDiversity';
import { selectQueryArm } from './queryDiscoveryArms';
import { runPersistentResearchCycle } from './persistentResearchController';
import { creatorIntelligenceChecksum } from './creatorIntelligence/contracts';
import { bindCreatorCanaryQueryRun, type CreatorCanaryAssignment } from './creatorIntelligence/canary';
import { allocateCreatorSearchAuthority } from './creatorIntelligence/authority';
import { evaluateAutonomousQueryAuthority, isDemandSignalRecord } from './autonomousQueryAuthority';
import {
  type GeographicAllocationIntent,
  evaluateShadowFrontierAllocation,
  commitAllocationQueryRun,
  releaseAllocationDecision,
  quarantineUnexecutableAllocation,
  markAllocationDecisionDeferred
} from './discoveryFrontierAllocator';
import { getAutonomousQueueDepth, reconcileYouTubeQuotaRolloverAndGetAutonomousSnapshot } from './quotaRolloverReconciliation';
import { materializeAdaptiveDiscoveryPilotProposals } from './adaptiveDiscoveryPilot';
import { materializeStoredExternalOsintProposals } from './externalOsint';
import { randomUUID } from 'node:crypto';
import { createDiscoveryCycleDiagnostics, recordDiscoveryCandidateDiagnostic, sanitizeSchedulingError, type DiscoveryCandidateDiagnostic, type DiscoveryCandidateDiagnosticPatch, type DiscoveryCycleDiagnostics } from './discoveryTelemetry';
import { schedulingErrorDiagnostics } from './discoverySchedulingDiagnostics';
import { resolveSearchWorkerCount } from './classificationDecoupling';
import { isDeterministicLineageFailure, parseLineageFailureState, nextLineageFailureState, clearedLineageFailureState, lineageExclusionKey } from './schedulingLineageGuard';

export type DiscoveryScopeMode = 'GLOBAL' | 'SELECTED_COUNTRIES';

interface DiscoveryProducerReport {
  country: string;
  query: string;
  strategy: string;
  discoveredCount: number;
  uniqueCount: number;
  qualityCreatorsCount: number;
  performanceScore: number;
  newCollection: string;
  summary: string;
  queuedCount?: number;
  queries?: string[];
  isPaused?: boolean;
  queueDepth?: number;
  remainingAutonomousQuota?: number;
  diagnostics?: DiscoveryCycleDiagnostics;
}

interface DiscoveryCycleStatus {
  isRunning: boolean;
  isPaused: boolean;
  scope: DiscoveryScopeMode;
  selectedCountries: string[];
  lastRunTime?: string;
  nextScheduledTime?: string;
  lastReport?: DiscoveryProducerReport;
  schedulerIntervalMinutes: number;
  batchSize: number;
  targetQueueDepth: number;
  dailyQuotaBudget: number;
  /** Effective wake interval after adaptive clamping (minutes). */
  effectiveSchedulerIntervalMinutes?: number;
  /** Last computed adaptive sizing (throughput snapshot). */
  adaptiveSizing?: AdaptiveDiscoverySizing;
}

interface DiscoveryConfig {
  intervalMinutes: number;
  batchSize: number;
  targetQueueDepth: number;
  dailyQuotaBudget: number;
  autonomousQuotaPercent: number;
}

let schedulerHandle: NodeJS.Timeout | null = null;
let currentCountryIndex = 0;
let isCycleRunning = false;
let lastRunTime: string | undefined;
let nextScheduledTime: string | undefined;
let lastAdaptiveTargetQueueDepth: number | undefined;
let lastAdaptiveSizing: AdaptiveDiscoverySizing | undefined;
let lastReport: DiscoveryProducerReport | undefined;

async function numericSetting(key: string, envKey: string, fallback: number, min: number, max: number): Promise<number> {
  const value = Number(await getAppSetting(key, process.env[envKey] || String(fallback)));
  return Math.min(max, Math.max(min, Number.isFinite(value) ? value : fallback));
}

/** Code fallback for the autonomous queue watermark when neither the
 * database nor the environment supplies a value. Production holds an
 * explicit database value of 30, which keeps winning over this fallback. */
export const DISCOVERY_TARGET_QUEUE_DEPTH_DEFAULT = 30;
/**
 * Pure queue-depth resolution with the same precedence as numericSetting:
 * database value first, environment value second, code fallback last,
 * clamped to [1, 500]. Non-numeric input falls back to the default.
 * Unit-testable without a database; the async setting reads stay at the
 * call site in getDiscoveryConfig.
 */
export function resolveDiscoveryTargetQueueDepth(
  dbValue: string | undefined,
  envValue: string | undefined,
): number {
  const raw = (dbValue ?? '') !== '' ? dbValue as string
    : (envValue ?? '') !== '' ? envValue as string
    : String(DISCOVERY_TARGET_QUEUE_DEPTH_DEFAULT);
  const parsed = Number(raw);
  return Math.min(500, Math.max(1, Number.isFinite(parsed) ? parsed : DISCOVERY_TARGET_QUEUE_DEPTH_DEFAULT));
}

/**
 * Records a deterministic lineage scheduling failure against a query:
 * updates the cross-cycle failure state in generation_metadata and, at
 * the 3-distinct-cycle threshold, applies the reversible 6h dormancy
 * via next_eligible_at (never shortening an existing longer dormancy).
 * Best-effort: callers catch and log; the per-cycle exclusion set is
 * the primary protection within a cycle.
 */
async function recordLineageFailureForQuery(queryId: number, cycleId: string, errorCode: string): Promise<void> {
  const db = await getDb();
  const client = await db.connect();
  try {
    await client.query('BEGIN');
    const result = await client.query(`SELECT generation_metadata FROM query_library WHERE id=$1 FOR UPDATE`, [queryId]);
    if (!result.rows[0]) { await client.query('COMMIT'); return; }
    const metadata = (result.rows[0].generation_metadata && typeof result.rows[0].generation_metadata === 'object')
      ? result.rows[0].generation_metadata as Record<string, unknown>
      : {};
    const next = nextLineageFailureState(parseLineageFailureState(metadata), cycleId, new Date(), errorCode);
    // Merge only the lineageFailure key in SQL: other writers (saturation
    // evidence) keep their keys even if they raced the snapshot above.
    const lineagePatch = JSON.stringify({ lineageFailure: next.state });
    if (next.applyDormancy && next.dormancyUntilIso) {
      await client.query(
        `UPDATE query_library SET generation_metadata=COALESCE(generation_metadata,'{}'::jsonb) || $2::jsonb, next_eligible_at=GREATEST(COALESCE(next_eligible_at,$3::timestamptz),$3::timestamptz) WHERE id=$1`,
        [queryId, lineagePatch, next.dormancyUntilIso],
      );
    } else {
      await client.query(`UPDATE query_library SET generation_metadata=COALESCE(generation_metadata,'{}'::jsonb) || $2::jsonb WHERE id=$1`, [queryId, lineagePatch]);
    }
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

/** Resets the cross-cycle lineage failure counter after a successful schedule. */
async function clearLineageFailureForQuery(queryId: number, cycleId: string): Promise<void> {
  const db = await getDb();
  const client = await db.connect();
  try {
    await client.query('BEGIN');
    const result = await client.query(`SELECT generation_metadata FROM query_library WHERE id=$1 FOR UPDATE`, [queryId]);
    const metadata = result.rows[0]?.generation_metadata;
    if (!metadata || typeof metadata !== 'object') { await client.query('COMMIT'); return; }
    const previous = parseLineageFailureState(metadata);
    if (!previous || previous.distinctCycles === 0) { await client.query('COMMIT'); return; }
    await client.query(
      `UPDATE query_library SET generation_metadata=COALESCE(generation_metadata,'{}'::jsonb) || $2::jsonb WHERE id=$1`,
      [queryId, JSON.stringify({ lineageFailure: clearedLineageFailureState(cycleId, new Date()) })],
    );
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

async function getDiscoveryConfig(): Promise<DiscoveryConfig> {
  return {
    intervalMinutes: await numericSetting('discovery_interval_minutes', 'DISCOVERY_INTERVAL_MINUTES', 5, 1, 60),
    batchSize: await numericSetting('discovery_batch_size', 'DISCOVERY_BATCH_SIZE', 5, 1, 150),
    targetQueueDepth: resolveDiscoveryTargetQueueDepth(
      await getAppSetting('discovery_target_queue_depth', ''),
      process.env.DISCOVERY_TARGET_QUEUE_DEPTH,
    ),
    dailyQuotaBudget: getDailyYouTubeQuotaBudget(),
    autonomousQuotaPercent: await numericSetting('discovery_autonomous_quota_percent', 'DISCOVERY_AUTONOMOUS_QUOTA_PERCENT', 70, 1, 100)
  };
}

export async function isQueryIntelligencePaused(): Promise<boolean> {
  return await getAppSetting('query_intelligence_paused', 'false') === 'true';
}

export async function pauseQueryIntelligence(): Promise<{ message: string; isPaused: boolean }> {
  await setAppSetting('query_intelligence_paused', 'true');
  return { message: 'Query Intelligence safely paused. Current state and queue preserved.', isPaused: true };
}

export async function resumeQueryIntelligence(): Promise<{ message: string; isPaused: boolean }> {
  await setAppSetting('query_intelligence_paused', 'false');
  return { message: 'Query Intelligence resumed. Continuing from saved discovery state.', isPaused: false };
}

/**
 * Pure autonomous sweep resolution (testable without a database). Applies, in
 * order: supported-registry intersection (custom/stale DB vocabularies outside
 * the registry can never be swept — their creators could not enter the
 * catalog since REJECT_UNSUPPORTED), exclusion list, explicit
 * selected-countries scope, dormant-scope preservation, then an explicit
 * single-target override (manual/cross-border stays valid, including
 * out-of-registry targets when deliberately requested).
 *
 * Dormant-scope preservation never overrides a direct operator selection: a
 * dormant supported country that is explicitly present in the persistent
 * prioritized scope is promoted into active sweeping. Removing it from the
 * selection restores the normal dormant behavior. Dormant status therefore
 * gates only unselected sweeping.
 *
 * A deliberate single-target override (targetCountry) bypasses the
 * registry/scope/dormant filters by design, including out-of-registry targets
 * when deliberately requested. Hard-excluded countries can never pass, even
 * as a direct target: the resolver drops them, runAutonomousDiscoveryCycle
 * asserts the target via assertCountryAllowed before resolving countries,
 * and the queue worker asserts every job country again before spending
 * quota.
 */
export function resolveAutonomousCountries(
  vocabCountries: string[],
  excludedNames: string[],
  selectedCountries: string[],
  scope: DiscoveryScopeMode,
  targetCountry?: string | null,
): string[] {
  const supported = new Set(
    (SUPPORTED_PRODUCTION_COUNTRIES as readonly string[]).map(country =>
      country.normalize('NFKC').trim().toLocaleLowerCase('en'),
    ),
  );
  // Exclusions are matched by canonical identity (`DE` == `Germany`), the
  // same vocabulary used by findCountryExclusion and the operator-visible SQL.
  // A literal comparison here would keep scheduling a country that every
  // later execution gate rejects.
  const excluded = new Set(excludedNames.map(countryIdentityKey));
  const selectedScope = new Set(selectedCountries.map(country => country.toLowerCase()));
  let countries = vocabCountries.filter(country =>
    supported.has(country.normalize('NFKC').trim().toLocaleLowerCase('en')) &&
    !excluded.has(countryIdentityKey(country)),
  );
  if (scope === 'SELECTED_COUNTRIES' && selectedScope.size > 0) {
    countries = countries.filter(country => selectedScope.has(country.toLowerCase()));
  }
  const dormant = new Set(SUPPORTED_DORMANT_COUNTRIES.map(country => country.toLowerCase()));
  // The spare applies only while SELECTED_COUNTRIES carries an explicit
  // selection: in GLOBAL mode (or with an empty selection) a retained
  // selected_countries setting must never promote anything.
  const selectionActive = scope === 'SELECTED_COUNTRIES' && selectedScope.size > 0;
  countries = countries.filter(
    country => !dormant.has(country.toLowerCase()) || (selectionActive && selectedScope.has(country.toLowerCase())),
  );
  // A deliberate single target bypasses the registry/scope/dormant filters,
  // but never the hard-exclusion list: an excluded direct target resolves to
  // nothing here (in addition to the assertCountryAllowed gates at cycle
  // entry and in the worker), so no caller can sweep it by requesting it
  // directly.
  if (targetCountry) countries = excluded.has(countryIdentityKey(targetCountry)) ? [] : [targetCountry];
  return countries;
}

/**
 * Pure persistent-scope promotion decision (testable without a database).
 * Returns the promotion basis for an explicitly selected country only:
 * 'PERSISTENT_SCOPE_SELECTION' for persistent SELECTED_COUNTRIES membership,
 * 'DIRECT_TARGET' for a direct on-demand targetCountry, null otherwise.
 * GLOBAL sweeping without a manual target never promotes, so dormant behavior
 * is fully restored once the selection is gone. The basis (not just a flag)
 * is threaded into planning metadata so audit records distinguish the
 * authorization source.
 */
export function resolveScopePromotion(
  scope: DiscoveryScopeMode,
  selectedCountries: string[],
  legacyCountry: string,
  targetCountry?: string | null,
): 'PERSISTENT_SCOPE_SELECTION' | 'DIRECT_TARGET' | null {
  const selectedScope = new Set(selectedCountries.map(country => country.toLowerCase()));
  if (!!targetCountry && legacyCountry.toLowerCase() === targetCountry.toLowerCase()) return 'DIRECT_TARGET';
  if (scope === 'SELECTED_COUNTRIES' && selectedScope.has(legacyCountry.toLowerCase())) {
    return 'PERSISTENT_SCOPE_SELECTION';
  }
  return null;
}

export function parseDiscoveryScopeSelection(raw: string): string[] {
  // Fail closed: a malformed/invalid persisted selection must never silently
  // become an empty valid selection. An empty array is the only valid empty
  // state (genuine intentional deselection) and parses cleanly below.
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error('DISCOVERY_SCOPE_SELECTION_MALFORMED');
  }
  if (!Array.isArray(parsed)) throw new Error('DISCOVERY_SCOPE_SELECTION_MALFORMED');
  for (const entry of parsed) {
    if (typeof entry !== 'string') throw new Error('DISCOVERY_SCOPE_SELECTION_MALFORMED');
  }
  return parsed as string[];
}

export function parseDiscoveryScopeMode(raw: unknown): DiscoveryScopeMode {
  // Fail closed: only values the scope API can persist are valid. A malformed
  // mode must throw (retryable) rather than collapse to GLOBAL, which would
  // read a persistent promotion as "deselected" and let the worker
  // permanently completeJob the promoted job instead of retrying.
  if (raw !== 'GLOBAL' && raw !== 'SELECTED_COUNTRIES') {
    throw new Error('DISCOVERY_SCOPE_SELECTION_MALFORMED');
  }
  return raw;
}

export async function getDiscoveryScope(): Promise<{ scope: DiscoveryScopeMode; selectedCountries: string[] }> {
  // Single-statement snapshot: both settings are read in one query so a scope
  // save committing between two reads can never tear the decision (old mode
  // with a new country list or vice versa). Fail closed and retryable: a
  // settings-read DB failure propagates (so the worker hits failJob/retry),
  // and malformed/invalid stored values throw via parseDiscoveryScopeMode /
  // parseDiscoveryScopeSelection instead of collapsing to defaults. Either
  // failure therefore errors the attempt before any completeJob decision, for
  // both PERSISTENT_SCOPE_SELECTION and DIRECT_TARGET paths. Missing rows
  // keep the established defaults (GLOBAL / genuine empty selection).
  const db = await getDb();
  const res = await db.query(
    'SELECT setting_key, setting_value FROM app_settings WHERE setting_key IN ($1, $2)',
    ['query_intelligence_discovery_scope', 'query_intelligence_selected_countries'],
  );
  const byKey = new Map<string, unknown>(res.rows.map((row: { setting_key: string; setting_value: unknown }) => [row.setting_key, row.setting_value]));
  const scope = parseDiscoveryScopeMode(byKey.has('query_intelligence_discovery_scope') ? byKey.get('query_intelligence_discovery_scope') : 'GLOBAL');
  const raw = byKey.has('query_intelligence_selected_countries') ? byKey.get('query_intelligence_selected_countries') : '[]';
  return { scope, selectedCountries: parseDiscoveryScopeSelection(String(raw)) };
}

/**
 * Shared live-scope promotion decision for the scheduler and the queue
 * worker. Both call sites resolve through this helper (rather than inlining
 * resolveScopePromotion with different argument shapes) so the value
 * computation is covered once, at runtime, with realistic scope objects.
 */
export function resolveScopePromotionForScope(
  scope: { scope: DiscoveryScopeMode; selectedCountries: string[] },
  country: string,
  targetCountry?: string | null,
): 'PERSISTENT_SCOPE_SELECTION' | 'DIRECT_TARGET' | null {
  return resolveScopePromotion(scope.scope, scope.selectedCountries, country, targetCountry);
}

export async function setDiscoveryScope(scope: DiscoveryScopeMode, selectedCountries: string[]): Promise<{ scope: DiscoveryScopeMode; selectedCountries: string[] }> {
  const cleanCountries = Array.from(new Set(selectedCountries.map(country => country.trim()).filter(Boolean)));
  // Both settings commit atomically: a worker reading mid-save must never
  // observe the new mode with the previous country list (or vice versa),
  // which would tear the live scope decision at execution authority.
  const db = await getDb();
  const client = await db.connect();
  try {
    await client.query('BEGIN');
    await client.query(
      'INSERT INTO app_settings(setting_key,setting_value) VALUES($1,$2) ON CONFLICT(setting_key) DO UPDATE SET setting_value=excluded.setting_value',
      ['query_intelligence_discovery_scope', scope],
    );
    await client.query(
      'INSERT INTO app_settings(setting_key,setting_value) VALUES($1,$2) ON CONFLICT(setting_key) DO UPDATE SET setting_value=excluded.setting_value',
      ['query_intelligence_selected_countries', JSON.stringify(cleanCountries)],
    );
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
  return { scope, selectedCountries: cleanCountries };
}

/** Schedulable-supply count gating background proposal generation (see generatedProposalsDue). */
export const GENERATED_ELIGIBLE_COUNT_SQL = `SELECT count(*)::int AS n FROM query_library
    WHERE status='ACTIVE' AND collection<>'REJECTED' AND LOWER(country)=LOWER($1)
      AND (next_eligible_at IS NULL OR next_eligible_at <= now())
      AND (novelty_cooldown_until IS NULL OR novelty_cooldown_until <= now())
      AND COALESCE(lifecycle_state,'EXPLORING')<>'RETIRED_EXHAUSTED'
      AND COALESCE(generation_metadata->>'queryTemplate','')<>'EXTRACTED_STANDALONE'
      AND COALESCE(generation_metadata->>'extractedQueryPaused','')<>'true'
      AND COALESCE(generation_metadata->>'queryHold','')=''
      AND NOT (COALESCE(generation_metadata->'countryNativeAllocation'->>'targetNeighborhoodKey','')<>''
               AND COALESCE(generation_metadata->'countryNativeAllocation'->>'materialized','')<>'true')`;

/** Proposals are due when eligible supply is below the shared native-refresh floor; unknown count (query failed) fails closed. */
export function generatedProposalsDue(eligibleCount: number | null): boolean {
  return eligibleCount !== null && eligibleCount < NATIVE_QUERY_REFRESH_MIN_ACTIVE;
}

/**
 * Stage 0 all-country ramp: generation is paced per country by the generator
 * interval settings instead of hard-gating above-floor countries out. A
 * failed eligible-count read still fails closed.
 */
export function generatedProposalsDueForAllCountries(eligibleCount: number | null): boolean {
  return eligibleCount !== null;
}

export const GENERATED_MATERIALIZATION_LIMIT = 25;
export const GENERATED_COUNTRY_CONCURRENCY = 4;

/** Process-wide single-flight guard: detached country batches never overlap across cycles. */
let generatedMaterializationInFlight = false;

/**
 * Produces a quota-paced batch of durable work. It deliberately performs no
 * YouTube or channel processing; workers are the only autonomous executors.
 */
export async function runAutonomousDiscoveryCycle(targetCountry?: string, providerTarget?: { targetProviderKey?: string; requiredCapability?: string; allocationType?: string; maxRuns?: number; allowShadowProvider?: boolean; geographicAllocationIntent?: GeographicAllocationIntent }, requestId?: string, experiment?: SelectionExperimentRequest | NormalizedSelectionExperiment | null): Promise<DiscoveryProducerReport & { logs: string[]; isPaused?: boolean }> {
  if (targetCountry) await assertCountryAllowed(targetCountry, 'autonomous_cycle');
  if (isCycleRunning) throw new Error('An autonomous discovery producer cycle is already in progress.');

  const workerId = `autonomous_producer_${process.pid}`;
  const cycleId = randomUUID();
  const diagnostics: DiscoveryCycleDiagnostics = createDiscoveryCycleDiagnostics({ cycleId, requestId, targetCountry });
  type CandidateDiagnosticState = DiscoveryCandidateDiagnosticPatch & { legacyCountry?: string; attempt?: number };
  let candidateDiagnosticRecorded = false;
  const recordCandidateDiagnostic = (patch: CandidateDiagnosticState) => {
    if (candidateDiagnosticRecorded) return;
    candidateDiagnosticRecorded = true;
    const { legacyCountry, attempt, disposition = 'FAILED', reasonCode = 'UNKNOWN_SCHEDULING_FAILURE', ...rest } = patch;
    const candidate: DiscoveryCandidateDiagnostic = {
      cycleId, requestId, targetCountry,
      legacyCountry: legacyCountry || targetCountry || 'MULTI',
      attempt: attempt || diagnostics.candidateAttempts,
      disposition, reasonCode,
      ...rest
    };
    recordDiscoveryCandidateDiagnostic(diagnostics, candidate);
  };
  if (!await acquireSchedulerLock('autonomous_discovery', workerId)) {
    throw new Error('Autonomous discovery scheduler lock is already held by another producer.');
  }

  isCycleRunning = true;
  const logs: string[] = [];
  const log = (message: string) => {
    logs.push(message);
    console.log(`[Autonomous Producer] ${message}`);
  };

  try {
    // Direct targets bypass the pause gate by design (operator on-demand),
    // but benchmark-designated attempts must never bypass it: a pause engaged
    // after drift checking must still stop scheduling. The raw request is
    // checked here (normalization happens later); any benchmark scope counts.
    const hasBenchmarkScope = Boolean((experiment as { benchmark?: unknown } | null | undefined)?.benchmark);
    if ((await isQueryIntelligencePaused()) && (!targetCountry || hasBenchmarkScope)) {
      return {
        country: 'N/A', query: 'N/A', strategy: 'PAUSED', discoveredCount: 0,
        uniqueCount: 0, qualityCreatorsCount: 0, performanceScore: 0,
        newCollection: 'NONE',         summary: 'Query Intelligence is paused.', logs, diagnostics, isPaused: true

      };
    }

    // Seed expansion rides the existing relationship canary. The sweep is
    // daily, bounded, and default-inert until relationship_canary_enabled is
    // explicitly true. It never schedules a query run itself.
    if (!targetCountry) {
      await sweepRelationshipCanarySeeds()
        .catch(error => console.warn('[RelationshipCanary] Seed sweep failed:', error instanceof Error ? error.message : String(error)));
    }

    // The research controller is an isolated observer/planner. Failure never
    // delays the proven query scheduler, and serving remains separately gated.
    await runPersistentResearchCycle(`autonomous-research:${process.pid}`)
      .catch(error => console.warn('[PersistentResearch] Planning cycle failed; legacy query scheduling continues:', error));

    // Reconcile the Pacific quota day first: this snapshot is the single source
    // of queue depth and quota usage for the cycle, and its quota-deferred
    // wakeups must be visible to the continuation sweep below.
    const now = new Date();
    const snapshot = await reconcileYouTubeQuotaRolloverAndGetAutonomousSnapshot(now);
    if (snapshot.awakenedQuotaDeferredJobs > 0) {
      log(`Pacific quota-day rollover reactivated ${snapshot.awakenedQuotaDeferredJobs} quota-deferred job(s).`);
    }

    // Continuation-first scheduling (CDL §6.9): a country with a pending
    // deferred page must get its continuation slot before a new query is
    // started for another country. The sweep is bounded by the reconciled
    // queue headroom, and its enqueues are added to the depth used by capacity
    // below so resumed pages count toward the watermark and cannot be crowded
    // out by fresh-query capacity. The dynamic import avoids the
    // queueManager -> autonomousDiscovery module cycle. Direct target cycles
    // keep their on-demand country scope and do not resume other countries.
    const config = await getDiscoveryConfig();
    let resumedPages = 0;
    // Queue occupancy used by capacity and reporting. The reconciled snapshot
    // is the starting point; successful resumptions are added, and a failed
    // sweep refreshes it because enqueues commit incrementally before a throw.
    let queueDepth = snapshot.queueDepth;
    // Adaptive sizing: measured search throughput only. Downstream
    // (admission/classification) backlog never paces fresh discovery — the
    // durable queue absorbs lag and downstream stages drain at their own
    // pace. Falls back to configured legacy values on measurement failure.
    let adaptiveSizing: AdaptiveDiscoverySizing = {
      targetQueueDepth: config.targetQueueDepth,
      continuationTargetQueueDepth: config.targetQueueDepth,
      batchSize: config.batchSize,
      throughputPerHour: 0,
      capacityPerHour: 0,
      safetyCap: Math.max(500, config.targetQueueDepth),
    };
    try {
      const db = await getDb();
      const throughputResult = await db.query(`SELECT count(*)::int AS n FROM jobs WHERE type='SEARCH_YOUTUBE' AND status='COMPLETED' AND completed_at>now()-interval '1 hour' AND payload->>'source'='automated_query'`);
      // Duration sample is driven from recently completed SEARCH jobs
      // (idx_jobs_search_completed_at) rather than scanning job_attempts
      // by finished_at, counts only COMPLETED attempts (stale-lock
      // recoveries stamp lock-expiry time, not processing time), covers
      // all sources on the shared pool (relationship-canary page jobs
      // share these workers), and fails independently: a duration-query
      // error must not discard the completion count already obtained.
      let avgDurationSec: number | undefined;
      try {
        const durationResult = await db.query(`SELECT count(*)::int AS n, avg(extract(epoch from (a.finished_at-a.started_at))) AS avg_s FROM job_attempts a JOIN jobs j ON j.id=a.job_id WHERE j.type='SEARCH_YOUTUBE' AND j.status='COMPLETED' AND j.completed_at>now()-interval '1 hour' AND a.status='COMPLETED' AND a.finished_at IS NOT NULL`);
        if (durationResult.rows[0]?.n > 0 && durationResult.rows[0]?.avg_s != null) avgDurationSec = Number(durationResult.rows[0].avg_s);
      } catch (durationError) {
        console.warn('[Autonomous Producer] Search duration measurement failed; sizing falls back to completions:', durationError instanceof Error ? durationError.message : String(durationError));
      }
      const explicitBatchSetting = String(await getAppSetting('discovery_batch_size', '').catch(() => '') || '').trim() || String(process.env.DISCOVERY_BATCH_SIZE || '').trim();
      const bufferRaw = String(await getAppSetting('discovery_adaptive_buffer_hours', '').catch(() => '') || '').trim();
      const bufferSetting = bufferRaw === '' ? NaN : Number(bufferRaw);
      const targetFloorRaw = String(await getAppSetting('discovery_adaptive_target_floor', '').catch(() => '') || '').trim();
      const targetFloorSetting = targetFloorRaw === '' ? NaN : Number(targetFloorRaw);
      adaptiveSizing = resolveAdaptiveDiscoverySizing({
        completionsLastHour: Number(throughputResult.rows[0]?.n || 0),
        workerCount: resolveSearchWorkerCount(process.env),
        avgDurationSec,
        currentQueueDepth: queueDepth,
        configuredBatchSize: config.batchSize,
        ...(Number.isFinite(bufferSetting) ? { bufferHours: bufferSetting } : {}),
        ...(Number.isFinite(targetFloorSetting) ? { targetDepthFloor: targetFloorSetting } : {}),
        // An operator-set discovery_batch_size (DB setting or env) is a
        // ceiling, not a floor: adaptive growth may use headroom up to that
        // explicit cap, starting from a floor of 1.
        ...(explicitBatchSetting ? { batchSizeMax: config.batchSize, batchSizeFloor: 1 } : {}),
      });
    } catch (sizingError) {
      console.warn('[Autonomous Producer] Adaptive sizing measurement failed; using configured legacy sizing:', sizingError);
    }
    lastAdaptiveSizing = adaptiveSizing;
    lastAdaptiveTargetQueueDepth = adaptiveSizing.targetQueueDepth;
    const effectiveTargetQueueDepth = adaptiveSizing.targetQueueDepth;
    const effectiveContinuationTargetQueueDepth = adaptiveSizing.continuationTargetQueueDepth;
    const effectiveBatchSize = adaptiveSizing.batchSize;
    let continuationSweepFailed = false;
    let queueDepthRefreshFailed = false;
    if (!targetCountry) {
      try {
        const { resumeOrphanedAutonomousPages } = await import('./queueManager');
        // Forced recovery must respect the same target queue depth as new
        // queries; otherwise a single sweep can enqueue up to 50 pages into a
        // queue that is already full.
        const headroom = Math.max(0, effectiveContinuationTargetQueueDepth - queueDepth);
        const resumed = await resumeOrphanedAutonomousPages({ force: true, maxEnqueued: headroom });
        resumedPages = resumed.enqueued;
        queueDepth += resumedPages;
        if (resumedPages > 0) {
          log(`Continuation-first: resumed ${resumedPages} pending page(s) before new-query scheduling.`);
        }
      } catch (error) {
        continuationSweepFailed = true;
        console.warn('[Autonomous Producer] Continuation resume sweep failed; refreshing queue depth before fresh-query admission:', error);
        try {
          // The sweep enqueues page by page, so a mid-sweep error may leave
          // committed pages behind even though the aggregate result was lost.
          const refreshed = await getAutonomousQueueDepth();
          queueDepth = refreshed;
          resumedPages = Math.max(0, refreshed - snapshot.queueDepth);
        } catch (refreshError) {
          // If occupancy cannot be re-read, conservatively treat the cycle as
          // full instead of scheduling fresh queries past the watermark.
          console.warn('[Autonomous Producer] Queue depth refresh failed; skipping fresh-query scheduling this cycle:', refreshError);
          queueDepthRefreshFailed = true;
          queueDepth = Math.max(snapshot.queueDepth, effectiveTargetQueueDepth);
          resumedPages = 0;
        }
      }
    }

    const calculatedCapacity = calculateDiscoveryCapacity({
      batchSize: effectiveBatchSize,
      targetQueueDepth: effectiveTargetQueueDepth,
      currentQueueDepth: queueDepth,
      dailyBudget: config.dailyQuotaBudget,
      allocationPercent: config.autonomousQuotaPercent,
      unitsUsed: snapshot.autonomousUnitsUsed,
      unitsReserved: snapshot.autonomousUnitsReserved,
      minutesSinceUtcMidnight: snapshot.minutesSinceQuotaDayStart
    }, providerTarget);
    const capacity = providerTarget?.maxRuns ? Math.min(calculatedCapacity, Math.max(1, Math.floor(providerTarget.maxRuns))) : calculatedCapacity;
    diagnostics.capacity = capacity;

    // Opt-in selection experiment (Thompson/Contextual/CONTROL + ordering
    // window + canary-trial request). Absent by default: the scheduler and
    // all existing callers pass nothing and every selection below is legacy.
    // normalizeSelectionExperimentRequest is idempotent, so route-validated
    // and raw requests converge here.
    const normalizedExperiment = experiment ? normalizeSelectionExperimentRequest(experiment) : null;

    if (capacity === 0) {
      lastReport = {
        country: 'MULTI', query: 'NONE', strategy: 'QUOTA_OR_QUEUE_GUARD', discoveredCount: 0,
        uniqueCount: 0, qualityCreatorsCount: 0, performanceScore: 0, newCollection: 'NONE',
        // queuedCount is always the number of fresh governed queries scheduled
        // this cycle (0 here); resumed pages are reflected in queueDepth and
        // the summary, never mixed into a count whose queries[] lists fresh
        // query text only.
        queuedCount: 0, queueDepth,
        remainingAutonomousQuota: Math.max(0, Math.floor(config.dailyQuotaBudget * config.autonomousQuotaPercent / 100) - snapshot.autonomousUnitsUsed - snapshot.autonomousUnitsReserved),
        summary: continuationSweepFailed
          ? queueDepthRefreshFailed
            ? 'No fresh work scheduled: the continuation sweep failed and queue occupancy could not be refreshed, so the cycle was conservatively treated as full.'
            : 'No fresh work scheduled: the continuation sweep failed and the refreshed queue/quota capacity is exhausted.'
          : resumedPages > 0
            ? `No fresh work scheduled: resumed ${resumedPages} continuation page(s) and queue/quota capacity is exhausted.`
            : 'No work scheduled: queue target or paced autonomous quota capacity is exhausted.', diagnostics
      };
      return { ...lastReport, logs };
    }

    const [vocabs, exclusions, scope] = await Promise.all([
      getCountryVocabularies(), getExcludedCountries(), getDiscoveryScope()
    ]);
    let countries = resolveAutonomousCountries(
      vocabs.map(item => item.country),
      exclusions.map(item => item.country_name),
      scope.selectedCountries,
      scope.scope,
      targetCountry,
    );
    if (countries.length === 0) throw new Error('No eligible countries are available for autonomous discovery.');

    // Materialize proposal-only evidence inside the existing producer cycle.
    // Phase 8 remains the sole allocation authority; generation failures cannot
    // block the legacy Query Intelligence scheduler.
    const nativeFairnessCursor = Math.max(0, Number(await getAppSetting('country_native_materialization_cursor', '0')) || 0);
    await materializeAdaptiveDiscoveryPilotProposals(countries, {
      globalCap: 25,
      perCountryCap: 5,
      fairnessCursor: nativeFairnessCursor,
      now
    }).then(result => {
      if (result.enabled) {
        const treatment = result.assignments.filter(item => item.arm === 'TREATMENT').length;
        const control = result.assignments.length - treatment;
        log(`Adaptive pilot materialization: ${result.persisted} proposal(s); ${treatment} treatment and ${control} control country-day assignment(s).`);
      }
      return setAppSetting('country_native_materialization_cursor', String(nativeFairnessCursor + 25));
    }).catch(error => console.warn('[FrontierProposals] Adaptive proposal generation warning:', error));
    // Generated-query throughput: every cycle, generate new LLM/autocomplete
    // proposals for ALL scope countries (their per-country interval settings
    // pace provider traffic), then admit materialized proposals for ALL scope
    // countries (≤25/country) so fresh proposals enter this cycle.
    // Background-only; never blocks the scheduler cycle.
    //
    // Stranded-candidate recovery runs detached alongside generation: it
    // quality-screens the pre-cutoff PROPOSED backlog and promotes at most
    // the configured test batch (500-1,000, default 750) into the same
    // frontier/materialization path.
    void promoteStrandedProposedCandidates()
      .then(result => {
        if (result.promoted > 0 || result.scanned > 0) {
          log(`Stranded query recovery: scanned ${result.scanned}, eligible ${result.eligible}, promoted ${result.promoted} (total ${result.totalPromoted}/${result.totalLimit}).`);
        }
      })
      .catch(error => console.warn('[FrontierProposals] Stranded-candidate promotion warning:', error instanceof Error ? error.message : String(error)));
    try {
      const genDb = await getDb();
      const generateStep = async (generatedCountry: string) => {
        let eligibleCount: number | null = null;
        try {
          const eligibleRes = await genDb.query(GENERATED_ELIGIBLE_COUNT_SQL, [generatedCountry]);
          const rawN = (eligibleRes.rows?.[0] as any)?.n;
          const parsed = Number(rawN);
          // Fail closed on a missing/unparseable count (never default to 0 = due).
          eligibleCount = rawN !== undefined && rawN !== null && Number.isFinite(parsed) ? parsed : null;
        } catch (error) {
          console.warn(`[FrontierProposals] eligible-count query failed for ${generatedCountry}; skipping generation this cycle:`, error instanceof Error ? error.message : String(error));
        }
        if (generatedProposalsDueForAllCountries(eligibleCount)) {
          const result = await materializeGeneratedQueryProposalsForCountry(generatedCountry);
          if (result.persisted > 0) log(`Generated-query materialization: ${result.persisted} proposal(s) for ${generatedCountry}.`);
        }
      };
      const admitStep = async (generatedCountry: string) => {
        const promotionBasis = resolveScopePromotionForScope(scope, generatedCountry, targetCountry);
        const supply = await materializeAdmittedGeneratedQueriesForCountry(generatedCountry, {
          limit: GENERATED_MATERIALIZATION_LIMIT,
          // A one-shot direct-target basis applies only to the explicitly
          // requested allocation, never to every pending proposal in the
          // background bulk materialization batch.
          scopePromotionBasis: promotionBasis === 'DIRECT_TARGET' ? undefined : promotionBasis,
        });
        if (supply.materialized > 0) {
          log(`Generated-query supply: ${supply.materialized} admitted proposal(s) entered the normal query library for ${generatedCountry}.`);
        }
      };
      // Bounded detached chunks. Generation is single-flight across cycles;
      // admission (claim-guarded inside materialization) runs every cycle
      // even while a generation flight is active, so pending supply never
      // waits for a slow generation batch to drain.
      const runGeneration = !generatedMaterializationInFlight;
      if (runGeneration) generatedMaterializationInFlight = true;
      void (async () => {
        try {
          for (let i = 0; i < countries.length; i += GENERATED_COUNTRY_CONCURRENCY) {
            await Promise.all(countries.slice(i, i + GENERATED_COUNTRY_CONCURRENCY).map(async country => {
              if (runGeneration) {
                await generateStep(country).catch(error => console.warn('[FrontierProposals] Generated-query materialization warning:', error instanceof Error ? error.message : String(error)));
              }
              await admitStep(country).catch(error => console.warn('[FrontierProposals] Generated-query materialization warning:', error instanceof Error ? error.message : String(error)));
            }));
          }
        } finally {
          if (runGeneration) generatedMaterializationInFlight = false;
        }
      })();
    } catch (error) {
      console.warn('[FrontierProposals] Generated-query materialization warning:', error);
    }

    const osintEnabled = await getAppSetting('external_osint_materialization_enabled', 'false') === 'true';
    await materializeStoredExternalOsintProposals({ enabled: osintEnabled, deadlineMs: 2_500 })
      .catch(error => console.warn('[FrontierProposals] External OSINT degradation; legacy discovery continues:', error));

    currentCountryIndex = Number(await getAppSetting('qi_current_country_index', '0')) || 0;
    const cooldownMinutes = await numericSetting('query_intelligence_query_cooldown_minutes', 'QUERY_INTELLIGENCE_COOLDOWN_MINUTES', 360, 1, 10080);
    const scheduled = [];
    const usedIntents = new Set<string>();
    const usedPrimaryTerms = new Set<string>();
    // Per-cycle exclusion for deterministic lineage failures: a candidate
    // that fails scheduling deterministically this cycle is never
    // re-offered within the same cycle (see schedulingLineageGuard).
    const cycleLineageExcludedRouteKeys = new Set<string>();
    let attempts = 0;

    // Country deficit ordering (lifecycle v2): order this cycle's attempts
    // by shortfall against proportional daily floors (portfolio share of the
    // daily run target, minimum 15/country) so under-served countries are
    // attempted first. Falls back to plain rotation on any read failure.
    let orderedCountries = countries;
    let deficitOrderingActive = false;
    if ((await getAppSetting('query_lifecycle_v2_enabled', 'false')) === 'true') {
      try {
        const db = await getDb();
        const dailyTarget = Math.max(50, Number(await getAppSetting('query_lifecycle_daily_run_target', '900')) || 900);
        // No per-query catch: a failed read must NOT activate ordering on
        // empty/incomplete counts — it rejects into the catch below, which
        // logs and falls back to plain rotation. RETIRED_EXHAUSTED rows are
        // unschedulable inventory and must not inflate a country's share.
        // The day boundary is re-wrapped AT TIME ZONE 'UTC' so it is UTC
        // midnight on any session TimeZone (same idiom as the enrichment
        // recovery daily ledger).
        const [portfolioRows, todayRows] = await Promise.all([
          db.query(`SELECT LOWER(country) AS country, count(*)::int AS n FROM query_library WHERE status='ACTIVE' AND collection<>'REJECTED' AND lifecycle_state<>'RETIRED_EXHAUSTED' GROUP BY 1`),
          db.query(`SELECT LOWER(country) AS country, count(*)::int AS n FROM query_runs WHERE COALESCE(started_at, scheduled_at) >= (date_trunc('day', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC') GROUP BY 1`),
        ]);
        const portfolio = new Map((portfolioRows.rows || []).map((r: any) => [String(r.country).toLowerCase(), Number(r.n || 0)]));
        const totalPortfolio = [...portfolio.values()].reduce((a, b) => a + b, 0) || 1;
        const todayCounts = new Map((todayRows.rows || []).map((r: any) => [String(r.country).toLowerCase(), Number(r.n || 0)]));
        const deficitFor = (c: string) => Math.max(15, Math.round(dailyTarget * ((portfolio.get(c.toLowerCase()) || 0) / totalPortfolio))) - (todayCounts.get(c.toLowerCase()) || 0);
        orderedCountries = [...countries].sort((a, b) => deficitFor(b) - deficitFor(a));
        deficitOrderingActive = true;
      } catch (error) {
        console.warn('[Lifecycle] country deficit ordering failed; falling back to plain rotation:', error instanceof Error ? error.message : String(error));
        orderedCountries = countries;
      }
    }

    while (scheduled.length < capacity && attempts < capacity * Math.max(3, countries.length)) {
      // Deficit ordering must start at the highest-deficit country; applying
      // the persisted rotation offset would skip exactly those countries.
      const legacyCountry = deficitOrderingActive
        ? orderedCountries[attempts % orderedCountries.length]
        : orderedCountries[(currentCountryIndex + attempts) % orderedCountries.length];
      attempts++;
      diagnostics.candidateAttempts++;
      candidateDiagnosticRecorded = false;
      // Persistent-scope promotion: an explicitly selected country (persistent
      // prioritized scope, or a direct on-demand target) is promoted into
      // active sweeping even when it has no authorized retrieval anchor yet.
      // Without this, the dormant classification would silently override the
      // operator selection every cycle. Removing the selection restores
      // dormant behavior because promotion is granted per selected country.
      const scopePromotionBasis = resolveScopePromotionForScope(scope, legacyCountry, targetCountry);
      let candidateDiagnostic: CandidateDiagnosticState = { legacyCountry, attempt: attempts, phase8Result: 'NOT_REACHED', providerRegistryOutcome: 'NOT_REACHED', reservationOutcome: 'NOT_REACHED', schedulingOutcome: 'NOT_REACHED' };
      const opportunityKey = creatorIntelligenceChecksum({ scheduler: 'autonomous_discovery', workerId, cycleStartedAt: now.toISOString(), country: legacyCountry, attempt: attempts });

        // Shadow frontier evaluation (zero scheduling authority)
        await evaluateShadowFrontierAllocation({ opportunityKey, legacyCountry, now })
          .catch(err => console.warn('[FrontierAllocator] Shadow allocation evaluation warning:', err));

      let creatorAllocation: CreatorCanaryAssignment | undefined;
        let frontierAllocationInfo: any;
      let country = legacyCountry;
      try {
          const authority = await allocateCreatorSearchAuthority({
            opportunityKey,
            legacyCountry,
            allowedCountries: countries,
            assignedAt: now.toISOString(),
            estimatedQuotaUnits: 100,
            availableAutonomousCapacity: capacity - scheduled.length,
            targetProviderKey: providerTarget?.targetProviderKey,
            requiredCapability: providerTarget?.requiredCapability,
            allowShadowProvider: providerTarget?.allowShadowProvider,
            geographicAllocationIntent: providerTarget?.geographicAllocationIntent || 'PIN_LEGACY_COUNTRY'
          });
        creatorAllocation = authority.assignment;
        country = authority.country;
          frontierAllocationInfo = authority.frontierAllocation;
        candidateDiagnostic = { ...candidateDiagnostic, phase8Result: frontierAllocationInfo?.reason || 'NOT_REACHED' };
      } catch (error) {
        console.warn('[CreatorIntelligence] Search allocation authority unavailable; legacy Query Intelligence fallback continues:', error instanceof Error ? error.message : error);
      }

      let research: { actionId: string; queryRecord: any; reservationOwner: string } | null = null;
      // Persistent Research runs ONLY on the control/legacy path when frontier allocation is NOT authorized
      // and no benchmark-designated scope is active (benchmark attempts must
      // never schedule unrelated research work as a designated observation).
      if (!frontierAllocationInfo?.authorized && !normalizedExperiment?.benchmark) {
        research = await getAllocatedResearchQuery(country);
      }

      let selected: { queryRecord: any; selectionStrategy: any; reason: string; quotaFreeRequired?: boolean; reprobe?: { publishedAfter: string } };
      // Experiment envelope for the scheduled run, if an opt-in selection
      // experiment served this attempt. Null on every legacy path (targeted,
      // research, native, or no experiment requested).
      let selectedExperiment: SelectionExperimentObservation | null = null;
      const nativeSnapshot = frontierAllocationInfo?.decision?.proposalEvidenceSnapshot;
      const governedConceptProposal = ['COUNTRY_NATIVE', 'EXTERNAL_OSINT', 'CREATOR_DERIVED'].includes(nativeSnapshot?.proposalFamily);
      // Name the recorded family in the scheduling reason. Creator-derived and
      // external proposals share this scheduling branch, so a fixed
      // COUNTRY_NATIVE label would misattribute the selected work.
      const governedProposalLabel = nativeSnapshot?.proposalFamily === 'CREATOR_DERIVED'
        ? 'CREATOR_DERIVED'
        : nativeSnapshot?.proposalFamily === 'EXTERNAL_OSINT'
          ? 'EXTERNAL_OSINT'
          : 'COUNTRY_NATIVE';

      // Benchmark-designated attempts (benchmark-preregistration-v1
      // execution): serve ONLY the designated pool row or nothing. An
      // authorized frontier/native allocation is declined and released here
      // so the cycle can never schedule unrelated work while claiming a
      // designated opportunity; the experiment-selection path below (with
      // the SELECTED_ANOTHER_QUERY output gate) is the sole scheduling
      // source on this path. A failed release fails the cycle rather than
      // stranding a RESERVED decision with held quota while scheduling as
      // LEGACY. Absent a benchmark scope this block is inert.
      if (normalizedExperiment?.benchmark && frontierAllocationInfo?.authorized && frontierAllocationInfo.decision?.decisionId) {
        const benchmarkDeclinedId = frontierAllocationInfo.decision.decisionId;
        const released = await releaseAllocationDecision(
          benchmarkDeclinedId,
          'Benchmark-designated attempt declines non-designated allocation'
        ).catch(error => {
          throw new Error(`BENCHMARK_ALLOCATION_RELEASE_FAILED:${benchmarkDeclinedId}:${error instanceof Error ? error.message : String(error)}`);
        });
        if (!released) {
          // Distinguish a benign race (another worker already consumed or
          // expired the decision: nothing is held) from a genuinely stranded
          // decision (quota held or unrelated work already scheduled). Only
          // the stranded case fails the cycle — and an unreadable ledger
          // fails closed the same way. COMMITTED is stranded too: scheduling
          // flips RESERVED to COMMITTED while leaving quota_reserved intact,
          // meaning unrelated work was already scheduled.
          let stillReserved = true;
          try {
            const releaseCheckDb = await getDb();
            const releaseCheck = await releaseCheckDb.query(
              'SELECT decision_status FROM frontier_allocation_decisions WHERE decision_id = $1',
              [benchmarkDeclinedId]
            );
            stillReserved = releaseCheck.rows.length > 0 && ['RESERVED', 'COMMITTED'].includes(String(releaseCheck.rows[0].decision_status));
          } catch {
            stillReserved = true;
          }
          if (stillReserved) {
            throw new Error(`BENCHMARK_ALLOCATION_RELEASE_FAILED:${benchmarkDeclinedId}`);
          }
        }
        frontierAllocationInfo.authorized = false;
      }

      if (research) {
        selected = {
          queryRecord: research.queryRecord,
          selectionStrategy: 'UCB1_EXPLORATION' as const,
          reason: 'Governed persistent-research portfolio allocation with recorded propensity and immutable provenance.'
        };
        candidateDiagnostic = { ...candidateDiagnostic, selectionSource: 'PERSISTENT_RESEARCH', selectedQueryId: selected.queryRecord.id };
      } else if (frontierAllocationInfo?.authorized && !normalizedExperiment?.benchmark && frontierAllocationInfo.targetNeighborhoodDimensions) {
        const nativeAuthorization = governedConceptProposal
          ? await authorizeCountryNativeAllocationQuery({
              country,
              decisionId: frontierAllocationInfo.decision.decisionId,
              proposalId: frontierAllocationInfo.decision.proposalId,
              targetNeighborhoodDimensions: frontierAllocationInfo.targetNeighborhoodDimensions,
              proposalEvidenceSnapshot: nativeSnapshot,
              // Frontier allocation can move `country` away from the legacy
              // country. Resolve promotion for the country actually being
              // authorized, not the scheduler's starting country.
              scopePromotionBasis: resolveScopePromotionForScope(scope, country, targetCountry)
            })
          : null;
        const nativeQuery = nativeAuthorization?.status === 'AUTHORIZED' ? nativeAuthorization.queryRecord : null;
        const targeted = governedConceptProposal
          ? null
          : await selectNextQueryForCountry(country, { targetNeighborhoodDimensions: frontierAllocationInfo.targetNeighborhoodDimensions, scopePromotionBasis });
        if (nativeQuery) {
          selected = {
            queryRecord: nativeQuery,
            selectionStrategy: 'NEIGHBORHOOD_TARGETED',
            reason: `Query Intelligence constructed the selected immutable ${governedProposalLabel} proposal through governed retrieval policy.`
          };
          candidateDiagnostic = { ...candidateDiagnostic, selectionSource: governedProposalLabel, selectedQueryId: selected.queryRecord.id };
        } else if (targeted?.selectionStrategy === 'NEIGHBORHOOD_TARGETED') {
          selected = targeted;
          candidateDiagnostic = { ...candidateDiagnostic, selectionSource: 'NEIGHBORHOOD_TARGETED', selectedQueryId: selected.queryRecord.id };
        } else {
          // Query Intelligence could not construct/find a targeted action for this neighborhood; defer decision and revert to legacy control
          if (frontierAllocationInfo.decision?.decisionId) {
            const diagnostic = nativeAuthorization?.status === 'REJECTED'
              ? `QUERY_INTELLIGENCE_AUTHORIZATION_REJECTED:${nativeAuthorization.code}`
              : nativeAuthorization?.status === 'SYSTEM_ERROR'
                ? `QUERY_INTELLIGENCE_AUTHORIZATION_SYSTEM_ERROR:${nativeAuthorization.errorClass}`
                : 'QUERY_INTELLIGENCE_AUTHORIZATION_REJECTED:TARGETED_QUERY_NOT_AVAILABLE';
            await quarantineUnexecutableAllocation(frontierAllocationInfo.decision.decisionId, diagnostic);
          }
          frontierAllocationInfo.authorized = false;
          if (governedConceptProposal) {
            // Fail closed for the selected proposal. Do not spend this opportunity
            // on an unrelated generic query after releasing its reservation.
            candidateDiagnostic = {
              ...candidateDiagnostic,
              selectionSource: governedProposalLabel,
              authorityOutcome: nativeAuthorization?.status === 'AUTHORIZED' ? 'ELIGIBLE' : 'REJECTED',
              authorityReasonCodes: nativeAuthorization?.status === 'REJECTED' ? [nativeAuthorization.code] : undefined,
              disposition: 'SKIPPED',
              reasonCode: 'QUERY_INTELLIGENCE_AUTHORITY_REJECTED',
              schedulingOutcome: 'NOT_REACHED'
            };
            recordCandidateDiagnostic(candidateDiagnostic);
            continue;
          }
          country = legacyCountry;
          // Opt-in experimental selection substitutes the UCB1 call at this
          // legacy site only. A null experimental result propagates as-is to
          // the existing skip path below (never re-runs legacy selection).
          let fallbackSelection: { queryRecord: any; selectionStrategy: any; reason: string; quotaFreeRequired?: boolean } | null;
          let fallbackExperiment: SelectionExperimentObservation | null = null;
          if (normalizedExperiment) {
            const experimental = await selectExperimentalQueryForCountry(legacyCountry, normalizedExperiment, { opportunityKey: `${opportunityKey}:fallback`, scopePromotionBasis });
            if (experimental) {
              fallbackSelection = experimental;
              fallbackExperiment = experimental.experiment;
            } else {
              fallbackSelection = null;
            }
          } else {
            fallbackSelection = await selectNextQueryForCountry(legacyCountry, { scopePromotionBasis });
          }
          if (!fallbackSelection) {
            candidateDiagnostic = {
              ...candidateDiagnostic,
              selectionSource: 'LEGACY_FALLBACK',
              disposition: 'SKIPPED',
              reasonCode: 'QUERY_INTELLIGENCE_NO_ELIGIBLE_QUERY',
              schedulingOutcome: 'NOT_REACHED'
            };
            recordCandidateDiagnostic(candidateDiagnostic);
            continue;
          }
          selected = fallbackSelection;
          selectedExperiment = fallbackExperiment;
          candidateDiagnostic = { ...candidateDiagnostic, selectionSource: 'LEGACY_FALLBACK', selectedQueryId: selected.queryRecord.id };
        }
      } else {
        // Same opt-in substitution as the fallback site above.
        let legacySelection: { queryRecord: any; selectionStrategy: any; reason: string; quotaFreeRequired?: boolean } | null;
        let legacyExperiment: SelectionExperimentObservation | null = null;
        if (normalizedExperiment) {
          const experimental = await selectExperimentalQueryForCountry(country, normalizedExperiment, { opportunityKey: `${opportunityKey}:legacy`, scopePromotionBasis });
          if (experimental) {
            legacySelection = experimental;
            legacyExperiment = experimental.experiment;
          } else {
            legacySelection = null;
          }
        } else {
          legacySelection = await selectNextQueryForCountry(country, { scopePromotionBasis });
        }
        if (!legacySelection) {
          candidateDiagnostic = {
            ...candidateDiagnostic,
            selectionSource: 'LEGACY',
            disposition: 'SKIPPED',
            reasonCode: 'QUERY_INTELLIGENCE_NO_ELIGIBLE_QUERY',
            schedulingOutcome: 'NOT_REACHED'
          };
          recordCandidateDiagnostic(candidateDiagnostic);
          continue;
        }
        selected = legacySelection;
        selectedExperiment = legacyExperiment;
        candidateDiagnostic = { ...candidateDiagnostic, selectionSource: 'LEGACY', selectedQueryId: selected.queryRecord.id };
      }

      // Benchmark-designated output gate (benchmark-preregistration-v1
      // execution): the arms choose freely among eligible queries under full
      // production gates, but ONLY the designated pool row may be scheduled
      // as a benchmark observation. A non-designated selection is declined
      // here — never scheduled, never labeled — so the cycle cannot schedule
      // unrelated work while claiming a designated opportunity. Absent a
      // benchmark scope this gate is inert and legacy flow is byte-identical.
      if (normalizedExperiment?.benchmark && selected.queryRecord.id !== normalizedExperiment.benchmark.poolRowId) {
        candidateDiagnostic = { ...candidateDiagnostic, disposition: 'SKIPPED', reasonCode: 'SELECTED_ANOTHER_QUERY', schedulingOutcome: 'NOT_REACHED' };
        recordCandidateDiagnostic(candidateDiagnostic);
        continue;
      }

      // Every query source is revalidated immediately before scheduling. Stored
      // PROVEN/EXPERIMENTAL queries and research allocations are not grandfathered
      // across retrieval-policy upgrades.
      const demandSignalsEnabled = isDemandSignalRecord(selected.queryRecord)
        ? await getAppSetting('query_demand_signals_enabled', 'false') === 'true'
        : undefined;
      const queryAuthority = evaluateAutonomousQueryAuthority(selected.queryRecord, {
        scopePromotionActive: scopePromotionBasis != null,
        demandSignalsEnabled,
      });
      candidateDiagnostic = { ...candidateDiagnostic, selectedQueryId: selected.queryRecord.id, authorityOutcome: queryAuthority.eligible ? 'ELIGIBLE' : 'REJECTED', authorityReasonCodes: queryAuthority.reasonCodes };
      diagnostics.candidatesSelected++;
      if (!queryAuthority.eligible) {
        log(`Withheld autonomous query #${selected.queryRecord.id} "${selected.queryRecord.query}" (${selected.queryRecord.country}) before YouTube: ${queryAuthority.reasonCodes.join(', ')}.`);
        if (frontierAllocationInfo?.authorized && frontierAllocationInfo.decision?.decisionId) {
          const reason = `Query authority rejected query: ${queryAuthority.reasonCodes.join(', ')}`;
          if (['COUNTRY_NATIVE', 'EXTERNAL_OSINT'].includes(frontierAllocationInfo.decision?.proposalEvidenceSnapshot?.proposalFamily)) {
            await quarantineUnexecutableAllocation(frontierAllocationInfo.decision.decisionId, reason);
          } else await releaseAllocationDecision(frontierAllocationInfo.decision.decisionId, reason);
          frontierAllocationInfo.authorized = false;
        }
        await setQueryCollection(selected.queryRecord.id, 'REJECTED')
          .catch(error => console.warn('[Autonomous Producer] Failed to quarantine unsafe query:', error));
        // A rejected research allocation must not keep holding its slot until
        // expiry; otherwise the same inadmissible query is materialized and
        // rejected again on the next cycle.
        if (research) {
          await rejectResearchAction(research.actionId, `Query authority rejected query: ${queryAuthority.reasonCodes.join(', ')}`, research.reservationOwner)
            .catch(error => console.warn('[Autonomous Producer] Failed to settle rejected research action:', error));
        }
        candidateDiagnostic = { ...candidateDiagnostic, disposition: 'SKIPPED', reasonCode: 'QUERY_INTELLIGENCE_AUTHORITY_REJECTED', schedulingOutcome: 'NOT_REACHED' };
        recordCandidateDiagnostic(candidateDiagnostic);
        continue;
      }

      const intent = selected.queryRecord.intent;
      const primaryTerm = selected.queryRecord.primary_term || selected.queryRecord.query;
      // Diversity is a within-country guarantee. The same intent/term in a
      // different country is a different discovery surface and must not be
      // discarded by the global batch guard.
      const { intentKey, primaryTermKey } = discoveryDiversityKeys(
        String(selected.queryRecord.country || country),
        intent,
        primaryTerm,
      );
      if ((usedIntents.has(intentKey) || usedPrimaryTerms.has(primaryTermKey)) && attempts < countries.length * 2) {
        if (frontierAllocationInfo?.authorized && frontierAllocationInfo.decision?.decisionId) {
          await releaseAllocationDecision(frontierAllocationInfo.decision.decisionId, 'Batch diversity guard skipped reserved allocation');
          frontierAllocationInfo.authorized = false;
        }
        candidateDiagnostic = { ...candidateDiagnostic, disposition: 'SKIPPED', reasonCode: 'BATCH_DIVERSITY_GUARD', schedulingOutcome: 'NOT_REACHED' };
        recordCandidateDiagnostic(candidateDiagnostic);
        continue;
      }
      const generatedTargetDimensions = materializedGeneratedTargetDimensions(selected.queryRecord.generation_metadata);
      // Reprobes never go through arm selection: their arm is forced
      // VIDEO/DATE below, and selectQueryArm's null path would skip the
      // candidate (and stamp a novelty cooldown) instead of reprobing.
      const selectedArm = (selected as any).reprobe
        ? { lane: 'VIDEO' as const, ordering: 'DATE' as const }
        : frontierAllocationInfo?.authorized
        ? null
        : await selectQueryArm(
            selected.queryRecord.id,
            selected.queryRecord.query,
            selected.queryRecord.intent,
            selected.queryRecord.primary_term || selected.queryRecord.query,
            { quotaFreeRequired: selected.quotaFreeRequired === true },
          );
      if (!frontierAllocationInfo?.authorized && !selectedArm) {
        if (research) {
          await rejectResearchAction(research.actionId, 'Query surface is in novelty cooldown', research.reservationOwner)
            .catch(error => console.warn('[Autonomous Producer] Failed to settle novelty-cooled research action:', error));
        }
        candidateDiagnostic = {
          ...candidateDiagnostic,
          disposition: 'SKIPPED',
          reasonCode: 'QUERY_NOVELTY_COOLDOWN',
          schedulingOutcome: 'NOT_REACHED',
        };
        recordCandidateDiagnostic(candidateDiagnostic);
        continue;
      }
      const routedTargetDimensions = frontierAllocationInfo?.authorized
        ? frontierAllocationInfo.targetNeighborhoodDimensions
        : generatedTargetDimensions && selectedArm
          ? {
              ...generatedTargetDimensions,
              retrievalLane: selectedArm.lane,
              searchOrdering: selectedArm.ordering,
            }
          : undefined;
      // Route-keyed per-cycle lineage exclusion + dormancy guard, checked
      // with full route context (allocation origin, lane, ordering) just
      // before scheduling. Covers selection paths that do not accept pool
      // exclusions (frontier/native/research/experimental) and prevents a
      // dormant native candidate from burning a doomed lineage-check
      // transaction. Any frontier decision or research reservation held
      // by this selection is settled before skipping, exactly like the
      // sibling authority/novelty skips.
      const attemptRouteKey = lineageExclusionKey(selected.queryRecord.id, {
        allocationOrigin: frontierAllocationInfo?.authorized ? 'FRONTIER_CANARY' : 'LEGACY',
        lane: selectedArm?.lane || routedTargetDimensions?.retrievalLane || frontierAllocationInfo?.targetNeighborhoodDimensions?.retrievalLane,
        ordering: selectedArm?.ordering || routedTargetDimensions?.searchOrdering || frontierAllocationInfo?.targetNeighborhoodDimensions?.searchOrdering,
      });
      const dormantUntilMs = selected.queryRecord.next_eligible_at ? new Date(selected.queryRecord.next_eligible_at).getTime() : NaN;
      const isDormantCandidate = Number.isFinite(dormantUntilMs) && dormantUntilMs > now.getTime();
      // Frontier identity pre-check: when the frontier allocator authorized a
      // neighborhood whose base identity differs from this query's stored
      // materialized lineage, scheduling would deterministically throw
      // FRONTIER_ALLOCATION_NEIGHBORHOOD_LINEAGE_MISMATCH inside dbCore.
      // Skip here instead (releasing the decision) so no doomed scheduling
      // transaction is opened for this candidate — this was starving
      // Australia, whose allocator repeatedly proposed a DATE neighborhood
      // against RELEVANCE-keyed materialized queries.
      const frontierNeighborhoodMismatch = frontierNeighborhoodMismatchFor({
        authorized: frontierAllocationInfo?.authorized === true,
        generatedDimensions: generatedTargetDimensions,
        frontierDimensions: frontierAllocationInfo?.targetNeighborhoodDimensions,
        nativeLineage: (selected.queryRecord.generation_metadata as any)?.countryNativeAllocation,
      });
      const wasCycleLineageExcluded = cycleLineageExcludedRouteKeys.has(attemptRouteKey);
      if (wasCycleLineageExcluded || isDormantCandidate || frontierNeighborhoodMismatch) {
        if (frontierAllocationInfo?.authorized && frontierAllocationInfo.decision?.decisionId) {
          if (isDormantCandidate) {
            await releaseAllocationDecision(frontierAllocationInfo.decision.decisionId, 'Query dormant (next_eligible_at in future)');
          } else if (frontierNeighborhoodMismatch) {
            const disposition = governedConceptProposal ? quarantineUnexecutableAllocation : releaseAllocationDecision;
            await disposition(frontierAllocationInfo.decision.decisionId, 'Frontier neighborhood does not match selected query lineage');
          } else {
            const disposition = governedConceptProposal ? quarantineUnexecutableAllocation : releaseAllocationDecision;
            await disposition(frontierAllocationInfo.decision.decisionId, 'Cycle lineage exclusion');
          }
          frontierAllocationInfo.authorized = false;
        }
        if (research) {
          await rejectResearchAction(research.actionId, isDormantCandidate ? 'Query dormant (next_eligible_at in future)' : frontierNeighborhoodMismatch ? 'Frontier neighborhood mismatch for selected query lineage' : 'Cycle lineage exclusion', research.reservationOwner)
            .catch(error => console.warn('[Autonomous Producer] Failed to settle lineage-excluded research action:', error));
        }
        candidateDiagnostic = { ...candidateDiagnostic, disposition: 'SKIPPED', reasonCode: isDormantCandidate ? 'COOLDOWN_OR_ELIGIBILITY_SKIP' : frontierNeighborhoodMismatch ? 'FRONTIER_NEIGHBORHOOD_MISMATCH' : 'CYCLE_LINEAGE_EXCLUSION', schedulingOutcome: 'NOT_REACHED' };
        recordCandidateDiagnostic(candidateDiagnostic);
        if (frontierNeighborhoodMismatch) {
          // Same accounting as other deterministic lineage failures: exclude
          // this route for the rest of the cycle and count it toward the
          // cross-cycle dormancy threshold. Dormant skips and already-excluded
          // routes are not mismatches by this candidate — don't double-count.
          cycleLineageExcludedRouteKeys.add(attemptRouteKey);
          if (!isDormantCandidate && !wasCycleLineageExcluded) {
            await recordLineageFailureForQuery(selected.queryRecord.id, cycleId, 'FRONTIER_NEIGHBORHOOD_MISMATCH')
              .catch(error => console.warn('[Autonomous Producer] lineage failure accounting failed:', error instanceof Error ? error.message : error));
          }
        }
        continue;
      }
      const created = await scheduleAutonomousQueryRuns([{
        query: selected.queryRecord,
        strategy: selected.selectionStrategy,
        reason: `${selected.reason} Execution authority: ${queryAuthority.reasonCodes.join(', ')}.`,
        quotaFreeRequired: selected.quotaFreeRequired === true,
        allocationOrigin: frontierAllocationInfo?.authorized ? 'FRONTIER_CANARY' : 'LEGACY',
        frontierDecisionId: frontierAllocationInfo?.authorized ? frontierAllocationInfo.decision?.decisionId : undefined,
        retrievalLane: selected.reprobe ? 'VIDEO' : selectedArm?.lane,
        searchOrdering: selected.reprobe ? 'DATE' : selectedArm?.ordering,
        ...(selected.reprobe ? { searchWindow: { publishedAfter: selected.reprobe.publishedAfter, publishedBefore: now.toISOString() } } : {}),
        // Reprobe dimensions must not let lineage-bound dimensions override
        // the forced VIDEO/DATE arm downstream (dbCore allocatedDimensions
        // take precedence over candidate lane/ordering).
        targetNeighborhoodDimensions: (selected as any).reprobe
          ? { ...(routedTargetDimensions as any), retrievalLane: 'VIDEO', searchOrdering: 'DATE' }
          : routedTargetDimensions,
        allowShadowProvider: providerTarget?.allowShadowProvider,
        allocationProvenance: creatorAllocation ? {
          assignmentId: creatorAllocation.assignmentId,
          assignmentKey: creatorAllocation.assignmentKey,
          arm: creatorAllocation.arm,
          status: creatorAllocation.assignmentStatus,
          programId: creatorAllocation.programId,
          objectiveKey: creatorAllocation.objectiveKey,
          hypothesisId: creatorAllocation.hypothesisId,
          behaviorPropensityBasisPoints: creatorAllocation.behaviorPropensityBasisPoints,
          treatmentPropensityBasisPoints: creatorAllocation.treatmentPropensityBasisPoints,
          policyVersion: creatorAllocation.policyVersion,
          queryAuthority: 'QUERY_INTELLIGENCE'
        } : { status: 'LEGACY_FALLBACK', reason: 'CANARY_ALLOCATION_UNAVAILABLE', queryAuthority: 'QUERY_INTELLIGENCE' },
        // Opt-in experiment observation + trial request. Both absent on every
        // legacy path, keeping the scheduled payload byte-identical.
        ...(selectedExperiment ? { experiment: selectedExperiment } : {}),
        ...(normalizedExperiment?.trial ? { trialRequest: normalizedExperiment.trial } : {}),
      }], workerId, cooldownMinutes, {
        onDiagnostic: patch => recordCandidateDiagnostic({ ...candidateDiagnostic, ...patch })
      }).catch(async error => {
        const detail = error instanceof Error ? error.message : String(error);
        // Capture the failed route key BEFORE the frontier disposition
        // below clears `authorized`; otherwise frontier failures would
        // be keyed LEGACY and never match the pre-scheduling guard.
        const failedQueryId = Number((selected.queryRecord as any)?.id);
        const failedRouteKey = Number.isInteger(failedQueryId) && failedQueryId > 0
          ? lineageExclusionKey(failedQueryId, {
              allocationOrigin: frontierAllocationInfo?.authorized ? 'FRONTIER_CANARY' : 'LEGACY',
              lane: selectedArm?.lane || routedTargetDimensions?.retrievalLane || frontierAllocationInfo?.targetNeighborhoodDimensions?.retrievalLane,
              ordering: selectedArm?.ordering || routedTargetDimensions?.searchOrdering || frontierAllocationInfo?.targetNeighborhoodDimensions?.searchOrdering,
            })
          : null;
        if (frontierAllocationInfo?.authorized && frontierAllocationInfo.decision?.decisionId) {
          const deterministicNativeMismatch = governedConceptProposal &&
            /PHASE9_TREATMENT_CHANGED_PHASE8_NEIGHBORHOOD|FRONTIER_ALLOCATION_NEIGHBORHOOD_LINEAGE_MISMATCH/.test(detail);
          const disposition = deterministicNativeMismatch ? quarantineUnexecutableAllocation : releaseAllocationDecision;
          await disposition(frontierAllocationInfo.decision.decisionId, `Scheduling transaction failed: ${detail}`);
          frontierAllocationInfo.authorized = false;
        }
        // Deterministic lineage failures are route-invariant within a
        // cycle: record this (query, route) for per-cycle exclusion and
        // the cross-cycle dormancy counter so the loop never re-offers
        // the same failed route this cycle.
        if (isDeterministicLineageFailure(detail) && failedRouteKey !== null && failedQueryId > 0) {
          cycleLineageExcludedRouteKeys.add(failedRouteKey);
          await recordLineageFailureForQuery(failedQueryId, cycleId, 'LINEAGE_FAILURE')
            .catch(recordError => console.warn('[Autonomous Producer] Lineage failure recording failed:', recordError instanceof Error ? recordError.message : String(recordError)));
        }
        const sanitized = sanitizeSchedulingError(error);
        const details = schedulingErrorDiagnostics(error);
        console.warn('[Autonomous Producer] Candidate scheduling failed:', JSON.stringify({
          cycleId,
          legacyCountry,
          attempt: attempts,
          queryId: selected.queryRecord?.id,
          frontierDecisionId: frontierAllocationInfo?.decision?.decisionId,
          errorClass: sanitized.errorClass,
          reasonCode: sanitized.reasonCode,
          errorCode: details.errorCode,
          errorMessageCode: details.errorMessageCode,
          errorMessage: details.logMessage,
        }));
        recordCandidateDiagnostic({ ...candidateDiagnostic, frontierDecisionId: frontierAllocationInfo?.decision?.decisionId, schedulingOutcome: 'FAILED', schedulingOperation: 'scheduling_transaction', sanitizedErrorClass: sanitized.errorClass, errorCode: details.errorCode, errorMessageCode: details.errorMessageCode, disposition: 'FAILED', reasonCode: sanitized.reasonCode });
        return [];
      });

      if (created.length) {
        scheduled.push(...created);
        const createdQueryId = Number((selected.queryRecord as any)?.id);
        if (Number.isInteger(createdQueryId) && createdQueryId > 0) {
          await clearLineageFailureForQuery(createdQueryId, cycleId)
            .catch(error => console.warn('[Autonomous Producer] Lineage failure reset failed:', error instanceof Error ? error.message : String(error)));
        }
        if (creatorAllocation?.assignmentId) await bindCreatorCanaryQueryRun({ assignmentId: creatorAllocation.assignmentId, assignmentKey: creatorAllocation.assignmentKey, queryRunId: created[0].runId, queryId: created[0].query.id, selectionStrategy: selected.selectionStrategy, boundAt: now.toISOString() })
          .catch(error => console.warn('[CreatorIntelligence] Assignment binding failed without affecting scheduled query:', error instanceof Error ? error.message : error));
        if (research) await markResearchActionQueued(research.actionId, created[0].runId);
        usedIntents.add(intentKey);
        usedPrimaryTerms.add(primaryTermKey);
      } else if (!candidateDiagnosticRecorded) {
        candidateDiagnostic = { ...candidateDiagnostic, disposition: 'SKIPPED', reasonCode: 'RESERVATION_PRECONDITION_ZERO_ROWS', schedulingOutcome: 'NOT_REACHED' };
        recordCandidateDiagnostic(candidateDiagnostic);
      } else if (frontierAllocationInfo?.authorized && frontierAllocationInfo.decision?.decisionId) {
        await releaseAllocationDecision(
          frontierAllocationInfo.decision.decisionId,
          'Query scheduling returned zero created runs'
        );
        frontierAllocationInfo.authorized = false;
      }
    }

    currentCountryIndex = (currentCountryIndex + Math.max(1, scheduled.length)) % countries.length;
    await setAppSetting('qi_current_country_index', String(currentCountryIndex));
    lastRunTime = now.toISOString();
    lastReport = {
      country: scheduled.length === 1 ? scheduled[0].query.country : 'MULTI',
      query: scheduled.map(item => item.query.query).join(' | ') || 'NONE',
      queries: scheduled.map(item => item.query.query),
      strategy: 'DURABLE_BATCH_PRODUCER', discoveredCount: 0, uniqueCount: 0,
      qualityCreatorsCount: 0, performanceScore: 0, newCollection: 'PENDING',
      queuedCount: scheduled.length, queueDepth: queueDepth + scheduled.length,
      remainingAutonomousQuota: Math.max(0, Math.floor(config.dailyQuotaBudget * config.autonomousQuotaPercent / 100) - snapshot.autonomousUnitsUsed - snapshot.autonomousUnitsReserved - scheduled.length * 100),
      summary: `Scheduled ${scheduled.length} diverse durable search job(s); workers own all YouTube execution. Adaptive sizing: capacity=${adaptiveSizing.capacityPerHour}/h targetDepth=${adaptiveSizing.targetQueueDepth} batch=${adaptiveSizing.batchSize} safetyCap=${adaptiveSizing.safetyCap} continuous=true.`,
      diagnostics
    };
    log(lastReport.summary);
    await updateSchedulerState('autonomous_discovery', { last_run_at: lastRunTime, last_report: lastReport });
    return { ...lastReport, logs };
  } finally {
    isCycleRunning = false;
    await releaseSchedulerLock('autonomous_discovery', lastReport, nextScheduledTime);
  }
}

export async function getAutonomousDiscoveryStatus(): Promise<DiscoveryCycleStatus> {
  const [isPaused, scopeInfo, persisted, config] = await Promise.all([
    isQueryIntelligencePaused(), getDiscoveryScope(), getSchedulerState('autonomous_discovery'), getDiscoveryConfig()
  ]);
  return {
    isRunning: isCycleRunning || !!persisted?.is_running,
    isPaused,
    scope: scopeInfo.scope,
    selectedCountries: scopeInfo.selectedCountries,
    lastRunTime: lastRunTime || persisted?.last_run_at?.toISOString?.() || persisted?.last_run_at,
    nextScheduledTime: nextScheduledTime || persisted?.next_run_at?.toISOString?.() || persisted?.next_run_at,
    lastReport: lastReport || persisted?.last_report,
    schedulerIntervalMinutes: config.intervalMinutes,
    effectiveSchedulerIntervalMinutes: resolveAdaptiveIntervalMs({
      queueDepth: lastReport?.queueDepth ?? 999,
      paused: lastReport?.isPaused === true,
      targetQueueDepth: lastAdaptiveTargetQueueDepth ?? config.targetQueueDepth,
      configuredMinutes: config.intervalMinutes,
    }) / 60_000,
    batchSize: config.batchSize,
    targetQueueDepth: lastAdaptiveTargetQueueDepth ?? config.targetQueueDepth,
    adaptiveSizing: lastAdaptiveSizing,
    dailyQuotaBudget: config.dailyQuotaBudget
  };
}

export function startAutonomousDiscoveryScheduler(): void {
  if (schedulerHandle) return;
  const schedule = async (delayMs: number) => {
    nextScheduledTime = new Date(Date.now() + delayMs).toISOString();
    await updateSchedulerState('autonomous_discovery', { next_run_at: nextScheduledTime }).catch(() => undefined);
    schedulerHandle = setTimeout(async () => {
      try {
        await runAutonomousDiscoveryCycle();
      } catch (error) {
        console.error('[Autonomous Producer] Cycle failed:', error);
      } finally {
        const intervalMinutes = await getDiscoveryConfig()
          .then(config => config.intervalMinutes)
          .catch(error => {
            console.error('[Autonomous Producer] Configuration unavailable; using retry interval:', error);
            return 5;
          });
        const pausedNow = lastReport?.isPaused === true || await isQueryIntelligencePaused().catch(() => false);
        const delayMs = resolveAdaptiveIntervalMs({
          queueDepth: lastReport?.queueDepth ?? 999,
          targetQueueDepth: lastAdaptiveTargetQueueDepth ?? 60,
          configuredMinutes: intervalMinutes,
          paused: pausedNow,
        });
        console.log(`[Autonomous Producer] Next wake scheduled in ${delayMs / 60_000} minute(s).`);
        void schedule(delayMs);
      }
    }, delayMs);
  };
  void schedule(0);
}

export function stopAutonomousDiscoveryScheduler(): void {
  if (schedulerHandle) clearTimeout(schedulerHandle);
  schedulerHandle = null;
  nextScheduledTime = undefined;
}

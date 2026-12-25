import { processNextSearchJob, reserveOfficialRecheckQuota, triggerManualRecheck, isDiscoveryWorkersStopped } from './queueManager';
import {
  claimNextJob,
  completeJob,
  failJob,
  finishQuotaReservation,
  getCommunityRetryStatusFresh,
  getDb,
  getProductionBacklogDepth,
  getQueuePauseStatesFresh,
  getYouTubeKeyPool,
  heartbeatJob
} from './db';
import { youtubeProviderCooldown } from './youtubeProviderCooldown';
import { COUNTRY_BOUNDARY_RECOVERY_JOB } from './countryBoundaryRecovery';
import { startOperationalMaintenanceScheduler } from './operationalMaintenanceScheduler';
import { enqueueDeferredAiAdjudications } from './candidateScoring';
import { DEFERRED_ENRICHMENT_BACKFILL_INTERVAL_MS, DEFERRED_ENRICHMENT_BACKFILL_LIMIT, runDeferredEnrichmentBackfill } from './classificationResolutionRecovery';

type ClaimableOverride = NonNullable<Parameters<typeof processNextSearchJob>[0]>;

const COMMUNITY_RETRY_TYPES: ClaimableOverride = ['RETRY_COMMUNITY_ACQUISITION'];
const OFFICIAL_RECHECK_TYPES: ClaimableOverride = ['POST_APPROVAL_ENRICH', 'FORCE_REVIEW_RESCAN'];
const FALSE_NEGATIVE_RECOVERY_JOB = 'CLASSIFICATION_FALSE_NEGATIVE_RESCAN';
const COUNTRY_BOUNDARY_RECOVERY_TYPES: ClaimableOverride = [COUNTRY_BOUNDARY_RECOVERY_JOB];
/**
 * Corpus pipeline claim list: harvest, scoring, and concept resolution. Each
 * type remains authorized by its existing control/budget gates inside
 * processNextSearchJob; the list itself grants no authority. Research and all
 * other gated families stay unwired until their own activations.
 */
export const CORPUS_PIPELINE_TYPES: ClaimableOverride = ['TERM_HARVEST', 'SCORE_CANDIDATES', 'PROPOSE_CONCEPT_RESOLUTION'];
const QUOTA_BACKOFF_MS = 30_000;
const IDLE_RECHECK_MS = 5_000;

/** Cheap claimability check: never reserve a worst-case quota block when the
 * worker's own queue is empty. The claim itself still re-checks under lock. */
async function hasClaimableMaintenanceWork(types: readonly string[]): Promise<boolean> {
  const db = await getDb();
  const res = await db.query(
    `SELECT 1 FROM jobs WHERE status='PENDING' AND run_after<=now() AND type=ANY($1::text[]) LIMIT 1`,
    [types],
  );
  return (res.rowCount || 0) > 0;
}
const RECOVERY_MAX_PRODUCTION_BACKLOG = Math.max(
  0,
  Number(process.env.RECOVERY_MAX_PRODUCTION_BACKLOG || 2)
);

export async function isRecoveryAdmissionOpen(): Promise<boolean> {
  // Admission must not use the brief status cache: a production job can arrive
  // between the cached snapshot and the recovery claim. One aggregate query
  // keeps the fresh check lightweight.
  const productionBacklog = await getProductionBacklogDepth();
  const providerKeys = getYouTubeKeyPool();
  const providerPoolCooling = providerKeys.length === 0
    || youtubeProviderCooldown.earliestRetryAtIfAllCooling(providerKeys) !== null;
  return productionBacklog <= RECOVERY_MAX_PRODUCTION_BACKLOG
    && !providerPoolCooling;
}

let started = false;

type CommunityRetryWorkerHealth = {
  started: boolean;
  startedAt: string | null;
  lastTickAt: string | null;
  ticks: number;
  claimed: number;
  noWork: number;
  errors: number;
  lastOutcome: 'CLAIMED' | 'NO_DUE_JOB' | 'DUE_BUT_BROWSER_UNAVAILABLE' | 'DUE_BUT_RECONCILIATION_BLOCKED' | 'DUE_BUT_LEASED' | 'DUE_BUT_CLAIM_RACE' | 'ERROR' | null;
  lastErrorClass: 'DATABASE' | 'CLAIM' | 'DISPATCH' | 'UNKNOWN' | null;
};

const communityRetryHealth: CommunityRetryWorkerHealth = {
  started: false,
  startedAt: null,
  lastTickAt: null,
  ticks: 0,
  claimed: 0,
  noWork: 0,
  errors: 0,
  lastOutcome: null,
  lastErrorClass: null
};

function classifyWorkerError(error: unknown): CommunityRetryWorkerHealth['lastErrorClass'] {
  const message = String((error as { message?: unknown })?.message || error).toLowerCase();
  if (message.includes('database') || message.includes('connection') || message.includes('transaction')) return 'DATABASE';
  if (message.includes('claim') || message.includes('job')) return 'CLAIM';
  if (message.includes('dispatch') || message.includes('acquisition')) return 'DISPATCH';
  return 'UNKNOWN';
}

export function getCommunityRetryWorkerHealth(): CommunityRetryWorkerHealth {
  return { ...communityRetryHealth };
}

type CorpusPipelineWorkerHealth = {
  started: boolean;
  startedAt: string | null;
  lastTickAt: string | null;
  ticks: number;
  claimed: number;
  noWork: number;
  errors: number;
  lastOutcome: 'CLAIMED' | 'NO_DUE_JOB' | 'ERROR' | null;
};

const corpusPipelineHealth: CorpusPipelineWorkerHealth = {
  started: false,
  startedAt: null,
  lastTickAt: null,
  ticks: 0,
  claimed: 0,
  noWork: 0,
  errors: 0,
  lastOutcome: null
};

export function getCorpusPipelineWorkerHealth(): CorpusPipelineWorkerHealth {
  return { ...corpusPipelineHealth };
}

type DeferredEnrichmentBackfillHealth = {
  started: boolean;
  startedAt: string | null;
  workers: number;
  ticks: number;
  enqueued: number;
  skipped: number;
  failures: number;
  inFlight: number;
  lastTickAt: string | null;
  lastOutcome: 'ENQUEUED' | 'NO_WORK' | 'ERROR' | null;
  lastError: string | null;
  stalledAt: string | null;
};

const deferredEnrichmentHealth: DeferredEnrichmentBackfillHealth = {
  started: false,
  startedAt: null,
  workers: 0,
  ticks: 0,
  enqueued: 0,
  skipped: 0,
  failures: 0,
  inFlight: 0,
  lastTickAt: null,
  lastOutcome: null,
  lastError: null,
  stalledAt: null,
};

export function getDeferredEnrichmentBackfillHealth(): DeferredEnrichmentBackfillHealth {
  return { ...deferredEnrichmentHealth };
}

function schedule(next: () => void, delayMs: number): void {
  const timer = setTimeout(next, delayMs);
  timer.unref?.();
}

function startCommunityRetryWorker(workerId: string): void {
  communityRetryHealth.started = true;
  communityRetryHealth.startedAt ??= new Date().toISOString();
  const tick = async () => {
    communityRetryHealth.ticks += 1;
    communityRetryHealth.lastTickAt = new Date().toISOString();
    try {
      const claimed = isDiscoveryWorkersStopped() ? false : await processNextSearchJob(COMMUNITY_RETRY_TYPES, workerId);
      if (claimed) {
        communityRetryHealth.claimed += 1;
        communityRetryHealth.lastOutcome = 'CLAIMED';
      } else {
        communityRetryHealth.noWork += 1;
        // The claim attempt just changed queue state; diagnose from a fresh
        // read rather than the snapshot taken before the claim.
        const admission = await getCommunityRetryStatusFresh();
        if (admission.dueBrowserBlocked > 0) communityRetryHealth.lastOutcome = 'DUE_BUT_BROWSER_UNAVAILABLE';
        else if (admission.dueReconciliationBlocked > 0) communityRetryHealth.lastOutcome = 'DUE_BUT_RECONCILIATION_BLOCKED';
        else if (admission.dueClaimable > 0) communityRetryHealth.lastOutcome = 'DUE_BUT_CLAIM_RACE';
        else if (admission.processing > 0) communityRetryHealth.lastOutcome = 'DUE_BUT_LEASED';
        else communityRetryHealth.lastOutcome = 'NO_DUE_JOB';
      }
    } catch (error) {
      communityRetryHealth.errors += 1;
      communityRetryHealth.lastOutcome = 'ERROR';
      communityRetryHealth.lastErrorClass = classifyWorkerError(error);
      console.error(`[Queue Worker:${workerId}] Community retry tick failed:`, error);
    } finally {
      schedule(tick, 1000);
    }
  };
  void tick();
}

function startOfficialRecheckWorker(workerId: string): void {
  const tick = async () => {
    const operationId = `${workerId}:${Date.now()}`;
    let reserved = false;
    let nextDelayMs = 1000;
    try {
      const pauseStates = await getQueuePauseStatesFresh();
      if (pauseStates.channelProcessing) {
        nextDelayMs = IDLE_RECHECK_MS;
        return;
      }
      if (!await hasClaimableMaintenanceWork(OFFICIAL_RECHECK_TYPES)) {
        nextDelayMs = IDLE_RECHECK_MS;
        return;
      }
      reserved = await reserveOfficialRecheckQuota('OPERATIONAL_RECHECK', operationId);
      if (!reserved) {
        nextDelayMs = QUOTA_BACKOFF_MS;
        return;
      }
      const processed = isDiscoveryWorkersStopped() ? false : await processNextSearchJob(OFFICIAL_RECHECK_TYPES, workerId);
      await finishQuotaReservation('OPERATIONAL_RECHECK', operationId, processed);
      reserved = false;
    } catch (error) {
      if (reserved) await finishQuotaReservation('OPERATIONAL_RECHECK', operationId, false).catch(() => undefined);
      reserved = false;
      nextDelayMs = QUOTA_BACKOFF_MS;
      console.error(`[Queue Worker:${workerId}] Official recheck tick failed:`, error);
    } finally {
      schedule(tick, nextDelayMs);
    }
  };
  void tick();
}

function startFalseNegativeRecoveryWorker(workerId: string): void {
  const tick = async () => {
    const operationId = `${workerId}:${Date.now()}`;
    let reserved = false;
    let claimedJobId: string | undefined;
    let heartbeat: NodeJS.Timeout | undefined;
    let nextDelayMs = 1000;
    try {
      if (!await isRecoveryAdmissionOpen()) {
        nextDelayMs = QUOTA_BACKOFF_MS;
        return;
      }
      if (!await hasClaimableMaintenanceWork([FALSE_NEGATIVE_RECOVERY_JOB])) {
        nextDelayMs = IDLE_RECHECK_MS;
        return;
      }

      // Reserve before claiming so a recovery job never becomes PROCESSING when
      // the production ENRICHMENT allocation cannot pay for its bounded official
      // Data API attempts.
      reserved = await reserveOfficialRecheckQuota('OPERATIONAL_RECHECK', operationId);
      if (!reserved) {
        nextDelayMs = QUOTA_BACKOFF_MS;
        return;
      }

      if (isDiscoveryWorkersStopped()) {
        await finishQuotaReservation('OPERATIONAL_RECHECK', operationId, false);
        reserved = false;
        return;
      }
      const job = await claimNextJob(workerId, [FALSE_NEGATIVE_RECOVERY_JOB]);
      if (!job) {
        await finishQuotaReservation('OPERATIONAL_RECHECK', operationId, false);
        reserved = false;
        return;
      }
      claimedJobId = job.id;
      heartbeat = setInterval(() => {
        heartbeatJob(job.id, workerId).catch(error => console.error(`[Queue Worker:${workerId}] Recovery heartbeat failed:`, error));
      }, 60_000);
      heartbeat.unref?.();

      const channelId = String(job.payload?.channelId || '');
      if (!channelId) throw new Error('False-negative recovery job is missing channelId.');
      const result = await triggerManualRecheck(channelId, true, true, { lane: 'MAINTENANCE', jobType: job.type, jobId: job.id });
      if (!result.success) {
        const probeControl = result.probeQuotaExceeded === true
          || result.probeQuotaDisabled === true
          || result.probeQuotaUnavailable === true;
        const typedTransient = result.retryable === true
          && (probeControl || ['TIMEOUT', 'CANCELLED', 'RATE_LIMIT', 'TRANSIENT', 'CREDENTIALS_EXHAUSTED'].includes(String(result.errorClass || '')));
        const error = Object.assign(new Error(result.message), {
          code: result.code,
          retryable: typedTransient,
          errorClass: typedTransient ? result.errorClass : undefined,
          retryAt: typedTransient ? result.retryAt : undefined,
          retryAfterMs: typedTransient ? result.retryAfterMs : undefined,
          ...(result.probeQuotaExceeded === true ? { probeQuotaExceeded: true } : {}),
          ...(result.probeQuotaDisabled === true ? { probeQuotaDisabled: true } : {}),
          ...(result.probeQuotaUnavailable === true ? { probeQuotaUnavailable: true } : {})
        });
        throw error;
      }
      await completeJob(job.id);
      claimedJobId = undefined;
      await finishQuotaReservation('OPERATIONAL_RECHECK', operationId, true);
      reserved = false;
    } catch (error) {
      if (claimedJobId) await failJob(claimedJobId, error).catch(() => undefined);
      if (reserved) await finishQuotaReservation('OPERATIONAL_RECHECK', operationId, false).catch(() => undefined);
      reserved = false;
      nextDelayMs = QUOTA_BACKOFF_MS;
      console.error(`[Queue Worker:${workerId}] False-negative recovery tick failed:`, error);
    } finally {
      if (heartbeat) clearInterval(heartbeat);
      schedule(tick, nextDelayMs);
    }
  };
  void tick();
}

function startCountryBoundaryRecoveryWorker(workerId: string): void {
  const tick = async () => {
    const operationId = `${workerId}:${Date.now()}`;
    let reserved = false;
    let claimedJobId: string | undefined;
    let heartbeat: NodeJS.Timeout | undefined;
    let nextDelayMs = 1000;
    try {
      if (!await isRecoveryAdmissionOpen()) {
        nextDelayMs = QUOTA_BACKOFF_MS;
        return;
      }
      if (!await hasClaimableMaintenanceWork(COUNTRY_BOUNDARY_RECOVERY_TYPES)) {
        nextDelayMs = IDLE_RECHECK_MS;
        return;
      }
      reserved = await reserveOfficialRecheckQuota('OPERATIONAL_RECHECK', operationId);
      if (!reserved) {
        nextDelayMs = QUOTA_BACKOFF_MS;
        return;
      }
      if (isDiscoveryWorkersStopped()) {
        await finishQuotaReservation('OPERATIONAL_RECHECK', operationId, false);
        reserved = false;
        return;
      }
      const job = await claimNextJob(workerId, COUNTRY_BOUNDARY_RECOVERY_TYPES);
      if (!job) {
        await finishQuotaReservation('OPERATIONAL_RECHECK', operationId, false);
        reserved = false;
        return;
      }
      claimedJobId = job.id;
      heartbeat = setInterval(() => {
        heartbeatJob(job.id, workerId).catch(error => console.error(`[Queue Worker:${workerId}] Country-boundary recovery heartbeat failed:`, error));
      }, 60_000);
      heartbeat.unref?.();
      const channelId = String(job.payload?.channelId || '');
      if (!channelId) throw new Error('Country-boundary recovery job is missing channelId.');
      const result = await triggerManualRecheck(channelId, true, true, { lane: 'MAINTENANCE', jobType: job.type, jobId: job.id });
      if (!result.success) {
        const probeControl = result.probeQuotaExceeded === true
          || result.probeQuotaDisabled === true
          || result.probeQuotaUnavailable === true;
        const typedTransient = result.retryable === true
          && (probeControl || ['TIMEOUT', 'CANCELLED', 'RATE_LIMIT', 'TRANSIENT', 'CREDENTIALS_EXHAUSTED'].includes(String(result.errorClass || '')));
        throw Object.assign(new Error(result.message), {
          code: result.code,
          retryable: typedTransient,
          errorClass: typedTransient ? result.errorClass : undefined,
          retryAt: typedTransient ? result.retryAt : undefined,
          retryAfterMs: typedTransient ? result.retryAfterMs : undefined,
          ...(result.probeQuotaExceeded === true ? { probeQuotaExceeded: true } : {}),
          ...(result.probeQuotaDisabled === true ? { probeQuotaDisabled: true } : {}),
          ...(result.probeQuotaUnavailable === true ? { probeQuotaUnavailable: true } : {})
        });
      }
      await completeJob(job.id);
      claimedJobId = undefined;
      await finishQuotaReservation('OPERATIONAL_RECHECK', operationId, true);
      reserved = false;
    } catch (error) {
      if (claimedJobId) await failJob(claimedJobId, error).catch(() => undefined);
      if (reserved) await finishQuotaReservation('OPERATIONAL_RECHECK', operationId, false).catch(() => undefined);
      reserved = false;
      nextDelayMs = QUOTA_BACKOFF_MS;
      console.error(`[Queue Worker:${workerId}] Country-boundary recovery tick failed:`, error);
    } finally {
      if (heartbeat) clearInterval(heartbeat);
      schedule(tick, nextDelayMs);
    }
  };
  void tick();
}

/**
 * Bounded backfill for ambiguous candidates whose AI enqueue was deferred
 * while adjudication was paused or unfunded. The enqueue helper rechecks the
 * same control and capacity gates, so this worker is inert until AI is ready.
 */
function startDeferredAiAdjudicationWorker(workerId: string): void {
  const tick = async () => {
    try {
      const enqueued = await enqueueDeferredAiAdjudications(50);
      if (enqueued > 0) {
        console.info(JSON.stringify({
          event: 'deferred_ai_adjudications_enqueued',
          workerId,
          enqueued,
          timestamp: new Date().toISOString(),
        }));
      }
    } catch (error) {
      console.error(`[Queue Worker:${workerId}] Deferred AI adjudication sweep failed:`, error);
    } finally {
      schedule(tick, 5 * 60_000);
    }
  };
  void tick();
}

/**
 * Dedicated deferred-evidence recovery. Each worker owns an independent lease
 * slot and a 20-channel batch per minute. The global queue-buffer gate stops
 * enqueueing once 200 enrichment jobs are waiting, so the pipeline stays full
 * without flooding providers or building an unbounded job queue.
 */
function startDeferredEnrichmentBackfillWorker(workerId: string, slot: number): void {
  deferredEnrichmentHealth.started = true;
  deferredEnrichmentHealth.startedAt ??= new Date().toISOString();
  deferredEnrichmentHealth.workers += 1;
  const tick = async () => {
    deferredEnrichmentHealth.ticks += 1;
    deferredEnrichmentHealth.lastTickAt = new Date().toISOString();
    deferredEnrichmentHealth.inFlight += 1;
    const watchdog = setTimeout(() => {
      deferredEnrichmentHealth.stalledAt = new Date().toISOString();
      console.error(JSON.stringify({
        event: 'deferred_enrichment_backfill_stalled',
        workerId,
        slot,
        inFlightMs: 5 * 60_000,
        timestamp: deferredEnrichmentHealth.stalledAt,
      }));
    }, 5 * 60_000);
    watchdog.unref?.();
    try {
      const result = await runDeferredEnrichmentBackfill(DEFERRED_ENRICHMENT_BACKFILL_LIMIT, {
        leaseSlot: `worker_${slot}`,
      });
      if (result.failures > 0) {
        throw new Error(`Deferred enrichment backfill had ${result.failures} row failure(s); enqueued=${result.enqueued}, skipped=${result.skipped}.`);
      }
      deferredEnrichmentHealth.enqueued += result.enqueued;
      if (result.scanned > 0) deferredEnrichmentHealth.skipped += result.skipped;
      deferredEnrichmentHealth.lastOutcome = result.enqueued > 0 ? 'ENQUEUED' : 'NO_WORK';
      if (result.enqueued > 0) {
        console.info(JSON.stringify({
          event: 'deferred_enrichment_backfill',
          workerId,
          enqueued: result.enqueued,
          timestamp: new Date().toISOString(),
        }));
      }
    } catch (error) {
      deferredEnrichmentHealth.failures += 1;
      deferredEnrichmentHealth.lastOutcome = 'ERROR';
      deferredEnrichmentHealth.lastError = String((error as { message?: unknown })?.message || error).slice(0, 300);
      console.error(`[Queue Worker:${workerId}] Deferred enrichment backfill failed:`, error);
    } finally {
      clearTimeout(watchdog);
      deferredEnrichmentHealth.inFlight = Math.max(0, deferredEnrichmentHealth.inFlight - 1);
      schedule(tick, DEFERRED_ENRICHMENT_BACKFILL_INTERVAL_MS);
    }
  };
  void tick();
}

/**
 * Dedicated corpus-pipeline consumer: harvest, scoring, and concept
 * resolution, through the existing processNextSearchJob path and its existing
 * control/budget gates. Concurrency is intentionally 1 (single consumer);
 * this work is DB-local and must never compete with provider-bound pools by
 * scaling here.
 */
function startCorpusPipelineWorker(workerId: string): void {
  corpusPipelineHealth.started = true;
  corpusPipelineHealth.startedAt ??= new Date().toISOString();
  const tick = async () => {
    corpusPipelineHealth.ticks += 1;
    corpusPipelineHealth.lastTickAt = new Date().toISOString();
    try {
      const claimed = isDiscoveryWorkersStopped() ? false : await processNextSearchJob(CORPUS_PIPELINE_TYPES, workerId);
      if (claimed) {
        corpusPipelineHealth.claimed += 1;
        corpusPipelineHealth.lastOutcome = 'CLAIMED';
      } else {
        corpusPipelineHealth.noWork += 1;
        corpusPipelineHealth.lastOutcome = 'NO_DUE_JOB';
      }
    } catch (error) {
      corpusPipelineHealth.errors += 1;
      corpusPipelineHealth.lastOutcome = 'ERROR';
      console.error(`[Queue Worker:${workerId}] Corpus pipeline tick failed:`, error);
    } finally {
      schedule(tick, 1000);
    }
  };
  void tick();
}

/** Dedicated consumers for operational jobs outside the three core pools. */
export function startOperationalMaintenanceWorkers(): void {
  if (started) return;
  started = true;
  // Community retry consumer loops only: COMMUNITY_RETRY_WORKER_CONCURRENCY
  // scales startCommunityRetryWorker (default 1, cap 5). The transitional
  // OPERATIONAL_MAINTENANCE_WORKER_CONCURRENCY fallback preserves prior
  // behavior for existing deployments. Every other maintenance family below
  // (official recheck, country-boundary recovery, false-negative recovery,
  // corpus pipeline) intentionally runs exactly one loop each and never
  // reads either concurrency setting.
  const configured = Number(process.env.COMMUNITY_RETRY_WORKER_CONCURRENCY || process.env.OPERATIONAL_MAINTENANCE_WORKER_CONCURRENCY || 1);
  const communityRetryConcurrency = Math.min(5, Math.max(1, Number.isFinite(configured) ? Math.floor(configured) : 1));
  for (let index = 0; index < communityRetryConcurrency; index++) {
    startCommunityRetryWorker(`community_retry_${process.pid}_${index}`);
  }
  startOfficialRecheckWorker(`official_recheck_${process.pid}_0`);
  startCountryBoundaryRecoveryWorker(`country_boundary_recovery_${process.pid}_0`);
  // Recovery is intentionally single-consumer and low-volume regardless of the
  // generic maintenance concurrency setting.
  startFalseNegativeRecoveryWorker(`false_negative_recovery_${process.pid}_0`);
  // Corpus pipeline is intentionally a single consumer regardless of the
  // generic maintenance concurrency setting: harvest/scoring work is DB-local
  // and strictly gated by corpus/scoring controls and budgets.
  startCorpusPipelineWorker(`corpus_pipeline_${process.pid}_0`);
  // Ambiguous candidates deferred while AI was paused/unfunded are picked up
  // here only when the control plane is enabled and funded.
  startDeferredAiAdjudicationWorker(`deferred_ai_${process.pid}_0`);
  const configuredBackfillWorkers = Number(process.env.DEFERRED_ENRICHMENT_BACKFILL_WORKERS || 2);
  const backfillWorkers = Math.min(4, Math.max(1, Number.isFinite(configuredBackfillWorkers) ? Math.floor(configuredBackfillWorkers) : 2));
  for (let slot = 0; slot < backfillWorkers; slot++) {
    startDeferredEnrichmentBackfillWorker(`deferred_enrichment_${process.pid}_${slot}`, slot);
  }
  // Recovery/projection sweeps are not claim-critical and run on one shared
  // interval instead of ahead of every claim in every worker pool.
  startOperationalMaintenanceScheduler();
}

export function getOperationalMaintenanceJobTypesForTests(): string[] {
  return [...COMMUNITY_RETRY_TYPES, ...OFFICIAL_RECHECK_TYPES, FALSE_NEGATIVE_RECOVERY_JOB, ...COUNTRY_BOUNDARY_RECOVERY_TYPES, ...CORPUS_PIPELINE_TYPES];
}

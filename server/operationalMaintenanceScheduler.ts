import {
  getChannelById,
  getDb,
  setAppSetting,
  reconcileStaleClassificationSightings,
  recoverStaleChannelLocks,
  upsertChannel,
  upsertChannelWithResult
} from './db';
import { shouldRunStaleChannelLockRecovery } from './staleChannelLockRecovery';
import { reconcileOrphanInvestigations, recoverStaleInvestigationSteps } from './investigationWorkflow';
import { reconcileCommunityAcquisitionRecovery, reconcileLegacyCommunityRetryOwnership } from './communityRecovery';
import { COMMUNITY_ACQUISITION_CAPACITY_UNAVAILABLE, COMMUNITY_RETRY_REASON } from './communityRetryPolicy';
import { projectProviderDeferredEnrichment, reconcileOperationalEnrichmentRecovery } from './operationalEnrichmentRecovery';
import { reconcileClassificationResolutionGaps } from './classificationResolutionRecovery';
import { triggerPhaseBObservationReconciliation } from './phaseBObservationOutbox';
import { enqueueCommunityAcquisitionRetry, enqueueOperationalEnrichmentRecoveryJob, resumeOrphanedAutonomousPages } from './queueManager';
import { runQuerySaturationSweep } from './querySaturationSweep';
import { reconcileQueryArmOutcomes } from './queryDiscoveryArms';
import { supersedeConfirmedReviewDebt } from './reviewStore';
import { runQwenProjectorSweep } from './qwenLane/projector';
import { drainSemanticPrefilterOutcomes, requeueSemanticPrefilterOutcomes } from './semanticPrefilter';
import {
  promoteDueCommunityWork,
  resetStaleCommunityWork,
  resolveSkippedCommunityParkReasons,
  type BrowserTierAvailabilityInput,
} from './communityAcquisitionWorkStore';
export { resolveSkippedCommunityParkReasons, type BrowserTierAvailabilityInput };
import { browserCapabilityIsUnavailable } from './browserCapability';
import { bloodTierConfigFromEnv, isBloodTierCoolingDown } from './bloodTier';
import { isMoliTierCoolingDown, moliTierConfigFromEnv } from './browserCommunityFallback';
import { isLightpandaTierCoolingDown, lightpandaTierConfigFromEnv } from './lightpandaTier';
import { localChromiumFallbackEnabled, remoteBrowserTierConfigFromEnv } from './remoteBrowserTier';

/**
 * Non-claim-critical maintenance cadence. Worker pools still tick every second
 * for claims; this interval owns the recovery/projection sweeps that must not
 * run ahead of every claim on every pool.
 */
export const OPERATIONAL_MAINTENANCE_INTERVAL_MS = 10_000;
export const COMMUNITY_WORK_MAINTENANCE_INTERVAL_MS = 60_000;
export const CLASSIFICATION_RESOLUTION_SWEEP_INTERVAL_MS = 60_000;
export const QUERY_SATURATION_SWEEP_INTERVAL_MS = 60 * 60_000;
export const QUERY_SATURATION_SWEEP_INITIAL_DELAY_MS = 10 * 60_000;
export const QUERY_ARM_RECONCILE_INTERVAL_MS = 5 * 60_000;
export const CONFIRMED_REVIEW_DEBT_SWEEP_INTERVAL_MS = 15 * 60_000;

/**
 * The resolution sweep mutates channel/job state. It stays read-only unless an
 * operator explicitly opts in after reviewing the dry-run report.
 */
export function classificationResolutionRecoveryApplyEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return String(env.CLASSIFICATION_RESOLUTION_RECOVERY_APPLY || '').trim().toLowerCase() === 'true';
}

export interface OperationalMaintenanceDependencies {
  recoverStaleChannelLocks(): Promise<unknown>;
  recoverStaleInvestigationSteps(): Promise<unknown>;
  reconcileOrphanInvestigations(): Promise<unknown>;
  reconcileCommunityAcquisitionRecovery(): Promise<unknown>;
  reconcileLegacyCommunityRetryOwnership(): Promise<unknown>;
  projectProviderDeferredEnrichment(): Promise<unknown>;
  reconcileOperationalEnrichmentRecovery(): Promise<unknown>;
  reconcileClassificationResolutionGaps(): Promise<unknown>;
  triggerPhaseBObservationReconciliation(): unknown;
  resumeOrphanedAutonomousPages(): Promise<unknown>;
  /** Delayed repair of pending classification sightings; runs at minute scale. */
  reconcileStaleClassificationSightings(): Promise<unknown>;
  /** Reset stale RUNNING leases in community_acquisition_url_state (off hot path). */
  resetStaleCommunityWork?(): Promise<unknown>;
  /** Promote bounded PARKED_INFRA/PARKED_EXTERNAL community work rows (off hot path). */
  promoteDueCommunityWork?(): Promise<unknown>;
  /** Mature creator-only saturation evidence; applies reversible next_eligible_at dormancy. */
  sweepQuerySaturation?(): Promise<unknown>;
  /** Refresh arm novelty contributions for runs whose classifications resolved later. */
  reconcileQueryArmOutcomes?(): Promise<unknown>;
  /** Retire PENDING review rows whose channel is already TRADING_CONFIRMED. */
  supersedeConfirmedReviewDebt?(): Promise<unknown>;
  /** Project parked UNCERTAIN channels into the Qwen lane (flag-gated internally). */
  runQwenProjectorSweep?(): Promise<unknown>;
  /** Retention prune for prefilter outcomes (30d) and Qwen results (90d). */
  prunePrefilterAndQwenRetention?(): Promise<unknown>;
}

export interface OperationalMaintenanceSnapshot {
  started: boolean;
  ticks: number;
  failures: number;
  inFlight: boolean;
  lastTickAt: string | null;
  lastError: string | null;
  stalled: boolean;
  runStartedAt: string | null;
  lastStallAt: string | null;
}

export interface OperationalMaintenanceScheduler {
  run(): Promise<void>;
  start(): void;
  stop(): void;
  snapshot(): OperationalMaintenanceSnapshot;
}

export interface OperationalMaintenanceSchedulerOptions {
  intervalMs?: number;
  now?: () => number;
  setTimer?: (callback: () => void, delayMs: number) => unknown;
  clearTimer?: (timer: unknown) => void;
  /** Interval for resetting stale ledger leases and promoting due parked rows. */
  communityWorkMaintenanceIntervalMs?: number;
  /** Interval for the delayed classification-sighting sweep. */
  classificationSightingSweepIntervalMs?: number;
  /** Interval for the classification-resolution sweep. */
  classificationResolutionSweepIntervalMs?: number;
  deferredEnrichmentBackfillIntervalMs?: number;
  /** Interval for mature creator-only query saturation evaluation. */
  querySaturationSweepIntervalMs?: number;
  /** Delay before the first post-startup query saturation sweep runs. */
  querySaturationSweepInitialDelayMs?: number;
  /** Interval for refreshing delayed query-arm contributions. */
  queryArmReconcileIntervalMs?: number;
  /** Interval for retiring stale review rows on confirmed channels. */
  confirmedReviewDebtSweepIntervalMs?: number;
  /** Warn when a single sweep remains in flight longer than this. */
  watchdogMs?: number;
  setWatchdog?: (callback: () => void, delayMs: number) => unknown;
  clearWatchdog?: (timer: unknown) => void;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export async function flushSemanticPrefilterOutcomes(
  insertOutcomes?: (outcomes: ReturnType<typeof drainSemanticPrefilterOutcomes>) => Promise<void>,
): Promise<number> {
  const outcomes = drainSemanticPrefilterOutcomes(500);
  if (!outcomes.length) return 0;
  try {
    if (insertOutcomes) {
      await insertOutcomes(outcomes);
    } else {
      const db = await getDb();
      const params: unknown[] = [];
      const values = outcomes.map((outcome, index) => {
        const base = index * 7;
        params.push(outcome.provider, outcome.channelId || null, outcome.disposition,
          JSON.stringify(outcome.reasonCodes), JSON.stringify(outcome.matchedSignals), outcome.mode, outcome.at);
        return `($${base + 1},$${base + 2},$${base + 3},$${base + 4},$${base + 5},$${base + 6},$${base + 7})`;
      }).join(',');
      await db.query(
        `INSERT INTO semantic_prefilter_outcomes(provider, channel_id, disposition, reason_codes, matched_signals, mode, created_at) VALUES ${values}`,
        params,
      );

    }
    return outcomes.length;
  } catch (error) {
    requeueSemanticPrefilterOutcomes(outcomes);
    throw error;
  }
}

/**
 * The Qwen-on-Lightning lane is retired. Projector supply stays off unless an
 * operator explicitly opts in with QWEN_PROJECTOR_ENABLED=true; existing
 * historical result rows remain readable authority. This gate is independent
 * of the legacy QWEN_LANE_ENABLED/QWEN_REMOTE_WORKER_ENABLED switches so a
 * stale remote-worker flag cannot restart the dead projector sweep.
 */
export function qwenProjectorEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return String(env.QWEN_PROJECTOR_ENABLED || '').trim().toLowerCase() === 'true';
}

/** Projector wake interval: env minutes parsed first, then clamped [1,10];
 * unset/invalid defaults to 2. Sub-minute values clamp to the 1-min floor
 * instead of falling through to the default. */
export function qwenProjectorIntervalMs(env: NodeJS.ProcessEnv = process.env): number {
  const parsed = Number(env.QWEN_PROJECTOR_INTERVAL_MINUTES);
  const minutes = Number.isFinite(parsed) && String(env.QWEN_PROJECTOR_INTERVAL_MINUTES || '').trim() !== ''
    ? Math.min(10, Math.max(1, Math.floor(parsed)))
    : 2;
  return minutes * 60_000;
}

export function createOperationalMaintenanceScheduler(
  dependencies: OperationalMaintenanceDependencies,
  options: OperationalMaintenanceSchedulerOptions = {}
): OperationalMaintenanceScheduler {
  const intervalMs = options.intervalMs ?? OPERATIONAL_MAINTENANCE_INTERVAL_MS;
  const communityWorkMaintenanceIntervalMs = options.communityWorkMaintenanceIntervalMs ?? COMMUNITY_WORK_MAINTENANCE_INTERVAL_MS;
  const classificationResolutionSweepIntervalMs = options.classificationResolutionSweepIntervalMs ?? CLASSIFICATION_RESOLUTION_SWEEP_INTERVAL_MS;
  const querySaturationSweepIntervalMs = options.querySaturationSweepIntervalMs ?? QUERY_SATURATION_SWEEP_INTERVAL_MS;
  const rawSaturationInitialDelay = options.querySaturationSweepInitialDelayMs ?? QUERY_SATURATION_SWEEP_INITIAL_DELAY_MS;
  const querySaturationSweepInitialDelayMs = Number.isFinite(rawSaturationInitialDelay)
    ? Math.max(0, rawSaturationInitialDelay)
    : QUERY_SATURATION_SWEEP_INITIAL_DELAY_MS;
  const queryArmReconcileIntervalMs = options.queryArmReconcileIntervalMs ?? QUERY_ARM_RECONCILE_INTERVAL_MS;
  const confirmedReviewDebtSweepIntervalMs = options.confirmedReviewDebtSweepIntervalMs ?? CONFIRMED_REVIEW_DEBT_SWEEP_INTERVAL_MS;
  const classificationSightingSweepIntervalMs = options.classificationSightingSweepIntervalMs ?? 60_000;
  const now = options.now ?? Date.now;
  const setTimer = options.setTimer ?? ((callback: () => void, delayMs: number) => {
    const timer = setTimeout(callback, delayMs);
    timer.unref?.();
    return timer;
  });
  const clearTimer = options.clearTimer ?? ((timer: unknown) => clearTimeout(timer as NodeJS.Timeout));
  const watchdogMs = options.watchdogMs ?? Math.max(intervalMs * 6, 60_000);
  const setWatchdog = options.setWatchdog ?? ((callback: () => void, delayMs: number) => {
    const timer = setTimeout(callback, delayMs);
    timer.unref?.();
    return timer;
  });
  const clearWatchdog = options.clearWatchdog ?? ((timer: unknown) => clearTimeout(timer as NodeJS.Timeout));

  let started = false;
  let inFlight: Promise<void> | null = null;
  let communityWorkInFlight: Promise<void> | null = null;
  let timer: unknown = null;
  let communityWorkTimer: unknown = null;
  let communityWorkTimerGen = 0;
  let watchdogTimer: unknown = null;
  let runStartedAtMs: number | null = null;
  let lastStaleChannelLockRecoveryMs: number | null = null;
  let lastCommunityWorkMaintenanceMs: number | null = null;
  let lastClassificationSightingSweepMs: number | null = null;
  let lastClassificationResolutionSweepMs: number | null = null;
  let querySaturationFirstDueMs: number | null = null;
  let lastQuerySaturationSweepMs: number | null = null;
  let lastQueryArmReconcileMs: number | null = null;
  let lastConfirmedReviewDebtSweepMs: number | null = null;
  let lastQwenProjectorSweepMs: number | null = null;
  let lastPrefilterFlushMs: number | null = null;
  let lastRetentionPruneMs: number | null = null;
  let ticks = 0;
  let failures = 0;
  let lastTickAt: string | null = null;
  let lastError: string | null = null;
  let stalled = false;
  let lastStallAt: string | null = null;

  const snapshot = (): OperationalMaintenanceSnapshot => ({
    started,
    ticks,
    failures,
    inFlight: inFlight !== null,
    lastTickAt,
    lastError,
    stalled,
    runStartedAt: runStartedAtMs === null ? null : new Date(runStartedAtMs).toISOString(),
    lastStallAt
  });

  const disarmWatchdog = (): void => {
    if (watchdogTimer === null) return;
    clearWatchdog(watchdogTimer);
    watchdogTimer = null;
  };

  // The tick timer is only re-armed after a sweep settles, so a hung sweep
  // would otherwise stop maintenance silently. The watchdog is independent of
  // the tick timer and keeps warning while the same sweep remains in flight.
  const armWatchdog = (): void => {
    if (!started || watchdogTimer !== null) return;
    watchdogTimer = setWatchdog(() => {
      watchdogTimer = null;
      if (!started || inFlight === null) return;
      stalled = true;
      lastStallAt = new Date(now()).toISOString();
      console.error(`[Operational Maintenance] sweep still in flight after ${watchdogMs}ms`, snapshot());
      armWatchdog();
    }, watchdogMs);
  };

  const recordFailure = (name: string, error: unknown, log = true): void => {
    failures += 1;
    lastError = `${name}: ${errorMessage(error)}`;
    if (log) console.error(`[Operational Maintenance] ${name} failed:`, error);
  };

  // One failing sweep must not suppress the remaining maintenance guarantees
  // or terminate the interval.
  const isolate = async (name: string, task: () => Promise<unknown> | unknown): Promise<void> => {
    try {
      await task();
    } catch (error) {
      recordFailure(name, error);
    }
  };

  const runCommunityWorkMaintenance = async (): Promise<void> => {
    if (!dependencies.resetStaleCommunityWork && !dependencies.promoteDueCommunityWork) return;
    if (communityWorkInFlight) return communityWorkInFlight;
    const nowMs = now();
    if (lastCommunityWorkMaintenanceMs !== null
      && nowMs - lastCommunityWorkMaintenanceMs < communityWorkMaintenanceIntervalMs) {
      return;
    }
    lastCommunityWorkMaintenanceMs = nowMs;
    const pending = (async () => {
      if (dependencies.resetStaleCommunityWork) {
        await isolate('community_work_reset_stale', async () => {
          const reset = Number(await dependencies.resetStaleCommunityWork!() || 0);
          if (reset > 0) console.info(`[Operational Maintenance] reset ${reset} stale community work lease(s).`);
        });
      }
      if (dependencies.promoteDueCommunityWork) {
        await isolate('community_work_promote_due', async () => {
          const promoted = Number(await dependencies.promoteDueCommunityWork!() || 0);
          if (promoted > 0) console.info(`[Operational Maintenance] promoted ${promoted} due parked community work row(s).`);
        });
      }
    })().finally(() => {
      if (communityWorkInFlight === pending) communityWorkInFlight = null;
    });
    communityWorkInFlight = pending;
    return pending;
  };

  const execute = async (): Promise<void> => {
    const nowMs = now();
    ticks += 1;
    lastTickAt = new Date(nowMs).toISOString();

    if (shouldRunStaleChannelLockRecovery({ nowMs, lastRunMs: lastStaleChannelLockRecoveryMs })) {
      // Stamp before running so a failing sweep backs off for the normal
      // interval instead of being retried on every maintenance tick.
      lastStaleChannelLockRecoveryMs = nowMs;
      try {
        await dependencies.recoverStaleChannelLocks();
      } catch (error) {
        // Keep the established operator-facing event name, but do not also
        // emit the generic maintenance failure line for the same error.
        recordFailure('stale_channel_lock_recovery', error, false);
        console.error('stale_channel_lock_recovery_failed', error);
      }
    }

    // Call through the dependency object so an implementation that relies on
    // its receiver keeps working when injected for tests or future runtimes.
    await isolate('stale_investigation_recovery', () => dependencies.recoverStaleInvestigationSteps());
    await isolate('orphan_investigation_reconciliation', () => dependencies.reconcileOrphanInvestigations());
    await isolate('community_acquisition_recovery', () => dependencies.reconcileCommunityAcquisitionRecovery());
    await isolate('legacy_community_retry_ownership', () => dependencies.reconcileLegacyCommunityRetryOwnership());
    await runCommunityWorkMaintenance();
    await isolate('provider_deferred_projection', () => dependencies.projectProviderDeferredEnrichment());
    await isolate('operational_enrichment_recovery', () => dependencies.reconcileOperationalEnrichmentRecovery());
    if (lastClassificationResolutionSweepMs === null
      || nowMs - lastClassificationResolutionSweepMs >= classificationResolutionSweepIntervalMs) {
      lastClassificationResolutionSweepMs = nowMs;
      await isolate('classification_resolution_gaps', async () => {
        const result = await dependencies.reconcileClassificationResolutionGaps() as
          { dryRun?: boolean; enqueued?: number; exhaustedReviews?: number; permanentFailures?: number } | undefined;
        if (result?.dryRun !== true
          && (result?.enqueued || 0) + (result?.exhaustedReviews || 0) + (result?.permanentFailures || 0) > 0) {
          console.info('[Operational Maintenance] classification resolution recovery', result);
        }
      });
    }
    // Prefilter outcome persistence is independent of the Qwen lane gate:
    // it runs whenever outcomes are buffered (60s throttle, batched insert,
    // requeue on failure so transient DB errors never silently drop records).
    if ((lastPrefilterFlushMs === null || nowMs - lastPrefilterFlushMs >= 60_000)) {
      lastPrefilterFlushMs = nowMs;
      await isolate('semantic_prefilter_outcomes_flush', () => flushSemanticPrefilterOutcomes());
    }
    // Retention runs on its own hourly cadence, independent of prefilter
    // outcomes being buffered or the Qwen lane being enabled.
    if (dependencies.prunePrefilterAndQwenRetention
      && (lastRetentionPruneMs === null || nowMs - lastRetentionPruneMs >= 3_600_000)) {
      lastRetentionPruneMs = nowMs;
      await isolate('prefilter_qwen_retention', () => dependencies.prunePrefilterAndQwenRetention!());
    }
    if (dependencies.runQwenProjectorSweep
      && qwenProjectorEnabled(process.env)
      && ((String(process.env.QWEN_LANE_ENABLED || '').trim().toLowerCase() === 'true'
        && String(process.env.QWEN_LOCAL_LANE_DISABLED || '').trim().toLowerCase() !== 'true'
        && String(process.env.QWEN_LOCAL_LANE_ENABLED || '').trim().toLowerCase() === 'true')
        || (String(process.env.QWEN_REMOTE_WORKER_ENABLED || '').trim().toLowerCase() === 'true'
          && String(process.env.QWEN_WORKER_TOKEN || '').trim().length > 0))
      && (lastQwenProjectorSweepMs === null
        || nowMs - lastQwenProjectorSweepMs >= qwenProjectorIntervalMs(process.env))) {
      lastQwenProjectorSweepMs = nowMs;
      await isolate('qwen_projector_sweep', () => dependencies.runQwenProjectorSweep!());

    }
    if (dependencies.sweepQuerySaturation) {
      if (querySaturationFirstDueMs === null) {
        querySaturationFirstDueMs = nowMs + querySaturationSweepInitialDelayMs;
      }
      const due = lastQuerySaturationSweepMs === null
        ? nowMs >= querySaturationFirstDueMs
        : nowMs - lastQuerySaturationSweepMs >= querySaturationSweepIntervalMs;
      if (due) {
        lastQuerySaturationSweepMs = nowMs;
        await isolate('query_saturation_sweep', () => dependencies.sweepQuerySaturation!());
      }
    }
    if (dependencies.reconcileQueryArmOutcomes
      && (lastQueryArmReconcileMs === null
        || nowMs - lastQueryArmReconcileMs >= queryArmReconcileIntervalMs)) {
      lastQueryArmReconcileMs = nowMs;
      await isolate('query_arm_outcome_reconciliation', () => dependencies.reconcileQueryArmOutcomes!());
    }
    if (dependencies.supersedeConfirmedReviewDebt
      && (lastConfirmedReviewDebtSweepMs === null
        || nowMs - lastConfirmedReviewDebtSweepMs >= confirmedReviewDebtSweepIntervalMs)) {
      lastConfirmedReviewDebtSweepMs = nowMs;
      await isolate('confirmed_review_debt_supersede', async () => {
        const superseded = Number(await dependencies.supersedeConfirmedReviewDebt!() || 0);
        if (superseded > 0) {
          console.info(`[Operational Maintenance] superseded ${superseded} pending review row(s) for confirmed channels.`);
        }
      });
    }
    await isolate('phase_b_observation_reconciliation', () => dependencies.triggerPhaseBObservationReconciliation());
    // The reconciler defaults its enqueue limit to the configured queue
    // headroom, so this maintenance sweep cannot exceed the producer
    // watermark even when no explicit limit is supplied.
    await isolate('autonomous_orphan_resume', () => dependencies.resumeOrphanedAutonomousPages());
    // The delayed-classification sweep is minute-scale, not tick-scale. Use
    // the scheduler's clock so tests and runtime share one cadence source.
    if (lastClassificationSightingSweepMs === null
      || nowMs - lastClassificationSightingSweepMs >= classificationSightingSweepIntervalMs) {
      // Stamp before running so a failing sweep backs off instead of retrying
      // on every maintenance tick.
      lastClassificationSightingSweepMs = nowMs;
      await isolate('classification_sighting_reconciliation', async () => {
        const result = await dependencies.reconcileStaleClassificationSightings() as
          { reconciled?: number; orphaned?: number } | undefined;
        const reconciled = Number(result?.reconciled || 0);
        const orphaned = Number(result?.orphaned || 0);
        // Throttled ticks return no result at all; only a sweep that changed
        // rows is operator-visible evidence that repair is keeping up.
        if (reconciled || orphaned) {
          console.info(`[Operational Maintenance] classification sightings reconciled=${reconciled} orphaned=${orphaned}.`);
        }
      });
    }
  };

  const run = (): Promise<void> => {
    // A tick that fires while the previous sweep is still running must not
    // start a second copy. Returning the in-flight promise also makes the
    // overlap observable to callers and tests.
    if (inFlight) return inFlight;
    let pending: Promise<void>;
    pending = Promise.resolve()
      .then(execute)
      .finally(() => {
        if (inFlight === pending) {
          inFlight = null;
          runStartedAtMs = null;
          stalled = false;
          disarmWatchdog();
        }
      });
    inFlight = pending;
    runStartedAtMs = now();
    stalled = false;
    armWatchdog();
    return pending;
  };

  const startCommunityWorkTimer = (): void => {
    if (!dependencies.resetStaleCommunityWork && !dependencies.promoteDueCommunityWork) return;
    if (communityWorkTimer !== null) return;
    const gen = ++communityWorkTimerGen;
    const communityTick = async (): Promise<void> => {
      if (gen !== communityWorkTimerGen) return;
      communityWorkTimer = null;
      if (!started) return;
      try {
        await runCommunityWorkMaintenance();
      } catch (error) {
        recordFailure('community_work_maintenance_tick', error);
      }
      if (!started || gen !== communityWorkTimerGen) return;
      communityWorkTimer = setTimer(() => { void communityTick(); }, communityWorkMaintenanceIntervalMs);
    };
    communityWorkTimer = setTimer(() => { void communityTick(); }, communityWorkMaintenanceIntervalMs);
  };

  const start = (): void => {
    if (started) return;
    started = true;
    startCommunityWorkTimer();
    // A sweep may still be in flight from before stop(). Re-arm its watchdog
    // rather than starting a second sweep; the original tick will schedule the
    // next interval once that sweep settles.
    if (inFlight !== null) {
      armWatchdog();
      return;
    }
    const tick = async (): Promise<void> => {
      try {
        await run();
      } catch (error) {
        recordFailure('maintenance_tick', error);
      }
      if (!started) return;
      timer = setTimer(() => { void tick(); }, intervalMs);
    };
    void tick();
  };

  const stop = (): void => {
    started = false;
    communityWorkTimerGen += 1;
    disarmWatchdog();
    if (timer !== null) {
      clearTimer(timer);
      timer = null;
    }
    if (communityWorkTimer !== null) {
      clearTimer(communityWorkTimer);
      communityWorkTimer = null;
    }
  };

  return { run, start, stop, snapshot };
}

/** Delayed reconciliation is minute-scale; avoid a full-scan every 10s tick. */
export function createDefaultDependencies(): OperationalMaintenanceDependencies {
  return {
    recoverStaleChannelLocks: () => recoverStaleChannelLocks(),
    recoverStaleInvestigationSteps: () => recoverStaleInvestigationSteps(),
    reconcileOrphanInvestigations: () => reconcileOrphanInvestigations(),
    reconcileCommunityAcquisitionRecovery: () => reconcileCommunityAcquisitionRecovery(
      getDb,
      getChannelById,
      upsertChannelWithResult,
      20,
      Date.now(),
      (channelId, reactivationReasonCodes, priorRetryReason) => enqueueCommunityAcquisitionRetry(channelId, {
        attemptFree: true,
        code: COMMUNITY_ACQUISITION_CAPACITY_UNAVAILABLE,
        reason: reactivationReasonCodes || 'Recovery-triggered community retry',
        retryAt: undefined,
        // Preserve browser-runtime attribution when reopening a capacity-only
        // terminal retry; the second callback argument is a list of channel
        // reactivation reasons, not the failed job's retry reason.
        retryReason: priorRetryReason === COMMUNITY_RETRY_REASON.BROWSER_RUNTIME_UNAVAILABLE
          ? COMMUNITY_RETRY_REASON.BROWSER_RUNTIME_UNAVAILABLE
          : COMMUNITY_RETRY_REASON.COMMUNITY_REQUIRED_ACQUISITION_FAILURE
      }, 'RECOVERY')
    ),
    reconcileLegacyCommunityRetryOwnership: async () => {
      const legacyCommunityReconciliation = await reconcileLegacyCommunityRetryOwnership(getDb, 250);
      if (legacyCommunityReconciliation.closedNonCommunity > 0 || legacyCommunityReconciliation.activeCommunity > 0) {
        console.info(`[Queue Worker] Restored ${legacyCommunityReconciliation.closedNonCommunity} legacy non-community job(s) to completed history; activeCommunity=${legacyCommunityReconciliation.activeCommunity}.`);
      }
    },
    projectProviderDeferredEnrichment: () => projectProviderDeferredEnrichment(getDb, getChannelById, upsertChannel, 100),
    reconcileOperationalEnrichmentRecovery: () => reconcileOperationalEnrichmentRecovery(
      getDb,
      getChannelById,
      upsertChannel,
      enqueueOperationalEnrichmentRecoveryJob,
      20,
      Date.now()
    ),
    reconcileClassificationResolutionGaps: async () => {
      const result = await reconcileClassificationResolutionGaps({
        dryRun: !classificationResolutionRecoveryApplyEnabled(),
        // Orphan sweep: include legacy rows (pre-cutoff ENRICHMENT_PENDING
        // orphans are exactly the backlog this exists to drain; legacy
        // FAILED rows stay cutoff-protected inside the decision function).
        // Per-sweep batch is clamped to 200 inside the sweep; the durable
        // daily ledger cap bounds total enqueues to 300/day across sweeps.
        includeLegacy: true,
        limit: 200,
      });
      if (result.failures > 0) {
        throw new Error(`Classification resolution sweep had ${result.failures} row failure(s); enqueued=${result.enqueued}, exhaustedReviews=${result.exhaustedReviews}, permanentFailures=${result.permanentFailures}, skipped=${result.skipped}.`);
      }
      return result;
    },
    triggerPhaseBObservationReconciliation: () => triggerPhaseBObservationReconciliation(),
    resumeOrphanedAutonomousPages: () => resumeOrphanedAutonomousPages(),
    reconcileStaleClassificationSightings: () => reconcileStaleClassificationSightings(200),
    resetStaleCommunityWork: async () => resetStaleCommunityWork(await getDb()),
    promoteDueCommunityWork: async () => {
      const skipParkReasons = resolveSkippedCommunityParkReasons({
        localBrowserUnavailable: browserCapabilityIsUnavailable(),
        localChromiumEnabled: localChromiumFallbackEnabled(),
        remoteBrowserEnabled: remoteBrowserTierConfigFromEnv().enabled,
        bloodEnabled: bloodTierConfigFromEnv().enabled,
        bloodCoolingDown: isBloodTierCoolingDown(),
        moliEnabled: moliTierConfigFromEnv().enabled,
        moliCoolingDown: isMoliTierCoolingDown(),
        lightpandaEnabled: lightpandaTierConfigFromEnv().enabled,
        lightpandaCoolingDown: isLightpandaTierCoolingDown(),
      });
      return promoteDueCommunityWork(await getDb(), 200, { skipParkReasons });
    },
    sweepQuerySaturation: async () => {
      const result = await runQuerySaturationSweep({ db: await getDb(), setSetting: setAppSetting });
      if (result.dormant > 0) {
        console.info(`[Operational Maintenance] query saturation evaluated=${result.evaluated} dormant=${result.dormant} active=${result.active} insufficient=${result.insufficient}.`);
      }
      return result;
    },
    reconcileQueryArmOutcomes: () => reconcileQueryArmOutcomes(50),
    supersedeConfirmedReviewDebt: () => supersedeConfirmedReviewDebt(500),
    prunePrefilterAndQwenRetention: async () => {
      const db = await getDb();
      await db.query(`DELETE FROM semantic_prefilter_outcomes WHERE id IN (SELECT id FROM semantic_prefilter_outcomes WHERE created_at < now()-interval '30 days' LIMIT 1000)`);
      await db.query(`DELETE FROM qwen_classification_results WHERE id IN (SELECT id FROM qwen_classification_results WHERE created_at < now()-interval '90 days' LIMIT 1000)`);
      await db.query(`DELETE FROM glm_classification_results WHERE id IN (SELECT id FROM glm_classification_results WHERE created_at < now()-interval '90 days' LIMIT 1000)`);
      // Terminal jobs retention: 30 days, small batched loop. Only
      // COMPLETED/FAILED rows past the horizon are deleted — PENDING
      // (including deferred run_after), PROCESSING (actively claimed), and
      // retryable work can never match: the outer DELETE re-checks status,
      // type, and the terminal clock under row lock, so a row reopened
      // between selection and delete is preserved. Types relied on as
      // recovery markers (ENRICH/PROCESS/POST_APPROVAL/FORCE_REVIEW/
      // CLASSIFY) are excluded entirely. Jobs still referenced by
      // RESTRICT foreign keys or by non-terminal query runs are excluded
      // before LIMIT so one protected row cannot stall the batch;
      // job_attempts cascades from jobs.
      const pruneTypes = ['SEARCH_YOUTUBE','VERIFY_CHANNEL_ADMISSION','RETRY_COMMUNITY_ACQUISITION','QWEN_CLASSIFY_CHANNEL','GLM_CLASSIFY_CHANNEL','TERM_HARVEST','SCORE_CANDIDATES','AI_ADJUDICATE_CANDIDATE','MANUAL_SEARCH_PAGE'];
      for (let batch = 0; batch < 10; batch++) {
        let deleted = 0;
        try {
          const res = await db.query(`
            DELETE FROM jobs j
            WHERE j.id IN (
              SELECT id FROM jobs
              WHERE type = ANY($1::text[])
                AND status IN ('COMPLETED','FAILED')
                AND COALESCE(completed_at, updated_at) < now()-interval '30 days'
                AND closed_at IS NULL
                AND NOT EXISTS (SELECT 1 FROM query_runs q WHERE q.job_id=jobs.id AND q.status IN ('SCHEDULED','RUNNING','RETRYING'))
                AND NOT EXISTS (SELECT 1 FROM investigation_steps s WHERE s.job_id=jobs.id)
                AND NOT EXISTS (SELECT 1 FROM external_provider_runs r WHERE r.job_id=jobs.id)
                AND NOT EXISTS (SELECT 1 FROM acquisition_adapter_runs a WHERE a.job_id=jobs.id)
                AND NOT EXISTS (SELECT 1 FROM discovery_action_execution_links l WHERE l.job_id=jobs.id)
                AND NOT EXISTS (SELECT 1 FROM evidence_acquisition_outcomes o WHERE o.job_id=jobs.id)
                AND NOT EXISTS (SELECT 1 FROM creator_playlist_canary_execution_links l WHERE l.job_id=jobs.id)
                AND NOT EXISTS (SELECT 1 FROM creator_featured_channel_canary_execution_links l WHERE l.job_id=jobs.id)
                AND NOT EXISTS (SELECT 1 FROM terminology_assignments t WHERE t.job_id=jobs.id)
                AND NOT EXISTS (SELECT 1 FROM retry_backlog_triage t WHERE t.job_id=jobs.id)
                AND NOT EXISTS (SELECT 1 FROM decision_events d WHERE d.job_id=jobs.id)
                AND NOT EXISTS (SELECT 1 FROM outcome_events o WHERE o.job_id=jobs.id)
                AND NOT EXISTS (SELECT 1 FROM discovery_nominations n WHERE n.job_id=jobs.id)
                AND NOT EXISTS (SELECT 1 FROM production_classification_diagnostics d WHERE d.job_id=jobs.id)
                AND NOT EXISTS (SELECT 1 FROM frontier_actions f WHERE f.source_job_id=jobs.id)
                AND NOT EXISTS (SELECT 1 FROM frontier_action_attempts f WHERE f.source_job_id=jobs.id)
                AND NOT EXISTS (SELECT 1 FROM research_shadow_write_failures r WHERE r.source_job_id=jobs.id)
                AND NOT EXISTS (SELECT 1 FROM discovery_candidate_staging s WHERE s.resolution_job_id=jobs.id)
              ORDER BY COALESCE(completed_at, updated_at) ASC
              LIMIT 2000)
              AND j.type = ANY($1::text[])
              AND j.status IN ('COMPLETED','FAILED')
              AND COALESCE(j.completed_at, j.updated_at) < now()-interval '30 days'
              AND j.closed_at IS NULL`, [pruneTypes]);
          deleted = res.rowCount || 0;
        } catch (error) {
          // Foreign-key surprises stop this run (known RESTRICT tables are
          // excluded above; a new one needs adding there). Every other
          // error propagates so the scheduler health snapshot sees the
          // retention failure instead of a silent success.
          if ((error as { code?: string })?.code === '23503') {
            console.warn('[Maintenance] terminal jobs prune stopped on an FK reference; stopping this run:', error instanceof Error ? error.message : String(error));
            break;
          }
          throw error;
        }
        if (deleted < 2000) break;
      }
    },
    runQwenProjectorSweep: async () => {
      const result = await runQwenProjectorSweep({ force: true });
      if (result.failed > 0) throw new Error(`Qwen projector sweep had ${result.failed} enqueue failure(s); enqueued=${result.enqueued}, skipped=${result.skipped}.`);
      return result;
    },
  };
}

const operationalMaintenanceScheduler = createOperationalMaintenanceScheduler(createDefaultDependencies());

export function startOperationalMaintenanceScheduler(): void {
  operationalMaintenanceScheduler.start();
}

/** Aggregate health for the queue-status endpoint; contains no job payloads. */
export function getOperationalMaintenanceSchedulerHealth(): OperationalMaintenanceSnapshot {
  return operationalMaintenanceScheduler.snapshot();
}

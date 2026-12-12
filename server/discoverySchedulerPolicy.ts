export interface DiscoveryCapacityInput {
  batchSize: number;
  targetQueueDepth: number;
  currentQueueDepth: number;
  dailyBudget: number;
  allocationPercent: number;
  unitsUsed: number;
  unitsReserved: number;
  minutesSinceUtcMidnight: number;
  unitCost?: number;
}

export interface BoundedBraveCanaryTarget {
  targetProviderKey?: unknown;
  requiredCapability?: unknown;
  allocationType?: unknown;
  maxRuns?: unknown;
  allowShadowProvider?: unknown;
}

export function isBoundedBraveCanaryTarget(target?: BoundedBraveCanaryTarget): boolean {
  return target?.targetProviderKey === 'brave-search'
    && target.requiredCapability === 'SEARCH_BRAVE_DIRECT'
    && target.allocationType === 'FRONTIER_CANARY'
    && Number(target.maxRuns) === 1
    && target.allowShadowProvider === true;
}

export function calculateDiscoveryCapacity(input: DiscoveryCapacityInput, target?: BoundedBraveCanaryTarget): number {
  const batchSize = Math.max(0, Math.floor(input.batchSize));
  // A zero batch (e.g. downstream backpressure) freezes every fresh-run
  // path, including the bounded canary: `batchSize || 1` must not resurrect it.
  if (batchSize === 0) return 0;
  if (isBoundedBraveCanaryTarget(target)) return Math.min(1, batchSize || 1);
  const queueCapacity = Math.max(0, Math.floor(input.targetQueueDepth - input.currentQueueDepth));
  // Workers own the authoritative, race-safe shared-pool reservation directly
  // before provider execution. A second admission gate here used a different
  // durable ledger, so stale query runs could stop production indefinitely.
  return Math.min(batchSize, queueCapacity);
}

/**
 * Adaptive discovery sizing (search-capacity scale-up).
 *
 * The scheduler maintains roughly 30 minutes of queued search work ahead of
 * the workers, scaled from *measured* completions in the last hour, with hard
 * safety bounds so a measurement spike or outage cannot produce unbounded
 * backlog. Downstream backpressure (admission/classification pending counts)
 * freezes fresh scheduling entirely: search depth must never outrun the
 * stages that consume discovered channels.
 */
export const ADAPTIVE_DISCOVERY_LIMITS = {
  /** Hard upper bound on pending+processing SEARCH_YOUTUBE depth. */
  targetQueueDepthMax: 500,
  /** Floor so a cold/restarted system still keeps a useful buffer. */
  targetQueueDepthMin: 60,
  /** Hard upper bound on fresh runs scheduled per cycle. */
  batchSizeMax: 50,
  /**
   * Emergency circuit breaker only: freeze fresh scheduling at/above this
   * admission backlog (~24h of demonstrated drain). Routine operation must
   * stay well below it; continuous discovery is the goal.
   */
  backpressureAdmissionMax: 5_000,
  /** Freeze fresh scheduling at/above this classification backlog (separate knob). */
  backpressureClassificationMax: 1_000,
  /**
   * Freeze fresh scheduling when the 25th-oldest *runnable* admission job
   * (run_after<=now, durable queue clock) exceeds this age. Deferred jobs
   * (future run_after) and lone stuck jobs cannot trip it. This staleness
   * guard is the primary breaker in steady state
   * (at ~200 admissions/hour it trips around ~1,200 pending, well before the
   * 5,000 count): the count limit is the burst backstop for young-job surges.
   * Both are emergency stopgaps, not routine pacing — normal operation
   * should stay far below either.
   */
  backpressureAdmissionAgeMaxMinutes: 360,
} as const;

export interface AdaptiveDiscoverySizingInput {
  /** SEARCH_YOUTUBE jobs completed in the trailing hour (measured throughput). */
  completionsLastHour: number;
  currentQueueDepth: number;
  configuredBatchSize: number;
  admissionPending: number;
  classificationPending: number;
  /** Operator ceiling when discovery_batch_size is explicitly set (default: hard max 50). */
  batchSizeMax?: number;
  /** Batch floor (default: configuredBatchSize). Explicit operator settings lower this to 1 so growth below the ceiling is adaptive. */
  batchSizeFloor?: number;
  /** Configurable backpressure thresholds (defaults: admission 5000, classification 1000, age 360m). */
  admissionMax?: number;
  classificationMax?: number;
  /** Age (minutes) of the 25th-oldest runnable admission job; 0 when fewer than 25 are runnable. */
  admissionOldestAgeMinutes?: number;
  admissionAgeMaxMinutes?: number;
}

export interface AdaptiveDiscoverySizing {
  targetQueueDepth: number;
  /** Continuation-sweep target: unaffected by fresh-run backpressure, so
   * deferred pages keep their recovery headroom while fresh runs freeze. */
  continuationTargetQueueDepth: number;
  batchSize: number;
  backpressured: boolean;
  throughputPerHour: number;
}

function clampInt(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, Math.floor(Number.isFinite(value) ? value : min)));
}

export function resolveAdaptiveDiscoverySizing(input: AdaptiveDiscoverySizingInput): AdaptiveDiscoverySizing {
  const throughputPerHour = Math.max(0, Math.floor(input.completionsLastHour) || 0);
  const currentQueueDepth = Math.max(0, Math.floor(input.currentQueueDepth) || 0);
  const backpressured = input.admissionPending >= (input.admissionMax ?? ADAPTIVE_DISCOVERY_LIMITS.backpressureAdmissionMax)
    || input.classificationPending >= (input.classificationMax ?? ADAPTIVE_DISCOVERY_LIMITS.backpressureClassificationMax)
    || (input.admissionOldestAgeMinutes ?? 0) >= (input.admissionAgeMaxMinutes ?? ADAPTIVE_DISCOVERY_LIMITS.backpressureAdmissionAgeMaxMinutes);
  // ~30 minutes of buffer at measured throughput, within hard bounds.
  const desiredTargetQueueDepth = clampInt(
    Math.round(throughputPerHour * 0.5),
    ADAPTIVE_DISCOVERY_LIMITS.targetQueueDepthMin,
    ADAPTIVE_DISCOVERY_LIMITS.targetQueueDepthMax,
  );
  if (backpressured) {
    return {
      targetQueueDepth: currentQueueDepth,
      continuationTargetQueueDepth: desiredTargetQueueDepth,
      batchSize: 0,
      backpressured: true,
      throughputPerHour,
    };
  }
  const targetQueueDepth = desiredTargetQueueDepth;
  const headroom = Math.max(0, targetQueueDepth - currentQueueDepth);
  const batchSize = clampInt(
    Math.max(input.batchSizeFloor ?? input.configuredBatchSize, headroom),
    1,
    Math.min(ADAPTIVE_DISCOVERY_LIMITS.batchSizeMax, Math.max(1, Math.floor(input.batchSizeMax ?? ADAPTIVE_DISCOVERY_LIMITS.batchSizeMax))),
  );
  return { targetQueueDepth, continuationTargetQueueDepth: targetQueueDepth, batchSize, backpressured: false, throughputPerHour };
}

/**
 * Wake interval: 1 minute while the queue is starved (below half the adaptive
 * target), otherwise the configured interval clamped to [1, 2] minutes.
 * The floor avoids busy-loop overhead and duplicate-cycle pressure; the
 * scheduler lock + run idempotency keys unchanged.
 */
export function resolveAdaptiveIntervalMs(input: {
  queueDepth: number;
  targetQueueDepth: number;
  configuredMinutes: number;
  paused?: boolean;
}): number {
  // While paused there is nothing to accelerate: wake at the configured
  // interval (clamped to the sane [1,60] range) instead of busy-polling.
  if (input.paused) return clampInt(Math.round(input.configuredMinutes) || 5, 1, 60) * 60_000;
  const configuredMs = clampInt(Math.round(input.configuredMinutes) || 2, 1, 2) * 60_000;
  const target = Math.max(1, Math.floor(input.targetQueueDepth) || 60);
  const starved = Math.max(0, Math.floor(input.queueDepth) || 0) * 2 < target;
  return starved ? Math.min(configuredMs, 60_000) : configuredMs;
}

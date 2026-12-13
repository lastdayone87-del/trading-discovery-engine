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
  // A zero batch freezes every fresh-run path, including the bounded
  // canary: `batchSize || 1` must not resurrect it.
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
 * Continuous-discovery invariant: downstream backlog (admission or
 * classification depth/age) never reduces fresh scheduling. Only the
 * search queue's own adaptive target paces fresh runs.
 *
 * Sizing is derived from *capacity*, not from historical completions:
 * completions under a starved supply encode the supply rate itself, so a
 * completions-based target is self-fulfilling and pins growth at its
 * floor. Capacity is `searchWorkers × 3600 / meanAttemptDurationSec`
 * (trailing hour). Target depth keeps a buffer of capacity-hours of
 * queued work ahead of the workers (default 2/3h), with an initial
 * operating floor of 150 — the formula exceeds the floor automatically
 * as measured capacity grows; the floor is never a ceiling.
 *
 * The safety bound is expressed in hours of work, not jobs:
 * `safetyCap = max(500, 2 × capacityPerHour)`. It exists so a producer
 * fault cannot enqueue unbounded stale work, and it scales with
 * capacity instead of becoming an arbitrary fixed ceiling. Batch per
 * cycle fills at most 2/3 of the target depth (continuation pages
 * created by workers also count toward depth), so the initial
 * operating point is target 150 / batch 100 and both grow automatically
 * with measured capacity.
 */
/** Effective SEARCH_YOUTUBE pool size cap mirrored from startWorkerPool
 * (queueManager launches at most 20 search workers regardless of the
 * configured concurrency). Shared here so sizing and pool launching
 * cannot diverge on what "capacity" means. */
export const SEARCH_WORKER_POOL_MAX = 20;

export const ADAPTIVE_DISCOVERY_LIMITS = {
  /** Initial operating floor for target depth; the capacity formula
   * exceeds it automatically as workers/durations allow. */
  targetQueueDepthMin: 150,
  /** Minimum dynamic safety cap (2h of capacity); grows with capacity. */
  targetQueueDepthSafetyMin: 500,
  /** Default buffer, in hours of measured capacity. */
  bufferHours: 2 / 3,
} as const;

export interface AdaptiveDiscoverySizingInput {
  /** SEARCH_YOUTUBE jobs completed in the trailing hour (fallback capacity
   * estimate when duration/worker inputs are unavailable). */
  completionsLastHour: number;
  /** Configured search-worker count (SEARCH_WORKER_CONCURRENCY). */
  workerCount?: number;
  /** Trailing-hour mean SEARCH_YOUTUBE attempt duration, seconds
   * (automated_query source; finished attempts only). */
  avgDurationSec?: number;
  currentQueueDepth: number;
  configuredBatchSize: number;
  /** Buffer of capacity-hours to keep queued (operator-tunable setting;
   * clamped [0.25, 2], default 2/3). */
  bufferHours?: number;
  /** Target-depth floor (operator-tunable setting; default 150). */
  targetDepthFloor?: number;
  /** Operator ceiling when discovery_batch_size is explicitly set. */
  batchSizeMax?: number;
  /** Batch floor (default: configuredBatchSize). Explicit operator settings lower this to 1 so growth below the ceiling is adaptive. */
  batchSizeFloor?: number;
}

export interface AdaptiveDiscoverySizing {
  targetQueueDepth: number;
  /** Continuation-sweep target (same adaptive target; continuations are
   * never frozen by downstream state). */
  continuationTargetQueueDepth: number;
  batchSize: number;
  /** Observed SEARCH completions in the trailing hour. */
  throughputPerHour: number;
  /** Measured capacity estimate (jobs/hour) used for sizing. */
  capacityPerHour: number;
  /** Dynamic safety cap actually applied (>=2h of capacity, min 500). */
  safetyCap: number;
}

function clampInt(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, Math.floor(Number.isFinite(value) ? value : min)));
}

function clampNumber(value: number, min: number, max: number, fallback: number): number {
  return Number.isFinite(value) ? Math.min(max, Math.max(min, value)) : fallback;
}

export function resolveAdaptiveDiscoverySizing(input: AdaptiveDiscoverySizingInput): AdaptiveDiscoverySizing {
  const currentQueueDepth = Math.max(0, Math.floor(input.currentQueueDepth) || 0);
  // Capacity from measured processing duration x configured workers.
  // Implausible durations (<5s mean for a page job that enriches results,
  // or >1h) are treated as unavailable and fall back to completions,
  // which at least bounds the estimate by observed output.
  // Capacity must never credit workers beyond the effective pool limit
  // even if SEARCH_WORKER_CONCURRENCY is set higher.
  const workerCount = clampInt(input.workerCount ?? 0, 0, SEARCH_WORKER_POOL_MAX);
  const avgDurationSec = Number(input.avgDurationSec);
  const durationUsable = Number.isFinite(avgDurationSec) && avgDurationSec >= 5 && avgDurationSec <= 3600;
  const capacityPerHour = workerCount > 0 && durationUsable
    ? Math.floor(workerCount * 3600 / avgDurationSec)
    : Math.max(0, Math.floor(input.completionsLastHour) || 0);
  // Continuous discovery by design: downstream admission/classification
  // backlogs NEVER freeze fresh scheduling. The durable queue absorbs
  // downstream lag safely (atomic claiming, idempotency keys, attempt
  // budgets); the adaptive SEARCH depth target below is the only routine
  // pacing mechanism, sized to search-worker capacity. Genuine
  // infrastructure failures (DB/pool/disk) fail closed through their own
  // paths, not through backlog thresholds.
  //
  // Dynamic safety cap: ~2 hours of queued work at measured capacity,
  // never below 500. Bounds runaway/stale queues (a producer fault must
  // not enqueue unbounded work whose quota reservations and selection
  // evidence decay while it waits) without ever becoming a fixed job
  // ceiling — it grows automatically with capacity.
  const safetyCap = Math.max(
    ADAPTIVE_DISCOVERY_LIMITS.targetQueueDepthSafetyMin,
    Math.round(capacityPerHour * 2),
  );
  const bufferHours = clampNumber(input.bufferHours ?? ADAPTIVE_DISCOVERY_LIMITS.bufferHours, 0.25, 2, ADAPTIVE_DISCOVERY_LIMITS.bufferHours);
  const targetFloor = clampInt(input.targetDepthFloor ?? ADAPTIVE_DISCOVERY_LIMITS.targetQueueDepthMin, 1, 1000);
  const targetQueueDepth = clampInt(
    Math.round(capacityPerHour * bufferHours),
    Math.min(targetFloor, safetyCap),
    safetyCap,
  );
  const headroom = Math.max(0, targetQueueDepth - currentQueueDepth);
  // Per-cycle batch fills at most 2/3 of target depth (leaving room for
  // worker-created continuation pages, which also count toward depth).
  // At the initial floor this is exactly batch 100 (150 x 2/3); it grows
  // automatically as target depth grows with capacity.
  const formulaBatchMax = Math.max(1, Math.round(targetQueueDepth * 2 / 3));
  const batchCap = input.batchSizeMax !== undefined && Number.isFinite(input.batchSizeMax)
    ? Math.max(1, Math.floor(input.batchSizeMax))
    : formulaBatchMax;
  const batchSize = clampInt(
    Math.max(input.batchSizeFloor ?? input.configuredBatchSize, headroom),
    1,
    Math.max(1, Math.min(formulaBatchMax, batchCap)),
  );
  return {
    targetQueueDepth,
    continuationTargetQueueDepth: targetQueueDepth,
    batchSize,
    // Observed completions stay in the throughput field; capacity is a
    // separate estimate. Conflating them overstates actual output in
    // status reporting whenever supply (not capacity) is binding.
    throughputPerHour: Math.max(0, Math.floor(input.completionsLastHour) || 0),
    capacityPerHour,
    safetyCap,
  };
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

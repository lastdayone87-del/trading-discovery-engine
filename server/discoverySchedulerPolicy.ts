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
 * The scheduler maintains roughly 30 minutes of queued search work ahead of
 * the workers, scaled from *measured* completions in the last hour, with hard
 * safety bounds so a measurement spike or outage cannot produce unbounded
 * backlog. Downstream stages drain from the durable queue at their own
 * pace; discovery is paced only by search capacity itself.
 */
export const ADAPTIVE_DISCOVERY_LIMITS = {
  /** Hard upper bound on pending+processing SEARCH_YOUTUBE depth. */
  targetQueueDepthMax: 500,
  /** Floor so a cold/restarted system still keeps a useful buffer. */
  targetQueueDepthMin: 60,
  /** Hard upper bound on fresh runs scheduled per cycle. */
  batchSizeMax: 50,
} as const;

export interface AdaptiveDiscoverySizingInput {
  /** SEARCH_YOUTUBE jobs completed in the trailing hour (measured throughput). */
  completionsLastHour: number;
  currentQueueDepth: number;
  configuredBatchSize: number;
  /** Operator ceiling when discovery_batch_size is explicitly set (default: hard max 50). */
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
  throughputPerHour: number;
}

function clampInt(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, Math.floor(Number.isFinite(value) ? value : min)));
}

export function resolveAdaptiveDiscoverySizing(input: AdaptiveDiscoverySizingInput): AdaptiveDiscoverySizing {
  const throughputPerHour = Math.max(0, Math.floor(input.completionsLastHour) || 0);
  const currentQueueDepth = Math.max(0, Math.floor(input.currentQueueDepth) || 0);
  // Continuous discovery by design: downstream admission/classification
  // backlogs NEVER freeze fresh scheduling. The durable queue absorbs
  // downstream lag safely (atomic claiming, idempotency keys, attempt
  // budgets); the adaptive SEARCH depth target below is the only routine
  // pacing mechanism, sized to search-worker capacity. Genuine
  // infrastructure failures (DB/pool/disk) fail closed through their own
  // paths, not through backlog thresholds.
  const targetQueueDepth = clampInt(
    Math.round(throughputPerHour * 0.5),
    ADAPTIVE_DISCOVERY_LIMITS.targetQueueDepthMin,
    ADAPTIVE_DISCOVERY_LIMITS.targetQueueDepthMax,
  );
  const headroom = Math.max(0, targetQueueDepth - currentQueueDepth);
  const batchSize = clampInt(
    Math.max(input.batchSizeFloor ?? input.configuredBatchSize, headroom),
    1,
    Math.min(ADAPTIVE_DISCOVERY_LIMITS.batchSizeMax, Math.max(1, Math.floor(input.batchSizeMax ?? ADAPTIVE_DISCOVERY_LIMITS.batchSizeMax))),
  );
  return { targetQueueDepth, continuationTargetQueueDepth: targetQueueDepth, batchSize, throughputPerHour };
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

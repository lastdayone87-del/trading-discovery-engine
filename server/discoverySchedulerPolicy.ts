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
  /** Freeze fresh scheduling at/above this admission backlog. */
  backpressureAdmissionMax: 2_000,
  /** Freeze fresh scheduling at/above this classification backlog. */
  backpressureClassificationMax: 1_000,
} as const;

export interface AdaptiveDiscoverySizingInput {
  /** SEARCH_YOUTUBE jobs completed in the trailing hour (measured throughput). */
  completionsLastHour: number;
  currentQueueDepth: number;
  configuredBatchSize: number;
  admissionPending: number;
  classificationPending: number;
}

export interface AdaptiveDiscoverySizing {
  targetQueueDepth: number;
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
  const backpressured = input.admissionPending >= ADAPTIVE_DISCOVERY_LIMITS.backpressureAdmissionMax
    || input.classificationPending >= ADAPTIVE_DISCOVERY_LIMITS.backpressureClassificationMax;
  if (backpressured) {
    return { targetQueueDepth: currentQueueDepth, batchSize: 0, backpressured: true, throughputPerHour };
  }
  // ~30 minutes of buffer at measured throughput, within hard bounds.
  const targetQueueDepth = clampInt(
    Math.round(throughputPerHour * 0.5),
    ADAPTIVE_DISCOVERY_LIMITS.targetQueueDepthMin,
    ADAPTIVE_DISCOVERY_LIMITS.targetQueueDepthMax,
  );
  const headroom = Math.max(0, targetQueueDepth - currentQueueDepth);
  const batchSize = clampInt(
    Math.max(input.configuredBatchSize, headroom),
    1,
    ADAPTIVE_DISCOVERY_LIMITS.batchSizeMax,
  );
  return { targetQueueDepth, batchSize, backpressured: false, throughputPerHour };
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
}): number {
  const configuredMs = clampInt(Math.round(input.configuredMinutes) || 2, 1, 2) * 60_000;
  const target = Math.max(1, Math.floor(input.targetQueueDepth) || 60);
  const starved = Math.max(0, Math.floor(input.queueDepth) || 0) < Math.floor(target / 2);
  return starved ? Math.min(configuredMs, 60_000) : configuredMs;
}

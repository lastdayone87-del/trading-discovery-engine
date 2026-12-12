import test from 'node:test';
import assert from 'node:assert/strict';
import { calculateDiscoveryCapacity, isBoundedBraveCanaryTarget } from './discoverySchedulerPolicy';

test('caps scheduling by batch and queue capacity', () => {
  assert.equal(calculateDiscoveryCapacity({
    batchSize: 5, targetQueueDepth: 15, currentQueueDepth: 12,
    dailyBudget: 9000, allocationPercent: 70, unitsUsed: 0,
    unitsReserved: 0, minutesSinceUtcMidnight: 0
  }), 3);
});

test('does not let stale quota ledgers stop queue replenishment', () => {
  assert.equal(calculateDiscoveryCapacity({
    batchSize: 5, targetQueueDepth: 15, currentQueueDepth: 0,
    dailyBudget: 9000, allocationPercent: 70, unitsUsed: 6000,
    unitsReserved: 300, minutesSinceUtcMidnight: 1439
  }), 5);
});

test('never overfills the configured queue target', () => {
  assert.equal(calculateDiscoveryCapacity({
    batchSize: 5, targetQueueDepth: 15, currentQueueDepth: 15,
    dailyBudget: 9000, allocationPercent: 70, unitsUsed: 0,
    unitsReserved: 0, minutesSinceUtcMidnight: 720
  }), 0);
});

test('exact one-run Brave Frontier canary admits one run despite a full YouTube queue', () => {
  const fullQueue = {
    batchSize: 5, targetQueueDepth: 15, currentQueueDepth: 15,
    dailyBudget: 9000, allocationPercent: 70, unitsUsed: 0,
    unitsReserved: 0, minutesSinceUtcMidnight: 720
  };
  const target = {
    targetProviderKey: 'brave-search', requiredCapability: 'SEARCH_BRAVE_DIRECT',
    allocationType: 'FRONTIER_CANARY', maxRuns: 1, allowShadowProvider: true
  };
  assert.equal(isBoundedBraveCanaryTarget(target), true);
  assert.equal(calculateDiscoveryCapacity(fullQueue, target), 1);
});

test('every near-miss remains queue-capped and cannot use the Brave exception', () => {
  const fullQueue = {
    batchSize: 5, targetQueueDepth: 15, currentQueueDepth: 15,
    dailyBudget: 9000, allocationPercent: 70, unitsUsed: 0,
    unitsReserved: 0, minutesSinceUtcMidnight: 720
  };
  const base = {
    targetProviderKey: 'brave-search', requiredCapability: 'SEARCH_BRAVE_DIRECT',
    allocationType: 'FRONTIER_CANARY', maxRuns: 1, allowShadowProvider: true
  };
  for (const nearMiss of [
    {...base, targetProviderKey: 'youtube'},
    {...base, requiredCapability: 'SEARCH_YOUTUBE'},
    {...base, allocationType: 'LEGACY'},
    {...base, maxRuns: 2},
    {...base, allowShadowProvider: false},
    {...base, allocationType: undefined}
  ]) {
    assert.equal(isBoundedBraveCanaryTarget(nearMiss), false);
    assert.equal(calculateDiscoveryCapacity(fullQueue, nearMiss), 0);
  }
});

test('adaptive sizing scales target depth with measured throughput within hard bounds', async () => {
  const { resolveAdaptiveDiscoverySizing } = await import('./discoverySchedulerPolicy');
  // Cold system: floor applies.
  assert.deepEqual(
    resolveAdaptiveDiscoverySizing({ completionsLastHour: 0, currentQueueDepth: 0, configuredBatchSize: 5, admissionPending: 0, classificationPending: 0 }),
    { targetQueueDepth: 60, continuationTargetQueueDepth: 60, batchSize: 50, backpressured: false, throughputPerHour: 0 },
  );
  // ~400 completions/hour => ~200 target (30 min buffer), batch capped at 50.
  const mid = resolveAdaptiveDiscoverySizing({ completionsLastHour: 400, currentQueueDepth: 10, configuredBatchSize: 5, admissionPending: 0, classificationPending: 0 });
  assert.equal(mid.targetQueueDepth, 200);
  assert.equal(mid.batchSize, 50);
  // Very high throughput: hard cap 500 holds.
  const hot = resolveAdaptiveDiscoverySizing({ completionsLastHour: 100_000, currentQueueDepth: 0, configuredBatchSize: 5, admissionPending: 0, classificationPending: 0 });
  assert.equal(hot.targetQueueDepth, 500);
  assert.equal(hot.batchSize, 50);
  // Queue already above target: batch falls back to configured floor logic via headroom 0 -> max(configured,0) clamped.
  const full = resolveAdaptiveDiscoverySizing({ completionsLastHour: 400, currentQueueDepth: 250, configuredBatchSize: 5, admissionPending: 0, classificationPending: 0 });
  assert.equal(full.batchSize, 5);
});

test('adaptive sizing backpressures on downstream admission/classification backlog', async () => {
  const { resolveAdaptiveDiscoverySizing } = await import('./discoverySchedulerPolicy');
  const byAdmission = resolveAdaptiveDiscoverySizing({ completionsLastHour: 400, currentQueueDepth: 42, configuredBatchSize: 5, admissionPending: 5_000, classificationPending: 0 });
  assert.equal(byAdmission.backpressured, true);
  assert.equal(byAdmission.batchSize, 0);
  assert.equal(byAdmission.targetQueueDepth, 42);
  // Continuations keep recovery headroom under backpressure.
  assert.equal(byAdmission.continuationTargetQueueDepth, 200);
  const byClassification = resolveAdaptiveDiscoverySizing({ completionsLastHour: 400, currentQueueDepth: 7, configuredBatchSize: 5, admissionPending: 0, classificationPending: 1_000 });
  assert.equal(byClassification.backpressured, true);
  assert.equal(byClassification.batchSize, 0);
});

test('adaptive interval is 1 minute when starved and clamped to [1,2] minutes otherwise', async () => {
  const { resolveAdaptiveIntervalMs } = await import('./discoverySchedulerPolicy');
  assert.equal(resolveAdaptiveIntervalMs({ queueDepth: 0, targetQueueDepth: 200, configuredMinutes: 5 }), 60_000);
  assert.equal(resolveAdaptiveIntervalMs({ queueDepth: 150, targetQueueDepth: 200, configuredMinutes: 5 }), 120_000);
  assert.equal(resolveAdaptiveIntervalMs({ queueDepth: 150, targetQueueDepth: 200, configuredMinutes: 1 }), 60_000);
  assert.equal(resolveAdaptiveIntervalMs({ queueDepth: 150, targetQueueDepth: 200, configuredMinutes: 45 }), 120_000);
});

test('zero batch freezes even the bounded brave canary path', async () => {
  const { calculateDiscoveryCapacity } = await import('./discoverySchedulerPolicy');
  assert.equal(calculateDiscoveryCapacity({
    batchSize: 0, targetQueueDepth: 100, currentQueueDepth: 0,
    dailyBudget: 9000, allocationPercent: 70, unitsUsed: 0,
    unitsReserved: 0, minutesSinceUtcMidnight: 0,
  }, { targetProviderKey: 'brave-search', requiredCapability: 'SEARCH_BRAVE_DIRECT', allocationType: 'FRONTIER_CANARY', maxRuns: 1, allowShadowProvider: true }), 0);
});

test('adaptive interval does not accelerate while paused', async () => {
  const { resolveAdaptiveIntervalMs } = await import('./discoverySchedulerPolicy');
  assert.equal(resolveAdaptiveIntervalMs({ queueDepth: 0, targetQueueDepth: 200, configuredMinutes: 5, paused: true }), 300_000);
  assert.equal(resolveAdaptiveIntervalMs({ queueDepth: 0, targetQueueDepth: 200, configuredMinutes: 45, paused: true }), 2_700_000);
});

test('explicit operator batch cap bounds adaptive growth', async () => {
  const { resolveAdaptiveDiscoverySizing } = await import('./discoverySchedulerPolicy');
  const capped = resolveAdaptiveDiscoverySizing({ completionsLastHour: 400, currentQueueDepth: 0, configuredBatchSize: 5, admissionPending: 0, classificationPending: 0, batchSizeMax: 5 });
  assert.equal(capped.batchSize, 5);
  const uncapped = resolveAdaptiveDiscoverySizing({ completionsLastHour: 400, currentQueueDepth: 0, configuredBatchSize: 5, admissionPending: 0, classificationPending: 0 });
  assert.equal(uncapped.batchSize, 50);
});

test('adaptive interval treats exactly-below-half depth as starved (odd targets)', async () => {
  const { resolveAdaptiveIntervalMs } = await import('./discoverySchedulerPolicy');
  // target 61: depth 30 is below half (30.5) => starved => 1 minute.
  assert.equal(resolveAdaptiveIntervalMs({ queueDepth: 30, targetQueueDepth: 61, configuredMinutes: 2 }), 60_000);
  assert.equal(resolveAdaptiveIntervalMs({ queueDepth: 31, targetQueueDepth: 61, configuredMinutes: 2 }), 120_000);
});

test('backpressure defaults: admission 5000 is an emergency breaker, age guard trips at 6h', async () => {
  const { resolveAdaptiveDiscoverySizing, ADAPTIVE_DISCOVERY_LIMITS } = await import('./discoverySchedulerPolicy');
  assert.equal(ADAPTIVE_DISCOVERY_LIMITS.backpressureAdmissionMax, 5000);
  assert.equal(ADAPTIVE_DISCOVERY_LIMITS.backpressureAdmissionAgeMaxMinutes, 360);
  // 2,000 pending (the old routine threshold) no longer freezes fresh runs.
  const routine = resolveAdaptiveDiscoverySizing({ completionsLastHour: 400, currentQueueDepth: 10, configuredBatchSize: 5, admissionPending: 2_000, classificationPending: 0, admissionOldestAgeMinutes: 30 });
  assert.equal(routine.backpressured, false);
  // Age guard trips even at low counts.
  const aged = resolveAdaptiveDiscoverySizing({ completionsLastHour: 400, currentQueueDepth: 10, configuredBatchSize: 5, admissionPending: 50, classificationPending: 0, admissionOldestAgeMinutes: 360 });
  assert.equal(aged.backpressured, true);
  assert.equal(aged.batchSize, 0);
  // Custom thresholds override defaults.
  const custom = resolveAdaptiveDiscoverySizing({ completionsLastHour: 400, currentQueueDepth: 10, configuredBatchSize: 5, admissionPending: 900, classificationPending: 0, admissionMax: 800 });
  assert.equal(custom.backpressured, true);
});

test('explicit batch setting acts as ceiling with adaptive growth below it', async () => {
  const { resolveAdaptiveDiscoverySizing } = await import('./discoverySchedulerPolicy');
  // Explicit cap 5 + floor 1: small headroom schedules only the headroom.
  const small = resolveAdaptiveDiscoverySizing({ completionsLastHour: 120, currentQueueDepth: 57, configuredBatchSize: 5, admissionPending: 0, classificationPending: 0, batchSizeMax: 5, batchSizeFloor: 1 });
  assert.equal(small.batchSize, 3);
  // Large headroom grows to the explicit ceiling, never above.
  const grown = resolveAdaptiveDiscoverySizing({ completionsLastHour: 400, currentQueueDepth: 0, configuredBatchSize: 5, admissionPending: 0, classificationPending: 0, batchSizeMax: 5, batchSizeFloor: 1 });
  assert.equal(grown.batchSize, 5);
});

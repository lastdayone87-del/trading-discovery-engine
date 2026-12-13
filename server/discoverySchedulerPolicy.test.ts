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

test('adaptive sizing derives target from measured worker capacity, with 150/100 initial operating point', async () => {
  const { resolveAdaptiveDiscoverySizing } = await import('./discoverySchedulerPolicy');
  // Cold system (no completions, no duration): initial operating floor applies.
  assert.deepEqual(
    resolveAdaptiveDiscoverySizing({ completionsLastHour: 0, currentQueueDepth: 0, configuredBatchSize: 5 }),
    { targetQueueDepth: 150, continuationTargetQueueDepth: 150, batchSize: 100, throughputPerHour: 0, capacityPerHour: 0, safetyCap: 500 },
  );
  // 4 workers x 64s mean attempt duration => 225/h capacity => 150 target (2/3h buffer), batch 100.
  const measured = resolveAdaptiveDiscoverySizing({ completionsLastHour: 90, workerCount: 4, avgDurationSec: 64, currentQueueDepth: 0, configuredBatchSize: 5 });
  assert.equal(measured.capacityPerHour, 225);
  assert.equal(measured.throughputPerHour, 90);
  assert.equal(measured.targetQueueDepth, 150);
  assert.equal(measured.batchSize, 100);
  assert.equal(measured.safetyCap, 500);
  // Faster measured durations scale target and batch automatically beyond the initial point.
  const faster = resolveAdaptiveDiscoverySizing({ completionsLastHour: 90, workerCount: 4, avgDurationSec: 42, currentQueueDepth: 0, configuredBatchSize: 5 });
  assert.equal(faster.capacityPerHour, 342);
  assert.equal(faster.targetQueueDepth, 228);
  assert.equal(faster.batchSize, 152);
  // More workers scale capacity (and the dynamic safety cap) proportionally.
  const eightWorkers = resolveAdaptiveDiscoverySizing({ completionsLastHour: 90, workerCount: 8, avgDurationSec: 64, currentQueueDepth: 0, configuredBatchSize: 5 });
  assert.equal(eightWorkers.capacityPerHour, 450);
  assert.equal(eightWorkers.targetQueueDepth, 300);
  assert.equal(eightWorkers.safetyCap, 900);
  // No fixed 500 ceiling: extreme capacity scales target and safety cap with it.
  const hot = resolveAdaptiveDiscoverySizing({ completionsLastHour: 100_000, currentQueueDepth: 0, configuredBatchSize: 5 });
  assert.equal(hot.safetyCap, 200_000);
  assert.equal(hot.targetQueueDepth, 66_667);
  // Queue already above target: batch falls back to configured floor; capacity gate yields 0 downstream.
  const full = resolveAdaptiveDiscoverySizing({ completionsLastHour: 400, currentQueueDepth: 300, configuredBatchSize: 5 });
  assert.equal(full.targetQueueDepth, 267);
  assert.equal(full.batchSize, 5);
});

test('worker count is clamped to the effective search pool limit of 20', async () => {
  const { resolveAdaptiveDiscoverySizing } = await import('./discoverySchedulerPolicy');
  const clamped = resolveAdaptiveDiscoverySizing({ completionsLastHour: 90, workerCount: 64, avgDurationSec: 64, currentQueueDepth: 0, configuredBatchSize: 5 });
  assert.equal(clamped.capacityPerHour, 1125);
  assert.equal(clamped.targetQueueDepth, 750);
  assert.equal(clamped.safetyCap, 2250);
});

test('implausible durations fall back to completions-based capacity', async () => {
  const { resolveAdaptiveDiscoverySizing } = await import('./discoverySchedulerPolicy');
  const tinyDuration = resolveAdaptiveDiscoverySizing({ completionsLastHour: 400, workerCount: 4, avgDurationSec: 1, currentQueueDepth: 0, configuredBatchSize: 5 });
  assert.equal(tinyDuration.capacityPerHour, 400);
  const noWorkers = resolveAdaptiveDiscoverySizing({ completionsLastHour: 400, workerCount: 0, avgDurationSec: 64, currentQueueDepth: 0, configuredBatchSize: 5 });
  assert.equal(noWorkers.capacityPerHour, 400);
  const unavailableDuration = resolveAdaptiveDiscoverySizing({ completionsLastHour: 400, workerCount: 4, avgDurationSec: undefined, currentQueueDepth: 0, configuredBatchSize: 5 });
  assert.equal(unavailableDuration.capacityPerHour, 400);
});

test('downstream backlog never freezes fresh discovery (continuous by design)', async () => {
  const { resolveAdaptiveDiscoverySizing } = await import('./discoverySchedulerPolicy');
  // Downstream backlog is not an input to sizing at all: capacity-derived
  // pacing schedules regardless; the durable queue absorbs downstream lag.
  const busy = resolveAdaptiveDiscoverySizing({ completionsLastHour: 400, currentQueueDepth: 10, configuredBatchSize: 5 });
  assert.equal(busy.batchSize, 178);
  assert.equal(busy.targetQueueDepth, 267);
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
  const capped = resolveAdaptiveDiscoverySizing({ completionsLastHour: 400, currentQueueDepth: 0, configuredBatchSize: 5, batchSizeMax: 5 });
  assert.equal(capped.batchSize, 5);
  const uncapped = resolveAdaptiveDiscoverySizing({ completionsLastHour: 400, currentQueueDepth: 0, configuredBatchSize: 5});
  assert.equal(uncapped.batchSize, 178);
});

test('adaptive interval treats exactly-below-half depth as starved (odd targets)', async () => {
  const { resolveAdaptiveIntervalMs } = await import('./discoverySchedulerPolicy');
  // target 61: depth 30 is below half (30.5) => starved => 1 minute.
  assert.equal(resolveAdaptiveIntervalMs({ queueDepth: 30, targetQueueDepth: 61, configuredMinutes: 2 }), 60_000);
  assert.equal(resolveAdaptiveIntervalMs({ queueDepth: 31, targetQueueDepth: 61, configuredMinutes: 2 }), 120_000);
});

test('explicit batch setting acts as ceiling with adaptive growth below it', async () => {
  const { resolveAdaptiveDiscoverySizing } = await import('./discoverySchedulerPolicy');
  // Explicit cap 5 + floor 1: small headroom schedules only the headroom.
  const small = resolveAdaptiveDiscoverySizing({ completionsLastHour: 120, currentQueueDepth: 147, configuredBatchSize: 5, batchSizeMax: 5, batchSizeFloor: 1 });
  assert.equal(small.batchSize, 3);
  // Large headroom grows to the explicit ceiling, never above.
  const grown = resolveAdaptiveDiscoverySizing({ completionsLastHour: 400, currentQueueDepth: 0, configuredBatchSize: 5, batchSizeMax: 5, batchSizeFloor: 1 });
  assert.equal(grown.batchSize, 5);
});

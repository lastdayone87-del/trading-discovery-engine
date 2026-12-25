import assert from 'node:assert/strict';
import test from 'node:test';
import {
  YouTubeRequestScheduler,
  isYouTubeSchedulerPerKeyEnabled,
  type YouTubeSchedulerDispatchOptions,
} from './youtubeRequestScheduler';
import { currentOfficialYouTubeQuotaOrigin, runWithOfficialYouTubeQuotaOrigin } from './officialYouTubeQuotaFence';

function poolDispatch(keys: () => string[], cursor: { idx: number }): YouTubeSchedulerDispatchOptions {
  return {
    claimKey: (isKeyAvailable) => {
      const pool = keys();
      if (!pool.length) return { kind: 'none' };
      for (let offset = 0; offset < pool.length; offset += 1) {
        const index = (cursor.idx + offset) % pool.length;
        const candidate = pool[index];
        if (isKeyAvailable(candidate)) {
          cursor.idx = (index + 1) % pool.length;
          return { kind: 'claimed', key: candidate };
        }
      }
      return { kind: 'busy', retryAfterMs: 50 };
    },
  };
}

test('isYouTubeSchedulerPerKeyEnabled defaults on and respects YOUTUBE_SCHEDULER_SERIAL_MODE rollback switch', () => {
  assert.equal(isYouTubeSchedulerPerKeyEnabled({}), true);
  assert.equal(isYouTubeSchedulerPerKeyEnabled({ YOUTUBE_SCHEDULER_SERIAL_MODE: 'false' }), true);
  assert.equal(isYouTubeSchedulerPerKeyEnabled({ YOUTUBE_SCHEDULER_SERIAL_MODE: '0' }), true);
  assert.equal(isYouTubeSchedulerPerKeyEnabled({ YOUTUBE_SCHEDULER_SERIAL_MODE: 'true' }), false);
  assert.equal(isYouTubeSchedulerPerKeyEnabled({ YOUTUBE_SCHEDULER_SERIAL_MODE: 'TRUE' }), false);
});

test('dispatches concurrent requests across distinct independent keys without global blocking or arbitrary cap', async () => {
  const pool = Array.from({ length: 35 }, (_, i) => `proj-key-${i}`);
  const cursor = { idx: 0 };
  const scheduler = new YouTubeRequestScheduler({
    minIntervalMs: 250,
    initialRateLimitBackoffMs: 1_000,
    maxRateLimitBackoffMs: 10_000,
    perKeyConcurrency: true,
  });
  let maxConcurrent = 0;
  let current = 0;
  const usedKeys = new Set<string>();
  const resolvers: Array<() => void> = [];

  const tasks = pool.map(() =>
    scheduler.run(
      async (claimedKey) => {
        assert.ok(claimedKey, 'expected claimed key');
        assert.equal(usedKeys.has(claimedKey), false, `key ${claimedKey} must never run twice concurrently`);
        usedKeys.add(claimedKey);
        current += 1;
        maxConcurrent = Math.max(maxConcurrent, current);
        await new Promise<void>(resolve => resolvers.push(resolve));
        current -= 1;
        usedKeys.delete(claimedKey);
        return claimedKey;
      },
      undefined,
      'enrichment',
      poolDispatch(() => pool, cursor),
    ),
  );

  // All 35 independent keys must be in-flight simultaneously (no hardcoded 27 ceiling).
  assert.equal(scheduler.getInFlightCount(), 35);
  assert.equal(maxConcurrent, 35);
  while (resolvers.length) resolvers.shift()!();
  const results = await Promise.all(tasks);
  assert.equal(new Set(results).size, 35);
  assert.equal(scheduler.getInFlightCount(), 0);
});

test('enforces inFlightPerKey = 1 when more requests arrive than available keys', async () => {
  const pool = ['key-a', 'key-b'];
  const cursor = { idx: 0 };
  const scheduler = new YouTubeRequestScheduler({
    minIntervalMs: 0,
    initialRateLimitBackoffMs: 1_000,
    maxRateLimitBackoffMs: 10_000,
    perKeyConcurrency: true,
  });
  const activePerKey = new Map<string, number>();
  let maxPerKey = 0;
  const seenKeys: string[] = [];

  const tasks = Array.from({ length: 6 }, () =>
    scheduler.run(
      async (claimedKey) => {
        assert.ok(claimedKey);
        seenKeys.push(claimedKey);
        const count = (activePerKey.get(claimedKey) ?? 0) + 1;
        activePerKey.set(claimedKey, count);
        maxPerKey = Math.max(maxPerKey, count);
        await new Promise(resolve => setTimeout(resolve, 15));
        activePerKey.set(claimedKey, (activePerKey.get(claimedKey) ?? 1) - 1);
      },
      undefined,
      'enrichment',
      poolDispatch(() => pool, cursor),
    ),
  );

  assert.equal(scheduler.getInFlightCount(), 2);
  await Promise.all(tasks);
  assert.equal(maxPerKey, 1, 'never run two simultaneous requests on the same key');
  assert.equal(seenKeys.length, 6);
  assert.equal(scheduler.getInFlightCount(), 0);
});

test('enforces per-key minIntervalMs pacing independently per key', async () => {
  let now = 0;
  const starts: Array<{ key: string; at: number }> = [];
  const scheduler = new YouTubeRequestScheduler({
    minIntervalMs: 250,
    initialRateLimitBackoffMs: 1_000,
    maxRateLimitBackoffMs: 10_000,
    perKeyConcurrency: true,
    now: () => now,
    sleep: async (ms) => { now += ms; },
  });

  const singleKeyDispatch = (key: string): YouTubeSchedulerDispatchOptions => ({
    claimKey: (isKeyAvailable, nowMs) => {
      if (isKeyAvailable(key)) return { kind: 'claimed', key };
      return { kind: 'busy', retryAfterMs: Math.max(1, scheduler.getKeyNextAllowedAt(key) - nowMs) };
    },
  });

  const a1 = scheduler.run(async (k) => { starts.push({ key: k!, at: now }); }, undefined, 'enrichment', singleKeyDispatch('key-a'));
  const b1 = scheduler.run(async (k) => { starts.push({ key: k!, at: now }); }, undefined, 'enrichment', singleKeyDispatch('key-b'));
  await Promise.all([a1, b1]);
  assert.deepEqual(starts, [
    { key: 'key-a', at: 0 },
    { key: 'key-b', at: 0 },
  ], 'distinct keys start immediately at t=0 without waiting on each other');

  const a2 = scheduler.run(async (k) => { starts.push({ key: k!, at: now }); }, undefined, 'enrichment', singleKeyDispatch('key-a'));
  await a2;
  assert.deepEqual(starts[2], { key: 'key-a', at: 250 }, 'same key respects per-key minIntervalMs');
});

test('raw 429 provider failover releases failed key immediately and retries on another eligible key', async () => {
  const pool = ['key-1', 'key-2'];
  const failed = new Set<string>();
  const scheduler = new YouTubeRequestScheduler({
    minIntervalMs: 0,
    initialRateLimitBackoffMs: 1_000,
    maxRateLimitBackoffMs: 10_000,
    maxRuntimeRateLimitRetries: 3,
    perKeyConcurrency: true,
  });
  const attempts: string[] = [];

  const result = await scheduler.run(
    async (claimedKey) => {
      attempts.push(claimedKey!);
      if (claimedKey === 'key-1') {
        failed.add('key-1');
        throw Object.assign(new Error('YouTube HTTP 429 rateLimitExceeded'), {
          status: 429,
          providerReasons: ['rateLimitExceeded'],
          quotaExceeded: false,
        });
      }
      return `ok:${claimedKey}`;
    },
    undefined,
    'enrichment',
    {
      claimKey: (isKeyAvailable) => {
        const next = pool.find(k => !failed.has(k) && isKeyAvailable(k));
        return next ? { kind: 'claimed', key: next } : { kind: 'none' };
      },
    },
  );

  assert.equal(result, 'ok:key-2');
  assert.deepEqual(attempts, ['key-1', 'key-2']);
  assert.equal(scheduler.getInFlightCount(), 0);
});

test('corroborated shared cooling pause delays retry and blocks sibling dispatches until expiry', async () => {
  let now = 0;
  const events: string[] = [];
  const scheduler = new YouTubeRequestScheduler({
    minIntervalMs: 0,
    initialRateLimitBackoffMs: 1_000,
    maxRateLimitBackoffMs: 5_000,
    perKeyConcurrency: true,
    now: () => now,
    sleep: async (ms) => { now += ms; },
  });
  let firstAttempt = true;
  const p1 = scheduler.run(
    async (k) => {
      events.push(`p1:${k}@${now}`);
      if (firstAttempt) {
        firstAttempt = false;
        throw Object.assign(new Error('Every configured YouTube provider is cooling down'), {
          code: 'YOUTUBE_PROVIDERS_COOLING_DOWN',
          retryable: true,
          retryAfterMs: 500,
        });
      }
      return 'done1';
    },
    undefined,
    'enrichment',
    { claimKey: (ok) => ok('k1') ? { kind: 'claimed', key: 'k1' } : { kind: 'busy', retryAfterMs: 50 } },
  );
  await p1;
  assert.equal(events[0], 'p1:k1@0');
  assert.equal(events[1], 'p1:k1@500');
  assert.equal(scheduler.getInFlightCount(), 0);
});

test('preserves enqueue-time quotaOrigin across concurrent per-key dispatches', async () => {
  const pool = ['kp-1', 'kp-2'];
  const cursor = { idx: 0 };
  const scheduler = new YouTubeRequestScheduler({
    minIntervalMs: 0,
    initialRateLimitBackoffMs: 500,
    maxRateLimitBackoffMs: 2_000,
    perKeyConcurrency: true,
  });
  const seen: string[] = [];
  const [r1, r2] = await Promise.all([
    runWithOfficialYouTubeQuotaOrigin('PROBE', 'probe-test', () =>
      scheduler.run(async (k) => {
        const origin = currentOfficialYouTubeQuotaOrigin();
        seen.push(`${k}:${origin}`);
        return origin;
      }, undefined, 'enrichment', poolDispatch(() => pool, cursor))),
    runWithOfficialYouTubeQuotaOrigin('NORMAL', 'normal-test', () =>
      scheduler.run(async (k) => {
        const origin = currentOfficialYouTubeQuotaOrigin();
        seen.push(`${k}:${origin}`);
        return origin;
      }, undefined, 'enrichment', poolDispatch(() => pool, cursor))),
  ]);
  assert.equal(r1, 'PROBE');
  assert.equal(r2, 'NORMAL');
  assert.deepEqual(seen, ['kp-1:PROBE', 'kp-2:NORMAL']);
});

test('serial rollback mode enforces concurrency = 1 even across distinct keys', async () => {
  let now = 0;
  const starts: number[] = [];
  const pool = ['s1', 's2', 's3'];
  const cursor = { idx: 0 };
  const scheduler = new YouTubeRequestScheduler({
    minIntervalMs: 100,
    initialRateLimitBackoffMs: 500,
    maxRateLimitBackoffMs: 2_000,
    perKeyConcurrency: false,
    now: () => now,
    sleep: async ms => { now += ms; },
  });
  await Promise.all(
    pool.map(() =>
      scheduler.run(
        async () => { starts.push(now); },
        undefined,
        'enrichment',
        poolDispatch(() => pool, cursor),
      ),
    ),
  );
  assert.deepEqual(starts, [0, 100, 200]);
});

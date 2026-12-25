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
  let releaseSleep!: () => void;
  const sleepGate = new Promise<void>(resolve => { releaseSleep = resolve; });
  const scheduler = new YouTubeRequestScheduler({
    minIntervalMs: 0,
    initialRateLimitBackoffMs: 1_000,
    maxRateLimitBackoffMs: 5_000,
    perKeyConcurrency: true,
    now: () => now,
    sleep: async (ms) => {
      const target = now + ms;
      if (ms === 500) {
        await sleepGate;
      }
      now = Math.max(now, target);
    },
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
  // Queue a sibling on a distinct key while runtimeCoolingUntilMs is active.
  await Promise.resolve();
  const p2 = scheduler.run(
    async (k) => {
      events.push(`p2:${k}@${now}`);
      return 'done2';
    },
    undefined,
    'enrichment',
    { claimKey: (ok) => ok('k2') ? { kind: 'claimed', key: 'k2' } : { kind: 'busy', retryAfterMs: 50 } },
  );
  assert.deepEqual(events, ['p1:k1@0'], 'sibling must not dispatch while shared cooling pause is active');
  releaseSleep();
  await Promise.all([p1, p2]);
  assert.ok(events.includes('p1:k1@500'), `expected p1 retry at 500, got ${JSON.stringify(events)}`);
  assert.ok(events.includes('p2:k2@500'), `expected sibling dispatch at 500, got ${JSON.stringify(events)}`);
  assert.equal(scheduler.getInFlightCount(), 0);
});

test('saturated pool with allKeysBusy short-circuits dispatch scan without quadratic claimKey calls', async () => {
  const pool = ['sat-1', 'sat-2'];
  const cursor = { idx: 0 };
  let claimCalls = 0;
  const scheduler = new YouTubeRequestScheduler({
    minIntervalMs: 0,
    initialRateLimitBackoffMs: 1_000,
    maxRateLimitBackoffMs: 5_000,
    perKeyConcurrency: true,
  });
  const resolvers: Array<() => void> = [];
  const tasks = Array.from({ length: 200 }, () =>
    scheduler.run(
      async (k) => {
        await new Promise<void>(resolve => resolvers.push(resolve));
        return k;
      },
      undefined,
      'enrichment',
      {
        claimKey: (isKeyAvailable) => {
          claimCalls += 1;
          for (let offset = 0; offset < pool.length; offset += 1) {
            const index = (cursor.idx + offset) % pool.length;
            const candidate = pool[index];
            if (isKeyAvailable(candidate)) {
              cursor.idx = (index + 1) % pool.length;
              return { kind: 'claimed', key: candidate };
            }
          }
          return { kind: 'busy', retryAfterMs: 50, allKeysBusy: true };
        },
      },
    ),
  );
  // 2 initial claims + 198 saturated enqueues * 1 probe each = 200 (linear, never O(N^2)).
  assert.equal(claimCalls, 200, 'each saturated enqueue must short-circuit after the first allKeysBusy claim');
  assert.equal(scheduler.getInFlightCount(), 2);
  while (resolvers.length) {
    resolvers.shift()!();
    if (!resolvers.length) await Promise.resolve();
  }
  // Drain remaining tasks cleanly.
  const drain = setInterval(() => {
    while (resolvers.length) resolvers.shift()!();
  }, 1);
  try {
    await Promise.all(tasks);
  } finally {
    clearInterval(drain);
  }
  assert.equal(scheduler.getInFlightCount(), 0);
});

test('all-cooling pool absorbs short cooldown once and fails fast on long cooldown without unclaimed dispatches', async () => {
  let now = 0;
  let calls = 0;
  let isCooling = true;
  const scheduler = new YouTubeRequestScheduler({
    minIntervalMs: 0,
    initialRateLimitBackoffMs: 1_000,
    maxRateLimitBackoffMs: 5_000,
    perKeyConcurrency: true,
    now: () => now,
    sleep: async (ms) => {
      now += ms;
      if (now >= 400) isCooling = false;
    },
  });
  const shortRes = await Promise.all([
    scheduler.run(async (k) => { calls += 1; return `ok:${k}@${now}`; }, undefined, 'enrichment', {
      claimKey: (ok) => isCooling
        ? { kind: 'cooling', retryAfterMs: 400 }
        : (ok('c1') ? { kind: 'claimed', key: 'c1' } : { kind: 'busy', retryAfterMs: 25 }),
    }),
    scheduler.run(async (k) => { calls += 1; return `ok:${k}@${now}`; }, undefined, 'enrichment', {
      claimKey: (ok) => isCooling
        ? { kind: 'cooling', retryAfterMs: 400 }
        : (ok('c2') ? { kind: 'claimed', key: 'c2' } : { kind: 'busy', retryAfterMs: 25 }),
    }),
  ]);
  assert.equal(calls, 2, 'must not launch unclaimed failing calls during short cooling');
  assert.deepEqual(shortRes, ['ok:c1@400', 'ok:c2@400']);

  let longCalls = 0;
  const longError = Object.assign(new Error('All providers cooling long'), { code: 'YOUTUBE_PROVIDERS_COOLING_DOWN' });
  await assert.rejects(
    scheduler.run(async () => { longCalls += 1; return 'nope'; }, undefined, 'enrichment', {
      claimKey: () => ({ kind: 'cooling', retryAfterMs: 30_000, makeError: () => longError }),
    }),
    longError,
  );
  assert.equal(longCalls, 0, 'long cooling must reject immediately without invoking call');
});

test('scheduleWake reschedules shorter delays instead of dropping them', async () => {
  let now = 0;
  const sleeps: number[] = [];
  const scheduler = new YouTubeRequestScheduler({
    minIntervalMs: 0,
    initialRateLimitBackoffMs: 1_000,
    maxRateLimitBackoffMs: 5_000,
    perKeyConcurrency: true,
    now: () => now,
    sleep: async (ms) => {
      sleeps.push(ms);
      // Do not resolve the 5000ms timer before the 50ms timer is queued.
      if (ms >= 5000) await new Promise<void>(() => undefined);
      now += ms;
    },
  });
  let fastReady = false;
  const slow = scheduler.run(async () => 'slow', undefined, 'enrichment', {
    claimKey: () => ({ kind: 'busy', retryAfterMs: 5000 }),
  });
  assert.deepEqual(sleeps, [5000]);
  const fast = scheduler.run(async (k) => `fast:${k}@${now}`, undefined, 'enrichment', {
    claimKey: () => {
      if (fastReady) return { kind: 'claimed', key: 'fk' };
      fastReady = true;
      return { kind: 'busy', retryAfterMs: 50 };
    },
  });
  const res = await fast;
  assert.equal(res, 'fast:fk@50');
  assert.deepEqual(sleeps.slice(0, 2), [5000, 50], 'shorter 50ms wake must supersede pending 5000ms wake');
  void slow;
});

test('default-key busy path uses minIntervalMs instead of collapsing negative remainingMs to 1ms', () => {
  let now = 1_000;
  const sleeps: number[] = [];
  const scheduler = new YouTubeRequestScheduler({
    minIntervalMs: 250,
    initialRateLimitBackoffMs: 1_000,
    maxRateLimitBackoffMs: 5_000,
    perKeyConcurrency: true,
    now: () => now,
    sleep: async (ms) => {
      sleeps.push(ms);
      await new Promise<void>(() => undefined);
    },
  });
  let releaseFirst!: () => void;
  void scheduler.run(() => new Promise<void>(resolve => { releaseFirst = resolve; }));
  // Advance clock well past nextAllowedAt (1250ms) while default key is still in flight.
  now = 5_000;
  void scheduler.run(async () => undefined);
  assert.deepEqual(sleeps, [250], 'negative nextAllowedAt - now must fall back to minIntervalMs, not 1ms');
  releaseFirst();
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

test('re-entrant scheduler.run() inside a dispatched callback is preserved and dispatched', async () => {
  const pool = ['re-1', 're-2'];
  const cursor = { idx: 0 };
  const scheduler = new YouTubeRequestScheduler({
    minIntervalMs: 0,
    initialRateLimitBackoffMs: 500,
    maxRateLimitBackoffMs: 2_000,
    perKeyConcurrency: true,
  });
  let nestedPromise: Promise<string> | undefined;
  const outer = await scheduler.run(
    async (k) => {
      if (!nestedPromise) {
        nestedPromise = scheduler.run(
          async (nk) => `nested:${nk}`,
          undefined,
          'enrichment',
          poolDispatch(() => pool, cursor),
        );
      }
      return `outer:${k}`;
    },
    undefined,
    'enrichment',
    poolDispatch(() => pool, cursor),
  );
  assert.ok(nestedPromise, 'expected nested call to be enqueued synchronously');
  const nested = await nestedPromise!;
  assert.equal(outer, 'outer:re-1');
  assert.equal(nested, 'nested:re-2');
  assert.equal(scheduler.getInFlightCount(), 0);
});

test('throwing claimKey rejects only that request and never strands queued siblings', async () => {
  const scheduler = new YouTubeRequestScheduler({
    minIntervalMs: 0,
    initialRateLimitBackoffMs: 500,
    maxRateLimitBackoffMs: 2_000,
    perKeyConcurrency: true,
  });
  const boom = new Error('claim exploded');
  const failing = scheduler.run(async () => 'never', undefined, 'manual', {
    claimKey: () => { throw boom; },
  });
  const healthy = scheduler.run(async (k) => `ok:${k}`, undefined, 'enrichment', {
    claimKey: (ok) => ok('h1') ? { kind: 'claimed', key: 'h1' } : { kind: 'busy', retryAfterMs: 50 },
  });
  await assert.rejects(failing, boom);
  assert.equal(await healthy, 'ok:h1');
  assert.equal(scheduler.getInFlightCount(), 0);
});

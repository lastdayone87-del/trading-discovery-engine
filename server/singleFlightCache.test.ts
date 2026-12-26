import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createSingleFlightCache,
  diagnosticsCacheDisabled,
  runReadOnlyQueryWithTimeout,
  runWithConcurrencyLimit,
} from './singleFlightCache';

test('singleFlightCache returns cached value within TTL and refreshes after expiry', async () => {
  let currentMs = 1_000;
  let calls = 0;
  const cache = createSingleFlightCache<{ n: number }>({
    ttlMs: 30_000,
    now: () => currentMs,
    env: () => ({}),
  });

  const first = await cache.getOrLoad('k', async () => ({ n: ++calls }));
  assert.deepEqual(first, { n: 1 });
  currentMs += 15_000;
  const second = await cache.getOrLoad('k', async () => ({ n: ++calls }));
  assert.deepEqual(second, { n: 1 });
  assert.equal(calls, 1);

  currentMs += 15_001;
  const third = await cache.getOrLoad('k', async () => ({ n: ++calls }));
  assert.deepEqual(third, { n: 2 });
  assert.equal(calls, 2);
});

test('singleFlightCache coalesces concurrent in-flight calls for the same key', async () => {
  let calls = 0;
  let release!: (v: { n: number }) => void;
  const cache = createSingleFlightCache<{ n: number }>({
    ttlMs: 30_000,
    env: () => ({}),
  });

  const p1 = cache.getOrLoad('shared', () => {
    calls++;
    return new Promise((resolve) => { release = resolve; });
  });
  const p2 = cache.getOrLoad('shared', async () => {
    calls++;
    return { n: 999 };
  });
  assert.equal(calls, 1);
  release({ n: 42 });
  const [r1, r2] = await Promise.all([p1, p2]);
  assert.deepEqual(r1, { n: 42 });
  assert.deepEqual(r2, { n: 42 });
  assert.equal(calls, 1);
});

test('singleFlightCache returns stale entry on refresh timeout/error and does not poison cache', async () => {
  let currentMs = 1_000;
  const cache = createSingleFlightCache<{ ok: boolean; v: number }>({
    ttlMs: 30_000,
    failureBackoffMs: 0,
    now: () => currentMs,
    env: () => ({}),
  });

  const seeded = await cache.getOrLoad('k', async () => ({ ok: true, v: 7 }));
  assert.deepEqual(seeded, { ok: true, v: 7 });

  currentMs += 31_000;
  const stale = await cache.getOrLoad('k', async () => {
    throw new Error('canceling statement due to statement timeout');
  });
  assert.equal(stale.ok, true);
  assert.equal(stale.v, 7);
  assert.equal((stale as any).stale, true);
  assert.match((stale as any).staleReason, /statement timeout/);
  assert.equal((stale as any).staleSince, new Date(1_000).toISOString());

  // Error must not have overwritten the cached entry.
  const recovered = await cache.getOrLoad('k', async () => ({ ok: true, v: 8 }));
  assert.deepEqual(recovered, { ok: true, v: 8 });
  assert.equal((recovered as any).stale, undefined);
});

test('singleFlightCache applies 30s default failure backoff, preserves staleSince, recovers, and respects reset/bypass', async () => {
  let currentMs = 1_000;
  let calls = 0;
  let disabled = false;
  const cache = createSingleFlightCache<{ ok: boolean; v: number }>({
    ttlMs: 30_000,
    now: () => currentMs,
    env: () => ({ DIAGNOSTICS_CACHE_DISABLED: disabled ? 'true' : 'false' }),
  });

  const seeded = await cache.getOrLoad('k', async () => ({ ok: true, v: ++calls }));
  assert.deepEqual(seeded, { ok: true, v: 1 });

  currentMs += 31_000;
  const firstStale = await cache.getOrLoad('k', async () => {
    calls++;
    throw new Error('statement timeout');
  });
  assert.equal(calls, 2);
  assert.equal((firstStale as any).stale, true);
  assert.equal((firstStale as any).staleSince, new Date(1_000).toISOString());

  // Within 30s backoff window (e.g., 15s poll): loader must NOT be called again and staleSince stays unchanged.
  currentMs += 15_000;
  const backoffStale = await cache.getOrLoad('k', async () => {
    calls++;
    return { ok: true, v: 999 };
  });
  assert.equal(calls, 2, 'loader must not execute during 30s failure backoff');
  assert.equal(backoffStale.v, 1);
  assert.equal((backoffStale as any).stale, true);
  assert.equal((backoffStale as any).staleSince, new Date(1_000).toISOString());
  assert.match((backoffStale as any).staleReason, /statement timeout/);

  // DIAGNOSTICS_CACHE_DISABLED=true must bypass failure backoff immediately.
  disabled = true;
  const bypassed = await cache.getOrLoad('k', async () => ({ ok: true, v: ++calls }));
  assert.equal(calls, 3);
  assert.equal(bypassed.v, 3);
  disabled = false;

  // Still backed off until 30s elapse, then recovers cleanly.
  currentMs += 15_000;
  const recovered = await cache.getOrLoad('k', async () => ({ ok: true, v: ++calls }));
  assert.equal(calls, 4);
  assert.equal(recovered.v, 4);
  assert.equal((recovered as any).stale, undefined);

  // reset() clears failure backoff immediately.
  currentMs += 31_000;
  await cache.getOrLoad('k', async () => { calls++; throw new Error('db blip'); });
  assert.equal(calls, 5);
  cache.reset();
  const afterReset = await cache.getOrLoad('k', async () => ({ ok: true, v: ++calls }));
  assert.equal(calls, 6);
  assert.equal(afterReset.v, 6);

  // Backward wall-clock jump must not extend failure backoff indefinitely.
  currentMs += 45_000;
  await cache.getOrLoad('k', async () => { calls++; throw new Error('clock test'); });
  assert.equal(calls, 7);
  currentMs -= 10_000;
  const afterClockJump = await cache.getOrLoad('k', async () => ({ ok: true, v: ++calls }));
  assert.equal(calls, 8);
  assert.equal(afterClockJump.v, 8);
});

test('singleFlightCache rethrows when no cached value exists and does not cache the failure', async () => {
  const cache = createSingleFlightCache<{ v: number }>({
    ttlMs: 30_000,
    env: () => ({}),
  });

  await assert.rejects(() => cache.getOrLoad('cold', async () => {
    throw new Error('db down');
  }), /db down/);

  const after = await cache.getOrLoad('cold', async () => ({ v: 1 }));
  assert.deepEqual(after, { v: 1 });
});

test('DIAGNOSTICS_CACHE_DISABLED=true bypasses reads, writes, and coalescing', async () => {
  let calls = 0;
  let disabled = true;
  let releaseFirst!: (v: { v: number }) => void;
  let releaseSecond!: (v: { v: number }) => void;
  const cache = createSingleFlightCache<{ v: number }>({
    ttlMs: 60_000,
    env: () => ({ DIAGNOSTICS_CACHE_DISABLED: disabled ? 'true' : 'false' }),
  });

  assert.equal(diagnosticsCacheDisabled({ DIAGNOSTICS_CACHE_DISABLED: 'true' } as NodeJS.ProcessEnv), true);
  assert.equal(diagnosticsCacheDisabled({ DIAGNOSTICS_CACHE_DISABLED: 'TRUE' } as NodeJS.ProcessEnv), true);
  assert.equal(diagnosticsCacheDisabled({ DIAGNOSTICS_CACHE_DISABLED: 'false' } as NodeJS.ProcessEnv), false);

  const p1 = cache.getOrLoad('k', () => {
    calls++;
    return new Promise((resolve) => { releaseFirst = resolve; });
  });
  const p2 = cache.getOrLoad('k', () => {
    calls++;
    return new Promise((resolve) => { releaseSecond = resolve; });
  });
  assert.equal(calls, 2, 'both concurrent calls must start independently when cache is disabled');
  releaseFirst({ v: 1 });
  releaseSecond({ v: 2 });
  const [a, b] = await Promise.all([p1, p2]);
  assert.deepEqual(a, { v: 1 });
  assert.deepEqual(b, { v: 2 });

  // Re-enable caching and verify neither disabled load was persisted.
  disabled = false;
  const afterEnable = await cache.getOrLoad('k', async () => ({ v: ++calls }));
  assert.deepEqual(afterEnable, { v: 3 });
  assert.equal(calls, 3);
});

test('reset() invalidates in-flight loads so stale completions cannot repopulate cache or clear newer flights', async () => {
  let releaseOld!: (v: { v: string }) => void;
  let releaseNew!: (v: { v: string }) => void;
  const cache = createSingleFlightCache<{ v: string }>({
    ttlMs: 60_000,
    env: () => ({}),
  });

  const oldPromise = cache.getOrLoad('k', () => new Promise((resolve) => { releaseOld = resolve; }));
  cache.reset();
  const newPromise = cache.getOrLoad('k', () => new Promise((resolve) => { releaseNew = resolve; }));

  releaseOld({ v: 'stale' });
  assert.deepEqual(await oldPromise, { v: 'stale' });

  // Newer in-flight call must still be coalesced (old finally must not have deleted it).
  let extraCalled = false;
  const coalesced = cache.getOrLoad('k', async () => {
    extraCalled = true;
    return { v: 'extra' };
  });
  releaseNew({ v: 'fresh' });
  assert.deepEqual(await newPromise, { v: 'fresh' });
  assert.deepEqual(await coalesced, { v: 'fresh' });
  assert.equal(extraCalled, false);

  const cached = await cache.getOrLoad('k', async () => ({ v: 'unexpected' }));
  assert.deepEqual(cached, { v: 'fresh' });
});

test('runWithConcurrencyLimit caps active workers while preserving result order', async () => {
  let active = 0;
  let maxActive = 0;
  const delays = [40, 10, 30, 5, 25, 15, 20];
  const results = await runWithConcurrencyLimit(
    delays.map((ms, idx) => async () => {
      active++;
      maxActive = Math.max(maxActive, active);
      await new Promise((r) => setTimeout(r, ms));
      active--;
      return idx;
    }),
    3,
  );
  assert.ok(maxActive <= 3, `expected maxActive <= 3, got ${maxActive}`);
  assert.deepEqual(results, [0, 1, 2, 3, 4, 5, 6]);
});

test('runWithConcurrencyLimit stops scheduling after rejection and drains running tasks before throwing', async () => {
  let task2Drained = false;
  let task3Started = false;
  await assert.rejects(() => runWithConcurrencyLimit([
    async () => {
      await new Promise((r) => setTimeout(r, 10));
      throw new Error('boom');
    },
    async () => {
      await new Promise((r) => setTimeout(r, 40));
      task2Drained = true;
      return 'ok';
    },
    async () => {
      task3Started = true;
      return 'should-not-run';
    },
  ], 2), /boom/);
  assert.equal(task2Drained, true, 'running sibling task must finish before rejection propagates');
  assert.equal(task3Started, false, 'queued task must not start after first failure');
});

test('runReadOnlyQueryWithTimeout wraps pool clients in BEGIN READ ONLY + SET LOCAL statement_timeout', async () => {
  const seen: string[] = [];
  let released = false;
  const db = {
    query: async () => ({ rows: [] }),
    connect: async () => ({
      query: async (sql: string) => {
        seen.push(sql);
        return { rows: [{ ok: 1 }], rowCount: 1 };
      },
      release: () => { released = true; },
    }),
  };

  const res = await runReadOnlyQueryWithTimeout(db, 'SELECT 1', undefined, 5_000);
  assert.deepEqual(res.rows, [{ ok: 1 }]);
  assert.equal(seen[0], 'BEGIN READ ONLY');
  const timeoutMatch = seen[1]?.match(/^SET LOCAL statement_timeout = '(\d+)ms'$/);
  assert.ok(timeoutMatch, `expected SET LOCAL statement_timeout in ms, got: ${seen[1]}`);
  const timeoutMs = Number(timeoutMatch[1]);
  assert.ok(timeoutMs >= 4_000 && timeoutMs <= 5_000, `expected statement_timeout near 5000ms, got ${timeoutMs}ms`);
  assert.equal(seen[2], 'SELECT 1');
  assert.equal(seen[3], 'COMMIT');
  assert.equal(released, true);
});

test('runReadOnlyQueryWithTimeout bounds db.connect() acquisition and releases late clients', async () => {
  let lateReleased = false;
  let resolveConnect!: (client: any) => void;
  const db = {
    query: async () => ({ rows: [] }),
    connect: () => new Promise<any>((resolve) => { resolveConnect = resolve; }),
  };

  const keepAlive = setTimeout(() => undefined, 250);
  try {
    await assert.rejects(
      () => runReadOnlyQueryWithTimeout(db, 'SELECT 1', undefined, 100),
      /connection acquisition timed out after 100ms/,
    );
    resolveConnect({
      query: async () => ({ rows: [] }),
      release: () => { lateReleased = true; },
    });
    await new Promise((r) => setImmediate(r));
    assert.equal(lateReleased, true, 'client arriving after timeout must be released immediately');
  } finally {
    clearTimeout(keepAlive);
  }
});

test('runReadOnlyQueryWithTimeout never dispatches subsequent SQL once deadline expires', async () => {
  const seen: string[] = [];
  let releaseErr: unknown = undefined;
  const db = {
    query: async () => ({ rows: [] }),
    connect: async () => ({
      query: async (sql: string) => {
        seen.push(sql);
        if (sql === 'BEGIN READ ONLY') {
          await new Promise((r) => setTimeout(r, 140));
        }
        return { rows: [], rowCount: 0 };
      },
      release: (err?: boolean | Error) => { releaseErr = err; },
    }),
  };

  const keepAlive = setTimeout(() => undefined, 250);
  try {
    await assert.rejects(
      () => runReadOnlyQueryWithTimeout(db, 'SELECT 1', undefined, 100),
      /exceeded deadline of 100ms/,
    );
    assert.deepEqual(seen, ['BEGIN READ ONLY'], 'must not issue SET LOCAL, query, COMMIT, or ROLLBACK after deadline expires');
    assert.equal(releaseErr, true, 'timed-out client must be discarded with release(true)');
  } finally {
    clearTimeout(keepAlive);
  }
});

test('runReadOnlyQueryWithTimeout skips SET LOCAL when BEGIN finishes right after deadline without rejecting race first', async () => {
  const seen: string[] = [];
  let releaseErr: unknown = undefined;
  const origNow = Date.now;
  let tick = 1000;
  Date.now = () => tick;
  const db = {
    query: async () => ({ rows: [] }),
    connect: async () => ({
      query: async (sql: string) => {
        seen.push(sql);
        if (sql === 'BEGIN READ ONLY') {
          tick += 150;
        }
        return { rows: [], rowCount: 0 };
      },
      release: (err?: boolean | Error) => { releaseErr = err; },
    }),
  };

  try {
    await assert.rejects(
      () => runReadOnlyQueryWithTimeout(db, 'SELECT 1', undefined, 100),
      /statement_timeout setup exceeded deadline of 100ms/,
    );
    assert.deepEqual(seen, ['BEGIN READ ONLY'], 'lazy thunk must block SET LOCAL when remaining budget <= 0');
    assert.equal(releaseErr, true, 'expired-deadline client must be discarded');
  } finally {
    Date.now = origNow;
  }
});

test('normalizeProviderMetricsHours truncates fractional inputs and bounds providerMetricsCache keys to 1..720 integers', async () => {
  const { normalizeProviderMetricsHours, getProviderOperationalMetrics } = await import('./dbCore');
  assert.equal(normalizeProviderMetricsHours(24.0001), 24);
  assert.equal(normalizeProviderMetricsHours(24.9999), 24);
  assert.equal(normalizeProviderMetricsHours(24), 24);
  assert.equal(normalizeProviderMetricsHours(1.9), 1);
  assert.equal(normalizeProviderMetricsHours(0.9), 1);
  assert.equal(normalizeProviderMetricsHours(-5.5), 1);
  assert.equal(normalizeProviderMetricsHours(720.99), 720);
  assert.equal(normalizeProviderMetricsHours(10000.5), 720);
  assert.equal(normalizeProviderMetricsHours(Number.NaN), 24);
  assert.equal(normalizeProviderMetricsHours(Number.POSITIVE_INFINITY), 24);
  const distinctKeys = new Set<string>();
  for (let i = 0; i < 200; i++) {
    distinctKeys.add(`hours:${normalizeProviderMetricsHours(24 + i * 0.0049)}`);
  }
  assert.equal(distinctKeys.size, 1, 'fractional values within the same integer hour must collapse to one cache key');
  const fnStr = getProviderOperationalMetrics.toString();
  assert.ok(fnStr.includes('normalizeProviderMetricsHours(hours)'), 'getProviderOperationalMetrics must normalize hours before building cache key');
  assert.ok(fnStr.includes('hours:${bounded}'), 'cache key must use normalized bounded integer');
});

test('mergeQueueLatencyRows preserves ENRICH_CHANNEL details and index-only depths for other types', async () => {
  const { mergeQueueLatencyRows, PROVIDER_METRICS_QUEUE_DEPTHS_SQL, PROVIDER_METRICS_ENRICH_LATENCY_SQL } = await import('./dbCore');
  assert.match(PROVIDER_METRICS_QUEUE_DEPTHS_SQL, /SELECT type,COUNT\(\*\)::int depth FROM jobs WHERE status='PENDING' GROUP BY type ORDER BY type/);
  assert.match(PROVIDER_METRICS_ENRICH_LATENCY_SQL, /AND type='ENRICH_CHANNEL'/);
  const enrichDetail = {
    type: 'ENRICH_CHANNEL',
    depth: 26,
    runnable_depth: 10,
    deferred_depth: 16,
    next_run_at: '2026-12-26T11:00:00.000Z',
    average_age_ms: 120_000,
    oldest_age_ms: 900_000,
    age_over_1h: 0,
    age_over_24h: 0,
  };
  const merged = mergeQueueLatencyRows(
    [
      { type: 'VERIFY_CHANNEL_ADMISSION', depth: 18_051 },
      { type: 'ENRICH_CHANNEL', depth: 26 },
      { type: 'CLASSIFY_DISCOVERED_CHANNEL', depth: 2_649 },
    ],
    [enrichDetail],
  );
  assert.deepEqual(merged.map((row) => row.type), [
    'CLASSIFY_DISCOVERED_CHANNEL',
    'ENRICH_CHANNEL',
    'VERIFY_CHANNEL_ADMISSION',
  ]);
  assert.deepEqual(merged[1], enrichDetail);
  assert.deepEqual(merged[0], { type: 'CLASSIFY_DISCOVERED_CHANNEL', depth: 2_649, average_age_ms: null, oldest_age_ms: null });
  assert.deepEqual(merged[2], { type: 'VERIFY_CHANNEL_ADMISSION', depth: 18_051, average_age_ms: null, oldest_age_ms: null });
});



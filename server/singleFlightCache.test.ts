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
  const cache = createSingleFlightCache<{ v: number }>({
    ttlMs: 60_000,
    env: () => ({ DIAGNOSTICS_CACHE_DISABLED: 'true' }),
  });

  assert.equal(diagnosticsCacheDisabled({ DIAGNOSTICS_CACHE_DISABLED: 'true' } as NodeJS.ProcessEnv), true);
  assert.equal(diagnosticsCacheDisabled({ DIAGNOSTICS_CACHE_DISABLED: 'TRUE' } as NodeJS.ProcessEnv), true);
  assert.equal(diagnosticsCacheDisabled({ DIAGNOSTICS_CACHE_DISABLED: 'false' } as NodeJS.ProcessEnv), false);

  const a = await cache.getOrLoad('k', async () => ({ v: ++calls }));
  const b = await cache.getOrLoad('k', async () => ({ v: ++calls }));
  assert.deepEqual(a, { v: 1 });
  assert.deepEqual(b, { v: 2 });
  assert.equal(calls, 2);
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
  assert.deepEqual(seen, [
    'BEGIN READ ONLY',
    "SET LOCAL statement_timeout = '5000ms'",
    'SELECT 1',
    'COMMIT',
  ]);
  assert.equal(released, true);
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  resolveLaneProviderKey,
  innertubeGuardrailTripped,
  innertubeQueryFallbackRequired,
  parseInnertubeShare,
  stableRotationHash,
} from './innertubeLaneRouting';

const base = {
  innertubeShare: 0.6,
  rotationKey: 'scheduled:42:Germany',
  guardrailTripped: false,
  queryFallbackRequired: false,
};

test('lane routing: DATE ordering and windowed searches stay official', () => {
  assert.deepEqual(
    resolveLaneProviderKey({ ...base, ordering: 'DATE' }),
    { providerKey: 'youtube-search', reason: 'DATE_OR_WINDOW_OFFICIAL' },
  );
  assert.equal(
    resolveLaneProviderKey({ ...base, ordering: 'RELEVANCE', hasSearchWindow: true }).reason,
    'DATE_OR_WINDOW_OFFICIAL',
  );
});

test('lane routing: quota-free-required stays InnerTube even when guardrail trips or ordering is DATE', () => {
  const decision = resolveLaneProviderKey({ ...base, quotaFreeRequired: true, guardrailTripped: true, queryFallbackRequired: true });
  assert.equal(decision.providerKey, 'youtube-innertube');
  assert.equal(decision.reason, 'QUOTA_FREE_REQUIRED');
  assert.equal(
    resolveLaneProviderKey({ ...base, quotaFreeRequired: true, ordering: 'DATE' }).providerKey,
    'youtube-innertube',
    'quota-free candidates are pinned RELEVANCE downstream; resolver precedence matches',
  );
  // Case-insensitive DATE: use a key that lands INSIDE the InnerTube bucket
  // at this share, so only the ordering guard can explain the official pick.
  const insideBucketKey = Array.from({ length: 1000 }, (_, i) => `scheduled:${i}:Canada`)
    .find(k => stableRotationHash(k) % 1000 < 600)!;
  const lowerDate = resolveLaneProviderKey({ ...base, ordering: 'date', rotationKey: insideBucketKey });
  assert.equal(lowerDate.providerKey, 'youtube-search', 'ordering comparison is case-insensitive');
  assert.equal(lowerDate.reason, 'DATE_OR_WINDOW_OFFICIAL');
});

test('lane routing: guardrail and per-query fallback force official for RELEVANCE', () => {
  assert.deepEqual(
    resolveLaneProviderKey({ ...base, ordering: 'RELEVANCE', guardrailTripped: true }),
    { providerKey: 'youtube-search', reason: 'GUARDRAIL_OFFICIAL' },
  );
  assert.deepEqual(
    resolveLaneProviderKey({ ...base, ordering: 'RELEVANCE', queryFallbackRequired: true }),
    { providerKey: 'youtube-search', reason: 'QUERY_FALLBACK_OFFICIAL' },
  );
  assert.deepEqual(
    resolveLaneProviderKey({ ...base, ordering: 'RELEVANCE', hasSearchWindow: true }),
    { providerKey: 'youtube-search', reason: 'DATE_OR_WINDOW_OFFICIAL' },
  );
});

test('lane routing: share bucketing is deterministic and hits the configured share', () => {
  const keys = Array.from({ length: 1000 }, (_, i) => `scheduled:${i}:Canada`);
  for (const share of [0, 0.6, 0.85, 1]) {
    const hits = keys.filter(k => resolveLaneProviderKey({ ...base, ordering: 'RELEVANCE', innertubeShare: share, rotationKey: k }).providerKey === 'youtube-innertube').length;
    assert.ok(Math.abs(hits / keys.length - share) < 0.06, `share ${share} measured ${hits / keys.length}`);
  }
  // Sticky per query: same key always lands in the same bucket.
  assert.equal(stableRotationHash('scheduled:42:Germany'), stableRotationHash('scheduled:42:Germany'));
  // Pin the exact bucket value: any hash/bucketing change reshuffles lanes
  // and must be a deliberate, visible decision.
  assert.equal(stableRotationHash('scheduled:42:Germany'), 1051221627);
  // Monotone boundary: a key routed to InnerTube at a lower share stays
  // routed to InnerTube at every higher share (stage ramps only add keys).
  const sampleKeys = Array.from({ length: 200 }, (_, i) => `scheduled:${i}:Canada`);
  for (const key of sampleKeys) {
    const at60 = resolveLaneProviderKey({ ...base, ordering: 'RELEVANCE', innertubeShare: 0.6, rotationKey: key }).providerKey;
    const at85 = resolveLaneProviderKey({ ...base, ordering: 'RELEVANCE', innertubeShare: 0.85, rotationKey: key }).providerKey;
    if (at60 === 'youtube-innertube') {
      assert.equal(at85, 'youtube-innertube', `key ${key} must stay InnerTube at the intermediate 0.85 step`);
    }
    if (at85 === 'youtube-innertube') {
      assert.equal(resolveLaneProviderKey({ ...base, ordering: 'RELEVANCE', innertubeShare: 0.95, rotationKey: key }).providerKey, 'youtube-innertube', `key ${key} must stay InnerTube at 0.95`);
    }
  }
  assert.equal(
    resolveLaneProviderKey({ ...base, ordering: 'RELEVANCE' }).providerKey,
    resolveLaneProviderKey({ ...base, ordering: 'RELEVANCE' }).providerKey,
  );
});

test('guardrail: trips only above ceiling with minimum sample', () => {
  assert.equal(innertubeGuardrailTripped({ totalCalls: 19, failureCalls: 19 }), false, 'below min sample never trips');
  assert.equal(innertubeGuardrailTripped({ totalCalls: 20, failureCalls: 2 }), false, 'at ceiling (10%) does not exceed');
  assert.equal(innertubeGuardrailTripped({ totalCalls: 20, failureCalls: 3 }), true, 'above ceiling trips');
  assert.equal(innertubeGuardrailTripped({ totalCalls: 100, failureCalls: 50 }), true);
});

test('per-query fallback: two consecutive provider failures strike; genuine empties do not', () => {
  const failed = { status: 'FAILED', providerRequestsSucceeded: 0, providerRequestsFailed: 2 };
  const allTransient = { status: 'COMPLETED', providerRequestsSucceeded: 0, providerRequestsFailed: 3 };
  const rlOnly = { status: 'COMPLETED', providerRequestsSucceeded: 0, providerRequestsFailed: 0, providerRateLimited: 3 };
  const genuineEmpty = { status: 'COMPLETED', providerRequestsSucceeded: 1, providerRequestsFailed: 0 };
  const good = { status: 'COMPLETED', providerRequestsSucceeded: 3, providerRequestsFailed: 0 };
  const failedAfterSuccesses = { status: 'FAILED', providerRequestsSucceeded: 3, providerRequestsFailed: 1 };
  assert.equal(innertubeQueryFallbackRequired([failed, allTransient]), true);
  assert.equal(innertubeQueryFallbackRequired([rlOnly, rlOnly]), true, 'rate-limited-only runs strike');
  assert.equal(innertubeQueryFallbackRequired([failed, genuineEmpty]), false, 'genuine zero-result search is not a strike');
  assert.equal(innertubeQueryFallbackRequired([genuineEmpty, genuineEmpty]), false, 'official quota is not burned retrying truthful empties');
  assert.equal(innertubeQueryFallbackRequired([failedAfterSuccesses, failedAfterSuccesses]), false, 'FAILED after successful requests is not a provider strike');
  assert.equal(innertubeQueryFallbackRequired([allTransient, good]), false);
  assert.equal(innertubeQueryFallbackRequired([failed]), false, 'single strike never falls back');
  assert.equal(innertubeQueryFallbackRequired([]), false);
});

test('share parsing: percent convention, fail-closed malformed', () => {
  assert.equal(parseInnertubeShare('85'), 0.85, 'percent-style sibling convention');
  assert.equal(parseInnertubeShare('1'), 0.01, 'bare 1 means 1% under the percent convention');
  assert.equal(parseInnertubeShare('100'), 1);
  assert.equal(parseInnertubeShare('0'), 0);
  assert.equal(parseInnertubeShare('0.85'), 0.0085, 'sub-1 values are percents too (0.85%)');
  assert.equal(parseInnertubeShare(''), 1, 'empty falls back to default 1.00, not 0');
  assert.equal(parseInnertubeShare(undefined), 1);
  assert.equal(parseInnertubeShare('50%'), 0, 'malformed fails closed to official-only');
  assert.equal(parseInnertubeShare('off'), 0, 'non-numeric fails closed');
  assert.equal(parseInnertubeShare('150'), 0, 'out-of-range fails closed, never silently 100%');
  assert.equal(parseInnertubeShare('-5'), 0, 'negative fails closed');
});

test('lane context: DB failures are degraded, uncached, and retried next call', async () => {
  const { loadLaneRoutingContext, resetLaneRoutingContextCacheForTests } = await import('./innertubeLaneRouting.ts');
  resetLaneRoutingContextCacheForTests();
  let calls = 0;
  const failingDb = {
    query: async () => { calls++; throw new Error('ledger down'); },
  } as any;
  const first = await loadLaneRoutingContext(failingDb);
  assert.equal(first.degraded, true);
  assert.equal(first.guardrailTripped, true, 'ledger read failure fails closed (official), never silently open');
  const callsAfterFirst = calls;
  // Not cached: a second load retries the queries instead of reusing defaults.
  const second = await loadLaneRoutingContext(failingDb);
  assert.equal(second.degraded, true);
  assert.ok(calls > callsAfterFirst, 'degraded contexts must not be cached');
  resetLaneRoutingContextCacheForTests();
});

test('lane context: share-row failure degrades without claiming a guardrail trip', async () => {
  const { loadLaneRoutingContext, resetLaneRoutingContextCacheForTests } = await import('./innertubeLaneRouting.ts');
  resetLaneRoutingContextCacheForTests();
  const shareFailDb = {
    query: async (sql: string) => {
      if (sql.includes('app_settings')) throw new Error('settings down');
      return { rows: [{ total: 20, failures: 0 }] };
    },
  } as any;
  const ctx = await loadLaneRoutingContext(shareFailDb);
  assert.equal(ctx.degraded, true, 'share-read failure degrades the context');
  assert.equal(ctx.guardrailTripped, false, 'share-read failure must not masquerade as a 0/0 transient-error trip');
  resetLaneRoutingContextCacheForTests();
});

test('dbCore wiring: unreadable strike history fails closed to official', () => {
  // Scheduler-level behavioral coverage for the inline lane block would need
  // a full scheduling-transaction harness; pin the fail-closed wiring in the
  // repo's established source-pin style (see candidateScoring.test.ts).
  const dbCore = readFileSync(new URL('./dbCore.ts', import.meta.url), 'utf8');
  // Slice-scoped pins (not bare whole-file regexes): the flag must be set in
  // the recent-runs catch segment and OR-ed into the fallback assignment.
  const catchIdx = dbCore.indexOf('recent-runs read failed');
  assert.ok(catchIdx > 0, 'recent-runs failure handler present');
  assert.match(dbCore.slice(catchIdx, catchIdx + 700), /strikeHistoryFailed = true/, 'recent-runs read failure must record strikeHistoryFailed in its handler');
  const assignIdx = dbCore.indexOf('queryFallbackRequired = innertubeQueryFallbackRequired');
  assert.ok(assignIdx > 0, 'fallback assignment present');
  assert.match(dbCore.slice(assignIdx, assignIdx + 600), /\|\| strikeHistoryFailed/, 'unreadable strike history must force fallback-required (official) at the assignment');
  const throwIdx = dbCore.indexOf("if (!laneRow && laneDecision.providerKey === 'youtube-search'");
  assert.ok(throwIdx > 0, 'forced-official missing-row guard present');
  assert.doesNotMatch(dbCore.slice(Math.max(0, throwIdx - 200), throwIdx + 400), /!laneDegraded\s*&&\s*!laneRow/, 'forced-official-without-row skip must apply even when degraded');
  assert.match(dbCore, /LANE_FORCED_OFFICIAL_UNAVAILABLE/, 'missing-official fail-closed skip remains wired');
});

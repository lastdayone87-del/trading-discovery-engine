import test from 'node:test';
import assert from 'node:assert/strict';
import {
  resolveLaneProviderKey,
  innertubeGuardrailTripped,
  innertubeQueryFallbackRequired,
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

test('lane routing: quota-free-required stays InnerTube even when guardrail trips', () => {
  const decision = resolveLaneProviderKey({ ...base, quotaFreeRequired: true, guardrailTripped: true, queryFallbackRequired: true });
  assert.equal(decision.providerKey, 'youtube-innertube');
  assert.equal(decision.reason, 'QUOTA_FREE_REQUIRED');
});

test('lane routing: guardrail and per-query fallback force official for RELEVANCE', () => {
  assert.equal(resolveLaneProviderKey({ ...base, ordering: 'RELEVANCE', guardrailTripped: true }).reason, 'GUARDRAIL_OFFICIAL');
  assert.equal(resolveLaneProviderKey({ ...base, ordering: 'RELEVANCE', queryFallbackRequired: true }).reason, 'QUERY_FALLBACK_OFFICIAL');
});

test('lane routing: share bucketing is deterministic and hits the configured share', () => {
  const keys = Array.from({ length: 1000 }, (_, i) => `scheduled:${i}:Canada`);
  for (const share of [0, 0.6, 0.85, 1]) {
    const hits = keys.filter(k => resolveLaneProviderKey({ ...base, ordering: 'RELEVANCE', innertubeShare: share, rotationKey: k }).providerKey === 'youtube-innertube').length;
    assert.ok(Math.abs(hits / keys.length - share) < 0.06, `share ${share} measured ${hits / keys.length}`);
  }
  // Sticky per query: same key always lands in the same bucket.
  assert.equal(stableRotationHash('scheduled:42:Germany'), stableRotationHash('scheduled:42:Germany'));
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
  const genuineEmpty = { status: 'COMPLETED', providerRequestsSucceeded: 1, providerRequestsFailed: 0 };
  const good = { status: 'COMPLETED', providerRequestsSucceeded: 3, providerRequestsFailed: 0 };
  assert.equal(innertubeQueryFallbackRequired([failed, allTransient]), true);
  assert.equal(innertubeQueryFallbackRequired([failed, genuineEmpty]), false, 'genuine zero-result search is not a strike');
  assert.equal(innertubeQueryFallbackRequired([genuineEmpty, genuineEmpty]), false, 'official quota is not burned retrying truthful empties');
  assert.equal(innertubeQueryFallbackRequired([allTransient, good]), false);
  assert.equal(innertubeQueryFallbackRequired([failed]), false, 'single strike never falls back');
  assert.equal(innertubeQueryFallbackRequired([]), false);
});

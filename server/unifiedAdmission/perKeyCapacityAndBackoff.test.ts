import assert from 'node:assert/strict';
import { test } from 'node:test';
import { completeModelCall, dailyCap, unifiedDailyBudgetExhausted } from './evaluator';
import { callDecision2, DECISION_2_OPERATION, resetDecision2Cooldowns } from './decision2';
import { callGlyph, resetGlyphCooldown } from './glyph';
import { formatPgErrorDiagnostics, glmDeferAttemptCount, isTransientGlmFailureReason } from '../channelAdmission/index';
import { safeJsonStringify, safeSliceText, sanitizeLoneSurrogates } from '../channelAdmission/store';

import {
  clearGeminiRouteUnauthorized,
  GEMINI_UNAUTHORIZED_ROUTE_BLOCK_MS,
  getGeminiRouteUnauthorizedExpiry,
  isGeminiRouteUnauthorizedBlocked,
  markGeminiRouteUnauthorized,
  persistUnauthorizedGeminiRoute,
  resetGeminiUnauthorizedRouteCacheForTests,
  runGeminiRouteFailover,
  withGeminiProbeLease,
} from '../evidenceEngine/providers/GeminiSemanticProvider';
import { ProviderCallError } from '../providerResilience';
import { recordProviderCapacitySuccess, releaseProviderCapacityProbe, type GeminiCapacityScopeBlock } from '../providerCapacityState';

test('dailyCap returns null when no override env var is set and blank primary does not shadow legacy var', async () => {
  assert.equal(dailyCap({}), null);
  assert.equal(dailyCap({ UNIFIED_ADMISSION_DAILY_CALL_CAP: '   ' }), null);
  assert.equal(dailyCap({ UNIFIED_ADMISSION_DAILY_CALL_CAP: '', ADMISSION_SEMANTIC_DAILY_CALL_CAP: '8000' }), 8000);
  assert.equal(dailyCap({ UNIFIED_ADMISSION_DAILY_CALL_CAP: '0' }), null);
  assert.equal(dailyCap({ UNIFIED_ADMISSION_DAILY_CALL_CAP: '12000' }), 12000);
  assert.equal(dailyCap({ ADMISSION_SEMANTIC_DAILY_CALL_CAP: '8000' }), 8000);

  let countCalled = false;
  const exhausted = await unifiedDailyBudgetExhausted({}, async () => {
    countCalled = true;
    return 999_999;
  });
  assert.equal(exhausted, false);
  assert.equal(countCalled, false);

  const overrideExhausted = await unifiedDailyBudgetExhausted(
    { UNIFIED_ADMISSION_DAILY_CALL_CAP: '100' },
    async () => 100,
  );
  assert.equal(overrideExhausted, true);
});

test('callGlyph reserves provisional budgetCharged: true slot and retries failed success completion before failing closed', async () => {
  resetGlyphCooldown();
  const reserved: Array<Record<string, unknown>> = [];
  const completed: Array<Record<string, unknown>> = [];
  const outcome = await callGlyph({
    text: 'sample channel',
    channelId: 'UCtest1',
    checksum: 'chk1',
    env: { FREEAI_API_KEY: 'test-key' },
    logger: {
      reserve: async (input) => {
        reserved.push(input.requestMetadata);
        return 'call-1';
      },
      complete: async (input) => {
        completed.push(input as unknown as Record<string, unknown>);
      },
    },
    fetchImpl: async () => new Response(JSON.stringify({ error: 'forbidden' }), { status: 403 }),
  });
  assert.equal('errorCode' in outcome && outcome.errorCode, 'GLYPH_HTTP_403');
  assert.equal(reserved.length, 1);
  assert.equal(reserved[0].budgetCharged, true);
  assert.equal(completed[0].outcome, 'ERROR');

  let completeAttempts = 0;
  const unrecorded = await callGlyph({
    text: 'sample channel',
    channelId: 'UCtest2',
    checksum: 'chk2',
    env: { FREEAI_API_KEY: 'test-key' },
    logger: {
      reserve: async () => 'call-2',
      complete: async () => {
        completeAttempts += 1;
        throw new Error('db unavailable');
      },
    },
    fetchImpl: async () => new Response(JSON.stringify({
      choices: [{ message: { content: '{"label":"trading","p_trading":0.9}' } }],
    }), { status: 200 }),
  });
  assert.equal(completeAttempts, 2);
  assert.equal('errorCode' in unrecorded && unrecorded.errorCode, 'GLYPH_LEDGER_COMPLETE_FAILED');
  assert.equal('errorCode' in unrecorded && unrecorded.retryable, true);
});

test('callDecision2 rotates evenly across all configured keys (1..N) instead of always starting at slot 1', async () => {
  resetDecision2Cooldowns();
  const env: NodeJS.ProcessEnv = {};
  for (let i = 1; i <= 20; i += 1) {
    env[i === 1 ? 'GEMINI_API_KEY' : `GEMINI_API_KEY_${i}`] = `key-${i}`;
  }
  const noopCapacity = {
    getScopeBlocks: async () => new Map<string, GeminiCapacityScopeBlock>(),
    tryAcquireProbe: async () => null,
    releaseProbe: async () => undefined,
    recordExhausted: async (_i: unknown) => Date.now() + 60_000,
    recordSuccess: async () => undefined,
  };
  const firstRoutes = new Set<string>();
  const seenKeys = new Set<string>();
  for (let n = 0; n < 80; n += 1) {
    let seenRoute = '';
    let sentKey = '';
    const res = await callDecision2({
      text: 'trading channel',
      channelId: `UCchannel_${n}`,
      checksum: `chk_${n}`,
      env,
      capacity: noopCapacity,
      logger: {
        reserve: async (input) => {
          seenRoute = String(input.requestMetadata.route || '');
          return `id-${n}`;
        },
        complete: async () => undefined,
      },
      fetchImpl: async (_url, init) => {
        sentKey = String((init?.headers as Record<string, string> | undefined)?.['x-goog-api-key'] || '');
        return new Response(JSON.stringify({
          answers: {
            is_trading_activity: { noul: 0.9 },
            has_substantive_trading_evidence: { noul: 0.85 },
          },
        }), { status: 200 });
      },
    });
    assert.equal(res.ok, true);
    const slotNum = seenRoute.replace('gemini-', '');
    assert.equal(sentKey, `key-${slotNum}`, `expected x-goog-api-key for ${seenRoute}`);
    firstRoutes.add(seenRoute);
    seenKeys.add(sentKey);
  }
  assert.ok(firstRoutes.size >= 15, `expected rotation across >=15 of 20 keys, got ${firstRoutes.size}`);
  assert.equal(seenKeys.size, firstRoutes.size);
  assert.ok([...firstRoutes].some(r => Number(r.replace('gemini-', '')) > 15), 'must rotate beyond slot 15');
});

test('callDecision2 skips EXHAUSTED/BLOCKED/active-probe orgs and persists daily quota & unanimous 401/403', async () => {
  resetDecision2Cooldowns();
  const nowMs = Date.parse('2026-12-31T15:00:00Z');
  const env: NodeJS.ProcessEnv = {
    GEMINI_API_KEY: 'k1',
    GEMINI_API_KEY_2: 'k2',
    GEMINI_API_KEY_3: 'k3',
  };
  const blocks = new Map<string, GeminiCapacityScopeBlock>([
    ['slot-1', { state: 'EXHAUSTED', operation: '*', resumeAt: nowMs + 3_600_000, reasonCode: 'PROVIDER_QUOTA_DAILY', probeEligible: false }],
    ['slot-2', { state: 'BLOCKED', operation: '*', resumeAt: nowMs + 86_400_000, reasonCode: 'PROVIDER_ROUTE_UNAUTHORIZED', probeEligible: false }],
  ]);
  const calledRoutes: string[] = [];
  const recorded: Array<{ scopeKey: string; operation: string; state: string; reasonCode: string }> = [];
  const succeeded: string[] = [];
  const ok = await callDecision2({
    text: 'trading channel',
    channelId: 'UCtest-lockout',
    checksum: 'chk-lockout',
    env,
    now: () => nowMs,
    capacity: {
      getScopeBlocks: async () => blocks,
      tryAcquireProbe: async () => null,
      releaseProbe: async () => undefined,
      recordExhausted: async (inp) => {
        recorded.push({ scopeKey: inp.scopeKey, operation: inp.operation, state: inp.state, reasonCode: inp.reasonCode });
        return inp.resumeAt;
      },
      recordSuccess: async (inp) => {
        succeeded.push(inp.scopeKey);
      },
    },
    logger: {
      reserve: async (inp) => {
        calledRoutes.push(String(inp.requestMetadata.route));
        return 'id-1';
      },
      complete: async () => undefined,
    },
    fetchImpl: async () => new Response(JSON.stringify({
      answers: {
        is_trading_activity: { noul: 0.95 },
        has_substantive_trading_evidence: { noul: 0.9 },
      },
    }), { status: 200 }),
  });
  assert.equal(ok.ok, true);
  assert.deepEqual(calledRoutes, ['gemini-3'], 'slot-1 (EXHAUSTED) and slot-2 (BLOCKED) must never be called');
  assert.deepEqual(succeeded, ['slot-3']);

  // Now mark slot-3 exhausted before resume_at too -> ZERO HTTP calls.
  blocks.set('slot-3', { state: 'EXHAUSTED', operation: '*', resumeAt: nowMs + 600_000, reasonCode: 'PROVIDER_QUOTA_DAILY', probeEligible: false });
  let fetchCalled = false;
  const cooling = await callDecision2({
    text: 'trading channel',
    channelId: 'UCtest-all-blocked',
    checksum: 'chk-all-blocked',
    env,
    now: () => nowMs,
    capacity: {
      getScopeBlocks: async () => blocks,
      tryAcquireProbe: async () => null,
      releaseProbe: async () => undefined,
      recordExhausted: async (inp) => inp.resumeAt,
      recordSuccess: async () => undefined,
    },
    logger: {
      reserve: async () => 'should-not-happen',
      complete: async () => undefined,
    },
    fetchImpl: async () => {
      fetchCalled = true;
      return new Response('{}', { status: 200 });
    },
  });
  assert.equal(cooling.ok, false);
  assert.equal(fetchCalled, false);
  assert.match((cooling as { errorCode: string }).errorCode, /^DECISION2_ALL_KEYS_COOLING:600000$/);

  // Daily 429 on slot-1 persists operation='*'; unanimous 401/403 persists BLOCKED.
  resetDecision2Cooldowns();
  const dailyFail = await callDecision2({
    text: 'trading channel',
    channelId: 'UCdaily429',
    checksum: 'chk-daily',
    env: { GEMINI_API_KEY: 'k1' },
    now: () => nowMs,
    capacity: {
      getScopeBlocks: async () => new Map(),
      tryAcquireProbe: async () => null,
      releaseProbe: async () => undefined,
      recordExhausted: async (inp) => {
        recorded.push({ scopeKey: inp.scopeKey, operation: inp.operation, state: inp.state, reasonCode: inp.reasonCode });
        return inp.resumeAt;
      },
      recordSuccess: async () => undefined,
    },
    logger: { reserve: async () => 'id-d', complete: async () => undefined },
    fetchImpl: async () => new Response(JSON.stringify({ error: { message: 'GenerateRequestsPerDayPerProjectPerModel-FreeTier exceeded' } }), { status: 429 }),
  });
  assert.equal(dailyFail.ok, false);
  assert.deepEqual(recorded.at(-1), {
    scopeKey: 'slot-1',
    operation: '*',
    state: 'EXHAUSTED',
    reasonCode: 'PROVIDER_QUOTA_DAILY',
  });

  resetDecision2Cooldowns();
  const authFail = await callDecision2({
    text: 'trading channel',
    channelId: 'UCauth401',
    checksum: 'chk-auth',
    env: { GEMINI_API_KEY: 'k1' },
    now: () => nowMs,
    capacity: {
      getScopeBlocks: async () => new Map(),
      tryAcquireProbe: async () => null,
      releaseProbe: async () => undefined,
      recordExhausted: async (inp) => {
        recorded.push({ scopeKey: inp.scopeKey, operation: inp.operation, state: inp.state, reasonCode: inp.reasonCode });
        return inp.resumeAt;
      },
      recordSuccess: async () => undefined,
    },
    logger: { reserve: async () => 'id-a', complete: async () => undefined },
    fetchImpl: async () => new Response(JSON.stringify({ error: 'unauthorized' }), { status: 401 }),
  });
  assert.equal(authFail.ok, false);
  assert.deepEqual(recorded.at(-1), {
    scopeKey: 'slot-1',
    operation: '*',
    state: 'BLOCKED',
    reasonCode: 'PROVIDER_ROUTE_UNAUTHORIZED',
  });
});

test('callDecision2 acquires and releases atomic probe lease on reset-eligible EXHAUSTED orgs', async () => {
  resetDecision2Cooldowns();
  const nowMs = Date.parse('2026-12-31T15:00:00Z');
  const blocks = new Map<string, GeminiCapacityScopeBlock>([
    ['slot-1', { state: 'EXHAUSTED', operation: '*', resumeAt: nowMs - 1_000, reasonCode: 'PROVIDER_QUOTA_DAILY', probeEligible: true }],
  ]);
  const released: string[] = [];
  let fetchCalled = false;

  // Another worker already holds the probe lease -> ZERO calls.
  const skipped = await callDecision2({
    text: 'x',
    channelId: 'UCprobe-skip',
    checksum: 'chk-ps',
    env: { GEMINI_API_KEY: 'k1' },
    now: () => nowMs,
    capacity: {
      getScopeBlocks: async () => blocks,
      tryAcquireProbe: async () => null,
      releaseProbe: async () => undefined,
      recordExhausted: async (inp) => inp.resumeAt,
      recordSuccess: async () => undefined,
    },
    logger: { reserve: async () => 'id-ps', complete: async () => undefined },
    fetchImpl: async () => {
      fetchCalled = true;
      return new Response('{}', { status: 200 });
    },
  });
  assert.equal(skipped.ok, false);
  assert.equal(fetchCalled, false);

  // Lease acquired, transport error -> applies 90s backoff via lease-checked settleProbeExhausted.
  const backoffs: Array<{ leaseUntil: string; scopeKey: string; operation: string; reasonCode: string; resumeAt: number }> = [];
  const failed = await callDecision2({
    text: 'x',
    channelId: 'UCprobe-rel',
    checksum: 'chk-pr',
    env: { GEMINI_API_KEY: 'k1' },
    now: () => nowMs,
    capacity: {
      getScopeBlocks: async () => blocks,
      tryAcquireProbe: async (scopeKey, operation) => ({ provider: 'gemini', scopeKey, operation, leaseUntil: '2026-12-31T15:02:00Z' }),
      releaseProbe: async (probe) => { released.push(`${probe.scopeKey}:${probe.operation}`); },
      settleProbeExhausted: async (probe, inp) => {
        backoffs.push({ leaseUntil: probe.leaseUntil, scopeKey: probe.scopeKey, operation: probe.operation, reasonCode: inp.reasonCode, resumeAt: inp.resumeAt });
        return true;
      },
      recordExhausted: async (inp) => inp.resumeAt,
      recordSuccess: async () => undefined,
    },
    logger: { reserve: async () => 'id-pr', complete: async () => undefined },
    fetchImpl: async () => { throw new Error('network boom'); },
  });
  assert.equal(failed.ok, false);
  assert.deepEqual(released, []);
  assert.deepEqual(backoffs, [{
    leaseUntil: '2026-12-31T15:02:00Z',
    scopeKey: 'slot-1',
    operation: 'unified-admission-decision2',
    reasonCode: 'DECISION2_TRANSPORT:Error',
    resumeAt: nowMs + 90_000,
  }]);

  // If recording the 90s backoff fails (or returns false), the probe lease MUST still be released in finally.
  const failedWrite = await callDecision2({
    text: 'x',
    channelId: 'UCprobe-rel-fallback',
    checksum: 'chk-pr-fb',
    env: { GEMINI_API_KEY: 'k1' },
    now: () => nowMs,
    capacity: {
      getScopeBlocks: async () => blocks,
      tryAcquireProbe: async (scopeKey, operation) => ({ provider: 'gemini', scopeKey, operation, leaseUntil: '2026-12-31T15:02:00Z' }),
      releaseProbe: async (probe) => { released.push(`${probe.scopeKey}:${probe.operation}`); },
      settleProbeExhausted: async () => { throw new Error('db down'); },
      recordExhausted: async () => { throw new Error('db down'); },
      recordSuccess: async () => undefined,
    },
    logger: { reserve: async () => 'id-pr-fb', complete: async () => undefined },
    fetchImpl: async () => { throw new Error('network boom'); },
  });
  assert.equal(failedWrite.ok, false);
  assert.deepEqual(released, ['slot-1:unified-admission-decision2']);
});

test('runGeminiRouteFailover hard-skips isOrgBlocked routes and throws immediately when all are blocked', async () => {
  const routes = [
    { id: 'gemini-1', key: 'k1', orgId: 'org-1' },
    { id: 'gemini-2', key: 'k2', orgId: 'org-2' },
  ];
  const called: string[] = [];
  await assert.rejects(
    runGeminiRouteFailover(routes, async route => {
      called.push(route.id);
      return 'ok';
    }, {
      isOrgBlocked: () => true,
      blockedOrgInfo: () => ({ retryAt: Date.now() + 60_000, reasonCode: 'PROVIDER_QUOTA_DAILY' }),
    }),
    (err: unknown) => (err as { providerCapacityExhausted?: boolean }).providerCapacityExhausted === true,
  );
  assert.deepEqual(called, [], 'blocked routes must NEVER be invoked');

  const ok = await runGeminiRouteFailover(routes, async route => {
    called.push(route.id);
    return route.id;
  }, {
    isOrgBlocked: org => org === 'org-1',
  });
  assert.equal(ok, 'gemini-2');
  assert.deepEqual(called, ['gemini-2']);
});

test('isTransientGlmFailureReason and glmDeferAttemptCount distinguish transient errors, config/evidence states, and genuine N/U fallthrough', () => {
  assert.equal(isTransientGlmFailureReason('GLM_HTTP_429_1305'), true);
  assert.equal(isTransientGlmFailureReason('GLM_HTTP_429_1302'), true);
  assert.equal(isTransientGlmFailureReason('GLM_HTTP_429_1113'), false);
  assert.equal(isTransientGlmFailureReason('GLM_HTTP_429_1311'), false);
  assert.equal(isTransientGlmFailureReason('GLM_HTTP_429_1308'), false);
  assert.equal(isTransientGlmFailureReason('GLM_HTTP_429_1310'), false);
  assert.equal(isTransientGlmFailureReason('GLM_HTTP_500_500'), true);
  assert.equal(isTransientGlmFailureReason('GLM_CALL_FAILED'), true);
  assert.equal(isTransientGlmFailureReason('This operation was aborted'), true);
  assert.equal(isTransientGlmFailureReason('fetch failed'), true);
  assert.equal(isTransientGlmFailureReason('GLM_INCOMPLETE_BATCH_1/2'), true);
  assert.equal(isTransientGlmFailureReason('GLM_VERDICT_MISSING'), true);
  assert.equal(isTransientGlmFailureReason('GLM_CASCADE_DISABLED'), false);
  assert.equal(isTransientGlmFailureReason('GLM_API_KEY_MISSING'), false);
  assert.equal(isTransientGlmFailureReason('NO_EVIDENCE'), false);
  assert.equal(isTransientGlmFailureReason('GLM_N_ROUTED_TO_NEXT_STAGE'), false);
  assert.equal(isTransientGlmFailureReason('GLM_U_ROUTED_TO_NEXT_STAGE'), false);

  assert.equal(glmDeferAttemptCount(['GLM_FALLTHROUGH']), 0);
  assert.equal(glmDeferAttemptCount(['GLM_FALLTHROUGH', 'GLM_DEFER_ATTEMPT_2']), 2);
});

test('callDecision2 fails closed on scope lookup error, appends reset-eligible orgs as fallback, releases probe on write failure, and settles wildcard probe on non-daily 429', async () => {
  resetDecision2Cooldowns();
  const nowMs = Date.parse('2026-12-31T15:00:00Z');
  const env: NodeJS.ProcessEnv = { GEMINI_API_KEY: 'k1', GEMINI_API_KEY_2: 'k2' };

  // 1. Scope block DB lookup throws -> fail closed (ZERO HTTP calls).
  let fetched = false;
  const closed = await callDecision2({
    text: 'x', channelId: 'UCfailclosed', checksum: 'chk-fc', env, now: () => nowMs,
    capacity: {
      getScopeBlocks: async () => { throw new Error('db down'); },
      tryAcquireProbe: async () => null,
      releaseProbe: async () => undefined,
      recordExhausted: async (inp) => inp.resumeAt,
      recordSuccess: async () => undefined,
    },
    logger: { reserve: async () => 'id-fc', complete: async () => undefined },
    fetchImpl: async () => { fetched = true; return new Response('{}', { status: 200 }); },
  });
  assert.equal(closed.ok, false);
  assert.equal(fetched, false);
  assert.match((closed as { errorCode: string }).errorCode, /^DECISION2_CAPACITY_UNAVAILABLE:/);

  // 2. Active PROBING block on slot-1 prevents calling slot-1 while slot-2 serves.
  const activeProbeBlocks = new Map<string, GeminiCapacityScopeBlock>([
    ['slot-1', { state: 'PROBING', operation: '*', resumeAt: nowMs - 1000, reasonCode: 'PROVIDER_QUOTA_DAILY', probeEligible: false }],
  ]);
  const probingCalled: string[] = [];
  const probeOk = await callDecision2({
    text: 'x', channelId: 'UCactiveprobe', checksum: 'chk-ap', env, now: () => nowMs,
    capacity: {
      getScopeBlocks: async () => activeProbeBlocks,
      tryAcquireProbe: async () => null,
      releaseProbe: async () => undefined,
      recordExhausted: async (inp) => inp.resumeAt,
      recordSuccess: async () => undefined,
    },
    logger: { reserve: async (inp) => { probingCalled.push(String(inp.requestMetadata.route)); return 'id-ap'; }, complete: async () => undefined },
    fetchImpl: async () => new Response(JSON.stringify({ answers: { is_trading_activity: { noul: 0.9 }, has_substantive_trading_evidence: { noul: 0.9 } } }), { status: 200 }),
  });
  assert.equal(probeOk.ok, true);
  assert.deepEqual(probingCalled, ['gemini-2']);

  // 3. Healthy slot-1 returns 500 -> reset-eligible slot-2 serves as fallback.
  resetDecision2Cooldowns();
  const fallbackBlocks = new Map<string, GeminiCapacityScopeBlock>([
    ['slot-2', { state: 'EXHAUSTED', operation: '*', resumeAt: nowMs - 1000, reasonCode: 'PROVIDER_QUOTA_DAILY', probeEligible: true }],
  ]);
  const acquired: string[] = [];
  const settledSuccess: string[] = [];
  const sentKeys: string[] = [];
  const fbRes = await callDecision2({
    text: 'x', channelId: 'UCfb-probe', checksum: 'chk-fbp', env, now: () => nowMs,
    capacity: {
      getScopeBlocks: async () => fallbackBlocks,
      tryAcquireProbe: async (scopeKey, operation) => {
        acquired.push(`${scopeKey}:${operation}`);
        return { provider: 'gemini', scopeKey, operation: '*', leaseUntil: '2026-12-31T15:02:00Z' };
      },
      releaseProbe: async () => undefined,
      recordExhausted: async (inp) => inp.resumeAt,
      recordSuccess: async (inp) => { settledSuccess.push(`${inp.scopeKey}:${inp.operation}`); },
    },
    logger: { reserve: async () => 'id-fbp', complete: async () => undefined },
    fetchImpl: async (_url, init) => {
      const k = String((init?.headers as Record<string, string>)?.['x-goog-api-key'] || '');
      sentKeys.push(k);
      if (k === 'k1') return new Response('{}', { status: 500 });
      return new Response(JSON.stringify({ answers: { is_trading_activity: { noul: 0.85 }, has_substantive_trading_evidence: { noul: 0.8 } } }), { status: 200 });
    },
  });
  assert.equal(fbRes.ok, true);
  assert.deepEqual(sentKeys, ['k1', 'k2']);
  assert.deepEqual(acquired, ['slot-2:unified-admission-decision2']);
  assert.deepEqual(settledSuccess, ['slot-2:*']);

  // 4. Wildcard probe receives non-daily 429 -> settles '*' healthy and records op cooldown.
  resetDecision2Cooldowns();
  const opsExhausted: string[] = [];
  const opsSucceeded: string[] = [];
  const releasedWildcard: string[] = [];
  await callDecision2({
    text: 'x', channelId: 'UCwild429', checksum: 'chk-w429', env: { GEMINI_API_KEY: 'k1' }, now: () => nowMs,
    capacity: {
      getScopeBlocks: async () => new Map([['slot-1', { state: 'EXHAUSTED', operation: '*', resumeAt: nowMs - 1000, reasonCode: 'PROVIDER_QUOTA_DAILY', probeEligible: true }]]),
      tryAcquireProbe: async (scopeKey) => ({ provider: 'gemini', scopeKey, operation: '*', leaseUntil: '2026-12-31T15:02:00Z' }),
      releaseProbe: async (p) => { releasedWildcard.push(p.operation); },
      recordExhausted: async (inp) => { opsExhausted.push(inp.operation); return inp.resumeAt; },
      recordSuccess: async (inp) => { opsSucceeded.push(inp.operation); },
    },
    logger: { reserve: async () => 'id-w', complete: async () => undefined },
    fetchImpl: async () => new Response(JSON.stringify({ error: { message: 'rate limit per minute' } }), { status: 429 }),
  });
  assert.deepEqual(opsExhausted, ['unified-admission-decision2']);
  assert.deepEqual(opsSucceeded, ['*']);
  assert.deepEqual(releasedWildcard, []);

  // 5. recordExhausted throws during probe -> releaseProbe MUST run.
  resetDecision2Cooldowns();
  const releasedOnErr: string[] = [];
  await callDecision2({
    text: 'x', channelId: 'UCprobe-err', checksum: 'chk-pe', env: { GEMINI_API_KEY: 'k1' }, now: () => nowMs,
    capacity: {
      getScopeBlocks: async () => new Map([['slot-1', { state: 'EXHAUSTED', operation: '*', resumeAt: nowMs - 1000, reasonCode: 'PROVIDER_QUOTA_DAILY', probeEligible: true }]]),
      tryAcquireProbe: async (scopeKey, op) => ({ provider: 'gemini', scopeKey, operation: op, leaseUntil: '2026-12-31T15:02:00Z' }),
      releaseProbe: async (p) => { releasedOnErr.push(p.scopeKey); },
      recordExhausted: async () => { throw new Error('write failed'); },
      recordSuccess: async () => undefined,
    },
    logger: { reserve: async () => 'id-pe', complete: async () => undefined },
    fetchImpl: async () => new Response(JSON.stringify({ error: { message: 'rate limit' } }), { status: 429 }),
  });
  assert.deepEqual(releasedOnErr, ['slot-1']);

  // 6. Unanimous multi-key 401/403 marks all attempted orgs BLOCKED.
  resetDecision2Cooldowns();
  const blockedOrgsRecorded: string[] = [];
  await callDecision2({
    text: 'x', channelId: 'UCmulti401', checksum: 'chk-m401', env, now: () => nowMs,
    capacity: {
      getScopeBlocks: async () => new Map(),
      tryAcquireProbe: async () => null,
      releaseProbe: async () => undefined,
      recordExhausted: async (inp) => { if (inp.state === 'BLOCKED') blockedOrgsRecorded.push(inp.scopeKey); return inp.resumeAt; },
      recordSuccess: async () => undefined,
    },
    logger: { reserve: async () => 'id-m', complete: async () => undefined },
    fetchImpl: async (_url, init) => {
      const k = (init?.headers as Record<string, string>)?.['x-goog-api-key'];
      return new Response('{}', { status: k === 'k1' ? 401 : 403 });
    },
  });
  assert.deepEqual(blockedOrgsRecorded.sort(), ['slot-1', 'slot-2']);
});

test('surrogate-safe helpers prevent unpaired UTF-16 surrogates from reaching Postgres JSONB', () => {
  const high = '\uD83D';
  const emoji = '\uD83D\uDE80';
  assert.equal(sanitizeLoneSurrogates(`ok-${high}-end`), 'ok-\uFFFD-end');
  assert.equal(safeSliceText(`a${emoji}b`, 2), 'a');
  assert.equal(safeSliceText(`a${emoji}b`, 3), `a${emoji}`);
  const encoded = safeJsonStringify({ nested: [`x${high}y`] });
  assert.equal(encoded.includes('\\ud83d'), false);
  assert.equal(encoded.includes('\uFFFD'), true);
});

test('formatPgErrorDiagnostics extracts Postgres code, detail, where, column, position, and bounded stack', () => {
  const err = Object.assign(new Error('invalid input syntax for type json'), {
    code: '22P02',
    detail: 'Token "bad" is invalid.',
    where: 'JSON data, line 1: bad',
    schema: 'public',
    table: 'semantic_admission_candidates',
    column: 'evidence_snapshot',
    position: '42',
  });
  const diag = formatPgErrorDiagnostics(err);
  assert.equal(diag.code, '22P02');
  assert.equal(diag.detail, 'Token "bad" is invalid.');
  assert.equal(diag.where, 'JSON data, line 1: bad');
  assert.equal(diag.table, 'semantic_admission_candidates');
  assert.equal(diag.column, 'evidence_snapshot');
  assert.equal(diag.position, '42');
  assert.equal(typeof diag.stack, 'string');
  assert.ok(String(diag.stack).split('\n').length <= 8, 'stack must be bounded to <= 8 lines');
});

test('recordProviderCapacitySuccess requires matching lease ownership to clear an active PROBING row', async () => {
  const captured: Array<{ sql: string; values: unknown[] }> = [];
  const fakeDb = {
    query: async (sql: string, values?: unknown[]) => {
      captured.push({ sql, values: values || [] });
      return { rows: [], rowCount: 0 };
    },
  };
  await recordProviderCapacitySuccess({
    provider: 'gemini',
    scopeKey: 'proj-1',
    operation: '*',
    observedAt: Date.parse('2026-12-31T17:00:00Z'),
    probeLeaseUntil: '2026-12-31 17:02:00.123456+00',
    probeOperation: '*',
  }, fakeDb);
  assert.equal(captured.length, 1);
  assert.match(captured[0].sql, /state = 'PROBING'/);
  assert.match(captured[0].sql, /probe_lease_until > now\(\)/);
  assert.match(captured[0].sql, /probe_lease_until = \$5::timestamptz/);
  assert.match(captured[0].sql, /\$6::text IS NULL OR operation = \$6/);
  assert.equal(captured[0].values[4], '2026-12-31 17:02:00.123456+00');
  assert.equal(captured[0].values[5], '*');
});

test('callDecision2 immediately blocks a single 401 key without blocking healthy siblings, refunds budgetCharged, and excludes dead key on subsequent calls', async () => {
  resetDecision2Cooldowns();
  const nowMs = Date.parse('2026-12-31T22:00:00Z');
  const env: NodeJS.ProcessEnv = { GEMINI_API_KEY: 'dead-key', GEMINI_API_KEY_2: 'live-key' };
  const recorded: Array<{ scopeKey: string; operation: string; state: string; reasonCode: string; resumeAt: number }> = [];
  const reservations: Array<{ route: string; budgetCharged: boolean }> = [];
  const completions: Array<{ id: string; outcome: string; errorCode?: string | null }> = [];
  const fetchedRoutes: string[] = [];

  const capacity = {
    getScopeBlocks: async () => {
      const map = new Map<string, GeminiCapacityScopeBlock>();
      for (const r of recorded) {
        if (r.state === 'BLOCKED' && r.resumeAt > nowMs) {
          map.set(r.scopeKey, { state: 'BLOCKED', operation: r.operation, resumeAt: r.resumeAt, reasonCode: r.reasonCode, probeEligible: false });
        }
      }
      return map;
    },
    tryAcquireProbe: async () => null,
    releaseProbe: async () => undefined,
    recordExhausted: async (inp: { scopeKey: string; operation: string; state: 'EXHAUSTED' | 'BLOCKED'; reasonCode: string; resumeAt: number }) => {
      recorded.push({ scopeKey: inp.scopeKey, operation: inp.operation, state: inp.state, reasonCode: inp.reasonCode, resumeAt: inp.resumeAt });
      return inp.resumeAt;
    },
    recordSuccess: async () => undefined,
  };
  const logger = {
    reserve: async (inp: { requestMetadata: Record<string, unknown> }) => {
      const route = String(inp.requestMetadata.route);
      reservations.push({ route, budgetCharged: inp.requestMetadata.budgetCharged === true });
      return `call-${reservations.length}`;
    },
    complete: async (inp: { id: string; outcome: string; errorCode?: string | null }) => {
      completions.push({ id: inp.id, outcome: inp.outcome, errorCode: inp.errorCode });
    },
  };
  const fetchImpl = async (_url: unknown, init?: RequestInit) => {
    const key = new Headers(init?.headers).get('x-goog-api-key');
    fetchedRoutes.push(key || '');
    if (key === 'dead-key') return new Response(JSON.stringify({ error: 'disabled' }), { status: 401 });
    return new Response(JSON.stringify({
      answers: {
        is_trading_activity: { noul: 0.9 },
        has_substantive_trading_evidence: { noul: 0.9 },
      },
    }), { status: 200 });
  };

  // Pick a channelId whose deterministic start hits slot-1 (dead-key) first.
  const firstChannelId = Array.from({ length: 20 }, (_, i) => `UCdeadfirst-${i}`).find(id => {
    let h = 0;
    for (let i = 0; i < id.length; i++) h = (h * 31 + id.charCodeAt(i)) >>> 0;
    return h % 2 === 0;
  })!;
  const first = await callDecision2({ text: 'x', channelId: firstChannelId, checksum: 'chk-d2', env, now: () => nowMs, capacity, logger, fetchImpl });
  assert.equal(first.ok, true);
  assert.deepEqual(fetchedRoutes, ['dead-key', 'live-key']);
  assert.equal(recorded.length, 1, 'dead sole-key org must be BLOCKED immediately even though sibling succeeded');
  assert.deepEqual(recorded[0], {
    scopeKey: 'slot-1',
    operation: '*',
    state: 'BLOCKED',
    reasonCode: 'PROVIDER_ROUTE_UNAUTHORIZED',
    resumeAt: nowMs + GEMINI_UNAUTHORIZED_ROUTE_BLOCK_MS,
  });
  assert.equal(reservations[0].budgetCharged, true);
  assert.equal(reservations[1].budgetCharged, true, 'attemptIndex must refund on 401 so healthy winner carries budgetCharged=true');
  assert.equal(completions[0].errorCode, 'DECISION2_HTTP_401');
  assert.equal(completions[1].outcome, 'SUCCESS');

  // Invoke completeModelCall directly against a fake DB and verify budgetCharged=false on DECISION2_HTTP_401.
  const sqlCalls: Array<{ sql: string; values: unknown[] }> = [];
  await completeModelCall({
    id: 'call-1',
    outcome: 'ERROR',
    latencyMs: 42,
    errorCode: 'DECISION2_HTTP_401',
  }, {
    query: async (sql: string, values?: unknown[]) => {
      sqlCalls.push({ sql, values: values || [] });
      return { rows: [], rowCount: 1 };
    },
  });
  assert.equal(sqlCalls.length, 1);
  assert.match(sqlCalls[0].sql, /WHEN provider='gemini' AND \$6='DECISION2_HTTP_401'\s+THEN COALESCE\(request_metadata,'\{\}'::jsonb\) \|\| '\{"budgetCharged":false\}'::jsonb/);
  assert.equal(sqlCalls[0].values[5], 'DECISION2_HTTP_401');

  // Subsequent call MUST skip slot-1 completely (0 HTTP calls to dead-key).
  fetchedRoutes.length = 0;
  const second = await callDecision2({ text: 'x', channelId: firstChannelId, checksum: 'chk-d2', env, now: () => nowMs, capacity, logger, fetchImpl });
  assert.equal(second.ok, true);
  assert.deepEqual(fetchedRoutes, ['live-key']);
});

test('callDecision2 shared-org 401 blocks only the failing key in-memory without blocking healthy sibling org row', async () => {
  resetDecision2Cooldowns();
  const nowMs = Date.parse('2026-12-31T22:00:00Z');
  const env: NodeJS.ProcessEnv = {
    GEMINI_API_KEY: 'dead-shared',
    GEMINI_ORG_ID: 'shared-org',
    GEMINI_API_KEY_2: 'live-shared',
    GEMINI_ORG_ID_2: 'shared-org',
  };
  const recorded: string[] = [];
  const fetchedKeys: string[] = [];
  const res = await callDecision2({
    text: 'x',
    channelId: 'UCshared',
    checksum: 'chk-shared',
    env,
    now: () => nowMs,
    capacity: {
      getScopeBlocks: async () => new Map(),
      tryAcquireProbe: async () => null,
      releaseProbe: async () => undefined,
      recordExhausted: async (inp) => { recorded.push(`${inp.scopeKey}:${inp.state}`); return inp.resumeAt; },
      recordSuccess: async () => undefined,
    },
    logger: { reserve: async () => 'id-s', complete: async () => undefined },
    fetchImpl: async (_url, init) => {
      const key = new Headers(init?.headers).get('x-goog-api-key') || '';
      fetchedKeys.push(key);
      if (key === 'dead-shared') return new Response('{}', { status: 401 });
      return new Response(JSON.stringify({ answers: { is_trading_activity: { noul: 0.9 }, has_substantive_trading_evidence: { noul: 0.9 } } }), { status: 200 });
    },
  });
  assert.equal(res.ok, true);
  assert.deepEqual(fetchedKeys, ['dead-shared', 'live-shared']);
  assert.deepEqual(recorded, [], 'shared-org DB row must NOT be blocked when a sibling key succeeds');

  // Next call skips dead-shared in-memory and calls live-shared directly.
  fetchedKeys.length = 0;
  const next = await callDecision2({
    text: 'x',
    channelId: 'UCshared2',
    checksum: 'chk-shared2',
    env,
    now: () => nowMs + 1_000,
    capacity: {
      getScopeBlocks: async () => new Map(),
      tryAcquireProbe: async () => null,
      releaseProbe: async () => undefined,
      recordExhausted: async (inp) => inp.resumeAt,
      recordSuccess: async () => undefined,
    },
    logger: { reserve: async () => 'id-s2', complete: async () => undefined },
    fetchImpl: async (_url, init) => {
      const key = new Headers(init?.headers).get('x-goog-api-key') || '';
      fetchedKeys.push(key);
      return new Response(JSON.stringify({ answers: { is_trading_activity: { noul: 0.9 }, has_substantive_trading_evidence: { noul: 0.9 } } }), { status: 200 });
    },
  });
  assert.equal(next.ok, true);
  assert.deepEqual(fetchedKeys, ['live-shared']);
});

test('callDecision2 recovery probe after 24h restores HEALTHY on 200 and re-blocks for 24h on 401', async () => {
  resetDecision2Cooldowns();
  const baseMs = Date.parse('2026-12-31T22:00:00Z');
  const after24h = baseMs + GEMINI_UNAUTHORIZED_ROUTE_BLOCK_MS + 1;
  const env: NodeJS.ProcessEnv = { GEMINI_API_KEY: 'recover-key' };
  const probeBlocks = new Map<string, GeminiCapacityScopeBlock>([
    ['slot-1', { state: 'BLOCKED', operation: '*', resumeAt: after24h - 1, reasonCode: 'PROVIDER_ROUTE_UNAUTHORIZED', probeEligible: true }],
  ]);

  // Seed prior unauthorized cache entry at baseMs to confirm recovery clears it.
  markGeminiRouteUnauthorized({ id: 'gemini-1', key: 'recover-key', orgId: 'slot-1' }, baseMs);
  assert.equal(isGeminiRouteUnauthorizedBlocked({ id: 'gemini-1', key: 'recover-key', orgId: 'slot-1' }, after24h), false);

  let successes = 0;
  let probeAcquires = 0;
  const recovered = await callDecision2({
    text: 'x',
    channelId: 'UCrec',
    checksum: 'chk-rec',
    env,
    now: () => after24h,
    capacity: {
      getScopeBlocks: async () => new Map(probeBlocks),
      tryAcquireProbe: async (scopeKey, operation) => {
        probeAcquires++;
        return { provider: 'gemini', scopeKey, operation, leaseUntil: new Date(after24h + 120_000).toISOString() };
      },
      releaseProbe: async () => undefined,
      recordExhausted: async (inp) => inp.resumeAt,
      recordSuccess: async (inp) => {
        successes++;
        probeBlocks.delete(inp.scopeKey);
      },
    },
    logger: { reserve: async () => 'id-r', complete: async () => undefined },
    fetchImpl: async () => new Response(JSON.stringify({ answers: { is_trading_activity: { noul: 0.9 }, has_substantive_trading_evidence: { noul: 0.9 } } }), { status: 200 }),
  });
  assert.equal(recovered.ok, true);
  assert.equal(successes, 1);
  assert.equal(probeAcquires, 1);

  // Subsequent call sees HEALTHY state without acquiring any probe.
  probeAcquires = 0;
  const postRecovery = await callDecision2({
    text: 'x',
    channelId: 'UCrec-post',
    checksum: 'chk-rec-post',
    env,
    now: () => after24h + 1_000,
    capacity: {
      getScopeBlocks: async () => new Map(probeBlocks),
      tryAcquireProbe: async () => { probeAcquires++; return null; },
      releaseProbe: async () => undefined,
      recordExhausted: async (inp) => inp.resumeAt,
      recordSuccess: async () => undefined,
    },
    logger: { reserve: async () => 'id-r2', complete: async () => undefined },
    fetchImpl: async () => new Response(JSON.stringify({ answers: { is_trading_activity: { noul: 0.9 }, has_substantive_trading_evidence: { noul: 0.9 } } }), { status: 200 }),
  });
  assert.equal(postRecovery.ok, true);
  assert.equal(probeAcquires, 0, 'recovered route must serve normally without acquiring a probe');

  // Re-blocking a wildcard probe settles it without calling releaseProbe.
  probeBlocks.set('slot-1', { state: 'BLOCKED', operation: '*', resumeAt: after24h - 1, reasonCode: 'PROVIDER_ROUTE_UNAUTHORIZED', probeEligible: true });
  const reblocked: Array<{ state: string; resumeAt: number; reasonCode: string }> = [];
  let released = 0;
  const stillDead = await callDecision2({
    text: 'x',
    channelId: 'UCstilldead',
    checksum: 'chk-sd',
    env,
    now: () => after24h + 10_000,
    capacity: {
      getScopeBlocks: async () => new Map(probeBlocks),
      tryAcquireProbe: async (scopeKey) => ({ provider: 'gemini', scopeKey, operation: '*', leaseUntil: new Date(after24h + 130_000).toISOString() }),
      releaseProbe: async () => { released++; },
      recordExhausted: async (inp) => { reblocked.push({ state: inp.state, resumeAt: inp.resumeAt, reasonCode: inp.reasonCode }); return inp.resumeAt; },
      recordSuccess: async () => undefined,
    },
    logger: { reserve: async () => 'id-sd', complete: async () => undefined },
    fetchImpl: async () => new Response('{}', { status: 401 }),
  });
  assert.equal(stillDead.ok, false);
  assert.equal(reblocked.length, 1);
  assert.equal(reblocked[0].state, 'BLOCKED');
  assert.equal(reblocked[0].reasonCode, 'PROVIDER_ROUTE_UNAUTHORIZED');
  assert.equal(reblocked[0].resumeAt, after24h + 10_000 + GEMINI_UNAUTHORIZED_ROUTE_BLOCK_MS);
  assert.equal(released, 0, 'matching wildcard probe must settle without releaseProbe');

  // Operation-specific probe hitting 401 writes '*' BLOCKED AND releases its op-specific lease.
  resetDecision2Cooldowns();
  let opReleased = 0;
  await callDecision2({
    text: 'x',
    channelId: 'UCopprobe',
    checksum: 'chk-op',
    env,
    now: () => after24h + 20_000,
    capacity: {
      getScopeBlocks: async () => new Map([[
        'slot-1',
        { state: 'EXHAUSTED', operation: DECISION_2_OPERATION, resumeAt: after24h, reasonCode: 'DECISION2_HTTP_429', probeEligible: true },
      ]]),
      tryAcquireProbe: async (scopeKey) => ({ provider: 'gemini', scopeKey, operation: DECISION_2_OPERATION, leaseUntil: new Date(after24h + 140_000).toISOString() }),
      releaseProbe: async () => { opReleased++; },
      recordExhausted: async (inp) => inp.resumeAt,
      recordSuccess: async () => undefined,
    },
    logger: { reserve: async () => 'id-op', complete: async () => undefined },
    fetchImpl: async () => new Response('{}', { status: 401 }),
  });
  assert.equal(opReleased, 1, 'op-specific probe lease must be released when unauthorized block writes * row');
});

test('callDecision2 does not refund attemptIndex when logger.complete throws on 401', async () => {
  resetDecision2Cooldowns();
  const nowMs = Date.parse('2026-12-31T22:00:00Z');
  const env: NodeJS.ProcessEnv = { GEMINI_API_KEY: 'dead-key', GEMINI_API_KEY_2: 'live-key' };
  const firstChannelId = Array.from({ length: 20 }, (_, i) => `UCdeadfirst-${i}`).find(id => {
    let h = 0;
    for (let i = 0; i < id.length; i++) h = (h * 31 + id.charCodeAt(i)) >>> 0;
    return h % 2 === 0;
  })!;
  const charges: boolean[] = [];
  const res = await callDecision2({
    text: 'x',
    channelId: firstChannelId,
    checksum: 'chk-comp-fail',
    env,
    now: () => nowMs,
    capacity: {
      getScopeBlocks: async () => new Map(),
      tryAcquireProbe: async () => null,
      releaseProbe: async () => undefined,
      recordExhausted: async (inp) => inp.resumeAt,
      recordSuccess: async () => undefined,
    },
    logger: {
      reserve: async (inp) => { charges.push(inp.requestMetadata.budgetCharged === true); return `c-${charges.length}`; },
      complete: async (inp) => { if (inp.errorCode === 'DECISION2_HTTP_401') throw new Error('ledger write failed'); },
    },
    fetchImpl: async (_url, init) => {
      const key = new Headers(init?.headers).get('x-goog-api-key');
      if (key === 'dead-key') return new Response('{}', { status: 401 });
      return new Response(JSON.stringify({ answers: { is_trading_activity: { noul: 0.9 }, has_substantive_trading_evidence: { noul: 0.9 } } }), { status: 200 });
    },
  });
  assert.equal(res.ok, true);
  assert.deepEqual(charges, [true, false], 'must NOT refund attemptIndex if complete() failed to release attempt 1');
});

test('GeminiSemanticProvider per-route 401 blocking excludes dead keys across calls, ignores 403, spares shared-org siblings, reports 24h retryAt, and preserves BLOCKED on probe release', async () => {
  resetGeminiUnauthorizedRouteCacheForTests();
  const routes = [
    { id: 'gemini-6', key: 'k-dead-6', orgId: 'slot-6' },
    { id: 'gemini-10', key: 'k-live-10', orgId: 'slot-10' },
  ];
  const persisted: Array<{ scopeKey: string; state: string; reasonCode: string }> = [];
  const calls: string[] = [];

  // HTTP 403 must NOT trigger onRouteUnauthorized (no 24h block).
  await runGeminiRouteFailover(routes, async route => {
    calls.push(route.id);
    if (route.id === 'gemini-6') {
      throw new ProviderCallError('403', 'CREDENTIALS_EXHAUSTED', true, {
        status: 403,
        providerReasons: ['PROVIDER_ROUTE_UNAUTHORIZED'],
        routeScoped: true,
      });
    }
    return route.id;
  }, {
    isRouteBlocked: route => isGeminiRouteUnauthorizedBlocked(route),
    onRouteUnauthorized: route => persistUnauthorizedGeminiRoute(route, routes, {
      recordExhausted: async inp => {
        persisted.push({ scopeKey: inp.scopeKey, state: inp.state, reasonCode: inp.reasonCode });
        return inp.resumeAt;
      },
    }),
  });
  assert.deepEqual(persisted, [], 'HTTP 403 must not persist a 24h BLOCKED row');
  assert.equal(isGeminiRouteUnauthorizedBlocked(routes[0]), false);

  // HTTP 401 immediately blocks gemini-6 and fails over to gemini-10.
  calls.length = 0;
  const first = await runGeminiRouteFailover(routes, async route => {
    calls.push(route.id);
    if (route.id === 'gemini-6') {
      throw new ProviderCallError('401', 'CREDENTIALS_EXHAUSTED', true, {
        status: 401,
        providerReasons: ['PROVIDER_ROUTE_UNAUTHORIZED'],
        routeScoped: true,
      });
    }
    return route.id;
  }, {
    isRouteBlocked: route => isGeminiRouteUnauthorizedBlocked(route),
    onRouteUnauthorized: route => persistUnauthorizedGeminiRoute(route, routes, {
      recordExhausted: async inp => {
        persisted.push({ scopeKey: inp.scopeKey, state: inp.state, reasonCode: inp.reasonCode });
        return inp.resumeAt;
      },
    }),
  });
  assert.equal(first, 'gemini-10');
  assert.deepEqual(calls, ['gemini-6', 'gemini-10']);
  assert.deepEqual(persisted, [{ scopeKey: 'slot-6', state: 'BLOCKED', reasonCode: 'PROVIDER_ROUTE_UNAUTHORIZED' }]);

  // Subsequent call skips gemini-6 immediately without invoking it.
  calls.length = 0;
  const second = await runGeminiRouteFailover(routes, async route => {
    calls.push(route.id);
    return route.id;
  }, {
    isRouteBlocked: route => isGeminiRouteUnauthorizedBlocked(route),
  });
  assert.equal(second, 'gemini-10');
  assert.deepEqual(calls, ['gemini-10']);

  // Pre-blocked route + remaining route failing 401 -> allRoutesUnauthorized includes BOTH orgs.
  const allUnauthErr = await runGeminiRouteFailover(routes, async () => {
    throw new ProviderCallError('401', 'CREDENTIALS_EXHAUSTED', true, {
      status: 401,
      providerReasons: ['PROVIDER_ROUTE_UNAUTHORIZED'],
      routeScoped: true,
    });
  }, {
    isRouteBlocked: route => isGeminiRouteUnauthorizedBlocked(route),
    onRouteUnauthorized: route => { markGeminiRouteUnauthorized(route); },
  }).then(() => null, (e: unknown) => e as { allRoutesUnauthorized?: boolean; unauthorizedOrgs?: string[] });
  assert.equal(allUnauthErr?.allRoutesUnauthorized, true);
  assert.deepEqual((allUnauthErr?.unauthorizedOrgs || []).sort(), ['slot-10', 'slot-6']);

  // Now all routes are blocked ONLY in memory -> retryAt reflects ~24h expiry, not 90s.
  const expectedExpiry = Math.min(
    getGeminiRouteUnauthorizedExpiry(routes[0])!,
    getGeminiRouteUnauthorizedExpiry(routes[1])!,
  );
  const allBlockedErr = await runGeminiRouteFailover(routes, async () => 'never', {
    isRouteBlocked: route => isGeminiRouteUnauthorizedBlocked(route),
  }).then(() => null, (e: unknown) => e as { retryAt?: number; providerReasons?: string[] });
  assert.equal(allBlockedErr?.retryAt, expectedExpiry);
  assert.deepEqual(allBlockedErr?.providerReasons, ['PROVIDER_ROUTE_UNAUTHORIZED']);

  // Recovery clears the in-memory block.
  clearGeminiRouteUnauthorized(routes[0]);
  assert.equal(isGeminiRouteUnauthorizedBlocked(routes[0]), false);

  // Shared-org sibling key: withGeminiProbeLease releases probe without 24h org block on 401.
  let probeBlocked = 0;
  let probeReleased = 0;
  await assert.rejects(() => withGeminiProbeLease('shared-org', 'multilingual-semantic-classification', true, async () => {
    throw new ProviderCallError('401', 'CREDENTIALS_EXHAUSTED', true, {
      status: 401,
      providerReasons: ['PROVIDER_ROUTE_UNAUTHORIZED'],
      routeScoped: true,
    });
  }, {
    isSoleOrgRoute: false,
    acquireProbe: async (scopeKey, operation) => ({ provider: 'gemini', scopeKey, operation, leaseUntil: '2026-12-31T23:02:00Z' }),
    releaseProbe: async () => { probeReleased++; },
    recordExhausted: async (inp) => { probeBlocked++; return inp.resumeAt; },
    recordSuccess: async () => undefined,
  }));
  assert.equal(probeBlocked, 0, 'shared-org 401 probe must not 24h-block healthy sibling');
  assert.equal(probeReleased, 1);

  // releaseProviderCapacityProbe SQL preserves BLOCKED when reason_code='PROVIDER_ROUTE_UNAUTHORIZED'.
  const releaseSql: string[] = [];
  await releaseProviderCapacityProbe(
    { provider: 'gemini', scopeKey: 'slot-6', operation: '*', leaseUntil: '2026-12-31T23:02:00Z' },
    { query: async (sql: string) => { releaseSql.push(sql); return { rows: [], rowCount: 1 }; } },
  );
  assert.match(releaseSql[0], /CASE WHEN reason_code='PROVIDER_ROUTE_UNAUTHORIZED' THEN 'BLOCKED' ELSE 'EXHAUSTED' END/);
});

test('stale in-flight 200 cannot clear a newer 401 block and failover rechecks isRouteBlocked before each attempt', async () => {
  resetDecision2Cooldowns();
  const nowMs = Date.parse('2026-12-31T22:30:00Z');
  const route = { id: 'gemini-1', key: 'race-key', orgId: 'slot-1' };

  // 1. callDecision2: another request marks gemini-1 unauthorized while this request is in flight -> 200 must preserve block.
  const d2Res = await callDecision2({
    text: 'x',
    channelId: 'UCrace',
    checksum: 'chk-race',
    env: { GEMINI_API_KEY: 'race-key' },
    now: () => nowMs,
    capacity: {
      getScopeBlocks: async () => new Map(),
      tryAcquireProbe: async () => null,
      releaseProbe: async () => undefined,
      recordExhausted: async (inp) => inp.resumeAt,
      recordSuccess: async () => undefined,
    },
    logger: { reserve: async () => 'id-race', complete: async () => undefined },
    fetchImpl: async () => {
      markGeminiRouteUnauthorized(route, nowMs + 10);
      return new Response(JSON.stringify({ answers: { is_trading_activity: { noul: 0.9 }, has_substantive_trading_evidence: { noul: 0.9 } } }), { status: 200 });
    },
  });
  assert.equal(d2Res.ok, true);
  assert.equal(isGeminiRouteUnauthorizedBlocked(route, nowMs + 20), true, 'stale decision2 200 must preserve newer 401 block');

  // 1b. Same when another request marks 401 during logger.reserve() (before fetch starts).
  resetDecision2Cooldowns();
  const d2ReserveRace = await callDecision2({
    text: 'x',
    channelId: 'UCrace-res',
    checksum: 'chk-race-res',
    env: { GEMINI_API_KEY: 'race-key' },
    now: () => nowMs,
    capacity: {
      getScopeBlocks: async () => new Map(),
      tryAcquireProbe: async () => null,
      releaseProbe: async () => undefined,
      recordExhausted: async (inp) => inp.resumeAt,
      recordSuccess: async () => undefined,
    },
    logger: {
      reserve: async () => {
        markGeminiRouteUnauthorized(route, nowMs + 5);
        return 'id-race-res';
      },
      complete: async () => undefined,
    },
    fetchImpl: async () => new Response(JSON.stringify({ answers: { is_trading_activity: { noul: 0.9 }, has_substantive_trading_evidence: { noul: 0.9 } } }), { status: 200 }),
  });
  assert.equal(d2ReserveRace.ok, true);
  assert.equal(isGeminiRouteUnauthorizedBlocked(route, nowMs + 20), true, '401 marked during reserve() must survive 200');

  // 1c. 401 marked while tryAcquireProbe() is pending releases the probe and skips reserve/fetch.
  resetGeminiUnauthorizedRouteCacheForTests();
  resetDecision2Cooldowns();
  let probeReleased = 0;
  let reserveCalled = 0;
  let fetchCalled = 0;
  const d2ProbeRace = await callDecision2({
    text: 'x',
    channelId: 'UCrace-probe',
    checksum: 'chk-race-probe',
    env: { GEMINI_API_KEY: 'race-key' },
    now: () => nowMs,
    capacity: {
      getScopeBlocks: async () => new Map([['slot-1', { state: 'BLOCKED', operation: '*', reasonCode: 'PROVIDER_ROUTE_UNAUTHORIZED', resumeAt: nowMs - 1000, probeEligible: true }]]),
      tryAcquireProbe: async (scopeKey, operation) => {
        markGeminiRouteUnauthorized(route, nowMs + 5);
        return { provider: 'gemini', scopeKey, operation, leaseOwner: 'lease-1', leaseUntil: new Date(nowMs + 60_000).toISOString() };
      },
      releaseProbe: async () => { probeReleased += 1; },
      recordExhausted: async (inp) => inp.resumeAt,
      recordSuccess: async () => undefined,
    },
    logger: {
      reserve: async () => { reserveCalled += 1; return 'id-race-probe'; },
      complete: async () => undefined,
    },
    fetchImpl: async () => { fetchCalled += 1; return new Response('{}', { status: 200 }); },
  });
  assert.equal(d2ProbeRace.ok, false);
  assert.equal(probeReleased, 1, 'probe must be released when route becomes 401-blocked during tryAcquireProbe');
  assert.equal(reserveCalled, 0, 'reserve must not run after post-probe 401 block');
  assert.equal(fetchCalled, 0, 'fetch must not run after post-probe 401 block');

  // 2. runGeminiRouteFailover: same generation guard on success + loop-level isRouteBlocked recheck.
  resetGeminiUnauthorizedRouteCacheForTests();
  const r1 = { id: 'gemini-1', key: 'r1-key', orgId: 'org-1' };
  const r2 = { id: 'gemini-2', key: 'r2-key', orgId: 'org-2' };
  const ok = await runGeminiRouteFailover([r1, r2], async r => {
    markGeminiRouteUnauthorized(r, nowMs + 10);
    return r.id;
  }, {
    isRouteBlocked: r => isGeminiRouteUnauthorizedBlocked(r, nowMs + 20),
  });
  assert.equal(ok, 'gemini-1');
  assert.equal(isGeminiRouteUnauthorizedBlocked(r1, nowMs + 20), true, 'stale failover 200 must preserve newer 401 block');

  resetGeminiUnauthorizedRouteCacheForTests();
  const called: string[] = [];
  await assert.rejects(() => runGeminiRouteFailover([r1, r2], async r => {
    called.push(r.id);
    markGeminiRouteUnauthorized(r2, nowMs);
    throw new ProviderCallError('transient', 'TRANSIENT', true);
  }, {
    isRouteBlocked: r => isGeminiRouteUnauthorizedBlocked(r, nowMs),
  }));
  assert.deepEqual(called, ['gemini-1'], 'r2 marked blocked while r1 ran must be skipped on loop recheck');
});



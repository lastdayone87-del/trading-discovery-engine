import assert from 'node:assert/strict';
import { test } from 'node:test';
import { dailyCap, unifiedDailyBudgetExhausted } from './evaluator';
import { callDecision2, resetDecision2Cooldowns } from './decision2';
import { callGlyph, resetGlyphCooldown } from './glyph';
import { formatPgErrorDiagnostics, glmDeferAttemptCount, isTransientGlmFailureReason } from '../channelAdmission/index';
import { safeJsonStringify, safeSliceText, sanitizeLoneSurrogates } from '../channelAdmission/store';

import { runGeminiRouteFailover } from '../evidenceEngine/providers/GeminiSemanticProvider';
import type { GeminiCapacityScopeBlock } from '../providerCapacityState';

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

test('callGlyph reserves with budgetCharged: false so failed calls never charge any budget', async () => {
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
  assert.equal(reserved[0].budgetCharged, false);
  assert.equal(completed[0].outcome, 'ERROR');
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
  for (let n = 0; n < 80; n += 1) {
    let seenRoute = '';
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
      fetchImpl: async () => new Response(JSON.stringify({
        answers: {
          is_trading_activity: { noul: 0.9 },
          has_substantive_trading_evidence: { noul: 0.85 },
        },
      }), { status: 200 }),
    });
    assert.equal(res.ok, true);
    firstRoutes.add(seenRoute);
  }
  assert.ok(firstRoutes.size >= 15, `expected rotation across >=15 of 20 keys, got ${firstRoutes.size}`);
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

  // Lease acquired, transport error -> probe lease MUST be released.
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
      recordExhausted: async (inp) => inp.resumeAt,
      recordSuccess: async () => undefined,
    },
    logger: { reserve: async () => 'id-pr', complete: async () => undefined },
    fetchImpl: async () => { throw new Error('network boom'); },
  });
  assert.equal(failed.ok, false);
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
});

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import {
  peekSemanticCapacityAvailable,
  recordProviderCapacityExhausted,
  recordProviderCapacitySuccess,
  resetProviderCapacityCacheForTests,
} from './providerCapacityState';
import { callDecision2, DECISION_2_OPERATION, resetDecision2Cooldowns } from './unifiedAdmission/decision2';

const VALID_DECISION2_BODY = {
  answers: {
    is_trading_activity: { noul: 0.92 },
    has_substantive_trading_evidence: { noul: 0.88 },
    is_general_news_or_entertainment: { noul: 0.03 },
    is_crypto_project_or_token_promotion: { noul: 0.05 },
    is_make_money_or_generic_business_promotion: { noul: 0.02 },
    is_personal_finance_without_investing_education: { noul: 0.01 },
  },
  usage: { total_input_tokens: 100, total_output_tokens: 20 },
};

test('peekSemanticCapacityAvailable returns true with mixed probe-eligible and future BLOCKED routes, and false when all non-BLOCKED routes hold active PROBING leases', async () => {
  const now = Date.parse('2027-01-01T11:30:00Z');
  const accounts = [
    { provider: 'gemini' as const, scopeKey: 'gemini-project-1' },
    { provider: 'gemini' as const, scopeKey: 'slot-6' },
  ];
  const makeDb = (rows: any[]) => {
    const queries: string[] = [];
    return {
      queries,
      query: async (sql: string) => {
        queries.push(sql);
        return { rows, rowCount: rows.length };
      },
    };
  };

  // Mixed: healthy-after-reset EXHAUSTED row + future-BLOCKED dead key => available (read-only).
  const mixedExhaustedDb = makeDb([
    {
      provider: 'gemini',
      scope_key: 'gemini-project-1',
      operation: '*',
      state: 'EXHAUSTED',
      resume_at: '2027-01-01T08:00:00Z',
      probe_lease_until: null,
      reason_code: 'PROVIDER_QUOTA_DAILY',
    },
    {
      provider: 'gemini',
      scope_key: 'slot-6',
      operation: '*',
      state: 'BLOCKED',
      resume_at: '2027-01-01T21:58:52Z',
      probe_lease_until: null,
      reason_code: 'PROVIDER_ROUTE_UNAUTHORIZED',
    },
  ]);
  assert.equal(await peekSemanticCapacityAvailable(accounts, now, mixedExhaustedDb as any), true);
  assert.ok(mixedExhaustedDb.queries.every(q => !/UPDATE/i.test(q)), 'peek must never write PROBING leases');

  // Mixed: expired PROBING lease + future-BLOCKED dead key => available.
  const mixedExpiredLeaseDb = makeDb([
    {
      provider: 'gemini',
      scope_key: 'gemini-project-1',
      operation: '*',
      state: 'PROBING',
      resume_at: '2027-01-01T08:00:00Z',
      probe_lease_until: '2027-01-01T11:29:00Z',
      reason_code: 'PROVIDER_QUOTA_DAILY',
    },
    {
      provider: 'gemini',
      scope_key: 'slot-6',
      operation: '*',
      state: 'BLOCKED',
      resume_at: '2027-01-01T21:58:52Z',
      probe_lease_until: null,
      reason_code: 'PROVIDER_ROUTE_UNAUTHORIZED',
    },
  ]);
  assert.equal(await peekSemanticCapacityAvailable(accounts, now, mixedExpiredLeaseDb as any), true);

  // All non-BLOCKED routes actively leased + dead key future-BLOCKED => unavailable.
  const activeLeaseDb = makeDb([
    {
      provider: 'gemini',
      scope_key: 'gemini-project-1',
      operation: '*',
      state: 'PROBING',
      resume_at: '2027-01-01T08:00:00Z',
      probe_lease_until: '2027-01-01T11:32:00Z',
      reason_code: 'PROVIDER_QUOTA_DAILY',
    },
    {
      provider: 'gemini',
      scope_key: 'slot-6',
      operation: '*',
      state: 'BLOCKED',
      resume_at: '2027-01-01T21:58:52Z',
      probe_lease_until: null,
      reason_code: 'PROVIDER_ROUTE_UNAUTHORIZED',
    },
  ]);
  assert.equal(await peekSemanticCapacityAvailable(accounts, now, activeLeaseDb as any), false);
});

test('peekSemanticCapacityAvailable respects operation scope and admission passes DECISION_2_OPERATION', async () => {
  const now = Date.parse('2027-01-01T11:30:00Z');
  const seenParams: unknown[][] = [];
  const db = {
    query: async (_sql: string, params?: unknown[]) => {
      seenParams.push(params || []);
      const op = params?.[0];
      const rows = op === 'multilingual-semantic-classification'
        ? [{
          provider: 'gemini',
          scope_key: 'gemini-project-1',
          operation: 'multilingual-semantic-classification',
          state: 'EXHAUSTED',
          resume_at: '2027-01-01T12:00:00Z',
          probe_lease_until: null,
          reason_code: 'RATE_LIMIT',
        }]
        : [];
      return { rows, rowCount: rows.length };
    },
  };
  const accounts = [{ provider: 'gemini' as const, scopeKey: 'gemini-project-1' }];
  assert.equal(await peekSemanticCapacityAvailable(accounts, now, db as any), false);
  assert.equal(await peekSemanticCapacityAvailable(accounts, now, db as any, DECISION_2_OPERATION), true);
  assert.deepEqual(seenParams, [['multilingual-semantic-classification'], [DECISION_2_OPERATION]]);

  const admissionSource = readFileSync(new URL('./channelAdmission/index.ts', import.meta.url), 'utf8');
  assert.match(
    admissionSource,
    /peekSemanticCapacityAvailable\(\s*accounts\s*,\s*Date\.now\(\)\s*,\s*undefined\s*,\s*DECISION_2_OPERATION\s*\)/,
  );

  const queueSource = readFileSync(new URL('./queueManager.ts', import.meta.url), 'utf8');
  assert.doesNotMatch(queueSource, /getSemanticCapacityStatus/);
  assert.doesNotMatch(queueSource, /releaseUnusedCapacityProbe/);
  assert.match(queueSource, /peekSemanticCapacityAvailable\(semanticCapacityAccounts\)/);
});

test('callDecision2 recovers an expired wildcard operation=* route to HEALTHY alongside a future BLOCKED sibling', async () => {
  resetDecision2Cooldowns();
  const nowMs = Date.parse('2027-01-01T11:30:00Z');
  const env: NodeJS.ProcessEnv = {
    GEMINI_API_KEY: 'key-project-1',
    GEMINI_ORG_ID: 'gemini-project-1',
    GEMINI_API_KEY_2: 'key-dead-6',
    GEMINI_ORG_ID_2: 'slot-6',
  };
  const successCalls: Array<{ scopeKey: string; operation: string; probeLeaseUntil: string | null; probeOperation: string | null }> = [];
  const probedScopes: string[] = [];
  const releasedProbes: string[] = [];

  const result = await callDecision2({
    text: 'Trading strategy education channel',
    channelId: 'UCrecover-wildcard',
    checksum: 'chk-recover',
    env,
    now: () => nowMs,
    capacity: {
      getScopeBlocks: async () => new Map([
        ['gemini-project-1', {
          state: 'EXHAUSTED',
          operation: '*',
          resumeAt: nowMs - 3 * 3600_000,
          reasonCode: 'PROVIDER_QUOTA_DAILY',
          probeEligible: true,
        }],
        ['slot-6', {
          state: 'BLOCKED',
          operation: '*',
          resumeAt: nowMs + 10 * 3600_000,
          reasonCode: 'PROVIDER_ROUTE_UNAUTHORIZED',
          probeEligible: false,
        }],
      ]),
      tryAcquireProbe: async (scopeKey) => {
        probedScopes.push(scopeKey);
        return {
          provider: 'gemini',
          scopeKey,
          operation: '*',
          leaseUntil: new Date(nowMs + 120_000).toISOString(),
        };
      },
      releaseProbe: async (probe) => { releasedProbes.push(probe.scopeKey); },
      recordExhausted: async (inp) => inp.resumeAt,
      recordSuccess: async (inp) => {
        successCalls.push({
          scopeKey: inp.scopeKey,
          operation: inp.operation,
          probeLeaseUntil: inp.probeLeaseUntil ?? null,
          probeOperation: inp.probeOperation ?? null,
        });
      },
    },
    logger: { reserve: async () => 'call-recover', complete: async () => undefined },
    fetchImpl: async () => new Response(JSON.stringify(VALID_DECISION2_BODY), { status: 200 }),
  });

  assert.equal(result.ok, true);
  assert.deepEqual(probedScopes, ['gemini-project-1']);
  assert.deepEqual(releasedProbes, []);
  assert.deepEqual(successCalls, [{
    scopeKey: 'gemini-project-1',
    operation: '*',
    probeLeaseUntil: new Date(nowMs + 120_000).toISOString(),
    probeOperation: '*',
  }]);

  // Verify the SQL executed by recordProviderCapacitySuccess clears wildcard PROBING back to HEALTHY.
  resetProviderCapacityCacheForTests();
  const captured: Array<{ sql: string; params: unknown[] }> = [];
  await recordProviderCapacitySuccess(
    {
      provider: 'gemini',
      scopeKey: 'gemini-project-1',
      operation: '*',
      observedAt: nowMs,
      probeLeaseUntil: new Date(nowMs + 120_000).toISOString(),
      probeOperation: '*',
    },
    {
      query: async (sql: string, params?: unknown[]) => {
        captured.push({ sql, params: params || [] });
        return { rows: [{ ok: 1 }], rowCount: 1 };
      },
    } as any,
  );
  assert.equal(captured.length, 1);
  assert.match(captured[0].sql, /state='HEALTHY'/);
  assert.match(captured[0].sql, /probe_lease_until=NULL/);
  assert.equal(captured[0].params[2], '*');
});

test('callDecision2 applies 90-second backoff on non-429/non-401 probe failures instead of releasing with a past resume_at', async () => {
  const nowMs = Date.parse('2027-01-01T11:30:00Z');
  const env: NodeJS.ProcessEnv = {
    GEMINI_API_KEY: 'key-project-1',
    GEMINI_ORG_ID: 'gemini-project-1',
  };

  const cases: Array<{ name: string; fetchImpl: typeof fetch; expectedReason: string }> = [
    {
      name: 'http-500',
      fetchImpl: async () => new Response('server error', { status: 500 }),
      expectedReason: 'DECISION2_HTTP_500',
    },
    {
      name: 'http-403',
      fetchImpl: async () => new Response('forbidden', { status: 403 }),
      expectedReason: 'DECISION2_HTTP_403',
    },
    {
      name: 'http-400',
      fetchImpl: async () => new Response('bad request', { status: 400 }),
      expectedReason: 'DECISION2_HTTP_400',
    },
    {
      name: 'invalid-response',
      fetchImpl: async () => new Response(JSON.stringify({ answers: {} }), { status: 200 }),
      expectedReason: 'DECISION2_INVALID_RESPONSE',
    },
    {
      name: 'timeout-error',
      fetchImpl: async () => {
        const err = new Error('timed out');
        err.name = 'TimeoutError';
        throw err;
      },
      expectedReason: 'DECISION2_TIMEOUT',
    },
    {
      name: 'transport-error',
      fetchImpl: async () => {
        const err = new TypeError('fetch failed');
        throw err;
      },
      expectedReason: 'DECISION2_TRANSPORT:TypeError',
    },
  ];

  for (const tc of cases) {
    resetDecision2Cooldowns();
    const exhaustedCalls: Array<{ scopeKey: string; operation: string; state: string; reasonCode: string; resumeAt: number }> = [];
    let released = 0;

    const outcome = await callDecision2({
      text: 'sample text',
      channelId: `UCprobe-${tc.name}`,
      checksum: `chk-${tc.name}`,
      env,
      now: () => nowMs,
      capacity: {
        getScopeBlocks: async () => new Map([
          ['gemini-project-1', {
            state: 'EXHAUSTED',
            operation: '*',
            resumeAt: nowMs - 60_000,
            reasonCode: 'PROVIDER_QUOTA_DAILY',
            probeEligible: true,
          }],
        ]),
        tryAcquireProbe: async (scopeKey) => ({
          provider: 'gemini',
          scopeKey,
          operation: '*',
          leaseUntil: new Date(nowMs + 120_000).toISOString(),
        }),
        releaseProbe: async () => { released += 1; },
        recordExhausted: async (inp) => {
          exhaustedCalls.push({
            scopeKey: inp.scopeKey,
            operation: inp.operation,
            state: inp.state,
            reasonCode: inp.reasonCode,
            resumeAt: inp.resumeAt,
          });
          return inp.resumeAt;
        },
        recordSuccess: async () => undefined,
      },
      logger: { reserve: async () => `call-${tc.name}`, complete: async () => undefined },
      fetchImpl: tc.fetchImpl,
    });

    assert.equal(outcome.ok, false, tc.name);
    assert.equal(released, 0, `${tc.name} must settle probe via 90s backoff rather than releaseProbe`);
    const expectedCalls = tc.name === 'http-403'
      ? [
        {
          scopeKey: 'gemini-project-1',
          operation: '*',
          state: 'EXHAUSTED',
          reasonCode: 'DECISION2_HTTP_403',
          resumeAt: nowMs + 90_000,
        },
        {
          scopeKey: 'gemini-project-1',
          operation: '*',
          state: 'BLOCKED',
          reasonCode: 'PROVIDER_ROUTE_UNAUTHORIZED',
          resumeAt: nowMs + 24 * 60 * 60_000,
        },
      ]
      : [{
        scopeKey: 'gemini-project-1',
        operation: '*',
        state: 'EXHAUSTED',
        reasonCode: tc.expectedReason,
        resumeAt: nowMs + 90_000,
      }];
    assert.deepEqual(exhaustedCalls, expectedCalls, tc.name);
  }

  // If persisting the 90s backoff fails, releaseProbe still runs in finally.
  resetDecision2Cooldowns();
  let fallbackReleased = 0;
  await callDecision2({
    text: 'sample text',
    channelId: 'UCprobe-backoff-write-fail',
    checksum: 'chk-backoff-write-fail',
    env,
    now: () => nowMs,
    capacity: {
      getScopeBlocks: async () => new Map([
        ['gemini-project-1', {
          state: 'EXHAUSTED',
          operation: '*',
          resumeAt: nowMs - 60_000,
          reasonCode: 'PROVIDER_QUOTA_DAILY',
          probeEligible: true,
        }],
      ]),
      tryAcquireProbe: async (scopeKey) => ({
        provider: 'gemini',
        scopeKey,
        operation: '*',
        leaseUntil: new Date(nowMs + 120_000).toISOString(),
      }),
      releaseProbe: async () => { fallbackReleased += 1; },
      recordExhausted: async () => { throw new Error('db write failed'); },
      recordSuccess: async () => undefined,
    },
    logger: { reserve: async () => 'call-write-fail', complete: async () => undefined },
    fetchImpl: async () => new Response('server error', { status: 500 }),
  });
  assert.equal(fallbackReleased, 1, 'finally must release the lease when backoff write fails');
});

test('callDecision2 skips 90s backoff and releases probe on shared-org 401, and backs off 90s (not 24h) on non-unanimous 403', async () => {
  const nowMs = Date.parse('2027-01-01T11:30:00Z');

  // Shared-org 401: must skip backoffHeldProbe and release lease in finally so sibling can run.
  resetDecision2Cooldowns();
  const sharedEnv: NodeJS.ProcessEnv = {
    GEMINI_API_KEY: 'dead-shared-key',
    GEMINI_ORG_ID: 'shared-org',
    GEMINI_API_KEY_2: 'live-shared-key',
    GEMINI_ORG_ID_2: 'shared-org',
  };
  const sharedExhausted: unknown[] = [];
  let sharedReleased = 0;
  let sharedFetchCount = 0;
  const sharedRes = await callDecision2({
    text: 'trading channel',
    channelId: 'UCshared-401',
    checksum: 'chk-shared-401',
    env: sharedEnv,
    now: () => nowMs,
    capacity: {
      getScopeBlocks: async () => new Map([
        ['shared-org', {
          state: 'EXHAUSTED',
          operation: '*',
          resumeAt: nowMs - 60_000,
          reasonCode: 'PROVIDER_QUOTA_DAILY',
          probeEligible: true,
        }],
      ]),
      tryAcquireProbe: async (scopeKey) => ({
        provider: 'gemini',
        scopeKey,
        operation: '*',
        leaseUntil: new Date(nowMs + 120_000).toISOString(),
      }),
      releaseProbe: async () => { sharedReleased += 1; },
      recordExhausted: async (inp) => { sharedExhausted.push(inp); return inp.resumeAt; },
      recordSuccess: async () => undefined,
    },
    logger: { reserve: async () => `call-shared-${sharedFetchCount}`, complete: async () => undefined },
    fetchImpl: async () => {
      sharedFetchCount += 1;
      return new Response('{}', { status: 401 });
    },
  });
  assert.equal(sharedRes.ok, false);
  assert.equal(sharedReleased, 2, 'each shared-org 401 attempt must release the probe in finally without calling 90s backoff');
  // Unanimous 401 across both keys in shared-org still persists 24h BLOCKED at end of loop (not 90s EXHAUSTED).
  assert.equal(sharedExhausted.length, 1);
  assert.equal((sharedExhausted[0] as any).state, 'BLOCKED');
  assert.equal((sharedExhausted[0] as any).reasonCode, 'PROVIDER_ROUTE_UNAUTHORIZED');

  // Non-unanimous 403 alongside healthy sibling returning 200: 90s EXHAUSTED backoff only, no 24h BLOCKED.
  resetDecision2Cooldowns();
  const mixedEnv: NodeJS.ProcessEnv = {
    GEMINI_API_KEY: 'key-a',
    GEMINI_ORG_ID: 'org-a',
    GEMINI_API_KEY_2: 'key-b',
    GEMINI_ORG_ID_2: 'org-b',
  };
  const mixedExhausted: Array<{ scopeKey: string; state: string; reasonCode: string; resumeAt: number }> = [];
  let mixedAttempt = 0;
  let mixedReleased = 0;
  const mixedRes = await callDecision2({
    text: 'trading channel',
    channelId: 'UCmixed-403-200',
    checksum: 'chk-mixed-403',
    env: mixedEnv,
    now: () => nowMs,
    capacity: {
      getScopeBlocks: async () => new Map([
        ['org-a', {
          state: 'EXHAUSTED',
          operation: '*',
          resumeAt: nowMs - 60_000,
          reasonCode: 'PROVIDER_QUOTA_DAILY',
          probeEligible: true,
        }],
        ['org-b', {
          state: 'EXHAUSTED',
          operation: '*',
          resumeAt: nowMs - 60_000,
          reasonCode: 'PROVIDER_QUOTA_DAILY',
          probeEligible: true,
        }],
      ]),
      tryAcquireProbe: async (scopeKey) => ({
        provider: 'gemini',
        scopeKey,
        operation: '*',
        leaseUntil: new Date(nowMs + 120_000).toISOString(),
      }),
      releaseProbe: async () => { mixedReleased += 1; },
      recordExhausted: async (inp) => {
        mixedExhausted.push({ scopeKey: inp.scopeKey, state: inp.state, reasonCode: inp.reasonCode, resumeAt: inp.resumeAt });
        return inp.resumeAt;
      },
      recordSuccess: async () => undefined,
    },
    logger: { reserve: async () => `call-mixed-${mixedAttempt}`, complete: async () => undefined },
    fetchImpl: async () => {
      mixedAttempt += 1;
      if (mixedAttempt === 1) return new Response('forbidden', { status: 403 });
      return new Response(JSON.stringify(VALID_DECISION2_BODY), { status: 200 });
    },
  });
  assert.equal(mixedRes.ok, true);
  assert.equal(mixedReleased, 0);
  assert.equal(mixedExhausted.length, 1);
  assert.equal(mixedExhausted[0].state, 'EXHAUSTED');
  assert.equal(mixedExhausted[0].reasonCode, 'DECISION2_HTTP_403');
  assert.equal(mixedExhausted[0].resumeAt, nowMs + 90_000);
});

test('recordProviderCapacityExhausted SQL preserves BLOCKED, PROVIDER_ROUTE_UNAUTHORIZED, and longer or null resume_at', async () => {
  resetProviderCapacityCacheForTests();
  const captured: Array<{ sql: string; params: unknown[] }> = [];
  const resumeAt = Date.parse('2027-01-01T11:31:30Z');
  await recordProviderCapacityExhausted(
    {
      provider: 'gemini',
      scopeKey: 'slot-6',
      operation: '*',
      state: 'EXHAUSTED',
      reasonCode: 'DECISION2_HTTP_500',
      resumeAt,
    },
    {
      query: async (sql: string, params?: unknown[]) => {
        captured.push({ sql, params: params || [] });
        return { rows: [{ resume_at: '2027-01-01T21:58:52Z' }], rowCount: 1 };
      },
    } as any,
  );
  assert.equal(captured.length, 1);
  const { sql } = captured[0];
  assert.match(sql, /provider_capacity_state\.state='BLOCKED'[\s\S]*provider_capacity_state\.state='PROBING' AND provider_capacity_state\.reason_code='PROVIDER_ROUTE_UNAUTHORIZED'[\s\S]*THEN 'BLOCKED'/);
  assert.match(sql, /reason_code=CASE[\s\S]*provider_capacity_state\.state='BLOCKED'[\s\S]*excluded\.state<>'BLOCKED'[\s\S]*THEN provider_capacity_state\.reason_code[\s\S]*provider_capacity_state\.state='PROBING'[\s\S]*provider_capacity_state\.reason_code='PROVIDER_ROUTE_UNAUTHORIZED'[\s\S]*ELSE excluded\.reason_code/);
  assert.match(sql, /resume_at=CASE[\s\S]*provider_capacity_state\.state='BLOCKED'[\s\S]*excluded\.state<>'BLOCKED'[\s\S]*provider_capacity_state\.resume_at IS NULL OR excluded\.resume_at IS NULL[\s\S]*THEN provider_capacity_state\.resume_at[\s\S]*provider_capacity_state\.state IN \('EXHAUSTED','BLOCKED'\)[\s\S]*provider_capacity_state\.resume_at > excluded\.resume_at[\s\S]*THEN provider_capacity_state\.resume_at/);
});

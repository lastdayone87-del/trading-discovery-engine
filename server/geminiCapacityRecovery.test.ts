import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import {
  peekSemanticCapacityAvailable,
  peekSemanticCapacityAvailableCached,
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

test('peekSemanticCapacityAvailableCached coalesces concurrent reads and caches within TTL without caching errors', async () => {
  resetProviderCapacityCacheForTests();
  const accounts = [{ provider: 'gemini' as const, scopeKey: 'gemini-project-1' }];
  const now = Date.parse('2027-01-01T11:30:00Z');
  let calls = 0;
  const db = {
    query: async () => {
      calls += 1;
      await new Promise(resolve => setTimeout(resolve, 10));
      return { rows: [], rowCount: 0 };
    },
  };
  const [a, b] = await Promise.all([
    peekSemanticCapacityAvailableCached(accounts, now, db as any),
    peekSemanticCapacityAvailableCached(accounts, now, db as any),
  ]);
  assert.equal(a, true);
  assert.equal(b, true);
  assert.equal(calls, 1, 'concurrent peeks must coalesce into one query');

  // Within 2s TTL: cached.
  assert.equal(await peekSemanticCapacityAvailableCached(accounts, now + 500, db as any), true);
  assert.equal(calls, 1);

  // Past 2s TTL: refreshes.
  assert.equal(await peekSemanticCapacityAvailableCached(accounts, now + 2_500, db as any), true);
  assert.equal(calls, 2);

  // Errors propagate and are not cached.
  resetProviderCapacityCacheForTests();
  let errCalls = 0;
  const failingDb = {
    query: async () => {
      errCalls += 1;
      throw new Error('db blip');
    },
  };
  await assert.rejects(peekSemanticCapacityAvailableCached(accounts, now, failingDb as any), /db blip/);
  await assert.rejects(peekSemanticCapacityAvailableCached(accounts, now + 100, failingDb as any), /db blip/);
  assert.equal(errCalls, 2);
});

test('peekSemanticCapacityAvailable respects operation scope, admission passes DECISION_2_OPERATION, and queueManager uses cached peek', async () => {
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
  assert.match(queueSource, /peekSemanticCapacityAvailableCached\(semanticCapacityAccounts\)/);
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
      settleProbeExhausted: async () => true,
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

test('callDecision2 settles lease-checked 90s backoff for 5xx/timeout/transport, releases cleanly for 400/invalid-response, and falls back to releaseProbe if lease lost', async () => {
  const nowMs = Date.parse('2027-01-01T11:30:00Z');
  const env: NodeJS.ProcessEnv = {
    GEMINI_API_KEY: 'key-project-1',
    GEMINI_ORG_ID: 'gemini-project-1',
  };
  const leaseUntil = new Date(nowMs + 120_000).toISOString();

  // Backoff cases (provider/transport failures).
  const backoffCases: Array<{ name: string; fetchImpl: typeof fetch; expectedReason: string }> = [
    { name: 'http-500', fetchImpl: async () => new Response('server error', { status: 500 }), expectedReason: 'DECISION2_HTTP_500' },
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
        throw new TypeError('fetch failed');
      },
      expectedReason: 'DECISION2_TRANSPORT:TypeError',
    },
  ];
  for (const tc of backoffCases) {
    resetDecision2Cooldowns();
    const settledCalls: Array<{ leaseUntil: string; scopeKey: string; operation: string; reasonCode: string; resumeAt: number }> = [];
    let released = 0;
    const outcome = await callDecision2({
      text: 'sample text',
      channelId: `UCprobe-${tc.name}`,
      checksum: `chk-${tc.name}`,
      env,
      now: () => nowMs,
      capacity: {
        getScopeBlocks: async () => new Map([
          ['gemini-project-1', { state: 'EXHAUSTED', operation: '*', resumeAt: nowMs - 60_000, reasonCode: 'PROVIDER_QUOTA_DAILY', probeEligible: true }],
        ]),
        tryAcquireProbe: async (scopeKey) => ({ provider: 'gemini', scopeKey, operation: '*', leaseUntil }),
        releaseProbe: async () => { released += 1; },
        settleProbeExhausted: async (probe, inp) => {
          settledCalls.push({ leaseUntil: probe.leaseUntil, scopeKey: probe.scopeKey, operation: probe.operation, reasonCode: inp.reasonCode, resumeAt: inp.resumeAt });
          return true;
        },
        recordExhausted: async (inp) => inp.resumeAt,
        recordSuccess: async () => undefined,
      },
      logger: { reserve: async () => `call-${tc.name}`, complete: async () => undefined },
      fetchImpl: tc.fetchImpl,
    });
    assert.equal(outcome.ok, false, tc.name);
    assert.equal(released, 0, `${tc.name} must settle via lease-checked backoff`);
    assert.deepEqual(settledCalls, [{
      leaseUntil,
      scopeKey: 'gemini-project-1',
      operation: '*',
      reasonCode: tc.expectedReason,
      resumeAt: nowMs + 90_000,
    }], tc.name);
  }

  // Non-capacity payload/response defects (HTTP 400 & invalid response) release cleanly without parking org.
  for (const tc of [
    { name: 'http-400', fetchImpl: async () => new Response('bad request', { status: 400 }) },
    { name: 'invalid-response', fetchImpl: async () => new Response(JSON.stringify({ answers: {} }), { status: 200 }) },
  ]) {
    resetDecision2Cooldowns();
    let settled = 0;
    let released = 0;
    await callDecision2({
      text: 'sample text',
      channelId: `UCprobe-${tc.name}`,
      checksum: `chk-${tc.name}`,
      env,
      now: () => nowMs,
      capacity: {
        getScopeBlocks: async () => new Map([
          ['gemini-project-1', { state: 'EXHAUSTED', operation: '*', resumeAt: nowMs - 60_000, reasonCode: 'PROVIDER_QUOTA_DAILY', probeEligible: true }],
        ]),
        tryAcquireProbe: async (scopeKey) => ({ provider: 'gemini', scopeKey, operation: '*', leaseUntil }),
        releaseProbe: async () => { released += 1; },
        settleProbeExhausted: async () => { settled += 1; return true; },
        recordExhausted: async (inp) => inp.resumeAt,
        recordSuccess: async () => undefined,
      },
      logger: { reserve: async () => `call-${tc.name}`, complete: async () => undefined },
      fetchImpl: tc.fetchImpl,
    });
    assert.equal(settled, 0, `${tc.name} must not back off the org`);
    assert.equal(released, 1, `${tc.name} must release probe cleanly`);
  }

  // Sole-org HTTP 403 escalates to unanimous 24h BLOCKED (no 90s EXHAUSTED backoff).
  resetDecision2Cooldowns();
  const authBlocked: Array<{ state: string; reasonCode: string; resumeAt: number }> = [];
  let settled403 = 0;
  let released403 = 0;
  await callDecision2({
    text: 'sample text',
    channelId: 'UCprobe-sole-403',
    checksum: 'chk-sole-403',
    env,
    now: () => nowMs,
    capacity: {
      getScopeBlocks: async () => new Map([
        ['gemini-project-1', { state: 'EXHAUSTED', operation: '*', resumeAt: nowMs - 60_000, reasonCode: 'PROVIDER_QUOTA_DAILY', probeEligible: true }],
      ]),
      tryAcquireProbe: async (scopeKey) => ({ provider: 'gemini', scopeKey, operation: '*', leaseUntil }),
      releaseProbe: async () => { released403 += 1; },
      settleProbeExhausted: async () => { settled403 += 1; return true; },
      recordExhausted: async (inp) => {
        authBlocked.push({ state: inp.state, reasonCode: inp.reasonCode, resumeAt: inp.resumeAt });
        return inp.resumeAt;
      },
      recordSuccess: async () => undefined,
    },
    logger: { reserve: async () => 'call-sole-403', complete: async () => undefined },
    fetchImpl: async () => new Response('forbidden', { status: 403 }),
  });
  assert.equal(settled403, 0);
  assert.equal(released403, 0);
  assert.deepEqual(authBlocked, [{ state: 'BLOCKED', reasonCode: 'PROVIDER_ROUTE_UNAUTHORIZED', resumeAt: nowMs + 24 * 60 * 60_000 }]);

  // If settleProbeExhausted returns false (lease expired/replaced), releaseProbe still runs as backstop.
  resetDecision2Cooldowns();
  let fallbackReleased = 0;
  await callDecision2({
    text: 'sample text',
    channelId: 'UCprobe-lease-lost',
    checksum: 'chk-lease-lost',
    env,
    now: () => nowMs,
    capacity: {
      getScopeBlocks: async () => new Map([
        ['gemini-project-1', { state: 'EXHAUSTED', operation: '*', resumeAt: nowMs - 60_000, reasonCode: 'PROVIDER_QUOTA_DAILY', probeEligible: true }],
      ]),
      tryAcquireProbe: async (scopeKey) => ({ provider: 'gemini', scopeKey, operation: '*', leaseUntil }),
      releaseProbe: async () => { fallbackReleased += 1; },
      settleProbeExhausted: async () => false,
      recordExhausted: async (inp) => inp.resumeAt,
      recordSuccess: async () => undefined,
    },
    logger: { reserve: async () => 'call-lease-lost', complete: async () => undefined },
    fetchImpl: async () => new Response('server error', { status: 500 }),
  });
  assert.equal(fallbackReleased, 1);
});

test('callDecision2 keeps exclusive probe lease across shared-org siblings so healthy sibling recovers on 401, 403, or 500 with zero backoff', async () => {
  const nowMs = Date.parse('2027-01-01T11:30:00Z');
  const sharedEnv: NodeJS.ProcessEnv = {
    GEMINI_API_KEY: 'key-1',
    GEMINI_ORG_ID: 'shared-org',
    GEMINI_API_KEY_2: 'key-2',
    GEMINI_ORG_ID_2: 'shared-org',
  };

  for (const firstStatus of [401, 403, 500]) {
    resetDecision2Cooldowns();
    let acquireCalls = 0;
    let settled = 0;
    let released = 0;
    let exhausted = 0;
    let succeeded = 0;
    let attempt = 0;
    const res = await callDecision2({
      text: 'trading channel',
      channelId: `UCshared-recover-${firstStatus}`,
      checksum: `chk-shared-${firstStatus}`,
      env: sharedEnv,
      now: () => nowMs,
      capacity: {
        getScopeBlocks: async () => new Map([
          ['shared-org', { state: 'EXHAUSTED', operation: '*', resumeAt: nowMs - 60_000, reasonCode: 'PROVIDER_QUOTA_DAILY', probeEligible: true }],
        ]),
        tryAcquireProbe: async (scopeKey) => {
          acquireCalls += 1;
          return { provider: 'gemini', scopeKey, operation: '*', leaseUntil: new Date(nowMs + 120_000).toISOString() };
        },
        releaseProbe: async () => { released += 1; },
        settleProbeExhausted: async () => { settled += 1; return true; },
        recordExhausted: async (inp) => { exhausted += 1; return inp.resumeAt; },
        recordSuccess: async () => { succeeded += 1; },
      },
      logger: { reserve: async () => `call-${firstStatus}-${attempt}`, complete: async () => undefined },
      fetchImpl: async () => {
        attempt += 1;
        if (attempt === 1) return new Response('fail', { status: firstStatus });
        return new Response(JSON.stringify(VALID_DECISION2_BODY), { status: 200 });
      },
    });
    assert.equal(res.ok, true, `status ${firstStatus} must fail over to healthy sibling`);
    assert.equal(acquireCalls, 1, `status ${firstStatus} must reuse one exclusive org probe lease across siblings`);
    assert.equal(settled, 0, `status ${firstStatus} must not back off org when sibling succeeds`);
    assert.equal(exhausted, 0, `status ${firstStatus} must not block org when sibling succeeds`);
    assert.equal(released, 0, `status ${firstStatus} must settle probe healthy via recordSuccess`);
    assert.equal(succeeded, 1);
  }

  // Non-unanimous cross-org 403 (org A returns 403, org B returns 200): org A gets lease-checked 90s backoff.
  resetDecision2Cooldowns();
  const crossEnv: NodeJS.ProcessEnv = {
    GEMINI_API_KEY: 'key-a',
    GEMINI_ORG_ID: 'org-a',
    GEMINI_API_KEY_2: 'key-b',
    GEMINI_ORG_ID_2: 'org-b',
  };
  const crossSettled: Array<{ scopeKey: string; reasonCode: string; resumeAt: number }> = [];
  let crossAttempt = 0;
  let crossReleased = 0;
  const crossRes = await callDecision2({
    text: 'trading channel',
    channelId: 'UCcross-403-200',
    checksum: 'chk-cross-403',
    env: crossEnv,
    now: () => nowMs,
    capacity: {
      getScopeBlocks: async () => new Map([
        ['org-a', { state: 'EXHAUSTED', operation: '*', resumeAt: nowMs - 60_000, reasonCode: 'PROVIDER_QUOTA_DAILY', probeEligible: true }],
        ['org-b', { state: 'EXHAUSTED', operation: '*', resumeAt: nowMs - 60_000, reasonCode: 'PROVIDER_QUOTA_DAILY', probeEligible: true }],
      ]),
      tryAcquireProbe: async (scopeKey) => ({ provider: 'gemini', scopeKey, operation: '*', leaseUntil: new Date(nowMs + 120_000).toISOString() }),
      releaseProbe: async () => { crossReleased += 1; },
      settleProbeExhausted: async (probe, inp) => {
        crossSettled.push({ scopeKey: probe.scopeKey, reasonCode: inp.reasonCode, resumeAt: inp.resumeAt });
        return true;
      },
      recordExhausted: async (inp) => inp.resumeAt,
      recordSuccess: async () => undefined,
    },
    logger: { reserve: async () => `call-cross-${crossAttempt}`, complete: async () => undefined },
    fetchImpl: async () => {
      crossAttempt += 1;
      if (crossAttempt === 1) return new Response('forbidden', { status: 403 });
      return new Response(JSON.stringify(VALID_DECISION2_BODY), { status: 200 });
    },
  });
  assert.equal(crossRes.ok, true);
  assert.equal(crossReleased, 0);
  assert.equal(crossSettled.length, 1);
  assert.equal(crossSettled[0].reasonCode, 'DECISION2_HTTP_403');
  assert.equal(crossSettled[0].resumeAt, nowMs + 90_000);
});

test('recordProviderCapacityExhausted SQL preserves BLOCKED, PROVIDER_ROUTE_UNAUTHORIZED, permanent NULL, and PROBING unauthorized reset time', async () => {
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
  assert.match(sql, /reason_code=CASE[\s\S]*provider_capacity_state\.state='BLOCKED'[\s\S]*excluded\.state<>'BLOCKED'[\s\S]*THEN provider_capacity_state\.reason_code/);
  assert.match(sql, /resume_at=CASE[\s\S]*provider_capacity_state\.state='BLOCKED'[\s\S]*provider_capacity_state\.resume_at IS NULL[\s\S]*THEN NULL[\s\S]*provider_capacity_state\.state='PROBING' AND provider_capacity_state\.reason_code='PROVIDER_ROUTE_UNAUTHORIZED'/);
});

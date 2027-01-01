import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { classifyAdmissionRoute } from './admissionRouting';
import { FORM_HOSTS } from './acquisitionRelevance';
import {
  classifyLedgerRowPolicy,
  completeCommunityWorkSlice,
  materializeCommunityWorkForChannel,
  readRelevanceEnforcementEnabled,
  retireUnusableCommunityWork,
} from './communityAcquisitionWorkStore';
import { siteInspectionCoversRequest, type CachedSiteInspection } from './siteInspectionCache';
import {
  parseReconcileLimit,
  runLedgerAdmissionRoutingReconciliation,
  toCachedInspection,
  writeOutputAndExit,
} from '../scripts/reconcileLedgerAdmissionRouting';

function cachedInspection(overrides: Partial<CachedSiteInspection> = {}): CachedSiteInspection {
  return {
    siteIdentity: 'example.com',
    identityTier: 'A',
    canonicalUrl: 'https://example.com/',
    finalUrl: 'https://example.com/',
    outcome: 'INSPECTED_NO_MATCH',
    retryable: false,
    httpStatus: 200,
    failureClass: '',
    detail: 'clean inspection',
    payloadChecksum: 'abc',
    candidates: [],
    observations: [],
    renderedCovered: true,
    lastObservedAt: new Date().toISOString(),
    sourceChannelId: 'UCother',
    claimStatus: 'NONE',
    ...overrides,
  };
}

test('admission routing protects legitimate destinations and classifies auth/checkout/forms as STATIC_ONLY', () => {
  // Social profiles: STATIC_ONLY (never rejected so static invite extraction works).
  for (const url of [
    'https://www.instagram.com/some_trader',
    'https://www.tiktok.com/@some_trader',
    'https://x.com/some_trader',
    'https://twitter.com/some_trader',
  ]) {
    assert.equal(classifyAdmissionRoute({ url }).route, 'STATIC_ONLY', url);
  }

  // Auth and SSO: STATIC_ONLY even on broker hosts.
  for (const url of [
    'https://sso.ftmo.com/auth/realms/FTMO-Global/login-actions/authenticate',
    'https://accounts.binance.com/en/register?ref=ABC',
    'https://bookmap.com/members/login',
    'https://example.com/signin',
    'https://auth.example.com/',
  ]) {
    const decision = classifyAdmissionRoute({ url });
    assert.equal(decision.route, 'STATIC_ONLY', url);
    assert.equal(decision.reason, 'auth-sso:static-only', url);
  }

  // PayPal and payment/checkout URLs: STATIC_ONLY even on Whop.
  for (const url of [
    'https://www.paypal.com/cgi-bin/webscr?cmd=_s-xclick&hosted_button_id=XYZ',
    'https://checkout.stripe.com/c/pay/cs_test',
    'https://whop.com/checkout/plan_rDkgaqeUjfpsa',
    'https://premium.example.com/checkout?code=EXPRESS1',
    'https://app.example.com/billing',
  ]) {
    const decision = classifyAdmissionRoute({ url });
    assert.equal(decision.route, 'STATIC_ONLY', url);
    assert.equal(decision.reason, 'payment-checkout:static-only', url);
  }

  // Forms: STATIC_ONLY (never blanket-rejected).
  for (const url of [
    'https://forms.gle/Q8dybCYPyTHjH1w49',
    'https://docs.google.com/forms/d/e/1FAIpQLSd/viewform',
    'https://creator.typeform.com/to/abc123',
  ]) {
    const decision = classifyAdmissionRoute({ url });
    assert.equal(decision.route, 'STATIC_ONLY', url);
    assert.equal(decision.reason, 'form-surface:static-only', url);
  }

  // Amazon short links: STATIC_ONLY (redirect resolution preserved). Custom stores: BROWSER_ELIGIBLE.
  assert.equal(classifyAdmissionRoute({ url: 'https://amzn.to/4xwDpPE' }).route, 'STATIC_ONLY');
  assert.equal(classifyAdmissionRoute({ url: 'https://ss7trader.com/shop/pro-thunder-v10' }).route, 'BROWSER_ELIGIBLE');
  assert.equal(classifyAdmissionRoute({ url: 'https://memberforex.com/store/gtr' }).route, 'BROWSER_ELIGIBLE');

  // Support and helpdesk pages remain BROWSER_ELIGIBLE (2.69% FOUND in prod).
  assert.equal(classifyAdmissionRoute({ url: 'https://support.flowbots.ninja/hc/en-us/articles/123' }).route, 'BROWSER_ELIGIBLE');
  assert.equal(classifyAdmissionRoute({ url: 'https://help.thebettertraders.com/hc/en-us' }).route, 'BROWSER_ELIGIBLE');

  // TradingView scripts/profiles, Whop community, Patreon, Skool, Circle, unknown custom domains remain BROWSER_ELIGIBLE.
  for (const url of [
    'https://www.tradingview.com/u/TraderHandle/',
    'https://www.tradingview.com/script/AbCdEf12-My-Indicator/',
    'https://whop.com/my-trading-community',
    'https://www.patreon.com/traderclub',
    'https://www.skool.com/my-trading-group',
    'https://mygroup.circle.so/c/general',
    'https://unknown-custom-trader.example/community',
    'https://unknown-custom-trader.example/',
    'https://creator.example/authors/jane', // must not false-match /auth
  ]) {
    assert.equal(classifyAdmissionRoute({ url }).route, 'BROWSER_ELIGIBLE', url);
  }
});

test('classifyLedgerRowPolicy enforces static-once, transient preservation, and cross-channel reuse', () => {
  // Clearly unrelated -> RESOLVE ADMISSION_REJECTED (when relevance_enforcement_enabled=true).
  const unrelated = classifyLedgerRowPolicy({
    url: 'https://open.spotify.com/show/abc',
    neverExecuted: true,
    lastOutcome: 'ACQUISITION_FAILED',
    lastFailureClass: 'TIMEOUT',
    relevanceEnforcementEnabled: true,
  });
  assert.equal(unrelated.action, 'RESOLVE');
  assert.equal(unrelated.terminalReason, 'ADMISSION_REJECTED');

  // Direct Discord invite stays claimable even if otherwise unrelated.
  const invite = classifyLedgerRowPolicy({
    url: 'https://discord.gg/RealInvite',
    neverExecuted: true,
  });
  assert.equal(invite.action, 'KEEP_PENDING');

  // Social with browser failure AND static evidence -> RESOLVE STATIC_ONLY_NO_RETRY.
  const socialDone = classifyLedgerRowPolicy({
    url: 'https://www.instagram.com/trader',
    neverExecuted: false,
    lastOutcome: 'ACQUISITION_FAILED',
    lastFailureClass: 'RENDERED_FALLBACK_SATURATED',
    terminalEvidence: { directProcessed: true },
  });
  assert.equal(socialDone.action, 'RESOLVE');
  assert.equal(socialDone.terminalReason, 'STATIC_ONLY_NO_RETRY');

  // Social with browser failure and NO static evidence -> KEEP_PENDING for one final static inspection.
  const socialUnseen = classifyLedgerRowPolicy({
    url: 'https://www.instagram.com/trader',
    neverExecuted: true,
    lastOutcome: 'ACQUISITION_FAILED',
    lastFailureClass: 'RENDERED_FALLBACK_SATURATED',
    terminalEvidence: { directProcessed: false, processed: false },
  });
  assert.equal(socialUnseen.action, 'KEEP_PENDING');
  assert.equal(socialUnseen.eligibleForFinalStaticPass, true);

  // Social with completed INSPECTED_NO_MATCH -> RESOLVE STATIC_ONLY_NO_MATCH.
  const socialCleanMiss = classifyLedgerRowPolicy({
    url: 'https://x.com/trader',
    neverExecuted: false,
    lastOutcome: 'INSPECTED_NO_MATCH',
    terminalEvidence: { directProcessed: true, staticPageInspected: true },
  });
  assert.equal(socialCleanMiss.action, 'RESOLVE');
  assert.equal(socialCleanMiss.terminalReason, 'STATIC_ONLY_NO_MATCH');

  // Transient network/rate-limit failure stays retryable.
  for (const failureClass of ['TIMEOUT', 'NETWORK_FAILURE', 'RATE_LIMIT', 'DNS_TIMEOUT']) {
    const transient = classifyLedgerRowPolicy({
      url: 'https://sso.ftmo.com/auth/realms/FTMO-Global/login-actions/authenticate',
      neverExecuted: false,
      lastOutcome: 'ACQUISITION_FAILED',
      lastFailureClass: failureClass,
    });
    assert.equal(transient.action, 'KEEP_PENDING', failureClass);
    assert.equal(transient.eligibleForFinalStaticPass, true, failureClass);
  }

  // Eligible destinations are never resolved by policy alone.
  for (const url of [
    'https://www.tradingview.com/u/Trader/',
    'https://whop.com/trading-club',
    'https://support.example.com/hc/en-us/articles/1',
    'https://custom-trader.example/',
  ]) {
    const kept = classifyLedgerRowPolicy({
      url,
      neverExecuted: false,
      lastOutcome: 'ACQUISITION_FAILED',
      lastFailureClass: 'RENDERED_FALLBACK_SATURATED',
    });
    assert.equal(kept.action, 'KEEP_PENDING', url);
  }

  // Cross-channel reusable rendered clean no-match resolves cleanly.
  const reused = classifyLedgerRowPolicy({
    url: 'https://custom-trader.example/',
    neverExecuted: true,
    siteInspection: cachedInspection({
      siteIdentity: 'custom-trader.example',
      canonicalUrl: 'https://custom-trader.example/',
      finalUrl: 'https://custom-trader.example/',
      outcome: 'INSPECTED_NO_MATCH',
      renderedCovered: true,
      retryable: false,
    }),
  });
  assert.equal(reused.action, 'RESOLVE');
  assert.equal(reused.terminalReason, 'CROSS_CHANNEL_NO_MATCH');

  // Static-only cached no-match must NOT close a BROWSER_ELIGIBLE domain.
  const staticOnlyCache = classifyLedgerRowPolicy({
    url: 'https://custom-trader.example/',
    neverExecuted: true,
    siteInspection: cachedInspection({
      siteIdentity: 'custom-trader.example',
      canonicalUrl: 'https://custom-trader.example/',
      finalUrl: 'https://custom-trader.example/',
      outcome: 'INSPECTED_NO_MATCH',
      renderedCovered: false,
      retryable: false,
    }),
  });
  assert.equal(staticOnlyCache.action, 'KEEP_PENDING');
});

test('materializeCommunityWorkForChannel prevents unrelated and exhausted static-only rows from entering PENDING', async () => {
  const inserted: any[] = [];
  const db = {
    async query(sql: string, params?: unknown[]) {
      if (sql.includes('FROM external_acquisition_observations')) {
        return {
          rows: [
            {
              id: '1',
              channel_id: 'UC-mat',
              requested_url: 'https://github.com/org/repo',
              outcome: 'ACQUISITION_FAILED',
              retryable: true,
              failure_class: 'TIMEOUT',
              observed_at: '2026-12-01T00:00:00.000Z',
              provenance: { surface: 'CREATOR_WEBSITES', required: true },
            },
            {
              id: '2',
              channel_id: 'UC-mat',
              requested_url: 'https://whop.com/checkout/plan_123',
              outcome: 'ACQUISITION_FAILED',
              retryable: true,
              failure_class: 'RENDERED_FALLBACK_SATURATED',
              observed_at: '2026-12-01T00:01:00.000Z',
              provenance: { surface: 'CREATOR_WEBSITES', required: true, crawlerTelemetry: { mode: 'STATIC', pagesInspected: 1 } },
            },
            {
              id: '3',
              channel_id: 'UC-mat',
              requested_url: 'https://whop.com/my-trading-club',
              outcome: 'ACQUISITION_FAILED',
              retryable: true,
              failure_class: 'RENDERED_FALLBACK_SATURATED',
              observed_at: '2026-12-01T00:02:00.000Z',
              provenance: { surface: 'CREATOR_WEBSITES', required: true },
            },
          ],
        };
      }
      if (sql.includes('INSERT INTO community_acquisition_url_state')) {
        inserted.push(...JSON.parse(String(params?.[0] || '[]')));
        return { rows: [], rowCount: inserted.length };
      }
      throw new Error(`unexpected SQL: ${sql.slice(0, 80)}`);
    },
  };
  await materializeCommunityWorkForChannel('UC-mat', { db, relevanceEnforcementEnabled: true });
  const github = inserted.find(r => r.url.includes('github.com'));
  const checkout = inserted.find(r => r.url.includes('/checkout/'));
  const whopGroup = inserted.find(r => r.url.includes('my-trading-club'));
  assert.equal(github.state, 'RESOLVED');
  assert.equal(github.terminal_reason, 'ADMISSION_REJECTED');
  assert.equal(checkout.state, 'RESOLVED');
  assert.equal(checkout.terminal_reason, 'STATIC_ONLY_NO_RETRY');
  assert.equal(whopGroup.state, 'PARKED_INFRA', 'Whop community page must keep full retry eligibility');
});

test('retireUnusableCommunityWork and reconcileLedgerAdmissionRouting are dry-run safe and idempotent', async () => {
  const rows = [
    {
      work_key: 'k1',
      channel_id: 'UC-1',
      url: 'https://github.com/org/repo',
      state: 'PENDING',
      priority: 100,
      never_executed: true,
      attempts: 0,
      last_outcome: 'ACQUISITION_FAILED',
      last_failure_class: 'TIMEOUT',
      terminal_evidence: {},
    },
    {
      work_key: 'k2',
      channel_id: 'UC-1',
      url: 'https://www.instagram.com/trader',
      state: 'PENDING',
      priority: 100,
      never_executed: false,
      attempts: 1,
      last_outcome: 'ACQUISITION_FAILED',
      last_failure_class: 'RENDERED_FALLBACK_SATURATED',
      terminal_evidence: { directProcessed: true },
    },
    {
      work_key: 'k3',
      channel_id: 'UC-1',
      url: 'https://www.instagram.com/unseen_trader',
      state: 'PENDING',
      priority: 100,
      never_executed: true,
      attempts: 0,
      last_outcome: 'ACQUISITION_FAILED',
      last_failure_class: 'RENDERED_FALLBACK_SATURATED',
      terminal_evidence: {},
    },
    {
      work_key: 'k4',
      channel_id: 'UC-1',
      url: 'https://www.tradingview.com/script/ABC/',
      state: 'PENDING',
      priority: 100,
      never_executed: false,
      attempts: 1,
      last_outcome: 'ACQUISITION_FAILED',
      last_failure_class: 'RENDERED_FALLBACK_SATURATED',
      terminal_evidence: {},
    },
  ];
  const makeDb = () => ({
    async query(sql: string, params?: unknown[]) {
      if (sql.includes('UPDATE community_acquisition_url_state') && sql.includes("terminal_reason='UNUSABLE_URL'")) {
        return { rows: [], rowCount: 0 };
      }
      if (sql.includes('SELECT work_key') && sql.includes('FROM community_acquisition_url_state')) {
        const cursor = sql.includes('work_key > $1') ? String(params?.[0] || '') : '';
        return { rows: rows.filter(r => r.state === 'PENDING' && r.work_key > cursor) };
      }
      if (sql.includes('UPDATE community_acquisition_url_state AS t') && sql.includes('jsonb_to_recordset')) {
        const payload = JSON.parse(String(params?.[0] || '[]')) as Array<any>;
        const updatedKeys: Array<{ work_key: string }> = [];
        for (const item of payload) {
          const target = rows.find(r =>
            r.work_key === item.work_key
            && r.state === 'PENDING'
            && (r.last_outcome ?? null) === (item.last_outcome ?? null)
            && (r.last_failure_class ?? null) === (item.last_failure_class ?? null)
            && r.attempts === item.attempts
            && r.priority === item.priority
            && r.never_executed === item.never_executed
            && JSON.stringify(r.terminal_evidence ?? {}) === JSON.stringify(item.expected_terminal_evidence ?? {}));
          if (!target) continue;
          target.state = 'RESOLVED';
          updatedKeys.push({ work_key: target.work_key });
        }
        return { rows: updatedKeys, rowCount: updatedKeys.length };
      }
      if (sql.includes('FROM site_inspections')) {
        return { rows: [] };
      }
      throw new Error(`unexpected SQL: ${sql.slice(0, 80)}`);
    },
  });

  // Dry run mutates nothing.
  const dry = await runLedgerAdmissionRoutingReconciliation({ apply: false, db: makeDb(), relevanceEnforcementEnabled: true });
  assert.equal(dry.mode, 'dry-run');
  assert.equal(dry.scanned, 4);
  assert.equal(dry.wouldResolve, 2);
  assert.equal(dry.resolved, 0);
  assert.equal(dry.keptPending, 2);
  assert.equal(dry.keptForFinalStaticPass, 1);
  assert.equal(dry.relevanceEnforcementEnabled, true);
  assert.equal(rows.every(r => r.state === 'PENDING'), true);

  // retireUnusableCommunityWork retires only k1 and k2; k3 and k4 stay PENDING.
  const retiredFirst = await retireUnusableCommunityWork('UC-1', makeDb(), { relevanceEnforcementEnabled: true });
  assert.equal(retiredFirst, 2);
  assert.equal(rows[0].state, 'RESOLVED');
  assert.equal(rows[1].state, 'RESOLVED');
  assert.equal(rows[2].state, 'PENDING');
  assert.equal(rows[3].state, 'PENDING');

  // Rerun is strictly idempotent (0 additional rows retired).
  const retiredSecond = await retireUnusableCommunityWork('UC-1', makeDb(), { relevanceEnforcementEnabled: true });
  assert.equal(retiredSecond, 0);
});

test('recall rows (priority: 10) on custom, merch, and helpdesk URLs stay BROWSER_ELIGIBLE', () => {
  const nowMs = Date.parse('2026-12-31T00:00:00.000Z');
  const recallUrls = [
    'https://unknown-trading-desk.example/community',
    'https://ss7trader.com/shop/pro-indicator',
    'https://support.flowbots.ninja/hc/en-us/articles/123',
  ];
  for (const url of recallUrls) {
    const browserFail = classifyLedgerRowPolicy({
      url,
      priority: 10,
      neverExecuted: false,
      lastOutcome: 'ACQUISITION_FAILED',
      lastFailureClass: 'RENDERED_FALLBACK_SATURATED',
      terminalEvidence: { directProcessed: true, staticPageInspected: true },
      nowMs,
    });
    assert.equal(browserFail.action, 'KEEP_PENDING', `${url} recall row must not resolve as STATIC_ONLY_NO_RETRY`);
    assert.equal(browserFail.admissionRoute, 'BROWSER_ELIGIBLE', `${url} recall row must remain BROWSER_ELIGIBLE`);

    const staticOnlyCache = classifyLedgerRowPolicy({
      url,
      priority: 10,
      neverExecuted: true,
      lastOutcome: 'ACQUISITION_FAILED',
      lastFailureClass: 'RENDERED_FALLBACK_SATURATED',
      siteInspection: cachedInspection({
        siteIdentity: new URL(url).hostname,
        canonicalUrl: url,
        finalUrl: url,
        outcome: 'INSPECTED_NO_MATCH',
        retryable: false,
        renderedCovered: false,
        lastObservedAt: '2026-12-30T12:00:00.000Z',
      }),
      nowMs,
    });
    assert.equal(staticOnlyCache.action, 'KEEP_PENDING', `${url} recall row must not close from static-only cache`);
  }
});

test('retry-owning non-direct FOUND rows and strict static evidence guards are preserved', () => {
  const foundRetry = classifyLedgerRowPolicy({
    url: 'https://www.instagram.com/some_trader',
    priority: 10,
    neverExecuted: false,
    lastOutcome: 'FOUND',
    lastFailureClass: 'RENDERED_PARTIAL_COVERAGE',
    terminalEvidence: { directProcessed: true, staticPageInspected: true },
  });
  assert.equal(foundRetry.action, 'KEEP_PENDING');

  // Borrowed `processed` or `neverExecuted: false` without direct static evidence must keep a static pass.
  const borrowedOnly = classifyLedgerRowPolicy({
    url: 'https://www.tiktok.com/@trader',
    neverExecuted: false,
    lastOutcome: 'ACQUISITION_FAILED',
    lastFailureClass: 'RENDERED_FALLBACK_SATURATED',
    terminalEvidence: { processed: true, directProcessed: false },
  });
  assert.equal(borrowedOnly.action, 'KEEP_PENDING');
  assert.equal(borrowedOnly.eligibleForFinalStaticPass, true);

  // `directProcessed: true` with explicit `staticPageInspected: false` (e.g. 0 pages inspected) must stay pending.
  const zeroPages = classifyLedgerRowPolicy({
    url: 'https://www.tiktok.com/@trader2',
    neverExecuted: false,
    lastOutcome: 'ACQUISITION_FAILED',
    lastFailureClass: 'RENDERED_FALLBACK_SATURATED',
    terminalEvidence: { directProcessed: true, staticPageInspected: false },
  });
  assert.equal(zeroPages.action, 'KEEP_PENDING');
  assert.equal(zeroPages.eligibleForFinalStaticPass, true);
});

test('cross-channel site_inspections reuse rejects FOUND barriers, stale TTL, pending claims, and non-exact paths', () => {
  const nowMs = Date.parse('2026-12-31T00:00:00.000Z');
  const url = 'https://alpha-trader.example/community';
  const baseCache = {
    siteIdentity: 'alpha-trader.example',
    canonicalUrl: url,
    finalUrl: url,
    outcome: 'INSPECTED_NO_MATCH',
    retryable: false,
    renderedCovered: true,
    lastObservedAt: '2026-12-30T12:00:00.000Z',
  };

  // FOUND cache row with barrier failureClass must never resolve as LOGIN_WALL.
  const foundWithBarrier = classifyLedgerRowPolicy({
    url,
    siteInspection: cachedInspection({ ...baseCache, outcome: 'FOUND', failureClass: 'LOGIN_WALL' }),
    nowMs,
  });
  assert.equal(foundWithBarrier.action, 'KEEP_PENDING');

  // Expired TTL (beyond 24h for INSPECTED_NO_MATCH with renderedCovered).
  const expired = classifyLedgerRowPolicy({
    url,
    siteInspection: cachedInspection({
      ...baseCache,
      lastObservedAt: '2026-11-01T00:00:00.000Z',
      observations: [{ requestedUrl: url, observedAt: '2026-11-01T00:00:00.000Z' }],
    }),
    nowMs,
  });
  assert.equal(expired.action, 'KEEP_PENDING');

  // Pending claim or non-empty pendingClaims blocks reuse.
  const pendingClaim = classifyLedgerRowPolicy({
    url,
    siteInspection: cachedInspection({ ...baseCache, claimStatus: 'PENDING' }),
    nowMs,
  });
  assert.equal(pendingClaim.action, 'KEEP_PENDING');

  const pendingClaimsObj = classifyLedgerRowPolicy({
    url,
    siteInspection: cachedInspection({ ...baseCache, pendingClaims: { 'UC-other': [{ candidateId: 'discord:abc' }] } }),
    nowMs,
  });
  assert.equal(pendingClaimsObj.action, 'KEEP_PENDING');

  const notBorrowable = classifyLedgerRowPolicy({
    url,
    siteInspection: cachedInspection({ ...baseCache, provenance: { coverageBorrowable: false } }),
    nowMs,
  });
  assert.equal(notBorrowable.action, 'KEEP_PENDING');

  // Non-exact barrier path must not close sibling page.
  const nonExactBarrier = classifyLedgerRowPolicy({
    url: 'https://alpha-trader.example/other',
    siteInspection: cachedInspection({
      ...baseCache,
      outcome: 'ACQUISITION_FAILED',
      failureClass: 'LOGIN_WALL',
      canonicalUrl: 'https://alpha-trader.example/login',
      finalUrl: 'https://alpha-trader.example/login',
      observations: [{ requestedUrl: 'https://alpha-trader.example/login', observedAt: '2026-12-30T12:00:00.000Z' }],
    }),
    nowMs,
  });
  assert.equal(nonExactBarrier.action, 'KEEP_PENDING');
});

test('explicit positive signals override auth/payment rules, and URL edge cases route accurately', () => {
  assert.equal(
    classifyAdmissionRoute({ url: 'https://creator.example/checkout', creatorCanonical: true }).route,
    'BROWSER_ELIGIBLE',
  );
  assert.equal(
    classifyAdmissionRoute({ url: 'https://example.com/auth?next=/discord', wrapperPresent: true }).route,
    'BROWSER_ELIGIBLE',
  );
  assert.equal(
    classifyAdmissionRoute({ url: 'https://example.com/payment', communityHint: true }).route,
    'BROWSER_ELIGIBLE',
  );
  assert.equal(
    classifyAdmissionRoute({ url: 'https://example.com/login', contextMatches: true }).route,
    'BROWSER_ELIGIBLE',
  );
  // Community host family still respects structural checkout demotion without explicit flags.
  assert.equal(
    classifyAdmissionRoute({ url: 'https://whop.com/checkout/plan_123' }).route,
    'STATIC_ONLY',
  );
  assert.equal(
    classifyAdmissionRoute({ url: 'https://docs.google.com/forms' }).route,
    'STATIC_ONLY',
  );
  assert.equal(
    classifyAdmissionRoute({ url: 'https://www.paypal.com/paypalme/trader' }).route,
    'STATIC_ONLY',
  );
  assert.equal(
    classifyAdmissionRoute({ url: 'https://example.com/support/hc/en-us/articles/123' }).route,
    'BROWSER_ELIGIBLE',
  );
  assert.equal(
    classifyAdmissionRoute({ url: 'https://example.com/hc/en-us/articles' }).route,
    'BROWSER_ELIGIBLE',
  );
});

test('reconcile CLI helpers reject invalid limits and safely parse malformed dates/JSON', async () => {
  assert.equal(parseReconcileLimit(undefined), undefined);
  assert.equal(parseReconcileLimit('250'), 250);
  for (const bad of ['0', '-1', 'abc', '10abc', '1.5', '']) {
    assert.throws(() => parseReconcileLimit(bad), /Invalid --limit/);
  }
  await assert.rejects(() => runLedgerAdmissionRoutingReconciliation({ limit: 0 }), /Invalid limit/);

  const mapped = toCachedInspection({
    site_identity: 'bad-date.example',
    last_observed_at: 'not-a-real-date',
    pending_claims: '{"discord":true}',
    candidates: '[{"code":"abc"}]',
    observations: 'not-json',
    provenance: '{"source":"test"}',
  });
  assert.equal(mapped.lastObservedAt, null);
  assert.deepEqual(mapped.pendingClaims, { discord: true });
  assert.deepEqual(mapped.candidates, [{ code: 'abc' }]);
  assert.deepEqual(mapped.observations, []);
  assert.deepEqual(mapped.provenance, { source: 'test' });
});

test('reconcile apply mode handles optimistic guard mismatch across limit boundaries', async () => {
  const rows = [
    {
      work_key: 'a1',
      channel_id: 'UC-1',
      url: 'https://github.com/org/one',
      state: 'PENDING',
      priority: 100,
      never_executed: true,
      attempts: 0,
      last_outcome: 'ACQUISITION_FAILED',
      last_failure_class: 'TIMEOUT',
      terminal_evidence: {},
    },
    {
      work_key: 'a2',
      channel_id: 'UC-2',
      url: 'https://github.com/org/two',
      state: 'PENDING',
      priority: 100,
      never_executed: true,
      attempts: 0,
      last_outcome: 'ACQUISITION_FAILED',
      last_failure_class: 'TIMEOUT',
      terminal_evidence: {},
    },
  ];
  let simulatedRaceDone = false;
  const db = {
    async query(sql: string, params?: unknown[]) {
      if (sql.includes('SELECT work_key') && sql.includes('FROM community_acquisition_url_state')) {
        const cursor = String(params?.[0] || '');
        const limit = Number(params?.[1] || 100);
        const page = rows.filter(r => r.state === 'PENDING' && r.work_key > cursor).slice(0, limit);
        if (!simulatedRaceDone) {
          simulatedRaceDone = true;
          // Simulate concurrent priority change on a1 after SELECT, before UPDATE.
          rows[0].priority = 200;
        }
        return { rows: page.map(r => ({ ...r, priority: r.work_key === 'a1' ? 100 : r.priority })) };
      }
      if (sql.includes('UPDATE community_acquisition_url_state AS t') && sql.includes('jsonb_to_recordset')) {
        const payload = JSON.parse(String(params?.[0] || '[]')) as Array<any>;
        const updatedKeys: Array<{ work_key: string }> = [];
        for (const item of payload) {
          const target = rows.find(r =>
            r.work_key === item.work_key
            && r.state === 'PENDING'
            && (r.last_outcome ?? null) === (item.last_outcome ?? null)
            && (r.last_failure_class ?? null) === (item.last_failure_class ?? null)
            && r.attempts === item.attempts
            && r.priority === item.priority
            && r.never_executed === item.never_executed
            && JSON.stringify(r.terminal_evidence ?? {}) === JSON.stringify(item.expected_terminal_evidence ?? {}));
          if (!target) continue;
          target.state = 'RESOLVED';
          updatedKeys.push({ work_key: target.work_key });
        }
        return { rows: updatedKeys, rowCount: updatedKeys.length };
      }
      if (sql.includes('FROM site_inspections')) return { rows: [] };
      throw new Error(`unexpected SQL: ${sql.slice(0, 80)}`);
    },
  };

  const applied = await runLedgerAdmissionRoutingReconciliation({ apply: true, limit: 2, db, relevanceEnforcementEnabled: true });
  assert.equal(applied.scanned, 2);
  assert.equal(applied.wouldResolve, 2);
  assert.equal(applied.resolved, 1, 'raced priority change on a1 must prevent stale resolve');
  assert.equal(applied.byTerminalReason.ADMISSION_REJECTED, 1, 'skipped row must not inflate byTerminalReason');
  assert.equal(applied.samples.ADMISSION_REJECTED.length, 1);
  assert.equal(rows[0].state, 'PENDING');
  assert.equal(rows[1].state, 'RESOLVED');
});

test('retireUnusableCommunityWork retires PARKED_INFRA rows and auto-loads site_inspections with race guard', async () => {
  const nowIso = '2026-12-30T12:00:00.123456Z';
  const nowMs = Date.parse('2026-12-31T00:00:00.000Z');
  const legacyBrowserOnly = classifyLedgerRowPolicy({
    url: 'https://www.instagram.com/legacy_browser',
    neverExecuted: false,
    lastOutcome: 'ACQUISITION_FAILED',
    lastFailureClass: 'RENDERED_FALLBACK_SATURATED',
    terminalEvidence: { directProcessed: true, browserExecuted: true },
  });
  assert.equal(legacyBrowserOnly.action, 'KEEP_PENDING', 'pre-PR browser-only row must not count as static-inspected');
  const rows = [
    {
      work_key: 'p1',
      channel_id: 'UC-park',
      url: 'https://whop.com/checkout/plan_999',
      state: 'PARKED_INFRA',
      priority: 100,
      never_executed: false,
      attempts: 1,
      last_outcome: 'ACQUISITION_FAILED',
      last_failure_class: 'RENDERED_FALLBACK_SATURATED',
      terminal_evidence: { directProcessed: true, staticPageInspected: true },
    },
    {
      work_key: 'p2',
      channel_id: 'UC-park',
      url: 'https://cached-desk.example/community',
      state: 'PENDING',
      priority: 100,
      never_executed: true,
      attempts: 0,
      last_outcome: 'ACQUISITION_FAILED',
      last_failure_class: 'TIMEOUT',
      terminal_evidence: {},
    },
  ];
  const siteRows = [
    {
      site_identity: 'cached-desk.example',
      identity_tier: 'A',
      canonical_url: 'https://cached-desk.example/community',
      final_url: 'https://cached-desk.example/community',
      outcome: 'INSPECTED_NO_MATCH',
      retryable: false,
      http_status: 200,
      failure_class: '',
      detail: '',
      payload_checksum: null,
      candidates: [],
      observations: [{ requestedUrl: 'https://cached-desk.example/community', observedAt: nowIso }],
      rendered_covered: true,
      last_observed_at: nowIso,
      last_observed_at_raw: nowIso,
      source_channel_id: 'UC-other',
      claim_status: 'DISCARDED',
      pending_claims: null,
      provenance: null,
    },
  ];
  let mutateCacheBeforeUpdate = false;
  const makeDb = () => ({
    async query(sql: string, params?: unknown[]) {
      if (sql.includes("terminal_reason='UNUSABLE_URL'")) return { rows: [], rowCount: 0 };
      if (sql.includes('SELECT work_key') && sql.includes('FROM community_acquisition_url_state')) {
        return { rows: rows.filter(r => r.state === 'PENDING' || r.state === 'PARKED_INFRA') };
      }
      if (sql.includes('UPDATE community_acquisition_url_state AS t') && sql.includes('jsonb_to_recordset')) {
        if (mutateCacheBeforeUpdate) {
          // Simulate another worker replacing INSPECTED_NO_MATCH with FOUND before UPDATE.
          siteRows[0].outcome = 'FOUND';
        }
        const payload = JSON.parse(String(params?.[0] || '[]')) as Array<any>;
        const updatedKeys: Array<{ work_key: string }> = [];
        for (const item of payload) {
          const target = rows.find(r =>
            r.work_key === item.work_key
            && r.state === item.state
            && JSON.stringify(r.terminal_evidence ?? {}) === JSON.stringify(item.expected_terminal_evidence ?? {}));
          if (!target) continue;
          if (item.cache_site_identity) {
            const liveCache = siteRows.find(s =>
              s.site_identity === item.cache_site_identity
              && s.outcome === item.cache_outcome
              && s.last_observed_at_raw === item.cache_observed_at);
            if (!liveCache) continue;
          }
          target.state = 'RESOLVED';
          updatedKeys.push({ work_key: target.work_key });
        }
        return { rows: updatedKeys, rowCount: updatedKeys.length };
      }
      if (sql.includes('FROM site_inspections')) {
        return { rows: siteRows.map(s => ({ ...s })) };
      }
      throw new Error(`unexpected SQL: ${sql.slice(0, 80)}`);
    },
  });

  // First run simulates a concurrent cache flip to FOUND on p2: p1 (PARKED_INFRA) resolves, p2 stays PENDING.
  mutateCacheBeforeUpdate = true;
  const retiredWithRace = await retireUnusableCommunityWork('UC-park', makeDb(), { nowMs, relevanceEnforcementEnabled: true });
  assert.equal(retiredWithRace, 1);
  assert.equal(rows[0].state, 'RESOLVED');
  assert.equal(rows[1].state, 'PENDING');

  // Restore fresh INSPECTED_NO_MATCH and rerun: auto-loaded site_inspections resolves p2 via cross-channel reuse.
  mutateCacheBeforeUpdate = false;
  siteRows[0].outcome = 'INSPECTED_NO_MATCH';
  const retiredClean = await retireUnusableCommunityWork('UC-park', makeDb(), { nowMs, relevanceEnforcementEnabled: true });
  assert.equal(retiredClean, 1);
  assert.equal(rows[1].state, 'RESOLVED');
});

test('reconcile CLI never imports getDb, uses read-only/operator-write pools, and drains stdout', () => {
  const cliPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../scripts/reconcileLedgerAdmissionRouting.ts');
  const source = readFileSync(cliPath, 'utf8');
  const codeOnly = source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
  assert.equal(/\bgetDb\b/.test(codeOnly), false, 'reconcile CLI must never call getDb() (runs migrations/seeds)');
  assert.match(source, /createReadOnlyDbPool/);
  assert.match(source, /createOperatorWriteDbPool/);
  assert.match(source, /ownedPool\.end\(\)/);

  const originalWrite = process.stdout.write.bind(process.stdout);
  const originalExitCode = process.exitCode;
  let captured = '';
  (process.stdout as any).write = (chunk: string, cb?: () => void) => {
    captured += String(chunk);
    cb?.();
    return true;
  };
  try {
    writeOutputAndExit('{"ok":true}\n', 0);
    assert.equal(captured, '{"ok":true}\n');
    assert.equal(process.exitCode, 0);
  } finally {
    (process.stdout as any).write = originalWrite;
    process.exitCode = originalExitCode;
  }
});

test('relevance_enforcement_enabled gates ADMISSION_REJECTED and reads app_settings via callback', async () => {
  const disabled = classifyLedgerRowPolicy({
    url: 'https://github.com/org/repo',
    neverExecuted: true,
    relevanceEnforcementEnabled: false,
  });
  assert.equal(disabled.action, 'KEEP_PENDING');

  const enabled = classifyLedgerRowPolicy({
    url: 'https://github.com/org/repo',
    neverExecuted: true,
    relevanceEnforcementEnabled: true,
  });
  assert.equal(enabled.action, 'RESOLVE');
  assert.equal(enabled.terminalReason, 'ADMISSION_REJECTED');

  const prevEnv = process.env.RELEVANCE_ENFORCEMENT_ENABLED;
  delete process.env.RELEVANCE_ENFORCEMENT_ENABLED;
  try {
    const dbTrue = {
      async query(sql: string, params?: unknown[]) {
        assert.match(sql, /FROM app_settings/);
        assert.equal(params?.[0], 'relevance_enforcement_enabled');
        return { rows: [{ setting_value: 'true' }] };
      },
    };
    const dbFalse = {
      async query() {
        return { rows: [{ setting_value: 'false' }] };
      },
    };
    assert.equal(await readRelevanceEnforcementEnabled(dbTrue), true);
    assert.equal(await readRelevanceEnforcementEnabled(dbFalse), false);
  } finally {
    if (prevEnv !== undefined) process.env.RELEVANCE_ENFORCEMENT_ENABLED = prevEnv;
  }
});

test('positive creator signals are preserved, /blog refuses static-only cross-channel close, and encoded/pay/oauth2 routes match', () => {
  const nowMs = Date.parse('2026-12-31T00:00:00.000Z');
  // Explicit positive signals from input or terminalEvidence override auth/payment/rejection.
  for (const signal of ['creatorCanonical', 'communityHint', 'contextMatches', 'wrapperPresent'] as const) {
    const fromEvidence = classifyLedgerRowPolicy({
      url: 'https://github.com/trader/repo',
      relevanceEnforcementEnabled: true,
      terminalEvidence: { [signal]: true },
    });
    assert.equal(fromEvidence.action, 'KEEP_PENDING', `terminalEvidence.${signal} must prevent rejection`);
    const fromInput = classifyLedgerRowPolicy({
      url: 'https://creator.example/oauth2/authorize',
      [signal]: true,
    });
    assert.equal(fromInput.admissionRoute, 'BROWSER_ELIGIBLE', `input.${signal} must override oauth2`);
  }

  // /blog (news-article-path) is NOT unambiguously static-only: must not close on static-only cache miss.
  const blogStaticOnlyCache = classifyLedgerRowPolicy({
    url: 'https://trading-desk.example/blog/market-recap',
    siteInspection: cachedInspection({
      siteIdentity: 'trading-desk.example',
      canonicalUrl: 'https://trading-desk.example/blog/market-recap',
      finalUrl: 'https://trading-desk.example/blog/market-recap',
      outcome: 'INSPECTED_NO_MATCH',
      renderedCovered: false,
      retryable: false,
      lastObservedAt: '2026-12-30T12:00:00.000Z',
    }),
    nowMs,
  });
  assert.equal(blogStaticOnlyCache.action, 'KEEP_PENDING');

  // Percent-encoded paths, /pay, and /oauth2/authorize route to STATIC_ONLY; invalid percent sequence fails soft.
  assert.equal(classifyAdmissionRoute({ url: 'https://example.com/%6c%6fgin' }).reason, 'auth-sso:static-only');
  assert.equal(classifyAdmissionRoute({ url: 'https://example.com/oauth2/authorize?client_id=1' }).reason, 'auth-sso:static-only');
  assert.equal(classifyAdmissionRoute({ url: 'https://example.com/%70ay/plan-1' }).reason, 'payment-checkout:static-only');
  assert.equal(classifyAdmissionRoute({ url: 'https://example.com/pay/upgrade' }).reason, 'payment-checkout:static-only');
  assert.equal(classifyAdmissionRoute({ url: 'https://example.com/%E0%A4%A' }).route, 'BROWSER_ELIGIBLE');

  // Non-finite nowMs falls back safely to Date.now().
  const freshNow = new Date().toISOString();
  const freshCache = cachedInspection({
    siteIdentity: 'nan-safe.example',
    canonicalUrl: 'https://nan-safe.example/',
    finalUrl: 'https://nan-safe.example/',
    outcome: 'INSPECTED_NO_MATCH',
    renderedCovered: true,
    retryable: false,
    lastObservedAt: freshNow,
    observations: [{ requestedUrl: 'https://nan-safe.example/', observedAt: freshNow }],
  });
  assert.equal(siteInspectionCoversRequest(freshCache, 'https://nan-safe.example/', { nowMs: Number.NaN }), true);
  assert.equal(classifyLedgerRowPolicy({ url: 'https://nan-safe.example/', siteInspection: freshCache, nowMs: Number.NaN }).terminalReason, 'CROSS_CHANNEL_NO_MATCH');

  // FORM_HOSTS is exposed as a ReadonlySet.
  assert.equal(FORM_HOSTS.has('forms.gle'), true);
});

test('terminal_evidence-only concurrent swap blocks optimistic UPDATE in both retire and reconcile', async () => {
  const mkRows = () => [{
    work_key: 'ev1',
    channel_id: 'UC-ev',
    url: 'https://www.instagram.com/trader_ev',
    state: 'PENDING',
    priority: 100,
    never_executed: false,
    attempts: 1,
    last_outcome: 'ACQUISITION_FAILED',
    last_failure_class: 'RENDERED_FALLBACK_SATURATED',
    terminal_evidence: { directProcessed: true, staticPageInspected: true },
  }];

  const mkDb = (rows: any[]) => ({
    async query(sql: string, params?: unknown[]) {
      if (sql.includes("terminal_reason='UNUSABLE_URL'")) return { rows: [], rowCount: 0 };
      if (sql.includes('SELECT work_key') && sql.includes('FROM community_acquisition_url_state')) {
        const snapshot = rows.map(r => ({ ...r, terminal_evidence: { ...r.terminal_evidence } }));
        // Simulate concurrent writer adding creatorCanonical:true without changing state/attempts/outcome.
        rows[0].terminal_evidence = { ...rows[0].terminal_evidence, creatorCanonical: true };
        return { rows: snapshot };
      }
      if (sql.includes('UPDATE community_acquisition_url_state AS t') && sql.includes('jsonb_to_recordset')) {
        const payload = JSON.parse(String(params?.[0] || '[]')) as Array<any>;
        const updatedKeys: Array<{ work_key: string }> = [];
        for (const item of payload) {
          const target = rows.find(r =>
            r.work_key === item.work_key
            && r.state === item.state
            && JSON.stringify(r.terminal_evidence ?? {}) === JSON.stringify(item.expected_terminal_evidence ?? {}));
          if (!target) continue;
          target.state = 'RESOLVED';
          updatedKeys.push({ work_key: target.work_key });
        }
        return { rows: updatedKeys, rowCount: updatedKeys.length };
      }
      if (sql.includes('FROM site_inspections')) return { rows: [] };
      throw new Error(`unexpected SQL: ${sql.slice(0, 80)}`);
    },
  });

  const retireRows = mkRows();
  assert.equal(await retireUnusableCommunityWork('UC-ev', mkDb(retireRows), { relevanceEnforcementEnabled: true }), 0);
  assert.equal(retireRows[0].state, 'PENDING');

  const reconcileRows = mkRows();
  const applied = await runLedgerAdmissionRoutingReconciliation({
    apply: true,
    db: mkDb(reconcileRows),
    relevanceEnforcementEnabled: true,
  });
  assert.equal(applied.resolved, 0);
  assert.equal(reconcileRows[0].state, 'PENDING');
});

test('paired STATIC and RENDERED_FALLBACK_SATURATED claim preserves staticPageInspected in materialize and complete', async () => {
  const obs = [
    {
      id: 's1',
      channel_id: 'UC-pair',
      requested_url: 'https://www.instagram.com/paired_trader',
      outcome: 'PARTIALLY_INSPECTED',
      retryable: true,
      failure_class: 'STATIC_BUDGET_GAP',
      observed_at: '2026-12-30T00:00:00.000Z',
      provenance: { surface: 'CREATOR_WEBSITES', required: true, crawlerTelemetry: { mode: 'STATIC', pagesInspected: 1 } },
    },
    {
      id: 's2',
      channel_id: 'UC-pair',
      requested_url: 'https://www.instagram.com/paired_trader',
      outcome: 'ACQUISITION_FAILED',
      retryable: true,
      failure_class: 'RENDERED_FALLBACK_SATURATED',
      observed_at: '2026-12-30T00:01:00.000Z',
      provenance: { surface: 'CREATOR_WEBSITES', required: true, crawlerTelemetry: { mode: 'RENDERED', pagesInspected: 0 } },
    },
  ];
  const inserted: any[] = [];
  const matDb = {
    async query(sql: string, params?: unknown[]) {
      if (sql.includes('FROM external_acquisition_observations')) return { rows: obs };
      if (sql.includes('INSERT INTO community_acquisition_url_state')) {
        inserted.push(...JSON.parse(String(params?.[0] || '[]')));
        return { rows: [], rowCount: inserted.length };
      }
      throw new Error(`unexpected SQL: ${sql.slice(0, 80)}`);
    },
  };
  await materializeCommunityWorkForChannel('UC-pair', { db: matDb, relevanceEnforcementEnabled: true });
  assert.equal(inserted.length, 1);
  assert.equal(inserted[0].terminal_evidence.staticPageInspected, true);
  assert.equal(inserted[0].state, 'RESOLVED');
  assert.equal(inserted[0].terminal_reason, 'STATIC_ONLY_NO_RETRY');

  let updatedEvidence: Record<string, unknown> | null = null;
  const compDb = {
    async query(sql: string, params?: unknown[]) {
      if (sql.includes('FROM external_acquisition_observations')) return { rows: obs };
      if (sql.includes('UPDATE community_acquisition_url_state') && sql.includes('terminal_evidence=$11')) {
        updatedEvidence = JSON.parse(String(params?.[10] || '{}'));
        return { rows: [{ work_key: inserted[0].work_key }], rowCount: 1 };
      }
      throw new Error(`unexpected SQL: ${sql.slice(0, 80)}`);
    },
  };
  await completeCommunityWorkSlice(
    'UC-pair',
    [{
      workKey: inserted[0].work_key,
      channelId: 'UC-pair',
      url: 'https://www.instagram.com/paired_trader',
      normalizedUrl: 'https://www.instagram.com/paired_trader',
      surface: 'CREATOR_WEBSITES',
      state: 'RUNNING',
      leaseToken: null,
      required: true,
      recall: false,
      priority: 100,
      neverExecuted: false,
      neverBrowserExecuted: true,
      attempts: 1,
      maxAttempts: 5,
      firstObservedAt: '2026-12-30T00:00:00.000Z',
      lastAttemptAt: '2026-12-29T23:59:00.000Z',
      nextEligibleAt: '2026-12-30T00:00:00.000Z',
      lastOutcome: 'ACQUISITION_FAILED',
      lastFailureClass: 'RENDERED_FALLBACK_SATURATED',
      terminalReason: null,
      terminalEvidence: {},
    }],
    { db: compDb },
  );
  assert.equal((updatedEvidence as any)?.staticPageInspected, true);
});

test('retireUnusableCommunityWork paginates past 500 rows via work_key cursor without starvation', async () => {
  const rows = Array.from({ length: 600 }, (_, i) => ({
    work_key: `wk-${String(i).padStart(4, '0')}`,
    channel_id: 'UC-mega',
    url: i === 599 ? 'https://github.com/org/late-row' : `https://custom-${i}.example/`,
    state: 'PENDING',
    priority: 100,
    never_executed: true,
    attempts: 0,
    last_outcome: 'ACQUISITION_FAILED',
    last_failure_class: 'TIMEOUT',
    terminal_evidence: {},
  }));
  let selectCalls = 0;
  const db = {
    async query(sql: string, params?: unknown[]) {
      if (sql.includes("terminal_reason='UNUSABLE_URL'")) return { rows: [], rowCount: 0 };
      if (sql.includes('SELECT work_key') && sql.includes('FROM community_acquisition_url_state')) {
        selectCalls++;
        const cursor = String(params?.[1] || '');
        const limit = Number(params?.[2] || 500);
        return {
          rows: rows
            .filter(r => r.state === 'PENDING' && r.work_key > cursor)
            .slice(0, limit),
        };
      }
      if (sql.includes('UPDATE community_acquisition_url_state AS t') && sql.includes('jsonb_to_recordset')) {
        const payload = JSON.parse(String(params?.[0] || '[]')) as Array<any>;
        const updatedKeys: Array<{ work_key: string }> = [];
        for (const item of payload) {
          const target = rows.find(r => r.work_key === item.work_key && r.state === 'PENDING');
          if (!target) continue;
          target.state = 'RESOLVED';
          updatedKeys.push({ work_key: target.work_key });
        }
        return { rows: updatedKeys, rowCount: updatedKeys.length };
      }
      if (sql.includes('FROM site_inspections')) return { rows: [] };
      throw new Error(`unexpected SQL: ${sql.slice(0, 80)}`);
    },
  };
  const retired = await retireUnusableCommunityWork('UC-mega', db, { relevanceEnforcementEnabled: true });
  assert.equal(selectCalls, 2);
  assert.equal(retired, 1);
  assert.equal(rows[599].state, 'RESOLVED');
  assert.equal(rows[0].state, 'PENDING');
});

test('42P01 missing site_inspections table is handled gracefully in both retire and reconcile', async () => {
  const mkDb = () => ({
    async query(sql: string) {
      if (sql.includes("terminal_reason='UNUSABLE_URL'")) return { rows: [], rowCount: 0 };
      if (sql.includes('SELECT work_key') && sql.includes('FROM community_acquisition_url_state')) {
        return {
          rows: [{
            work_key: 'm1',
            channel_id: 'UC-m',
            url: 'https://custom-missing.example/',
            state: 'PENDING',
            priority: 100,
            never_executed: true,
            attempts: 0,
            last_outcome: null,
            last_failure_class: null,
            terminal_evidence: {},
          }],
        };
      }
      if (sql.includes('FROM site_inspections')) {
        const err = new Error('relation "site_inspections" does not exist') as Error & { code: string };
        err.code = '42P01';
        throw err;
      }
      throw new Error(`unexpected SQL: ${sql.slice(0, 80)}`);
    },
  });

  assert.equal(await retireUnusableCommunityWork('UC-m', mkDb(), { relevanceEnforcementEnabled: false }), 0);
  const dry = await runLedgerAdmissionRoutingReconciliation({
    apply: false,
    db: mkDb(),
    relevanceEnforcementEnabled: false,
  });
  assert.equal(dry.scanned, 1);
  assert.equal(dry.wouldResolve, 0);

  const mkRejectDb = () => ({
    async query(sql: string) {
      if (sql.includes("terminal_reason='UNUSABLE_URL'")) return { rows: [], rowCount: 0 };
      if (sql.includes('SELECT work_key') && sql.includes('FROM community_acquisition_url_state')) {
        return {
          rows: [{
            work_key: 'm2',
            channel_id: 'UC-m',
            url: 'https://github.com/org/repo',
            state: 'PENDING',
            priority: 100,
            never_executed: true,
            attempts: 0,
            last_outcome: null,
            last_failure_class: null,
            terminal_evidence: {},
          }],
        };
      }
      if (sql.includes('FROM site_inspections')) {
        const err = new Error('relation "site_inspections" does not exist') as Error & { code: string };
        err.code = '42P01';
        throw err;
      }
      if (sql.includes('UPDATE community_acquisition_url_state AS t')) {
        assert.equal(sql.includes('site_inspections'), false, 'non-cache UPDATE must not reference site_inspections');
        return { rows: [{ work_key: 'm2' }], rowCount: 1 };
      }
      throw new Error(`unexpected SQL: ${sql.slice(0, 80)}`);
    },
  });
  assert.equal(await retireUnusableCommunityWork('UC-m', mkRejectDb(), { relevanceEnforcementEnabled: true }), 1);
  const applied = await runLedgerAdmissionRoutingReconciliation({
    apply: true,
    db: mkRejectDb(),
    relevanceEnforcementEnabled: true,
  });
  assert.equal(applied.resolved, 1);
});

test('cached communityIntents prevent CROSS_CHANNEL_NO_MATCH and sibling FOUND prevents STATIC_ONLY_NO_RETRY', async () => {
  const freshNow = new Date().toISOString();
  const withIntents = classifyLedgerRowPolicy({
    url: 'https://intents-trader.example/',
    siteInspection: cachedInspection({
      siteIdentity: 'intents-trader.example',
      canonicalUrl: 'https://intents-trader.example/',
      finalUrl: 'https://intents-trader.example/',
      outcome: 'INSPECTED_NO_MATCH',
      renderedCovered: true,
      retryable: false,
      lastObservedAt: freshNow,
      observations: [{ requestedUrl: 'https://intents-trader.example/', observedAt: freshNow }],
      communityIntents: [{ platform: 'whop', url: 'https://whop.com/intents-trader' }],
    }),
  });
  assert.equal(withIntents.action, 'KEEP_PENDING', 'cached communityIntents must stay pending for normal borrow replay');

  const leaseToken = '11111111-1111-4111-8111-111111111111';
  const obs = [
    {
      id: 'f1',
      channel_id: 'UC-found-sat',
      requested_url: 'https://www.instagram.com/found_then_sat',
      outcome: 'FOUND',
      retryable: false,
      failure_class: null,
      observed_at: '2026-12-30T00:00:00.000Z',
      provenance: { surface: 'CREATOR_WEBSITES', required: true, workLeaseToken: leaseToken, crawlerTelemetry: { mode: 'STATIC', pagesInspected: 1 } },
    },
    {
      id: 'f2',
      channel_id: 'UC-found-sat',
      requested_url: 'https://www.instagram.com/found_then_sat',
      outcome: 'ACQUISITION_FAILED',
      retryable: true,
      failure_class: 'RENDERED_FALLBACK_SATURATED',
      observed_at: '2026-12-30T00:01:00.000Z',
      provenance: { surface: 'CREATOR_WEBSITES', required: true, workLeaseToken: leaseToken, crawlerTelemetry: { mode: 'RENDERED', pagesInspected: 0 } },
    },
  ];
  const inserted: any[] = [];
  const matDb = {
    async query(sql: string, params?: unknown[]) {
      if (sql.includes('FROM external_acquisition_observations')) return { rows: obs };
      if (sql.includes('INSERT INTO community_acquisition_url_state')) {
        inserted.push(...JSON.parse(String(params?.[0] || '[]')));
        return { rows: [], rowCount: inserted.length };
      }
      throw new Error(`unexpected SQL: ${sql.slice(0, 80)}`);
    },
  };
  await materializeCommunityWorkForChannel('UC-found-sat', { db: matDb, relevanceEnforcementEnabled: true });
  assert.equal(inserted.length, 1);
  assert.equal(inserted[0].terminal_evidence.staticPageInspected, true);
  assert.equal(inserted[0].terminal_evidence.claimHasFound, true);
  assert.ok(
    inserted[0].state === 'PENDING' || inserted[0].state === 'PARKED_INFRA',
    `sibling FOUND paired with rendered saturation must stay claimable (got ${inserted[0].state})`,
  );

  let updatedEvidence: Record<string, unknown> | null = null;
  const compDb = {
    async query(sql: string, params?: unknown[]) {
      if (sql.includes('FROM external_acquisition_observations')) return { rows: obs };
      if (sql.includes('UPDATE community_acquisition_url_state') && sql.includes('terminal_evidence=$11')) {
        assert.equal(params?.[12], leaseToken);
        updatedEvidence = JSON.parse(String(params?.[10] || '{}'));
        return { rows: [{ work_key: inserted[0].work_key }], rowCount: 1 };
      }
      throw new Error(`unexpected SQL: ${sql.slice(0, 80)}`);
    },
  };
  await completeCommunityWorkSlice(
    'UC-found-sat',
    [{
      workKey: inserted[0].work_key,
      channelId: 'UC-found-sat',
      url: 'https://www.instagram.com/found_then_sat',
      normalizedUrl: 'https://www.instagram.com/found_then_sat',
      surface: 'CREATOR_WEBSITES',
      state: 'RUNNING',
      leaseToken,
      required: true,
      recall: false,
      priority: 100,
      neverExecuted: false,
      neverBrowserExecuted: true,
      attempts: 1,
      maxAttempts: 5,
      firstObservedAt: '2026-12-30T00:00:00.000Z',
      lastAttemptAt: '2026-12-29T23:59:00.000Z',
      nextEligibleAt: '2026-12-30T00:00:00.000Z',
      lastOutcome: 'ACQUISITION_FAILED',
      lastFailureClass: 'RENDERED_FALLBACK_SATURATED',
      terminalReason: null,
      terminalEvidence: {},
    }],
    { db: compDb },
  );
  assert.equal((updatedEvidence as any)?.claimHasFound, true);
  assert.equal(classifyLedgerRowPolicy({
    url: 'https://www.instagram.com/found_then_sat',
    lastOutcome: 'ACQUISITION_FAILED',
    lastFailureClass: 'RENDERED_FALLBACK_SATURATED',
    terminalEvidence: updatedEvidence!,
  }).action, 'KEEP_PENDING');
});



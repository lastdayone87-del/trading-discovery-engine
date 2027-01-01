import test from 'node:test';
import assert from 'node:assert/strict';
import { classifyAdmissionRoute } from './admissionRouting';
import {
  classifyLedgerRowPolicy,
  materializeCommunityWorkForChannel,
  retireUnusableCommunityWork,
} from './communityAcquisitionWorkStore';
import type { CachedSiteInspection } from './siteInspectionCache';
import { runLedgerAdmissionRoutingReconciliation } from '../scripts/reconcileLedgerAdmissionRouting';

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
  // Clearly unrelated -> RESOLVE ADMISSION_REJECTED.
  const unrelated = classifyLedgerRowPolicy({
    url: 'https://open.spotify.com/show/abc',
    neverExecuted: true,
    lastOutcome: 'ACQUISITION_FAILED',
    lastFailureClass: 'TIMEOUT',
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
    terminalEvidence: { processed: true },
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
  await materializeCommunityWorkForChannel('UC-mat', { db });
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
      if (sql.includes('FROM site_inspections')) {
        return { rows: [] };
      }
      if (sql.includes('UPDATE community_acquisition_url_state') && sql.includes('terminal_reason=$2')) {
        const target = rows.find(r => r.work_key === params?.[0] && r.state === 'PENDING');
        if (!target) return { rows: [], rowCount: 0 };
        target.state = 'RESOLVED';
        return { rows: [], rowCount: 1 };
      }
      throw new Error(`unexpected SQL: ${sql.slice(0, 80)}`);
    },
  });

  // Dry run mutates nothing.
  const dry = await runLedgerAdmissionRoutingReconciliation({ apply: false, db: makeDb() });
  assert.equal(dry.mode, 'dry-run');
  assert.equal(dry.scanned, 4);
  assert.equal(dry.wouldResolve, 2);
  assert.equal(dry.resolved, 0);
  assert.equal(dry.keptPending, 2);
  assert.equal(dry.keptForFinalStaticPass, 1);
  assert.equal(rows.every(r => r.state === 'PENDING'), true);

  // retireUnusableCommunityWork retires only k1 and k2; k3 and k4 stay PENDING.
  const retiredFirst = await retireUnusableCommunityWork('UC-1', makeDb());
  assert.equal(retiredFirst, 2);
  assert.equal(rows[0].state, 'RESOLVED');
  assert.equal(rows[1].state, 'RESOLVED');
  assert.equal(rows[2].state, 'PENDING');
  assert.equal(rows[3].state, 'PENDING');

  // Rerun is strictly idempotent (0 additional rows retired).
  const retiredSecond = await retireUnusableCommunityWork('UC-1', makeDb());
  assert.equal(retiredSecond, 0);
});

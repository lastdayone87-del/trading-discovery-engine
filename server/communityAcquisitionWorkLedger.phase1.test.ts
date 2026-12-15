import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  billableInspectionAttempts,
  countsTowardAttemptBudget,
  MAX_GENUINE_INSPECTION_ATTEMPTS,
  projectCommunityAcquisitionWork,
  resolveCommunityWorkState,
  selectEffectiveInspectionObservation,
  type CommunityWorkObservation,
} from './communityAcquisitionWorkLedger';

const obs = (over: Partial<CommunityWorkObservation>): CommunityWorkObservation => ({
  channelId: 'UC-test',
  requestedUrl: 'https://creator.example/about',
  outcome: 'ACQUISITION_FAILED',
  retryable: true,
  observedAt: '2026-12-14T00:00:00.000Z',
  ...over,
});

describe('Phase 1 attempt budget: saturation is attempt-free', () => {
  it('genuine attempt cap is three', () => {
    assert.equal(MAX_GENUINE_INSPECTION_ATTEMPTS, 3);
  });

  it('saturation observations never count toward the budget', () => {
    const saturated = obs({ failureClass: 'RENDERED_FALLBACK_SATURATED' });
    assert.equal(countsTowardAttemptBudget(saturated), false);
    assert.equal(billableInspectionAttempts([saturated, saturated, saturated, saturated, saturated]), 0);
  });

  it('saturation-latest URLs park claimable, never exhaust, regardless of billed attempts', () => {
    const latest = obs({ failureClass: 'RENDERED_FALLBACK_SATURATED' });
    assert.deepEqual(
      resolveCommunityWorkState(latest, 99, MAX_GENUINE_INSPECTION_ATTEMPTS),
      { state: 'PARKED_INFRA', terminalReason: 'RENDERED_FALLBACK_SATURATED' },
    );
    const gate = obs({ failureClass: 'BROWSER_GATE_SATURATION' });
    assert.equal(resolveCommunityWorkState(gate, 99, 3).state, 'PARKED_INFRA');
  });

  it('genuine failures still exhaust at the cap', () => {
    const latest = obs({ failureClass: 'HTTP_ERROR' });
    assert.deepEqual(
      resolveCommunityWorkState(latest, 3, MAX_GENUINE_INSPECTION_ATTEMPTS),
      { state: 'EXHAUSTED', terminalReason: 'MAX_ATTEMPTS' },
    );
    assert.equal(resolveCommunityWorkState(latest, 2, 3).state, 'PENDING');
  });

  it('conclusive bot-walls are terminal with a distinct reason', () => {
    for (const failureClass of ['LOGIN_WALL', 'PAYWALL_WALL', 'PERMANENT_ACCESS_BLOCK']) {
      const latest = obs({ failureClass, retryable: false });
      assert.deepEqual(
        resolveCommunityWorkState(latest, 1, 3),
        { state: 'EXHAUSTED', terminalReason: 'BOT_WALL_TERMINAL' },
        failureClass,
      );
    }
  });

  it('mixed claim: processed static sibling of a saturation-deferred rendered row bills nothing', () => {
    const lease = 'lease-mixed-1';
    const processedStatic = obs({
      outcome: 'INSPECTED_NO_MATCH',
      failureClass: null,
      workLeaseToken: lease,
      provenance: {
        surface: 'CREATOR_WEBSITES',
        required: true,
        crawlerTelemetry: { mode: 'STATIC', pagesInspected: 3, requestsStarted: 3, requestsFinished: 3, clicksSucceeded: 0, crawlStartedAt: '2026-12-14T00:00:00.000Z' },
      },
    });
    const deferredRendered = obs({
      failureClass: 'RENDERED_FALLBACK_SATURATED',
      workLeaseToken: lease,
      observedAt: '2026-12-14T00:00:20.000Z',
      provenance: {
        surface: 'CREATOR_WEBSITES',
        required: true,
        crawlerTelemetry: { mode: 'RENDERED', pagesInspected: 0, requestsStarted: 0, requestsFinished: 0, clicksSucceeded: 0, crawlStartedAt: '2026-12-14T00:00:00.000Z' },
      },
    });
    assert.equal(billableInspectionAttempts([processedStatic, deferredRendered]), 0);
    // A later genuine processed inspection (new lease) still counts.
    const genuine = obs({
      outcome: 'INSPECTED_NO_MATCH',
      failureClass: null,
      workLeaseToken: 'lease-later',
      observedAt: '2026-12-14T01:00:00.000Z',
      provenance: {
        surface: 'CREATOR_WEBSITES',
        required: true,
        crawlerTelemetry: { mode: 'STATIC', pagesInspected: 3, requestsStarted: 3, requestsFinished: 3, clicksSucceeded: 0, crawlStartedAt: '2026-12-14T01:00:00.000Z' },
      },
    });
    assert.equal(billableInspectionAttempts([processedStatic, deferredRendered, genuine]), 1);
  });

  it('a genuine leased attempt inside the saturation window under a different lease still bills', () => {
    const saturated = obs({
      failureClass: 'RENDERED_FALLBACK_SATURATED',
      workLeaseToken: 'lease-A',
      observedAt: '2026-12-14T00:00:00.000Z',
      provenance: {
        surface: 'CREATOR_WEBSITES', required: true,
        crawlerTelemetry: { mode: 'RENDERED', pagesInspected: 0, requestsStarted: 0, requestsFinished: 0, clicksSucceeded: 0, crawlStartedAt: '2026-12-14T00:00:00.000Z' },
      },
    });
    const genuine = obs({
      outcome: 'INSPECTED_NO_MATCH',
      failureClass: null,
      workLeaseToken: 'lease-B',
      observedAt: '2026-12-14T00:01:00.000Z',
      provenance: {
        surface: 'CREATOR_WEBSITES', required: true,
        crawlerTelemetry: { mode: 'STATIC', pagesInspected: 2, requestsStarted: 2, requestsFinished: 2, clicksSucceeded: 0, crawlStartedAt: '2026-12-14T00:01:00.000Z' },
      },
    });
    assert.equal(billableInspectionAttempts([saturated, genuine]), 1);
  });

  it('projection of a mixed saturation claim stays constraint-consistent (never executed, zero attempts)', () => {
    const { rows } = projectCommunityAcquisitionWork([
      obs({
        outcome: 'INSPECTED_NO_MATCH', failureClass: null, workLeaseToken: 'lease-mixed',
        observedAt: '2026-12-14T00:00:10.000Z',
        provenance: {
          surface: 'CREATOR_WEBSITES', required: true,
          crawlerTelemetry: { mode: 'STATIC', pagesInspected: 2, requestsStarted: 2, requestsFinished: 2, clicksSucceeded: 0, crawlStartedAt: '2026-12-14T00:00:00.000Z' },
        },
      }),
      obs({
        failureClass: 'RENDERED_FALLBACK_SATURATED', workLeaseToken: 'lease-mixed',
        observedAt: '2026-12-14T00:00:00.000Z',
        provenance: {
          surface: 'CREATOR_WEBSITES', required: true,
          crawlerTelemetry: { mode: 'RENDERED', pagesInspected: 0, requestsStarted: 0, requestsFinished: 0, clicksSucceeded: 0, crawlStartedAt: '2026-12-14T00:00:00.000Z' },
        },
      }),
    ]);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].attempts, 0);
    assert.equal(rows[0].neverExecuted, true);
    assert.equal(rows[0].neverBrowserExecuted, true);
    assert.equal(rows[0].state, 'PARKED_INFRA');
  });

  it('unleashed genuine retry with its own crawl anchor inside the window still bills', () => {
    const saturated = obs({
      failureClass: 'RENDERED_FALLBACK_SATURATED',
      observedAt: '2026-12-14T00:00:00.000Z',
      provenance: {
        surface: 'CREATOR_WEBSITES', required: true,
        crawlerTelemetry: { mode: 'RENDERED', pagesInspected: 0, requestsStarted: 0, requestsFinished: 0, clicksSucceeded: 0, crawlStartedAt: '2026-12-14T00:00:00.000Z' },
      },
    });
    const genuine = obs({
      outcome: 'INSPECTED_NO_MATCH',
      failureClass: null,
      observedAt: '2026-12-14T00:01:00.000Z',
      provenance: {
        surface: 'CREATOR_WEBSITES', required: true,
        crawlerTelemetry: { mode: 'STATIC', pagesInspected: 2, requestsStarted: 2, requestsFinished: 2, clicksSucceeded: 0, crawlStartedAt: '2026-12-14T00:01:00.000Z' },
      },
    });
    assert.equal(billableInspectionAttempts([saturated, genuine]), 1);
  });

  it('static FOUND in a saturation-deferred claim does not resolve the work', () => {
    const foundStatic = obs({
      outcome: 'FOUND', failureClass: null, workLeaseToken: 'lease-found-sat',
      observedAt: '2026-12-14T00:00:10.000Z',
      provenance: {
        surface: 'CREATOR_WEBSITES', required: true,
        crawlerTelemetry: { mode: 'STATIC', pagesInspected: 1, requestsStarted: 1, requestsFinished: 1, clicksSucceeded: 0, crawlStartedAt: '2026-12-14T00:00:00.000Z' },
      },
    });
    const deferred = obs({
      failureClass: 'RENDERED_FALLBACK_SATURATED', workLeaseToken: 'lease-found-sat',
      observedAt: '2026-12-14T00:00:00.000Z',
      provenance: {
        surface: 'CREATOR_WEBSITES', required: true,
        crawlerTelemetry: { mode: 'RENDERED', pagesInspected: 0, requestsStarted: 0, requestsFinished: 0, clicksSucceeded: 0, crawlStartedAt: '2026-12-14T00:00:00.000Z' },
      },
    });
    const effective = selectEffectiveInspectionObservation([foundStatic, deferred]);
    assert.equal(effective?.failureClass, 'RENDERED_FALLBACK_SATURATED');
    assert.equal(resolveCommunityWorkState(effective!, 0, 3).state, 'PARKED_INFRA');
    // A FOUND from a later genuine claim still wins outright.
    const laterFound = obs({
      outcome: 'FOUND', failureClass: null, workLeaseToken: 'lease-later',
      observedAt: '2026-12-14T02:00:00.000Z',
      provenance: {
        surface: 'CREATOR_WEBSITES', required: true,
        crawlerTelemetry: { mode: 'RENDERED', pagesInspected: 1, requestsStarted: 1, requestsFinished: 1, clicksSucceeded: 0, crawlStartedAt: '2026-12-14T02:00:00.000Z' },
      },
    });
    assert.equal(selectEffectiveInspectionObservation([foundStatic, deferred, laterFound])?.outcome, 'FOUND');
    // Stale claim finishing late must not hide the newer claim's FOUND.
    const staleStatic = obs({
      outcome: 'FOUND', failureClass: null, workLeaseToken: 'lease-stale',
      observedAt: '2026-12-14T03:00:10.000Z',
      provenance: {
        surface: 'CREATOR_WEBSITES', required: true,
        crawlerTelemetry: { mode: 'STATIC', pagesInspected: 1, requestsStarted: 1, requestsFinished: 1, clicksSucceeded: 0, crawlStartedAt: '2026-12-14T03:00:00.000Z' },
      },
    });
    const staleDeferred = obs({
      failureClass: 'RENDERED_FALLBACK_SATURATED', workLeaseToken: 'lease-stale',
      observedAt: '2026-12-14T03:00:00.000Z',
      provenance: {
        surface: 'CREATOR_WEBSITES', required: true,
        crawlerTelemetry: { mode: 'RENDERED', pagesInspected: 0, requestsStarted: 0, requestsFinished: 0, clicksSucceeded: 0, crawlStartedAt: '2026-12-14T03:00:00.000Z' },
      },
    });
    const newerClaimFound = obs({
      outcome: 'FOUND', failureClass: null, workLeaseToken: 'lease-newer',
      observedAt: '2026-12-14T03:00:05.000Z',
      provenance: {
        surface: 'CREATOR_WEBSITES', required: true,
        crawlerTelemetry: { mode: 'RENDERED', pagesInspected: 1, requestsStarted: 1, requestsFinished: 1, clicksSucceeded: 0, crawlStartedAt: '2026-12-14T03:00:05.000Z' },
      },
    });
    const effectiveAfterStale = selectEffectiveInspectionObservation([staleStatic, staleDeferred, newerClaimFound]);
    assert.equal(effectiveAfterStale?.outcome, 'FOUND', 'newer claim FOUND must not be hidden as saturation by a stale claim group');
    assert.notEqual(effectiveAfterStale?.failureClass, 'RENDERED_FALLBACK_SATURATED');
  });

  it('upstream RATE_LIMIT after executed work is genuine work, not a deferral', () => {
    const rateLimited = obs({
      failureClass: 'RATE_LIMITED',
      provenance: {
        surface: 'CREATOR_WEBSITES',
        required: true,
        crawlerTelemetry: { mode: 'RENDERED', pagesInspected: 2, requestsStarted: 2, requestsFinished: 2, clicksSucceeded: 0 },
      },
    });
    assert.equal(countsTowardAttemptBudget(rateLimited), true);
    assert.equal(billableInspectionAttempts([rateLimited]), 1);
  });

  it('bare HTTP errors are not bot-walls (stay retryable to the cap)', () => {
    const latest = obs({ failureClass: 'HTTP_403' });
    assert.equal(resolveCommunityWorkState(latest, 1, 3).state, 'PENDING');
  });
});

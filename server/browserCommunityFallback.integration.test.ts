import test from 'node:test';
import assert from 'node:assert/strict';
import { attachStaticTierTrail, routingPriorityForAdmission, runChannelInspection as runChannelInspectionImpl, staticTierTrailEntry } from './inspector';
import { classifyAdmissionRoute } from './admissionRouting';
import { runChannelInspectionForTest as runChannelInspection } from './testCrawlHelpers';
import type { BrowserFallbackResult } from './browserCommunityFallback';

const staticNoMatchFetch: typeof fetch = async () => new Response(
  '<html><body><a href="/about">About</a><p>Trading education</p></body></html>',
  { status: 200, headers: { 'content-type': 'text/html' } },
);

const baseInput = {
  channelId: 'UC_RENDERED_FALLBACK_TEST',
  channelBio: 'Trading creator with an official website.',
  channelLinks: ['https://creator.example/'],
  videoDescriptions: ['', '', '', '', ''],
  externalFetchImpl: staticNoMatchFetch,
};

test('confirmed trading creator escalates static website no-match and retains rendered Discord candidate', async () => {
  let renderedCalls = 0;
  const renderedFallback = async (): Promise<BrowserFallbackResult> => {
    renderedCalls++;
    return {
      foundInvite: 'TraderRoom123',
      foundLocation: 'https://creator.example/community',
      inspectedPages: 2,
      scrolls: 1,
      clicks: 1,
      complete: true,
      retryable: false,
      detail: 'Discord invite discovered by rendered fallback',
    };
  };

  const result = await runChannelInspection({
    ...baseInput,
    creatorLikelyTrading: true,
    renderedFallback,
  });

  assert.equal(renderedCalls, 1);
  assert.equal(result.foundInvite, 'TraderRoom123');
  assert.equal(result.acquisitionStatus, 'FOUND');
  assert.ok(result.discordCandidates?.some(candidate => candidate.nativeInviteCode === 'TraderRoom123'));
  assert.ok(result.acquisitionOutcomes?.some(observation => observation.surface === 'CREATOR_WEBSITES' && observation.required && observation.outcome === 'FOUND'));
});

test('non-trading creator never invokes rendered fallback after static website no-match', async () => {
  let renderedCalls = 0;
  const renderedFallback = async (): Promise<BrowserFallbackResult> => {
    renderedCalls++;
    throw new Error('browser must not launch');
  };

  const result = await runChannelInspection({
    ...baseInput,
    creatorLikelyTrading: false,
    renderedFallback,
  });

  assert.equal(renderedCalls, 0);
  assert.equal(result.foundInvite, null);
});

test('browser runtime launch failure remains globally classified and retryable', async () => {
  const renderedFallback = async (): Promise<BrowserFallbackResult> => ({
    foundInvite: null,
    inspectedPages: 0,
    scrolls: 0,
    clicks: 0,
    complete: false,
    retryable: true,
    failureClass: 'BROWSER_PERMISSION_DENIED',
    detail: 'browser launch failed under the production runtime user',
  });
  const result = await runChannelInspection({
    ...baseInput,
    creatorLikelyTrading: true,
    renderedFallback,
  });
  const observation = result.acquisitionOutcomes?.find(item => item.failureClass === 'BROWSER_PERMISSION_DENIED');
  assert.ok(observation);
  assert.equal(result.retryDirective?.code, 'BROWSER_RUNTIME_UNAVAILABLE');
  assert.equal(result.retryDirective?.attemptFree, true);
});

test('rendered acquisition failure becomes required retryable uncertainty', async () => {
  const renderedFallback = async (): Promise<BrowserFallbackResult> => ({
    foundInvite: null,
    inspectedPages: 1,
    scrolls: 0,
    clicks: 0,
    complete: false,
    retryable: true,
    detail: 'Rendered acquisition budget expired before coverage completed',
  });

  const result = await runChannelInspection({
    ...baseInput,
    creatorLikelyTrading: true,
    renderedFallback,
  });

  // One inspected page is useful partial evidence: it must not collapse into
  // "unavailable". The observation stays required and retryable (uncertainty
  // with retry ownership), classified as partial rather than failed.
  const renderedObservation = result.acquisitionOutcomes?.find(observation => observation.failureClass === 'RENDERED_PARTIAL_COVERAGE');
  assert.ok(renderedObservation);
  assert.equal(renderedObservation?.required, true);
  assert.equal(renderedObservation?.retryable, true);
  assert.equal(renderedObservation?.outcome, 'PARTIALLY_INSPECTED');
  assert.equal(result.acquisitionStatus, 'PARTIALLY_INSPECTED');
});

test('routingPriorityForAdmission returns only finite numeric priority', () => {
  assert.equal(routingPriorityForAdmission(undefined), undefined);
  assert.equal(routingPriorityForAdmission(null), undefined);
  assert.equal(routingPriorityForAdmission({}), undefined);
  assert.equal(routingPriorityForAdmission({ priority: '100' }), undefined);
  assert.equal(routingPriorityForAdmission({ priority: null }), undefined);
  assert.equal(routingPriorityForAdmission({ priority: Number.NaN }), undefined);
  assert.equal(routingPriorityForAdmission({ priority: Number.POSITIVE_INFINITY }), undefined);
  assert.equal(routingPriorityForAdmission({ priority: Number.NEGATIVE_INFINITY }), undefined);
  assert.equal(routingPriorityForAdmission({ priority: 100 }), 100);
  assert.equal(routingPriorityForAdmission({ priority: 0 }), 0);
  assert.equal(routingPriorityForAdmission({ priority: -5 }), -5);
});

test('fresh seed admission priority falls back to the surface score when ledger priority is absent', () => {
  const low = { url: 'https://creator.example/video/abc', source: 'VIDEO_1_DESCRIPTION' };
  const lowPriority = routingPriorityForAdmission(low);
  assert.equal(lowPriority, 30);
  assert.equal(classifyAdmissionRoute({ url: low.url, priority: lowPriority }).route, 'STATIC_ONLY');

  const ledger = { ...low, priority: 100 };
  assert.equal(routingPriorityForAdmission(ledger), 100);
  assert.equal(classifyAdmissionRoute({ url: ledger.url, priority: routingPriorityForAdmission(ledger) }).route, 'BROWSER_ELIGIBLE');
});

test('attachStaticTierTrail preserves valid static and rendered telemetry', () => {
  const staticObservation = {
    requestedUrl: 'https://creator.example/community',
    finalUrl: 'https://creator.example/community?ignored=1',
    telemetry: {
      mode: 'STATIC',
      redirectsFollowed: 2,
      pagesInspected: 1,
      requestsStarted: 4,
      dropReasons: { duplicate: 2 },
      experimentAttribution: { policies: ['p1'], admittedSeeds: 3 },
      workerInstanceId: 'worker-a',
    },
  };
  attachStaticTierTrail([staticObservation], 'INSPECTED_NO_MATCH', 'https://creator.example/community');
  const staticTelemetry = staticObservation.telemetry as Record<string, any>;
  assert.equal(staticTelemetry.mode, 'STATIC');
  assert.equal(staticTelemetry.redirectsFollowed, 2);
  assert.equal(staticTelemetry.pagesInspected, 1);
  assert.equal(staticTelemetry.requestsStarted, 4);
  assert.deepEqual(staticTelemetry.dropReasons, { duplicate: 2 });
  assert.equal(staticTelemetry.workerInstanceId, 'worker-a');
  assert.equal(staticTelemetry.experimentAttribution.admittedSeeds, 3);
  assert.deepEqual(staticTelemetry.tierTrail, [{
    engine: 'static',
    disposition: 'inspected',
    outcome: 'INSPECTED_NO_MATCH',
    finalUrl: 'https://creator.example/community?ignored=1',
  }]);

  const renderedObservation = {
    requestedUrl: 'https://creator.example/community',
    telemetry: {
      mode: 'RENDERED',
      requestsStarted: 3,
      pagesInspected: 1,
      tierTrail: [{ engine: 'moli', disposition: 'inspected', outcome: 'complete-no-match' }],
    },
  };
  attachStaticTierTrail([renderedObservation], 'INSPECTED_NO_MATCH', 'https://creator.example/community');
  const renderedTelemetry = renderedObservation.telemetry as Record<string, any>;
  assert.equal(renderedTelemetry.mode, 'RENDERED');
  assert.equal(renderedTelemetry.requestsStarted, 3);
  assert.deepEqual(renderedTelemetry.tierTrail, [{ engine: 'moli', disposition: 'inspected', outcome: 'complete-no-match' }], 'existing non-empty trail is never overwritten');

  const emptyTrailObservation = {
    requestedUrl: 'https://creator.example/community',
    telemetry: { mode: 'RENDERED', requestsStarted: 1, pagesInspected: 1, tierTrail: [] },
  };
  attachStaticTierTrail([emptyTrailObservation], 'FOUND', 'https://creator.example/community');
  const emptyTrailTelemetry = emptyTrailObservation.telemetry as Record<string, any>;
  assert.equal(emptyTrailTelemetry.mode, 'RENDERED');
  assert.deepEqual(emptyTrailTelemetry.tierTrail, [{
    engine: 'static',
    disposition: 'inspected',
    outcome: 'FOUND',
    finalUrl: 'https://creator.example/community',
  }]);
});

test('attachStaticTierTrail rebuilds malformed telemetry through the static sanitizer', () => {
  const observation = {
    requestedUrl: 'https://creator.example/community',
    finalUrl: 'https://creator.example/home',
    telemetry: {
      mode: 'LEGACY',
      redirectsFollowed: -4,
      pagesInspected: 2.9,
      requestsStarted: 'invalid',
      requestsFinished: -1,
      clicksStarted: -2,
      dropReasons: { duplicate: 2, nonsense: 9 },
      experimentAttribution: { policies: ['p1'], admittedSeeds: 2 },
      workerInstanceId: 'worker-7',
      acquisitionLane: 'DISCOVERY',
      acquisitionJobType: 'COMMUNITY_ACQUISITION',
      lastLifecycleStage: 'PAGE_PROCESSED',
    },
  };
  attachStaticTierTrail([observation], 'INSPECTED_NO_MATCH', 'https://creator.example/community');
  const telemetry = observation.telemetry as Record<string, any>;
  assert.equal(telemetry.mode, 'STATIC');
  assert.equal(telemetry.redirectsFollowed, 0);
  assert.equal(telemetry.pagesInspected, 2);
  assert.equal(telemetry.requestsStarted, 0);
  assert.equal(telemetry.requestsFinished, 0);
  assert.equal(telemetry.clicksStarted, 0);
  assert.deepEqual(telemetry.dropReasons, { duplicate: 2 });
  assert.equal(telemetry.experimentAttribution.policies[0], 'p1');
  assert.equal(telemetry.experimentAttribution.admittedSeeds, 2);
  assert.equal(telemetry.workerInstanceId, 'worker-7');
  assert.equal(telemetry.acquisitionLane, 'DISCOVERY');
  assert.equal(telemetry.acquisitionJobType, 'COMMUNITY_ACQUISITION');
  assert.equal(telemetry.lastLifecycleStage, undefined, 'rendered-only diagnostics are dropped on static rows');
  assert.deepEqual(telemetry.tierTrail, [{
    engine: 'static',
    disposition: 'inspected',
    outcome: 'INSPECTED_NO_MATCH',
    finalUrl: 'https://creator.example/home',
  }]);

  const missingTelemetry: Array<{ requestedUrl: string; finalUrl?: string; telemetry?: unknown }> = [{ requestedUrl: 'https://creator.example/missing' }];
  attachStaticTierTrail(missingTelemetry, 'ACQUISITION_FAILED', 'https://creator.example/missing');
  const rebuilt = missingTelemetry[0].telemetry as Record<string, any>;
  assert.equal(rebuilt.mode, 'STATIC');
  assert.equal(rebuilt.redirectsFollowed, 0);
  assert.equal(rebuilt.pagesInspected, 0);
  assert.deepEqual(rebuilt.tierTrail, [{
    engine: 'static',
    disposition: 'attempted-failed',
    outcome: 'ACQUISITION_FAILED',
    finalUrl: 'https://creator.example/missing',
  }]);

  const invalidTrail = [{
    requestedUrl: 'https://creator.example/trail',
    telemetry: { mode: 'BOGUS', tierTrail: [{ engine: '', disposition: 'inspected' }] },
  }];
  attachStaticTierTrail(invalidTrail, 'INSPECTED_NO_MATCH', 'https://creator.example/trail');
  assert.deepEqual((invalidTrail[0].telemetry as Record<string, any>).tierTrail, [{
    engine: 'static',
    disposition: 'inspected',
    outcome: 'INSPECTED_NO_MATCH',
    finalUrl: 'https://creator.example/trail',
  }]);

  assert.deepEqual(
    staticTierTrailEntry([{ requestedUrl: 'https://other.example', finalUrl: 'https://other.example/x' }], 'FOUND', 'https://creator.example'),
    { engine: 'static', disposition: 'inspected', outcome: 'FOUND', finalUrl: 'https://other.example/x' },
  );
  const empty: Array<{ telemetry?: unknown }> = [];
  attachStaticTierTrail(empty, 'FOUND', 'https://creator.example');
  assert.deepEqual(empty, []);
});

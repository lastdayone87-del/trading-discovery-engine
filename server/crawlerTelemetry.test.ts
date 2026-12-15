import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { isCeilingKind, isRenderedCoverageReason, renderedCrawlerTelemetry, resolveRenderedCoverageReason, safeCrawlerTelemetry, sanitizeNavigationPolicyExcluded, staticCrawlerTelemetry, workerInstanceId } from './crawlerTelemetry';

test('static telemetry records redirect/page/budget measurements without changing outcome semantics', () => {
  const telemetry = staticCrawlerTelemetry({ redirectsFollowed: 2, pagesInspected: 3, ceiling: 'queue-cap' });
  const { workerInstanceId: instance, ...stable } = telemetry;
  assert.deepEqual(stable, {
    mode: 'STATIC',
    redirectsFollowed: 2,
    pagesInspected: 3,
    budgetExhausted: true,
    ceiling: { kind: 'queue-cap' },
    clicksStarted: 0,
    clicksSucceeded: 0,
    clicksFailed: 0,
    requestsStarted: 0,
    requestsFinished: 0,
    requestsFailed: 0,
    navigationTimeouts: 0,
    blockedRequests: 0,
    rateLimitedRequests: 0,
    hostBackoffsApplied: 0,
  });
  assert.match(instance || '', /^.+:\d+:[0-9a-f]{8}$/);
});

test('static telemetry without a ceiling never claims budget exhaustion', () => {
  const clean = staticCrawlerTelemetry({ redirectsFollowed: 1, pagesInspected: 1 });
  assert.equal(clean.budgetExhausted, false);
  assert.equal(clean.ceiling, undefined);
});

test('ceiling taxonomy rejects unknown kinds', () => {
  assert.equal(isCeilingKind('queue-cap'), true);
  assert.equal(isCeilingKind('total-timeout'), true);
  assert.equal(isCeilingKind('http-error'), false);
  assert.equal(isCeilingKind(null), false);
});

test('rendered telemetry preserves bounded click/request counters without mislabeling budget', () => {
  const telemetry = renderedCrawlerTelemetry({
    inspectedPages: 6,
    clicks: 2,
    complete: false,
    telemetry: {
      requestsStarted: 6,
      requestsFinished: 5,
      requestsFailed: 1,
      clicksStarted: 4,
      clicksFailed: 2,
      navigationTimeouts: 1,
      blockedRequests: 1,
      hostBackoffsApplied: 3,
    },
  });
  assert.equal(telemetry.mode, 'RENDERED');
  assert.equal(telemetry.pagesInspected, 6);
  assert.equal(telemetry.clicksSucceeded, 2);
  assert.equal(telemetry.clicksFailed, 2);
  // Incomplete without budget expiry must not claim budget exhaustion:
  // blocked/transient failures are incomplete for non-budget reasons.
  assert.equal(telemetry.budgetExhausted, false);
  assert.equal(telemetry.navigationTimeouts, 1);
  assert.equal(telemetry.blockedRequests, 1);
  assert.equal(telemetry.hostBackoffsApplied, 3);
});

test('rendered telemetry marks budget exhaustion only on real budget expiry', () => {
  const timedOut = renderedCrawlerTelemetry({ inspectedPages: 3, clicks: 0, complete: false, timedOut: true, telemetry: { requestsStarted: 3 } });
  assert.equal(timedOut.budgetExhausted, true);
  const clean = renderedCrawlerTelemetry({ inspectedPages: 3, clicks: 0, complete: true, telemetry: { requestsStarted: 3 } });
  assert.equal(clean.budgetExhausted, false);
  const zeroPage = renderedCrawlerTelemetry({ inspectedPages: 0, clicks: 0, complete: false, telemetry: { requestsStarted: 0 } });
  assert.equal(zeroPage.budgetExhausted, false);
});

test('safe telemetry rejects malformed mode and clamps malformed counters', () => {
  assert.equal(safeCrawlerTelemetry({ mode: 'UNKNOWN' }), undefined);
  const telemetry = safeCrawlerTelemetry({ mode: 'STATIC', pagesInspected: -4, redirectsFollowed: 2.8, clicksFailed: 'bad', budgetExhausted: true });
  assert.equal(telemetry?.pagesInspected, 0);
  assert.equal(telemetry?.redirectsFollowed, 2);
  assert.equal(telemetry?.clicksFailed, 0);
  assert.equal(telemetry?.budgetExhausted, true);
  const capped = safeCrawlerTelemetry({
    mode: 'RENDERED',
    pagesInspected: 1,
    controlsEnumeratedTotal: 5_000_000,
    popupTargets: Number.MAX_SAFE_INTEGER,
    frameCount: 1_000_001,
    coverageReason: 'BOUNDED',
  });
  assert.equal(capped?.controlsEnumeratedTotal, 999999, 'P0.2 counters use the same hard cap as other taxonomy counters');
  assert.equal(capped?.popupTargets, 999999);
  assert.equal(capped?.frameCount, 999999);
});

test('rendered telemetry strips invalid spread-carried coverage values', () => {
  const dirty = renderedCrawlerTelemetry({
    inspectedPages: 1,
    clicks: 0,
    complete: true,
    telemetry: {
      navigationPolicyExcluded: { 'not-a-reason': 3 } as never,
      coverageReason: 'PARTIAL' as never,
    },
  });
  assert.equal(dirty.navigationPolicyExcluded, undefined, 'an invalid exclusion map must not survive the spread');
  assert.equal(dirty.coverageReason, undefined, 'an invalid coverage reason must not survive the spread');

  const clean = renderedCrawlerTelemetry({
    inspectedPages: 1,
    clicks: 0,
    complete: true,
    telemetry: {
      navigationPolicyExcluded: { 'admission-rejected': 2, 'not-a-reason': 9 } as never,
      coverageReason: 'BOUNDED',
    },
  });
  assert.deepEqual(clean.navigationPolicyExcluded, { 'admission-rejected': 2 });
  assert.equal(clean.coverageReason, 'BOUNDED');
});

test('worker instance id is stable per process and identifies host and pid', () => {
  assert.equal(workerInstanceId(), workerInstanceId());
  assert.match(workerInstanceId(), /^.+:\d+:[0-9a-f]{8}$/);
  assert.equal(workerInstanceId().split(':')[1], String(process.pid));
});

test('rendered constructor stamps this-process instance attribution', () => {
  const telemetry = renderedCrawlerTelemetry({ inspectedPages: 1, clicks: 0, complete: true });
  assert.equal(telemetry.workerInstanceId, workerInstanceId());
});

test('rendered constructor preserves lifecycle stage, zero-page reason, and cause', () => {
  const telemetry = renderedCrawlerTelemetry({
    inspectedPages: 0,
    clicks: 0,
    complete: false,
    telemetry: {
      requestsStarted: 0,
      lastLifecycleStage: 'CRAWLER_RUNNING',
      zeroPageReason: 'CRAWLER_RETURNED_WITHOUT_REQUESTS',
      launchCauseSnippet: 'boom',
    },
  });
  assert.equal(telemetry.lastLifecycleStage, 'CRAWLER_RUNNING');
  assert.equal(telemetry.zeroPageReason, 'CRAWLER_RETURNED_WITHOUT_REQUESTS');
  assert.equal(telemetry.launchCauseSnippet, 'boom');
});

test('safe telemetry round-trips new diagnostic fields to the ledger', () => {
  const telemetry = safeCrawlerTelemetry({
    mode: 'RENDERED',
    pagesInspected: 0,
    requestsStarted: 0,
    lastLifecycleStage: 'HANDLER_ENTERED',
    zeroPageReason: 'HANDLER_ENTERED_NO_PAGES',
    launchCauseSnippet: '  spaced\ncause ',
    workerInstanceId: 'replica-a:123',
  });
  assert.equal(telemetry?.lastLifecycleStage, 'HANDLER_ENTERED');
  assert.equal(telemetry?.zeroPageReason, 'HANDLER_ENTERED_NO_PAGES');
  assert.equal(telemetry?.launchCauseSnippet, 'spaced cause');
  assert.equal(telemetry?.workerInstanceId, 'replica-a:123');
});

test('safe telemetry round-trips bounded control-offset advances', () => {
  const rendered = safeCrawlerTelemetry({
    mode: 'RENDERED',
    pagesInspected: 1,
    evidenceControlsTotal: 70,
    evidenceControlsClicked: 4,
    evidenceControlsFailed: 1,
    evidenceControlsSkipped: 60,
    evidenceControlsNavigableOnly: true,
    evidenceControlsUncertified: true,
    evidenceControlsOffsetAdvance: 8,
  });
  assert.equal(rendered?.evidenceControlsTotal, 70);
  assert.equal(rendered?.evidenceControlsOffsetAdvance, 8);
  assert.equal(rendered?.evidenceControlsNavigableOnly, true);
  assert.equal(rendered?.evidenceControlsUncertified, true);

  const zero = safeCrawlerTelemetry({ mode: 'RENDERED', pagesInspected: 1, evidenceControlsOffsetAdvance: 0 });
  assert.equal(zero?.evidenceControlsOffsetAdvance, undefined, 'a zero advance is sparse, not a stored zero');
  const negative = safeCrawlerTelemetry({ mode: 'RENDERED', pagesInspected: 1, evidenceControlsOffsetAdvance: -4 });
  assert.equal(negative?.evidenceControlsOffsetAdvance, undefined, 'negative advances are dropped');
  const oversized = safeCrawlerTelemetry({
    mode: 'RENDERED',
    pagesInspected: 1,
    evidenceControlsTotal: Number.MAX_SAFE_INTEGER,
    evidenceControlsClicked: 1e12,
    evidenceControlsFailed: 1e12,
    evidenceControlsSkipped: 1e12,
    evidenceControlsOffsetAdvance: 10_000,
  });
  assert.equal(oversized?.evidenceControlsTotal, 999999, 'aggregate control counts use the persisted counter bound');
  assert.equal(oversized?.evidenceControlsClicked, 999999);
  assert.equal(oversized?.evidenceControlsFailed, 999999);
  assert.equal(oversized?.evidenceControlsSkipped, 999999);
  assert.equal(oversized?.evidenceControlsOffsetAdvance, 64, 'the offset cannot index past the 64-control evaluation window');
  const staticRow = safeCrawlerTelemetry({ mode: 'STATIC', pagesInspected: 1, evidenceControlsOffsetAdvance: 8, evidenceControlsUncertified: true });
  assert.equal(staticRow?.evidenceControlsOffsetAdvance, undefined, 'control offsets are rendered-only');
  assert.equal(staticRow?.evidenceControlsUncertified, undefined, 'uncertified control windows are rendered-only');
});

test('coverage reason distinguishes complete, bounded, policy, context, and unknown runs', () => {
  assert.equal(isRenderedCoverageReason('COMPLETE'), true);
  assert.equal(isRenderedCoverageReason('PARTIAL'), false);
  assert.equal(resolveRenderedCoverageReason({ pagesInspected: 0 }), 'UNKNOWN');
  assert.equal(resolveRenderedCoverageReason({ pagesInspected: 1 }), 'COMPLETE');
  assert.equal(resolveRenderedCoverageReason({ pagesInspected: 1, budgetExhausted: true }), 'BOUNDED');
  assert.equal(resolveRenderedCoverageReason({ pagesInspected: 1, interactionGap: true }), 'BOUNDED');
  assert.equal(resolveRenderedCoverageReason({ pagesInspected: 1, scrollCapReachedStillGrowing: true }), 'BOUNDED');
  assert.equal(
    resolveRenderedCoverageReason({ pagesInspected: 1, contextUnknown: true }),
    'BOUNDED',
    'abandoned context sampling prevents a COMPLETE claim',
  );
  assert.equal(
    resolveRenderedCoverageReason({ pagesInspected: 1, structuralHintRejected: 2 }),
    'COMPLETE',
    'hint-rejected structural disclosures are recovered into the click set by P1.1',
  );
  assert.equal(
    resolveRenderedCoverageReason({ pagesInspected: 1, iconLabelRecovered: 1 }),
    'COMPLETE',
    'icon-label recoveries are clicked by P1.2, so they no longer imply an unexamined destination',
  );  assert.equal(
    resolveRenderedCoverageReason({ pagesInspected: 1, unresolvedFailedRequests: 1 }),
    'BOUNDED',
    'a terminally failed child request can hide a destination, so it is not COMPLETE',
  );
  assert.equal(resolveRenderedCoverageReason({ pagesInspected: 1, unresolvedFailedRequests: 0 }), 'COMPLETE');
  assert.equal(resolveRenderedCoverageReason({ pagesInspected: 1, frameCount: 1 }), 'CONTEXT_UNREACHABLE');
  assert.equal(resolveRenderedCoverageReason({ pagesInspected: 1, shadowRootCount: 1 }), 'CONTEXT_UNREACHABLE');
  assert.equal(resolveRenderedCoverageReason({ pagesInspected: 1, closedShadowRootCount: 1 }), 'CONTEXT_UNREACHABLE');
  assert.equal(resolveRenderedCoverageReason({ pagesInspected: 1, declarativeClosedShadowRootCount: 1 }), 'CONTEXT_UNREACHABLE');
  assert.equal(resolveRenderedCoverageReason({ pagesInspected: 1, declarativeShadowScanGap: 1 }), 'BOUNDED');
  assert.equal(resolveRenderedCoverageReason({ pagesInspected: 1, candidateCapTruncated: 1 }), 'BOUNDED');
  assert.equal(resolveRenderedCoverageReason({ pagesInspected: 1, popupTargets: 1 }), 'CONTEXT_UNREACHABLE');
  assert.equal(resolveRenderedCoverageReason({ pagesInspected: 1, opaqueInteractiveControls: 1 }), 'CONTEXT_UNREACHABLE');
  assert.equal(
    resolveRenderedCoverageReason({ pagesInspected: 1, requiredUnvisited: 2 }),
    'BOUNDED',
    'required-but-unvisited work is a bounded traversal gap even when no queue stat proves it',
  );
  assert.equal(
    resolveRenderedCoverageReason({ pagesInspected: 1, popupDestinationsDropped: 1 }),
    'BOUNDED',
    'a captured but unvisited same-origin popup is a bounded gap',
  );
  assert.equal(
    resolveRenderedCoverageReason({ pagesInspected: 1, revealedSameOriginDropped: 1 }),
    'BOUNDED',
    'an admitted but unvisited revealed link is a bounded gap',
  );
  assert.equal(
    resolveRenderedCoverageReason({ pagesInspected: 1, navigationPolicyExcluded: { 'admission-rejected': 3 } }),
    'COMPLETE',
    'format/security rejections are not unexamined navigation',
  );
  assert.equal(
    resolveRenderedCoverageReason({ pagesInspected: 1, navigationPolicyExcluded: { 'cross-origin-disallowed': 3 } }),
    'POLICY_EXCLUDED',
  );
  assert.equal(
    resolveRenderedCoverageReason({ pagesInspected: 1, navigationPolicyExcluded: { 'hint-rejected': 3 } }),
    'COMPLETE',
    'hint-rejected is measured separately and is not a policy exclusion by itself',
  );
  assert.equal(
    resolveRenderedCoverageReason({ pagesInspected: 1, unrecoveredNavigation: true }),
    'POLICY_EXCLUDED',
    'an observed but unfollowed structural navigation is not complete coverage',
  );
  // Stronger evidence wins: a named ceiling is BOUNDED even when context and
  // policy exclusions are also present.
  assert.equal(
    resolveRenderedCoverageReason({
      pagesInspected: 1,
      budgetExhausted: true,
      frameCount: 2,
      navigationPolicyExcluded: { 'cross-origin-disallowed': 1 },
    }),
    'BOUNDED',
  );
});

test('navigation exclusion sanitizer keeps only the closed taxonomy and bounded counts', () => {
  assert.deepEqual(
    sanitizeNavigationPolicyExcluded({
      'admission-rejected': 3,
      'cross-origin-disallowed': 2.9,
      'hint-rejected': 0,
      'control-slice': -1,
      'not-a-reason': 9,
      'invalid-protocol': '5',
      'destination-budget': Number.POSITIVE_INFINITY,
    }),
    { 'admission-rejected': 3, 'cross-origin-disallowed': 2 },
  );
  assert.deepEqual(sanitizeNavigationPolicyExcluded(null), {});
});

test('safe telemetry round-trips P0.2 navigation-coverage fields on rendered rows only', () => {
  const rendered = safeCrawlerTelemetry({
    mode: 'RENDERED',
    pagesInspected: 2,
    controlsEnumeratedTotal: 120,
    controlsHintRejected: 30,
    controlsStructuralNavigation: 12,
    controlsStructuralHintRejected: 9,
    controlsStructuralDisclosure: 5,
    controlsStructuralUnrecovered: 2,
    controlsIconLabelRecovered: 4,
    popupTargets: 3,
    popupCaptured: 2,
    popupDestinationsDropped: 1,
    revealedSameOriginAdmitted: 2,
    revealedSameOriginDropped: 1,
    opaqueInteractiveControls: 2,
    frameCount: 2,
    shadowRootCount: 1,
    closedShadowRootCount: 1,
    declarativeClosedShadowRootCount: 2,
    declarativeShadowScanGap: 1,
    candidateCapTruncated: 3,
    baseHrefPresent: true,
    scrollCapReachedStillGrowing: true,
    navigationPolicyExcluded: { 'admission-rejected': 5, 'hint-rejected': 30 },
    coverageReason: 'BOUNDED',
  });
  assert.equal(rendered?.controlsEnumeratedTotal, 120);
  assert.equal(rendered?.controlsHintRejected, 30);
  assert.equal(rendered?.controlsStructuralNavigation, 12);
  assert.equal(rendered?.controlsStructuralHintRejected, 9);
  assert.equal(rendered?.controlsStructuralDisclosure, 5);
  assert.equal(rendered?.controlsStructuralUnrecovered, 2);
  assert.equal(rendered?.controlsIconLabelRecovered, 4);
  assert.equal(rendered?.popupTargets, 3);
  assert.equal(rendered?.popupCaptured, 2);
  assert.equal(rendered?.popupDestinationsDropped, 1);
  assert.equal(rendered?.revealedSameOriginAdmitted, 2);
  assert.equal(rendered?.revealedSameOriginDropped, 1);
  assert.equal(rendered?.opaqueInteractiveControls, 2);
  assert.equal(rendered?.frameCount, 2);
  assert.equal(rendered?.shadowRootCount, 1);
  assert.equal(rendered?.closedShadowRootCount, 1);
  assert.equal(rendered?.declarativeClosedShadowRootCount, 2);
  assert.equal(rendered?.declarativeShadowScanGap, 1);
  assert.equal(rendered?.candidateCapTruncated, 3);
  assert.equal(rendered?.baseHrefPresent, true);
  assert.equal(rendered?.scrollCapReachedStillGrowing, true);
  assert.deepEqual(rendered?.navigationPolicyExcluded, { 'admission-rejected': 5, 'hint-rejected': 30 });
  assert.equal(rendered?.coverageReason, 'BOUNDED');

  const malformed = safeCrawlerTelemetry({
    mode: 'RENDERED',
    pagesInspected: 1,
    controlsEnumeratedTotal: -1,
    frameCount: '2',
    baseHrefPresent: 'yes',
    coverageReason: 'PARTIAL',
    navigationPolicyExcluded: { 'not-a-reason': 2 },
  });
  assert.equal(malformed?.controlsEnumeratedTotal, undefined);
  assert.equal(malformed?.frameCount, undefined);
  assert.equal(malformed?.baseHrefPresent, undefined);
  assert.equal(malformed?.coverageReason, undefined);
  assert.equal(malformed?.navigationPolicyExcluded, undefined);

  const staticRow = safeCrawlerTelemetry({
    mode: 'STATIC',
    pagesInspected: 1,
    controlsEnumeratedTotal: 5,
    controlsHintRejected: 2,
    controlsStructuralNavigation: 1,
    controlsStructuralHintRejected: 1,
    controlsStructuralDisclosure: 1,
    controlsStructuralUnrecovered: 1,
    controlsIconLabelRecovered: 1,
    popupTargets: 1,
    popupCaptured: 1,
    popupDestinationsDropped: 1,
    revealedSameOriginAdmitted: 1,
    revealedSameOriginDropped: 1,
    opaqueInteractiveControls: 1,
    frameCount: 1,
    shadowRootCount: 1,
    closedShadowRootCount: 1,
    declarativeClosedShadowRootCount: 1,
    declarativeShadowScanGap: 1,
    candidateCapTruncated: 1,
    baseHrefPresent: true,
    scrollCapReachedStillGrowing: true,
    navigationPolicyExcluded: { 'admission-rejected': 1 },
    coverageReason: 'COMPLETE',
  });
  assert.equal(staticRow?.controlsEnumeratedTotal, undefined);
  assert.equal(staticRow?.controlsHintRejected, undefined);
  assert.equal(staticRow?.controlsStructuralNavigation, undefined);
  assert.equal(staticRow?.controlsStructuralHintRejected, undefined);
  assert.equal(staticRow?.controlsStructuralDisclosure, undefined);
  assert.equal(staticRow?.controlsStructuralUnrecovered, undefined);
  assert.equal(staticRow?.controlsIconLabelRecovered, undefined);
  assert.equal(staticRow?.popupTargets, undefined);
  assert.equal(staticRow?.popupCaptured, undefined);
  assert.equal(staticRow?.popupDestinationsDropped, undefined);
  assert.equal(staticRow?.revealedSameOriginAdmitted, undefined);
  assert.equal(staticRow?.revealedSameOriginDropped, undefined);
  assert.equal(staticRow?.opaqueInteractiveControls, undefined);
  assert.equal(staticRow?.frameCount, undefined);
  assert.equal(staticRow?.shadowRootCount, undefined);
  assert.equal(staticRow?.closedShadowRootCount, undefined);
  assert.equal(staticRow?.declarativeClosedShadowRootCount, undefined);
  assert.equal(staticRow?.declarativeShadowScanGap, undefined);
  assert.equal(staticRow?.candidateCapTruncated, undefined);
  assert.equal(staticRow?.baseHrefPresent, undefined);
  assert.equal(staticRow?.scrollCapReachedStillGrowing, undefined);
  assert.equal(staticRow?.navigationPolicyExcluded, undefined);
  assert.equal(staticRow?.coverageReason, undefined);
});

test('safe telemetry clamps oversized structural counters to the persisted bound', () => {
  const oversized = safeCrawlerTelemetry({
    mode: 'RENDERED',
    pagesInspected: 1,
    controlsStructuralDisclosure: 5_000_000,
    controlsStructuralUnrecovered: 2_500_000.9,
  });
  assert.equal(oversized?.controlsStructuralDisclosure, 999999);
  assert.equal(oversized?.controlsStructuralUnrecovered, 999999);

  const malformed = safeCrawlerTelemetry({
    mode: 'RENDERED',
    pagesInspected: 1,
    controlsStructuralDisclosure: Number.POSITIVE_INFINITY,
    controlsStructuralUnrecovered: '4',
  });
  assert.equal(malformed?.controlsStructuralDisclosure, undefined);
  assert.equal(malformed?.controlsStructuralUnrecovered, undefined);
});

test('safe telemetry clamps oversized popup, reveal, and context counters to the persisted bound', () => {
  const oversized = safeCrawlerTelemetry({
    mode: 'RENDERED',
    pagesInspected: 1,
    popupCaptured: 5_000_000,
    popupDestinationsDropped: 2_500_000.9,
    revealedSameOriginAdmitted: Number.MAX_SAFE_INTEGER,
    revealedSameOriginDropped: 1_000_001,
    opaqueInteractiveControls: 3_000_000,
    closedShadowRootCount: 4_000_000,
    declarativeClosedShadowRootCount: 5_000_001,
    declarativeShadowScanGap: 6_000_000,
    candidateCapTruncated: 7_000_000,
  });
  assert.equal(oversized?.popupCaptured, 999999);
  assert.equal(oversized?.popupDestinationsDropped, 999999);
  assert.equal(oversized?.revealedSameOriginAdmitted, 999999);
  assert.equal(oversized?.revealedSameOriginDropped, 999999);
  assert.equal(oversized?.opaqueInteractiveControls, 999999);
  assert.equal(oversized?.closedShadowRootCount, 999999);
  assert.equal(oversized?.declarativeClosedShadowRootCount, 999999);
  assert.equal(oversized?.declarativeShadowScanGap, 999999);
  assert.equal(oversized?.candidateCapTruncated, 999999);
});

test('safe telemetry drops unknown stage/reason and truncates cause text', () => {
  const telemetry = safeCrawlerTelemetry({
    mode: 'RENDERED',
    pagesInspected: 0,
    lastLifecycleStage: 'FUTURE_STAGE',
    zeroPageReason: 'MYSTERY',
    launchCauseSnippet: 'b'.repeat(900),
    workerInstanceId: '',
  });
  assert.equal(telemetry?.lastLifecycleStage, undefined);
  assert.equal(telemetry?.zeroPageReason, undefined);
  assert.equal(telemetry?.launchCauseSnippet?.length, 500);
  assert.equal(telemetry?.workerInstanceId, undefined);
});

test('safe telemetry keeps old observations valid without new fields', () => {
  const telemetry = safeCrawlerTelemetry({ mode: 'RENDERED', pagesInspected: 2, requestsStarted: 2 });
  assert.equal(telemetry?.pagesInspected, 2);
  assert.equal(telemetry?.lastLifecycleStage, undefined);
  assert.equal(telemetry?.zeroPageReason, undefined);
  assert.equal(telemetry?.launchCauseSnippet, undefined);
  assert.equal(telemetry?.workerInstanceId, undefined);
});

test('safe telemetry drops rendered-only diagnostics from static rows', () => {
  // Lifecycle stage, zero-page reason, and browser-cause text are rendered
  // diagnostics: they must never pollute STATIC telemetry, even when present.
  // The instance id is process provenance and is retained for both modes.
  const telemetry = safeCrawlerTelemetry({
    mode: 'STATIC',
    pagesInspected: 1,
    lastLifecycleStage: 'HANDLER_ENTERED',
    zeroPageReason: 'HANDLER_ENTERED_NO_PAGES',
    launchCauseSnippet: 'boom',
    workerInstanceId: 'replica-a:123:abcdef01',
  });
  assert.equal(telemetry?.pagesInspected, 1);
  assert.equal(telemetry?.lastLifecycleStage, undefined);
  assert.equal(telemetry?.zeroPageReason, undefined);
  assert.equal(telemetry?.launchCauseSnippet, undefined);
  assert.equal(telemetry?.workerInstanceId, 'replica-a:123:abcdef01');
});

test('ledger persists sanitized telemetry wholesale into observation provenance', () => {
  // appendExternalAcquisitionObservations gates on safeCrawlerTelemetry (proven
  // above to preserve the new fields) and serializes the result as
  // provenance.crawlerTelemetry, so stage/reason/cause/instance survive
  // crawler → result → observation → ledger without further mapping.
  const dbCore = readFileSync(new URL('./dbCore.ts', import.meta.url), 'utf8');
  assert.match(dbCore, /const telemetry=safeCrawlerTelemetry\(observation\.telemetry\)/);
  // Lane attribution is merged into the sanitized telemetry (never replacing
  // it), then the whole object is serialized at the provenance boundary.
  assert.match(dbCore, /const telemetryWithAttribution=telemetry&&laneAttribution\?\{\.\.\.telemetry,acquisitionLane:laneAttribution\.lane/);
  assert.match(dbCore, /\.\.\.\(telemetryWithAttribution\?\{crawlerTelemetry:telemetryWithAttribution\}:\{\}\)/);
  assert.match(dbCore, /\.\.\.\(observation\.retryAt\?\{retryAt:clampPersistedRetryAt\(observation\.retryAt\)\}:\{\}\)/);
});

test('sanitizer redacts sensitive cause text independently of callers', () => {
  // Defense in depth: even if a caller passes raw unredacted text, the
  // persistence boundary itself must scrub secrets before returning.
  const telemetry = safeCrawlerTelemetry({
    mode: 'RENDERED',
    pagesInspected: 0,
    launchCauseSnippet: 'Failed to launch https://ops:s3cret@proxy:8080 browser; token=abc123 Bearer eyJhbGciOiJIUzI1NiJ9 opts {"password": "hunter2"} at /root/.cache/x',
  });
  const snippet = telemetry?.launchCauseSnippet || '';
  assert.doesNotMatch(snippet, /s3cret/);
  assert.doesNotMatch(snippet, /abc123/);
  assert.doesNotMatch(snippet, /eyJhbGciOiJIUzI1NiJ9/);
  assert.doesNotMatch(snippet, /hunter2/);
  assert.doesNotMatch(snippet, /\/root\/.cache/);
  assert.match(snippet, /https:\/\/ops:\*\*\*@proxy:8080/);
  assert.match(snippet, /token=\*\*\*/);
  assert.match(snippet, /Bearer \*\*\*/);
  assert.match(snippet, /Failed to launch/);
  assert.ok(snippet.length <= 500);
});

test('sanitizer preserves valid ceilings and drops unknown kinds without the flag', () => {
  const kept = safeCrawlerTelemetry({ mode: 'STATIC', pagesInspected: 2, ceiling: { kind: 'depth-limit' } });
  assert.deepEqual(kept?.ceiling, { kind: 'depth-limit' });
  assert.equal(kept?.budgetExhausted, true);
  const dropped = safeCrawlerTelemetry({ mode: 'STATIC', pagesInspected: 2, ceiling: { kind: 'http-error' } });
  assert.equal(dropped?.ceiling, undefined);
  assert.equal(dropped?.budgetExhausted, false);
});

test('zero-page telemetry without a cap carries no ceiling', () => {
  const zeroPage = renderedCrawlerTelemetry({ inspectedPages: 0, clicks: 0, complete: false });
  assert.equal(zeroPage.ceiling, undefined);
  assert.equal(zeroPage.budgetExhausted, false);
});

test('experiment attribution passes through bounded treatment records, absent by default', () => {
  const plain = staticCrawlerTelemetry({ redirectsFollowed: 0, pagesInspected: 1 });
  assert.equal(plain.experimentAttribution, undefined);
  const attributed = staticCrawlerTelemetry({
    redirectsFollowed: 0,
    pagesInspected: 1,
    experimentAttribution: {
      policies: ['acquisition-ladder-v1', 'frontier-manager-v1'],
      method: 'sitemap-seed',
      admittedSeeds: 3,
      consideredSeeds: 10,
      escalation: 'rendered',
      stoppingReason: 'frontier-yield-stop',
    },
  });
  assert.deepEqual(attributed.experimentAttribution, {
    policies: ['acquisition-ladder-v1', 'frontier-manager-v1'],
    method: 'sitemap-seed',
    admittedSeeds: 3,
    consideredSeeds: 10,
    escalation: 'rendered',
    stoppingReason: 'frontier-yield-stop',
  });
  const scrubbed = safeCrawlerTelemetry({
    mode: 'STATIC',
    pagesInspected: 1,
    experimentAttribution: { policies: [], method: 'x'.repeat(200), admittedSeeds: -5, escalation: 'bogus' },
  });
  assert.equal(scrubbed?.experimentAttribution, undefined);
  const capped = safeCrawlerTelemetry({
    mode: 'STATIC',
    pagesInspected: 1,
    experimentAttribution: { policies: ['a', 'b', 'c', 'd', 'e'], method: 'ok', admittedSeeds: 1.9 },
  });
  assert.deepEqual(capped?.experimentAttribution?.policies, ['a', 'b', 'c', 'd']);
  assert.equal(capped?.experimentAttribution?.admittedSeeds, 1);
});

test('tier trail sanitizer validates past malformed leading rows and caps output at eight', () => {
  const valid = (engine: string, extra: Record<string, unknown> = {}) => ({
    engine,
    disposition: 'inspected',
    outcome: 'complete-no-match',
    ...extra,
  });
  const malformedLeading: unknown[] = [
    null,
    'bad',
    { engine: '', disposition: 'inspected' },
    { engine: 'moli', disposition: 'bogus' },
    { engine: 'lightpanda', disposition: 'not-started', finalUrl: 'javascript:alert(1)' },
  ];
  const cleaned = safeCrawlerTelemetry({
    mode: 'RENDERED',
    pagesInspected: 1,
    tierTrail: [...malformedLeading, valid('moli'), valid('browserless', { finalUrl: 'https://example.com/community?token=secret#frag' })],
  });
  assert.deepEqual(cleaned?.tierTrail?.map(entry => entry.engine), ['lightpanda', 'moli', 'browserless']);
  assert.equal(cleaned?.tierTrail?.[2].finalUrl, 'https://example.com/community');
  assert.equal('finalUrl' in (cleaned?.tierTrail?.[0] || {}), false);
  assert.equal('finalUrl' in (cleaned?.tierTrail?.[1] || {}), false);

  const nine = Array.from({ length: 9 }, (_, index) => valid(`engine-${index}`));
  const capped = safeCrawlerTelemetry({ mode: 'RENDERED', pagesInspected: 1, tierTrail: nine });
  assert.deepEqual(capped?.tierTrail?.map(entry => entry.engine), Array.from({ length: 8 }, (_, index) => `engine-${index}`));

  const sixtyFive = Array.from({ length: 65 }, (_, index) => valid(`engine-${index}`));
  const bounded = safeCrawlerTelemetry({ mode: 'RENDERED', pagesInspected: 1, tierTrail: sixtyFive });
  assert.equal(bounded?.tierTrail?.length, 8);
  const sixtyFour = Array.from({ length: 63 }, () => ({ engine: '', disposition: 'inspected' }))
    .concat([valid('at-63'), valid('at-64')]);
  const beforeCap = safeCrawlerTelemetry({ mode: 'RENDERED', pagesInspected: 1, tierTrail: sixtyFour });
  assert.deepEqual(beforeCap?.tierTrail?.map(entry => entry.engine), ['at-63'], 'entries beyond the raw 64-row bound are ignored');
});

test('rendered deferral telemetry carries explicit zero counters', () => {
  const telemetry = renderedCrawlerTelemetry({
    inspectedPages: 0,
    clicks: 0,
    complete: false,
    timedOut: false,
    telemetry: {
      requestsStarted: 0,
      requestsFinished: 0,
      requestsFailed: 0,
      navigationTimeouts: 0,
      clicksStarted: 0,
      clicksSucceeded: 0,
      clicksFailed: 0,
    },
  });
  for (const key of [
    'redirectsFollowed',
    'pagesInspected',
    'requestsStarted',
    'requestsFinished',
    'requestsFailed',
    'navigationTimeouts',
    'clicksStarted',
    'clicksSucceeded',
    'clicksFailed',
    'blockedRequests',
    'rateLimitedRequests',
    'hostBackoffsApplied',
  ] as const) {
    assert.equal(telemetry[key], 0, `${key} is an explicit zero`);
  }
  const sanitized = safeCrawlerTelemetry(telemetry);
  assert.equal(sanitized?.mode, 'RENDERED');
  assert.equal(sanitized?.pagesInspected, 0);
  assert.equal(sanitized?.requestsStarted, 0);
  assert.equal(sanitized?.redirectsFollowed, 0);
});

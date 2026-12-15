import assert from 'node:assert/strict';
import test from 'node:test';
import {
  ACQUISITION_LANES,
  ACQUISITION_OUTCOMES,
  acquisitionLaneForJobType,
  isConclusiveExternalBlock,
  sanitizeAcquisitionAttribution,
  summarizeAcquisitionInspection,
  type AcquisitionLaneInspection,
} from './acquisitionLaneTaxonomy';
import {
  acquisitionLaneTelemetryEnabled,
  recordAcquisitionInspectionEvent,
  recordAcquisitionLaneEvent,
} from './acquisitionLaneTelemetry';
import {
  BULK_ENQUEUE_TRANSACTION_WARNING_THRESHOLD,
  DEFAULT_BULK_ENQUEUE_MAX_PER_WINDOW,
  BulkEnqueueGuardError,
  admitBulkEnqueue,
  commitBulkEnqueue,
  releaseBulkEnqueue,
  resolveBulkEnqueueGuardConfig,
  resetBulkEnqueueGuardForTests,
  withBulkEnqueueTransaction,
} from './acquisitionBulkEnqueueGuard';
import {
  operationsTelemetrySnapshot,
  resetOperationsTelemetry,
} from './operationsTelemetry';
import { renderedCrawlerTelemetry, safeCrawlerTelemetry } from './crawlerTelemetry';

test.beforeEach(() => {
  resetOperationsTelemetry();
  resetBulkEnqueueGuardForTests();
});

test('lane taxonomy is closed and maps durable job types without silent drift', () => {
  assert.deepEqual([...ACQUISITION_LANES], ['DISCOVERY', 'ENRICHMENT', 'RETRY', 'MANUAL', 'MAINTENANCE', 'UNKNOWN']);
  assert.equal(acquisitionLaneForJobType('SEARCH_YOUTUBE'), 'DISCOVERY');
  assert.equal(acquisitionLaneForJobType('CLASSIFY_DISCOVERED_CHANNEL'), 'DISCOVERY');
  assert.equal(acquisitionLaneForJobType('ENRICH_CHANNEL'), 'ENRICHMENT');
  assert.equal(acquisitionLaneForJobType('RETRY_COMMUNITY_ACQUISITION'), 'RETRY');
  assert.equal(acquisitionLaneForJobType('MANUAL_SEARCH_PAGE'), 'MANUAL');
  assert.equal(acquisitionLaneForJobType('TERM_HARVEST'), 'MAINTENANCE');
  assert.equal(acquisitionLaneForJobType('FUTURE_UNMAPPED_JOB'), 'UNKNOWN');
});

test('attribution sanitizer drops unknown lanes and bounds every field', () => {
  assert.equal(sanitizeAcquisitionAttribution({ lane: 'NOT_A_LANE' }), undefined);
  assert.equal(sanitizeAcquisitionAttribution(null), undefined);
  const sanitized = sanitizeAcquisitionAttribution({
    lane: 'RETRY',
    jobType: `  ${'x'.repeat(200)}  `,
    jobId: 'job-1',
    channelId: 'chan-1',
    slicePass: -3,
    workRemaining: 1_000_000,
  });
  assert.ok(sanitized);
  assert.equal(sanitized.lane, 'RETRY');
  assert.equal(sanitized.jobType!.length, 96);
  assert.equal(sanitized.jobId, 'job-1');
  assert.equal(sanitized.channelId, 'chan-1');
  assert.equal(sanitized.slicePass, undefined);
  assert.equal(sanitized.workRemaining, 999999);
});

test('never executed is reserved for no work signal', () => {
  assert.equal(summarizeAcquisitionInspection({ inspection: null }).outcome, 'NEVER_EXECUTED');
  assert.equal(
    summarizeAcquisitionInspection({ inspection: { acquisitionStatus: 'INCONCLUSIVE' } }).outcome,
    'INCONCLUSIVE',
  );
  assert.equal(
    summarizeAcquisitionInspection({
      inspection: { acquisitionOutcomes: [{ required: true, outcome: 'INSPECTED_NO_MATCH', telemetry: { requestsStarted: 1 } }] },
    }).outcome,
    'INCONCLUSIVE',
    'a started request alone cannot certify a clean no-match',
  );
  assert.equal(
    summarizeAcquisitionInspection({
      inspection: { acquisitionOutcomes: [{ required: true, outcome: 'INSPECTED_NO_MATCH', telemetry: { pagesInspected: 1 } }] },
    }).outcome,
    'INSPECTED_NO_MATCH',
  );
});

test('rendered crawl count is per unique rendered seed and excludes static/shared rows', () => {
  const summary = summarizeAcquisitionInspection({
    inspection: {
      acquisitionOutcomes: [
        { requestedUrl: 'https://a.example', surface: 'CREATOR_WEBSITES', outcome: 'FOUND', telemetry: { mode: 'RENDERED', pagesInspected: 1, crawlStartedAt: '2026-11-10T11:00:00.000Z' } },
        // Same seed repeated in one pass is still one browser crawl.
        { requestedUrl: 'https://a.example', surface: 'CREATOR_WEBSITES', outcome: 'FOUND', telemetry: { mode: 'RENDERED', pagesInspected: 1, crawlStartedAt: '2026-11-10T11:00:00.000Z' } },
        { requestedUrl: 'https://b.example', surface: 'CREATOR_WEBSITES', outcome: 'PARTIALLY_INSPECTED', telemetry: { mode: 'RENDERED', pagesInspected: 1, crawlStartedAt: '2026-11-10T11:30:00.000Z' } },
        { requestedUrl: 'https://c.example', surface: 'CREATOR_WEBSITES', outcome: 'ACQUIRED', telemetry: { mode: 'STATIC', pagesInspected: 1 } },
        { requestedUrl: 'https://d.example', surface: 'CREATOR_WEBSITES', outcome: 'FOUND', sharedEvidenceFrom: 'https://b.example', telemetry: { mode: 'RENDERED', pagesInspected: 1 } },
        // Gate refusal/launch failure: rendered label, zero work.
        { requestedUrl: 'https://refused.example', surface: 'CREATOR_WEBSITES', outcome: 'CAPACITY_DEFERRED', telemetry: { mode: 'RENDERED', pagesInspected: 0, requestsStarted: 0 } },
        // Started then failed before a page was processed: requests prove work.
        { requestedUrl: 'https://started.example', surface: 'CREATOR_WEBSITES', outcome: 'ACQUISITION_FAILED', telemetry: { mode: 'RENDERED', pagesInspected: 0, requestsStarted: 1, crawlStartedAt: '2026-11-10T12:00:00.000Z' } },
        // Initial navigation failed on every attempt: the handler was never
        // entered, but the failure/timeout counters prove the crawl ran.
        { requestedUrl: 'https://nav-failed.example', surface: 'CREATOR_WEBSITES', outcome: 'ACQUISITION_FAILED', telemetry: { mode: 'RENDERED', pagesInspected: 0, requestsFailed: 3, navigationTimeouts: 1 } },
        // A URL-less rendered observation cannot certify a unique seed.
        { surface: 'CREATOR_WEBSITES', outcome: 'ACQUIRED', telemetry: { mode: 'RENDERED', pagesInspected: 1 } },
      ],
    },
  });
  assert.equal(summary.renderedCrawls, 4);
  assert.deepEqual(summary.renderedCrawlStartedAt, [
    '2026-11-10T11:00:00.000Z',
    '2026-11-10T11:30:00.000Z',
    '2026-11-10T12:00:00.000Z',
  ]);

  const noRendered = summarizeAcquisitionInspection({
    inspection: {
      acquisitionOutcomes: [
        { requestedUrl: 'https://static.example', surface: 'CREATOR_WEBSITES', outcome: 'INSPECTED_NO_MATCH', telemetry: { mode: 'STATIC', pagesInspected: 1 } },
        { requestedUrl: 'https://unknown.example', surface: 'CREATOR_WEBSITES', outcome: 'INCONCLUSIVE' },
      ],
    },
  });
  assert.equal(noRendered.renderedCrawls, 0);
});

test('rendered producer preserves gate-admission time for hour attribution', () => {
  const producerInput = {
    requestsStarted: 1,
    crawlStartedAt: '2026-11-10T11:00:00.000Z',
  };
  const producerTelemetry = renderedCrawlerTelemetry({
    inspectedPages: 1,
    clicks: 0,
    complete: true,
    telemetry: producerInput,
  });
  const summary = summarizeAcquisitionInspection({
    inspection: {
      acquisitionOutcomes: [{
        requestedUrl: 'https://producer.example',
        surface: 'CREATOR_WEBSITES',
        outcome: 'ACQUIRED',
        telemetry: producerTelemetry,
      }],
    },
  });
  assert.equal(summary.renderedCrawls, 1);
  assert.deepEqual(summary.renderedCrawlStartedAt, ['2026-11-10T11:00:00.000Z']);
});

test('acquired and external blocking require affirmative evidence', () => {
  const found = summarizeAcquisitionInspection({
    inspection: { acquisitionOutcomes: [{ required: true, outcome: 'FOUND' }] },
  });
  assert.equal(found.outcome, 'ACQUIRED');

  const bareFailure = summarizeAcquisitionInspection({
    inspection: {
      acquisitionOutcomes: [{ required: true, outcome: 'ACQUISITION_FAILED', retryable: false, failureClass: 'HTTP_403' }],
    },
  });
  assert.equal(bareFailure.outcome, 'ACQUISITION_FAILED');
  assert.equal(isConclusiveExternalBlock({ outcome: 'ACQUISITION_FAILED', retryable: false, failureClass: 'HTTP_403' }), false);

  const confirmedBlock = summarizeAcquisitionInspection({
    inspection: {
      acquisitionOutcomes: [{ required: true, outcome: 'ACQUISITION_FAILED', retryable: false, failureClass: 'LOGIN_WALL' }],
    },
  });
  assert.equal(confirmedBlock.outcome, 'EXTERNALLY_BLOCKED');

  const staticTerminal = summarizeAcquisitionInspection({
    inspection: {
      acquisitionOutcomes: [{ required: true, outcome: 'ACQUISITION_FAILED', retryable: false, staticTerminalNotFound: true }],
    },
  });
  assert.equal(staticTerminal.outcome, 'EXTERNALLY_BLOCKED');
});

test('capacity and browser-runtime waits never masquerade as acquisition failures', () => {
  const capacity = summarizeAcquisitionInspection({
    retryDirective: { code: 'RENDERED_FALLBACK_SATURATED', retryReason: 'COMMUNITY_REQUIRED_ACQUISITION_FAILURE' },
  });
  assert.equal(capacity.outcome, 'CAPACITY_DEFERRED');
  assert.equal(capacity.capacityEvent, 'RENDERED_FALLBACK_SATURATED');

  const runtimeWait = summarizeAcquisitionInspection({
    retryDirective: { code: 'BROWSER_RUNTIME_UNAVAILABLE', retryReason: 'BROWSER_RUNTIME_UNAVAILABLE' },
  });
  assert.equal(runtimeWait.outcome, 'RUNTIME_UNAVAILABLE');

  const runtimeAfterStart = summarizeAcquisitionInspection({
    retryDirective: { code: 'BROWSER_RUNTIME_UNAVAILABLE', retryReason: 'BROWSER_RUNTIME_UNAVAILABLE' },
    inspection: { acquisitionOutcomes: [{ required: true, outcome: 'INSPECTED_NO_MATCH', telemetry: { requestsStarted: 1 } }] },
  });
  assert.equal(runtimeAfterStart.outcome, 'INCONCLUSIVE');

  const infrastructure = summarizeAcquisitionInspection({
    inspection: {
      acquisitionOutcomes: [{ required: true, outcome: 'ACQUISITION_FAILED', retryable: false, failureClass: 'BROWSER_LAUNCH_FAILED' }],
    },
  });
  assert.equal(infrastructure.outcome, 'RUNTIME_UNAVAILABLE');

  const quotaCapacity = summarizeAcquisitionInspection({
    retryDirective: { code: 'YOUTUBE_KEY_CAP_EXCEEDED', reason: 'YOUTUBE_KEY_CAP_EXCEEDED' },
  });
  assert.equal(quotaCapacity.outcome, 'CAPACITY_DEFERRED');
});

test('taxonomy collapses recovered work and requires per-URL processed evidence', () => {
  const recovered = summarizeAcquisitionInspection({
    inspection: {
      acquisitionOutcomes: [
        { required: false, outcome: 'PARTIALLY_INSPECTED', surface: 'CREATOR_WEBSITES', requestedUrl: 'https://example.com', failureClass: 'STATIC_BUDGET_GAP' },
        { required: true, outcome: 'INSPECTED_NO_MATCH', surface: 'CREATOR_WEBSITES', requestedUrl: 'https://example.com', telemetry: { pagesInspected: 3 } },
      ],
    },
  });
  assert.equal(recovered.outcome, 'INSPECTED_NO_MATCH');
  assert.equal(recovered.signals.effectiveObservations, 1);

  const mixedEvidence = summarizeAcquisitionInspection({
    inspection: {
      acquisitionOutcomes: [
        { required: true, outcome: 'INSPECTED_NO_MATCH', surface: 'CREATOR_WEBSITES', requestedUrl: 'https://a.example', telemetry: { pagesInspected: 1 } },
        { required: true, outcome: 'INSPECTED_NO_MATCH', surface: 'CREATOR_WEBSITES', requestedUrl: 'https://b.example', telemetry: { pagesInspected: 0 } },
      ],
    },
  });
  assert.equal(mixedEvidence.outcome, 'INCONCLUSIVE');
});

test('non-required failures and terminal classes are not clean or externally blocked', () => {
  const failedNoTelemetry = summarizeAcquisitionInspection({
    inspection: {
      acquisitionOutcomes: [
        { required: false, outcome: 'ACQUISITION_FAILED', surface: 'CREATOR_WEBSITES', requestedUrl: 'https://example.com' },
      ],
    },
  });
  assert.equal(failedNoTelemetry.outcome, 'INCONCLUSIVE');

  for (const failureClass of ['UNSUPPORTED_CONTENT_TYPE', 'REDIRECT_LIMIT']) {
    const failed = summarizeAcquisitionInspection({
      inspection: {
        acquisitionOutcomes: [
          { required: true, outcome: 'ACQUISITION_FAILED', retryable: false, failureClass, surface: 'CREATOR_WEBSITES', requestedUrl: 'https://example.com' },
        ],
      },
    });
    assert.equal(failed.outcome, 'ACQUISITION_FAILED', failureClass);
  }
});

test('mixed saturation reasons do not mask genuine acquisition failures', () => {
  const mixed = summarizeAcquisitionInspection({
    inspection: {
      acquisitionOutcomes: [
        { required: true, outcome: 'ACQUISITION_FAILED', retryable: true, failureClass: 'TIMEOUT', surface: 'CREATOR_WEBSITES', requestedUrl: 'https://example.com' },
      ],
    },
    retryDirective: { code: 'COMMUNITY_ACQUISITION_CAPACITY_UNAVAILABLE', reason: 'RENDERED_FALLBACK_SATURATED, TIMEOUT' },
  });
  assert.equal(mixed.outcome, 'ACQUISITION_FAILED');

  const capacityAfterWork = summarizeAcquisitionInspection({
    inspection: {
      acquisitionOutcomes: [
        { required: true, outcome: 'INSPECTED_NO_MATCH', surface: 'CREATOR_WEBSITES', requestedUrl: 'https://example.com', telemetry: { pagesInspected: 1 } },
      ],
    },
    retryDirective: { code: 'RENDERED_FALLBACK_SATURATED', reason: 'RENDERED_FALLBACK_SATURATED' },
  });
  assert.equal(capacityAfterWork.outcome, 'INCONCLUSIVE');
  assert.equal(capacityAfterWork.capacityEvent, 'RENDERED_FALLBACK_SATURATED');
});

test('retryable work remaining is counted without inventing clean outcomes', () => {
  const partial = summarizeAcquisitionInspection({
    inspection: {
      acquisitionOutcomes: [{
        required: true,
        outcome: 'PARTIALLY_INSPECTED',
        retryable: true,
        surface: 'OTHER',
        requestedUrl: 'https://example.com/community',
      }],
    },
  });
  assert.equal(partial.outcome, 'PARTIALLY_INSPECTED');
  assert.equal(partial.workRemaining, 1);
  assert.equal(partial.signals.retryOwningObservations, 1);
});

test('lane telemetry flag is default-off and the writer never touches the database when off', async () => {
  assert.equal(acquisitionLaneTelemetryEnabled({}), false);
  assert.equal(acquisitionLaneTelemetryEnabled({ ACQUISITION_LANE_TELEMETRY_ENABLED: 'true' }), true);

  let queries = 0;
  const written = await recordAcquisitionLaneEvent({
    attribution: { lane: 'DISCOVERY', channelId: 'chan-1', jobId: 'job-1' },
    outcome: 'INSPECTED_NO_MATCH',
    summary: {
      pagesInspected: 2,
      requestsStarted: 3,
      gateWaitMs: 1200,
      workRemaining: 0,
      signals: {
        observations: 1,
        effectiveObservations: 1,
        requiredObservations: 1,
        foundObservations: 0,
        failedObservations: 0,
        partialObservations: 0,
        inspectedNoMatchObservations: 1,
        retryOwningObservations: 0,
        infrastructureFailureObservations: 0,
        conclusiveBlockObservations: 0,
        processedObservations: 1,
      },
    },
  }, {
    enabled: () => false,
    query: async () => { queries += 1; return undefined; },
  });
  assert.equal(written, false);
  assert.equal(queries, 0);
  const snapshot = operationsTelemetrySnapshot();
  assert.equal(snapshot.acquisitionLaneEventsTotal.DISCOVERY.INSPECTED_NO_MATCH, 1);
  assert.equal(snapshot.acquisitionLanePagesInspectedTotal.DISCOVERY, 2);
  assert.equal(snapshot.acquisitionLaneGateWaitMsTotal.DISCOVERY, 1200);
  assert.equal(snapshot.acquisitionLaneGateWaitMaxMs.DISCOVERY, 1200);
});

test('lane telemetry writer appends one bounded row when enabled', async () => {
  const calls: Array<{ sql: string; values: unknown[] }> = [];
  const written = await recordAcquisitionLaneEvent({
    attribution: { lane: 'RETRY', channelId: 'chan-2', jobId: 'job-2', jobType: 'RETRY_COMMUNITY_ACQUISITION', slicePass: 1 },
    outcome: 'ACQUIRED',
    summary: {
      pagesInspected: 1,
      requestsStarted: 1,
      renderedCrawls: 2,
      workRemaining: 0,
      signals: {
        observations: 1,
        effectiveObservations: 1,
        requiredObservations: 1,
        foundObservations: 1,
        failedObservations: 0,
        partialObservations: 0,
        inspectedNoMatchObservations: 0,
        retryOwningObservations: 0,
        infrastructureFailureObservations: 0,
        conclusiveBlockObservations: 0,
        processedObservations: 1,
      },
    },
    detail: { note: 'bounded', ignored: { nested: true }, ['bad key']: 'x' },
  }, {
    enabled: () => true,
    query: async (sql, values) => { calls.push({ sql, values }); return undefined; },
  });
  assert.equal(written, true);
  assert.equal(calls.length, 1);
  assert.match(calls[0].sql, /INSERT INTO acquisition_lane_events/);
  assert.match(calls[0].sql, /ON CONFLICT\(event_key\) DO NOTHING/);
  assert.equal(calls[0].values[1], 'RETRY');
  assert.equal(calls[0].values[2], 'ACQUIRED');
  assert.equal(calls[0].values[5], 'chan-2');
  assert.equal(calls[0].values[6], 1);
  const detail = JSON.parse(String(calls[0].values[12]));
  assert.equal(detail.note, 'bounded');
  assert.equal(detail.ignored, undefined, 'nested detail values are dropped');
  assert.equal(detail.renderedCrawls, 2);
  assert.equal(detail.observations, 1);
  assert.equal(detail.processedObservations, 1);
});

test('renderedCrawls is reserved before caller detail and cannot be overridden', async () => {
  const calls: Array<{ sql: string; values: unknown[] }> = [];
  const filler = Object.fromEntries(
    Array.from({ length: 20 }, (_, index) => [`k${index}`, index]),
  );
  await recordAcquisitionLaneEvent({
    attribution: { lane: 'RETRY', channelId: 'chan-3', jobId: 'job-3' },
    outcome: 'ACQUIRED',
    summary: {
      pagesInspected: 1,
      requestsStarted: 1,
      renderedCrawls: 2,
      renderedCrawlStartedAt: ['2026-11-10T11:00:00.000Z', '2026-11-10T11:05:00.000Z'],
      workRemaining: 0,
      signals: {
        observations: 1,
        effectiveObservations: 1,
        requiredObservations: 1,
        foundObservations: 1,
        failedObservations: 0,
        partialObservations: 0,
        inspectedNoMatchObservations: 0,
        retryOwningObservations: 0,
        infrastructureFailureObservations: 0,
        conclusiveBlockObservations: 0,
        processedObservations: 1,
      },
    },
    detail: { ...filler, renderedCrawls: 999 },
  }, {
    enabled: () => true,
    query: async (sql, values) => { calls.push({ sql, values }); return undefined; },
  });
  const detail = JSON.parse(String(calls[0].values[12]));
  assert.equal(detail.renderedCrawls, 2, 'summary value wins and survives the 20-key bound');
  assert.deepEqual(detail.renderedCrawlStartedAt, [
    '2026-11-10T11:00:00.000Z',
    '2026-11-10T11:05:00.000Z',
  ]);
});

test('lane telemetry writer reports duplicate no-ops, bounds capacityEvent, and never throws', async () => {
  const summary = {
    pagesInspected: 0,
    requestsStarted: 0,
    workRemaining: 0,
    capacityEvent: 'x'.repeat(200),
    signals: {
      observations: 1,
      effectiveObservations: 1,
      requiredObservations: 1,
      foundObservations: 0,
      failedObservations: 0,
      partialObservations: 0,
      inspectedNoMatchObservations: 0,
      retryOwningObservations: 0,
      infrastructureFailureObservations: 0,
      conclusiveBlockObservations: 0,
      processedObservations: 0,
    },
  };
  const calls: unknown[][] = [];
  const duplicate = await recordAcquisitionLaneEvent({
    attribution: { lane: 'RETRY', channelId: 'chan-duplicate' },
    outcome: 'CAPACITY_DEFERRED',
    summary,
    capacityEvent: 'x'.repeat(200),
  }, {
    enabled: () => true,
    query: async (_sql, values) => { calls.push(values); return { rowCount: 0 }; },
  });
  assert.equal(duplicate, false);
  assert.equal(String(calls[0][11]).length, 96);

  let warned = 0;
  const failed = await recordAcquisitionLaneEvent({
    attribution: { lane: 'RETRY', channelId: 'chan-failed' },
    outcome: 'CAPACITY_DEFERRED',
    summary,
  }, {
    enabled: () => true,
    query: async () => { throw new Error('db down'); },
    warn: () => { warned += 1; },
  });
  assert.equal(failed, false);
  assert.equal(warned, 1);
});

test('inspection wrapper returns the summary even when persistence is off', async () => {
  const summary = await recordAcquisitionInspectionEvent({
    attribution: { lane: 'MANUAL', channelId: 'chan-3' },
    channelId: 'chan-3',
    inspection: { acquisitionStatus: 'INCONCLUSIVE' },
  }, { enabled: () => false });
  assert.equal(summary?.outcome, 'INCONCLUSIVE');
});

test('bulk enqueue warning is always on above the fixed threshold', async () => {
  const config = { enabled: false, maxPerTransaction: 1000, maxPerHour: 1000 };
  await withBulkEnqueueTransaction('warning-test', async () => {
    for (let index = 0; index < BULK_ENQUEUE_TRANSACTION_WARNING_THRESHOLD + 1; index += 1) {
      const decision = admitBulkEnqueue({ label: 'warning-test', now: 1_000 + index, config });
      assert.equal(decision.allowed, true);
    }
  });
  assert.equal(operationsTelemetrySnapshot().bulkEnqueueWarningsTotal, 1);
});

test('bulk enqueue guard caps one logical transaction only when enabled', async () => {
  const config = { enabled: true, maxPerTransaction: 2, maxPerHour: 100 };
  const decisions: boolean[] = [];
  await withBulkEnqueueTransaction('cap-test', async () => {
    for (let index = 0; index < 3; index += 1) {
      decisions.push(admitBulkEnqueue({ now: 1_000 + index, config }).allowed);
    }
  });
  assert.deepEqual(decisions, [true, true, false]);
  assert.equal(operationsTelemetrySnapshot().bulkEnqueueGuardBlocksTotal.transaction, 1);
});

test('bulk enqueue guard does not charge a reused database client across calls', async () => {
  const client = {};
  const config = { enabled: true, maxPerTransaction: 250, maxPerHour: 1000 };
  // A pooled client is not a logical transaction: reusing it must not exhaust
  // the per-transaction budget for later independent enqueues.
  for (let index = 0; index < 5; index += 1) {
    assert.equal(admitBulkEnqueue({ client, now: 1_000 + index, config }).allowed, true);
  }
  // Explicit batch scopes still enforce the cap.
  const scopeConfig = { enabled: true, maxPerTransaction: 1, maxPerHour: 100 };
  const decisions: boolean[] = [];
  await withBulkEnqueueTransaction('shared-client-scope', async () => {
    for (let index = 0; index < 2; index += 1) {
      decisions.push(admitBulkEnqueue({ now: 2_000 + index, config: scopeConfig }).allowed);
    }
  });
  assert.deepEqual(decisions, [true, false]);
});

test('scope-less bulk bursts hit the rolling window cap when enabled', () => {
  const config = { enabled: true, maxPerTransaction: 1000, maxPerWindow: 2, maxPerHour: 100 };
  assert.equal(admitBulkEnqueue({ now: 1_000, config }).allowed, true);
  assert.equal(admitBulkEnqueue({ now: 2_000, config }).allowed, true);
  const blocked = admitBulkEnqueue({ now: 3_000, config });
  assert.equal(blocked.allowed, false);
  assert.equal(blocked.kind, 'window');
  assert.equal(operationsTelemetrySnapshot().bulkEnqueueGuardBlocksTotal.window, 1);
  assert.equal(operationsTelemetrySnapshot().bulkEnqueueWarningsTotal, 1, 'enforcement must still warn');
  // The rolling budget returns after the 60s window.
  assert.equal(admitBulkEnqueue({ now: 70_000, config }).allowed, true);
});

test('undefined cap fields fall back to their defaults', () => {
  const config = { enabled: true, maxPerTransaction: 1000, maxPerWindow: undefined, maxPerHour: 1000 } as any;
  for (let index = 0; index < DEFAULT_BULK_ENQUEUE_MAX_PER_WINDOW; index += 1) {
    assert.equal(admitBulkEnqueue({ now: 1_000 + index, config }).allowed, true);
  }
  const blocked = admitBulkEnqueue({ now: 2_000, config });
  assert.equal(blocked.allowed, false);
  assert.equal(blocked.kind, 'window');
  assert.equal(blocked.limit, DEFAULT_BULK_ENQUEUE_MAX_PER_WINDOW);
});

test('scoped batches do not consume the scope-less rolling window', async () => {
  const scopeConfig = { enabled: true, maxPerTransaction: 10, maxPerHour: 100 };
  await withBulkEnqueueTransaction('scoped-window', async () => {
    for (let index = 0; index < 5; index += 1) {
      assert.equal(admitBulkEnqueue({ now: 1_000 + index, config: scopeConfig }).allowed, true);
    }
  });
  const config = { enabled: true, maxPerTransaction: 2, maxPerWindow: 2, maxPerHour: 100 };
  assert.equal(admitBulkEnqueue({ now: 2_000, config }).allowed, true);
  assert.equal(admitBulkEnqueue({ now: 3_000, config }).allowed, true);
  assert.equal(admitBulkEnqueue({ now: 4_000, config }).allowed, false, 'only unscoped admissions count toward the window');
});

test('bulk enqueue release returns a failed or no-op reservation', async () => {
  const config = { enabled: true, maxPerTransaction: 1, maxPerHour: 100 };
  await withBulkEnqueueTransaction('release-test', async () => {
    const first = admitBulkEnqueue({ now: 1, config });
    assert.equal(first.allowed, true);
    releaseBulkEnqueue(first);
    const retry = admitBulkEnqueue({ now: 2, config });
    assert.equal(retry.allowed, true, 'released slot must be reusable');
    commitBulkEnqueue(retry);
    assert.equal(admitBulkEnqueue({ now: 3, config }).allowed, false, 'committed slot stays charged');
  });
});

test('scope-less bulk cohorts still trigger the always-on rolling warning', () => {
  const config = { enabled: false, maxPerTransaction: 1000, maxPerHour: 1000 };
  for (let index = 0; index < BULK_ENQUEUE_TRANSACTION_WARNING_THRESHOLD + 1; index += 1) {
    assert.equal(admitBulkEnqueue({ now: 1_000 + index, config }).allowed, true);
  }
  assert.equal(operationsTelemetrySnapshot().bulkEnqueueWarningsTotal, 1);
});

test('bulk enqueue hourly cap blocks a process-wide burst when enabled', () => {
  const config = { enabled: true, maxPerTransaction: 10, maxPerHour: 2 };
  assert.equal(admitBulkEnqueue({ now: 1_000, config }).allowed, true);
  assert.equal(admitBulkEnqueue({ now: 2_000, config }).allowed, true);
  const blocked = admitBulkEnqueue({ now: 3_000, config });
  assert.equal(blocked.allowed, false);
  assert.equal(blocked.kind, 'hour');
});

test('bulk guard config parsing is bounded and default-off', () => {
  assert.deepEqual(resolveBulkEnqueueGuardConfig({}), {
    enabled: false,
    maxPerTransaction: 250,
    maxPerWindow: 250,
    maxPerHour: 500,
  });
  assert.deepEqual(resolveBulkEnqueueGuardConfig({
    ACQUISITION_BULK_ENQUEUE_GUARD_ENABLED: 'true',
    ACQUISITION_BULK_ENQUEUE_MAX_PER_TRANSACTION: '0',
    ACQUISITION_BULK_ENQUEUE_MAX_PER_WINDOW: '7',
    ACQUISITION_BULK_ENQUEUE_MAX_PER_HOUR: '9999999',
  }), {
    enabled: true,
    maxPerTransaction: 1,
    maxPerWindow: 7,
    maxPerHour: 1_000_000,
  });
  assert.deepEqual(resolveBulkEnqueueGuardConfig({
    ACQUISITION_BULK_ENQUEUE_MAX_PER_TRANSACTION: '  ',
    ACQUISITION_BULK_ENQUEUE_MAX_PER_HOUR: '',
  }), {
    enabled: false,
    maxPerTransaction: 250,
    maxPerWindow: 250,
    maxPerHour: 500,
  }, 'blank caps must fall back to defaults, never clamp to 1');
});

test('typed guard errors are explicit, never silent drops', () => {
  const error = new BulkEnqueueGuardError('hour', 500);
  assert.equal(error.code, 'BULK_ENQUEUE_HOURLY_CAP_EXCEEDED');
  assert.equal(error.kind, 'hour');
  assert.match(error.message, /500 acquisition jobs/);
  const windowError = new BulkEnqueueGuardError('window', 250);
  assert.equal(windowError.code, 'BULK_ENQUEUE_WINDOW_CAP_EXCEEDED');
  assert.equal(windowError.kind, 'window');
  assert.match(windowError.message, /60s window/);
});

test('crawler telemetry persists bounded lane attribution and gate wait', () => {
  const telemetry = safeCrawlerTelemetry({
    mode: 'RENDERED',
    pagesInspected: 1,
    acquisitionLane: 'ENRICHMENT',
    acquisitionJobType: 'ENRICH_CHANNEL',
    acquisitionSlicePass: 1,
    acquisitionWorkRemaining: 3,
    gateWaitMs: 120_000,
  });
  assert.ok(telemetry);
  assert.equal(telemetry.acquisitionLane, 'ENRICHMENT');
  assert.equal(telemetry.acquisitionJobType, 'ENRICH_CHANNEL');
  assert.equal(telemetry.acquisitionSlicePass, 1);
  assert.equal(telemetry.acquisitionWorkRemaining, 3);
  assert.equal(telemetry.gateWaitMs, 120_000);

  const completed = safeCrawlerTelemetry({ mode: 'RENDERED', acquisitionWorkRemaining: 0 });
  assert.ok(completed);
  assert.equal(completed.acquisitionWorkRemaining, 0, 'zero remaining work is a real completed-pass value');

  const invalid = safeCrawlerTelemetry({
    mode: 'STATIC',
    acquisitionLane: 'NOT_REAL',
    gateWaitMs: 999_999_999,
  });
  assert.ok(invalid);
  assert.equal(invalid.acquisitionLane, undefined);
  assert.equal(invalid.gateWaitMs, undefined, 'gate waits are rendered-only');
});

test('migration 171 is additive, closed-taxonomy, and append-only', async () => {
  const { readFile } = await import('node:fs/promises');
  const migration = await readFile(new URL('./db/migrations/171_acquisition_lane_telemetry.sql', import.meta.url), 'utf8');
  assert.match(migration, /CREATE TABLE IF NOT EXISTS public\.acquisition_lane_events/);
  assert.match(migration, /event_key TEXT NOT NULL UNIQUE/);
  for (const lane of ACQUISITION_LANES) assert.match(migration, new RegExp(`'${lane}'`));
  for (const outcome of ACQUISITION_OUTCOMES) assert.match(migration, new RegExp(`'${outcome}'`));
  assert.match(migration, /BEFORE UPDATE OR DELETE ON public\.acquisition_lane_events/);
  assert.match(migration, /BEFORE TRUNCATE ON public\.acquisition_lane_events/);
  assert.match(migration, /ACQUISITION_LANE_EVENT_IMMUTABLE/);
  assert.match(migration, /jsonb_typeof\(detail\) = 'object'/);
  assert.doesNotMatch(migration, /ALTER TABLE public\.(jobs|external_acquisition_observations|channels)/);
  assert.doesNotMatch(migration, /UPDATE\s+public\.acquisition_lane_events|DELETE\s+FROM\s+public\.acquisition_lane_events/i);
});

test('inspection classification covers the full outcome vocabulary', () => {
  const outcomes = new Set<string>();
  const cases: AcquisitionLaneInspection[] = [
    { acquisitionOutcomes: [{ required: true, outcome: 'FOUND' }] },
    { acquisitionOutcomes: [{ required: true, outcome: 'INSPECTED_NO_MATCH', telemetry: { pagesInspected: 1 } }] },
    { acquisitionOutcomes: [{ required: true, outcome: 'PARTIALLY_INSPECTED', retryable: true }] },
    { acquisitionOutcomes: [{ required: true, outcome: 'ACQUISITION_FAILED', failureClass: 'LOGIN_WALL' }] },
    { acquisitionOutcomes: [{ required: true, outcome: 'ACQUISITION_FAILED', failureClass: 'HTTP_403' }] },
    { acquisitionOutcomes: [{ required: true, outcome: 'ACQUISITION_FAILED', failureClass: 'BROWSER_LAUNCH_FAILED' }] },
  ];
  for (const inspection of cases) outcomes.add(summarizeAcquisitionInspection({ inspection }).outcome);
  outcomes.add(summarizeAcquisitionInspection({ retryDirective: { code: 'RENDERED_FALLBACK_SATURATED' } }).outcome);
  outcomes.add(summarizeAcquisitionInspection({ retryDirective: { code: 'BROWSER_RUNTIME_UNAVAILABLE', retryReason: 'BROWSER_RUNTIME_UNAVAILABLE' } }).outcome);
  outcomes.add(summarizeAcquisitionInspection({ inspection: null }).outcome);
  outcomes.add(summarizeAcquisitionInspection({ inspection: { acquisitionStatus: 'INCONCLUSIVE' } }).outcome);
  assert.deepEqual([...outcomes].sort(), [...ACQUISITION_OUTCOMES].sort());
});

test('remote browser capacity directive classifies as runtime wait, or inconclusive after work', () => {
  const wait = summarizeAcquisitionInspection({
    retryDirective: { code: 'REMOTE_BROWSER_UNAVAILABLE', retryReason: 'BROWSER_RUNTIME_UNAVAILABLE' },
  });
  assert.equal(wait.outcome, 'RUNTIME_UNAVAILABLE');
  assert.equal(wait.capacityEvent, 'REMOTE_BROWSER_UNAVAILABLE');
  const started = summarizeAcquisitionInspection({
    retryDirective: { code: 'REMOTE_BROWSER_UNAVAILABLE', retryReason: 'BROWSER_RUNTIME_UNAVAILABLE' },
    inspection: { acquisitionOutcomes: [{ required: true, outcome: 'INSPECTED_NO_MATCH', telemetry: { requestsStarted: 1 } }] },
  });
  assert.equal(started.outcome, 'INCONCLUSIVE');
  assert.equal(started.capacityEvent, 'REMOTE_BROWSER_UNAVAILABLE');
});
